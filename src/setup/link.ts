/**
 * ABOUTME: How a setup file and a DevTune setup relate: the file's content digest, the sync state of a
 * linked pair from that digest and DevTune's snapshot digest against what pull or push last saw
 * (`synced`), the name a DevTune setup goes by, and a DevTune setup written as a file. A file says
 * what it can (job, requests, the use request, tools, stacks, agents, the success check); what it can't (models,
 * building blocks, a tool neither yours nor a competitor) stays in DevTune, and push keeps it. A tool from DevTune's
 * catalogue comes by key, in a job or a copy, since DevTune doesn't send its signals.
 */
import { stringify } from 'yaml';

import { findCategoryRequests } from '../catalogue/categories';
import { CATEGORY_TOOLS } from '../catalogue/category-tools.generated';
import { setupEnvironments } from '../catalogue/environments';
import { REQUEST_INTENTS } from '../catalogue/prompt-intents';
import type {
  DevtuneCheck,
  DevtuneSetup,
  DevtuneSetupList,
} from '../cli/devtune-setups';
import { SELF_RUN_AGENTS } from '../cli/self-run-agents';
import { testKeyEntryName } from '../run/test-keys';
import { fileDigest } from './digest';
import { resolveSetup } from './resolve';
import {
  SETUP_AGENTS,
  setupFileSchema,
  type SetupFile,
  type SetupToolRef,
} from './schema';

export { canonical, fileDigest, runDigest } from './digest';

/**
 * A linked file's state against its DevTune setup: in_sync, local_changed, devtune_changed,
 * both_changed or orphaned (DevTune has no setup with its id). A file linked without `synced`, such
 * as one given an id by hand, can't tell what either side changed, so it is both_changed.
 */
export type SyncState =
  | 'in_sync'
  | 'local_changed'
  | 'devtune_changed'
  | 'both_changed'
  | 'orphaned';

export function syncState(
  file: SetupFile,
  setup: Pick<DevtuneSetup, 'snapshot_digest'> | undefined,
): SyncState {
  if (!setup) return 'orphaned';
  if (!file.synced) return 'both_changed';
  const local = fileDigest(file) !== file.synced.file;
  const devtune = setup.snapshot_digest !== file.synced.setup;
  if (local && devtune) return 'both_changed';
  if (local) return 'local_changed';
  if (devtune) return 'devtune_changed';
  return 'in_sync';
}

/** How `list` shows a state. */
export const SYNC_STATE_LABELS: Record<SyncState, string> = {
  in_sync: 'in sync',
  local_changed: 'local changed',
  devtune_changed: 'DevTune changed',
  both_changed: 'both changed',
  orphaned: 'not in DevTune',
};

/** DevTune's agent id for each name a setup file gives it, and back. */
const AGENT_KINDS = new Map(
  SELF_RUN_AGENTS.map((agent) => [agent.aliases[0]!, agent.kind as string]),
);
export const devtuneAgent = (name: string) => AGENT_KINDS.get(name) ?? name;

/**
 * The agents of `agents`, a file's, that DevTune's hosted tests don't offer (its catalogue leaves them out, as a
 * deployment that doesn't offer Muse Code does): they run only on this machine, so push saves no pair for them and pull
 * keeps them in the file.
 */
/** What push and a category copy say of each agent they saved no pair for. */
export function localOnlyNote(name: string) {
  const agent = SELF_RUN_AGENTS.find((each) => each.aliases[0] === name);
  return `${agent?.name ?? name} runs on your machine; DevTune's hosted tests don't offer it.`;
}

export function localOnlyAgents(
  agents: readonly string[] | undefined,
  catalogue: DevtuneSetupList['catalogue'],
): string[] {
  return (agents ?? []).filter(
    (name) =>
      !catalogue.agents.some((each) => each.agent === devtuneAgent(name)),
  );
}
const fileAgent = (kind: string) =>
  SETUP_AGENTS.find((name) => AGENT_KINDS.get(name) === kind);

/** A stack this version of agentpicks can name in a setup that runs in `runsIn`. */
export function nameableStack(slug: string, runsIn: string) {
  return setupEnvironments(runsIn).some((env) => env.slug === slug);
}

/** The longest name a DevTune setup's name gives it, short enough to type and to fit `list`'s table. */
const NAME_LENGTH = 30;

