/**
 * ABOUTME: The success check of a `use` run, hosted or self-run: what it runs under the setup's check, starting a phase
 * of the test app's default check and the customer's check command in its sandbox (`baseline` before the agent,
 * `after` once its artifacts are collected), or running one to its end, reading a finished phase's result, deciding
 * the check's status from both phases (spec 49 §3.3) and what the run records of it. Credential walls are recognised
 * from the failing step's runtime error shapes, the lines the agent added and the check's proxy log, with no rule
 * per vendor.
 */
import { createHash, randomBytes } from 'node:crypto';

import { z } from 'zod/v3';

import {
  CHECK_REFUSED_CAP,
  checkDir,
  successCheckAssets,
  successCheckCommand,
  type CustomSuccessCheck,
  type SuccessCheckLimits,
  type SuccessCheckPhase,
} from '../assets/success-check';
import type { BundleCheck } from '../bundle/schema';
import {
  CUSTOM_CHECK_LIMIT_SEC,
  defaultSuccessCheck,
  SUCCESS_CHECK_LIMIT_SEC,
  SUCCESS_CHECK_VERSION,
  type DefaultSuccessCheck,
  type SuccessCheckStep,
} from '../catalogue/success-checks';
import type { Sandbox } from '../sandbox/provider';
import type { SetupCheck } from '../setup/rules';
import { isCredentialWall, missingEnvironmentNames } from './credential-wall';
import type { WorkingCall, LiveCall } from './test-keys';

export type SuccessCheckStatus =
  | 'passed'
  | 'failed'
  | 'timed_out'
  | 'baseline_failed'
  | 'not_configured'
  | 'check_edited'
  | 'needs_key'
  | 'error';

/** The host and status of each 401 or 403 a phase's proxy saw, distinct and capped; nothing else of the request. */
const refusedSchema = z
  .array(z.object({ host: z.string().max(253), status: z.number().int() }))
  .max(CHECK_REFUSED_CAP)
  .optional();

/** The exit status a shell gives a command whose program it can't find. */
export const COMMAND_NOT_FOUND_EXIT = 127;

/**
 * A phase's own result, as runner.py writes it, or `error` when check.sh could not run it. The top-level fields are
 * the default steps'; `custom` is the customer's command's, present only when the phase ran one.
 */
export const checkPhaseResultSchema = z.object({
  status: z.enum(['passed', 'failed', 'timed_out', 'error']),
  exitCode: z.number().int().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  totalMs: z.number().int().nonnegative().optional(),
  failedStep: z.enum(['build', 'typecheck', 'other']).nullable().optional(),
  /** The byte in output.log where the failing step's own output starts, past its `$ command` line. */
  failedOutputStart: z.number().int().nonnegative().nullable().optional(),
  hashes: z.record(z.string(), z.string().nullable()).optional(),
  reason: z.string().optional(),
  /** The default steps' refused hosts and statuses: the whole phase's, or only those before the command started. */
  refused: refusedSchema,
  /** The command's result: its status, exit code (null at its time limit), duration and output start in custom.log. */
  custom: z
    .object({
      status: z.enum(['passed', 'failed', 'timed_out']),
      exitCode: z.number().int().nullable(),
      durationMs: z.number().int().nonnegative(),
      outputStart: z.number().int().nonnegative(),
    })
    .optional(),
  /** The refused hosts and statuses logged while the command ran. */
  customRefused: refusedSchema,
  /**
   * When the command started, in milliseconds since the epoch on the sandbox's clock; absent with no command, and
   * from a runner before it recorded one. A relay's refusals split at it between the default steps and the command.
   */
  customStartedAt: z.number().int().nonnegative().optional(),
  /** The nonce of the start that ran the check, empty when it was given none; absent from a check.sh before nonces. */
  nonce: z.string().optional(),
});

export type CheckPhaseResult = z.infer<typeof checkPhaseResultSchema>;

