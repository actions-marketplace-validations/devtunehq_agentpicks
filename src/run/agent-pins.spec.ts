/**
 * ABOUTME: Checks agent pin sets: a stored set read back in any key order installs and is named as it was written,
 * a set installs its own builds and locks rather than this code's, and a value an install script would quote
 * unsafely is refused.
 */
import { describe, expect, it } from 'vitest';

import { buildSandboxAssets } from '../assets/sandbox-assets';
import { CATEGORY_EARLY_STOP } from '../catalogue/early-stop.generated';
import { findEnvironment } from '../catalogue/environments';
import { AGENT_KINDS } from './agent-kind';
import {
  CODE_AGENT_PINS,
  agentPinVersions,
  agentPinsHash,
  agentPinsSchema,
} from './agent-pins';
import { ANTIGRAVITY_LOCK } from './antigravity-lock';
import { MUSE_CODE_LOCK } from './muse-code-lock';
import { OPENCODE_VERSION } from './opencode';

const environment = findEnvironment('nextjs')!;
const signals = { earlyStop: CATEGORY_EARLY_STOP['error-tracking']! };

/** `value` with every object's keys in reverse order, as jsonb may hand them back. */
function reversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .reverse()
      .map((key) => [
        key,
        reversedKeys((value as Record<string, unknown>)[key]),
      ]),
  );
}

const stored = () =>
  agentPinsSchema.parse(
    reversedKeys(JSON.parse(JSON.stringify(CODE_AGENT_PINS))),
  );

describe('agent pin sets', () => {
  it('reads a stored set back in the key order its builds are fingerprinted in, under the same name', () => {
    const parsed = stored();
    expect(JSON.stringify(parsed.museCode)).toBe(
      JSON.stringify(MUSE_CODE_LOCK),
    );
    expect(JSON.stringify(parsed.antigravity)).toBe(
      JSON.stringify(ANTIGRAVITY_LOCK),
    );
    expect(agentPinsHash(parsed)).toBe(agentPinsHash(CODE_AGENT_PINS));
  });

  it("installs a stored copy of this code's set byte for byte as this code's own, on either CPU", () => {
    const parsed = stored();
    for (const agent of [undefined, ...AGENT_KINDS])
      for (const architecture of ['x86_64', 'aarch64'] as const)
        expect(
          buildSandboxAssets(environment, signals, agent, {
            architecture,
            pins: parsed,
          }),
        ).toEqual(
          buildSandboxAssets(environment, signals, agent, { architecture }),
        );
  });

  it.each([
    ['1.19.6', 'opencode-ai', 'opencode', '--dir "$APP"'],
    ['2.5.1', '@opencode/cli', '@opencode/cli', '--standalone'],
  ] as const)(
    'links the recorded OpenCode %s on either sandbox CPU',
    (version, cli, platform, flag) => {
      const pins = stored();
      pins.opencode.version = version;
      for (const architecture of ['x86_64', 'aarch64'] as const) {
        const assets = buildSandboxAssets(environment, signals, 'opencode', {
          pins,
          architecture,
        });
        const binary = architecture === 'x86_64' ? 'x64-baseline' : 'arm64';
        const file = (path: string) =>
          assets.find((asset) => asset.path.endsWith(path))!.content;
        expect(file('install-opencode.sh')).toContain(
          `node_modules/${platform}-linux-${binary}/bin/opencode $S/opencode-tools/node_modules/${cli}/bin/opencode.exe`,
        );
        expect(file('run-agent.sh')).toContain(
          `opencode run ${flag} --format json`,
        );
      }
    },
  );

  it("installs the builds and locks a set names, not this code's", () => {
    const next = {
      ...stored(),
      agentTools: {
        files: [
          {
            path: 'package.json',
            kind: 'file' as const,
            executable: false,
            text: '{"next":true}',
          },
        ],
        locks: [],
      },
      opencode: { ...CODE_AGENT_PINS.opencode, version: '9.9.9' },
      museCode: {
        ...MUSE_CODE_LOCK,
        version: '9.9.9',
        url: 'https://example.com/muse-next',
        size: 42,
        sha256: 'a'.repeat(64),
      },
    };
    const file = (agent: 'opencode' | 'muse_code', name: string) =>
      buildSandboxAssets(environment, signals, agent, { pins: next }).find(
        (asset) => asset.path.endsWith(name),
      )!.content;
    expect(file('muse_code', 'install-muse-code.sh')).toContain(
      "'https://example.com/muse-next'",
    );
    expect(file('muse_code', 'install-muse-code.sh')).toContain(
      `echo '${'a'.repeat(64)}  '`,
    );
    expect(file('muse_code', 'install-muse-code.sh')).not.toContain(
      MUSE_CODE_LOCK.url,
    );
    expect(file('opencode', 'install-opencode.sh')).toContain(
      'test "$(opencode --version)" = "opencode v9.9.9"',
    );
    expect(file('opencode', 'agent-tools.tsv')).toBe(
      `644\tpackage.json\t${Buffer.from('{"next":true}').toString('base64')}\n`,
    );
    expect(agentPinsHash(next)).not.toBe(agentPinsHash(CODE_AGENT_PINS));
  });

  it('names the version of each agent this code pins', () => {
    const versions = agentPinVersions(CODE_AGENT_PINS);
    expect(Object.keys(versions).sort()).toEqual([...AGENT_KINDS].sort());
    expect(versions).toMatchObject({
      opencode: OPENCODE_VERSION,
      antigravity: ANTIGRAVITY_LOCK.version,
      muse_code: MUSE_CODE_LOCK.version,
    });
    for (const agent of ['claude_code', 'codex', 'pi'] as const)
      expect(versions[agent]).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('refuses a set whose values an install script would quote unsafely, or that pins something it would not install', () => {
    const code = JSON.parse(JSON.stringify(CODE_AGENT_PINS));
    const refused = [
      { ...code, museCode: { ...code.museCode, url: "https://x/'; rm -rf /" } },
      { ...code, opencode: { ...code.opencode, version: '1.0.0"; id' } },
      { ...code, antigravity: { ...code.antigravity, sha256: 'abc' } },
      {
        ...code,
        piTools: {
          files: [{ path: '../escape', kind: 'dir' }],
          locks: [],
        },
      },
      { ...code, nodeRuntime: '24.0.0' },
    ];
    for (const set of refused)
      expect(agentPinsSchema.safeParse(set).success).toBe(false);
  });
});
