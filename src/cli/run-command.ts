/**
 * ABOUTME: The `run`, `upload` and `cleanup` commands, and the run behind `try` (`try-command.ts`): `run` checks a setup and everything a run needs,
 * then tests the coding agent in fresh Docker containers, --concurrency at once (2 where Docker has room, else 1), writing a bundle per
 * completed run and uploading it unless --no-upload or there is no DevTune login here; with --json, every line goes to
 * standard error and one summary (`run-report.ts`) to standard output once the runs end; `upload` sends bundles written earlier; `cleanup`
 * removes Agent Picks containers, their networks, expired orphan networks and images.
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import { shellArg } from '../assets/script';
import {
  DockerSandboxProvider,
  removeSandboxNetworks,
} from '../sandbox/docker';
import type { Sandbox, SandboxProvider } from '../sandbox/provider';
import { flagshipWarning } from '../usage/flagship';
import { planAgent, type AgentPlan } from './agent-plan';
import {
  assertRepositoryRuns,
  assertStackRuns,
  DEFAULT_CONCURRENCY,
  DEFAULT_OUT_DIR,
  parseRunCommand,
  parseUploadArgs,
  type RunPlan,
} from './args';
import { CUSTOM_SETUP_CATEGORY_PREFIX } from './bundle';
import { resolveCredentials } from './credentials';
import {
  devtuneConfigured,
  devtuneLogin,
  devtuneTarget,
  loginSaved,
  stopRenewing,
  type DevtuneTarget,
} from './devtune-login';
import { chooseAgent } from './discover';
import {
  assertDockerCapacity,
  defaultCapacityFallback,
  runsAtOnceMemory,
} from './docker-capacity';
import { assertDockerDiskFree } from './docker-disk';
import {
  BundleError,
  RepositoryRemoteError,
  UploadError,
  UsageError,
} from './errors';
import { RUNNER } from './help';
import {
  agentImageProvider,
  buildCacheLine,
  cleanupDocker,
  removeSessionContainers,
  runRequirements,
  SESSION_LABEL,
  type DockerRun,
} from './image';
import { transcriptLines } from './inspect-command';
import { readTranscript } from './inspect-read';
import { agentpicksInvocation } from './invocation';
import { assertSignedIn } from './login-command';
import type { CliContext } from './main';
import { rememberUpload } from './open-command';
import { quickTryPlan } from './quick-try';
import { describeRepository, readRepository } from './repository';
import type { RunActivity } from './run-activity';
import {
  bundleSize,
  describeBundle,
  describeOutcome,
  hitRateLimit,
  nextStepLine,
} from './run-outcome';
import { runPool, uploadQueue, type QueuedUpload } from './run-pool';
import { runProgress, type RunProgress } from './run-progress';
import { runRenderer } from './run-render';
import { runReport, type RunReport } from './run-report';
import { confirmGuidedRun, planSetupRun, runnableSetup } from './run-setup';
import { ensureSandboxImage } from './sandbox-image';
import { egressIpUrl, selfRun, testKeyLines } from './self-run';
import { linkedBundle, pushArg } from './setup-links';
import { inCi, jsonText } from './terminal-text';
import {
  findBundles,
  readBundle,
  uploadBundle,
  type BundleOnDisk,
  type UploadedRun,
} from './upload';
import type { UploadReport } from './upload-command';

export function docker(ctx: CliContext) {
  const real = new DockerSandboxProvider();
  return (
    ctx.docker ?? {
      version: () => real.dockerVersion(),
      platform: () => real.platform(),
      provider: (image: string, labels: Record<string, string>) =>
        new DockerSandboxProvider({ image, labels, env: ctx.io.env }),
    }
  );
}

export async function runCommand(
  argv: string[],
  ctx: CliContext,
): Promise<number> {
  return runOrTry(
    parseRunCommand(argv, {
      picker: Boolean(ctx.interactive),
      env: ctx.io.env,
    }),
    ctx,
  );
}

/** A parsed `run`, or `try`'s `run --from <common job>` with `tried` set so its lines name `try`. */
export type RunOrTry = ReturnType<typeof parseRunCommand> & { tried?: true };