/**
 * A finished phase: its result, which carries its proxy's refused hosts and statuses, and the end of its output. A
 * failed after-phase also carries its failing step: the variables that step's own output names as missing, read from
 * the whole of it before anything redacts it, since a redactor can erase the very expression that names one
 * (`process.env.STRIPE_SECRET_KEY.trim()`); they are names, never values. `incomplete` says that output could not be
 * read whole (it ran past `CHECK_STEP_OUTPUT_BYTES`, or the runner recorded no boundary for it), so it names none.
 * A read with no `failingStep` names none either. A failed command after the agent carries its own, read the same way
 * from custom.log (`customFailingStep`). `outputTail` is the end of one log: the command's when it decides the
 * phase's reading (the default steps passed, or after the agent its program wasn't found), else the default steps'.
 * A command that failed after the agent beside default steps that did not pass also carries the end of its own log
 * (`customOutputTail`), since its credential wall can decide over them; `checkOutputTail` picks the one to store.
 */
export interface CheckPhaseRead {
  result: CheckPhaseResult;
  outputTail: string;
  customOutputTail?: string;
  /** Empty on every read, so a record step that still reads names from here finds none; see `failingStep`. */
  missingNames: string[];
  failingStep?: { missingNames: string[]; incomplete: boolean };
  customFailingStep?: { missingNames: string[]; incomplete: boolean };
}

/** How much of a phase's output is kept: the end, where a build or import names its failure. */
export const CHECK_OUTPUT_TAIL_BYTES = 8000;

/** How much of a failing step's own output is read for the variables it names; past this it is incomplete. */
export const CHECK_STEP_OUTPUT_BYTES = 256_000;

/**
 * A `use` run's success check as the run pins it before its baseline, so both phases run it and its record describes
 * it whatever a later release changes in the catalogue: the test app's default check (`steps` empty when the setup
 * turned it off or the test app has none), the files both phases hash (`dependsOn`: the default check's and the
 * setup's listed files), the listed files alone (`files`, absent with none), the digest of the steps and the
 * customer's command, the runner version and the default steps' time limit, and the command with its own limit
 * (`custom`, absent with none).
 */
export interface SuccessCheckDefinition extends DefaultSuccessCheck {
  files?: string[];
  commandDigest: string;
  version: string;
  timeLimitSec: number;
  custom?: { command: string; timeLimitSec: number };
}

/**
 * What a check's test keys and working call add to its digest (spec 53 §4.2): the keys' names, never their values, and
 * the working call's graded fields. Its label is left out, since rewording it changes nothing a run is graded on.
 */
export interface SuccessCheckKeyed {
  keys?: readonly string[];
  workingCall?: Pick<
    WorkingCall,
    'host' | 'method' | 'path_prefix' | 'status' | 'counts'
  > | null;
}

/**
 * Digest of the check's default steps and the customer's command, so a changed command is a series marker, with its
 * test key names, sorted, and its working call when it has either (`keyed`). With no command it is the digest of the
 * steps alone, as before commands existed, so a series on the default check keeps it; with neither keys nor a working
 * call it is the digest it was before they existed.
 */
export function successCheckDigest(
  steps: readonly SuccessCheckStep[],
  command: string | null,
  keyed: SuccessCheckKeyed = {},
) {
  const keys = [...(keyed.keys ?? [])].sort();
  const line = keyed.workingCall;
  const plain = command === null ? steps : { steps, command };
  return createHash('sha256')
    .update(
      JSON.stringify(
        keys.length === 0 && !line
          ? plain
          : {
              steps,
              command,
              keys,
              // Hashed under finishLine, the working call's name when these digests were first recorded, so a keyed
              // check keeps its command_digest across agentpicks versions.
              finishLine: line
                ? {
                    host: line.host,
                    method: line.method,
                    path_prefix: line.path_prefix,
                    status: line.status,
                    counts: line.counts,
                  }
                : null,
            },
      ),
    )
    .digest('hex');
}

/**
 * The success check a `use` run of test app `slug` runs, hosted or self-run, under its setup's check (`pinned`, null
 * for the default): the test app's default check unless the job turned it off, and the setup's command under its
 * time limit or CUSTOM_CHECK_LIMIT_SEC, whichever is shorter. `false` with neither, which a run records as
 * `not_configured` without running a phase. Its `dependsOn` is the default check's, then each file the setup lists
 * as its command's (`files`) hashed whole, so an agent that edits, deletes or creates one reads `check_edited`, ahead
 * of the command's program not being found (exit 127). The listed files stay out of `commandDigest`, as the default check's own do: they decide which runs are measured, not what the check
 * measures. The setup's test key names and working call (`keyed`) join `commandDigest`.
 */
