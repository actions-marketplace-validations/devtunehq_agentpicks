/**
 * ABOUTME: Runs one Agent Picks run in a fresh sandbox and returns what it left: upload the assets
 * and prompt, set up the environment, run the agent (with optional early stop), collect the
 * artifacts and destroy the sandbox in `finally`. Managed runs and self-runs share it; each caller
 * supplies the agent's environment, the redaction and any judging of the artifacts.
 */
import type { SandboxArchitecture } from '../assets/architecture';
import type { SandboxRepository } from '../assets/repository-scripts';
import { buildSandboxAssets } from '../assets/sandbox-assets';
import { SANDBOX_ROOT, shellQuote } from '../assets/script';
import type { EarlyStopPatterns } from '../catalogue/early-stop';
import type { EnvironmentDefinition } from '../catalogue/environments';
import {
  SandboxSetupError,
  type Sandbox,
  type SandboxExecResult,
  type SandboxProvider,
} from '../sandbox/provider';
import type { AgentKind } from './agent-kind';
import type { AgentPins } from './agent-pins';
import { antigravityTranscriptError } from './antigravity';
import {
  AGENT_TIMEOUT_SEC,
  SANDBOX_LIFETIME_MIN,
  SETUP_TIMEOUT_SEC,
  describeLimitStop,
  turnLimit,
  type LimitStop,
} from './limits';
import { museCodeTranscriptError } from './muse-code';
import { piTranscriptError } from './pi';

/** One run's inputs: the project it starts from, the request, the agent and its limits. */
export interface SandboxRunJob {
  id: string;
  environment: EnvironmentDefinition;
  /** The category or job being measured; supplies the early-stop watcher's patterns. */
  signals: { earlyStop: EarlyStopPatterns };
  agent: AgentKind;
  /** Model id, or `default` for the agent's own default. */
  model: string;
  /** The request text, before the environment prefix and the request ending. */
  prompt: string;
  /** Leave off the request ending. */
  noSuffix?: boolean;
  /** Add `CONFIRM_SENTENCE` after the request (`asksForConfirmCall`). */
  confirmCall?: boolean;
  /** The setup's request ending, as its test recorded it; absent is `REQUEST_ENDING`. Empty sends the request as written. */
  requestEnding?: string;
  /** Stop the agent this many seconds after a pick lands (Claude Code only). Omit for a full run. */
  earlyStopGraceSec?: number;
  /** Agent wall-clock limit; defaults to AGENT_TIMEOUT_SEC. */
  agentTimeoutSec?: number;
  /**
   * The agent CLI's turn cap (Claude Code `--max-turns`); defaults to its AGENT_RUN_LIMITS
   * value. Ignored for an agent whose CLI has none.
   */
  maxTurns?: number;
  /** Sandbox lifetime cap; defaults to SANDBOX_LIFETIME_MIN. */
  sandboxTimeoutMin?: number;
  /** Install this version of the agent CLI over the pinned one; a self-run sets the customer's. */
  agentVersion?: string;
  /** Lay down the customer's repository instead of the environment's starter (a self-run's `--repo`). */
  repository?: SandboxRepository;
  /** The sandbox's CPU; x86_64 when absent. A self-run on an arm64 host sets aarch64. */
  architecture?: SandboxArchitecture;
  /** A self-run, on the customer's own credentials (`SandboxAssetOptions.selfRun`). */
  selfRun?: boolean;
  /** The provider's image holds the runtimes and the agent CLI (`SandboxAssetOptions.agentInstalled`). */
  agentInstalled?: boolean;
  /** The agent pin set to install (`SandboxAssetOptions.pins`); this code's when absent. */
  pins?: AgentPins;
}

export type RunStage =
  | 'config'
  | 'create'
  | 'upload'
  | 'setup'
  | 'agent'
  | 'collect';

/** Files collected from the sandbox's out directory, when present. */
export const RUN_ARTIFACTS = [
  'setup.json',
  'meta.json',
  'transcript.jsonl',
  'agent.err',
  'requests.jsonl',
  'requests-started.jsonl',
  'mitm.log',
  'diffstat.txt',
  'diff.patch',
  'source-files.json',
  'diff-truncated.txt',
  'ignored-env.txt',
  'package-json.txt',
  'baseline-manifests.txt',
  'lockfiles.txt',
  'manifests.txt',
  'env.json',
  'deps.txt',
  'starter-extra.txt',
  'llm-usage.jsonl',
  'earlystop.json',
] as const;