export async function runOrTry(command: RunOrTry, ctx: CliContext) {
  const flags = command.kind === 'category' ? command.args : command.flags;
  if (!flags.json) return runParsed(command, ctx);
  // Standard output holds only the summary, so there is no status line on it and no question.
  const report = runReport();
  try {
    return await runParsed(
      command,
      { ...ctx, out: ctx.err, status: undefined, interactive: false },
      report,
    );
  } finally {
    // Also when a run throws after the runs started, so the object still says what the runs before it wrote.
    const summary = report.summary();
    if (summary) ctx.out(jsonText(summary, ctx.io.env));
  }
}

async function runParsed(
  command: RunOrTry,
  ctx: CliContext,
  report?: RunReport,
): Promise<number> {
  const flags = command.kind === 'category' ? command.args : command.flags;
  const verbose = Boolean(flags.verbose);
  // AGENTPICKS_NO_UPLOAD, set to anything, is --no-upload on every run.
  if (ctx.io.env.AGENTPICKS_NO_UPLOAD) flags.upload = false;
  // With no DevTune credential here (a project id alone is none), bundles stay on this machine, unless AGENTPICKS_REQUIRE_UPLOAD says the
  // upload was asked for, as the GitHub Action does: then the run refuses as before.
  const signedOut =
    flags.upload &&
    !ctx.io.env.AGENTPICKS_REQUIRE_UPLOAD &&
    !devtuneConfigured(ctx.io);
  if (signedOut) flags.upload = false;
  // A category is a local quick try of the template: it reads, saves and uploads nothing, signed in or out.
  if (command.kind === 'category') {
    // Whether a DevTune login is set up here, not whether this run uploads, picks the step; no network read.
    const keep = templateSetupStep(
      command.args.category,
      ctx.io.env,
      devtuneConfigured(ctx.io),
    );
    // The command the user typed: `try`, or `run --from`.
    const tries = command.tried
      ? `${agentpicksInvocation(ctx.io.env)} try runs a common job`
      : '--from tries a common job';
    if (flags.upload && ctx.io.env.AGENTPICKS_REQUIRE_UPLOAD)
      throw new UsageError(
        `${tries} on this machine and uploads nothing, and AGENTPICKS_REQUIRE_UPLOAD asks for an upload. ${keep}, then run that job. Or pass --no-upload.`,
      );
    flags.upload = false;
    // A kept bundle of a template uploads under no setup, so a category run never suggests upload.
    const { plan, chose } = quickTryPlan(command.args, ctx.cwd, ctx.io);
    return runPlan(plan, ctx, {
      verbose,
      chose,
      kept: `${tries} on this machine and uploads nothing. ${keep}.`,
      report,
    });
  }
  const file = await runnableSetup(command.setup, ctx);
  if (file === null) return 1;
  const plan = await planSetupRun(file, command.flags, ctx);
  return runPlan(plan, ctx, { verbose, signedOut, report });
}

/**
 * How a `--from` run's template keeps its runs under a DevTune setup: a setup file from it, saved to DevTune, which
 * `run <job>` then uploads under; first a sign-in, where no DevTune login is set up.
 */
export function templateSetupStep(
  template: string,
  env: CliContext['io']['env'],
  signedIn: boolean,
) {
  const invocation = agentpicksInvocation(env);
  const init = `${invocation} init --from ${template}`;
  return signedIn
    ? `To keep its runs under a DevTune job, run ${init}, then ${invocation} push`
    : `To keep its runs under a DevTune job, run ${invocation} login, then ${init} and ${invocation} push`;
}

/**
 * Runs each test with each agent, `runs` times, uploading each bundle unless the plan says not to.
 * `kept`, given, is the line that says where the bundles stay in place of the default; `chose`, the line after the
 * tests that says which stack and agent a `--from` run chose. Guided try confirms the plan before starting.
 * `verbose` streams the transcript and image build output, or prints the saved transcript in CI.
 * `signedOut` explains why bundles stay local. `report` tracks runs, writes and uploads for --json.
 */
