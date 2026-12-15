/**
 * ABOUTME: Checks `action.yml` input-to-CLI flag parity, job summary step, script behavior
 * (Node >=20 guard, DevTune env handling, local/symlink/devtune job resolution, `.gitignore`,
 * concurrency), and `install-agent` (npm & tarball/binary SHA-256 downloads, secret isolation, `--job`).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import packageJson from '../../package.json';
import { AGENT_NPM_PACKAGES, type VersionedAgent } from '../run/agent-version';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { agentInstallAt } from './agent-install';
import { lockedNpmVersion } from './agent-releases';
import { DEFAULT_OUT_DIR, parseRunArgs, parseRunCommand } from './args';
import { fakeHost } from './fake-host';
import { main } from './main';

interface ActionStep {
  id?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
  run?: string;
}
const action = parse(
  readFileSync(new URL('../../action.yml', import.meta.url), 'utf8'),
) as {
  inputs: Record<
    string,
    { default?: string; required?: boolean; description?: string }
  >;
  runs: { using: string; steps: ActionStep[] };
};
const step = action.runs.steps.find((s) => s.id === 'run')!;
const script = step.run!;
const summaryStep = action.runs.steps.find((s) => s.id === 'summary')!;
const ACTION_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DEVTUNE_INPUTS = new Set([
  'devtune-api-key',
  'devtune-project-id',
  'devtune-api-base-url',
]);
const runInputs = Object.keys(action.inputs).filter(
  (n) =>
    n !== 'job' &&
    n !== 'job-source' &&
    n !== 'install-agent' &&
    n !== 'agent-version' &&
    !DEVTUNE_INPUTS.has(n),
);
const envName = (input: string) =>
  `INPUT_${input.toUpperCase().replaceAll('-', '_')}`;

function argvWith(input: string): string[] {
  const base =
    input === 'repo'
      ? ['--from', 'error-tracking', '--repo', '.']
      : ['--from', 'error-tracking', '--stack', 'nextjs'];
  if (input === 'from' || input === 'stack' || input === 'repo') return base;
  if (input === 'no-upload' || input === 'verbose')
    return [...base, `--${input}`];
  return [
    ...base,
    `--${input}`,
    input === 'runs' || input === 'concurrency'
      ? '3'
      : input === 'only'
        ? 'use'
        : 'value',
  ];
}

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'agentpicks-action-'));
  tempDirs.push(d);
  return d;
};
const binDir = (files: Record<string, string>) => {
  const d = tempDir();
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(d, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(d, name), 0o755);
  }
  return d;
};
const runnerPath = (files: Record<string, string>) => [
  binDir(files),
  dirname(process.execPath),
  '/usr/bin',
  '/bin',
];

const NPX = [
  `printf 'cwd=%s\\n' "$PWD"`,
  ...[
    'DEVTUNE_API_KEY',
    'DEVTUNE_PROJECT_ID',
    'DEVTUNE_API_BASE_URL',
    'AGENTPICKS_REQUIRE_UPLOAD',
  ].map((v) => `printf '${v}=%s\\n' "\${${v}-unset}"`),
  `for a in "$@"; do printf 'arg=%s\\n' "$a"; done`,
].join('\n');
const JOB_ENV = {
  DEVTUNE_API_KEY: 'dtk_live_job',
  DEVTUNE_PROJECT_ID: 'job-project',
  DEVTUNE_API_BASE_URL: 'https://elsewhere.example/api/v2',
};
const SECRETS = {
  DEVTUNE_API_KEY: 'dtk_live_job',
  ANTHROPIC_API_KEY: 'sk-ant-job',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-job',
  // The step's github.token, which only agentpicks' GitHub lookups read.
  GITHUB_TOKEN: 'ghs_job_token',
};

function runSummary({
  npx = `for a in "$@"; do printf 'arg=%s\\n' "$a" >&2; done\nprintf '## Agent Picks results\\n'`,
  bundleDir = tempDir(),
  summary = true,
  summaryFile = join(tempDir(), 'step-summary'),
  rm,
}: {
  rm?: string;
  npx?: string;
  bundleDir?: string;
  summary?: boolean;
  summaryFile?: string;
} = {}) {
  try {
    writeFileSync(summaryFile, 'earlier\n');
  } catch {
    /* unwritable dir */
  }
  const r = spawnSync(
    '/bin/bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', '-c', summaryStep.run!],
    {
      cwd: tempDir(),
      encoding: 'utf8',
      env: {
        BUNDLE_DIR: bundleDir,
        PATH: runnerPath({ npx, ...(rm && { rm }) }).join(':'),
        GITHUB_ACTION_PATH: ACTION_ROOT,
        RUNNER_TEMP: tempDir(),
        ...(summary ? { GITHUB_STEP_SUMMARY: summaryFile } : {}),
      },
    },
  );
  return {
    status: r.status,
    stdout: r.stdout,
    args: r.stderr
      .split('\n')
      .filter((l) => l.startsWith('arg='))
      .map((l) => l.slice(4)),
    summary: (() => {
      try {
        return readFileSync(summaryFile, 'utf8');
      } catch {
        return null;
      }
    })(),
  };
}

