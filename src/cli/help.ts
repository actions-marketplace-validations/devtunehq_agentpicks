/**
 * ABOUTME: What `agentpicks` prints about itself: its name and version, the introduction
 * `agentpicks` on its own prints, the grouped command list, and the detailed help that
 * `<command> --help`, `<command> -h` and
 * `help <command>` print.
 */

import packageJson from '../../package.json';
import { AGENT_SETUP_URL, signUpUrl } from './devtune-login';
import type { HostIo } from './host';
import { agentpicksInvocation } from './invocation';
import { SETUP_SCHEMA_URL } from './setup-write';

export const RUNNER = {
  name: '@devtune/agentpicks',
  version: packageJson.version,
} as const;

export interface CommandHelp {
  name: string;
  /** The command's usage lines; continuation lines keep their indent. */
  synopsis: string;
  /** What it does and what its flags mean. */
  description: string;
  /** Commands to copy, printed only in the command's own help. */
  examples: string[];
}

/** Detailed help for every command. */
export const COMMAND_HELP: CommandHelp[] = [
  {
    name: 'try',
    synopsis: `agentpicks try [<common job>] [--stack <stack> | --repo <path> [--ref <commit>]]
               [--runs <n>] [--concurrency <n>] [--agent claude-code|codex|opencode|pi|antigravity|muse-code] [--model <model>]
               [--out <dir>] [--verbose] [--json]
agentpicks try --guided`,
    description: `In a terminal outside CI, use --guided to choose a common job or a local job
file. Review one add request, the agent, model and credential source. Your
provider may charge for usage. Type y to run or press Enter to cancel.
The bundle stays on this machine, even when signed in to DevTune.

Without --guided, try <common job> runs agentpicks run --from <common job> with the
same defaults and every flag run --from takes except --from; with no common job, it
runs error-tracking. The common job runs in a fresh sandbox, in express (or its first
stack where express isn't one) without --stack or --repo, with the first agent doctor
marks ready without --agent or --model. It uploads nothing. agentpicks catalogue
lists the common jobs; agentpicks run --help describes each flag.
With AGENTPICKS_REQUIRE_UPLOAD set, try refuses unless you pass --no-upload or set
AGENTPICKS_NO_UPLOAD, with or without --guided.`,
    examples: [
      'agentpicks try',
      'agentpicks try payments',
      'agentpicks try --guided',
      'agentpicks try --agent codex',
      'agentpicks try --json',
    ],
  },
  {
    name: 'init',
    synopsis: `agentpicks init [--yes] [--force] [--from <common job> | --job <line>] [--tool <tool>|none]
                [--competitors <tool>,...|all] [--repo . | --stack <stack>...|all]
                [--agent <agent>...|any] [--runs <n>] [--use <request>|none]
                [--check <command>|none] [--check-files <file>,...|none] [--name <name>]`,
    description: `Writes a job file, agentpicks/<name>.yaml, from questions whose defaults come from
this repository. --yes takes every default without asking. --force replaces a job file
of the same name. --from writes a common job's line, requests and tools into the
file, with from: naming the common job it started from. Signed in, DevTune drafts
the requests and tools of a job of your own.
Each flag answers one question: --from or --job, --tool, --competitors,
--repo . or --stack, --agent, --runs, --use, --check, --check-files and --name. Flags take keys,
never list numbers; --stack and --agent repeat or take a comma list, and --stack all
takes every stack the job runs in. A question a flag answers isn't
asked. A flag value that doesn't read stops init before it asks anything, unless the
check needs an earlier answer, such as --competitors against the tool this
repository names, which waits for that question. Off a terminal, a question no flag
answers takes its default with --yes, where it has one; without --yes, init stops at
it and names its flag. A job line's requests and tools
have no flags: answer them on a terminal or, signed in, take DevTune's drafts with
--yes; off a terminal a job line needs --yes. For a common job, init ends with
the agentpicks init command that writes the same job file in another repository.
On a terminal, lists are menus: move with the arrow keys, select with Space where
several can be chosen, and press Enter. Elsewhere, typed answers take list numbers
or keys; the competitors and stacks answers also take ranges such as 2-4. With
your tool, init drafts a use request for --only use.`,
    examples: [
      'agentpicks init',
      'agentpicks init --yes --from error-tracking --stack nextjs',
      'agentpicks init --from error-tracking --repo . --agent claude-code,codex',
    ],
  },
  {
    name: 'catalogue',
    synopsis: 'agentpicks catalogue [<common job>] [--json]',
    description: `Lists the common job, tool and stack keys init's flags take: every common job and
the stacks a job line can run in, or with <common job>, its tool keys and stacks.
--json prints one JSON object.`,
    examples: [
      'agentpicks catalogue',
      'agentpicks catalogue error-tracking',
      'agentpicks catalogue error-tracking --json',
    ],
  },
  {
    name: 'run',
    synopsis: `agentpicks run [<job>] [--stack <stack> | --repo <path> [--ref <commit>]]
               [--runs <n>] [--concurrency <n>] [--agent claude-code|codex|opencode|pi|antigravity|muse-code] [--model <model>]
               [--out <dir>] [--no-upload] [--only use [--no-check]] [--verbose] [--json]
agentpicks run --from <common job> [--stack <stack> | --repo <path> [--ref <commit>]]
               [--runs <n>] [--concurrency <n>] [--agent claude-code|codex|opencode|pi|antigravity|muse-code] [--model <model>]
               [--out <dir>] [--verbose] [--json]`,
    description: `Runs the coding agent installed here in a fresh sandbox per run, writes
one bundle per completed run to --out (default ./agentpicks-runs), and uploads it
to your DevTune project when signed in. Signed out, with --no-upload, or with
AGENTPICKS_NO_UPLOAD set, bundles stay on this machine; signed out with
AGENTPICKS_REQUIRE_UPLOAD set, run refuses. --repo tests your repository's committed
files at HEAD, or at --ref; uncommitted changes aren't included. Uploading a --repo
run needs the repository to have a remote.
<job> is a job file's name in agentpicks/, its path, or (when signed in) a
DevTune job that asks its common job's published add request (pull a job of your
own or an edited copy and run the job file). Flags override what the job specifies.
On a terminal, run with no job and no --from offers the jobs to choose from. A job
file linked to DevTune (it has an id) uploads under its DevTune job. An unlinked job
file from: a common job, whose job line, requests and tools are the common job's,
uploads as that common job; any other is your own and uploads once agentpicks push
links it. --from tries a built-in common job on this machine and uploads nothing,
signed in or out, and refuses when AGENTPICKS_REQUIRE_UPLOAD is set unless you pass
--no-upload or set AGENTPICKS_NO_UPLOAD. agentpicks try <common job> runs the same.
To keep its runs under a DevTune job, write a job file with init --from, push it and
run it. Without --stack or --repo, --from runs in express; without --agent or
--model, it runs the first agent doctor marks ready.
--only use asks a job file's use request, early stop off, and runs its success
check before and after the agent; --no-check skips it. --verbose prints each step of
the agent's transcript as it works, and Docker's output as an image builds (only the
sandbox image's with several runs at once); in CI (CI or GITHUB_ACTIONS set), each
bundle's transcript once written instead. --concurrency runs up to <n> runs at
once, 1 to 8, and refuses before any run starts when Docker lacks the CPUs, memory
or disk for them; --concurrency 1 runs them one after another. Without it, runs go
2 at a time when Docker has room, else one after another. The runs share the
agent's sign-in or key, and its rate limits. --json prints one JSON object once
the runs end, with each written run as results --json prints it, and every other
line on standard error.`,
    examples: [
      'agentpicks run error-tracking',
      'agentpicks run error-tracking --runs 4 --concurrency 2',
      'agentpicks run --from error-tracking',
      'agentpicks run --from error-tracking --stack nextjs --agent codex',
      'agentpicks run error-tracking --only use',
    ],
  },
  {
    name: 'list',
    synopsis: 'agentpicks list [--json]',
    description: `Lists the job files in agentpicks/*.yaml at the repository root, flagging any
that fail validation. Signed in, lists your DevTune project's jobs too:
where each lives (local, DevTune or both) and whether a linked pair is in sync.
--json prints the jobs as one JSON object.`,
    examples: [
      'agentpicks list',
      "DEVTUNE_API_KEY='<key>' agentpicks list",
      'agentpicks list --json',
    ],
  },
  {
    name: 'pull',
    synopsis: 'agentpicks pull [<job>] [--force]',
    description: `Writes a DevTune job into its linked job file (or agentpicks/<name>.yaml), or
every DevTune job when none is named. A linked job file's path pulls its job
into that file. A job file with unpushed changes is replaced only with --force.`,
    examples: ['agentpicks pull', 'agentpicks pull error-tracking --force'],
  },
  {
    name: 'push',
    synopsis: 'agentpicks push [<job>] [--link] [--job <id>] [--new] [--json]',
    description: `Saves a job file, or every job file, to your DevTune project and links it. A
DevTune job changed since the job file last saw it is refused as job_changed:
run agentpicks pull first. --link links a job file to the project's job of its
line or common job when it isn't linked to one, and replaces that job with the file.
When the project has several jobs of its line or common job, --job names the one by its
id, and --new saves the file as a new job beside them, as it does a file
whose job the project no longer has. --json prints what push did with each job
file as one JSON object.`,
    examples: [
      'agentpicks push',
      'agentpicks push error-tracking',
      'agentpicks push error-tracking --link',
      'agentpicks push error-tracking --new',
      'agentpicks push --json',
    ],
  },
  {
    name: 'validate',
    synopsis: 'agentpicks validate [<job>...] [--json]',
    description: `Checks every job file, or the ones named, against the job file schema and catalogue.
Exits non-zero if any fails, naming the file and field. --json prints a count and
each file's problems as one JSON object.`,
    examples: [
      'agentpicks validate',
      'agentpicks validate error-tracking agentpicks/ci.yaml',
      'agentpicks validate --json',
    ],
  },
  {
    name: 'schema',
    synopsis: 'agentpicks schema',
    description: `Prints the job file's JSON Schema, which is also at
${SETUP_SCHEMA_URL}`,
    examples: ['agentpicks schema', 'agentpicks schema > job.schema.json'],
  },
  {
    name: 'upload',
    synopsis: 'agentpicks upload <dir> [--verbose | --json]',
    description: `Uploads a bundle, or every bundle in an --out directory, to your DevTune project.
Uploading again uploads only artifacts not stored yet. A bundle of a job of your own,
or one from unpushed changes, uploads once agentpicks push has saved the job it ran.
--verbose lists each bundle's files with their sizes. --json prints each bundle's
run id and, when DevTune returns one, its page, or why it was refused, as one JSON
object.`,
    examples: [
      'agentpicks upload ./agentpicks-runs',
      'agentpicks upload ./agentpicks-runs --json',
      "agentpicks upload './agentpicks-runs/<run id>'",
    ],
  },
  {
    name: 'open',
    synopsis: 'agentpicks open [<run id>] [--dir <dir>]',
    description: `Prints the uploaded run's DevTune page and opens it in your default browser when
available. Use a full run id or its first characters. Omit the id to open the
run with the most recently saved link. Pass --dir for bundles outside ./agentpicks-runs.`,
    examples: ['agentpicks open', 'agentpicks open 2830ec6c --dir ./ci-runs'],
  },
  {
    name: 'compare-sdk',
    synopsis:
      'agentpicks compare-sdk --package <name> --baseline <dir> --check <file.mjs> [--release <dir>] [--candidate <file.tgz>] [--json]',
    description: `Compare a baseline with another release, a local candidate or both.
Each release directory holds package-lock.json and sdk.tgz. The candidate
must use the baseline version. The check exports a default function that
receives the imported SDK and returns true or false. See the README for
pinning instructions. Exit 0 for all passed, 1 for a failed check or usage
error, 2 for Unmeasured and 130 for cancellation.`,
    examples: [
      'agentpicks compare-sdk --package my-sdk --baseline base --release next --check check.mjs --json',
      'agentpicks compare-sdk --package my-sdk --baseline base --candidate candidate.tgz --check check.mjs',
    ],
  },
  {
    name: 'results',
    synopsis: 'agentpicks results [<dir>...] [--json | --markdown]',
    description: `Shows which tool each run in ./agentpicks-runs, or the directories named, picked: the
packages it added, or the code or config file that shows the pick, read from its
bundle with the early-stop patterns. A run with no pick shows none, and one whose
bundle can't settle its pick shows Unmeasured with why. A use run's CHECK shows its
success check, and WORKING CALL shows its graded working call (met, not met or
Unmeasured with why) when the run has one. When the runs one count covers (a job's
add runs, or its use runs) span several agents or stacks, that count is broken down
by agent and stack. Tokens sums the runs whose bundles prove their whole run's token
usage, and counts the rest as Unmeasured. --json prints the rows as JSON, naming each
agent as --agent does; --markdown prints GitHub Markdown.`,
    examples: [
      'agentpicks results',
      'agentpicks results ./agentpicks-runs --json',
      'agentpicks results --markdown',
    ],
  },
  {
    name: 'inspect',
    synopsis: `agentpicks inspect <run id> [<dir>] [--diff] [--transcript] [--requests]
agentpicks inspect <run id> [<dir>] --json`,
    description: `Shows one run from ./agentpicks-runs, or <dir>: its request, stack, agent and model,
timing, pick and packages, a use run's success check (with any working call and live
calls to your test keys' hosts), the agent's messages naming the pick, requests
outside package registries and model APIs, tokens where the bundle proves the whole
run's usage (per model when the source names the model; a Codex run counted from its
turns gets one total), and the diffstat. <run id> accepts any unique prefix. --diff,
--transcript and --requests print the whole diff, transcript or request list instead;
--json prints the run as JSON.`,
    examples: [
      'agentpicks inspect <run id>',
      'agentpicks inspect <run id> --diff',
      'agentpicks inspect <run id> --json',
    ],
  },
  {
    name: 'login',
    synopsis: `agentpicks login [--no-browser]
agentpicks login --api-key [--project <project id>]`,
    description: `Signs in to DevTune in your browser, where you choose the DevTune project that run
and upload target. --no-browser prints the sign-in address without opening a browser.
--api-key saves a project API key with the Agent Picks Run scope instead, read from
standard input; --project saves it for that project without contacting DevTune.
DEVTUNE_API_KEY and DEVTUNE_PROJECT_ID override the saved sign-in, and
DEVTUNE_API_BASE_URL sets the API address.`,
    examples: [
      'agentpicks login',
      'agentpicks login --no-browser',
      'agentpicks login --api-key',
    ],
  },
  {
    name: 'whoami',
    synopsis: 'agentpicks whoami [--json]',
    description: `Prints the DevTune API address, DevTune project and where the sign-in came from: a
saved sign-in, a saved API key or DEVTUNE_API_KEY. Exits 1 when signed out. --json
prints the same as one JSON object, with why when signed out or refused.`,
    examples: ['agentpicks whoami', 'agentpicks whoami --json'],
  },
  {
    name: 'logout',
    synopsis: 'agentpicks logout',
    description:
      'Removes the saved sign-in. DEVTUNE_API_KEY, when set, stays in effect.',
    examples: ['agentpicks logout'],
  },
  {
    name: 'cleanup',
    synopsis: 'agentpicks cleanup',
    description:
      'Removes Agent Picks containers, their networks, expired unused sandbox networks and images.',
    examples: ['agentpicks cleanup', 'agentpicks cleanup && agentpicks doctor'],
  },
  {
    name: 'doctor',
    synopsis: 'agentpicks doctor [--json]',
    description: `Checks this machine has what a run needs without starting one: Node.js, Docker
and its free disk, the sandbox image, each installed coding agent and its sign-in,
and your DevTune sign-in. Prints how to fix each problem and exits non-zero if any
check fails. When none fails and Docker's disk has room, ends with a local run
command for the first agent ready to run. --json prints one JSON object.`,
    examples: ['agentpicks doctor', 'agentpicks doctor --json'],
  },
  {
    name: 'agent-install',
    synopsis: `agentpicks agent-install <agent> [--version <version|latest>]
agentpicks agent-install --job <file> [--version <version|latest>]`,
    description: `Prints, as JSON, how to install the agent at the version this release of agentpicks
locks: npm, the package to install globally, or for Antigravity CLI and Muse Code,
url and sha256, the Linux build for this machine's CPU and its checksum, with
extract naming the file to take from a .tar.gz. command is the command the agent
installs. --version prints the install for that version instead, or for latest,
the agent's latest release, looked up when it runs: npm's for an npm agent, and
for Antigravity CLI and Muse Code the vendor's Linux build with its size and
SHA-256. A version whose vendor publishes no SHA-256 is refused. GITHUB_TOKEN, or
else GH_TOKEN, when set, goes to api.github.com only, for the Antigravity CLI
lookup. --job prints a
list of them, one for each agent the job file's agents: names. The GitHub
Action's install-agent input installs from it.`,
    examples: [
      'agentpicks agent-install claude-code',
      'agentpicks agent-install antigravity --version latest',
      'agentpicks agent-install --job agentpicks/error-tracking.yaml',
    ],
  },
];

