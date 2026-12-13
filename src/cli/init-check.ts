/**
 * ABOUTME: `agentpicks init`'s success check questions: the check command (`--check`) and the files it uses
 * (`--check-files`), each read as the setup file's `check` takes it, the refusals of either flag without what it
 * goes with, and the warning `init` and `validate` give for listed files agents often edit, after which `init`
 * asks again for files typed on a terminal.
 */
import { checkCommandSchema, checkFilesSchema } from '../setup/rules';
import { UsageError } from './errors';
import { ask, proseOut, type Question, type Wizard } from './init-wizard';

/** The check command question: a command the setup file's `check.command` takes (`checkCommandSchema`), or none. */
export function checkQuestion(wizard: Wizard): Question<string | null> {
  return {
    label: 'Check command',
    intro:
      'Give a command to check your tool in the test app after the agent runs, or enter none.',
    fallback: 'none',
    flag: '--check',
    given: wizard.flags.check,
    read: (answer) => {
      if (answer === 'none') return { value: null };
      const parsed = checkCommandSchema.safeParse(answer);
      return parsed.success
        ? { value: parsed.data }
        : { problem: `${parsed.error.issues[0]!.message} Or answer none.` };
    },
  };
}

/**
 * The question of the files the check command uses, comma- or space-separated, each a path the setup file's
 * `check.files` takes (`checkFilesSchema`), or none.
 */
export function checkFilesQuestion(wizard: Wizard): Question<string[] | null> {
  return {
    label: 'Check files',
    intro:
      'List the files only your check uses, such as test/smoke.js, from the test app root, or enter none: if the agent edits one, the check reads Unmeasured.',
    fallback: 'none',
    flag: '--check-files',
    given: wizard.flags['check-files'],
    read: (answer) => {
      if (answer === 'none') return { value: null };
      const parsed = checkFilesSchema.safeParse(
        answer.split(/[\s,]+/).filter(Boolean),
      );
      return parsed.success
        ? { value: parsed.data.length ? parsed.data : null }
        : { problem: `${parsed.error.issues[0]!.message} Or answer none.` };
    },
  };
}

/** Package manifests and lockfiles, which an agent's install often edits. */
const AGENT_EDITED_FILES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'pyproject.toml',
  'requirements.txt',
  'Gemfile',
  'Gemfile.lock',
];

/** The files in `files` that agents often edit, matched by file name in any folder. */
const agentEditedFiles = (files: readonly string[] | null | undefined) =>
  (files ?? []).filter((path) =>
    AGENT_EDITED_FILES.includes(path.slice(path.lastIndexOf('/') + 1)),
  );

/**
 * The warning for check files that agents often edit; null when `files` lists none. Listing a file only hashes it,
 * so leaving one out never stops the check reading it.
 */
export function agentEditedFilesWarning(
  files: readonly string[] | undefined,
): string | null {
  const edited = agentEditedFiles(files);
  if (!edited.length) return null;
  const them = edited.length === 1 ? 'it' : 'them';
  return `check.files lists ${edited.join(', ')}, which agents often edit, and an edited check file makes the check read Unmeasured. Remove ${them}: your check can still read ${them}.`;
}

/**
 * Asks the check files question, and warns when the files include one agents often edit. Where the question was
 * asked on a terminal, the warning asks for the files again, with the warned files left out of the default, until
 * the answer warns of none or is keep, which keeps the files the warning named. Off a terminal, under --yes or with
 * --check-files given, it warns and keeps them, as `validate` does.
 */
export async function askCheckFiles(wizard: Wizard): Promise<string[] | null> {
  const asked = wizard.interactive && !wizard.yes;
  if (wizard.flags['check-files'] === undefined && !asked) return null;
  const question = checkFilesQuestion(wizard);
  let files = await ask(wizard, question);
  const warn = proseOut(wizard.err, wizard.invocation, wizard.columns);
  for (;;) {
    const warning = agentEditedFilesWarning(files ?? undefined);
    if (!warning) return files;
    warn(warning);
    if (question.given !== undefined || !asked) return files;
    const edited = agentEditedFiles(files);
    const kept = files!.filter((path) => !edited.includes(path));
    const answer = await ask<string[] | null | 'keep'>(wizard, {
      label: question.label,
      intro: `Enter the files without ${edited.join(', ')}, or enter keep to keep ${edited.length === 1 ? 'it' : 'them'} anyway.`,
      fallback: kept.length ? kept.join(', ') : 'none',
      read: (typed, flag) =>
        typed === 'keep' ? { value: 'keep' } : question.read(typed, flag),
    });
    if (answer === 'keep') return files;
    files = answer;
  }
}

/** The refusal of --check-files for a setup with no check command. */
export const filesWithoutCheck = () =>
  new UsageError(
    '--check-files goes with a check command. Pass --check too, or leave out --check-files.',
  );

/** The refusal of --check for a setup with no use request, from --use none or a use question answered none. */
export const checkWithoutUse = () =>
  new UsageError(
    '--check goes with a use request. Leave out --use none, or leave out --check.',
  );
