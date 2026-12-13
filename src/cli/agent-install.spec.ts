/**
 * ABOUTME: `agentpicks agent-install`: npm/binary lock resolution, `--job` mode, refusals,
 * GitHub Actions output preservation, and docs version-pin parity.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { AGENT_NPM_PACKAGES, type VersionedAgent } from '../run/agent-version';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { MUSE_CODE_AARCH64_LOCK, MUSE_CODE_LOCK } from '../run/muse-code-lock';
import { agentInstall, lockedNpmVersion } from './agent-install';
import { fakeHost } from './fake-host';
import { main } from './main';
import { createCliContext, tempDirFixture } from './test-utils/cli-harness';

const LINUX_X64 = { platform: 'linux', arch: 'x64' } as const;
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
          return kind && version !== lockedNpmVersion(kind) ? [pin] : [];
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
      sha256: ANTIGRAVITY_LOCK.sha256,
      extract: 'antigravity',
    });
    expect(
      agentInstall('antigravity', { platform: 'linux', arch: 'arm64' }),
    ).toMatchObject({
      url: ANTIGRAVITY_LOCK.aarch64.url,
      sha256: ANTIGRAVITY_LOCK.aarch64.sha256,
    });
    expect(agentInstall('muse-code', LINUX_X64)).toEqual({
      agent: 'muse-code',
      command: 'muse',
      version: MUSE_CODE_LOCK.version,
      url: MUSE_CODE_LOCK.url,
      sha256: MUSE_CODE_LOCK.sha256,
    });
    expect(
      agentInstall('muse-code', { platform: 'linux', arch: 'arm64' }),
    ).toMatchObject({
      url: MUSE_CODE_AARCH64_LOCK.url,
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
        `\`npm install -g @anthropic-ai/claude-code@0.0.0-drift\`\nnpm install -g @openai/codex\nnpm install -g opencode-ai@${lockedNpmVersion('opencode')} @earendil-works/pi-coding-agent@0.0.0-drift`,
      ),
    ).toEqual([
      '@anthropic-ai/claude-code@0.0.0-drift',
      '@openai/codex',
      '@earendil-works/pi-coding-agent@0.0.0-drift',
    ]);
  });
});
