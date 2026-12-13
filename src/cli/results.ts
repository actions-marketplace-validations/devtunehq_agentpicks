/**
 * ABOUTME: `agentpicks results [dir…] [--json | --markdown]`: which tool each run in a bundle directory picked,
 * read from its bundle with the early-stop watcher's own rule (`readWatchPick`) and the patterns
 * the run recorded, and named by catalogue tool where its packages match one (`pickedTools`), as a
 * table at most 100 columns wide with a count per setup (use runs counted by their check, apart from the picks), and
 * per agent and stack when a setup's runs span several, then the runs' tokens summed where each bundle proves its whole
 * run's usage (`src/usage/`), the same
 * table as GitHub Markdown (the Action's job summary), or as JSON rows naming each agent by its `--agent` name. A run with no pick reads `none`; one whose bundle or signals
 * can't be read reads `Unmeasured`, and so does one with no pick from a setup naming a catalogue
 * tool by key, whose signals only DevTune holds. A use run (`run --only use`) also shows its success check as its
 * bundle recorded it: passed, failed, timed out, or Unmeasured with why. DevTune's full analysis (the stated pick, the
 * decision trail, whether a passing check ran on your tool, rates) isn't here.
 */
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { shellArg } from '../assets/script';
import { readWatchPick, type WatchPick } from '../assets/watch-pick-rule';
import type {
  BundleCheck,
  BundleManifest,
  CheckStatus,
} from '../bundle/schema';
import {
  CATALOGUE_TOOL_IDENTITIES,
  CATEGORY_TOOLS,
} from '../catalogue/category-tools.generated';
import type { RequestIntent } from '../catalogue/prompt-intents';
import { COMMAND_NOT_FOUND_EXIT } from '../run/success-check';
import { checkTimeLimit, timedOutLimitSec } from '../setup/rules';
import type { RunUsage } from '../usage/read-usage';
import {
  bundleUsage,
  resultsTokensLine,
  unmeasuredUsage,
  usageRow,
  type UsageRow,
} from '../usage/usage-text';
import { DEFAULT_OUT_DIR } from './args';
import { CUSTOM_SETUP_CATEGORY_PREFIX } from './bundle';
import { BundleError, parseArgsError, UsageError } from './errors';
import { agentpicksInvocation } from './invocation';
import {
  type ResultWorkingCall,
  resultWorkingCall,
  UNMEASURED,
} from './results-working-call';
import { agentSlug } from './self-run-agents';
import { isFormatControl, jsonText } from './terminal-text';
import { findBundles, readBundle, type BundleOnDisk } from './upload';

/** Where `agentpicks run` writes bundles unless --out says otherwise. */
export const DEFAULT_RUNS_DIR = 'agentpicks-runs';

export interface ResultRow {
  /** The bundle directory. */
  dir: string;
  /** The run id, or the directory's name when its manifest can't be read. */
  runId: string;
  /** The job file's name, or the built-in common job; null when the manifest can't be read. */
  job: string | null;
  /** The agent's `--agent` name (`claude-code`, `agentSlug`); null when the manifest can't be read. */
  agent: string | null;
  model: string | null;
  status: 'picked' | 'none' | 'unmeasured';
  /** The packages, code or config file that show the pick; null without one. */
  tool: string | null;
  /**
   * The pick as results counts it: the catalogue tool keys its packages match (`sentry`), any package no tool
   * matches by its own name, or `tool` for a code or config pick; null without a pick.
   */
  pick: string | null;
  /** A package pick's packages; null for any other run. */
  packages: string[] | null;
  signal: 'package' | 'code' | 'config' | null;
  /** Why the run reads Unmeasured. */
  reason: string | null;
  /** A use run's success check; null for any other run. */
  check: ResultCheck | null;
  /** A use run's working call, graded; null for a run without one. */
  workingCall: ResultWorkingCall | null;
  /** The request the run asked: `add`, or `use` for `run --only use`; null when the manifest can't be read. */
  intent: RequestIntent | null;
  /** The starter stack the run tested; null for a repository run, or when the manifest can't be read. */
  stack: string | null;
  /** The repository a `--repo` run tested; null for a stack run, or when the manifest can't be read. */
  repository: BundleManifest['repository'] | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Seconds from the run's start to its finish; null when the manifest can't be read. */
  wallSec: number | null;
  /** The run's tokens, where its bundle proves the whole run's usage; else Unmeasured with why. */
  usage: UsageRow;
}