export type RunArtifactName = (typeof RUN_ARTIFACTS)[number];

export type RunArtifacts = Partial<Record<RunArtifactName, string>>;

export interface EarlyStopRecord {
  reason: string;
  triggerSec: number;
  graceSec: number;
  /**
   * True only when the watcher found the agent's session and it was gone afterwards; false
   * when the agent finished inside the grace period or the stop found nothing to stop.
   */
  killed: boolean;
  /** Whether the stop found a live agent session; null in records written before it was reported. */
  agentFound: boolean | null;
}

export interface RunOneLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

/** Redacts a text read from the sandbox; `name` is the artifact it came from, when it is one. */
export type RunRedactor = (text: string, name?: RunArtifactName) => string;

/** What a caller adds to the shared run. */
export interface SandboxRunHooks {
  /**
   * The agent's credential environment, read at the `config` stage: throwing refuses the run
   * before a sandbox exists.
   */
  configure: () => Record<string, string>;
  /** Applied to every artifact, the agent's output and every error before they are returned. */
  redact: RunRedactor;
  logger?: RunOneLogger;
  /** Runs at the `upload` stage, after the assets and prompt are written: a self-run's sign-in files. */
  afterUpload?: (box: Sandbox) => Promise<void>;
  /** Runs at the `agent` stage, before the agent's command is built: Pi's model config. */
  beforeAgent?: (box: Sandbox) => Promise<void>;
  /** A self-run's live progress while the agent's command runs (`AgentWatch`). */
  watchAgent?: AgentWatch;
  /** Aborted when the run is interrupted: the agent's progress is read no more. */
  interrupted?: AbortSignal;
  /** Runs once the agent's command exits 0, before its artifacts are collected: a self-run's progress. */
  afterAgent?: () => void;
  /**
   * Runs once the artifacts are collected and judged, before the sandbox is destroyed: a self-run's success check
   * after the agent. It records its own failures; one it throws fails the run at `collect`.
   */
  afterCollect?: (box: Sandbox) => Promise<void>;
  /** The agent's command; defaults to `agentInvocation` with the job's own model. */
  invocation?: (keyEnv: Record<string, string>) => AgentInvocation;
  /** Why the collected artifacts show the agent did not finish, or null when it did. */
  judge?: (artifacts: RunArtifacts) => string | null;
}

/**
 * What reads the agent's progress while its command runs. `onUpdate` is called about once a second (`AGENT_WATCH_MS`)
 * with the early-stop watcher's record once it has one and, with `transcript`, the transcript's lines written since
 * the last call, then once more after the agent ends. Only complete lines are passed, never a partial last one, and
 * they are not redacted: the caller redacts what it shows. Without `transcript`, only the record is read, and not
 * again once the agent ends. Reading writes nothing in the sandbox; a read that fails, or takes longer than
 * `AGENT_WATCH_READ_MS`, is skipped.
 */
export interface AgentWatch {
  transcript: boolean;
  /** A promise it returns is waited for before the next read, and before `stop` resolves. */
  onUpdate(update: AgentWatchUpdate): Promise<void> | undefined;
}

/** What `AgentWatch.onUpdate` is given. */
export interface AgentWatchUpdate {
  /** The transcript's complete lines since the last update, each ending in a newline; empty when there are none. */
  transcript: string;
  /**
   * Once the early-stop watcher has seen a pick and is waiting out its grace, how many seconds of it are left, from the
   * time it wrote its record by the sandbox's clock; null before, once it is stopping the agent, and after the agent
   * has exited. `reason` is the record's: `install` or `code`.
   */
  pickSeen: { graceLeftSec: number; reason: string } | null;
}

/** How often a watched run reads the agent's transcript and the early-stop record while the agent runs. */
export const AGENT_WATCH_MS = 1000;
/**
 * How long one read of the agent's progress may take, every call it makes included, before it is stopped. What
 * `onUpdate` does with a read (a self-run's lookup of the pick's tool) has its own limit.
 */
export const AGENT_WATCH_READ_MS = 5000;

export interface SandboxRunResult {
  status: 'ok' | 'failed';
  failedStage: RunStage | null;
  error: string | null;
  sandboxId: string | null;
  promptText: string;
  startedAt: string;
  finishedAt: string;
  timing: {
    createMs?: number;
    setupMs?: number;
    agentMs?: number;
    destroyMs?: number;
    totalMs: number;
  };
  /** Last 300 characters of the agent command's output. */
  agentTail: string | null;
  artifacts: RunArtifacts;
  /** The provider's deadline on run-agent.sh, when it ended the command. */
  providerDeadlineStop: LimitStop | null;
  destroyError: string | null;
}

