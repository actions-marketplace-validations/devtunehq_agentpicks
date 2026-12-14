/**
 * ABOUTME: One self-run, through the same lifecycle as a managed run (`runInSandbox`): a fresh
 * container from the image holding the host's agent version, the customer's credentials reach the agent, and
 * a completed run's artifacts are redacted together, once all are read, and written as its bundle.
 * The project is the test's starter, or the customer's repository at one commit. The egress IP
 * and image digest are read from the container before setup; sign-in files are written only once
 * setup has finished, just before the agent starts. A `use` run runs with early stop off and, unless --no-check, its
 * success check on the untouched test app before the sign-in files are written and, once its artifacts are collected,
 * on the tree the agent left in a fresh verifier sandbox (`runVerifiedCheck`), and records the check in its manifest. A
 * use run whose setup names test keys starts a relay container before setup (`startDockerRelay`), which holds the keys;
 * the agent and the check after it see placeholders, the sandbox is routed through the relay once the baseline has
 * run, and the verifier once the agent's sandbox is gone and its dependencies are installed, and the relay's live
 * calls grade the working call into the manifest.
 */
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';

import { sandboxArchitecture } from '../assets/architecture';
import { shellQuote } from '../assets/script';
import { checkSandboxMinutes, runCheckPhase } from '../assets/self-run-check';
import {
  BUNDLE_LIVE_CALLS_MAX,
  CHECK_REASON_MAX,
  type BundleCheck,
  type BundleWorkingCall,
} from '../bundle/schema';
import { overlayVersion } from '../run/agent-version';
import { redactArtifacts } from '../run/artifact-redaction';
import { AGENT_RUN_LIMITS, SANDBOX_LIFETIME_MIN } from '../run/limits';
import { piDirectBaseUrl, piProviderConfig, writePiConfig } from '../run/pi';
import {
  agentInvocation,
  asksForConfirmCall,
  judgeAgentExit,
  runInSandbox,
  type SandboxRunJob,
  type SandboxRunResult,
} from '../run/sandbox-run';
import {
  successCheckDefinition,
  successCheckOutcome,
  successCheckParts,
  successCheckRecord,
  withRelayRefusals,
  type CheckPhaseRead,
} from '../run/success-check';
import { testKeyPlaceholder } from '../run/test-key-swap';
import {
  workingCallPhases,
  gradeWorkingCall,
  meetsWorkingCall,
  type WorkingCall,
  type LiveCall,
} from '../run/test-keys';
import { createTraceRedactor } from '../run/trace-redaction';
import { runVerifiedCheck, verifierMinutes } from '../run/verified-check';
import type { DockerSandbox } from '../sandbox/docker';
import {
  DockerRelayError,
  startDockerRelay,
  type DockerRelay,
  type DockerRelayOptions,
  type RelayKey,
} from '../sandbox/docker-relay';
import type { SandboxPlatform } from '../sandbox/platform';
import type { Sandbox, SandboxProvider } from '../sandbox/provider';
import { agentLastWords } from './agent-error';
import type { AgentPlan } from './agent-plan';
import type { ResolvedTest, RunCheck } from './args';
import {
  starterLockDigest,
  writeBundle,
  type BundleSetup,
  type WrittenBundle,
} from './bundle';
import type { AgentCredentials } from './credentials';
import { AgentEndpointError } from './errors';
import type { RepositorySnapshot } from './repository';
import { toolCategory } from './results';
import { storedKeyNote } from './results-working-call';
import {
  printedRedactor,
  type RunActivity,
  watchActivity,
} from './run-activity';
import { agentStages, type RunProgress } from './run-progress';