function runScript({
  inputs = {},
  env = {},
  path = [binDir({ npx: NPX }), dirname(process.execPath)],
  files = [],
  contents = {},
  links = {},
}: {
  inputs?: Record<string, string>;
  env?: Record<string, string>;
  path?: string[];
  files?: string[];
  contents?: Record<string, string>;
  links?: Record<string, string>;
} = {}) {
  const cwd = tempDir();
  for (const [file, text] of [
    ...files.map((f) => [f, ''] as const),
    ...Object.entries(contents),
  ]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  }
  for (const [link, target] of Object.entries(links)) {
    mkdirSync(dirname(join(cwd, link)), { recursive: true });
    symlinkSync(join(cwd, target), join(cwd, link));
  }
  const runnerTemp = tempDir();
  const output = join(cwd, 'github-output');
  const githubPath = join(cwd, 'github-path');
  writeFileSync(output, '');
  writeFileSync(githubPath, '');
  const stepEnv = Object.fromEntries(
    Object.entries(action.inputs).map(([n, i]) => [
      envName(n),
      inputs[n] ?? i.default ?? '',
    ]),
  );
  const r = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', script], {
    cwd,
    encoding: 'utf8',
    env: {
      ...env,
      ...stepEnv,
      [envName('from')]: inputs.from ?? (inputs.job ? '' : 'error-tracking'),
      PATH: path.join(':'),
      GITHUB_ACTION_PATH: ACTION_ROOT,
      GITHUB_OUTPUT: output,
      GITHUB_PATH: githubPath,
      RUNNER_TEMP: runnerTemp,
    },
  });
  const lines = r.stdout.split('\n');
  const seen = (v: string) =>
    lines.find((l) => l.startsWith(`${v}=`))?.slice(v.length + 1);
  return {
    status: r.status,
    stderr: r.stderr,
    stdout: r.stdout,
    cwd,
    runnerTemp,
    npxCwd: seen('cwd'),
    output: readFileSync(output, 'utf8'),
    githubPath: readFileSync(githubPath, 'utf8'),
    args: lines.filter((l) => l.startsWith('arg=')).map((l) => l.slice(4)),
    devtune: {
      key: seen('DEVTUNE_API_KEY'),
      project: seen('DEVTUNE_PROJECT_ID'),
      base: seen('DEVTUNE_API_BASE_URL'),
    },
    requireUpload: seen('AGENTPICKS_REQUIRE_UPLOAD'),
  };
}

async function cliInstall(...argv: string[]): Promise<string> {
  const lines: string[] = [];
  expect(
    await main(['agent-install', ...argv], {
      io: fakeHost({ env: { GITHUB_ACTIONS: 'true' } }),
      out: (l) => lines.push(l),
      err: () => {},
      cwd: '/',
      dockerfileDir: '/',
      stdinIsTerminal: false,
    }),
  ).toBe(0);
  return lines.join('\n');
}