/**
 * A use run's check as results shows it: its status (`not_run` with --no-check), the CHECK cell, and why. A
 * check_edited check whose bundle names the files the agent changed has them in `editedFiles`.
 */
export interface ResultCheck {
  status: CheckStatus | 'not_run';
  shown: 'passed' | 'failed' | 'timed out' | typeof UNMEASURED;
  reason: string | null;
  editedFiles?: string[];
}

interface ResultsContext {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  io: { env: Record<string, string | undefined> };
}

/** Runs `agentpicks results`; exits non-zero, naming the fix, when a directory holds no bundle. */
export function resultsCommand(argv: string[], ctx: ResultsContext): number {
  const { format, dirs } = parseResultsArgs(argv, ctx.io.env);
  // A directory and a bundle inside it name the same run once.
  const rows = [
    ...new Set(
      dirs.flatMap((dir) =>
        bundleDirs(dir, ctx).map((bundle) => resolve(bundle)),
      ),
    ),
  ]
    .map(resultRow)
    .sort(
      (a, b) =>
        (a.startedAt ?? '￿').localeCompare(b.startedAt ?? '￿') ||
        a.dir.localeCompare(b.dir),
    );
  if (format === 'json') {
    ctx.out(jsonText(rows, ctx.io.env));
    return 0;
  }
  const lines =
    format === 'markdown' ? resultsMarkdown(rows) : resultsTable(rows);
  for (const line of lines) ctx.out(line);
  return 0;
}

function parseResultsArgs(
  argv: string[],
  env: ResultsContext['io']['env'],
): {
  format: 'table' | 'json' | 'markdown';
  dirs: string[];
} {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: { json: { type: 'boolean' }, markdown: { type: 'boolean' } },
    });
  } catch (error) {
    throw parseArgsError(
      error,
      'results',
      'bundle directories, and --json or --markdown',
      env,
    );
  }
  const { json, markdown } = parsed.values;
  if (json && markdown)
    throw new UsageError(
      `${agentpicksInvocation(env)} results prints JSON or Markdown, not both: pass --json or --markdown.`,
    );
  const dirs = parsed.positionals;
  return {
    format: json ? 'json' : markdown ? 'markdown' : 'table',
    dirs: dirs.length > 0 ? dirs : [DEFAULT_RUNS_DIR],
  };
}

/** The bundles in `given`, read from `cwd`; a missing directory names the `run` that writes bundles there. */
function bundleDirs(given: string, ctx: ResultsContext): string[] {
  const dir = resolve(ctx.cwd, given);
  if (!existsSync(dir)) {
    const out =
      dir === resolve(ctx.cwd, DEFAULT_OUT_DIR)
        ? ''
        : ` --out ${shellArg(given)}`;
    throw new BundleError(
      `${dir} doesn't exist. Run ${agentpicksInvocation(ctx.io.env)} run <job>${out} to write bundles there, or pass its --out directory.`,
    );
  }
  return findBundles(dir);
}

/** One run's row; a bundle that fails its checks reads Unmeasured, with why. */
export function resultRow(dir: string): ResultRow {
  let bundle: BundleOnDisk;
  try {
    bundle = readBundle(dir);
  } catch (error) {
    if (!(error instanceof BundleError)) throw error;
    return {
      dir,
      runId: basename(dir),
      job: null,
      agent: null,
      model: null,
      status: 'unmeasured',
      tool: null,
      pick: null,
      packages: null,
      signal: null,
      reason: error.message,
      check: null,
      workingCall: null,
      intent: null,
      stack: null,
      repository: null,
      startedAt: null,
      finishedAt: null,
      wallSec: null,
      usage: unmeasuredUsage(error.message),
    };
  }
  return bundleResultRow(bundle);
}

