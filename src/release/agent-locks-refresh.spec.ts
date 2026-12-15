/**
 * ABOUTME: Covers `agent-locks:refresh` (agent-locks-refresh.mts) on temp copies of the real pin files, with stubbed
 * sources and versions no release pins: each of the six agents' pins moves to its latest release and nothing else
 * changes; it refuses, writing nothing, a failed source, a non-release answer and a file that pins a version other
 * than once; a file already at the latest is left unwritten, with no step to regenerate a lock; and rewriting each
 * lock at the release it already pins gives back the committed file.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { tempDirFixture } from '../cli/test-utils/cli-harness';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { MUSE_CODE_AARCH64_LOCK, MUSE_CODE_LOCK } from '../run/muse-code-lock';
import { OPENCODE_VERSION } from '../run/opencode';
import {
  ANTIGRAVITY_RELEASE_URL,
  main,
  MUSE_CODE_CHANNEL_URL,
  opencodeLockTexts,
  PIN_FILES,
  type PinFile,
  readPins,
  refreshPins,
  type ReleaseSources,
  writeAntigravityLock,
  writeMuseCodeLock,
  writeOpencodeLock,
} from './agent-locks-refresh.mjs';

const tmp = tempDirFixture('agentpicks-agent-locks-');
const ORIGINAL = Object.fromEntries(
  Object.entries(PIN_FILES).map(([file, rel]) => [
    file,
    readFileSync(new URL(rel, import.meta.url), 'utf8'),
  ]),
) as Record<PinFile, string>;
const RECIPE = ORIGINAL.recipe;
const PI_VERSION = /"@earendil-works\/pi-coding-agent": "([^"]*)"/.exec(
  ORIGINAL.pi,
)![1]!;
// Versions no release pins, so the tests hold whatever the files pin today.
const LATEST = {
  '@anthropic-ai/claude-code': '9.0.1',
  '@openai/codex': '9.0.2',
};
const NPM: Record<string, string> = {
  ...LATEST,
  '@opencode/cli': '9.1.0',
  '@opencode/plugin': '9.1.0',
  '@earendil-works/pi-coding-agent': '9.2.0',
};
const AGY = '9.3.0';
const MUSE = '9.4.0-R1234.5';
const MANIFEST_URL = 'https://muse.example/manifest.json';
const sha = (c: string) => c.repeat(64);
const agyAsset = (name: string, size: number, digest: string) => ({
  name,
  size,
  digest: `sha256:${digest}`,
  browser_download_url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY}/${name}`,
});
const GITHUB_RELEASE = {
  tag_name: AGY,
  draft: false,
  prerelease: false,
  assets: [
    agyAsset('agy_cli_linux_arm64_musl.tar.gz', 1, sha('f')),
    agyAsset('agy_cli_linux_x64.tar.gz', 123_456_789, sha('a')),
    agyAsset('agy_cli_linux_arm64.tar.gz', 98_765_432, sha('b')),
  ],
};
const museBuild = (file: string, size: number, checksum: string) => ({
  url: `https://muse.example/download?version=${MUSE}&file=${file}`,
  checksum,
  size,
});
const MUSE_CHANNEL = {
  channel: 'muse-stable',
  version: MUSE,
  manifest_url: MANIFEST_URL,
  state: 'public',
  min_version: null,
};
const MUSE_MANIFEST = {
  version: MUSE,
  checksum_algorithm: 'sha256',
  artifacts: {
    x86_macos: museBuild('muse-x86-macos', 1, sha('e')),
    x86_linux: museBuild('muse-x86-linux', 400_000_001, sha('c')),
    aarch64_linux: museBuild('muse-aarch64-linux', 300_000_002, sha('d')),
  },
};
/** A package-lock.json as npm writes one for OpenCode `version`, its CLI, plugin and Linux binary at it. */
const opencodeLockfile = (version: string, plugin = version) =>
  `${JSON.stringify(
    {
      name: 'agent-picks-opencode',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': {
          name: 'agent-picks-opencode',
          dependencies: {
            '@opencode/plugin': plugin,
            '@opencode/cli': version,
          },
        },
        'node_modules/@opencode/plugin': {
          version: plugin,
          integrity: 'sha512-plugin==',
        },
        'node_modules/@opencode/cli': {
          version,
          integrity: 'sha512-cli==',
        },
        'node_modules/@opencode/cli-linux-x64-baseline': {
          version,
          integrity: 'sha512-baseline==',
        },
        'node_modules/@opencode/cli-linux-arm64': {
          version,
          integrity: 'sha512-arm64==',
        },
      },
    },
    null,
    2,
  )}\n`;

