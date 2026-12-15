/**
 * ABOUTME: Covers CLI arg/command parsing, agent discovery/choice, `--from` defaulting, job plans,
 * `agentpicks run <job>`, `list`, `validate`, check.files warnings, `--json`, and discovery.
 */
import { readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RepositoryInstall } from '../assets/repository-scripts';
import { bundleManifestSchema } from '../bundle/schema';
import { CATEGORY_REQUESTS } from '../catalogue/categories';
import {
  ENVIRONMENTS,
  environmentRunsIn,
  findEnvironment,
} from '../catalogue/environments';
import type { SandboxPlatform } from '../sandbox/platform';
import { readSetupFile } from '../setup/files';
import { PACKAGE_NAME_MESSAGE } from '../setup/rules';
import {
  assertRepositoryRuns,
  assertStackRuns,
  categoryPlan,
  DEFAULT_OUT_DIR,
  parseRunArgs,
  parseRunCommand,
  parseUploadArgs,
  resolveTest,
  setupPlan,
  type RunPlan,
} from './args';
import { chooseAgent, discoverAgents } from './discover';
import {
  AgentSelectionError,
  StackArchitectureError,
  UnknownCategoryError,
  UnknownStackError,
  UnsupportedAgentError,
  UsageError,
} from './errors';
import { FAKE_HOME, fakeHost } from './fake-host';
import { fakeRunMachine, normalisedRun } from './fake-run-machine';
import type { HostIo } from './host';
import { main, type CliContext } from './main';
import { defaultStack } from './quick-try';
import {
  CLAUDE_CMD,
  createCliContext,
  DEVTUNE_ENV,
  fakeSandboxProvider,
  TEST_KEY,
  gitRepoFixture,
} from './test-utils/cli-harness';

const OPENAI_KEY = 'sk-proj-secret-value-0000000000000';
const FLAGS_SETUP = `job: Add feature flags
requests:
  add: Add feature flags to this app, and put a new checkout page behind one.
tools:
  own:
    key: acme-flags
    name: Acme Flags
    domain: acme.dev
    signals:
      packages:
        npm: ['@acme/flags']
      configNames: [ACME_FLAGS_KEY]
stacks: [nextjs]
`;
const ERRORS_SETUP = `job: Add error tracking
from: error-tracking
stacks: [nextjs]
`;
const TEMPLATE_SETUP = `job: Error tracking
from: error-tracking
stacks: [nextjs]
`;
const UPLOAD_REQUIRED = { AGENTPICKS_REQUIRE_UPLOAD: '1' };
const ALL_CMDS = {
  claude: '2.1.322 (Claude Code)\n',
  codex: 'codex-cli 0.167.1\n',
  opencode: 'opencode v2.2.7\n',
  pi: '1.5.2\n',
};

const CLAUDE_HOST = (env: Record<string, string> = {}) =>
  fakeHost({
    commands: CLAUDE_CMD,
    env: { ANTHROPIC_API_KEY: TEST_KEY, ...env },
  });
const BOTH_AGENTS_HOST = () =>
  fakeHost({
    commands: { ...CLAUDE_CMD, codex: 'codex-cli 0.130.0' },
    env: { ANTHROPIC_API_KEY: TEST_KEY, OPENAI_API_KEY: OPENAI_KEY },
  });

const repo = gitRepoFixture('agentpicks-setups-');
afterEach(() => vi.useRealTimers());

const writeSetup = (name: string, text: string) =>
  repo.write(`agentpicks/${name}`, text);
const readSetup = (name: string, text: string) => {
  const file = readSetupFile(writeSetup(name, text));
  expect(file.problems).toEqual([]);
  return { ...file, setup: file.setup! };
};

const makeCtx = (
  io: HostIo = CLAUDE_HOST(),
  cwd = repo.dir(),
  extra: Partial<CliContext> = {},
  fake = fakeSandboxProvider({
    artifacts: {
      'meta.json': '{"exitCode":0,"wallSec":12.5}',
      'transcript.jsonl': '{"type":"result"}\n',
      'diff.patch': '+flags.init()\n',
    },
  }),
) => ({
  fake,
  ctx: Object.assign(
    createCliContext({
      io,
      cwd,
      provider: fake.provider,
      stdinIsTerminal: true,
    }),
    extra,
  ),
});