/** Words a shortened name doesn't end on. */
const TRAILING_WORDS = new Set([
  'a',
  'an',
  'and',
  'for',
  'in',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);

/**
 * A file name from a setup's name: lowercase letters and digits joined by hyphens, cut at a hyphen to
 * at most 30 characters, without a trailing word such as "and".
 */
function slugName(text: string) {
  const words = text
    .normalize('NFKD')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const kept: string[] = [];
  for (const word of words) {
    if ([...kept, word].join('-').length > NAME_LENGTH) break;
    kept.push(word);
  }
  while (kept.length > 1 && TRAILING_WORDS.has(kept.at(-1)!)) kept.pop();
  return kept.join('-') || words[0]?.slice(0, NAME_LENGTH) || 'setup';
}

/**
 * The name each DevTune setup goes by in list, pull and run, by id: a category setup or unedited
 * copy is its category's slug, any other its name as a file name, never a built-in category's slug.
 * Two setups that would share a name get -2, -3 and on.
 */
export function devtuneSetupNames(setups: DevtuneSetup[]): Map<string, string> {
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const setup of setups) {
    const file = devtuneSetupFile(setup);
    // A use request changes nothing its category's runs ask, so a copy that adds only one keeps its category's name; a
    // job line of its own is an edit.
    const unedited =
      'file' in file &&
      file.file.from !== undefined &&
      file.file.job === undefined &&
      !Object.keys(file.file.requests ?? {}).some(
        (intent) => intent !== 'use',
      ) &&
      !hasOwnTools(file.file);
    let base =
      unedited && setup.common_job ? setup.common_job : slugName(setup.name);
    if (!unedited && findCategoryRequests(base)) base = `${base}-setup`;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    names.set(setup.id, name);
  }
  return names;
}

/**
 * Whether a `from` file measures other tools than its template's: a full entry or another catalogue tool by key. A
 * copy that measures fewer of its template's tools, such as one made before the template gained a tool, keeps its
 * template's name.
 */
export function hasOwnTools(file: SetupFile) {
  if (!file.from) return false;
  const templateKeys = CATEGORY_TOOLS[file.from] ?? [];
  const listed = [
    file.tools?.own,
    ...(file.tools?.competitors ?? []),
    ...(file.tools?.others ?? []),
  ].filter((ref) => ref !== undefined);
  return listed.some(
    (ref) => typeof ref !== 'string' || !templateKeys.includes(ref),
  );
}

/** A DevTune setup's tool as a file names it: a key, or a full entry for the schema to check. */
function setupTool(setup: DevtuneSetup) {
  const templateKeys =
    setup.kind === 'own' ? [] : (CATEGORY_TOOLS[setup.common_job ?? ''] ?? []);
  return (key: string): SetupToolRef => {
    if (templateKeys.includes(key)) return key;
    const row = setup.tools.find((each) => each.tool_key === key);
    // DevTune sends no signals for a catalogue tool.
    if (!row?.signals) return key;
    return fileTool({ ...row, signals: row.signals }) as SetupToolRef;
  };
}

/**
 * The tools a DevTune setup measures beside its own and its competitors, as `tools.others` lists them: its template's
 * in the template's order, then the rest in DevTune's. `roles`, given, are the own tool and competitors by key to leave
 * out in place of the ones DevTune holds, as a file that has moved a tool between them names them.
 */
export function setupOthers(
  setup: DevtuneSetup,
  roles: readonly string[] = [
    ...(setup.own_tool_key ? [setup.own_tool_key] : []),
    ...setup.competitor_tool_keys,
  ],
): SetupToolRef[] {
  const templateKeys =
    setup.kind === 'own' ? [] : (CATEGORY_TOOLS[setup.common_job ?? ''] ?? []);
  const held = setup.tools.map((row) => row.tool_key);
  return [
    ...templateKeys.filter((key) => held.includes(key)),
    ...held.filter((key) => !templateKeys.includes(key)),
  ]
    .filter((key) => !roles.includes(key))
    .map(setupTool(setup));
}

