/**
 * ABOUTME: `agentpicks agent-install`: npm/binary lock resolution, `--job` mode, refusals,
 * GitHub Actions output preservation, and docs version-pin parity.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AGENT_NPM_PACKAGES, type VersionedAgent } from '../run/agent-version';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { MUSE_CODE_AARCH64_LOCK, MUSE_CODE_LOCK } from '../run/muse-code-lock';
import { agentInstall, agentInstallAt } from './agent-install';
import { lockedNpmVersion } from './agent-releases';
import { fakeHost } from './fake-host';
import { main } from './main';
import { createCliContext, tempDirFixture } from './test-utils/cli-harness';

const LINUX_X64 = { platform: 'linux', arch: 'x64' } as const;
const RELEASES =
  'https://api.github.com/repos/google-antigravity/antigravity-cli/releases';
const CHANNEL = 'https://api.meta.ai/muse-code/channels/muse-stable';
const MANIFEST = 'https://muse.example/manifest.json';
const MUSE = '9.4.0-R1234.5';

const githubRelease = (tag: string) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: ['agy_cli_linux_x64.tar.gz', 'agy_cli_linux_arm64.tar.gz'].map(
    (name, i) => ({
      name,
      size: 1000 + i,
      digest: `sha256:${String(i).repeat(64)}`,
      browser_download_url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${tag}/${name}`,
    }),
  ),
});
const museBuild = (file: string, digit: string) => ({
  url: `https://lookaside.example/muse/?channel=muse&version=${MUSE}&file=${file}`,
  checksum: digit.repeat(64),
  size: 2000,
});
/** The registry and vendor answers `--version` reads: each npm agent at 9.9.9 for latest or 9.9.9. */
const VENDORS: Record<string, unknown> = {
  ...Object.fromEntries(
    Object.values(AGENT_NPM_PACKAGES).flatMap(({ package: name }) =>
      ['latest', '9.9.9'].map((spec) => [
        `https://registry.npmjs.org/${name}/${spec}`,
        { version: '9.9.9' },
      ]),
    ),
  ),
  [`${RELEASES}/latest`]: githubRelease('9.3.0'),
  [`${RELEASES}/tags/9.3.0`]: githubRelease('9.3.0'),
  [CHANNEL]: { version: MUSE, manifest_url: MANIFEST, state: 'public' },
  [MANIFEST]: {
    version: MUSE,
    checksum_algorithm: 'sha256',
    artifacts: {
      x86_linux: museBuild('muse-x86-linux', 'c'),
      aarch64_linux: museBuild('muse-aarch64-linux', 'd'),
    },
  },
};

/** Stubs the global fetch with `answers`; any other URL answers 404. */
function stubFetch(answers: Record<string, unknown>): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    return url in answers
      ? Response.json(answers[url])
      : new Response('{}', { status: 404 });
  });
  return asked;
}

afterEach(() => {
  vi.unstubAllGlobals();
});
const tmp = tempDirFixture('agentpicks-agent-install-');

async function run(argv: string[], env: Record<string, string> = {}) {
  const ctx = createCliContext({ io: fakeHost({ env }) });
  const code = await main(argv, ctx);
  return { code, lines: ctx.lines, errors: ctx.errors };
}

const AGENT_BY_PACKAGE = new Map<string, VersionedAgent>(
  (
    Object.entries(AGENT_NPM_PACKAGES) as [
      VersionedAgent,
      { package: string },
    ][]
  ).map(([kind, { package: name }]) => [name, kind]),
);

