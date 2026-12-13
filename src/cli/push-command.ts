/**
 * ABOUTME: `agentpicks push [<job>] [--link] [--job <id>] [--new] [--json]`: saves a setup file to DevTune, or every file when none is
 * named, with the digest of the setup the file last saw, and records in the file the setup's id and
 * the digest DevTune answers with, the one its save committed. DevTune refuses a setup changed since as job_changed, so push never overwrites it:
 * pull first. A file already in sync sends nothing.
 *
 * A file not linked to a setup whose job or category the project already has a setup for isn't saved as a new one:
 * when saving the file would send what that setup holds (an earlier push whose answer was lost), push links the file
 * to it; else it overwrites the setup only with --link, printing the fields the save changes, then links them. On a
 * terminal, without --link or --json, push prints those fields and asks whether to overwrite it, save the file as a new
 * job beside it, or skip the file; elsewhere it refuses, naming --link --job and --new. A new
 * file's save that another save beat to its job or category, which DevTune refuses as job_changed for the null
 * digest a new file sends, reads the setups again and does the same. When the project has several setups of the file's
 * job or category, push picks none: `--job` names the one to link to, and `--new` saves the file as a new job beside
 * them, as it does a file whose job the project no longer has; a new job of your own keeps its line. Push never links a
 * file to a job another job file in the agentpicks folder is linked to; the file is offered or named `--new` instead.
 *
 * Push refuses a file whose path, folder or a folder between it and the repository root is a symbolic link before it
 * saves anything, since it couldn't record the link in the file after.
 *
 * `--json` prints one object listing each file with what push did and the link it records, a refusal's reason in place
 * of the lines plain push prints on standard error.
 */