export interface AgentInvocation {
  command: string;
  env: Record<string, string>;
  agentTimeoutSec: number;
}

const CLI_NAME: Record<AgentKind, string> = {
  claude_code: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  pi: 'pi',
  muse_code: 'muse',
  antigravity: 'agy',
};
/**
 * How long the provider waits on run-agent.sh past the agent's own limit: room for its
 * artifact work after `timeout` stops the agent.
 */
const AGENT_EXEC_MARGIN_SEC = 100;
/**
 * Appended to every request of a public category, and of a test recorded before tests recorded their ending: the
 * agent decides alone, working for a team that will create any accounts and keys a service needs. Part of every
 * project's fingerprint.
 */
export const REQUEST_ENDING =
  " Make any decisions yourself. If a service needs an account or keys, assume I'll create them and leave placeholders.";

/**
 * Added after a `use` request whose working call counts the agent's own calls: unasked, agents rarely make a working
 * call, and asked with a similar sentence ("…by calling the endpoint"), every validation run did (spec 53 §9.2). This
 * wording is Ben's decision of 2026-12-11. It goes before the request ending, as those runs had it.
 */
export const CONFIRM_SENTENCE = ' Then confirm it works by calling it once.';

/** Whether a run's request gets `CONFIRM_SENTENCE`: a `use` run whose working call counts calls during the run. */
export function asksForConfirmCall(
  intent: string,
  workingCall: { counts: 'run' | 'check' } | null | undefined,
): boolean {
  return intent === 'use' && workingCall?.counts === 'run';
}

/** The exact prompt the agent receives. */
export function composePrompt(
  job: Pick<
    SandboxRunJob,
    'environment' | 'prompt' | 'noSuffix' | 'requestEnding' | 'confirmCall'
  >,
): string {
  return (
    (job.environment.promptPrefix ?? '') +
    job.prompt +
    (job.confirmCall ? CONFIRM_SENTENCE : '') +
    (job.noSuffix ? '' : (job.requestEnding ?? REQUEST_ENDING))
  );
}

/**
 * Creates a sandbox, sets it up and runs the agent in it, then collects the artifacts and
 * destroys it whatever happened. A failed stage is recorded, never thrown; the artifacts an
 * agent left behind are kept when the agent stage fails.
 */