export async function runPlan(
  plan: RunPlan,
  ctx: CliContext,
  {
    kept,
    chose,
    verbose,
    signedOut = false,
    guided = false,
    report,
  }: {
    kept?: string;
    chose?: string | null;
    verbose: boolean;
    signedOut?: boolean;
    guided?: boolean;
    report?: RunReport;
  },
): Promise<number> {
  // Read once, so every run tests the same commit whatever happens to the checkout meanwhile.
  const repository =
    plan.repo === undefined ? undefined : readRepository(plan.repo, plan.ref);
  const target = plan.upload ? await devtuneTarget(ctx.io, 'run') : null;
  const egressIpLookup = egressIpUrl(target?.baseUrl ?? null);
  // DevTune keys a repository's series by its remote, and refuses an upload without one.
  if (target && repository && repository.remoteUrl === null)
    throw new RepositoryRemoteError(
      `DevTune groups a repository's runs by its remote, and ${repository.root} has none agentpicks can record. Add an origin remote with a network address, or pass --no-upload to keep bundles on this machine.`,
    );
  // A sign-in no longer valid is refused before anything starts; agent_picks.run is checked at upload.
  if (target) await assertSignedIn(target, ctx);
  const agentPlans = plan.agents.map((choice) =>
    planAgent(chooseAgent(ctx.io, choice)),
  );
  const agents = agentPlans.map((agentPlan) => ({
    agentPlan,
    credentials: resolveCredentials(agentPlan, ctx.io),
  }));
  const dockerAccess = docker(ctx);
  const dockerVersion = await dockerAccess.version();
  const platform = await dockerAccess.platform();
  for (const test of plan.tests) assertStackRuns(test.environment, platform);
  if (repository) assertRepositoryRuns(repository.install, platform);
  const outDir = resolve(ctx.cwd, plan.out);
  const { runs } = plan;
  const concurrency = plan.concurrency ?? DEFAULT_CONCURRENCY;
  const cells = agents.flatMap(({ agentPlan, credentials }) =>
    plan.tests.map((test) => ({
      agentPlan,
      checked: credentials,
      test,
      who: `${agentPlan.agent.name} on ${repository ? 'your repository' : test.environment.slug}`,
    })),
  );
  const total = cells.length * runs;
  // How many runs go at once: one at a time prints exactly what it always has, whatever --concurrency says. The
  // default waits on Docker's room, read once the sandbox image is ready: until then nothing printed names a pace.
  let atOnce = Math.min(concurrency, total);
  const pending = plan.concurrency === undefined && atOnce > 1;

  report?.start(outDir, total, Boolean(target));
  ctx.out(`agentpicks ${RUNNER.version}, Docker ${dockerVersion}`);
  for (const { agent } of agentPlans) {
    const model =
      guided && agent.model === 'default'
        ? 'provider default'
        : `${agent.model} (from ${agent.modelSource})`;
    ctx.out(
      `Agent: ${agent.name} ${agent.version} at ${agent.path}${agent.sandboxVersion === agent.version ? '' : `; the sandbox runs the pinned ${agent.sandboxVersion}`}, model ${model}`,
    );
    const warning = flagshipWarning(agent, plan.tests.length * runs, {
      several: agentPlans.length > 1,
    });
    if (warning) ctx.out(warning);
  }
  if (repository)
    for (const line of describeRepository(repository)) ctx.out(line);
  // Several at a time, a Test line's run count is the invocation's only with one test and one agent; otherwise the
  // runs at once go on a line of their own, after every Test line.
  const allOnOneLine = plan.tests.length === 1 && agentPlans.length === 1;
  const pace = pending
    ? ''
    : atOnce > 1
      ? allOnOneLine
        ? `, ${atOnce} at a time`
        : ''
      : runs * agentPlans.length > 1
        ? ', one after another'
        : '';
  for (const test of plan.tests)
    ctx.out(
      `Test: ${plan.setup ? `${plan.setup.record.name} job` : test.category.slug} (${test.intent} request) on ${repository ? 'your repository' : test.environment.slug}, ${runs} run${runs === 1 ? '' : 's'}${agentPlans.length > 1 ? ' per agent' : ''}${pace}`,
    );
  if (chose) ctx.out(chose);
  const together = `${total} runs in all, ${atOnce} at a time.`;
  if (atOnce > 1 && !allOnOneLine && !pending) ctx.out(together);
  for (const { credentials } of agents)
    for (const line of credentials.summary) ctx.out(line);
  // A use run's test keys, read once from this environment and named, never shown.
  const testKeyValues = Object.fromEntries(
    (plan.check?.keys ?? []).flatMap(({ name }) => {
      const value = ctx.io.env[name];
      return value ? [[name, value]] : [];
    }),
  );
  for (const line of testKeyLines(plan.check, testKeyValues)) ctx.out(line);
  // A setup file not linked to DevTune is pushed before its kept runs upload, so they file under its setup.
  const pushFirst =
    plan.setup && plan.setup.record.id === null
      ? `${agentpicksInvocation(ctx.io.env)} push ${pushArg(plan.setup.path, ctx.cwd)}, then `
      : '';
  ctx.out(
    target
      ? `Uploads each bundle to DevTune project ${target.projectId} ${atOnce > 1 ? 'in run order' : 'once written'}.`
      : kept
        ? kept
        : signedOut
          ? `Not signed in to DevTune: bundles stay on this machine. Run ${agentpicksInvocation(ctx.io.env)} login, then ${pushFirst}${agentpicksInvocation(ctx.io.env)} upload ${shellArg(plan.out)} to upload them later.`
          : `Bundles stay on this machine. Run ${pushFirst}${agentpicksInvocation(ctx.io.env)} upload ${shellArg(plan.out)} to upload them later.`,
  );
  ctx.out(runRequirements());
  if (atOnce > 1 && !pending) ctx.out(runsAtOnceMemory());

  if (guided && !(await confirmGuidedRun(ctx))) return 0;

  // Session labels let an interrupt find containers and networks outside the tracked runs.
  const session = randomUUID();
  const builds = new AbortController();
  // CI logs keep what is printed, so they get no live agent text and no streamed Docker output.
  const ci = inCi(ctx.io.env);
  const streamBuilds = verbose && !ci;
  // Each run's sandboxes, once the sandbox image they build on is ready; an interrupt removes the ones made so far.
  const tracked: ReturnType<typeof trackSandboxes>[] = [];
  // Every line a run writes; one at a time, each run's stages on one status line on a terminal, cleared before the
  // run prints anything else.
  const renderer = (concurrency: number) =>
    runRenderer(ctx, {
      concurrency,
      total,
      width: Math.max(...cells.map(({ who }) => who.length)),
    });
  let render = renderer(atOnce);
  const { progress } = render;
  // Once interrupted, nothing new starts: the interrupt exits the process when its containers are gone.
  let interrupted = false;
  const halted = async () => {
    if (interrupted) await new Promise<never>(() => {});
  };
  const interrupt = () => {
    interrupted = true;
    // A sandbox step still finishing while the containers go can't restart the status line.
    render.cancel();
    ctx.err(
      atOnce > 1
        ? "Stopping: removing the runs' sandboxes. No bundle written for a run still going."
        : "Stopping: removing the run's sandbox. No bundle written.",
    );
    // An upload still going could start renewing the sign-in, and exiting mid-renewal would lose
    // the rotated refresh token: none starts from here, and one already started is saved first.
    stopRenewing();
    void cancelSandboxes(tracked, builds, session, dockerAccess.run).finally(
      async () => {
        await loginSaved();
        process.exit(130);
      },
    );
  };
  process.once('SIGINT', interrupt);
  let written = 0;
  let uploaded = 0;
  let lastBundle: string | null = null;
  let rateLimited = false;
  try {
    const image = await ensureSandboxImage({
      version: RUNNER.version,
      platform,
      dockerfileDir: ctx.dockerfileDir,
      readFile: ctx.io.readFile,
      env: ctx.io.env,
      run: dockerAccess.run,
      build: dockerAccess.build,
      // A disk too full for any run refuses before a pull or build no run could use.
      before: async (step) => {
        await assertDockerDiskFree({
          dockerfileDir: ctx.dockerfileDir,
          platform,
          session,
          env: ctx.io.env,
          ...(dockerAccess.run ? { run: dockerAccess.run } : {}),
        });
        await halted();
        // Docker's pull output is never shown. A streaming build's is the progress, on stderr, where a status line
        // would garble it.
        if (step === 'pull') progress.stage('Pulling the sandbox image');
        else if (streamBuilds) progress.stop();
        else progress.stage('Building the sandbox image');
      },
      notice: (line) => {
        progress.stop();
        ctx.out(line);
      },
      verbose: streamBuilds,
      signal: builds.signal,
      // Stopped by an interrupt, the pull's or build's failure is the interrupt's, which exits on its own.
    }).catch(async (error) => {
      await halted();
      throw error;
    });
    progress.stop();
    if (image.source === 'built')
      ctx.out(`Built the sandbox image ${image.tag}.`);
    if (image.source === 'pulled')
      ctx.out(`Pulled the sandbox image ${image.tag} from ghcr.io.`);
    if (image.removed.length > 0)
      ctx.out(`Removed older sandbox images: ${image.removed.join(', ')}.`);
    const capacity = {
      runs: total,
      image: image.tag,
      platform,
      session,
      agents: agentPlans.map(({ agent }) => agent),
      ...(dockerAccess.run ? { run: dockerAccess.run } : {}),
    };
    if (pending) {
      const fallback = await defaultCapacityFallback(capacity);
      await halted();
      ctx.out(fallback ?? `${together} ${runsAtOnceMemory()}`);
      if (fallback) {
        atOnce = 1;
        render.stop();
        render = renderer(1);
      }
    } else if (atOnce > 1) {
      await assertDockerCapacity({ concurrency, ...capacity });
      await halted();
    }
    // One image build per agent and version, shared by all of its runs. Several runs at a time, Docker's build output
    // isn't streamed, since it would go around the renderer.
    const images = new Map<string, ReturnType<typeof agentImageProvider>>();
    const sandboxes = ({ agent }: AgentPlan, stage: RunProgress['stage']) => {
      const key = `${agent.kind}\0${agent.sandboxVersion}`;
      const forRun =
        images.get(key) ??
        agentImageProvider({
          env: ctx.io.env,
          sandbox: image.tag,
          agent,
          platform,
          run: dockerAccess.run,
          build: dockerAccess.build,
          signal: builds.signal,
          verbose: streamBuilds && atOnce === 1,
          provider: (tag) =>
            dockerAccess.provider(tag, { [SESSION_LABEL]: session }),
        });
      images.set(key, forRun);
      const each = trackSandboxes(forRun(stage));
      tracked.push(each);
      return each.provider;
    };
    // The agent's latest step on the status line and, with --verbose, every step as a line of its own. In CI no
    // step is shown live: --verbose prints the bundle's redacted transcript once the run is written.
    const activity = (shown: RunProgress): RunActivity =>
      ci
        ? { pickSeen: shown.pickSeen }
        : {
            step(lines, status) {
              shown.step(status);
              if (verbose) for (const line of lines) shown.line(`    ${line}`);
            },
            started: shown.step,
            pickSeen: shown.pickSeen,
          };
    const uploads = uploadQueue();
    const queue = cells.flatMap((cell) =>
      Array.from({ length: runs }, () => cell),
    );
    // A refusal would refuse every later run's bundle too, so no further runs start. An interrupt parks every
    // worker at `halted` instead, until the interrupt exits the process.
    await runPool(
      queue,
      atOnce,
      async ({ agentPlan, checked, test, who }, index) => {
        // Several at a time, an interrupted invocation starts nothing more, not even a run's header.
        if (atOnce > 1) await halted();
        const view = render.view(index + 1, who);
        let upload: QueuedUpload | null = null;
        try {
          view.out('');
          view.out(`Run ${index + 1} of ${total}`);
          if (cells.length > 1) view.out(`  ${who}`);
          // Only the first run uses the credentials checked before Docker; a sign-in can lapse by any later run,
          // another agent's first included. One that can't be read fails that run alone.
          let runCredentials = checked;
          try {
            if (index > 0)
              runCredentials = resolveCredentials(agentPlan, ctx.io);
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            view.out(
              `  Failed reading ${agentPlan.agent.name}'s credentials: ${error.message}`,
            );
            view.out('  No bundle written.');
            return;
          }
          await halted();
          const outcome = await selfRun({
            test,
            setup: plan.setup?.record,
            ...(plan.check ? { check: plan.check } : {}),
            plan: agentPlan,
            credentials: runCredentials,
            repository,
            provider: sandboxes(agentPlan, view.progress.stage),
            outDir,
            ignoreOutDir: outDir === resolve(ctx.cwd, DEFAULT_OUT_DIR),
            runner: RUNNER,
            host: { os: ctx.io.platform, arch: ctx.io.arch },
            platform,
            stage: view.progress.stage,
            activity: activity(view.progress),
            interrupted: builds.signal,
            egressIpUrl: egressIpLookup,
            ...(plan.check?.keys?.length ? { testKeyValues } : {}),
          }).finally(async () => {
            view.progress.stop();
            // Several at a time, a run the interrupt ended (its container removed under it) prints nothing more.
            if (atOnce > 1) await halted();
          });
          const transcript = outcome.run.artifacts['transcript.jsonl'];
          // Redacted again once rendered, which can put back together a secret the transcript held split.
          if (ci && verbose && transcript !== undefined)
            for (const line of outcome
              .redact(transcriptLines(readTranscript(transcript)).join('\n'))
              .split('\n'))
              view.out(`    ${line}`);
          // Redacted again as printed: a pick folded to one line can put back together a secret it held split.
          for (const line of describeOutcome(outcome, {
            agent: agentPlan.agent.name,
            version: agentPlan.agent.sandboxVersion,
          }))
            view.out(outcome.redact(line));
          const { bundle } = outcome;
          if (!bundle) {
            rateLimited ||= hitRateLimit(outcome.agentError);
            // A run that wrote no bundle may mean Docker has gone: if so, its error ends the invocation once the
            // other runs settle, and no further run starts.
            if (atOnce > 1) await dockerAccess.version();
            return;
          }
          written++;
          lastBundle = bundle.dir;
          report?.written(index, bundle.dir);
          if (!target) return;
          const shown = { ...ctx, out: view.out, err: view.err };
          upload = {
            send: async () => {
              const sent = await uploadPrinted(bundle.dir, target, shown);
              if (sent) {
                uploaded++;
                report?.uploaded();
              }
              return sent !== null;
            },
            kept: () => view.err(keptLine(bundle.dir, ctx.io.env)),
          };
        } finally {
          view.done();
          await uploads.settle(index, upload);
        }
      },
      uploads.refused,
    );
    // Several at a time, the last runs the interrupt ended leave no summary behind it.
    if (atOnce > 1) await halted();
  } finally {
    render.stop();
    process.removeListener('SIGINT', interrupt);
  }
  ctx.out('');
  ctx.out(
    `${written} of ${total} run${total === 1 ? '' : 's'} written to ${outDir}`,
  );
  if (target) ctx.out(`${uploaded} uploaded to DevTune.`);
  // One at a time, the runs already went one after another.
  if (rateLimited && atOnce > 1)
    ctx.out('Some runs hit a rate limit. Run again with --concurrency 1.');
  if (lastBundle)
    ctx.out(nextStepLine(plan.out, lastBundle, ctx.io.env, guided));
  return written === total && (!target || uploaded === written) ? 0 : 1;
}