function installNpx(install: string, refusal?: string): string {
  const file = join(tempDir(), 'install.json');
  writeFileSync(file, refusal ?? install);
  return `if [ "$3" = agent-install ]; then\n  printf 'agent-install-args=%s\\n' "$*" >&2\n  ${refusal ? `cat '${file}' >&2; exit 1` : `cat '${file}'; exit 0`}\nfi\nprintf 'PATH=%s\\n' "$PATH"\n${NPX}`;
}

const printsArgsAndSecrets = (name: string, then = '') =>
  [
    `for a in "$@"; do printf '${name}=%s\\n' "$a"; done`,
    ...[...Object.keys(SECRETS), 'INPUT_DEVTUNE_API_KEY'].map(
      (v) => `printf '${name}-sees-${v}=%s\\n' "\${${v}-unset}"`,
    ),
    then,
  ].join('\n');
const sha256Of = (p: string) =>
  createHash('sha256').update(readFileSync(p)).digest('hex');

describe('action.yml wiring, summary step, and run script', () => {
  it('binds every input via env without inline interpolation or xtrace, and matches CLI flags', () => {
    expect(action.runs.using).toBe('composite');
    expect(action.runs.steps.map((s) => s.id)).toEqual(['run', 'summary']);
    // agent-install and run read the job's token for GitHub's release lookups; the summary step makes none.
    expect(step.env?.GITHUB_TOKEN).toBe('${{ github.token }}');
    for (const name of Object.keys(action.inputs))
      expect(step.env?.[envName(name)]).toBe(`\${{ inputs.${name} }}`);
    for (const s of action.runs.steps) {
      expect(s.run).not.toContain('${{');
      expect(s.run).not.toMatch(/set -[a-z]*x|set -o xtrace/);
    }
    for (const name of runInputs) {
      if (name === 'only')
        expect(() => parseRunArgs(argvWith(name))).toThrow(/--only use/);
      else expect(() => parseRunArgs(argvWith(name))).not.toThrow();
      if (name !== 'from')
        expect(
          parseRunCommand(['error-tracking', ...argvWith(name).slice(2)], {
            picker: false,
          }).kind,
        ).toBe('setup');
    }

    const dir = tempDir();
    const ok = runSummary({ bundleDir: dir });
    expect(ok).toMatchObject({
      status: 0,
      args: [
        '--yes',
        `@devtune/agentpicks@${packageJson.version}`,
        'results',
        dir,
        '--markdown',
      ],
      summary: 'earlier\n## Agent Picks results\n',
    });
    expect(runSummary({ npx: `printf 'partial'\nexit 1` })).toMatchObject({
      status: 0,
      summary: 'earlier\n',
    });
    expect(
      runSummary({ npx: `printf '## Agent Picks results\\n'`, rm: 'exit 1' })
        .status,
    ).toBe(0);
    expect(runSummary({ summaryFile: tempDir() }).status).toBe(0);
    expect(runSummary({ summary: false }).args).toEqual([]);
    expect(runSummary({ bundleDir: join(tempDir(), 'missing') }).args).toEqual(
      [],
    );
  });

  it('runs package version, manages .gitignore/repo/DevTune env, resolves job paths, and guards invalid inputs', () => {
    const plain = runScript({ inputs: { stack: 'nextjs' } });
    expect(plain.status).toBe(0);
    expect(plain.args.slice(0, 5)).toEqual([
      '--yes',
      `@devtune/agentpicks@${packageJson.version}`,
      'run',
      '--from',
      'error-tracking',
    ]);
    expect(plain.output).toBe(
      `bundle-dir=${join(plain.cwd, DEFAULT_OUT_DIR)}\n`,
    );
    expect(plain.requireUpload).toBe('1');
    expect(
      readFileSync(join(plain.cwd, 'agentpicks-runs', '.gitignore'), 'utf8'),
    ).toBe('*\n');
    expect(
      readFileSync(
        join(
          runScript({ files: ['agentpicks-runs/.gitignore'] }).cwd,
          'agentpicks-runs',
          '.gitignore',
        ),
        'utf8',
      ),
    ).toBe('');
    expect(
      existsSync(
        join(runScript({ inputs: { out: 'my-runs' } }).cwd, 'agentpicks-runs'),
      ),
    ).toBe(false);

    const repoRun = runScript({
      inputs: { repo: '.', concurrency: '2', 'no-upload': 'true' },
    });
    expect(repoRun.npxCwd).toBe(repoRun.runnerTemp);
    expect(repoRun.requireUpload).toBe('unset');
    expect(repoRun.args).toEqual(
      expect.arrayContaining([
        repoRun.cwd,
        '--concurrency',
        '2',
        '--no-upload',
      ]),
    );

    const fromInputs = runScript({
      inputs: {
        'devtune-api-key': 'dtk_live_input',
        'devtune-project-id': 'input-project',
      },
      env: JOB_ENV,
    });
    expect(fromInputs.devtune).toEqual({
      key: 'dtk_live_input',
      project: 'input-project',
      base: 'unset',
    });
    expect(fromInputs.args.join(' ')).not.toMatch(/dtk_live|input-project/);
    expect(
      runScript({
        inputs: { 'devtune-api-key': 'dtk_live_input' },
        env: JOB_ENV,
      }).devtune,
    ).toEqual({ key: 'dtk_live_input', project: 'unset', base: 'unset' });
    expect(
      runScript({
        inputs: { 'devtune-api-base-url': 'https://ignored.example/api/v2' },
        env: JOB_ENV,
      }).devtune,
    ).toEqual({
      key: 'dtk_live_job',
      project: 'job-project',
      base: 'https://elsewhere.example/api/v2',
    });

    const byPath = runScript({
      inputs: { job: 'agentpicks/error-tracking.yaml', repo: '.' },
    });
    expect(byPath.args.slice(2, 4)).toEqual([
      'run',
      join(byPath.cwd, 'agentpicks/error-tracking.yaml'),
    ]);
    expect(
      runScript({ inputs: { job: 'add-feature-flags' } }).args.slice(2, 4),
    ).toEqual(['run', 'add-feature-flags']);
    const both = runScript({
      inputs: { job: 'error-tracking' },
      files: [
        'agentpicks/error-tracking.yaml',
        'agentpicks/error-tracking.yml',
      ],
    });
    expect(both.args[3]).toBe(join(both.cwd, 'agentpicks/error-tracking.yaml'));
    const sym = runScript({
      inputs: { job: 'error-tracking' },
      links: { 'agentpicks/error-tracking.yaml': 'setups/error-tracking.yaml' },
    });
    expect(sym.args[3]).toBe(join(sym.cwd, 'agentpicks/error-tracking.yaml'));
    expect(
      runScript({
        inputs: { job: 'error-tracking', 'job-source': 'devtune' },
        files: ['agentpicks/error-tracking.yaml'],
      }).args.slice(2, 4),
    ).toEqual(['run', 'error-tracking']);

    for (const [opts, msg] of [
      [
        { inputs: { 'devtune-project-id': 'input-project' }, env: JOB_ENV },
        'devtune-api-key is empty',
      ],
      [{ path: [binDir({ npx: NPX, node: 'echo 18.20.4' })] }, '18.20.4'],
      [{ path: [binDir({ npx: NPX })] }, 'which has none'],
      [
        { inputs: { job: 'error-tracking', 'job-source': 'local' } },
        'auto or devtune',
      ],
      [
        { inputs: { job: 'error-tracking', from: 'error-tracking' } },
        'not both',
      ],
      [{ inputs: { from: '' } }, 'Set job'],
    ] as [Parameters<typeof runScript>[0], string][]) {
      const r = runScript(opts);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(msg);
      expect(r.args).toEqual([]);
    }
  });
});

