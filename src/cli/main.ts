/**
 * ABOUTME: The `agentpicks` command: reads the command name and hands the rest of the arguments to
 * that command's module (`run-command.ts` for `try`, `run`, `upload` and `cleanup`; `help.ts` holds what
 * `--help`, each command's `--help` and `agentpicks` on its own print). Every line a command writes through
 * `ctx.out`, `ctx.err`, `ctx.ask` or `ctx.menu` passes through `printable` (terminal-text.ts) first, so container and DevTune text can't
 * drive the host's terminal, and under GitHub Actions through `inertWorkflowCommands`, so it can't drive the job.
 */

import type { SandboxPlatform } from '../sandbox/platform';
import type { SandboxProvider } from '../sandbox/provider';
import { agentInstallCommand } from './agent-install';
import { catalogueCommand } from './catalogue-command';
import { compareSdkCommand } from './compare-sdk';
import { doctorCommand, type DoctorHost } from './doctor';
import { helpFor, intro, RUNNER, usage } from './help';
import { hostIo, type HostIo } from './host';
import type { DockerBuild, DockerRun } from './image';
import { initCommand } from './init';
import { terminalMenu, type Menu } from './init-menu';
import { inspectCommand } from './inspect-command';
import { listCommand } from './list-command';
import { loginCommand } from './login-command';
import { logoPlayer } from './logo';
import { openCommand } from './open-command';
import { pullCommand } from './pull-command';
import { pushCommand } from './push-command';
import { resultsCommand } from './results';
import { cleanupCommand, runCommand } from './run-command';
import type { StatusLine } from './run-progress';
import { askLine } from './run-setup';
import { inertWorkflowCommands, printable } from './terminal-text';
import { tryCommand } from './try-command';
import { uploadCommand } from './upload-command';
import { schemaCommand, validateCommand } from './validate-command';
import { logoutCommand, whoamiCommand } from './whoami-command';

export interface CliContext {
  io: HostIo;
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  /** The directory holding the sandbox Dockerfile shipped with the package. */
  dockerfileDir: string;
  /** Whether stdin and stdout are a terminal, so `run` with nothing named offers the setups and `init` asks. */
  interactive?: boolean;
  /** Reads one answer from the terminal; tests replace it. */
  ask?: (question: string) => Promise<string>;
  /**
   * Gives the terminal's arrow-key menu for `init`'s list questions, called once before the first; it gives undefined
   * where the terminal can't take one. Unset where nothing asks; tests give their own.
   */
  menu?: () => Menu | undefined;
  /** Reads the API key `login --api-key` saves; tests replace it. */
  readSecret?: (prompt: string) => Promise<string>;
  /** Opens the browser sign-in address; tests replace it. */
  openBrowser?: (url: string) => Promise<void>;
  /** Whether standard input is a terminal; a key piped to `login` needs --api-key. */
  stdinIsTerminal: boolean;
  /** The terminal's width when standard output is one, so `list` fits it; unset when output is piped. */
  columns?: number;
  /** Standard output when it is a terminal, for run's status line; unset when it isn't. */
  status?: StatusLine;
  /** Plays the DevTune mark once, for help and a login; unset where it shouldn't play (logo.ts says where). */
  logo?: () => Promise<void>;
  /** Machine probes for doctor and guided try. */
  doctorHost?: DoctorHost;
  /** Docker access; tests replace it. */
  docker?: {
    version(): Promise<string>;
    platform(): Promise<SandboxPlatform>;
    run?: DockerRun;
    build?: DockerBuild;
    provider(image: string, labels: Record<string, string>): SandboxProvider;
  };
}

/**
 * The context the executable runs commands in. `stdout` writes to standard output; cli.ts passes one that stops
 * writing once a reader closes the pipe (`closableOutput`).
 */
export function defaultContext(
  dockerfileDir: string,
  stdout: (text: string) => void = (text) => void process.stdout.write(text),
): CliContext {
  return {
    io: hostIo(),
    out: (line) => stdout(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    cwd: process.cwd(),
    dockerfileDir,
    stdinIsTerminal: Boolean(process.stdin.isTTY),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    columns: process.stdout.isTTY ? process.stdout.columns : undefined,
    status: process.stdout.isTTY
      ? {
          write: stdout,
          columns: () => process.stdout.columns,
        }
      : undefined,
    logo: logoPlayer(process.env, process.stdout),
    menu: () => terminalMenu(process.stdin, process.stdout, process.env),
  };
}

/** Runs one command and resolves to the process's exit code; refusals print their message alone. */
export async function main(argv: string[], given: CliContext): Promise<number> {
  // Questions carry repository and DevTune text (a package name, a drafted request), so they are
  // made printable like every other line before they reach the terminal. Under GitHub Actions every line is then made
  // inert (`inertWorkflowCommands`), and there is no status line, whose writes would skip both.
  const actions = given.io.env.GITHUB_ACTIONS === 'true';
  const shown = (text: string) =>
    actions ? inertWorkflowCommands(printable(text)) : printable(text);
  const ctx: CliContext = {
    ...given,
    out: (line) => given.out(shown(line)),
    err: (line) => given.err(shown(line)),
    ask: (question) => (given.ask ?? askLine)(shown(question)),
    menu:
      given.menu &&
      (() => {
        const menu = given.menu!();
        return (
          menu &&
          ((question) =>
            menu({
              ...question,
              title: shown(question.title),
              items: question.items.map(shown),
            }))
        );
      }),
    status: actions ? undefined : given.status,
  };
  const [command, ...rest] = argv;
  try {
    if (command === '--version' || command === '-v') {
      ctx.out(RUNNER.version);
      return 0;
    }
    if (!command) {
      await ctx.logo?.();
      ctx.out(intro(ctx.io.env));
      return 0;
    }
    const help = helpFor(argv, ctx.io.env);
    if (help !== null) {
      await ctx.logo?.();
      ctx.out(help);
      return 0;
    }
    if (command === 'init')
      return await initCommand(rest, { ...ctx, ask: ctx.ask ?? askLine });
    if (command === 'try') return await tryCommand(rest, ctx);
    if (command === 'run') return await runCommand(rest, ctx);
    if (command === 'compare-sdk') return await compareSdkCommand(rest, ctx);
    if (command === 'upload') return await uploadCommand(rest, ctx);
    if (command === 'open') return await openCommand(rest, ctx);
    if (command === 'login') return await loginCommand(rest, ctx);
    if (command === 'whoami') return await whoamiCommand(rest, ctx);
    if (command === 'logout') return await logoutCommand(rest, ctx);
    if (command === 'cleanup') return await cleanupCommand(ctx);
    if (command === 'list') return await listCommand(rest, ctx);
    if (command === 'pull') return await pullCommand(rest, ctx);
    if (command === 'push') return await pushCommand(rest, ctx);
    if (command === 'validate') return validateCommand(rest, ctx);
    if (command === 'schema') return schemaCommand(rest, ctx);
    if (command === 'results') return resultsCommand(rest, ctx);
    if (command === 'inspect') return inspectCommand(rest, ctx);
    if (command === 'catalogue') return catalogueCommand(rest, ctx);
    if (command === 'doctor') return await doctorCommand(rest, ctx);
    if (command === 'agent-install')
      return await agentInstallCommand(rest, ctx);
    ctx.err(`agentpicks has no ${command} command.\n\n${usage(ctx.io.env)}`);
    return 1;
  } catch (error) {
    ctx.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