const manifests = (out: string) =>
  readdirSync(out)
    .filter((n) => !n.startsWith('.'))
    .map((id) =>
      bundleManifestSchema.parse(
        JSON.parse(readFileSync(join(out, id, 'manifest.json'), 'utf8')),
      ),
    );

const withoutSetup = ({ setup: _setup, ...plan }: RunPlan) => plan;

describe('CLI arg parsing, agent discovery, and --from defaults', () => {
  it('parses run/setup/upload flags, resolves tests, and enforces platform architecture rules', () => {
    const base = ['--from', 'ci', '--stack', 'nextjs'];
    expect(parseRunArgs(base)).toEqual({
      category: 'ci',
      stack: 'nextjs',
      runs: 1,
      agent: undefined,
      model: undefined,
      out: DEFAULT_OUT_DIR,
      upload: true,
    });
    expect(
      parseRunArgs([
        '--from=ci',
        '--stack=rails',
        '--runs=3',
        '--agent=codex',
        '--model=gpt-6',
        '--out=/tmp/runs',
        '--no-upload',
        '--concurrency=8',
        '--verbose',
        '--json',
      ]),
    ).toMatchObject({
      runs: 3,
      agent: 'codex',
      model: 'gpt-6',
      out: '/tmp/runs',
      upload: false,
      concurrency: 8,
      verbose: true,
      json: true,
    });
    expect(
      parseRunArgs(['--from', 'ci', '--repo', '.', '--ref', 'v1.2']),
    ).toMatchObject({ stack: undefined, repo: '.', ref: 'v1.2' });

    for (const [argv, err] of [
      [[...base, '--runs', '0'], UsageError],
      [[...base, '--runs', '2.5'], UsageError],
      [[...base, '--repo', '.'], UsageError],
      [[...base, '--ref', 'abc123'], UsageError],
      [[...base, '--intent', 'hosted'], UsageError],
      [['--stack', 'nextjs'], UnknownCategoryError],
    ] as const) {
      expect(() => parseRunArgs([...argv])).toThrow(err);
    }
    for (const v of ['0', '9', '-1', '1.5', 'two']) {
      expect(() => parseRunArgs([...base, '--concurrency', v])).toThrow(
        UsageError,
      );
      expect(() => parseRunArgs([...base, `--concurrency=${v}`])).toThrow(
        UsageError,
      );
    }

    expect(
      parseRunCommand(['acme', '--concurrency=2', '--verbose', '--json'], {
        picker: false,
      }),
    ).toMatchObject({
      kind: 'setup',
      setup: 'acme',
      flags: { concurrency: 2, verbose: true, json: true },
    });
    expect(parseRunCommand([], { picker: true })).toMatchObject({
      kind: 'setup',
      setup: null,
    });
    expect(() =>
      parseRunCommand([], { picker: false, env: { npm_command: 'exec' } }),
    ).toThrow('npx @devtune/agentpicks try <common job>');
    expect(() => parseRunCommand(['--json'], { picker: true })).toThrow(
      /^Choose a common job with --from: /,
    );
    expect(parseUploadArgs(['runs'])).toEqual({
      dir: 'runs',
      verbose: false,
      json: false,
    });
    expect(parseUploadArgs(['runs', '--verbose'])).toEqual({
      dir: 'runs',
      verbose: true,
      json: false,
    });
    expect(parseUploadArgs(['runs', '--json'])).toEqual({
      dir: 'runs',
      verbose: false,
      json: true,
    });

    for (const category of CATEGORY_REQUESTS) {
      for (const env of ENVIRONMENTS.filter((e) =>
        environmentRunsIn(e.slug, category.slug),
      ))
        expect(
          resolveTest({ category: category.slug, stack: env.slug }).intent,
        ).toBe('add');
      const repoTest = resolveTest({ category: category.slug, repo: '.' });
      expect(repoTest.environment.slug).toBe('customer_repository');
      expect(repoTest.environment.promptPrefix).toBeUndefined();
      expect(defaultStack(category.slug)).toBe('express');
    }
    expect(defaultStack('nope')).toBeUndefined();
    expect(() => resolveTest({ category: 'logging', stack: 'nextjs' })).toThrow(
      UnknownCategoryError,
    );
    expect(() => resolveTest({ category: 'ci', stack: 'django' })).toThrow(
      UnknownStackError,
    );
    expect(() =>
      resolveTest({ category: 'ci', stack: 'rails-own-servers-eu' }),
    ).toThrow(UnknownStackError);

    for (const slug of ['rails', 'rails-own-servers-eu']) {
      const env = findEnvironment(slug)!;
      expect(() => assertStackRuns(env, 'linux/arm64')).toThrow(
        StackArchitectureError,
      );
      expect(() => assertStackRuns(env, 'linux/amd64')).not.toThrow();
    }
    for (const env of ENVIRONMENTS.filter((e) => e.starter !== 'rails'))
      for (const platform of ['linux/amd64', 'linux/arm64'] as const)
        expect(() => assertStackRuns(env, platform)).not.toThrow();

    expect(() =>
      assertRepositoryRuns(
        { node: null, python: null, ruby: 'bundler' },
        'linux/arm64',
      ),
    ).toThrow(StackArchitectureError);
    for (const [install, platform] of [
      [{ node: null, python: null, ruby: 'bundler' }, 'linux/amd64'],
      [{ node: 'pnpm', python: 'uv', ruby: null }, 'linux/arm64'],
    ] as [RepositoryInstall, SandboxPlatform][])
      expect(() => assertRepositoryRuns(install, platform)).not.toThrow();
  });

  it('discovers installed agents, reads JSONC/env models, and enforces agent choice rules', () => {
    const io = fakeHost({
      commands: { ...ALL_CMDS, 'cursor-agent': '2026.11.01\n' },
      files: {
        [`${FAKE_HOME}/.claude/settings.json`]: JSON.stringify({
          model: 'opus[1m]',
        }),
        [`${FAKE_HOME}/.codex/config.toml`]:
          'model = "gpt-6.1-sol"\n[profiles.fast]\nmodel = "other"\n',
        [`${FAKE_HOME}/.config/opencode/opencode.json`]:
          '{\n  // comment\n  "model": {"providerID":"anthropic","model":"claude-sonnet-5"}, /* pinned */\n}\n',
        [`${FAKE_HOME}/.pi/agent/settings.json`]: JSON.stringify({
          defaultProvider: 'openai',
          defaultModel: 'gpt-6-luna',
        }),
      },
    });
    const { agents, refused } = discoverAgents(io);
    expect(agents.map((a) => [a.kind, a.version, a.model])).toEqual([
      ['claude_code', '2.1.322', 'opus[1m]'],
      ['codex', '0.167.1', 'gpt-6.1-sol'],
      ['opencode', '2.2.7', 'anthropic/claude-sonnet-5'],
      ['pi', '1.5.2', 'openai/gpt-6-luna'],
    ]);
    expect(refused.map((r) => r.name)).toEqual(['Cursor']);

    const envIo = fakeHost({
      commands: { claude: ALL_CMDS.claude, opencode: ALL_CMDS.opencode },
      env: { ANTHROPIC_MODEL: 'claude-sonnet-5' },
      files: {
        [`${FAKE_HOME}/.claude/settings.json`]: '{"model":"opus"}',
        [`${FAKE_HOME}/.config/opencode/opencode.json`]: '{ "model": bad }',
      },
    });
    expect(
      discoverAgents(envIo).agents.map((a) => [a.model, a.modelSource]),
    ).toEqual([
      ['claude-sonnet-5', 'ANTHROPIC_MODEL'],
      ['default', "the agent's default"],
    ]);

    expect(
      chooseAgent(fakeHost({ commands: { claude: ALL_CMDS.claude } }), {
        model: 'sonnet',
      }),
    ).toMatchObject({
      kind: 'claude_code',
      model: 'sonnet',
      modelSource: '--model',
    });
    const multi = fakeHost({ commands: ALL_CMDS });
    expect(() => chooseAgent(multi, {})).toThrow(AgentSelectionError);
    expect(chooseAgent(multi, { agent: 'codex' }).kind).toBe('codex');
    expect(chooseAgent(multi, { agent: 'Claude' }).kind).toBe('claude_code');
    expect(() =>
      chooseAgent(fakeHost({ commands: { 'cursor-agent': '1.0.0' } }), {
        agent: 'cursor',
      }),
    ).toThrow(UnsupportedAgentError);
    expect(() => chooseAgent(multi, { agent: 'aider' })).toThrow(
      UnsupportedAgentError,
    );
  });

  it('fills omitted --stack/--agent on `run --from` in doctor order and matches refusal parity', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const BOTH = {
      claude: '2.1.335 (Claude Code)',
      codex: 'codex-cli 0.174.0',
    };
    const OPENAI = { OPENAI_API_KEY: OPENAI_KEY };
    const runQuick = async (
      argv: string[],
      opts: Parameters<typeof fakeRunMachine>[1] = {},
    ) => {
      const m = fakeRunMachine(repo.dir(), opts);
      const code = await main(['run', ...argv], m.ctx);
      return { code, lines: normalisedRun(m.events, repo.dir()).split('\n') };
    };
    const header = (lines: string[]) =>
      lines.filter((l) => /^(Agent: |Test: |Runs with )/.test(l));

    const both = await runQuick(['--from', 'error-tracking'], {
      commands: BOTH,
      env: OPENAI,
    });
    expect(both.code).toBe(0);
    expect(header(both.lines)[2]).toContain(
      '--stack express and --agent claude-code',
    );

    const skipped = await runQuick(['--from', 'error-tracking'], {
      commands: BOTH,
      env: { ANTHROPIC_API_KEY: '', ...OPENAI },
    });
    expect(skipped.code).toBe(0);
    expect(header(skipped.lines)[2]).toContain(
      '--stack express and --agent codex',
    );

    const explicit = await runQuick(
      ['--from', 'error-tracking', '--stack', 'nextjs', '--agent', 'codex'],
      { commands: BOTH, env: OPENAI },
    );
    expect(explicit.code).toBe(0);
    expect(header(explicit.lines)).toHaveLength(2);

    const noReady = await runQuick(['--from', 'error-tracking'], {
      commands: BOTH,
      env: { ANTHROPIC_API_KEY: '' },
    });
    const named = await runQuick(
      [
        '--from',
        'error-tracking',
        '--stack',
        'express',
        '--agent',
        'claude-code',
      ],
      { commands: BOTH, env: { ANTHROPIC_API_KEY: '' } },
    );
    expect(noReady.code).not.toBe(0);
    expect(noReady).toEqual(named);

    expect(
      (await runQuick(['--from', 'error-tracking'], { commands: {} })).code,
    ).not.toBe(0);
    expect(
      (
        await runQuick(['--from', 'error-tracking', '--model', 'gpt-6-luna'], {
          commands: BOTH,
          env: OPENAI,
        })
      ).lines.at(-1),
    ).toMatch(/^error: Several coding agents are installed/);
  });
});