/** Stubbed sources answering with the versions above, `with` replacing any of them; `locked` records each lockfile asked for. */
function sources(with_: Partial<ReleaseSources> = {}) {
  const locked: string[] = [];
  const stub: ReleaseSources = {
    npmLatest: (pkg) => NPM[pkg] ?? `no stub for ${pkg}`,
    json: (url) => {
      const answers: Record<string, unknown> = {
        [ANTIGRAVITY_RELEASE_URL]: GITHUB_RELEASE,
        [MUSE_CODE_CHANNEL_URL]: MUSE_CHANNEL,
        [MANIFEST_URL]: MUSE_MANIFEST,
      };
      if (!(url in answers)) throw new Error(`no stub for ${url}`);
      return answers[url];
    },
    npmMetadata: (pkg) => {
      const latest = stub.npmLatest(pkg);
      return {
        'dist-tags': { latest },
        time: { [latest]: '2026-01-01T00:00:00Z' },
        versions: { [latest]: {} },
      };
    },
    npmLockfile: (packageJson) => {
      locked.push(packageJson);
      return opencodeLockfile(NPM['@opencode/cli']!);
    },
    ...with_,
  };
  return { stub, locked };
}

/** Each pin file copied into the temp directory, by its name, with its path. */
function copies(): Record<PinFile, string> {
  return Object.fromEntries(
    (Object.keys(PIN_FILES) as PinFile[]).map((file) => {
      const path = join(tmp.dir(), `${file}.ts`);
      writeFileSync(path, ORIGINAL[file]);
      return [file, path];
    }),
  ) as Record<PinFile, string>;
}

/** The lines of `after` that differ from the committed file's. */
const changedLines = (file: PinFile, after: string) => {
  const before = ORIGINAL[file].split('\n');
  return after.split('\n').filter((line, i) => line !== before[i]);
};

const unchanged = (paths: Record<PinFile, string>) =>
  (Object.keys(paths) as PinFile[]).every(
    (file) => readFileSync(paths[file], 'utf8') === ORIGINAL[file],
  );