function driftedPins(text: string): string[] {
  return [...text.matchAll(/npm install -g ([^\n`'"|]+)/g)].flatMap(
    ([, packages]) =>
      packages!
        .trim()
        .split(/\s+/)
        .flatMap((pin) => {
          const [, name, version] = /^(@?[^@]+)(?:@(.+))?$/.exec(pin) ?? [];
          const kind = name && AGENT_BY_PACKAGE.get(name);
          // `<version>` stands for any version, as the install table writes it.
          return kind &&
            version !== '<version>' &&
            version !== lockedNpmVersion(kind)
            ? [pin]
            : [];
        }),
  );
}

describe('agentpicks agent-install', () => {
  it('resolves npm locks, aliases, binary locks by arch, refusals, and GitHub Actions output', async () => {
    const claude = await run(['agent-install', 'claude-code']);
    expect(claude.code).toBe(0);
    expect(JSON.parse(claude.lines.join('\n'))).toEqual({
      agent: 'claude-code',
      command: 'claude',
      version: lockedNpmVersion('claude_code'),
      npm: `@anthropic-ai/claude-code@${lockedNpmVersion('claude_code')}`,
    });

    for (const kind of Object.keys(AGENT_NPM_PACKAGES) as VersionedAgent[]) {
      expect(agentInstall(kind.replace('_', '-'), LINUX_X64)).toMatchObject({
        version: lockedNpmVersion(kind),
        npm: `${AGENT_NPM_PACKAGES[kind].package}@${lockedNpmVersion(kind)}`,
      });
    }
    expect(agentInstall('Claude', LINUX_X64).agent).toBe('claude-code');
    expect(agentInstall('agy', LINUX_X64).agent).toBe('antigravity');

    expect(agentInstall('antigravity', LINUX_X64)).toEqual({
      agent: 'antigravity',
      command: 'agy',
      version: ANTIGRAVITY_LOCK.version,
      url: ANTIGRAVITY_LOCK.url,
      size: ANTIGRAVITY_LOCK.size,
      sha256: ANTIGRAVITY_LOCK.sha256,
      extract: 'antigravity',
    });
    expect(
      agentInstall('antigravity', { platform: 'linux', arch: 'arm64' }),
    ).toMatchObject({
      url: ANTIGRAVITY_LOCK.aarch64.url,
      size: ANTIGRAVITY_LOCK.aarch64.size,
      sha256: ANTIGRAVITY_LOCK.aarch64.sha256,
    });
    expect(agentInstall('muse-code', LINUX_X64)).toEqual({
      agent: 'muse-code',
      command: 'muse',
      version: MUSE_CODE_LOCK.version,
      url: MUSE_CODE_LOCK.url,
      size: MUSE_CODE_LOCK.size,
      sha256: MUSE_CODE_LOCK.sha256,
    });
    expect(
      agentInstall('muse-code', { platform: 'linux', arch: 'arm64' }),
    ).toMatchObject({
      url: MUSE_CODE_AARCH64_LOCK.url,
      size: MUSE_CODE_AARCH64_LOCK.size,
      sha256: MUSE_CODE_AARCH64_LOCK.sha256,
    });

    expect(() =>
      agentInstall('muse-code', { platform: 'darwin', arch: 'arm64' }),
    ).toThrow(
      `Muse Code ${MUSE_CODE_LOCK.version} is locked for Linux on x86-64 or arm64, and this machine is darwin on arm64. Run it on a Linux machine.`,
    );
    const cursor = await run(['agent-install', 'cursor']);
    expect(cursor.code).toBe(1);
    expect(cursor.errors).toEqual([
      "agentpicks can't install cursor. Choose one of: claude-code, codex, opencode, pi, antigravity, muse-code.",
    ]);
    for (const argv of [[], ['codex', 'pi'], ['--json']]) {
      const res = await run(['agent-install', ...argv]);
      expect(res.code).toBe(1);
      expect(res.errors).toEqual([
        'agentpicks agent-install takes one agent: agentpicks agent-install claude-code.',
      ]);
    }

    const plain = await run(['agent-install', 'muse-code']);
    const actions = await run(['agent-install', 'muse-code'], {
      GITHUB_ACTIONS: 'true',
    });
    expect(actions.lines).toEqual(plain.lines);
    expect(JSON.parse(actions.lines.join('\n'))).toEqual(
      agentInstall('muse-code', LINUX_X64),
    );
  });

  it('prints each agent at --version latest or a named version, looked up when it runs, and refuses a version it cannot check', async () => {
    const asked = stubFetch(VENDORS);
    const npmAgents = [
      ['claude-code', '@anthropic-ai/claude-code', 'claude'],
      ['codex', '@openai/codex', 'codex'],
      ['opencode', '@opencode/cli', 'opencode'],
      ['pi', '@earendil-works/pi-coding-agent', 'pi'],
    ] as const;
    for (const version of ['latest', '9.9.9'])
      for (const [agent, name, command] of npmAgents) {
        const printed = await run([
          'agent-install',
          agent,
          '--version',
          version,
        ]);
        expect(printed.code, printed.errors.join('\n')).toBe(0);
        expect(JSON.parse(printed.lines.join('\n'))).toEqual({
          agent,
          command,
          version: '9.9.9',
          npm: `${name}@9.9.9`,
        });
      }
    const agy = {
      agent: 'antigravity',
      command: 'agy',
      version: '9.3.0',
      url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/9.3.0/agy_cli_linux_x64.tar.gz',
      size: 1000,
      sha256: '0'.repeat(64),
      extract: 'antigravity',
    };
    for (const argv of [
      ['antigravity', '--version', 'latest'],
      ['agy', '--version=9.3.0'],
    ]) {
      const printed = await run(['agent-install', ...argv]);
      expect(printed.code, printed.errors.join('\n')).toBe(0);
      expect(JSON.parse(printed.lines.join('\n'))).toEqual(agy);
    }
    for (const version of ['latest', MUSE]) {
      const printed = await run([
        'agent-install',
        'muse-code',
        '--version',
        version,
      ]);
      expect(JSON.parse(printed.lines.join('\n'))).toEqual({
        agent: 'muse-code',
        command: 'muse',
        version: MUSE,
        url: (
          VENDORS[MANIFEST] as { artifacts: { x86_linux: { url: string } } }
        ).artifacts.x86_linux.url,
        size: 2000,
        sha256: 'c'.repeat(64),
      });
    }
    // The pins need no lookup.
    asked.length = 0;
    const pinned = await run([
      'agent-install',
      'muse-code',
      '--version',
      MUSE_CODE_LOCK.version,
    ]);
    expect(JSON.parse(pinned.lines.join('\n'))).toEqual({
      agent: 'muse-code',
      command: 'muse',
      version: MUSE_CODE_LOCK.version,
      url: MUSE_CODE_LOCK.url,
      size: MUSE_CODE_LOCK.size,
      sha256: MUSE_CODE_LOCK.sha256,
    });
    expect(asked).toEqual([]);

    const dir = tmp.dir();
    const two = join(dir, 'two.yaml');
    writeFileSync(
      two,
      'from: error-tracking\nstacks: [nextjs]\nagents: [claude-code, antigravity]\n',
    );
    const listed = await run([
      'agent-install',
      '--job',
      two,
      '--version',
      'latest',
    ]);
    expect(JSON.parse(listed.lines.join('\n'))).toEqual([
      {
        agent: 'claude-code',
        command: 'claude',
        version: '9.9.9',
        npm: '@anthropic-ai/claude-code@9.9.9',
      },
      agy,
    ]);

    const refusals: [string[], string][] = [
      [
        ['muse-code', '--version', '1.4.25-R9361.1'],
        `Meta publishes a SHA-256 for Muse Code only for its muse-stable release, ${MUSE}, so agentpicks won't install Muse Code 1.4.25-R9361.1 unchecked.`,
      ],
      [
        ['antigravity', '--version', '9.2.0'],
        "GitHub has no Antigravity CLI release 9.2.0, so agentpicks won't install Antigravity CLI 9.2.0 unchecked.",
      ],
      [['codex', '--version', '9.0.0'], 'npm has no @openai/codex 9.0.0.'],
      [
        ['codex', '--version', 'sk-secret pasted'],
        'An agent version is latest or a release version',
      ],
      [
        ['codex', '--version'],
        'agentpicks agent-install --version takes one version, or latest',
      ],
      [
        ['--job', two, '--version', '9.9.9'],
        `${two} lists 2 agents, and a version names one agent's release. Use --version latest`,
      ],
    ];
    for (const [argv, message] of refusals) {
      const refused = await run(['agent-install', ...argv]);
      expect(refused.code).toBe(1);
      expect(refused.errors.join('\n')).toContain(message);
      expect(refused.errors.join('\n')).not.toContain('sk-secret');
    }
    const mac = await agentInstallAt('antigravity', 'latest', {
      platform: 'darwin',
      arch: 'arm64',
      env: {},
    }).catch((error: Error) => error.message);
    expect(mac).toBe(
      'Antigravity CLI is built for Linux on x86-64 or arm64, and this machine is darwin on arm64. Run it on a Linux machine.',
    );
  });

  it('prints the locked install without --version, with no lookup', async () => {
    const asked = stubFetch({});
    for (const agent of ['claude-code', 'antigravity', 'muse-code']) {
      const printed = await run(['agent-install', agent]);
      expect(JSON.parse(printed.lines.join('\n'))).toEqual(
        agentInstall(agent, LINUX_X64),
      );
    }
    expect(asked).toEqual([]);
  });

  it('supports --job file resolution, validates refusals, and verifies docs pin parity', async () => {
    const write = (name: string, text: string) => {
      const p = join(tmp.dir(), name);
      writeFileSync(p, text);
      return p;
    };
    const both = write(
      'both.yaml',
      'from: error-tracking\nstacks: [nextjs]\nagents: [claude-code, antigravity]\n',
    );
    const listed = await run(['agent-install', '--job', both]);
    expect(listed.code, listed.errors.join('\n')).toBe(0);
    expect(JSON.parse(listed.lines.join('\n'))).toEqual([
      agentInstall('claude-code', LINUX_X64),
      agentInstall('antigravity', LINUX_X64),
    ]);
    const empty = await run([
      'agent-install',
      '--job',
      write('none.yaml', 'from: error-tracking\nstacks: [nextjs]\n'),
    ]);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.lines.join('\n'))).toEqual([]);

    const bad = write('bad.yaml', 'agents: [cursor]\n');
    const refused = await run(['agent-install', '--job', bad]);
    expect(refused.code).toBe(1);
    expect(refused.errors.join('\n')).toContain(`${bad}: agents`);
    for (const argv of [[], ['a.yaml', 'b.yaml'], ['--json']]) {
      const wrong = await run(['agent-install', '--job', ...argv]);
      expect(wrong.code).toBe(1);
      expect(wrong.errors).toEqual([
        'agentpicks agent-install --job takes one job file: agentpicks agent-install --job agentpicks/error-tracking.yaml.',
      ]);
    }

    const repo = fileURLToPath(new URL('../../../../', import.meta.url));
    const docsDir = join(repo, 'apps/docs');
    const pages = [
      ...readdirSync(docsDir, { recursive: true, encoding: 'utf8' })
        .filter((p) => p.endsWith('.mdx'))
        .map((p) => join(docsDir, p)),
      join(repo, 'packages/agentpicks/README.md'),
      join(
        repo,
        'apps/web/app/(marketing)/product/_components/local-runner-example.ts',
      ),
    ];
    expect(
      pages.flatMap((page) =>
        driftedPins(readFileSync(page, 'utf8')).map(
          (pin) => `${page.slice(repo.length)}: ${pin}`,
        ),
      ),
    ).toEqual([]);
    expect(
      driftedPins(
        `\`npm install -g @anthropic-ai/claude-code@0.0.0-drift\`\nnpm install -g @openai/codex\nnpm install -g @opencode/cli@${lockedNpmVersion('opencode')} @earendil-works/pi-coding-agent@0.0.0-drift`,
      ),
    ).toEqual([
      '@anthropic-ai/claude-code@0.0.0-drift',
      '@openai/codex',
      '@earendil-works/pi-coding-agent@0.0.0-drift',
    ]);
  });
});