/** The row of a bundle `readBundle` already read and checked, with its usage when the caller has read it. */
export function bundleResultRow(
  bundle: BundleOnDisk,
  usage: RunUsage = bundleUsage(bundle),
): ResultRow {
  const { dir, manifest, setup, earlyStop } = bundle;
  const { category } = manifest.request;
  const custom = category.startsWith(CUSTOM_SETUP_CATEGORY_PREFIX);
  // Only the patterns the run watched for: a later catalogue could read an old run differently.
  const watched: WatchPick = earlyStop
    ? readWatchPick(
        Object.fromEntries(
          [...bundle.contents].map(([name, bytes]) => [
            name,
            bytes.toString('utf8'),
          ]),
        ),
        earlyStop,
      )
    : {
        status: 'unmeasured',
        reason:
          'the bundle was written before agentpicks recorded the early-stop patterns a run watches for. Run it again to read its pick.',
      };
  // No pick by the patterns could still be a pick of a tool they don't hold.
  const pick: WatchPick =
    watched.status === 'none' && setup?.unrecognised?.length
      ? {
          status: 'unmeasured',
          reason: `${setup.name} measures ${setup.unrecognised.join(', ')} from DevTune's catalogue, and this machine has no signals for ${setup.unrecognised.length === 1 ? 'it' : 'them'}.`,
        }
      : watched;
  const tool = pickTool(pick);
  const packages =
    pick.status === 'picked' && pick.signal === 'package'
      ? pick.packages
      : null;
  return {
    dir,
    runId: manifest.runId,
    job:
      setup?.name ??
      (custom ? category.slice(CUSTOM_SETUP_CATEGORY_PREFIX.length) : category),
    agent: agentSlug(manifest.agent.kind),
    model: manifest.agent.model,
    status: pick.status,
    tool,
    pick: packages
      ? pickedTools(packages, toolCategory(category, setup?.from)).join(' + ')
      : tool,
    packages,
    signal: pick.status === 'picked' ? pick.signal : null,
    reason: pick.status === 'unmeasured' ? pick.reason : null,
    check:
      manifest.request.intent === 'use' ? resultCheck(manifest.check) : null,
    workingCall: manifest.check?.workingCall
      ? resultWorkingCall(manifest.check.workingCall)
      : null,
    intent: manifest.request.intent,
    stack: manifest.stack?.slug ?? null,
    repository: manifest.repository ?? null,
    startedAt: manifest.startedAt,
    finishedAt: manifest.finishedAt,
    wallSec: Math.max(
      0,
      Math.round(
        (Date.parse(manifest.finishedAt) - Date.parse(manifest.startedAt)) /
          1000,
      ),
    ),
    usage: usageRow(usage),
  };
}

/** A display name or alias in a package name's form: lower case, spaces as hyphens (`New Relic`, `new-relic`). */
const nameForm = (text: string) =>
  text.trim().toLowerCase().replace(/\s+/g, '-');

/**
 * The category whose tools a run's picked packages are named by (`pickedTools`): its setup's `from`, else the run's
 * category, or none for a custom setup with no `from`.
 */
export function toolCategory(
  category: string,
  from: string | null | undefined,
): string | null {
  return (
    (from ??
      (category.startsWith(CUSTOM_SETUP_CATEGORY_PREFIX) ? null : category)) ||
    null
  );
}

/**
 * Each picked package's catalogue tool, by the tool keys, names and aliases agentpicks ships: a tool whose key, or
 * display name or an alias in a package name's form, is the whole of a scoped package's scope (`@sentry/nextjs`
 * reads as `sentry`) or of an unscoped package's name (`stripe`, `resend`). Nothing narrower matches: a word of a
 * name (`quill-delta`) or a name that only reads like a key (`next-auth`, `@supabase/auth-js`) keeps its own name,
 * since a wrong tool reads worse than a package. Only the category's tools are candidates, or every catalogue tool
 * for a custom setup with no `from`; a package matching more than one keeps its own name too. Each tool is named
 * once, in package order.
 */