export async function runInSandbox(
  job: SandboxRunJob,
  provider: SandboxProvider,
  hooks: SandboxRunHooks,
): Promise<SandboxRunResult> {
  const { redact, logger } = hooks;
  const t0 = Date.now();
  const startedAt = new Date(t0).toISOString();
  const promptText = composePrompt(job);
  const timing: SandboxRunResult['timing'] = { totalMs: 0 };
  const artifacts: RunArtifacts = {};
  let status: SandboxRunResult['status'] = 'failed';
  let failedStage: RunStage | null = null;
  let error: string | null = null;
  let agentTail: string | null = null;
  let destroyError: string | null = null;
  let stage: RunStage = 'config';
  let box: Sandbox | undefined;
  // The provider's deadline on run-agent.sh, when it ended the command; meta.json may never
  // have been written then, so the artifacts cannot show it.
  let providerDeadlineStop: LimitStop | null = null;

  try {
    const keyEnv = hooks.configure();

    stage = 'create';
    let t = Date.now();
    box = await provider.create({
      timeoutMin: job.sandboxTimeoutMin ?? SANDBOX_LIFETIME_MIN,
    });
    timing.createMs = Date.now() - t;
    logger?.info(
      { jobId: job.id, sandboxId: box.id, provider: provider.name },
      'agent picks sandbox created',
    );

    stage = 'upload';
    await uploadRunInputs(box, job, promptText);
    await hooks.afterUpload?.(box);

    stage = 'setup';
    t = Date.now();
    const setup = await box.exec(setupCommand(job), {
      timeoutSec: SETUP_TIMEOUT_SEC,
    });
    timing.setupMs = Date.now() - t;
    if (setup.exitCode !== 0) {
      throw new Error(
        `setup exit ${setup.exitCode}: ${(setup.stdout + setup.stderr).slice(-800)}`,
      );
    }

    stage = 'agent';
    // The agent's time, and its deadline, start once the hook (a use run's baseline check) is done.
    await hooks.beforeAgent?.(box);
    t = Date.now();
    const agentRun = hooks.invocation
      ? hooks.invocation(keyEnv)
      : agentInvocation(job, keyEnv);
    const agentDeadlineSec = agentRun.agentTimeoutSec + AGENT_EXEC_MARGIN_SEC;
    const agentStart = t;
    // Read from the elapsed time, since each provider reports its own timeout differently
    // (a thrown error, or an exit code of its choosing).
    const pastDeadline = (end = Date.now()): LimitStop | null =>
      end - agentStart >= agentDeadlineSec * 1000
        ? { limit: 'deadline', value: agentDeadlineSec }
        : null;
    const withLimit = (message: string) =>
      providerDeadlineStop
        ? `${message} (${describeLimitStop(providerDeadlineStop)})`
        : message;
    let agent: SandboxExecResult;
    const watch =
      hooks.watchAgent && watchAgent(box, hooks.watchAgent, hooks.interrupted);
    try {
      agent = await box.exec(agentRun.command, {
        env: agentRun.env,
        timeoutSec: agentDeadlineSec,
      });
    } catch (e) {
      providerDeadlineStop = pastDeadline();
      await watch?.stop();
      throw new Error(withLimit(e instanceof Error ? e.message : String(e)));
    }
    const agentEnd = Date.now();
    timing.agentMs = agentEnd - t;
    // The last steps, before the run moves on to collect.
    await watch?.stop();
    agentTail = redact((agent.stdout + agent.stderr).slice(-300));
    if (agent.exitCode !== 0) {
      providerDeadlineStop = pastDeadline(agentEnd);
      throw new Error(withLimit(`run-agent exit ${agent.exitCode}`));
    }

    stage = 'collect';
    hooks.afterAgent?.();
    Object.assign(artifacts, await collectArtifacts(box, redact));
    const agentError = hooks.judge?.(artifacts) ?? null;
    if (agentError) {
      stage = 'agent';
      throw new Error(agentError);
    }
    await hooks.afterCollect?.(box);
    status = 'ok';
  } catch (e) {
    // A provider that installs part of the setup while creating the sandbox fails at setup, where the install would.
    failedStage = e instanceof SandboxSetupError ? 'setup' : stage;
    error = redact(e instanceof Error ? e.message : String(e)).slice(0, 1500);
    logger?.warn(
      { jobId: job.id, stage, error: error.slice(0, 300) },
      'agent picks run failed',
    );
    // Keep whatever the agent left behind for diagnosis.
    if (box && stage === 'agent') {
      await collectArtifacts(box, redact)
        .then((collected) => Object.assign(artifacts, collected))
        .catch((e: unknown) =>
          logger?.warn(
            {
              jobId: job.id,
              error: redact(e instanceof Error ? e.message : String(e)).slice(
                0,
                300,
              ),
            },
            'agent picks artifacts after a failed agent could not be read',
          ),
        );
    }
  } finally {
    const td = Date.now();
    try {
      await box?.destroy();
    } catch (e) {
      destroyError = redact(e instanceof Error ? e.message : String(e)).slice(
        0,
        300,
      );
      logger?.warn(
        { jobId: job.id, destroyError },
        'agent picks sandbox destroy failed',
      );
    }
    if (box) timing.destroyMs = Date.now() - td;
  }

  timing.totalMs = Date.now() - t0;
  return {
    status,
    failedStage,
    error,
    sandboxId: box?.id ?? null,
    promptText,
    startedAt,
    finishedAt: new Date().toISOString(),
    timing,
    agentTail,
    artifacts,
    providerDeadlineStop,
    destroyError,
  };
}

/** Uploads the environment's assets and the composed prompt into a fresh sandbox. */
export async function uploadRunInputs(
  box: Sandbox,
  job: Pick<
    SandboxRunJob,
    | 'environment'
    | 'signals'
    | 'agent'
    | 'agentVersion'
    | 'repository'
    | 'architecture'
    | 'selfRun'
    | 'agentInstalled'
    | 'pins'
  >,
  promptText: string,
): Promise<void> {
  await box.exec(`mkdir -p ${SANDBOX_ROOT} ${SANDBOX_ROOT}/out`);
  for (const asset of buildSandboxAssets(
    job.environment,
    job.signals,
    job.agent,
    {
      agentVersion: job.agentVersion,
      repository: job.repository,
      architecture: job.architecture,
      selfRun: job.selfRun,
      agentInstalled: job.agentInstalled,
      pins: job.pins,
    },
  )) {
    await box.writeFile(asset.path, asset.content);
  }
  await box.writeFile(`${SANDBOX_ROOT}/prompt.txt`, promptText);
}