export function successCheckDefinition(
  slug: string,
  pinned: Pick<SetupCheck, 'default' | 'command' | 'timeout' | 'files'> | null,
  keyed: SuccessCheckKeyed = {},
): SuccessCheckDefinition | false {
  const check = pinned?.default === false ? null : defaultSuccessCheck(slug);
  const command = pinned?.command ?? null;
  if (!check && command === null) return false;
  const steps = check?.steps ?? [];
  const files = pinned?.files ?? [];
  return {
    steps,
    dependsOn: [
      ...(check?.dependsOn ?? []),
      ...files.map((path) => ({ path })),
    ],
    ...(files.length ? { files } : {}),
    commandDigest: successCheckDigest(steps, command, keyed),
    version: SUCCESS_CHECK_VERSION,
    timeLimitSec: SUCCESS_CHECK_LIMIT_SEC,
    ...(command === null
      ? {}
      : {
          custom: {
            command,
            timeLimitSec: Math.min(
              pinned?.timeout ?? CUSTOM_CHECK_LIMIT_SEC,
              CUSTOM_CHECK_LIMIT_SEC,
            ),
          },
        }),
  };
}

/**
 * What a definition's phases run: its default steps when it has any, and its command when it has one, with the files
 * the setup lists for it (`listed`), whose hashes are keyed by their paths.
 */
export function successCheckParts(definition: SuccessCheckDefinition | null) {
  return {
    default: definition !== null && definition.steps.length > 0,
    custom: definition?.custom !== undefined,
    listed: definition?.files ?? [],
  };
}

/** The runner version and limit a phase of `definition` runs its default steps under, and its command with its own. */
export function definitionLimits(
  definition: SuccessCheckDefinition,
): [SuccessCheckLimits, CustomSuccessCheck | undefined] {
  return [
    { version: definition.version, limitSec: definition.timeLimitSec },
    definition.custom && {
      command: definition.custom.command,
      limitSec: definition.custom.timeLimitSec,
    },
  ];
}

/**
 * An after phase start's nonce: random, handed to check.sh only on its command line, and written into the result it
 * ends with, so `readSuccessCheck` reads no result but that start's. Every sandbox command runs as root, the agent's
 * included, so the agent can write anything in the phase's directory. The nonce stops a `result.json`, `runner.json` or gate written before the check started, by the agent or a
 * process it left running. It does not stop the agent, root in the sandbox, from replacing the check's runtime (its
 * python3, mitmdump or bash), which sees the nonce, so an after phase runs in a fresh verifier sandbox instead and
 * takes none: a self-run's in `runVerifiedCheck`, a hosted run's as its own durable steps. Only a hosted after phase
 * started before verifiers still runs in the agent's sandbox, under its nonce. The baseline runs before the agent and
 * takes none.
 */
export function successCheckNonce() {
  return randomBytes(16).toString('hex');
}

/** Writes a phase's runner, spec and proxy addon into the sandbox, and returns the command that runs it. */
async function writeSuccessCheck(
  box: Sandbox,
  check: DefaultSuccessCheck,
  phase: SuccessCheckPhase,
  limits?: SuccessCheckLimits,
  custom?: CustomSuccessCheck,
  nonce?: string,
) {
  for (const asset of successCheckAssets(check, phase, limits, custom))
    await box.writeFile(asset.path, asset.content);
  return successCheckCommand(phase, limits?.limitSec, custom?.limitSec, nonce);
}

/**
 * How check.sh is run for a phase: under its kill deadline and, for an after phase, with each test key `keys` names set
 * to the placeholder the agent saw and the names in AGENT_PICKS_CHECK_KEYS, which check.sh passes to its steps. The
 * baseline gets none.
 */
export function checkCommandOptions(
  phase: SuccessCheckPhase,
  timeoutSec: number,
  keys: Record<string, string>,
) {
  const names = Object.keys(keys);
  return names.length && phase === 'after'
    ? {
        timeoutSec,
        env: { ...keys, AGENT_PICKS_CHECK_KEYS: names.join(' ') },
      }
    : { timeoutSec };
}

/**
 * Writes the phase's runner, spec and proxy addon into the sandbox and starts it detached, under `limits`: this
 * runner's own unless the run pinned others. `custom` is the customer's command, which runs after the default steps.
 * An after phase starts with a `nonce` (`successCheckNonce`); a repeated start with the same nonce reads the first
 * start's result. `keys` are an after phase's test keys by name, each set to the placeholder the agent saw.
 */