/**
 * Uploads one bundle and prints where it went; on a refusal, prints DevTune's message and how to
 * send the bundle later. Resolves to the upload, or null when refused. `local`, given by plain `upload`, is the bundle's
 * size for the line that says it uploaded, which then names the run by its first 8 characters, as results and inspect
 * do; `run` and `upload --verbose` name it in full.
 */
async function uploadPrinted(
  dir: string,
  target: DevtuneTarget,
  ctx: CliContext,
  bundle?: BundleOnDisk,
  local?: string,
): Promise<UploadedRun | null> {
  try {
    const sent = await uploadBundle(bundle ?? readBundle(dir), target);
    ctx.out(
      `  Uploaded run ${local ? `${sent.runId.slice(0, 8)} (${local})` : sent.runId} to DevTune${sent.analysis ? `; analysis ${sent.analysis}` : ''}.`,
    );
    // The API address needs the key, so it is printed only where DevTune names no page to open.
    ctx.out(
      sent.webUrl
        ? `  View in DevTune: ${sent.webUrl}`
        : `  Upload status: ${sent.statusUrl}`,
    );
    rememberUpload(dir, sent, target.baseUrl, ctx);
    return sent;
  } catch (error) {
    // A bundle that fails its own checks fails the same way on every retry, so it gets no retry hint.
    if (error instanceof BundleError) {
      ctx.err(error.message);
      return null;
    }
    if (!(error instanceof UploadError)) throw error;
    ctx.err(error.message);
    ctx.err(keptLine(dir, ctx.io.env));
    return null;
  }
}

