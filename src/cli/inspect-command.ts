/**
 * ABOUTME: `agentpicks inspect <run-id-prefix> [dir] [--diff] [--transcript] [--requests] [--json]`: one run's
 * bundle as a page a newcomer can read, from the bundle alone: the request, stack, agent and model, timing, the
 * pick and the packages that show it, a use run's check, the agent's own words around the pick, the requests it
 * made outside package registries and model APIs, its tokens where the bundle proves the whole run's usage (per
 * model when the source names the model, or for Codex, the model it was asked for), the diffstat, and Next, when a failed
 * check, a check the agent edited or a failed outside request points at what to look at or change. The flags
 * print the whole diff, the transcript or the request list instead, or the page as JSON, with Next's lines as `next`. A
 * prefix that names several runs lists them and exits 1.
 */

import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { shellArg } from '../assets/script';
import { BUNDLE_PATHS, type BundleManifest } from '../bundle/schema';
import {
  defaultSuccessCheck,
  SUCCESS_CHECK_VERSION,
} from '../catalogue/success-checks';
import type { LiveCall } from '../run/test-keys';
import {
  bundleUsage,
  usageDetail,
  usageSection,
  type UsageDetail,
} from '../usage/usage-text';
import { BundleError, parseArgsError, UsageError } from './errors';
import {
  outsideRequests,
  readTranscript,
  type OutsideRequest,
  type OutsideRequests,
  type OutsideRequestLines,
  type Transcript,
  type TranscriptEntry,
} from './inspect-read';
import { agentpicksInvocation } from './invocation';
import type { CliContext } from './main';
import {
  DEFAULT_RUNS_DIR,
  durationWords,
  bundleResultRow,
  fileList,
  oneLine,
  stackWords,
  type ResultRow,
} from './results';
import { jsonText } from './terminal-text';
import { findBundles, readBundle, readJson } from './upload';

interface InspectContext {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  io: CliContext['io'];
}

const TAKES =
  'a run id or its first characters, a bundle directory, and --diff, --transcript, --requests or --json';

/** How many requests and agent messages the page shows before it points at the flag that prints them all. */
const PAGE_REQUESTS = 10;
const PAGE_MESSAGES = 2;
const PAGE_FAILURES = 3;

/** Runs `agentpicks inspect`; exits 1, naming the fix, when the prefix names no run or several. */
export function inspectCommand(argv: string[], ctx: InspectContext): number {
  const invocation = agentpicksInvocation(ctx.io.env);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        diff: { type: 'boolean' },
        transcript: { type: 'boolean' },
        requests: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw parseArgsError(error, 'inspect', TAKES, ctx.io.env);
  }
  const [prefix, given, ...extra] = parsed.positionals;
  const dir = given ?? DEFAULT_RUNS_DIR;
  if (!prefix || extra.length > 0)
    throw new UsageError(
      `${invocation} inspect takes one run and one directory: ${invocation} inspect <run id> [<dir>]. Run ${invocation} results to list runs in ${DEFAULT_RUNS_DIR}.`,
    );
  const { diff, transcript, requests, json } = parsed.values;
  if (json && (diff || transcript || requests))
    throw new UsageError(
      `${invocation} inspect --json prints the whole run: pass it without --diff, --transcript or --requests.`,
    );

  const root = resolve(ctx.cwd, dir);
  const matches = findBundles(root, ctx.io.env)
    .map((bundle) => ({ bundle, runId: manifestRunId(bundle) }))
    .filter(({ runId }) => runId.startsWith(prefix));
  if (matches.length === 0)
    throw new BundleError(
      `No run in ${root} starts with ${prefix}. Run ${invocation} results ${shellArg(dir)} to list runs.`,
    );
  if (matches.length > 1) {
    ctx.err(
      `${matches.length} runs in ${root} start with ${prefix}. Pass more of the run id:`,
    );
    for (const { runId } of matches) ctx.err(`  ${runId}`);
    return 1;
  }

  const { bundle, runId } = matches[0]!;
  // The commands the page points at name the directory it was given, so they find the same run.
  const inspect = `${invocation} inspect ${runId.slice(0, 8)}${given === undefined ? '' : ` ${shellArg(given)}`}`;
  const { run, lines: requestList } = inspectRun(bundle, inspect);
  if (json) {
    ctx.out(jsonText(run, ctx.io.env));
    return 0;
  }
  const views = [
    diff && diffLines(run),
    transcript && transcriptLines(run.transcript),
    requests && requestLines(run, requestList),
  ].filter((view) => view !== false && view !== undefined);
  const lines =
    views.length > 0
      ? views.flatMap((view, i) => [...(i ? [''] : []), ...view])
      : page(run, requestList, inspect);
  for (const line of lines) ctx.out(line);
  return 0;
}