export async function startSuccessCheck(
  box: Sandbox,
  check: DefaultSuccessCheck,
  phase: SuccessCheckPhase,
  limits?: SuccessCheckLimits,
  custom?: CustomSuccessCheck,
  nonce?: string,
  keys: Record<string, string> = {},
): Promise<void> {
  const { command, timeoutSec } = await writeSuccessCheck(
    box,
    check,
    phase,
    limits,
    custom,
    nonce,
  );
  await box.spawn(command, checkCommandOptions(phase, timeoutSec, keys));
}

/**
 * Runs a phase of `definition` in `box` and waits for it, as a self-run's baseline does where a hosted run starts it
 * detached and polls: the same files and command, an after phase under a nonce of its own, run to the provider's kill
 * deadline, then read back as `readSuccessCheck` reads it.
 */
export async function runSuccessCheck(
  box: Sandbox,
  definition: SuccessCheckDefinition,
  phase: SuccessCheckPhase,
): Promise<CheckPhaseRead | null> {
  const nonce = phase === 'after' ? successCheckNonce() : undefined;
  const { command, timeoutSec } = await writeSuccessCheck(
    box,
    definition,
    phase,
    ...definitionLimits(definition),
    nonce,
  );
  await box.exec(command, { timeoutSec });
  return readSuccessCheck(box, phase, nonce);
}

/**
 * The phase's result once check.sh has written it, with its output's tail; null while it runs. Given an after
 * phase start's `nonce`, a result that does not carry it is not that start's check's and reads as none, as does one
 * that does not parse; without a nonce (the baseline, or a hosted after phase started before starts had one) a result
 * that does not parse reads `error`.
 * The proxy log stays in the sandbox: only the result's refused hosts and statuses leave it.
 */
export async function readSuccessCheck(
  box: Sandbox,
  phase: SuccessCheckPhase,
  nonce?: string,
): Promise<CheckPhaseRead | null> {
  const text = await box.readFile(`${checkDir(phase)}/result.json`);
  if (text === null) return null;
  return readCheckResult(box, phase, text, nonce);
}

/**
 * A finished phase read from its result's text, wherever the caller took that from (`readSuccessCheck` reads
 * result.json, a verifier sandbox the output of the command that ran it), with its output's tails from the phase's
 * logs in `box`, as `readSuccessCheck` describes.
 */
export async function readCheckResult(
  box: Sandbox,
  phase: SuccessCheckPhase,
  text: string,
  nonce?: string,
): Promise<CheckPhaseRead | null> {
  const dir = checkDir(phase);
  let parsed: CheckPhaseResult;
  try {
    parsed = checkPhaseResultSchema.parse(JSON.parse(text));
  } catch {
    parsed = { status: 'error', reason: 'unreadable result' };
  }
  if (nonce !== undefined && parsed.nonce !== nonce) return null;
  const custom = parsed.custom;
  const commandDecides =
    custom !== undefined &&
    (parsed.status === 'passed' ||
      (phase === 'after' && custom.exitCode === COMMAND_NOT_FOUND_EXIT));
  const tailOf = async (log: string) =>
    (
      await box.exec(
        `tail -c ${CHECK_OUTPUT_TAIL_BYTES} ${dir}/${log} 2>/dev/null; true`,
      )
    ).stdout;
  const outputTail = await tailOf(commandDecides ? 'custom.log' : 'output.log');
  const failingStep =
    phase === 'after' && parsed.status === 'failed'
      ? await readFailingStep(
          box,
          `${dir}/output.log`,
          parsed.failedOutputStart,
        )
      : null;
  const commandFailed =
    phase === 'after' &&
    custom?.status === 'failed' &&
    custom.exitCode !== COMMAND_NOT_FOUND_EXIT;
  const customFailingStep = commandFailed
    ? await readFailingStep(box, `${dir}/custom.log`, custom.outputStart)
    : null;
  // The command's credential wall decides over default steps that failed, which only the outcome knows.
  const customOutputTail =
    commandFailed && !commandDecides ? await tailOf('custom.log') : null;
  return {
    result: parsed,
    outputTail,
    missingNames: [],
    ...(customOutputTail !== null ? { customOutputTail } : {}),
    ...(failingStep ? { failingStep } : {}),
    ...(customFailingStep ? { customFailingStep } : {}),
  };
}