describe("the action's install-agent input", () => {
  it.each([
    ['1.19.6', 'opencode-ai', '1.19.6'],
    ['2.5.1', '@opencode/cli', '2.5.1'],
    ['latest', '@opencode/cli', '2.5.1'],
  ] as const)(
    'installs OpenCode %s from the package agent-install resolves',
    async (version, pkg, resolved) => {
      const install = await agentInstallAt(
        'opencode',
        version,
        fakeHost({}),
        async () => Response.json({ version: resolved }),
      );
      const run = runScript({
        inputs: {
          agent: 'opencode',
          'install-agent': 'true',
          'agent-version': version,
        },
        path: runnerPath({
          npx: installNpx(JSON.stringify(install)),
          npm: printsArgsAndSecrets('npm'),
        }),
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).toContain(
        `agent-install opencode --version ${version}\n`,
      );
      expect(run.stdout).toContain(`npm=${pkg}@${resolved}\n`);
    },
  );

  it.each(Object.keys(AGENT_NPM_PACKAGES) as VersionedAgent[])(
    'installs npm agent %s at locked version without exposing secrets',
    async (kind) => {
      const agent = kind.replace('_', '-');
      const run = runScript({
        inputs: {
          agent,
          'install-agent': 'true',
          'devtune-api-key': 'dtk_live_input',
        },
        env: SECRETS,
        path: runnerPath({
          npx: installNpx(await cliInstall(agent)),
          npm: printsArgsAndSecrets('npm'),
        }),
      });
      expect(run.status, run.stderr).toBe(0);
      const bin = join(run.runnerTemp, 'agentpicks-agent', 'bin');
      expect(run.stdout).toContain(
        `npm=${AGENT_NPM_PACKAGES[kind].package}@${lockedNpmVersion(kind)}`,
      );
      expect(run.stdout).toContain('npm-sees-DEVTUNE_API_KEY=unset');
      expect(run.stdout).toContain('npm-sees-ANTHROPIC_API_KEY=unset');
      expect(run.stdout).toContain('npm-sees-GITHUB_TOKEN=unset');
      expect(run.githubPath).toBe(`${bin}\n`);
    },
  );

  it('installs verified binary/tarball downloads, supports --job agent lists, and refuses bad checksums/inputs', async () => {
    for (const [agent, command, extract] of [
      ['antigravity', 'agy', 'antigravity'],
      ['muse-code', 'muse', undefined],
    ] as const) {
      const source = tempDir();
      const binary = join(source, extract ?? 'muse-download');
      writeFileSync(binary, '#!/bin/sh\necho agent\n');
      const download = extract ? join(source, 'agent.tar.gz') : binary;
      if (extract)
        expect(
          spawnSync('tar', ['-czf', download, '-C', source, extract]).status,
        ).toBe(0);
      const install = JSON.stringify({
        agent,
        command,
        version: '1.0.0',
        url: 'https://example.com/agent',
        sha256: sha256Of(download),
        ...(extract && { extract }),
      });
      const run = runScript({
        inputs: { agent, 'install-agent': 'true' },
        env: SECRETS,
        path: runnerPath({
          npx: installNpx(install),
          curl: printsArgsAndSecrets(
            'curl',
            `while [ $# -gt 0 ]; do [ "$1" = -o ] && cp '${download}' "$2"; shift; done`,
          ),
        }),
      });
      expect(run.status, run.stderr).toBe(0);
      const bin = join(run.runnerTemp, 'agentpicks-agent', 'bin');
      expect(spawnSync(join(bin, command)).stdout.toString()).toBe('agent\n');
      expect(run.stdout).toContain('curl-sees-ANTHROPIC_API_KEY=unset');
      expect(run.stdout).toContain('curl-sees-GITHUB_TOKEN=unset');
      expect(existsSync(join(bin, '..', 'download'))).toBe(false);
    }

    expect(
      runScript({
        inputs: { agent: 'claude-code' },
        path: runnerPath({
          npx: installNpx('{}'),
          npm: printsArgsAndSecrets('npm'),
        }),
      }).stdout,
    ).not.toContain('npm=');

    const setupInstalls = async (text: string) => {
      const f = join(tempDir(), 'setup.yaml');
      writeFileSync(f, text);
      return cliInstall('--job', f);
    };
    const twoText =
      'from: error-tracking\nstacks: [nextjs]\nagents: [claude-code, codex]\n';
    const twoRun = runScript({
      inputs: { job: 'error-tracking', 'install-agent': 'true' },
      contents: { 'agentpicks/error-tracking.yaml': twoText },
      env: SECRETS,
      path: runnerPath({
        npx: installNpx(await setupInstalls(twoText)),
        npm: printsArgsAndSecrets('npm'),
      }),
    });
    expect(twoRun.status).toBe(0);
    expect(
      twoRun.stdout
        .split('\n')
        .filter((l) => l.startsWith('npm=') && l.includes('@'))
        .map((l) => l.slice(4)),
    ).toEqual([
      `${AGENT_NPM_PACKAGES.claude_code.package}@${lockedNpmVersion('claude_code')}`,
      `${AGENT_NPM_PACKAGES.codex.package}@${lockedNpmVersion('codex')}`,
    ]);

    const emptyText = 'from: error-tracking\nstacks: [nextjs]\n';
    expect(
      runScript({
        inputs: { job: 'error-tracking', 'install-agent': 'true' },
        contents: { 'agentpicks/error-tracking.yaml': emptyText },
        path: runnerPath({
          npx: installNpx(await setupInstalls(emptyText)),
          npm: printsArgsAndSecrets('npm'),
        }),
      }).status,
    ).toBe(1);
    const badHash = runScript({
      inputs: { agent: 'antigravity', 'install-agent': 'true' },
      path: runnerPath({
        npx: installNpx(await cliInstall('antigravity')),
        curl: `while [ $# -gt 0 ]; do [ "$1" = -o ] && echo tampered > "$2"; shift; done`,
      }),
    });
    expect(badHash.status).toBe(1);
    expect(badHash.stderr).toContain(ANTIGRAVITY_LOCK.url);

    // agent-version, latest unless set, reaches agent-install; a download that isn't the size it printed is refused.
    const npmPath = (install: string) =>
      runnerPath({
        npx: installNpx(install),
        npm: printsArgsAndSecrets('npm'),
      });
    const claude = await cliInstall('claude-code');
    expect(
      runScript({
        inputs: { agent: 'claude-code', 'install-agent': 'true' },
        path: npmPath(claude),
      }).stderr,
    ).toMatch(
      /agent-install-args=--yes @devtune\/agentpicks@\S+ agent-install claude-code --version latest\n/,
    );
    expect(
      runScript({
        inputs: {
          agent: 'claude-code',
          'install-agent': 'true',
          'agent-version': '2.1.300',
        },
        path: npmPath(claude),
      }).stderr,
    ).toMatch(/agent-install claude-code --version 2\.1\.300\n/);
    expect(
      runScript({
        inputs: { job: 'error-tracking', 'install-agent': 'true' },
        contents: { 'agentpicks/error-tracking.yaml': twoText },
        path: npmPath('[]'),
      }).stderr,
    ).toMatch(/agent-install --job \S+error-tracking\.yaml --version latest\n/);
    const wrongSize = runScript({
      inputs: { agent: 'antigravity', 'install-agent': 'true' },
      path: runnerPath({
        npx: installNpx(
          JSON.stringify({
            ...JSON.parse(await cliInstall('antigravity')),
            version: '9.3.0',
            size: 7,
          }),
        ),
        curl: `while [ $# -gt 0 ]; do [ "$1" = -o ] && echo tampered > "$2"; shift; done`,
      }),
    });
    expect(wrongSize.status).toBe(1);
    expect(wrongSize.stderr).toContain('The antigravity 9.3.0 download from');
    expect(wrongSize.stderr).toContain(
      "isn't the 7 bytes agentpicks agent-install printed, so it wasn't installed.",
    );

    for (const inputs of [
      { 'install-agent': 'true' },
      { 'install-agent': 'true', job: 'error-tracking' },
      { agent: 'codex', 'install-agent': 'yes' },
    ] as Record<string, string>[])
      expect(runScript({ inputs }).status).toBe(1);
    expect(
      runScript({
        inputs: { agent: 'cursor', 'install-agent': 'true' },
        path: runnerPath({
          npx: installNpx('', "agentpicks can't install cursor."),
          npm: printsArgsAndSecrets('npm'),
        }),
      }).status,
    ).toBe(1);
  });
});