function indent(text: string, by: string): string {
  return text
    .split('\n')
    .map((line) => by + line)
    .join('\n');
}

/** Two-line description printed by `agentpicks` on its own and `agentpicks --help`. */
const SUMMARY = `Test coding agents on your machine or in CI: read picks, and run success checks and
working calls with --only use. Upload runs to DevTune for Pick, Success and Stay rates.`;

/** The one-screen command list printed by --help. */
export function usage(env: HostIo['env']): string {
  const invocation = agentpicksInvocation(env);
  return `Usage: ${invocation} <command> [options]

${SUMMARY}

Set up and run
  try            Try a common job (default error-tracking) or choose with --guided
  doctor         Check Node.js, Docker and coding agents
  catalogue      List common jobs, tools and stacks
  init           Write a job file
  list           List local and DevTune jobs
  validate       Check job files
  schema         Print the job file JSON Schema
  agent-install  Print how to install an agent at its locked or a chosen version
  run            Run a job, or try a common job
  compare-sdk    Run one integration check against npm releases or a candidate

Read and upload runs
  results        Compare runs
  inspect        Examine one run's evidence
  upload         Send saved bundles to DevTune
  open           Open an uploaded run in DevTune

Manage DevTune and Docker
  login          Sign in to DevTune
  whoami         Show the active DevTune project and sign-in
  logout         Remove the saved sign-in
  pull           Download DevTune jobs
  push           Save job files to DevTune
  cleanup        Remove Agent Picks Docker resources

  --version      Print the installed version

Run ${invocation} <command> --help for flags and examples.`;
}