/**
 * The failing step's own output, from the byte the runner recorded to the end of the log, read for the variables it
 * names as missing. The log's size is counted in the sandbox, so an output past `CHECK_STEP_OUTPUT_BYTES` reads as
 * incomplete rather than being judged on its start, as does one with no recorded start (a runner from before it
 * recorded one) or a read that failed.
 */
async function readFailingStep(
  box: Sandbox,
  log: string,
  start: number | null | undefined,
) {
  const incomplete = { missingNames: [], incomplete: true };
  if (start == null) return incomplete;
  const read = await box.exec(
    `wc -c < ${log} && tail -c +${start + 1} ${log} | head -c ${CHECK_STEP_OUTPUT_BYTES}`,
  );
  const end = read.stdout.indexOf('\n');
  const size = Number(read.stdout.slice(0, end));
  if (
    read.exitCode !== 0 ||
    end < 0 ||
    !Number.isSafeInteger(size) ||
    size - start > CHECK_STEP_OUTPUT_BYTES
  )
    return incomplete;
  return {
    missingNames: missingEnvironmentNames(read.stdout.slice(end + 1)),
    incomplete: false,
  };
}

/** A command's result in one phase: `not_found` is exit 127, its program missing. */
export type CheckCommandStatus =
  | 'passed'
  | 'failed'
  | 'timed_out'
  | 'not_found';

/** What a run's check row records, decided from both phases. */
export interface SuccessCheckOutcome {
  status: SuccessCheckStatus;
  /** The default check's result before the agent; null when it did not run. */
  baselineStatus: 'passed' | 'failed' | 'timed_out' | null;
  /** The customer's command's result after the agent and before it; null when it did not run. */
  customStatus: CheckCommandStatus | null;
  customBaselineStatus: CheckCommandStatus | null;
  /**
   * Of the step the status was decided on (the failing, timed-out or not found step, or the baseline's), else of the
   * last step that ran in the phase the status comes from.
   */
  exitCode: number | null;
  durationMs: number | null;
  failureKind: 'build' | 'typecheck' | 'custom' | 'other' | null;
  /** The phase whose output the row's tail is: the after-check's, or the baseline's when it decided. */
  outputPhase: SuccessCheckPhase | null;
  /**
   * On check_edited, the check files whose hash changed, each path once in the check's order (a manifest's hashed
   * script names its file): only those the baseline hashed, so a key the agent wrote into the after result names none.
   */
  editedFiles?: string[];
  /**
   * What a failed after-check's missing variables could not be judged on, as it was not read whole: the failing
   * step's `output`, or the `change` its names would be found in. Such a check reads `failed` unless its proxy log
   * shows the wall; null for every other check.
   */
  incomplete: 'output' | 'change' | null;
}

/** A command's result in one phase, read from its exit: 127 is `not_found`. */
function commandStatus(
  command: CheckPhaseResult['custom'],
): CheckCommandStatus | null {
  if (!command) return null;
  return command.exitCode === COMMAND_NOT_FOUND_EXIT
    ? 'not_found'
    : command.status;
}

/**
 * A failed part's reading: `needs_key` behind a credential wall, else `failed`, with what its missing variables could
 * not be judged on. `step` is the part's failing step as its read gave it, `refused` the proxy log's refusals while
 * that part ran.
 */
function failedPart(
  step: CheckPhaseRead['failingStep'],
  refused: CheckPhaseResult['refused'],
  change: { patch: string; whole: boolean },
  brandDomains: readonly string[],
) {
  const incomplete =
    !step || step.incomplete
      ? ('output' as const)
      : step.missingNames.length && !change.whole
        ? ('change' as const)
        : null;
  return {
    status: isCredentialWall({
      missingNames: incomplete ? [] : step!.missingNames,
      change: change.patch,
      refused: refused ?? [],
      brandDomains,
    })
      ? ('needs_key' as const)
      : ('failed' as const),
    incomplete,
  };
}

/**
 * The check's status from its phases (spec 49 §3.3). `configured` false is a run with no default check (none for the
 * test app, or the setup turned it off) and no command. `ran` says which of the two the phases ran: the default steps
 * alone unless given, with the files the setup lists (`listed`). A default baseline that failed or timed out decides
 * before anything after it, and the command's baseline never decides; a phase check.sh could not run, or one never
 * read, is `error`; after the agent, a changed hash of a listed file is `check_edited`, since the agent deleting the
 * script the command runs is not a command to fix, then a command whose program wasn't found (exit 127) is
 * `not_configured`, then any other changed dependency hash is `check_edited`, then
 * the command's credential wall is `needs_key` whatever the default steps did, then the default steps' failure or
 * time-out decides as it would alone, then the command's, with `failure_kind` custom.
 * `change` is the run's collected diff, `whole` false when it was cut or not collected.
 */