export interface SelfRunInput {
  test: ResolvedTest;
  /** The setup file the run came from, written beside the manifest's fields. */
  setup?: BundleSetup;
  /** A `use` run's success check; absent for any other run, and with --no-check. */
  check?: RunCheck;
  plan: AgentPlan;
  credentials: AgentCredentials;
  /** The customer's repository at the commit to test, in place of the test's starter (`--repo`). */
  repository?: RepositorySnapshot;
  /** Starts sandboxes from the agent's image (`ensureAgentImage`), which holds the runtimes and the agent CLI. */
  provider: SandboxProvider;
  outDir: string;
  /** Whether `outDir` is run's default, which is given a `.gitignore` of `*` when it has none (`writeBundle`). */
  ignoreOutDir?: boolean;
  runner: { name: '@devtune/agentpicks'; version: string };
  host: { os: string; arch: string };
  /** The Docker host's platform, which the sandbox runs natively. */
  platform: SandboxPlatform;
  /**
   * Starts each stage of the run for the person running it, named as "Running Codex". The provider starts the one
   * each sandbox starts in (`agentImageProvider`), the agent's after any agent image build and the check's own.
   */
  stage: RunProgress['stage'];
  /** Where the agent's steps and the early stop's pick go while the agent runs; unset reads none. */
  activity?: RunActivity;
  /** Aborted when the run is interrupted, which stops reading the agent's progress. */
  interrupted?: AbortSignal;
  /** Where the container reads its egress IP, from egressIpUrl; null reads none. */
  egressIpUrl: string | null;
  /**
   * A use run's test key values, read where the CLI runs, by variable name: the relay gets them, never the sandbox. A
   * key the setup names that this lacks wasn't set, and leaves the working call Unmeasured.
   */
  testKeyValues?: Record<string, string>;
  /** Only tests set it, to relay a key to a stub on Docker's own network (`DockerRelayOptions`). */
  relayForTests?: Pick<DockerRelayOptions, 'allowPrivateHosts' | 'trustedCa'>;
}

/** Where the relay's CA certificate goes in the sandbox, so setup.sh's trust store update and bundle take it in. */
export const RELAY_CA_ANCHOR =
  '/etc/pki/ca-trust/source/anchors/agentpicks-relay.pem';

export interface SelfRunOutcome {
  runId: string;
  run: SandboxRunResult;
  /** Written only for a run that completed. */
  bundle: WrittenBundle | null;
  /** For a run that failed at the agent, why it stopped (`agentLastWords`); empty otherwise. */
  agentError: string[];
  /** A written use run's success check, as its manifest records it. */
  check?: BundleCheck;
  /**
   * The run's artifact-wide redaction (`redactArtifacts`) of text as it will print (`printedRedactor`), for text
   * rendered from its artifacts: rendering can put back together a secret the artifact held split, as unwrapping a
   * Codex shell command does.
   */
  redact: (text: string) => string;
}

/**
 * Where the egress IP is read from: DevTune's route whose only answer is the caller's address, at the origin of
 * the API root (`usableApiBaseUrl`), so DEVTUNE_API_BASE_URL moves it too. Null with no usable API root.
 */
export function egressIpUrl(apiBaseUrl: string | null): string | null {
  return apiBaseUrl && new URL('/api/public/egress-ip', apiBaseUrl).href;
}