/** DevTune's stored tool signals in the file's shape: empty lists and editor state left out. */
function fileSignals(signals: Record<string, unknown>) {
  const { dismissedYieldsTo: _dismissed, packages, ...rest } = signals;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest))
    if (!(Array.isArray(value) && value.length === 0) && value !== undefined)
      kept[key] = value;
  const named = Object.fromEntries(
    Object.entries((packages ?? {}) as Record<string, unknown>).filter(
      ([, list]) => Array.isArray(list) && list.length > 0,
    ),
  );
  if (Object.keys(named).length) kept.packages = named;
  return kept;
}

/** A customer-authored DevTune tool as a file's full entry. */
export function fileTool(
  row: DevtuneSetup['tools'][number] & {
    signals: Record<string, unknown>;
  },
) {
  return {
    key: row.tool_key,
    name: row.display_name,
    ...(row.brand_domain ? { domain: row.brand_domain } : {}),
    signals: fileSignals(row.signals),
  };
}

/**
 * A setup's success check as a file writes it: only what differs from the default (the test app's own check on, no
 * command, no files, no keys, no working call), so a setup with none of them writes no check. A DevTune that sends no check, one from before setups held them,
 * keeps the file's own (`kept`). DevTune names a check's test keys alone, so for each name it attaches the file keeps
 * its own entry, with its header and hosts, or else writes the bare name, a key stored in DevTune; names DevTune
 * doesn't attach are dropped. DevTune's working call is written as it holds it. A DevTune from before keys or working
 * calls keeps the file's own.
 */
export function fileCheck(
  check: DevtuneCheck | null | undefined,
  kept: SetupFile['check'],
): SetupFile['check'] {
  if (check === undefined) return kept;
  const keys =
    check?.keys === undefined
      ? kept?.keys
      : check.keys.map(
          (name) =>
            kept?.keys?.find((key) => testKeyEntryName(key) === name) ?? name,
        );
  const line =
    check?.working_call === undefined
      ? kept?.working_call
      : check.working_call
        ? fileWorkingCall(check.working_call)
        : undefined;
  const written = {
    ...(check?.default === false ? { default: false } : {}),
    ...(check?.command ? { command: check.command } : {}),
    ...(check?.timeout != null ? { timeout: check.timeout } : {}),
    ...(check?.files?.length ? { files: check.files } : {}),
    ...(keys?.length ? { keys } : {}),
    ...(line ? { working_call: line } : {}),
  };
  return Object.keys(written).length ? written : undefined;
}

/** DevTune's working call as a file writes it: what differs from its defaults (any method and path, 2xx, the run). */
function fileWorkingCall(
  line: NonNullable<DevtuneCheck['working_call']>,
): NonNullable<NonNullable<SetupFile['check']>['working_call']> {
  return {
    label: line.label,
    host: line.host,
    ...(line.method ? { method: line.method } : {}),
    ...(line.path_prefix ? { path_prefix: line.path_prefix } : {}),
    ...(line.status !== '2xx' ? { status: line.status } : {}),
    ...(line.counts !== 'run' ? { counts: line.counts } : {}),
  };
}

/**
 * A DevTune setup as a setup file, or why it can't be one: a job is its line, requests and tools;
 * a copy or category setup is `from` its template, with its job line when it isn't the template's and the requests that
 * differ from the template's (null for one it leaves out), and either with its use request and success check. Both list every tool the
 * setup measures: its own, its competitors, and the others (`tools.others`). In both, a tool the
 * customer authored is a full entry with its signals and a tool from DevTune's catalogue, whose signals DevTune doesn't
 * send, is its key. `keep` carries the local file's own repo and runs, its check when DevTune sends none, and its
 * agents DevTune holds no pair for because they run only on this machine (`localOnlyAgents`). `keep.full`, as `pull`
 * passes it, writes a copy's job line and every request it holds even where they are the template's, so the file
 * needs nothing filled from `from:`; list, names and push compare the compact shape.
 */