/** What to do with a bundle left on this machine because its upload was refused. */
function keptLine(dir: string, env: CliContext['io']['env']): string {
  return `Bundle kept in ${dir}. Run ${agentpicksInvocation(env)} upload ${shellArg(dir)} to upload it later.`;
}

/**
 * `upload`'s bundles, each printed as it goes; with `report` (`upload --json`), each bundle's lines go to it instead.
 * On a terminal without `report`, a status line shows each bundle while it uploads, with its place in the batch when
 * there are several, cleared before its outcome prints.
 */
export async function uploadBundles(
  { dir: given, verbose }: ReturnType<typeof parseUploadArgs>,
  ctx: CliContext,
  report?: UploadReport,
): Promise<number> {
  const shown = report?.ctx ?? ctx;
  const dirs = findBundles(resolve(ctx.cwd, given), ctx.io.env);
  // Refuse a missing or unusable local sign-in before checking any setup links.
  devtuneLogin(ctx.io);
  let target: DevtuneTarget | undefined;
  let uploaded = 0;
  const status = report ? undefined : ctx.status;
  const progress = status && runProgress({ out: ctx.out, status });
  for (const [index, dir] of dirs.entries()) {
    report?.start(dir);
    // One bundle that fails its checks is reported and skipped, so the rest of an --out directory still uploads.
    let bundle: BundleOnDisk;
    try {
      bundle = readBundle(dir);
    } catch (error) {
      if (!(error instanceof BundleError)) throw error;
      shown.err(error.message);
      continue;
    }
    // A linked setup's bundle uploads under its DevTune job; a custom setup's from before bundles recorded
    // what their file said names no DevTune category, so it can't upload.
    const { category } = bundle.manifest.request;
    let linked: BundleOnDisk | null;
    try {
      linked = await linkedBundle(bundle, report?.linking ?? ctx);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      shown.err(error.message);
      continue;
    }
    if (linked) bundle = linked;
    else if (category.startsWith(CUSTOM_SETUP_CATEGORY_PREFIX)) {
      shown.err(
        `${bundle.manifest.runId.slice(0, 8)} is a run of your own job ${bundle.setup?.name ?? category.slice(CUSTOM_SETUP_CATEGORY_PREFIX.length)}, which isn't linked to a DevTune job. Run ${agentpicksInvocation(ctx.io.env)} push to save the job to DevTune, then run it again.`,
      );
      continue;
    }
    if (!target) {
      target = await devtuneTarget(ctx.io);
      await assertSignedIn(target, ctx, { uploading: true });
    }
    if (verbose) for (const line of describeBundle(bundle)) ctx.out(line);
    const local = verbose ? undefined : bundleSize(bundle);
    // In a batch, the status line names the bundle's place among all the directory's bundles, as the closing count does.
    const details = [
      dirs.length > 1 && `${index + 1} of ${dirs.length}`,
      local,
    ].filter(Boolean);
    progress?.stage(
      `Uploading run ${bundle.manifest.runId.slice(0, 8)}${details.length ? ` (${details.join(', ')})` : ''}`,
    );
    const cleared = progress
      ? {
          ...shown,
          out: (line: string) => (progress.stop(), shown.out(line)),
          err: (line: string) => (progress.stop(), shown.err(line)),
        }
      : shown;
    const sent = await uploadPrinted(
      dir,
      target,
      cleared,
      bundle,
      local,
    ).finally(() => progress?.stop());
    if (sent) report?.sent(sent);
    if (sent) uploaded++;
  }
  if (dirs.length > 1 && !report)
    ctx.out(`${uploaded} of ${dirs.length} bundles uploaded to DevTune.`);
  return uploaded === dirs.length ? 0 : 1;
}

