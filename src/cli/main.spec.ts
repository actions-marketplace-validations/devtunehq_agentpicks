/**
 * ABOUTME: Drives the `agentpicks` command end to end against a fake machine and a fake sandbox:
 * completed/failed runs, bundle redaction, --repo packing, upload, login, OAuth renewal, cleanup,
 * schema/help/version, and sandbox cancellation.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import packageJson from '../../package.json';
import { bundleManifestSchema } from '../bundle/schema';
import { CATEGORY_EARLY_STOP } from '../catalogue/early-stop.generated';
import { parsePackedEntries } from '../locks/locked-files';
import { WRITTEN_SECRETS_LIMIT } from '../run/artifact-redaction';
import { MUSE_CODE_LOCK } from '../run/muse-code-lock';
import type { SandboxPlatform } from '../sandbox/platform';
import type { Sandbox } from '../sandbox/provider';
import {
  completed,
  created,
  refused,
  SETUPS,
  setupList,
  stubFetch,
  TARGET,
  UPLOADS,
} from './fake-devtune';
import { FAKE_HOME, fakeHost } from './fake-host';
import {
  CONNECTION,
  connection as signedInConnection,
  consentBrowser,
  issued,
  savedSession,
  signInReplies,
  TOKEN,
} from './fake-oauth';
import { COMMAND_HELP, commandHelp, intro, RUNNER } from './help';
import type { HostIo } from './host';
import { main, type CliContext } from './main';
import { cancelSandboxes, trackSandboxes } from './run-command';
import { SETUP_SCHEMA_URL } from './setup-write';
import {
  ciCopySetup,
  CLAUDE_CMD,
  createCliContext,
  DEVTUNE_ENV,
  fakeSandboxProvider,
  type FakeRunOptions,
  TEST_DIGEST,
  TEST_KEY,
  tempDirFixture,
} from './test-utils/cli-harness';

const LOGO = '<the DevTune mark>';
const RUN_ID = '0f9d5a8e-5d1c-4b8e-9a43-3c1f0e6b7a21';
const ARTIFACTS = {
  'meta.json': '{"exitCode":0,"wallSec":12.5}',
  'transcript.jsonl': `{"type":"result","note":"used ${TEST_KEY}"}\n`,
  'diff.patch': '+Sentry.init()\n',
  'earlystop.json':
    '{"reason":"pick","triggerSec":40,"graceSec":60,"killed":true,"agentFound":true}',
};
const ciCopyReplies = () => ({
  [`GET ${SETUPS}`]: [setupList([ciCopySetup()]), setupList([ciCopySetup()])],
});
const temp = tempDirFixture('agentpicks-cli-');
const ctxFor = (
  io: HostIo,
  provider = fakeSandboxProvider({ artifacts: ARTIFACTS }).provider,
  platform: SandboxPlatform = 'linux/amd64',
) =>
  createCliContext({
    io,
    cwd: temp.dir(),
    provider,
    platform,
    stdinIsTerminal: true,
  });
const playsLogo = <T extends CliContext & { lines: string[] }>(ctx: T): T => ({
  ...ctx,
  logo: async () => void ctx.lines.push(LOGO),
});
const claudeHost = (
  env: Record<string, string> = {},
  files: Record<string, string> = {},
) =>
  fakeHost({
    commands: CLAUDE_CMD,
    env: { ANTHROPIC_API_KEY: TEST_KEY, ...env },
    files,
  });
const onlyRunId = (dir = 'agentpicks-runs') =>
  readdirSync(temp.path(dir)).filter((n) => !n.startsWith('.'))[0]!;
const readManifest = (dir = 'agentpicks-runs', runId = onlyRunId(dir)) =>
  JSON.parse(readFileSync(temp.path(dir, runId, 'manifest.json'), 'utf8'));

describe('agentpicks run', () => {
  it('runs Claude Code and Muse Code, writes redacted self-describing bundles, and orders sign-in file after setup', async () => {
    const io = claudeHost(
      {},
      {
        [`${FAKE_HOME}/.claude/settings.json`]: JSON.stringify({
          model: 'opus',
        }),
      },
    );
    const fake = fakeSandboxProvider({ artifacts: ARTIFACTS });
    const ctx = ctxFor(io, fake.provider);
    expect(
      await main(
        ['run', '--no-upload', '--from', 'error-tracking', '--stack', 'nextjs'],
        ctx,
      ),
    ).toBe(0);
    expect(ctx.errors).toEqual([]);

    const runId = onlyRunId();
    const written = readManifest();
    expect(written.earlyStop).toEqual(CATEGORY_EARLY_STOP['error-tracking']);
    const manifest = bundleManifestSchema.parse(written);
    expect(manifest).not.toHaveProperty('earlyStop');
    expect(manifest).toMatchObject({
      bundleVersion: 1,
      runId,
      runner: RUNNER,
      agent: { kind: 'claude_code', version: '2.1.322', model: 'opus' },
      host: { os: 'linux', arch: 'x64' },
      sandbox: { provider: 'docker', imageDigest: TEST_DIGEST, egressIp: null },
      stack: {
        slug: 'nextjs',
        starter: 'nextjs',
        lockDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      request: { category: 'error-tracking', intent: 'add' },
    });
    expect(
      readFileSync(
        temp.path('agentpicks-runs', runId, 'artifacts/transcript.jsonl'),
        'utf8',
      ),
    ).not.toContain(TEST_KEY);
    expect(
      JSON.parse(
        readFileSync(
          temp.path('agentpicks-runs', runId, 'redactions.json'),
          'utf8',
        ),
      ),
    ).toEqual({
      bundleVersion: 1,
      total: 1,
      byArtifact: { 'transcript.jsonl': 1 },
    });
    const agentExec = fake.execs.find((e) =>
      e.command.includes('run-agent.sh'),
    )!;
    expect(agentExec.command).toBe(
      "bash /opt/agent-picks/run-agent.sh claude 'opus' /opt/agent-picks/prompt.txt 900",
    );
    expect(agentExec.options?.env).toEqual({
      ANTHROPIC_API_KEY: TEST_KEY,
      EARLY_STOP_GRACE: '60',
      MAX_TURNS: '100',
    });
    expect(
      fake.execs.find((e) => e.command.includes('setup.sh'))?.options?.env,
    ).toBeUndefined();
    expect(fake.destroyed()).toBe(1);

    // Muse Code at its pin records the pin, with no vendor lookup.
    const museFake = fakeSandboxProvider({
      artifacts: {
        'meta.json': '{"exitCode":0,"wallSec":12.5}',
        'transcript.jsonl': `${JSON.stringify({ payload_type: 'run.terminal.completed', payload: { terminal: 'completed', text: 'Done.' } })}\n`,
      },
    });
    expect(
      await main(
        [
          'run',
          '--no-upload',
          '--from',
          'error-tracking',
          '--stack',
          'nextjs',
          '--out',
          'muse-out',
        ],
        ctxFor(
          fakeHost({
            commands: {
              muse: `Muse Code ${MUSE_CODE_LOCK.version.split('-')[0]} (${MUSE_CODE_LOCK.version})`,
            },
            env: { META_API_KEY: 'meta-key-0000000000' },
          }),
          museFake.provider,
        ),
      ),
    ).toBe(0);
    expect(bundleManifestSchema.parse(readManifest('muse-out')).agent).toEqual({
      kind: 'muse_code',
      version: MUSE_CODE_LOCK.version,
      model: 'default',
    });

    // Sign-in file written only after setup, before run-agent.sh.
    const credFake = fakeSandboxProvider({ artifacts: ARTIFACTS });
    expect(
      await main(
        [
          'run',
          '--no-upload',
          '--from',
          'ci',
          '--stack',
          'nextjs',
          '--out',
          'b',
        ],
        ctxFor(
          fakeHost({
            commands: CLAUDE_CMD,
            files: {
              [`${FAKE_HOME}/.claude/.credentials.json`]: JSON.stringify({
                claudeAiOauth: {
                  accessToken: 'sk-ant-oat01-0000000000',
                  refreshToken: 'r',
                },
              }),
            },
          }),
          credFake.provider,
        ),
      ),
    ).toBe(0);
    const at = (m: string) =>
      credFake.execs.findIndex((e) => e.command.includes(m));
    expect(at('setup.sh')).toBeLessThan(at('chmod 600'));
    expect(at('chmod 600')).toBeLessThan(at('run-agent.sh'));
    expect(credFake.writes.at(-1)).toBe('/root/.claude/.credentials.json');
  });

  it('skips egress lookup offline, caches agent image per platform, and handles failures/redaction/exit codes', async () => {
    for (const [env, flags] of [
      [{ DEVTUNE_API_BASE_URL: 'not-a-url' }, ['--no-upload']],
      [{}, []],
      [DEVTUNE_ENV, ['--no-upload']],
    ] as const) {
      const fake = fakeSandboxProvider({ artifacts: ARTIFACTS });
      expect(
        await main(
          ['run', '--from', 'ci', '--stack', 'nextjs', ...flags],
          ctxFor(claudeHost(env), fake.provider),
        ),
      ).toBe(0);
      expect(fake.execs.filter((e) => e.command.includes('egress-ip'))).toEqual(
        [],
      );
    }

    // Image caching for amd64 & arm64
    for (const platform of ['linux/amd64', 'linux/arm64'] as const) {
      const fake = fakeSandboxProvider({ artifacts: ARTIFACTS });
      const ctx = ctxFor(claudeHost(), fake.provider, platform);
      const argv = ['run', '--no-upload', '--from', 'ci', '--stack', 'nextjs'];
      expect(await main(argv, ctx)).toBe(0);
      expect(await main(argv, ctx)).toBe(0);
      expect(
        ctx.dockerCalls.filter((c) => c.startsWith('build ')),
      ).toHaveLength(1);
      expect(fake.written.get('/opt/agent-picks/setup.sh')).not.toContain(
        'downloads.mitmproxy.org',
      );
    }

    // Masks written secrets & strips terminal controls on rejected runs
    const secret = 'abcdefghijklmnopqrstuvwxyzABCDEF';
    const secCtx = ctxFor(
      claudeHost(),
      fakeSandboxProvider({
        agentRejects: `docker exec failed: AUTH_SECRET=${secret} was printed`,
        artifacts: {
          'transcript.jsonl': JSON.stringify({
            type: 'tool_use',
            input: { content: `AUTH_SECRET=${secret}\n` },
          }),
        },
      }).provider,
    );
    expect(
      await main(
        ['run', '--no-upload', '--from', 'ci', '--stack', 'nextjs'],
        secCtx,
      ),
    ).toBe(1);
    expect(secCtx.lines.join('\n')).toContain('AUTH_SECRET=[redacted]');
    expect(secCtx.lines.join('\n')).not.toContain(secret);

    const ctrlCtx = ctxFor(
      claudeHost(),
      fakeSandboxProvider({
        agentRejects: 'exit\u001b]52;c;aGk=\u0007 \u009b2Jdone\r',
      }).provider,
    );
    expect(
      await main(
        ['run', '--no-upload', '--from', 'ci', '--stack', 'nextjs'],
        ctrlCtx,
      ),
    ).toBe(1);
    expect(ctrlCtx.lines.join('\n')).toContain('exit]52;c;aGk= 2Jdone');

    // Setup failure & excessive secrets leave no bundle; exit 1/124 fail; 0 and early-stop 143 succeed
    const setupFail = fakeSandboxProvider({ setupExit: 1 });
    expect(
      await main(
        [
          'run',
          '--no-upload',
          '--from',
          'ci',
          '--stack',
          'nextjs',
          '--runs',
          '2',
          '--out',
          'empty-out',
        ],
        ctxFor(claudeHost(), setupFail.provider),
      ),
    ).toBe(1);
    expect(existsSync(temp.path('empty-out'))).toBe(false);
    expect(setupFail.destroyed()).toBe(2);

    const count = WRITTEN_SECRETS_LIMIT + 1;
    const tooMany = fakeSandboxProvider({
      artifacts: {
        ...ARTIFACTS,
        'diff.patch': `+++ b/.env\n${Array.from({ length: count }, (_, i) => `+API_KEY_${i}=${i.toString(36).padStart(4, '0')}x8XvN2pLr7Tk4WbY9mZc\n`).join('')}`,
      },
    });
    const secLimitCtx = ctxFor(claudeHost(), tooMany.provider);
    expect(
      await main(
        [
          'run',
          '--no-upload',
          '--from',
          'ci',
          '--stack',
          'nextjs',
          '--runs',
          '2',
        ],
        secLimitCtx,
      ),
    ).toBe(1);
    expect(secLimitCtx.errors[0]).toContain(`${count} secrets`);
    expect(tooMany.destroyed()).toBe(1);

    const exited = (exitCode: number, killed: boolean) =>
      fakeSandboxProvider({
        artifacts: {
          ...ARTIFACTS,
          'meta.json': JSON.stringify({ exitCode, wallSec: 12.5 }),
          'earlystop.json': JSON.stringify({
            reason: killed ? 'pick' : 'none',
            triggerSec: 40,
            graceSec: 60,
            killed,
            agentFound: true,
          }),
        },
      });
    for (const code of [1, 124])
      expect(
        await main(
          ['run', '--no-upload', '--from', 'ci', '--stack', 'nextjs'],
          ctxFor(claudeHost(), exited(code, false).provider),
        ),
      ).toBe(1);
    for (const [code, killed, out] of [
      [0, false, 'ok-0'],
      [143, true, 'ok-143'],
    ] as const) {
      expect(
        await main(
          [
            'run',
            '--no-upload',
            '--from',
            'ci',
            '--stack',
            'nextjs',
            '--out',
            out,
          ],
          ctxFor(claudeHost(), exited(code, killed).provider),
        ),
      ).toBe(0);
      expect(
        readdirSync(temp.path(out)).filter((n) => !n.startsWith('.')),
      ).toHaveLength(1);
    }
  });

  it('prints redacted failure details (stderr, transcript error, unicode-escaped secret, last event)', async () => {
    const runOnce = async (artifacts: Record<string, string>) => {
      const ctx = ctxFor(
        claudeHost(),
        fakeSandboxProvider({
          artifacts: {
            ...ARTIFACTS,
            ...artifacts,
            'meta.json': '{"exitCode":1,"wallSec":12.5}',
            'earlystop.json':
              '{"reason":"none","triggerSec":0,"graceSec":0,"killed":false}',
          },
        }).provider,
      );
      await main(
        ['run', '--no-upload', '--from', 'ci', '--stack', 'nextjs'],
        ctx,
      );
      const at = ctx.lines.findIndex((l) => l.startsWith('  Failed at agent'));
      return ctx.lines.slice(at + 1, ctx.lines.indexOf('  No bundle written.'));
    };
    const esc = Array.from(
      TEST_KEY,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ).join('');
    const [head, tail] = [TEST_KEY.slice(0, 12), TEST_KEY.slice(12)];
    expect(
      await runOnce({
        'agent.err': `one\ntwo\n\nthree\nfour\nfive\nsix ${'x'.repeat(400)}`,
      }),
    ).toEqual([
      "  The agent's last error output:",
      '    two',
      '    three',
      '    four',
      '    five',
      `    six ${'x'.repeat(296)}…`,
    ]);
    expect(
      await runOnce({
        'agent.err': '\n',
        'transcript.jsonl': `{"type":"result","is_error":true,"result":"API Error: 529 ${TEST_KEY}"}\n`,
      }),
    ).toEqual(["  The agent's last error:", '    API Error: 529 [redacted]']);
    expect(
      await runOnce({
        'transcript.jsonl': `{"type":"result","is_error":true,"result":"rejected ${esc}"}\n`,
      }),
    ).toEqual(["  The agent's last error:", '    rejected [redacted]']);
    expect(
      await runOnce({
        'transcript.jsonl': `{"type":"result","is_error":true,"result":"rejected ${head}\\u0001${tail}"}\n`,
      }),
    ).toEqual(["  The agent's last error:", '    rejected [redacted]']);
    expect(
      await runOnce({ 'agent.err': `denied ${head}\x01${tail}\n` }),
    ).toEqual(["  The agent's last error output:", '    denied [redacted]']);
    expect(
      await runOnce({
        'transcript.jsonl':
          '{"type":"turn.failed","error":{"message":"stream disconnected"}}\n',
      }),
    ).toEqual(["  The agent's last error:", '    stream disconnected']);
    expect(
      await runOnce({
        'transcript.jsonl':
          '{"type":"result","is_error":false,"result":"done"}\n',
      }),
    ).toEqual([
      "  The agent's last transcript event:",
      '    {"type":"result","is_error":false,"result":"done"}',
    ]);
  });

  it.each([
    [
      'unknown category',
      ['--from', 'logging', '--stack', 'nextjs'],
      claudeHost(),
      /^There is no common job logging\. Choose one of: authentication, .*error-tracking/,
    ],
    [
      'unknown stack',
      ['--from', 'ci', '--stack', 'django'],
      claudeHost(),
      /^There is no stack django for ci\./,
    ],
    [
      'Cursor',
      ['--from', 'ci', '--stack', 'nextjs', '--agent', 'cursor'],
      fakeHost({ commands: { 'cursor-agent': '1.0.0' } }),
      /^Cursor can't be run:/,
    ],
    [
      'Keychain-only sign-in',
      ['--from', 'ci', '--stack', 'nextjs'],
      fakeHost({ commands: CLAUDE_CMD, platform: 'darwin' }),
      /Keychain/,
    ],
  ])('refuses %s before Docker is touched', async (_, argv, io, msg) => {
    const fake = fakeSandboxProvider();
    const ctx = ctxFor(io, fake.provider);
    expect(await main(['run', '--no-upload', ...argv], ctx)).toBe(1);
    expect(ctx.errors).toEqual([expect.stringMatching(msg)]);
    expect(ctx.dockerCalls).toEqual([]);
    expect(fake.execs).toEqual([]);
  });

  it('names the flag that replaced each flag 0.16.0 renamed, in one line', async () => {
    for (const [argv, error] of [
      [
        ['run', '--category', 'error-tracking'],
        '--category was renamed to --from in 0.16.0. Use --from error-tracking.',
      ],
      [
        ['run', '--stack', 'nextjs', '--category=ci'],
        '--category was renamed to --from in 0.16.0. Use --from ci.',
      ],
      [
        ['run', '--category'],
        '--category was renamed to --from in 0.16.0. Use --from <common job>.',
      ],
      [
        ['init', '--yes', '--category', 'ci'],
        '--category was renamed to --from in 0.16.0. Use --from ci.',
      ],
      [
        ['push', 'error-tracking', '--setup', 'a1b2'],
        '--setup was renamed to --job in 0.16.0. Use --job a1b2.',
      ],
      [
        ['agent-install', '--setup', 'foo.yaml'],
        '--setup was renamed to --job in 0.16.0. Use --job foo.yaml.',
      ],
      [
        ['agent-install', '--setup=agentpicks/error-tracking.yaml'],
        '--setup was renamed to --job in 0.16.0. Use --job agentpicks/error-tracking.yaml.',
      ],
      [
        ['agent-install', '--setup'],
        '--setup was renamed to --job in 0.16.0. Use --job <file>.',
      ],
    ] as const) {
      const ctx = ctxFor(claudeHost(), fakeSandboxProvider().provider);
      expect(await main([...argv], ctx)).toBe(1);
      expect(ctx.errors).toEqual([error]);
      expect(ctx.dockerCalls).toEqual([]);
    }
  });

  it('refuses Rails on arm64 and missing Docker before starting containers', async () => {
    const fake = fakeSandboxProvider();
    const armCtx = ctxFor(claudeHost(), fake.provider, 'linux/arm64');
    expect(
      await main(
        ['run', '--no-upload', '--from', 'error-tracking', '--stack', 'rails'],
        armCtx,
      ),
    ).toBe(1);
    expect(armCtx.errors[0]).toContain("Rails isn't available on arm64");
    expect(armCtx.labels).toEqual([]);

    const noDockerCtx = ctxFor(claudeHost(), fake.provider);
    delete noDockerCtx.docker;
    const saved = process.env.PATH;
    process.env.PATH = temp.path('no-docker-here');
    try {
      expect(
        await main(
          ['run', '--no-upload', '--from', 'ci', '--stack', 'nextjs'],
          noDockerCtx,
        ),
      ).toBe(1);
    } finally {
      process.env.PATH = saved;
    }
    expect(noDockerCtx.errors[0]).toContain('requires Docker');
  });
});

describe('agentpicks run --repo', () => {
  const GH_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
  let repo: string;
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      },
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };

  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    repo = temp.path('app');
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    temp.write('app/package.json', '{"name":"app","private":true}\n');
    temp.write('app/package-lock.json', '{"lockfileVersion":3}\n');
    temp.write('app/src/index.js', 'console.log("hi")\n');
    git('add', '-A');
    git('commit', '-qm', 'first');
    git(
      'remote',
      'add',
      'origin',
      `https://dev:${GH_TOKEN}@github.com/acme/app.git`,
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it('packs committed tree (HEAD and --ref), strips remote token, and refuses bad refs/repos/no-remote uploads', async () => {
    const first = git('rev-parse', 'HEAD');
    temp.write('app/src/index.js', 'uncommitted\n');
    temp.write('app/notes.md', 'draft\n');
    const fake = fakeSandboxProvider({ artifacts: ARTIFACTS });
    expect(
      await main(
        ['run', '--no-upload', '--from', 'error-tracking', '--repo', 'app'],
        ctxFor(claudeHost(), fake.provider),
      ),
    ).toBe(0);

    const manifestText = readFileSync(
      temp.path('agentpicks-runs', onlyRunId(), 'manifest.json'),
      'utf8',
    );
    expect(manifestText).not.toContain(GH_TOKEN);
    const manifest = bundleManifestSchema.parse(JSON.parse(manifestText));
    expect(manifest.repository).toEqual({
      remoteUrl: 'https://github.com/acme/app.git',
      commit: first,
    });
    expect(manifest.stack).toBeUndefined();
    const entries = parsePackedEntries(
      fake.written.get('/opt/agent-picks/repository.tsv')!,
    );
    expect(entries.map((e) => e.path).sort()).toEqual([
      'package-lock.json',
      'package.json',
      'src/index.js',
    ]);
    const idxEntry = entries.find((e) => e.path === 'src/index.js');
    expect(idxEntry && 'text' in idxEntry ? idxEntry.text : null).toBe(
      'console.log("hi")\n',
    );

    // --ref checks out earlier commit despite newer commit & dirty working tree
    temp.write('app/src/index.js', 'second\n');
    git('commit', '-qam', 'second');
    temp.write('app/src/index.js', 'dirty\n');
    const refFake = fakeSandboxProvider({ artifacts: ARTIFACTS });
    expect(
      await main(
        [
          'run',
          '--no-upload',
          '--from',
          'ci',
          '--repo',
          repo,
          '--ref',
          first.slice(0, 8),
          '--out',
          'ref-out',
        ],
        ctxFor(claudeHost(), refFake.provider),
      ),
    ).toBe(0);
    expect(readManifest('ref-out').repository.commit).toBe(first);

    // Bad ref, non-repo path, unsupported package manager, and no-remote upload refuse before Docker
    mkdirSync(temp.path('plain'));
    for (const [argv, msg] of [
      [['--repo', 'app', '--ref', 'deadbeef'], /^There is no commit deadbeef/],
      [['--repo', 'plain'], /is not in a git repository/],
    ] as const) {
      const c = ctxFor(claudeHost(), fakeSandboxProvider().provider);
      expect(
        await main(['run', '--no-upload', '--from', 'ci', ...argv], c),
      ).toBe(1);
      expect(c.errors[0]).toMatch(msg);
      expect(c.dockerCalls).toEqual([]);
    }

    git('remote', 'remove', 'origin');
    const calls = stubFetch(ciCopyReplies());
    const noRemote = ctxFor(claudeHost(DEVTUNE_ENV), fake.provider);
    expect(await main(['run', 'ci', '--repo', 'app'], noRemote)).toBe(1);
    expect(noRemote.dockerCalls).toEqual([]);
    const before = calls.length;
    expect(
      await main(
        ['run', '--no-upload', '--from', 'ci', '--repo', 'app'],
        ctxFor(claudeHost(DEVTUNE_ENV), fake.provider),
      ),
    ).toBe(0);
    expect(calls).toHaveLength(before);

    temp.write('app/bun.lock', '{}\n');
    git('add', '-A');
    git('commit', '-qm', 'bun');
    const bunCtx = ctxFor(claudeHost(), fakeSandboxProvider().provider);
    expect(
      await main(
        ['run', '--no-upload', '--from', 'ci', '--repo', 'app'],
        bunCtx,
      ),
    ).toBe(1);
    expect(bunCtx.errors[0]).toMatch(/^This repository uses Bun/);
  });
});

describe('uploading, login, OAuth renewal, cleanup, help, and cancellation', () => {
  const BUNDLE_NAMES = Object.keys(ARTIFACTS);
  const credPath = () => temp.path('config', 'agentpicks', 'credentials.json');
  const savedLogin = (env: Record<string, string> = {}) =>
    claudeHost(
      { DEVTUNE_API_BASE_URL: TARGET.baseUrl, ...env },
      {
        [`${FAKE_HOME}/.config/agentpicks/credentials.json`]: JSON.stringify({
          projectId: TARGET.projectId,
          apiKey: TARGET.apiKey,
        }),
      },
    );
  const loginHost = (env: Record<string, string> = {}) =>
    fakeHost({
      env: {
        XDG_CONFIG_HOME: temp.path('config'),
        DEVTUNE_API_BASE_URL: TARGET.baseUrl,
        ...env,
      },
    });
  const signedInOAuth = (expiresAt: number) => {
    mkdirSync(temp.path('config', 'agentpicks'), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(credPath(), JSON.stringify(savedSession(expiresAt)), {
      mode: 0o600,
    });
    const io = claudeHost({
      XDG_CONFIG_HOME: temp.path('config'),
      DEVTUNE_API_BASE_URL: TARGET.baseUrl,
    });
    return {
      ...io,
      readFile: (f: string) =>
        existsSync(f) ? readFileSync(f, 'utf8') : io.readFile(f),
    };
  };
  const uploadReplies = () => ({
    ...ciCopyReplies(),
    [`GET ${CONNECTION}`]: [signedInConnection()],
    [`POST ${UPLOADS}`]: [
      created(RUN_ID, BUNDLE_NAMES, {
        'diff.patch': 'https://storage.test/diff',
      }),
    ],
    [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
  });

  it('uploads runs (including egress fallback, --json, env guards, 403 stop, and saved bundle upload)', async () => {
    for (const failure of [
      { egressRejects: true },
      { egressExit: 22 },
    ] as FakeRunOptions[]) {
      const fetched = stubFetch({
        ...ciCopyReplies(),
        [`POST ${UPLOADS}`]: [created(RUN_ID, BUNDLE_NAMES, {})],
        [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
      });
      expect(
        await main(
          ['run', 'ci', '--stack', 'nextjs'],
          ctxFor(
            savedLogin(),
            fakeSandboxProvider({ artifacts: ARTIFACTS, ...failure }).provider,
          ),
        ),
      ).toBe(0);
      expect(
        JSON.parse(fetched.find((c) => c.url === UPLOADS)!.body!).sandbox
          .egressIp,
      ).toBeNull();
    }

    const fake = fakeSandboxProvider({ artifacts: ARTIFACTS });
    const fetched = stubFetch({
      ...ciCopyReplies(),
      [`POST ${UPLOADS}`]: [
        created(RUN_ID, BUNDLE_NAMES, {
          'meta.json': 'https://storage.test/meta',
          'transcript.jsonl': 'https://storage.test/transcript',
          'diff.patch': 'https://storage.test/diff',
          'earlystop.json': 'https://storage.test/earlystop',
        }),
      ],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    const upCtx = ctxFor(savedLogin(), fake.provider);
    expect(await main(['run', 'ci', '--stack', 'nextjs'], upCtx)).toBe(0);
    const upCalls = fetched.filter((c) => c.url !== SETUPS);
    expect(JSON.parse(upCalls[0]!.body!).sandbox.egressIp).toBe('203.0.113.7');
    expect(upCalls.map((c) => c.method)).toEqual([
      'POST',
      'PUT',
      'PUT',
      'PUT',
      'PUT',
      'POST',
    ]);
    expect([...upCtx.lines, ...upCtx.errors].join('\n')).not.toContain(
      TARGET.apiKey,
    );

    stubFetch({
      ...ciCopyReplies(),
      [`POST ${UPLOADS}`]: [created(RUN_ID, BUNDLE_NAMES, {})],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    const jsonCtx = ctxFor(savedLogin(), fake.provider);
    expect(
      await main(
        ['run', 'ci', '--stack', 'nextjs', '--json', '--out', 'json-out'],
        jsonCtx,
      ),
    ).toBe(0);
    expect(JSON.parse(jsonCtx.lines.join('\n'))).toMatchObject({
      total: 1,
      written: 1,
      uploaded: 1,
    });

    // AGENTPICKS_REQUIRE_UPLOAD, AGENTPICKS_NO_UPLOAD, and 403 refusal
    temp.write('agentpicks/ci.yaml', 'from: ci\nstacks: [nextjs]\n');
    const reqCtx = ctxFor(
      claudeHost({ AGENTPICKS_REQUIRE_UPLOAD: '1' }),
      fakeSandboxProvider().provider,
    );
    expect(await main(['run', 'ci', '--stack', 'nextjs'], reqCtx)).toBe(1);
    expect(reqCtx.dockerCalls).toEqual([]);

    const noUp = stubFetch({});
    expect(
      await main(
        ['run', 'ci', '--out', 'my runs'],
        ctxFor(
          claudeHost({ ...DEVTUNE_ENV, AGENTPICKS_NO_UPLOAD: '1' }),
          fake.provider,
        ),
      ),
    ).toBe(0);
    expect(noUp).toEqual([]);

    stubFetch({
      ...ciCopyReplies(),
      [`POST ${UPLOADS}`]: [
        refused(403, 'plan_excludes_uploads', 'Plan excludes uploads.'),
      ],
    });
    const refCtx = ctxFor(claudeHost(DEVTUNE_ENV), fake.provider);
    expect(
      await main(
        ['run', 'ci', '--stack', 'nextjs', '--runs', '2', '--out', 'ref-out'],
        refCtx,
      ),
    ).toBe(1);
    expect(refCtx.lines).not.toContain('Run 2 of 2');

    // Saved bundles upload, broken bundle skipped while sibling uploads, signed-out refuses
    expect(
      await main(
        [
          'run',
          '--no-upload',
          '--runs',
          '2',
          '--from',
          'ci',
          '--stack',
          'nextjs',
          '--out',
          'saved-runs',
        ],
        ctxFor(claudeHost(DEVTUNE_ENV), fake.provider),
      ),
    ).toBe(0);
    const [first, second] = readdirSync(temp.path('saved-runs'))
      .filter((n) => !n.startsWith('.'))
      .sort();
    const vCalls = stubFetch({
      [`POST ${UPLOADS}`]: [
        created(first!, BUNDLE_NAMES, {
          'diff.patch': 'https://storage.test/diff',
        }),
      ],
      [`POST ${UPLOADS}/${first}/complete`]: [completed(first!)],
    });
    const vCtx = ctxFor(claudeHost(DEVTUNE_ENV), fake.provider);
    expect(
      await main(['upload', `saved-runs/${first}`, '--verbose'], vCtx),
    ).toBe(0);
    expect(vCalls).toHaveLength(3);
    expect(vCtx.lines.join('\n')).toContain('Redactions: 1');

    writeFileSync(temp.path('saved-runs', first!, 'manifest.json'), '{}');
    const sCalls = stubFetch({
      [`POST ${UPLOADS}`]: [created(second!, BUNDLE_NAMES, {})],
      [`POST ${UPLOADS}/${second}/complete`]: [completed(second!)],
    });
    expect(
      await main(
        ['upload', 'saved-runs'],
        ctxFor(claudeHost(DEVTUNE_ENV), fake.provider),
      ),
    ).toBe(1);
    expect(sCalls).toHaveLength(2);
    expect(
      await main(['upload', 'saved-runs'], ctxFor(fakeHost(), fake.provider)),
    ).toBe(1);
  });

  it('handles API key and browser OAuth login (permissions, scopes, fallbacks, refusals)', async () => {
    const connReply = (scopes: string[]) => ({
      status: 200,
      body: {
        data: {
          project: {
            id: TARGET.projectId,
            name: 'Acme',
            paused: false,
            domains: [],
          },
          credential: { type: 'api_key' },
          scopes,
          features: {},
          checkedAt: '2026-11-11T12:00:00Z',
        },
      },
    });
    stubFetch({
      [`GET ${TARGET.baseUrl}/connection`]: [
        connReply(['agent_picks.run', 'project.read']),
      ],
    });
    const apiCtx = {
      ...playsLogo(ctxFor(loginHost())),
      readSecret: async () => `${TARGET.apiKey}\n`,
    };
    expect(await main(['login', '--api-key'], apiCtx)).toBe(0);
    expect(statSync(credPath()).mode & 0o777).toBe(0o600);
    expect([...apiCtx.lines, ...apiCtx.errors].join('\n')).not.toContain(
      TARGET.apiKey,
    );

    vi.doMock('fs-native-extensions', () => {
      throw new Error('No native build');
    });
    try {
      const noCalls = stubFetch({});
      expect(
        await main(['login', '--api-key', '--project', TARGET.projectId], {
          ...ctxFor(loginHost()),
          readSecret: async () => TARGET.apiKey,
        }),
      ).toBe(0);
      expect(noCalls).toEqual([]);
    } finally {
      vi.doUnmock('fs-native-extensions');
    }

    const badHost = () => loginHost({ XDG_CONFIG_HOME: temp.path('bad-cfg') });
    expect(
      await main(['login', '--api-key', '--project', TARGET.projectId], {
        ...ctxFor(badHost()),
        readSecret: async () => `${TARGET.apiKey}\0`,
      }),
    ).toBe(1);
    stubFetch({
      [`GET ${TARGET.baseUrl}/connection`]: [connReply(['project.read'])],
    });
    expect(
      await main(['login', '--api-key'], {
        ...ctxFor(badHost()),
        readSecret: async () => TARGET.apiKey,
      }),
    ).toBe(1);
    expect(
      existsSync(temp.path('bad-cfg', 'agentpicks', 'credentials.json')),
    ).toBe(false);

    // Browser OAuth, --no-browser, browser error fallback, partial scopes, env warnings, deny, non-UUID, bad flags
    stubFetch(signInReplies());
    const b1 = consentBrowser();
    const oCtx = { ...playsLogo(ctxFor(loginHost())), openBrowser: b1.open };
    expect(await main(['login'], oCtx)).toBe(0);
    await b1.visit;
    expect(JSON.parse(readFileSync(credPath(), 'utf8'))).toMatchObject({
      type: 'oauth',
      projectId: TARGET.projectId,
      refreshToken: 'refresh-one',
    });
    expect([...oCtx.lines, ...oCtx.errors].join('\n')).not.toMatch(
      /access-one|refresh-one|single-use-code/,
    );

    stubFetch(signInReplies());
    const b2 = consentBrowser();
    const opened = vi.fn();
    const nb = ctxFor(loginHost());
    expect(
      await main(['login', '--no-browser'], {
        ...nb,
        openBrowser: opened,
        out: (l) => {
          nb.lines.push(l);
          if (l.startsWith('Open this address'))
            void b2.open(l.split('\n')[1]!);
        },
      }),
    ).toBe(0);
    expect(opened).not.toHaveBeenCalled();

    stubFetch(signInReplies());
    const b3 = consentBrowser();
    const fb = ctxFor(loginHost());
    expect(
      await main(['login'], {
        ...fb,
        openBrowser: async () => {
          throw new Error('xdg-open: not found');
        },
        out: (l) => {
          fb.lines.push(l);
          if (l.startsWith("Couldn't open a browser"))
            void b3.open(fb.lines[0]!.split('\n')[1]!);
        },
      }),
    ).toBe(0);

    stubFetch(signInReplies(['project.read', 'visibility.read']));
    const part = {
      ...ctxFor(loginHost()),
      openBrowser: consentBrowser().open,
    };
    expect(await main(['login'], part)).toBe(0);
    expect(part.lines.join('\n')).toContain('Not granted: agent_picks.run');

    const beforeDeny = readFileSync(credPath(), 'utf8');
    stubFetch(signInReplies());
    expect(
      await main(['login'], {
        ...ctxFor(loginHost()),
        openBrowser: consentBrowser({ deny: true }).open,
      }),
    ).toBe(1);
    expect(readFileSync(credPath(), 'utf8')).toBe(beforeDeny);

    const badReplies = signInReplies();
    const badConn = signedInConnection();
    badConn.body.data.project.id = '../other';
    badReplies[`GET ${CONNECTION}`] = [badConn];
    stubFetch(badReplies);
    expect(
      await main(['login'], {
        ...ctxFor(loginHost({ XDG_CONFIG_HOME: temp.path('bad-uuid') })),
        openBrowser: consentBrowser().open,
      }),
    ).toBe(1);
    expect(
      existsSync(temp.path('bad-uuid', 'agentpicks', 'credentials.json')),
    ).toBe(false);

    for (const argv of [
      ['login', '--project', TARGET.projectId],
      ['login', '--api-key', '--no-browser'],
    ])
      expect(await main(argv, ctxFor(loginHost()))).toBe(1);
  });

  it('renews OAuth tokens, stops on hard auth failures, warns on transient checks, and rewrites devtune login hints', async () => {
    const valid = stubFetch(uploadReplies());
    expect(
      await main(
        ['run', 'ci', '--stack', 'nextjs'],
        ctxFor(signedInOAuth(Date.now() + 3_600_000)),
      ),
    ).toBe(0);
    expect(valid.map((c) => c.url)).not.toContain(TOKEN);

    const renew = stubFetch({
      [`POST ${TOKEN}`]: [issued('access-two', 'refresh-two')],
      ...uploadReplies(),
    });
    expect(
      await main(['run', 'ci', '--stack', 'nextjs'], ctxFor(signedInOAuth(0))),
    ).toBe(0);
    expect(renew.filter((c) => c.url === TOKEN)).toHaveLength(1);
    expect(JSON.parse(readFileSync(credPath(), 'utf8'))).toMatchObject({
      accessToken: 'access-two',
      refreshToken: 'refresh-two',
    });

    for (const reply of [
      { status: 400, body: { error: 'invalid_grant' } },
      new DOMException('timed out', 'TimeoutError'),
      { status: 503, body: {} },
    ]) {
      stubFetch({ [`POST ${TOKEN}`]: [reply, reply] });
      const c = ctxFor(signedInOAuth(0));
      expect(await main(['run', 'ci', '--stack', 'nextjs'], c)).toBe(1);
      expect(c.dockerCalls).toEqual([]);
    }
    for (const answer of [
      { status: 401, body: {} },
      signedInConnection(['project.read', 'visibility.read']),
    ]) {
      stubFetch({ ...ciCopyReplies(), [`GET ${CONNECTION}`]: [answer] });
      const c = ctxFor(signedInOAuth(Date.now() + 3_600_000));
      expect(await main(['run', 'ci', '--stack', 'nextjs'], c)).toBe(1);
      expect(c.dockerCalls).toEqual([]);
    }

    // Transient /connection errors warn and proceed on local setup file
    temp.write('agentpicks/ci.yaml', 'from: ci\nstacks: [nextjs]\n');
    for (const answer of [
      new TypeError('fetch failed'),
      { status: 503, body: {} },
    ]) {
      stubFetch({ ...uploadReplies(), [`GET ${CONNECTION}`]: [answer] });
      const c = ctxFor(signedInOAuth(Date.now() + 3_600_000));
      expect(await main(['run', 'ci'], c)).toBe(0);
      expect(c.errors[0]).toContain("Couldn't check the DevTune sign-in");
    }

    // Rewrites `devtune login` -> `agentpicks login`
    stubFetch({
      ...ciCopyReplies(),
      [`GET ${CONNECTION}`]: [signedInConnection()],
      [`POST ${UPLOADS}`]: [
        {
          status: 401,
          body: {
            error: 'refused',
            message: 'Invalid token. Run devtune login.',
          },
        },
      ],
    });
    const rw = ctxFor(signedInOAuth(Date.now() + 3_600_000));
    expect(await main(['run', 'ci', '--stack', 'nextjs'], rw)).toBe(1);
    expect(rw.errors[0]).toBe('Invalid token. Run agentpicks login.');
  });

  it('cleans up Docker resources, serves help/intro/schema/version, and cancels tracked sandboxes', async () => {
    const cleanCtx = ctxFor(fakeHost());
    cleanCtx.docker!.run = async (args) => {
      if (args[0] === 'ps') return { exitCode: 0, stdout: 'c1\n', stderr: '' };
      if (args[0] === 'image' && args[1] === 'ls')
        return {
          exitCode: 0,
          stdout:
            'sha256:x agentpicks-sandbox:0.1.0\nsha256:x ghcr.io/devtunehq/agentpicks-sandbox:<none>\n',
          stderr: '',
        };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    expect(await main(['cleanup'], cleanCtx)).toBe(0);
    expect(cleanCtx.lines).toEqual([
      'Removed 1 container and 1 image: agentpicks-sandbox:0.1.0.',
    ]);

    for (const entry of COMMAND_HELP) {
      const c = playsLogo(ctxFor(fakeHost()));
      expect(await main([entry.name, '--help'], c)).toBe(0);
      expect(c.lines).toEqual([LOGO, commandHelp(entry)]);
    }
    const iCtx = playsLogo(ctxFor(fakeHost()));
    expect(await main([], iCtx)).toBe(0);
    expect(iCtx.lines).toEqual([LOGO, intro({})]);

    const sCtx = ctxFor(fakeHost());
    expect(await main(['schema'], sCtx)).toBe(0);
    expect(JSON.parse(sCtx.lines.join('\n'))).toEqual(
      JSON.parse(
        readFileSync(join(__dirname, '../../schema/setup.v1.json'), 'utf8'),
      ),
    );
    expect(SETUP_SCHEMA_URL).toBe(
      `https://raw.githubusercontent.com/devtunehq/agentpicks/v${packageJson.version}/schema/setup.v1.json`,
    );
    expect(await main(['schema', '--json'], sCtx)).toBe(1);

    const vCtx = playsLogo(ctxFor(fakeHost()));
    expect(await main(['--version'], vCtx)).toBe(0);
    expect(vCtx.lines).toEqual([RUNNER.version]);
    expect(await main(['publish'], vCtx)).toBe(1);

    // Sandbox tracking & cancellation
    const box = (id: string, destroy: () => Promise<void>): Sandbox => ({
      id,
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      spawn: async () => {},
      writeFile: async () => {},
      readFile: async () => null,
      destroy,
    });
    const creating = Promise.withResolvers<Sandbox>();
    let destroyed = 0;
    const t1 = trackSandboxes({
      name: 'fake',
      create: () => creating.promise,
      get: async () => null,
    });
    const createdBox = t1.provider.create({ timeoutMin: 1 });
    let cancelled = false;
    const cancel1 = t1.destroyAll().then(() => (cancelled = true));
    await Promise.resolve();
    expect(cancelled).toBe(false);
    creating.resolve(box('c1', async () => void destroyed++));
    await cancel1;
    await createdBox;
    expect(destroyed).toBe(1);

    const order: string[] = [];
    const tracked = ['claude', 'codex'].map((id) =>
      trackSandboxes({
        name: 'fake',
        create: async () =>
          box(id, async () => void order.push(`destroy ${id}`)),
        get: async () => null,
      }),
    );
    for (const each of tracked) await each.provider.create({ timeoutMin: 1 });
    const builds = new AbortController();
    await cancelSandboxes(tracked, builds, 'session-1', async (args) => {
      order.push(args.join(' '));
      return {
        exitCode: 0,
        stdout:
          args[0] === 'ps'
            ? 'untracked attached-network\n'
            : args[1] === 'ls'
              ? 'orphan-network 9999999999\n'
              : '',
        stderr: '',
      };
    });
    expect(order).toEqual([
      'destroy claude',
      'destroy codex',
      'ps --all --filter label=dev.devtune.agentpicks.session=session-1 --format {{.ID}} {{.Label "dev.devtune.agentpicks.network"}}',
      'rm --force untracked',
      'network rm attached-network',
      'network ls --no-trunc --filter label=dev.devtune.agentpicks=network --filter label=dev.devtune.agentpicks.session=session-1 --format {{.ID}} {{.Label "dev.devtune.agentpicks.expires"}}',
      'network rm orphan-network',
    ]);
    expect(builds.signal.aborted).toBe(true);
  });
});