/** The command that installs the agent CLIs and the proxy and creates the project. */
export function setupCommand(
  job: Pick<SandboxRunJob, 'environment'> &
    Partial<Pick<SandboxRunJob, 'agent'>>,
): string {
  return `bash ${SANDBOX_ROOT}/setup.sh ${shellQuote(job.environment.slug)}${job.agent === 'opencode' ? ' opencode' : ''}`;
}

/**
 * The command and environment that run the agent once setup has finished. `modelArg` is the
 * model as the agent's CLI takes it, when that is not the job's model (OpenCode's
 * `<provider>/<model>`).
 */
export function agentInvocation(
  job: Pick<
    SandboxRunJob,
    'agent' | 'model' | 'agentTimeoutSec' | 'earlyStopGraceSec' | 'maxTurns'
  >,
  keyEnv: Record<string, string>,
  modelArg: string = job.model,
): AgentInvocation {
  const agentTimeoutSec = job.agentTimeoutSec ?? AGENT_TIMEOUT_SEC;
  const env: Record<string, string> = { ...keyEnv };
  if (job.earlyStopGraceSec !== undefined)
    env.EARLY_STOP_GRACE = String(job.earlyStopGraceSec);
  const maxTurns = turnLimit(job);
  if (maxTurns !== null) env.MAX_TURNS = String(maxTurns);
  return {
    command: `bash ${SANDBOX_ROOT}/run-agent.sh ${CLI_NAME[job.agent]} ${shellQuote(modelArg)} ${SANDBOX_ROOT}/prompt.txt ${agentTimeoutSec}`,
    env,
    agentTimeoutSec,
  };
}

/**
 * Reads the agent's transcript (with `watch.transcript`) and the early-stop record every `AGENT_WATCH_MS` until `stop`
 * or `interrupted`, never two reads at once; `stop` ends a read in progress and, for the transcript, reads once more,
 * unless interrupted. Each read is one read-only `tail`, `stat` and `cat`, stopped after `AGENT_WATCH_READ_MS` or by
 * an interrupt, then waits for any promise `onUpdate` returns. The transcript is read from the byte after the last
 * complete line passed on, so a line still being written waits for the next read.
 */
function watchAgent(
  box: Sandbox,
  watch: AgentWatch,
  interrupted?: AbortSignal,
): { stop(): Promise<void> } {
  const out = `${SANDBOX_ROOT}/out`;
  let offset = 0;
  let reading: Promise<void> | null = null;
  // The read in progress, which `stop` and an interrupt end.
  let current: AbortController | null = null;
  const read = async (last: boolean) => {
    const deadline = new AbortController();
    current = deadline;
    const timer = setTimeout(() => deadline.abort(), AGENT_WATCH_READ_MS);
    const tail = watch.transcript
      ? `tail -c +${offset + 1} ${out}/transcript.jsonl 2>/dev/null; `
      : '';
    try {
      // Always exits 0: before the agent starts writing, neither file exists. A transcript is JSON lines, so never
      // NUL. After it: when the record was written and the time now, by the sandbox's clock, then the record. The
      // watcher replaces the record by renaming, so its time and text are read from the one file opened once.
      const r = await box.exec(
        `${tail}printf '\\0'; { echo "$(stat -L -c %Y /dev/stdin) $(date +%s)"; cat; } 2>/dev/null < ${out}/earlystop.json || echo " $(date +%s)"; true`,
        { signal: deadline.signal },
      );
      const split = r.stdout.indexOf('\0');
      if (r.exitCode !== 0 || split === -1) return;
      const chunk = r.stdout.slice(0, split);
      const transcript = chunk.slice(0, chunk.lastIndexOf('\n') + 1);
      offset += Buffer.byteLength(transcript);
      const rest = r.stdout.slice(split + 1);
      const pickSeen = last ? null : graceLeft(rest);
      if (transcript || pickSeen)
        await watch.onUpdate({ transcript, pickSeen });
    } catch {
      // A read that fails (the sandbox going away as the run ends) is skipped: the artifacts are read at collect.
    } finally {
      clearTimeout(timer);
    }
  };
  const next = () => (reading ??= read(false).finally(() => (reading = null)));
  const timer = setInterval(() => void next(), AGENT_WATCH_MS);
  // A watch left running never keeps the process alive.
  timer.unref?.();
  const end = () => {
    clearInterval(timer);
    current?.abort();
  };
  interrupted?.addEventListener('abort', end, { once: true });
  // An interrupt before the agent started (during `beforeAgent`) fires no event.
  if (interrupted?.aborted) end();
  return {
    async stop() {
      end();
      await reading;
      if (watch.transcript && !interrupted?.aborted) await read(true);
      interrupted?.removeEventListener('abort', end);
    },
  };
}

