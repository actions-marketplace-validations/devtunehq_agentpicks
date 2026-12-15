# @devtune/agentpicks

Run Agent Picks jobs on your machine or in CI with the coding agents you already have. `agentpicks run` gives an agent a request (add error tracking, choose a database) in a starter app or your own repository, inside a fresh Docker container, and writes what it did to a bundle on disk: its transcript, its code changes, every URL it fetched, every package it installed, and any success check and live API calls. With `--only use`, it asks a job file's `use` request naming your tool and runs its success check (with optional test keys and a working call). Locally, `agentpicks results` reads each run's pick, success check and working call with no DevTune account; upload runs to DevTune to measure Pick, Success and Stay rates across runs. Apache-2.0.

The full guide is [Run tests on your machine](https://docs.devtune.ai/agent-picks/run-on-your-machine).

## Requirements

- Docker, running, with 20 GB free on its disk.
- Node.js 20 or later.
- For agent runs, install Claude Code, Codex, OpenCode, Pi, the Antigravity CLI or Muse Code with its key or sign-in. See [Credentials](https://docs.devtune.ai/agent-picks/cli-runs#credentials).
- To upload runs to DevTune, a sign-in or project API key with the Agent Picks Run scope, on an Agent Picks Local Runner, Cloud or Enterprise plan. See [Sign-in and uploads](https://docs.devtune.ai/agent-picks/cli-uploads).

`agentpicks doctor` checks Node.js, Docker, each agent and the DevTune sign-in without starting a run, and prints how to fix each problem.

## Quickstart

To choose your first test in a terminal, run `npx @devtune/agentpicks@latest try --guided`. Pick a common job or a local job file. The guide checks Node.js, Docker and your coding agents, then previews one `add` request. Review the agent, model and key or sign-in it will use. Your provider may charge for usage. Type `y` to run or press Enter to cancel. No DevTune account is needed. If the run writes a bundle, follow the printed `results` and `inspect` commands to review it locally.

To try error tracking without prompts, run these commands in order.

```sh
npx @devtune/agentpicks@latest doctor
npx @devtune/agentpicks@latest try
npx @devtune/agentpicks@latest results
npx @devtune/agentpicks@latest inspect RUN_ID
```

1. `doctor` checks Node.js, Docker and its free disk, and each agent. Run it until the agent you want to test reads `ready to run`: the Antigravity CLI needs `GEMINI_API_KEY`, and OpenCode and Pi need a model set in their own config. See [Choosing the agent and model](https://docs.devtune.ai/agent-picks/cli-runs#choosing-the-agent-and-model). When no check fails and it measured Docker's disk, it ends with a `Next:` line holding the command to run next.
2. `try` runs DevTune's error tracking common job with one agent, in a fresh container, and keeps the bundle on this machine in `./agentpicks-runs`. Without `--stack`, it uses the Express starter app (or the common job's first stack where Express isn't one); without `--agent` or `--model`, the first agent `doctor` marks `ready to run`. The first run prepares the [sandbox image](https://docs.devtune.ai/agent-picks/run-on-your-machine#sandbox-image-setup) and caches the agent image once per version. Each run ends with its pick, tokens and bundle path:

   ```text
     Finished in 95 s. Agent exited 0.
     Pick: sentry (@sentry/node)
     Tokens: 162,693 input (148,120 cache read, 14,551 cache write), 4,187 output
     Bundle: /home/you/app/agentpicks-runs/370e12d7-c4b6-46ca-8023-c0ef7b102a77 (125.4 KB, 22 files, 7 redactions)
   ```

   To try another common job, name it: `try payments`. `catalogue` lists the common jobs. `try <common job>` is `run --from <common job>`, with the same defaults and flags. It uploads nothing, signed in or out; `upload` sends its bundle later as the common job, outside any job's History.
3. `results` shows which tool each run picked, plus each `use` run's success check and working call.
4. `inspect` shows one run. Replace `RUN_ID` with the start of an id from the `RUN` column of `results`.

To test every agent ready here, with a job file you can commit, run `init`, then run the job it writes:

```sh
npx @devtune/agentpicks@latest init --from error-tracking --stack nextjs --yes
npx @devtune/agentpicks@latest run error-tracking
```

`init` writes `agentpicks/error-tracking.yaml`, holding the common job's line, requests and tools: test error tracking in a Next.js starter app with each agent ready here. Run `init` with no flags to answer its questions instead.

To ask agents to use your tool and run its success check locally (upload the runs to DevTune for Success and Stay rates), include `--tool` (so `init` drafts `requests.use`, and optionally `--check` or answer the check prompt interactively) with a new `--name`, then run with `--only use`:

```sh
npx @devtune/agentpicks@latest init --from error-tracking --tool <tool> --stack nextjs --name error-tracking-use --yes
npx @devtune/agentpicks@latest run error-tracking-use --only use
```

See [Use your tool and success checks](https://docs.devtune.ai/agent-picks/use-your-tool) and [Use your tool on your machine](https://docs.devtune.ai/agent-picks/cli-runs#use-your-tool) for success checks, test keys and working calls.

To have DevTune analyse those runs (what the agent said it picked, Pick, Success and Stay rates, loss reasons and the Actions that follow), sign in, push each job file you ran so its runs file under its DevTune job (pass `--new` to save a second job file from the same common job as its own DevTune job), then upload the bundles:

```sh
npx @devtune/agentpicks@latest login
npx @devtune/agentpicks@latest push error-tracking
npx @devtune/agentpicks@latest push error-tracking-use --new
npx @devtune/agentpicks@latest upload ./agentpicks-runs
```

A job file holds settings. A bundle holds the evidence from one run. For a linked job, the commands move them in different directions.

```text
Your machine                          DevTune
Job file  ──────── push ────────────▶ Saved job
          ◀─────── pull ─────────────
   │
  run
   ▼
Bundle    ──────── upload ──────────▶ Self-run
```

See [Without a DevTune account](https://docs.devtune.ai/agent-picks/run-on-your-machine#without-a-devtune-account) and [Push](https://docs.devtune.ai/agent-picks/cli-jobs#push).

## Commands

The commands below are written as `agentpicks`, as `npm install -g @devtune/agentpicks` installs it; through npx, run `npx @devtune/agentpicks@latest <command>`. `agentpicks <command> -h` prints a command's flags and examples.

| Command | What it does | Docs |
|---|---|---|
| `try` | Try a common job (default `error-tracking`) or choose with `--guided` | [Choose a first test](https://docs.devtune.ai/agent-picks/cli-runs#choose-a-first-test) |
| `doctor` | Check Node.js, Docker and coding agents | [Requirements](https://docs.devtune.ai/agent-picks/run-on-your-machine#requirements) |
| `catalogue` | List common jobs, tools and stacks | [Write a job](https://docs.devtune.ai/agent-picks/cli-jobs#write-a-job) |
| `init` | Write a job file | [Write a job](https://docs.devtune.ai/agent-picks/cli-jobs#write-a-job) |
| `list` | List local and DevTune jobs | [Link a job](https://docs.devtune.ai/agent-picks/cli-jobs#link-a-job-to-devtune) |
| `validate` | Check job files | [Write a job](https://docs.devtune.ai/agent-picks/cli-jobs#write-a-job) |
| `schema` | Print the job file JSON Schema | [Write a job](https://docs.devtune.ai/agent-picks/cli-jobs#write-a-job) |
| `agent-install` | Print how to install an agent at its locked or a chosen version | [Install the agent](https://docs.devtune.ai/agent-picks/github-action#install-the-agent) |
| `run` | Run a job, or try a common job | [Run a test](https://docs.devtune.ai/agent-picks/cli-runs#run-a-test) |
| `compare-sdk` | Check the same integration against npm releases or a local candidate | [Compare SDKs](https://docs.devtune.ai/agent-picks/compare-sdk) |
| `results` | Compare runs | [Read the results](https://docs.devtune.ai/agent-picks/cli-results#read-the-results) |
| `inspect` | Examine one run's evidence | [Inspect a run](https://docs.devtune.ai/agent-picks/cli-results#inspect-a-run) |
| `upload` | Send saved bundles to DevTune | [Upload](https://docs.devtune.ai/agent-picks/cli-uploads#upload-a-bundle-later) |
| `open` | Open an uploaded run in DevTune | [Open an uploaded run](https://docs.devtune.ai/agent-picks/cli-uploads#open-an-uploaded-run) |
| `login` | Sign in to DevTune | [Sign in](https://docs.devtune.ai/agent-picks/cli-uploads#sign-in-to-devtune) |
| `whoami` | Show the active DevTune project and sign-in | [Sign in](https://docs.devtune.ai/agent-picks/cli-uploads#sign-in-to-devtune) |
| `logout` | Remove the saved sign-in | [Sign in](https://docs.devtune.ai/agent-picks/cli-uploads#sign-in-to-devtune) |
| `pull` | Download DevTune jobs | [Pull](https://docs.devtune.ai/agent-picks/cli-jobs#pull) |
| `push` | Save job files to DevTune | [Push](https://docs.devtune.ai/agent-picks/cli-jobs#push) |
| `cleanup` | Remove Agent Picks Docker resources | [Clean up](https://docs.devtune.ai/agent-picks/cli-runs#clean-up) |

## Compare SDKs

Run one integration check against two npm releases or a local candidate in Docker, without a coding agent or DevTune account. See [Compare SDKs](https://docs.devtune.ai/agent-picks/compare-sdk) to pin releases and write the check.

`npx @devtune/agentpicks@latest compare-sdk --package "$SDK" --baseline base --release next --check check.mjs`

## Docs

- [Job files](https://docs.devtune.ai/agent-picks/cli-jobs): write a job, its fields, and linking it to DevTune.
- [Runs on your machine](https://docs.devtune.ai/agent-picks/cli-runs): run flags, what a run prints, stacks, your repository, the agent and model, credentials and clean up.
- [Use your tool and success checks](https://docs.devtune.ai/agent-picks/use-your-tool): ask agents to use your tool and check the integration works.
- [Bundles and results](https://docs.devtune.ai/agent-picks/cli-results): the bundle, redaction, results, token counts and inspect.
- [Sign-in and uploads](https://docs.devtune.ai/agent-picks/cli-uploads): sign in, API keys, CI, uploads, plans and refusals.
- [Run tests in GitHub Actions](https://docs.devtune.ai/agent-picks/github-action): the action's inputs, agent installs and other CI systems.

## GitHub Actions

The `devtunehq/agentpicks` action runs a job in your workflow and uploads each run to your DevTune project:

```yaml
name: Agent Picks
on:
  schedule:
    - cron: '0 6 * * 1'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  agentpicks:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: devtunehq/agentpicks@v0.21.0
        with:
          job: agentpicks/error-tracking.yaml
          agent: claude-code
          install-agent: true
          devtune-api-key: ${{ secrets.DEVTUNE_API_KEY }}
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

Pin a release tag: the action runs the `@devtune/agentpicks` version in its ref's `package.json`. `install-agent: true` installs `agent` (or, without `agent`, each agent the job file's `agents:` lists) at `agent-version`, each agent's latest release unless you set one. Add `only: use` to the step (and any test keys under `env:`) to test your job file's Use your tool request and success check in CI; see [Test Success and Stay](https://docs.devtune.ai/agent-picks/github-action#test-success-and-stay). In another CI system, install the agent, set `DEVTUNE_API_KEY` and the agent's key, then run `npx --yes @devtune/agentpicks@0.21.0 run error-tracking --agent claude-code` with `AGENTPICKS_REQUIRE_UPLOAD=1`; see [Other CI systems](https://docs.devtune.ai/agent-picks/github-action#other-ci-systems). See [Run tests in GitHub Actions](https://docs.devtune.ai/agent-picks/github-action) for every input, the key's scopes and the agent's credentials.

## The bundle

Each completed run writes `<out>/<run id>/`: `manifest.json` (the run's context, plus any success check, working call and live calls), `redactions.json` (what redaction removed) and `artifacts/`, already redacted: the agent's transcript and code changes, every request it made through the logging proxy, and the app's manifests before and after. See [Bundles and results](https://docs.devtune.ai/agent-picks/cli-results#the-bundle).

## Licence

Apache-2.0. See [LICENSE](https://github.com/devtunehq/agentpicks/blob/main/LICENSE).