export async function cleanupCommand(ctx: CliContext): Promise<number> {
  const dockerAccess = docker(ctx);
  await dockerAccess.version();
  const removed = await cleanupDocker(dockerAccess.run, ctx.io);
  ctx.out(
    `Removed ${removed.containers.length} container${removed.containers.length === 1 ? '' : 's'} and ${removed.images.length} image${removed.images.length === 1 ? '' : 's'}${removed.images.length ? `: ${removed.images.join(', ')}` : ''}.`,
  );
  const cache = buildCacheLine(removed.buildCacheBytes);
  if (cache) (cache.error ? ctx.err : ctx.out)(cache.line);
  return 0;
}

/**
 * Removes every sandbox an interrupted invocation made: stops an agent image build in progress (`builds`), then
 * removes the ones it tracked for each agent (waiting for any still being created), then any other container
 * or network carrying its session label.
 */
export async function cancelSandboxes(
  tracked: ReturnType<typeof trackSandboxes>[],
  builds: AbortController,
  session: string,
  run?: DockerRun,
): Promise<void> {
  // First, or waiting for a creation would wait for its build to finish.
  builds.abort();
  await Promise.all(tracked.map((each) => each.destroyAll()));
  await removeSessionContainers(session, run);
  await removeSandboxNetworks(
    { sessionLabel: `${SESSION_LABEL}=${session}` },
    run,
  );
}

/**
 * The provider, recording every sandbox from the moment its creation starts until its destroy
 * succeeds, so an interrupt can remove it: `destroyAll` waits for creations in flight, then
 * destroys every sandbox still recorded, including one whose own destroy failed or is running.
 */
export function trackSandboxes(inner: SandboxProvider) {
  const creating = new Set<Promise<Sandbox>>();
  const live = new Set<Sandbox>();
  const provider: SandboxProvider = {
    name: inner.name,
    create(options) {
      const created = inner.create(options).then((box) => {
        const tracked: Sandbox = {
          ...box,
          async destroy() {
            await box.destroy();
            live.delete(tracked);
          },
        };
        live.add(tracked);
        return tracked;
      });
      creating.add(created);
      void Promise.allSettled([created]).then(() => creating.delete(created));
      return created;
    },
    get: (id) => inner.get(id),
  };
  return {
    provider,
    async destroyAll() {
      await Promise.allSettled([...creating]);
      return Promise.allSettled([...live].map((box) => box.destroy()));
    },
  };
}