export function pickedTools(
  packages: string[],
  category: string | null,
): string[] {
  const candidates =
    (category ? CATEGORY_TOOLS[category] : undefined) ??
    Object.keys(CATALOGUE_TOOL_IDENTITIES);
  const toolOf = (pkg: string) => {
    const name = (/^@([^/]+)\//.exec(pkg)?.[1] ?? pkg).toLowerCase();
    const matches = candidates.filter((key) => {
      const identity = CATALOGUE_TOOL_IDENTITIES[key];
      return [
        key,
        ...(identity ? [identity.displayName, ...identity.aliases] : []),
      ].some((form) => nameForm(form) === name);
    });
    return matches.length === 1 ? matches[0]! : pkg;
  };
  return [...new Set(packages.map(toolOf))];
}

/** A duration in seconds as the table shows it: `45s`, `3m05s`, `1h02m`. */
export function durationWords(sec: number): string {
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  if (s < 3600)
    return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

/** What the STACK column shows: the starter stack, or `repo@<short commit>` for a repository run. */
export function stackWords(row: Pick<ResultRow, 'stack' | 'repository'>) {
  if (row.stack !== null) return row.stack;
  if (row.repository) return `repo@${row.repository.commit.slice(0, 7)}`;
  return null;
}

/** A check's time limit in words: "20 seconds", "1 minute", "7 minutes". */
function limitWords(sec: number) {
  const { unit, count } = checkTimeLimit(sec);
  return `${count} ${count === 1 ? unit.slice(0, -1) : unit}`;
}

/** Why a failed check failed, by the step that failed. */
const FAILED_STEPS: Record<NonNullable<BundleCheck['failureKind']>, string> = {
  build: 'the build failed',
  typecheck: 'the typecheck failed',
  custom: 'your check command failed',
  other: 'the check failed',
};

/** Up to three files by name, then how many more: `a.js, b.js, c.js and 2 more`. */
export function fileList(files: string[]) {
  const named = files.slice(0, 3);
  const rest = files.length - named.length;
  const last = rest > 0 ? `${rest} more` : named.pop()!;
  return named.length ? `${named.join(', ')} and ${last}` : last;
}

/** A use run's check as the bundle recorded it, read as spec 49 §3.3 shows each status. */
export function resultCheck(check: BundleCheck | undefined): ResultCheck {
  const unmeasured = (
    status: ResultCheck['status'],
    reason: string,
  ): ResultCheck => ({ status, shown: UNMEASURED, reason });
  if (!check)
    return unmeasured('not_run', 'no success check ran (--no-check).');
  switch (check.status) {
    case 'passed':
      return { status: 'passed', shown: 'passed', reason: null };
    case 'failed':
      return {
        status: 'failed',
        shown: 'failed',
        reason: `${FAILED_STEPS[check.failureKind ?? 'other']}.`,
      };
    case 'timed_out': {
      const limit = timedOutLimitSec(check);
      return {
        status: 'timed_out',
        shown: 'timed out',
        reason: `the check didn't finish in ${limit === null ? 'its time limit' : limitWords(limit)}.`,
      };
    }
    case 'baseline_failed':
      return unmeasured(
        'baseline_failed',
        check.baselineStatus === 'timed_out'
          ? "the test app's own check doesn't finish before the agent starts."
          : "the test app doesn't pass its own check before the agent starts.",
      );
    case 'not_configured':
      return unmeasured(
        'not_configured',
        check.exitCode === COMMAND_NOT_FOUND_EXIT
          ? 'check command not found. Fix check.command in the job.'
          : 'no check for this test app. Add check.command to the job.',
      );
    case 'check_edited':
      return check.editedFiles
        ? {
            ...unmeasured(
              'check_edited',
              `the agent changed ${fileList(check.editedFiles)}.`,
            ),
            editedFiles: check.editedFiles,
          }
        : unmeasured('check_edited', 'the agent changed the check.');
    case 'needs_key':
      return unmeasured(
        'needs_key',
        'this check needs a key. Use a test mode or a mock in your check command.',
      );
    case 'error':
      return unmeasured(
        'error',
        check.reason ?? "the check couldn't run in the sandbox.",
      );
  }
}

function pickTool(pick: WatchPick): string | null {
  if (pick.status !== 'picked') return null;
  if (pick.signal === 'package') return pick.packages.join(' + ');
  if (pick.signal === 'code') return `code: ${clip(pick.match.trim())}`;
  return `config: ${pick.path}`;
}

/** The pick a run counts under: its tool, `none`, or `Unmeasured`. */
export function shown(row: ResultRow): string {
  if (row.status === 'none') return 'none';
  if (row.status === 'unmeasured') return UNMEASURED;
  return row.pick ?? row.tool!;
}

/** A use run's check as its setup's use line counts it: needs a key apart from the other reasons it's Unmeasured. */
function checkCount(check: ResultCheck): string {
  return check.status === 'needs_key' ? 'needs a key' : check.shown;
}

/** A run's note under the counts: why it reads Unmeasured, or why its check didn't pass. */
interface ResultNote {
  run: string;
  /** What the note says of the run, in results' own words: " is Unmeasured" or "'s check failed". */
  what: string;
  reason: string;
}

/** Each pick and how many runs picked it, most first, then by name; and the runs counted. */
interface PickCount {
  picks: [string, number][];
  total: number;
}

function countPicks(picks: string[]): PickCount {
  const counts = new Map<string, number>();
  for (const pick of picks) counts.set(pick, (counts.get(pick) ?? 0) + 1);
  return {
    picks: [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)),
    total: picks.length,
  };
}

/** What results shows of the rows, as one-line text both its table and its Markdown print. */
interface ResultsReport {
  /** The column titles, in capitals. */
  header: string[];
  cells: string[][];
  /**
   * Per setup and request, each pick and how many runs picked it, most first: the add runs' picks under the
   * setup's name, a use run's check results on a line of their own (`<job> use runs, check`). `what` is the
   * line's words after the setup's name, empty for the add runs. When the line's runs span more than one agent or
   * stack, `combinations` counts each agent and stack's picks the same way, by agent then stack; else it is empty.
   */
  counts: (PickCount & {
    setup: string;
    what: string;
    combinations: (PickCount & { agent: string; stack: string })[];
  })[];
  /** Each run that reads Unmeasured, then each use run whose check didn't pass, then each Unmeasured working call. */
  notes: ResultNote[][];
  /** The runs' tokens summed, under the counts; null for no runs. */
  tokens: string | null;
}

/**
 * With a use run among the rows, a CHECK column shows each use run's check, blank for any other run, and with a
 * working call among them a WORKING CALL column shows each graded one.
 */
function resultsReport(rows: ResultRow[]): ResultsReport {
  const checked = rows.some((row) => row.check !== null);
  const graded = rows.some((row) => row.workingCall !== null);
  const header = [
    'RUN',
    'JOB',
    'STACK',
    'INTENT',
    'AGENT',
    'MODEL',
    'TIME',
    'PICK',
    ...(checked ? ['CHECK'] : []),
    ...(graded ? ['WORKING CALL'] : []),
  ];
  const cells = rows.map((row) =>
    [
      row.runId.slice(0, 8),
      row.job ?? UNMEASURED,
      // A bundle that can't be read leaves the columns results added later blank, so its row stays narrow; the
      // note under the table says why it reads Unmeasured.
      stackWords(row) ?? '',
      row.intent ?? '',
      row.agent ?? UNMEASURED,
      row.model ?? UNMEASURED,
      row.wallSec === null ? '' : durationWords(row.wallSec),
      shown(row),
      ...(checked ? [row.check?.shown ?? ''] : []),
      ...(graded ? [row.workingCall?.shown ?? ''] : []),
    ].map(oneLine),
  );

  const bySetup = new Map<
    string,
    { setup: string; what: string; runs: ResultRow[] }
  >();
  // A bundle that can't be read has no setup to count it under; it is listed below.
  for (const row of rows) {
    if (row.job === null) continue;
    const setup = oneLine(row.job);
    // A use run was told the tool, so its pick isn't counted with the others: its check is.
    const what =
      row.intent === 'use'
        ? ' use runs, check'
        : row.intent === 'add' || row.intent === null
          ? ''
          : ` ${row.intent} runs`;
    const line = bySetup.get(`${setup}\0${what}`) ?? { setup, what, runs: [] };
    line.runs.push(row);
    bySetup.set(`${setup}\0${what}`, line);
  }
  const counted = (row: ResultRow) =>
    oneLine(
      row.intent === 'use'
        ? row.check
          ? checkCount(row.check)
          : UNMEASURED
        : shown(row),
    );
  const counts = [...bySetup.values()].map(({ setup, what, runs }) => {
    const byCombination = new Map<
      string,
      { agent: string; stack: string; runs: ResultRow[] }
    >();
    for (const row of runs) {
      const agent = oneLine(row.agent ?? UNMEASURED);
      const stack = oneLine(stackWords(row) ?? UNMEASURED);
      const combination = byCombination.get(`${agent}\0${stack}`) ?? {
        agent,
        stack,
        runs: [],
      };
      combination.runs.push(row);
      byCombination.set(`${agent}\0${stack}`, combination);
    }
    const combinations =
      byCombination.size > 1
        ? [...byCombination.values()]
            .sort(
              (a, b) =>
                a.agent.localeCompare(b.agent) ||
                a.stack.localeCompare(b.stack),
            )
            .map(({ agent, stack, runs: each }) => ({
              agent,
              stack,
              ...countPicks(each.map(counted)),
            }))
        : [];
    return { setup, what, ...countPicks(runs.map(counted)), combinations };
  });

  const note = (row: ResultRow, what: string, reason: string | null) => ({
    run: oneLine(row.runId.slice(0, 8)),
    what,
    reason: oneLine(reason ?? ''),
  });
  const unmeasured = rows
    .filter((row) => row.status === 'unmeasured')
    .map((row) => note(row, ' is Unmeasured', row.reason));
  const checks = rows
    .filter((row) => row.check && row.check.status !== 'passed')
    .map((row) =>
      note(
        row,
        `'s check ${row.check!.shown === UNMEASURED ? 'is Unmeasured' : row.check!.shown === 'failed' ? 'failed' : 'timed out'}`,
        row.check!.reason,
      ),
    );
  const workingCalls = rows
    .filter((row) => row.workingCall?.shown === UNMEASURED)
    .map((row) =>
      note(row, "'s working call is Unmeasured", row.workingCall!.reason),
    );
  return {
    header,
    cells,
    counts,
    notes: [unmeasured, checks, workingCalls],
    tokens: resultsTokensLine(rows.map((row) => row.usage)),
  };
}

/** The table's width at most, where its free-text columns can give up enough to fit. */
const TABLE_WIDTH = 100;

const runsWord = (total: number) => `${total} run${total === 1 ? '' : 's'}`;

/** A count's picks and runs as a line ends: `sentry 2, none 1 (3 runs)`, each pick set by `text`. */
const pickWords = (
  { picks, total }: PickCount,
  text: (pick: string) => string,
) =>
  `${picks.map(([pick, n]) => `${text(pick)} ${n}`).join(', ')} (${runsWord(total)})`;

/** The table, then a count of picks per setup, then why any run reads Unmeasured, its check didn't pass or its working call reads Unmeasured. */
export function resultsTable(rows: ResultRow[]): string[] {
  const { header, cells, counts, notes, tokens } = resultsReport(rows);
  const widths = header.map((title, i) =>
    Math.max(title.length, ...cells.map((row) => row[i]!.length)),
  );
  // Over TABLE_WIDTH, the widest of the free-text columns gives up a character at a time, down to its title.
  const trimmable = ['JOB', 'STACK', 'MODEL', 'PICK'].map((title) =>
    header.indexOf(title),
  );
  const width = () =>
    widths.reduce((sum, w) => sum + w, 0) + 2 * (widths.length - 1);
  while (width() > TABLE_WIDTH) {
    const widest = trimmable.reduce((a, b) =>
      widths[b]! > widths[a]! ? b : a,
    );
    if (widths[widest]! <= header[widest]!.length) break;
    widths[widest] = widths[widest]! - 1;
  }
  const line = (row: string[]) =>
    row
      .map((cell, i) => clip(cell, widths[i]!))
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
      .join('  ')
      // An add run's blank CHECK cell leaves no trailing spaces.
      .trimEnd();
  const lines = [
    line(header),
    ...cells.map(line),
    '',
    ...counts.flatMap(({ setup, what, combinations, ...count }) => [
      `${setup}${what}: ${pickWords(count, (text) => text)}`,
      ...combinations.map(
        ({ agent, stack, ...each }) =>
          `  ${agent} on ${stack}: ${pickWords(each, (text) => text)}`,
      ),
    ]),
    ...(tokens ? ['', tokens] : []),
  ];
  for (const group of notes)
    if (group.length > 0)
      lines.push(
        '',
        ...group.map(({ run, what, reason }) => `${run}${what}: ${reason}`),
      );
  return lines;
}

/**
 * The table as GitHub Markdown, for a job summary or a pull request: a heading, the table, then the counts and
 * notes as lists. Bundle text is set in code spans (`markdownCode`), so an agent's output shows as written.
 */
export function resultsMarkdown(rows: ResultRow[]): string[] {
  const { header, cells, counts, notes, tokens } = resultsReport(rows);
  const cell = (text: string) => (text ? markdownCode(text, true) : '');
  const lines = [
    '## Agent Picks results',
    '',
    `| ${header.map((title) => title[0] + title.slice(1).toLowerCase()).join(' | ')} |`,
    `|${header.map(() => ' --- |').join('')}`,
    ...cells.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ];
  if (counts.length > 0)
    lines.push(
      '',
      ...counts.flatMap(({ setup, what, combinations, ...count }) => [
        `- ${markdownCode(setup)}${what}: ${pickWords(count, markdownCode)}`,
        ...combinations.map(
          ({ agent, stack, ...each }) =>
            `  - ${markdownCode(agent)} on ${markdownCode(stack)}: ${pickWords(each, markdownCode)}`,
        ),
      ]),
    );
  // A paragraph of its own, so it doesn't fold into the last count.
  if (tokens) lines.push('', tokens);
  for (const group of notes)
    if (group.length > 0)
      lines.push(
        '',
        ...group.map(
          ({ run, what, reason }) =>
            `- ${markdownCode(run)}${what}: ${markdownCode(reason)}`,
        ),
      );
  return lines;
}

/**
 * One-line text as a Markdown code span, which GitHub shows as written: no link, email address, mention, HTML or
 * emphasis inside it renders, as each still would behind backslash escapes. The fence is longer than any run of
 * backticks in the text, and in a table cell a pipe is escaped, which GFM reads back as a pipe inside code.
 */
function markdownCode(text: string, inTable = false): string {
  const fence = '`'.repeat(
    Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1,
  );
  const body = inTable ? text.replaceAll('|', '\\|') : text;
  // A backtick at either end needs a space to keep it apart from the fence, and text with a space at both ends
  // needs one more each side to keep them; the code span drops one space each side, and a renderer that doesn't
  // shows the padding, so other text goes without.
  const pad = /^`|`$|^ .* $/.test(body) ? ' ' : '';
  return `${fence}${pad}${body}${pad}${fence}`;
}

/**
 * Bundle text on one line and without terminal controls, so a cell can't break the table, and
 * its width is the width it prints at.
 */
export function oneLine(text: string): string {
  // Format controls go first: `\s` counts U+FEFF as a space.
  const visible = Array.from(text)
    .filter((c) => !isFormatControl(c.codePointAt(0) ?? 0))
    .join('');
  return Array.from(visible.replace(/\s+/g, ' '))
    .filter((c) => {
      const code = c.codePointAt(0) ?? 0;
      return code >= 0x20 && (code < 0x7f || code > 0x9f);
    })
    .join('');
}

function clip(text: string, limit = 60): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