/** One command's own help: its usage, what it does, and examples. */
export function commandHelp(
  command: CommandHelp,
  env: HostIo['env'] = process.env,
): string {
  const invocation = agentpicksInvocation(env);
  const render = (text: string) =>
    text.replaceAll('agentpicks ', `${invocation} `);
  return `Usage:
${indent(render(command.synopsis), '  ')}

${render(command.description)}

Examples:
${command.examples.map((example) => `  ${render(example)}`).join('\n')}

Run ${invocation} --help to list every command.`;
}

/**
 * The help `argv` asks for, or null when it asks for none: the full usage for `--help`, `-h` or
 * `help` alone, and a command's own help for `<command> --help`, `<command> -h` anywhere in its
 * arguments before `--`, or `help <command>`. A command with no entry gets the full usage.
 */
export function helpFor(
  argv: string[],
  env: HostIo['env'] = process.env,
): string | null {
  const [command, ...rest] = argv;
  const asked =
    command === 'help'
      ? (rest[0] ?? null)
      : command === '--help' || command === '-h'
        ? null
        : flags(rest).some((arg) => arg === '--help' || arg === '-h')
          ? command
          : undefined;
  if (asked === undefined) return null;
  const entry = COMMAND_HELP.find((c) => c.name === asked);
  return entry ? commandHelp(entry, env) : usage(env);
}

