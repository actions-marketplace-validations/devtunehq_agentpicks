/**
 * ABOUTME: `agentpicks init`: writes `agentpicks/<name>.yaml` from a short wizard whose defaults
 * come from the repository (`init-detect.ts`). The job is a built-in template, which writes the template's job line
 * and requests (`templateContent`) beside `from:`, the template the setup started from, or a job line; a job line's requests and tools (`init-job-line.ts`) are drafted through
 * DevTune when signed in (`init-draft.ts`), else typed. Questions are asked through `init-wizard.ts`: on a terminal
 * that takes one, the job, tools, stacks and agents are arrow-key menus; otherwise categories, a category's tools and
 * stacks are listed numbered, and
 * a typed answer picks them by number, or by a range such as 2-4 where it takes several. Each
 * question shows its default and Enter takes it; `--yes` takes every default, refusing by name when
 * one can't be detected. A common job's questions each have a flag (`--from`, `--tool`,
 * `--competitors`, `--repo .` or `--stack`, `--agent`, `--runs`, `--name`, or `--job` for a job
 * line) taking keys, never list numbers, and a setup with a tool of your own is asked for its use request, drafted
 * offline from its add request and the tool (`--use`, or none), and then its check command (`--check`, or none) and, with a
 * command, the files it uses (`--check-files`, or none; off a terminal, none unless given; a typed answer listing a
 * file agents often edit is asked again, `init-check.ts`): its value is read as the typed answer is, before anything
 * is listed, asked or drafted where no earlier answer is needed; a question a flag answers is
 * neither listed nor asked, and a value that doesn't read refuses, naming the flag. Off a terminal,
 * a question no flag answers takes its default under `--yes`, else refuses naming its flag (and
 * `--yes` where it has a default); a job line needs `--yes` there, refused before any draft. Under
 * `--yes` or off a terminal, a job line that fails its checks refuses instead of asking again.
 * The file is checked as `validate` checks it before it is written, through a temporary file
 * linked into place so a setup that appeared meanwhile is never replaced without `--force`. Its
 * first line points an editor at the setup schema. After the file, a template setup gets the
 * `agentpicks init` command that writes the same setup in another repository (`init-again.ts`); the last lines say
 * how to run it (`init-hint.ts`).
 */

import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { stringify } from 'yaml';

import {
  CATEGORY_REQUESTS,
  findCategoryRequests,
} from '../catalogue/categories';
import {
  activeEnvironments,
  setupEnvironments,
} from '../catalogue/environments';
import { checkSetupText, SETUPS_DIR, setupsRoot } from '../setup/files';
import { requestsUseProblem } from '../setup/resolve';
import {
  requestTextProblem,
  SETUP_REQUEST_MIN_LENGTH,
  SETUP_TEXT_MAX_LENGTH,
  TEXT_PROBLEM_MESSAGES,
} from '../setup/rules';
import { SETUP_AGENTS, type SetupFile } from '../setup/schema';
import { parseArgsError, refuseRenamedFlag, UsageError } from './errors';
import type { HostIo } from './host';
import { draftedUseRequest, initAgain } from './init-again';
import {
  askCheckFiles,
  checkFilesQuestion,
  checkQuestion,
  checkWithoutUse,
  filesWithoutCheck,
} from './init-check';
import { detectRepository, repositoryProblem } from './init-detect';
import { devtuneDrafting } from './init-draft';
import { ignoreRunBundles } from './init-gitignore';
import { runHint } from './init-hint';
import { askCustomJob } from './init-job-line';
import {
  askCategoryTools,
  competitorsQuestion,
  toolQuestion,
} from './init-template';
import {
  ask,
  badLength,
  entries,
  pickKey,
  proseOut,
  readGiven,
  refuseListNumbers,
  showNumbered,
  slug,
  withRanges,
  type Answer,
  type Question,
  type Wizard,
} from './init-wizard';
import { agentpicksInvocation } from './invocation';
import type { CliContext } from './main';
import { SELF_RUN_AGENTS } from './self-run-agents';
import { SCHEMA_LINE, writeSetupText } from './setup-write';

/** What `parseInitArgs` read from init's flags. */
export type InitFlags = ReturnType<typeof parseInitArgs>;