export function devtuneSetupFile(
  setup: DevtuneSetup,
  keep: Pick<SetupFile, 'repo' | 'runs' | 'check'> & {
    localAgents?: string[];
    full?: boolean;
  } = {},
): { file: SetupFile } | { problem: string } {
  const from =
    setup.kind === 'own' ? null : findCategoryRequests(setup.common_job ?? '');
  if (setup.kind !== 'own' && !from)
    return {
      problem: `It is a job from the common job ${setup.common_job}, which this version of agentpicks doesn't have. Update agentpicks, then try again.`,
    };
  const tool = setupTool(setup);
  const requests = Object.fromEntries(
    REQUEST_INTENTS.flatMap((intent): [string, string | null][] => {
      const text = setup.requests[intent];
      // A job's improve request isn't saved by a job save, so the file leaves it to DevTune.
      if (!from) return !text || intent === 'improve' ? [] : [[intent, text]];
      const published = from.prompts.find((p) => p.intent === intent)?.text;
      // A copy that leaves out a request its category asks says so with null.
      if (!text) return published ? [[intent, null]] : [];
      return text === published && !keep.full ? [] : [[intent, text]];
    }),
  );
  const own = setup.own_tool_key ? tool(setup.own_tool_key) : undefined;
  const check = fileCheck(setup.check, keep.check);
  const competitors = setup.competitor_tool_keys.map(tool);
  const others = setupOthers(setup);
  const stacks = setup.environments
    .map((env) => env.slug)
    .filter((slug) => nameableStack(slug, from?.slug ?? 'job-'));
  const agents = [
    ...new Set([
      ...setup.agent_models.flatMap((entry) => fileAgent(entry.agent) ?? []),
      ...(keep.localAgents ?? []),
    ]),
  ];
  const parsed = setupFileSchema.safeParse({
    // A copy with a job line of its own keeps it; one with its template's leaves it to the template, unless full.
    ...(from
      ? {
          from: from.slug,
          ...(setup.name !== from.name || keep.full ? { job: setup.name } : {}),
        }
      : { job: setup.name }),
    ...(Object.keys(requests).length ? { requests } : {}),
    // A template setup writes others even when empty, so a run doesn't fill in common job tools the job doesn't hold.
    ...(own !== undefined || competitors.length || others.length || from
      ? {
          tools: {
            ...(own !== undefined ? { own } : {}),
            ...(competitors.length ? { competitors } : {}),
            ...(others.length || from ? { others } : {}),
          },
        }
      : {}),
    ...(keep.repo !== undefined
      ? { repo: keep.repo }
      : stacks.length
        ? { stacks }
        : {}),
    ...(agents.length ? { agents } : {}),
    ...(keep.runs !== undefined ? { runs: keep.runs } : {}),
    ...(check !== undefined ? { check } : {}),
  });
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    return {
      problem: `DevTune holds ${issue!.path.join('.') || 'a field'} in a form a job file can't: ${issue!.message} Change it in DevTune, then pull again.`,
    };
  }
  return { file: parsed.data };
}

/**
 * Whether a DevTune setup, written as a file, passes the file's checks against the tools it holds, as the file pull
 * writes: linked to it and in sync, so it may keep what DevTune holds, such as a public board's competitors or a
 * job's shorter line.
 */
export function devtuneSetupProblems(
  setup: DevtuneSetup,
  name: string,
  file: SetupFile,
) {
  const { id: _id, synced: _synced, ...content } = file;
  const pulled: SetupFile = {
    ...content,
    id: setup.id,
    synced: { setup: setup.snapshot_digest, file: fileDigest(content) },
  };
  const resolved = resolveSetup(name, pulled, setup.tools);
  return 'setup' in resolved ? [] : resolved.problems;
}

/**
 * A link between a file and the DevTune setup it saw: the setup's id and snapshot digest, and whether DevTune holds
 * the file's check (false for a DevTune from before setups held checks, which sent none or refused one).
 */
export interface SetupLink {
  id: string;
  setupDigest: string;
  checkHeld: boolean;
}

/**
 * The digest a link records as the file it saw: of what DevTune holds, so a file whose check DevTune doesn't hold
 * reads local_changed, and push sends the check again while pull keeps it as the file's own change.
 */
export function syncedFileDigest(file: SetupFile, link: SetupLink): string {
  return fileDigest(link.checkHeld ? file : { ...file, check: undefined });
}

/**
 * The file's YAML, with `id` and `synced` first. The `synced.file` digest is of the content
 * written, so the file reads as in sync until it is edited, unless DevTune doesn't hold its check.
 */
export function linkedSetupYaml(file: SetupFile, link: SetupLink): string {
  const { id: _id, synced: _synced, ...content } = file;
  const linked: SetupFile = {
    id: link.id,
    synced: { setup: link.setupDigest, file: syncedFileDigest(content, link) },
    ...content,
  };
  return stringify(linked, { lineWidth: 0 });
}