export async function selfRun(input: SelfRunInput): Promise<SelfRunOutcome> {
  const { test, plan, credentials, repository, stage } = input;
  const runId = randomUUID();
  // What a use run's phases run; null when its check has neither the default check nor a command (not_configured).
  // Its test key names and working call join the check's digest, so a keyed run starts a series of its own.
  const definition = input.check
    ? successCheckDefinition(test.environment.slug, input.check.check, {
        keys: [
          ...(input.check.keys ?? []).map((key) => key.name),
          ...(input.check.storedKeys ?? []),
        ],
        workingCall: input.check.workingCall,
      }) || null
    : null;
  const phases: Record<'baseline' | 'after', CheckPhaseRead | null> = {
    baseline: null,
    after: null,
  };
  // Why the after phase couldn't run in its verifier sandbox, which the check's record then gives.
  let unmeasuredReason: string | null = null;
  // A use run's agent finishes the integration: its success check would mostly read half-done work (spec 49 §3.1).
  const earlyStopGraceSec =
    test.intent === 'use'
      ? null
      : AGENT_RUN_LIMITS[plan.agent.kind].earlyStopGraceSec;
  const agentVersion = overlayVersion(
    plan.agent.kind,
    plan.agent.sandboxVersion,
  );
  const job: SandboxRunJob = {
    id: runId,
    environment: test.environment,
    signals: { earlyStop: test.category.earlyStop },
    agent: plan.agent.kind,
    model: plan.model,
    prompt: test.prompt,
    confirmCall: asksForConfirmCall(test.intent, input.check?.workingCall),
    // The version the agent reports on the host, installed over its pin unless it is the pin.
    ...(agentVersion ? { agentVersion } : {}),
    ...(repository
      ? {
          repository: {
            packed: repository.packed,
            install: repository.install,
          },
        }
      : {}),
    architecture: sandboxArchitecture(input.platform),
    selfRun: true,
    agentInstalled: true,
    ...(earlyStopGraceSec !== null ? { earlyStopGraceSec } : {}),
    // The sandbox outlives both check phases too.
    ...(definition
      ? {
          sandboxTimeoutMin:
            SANDBOX_LIFETIME_MIN + checkSandboxMinutes(definition),
        }
      : {}),
  };
  // A use run's test keys: each with the placeholder the agent sees and its value, which only the relay holds.
  const relayKeys: RelayKey[] = (input.check?.keys ?? []).map((key) => {
    const value = input.testKeyValues?.[key.name] || null;
    return { ...key, value, placeholder: testKeyPlaceholder(value) };
  });
  const placeholders = Object.fromEntries(
    relayKeys.map((key) => [key.name, key.placeholder]),
  );
  // The keys' values are redacted wherever the credentials are, in case anything echoes one.
  const secrets = [
    ...credentials.secrets,
    ...relayKeys.flatMap((key) => (key.value ? [key.value] : [])),
  ];
  let relay: DockerRelay | null = null;
  let relayFailed = false;
  const redactMessage = createTraceRedactor(
    Object.fromEntries(secrets.map((value, i) => [`secret${i}`, value])),
    { names: false },
  );
  const context = { imageDigest: '', egressIp: null as string | null };
  const watch =
    input.activity &&
    watchActivity(input.activity, secrets, {
      earlyStop: test.category.earlyStop,
      category: toolCategory(test.category.slug, input.setup?.from),
    });

  const run = await runInSandbox(job, input.provider, {
    configure: () => ({ ...credentials.env, ...placeholders }),
    // Artifacts are redacted together after the run (`redactArtifacts`), since a secret the
    // agent wrote is found by reading all of them; errors and output are redacted here.
    redact: (text, artifact) => (artifact ? text : redactMessage(text)),
    async afterUpload(box) {
      context.egressIp = await readEgressIp(box, input.egressIpUrl);
      for (const endpoint of credentials.endpoints) {
        const result = await box.exec(
          `curl --noproxy '*' --globoff --head --silent --show-error --output /dev/null --max-time 10 --url ${shellQuote(new URL(endpoint.url).origin)}`,
          { timeoutSec: 15 },
        );
        if (result.exitCode !== 0) {
          const reasons: Record<number, string> = {
            6: `could not resolve ${new URL(endpoint.url).hostname}`,
            7: 'could not connect',
            28: 'no answer in 10 s',
            35: 'TLS handshake failed',
            60: 'TLS certificate verification failed',
          };
          const reason =
            reasons[result.exitCode] ??
            (result.stderr.trim().replace(/^curl: \(\d+\)\s*/, '') ||
              `curl exit ${result.exitCode}`);
          const advice =
            result.exitCode === 6
              ? 'Names only your network knows (a LAN, mDNS .local or Tailscale MagicDNS name) may not resolve inside the sandbox: use its IP address instead, and check the sandbox can reach that address.'
              : result.exitCode === 35 || result.exitCode === 60
                ? 'Use a certificate from a publicly trusted CA, or plain HTTP on your network, then try again.'
                : 'Check that the server is running, listens on an address other than 127.0.0.1, and that no firewall blocks the sandbox, then try again.';
          throw new AgentEndpointError(
            `${plan.agent.name}'s ${endpoint.name} (${endpoint.source}) is ${endpoint.url}, and the sandbox can't reach it: ${reason}. ${advice}`,
          );
        }
      }
      context.imageDigest = isDockerSandbox(box) ? await box.imageDigest() : '';
      if (relayKeys.length) {
        const site = isDockerSandbox(box) ? box.relayContext() : null;
        if (!site)
          throw new DockerRelayError(
            'Runs with check.keys need the Docker sandbox, which starts their relay container.',
          );
        stage('Starting the relay for your test keys');
        // The relay lives on through the verifier, whose check is the last to call through it.
        relay = await startDockerRelay(
          definition
            ? {
                ...site,
                expires: site.expires + verifierMinutes(definition) * 60,
              }
            : site,
          {
            keys: relayKeys,
            extraPorts: endpointPorts(credentials.endpoints),
            ...input.relayForTests,
          },
        );
        // Before setup.sh runs, whose trust store update and certificate bundle then take it in.
        await box.writeFile(RELAY_CA_ANCHOR, relay.caCert);
      }
      stage(
        agentStages.settingUp(
          repository ? 'your repository' : test.environment.slug,
          plan.agent.name,
          plan.agent.sandboxVersion,
        ),
      );
    },
    async beforeAgent(box) {
      // What the setup left: a secret it wrote is masked in the steps shown from the first.
      await watch?.learn(box);
      // Before any credential file is in the sandbox, on the untouched test app.
      if (definition) {
        stage('Checking the test app before the agent starts');
        phases.baseline = await runCheckPhase(box, definition, 'baseline');
      }
      // Setup and the baseline ran on the bridge, with no key; from here every connection goes through the relay.
      if (relay) {
        stage('Routing the sandbox through the relay');
        await relay.routeSandbox();
        if (!(await relay.setPhase('agent')))
          throw new DockerRelayError(
            "the relay didn't start the agent's phase",
          );
      }
      for (const file of credentials.files) {
        await box.writeFile(file.path, file.content);
        const chmod = await box.exec(`chmod 600 ${shellQuote(file.path)}`);
        if (chmod.exitCode !== 0)
          throw new Error(
            `restricting ${file.path} failed: ${chmod.stderr.trim()}`,
          );
      }
      if (plan.agent.kind === 'pi' && plan.provider)
        await writePiConfig(
          box,
          piProviderConfig({
            provider: plan.provider,
            model: plan.model,
            baseUrl: piDirectBaseUrl(plan.provider),
            apiKeyEnv:
              plan.provider === 'anthropic'
                ? 'ANTHROPIC_API_KEY'
                : 'OPENAI_API_KEY',
            authHeader: false,
            reasoning: true,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }),
        );
      stage(agentStages.running(plan.agent.name));
    },
    ...(watch ? { watchAgent: watch, interrupted: input.interrupted } : {}),
    afterAgent: () => stage('Collecting what the agent did'),
    invocation: (keyEnv) => agentInvocation(job, keyEnv, plan.modelArg),
    judge: (artifacts) => judgeAgentExit(plan.agent.kind, artifacts),
    // Only after a passed baseline, as a hosted run gates it: a failed or timed-out one already decides the check.
    // The after phase runs in a fresh verifier sandbox from the same image, on the agent's tree alone, and the agent's
    // sandbox is destroyed once its tree is copied there.
    async afterCollect(box) {
      const after =
        definition !== null && phases.baseline?.result.status === 'passed';
      // The agent's calls end here: the relay adds no key and records nothing until the verifier's check starts.
      if (relay) relayFailed ||= !(await relay.setPhase('stopped'));
      if (!after) return;
      const relayed: DockerRelay | null = relay;
      const verified = await runVerifiedCheck({
        agentBox: box,
        provider: input.provider,
        job,
        definition,
        stage,
        ...(relayed
          ? {
              relay: {
                keys: placeholders,
                trust: (verifier) =>
                  verifier.writeFile(RELAY_CA_ANCHOR, relayed.caCert),
                async route(verifier) {
                  const site = isDockerSandbox(verifier)
                    ? verifier.relayContext()
                    : null;
                  try {
                    if (!site)
                      throw new DockerRelayError(
                        "the check's own sandbox isn't a Docker sandbox the relay can route.",
                      );
                    await relayed.routeSandbox(site);
                  } catch (error) {
                    relayFailed = true;
                    throw error;
                  }
                  // A relay left stopped would refuse the check's calls to the keys' hosts.
                  if (!(await relayed.setPhase('check'))) {
                    relayFailed = true;
                    throw new DockerRelayError(
                      "the relay didn't start the check's phase",
                    );
                  }
                },
              },
            }
          : {}),
      });
      phases.after = verified.read;
      unmeasuredReason = verified.unmeasured;
    },
  });
  // The relay outlives the sandbox it served: it is read, then removed with the networks it held.
  let liveCalls: LiveCall[] | null = null;
  if (relay) {
    const relayed: DockerRelay = relay;
    try {
      const read = await relayed.finish();
      relayFailed ||= read.failed;
      liveCalls = read.calls;
    } finally {
      await relayed.destroy().catch((error: unknown) => {
        run.destroyError ??= redactMessage(
          error instanceof Error ? error.message : String(error),
        ).slice(0, 300);
      });
    }
  }

  const redacted = redactArtifacts(run.artifacts, secrets);
  const { artifacts, counts } = redacted;
  // What the run prints is redacted as it will print (`printedRedactor`).
  const redact = printedRedactor(secrets, redacted.written);
  // The run's messages were redacted with the credentials as they arrived; mask the secrets
  // its artifacts show it wrote too. A failed run's artifacts are dropped once they say why the
  // agent stopped.
  const messages = {
    error: run.error && redact(run.error),
    agentTail: run.agentTail && redact(run.agentTail),
    destroyError: run.destroyError && redact(run.destroyError),
  };
  if (run.status !== 'ok')
    return {
      runId,
      run: { ...run, ...messages, artifacts: {} },
      bundle: null,
      agentError:
        run.failedStage === 'agent' ? agentLastWords(artifacts, redact) : [],
      redact,
    };
  const ran = successCheckParts(definition);
  const record = input.check
    ? successCheckRecord(
        definition,
        successCheckOutcome({
          configured: definition !== null,
          ran,
          baseline: phases.baseline,
          after: withRelayRefusals(phases.after, liveCalls),
          change: {
            patch: run.artifacts['diff.patch'] ?? '',
            whole:
              run.artifacts['diff.patch'] !== undefined &&
              run.artifacts['diff-truncated.txt'] === undefined,
          },
          // A refusal from a key's host is a credential wall too, though the host isn't one of your tool's domains.
          brandDomains: [
            ...input.check.brandDomains,
            ...relayKeys.flatMap((key) => key.hosts),
          ],
        }),
      )
    : undefined;
  // The reason names a package or file from the agent's tree, so it is redacted as the run's own text is.
  const check =
    record?.status === 'error' && unmeasuredReason !== null
      ? {
          ...record,
          reason: redact(unmeasuredReason).slice(0, CHECK_REASON_MAX),
        }
      : record;
  const calls =
    liveCalls &&
    (relayFailed
      ? [
          ...liveCalls,
          relayStopped(relayKeys, phases.after ? 'check' : 'agent'),
        ]
      : liveCalls);
  const line = input.check?.workingCall;
  // A key stored in DevTune can't be added here, so it reads as not set, as one missing from the environment does.
  const storedKeys = input.check?.storedKeys ?? [];
  const unsetKeys = [
    ...relayKeys.filter((key) => !key.value).map((key) => key.name),
    ...storedKeys,
  ];
  // A line no key the file defines covers reads Unmeasured: the relay forwards no call to its host. A run whose relay
  // recorded nothing, because the run ended before it started, leaves its working call ungraded, as before.
  const workingCall: BundleWorkingCall | undefined =
    line && (calls || relayKeys.length === 0)
      ? {
          ...line,
          ...gradeWorkingCall({
            calls: calls ?? [],
            line,
            unsetKeys,
            keyHosts: relayKeys.flatMap((key) => key.hosts),
            checkRan:
              phases.after !== null && phases.after.result.status !== 'error',
          }),
          unsetKeys,
          ...(storedKeys.length ? { storedKeys } : {}),
        }
      : undefined;
  const recordedCheck =
    check && workingCall ? { ...check, workingCall } : check;
  const bundle = await writeBundle({
    outDir: input.outDir,
    ignoreOutDir: input.ignoreOutDir,
    manifest: {
      runId,
      runner: input.runner,
      agent: {
        kind: plan.agent.kind,
        version: plan.agent.sandboxVersion,
        model: plan.agent.model,
      },
      host: input.host,
      sandbox: {
        provider: 'docker',
        imageDigest: context.imageDigest,
        egressIp: context.egressIp,
      },
      ...(repository
        ? {
            repository: {
              remoteUrl: repository.remoteUrl,
              commit: repository.commit,
            },
          }
        : {
            stack: {
              slug: test.environment.slug,
              starter: test.environment.starter,
              lockDigest: starterLockDigest(test.environment.starter),
            },
          }),
      request: {
        category: test.category.slug,
        intent: test.intent,
        prompt: run.promptText,
      },
      ...(recordedCheck ? { check: recordedCheck } : {}),
      ...(calls
        ? {
            liveCalls: bundleLiveCalls(calls, input.check?.workingCall ?? null),
          }
        : {}),
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    },
    setup: input.setup,
    earlyStop: test.category.earlyStop,
    artifacts,
    counts,
  });
  return {
    runId,
    run: { ...run, ...messages, artifacts },
    bundle,
    agentError: [],
    ...(recordedCheck ? { check: recordedCheck } : {}),
    redact,
  };
}