/** `agentpicks init [--yes] [--force] [<flags>]`. `ask` reads one answer from the terminal. */
export async function initCommand(
  argv: string[],
  ctx: CliContext & { ask: (question: string) => Promise<string> },
): Promise<number> {
  const flags = parseInitArgs(argv, ctx.io.env);
  const invocation = agentpicksInvocation(ctx.io.env);
  const { yes, force } = flags;
  const detected = await detectRepository(ctx.cwd, ctx.io);
  const wizard: Wizard = {
    yes,
    interactive: Boolean(ctx.interactive),
    invocation,
    flags,
    cwd: ctx.cwd,
    ask: ctx.ask,
    out: proseOut(ctx.out, invocation, ctx.columns),
    err: ctx.err,
    detected,
    repositoryProblem: flags.stack.length ? null : repositoryProblem(detected),
    drafting: null,
    hinted: false,
    menu: ctx.interactive && !yes ? ctx.menu?.() : undefined,
    columns: ctx.columns,
  };
  checkFlags(wizard);

  const job = await askJob(wizard);
  let file: SetupFile;
  if ('category' in job) file = await askCategoryTools(wizard, job.category);
  else if (flags.tool !== undefined || flags.competitors !== undefined)
    throw jobLineFlagError(
      flags.tool !== undefined ? '--tool' : '--competitors',
      job.line,
    );
  else if (!yes && !wizard.interactive)
    // Refused before drafting, which counts against the project's hourly draft allowance.
    throw new UsageError(
      `${agentpicksInvocation(ctx.io.env)} init can't ask a job line's requests and tools without a terminal, and they have no flags. Pass --yes to take DevTune's drafts (requires a sign-in), or write a job file against ${agentpicksInvocation(ctx.io.env)} schema.`,
    );
  else {
    wizard.drafting = devtuneDrafting(ctx.io, ctx.err);
    file = await askCustomJob(wizard, job.line);
  }
  const tests = await askTests(wizard, file);
  const agents = await ask(wizard, agentsQuestion(wizard));
  await askUse(wizard, file);
  Object.assign(file, tests);
  if (agents) file.agents = agents;
  const runs = await ask(wizard, runsQuestion(wizard));
  if (runs !== 1) file.runs = runs;

  const dir = join(wizard.detected.root, SETUPS_DIR);
  const text = `${SCHEMA_LINE}\n${stringify(file)}`;
  const name = await ask(
    wizard,
    nameQuestion(wizard, file.from ?? slug(file.job!), (answer) => {
      const checked = checkSetupText(setupPath(dir, answer), text);
      return checked.problems.length > 0
        ? {
            problem: checked.problems
              .map((p) => `${p.field}: ${p.message}`)
              .join('\n'),
          }
        : { value: answer };
    }),
  );
  const path = setupPath(dir, name);
  writeSetup(dir, path, text, force, ctx.cwd);

  const shown = relative(ctx.cwd, path) || path;
  ctx.out('');
  ctx.out(`Wrote ${shown}:`);
  ctx.out('');
  for (const line of shownSetup(file)) ctx.out(`  ${line}`);
  ctx.out('');
  if (file.from) {
    wizard.out('To write the same job file in another repository:');
    wizard.out(initAgain(file, name, invocation));
  }
  if (!file.agents)
    wizard.out(
      'No agents listed, so runs use the one coding agent installed where they run.',
    );
  await ignoreRunBundles(wizard);

  const custom = checkSetupText(path, text).setup!.customReason !== null;
  const noRemote = Boolean(file.repo) && detected.remoteUrl === null;
  for (const line of runHint(ctx.io, { name, invocation, custom, noRemote }))
    wizard.out(line);
  return 0;
}

/**
 * The setup file's lines as init shows them once written, without the schema line: `tools.others` as a count of the
 * template's tools, since a template's whole list scrolls the questions before it off a terminal.
 */
function shownSetup(file: SetupFile): string[] {
  const others = file.tools?.others;
  const shown =
    others?.length && file.from
      ? {
          ...file,
          tools: {
            ...file.tools,
            others: `${others.length} ${others.length === 1 ? 'tool' : 'tools'} from ${file.from}`,
          },
        }
      : file;
  return stringify(shown).trimEnd().split('\n');
}

/**
 * Asks for the setup's use request, which `run --only use` asks, drafted from its add request and your tool, and for
 * a use request, its check command. A setup with no tool of your own has no use request, so --use or --check given for
 * one is refused. When no draft keeps to a request's rules (an add request with no room for your tool's name), the
 * question has no default: --use answers it, a terminal asks it, and --yes takes none.
 */