export function successCheckOutcome(input: {
  configured: boolean;
  ran?: { default: boolean; custom: boolean; listed?: readonly string[] };
  baseline: CheckPhaseRead | null;
  after: CheckPhaseRead | null;
  change: { patch: string; whole: boolean };
  brandDomains: readonly string[];
}): SuccessCheckOutcome {
  const ran = input.ran ?? { default: true, custom: false };
  const none = {
    exitCode: null,
    durationMs: null,
    failureKind: null,
    outputPhase: null,
    incomplete: null,
  };
  const unrun = { customStatus: null, customBaselineStatus: null };
  if (!input.configured)
    return {
      status: 'not_configured',
      baselineStatus: null,
      ...unrun,
      ...none,
    };
  const baseline = input.baseline?.result;
  if (!baseline || baseline.status === 'error')
    return { status: 'error', baselineStatus: null, ...unrun, ...none };
  const customBaselineStatus = ran.custom
    ? commandStatus(baseline.custom)
    : null;
  const baselineStatus = ran.default ? baseline.status : null;
  if (ran.default && baseline.status !== 'passed')
    return {
      status: 'baseline_failed',
      baselineStatus: baseline.status,
      customStatus: null,
      customBaselineStatus,
      exitCode: baseline.exitCode ?? null,
      durationMs: baseline.durationMs ?? null,
      failureKind: null,
      outputPhase: 'baseline',
      incomplete: null,
    };
  const after = input.after?.result;
  const command = ran.custom ? after?.custom : undefined;
  if (!after || after.status === 'error' || (ran.custom && !command))
    return {
      status: 'error',
      baselineStatus,
      customStatus: null,
      customBaselineStatus,
      ...none,
    };
  const decided = {
    baselineStatus,
    customStatus: commandStatus(command),
    customBaselineStatus,
    outputPhase: 'after' as const,
    incomplete: null,
  };
  const defaults = {
    exitCode: after.exitCode ?? null,
    durationMs: after.durationMs ?? null,
  };
  const own = command
    ? { exitCode: command.exitCode, durationMs: command.durationMs }
    : defaults;
  const before = baseline.hashes ?? {};
  const now = after.hashes ?? {};
  const changed = [
    ...new Set([...Object.keys(before), ...Object.keys(now)]),
  ].filter((key) => (before[key] ?? null) !== (now[key] ?? null));
  const editedFiles = [
    ...new Set(
      changed
        .filter((key) => Object.hasOwn(before, key))
        .map((key) => key.split('#')[0]!),
    ),
  ];
  const edited = {
    status: 'check_edited' as const,
    failureKind: null,
    ...(editedFiles.length ? { editedFiles } : {}),
  };
  if (changed.some((key) => ran.listed?.includes(key)))
    return { ...edited, ...decided, ...own };
  if (command?.exitCode === COMMAND_NOT_FOUND_EXIT)
    return {
      status: 'not_configured',
      failureKind: null,
      ...decided,
      ...own,
    };
  if (changed.length) return { ...edited, ...decided, ...own };
  const commandFailure =
    command?.status === 'failed'
      ? failedPart(
          input.after!.customFailingStep,
          after.customRefused,
          input.change,
          input.brandDomains,
        )
      : null;
  if (commandFailure?.status === 'needs_key')
    return { ...decided, ...own, ...commandFailure, failureKind: 'custom' };
  if (after.status === 'timed_out')
    return { status: 'timed_out', failureKind: null, ...decided, ...defaults };
  if (after.status === 'failed')
    return {
      ...decided,
      ...defaults,
      ...failedPart(
        input.after!.failingStep,
        after.refused,
        input.change,
        input.brandDomains,
      ),
      failureKind: after.failedStep ?? 'other',
    };
  if (command?.status === 'timed_out')
    return { status: 'timed_out', failureKind: null, ...decided, ...own };
  if (commandFailure)
    return { ...decided, ...own, ...commandFailure, failureKind: 'custom' };
  return { status: 'passed', failureKind: null, ...decided, ...own };
}