/** The arguments before `--`; after it, `-h` is a positional, such as a directory `results` reads. */
function flags(args: string[]): string[] {
  const end = args.indexOf('--');
  return end === -1 ? args : args.slice(0, end);
}

/**
 * What `agentpicks` on its own prints: the commands to start with, that runs need no DevTune
 * account, how to get one for uploads, then where the rest are.
 */
export function intro(env: HostIo['env']): string {
  const invocation = agentpicksInvocation(env);
  return `${SUMMARY}

  agentpicks try        Try a common job (default error-tracking) or choose with --guided
  agentpicks doctor     Check this machine has what a run needs
  agentpicks init       Write a job file for this repository
  agentpicks catalogue  List the common jobs, tools and stacks init takes by key
  agentpicks run        Run a job with the coding agent installed here
  agentpicks results    Show each run's pick, and a use run's success check and working call
  agentpicks inspect    Examine one run's evidence
  agentpicks open       Open an uploaded run in DevTune
  agentpicks list       List jobs in this repository and your DevTune project
  agentpicks login      Sign in to DevTune to upload runs

Runs need no DevTune account: signed out, bundles stay on this machine unless
AGENTPICKS_REQUIRE_UPLOAD is set. Signed in, pass --no-upload or set
AGENTPICKS_NO_UPLOAD=1 to keep them here. To upload runs, create a DevTune project
at ${signUpUrl()}, or have your coding agent set one up:
${AGENT_SETUP_URL}

Run agentpicks --help to list every command.`.replaceAll(
    'agentpicks ',
    `${invocation} `,
  );
}