async function askUse(wizard: Wizard, file: SetupFile) {
  if (file.tools?.own === undefined) {
    const flag =
      wizard.flags.use !== undefined
        ? '--use'
        : wizard.flags.check !== undefined
          ? '--check'
          : wizard.flags['check-files'] !== undefined
            ? '--check-files'
            : null;
    if (flag)
      throw new UsageError(
        `${flag} goes with a use request, which names your tool, and this job has none. Pass --tool too, or leave ${flag} out.`,
      );
    return;
  }
  const draft = draftedUseRequest(file);
  const use = await ask(
    wizard,
    requestUseQuestion(wizard, draft ?? (wizard.yes ? 'none' : null), file),
  );
  if (use === null) {
    if (wizard.flags.check === undefined) {
      if (wizard.flags['check-files'] !== undefined) throw filesWithoutCheck();
      return;
    }
    throw wizard.flags.use === undefined
      ? new UsageError(
          "--check goes with a use request, and init can't draft one that fits your add request. Pass --use too, or leave --check out.",
        )
      : checkWithoutUse();
  }
  file.requests = { ...file.requests, use };
  const command = await ask(wizard, checkQuestion(wizard));
  if (!command) {
    if (wizard.flags['check-files'] !== undefined) throw filesWithoutCheck();
    return;
  }
  // Off a terminal the files question is asked only through its flag, so a command alone writes as it did.
  const files = await askCheckFiles(wizard);
  file.check = { command, ...(files ? { files } : {}) };
}

/**
 * The use request question. With `file`, the setup it goes in, a request must also name the file's tool, which
 * checkFlags can't know before the job and tools are answered, so it reads --use without one.
 */
function requestUseQuestion(
  wizard: Wizard,
  draft: string | null,
  file: SetupFile | null,
): Question<string | null> {
  return {
    label: 'Use your tool request',
    intro: 'Give the request for run --only use, or enter none.',
    fallback: draft,
    flag: '--use',
    given: wizard.flags.use,
    read: (answer) => {
      if (answer === 'none') return { value: null };
      const problem = requestTextProblem(answer);
      if (problem) return { problem: TEXT_PROBLEM_MESSAGES[problem] };
      const unnamed =
        file &&
        requestsUseProblem(
          { ...file, requests: { ...file.requests, use: answer } },
          undefined,
        );
      return unnamed ? { problem: unnamed } : { value: answer };
    },
  };
}

function parseInitArgs(argv: string[], env: HostIo['env']) {
  refuseRenamedFlag(argv, 'init');
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        yes: { type: 'boolean', short: 'y', default: false },
        force: { type: 'boolean', default: false },
        from: { type: 'string' },
        job: { type: 'string' },
        tool: { type: 'string' },
        competitors: { type: 'string' },
        repo: { type: 'string' },
        stack: { type: 'string', multiple: true, default: [] },
        agent: { type: 'string', multiple: true, default: [] },
        runs: { type: 'string' },
        name: { type: 'string' },
        use: { type: 'string' },
        check: { type: 'string' },
        'check-files': { type: 'string' },
      },
    }));
  } catch (error) {
    throw parseArgsError(error, 'init', undefined, env);
  }
  const from = values.from;
  if (from !== undefined && values.job !== undefined)
    throw new UsageError(
      'Pass --from or --job, not both: a job starts from a common job or tests a job line of its own.',
    );
  if (values.repo !== undefined && values.stack.length > 0)
    throw new UsageError(
      'Pass --repo or --stack, not both: a job tests this repository or stacks.',
    );
  if (values.repo !== undefined && values.repo !== '.')
    throw new UsageError(
      `--repo takes only . (this repository's committed files), not ${values.repo}.`,
    );
  if (values.stack.some((stack) => entries(stack).includes('.')))
    throw new UsageError(
      "--stack takes stack slugs. To test this repository's committed files, pass --repo .",
    );
  return { ...values, from };
}

/** The refusal shared by an explicit job line and one typed at the prompt. */
function jobLineFlagError(flag: '--tool' | '--competitors', line: string) {
  return new UsageError(
    `${flag} answers a common job's questions, and ${line} is a job line. Pass --from, or leave it out.`,
  );
}

