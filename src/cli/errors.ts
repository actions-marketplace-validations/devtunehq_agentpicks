/**
 * ABOUTME: The named refusals `agentpicks` prints instead of starting a run: each says what is
 * wrong and what to do about it. The CLI prints the message alone and exits non-zero.
 */

import type { HostIo } from './host';
import { agentpicksInvocation } from './invocation';

/** An argument the CLI cannot use: a missing or malformed flag. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/**
 * Formats a `node:util` `parseArgs` error in agentpicks' own voice: names an unknown option cleanly
 * (Node's message leaves a quote open) and points to what the command takes or its `--help`.
 */
export function parseArgsError(
  error: unknown,
  command: string,
  takes?: string,
  env: HostIo['env'] = process.env,
): UsageError {
  const message = error instanceof Error ? error.message : String(error);
  const invocation = agentpicksInvocation(env);
  const unknown = /^Unknown option '([^']*)'/.exec(message)?.[1];
  if (unknown)
    return new UsageError(
      takes
        ? `${invocation} ${command} has no ${unknown} option: it takes ${takes}.`
        : `${invocation} ${command} has no ${unknown} option. Run ${invocation} ${command} --help to see its options.`,
    );
  return new UsageError(
    takes
      ? `${message.replace(/\.?$/, '.')} ${invocation} ${command} takes ${takes}.`
      : `${message.replace(/\.?$/, '.')} Run ${invocation} ${command} --help to see its options.`,
  );
}

/** The flags 0.16.0 renamed with no old name kept, by command: each old flag, its replacement and what that takes. */
const RENAMED_FLAGS: Record<string, Record<string, [string, string]>> = {
  run: { '--category': ['--from', '<common job>'] },
  init: { '--category': ['--from', '<common job>'] },
  push: { '--setup': ['--job', '<id>'] },
  'agent-install': { '--setup': ['--job', '<file>'] },
};

/**
 * Refuses a flag 0.16.0 renamed, before the command parses its arguments, with one line naming the flag that replaced
 * it and the value given, or what that flag takes when no value follows.
 */
export function refuseRenamedFlag(argv: string[], command: string): void {
  const renamed = RENAMED_FLAGS[command] ?? {};
  const end = argv.indexOf('--');
  const flags = end === -1 ? argv : argv.slice(0, end);
  for (const [index, arg] of flags.entries()) {
    const equals = arg.indexOf('=');
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    const replacement = renamed[flag];
    if (!replacement) continue;
    const [to, takes] = replacement;
    const value = inline ?? flags[index + 1];
    const given = value && !value.startsWith('-') ? value : takes;
    throw new UsageError(
      `${flag} was renamed to ${to} in 0.16.0. Use ${to} ${given}.`,
    );
  }
}

/** `--from` names no common job. */
export class UnknownCategoryError extends Error {
  override readonly name = 'UnknownCategoryError';
}

/** `--stack` names no committed starter this category runs in. */
export class UnknownStackError extends Error {
  override readonly name = 'UnknownStackError';
}

/** `--stack` needs a runtime with no build for the Docker host's architecture. */
export class StackArchitectureError extends Error {
  override readonly name = 'StackArchitectureError';
}

/** The agent is one agentpicks cannot run, such as Cursor, whose runs it has no capture for. */
export class UnsupportedAgentError extends Error {
  override readonly name = 'UnsupportedAgentError';
}

/** No agent to run: none installed, several and none chosen, or the chosen one is missing. */
export class AgentSelectionError extends Error {
  override readonly name = 'AgentSelectionError';
}

/** The agent version to install can't be looked up, or its vendor publishes no SHA-256 to check its build against. */
export class AgentVersionError extends Error {
  override readonly name = 'AgentVersionError';
}

/** The agent's model cannot be run as configured. */
export class AgentModelError extends Error {
  override readonly name = 'AgentModelError';
}

/** A carried model endpoint cannot be used from inside the sandbox. */
export class AgentEndpointError extends Error {
  override readonly name = 'AgentEndpointError';
}

/** The agent's sign-in is held where agentpicks never reads it: the macOS Keychain or a system keyring. */
export class KeychainLoginError extends Error {
  override readonly name = 'KeychainLoginError';
}

/** The agent has no sign-in or key on this machine. */
export class MissingCredentialsError extends Error {
  override readonly name = 'MissingCredentialsError';
}

/** The agent's sign-in expires before a run could finish. */
export class LoginExpiringError extends Error {
  override readonly name = 'LoginExpiringError';
}