describe('agent-locks:refresh', () => {
  it('rewrites the agent pins in a copy of the recipe to the latest versions, and only them', () => {
    const copy = join(tmp.dir(), 'static-scripts.ts');
    writeFileSync(copy, RECIPE);
    const before = readPins(RECIPE);
    const refreshed = refreshPins(
      readFileSync(copy, 'utf8'),
      (pkg) => LATEST[pkg],
    );
    writeFileSync(copy, refreshed.source);

    const after = readFileSync(copy, 'utf8');
    expect(readPins(after)).toEqual(LATEST);
    expect(refreshed.changes).toEqual([
      {
        pkg: '@anthropic-ai/claude-code',
        from: before['@anthropic-ai/claude-code'],
        to: '9.0.1',
      },
      { pkg: '@openai/codex', from: before['@openai/codex'], to: '9.0.2' },
    ]);
    const changed = after
      .split('\n')
      .filter((line, i) => line !== RECIPE.split('\n')[i]);
    expect(changed).toEqual([
      '    "@anthropic-ai/claude-code": "9.0.1",',
      '    "@openai/codex": "9.0.2",',
    ]);
    // pnpm is pinned in the same recipe and stays as it was.
    expect(after).toContain('"pnpm": "10.34.6"');
  });

  it('refuses before rewriting anything when npm fails, answers with no release version, or a pin is missing or repeated', () => {
    for (const answer of ['', '2.2.0-beta.1', 'npm ERR! 404'])
      expect(() =>
        refreshPins(RECIPE, (pkg) =>
          pkg === '@openai/codex' ? answer : LATEST[pkg],
        ),
      ).toThrow(/isn't a release version; nothing written/);
    expect(() =>
      refreshPins(RECIPE, () => {
        throw new Error('Command failed: npm view @openai/codex@latest');
      }),
    ).toThrow('Command failed');
    const pin = '"@openai/codex": ';
    expect(() =>
      refreshPins(
        RECIPE.replace(pin, '"@openai/codex-cli": '),
        (pkg) => LATEST[pkg],
      ),
    ).toThrow('Expected one pin of @openai/codex, found 0; nothing written.');
    expect(() =>
      refreshPins(`${RECIPE}\n${pin}"0.1.0"`, (pkg) => LATEST[pkg]),
    ).toThrow('Expected one pin of @openai/codex, found 2; nothing written.');
  });

  it('leaves a file whose pins are all the latest unwritten, and names no lock to regenerate', () => {
    const { stub } = sources();
    const copy = join(tmp.dir(), 'static-scripts.ts');
    writeFileSync(copy, refreshPins(RECIPE, (pkg) => LATEST[pkg]).source);
    // Read-only, so any write would throw.
    chmodSync(copy, 0o444);
    expect(main(['--', '--file', copy], stub)).toEqual([
      '@anthropic-ai/claude-code: 9.0.1, already the latest',
      '@openai/codex: 9.0.2, already the latest',
      `${copy} is already up to date.`,
    ]);

    const stale = join(tmp.dir(), 'stale.ts');
    writeFileSync(stale, RECIPE);
    expect(main(['--file', stale], stub).at(-1)).toMatch(
      /^Updated .*stale\.ts\. Regenerate the agent-tools lock next: /,
    );
    expect(readPins(readFileSync(stale, 'utf8'))).toEqual(LATEST);
  });

  it("moves all six agents' pins to their latest releases, changing only the lines that hold them", () => {
    const { stub, locked } = sources();
    const paths = copies();
    const from = readPins(RECIPE);
    const lines = main(['--'], stub, paths);
    expect(lines).toEqual([
      `@anthropic-ai/claude-code: ${from['@anthropic-ai/claude-code']} to 9.0.1`,
      `@openai/codex: ${from['@openai/codex']} to 9.0.2`,
      `@opencode/cli: ${OPENCODE_VERSION} to 9.1.0`,
      `@earendil-works/pi-coding-agent: ${PI_VERSION} to 9.2.0`,
      `Antigravity CLI: ${ANTIGRAVITY_LOCK.version} to ${AGY}`,
      `Muse Code: ${MUSE_CODE_LOCK.version} to ${MUSE}`,
      `Updated ${[paths.recipe, paths.opencode, paths.opencodeLock, paths.pi, paths.antigravity, paths.museCode].join(', ')}. Regenerate the agent-tools and pi-tools locks next: pnpm --filter web agent-picks:lock-environments --starters agent-tools,pi-tools`,
    ]);
    const after = (file: PinFile) => readFileSync(paths[file], 'utf8');

    expect(changedLines('recipe', after('recipe'))).toEqual([
      '    "@anthropic-ai/claude-code": "9.0.1",',
      '    "@openai/codex": "9.0.2",',
    ]);
    expect(changedLines('pi', after('pi'))).toEqual([
      '    "@earendil-works/pi-coding-agent": "9.2.0"',
    ]);
    expect(changedLines('opencode', after('opencode'))).toEqual([
      "export const OPENCODE_VERSION = '9.1.0';",
    ]);
    const packageJson =
      '{"name": "agent-picks-opencode", "private": true, "dependencies": {"@opencode/cli": "9.1.0", "@opencode/plugin": "9.1.0"}}';
    expect(locked).toEqual([packageJson]);
    expect(opencodeLockTexts(after('opencodeLock'))).toEqual([
      packageJson,
      opencodeLockfile('9.1.0'),
    ]);
    expect(changedLines('opencodeLock', after('opencodeLock'))).toHaveLength(3);
    expect(after('opencodeLock')).toContain(
      'ABOUTME: OpenCode 9.1.0 CLI and plugin npm integrity lock',
    );
    const download = `https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY}`;
    expect(changedLines('antigravity', after('antigravity'))).toEqual([
      ` * https://github.com/google-antigravity/antigravity-cli/releases/tag/${AGY}). Each tarball holds one native binary,`,
      `  version: '${AGY}',`,
      `  url: '${download}/agy_cli_linux_x64.tar.gz',`,
      '  size: 123_456_789,',
      `  sha256: '${sha('a')}',`,
      `    url: '${download}/agy_cli_linux_arm64.tar.gz',`,
      '    size: 98_765_432,',
      `    sha256: '${sha('b')}',`,
    ]);
    expect(changedLines('museCode', after('museCode'))).toEqual([
      `  version: '${MUSE}',`,
      `  url: 'https://muse.example/download?version=${MUSE}&file=muse-x86-linux',`,
      '  size: 400_000_001,',
      `  sha256: '${sha('c')}',`,
      `  url: 'https://muse.example/download?version=${MUSE}&file=muse-aarch64-linux',`,
      '  size: 300_000_002,',
      `  sha256: '${sha('d')}',`,
    ]);
  });

  it('pins the newest pair old enough even if the latest plugin just shipped', () => {
    const { stub, locked } = sources({
      npmMetadata: (pkg) => ({
        'dist-tags': { latest: '9.2.0' },
        time: {
          '9.2.0':
            pkg === '@opencode/plugin'
              ? new Date().toISOString()
              : '2025-12-01T00:00:00Z',
          '9.0.0': '2025-10-01T00:00:00Z',
          '9.1.0': '2025-11-01T00:00:00Z',
        },
        versions: { '9.2.0': {}, '9.0.0': {}, '9.1.0': {} },
      }),
    });
    main([], stub, copies());
    expect(JSON.parse(locked[0]!).dependencies).toEqual({
      '@opencode/cli': '9.1.0',
      '@opencode/plugin': '9.1.0',
    });
  });

  it('with --dry-run, prints every change and writes nothing', () => {
    const paths = copies();
    for (const path of Object.values(paths)) chmodSync(path, 0o444);
    const lines = main(['--dry-run'], sources().stub, paths);
    expect(lines).toHaveLength(7);
    expect(lines[4]).toBe(
      `Antigravity CLI: ${ANTIGRAVITY_LOCK.version} to ${AGY}`,
    );
    expect(lines.at(-1)).toMatch(/^Dry run: .* are unchanged\.$/);
    expect(unchanged(paths)).toBe(true);
  });

  it('leaves every file unwritten when each agent is already at its latest release', () => {
    const paths = copies();
    for (const path of Object.values(paths)) chmodSync(path, 0o444);
    const current = sources({
      npmLatest: (pkg) =>
        ({
          ...readPins(RECIPE),
          '@opencode/cli': OPENCODE_VERSION,
          '@opencode/plugin': OPENCODE_VERSION,
          '@earendil-works/pi-coding-agent': PI_VERSION,
        })[pkg]!,
      json: (url) =>
        url === ANTIGRAVITY_RELEASE_URL
          ? {
              ...GITHUB_RELEASE,
              tag_name: ANTIGRAVITY_LOCK.version,
              assets: GITHUB_RELEASE.assets.map((asset) => ({
                ...asset,
                browser_download_url: asset.browser_download_url.replace(
                  `/${AGY}/`,
                  `/${ANTIGRAVITY_LOCK.version}/`,
                ),
              })),
            }
          : url === MUSE_CODE_CHANNEL_URL
            ? { ...MUSE_CHANNEL, version: MUSE_CODE_LOCK.version }
            : {
                version: MUSE_CODE_LOCK.version,
                checksum_algorithm: 'sha256',
                artifacts: {
                  x86_linux: {
                    ...MUSE_CODE_LOCK,
                    checksum: MUSE_CODE_LOCK.sha256,
                  },
                  aarch64_linux: {
                    ...MUSE_CODE_AARCH64_LOCK,
                    checksum: MUSE_CODE_AARCH64_LOCK.sha256,
                  },
                },
              },
    });
    const lines = main([], current.stub, paths);
    expect(
      lines.slice(0, -1).every((line) => line.includes(', already the latest')),
    ).toBe(true);
    expect(lines.at(-1)).toMatch(/ are already up to date\.$/);
    expect(lines.at(-1)).not.toMatch(/Regenerate/);
    expect(current.locked).toEqual([]);
  });

  it('writes nothing when any source fails', () => {
    const failing: Partial<ReleaseSources>[] = [
      {
        npmLatest: (pkg) => {
          if (pkg === '@earendil-works/pi-coding-agent')
            throw new Error('Command failed: npm view');
          return NPM[pkg]!;
        },
      },
      {
        json: (url) => {
          throw new Error(
            `curl: (22) The requested URL returned error: 403 ${url}`,
          );
        },
      },
      {
        json: (url) => {
          if (url === MANIFEST_URL) throw new Error('curl: (28) timed out');
          return url === ANTIGRAVITY_RELEASE_URL
            ? GITHUB_RELEASE
            : MUSE_CHANNEL;
        },
      },
      {
        npmLockfile: () => {
          throw new Error('npm error code ETARGET');
        },
      },
    ];
    for (const with_ of failing) {
      const paths = copies();
      expect(() => main([], sources(with_).stub, paths)).toThrow(
        /Command failed|curl|ETARGET/,
      );
      expect(unchanged(paths)).toBe(true);
    }
  });

  it('writes nothing when a source answers with something other than a release', () => {
    const json =
      (over: { release?: object; channel?: object; manifest?: object }) =>
      (url: string) =>
        url === ANTIGRAVITY_RELEASE_URL
          ? { ...GITHUB_RELEASE, ...over.release }
          : url === MUSE_CODE_CHANNEL_URL
            ? { ...MUSE_CHANNEL, ...over.channel }
            : { ...MUSE_MANIFEST, ...over.manifest };
    const npm = (over: Record<string, string>) => (pkg: string) =>
      ({ ...NPM, ...over })[pkg]!;
    const refused: [Partial<ReleaseSources>, RegExp][] = [
      [
        { npmLatest: npm({ '@earendil-works/pi-coding-agent': 'latest' }) },
        /npm gave "latest" as the latest @earendil-works\/pi-coding-agent, which isn't a release version/,
      ],
      [
        { npmLatest: npm({ '@opencode/cli': '9.1.0-beta.1' }) },
        /npm gave "9.1.0-beta.1" as the latest @opencode\/cli/,
      ],
      [
        { npmLatest: npm({ '@opencode/plugin': '9.1.1' }) },
        /@opencode\/cli is 9.1.0 and @opencode\/plugin 9.1.1/,
      ],
      [
        { npmLockfile: () => opencodeLockfile('9.1.0', '9.0.9') },
        /doesn't depend on @opencode\/plugin 9.1.0/,
      ],
      [
        {
          npmLockfile: () =>
            opencodeLockfile('9.1.0').replace(
              '@opencode/cli-linux-x64-baseline',
              '@opencode/cli-linux-x64',
            ),
        },
        /doesn't lock @opencode\/cli-linux-x64-baseline 9.1.0/,
      ],
      [
        {
          npmLockfile: () =>
            opencodeLockfile('9.1.0').replace(
              '@opencode/cli-linux-arm64',
              '@opencode/cli-linux-arm64-musl',
            ),
        },
        /doesn't lock @opencode\/cli-linux-arm64 9.1.0/,
      ],
      [
        { json: json({ release: { tag_name: `v${AGY}` } }) },
        /GitHub gave "v9.3.0" as Antigravity CLI's latest release, which isn't a release version/,
      ],
      [
        { json: json({ release: { prerelease: true } }) },
        /Antigravity CLI 9.3.0 is a draft or prerelease/,
      ],
      [
        {
          json: json({
            release: {
              assets: GITHUB_RELEASE.assets.map((asset) => ({
                ...asset,
                digest: null,
              })),
            },
          }),
        },
        /has no agy_cli_linux_x64.tar.gz .* with a SHA-256 digest/,
      ],
      [
        {
          json: json({
            release: { assets: GITHUB_RELEASE.assets.slice(0, 2) },
          }),
        },
        /has no agy_cli_linux_arm64.tar.gz/,
      ],
      [
        { json: json({ channel: { version: '9.4.0' } }) },
        /Meta gave "9.4.0" as Muse Code's muse-stable version, which isn't a release version/,
      ],
      [
        { json: json({ channel: { state: 'internal' } }) },
        /muse-stable channel isn't public/,
      ],
      [
        { json: json({ manifest: { version: '9.4.1-R1234.5' } }) },
        /manifest is for 9.4.1-R1234.5 with sha256 checksums, not 9.4.0-R1234.5/,
      ],
      [
        {
          json: json({
            manifest: {
              artifacts: {
                ...MUSE_MANIFEST.artifacts,
                aarch64_linux: {
                  ...MUSE_MANIFEST.artifacts.aarch64_linux,
                  checksum: 'md5:0',
                },
              },
            },
          }),
        },
        /names no muse-aarch64-linux build with an HTTPS URL for 9.4.0-R1234.5 and a SHA-256/,
      ],
      [
        {
          json: json({
            manifest: {
              artifacts: {
                ...MUSE_MANIFEST.artifacts,
                x86_linux: MUSE_MANIFEST.artifacts.aarch64_linux,
              },
            },
          }),
        },
        /names no muse-x86-linux build/,
      ],
      [
        {
          json: json({
            manifest: {
              artifacts: {
                ...MUSE_MANIFEST.artifacts,
                x86_linux: {
                  ...MUSE_MANIFEST.artifacts.x86_linux,
                  url: MUSE_MANIFEST.artifacts.x86_linux.url.replace(
                    MUSE,
                    '1.4.14-R7309.1',
                  ),
                },
              },
            },
          }),
        },
        /names no muse-x86-linux build with an HTTPS URL for 9.4.0-R1234.5/,
      ],
    ];
    for (const [with_, message] of refused) {
      const paths = copies();
      expect(() => main([], sources(with_).stub, paths)).toThrow(message);
      expect(unchanged(paths)).toBe(true);
    }
  });

  it('gives back each committed lock byte for byte when rewriting it at the release it pins', () => {
    expect(
      writeAntigravityLock(ORIGINAL.antigravity, {
        version: ANTIGRAVITY_LOCK.version,
        x64: ANTIGRAVITY_LOCK,
        arm64: ANTIGRAVITY_LOCK.aarch64,
      }),
    ).toBe(ORIGINAL.antigravity);
    expect(
      writeMuseCodeLock(ORIGINAL.museCode, {
        version: MUSE_CODE_LOCK.version,
        x86: MUSE_CODE_LOCK,
        aarch64: MUSE_CODE_AARCH64_LOCK,
      }),
    ).toBe(ORIGINAL.museCode);
    expect(
      writeOpencodeLock(
        ORIGINAL.opencodeLock,
        OPENCODE_VERSION,
        ...opencodeLockTexts(ORIGINAL.opencodeLock),
      ),
    ).toBe(ORIGINAL.opencodeLock);
  });
});