/**
 * Refuses, before anything is listed, asked or drafted, a flag whose value doesn't read. Each
 * question's own read checks it. Without the job, --tool, --competitors and --stack are checked
 * only for list numbers, and --stack for a slug no stack has; their checks against the job wait
 * for its question, and so does a check against another question's answer, such as a competitor
 * that is the tool this repository names. --name's exists check runs here, its setup checks at
 * its question, and --use's text checks run here, its check that it names your tool at its question.
 */
function checkFlags(wizard: Wizard) {
  const read = <T>(question: Question<T>) =>
    question.given === undefined
      ? undefined
      : readGiven({ ...question, given: question.given });
  const job = read(jobQuestion(wizard));
  const { tool, competitors, stack } = wizard.flags;
  if (job && 'category' in job) {
    const own = read(toolQuestion(wizard, job.category));
    read(competitorsQuestion(wizard, job.category, own ?? null));
  } else
    for (const [flag, value] of [
      ['--tool', tool],
      ['--competitors', competitors],
    ] as const)
      if (value !== undefined) {
        if (job && 'line' in job) throw jobLineFlagError(flag, job.line);
        refuseListNumbers(
          flag,
          value,
          `${wizard.invocation} catalogue <common job>`,
        );
      }
  if (wizard.flags.repo !== undefined || (job && stack.length > 0))
    read(
      testsQuestion(wizard, {
        from: job && 'category' in job ? job.category : undefined,
      }),
    );
  else if (stack.length > 0) {
    const given = stack.join(',');
    const choices = activeEnvironments().map((env) => env.slug);
    const keys = `${choices.join(', ')}, or all`;
    refuseListNumbers('--stack', given, keys);
    const unknown = entries(given).find(
      (slug) => slug !== 'all' && !choices.includes(slug),
    );
    if (unknown !== undefined)
      throw new UsageError(
        `--stack: ${unknown} isn't a stack. Give one of: ${keys}.`,
      );
  }
  read(agentsQuestion(wizard));
  read(runsQuestion(wizard));
  read(nameQuestion(wizard, null, (answer) => ({ value: answer })));
  const use = read(requestUseQuestion(wizard, null, null));
  const command = read(checkQuestion(wizard));
  read(checkFilesQuestion(wizard));
  if (use === null && wizard.flags.check !== undefined) throw checkWithoutUse();
  if (
    wizard.flags['check-files'] !== undefined &&
    (command === null || (use === null && wizard.flags.check === undefined))
  )
    throw filesWithoutCheck();
}

/** The job: a built-in category by number or slug, or a job line of its own. */
async function askJob(
  wizard: Wizard,
): Promise<{ category: string } | { line: string }> {
  const question = jobQuestion(wizard);
  showNumbered(
    wizard,
    question.given,
    "DevTune's common jobs. Choose one to write a job file:",
    CATEGORY_REQUESTS.map((category) => category.name),
  );
  return ask(wizard, question);
}

/** The job question. `--from` must read as a template, and `--job` as a job line. */
function jobQuestion(
  wizard: Wizard,
): Question<{ category: string } | { line: string }> {
  const detected = wizard.detected.tool?.categories[0];
  const index = CATEGORY_REQUESTS.findIndex((c) => c.slug === detected);
  const { from: category, job } = wizard.flags;
  return {
    label: 'Common job number, or your own job line',
    fallback: index >= 0 ? String(index + 1) : null,
    missing: `can't choose a job: neither package.json nor the git remote names a catalogue tool. Run ${wizard.invocation} init on a terminal to choose one.`,
    flag:
      category !== undefined
        ? '--from'
        : job !== undefined
          ? '--job'
          : '--from or --job',
    given: category ?? job,
    keys: category !== undefined ? `${wizard.invocation} catalogue` : undefined,
    choices: {
      title: 'Job',
      items: [
        ...CATEGORY_REQUESTS.map((c) => ({ label: c.name, answer: c.slug })),
        { label: 'Your own job line', answer: null },
      ],
      chosen: [CATEGORY_REQUESTS[Math.max(index, 0)]!.slug],
    },
    read: (answer, flag) => {
      const read = readJob(answer, flag);
      if (
        category !== undefined &&
        !('value' in read && 'category' in read.value)
      )
        return { problem: `There is no common job ${answer}.` };
      if ('problem' in read) return read;
      if (job !== undefined && 'category' in read.value)
        return {
          problem: `${answer} names a common job. Pass it as --from ${read.value.category}.`,
        };
      return read;
    },
  };
}