import { dirname, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { shellArg } from '../assets/script';
import {
  findSetup,
  formatProblem,
  readSetupFile,
  readSetupFiles,
  type HeldTools,
  setupsRoot,
  type SetupOnDisk,
} from '../setup/files';
import {
  devtuneSetupFile,
  localOnlyAgents,
  localOnlyNote,
  syncState,
} from '../setup/link';
import { fileRepo } from '../setup/resolve';
import type { SetupFile } from '../setup/schema';
import type { DevtuneTarget } from './devtune-login';
import { saveDevtuneSetup, type DevtuneSetup } from './devtune-setups';
import {
  parseArgsError,
  refuseRenamedFlag,
  UploadError,
  UsageError,
} from './errors';
import type { HostIo } from './host';
import { detectStacks } from './init-detect';
import type { Menu } from './init-menu';
import { agentpicksInvocation } from './invocation';
import type { CliContext } from './main';
import { changedFields, sameSave } from './push-diff';
import {
  filledLine,
  fillInSync,
  fromConflict,
  templateFill,
} from './push-fill';
import { pushRequest, type PushRequest } from './push-payload';
import {
  orphanedMessage,
  heldTools,
  linkFlags,
  localLinks,
  pushArg,
  readSetups,
  sameSubject,
  writeLink,
  type DevtuneSetups,
} from './setup-links';
import { refuseSymlinkedSetup } from './setup-write';
import { jsonText } from './terminal-text';

export async function pushCommand(
  argv: string[],
  ctx: CliContext,
): Promise<number> {
  const { values, positionals } = parse(argv, ctx.io.env);
  if (positionals.length > 1)
    throw new UsageError(
      `Name one job to push, or none for every one, not ${positionals.join(', ')}.`,
    );
  if (values.new && (values.link || values.job !== undefined))
    throw new UsageError(
      '--new saves the job file as a new job, and --link and --job save it onto one the project has. Pass one.',
    );
  if ((values.new || values.job !== undefined) && positionals.length === 0)
    throw new UsageError(
      `Name the job file to push with ${values.new ? '--new' : '--job'}.`,
    );
  const read = (held?: HeldTools) =>
    positionals.length === 1
      ? [readSetupFile(findSetup(positionals[0]!, ctx.cwd), held)]
      : readSetupFiles(setupsRoot(ctx.cwd), held);
  if (read().length === 0)
    throw new UsageError(
      `There are no job files to push. Run ${agentpicksInvocation(ctx.io.env)} init to write one, or ${agentpicksInvocation(ctx.io.env)} pull to pull a DevTune job.`,
    );
  const devtune = await readSetups(ctx);
  // Read again against what each linked file's setup holds, which the checks need.
  const files = read(heldTools(devtune));
  let failed = 0;
  const pushed: PushedSetup[] = [];
  // On a terminal, a file whose template or job the project has a setup of asks what to do rather than refusing.
  const menu = values.json || !ctx.interactive ? undefined : ctx.menu?.();
  try {
    for (const file of files) {
      // With --json, a file's lines become its entry: refusals its problem, the rest its fields.
      const problems: string[] = [];
      const shown = values.json
        ? { ...ctx, out: () => {}, err: (line: string) => problems.push(line) }
        : ctx;
      const outcome = await pushOne(
        file,
        devtune,
        { link: values.link, setup: values.job, add: values.new, menu },
        shown,
        positionals[0],
      );
      if (outcome.result === 'refused') failed++;
      if (values.json)
        pushed.push(pushedSetup(file, outcome, problems, ctx.cwd));
    }
  } finally {
    // Also when a later file's push throws, so the object still says what the files before it did; nothing when push
    // stopped before its first file.
    if (values.json && pushed.length > 0)
      ctx.out(jsonText({ jobs: pushed }, ctx.io.env));
  }
  return failed === 0 ? 0 : 1;
}

/** What push did with one file: `pushed` saved it, `linked` linked it to the setup DevTune held as it says, `in_sync` sent nothing. */
interface PushOutcome {
  result: 'pushed' | 'linked' | 'in_sync' | 'refused';
  /** The file's agents DevTune's hosted tests don't offer, which it saved with no model; empty when it saved nothing. */
  localOnly: string[];
  /** Whether DevTune stored the file's success check; null when the file has none or push saved nothing. */
  checkSaved: boolean | null;
  /** The fields `--link`'s save onto the project's setup changed, as the file names them. */
  changed: string[];
}

const REFUSED: PushOutcome = {
  result: 'refused',
  localOnly: [],
  checkSaved: null,
  changed: [],
};

/** One setup file as `push --json` prints it. */
interface PushedSetup extends PushOutcome {
  name: string;
  path: string;
  /** The DevTune setup the file is linked to after the push, and the setup's snapshot digest it records; null unlinked. */
  id: string | null;
  snapshotDigest: string | null;
  /** Why push refused the file, as plain push says it; null unless refused. */
  problem: string | null;
}

function pushedSetup(
  file: SetupOnDisk,
  outcome: PushOutcome,
  problems: string[],
  cwd: string,
): PushedSetup {
  // The link as the file records it now, which a push or link just wrote.
  const content = file.content ? readSetupFile(file.path).content : null;
  return {
    name: file.name,
    path: relative(cwd, file.path) || file.path,
    id: content?.id ?? null,
    snapshotDigest: content?.synced?.setup ?? null,
    ...outcome,
    problem: outcome.result === 'refused' ? problems.join('\n') : null,
  };
}

function parse(argv: string[], env: HostIo['env']) {
  refuseRenamedFlag(argv, 'push');
  try {
    return parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        link: { type: 'boolean', default: false },
        job: { type: 'string' },
        new: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw parseArgsError(error, 'push', undefined, env);
  }
}

/**
 * What push was asked to do with a file not linked to a setup: `link` saves onto the project's setup of its job or
 * category, `job` names which, and `add` saves it as a new setup. `menu`, on a terminal, asks which of those to do
 * where push would refuse without `link`.
 */
interface PushFlags {
  link: boolean;
  setup: string | undefined;
  add: boolean;
  menu?: Menu;
}

/**
 * Pushes one file, printing what it did; resolves to what it did. A file not linked to a setup links to the project's
 * setup of its job or category, and with `link` saves onto it (`linkExisting`).
 */
async function pushOne(
  file: SetupOnDisk,
  devtune: DevtuneSetups,
  flags: PushFlags,
  ctx: CliContext,
  given?: string,
): Promise<PushOutcome> {
  const shown = relative(ctx.cwd, file.path) || file.path;
  const content = file.content;
  // The setup as push was given it, a path included, else as push finds it, so a hint's command finds the same file.
  const named =
    given === undefined ? pushArg(file.path, ctx.cwd) : shellArg(given);
  // A problem only a run has, such as a copy's add request left out, doesn't stop a save.
  const problems = file.problems.filter((problem) => !problem.runOnly);
  if (problems.length > 0 || !content) {
    for (const problem of problems)
      ctx.err(formatProblem(file.path, problem, ctx.cwd));
    ctx.err(`Fix ${shown}, then push it again.`);
    return REFUSED;
  }
  const current = content.id
    ? devtune.list.jobs.find((setup) => setup.id === content.id)
    : null;
  // --new saves a file whose setup the project no longer has as a new setup.
  if (content.id && !(flags.add && !current)) {
    const state = syncState(content, current ?? undefined);
    if (state === 'orphaned') {
      ctx.err(orphanedMessage(shown, content.id, named, ctx.io.env));
      return REFUSED;
    }
    const name = devtune.names.get(content.id);
    if (flags.add) {
      ctx.err(
        `${shown} is linked to DevTune job ${name}, so push didn't save it as a new job. --new pushes a job file that isn't linked, or one whose job the project no longer has.`,
      );
      return REFUSED;
    }
    if (flags.setup !== undefined && flags.setup !== content.id) {
      ctx.err(
        `${shown} is linked to DevTune job ${name}, so push didn't save it onto ${flags.setup}.`,
      );
      return REFUSED;
    }
    // A linked setup's template is fixed, so a file naming another refuses before push fills or saves anything.
    const conflict = fromConflict(content, current, shown, name, ctx.io.env);
    if (conflict) {
      ctx.err(conflict);
      return REFUSED;
    }
    if (state === 'in_sync') {
      ctx.out(`${shown} is in sync with DevTune; nothing to push.`);
      fillInSync(file, content, current!, ctx);
      return { ...REFUSED, result: 'in_sync' };
    }
    if (state !== 'local_changed') {
      ctx.err(
        changedMessage(
          shown,
          pushArg(file.path, ctx.cwd),
          state === 'both_changed',
          ctx.io.env,
        ),
      );
      return REFUSED;
    }
    // A copy of a linked file holds its id too, and pull refuses both once either saves.
    const holder = linkedElsewhere(file.path, content.id, ctx.cwd)?.path;
    if (holder) {
      ctx.err(
        `${shown} and ${relative(ctx.cwd, holder) || holder} are both linked to DevTune job ${name}, so push saved nothing. Remove id and synced from all but one.`,
      );
      return REFUSED;
    }
  }
  const repo = fileRepo(content);
  const repositoryStacks =
    !current && repo
      ? detectStacks(resolve(file.root, repo.path)).stacks
      : undefined;
  if (flags.add) return saveNew(file, devtune, named, ctx, repositoryStacks);
  // A file not linked to the setup the project has of its job or category links to it, or says how, before a save as
  // a new setup that DevTune refuses, and that needs what a linked save keeps from DevTune, such as agents.
  if (!current) {
    const target = linkTarget(content, devtune, flags.setup, named, ctx);
    if (target === 'refused') return REFUSED;
    if (target)
      return linkExisting(
        file,
        content,
        target,
        { link: flags.link, named, menu: flags.menu },
        devtune,
        ctx,
        repositoryStacks,
      );
  }
  const pushed = await saveFile(
    file,
    { current: current ?? null, setups: devtune },
    ctx,
    repositoryStacks,
  );
  if (pushed !== 'job_changed') return pushed;
  if (current) {
    ctx.err(
      changedMessage(shown, pushArg(file.path, ctx.cwd), false, ctx.io.env),
    );
    return REFUSED;
  }
  // Another save made the setup since the read.
  const after = await readSetups(ctx);
  const target = linkTarget(content, after, undefined, named, ctx);
  if (target === 'refused') return REFUSED;
  if (target)
    return linkExisting(
      file,
      content,
      target,
      { link: flags.link, named, menu: flags.menu },
      after,
      ctx,
      repositoryStacks,
    );
  ctx.err(
    `DevTune refused ${shown} as job_changed: another save added its job meanwhile. Run ${agentpicksInvocation(ctx.io.env)} list, then ${agentpicksInvocation(ctx.io.env)} pull <job>.`,
  );
  return REFUSED;
}

/**
 * Saves the unlinked file as a new setup beside any the project has of its template or job line (`push --new`), and
 * links them.
 */
async function saveNew(
  file: SetupOnDisk,
  devtune: DevtuneSetups,
  named: string,
  ctx: CliContext,
  repositoryStacks: string[] | undefined,
): Promise<PushOutcome> {
  const shown = relative(ctx.cwd, file.path) || file.path;
  const pushed = await saveFile(
    file,
    { current: null, setups: devtune, add: true },
    ctx,
    repositoryStacks,
  );
  if (pushed !== 'job_changed') return pushed;
  ctx.err(
    `DevTune refused ${shown} as job_changed, so push saved nothing. Run ${agentpicksInvocation(ctx.io.env)} push ${named} --new again.`,
  );
  return REFUSED;
}

/**
 * The one of the project's jobs of an unlinked file's job or category its push links to: the one `--job` names,
 * else the only one. Null when there is none to link to; refused, saying why, when --job
 * names no setup of them, or when there are several and none is named, so push never picks one.
 */
function linkTarget(
  content: SetupFile,
  setups: DevtuneSetups,
  setup: string | undefined,
  named: string,
  ctx: CliContext,
): DevtuneSetup | 'refused' | null {
  const matching = setups.list.jobs.filter((each) =>
    sameSubject(each, content),
  );
  const subject = content.from ? 'common job' : 'job line';
  const push = `${agentpicksInvocation(ctx.io.env)} push ${named}`;
  if (setup !== undefined) {
    // By id only: a setup's name moves to another setup when one before it in the list is removed.
    const chosen = setups.list.jobs.find((each) => each.id === setup);
    if (chosen && matching.includes(chosen)) return chosen;
    ctx.err(
      chosen
        ? `DevTune job ${setups.names.get(chosen.id)} isn't a job of this file's ${subject}, so push didn't save onto it.`
        : `DevTune has no job with id ${setup}, so push saved nothing.`,
    );
    return 'refused';
  }
  if (matching.length > 1) {
    const each = matching
      .map((one) => `${setups.names.get(one.id)} (${one.id})`)
      .join(', ');
    ctx.err(
      `DevTune has ${matching.length} jobs for this ${subject}, ${each}, and this job file isn't linked to one, so push didn't pick one. To replace one with the file and link them, run ${push} --link --job <id> with its id; to save the file as a new job, run ${push} --new.`,
    );
    return 'refused';
  }
  return matching[0] ?? null;
}

/**
 * Another setup file in the repository's agentpicks folder than `path` that is linked to the DevTune setup `id`, and
 * whether it was read; `unread` counts one that can't be read, which may be.
 */
function linkedElsewhere(
  path: string,
  id: string,
  cwd: string,
  unread = false,
) {
  return localLinks(cwd).find(
    (each) =>
      (each.id === id || (unread && each.id === null)) &&
      resolve(each.path) !== resolve(path),
  );
}

/**
 * Whether writeLink would refuse to write the file at `file.path` for a symbolic link on its way, printing the
 * refusal. Push asks before it saves, so a file it can't link saves nothing.
 */
function linkRefused(file: SetupOnDisk, ctx: CliContext) {
  try {
    refuseSymlinkedSetup(dirname(file.path), file.path, {
      shown: (path) => relative(ctx.cwd, path) || path,
      root: setupsRoot(ctx.cwd),
    });
    return false;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    ctx.err(error.message);
    return true;
  }
}

/**
 * Saves the file as `onto.current` (null for a new setup), records the link in the file and says so; resolves to what
 * it did, or job_changed when DevTune refused the save as that. Refuses, saving nothing, a file linkRefused names.
 * `onto.seen`, given, is the setup digest the save sends in place of the one the file last saw, for a file
 * `push --link` links; `onto.add` asks DevTune for a new setup beside any the project has of the file's category
 * (`new_job`).
 */
async function saveFile(
  file: SetupOnDisk,
  onto: {
    current: DevtuneSetup | null;
    setups: DevtuneSetups;
    seen?: string;
    add?: true;
  },
  ctx: CliContext,
  repositoryStacks: string[] | undefined,
): Promise<PushOutcome | 'job_changed'> {
  const shown = relative(ctx.cwd, file.path) || file.path;
  const { current, setups } = onto;
  const conflict = fromConflict(
    file.content!,
    current,
    shown,
    current ? setups.names.get(current.id) : undefined,
    ctx.io.env,
  );
  if (conflict) {
    ctx.err(conflict);
    return REFUSED;
  }
  // An older from: file leaves its job line, requests and tools.others to its template; the save sends them, and the
  // file gets them.
  const { file: content, filled } = templateFill(file.content!, current);
  if (linkRefused(file, ctx)) return REFUSED;
  let saved: Awaited<ReturnType<typeof saveSetup>>;
  let localOnly: string[] = [];
  try {
    const request = pushRequest(
      content,
      current,
      setups.list,
      shown,
      repositoryStacks,
    );
    if (onto.seen !== undefined) request.body.snapshot_digest = onto.seen;
    if (onto.add) request.body.new_job = true;
    localOnly = request.localOnly;
    saved = await saveSetup(setups.target, request, ctx, shown);
  } catch (error) {
    if (error instanceof UsageError) {
      ctx.err(error.message);
      return REFUSED;
    }
    if (error instanceof UploadError && error.reason === 'job_changed')
      return 'job_changed';
    throw error;
  }
  if (!saved.setup)
    throw new UploadError(
      `DevTune saved ${shown} but didn't say which job it saved. Run ${agentpicksInvocation(ctx.io.env)} list, then pull it.`,
    );
  // The digest the save committed: a read after it could already hold someone else's edit.
  writeLink(
    file.path,
    content,
    {
      id: saved.setup.id,
      setupDigest: saved.snapshotDigest,
      checkHeld: saved.checkHeld,
    },
    (path) => relative(ctx.cwd, path) || path,
    setupsRoot(ctx.cwd),
    filled,
  );
  const name = current && setups.names.get(current.id);
  ctx.out(
    !current
      ? `Pushed ${shown} to DevTune and linked it.`
      : onto.seen !== undefined
        ? `Pushed ${shown} to DevTune job ${name} and linked it.`
        : `Pushed ${shown} to DevTune job ${name}.`,
  );
  for (const each of localOnly) ctx.out(localOnlyNote(each));
  if (filled.length) ctx.out(filledLine(filled, content.from, shown));
  return {
    result: 'pushed',
    localOnly,
    checkSaved: content.check ? saved.checkHeld : null,
    changed: [],
  };
}

/**
 * Saves the setup, resolving to what DevTune saved and whether it holds the file's check. A DevTune from before setups
 * held a success check refuses a body with one as a bad request, so a refused save that carried the file's check is
 * sent again without it, and the file keeps the check its runs use, unsynced. The second save's refusal, if any, is
 * the one reported.
 */
async function saveSetup(
  target: DevtuneTarget,
  request: PushRequest,
  ctx: CliContext,
  shown: string,
) {
  try {
    return {
      ...(await saveDevtuneSetup(target, request.body)),
      checkHeld: true,
    };
  } catch (error) {
    if (
      !(error instanceof UploadError) ||
      error.status !== 400 ||
      error.reason !== null ||
      !('check' in request.body)
    )
      throw error;
    const body = { ...request.body };
    delete body.check;
    const saved = await saveDevtuneSetup(target, body);
    ctx.out(
      `DevTune didn't store ${shown}'s check, so the file keeps it, and its runs use it.`,
    );
    return { ...saved, checkHeld: false };
  }
}

/**
 * What push's menu offers for one file whose template or job the project has a setup of, by key, as each item reads
 * for the setup `name`: replace that setup with the file, save the file as a new setup beside it, or skip the file,
 * which leaves it unsaved while the files before and after it push as they would.
 */
export const PUSH_CHOICES = {
  replace: (name: string) => `Replace ${name} with this job file and link them`,
  new: (name: string) => `Save this job file as a new job beside ${name}`,
  skip: () => 'Skip this file',
};
export type PushChoice = keyof typeof PUSH_CHOICES;

/** Asks which of `choices` push takes for the setup `name`; the cursor starts on the last, skip. */
async function choose(menu: Menu, choices: PushChoice[], name: string) {
  const [chosen] = await menu({
    title: 'What should push do?',
    items: choices.map((choice) => PUSH_CHOICES[choice](name)),
    multiple: false,
    chosen: [choices.length - 1],
    alone: [],
  });
  return choices[chosen!];
}

/** Says the file `shown` was skipped, which counts as refused, so a push that skips a file exits 1. */
function skipped(shown: string, ctx: CliContext): PushOutcome {
  ctx.err(`Skipped ${shown}; push saved nothing for it.`);
  return REFUSED;
}

/** The refusal of a push whose DevTune setup changed; `named` is the file as pull and push find it (pushArg). */
function changedMessage(
  shown: string,
  named: string,
  both: boolean,
  env: HostIo['env'],
) {
  return both
    ? `${shown} and its DevTune job both changed since the file last saw it (job_changed). Copy your changes somewhere, run ${agentpicksInvocation(env)} pull ${named} --force, apply them again, then push.`
    : `The DevTune job changed since ${shown} last saw it (job_changed), so push didn't overwrite it. Run ${agentpicksInvocation(env)} pull ${named} to take DevTune's version, then push again.`;
}

/**
 * A new file whose job or category already has a setup in `after`, the project's setups, `existing`: links the
 * file to it when it holds what the file says (an earlier push whose answer was lost); else, with `link`, saves the file
 * onto it and links them; without, it asks on a terminal (`menu`) whether to do that, save the file as a new job
 * beside it (`saveNew`) or skip the file, and elsewhere names --link --job and --new. Never links the file when
 * another job file in the agentpicks folder is linked to the job, which pull would then refuse for both: the file
 * is offered, or named, only the new job beside it. A hint names the job as
 * `named`, as push was given it.
 */
async function linkExisting(
  file: SetupOnDisk,
  content: SetupFile,
  existing: DevtuneSetup,
  { link, named, menu }: { link: boolean; named: string; menu?: Menu },
  after: DevtuneSetups,
  ctx: CliContext,
  repositoryStacks: string[] | undefined,
): Promise<PushOutcome> {
  const shown = relative(ctx.cwd, file.path) || file.path;
  const name = after.names.get(existing.id)!;
  const flags = linkFlags(existing);
  const push = `${agentpicksInvocation(ctx.io.env)} push ${named}`;
  const holder = linkedElsewhere(file.path, existing.id, ctx.cwd, true);
  if (holder) {
    const other = relative(ctx.cwd, holder.path) || holder.path;
    if (holder.id === null) {
      ctx.err(
        `push can't read ${other}, which may be linked to DevTune job ${name}, so it didn't link ${shown} to it, and saved nothing. Make ${other} readable, then push again.`,
      );
      return REFUSED;
    }
    if (menu && !link) {
      ctx.out(
        `${other} is already linked to DevTune job ${name}, so push can't link ${shown} to it as well.`,
      );
      return (await choose(menu, ['new', 'skip'], name)) === 'new'
        ? saveNew(file, after, named, ctx, repositoryStacks)
        : skipped(shown, ctx);
    }
    ctx.err(
      `${other} is already linked to DevTune job ${name}, so push didn't link ${shown} to it as well, and saved nothing. Make your changes in ${other} and push that, or move ${other} out of the agentpicks folder and run ${push} ${flags}. To keep both, run ${push} --new to save this job file as a new job beside it.`,
    );
    return REFUSED;
  }
  const mapped = devtuneSetupFile(existing, {
    repo: content.repo,
    runs: content.runs,
    check: content.check,
    localAgents: localOnlyAgents(content.agents, after.list.catalogue),
  });
  const { file: filledContent, filled } = templateFill(content, existing);
  if (
    'file' in mapped &&
    sameSave(filledContent, mapped.file, existing, after.list, repositoryStacks)
  ) {
    writeLink(
      file.path,
      filledContent,
      {
        id: existing.id,
        setupDigest: existing.snapshot_digest,
        // DevTune sends no check when it holds none; the mapped file kept the file's own.
        checkHeld: existing.check !== undefined,
      },
      (path) => relative(ctx.cwd, path) || path,
      setupsRoot(ctx.cwd),
      filled,
    );
    ctx.out(`Linked ${shown} to job ${name}, which DevTune already holds.`);
    if (filled.length) ctx.out(filledLine(filled, content.from, shown));
    return { ...REFUSED, result: 'linked' };
  }
  const conflict = `DevTune already has a job for this ${content.from ? 'common job' : 'job line'}: ${name}, which this job file isn't linked to.`;
  if (!link && !menu) {
    ctx.err(
      `${conflict} Run ${push} ${flags} to replace that job with this job file and link them, or ${push} --new to save this job file as a new job beside it.`,
    );
    return REFUSED;
  }
  // Before the line naming what the save changes, which a refused file doesn't save.
  if (linkRefused(file, ctx)) return REFUSED;
  const fields =
    'file' in mapped
      ? changedFields(filledContent, mapped.file, existing, after.list)
      : [];
  if (!link) {
    // Asked on a terminal: what replacing the setup changes comes before the choice.
    ctx.out(conflict);
    if (fields.length)
      ctx.out(`Replacing it with ${shown} changes ${fields.join(', ')}.`);
    const chosen = await choose(menu!, ['replace', 'new', 'skip'], name);
    if (chosen === 'new')
      return saveNew(file, after, named, ctx, repositoryStacks);
    if (chosen === 'skip') return skipped(shown, ctx);
  } else if (fields.length)
    ctx.out(
      `Saving ${shown} onto DevTune job ${name} changes ${fields.join(', ')}.`,
    );
  // Saved as a linked push saves, from the setup DevTune holds now.
  const pushed = await saveFile(
    file,
    { current: existing, setups: after, seen: existing.snapshot_digest },
    ctx,
    undefined,
  );
  if (pushed !== 'job_changed')
    return pushed.result === 'refused'
      ? pushed
      : { ...pushed, changed: fields };
  ctx.err(
    `DevTune job ${name} changed while push ran (job_changed), so push didn't overwrite it. Run ${agentpicksInvocation(ctx.io.env)} push ${named} ${flags} again.`,
  );
  return REFUSED;
}