/**
 * The output tail a run stores with its check: from the phase `outcome` names, of the part that decided it. The
 * command's credential wall (`failureKind` custom) over default steps that did not pass reads the command's own tail,
 * and a read without one stores none rather than the default steps' log; every other outcome reads `outputTail`.
 * Only the command reads `custom`: a default step's kind is build, typecheck or other.
 */
export function checkOutputTail(
  outcome: SuccessCheckOutcome,
  phases: Record<SuccessCheckPhase, CheckPhaseRead | null>,
): string | null {
  const read = outcome.outputPhase ? phases[outcome.outputPhase] : null;
  if (!read) return null;
  return outcome.failureKind === 'custom' && read.result.status !== 'passed'
    ? (read.customOutputTail ?? null)
    : read.outputTail;
}

/**
 * What a run records of its check, decided from its phases: a self-run's bundle check, and a hosted run's check row
 * apart from its output. `definition` is the one its phases ran, null for a run with none. Each part's time limit is
 * recorded only when that part ran, the command's results only with a command, and the edited files only on
 * check_edited (a hosted run's row and a self-run's analysed row both hold them in edited_files).
 */
export function successCheckRecord(
  definition: SuccessCheckDefinition | null,
  outcome: SuccessCheckOutcome,
): BundleCheck {
  const ran = successCheckParts(definition);
  return {
    source: ran.custom ? (ran.default ? 'both' : 'custom') : 'default',
    commandDigest: definition?.commandDigest ?? null,
    version: definition?.version ?? SUCCESS_CHECK_VERSION,
    timeLimitSec: ran.default ? (definition?.timeLimitSec ?? null) : null,
    baselineStatus: outcome.baselineStatus,
    status: outcome.status,
    exitCode: outcome.exitCode,
    durationMs: outcome.durationMs,
    failureKind: outcome.failureKind,
    customStatus: ran.custom ? outcome.customStatus : null,
    customBaselineStatus: ran.custom ? outcome.customBaselineStatus : null,
    customTimeLimitSec: definition?.custom?.timeLimitSec ?? null,
    ...(outcome.editedFiles ? { editedFiles: outcome.editedFiles } : {}),
  };
}

/**
 * The after phase with the refusals a relay recorded during the check (a 401 or 403 from a key's host, which a client
 * that went around the check's own proxy leaves out of the proxy's log), from a self-run's relay container or DevTune's
 * hosted relay, each given to the part that made it: the command's when it was recorded once the command had started
 * (`customStartedAt`), else the default steps'. A phase with a command but no start time, from a runner before it
 * recorded one, gives them all to the command. Distinct and capped, as the proxy's own are.
 */
export function withRelayRefusals(
  after: CheckPhaseRead | null,
  calls: readonly Pick<LiveCall, 'phase' | 'host' | 'status' | 'at'>[] | null,
): CheckPhaseRead | null {
  const relayed = (calls ?? []).flatMap(({ phase, host, status, at }) =>
    phase === 'check' && (status === 401 || status === 403)
      ? [{ host, status, at }]
      : [],
  );
  if (!after || relayed.length === 0) return after;
  const { custom, customStartedAt } = after.result;
  const byCommand = (at: string) =>
    custom !== undefined &&
    (customStartedAt === undefined || Date.parse(at) >= customStartedAt);
  const merge = (
    seen: { host: string; status: number }[] = [],
    refusals: { host: string; status: number }[],
  ) =>
    [
      ...seen,
      ...refusals.filter(
        (refusal, i) =>
          !seen.some(
            (s) => s.host === refusal.host && s.status === refusal.status,
          ) &&
          refusals.findIndex(
            (r) => r.host === refusal.host && r.status === refusal.status,
          ) === i,
      ),
    ].slice(0, CHECK_REFUSED_CAP);
  const part = (command: boolean) =>
    relayed
      .filter(({ at }) => byCommand(at) === command)
      .map(({ host, status }) => ({ host, status }));
  const toDefault = part(false);
  const toCommand = part(true);
  return {
    ...after,
    result: {
      ...after.result,
      ...(toDefault.length
        ? { refused: merge(after.result.refused, toDefault) }
        : {}),
      ...(toCommand.length
        ? { customRefused: merge(after.result.customRefused, toCommand) }
        : {}),
    },
  };
}