/**
 * Reads a job answer: a category number or slug, or a job line of its own. A flag's refusal
 * (`flag`) asks for a job line alone, since a flag takes no list number.
 */
function readJob(
  answer: string,
  flag: boolean,
): Answer<{ category: string } | { line: string }> {
  const count = CATEGORY_REQUESTS.length;
  const line = `${flag ? 'Write' : `Choose a common job from 1 to ${count}, or write`} the job as a line of ${SETUP_REQUEST_MIN_LENGTH} to ${SETUP_TEXT_MAX_LENGTH} characters, such as Add feature flags.`;
  if (/^\d+$/.test(answer)) {
    const category = CATEGORY_REQUESTS[Number(answer) - 1];
    return category
      ? { value: { category: category.slug } }
      : {
          problem: flag
            ? line
            : `Choose a common job from 1 to ${count}, or write a job line.`,
        };
  }
  const category = findCategoryRequests(answer);
  if (category) return { value: { category: category.slug } };
  if (
    !/\s/.test(answer) ||
    // A new job line meets a request's length; the guard is resolveSetup's, which names the field.
    badLength(answer)
  )
    return { problem: line };
  return { value: { line: answer } };
}

/**
 * Where a run tests: the repository (`repo: .`, answered `repo` or `.`), every stack the job runs in
 * (`all`), or stacks by number, range or slug. The default is a runnable repository unless it names
 * a vendor tool or the setup has a tool of your own, then the detected stacks or Next.js.
 */
async function askTests(
  wizard: Wizard,
  setup: Pick<SetupFile, 'from' | 'tools'>,
): Promise<Pick<SetupFile, 'repo' | 'stacks'>> {
  const question = testsQuestion(wizard, setup);
  showNumbered(
    wizard,
    question.given,
    'Stacks (starter apps to test in):',
    setupEnvironments(setup.from ?? 'job-').map((env) => env.name),
    1,
  );
  return ask(wizard, question);
}

/** Where to test, for a setup `from` a category, or a job line when undefined. */
function testsQuestion(
  wizard: Wizard,
  { from, tools }: Pick<SetupFile, 'from' | 'tools'>,
): Question<Pick<SetupFile, 'repo' | 'stacks'>> {
  const choices = setupEnvironments(from ?? 'job-').map((env) => env.slug);
  const { stacks, tool } = wizard.detected;
  const detected = stacks.filter((stack) => choices.includes(stack));
  const problem = wizard.repositoryProblem;
  const repoChoice = problem ? '' : 'this repository (repo), ';
  const { repo, stack } = wizard.flags;
  const fallback =
    !problem && !tool && !tools?.own ? 'repo' : detected.join(', ') || 'nextjs';
  return {
    label: 'Where to test',
    intro: `Choose ${repoChoice}all stacks (all), or stack numbers or ranges separated by commas (1, 3-4).`,
    fallback,
    choices: {
      title: 'Where to test',
      items: [
        ...(problem ? [] : [{ label: 'This repository', answer: 'repo' }]),
        { label: 'All stacks', answer: 'all' },
        ...setupEnvironments(from ?? 'job-').map((env) => ({
          label: env.name,
          answer: env.slug,
        })),
      ],
      multiple: true,
      alone: ['repo', 'all'],
      chosen: entries(fallback),
    },
    flag:
      repo !== undefined
        ? '--repo'
        : stack.length > 0 || problem
          ? '--stack'
          : '--repo . or --stack',
    given: repo ?? (stack.length > 0 ? stack.join(',') : undefined),
    keys:
      repo === undefined
        ? `${wizard.invocation} catalogue${from ? ` ${from}` : ''}`
        : undefined,
    read: (answer, flag): Answer<Pick<SetupFile, 'repo' | 'stacks'>> => {
      if (answer === '.' || (!flag && answer === 'repo')) {
        if (!problem) return { value: { repo: '.' } };
        const next = !flag
          ? 'Choose a stack.'
          : wizard.detected.git
            ? 'Or pass --stack nextjs.'
            : `Pass --stack nextjs, or run ${wizard.invocation} init inside a git repository.`;
        return { problem: `${problem} ${next}` };
      }
      if (answer === 'all') return { value: { stacks: choices } };
      const given = withRanges(answer, choices.length);
      const chosen = [
        ...new Set(given.map((entry) => pickKey(entry, choices))),
      ];
      const unknown = given.find((entry) => !pickKey(entry, choices));
      if (given.length === 0 || unknown)
        return {
          problem: `${unknown ?? 'Nothing'} isn't a stack ${from ? `for ${from}` : 'for your own job'}. Give ${flag ? 'stack slugs, or all' : `${problem ? '' : 'repo, '}all, or numbers from 1 to ${choices.length}`}.`,
        };
      return { value: { stacks: chosen.filter((stack) => stack !== null) } };
    },
  };
}