describe('setupPlan, `run <job>`, `list`, `validate`, and discovery', () => {
  it('matches --from parity, supports flag overrides, and rejects invalid plan combinations', () => {
    const file = readSetup('errors.yaml', TEMPLATE_SETUP);
    const fromSetup = setupPlan(
      file,
      { out: './agentpicks-runs', upload: true },
      repo.dir(),
    );
    expect(withoutSetup(fromSetup)).toEqual(
      categoryPlan(
        parseRunArgs(['--from', 'error-tracking', '--stack', 'nextjs']),
        repo.dir(),
      ),
    );
    expect(fromSetup.setup).toEqual({
      record: {
        name: 'errors',
        path: 'agentpicks/errors.yaml',
        from: 'error-tracking',
        id: null,
        job: 'Error tracking',
      },
      path: file.path,
      customReason: null,
    });

    const repoSetup = setupPlan(
      readSetup('repo.yaml', 'from: error-tracking\nrepo: .\nruns: 3\n'),
      { out: './agentpicks-runs', upload: true },
      repo.path('agentpicks'),
    );
    expect(withoutSetup(repoSetup)).toEqual(
      categoryPlan(
        parseRunArgs([
          '--from',
          'error-tracking',
          '--repo',
          '.',
          '--runs',
          '3',
        ]),
        repo.dir(),
      ),
    );

    const flagsFile = readSetup(
      'flags.yaml',
      `${FLAGS_SETUP}agents: [claude-code, codex]\nruns: 2\n`,
    );
    const base = { out: './runs', upload: false };
    const overridden = setupPlan(
      flagsFile,
      {
        ...base,
        stack: 'express',
        agent: 'pi',
        model: 'openai/gpt-6',
        runs: 5,
      },
      repo.dir(),
    );
    expect(overridden.tests.map((t) => t.environment.slug)).toEqual([
      'express',
    ]);
    expect(overridden.agents).toEqual([{ agent: 'pi', model: 'openai/gpt-6' }]);
    expect(overridden.runs).toBe(5);
    expect(
      setupPlan(flagsFile, { ...base, repo: '.', ref: 'v1' }, repo.dir()),
    ).toMatchObject({ repo: repo.dir(), ref: 'v1' });

    for (const [f, flags, pattern] of [
      [flagsFile, { ...base, model: 'opus' }, /Pass --agent too/],
      [flagsFile, { ...base, ref: 'v1' }, /pass --repo too/],
      [flagsFile, { ...base, stack: 'rails-own-servers-eu' }, /no stack rails/],
      [
        readSetup('bare.yaml', 'from: error-tracking\n'),
        base,
        /names no stacks or repo/,
      ],
    ] as const)
      expect(() => setupPlan(f, flags, repo.dir())).toThrow(pattern);

    expect(() => parseRunCommand([], { picker: false })).toThrow(/--from:/);
    expect(() =>
      parseRunCommand(['errors', '--from', 'ci'], { picker: false }),
    ).toThrow(/not both/);
  });

  it('runs custom jobs with early-stop, executes agent x stack x runs matrix, re-checks credentials, and isolates image failures', async () => {
    writeSetup('flags.yaml', FLAGS_SETUP);
    const { ctx, fake } = makeCtx();
    expect(await main(['run', 'flags', '--no-upload'], ctx)).toBe(0);
    const [manifest] = manifests(repo.path('agentpicks-runs'));
    expect(manifest).not.toHaveProperty('setup');
    const [id] = readdirSync(repo.path('agentpicks-runs')).filter(
      (n) => !n.startsWith('.'),
    );
    const raw = JSON.parse(
      readFileSync(repo.path('agentpicks-runs', id!, 'manifest.json'), 'utf8'),
    );
    expect(raw.setup).toMatchObject({
      name: 'flags',
      path: 'agentpicks/flags.yaml',
      from: null,
      id: null,
      job: 'Add feature flags',
      asked: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(raw.earlyStop).toEqual({
      installPattern: '"@acme/flags"',
      codePattern: 'ACME_FLAGS_KEY',
    });
    const watcher = [...fake.written.values()].find((v) =>
      v.includes('PICKPKG='),
    );
    expect(watcher).toContain(`PICKPKG='"@acme/flags"'`);
    expect(watcher).toContain(`PICKCODE='ACME_FLAGS_KEY'`);

    // Matrix: 2 agents x 2 stacks x 2 runs = 8 bundles
    writeSetup(
      'errors.yaml',
      'from: error-tracking\nstacks: [nextjs, express]\nagents: [claude-code, codex]\nruns: 2\n',
    );
    const m = makeCtx(BOTH_AGENTS_HOST());
    expect(
      await main(['run', 'errors', '--no-upload', '--out', 'matrix'], m.ctx),
    ).toBe(0);
    expect(manifests(repo.path('matrix'))).toHaveLength(8);

    // Re-checks later agent's credentials at Run 2 of 2
    writeSetup(
      'two.yaml',
      'from: error-tracking\nstacks: [nextjs]\nagents: [claude-code, codex]\nruns: 1\n',
    );
    const readsIn: string[] = [];
    let outLines: string[] = [];
    const env = new Proxy(
      { ANTHROPIC_API_KEY: TEST_KEY, OPENAI_API_KEY: OPENAI_KEY },
      {
        get(target, key: string) {
          if (key === 'OPENAI_API_KEY')
            readsIn.push(
              outLines.findLast((l) => l.startsWith('Run ')) ?? 'before',
            );
          return target[key as keyof typeof target];
        },
      },
    );
    const cred = makeCtx(
      fakeHost({
        commands: { ...CLAUDE_CMD, codex: 'codex-cli 0.130.0' },
        env,
      }),
    );
    outLines = cred.ctx.lines;
    expect(
      await main(['run', 'two', '--no-upload', '--out', 'c'], cred.ctx),
    ).toBe(0);
    expect(readsIn).toContain('Run 2 of 2');

    // Isolates image build failure for one agent so the other still writes bundles
    for (const [name, failing, other, out] of [
      ['Claude Code', 'claude_code', 'codex', 'iso1'],
      ['Codex', 'codex', 'claude_code', 'iso2'],
    ] as const) {
      const iso = makeCtx(BOTH_AGENTS_HOST());
      const origRun = iso.ctx.docker!.run!;
      let failedBuilds = 0;
      iso.ctx.docker!.run = async (args, opts) =>
        args[0] === 'build' &&
        args[args.indexOf('--tag') + 1]!.includes(`-${failing}-`)
          ? (failedBuilds++,
            { exitCode: 1, stdout: '', stderr: 'npm error 404\n' })
          : origRun(args, opts);
      expect(
        await main(
          ['run', 'two', '--runs', '2', '--no-upload', '--out', out],
          iso.ctx,
        ),
      ).toBe(1);
      expect(failedBuilds).toBe(1);
      const failed = iso.ctx.lines.filter((l) => l.startsWith('  Failed '));
      expect(failed).toHaveLength(2);
      expect(failed[0]).toContain(`Failed at installing ${name}`);
      expect(manifests(repo.path(out)).map((x) => x.agent.kind)).toEqual([
        other,
        other,
      ]);
    }
  });

  it('enforces pre-Docker refusals, supports interactive picker, blocks unlinked custom uploads, and handles list/validate/warnings', async () => {
    // Empty repo
    const emptyPick = makeCtx(CLAUDE_HOST(), repo.dir(), {
      interactive: true,
      ask: async () => '1',
    });
    expect(await main(['run'], emptyPick.ctx)).toBe(1);
    expect(await main(['list'], makeCtx().ctx)).toBe(0);
    const emptyJson = makeCtx();
    expect(await main(['validate', '--json'], emptyJson.ctx)).toBe(0);
    expect(JSON.parse(emptyJson.ctx.lines.join('\n'))).toEqual({
      valid: 0,
      total: 0,
      files: [],
    });
    expect(await main(['validate', '--yes'], makeCtx().ctx)).toBe(1);

    // Populated repo refusals & picker
    writeSetup('flags.yaml', FLAGS_SETUP);
    writeSetup(
      'reworded.yaml',
      'from: error-tracking\nrequests:\n  add: Add error monitoring.\nstacks: [nextjs]\n',
    );
    writeSetup('template.yaml', TEMPLATE_SETUP);
    writeSetup('broken.yml', 'from: logging\nstacks: [nextjs]\nrun: 2\n');

    for (const [name, why] of [
      ['flags', 'it has its own job'],
      ['reworded', "its add request isn't error-tracking's"],
    ]) {
      const { ctx } = makeCtx(CLAUDE_HOST(UPLOAD_REQUIRED));
      expect(await main(['run', name!], ctx)).toBe(1);
      expect(ctx.errors[0]).toContain(why!);
      expect(ctx.dockerCalls).toEqual([]);
    }
    const tpl = makeCtx(CLAUDE_HOST(UPLOAD_REQUIRED));
    expect(await main(['run', 'template'], tpl.ctx)).toBe(1);
    expect(tpl.ctx.errors[0]).toMatch(/agentpicks login/);
    expect(tpl.ctx.dockerCalls).toEqual([]);
    expect(await main(['run', 'agentpicks/broken.yml'], makeCtx().ctx)).toBe(1);
    expect(await main(['run', 'payments'], makeCtx().ctx)).toBe(1);

    const asked: string[] = [];
    const pick = makeCtx(CLAUDE_HOST(), repo.path('agentpicks'), {
      interactive: true,
      ask: async (q) => (asked.push(q), '3'),
    });
    expect(await main(['run', '--no-upload'], pick.ctx)).toBe(0);
    expect(asked).toEqual(['Run which job? (1-4) ']);

    // Upload refusal for unlinked custom bundle (with and without manifest.setup)
    const kept = makeCtx();
    expect(
      await main(['run', 'flags', '--no-upload', '--out', 'u'], kept.ctx),
    ).toBe(0);
    const [id] = readdirSync(repo.path('u')).filter((n) => !n.startsWith('.'));
    const bundleDir = repo.path('u', id!);
    const signedIo = fakeHost({ env: DEVTUNE_ENV });

    const up1 = makeCtx(signedIo);
    expect(await main(['upload', bundleDir], up1.ctx)).toBe(1);
    expect(up1.ctx.errors[0]).toMatch(
      new RegExp(
        `^${basename(bundleDir).slice(0, 8)} .*agentpicks push flags\\b`,
      ),
    );
    expect(await main(['upload', bundleDir], makeCtx(fakeHost()).ctx)).toBe(1);

    const mPath = join(bundleDir, 'manifest.json');
    const { setup: _s, ...stripped } = JSON.parse(readFileSync(mPath, 'utf8'));
    writeFileSync(mPath, JSON.stringify(stripped));
    const up2 = makeCtx(signedIo);
    expect(await main(['upload', bundleDir], up2.ctx)).toBe(1);
    expect(up2.ctx.errors[0]).toMatch(
      new RegExp(
        `^${basename(bundleDir).slice(0, 8)} .*agentpicks push(?! flags)`,
      ),
    );

    // List, validate, JSON, check.files warnings, twin stems, and dangling symlinks
    writeSetup('errors.yaml', ERRORS_SETUP);
    writeSetup(
      'bad-pkg.yaml',
      FLAGS_SETUP.replace(
        "npm: ['@acme/flags']",
        "npm: ['@acme/flags it']",
      ).replace('stacks: [nextjs]', 'stacks: [nextjs]\nagents: [cursor]'),
    );
    writeSetup('dupe.yaml', 'from: ci\nfrom: payments\n');
    writeSetup('bad-repo.yaml', 'from: error-tracking\nrepo: {ref: main}\n');
    expect(
      await main(
        ['validate', 'errors', 'agentpicks/flags.yaml'],
        makeCtx().ctx,
      ),
    ).toBe(0);
    const allVal = makeCtx();
    expect(await main(['validate'], allVal.ctx)).toBe(1);
    expect(allVal.ctx.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^agentpicks\/dupe\.yaml: line 2: Map keys must be unique/,
        ),
        `agentpicks/bad-pkg.yaml: tools.own.signals.packages.npm[0]: ${PACKAGE_NAME_MESSAGE}`,
        expect.stringMatching(/^agentpicks\/bad-pkg\.yaml: agents\[0\]:/),
        expect.stringMatching(/^agentpicks\/bad-repo\.yaml: repo:/),
      ]),
    );
    const valJson = makeCtx();
    expect(
      await main(['validate', '--json', 'errors', 'bad-repo'], valJson.ctx),
    ).toBe(1);
    expect(JSON.parse(valJson.ctx.lines.join('\n'))).toMatchObject({
      valid: 1,
      total: 2,
    });
    const missingJson = makeCtx();
    expect(
      await main(['validate', '--json', 'payments'], missingJson.ctx),
    ).toBe(1);
    expect(JSON.parse(missingJson.ctx.lines.join('\n')).files[0]).toMatchObject(
      { path: 'payments', valid: false },
    );

    const checkYaml = (files: string) =>
      `from: error-tracking\nstacks: [express]\ntools: {own: sentry}\nrequests:\n  use: Add error tracking to this app with Sentry.\ncheck:\n  command: node test/smoke.js\n  files: [${files}]\n`;
    for (const risky of [
      'package.json',
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'pyproject.toml',
      'requirements.txt',
      'Gemfile',
      'server/Gemfile.lock',
    ]) {
      writeSetup('chk.yaml', checkYaml(`test/smoke.js, ${risky}`));
      const t = makeCtx();
      expect(await main(['validate', 'chk'], t.ctx)).toBe(0);
      expect(t.ctx.errors).toHaveLength(1);
      expect(t.ctx.errors[0]).toContain(risky);
    }
    const cj = makeCtx();
    expect(await main(['validate', '--json', 'chk'], cj.ctx)).toBe(0);
    expect(JSON.parse(cj.ctx.lines.join('\n')).files[0].warnings).toHaveLength(
      1,
    );
    writeSetup('chk.yaml', checkYaml('test/smoke.js, test/package.json.bak'));
    const safe = makeCtx();
    expect(await main(['validate', 'chk'], safe.ctx)).toBe(0);
    expect(safe.ctx.errors).toEqual([]);

    writeSetup('flags.yml', FLAGS_SETUP);
    symlinkSync(repo.path('nowhere.yaml'), repo.path('agentpicks/gone.yaml'));
    const list = makeCtx();
    expect(await main(['list'], list.ctx)).toBe(0);
    expect(list.ctx.lines.join('\n')).toContain(
      'flags.yml is also named flags',
    );
    expect(list.ctx.lines.join('\n')).toContain("Can't read it: ENOENT");
    const byPath = makeCtx();
    await main(['validate', 'agentpicks/flags.yaml'], byPath.ctx);
    expect(byPath.ctx.errors.join('\n')).not.toContain('also named flags');
  });
});