/**
 * The grace the early-stop watcher has left, from what a watch read after the transcript: the record's write time and
 * the time now, then the record. Null without a record, or once it says the watcher is stopping the agent.
 */
function graceLeft(
  read: string,
): { graceLeftSec: number; reason: string } | null {
  const newline = read.indexOf('\n');
  const [writtenAt, now] = read.slice(0, newline).trim().split(' ').map(Number);
  const record = parseObject(read.slice(newline + 1));
  if (
    !record ||
    typeof record.graceSec !== 'number' ||
    'stopping' in record ||
    'killed' in record ||
    !Number.isFinite(writtenAt) ||
    !Number.isFinite(now)
  )
    return null;
  return {
    graceLeftSec: Math.max(0, record.graceSec - (now! - writtenAt!)),
    reason: typeof record.reason === 'string' ? record.reason : '',
  };
}

/** Reads every artifact present in the sandbox's out directory, redacted. */
export async function collectArtifacts(
  box: Sandbox,
  redact: RunRedactor,
): Promise<RunArtifacts> {
  const artifacts: RunArtifacts = {};
  for (const name of RUN_ARTIFACTS) {
    const text = await box.readFile(`${SANDBOX_ROOT}/out/${name}`);
    if (text !== null) artifacts[name] = redact(text, name);
  }
  return artifacts;
}

/** The agent CLI's exit code and wall time, from meta.json; null when it is missing or unreadable. */
export function parseMeta(
  text: string | undefined,
): { exitCode: number; wallSec: number | null } | null {
  const j = parseObject(text);
  if (!j || typeof j.exitCode !== 'number') return null;
  return {
    exitCode: j.exitCode,
    wallSec: typeof j.wallSec === 'number' ? j.wallSec : null,
  };
}

export function parseEarlyStop(
  text: string | undefined,
): EarlyStopRecord | null {
  const j = parseObject(text);
  if (!j || typeof j.reason !== 'string') return null;
  return {
    reason: j.reason,
    triggerSec: typeof j.triggerSec === 'number' ? j.triggerSec : 0,
    graceSec: typeof j.graceSec === 'number' ? j.graceSec : 0,
    killed: j.killed === true,
    agentFound: typeof j.agentFound === 'boolean' ? j.agentFound : null,
  };
}

/**
 * Why the collected artifacts show the agent did not finish, or null when it did. run-agent.sh
 * exits zero so artifacts are always collected; the agent CLI's own exit is in meta.json, and a
 * missing or unreadable meta.json means nothing shows the agent finished. A nonzero exit (a
 * crash, or 124 when its time limit stopped it) fails the run unless the early-stop watcher
 * killed the agent. Pi, the Antigravity CLI and Muse Code, which can exit zero on a turn that did not complete, are
 * judged by their transcripts.
 */
export function judgeAgentExit(
  agent: AgentKind,
  artifacts: RunArtifacts,
): string | null {
  const agentExit = parseMeta(artifacts['meta.json']);
  if (!agentExit) return 'agent exit metadata missing';
  if (agent === 'pi' && agentExit.exitCode === 0)
    return piTranscriptError(artifacts['transcript.jsonl'] ?? '');
  if (agent === 'antigravity' && agentExit.exitCode === 0)
    return antigravityTranscriptError(artifacts['transcript.jsonl'] ?? '');
  if (agent === 'muse_code' && agentExit.exitCode === 0)
    return museCodeTranscriptError(artifacts['transcript.jsonl'] ?? '');
  if (
    agentExit.exitCode === 0 ||
    parseEarlyStop(artifacts['earlystop.json'])?.killed === true
  )
    return null;
  return `agent exit ${agentExit.exitCode}`;
}

function parseObject(text: string | undefined): Record<string, unknown> | null {
  if (!text?.trim()) return null;
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