const AGENT_CHOICES = `${SETUP_AGENTS.join(', ')}, or any`;

/** The agents to test: those installed and signed in here, or null to leave it to the machine that runs it. */
function agentsQuestion(wizard: Wizard): Question<string[] | null> {
  return {
    label: 'Agents',
    intro: `Choose agents separated by commas: ${AGENT_CHOICES}.`,
    fallback: wizard.detected.agents.join(', ') || 'any',
    choices: {
      title: 'Agents',
      items: [
        { label: 'Any installed agent', answer: 'any' },
        ...SELF_RUN_AGENTS.map((agent) => ({
          label: `${agent.name} (${agent.aliases[0]})`,
          answer: agent.aliases[0]!,
        })),
      ],
      multiple: true,
      alone: ['any'],
      chosen: entries(wizard.detected.agents.join(', ') || 'any'),
    },
    flag: '--agent',
    given:
      wizard.flags.agent.length > 0 ? wizard.flags.agent.join(',') : undefined,
    read: (answer): Answer<string[] | null> => {
      if (answer === 'any') return { value: null };
      const chosen = entries(answer).map(
        (alias) =>
          SELF_RUN_AGENTS.find((a) => a.aliases.includes(alias.toLowerCase()))
            ?.aliases[0] ?? alias,
      );
      const unique = [...new Set(chosen)];
      const unknown = unique.find((alias) => !SETUP_AGENTS.includes(alias));
      if (unknown || unique.length === 0)
        return {
          problem: `Give one or more of ${AGENT_CHOICES}.`,
        };
      return { value: unique };
    },
  };
}

function runsQuestion(wizard: Wizard): Question<number> {
  return {
    label: 'Runs per agent and stack',
    fallback: '1',
    flag: '--runs',
    given: wizard.flags.runs,
    read: (answer) =>
      /^[1-9]\d*$/.test(answer) && Number(answer) <= 100
        ? { value: Number(answer) }
        : { problem: 'Give a whole number of runs, 1 to 100.' },
  };
}

/**
 * The setup's name: its shape, then that no setup of that name exists unless --force, then
 * `written`'s checks of the file it would be.
 */
function nameQuestion(
  wizard: Wizard,
  fallback: string | null,
  written: (name: string) => Answer<string>,
): Question<string> {
  return {
    label: `Job file name (${SETUPS_DIR}/<name>.yaml)`,
    fallback,
    flag: '--name',
    given: wizard.flags.name,
    read: (answer) => {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(answer))
        return {
          problem:
            'A name is lowercase letters, digits and hyphens, such as error-tracking.',
        };
      const path = setupPath(join(wizard.detected.root, SETUPS_DIR), answer);
      if (existsSync(path) && !wizard.flags.force)
        return {
          problem: `${relative(wizard.cwd, path)} exists. Choose another name, or pass --force to replace it.`,
        };
      return written(answer);
    },
  };
}

/** The setup named `name`: its existing file, `.yaml` or `.yml`, else a new `.yaml`. */
function setupPath(dir: string, name: string): string {
  return (
    ['.yaml', '.yml']
      .map((ext) => join(dir, `${name}${ext}`))
      .find(existsSync) ?? join(dir, `${name}.yaml`)
  );
}

/**
 * Writes the file through a temporary one beside it: renamed over the target with --force, else
 * linked into place, which fails rather than replace a file another `init` wrote meanwhile.
 */
function writeSetup(
  dir: string,
  path: string,
  text: string,
  force: boolean,
  cwd: string,
) {
  try {
    writeSetupText(dir, path, text, {
      replace: force,
      shown: (target) => relative(cwd, target) || target,
      root: setupsRoot(cwd),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new UsageError(
        `${relative(cwd, path)} appeared while init ran. Run ${agentpicksInvocation()} init again with another name, or pass --force to replace it.`,
      );
    throw error;
  }
}