/**
 * What `run` prints before the first run of a use run with test keys or a working call: that no key the file defines
 * covers the working call's host, each key the job names as stored in DevTune, which a self-run can't add, the keys
 * it passes to the relay, by name only, and each the setup names that isn't set where it runs. None without either.
 */
export function testKeyLines(
  check: RunCheck | undefined,
  values: Record<string, string>,
): string[] {
  const keys = check?.keys ?? [];
  const set = keys.filter(({ name }) => values[name]).map(({ name }) => name);
  const host = check?.workingCall?.host;
  return [
    ...(host && !keys.some((key) => key.hosts.includes(host))
      ? [
          `The working call's host, ${host}, isn't a host of any key this file defines, so the working call reads Unmeasured.`,
        ]
      : []),
    ...(check?.storedKeys ?? []).map(
      (name) =>
        `${storedKeyNote(name)}${check?.workingCall ? ' The working call reads Unmeasured.' : ''}`,
    ),
    ...(set.length
      ? [
          `Test keys: passes ${set.join(', ')} from your environment to each run's relay container, never to the agent, which sees a placeholder in its place.`,
        ]
      : []),
    ...keys
      .filter(({ name }) => !values[name])
      .map(
        ({ name }) =>
          `${name} isn't set here, so requests to its hosts go without it${check?.workingCall ? ' and the working call reads Unmeasured' : ''}.`,
      ),
  ];
}