/** The run id a bundle's manifest names, which results prints; its directory's name when the manifest doesn't read. */
function manifestRunId(bundle: string): string {
  try {
    const runId = z
      .object({ runId: z.string() })
      .safeParse(readJson(bundle, BUNDLE_PATHS.manifest)).data?.runId;
    if (runId) return runId;
  } catch {
    // An unreadable manifest falls back to the directory's name; inspectRun says why it can't be read.
  }
  return basename(bundle);
}

const metaSchema = z.object({
  exitCode: z.number().nullable().optional(),
  wallSec: z.number().nullable().optional(),
});
/**
 * `earlystop.json`: the watcher writes the pick's `reason` when it sees it; once the grace runs out, `stopping`, then
 * `killed`, true when the stop ended the agent's session (environment-scripts.ts). A record with the reason alone is a
 * run whose agent exited before the grace ran out.
 */
const earlyStopSchema = z.object({
  reason: z.string(),
  stopping: z.unknown().optional(),
  killed: z.unknown().optional(),
});

/** A JSON artifact read with its schema, or null when it's missing, empty or doesn't read. */
function artifactJson<T>(
  raw: string | undefined,
  schema: z.ZodType<T>,
): T | null {
  if (!raw?.trim()) return null;
  try {
    return schema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

/** Everything inspect shows of one run, which --json prints as it is. */
export interface InspectedRun {
  /** The row `agentpicks results` prints for the run, with every field its --json has. */
  result: ResultRow;
  prompt: string;
  agentVersion: string;
  /** The agent's own time in the sandbox and its exit code, from `artifacts/meta.json`; null when it lacks them. */
  agentWallSec: number | null;
  agentExitCode: number | null;
  /**
   * Why the early stop ended the run (`install`, `code`, `config`); null when it didn't, including when it saw a pick
   * and the agent exited before the grace ran out.
   */
  earlyStop: string | null;
  /** What the early stop saw land (`install`, `code`, `config`), whether or not it stopped the agent; null for none. */
  pickSeen: string | null;
  /** How long a use run's check took, in milliseconds; null without one. */
  checkDurationMs: number | null;
  /** A use run with test keys: the calls its relay forwarded to the keys' hosts, or failed to; null without keys. */
  liveCalls: LiveCall[] | null;
  /** The exit code of the step a use run's check was decided on; null without one, or at its time limit. */
  checkExitCode: number | null;
  transcript: Transcript;
  /** The agent's messages that name the pick, in order. */
  reasoning: string[];
  requests: OutsideRequests;
  /** Each outside request, finished ones first, with its method, status, error, whether it failed, and its time. */
  requestList: OutsideRequest[];
  /**
   * Each failed outside request, one entry per request where the page joins repeats, and each command that exited
   * nonzero. The page lists all but the commands marked `benign`, a probe's miss or a teardown's signal.
   */
  failures: {
    requests: OutsideRequest[];
    commands: {
      command: string;
      exitCode: number;
      output: string[];
      benign: boolean;
    }[];
  };
  /**
   * The page's Next lines: what the bundle points at to look at or change, each with the command to run or the change
   * to make; empty when it points at nothing.
   */
  next: string[];
  /** `git diff --stat` of the agent's changes, empty when it changed nothing; null when the bundle has none. */
  diffstat: string | null;
  /** The diff of the agent's changes, empty when it changed nothing; null when the bundle has none. */
  diff: string | null;
  /** Whether the runner cut `diff` short at its size limit, keeping only its start. */
  diffCut: boolean;
  /** The run's tokens in total and per model, or Unmeasured with why; the cost is always Unmeasured. */
  usage: UsageDetail;
}

/**
 * Reads one bundle for inspect: the run as `--json` prints it, and its outside requests with method and status, which
 * only the lines show. `inspect` is the inspect command for the run, which its Next lines name. A bundle agentpicks
 * can't read stops it with why.
 */
export function inspectRun(
  dir: string,
  inspect: string,
): {
  run: InspectedRun;
  lines: OutsideRequestLines;
} {
  const bundle = readBundle(dir);
  const artifact = (name: string) =>
    bundle.contents.get(name)?.toString('utf8');
  const usage = bundleUsage(bundle);
  const result = bundleResultRow(bundle, usage);
  const meta = artifactJson(artifact('meta.json'), metaSchema);
  const transcript = readTranscript(artifact('transcript.jsonl'));
  const startMs = Date.parse(bundle.manifest.startedAt);
  const { lines, list, ...requests } = outsideRequests(
    artifact('requests.jsonl'),
    artifact('requests-started.jsonl'),
    {
      startedCut: bundle.manifest.artifacts.some(
        ({ name, truncation }) =>
          name === 'requests-started.jsonl' && truncation !== undefined,
      ),
      startSec: Number.isNaN(startMs) ? null : startMs / 1000,
    },
  );
  const earlyStop = artifactJson(artifact('earlystop.json'), earlyStopSchema);
  const stopped = earlyStop?.stopping === true || earlyStop?.killed === true;
  const run: Omit<InspectedRun, 'next'> = {
    result,
    prompt: bundle.manifest.request.prompt,
    agentVersion: bundle.manifest.agent.version,
    agentWallSec: meta?.wallSec ?? null,
    agentExitCode: meta?.exitCode ?? null,
    earlyStop: stopped ? earlyStop.reason : null,
    pickSeen: earlyStop?.reason ?? null,
    checkDurationMs: bundle.manifest.check?.durationMs ?? null,
    liveCalls: bundle.manifest.liveCalls ?? null,
    checkExitCode: bundle.manifest.check?.exitCode ?? null,
    transcript,
    reasoning:
      transcript.format !== null ? namingPick(transcript.entries, result) : [],
    requests,
    requestList: list,
    failures: {
      requests: list.filter((request) => request.failed),
      commands:
        transcript.format === null
          ? []
          : transcript.entries.flatMap(({ text, failure }) =>
              failure ? [{ command: text, ...failure }] : [],
            ),
    },
    diffstat: artifact('diffstat.txt')?.replace(/^\n+|\s+$/g, '') ?? null,
    diff: artifact('diff.patch') ?? null,
    diffCut: artifact('diff-truncated.txt') !== undefined,
    usage: usageDetail(usage),
  };
  return {
    run: {
      ...run,
      next: nextLines(run, bundle.manifest, inspect),
    },
    lines,
  };
}

/** The agent's messages that name the pick: its tool, or one of the packages that show it. */
function namingPick(entries: TranscriptEntry[], result: ResultRow): string[] {
  // Only a package pick has names to look for; a code or config pick's text isn't what an agent says.
  if (!result.packages) return [];
  const names = [...(result.pick?.split(' + ') ?? []), ...result.packages].map(
    (name) => name.toLowerCase(),
  );
  return entries
    .filter(
      (entry) =>
        entry.kind === 'message' &&
        names.some((name) => entry.text.toLowerCase().includes(name)),
    )
    .map((entry) => entry.text);
}

/** A run's pick as inspect shows it: the tool and the packages that show it, `none`, or Unmeasured with why. */
function pickWords(result: ResultRow): string {
  if (result.reason !== null) return `Unmeasured: ${result.reason}`;
  if (result.status === 'none') return 'none';
  return result.packages && result.pick !== result.tool
    ? `${result.pick} (${result.tool})`
    : (result.pick ?? result.tool ?? '');
}

/** Text on one line, cut at `limit` characters. */
function line(text: string, limit = 300): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > limit ? `${one.slice(0, limit - 1)}…` : one;
}

/** The run as a page: what it was asked and where, what it picked and why, what it fetched and changed. */
function page(
  run: InspectedRun,
  requests: OutsideRequestLines,
  inspect: string,
): string[] {
  const { result } = run;
  const agent = result.agent ?? 'Unmeasured';
  const timing = [
    result.wallSec === null ? 'Unmeasured' : durationWords(result.wallSec),
    ...(result.startedAt ? [`started ${result.startedAt}`] : []),
  ].join(', ');
  const agentTime = [
    run.agentWallSec === null
      ? null
      : `agent ran ${durationWords(run.agentWallSec)}`,
    run.agentExitCode === null ? null : `exit code ${run.agentExitCode}`,
    run.earlyStop
      ? `early-stopped (${run.earlyStop})`
      : run.pickSeen
        ? `${run.agentExitCode === 0 ? 'finished; ' : ''}pick seen (${run.pickSeen})`
        : null,
  ].filter((part) => part !== null);
  const check = result.check
    ? result.check.reason
      ? `${result.check.shown}: ${result.check.reason}`
      : `${result.check.shown}${run.checkDurationMs === null ? '' : ` in ${run.checkDurationMs} ms`}`
    : null;
  const workingCall = result.workingCall
    ? `${result.workingCall.label}: ${result.workingCall.shown}${result.workingCall.reason ? `, ${result.workingCall.reason}` : ''}`
    : null;

  const lines = [
    `Run       ${result.runId}`,
    `Job       ${result.job ?? 'Unmeasured'}, ${result.intent ?? 'Unmeasured'} request`,
    `Stack     ${stackWords(result) ?? 'Unmeasured'}${result.repository?.remoteUrl ? ` (${result.repository.remoteUrl})` : ''}`,
    `Agent     ${agent} ${run.agentVersion}, model ${result.model ?? 'Unmeasured'}`,
    `Time      ${timing}`,
    ...(agentTime.length > 0 ? [`          ${agentTime.join(', ')}`] : []),
    `Pick      ${pickWords(result)}`,
    ...(check ? [`Check     ${check}`] : []),
    ...(workingCall ? [`Working call ${workingCall}`] : []),
    ...failureLines(run.failures.commands, requests.failed, inspect),
    '',
    'Request',
    `  ${line(run.prompt, 1000)}`,
    '',
    'Agent messages naming the pick',
  ];
  if (run.transcript.format === null)
    lines.push(`  Unmeasured: ${run.transcript.reason}`);
  else if (result.reason !== null) lines.push(`  Unmeasured: ${result.reason}`);
  else if (result.status === 'none') lines.push('  No pick.');
  else if (!result.packages)
    lines.push(
      `  The pick was read from ${result.signal}. Run ${inspect} --transcript to read the messages.`,
    );
  else if (run.reasoning.length === 0)
    lines.push(`  No message names ${result.pick}.`);
  else
    lines.push(
      ...run.reasoning
        .slice(0, PAGE_MESSAGES)
        .map((text) => `  "${line(text)}"`),
      ...(run.reasoning.length > PAGE_MESSAGES
        ? [
            `  ${run.reasoning.length - PAGE_MESSAGES} more. Run ${inspect} --transcript.`,
          ]
        : []),
    );

  const { finished, unfinished } = requests;
  const { unread } = run.requests;
  lines.push('', 'Requests outside package registries and model APIs');
  if (unread) lines.push(`  Unmeasured: ${unread}`);
  if (!unread && finished.length + unfinished.length === 0)
    lines.push('  none');
  lines.push(
    ...finished.slice(0, PAGE_REQUESTS).map((request) => `  ${request}`),
    ...(finished.length > PAGE_REQUESTS
      ? [
          `  ${finished.length - PAGE_REQUESTS} more. Run ${inspect} --requests.`,
        ]
      : []),
    ...(requests.unfinishedCount > 0
      ? [
          `  ${requests.unfinishedCount} ${requests.finishKnown ? 'never finished' : 'started, finish Unmeasured'}. Run ${inspect} --requests.`,
        ]
      : []),
  );

  if (run.liveCalls) lines.push('', ...liveCallLines(run.liveCalls, inspect));

  lines.push(
    '',
    ...usageSection(run.usage, oneLine),
    '',
    'Changes',
    ...(run.diffstat === null
      ? ['  Unmeasured: the bundle has no diffstat.txt.']
      : run.diffstat
        ? run.diffstat.split('\n').map((stat) => `  ${stat.trim()}`)
        : ['  No files changed.']),
    ...(run.diffCut
      ? [
          `  Diff truncated at the runner's limit; the bundle doesn't keep the rest. Run ${inspect} --diff to see the kept part.`,
        ]
      : []),
    '',
    `Bundle    ${result.dir}`,
    `More      ${inspect} --diff, --transcript, --requests or --json`,
    ...(run.next.length > 0
      ? ['', 'Next', ...run.next.map((next) => `  ${next}`)]
      : []),
  );
  return lines;
}

/**
 * The calls the relay forwarded to the test keys' hosts, or failed to: phase, method, host and path, the status or
 * the relay's failure, and whether a key went in. No header, body or query was recorded.
 */
function liveCallLines(calls: LiveCall[], inspect: string): string[] {
  return [
    "Live calls to your test keys' hosts",
    ...(calls.length === 0 ? ['  none'] : []),
    ...calls
      .slice(0, PAGE_REQUESTS)
      .map(
        (call) =>
          `  ${call.phase.padEnd(5)}  ${line(`${call.method ?? '-'} ${call.host}${call.path ?? ''}`)}  ${call.status ?? `relay failed (${call.relayError})`}${call.keyAdded ? ', key added' : ''}`,
      ),
    ...(calls.length > PAGE_REQUESTS
      ? [`  ${calls.length - PAGE_REQUESTS} more. Run ${inspect} --json.`]
      : []),
  ];
}

/**
 * What the bundle points at, each with what to run or change: the step a failed check failed on, the check files an
 * agent changed under a check that reads check_edited, then failed outside requests, prioritising 5xx responses.
 */
function nextLines(
  run: Omit<InspectedRun, 'next'>,
  manifest: Pick<BundleManifest, 'check' | 'stack'>,
  inspect: string,
): string[] {
  const next = [];
  const { check } = run.result;
  if (check?.status === 'check_edited')
    next.push(editedCheckLine(check.editedFiles, manifest, inspect));
  if (check?.status === 'failed') {
    // The reason names the step that failed: "the build failed.", "your check command failed."
    const step = check.reason?.replace(/\.$/, '') ?? 'the check failed';
    const exit =
      run.checkExitCode === null ? '' : ` with exit code ${run.checkExitCode}`;
    next.push(
      `${step[0]!.toUpperCase()}${step.slice(1)}${exit}. Run ${inspect} --diff to see what the agent changed.`,
    );
  }
  const failures = run.failures.requests;
  const serverErrors = failures.filter(
    ({ status }) => status !== null && status >= 500,
  );
  const hosts = [...new Set(serverErrors.map(({ host }) => host))];
  const statuses = [...new Set(serverErrors.map(({ status }) => status))];
  if (hosts.length > 0) {
    next.push(
      `Requests to ${hosts[0]}${hosts.length > 1 ? ` and ${hosts.length - 1} other host${hosts.length > 2 ? 's' : ''}` : ''} got ${statuses.join(' or ')} inside the sandbox. Run ${inspect} --requests to list them.`,
    );
    return next;
  }

  const byHost = new Map<string, Set<string>>();
  for (const { host, status } of failures) {
    if (status !== null && status < 400) continue;
    const reasons = byHost.get(host) ?? new Set<string>();
    reasons.add(status === null ? 'connection failed' : String(status));
    byHost.set(host, reasons);
  }
  if (byHost.size > 0) {
    const shown = [...byHost]
      .slice(0, PAGE_FAILURES)
      .map(([host, reasons]) => `${host} (${[...reasons].join(', ')})`);
    const more = byHost.size - shown.length;
    next.push(
      `Failed requests to ${shown.join(', ')}${more ? ` and ${more} more` : ''}. Run ${inspect} --requests to list them.`,
    );
  }
  return next;
}

/**
 * The change to make for a check the agent edited. A check with the job's command and no default steps depends only on
 * the files check.files lists, one with only default steps on none of them, and one with both on either. With both,
 * the stack's own check under this runner's check version (`SUCCESS_CHECK_VERSION`) says which edited files it reads
 * whole and which only some keys of, such as package.json's build scripts, and the rest are ones check.files lists;
 * without that, each file gets both changes. The run records an edited file's path, not which of its keys changed,
 * so a file the own check reads only keys of gets both changes, each under its condition. A bundle from before runs
 * recorded the files names none.
 */
function editedCheckLine(
  files: string[] | undefined,
  { check, stack }: Pick<BundleManifest, 'check' | 'stack'>,
  inspect: string,
): string {
  if (!files)
    return `The agent changed a file the check depends on. Run ${inspect} --diff to see which.`;
  const named = fileList(files);
  const pronoun = (some: string[]) => (some.length === 1 ? 'it' : 'them');
  const them = pronoun(files);
  if (check?.source === 'custom')
    return `The agent changed ${named}, which check.files lists. Remove ${them} from check.files and run again: your check can still read ${them}.`;
  if (check?.source !== 'both')
    return `The agent changed ${named}, which the test app's own check depends on. To measure such runs, set check.default to false and add a check.command.`;
  const own =
    check.version === SUCCESS_CHECK_VERSION && stack
      ? defaultSuccessCheck(stack.slug)?.dependsOn
      : undefined;
  if (!own)
    return `The agent changed ${named}. If check.files lists ${files.length === 1 ? 'it' : 'any of them'}, remove ${files.length === 1 ? 'it' : 'those'}: your check can still read ${them}. If the test app's own check depends on ${files.length === 1 ? 'it' : 'any of them'}, set check.default to false. Then run again.`;
  // A file the own check reads whole, a file it reads only some keys of, and one it doesn't read.
  const keysOf = (file: string) =>
    own.filter(({ path }) => path === file).map(({ key }) => key);
  const depended = files.filter((file) => keysOf(file).includes(undefined));
  const keyed = files.filter(
    (file) => keysOf(file).length > 0 && !depended.includes(file),
  );
  const listed = files.filter((file) => keysOf(file).length === 0);
  return [
    `The agent changed ${named}.`,
    ...(listed.length > 0
      ? [
          `Remove ${fileList(listed)} from check.files: your check can still read ${pronoun(listed)}.`,
        ]
      : []),
    ...(depended.length > 0
      ? [
          `The test app's own check depends on ${fileList(depended)}, so set check.default to false; if check.files lists ${pronoun(depended)} too, remove ${pronoun(depended)} there.`,
        ]
      : []),
    // The run records which files changed, not which of a file's keys, so either change may be the one needed.
    ...keyed.map(
      (file) =>
        `The test app's own check reads only ${fileList(keysOf(file).filter((key) => key !== undefined))} in ${file}: if the agent changed ${keysOf(file).length === 1 ? 'it' : 'any of them'}, set check.default to false, and if check.files lists ${file}, remove it there.`,
    ),
    'Then run again.',
  ].join(' ');
}

/**
 * A short preview of failed requests and commands with hints to read the full views. A command's benign exit, a
 * probe's miss or a teardown's signal, is left to the transcript.
 */
function failureLines(
  commands: InspectedRun['failures']['commands'],
  requests: string[],
  inspect: string,
): string[] {
  const tools = commands.flatMap(({ command, exitCode, benign }) =>
    benign ? [] : [`  exit ${exitCode}  ${line(command)}`],
  );
  if (requests.length === 0 && tools.length === 0) return [];
  return [
    '',
    'Failures',
    ...requests.slice(0, PAGE_FAILURES).map((request) => `  ${request}`),
    ...(requests.length > PAGE_FAILURES
      ? [
          `  ${requests.length - PAGE_FAILURES} more request failures. Run ${inspect} --requests.`,
        ]
      : []),
    ...tools.slice(0, PAGE_FAILURES),
    ...(tools.length > PAGE_FAILURES
      ? [
          `  ${tools.length - PAGE_FAILURES} more tool failures. Run ${inspect} --transcript.`,
        ]
      : []),
  ];
}

function diffLines(run: InspectedRun): string[] {
  if (run.diff === null)
    return [
      `Unmeasured: ${join(run.result.dir, BUNDLE_PATHS.artifacts)} has no diff.patch.`,
    ];
  if (!run.diff.trim()) return ['No files changed.'];
  return [
    ...run.diff.replace(/\n$/, '').split('\n'),
    ...(run.diffCut
      ? [
          '',
          "Diff truncated at the runner's limit; the lines above are the kept start.",
        ]
      : []),
  ];
}

const ENTRY_LABELS: Record<TranscriptEntry['kind'], string> = {
  message: 'agent',
  command: '$',
  search: 'search',
  fetch: 'fetch',
  edit: 'edit',
  tool: 'tool',
};

/**
 * The transcript a step at a time, each in full with its own line breaks after a label for its kind, and an error
 * excerpt under each failed tool call.
 */
export function transcriptLines(transcript: Transcript): string[] {
  if (transcript.format === null) return [`Unmeasured: ${transcript.reason}`];
  if (transcript.entries.length === 0) return ['No steps in transcript.'];
  return transcript.entries.flatMap(({ kind, text, failure }) => [
    ...`${ENTRY_LABELS[kind]} ${text}`.split('\n'),
    ...(failure
      ? [
          `  exit ${failure.exitCode}`,
          ...failure.output.map((line) => `  ${line}`),
        ]
      : []),
  ]);
}

/** The offsets `--requests` prints before a line, `+MM:SS` for each request it joins, comma-separated. */
function offset(times: number[] | undefined): string {
  if (!times?.length) return '';
  const mmss = (sec: number) => {
    const whole = Math.floor(sec);
    return `+${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
  };
  return `${times.map(mmss).join(', ')}  `;
}

function requestLines(
  run: InspectedRun,
  {
    finished,
    unfinished,
    finishKnown,
    elapsed,
    unfinishedElapsed,
  }: OutsideRequestLines,
): string[] {
  const { unread } = run.requests;
  if (!unread && finished.length + unfinished.length === 0)
    return ['No requests outside package registries and model APIs.'];
  return [
    ...(unread ? [`Unmeasured: ${unread}`] : []),
    ...finished.map((request) => `${offset(elapsed.get(request))}${request}`),
    ...unfinished.map(
      (request) =>
        `${offset(unfinishedElapsed.get(request))}${request} (${finishKnown ? 'never finished' : 'started, finish Unmeasured'})`,
    ),
  ];
}