/** `--repo` names a path that is not inside a git repository. */
export class NotARepositoryError extends Error {
  override readonly name = 'NotARepositoryError';
}

/** git is missing from this machine, or too old to read a repository safely. */
export class UnsupportedGitError extends Error {
  override readonly name = 'UnsupportedGitError';
}

/** `--ref` names no commit in the repository, or HEAD has no commit yet. */
export class UnknownCommitError extends Error {
  override readonly name = 'UnknownCommitError';
}

/** The repository installs with a package manager the sandbox has no frozen install for, or has no lockfile. */
export class UnsupportedPackageManagerError extends Error {
  override readonly name = 'UnsupportedPackageManagerError';
}

/** The repository's committed content cannot be copied into the container: too large, or a path the copy cannot carry. */
export class RepositoryContentError extends Error {
  override readonly name = 'RepositoryContentError';
}

/** The repository's commit has submodules, which a commit holds only as commit ids. */
export class SubmodulesError extends Error {
  override readonly name = 'SubmodulesError';
}

/** The repository lacks objects of the commit locally (a partial clone), and agentpicks never fetches. */
export class MissingObjectsError extends Error {
  override readonly name = 'MissingObjectsError';
}

/** Gemfile.lock names no platform the Linux sandbox runs, so Bundler can't install it frozen. */
export class GemfilePlatformsError extends Error {
  override readonly name = 'GemfilePlatformsError';
}

/** requirements.txt has a line not pinned with `==` and a `--hash`, so pip can't install it frozen. */
export class UnhashedRequirementsError extends Error {
  override readonly name = 'UnhashedRequirementsError';
}

/**
 * An upload needs a DevTune sign-in or project API key, and neither `agentpicks login` nor the
 * environment gave one, or the saved sign-in can't upload to the project it names.
 */
export class NotLoggedInError extends Error {
  override readonly name = 'NotLoggedInError';
}

/**
 * The project a key belongs to isn't the one DEVTUNE_PROJECT_ID or the saved login names: neither is
 * picked over the other.
 */
export class ProjectMismatchError extends Error {
  override readonly name = 'ProjectMismatchError';
}

/** `--repo` names a repository with no remote agentpicks records, which DevTune needs to group its runs. */
export class RepositoryRemoteError extends Error {
  override readonly name = 'RepositoryRemoteError';
}

/** A bundle on disk is not one agentpicks wrote, or changed after it was written. */
export class BundleError extends Error {
  override readonly name = 'BundleError';
}

/**
 * DevTune refused an upload or another API call, or could not be reached. The message is DevTune's
 * own where it gave one, and `reason` its refusal code (such as job_changed). `transient` marks a
 * failure to reach DevTune or a status `isTransientStatus` names, which may pass on retry.
 */
export class UploadError extends Error {
  override readonly name = 'UploadError';
  readonly transient: boolean;
  readonly reason: string | null;
  readonly status: number | null;
  constructor(
    message: string,
    options: { transient?: boolean; reason?: string; status?: number } = {},
  ) {
    super(message);
    this.transient = options.transient ?? false;
    this.reason = options.reason ?? null;
    this.status = options.status ?? null;
  }
}

/** A DevTune API key, from standard input or DEVTUNE_API_KEY, that isn't in DevTune's key format. */
export class ApiKeyFormatError extends Error {
  override readonly name = 'ApiKeyFormatError';
}

/**
 * The refusals of a DevTune credential as configured, which `whoami --json` and `list --json` report as a state: none
 * configured or unreadable, a malformed key or project id, or a key for another project than the one named.
 */
export const DEVTUNE_LOGIN_REFUSALS = [
  NotLoggedInError,
  ApiKeyFormatError,
  ProjectMismatchError,
];

/** The directory the login is saved in is one another user could read or replace the file in. */
export class UnsafeConfigDirectoryError extends Error {
  override readonly name = 'UnsafeConfigDirectoryError';
}

/** Statuses where a retry may pass: 408, 425, 429 and 5xx. A renewal treats 502 and 504 as outcome unknown instead. */
export function isTransientStatus(status: number) {
  return status >= 500 || [408, 425, 429].includes(status);
}

/**
 * Signing in to DevTune through the browser failed, or the saved sign-in can no longer be used.
 * `transient` marks a request that may pass on retry: one that never reached DevTune, or a status
 * `isTransientStatus` names. A renewal whose outcome is unknown is never transient.
 */
export class SignInError extends Error {
  override readonly name = 'SignInError';
  readonly transient: boolean;
  constructor(message: string, options: { transient?: boolean } = {}) {
    super(message);
    this.transient = options.transient ?? false;
  }
}