/** The ports of the agent's own model endpoints, which the relay passes through beside 80 and 443. */
function endpointPorts(endpoints: AgentCredentials['endpoints']): number[] {
  return endpoints.map(({ url }) => {
    const parsed = new URL(url);
    return Number(parsed.port || (parsed.protocol === 'http:' ? 80 : 443));
  });
}

/**
 * The relay failure a run records when its relay stopped or couldn't vouch for its calls: a live call of no request,
 * so the working call grades null from the bundle as it did here, unless a call met it first.
 */
function relayStopped(
  keys: readonly RelayKey[],
  phase: 'agent' | 'check',
): LiveCall {
  return {
    phase,
    method: null,
    host: keys[0]!.hosts[0]!,
    path: null,
    status: null,
    relayError: 'relay_stopped',
    keyAdded: false,
    at: new Date().toISOString(),
  };
}

/**
 * The live calls a manifest lists: the first `BUNDLE_LIVE_CALLS_MAX`, then the first later call that met the working
 * call and the first later relay failure when those it kept hold none, so the working call grades the same from them.
 */
export function bundleLiveCalls(
  calls: readonly LiveCall[],
  line: WorkingCall | null,
): LiveCall[] {
  const kept = calls.slice(0, BUNDLE_LIVE_CALLS_MAX);
  const later = calls.slice(BUNDLE_LIVE_CALLS_MAX);
  const meets = (call: LiveCall) =>
    line !== null &&
    workingCallPhases(line.counts).includes(call.phase) &&
    meetsWorkingCall(call, line);
  const failed = (call: LiveCall) => call.relayError !== null;
  return [
    ...kept,
    ...[meets, failed].flatMap((wanted) => {
      const found = kept.some(wanted) ? undefined : later.find(wanted);
      return found ? [found] : [];
    }),
  ];
}

/**
 * The container's public address, from one request to `url` made inside it before setup: a plain-text address,
 * surrounding whitespace allowed. Null when it can't be read, an error status (a DevTune without the route answers
 * 404) included, which never fails the run, and null without a request when there is no `url`.
 */
export async function readEgressIp(
  box: Sandbox,
  url: string | null,
): Promise<string | null> {
  if (!url) return null;
  try {
    const r = await box.exec(`curl -fsS --max-time 10 ${shellQuote(url)}`, {
      timeoutSec: 20,
    });
    const ip = r.stdout.trim();
    return r.exitCode === 0 && isIP(ip) !== 0 ? ip : null;
  } catch {
    // The exec itself failed (a docker error); the address stays unknown.
    return null;
  }
}

function isDockerSandbox(box: Sandbox): box is DockerSandbox {
  return 'imageDigest' in box && typeof box.imageDigest === 'function';
}
