/**
 * ABOUTME: Covers the host's lookup of an agent version's published build through a stubbed fetch: the Antigravity
 * CLI's GitHub release by tag or latest, Muse Code's muse-stable channel and manifest, npm's version, the pins read
 * with no lookup, and the refusals for a version with no published SHA-256 or a lookup that fails.
 */
import { describe, expect, it } from 'vitest';

import {
  agentVersionInstallScript,
  type VerifiedRelease,
} from '../run/agent-version';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { MUSE_CODE_AARCH64_LOCK, MUSE_CODE_LOCK } from '../run/muse-code-lock';
import {
  binaryRelease,
  checkSandboxVersions,
  type Fetch,
  lockedNpmVersion,
  type Lookup,
  npmVersion,
} from './agent-releases';

const RELEASES =
  'https://api.github.com/repos/google-antigravity/antigravity-cli/releases';
const CHANNEL = 'https://api.meta.ai/muse-code/channels/muse-stable';
const MANIFEST = 'https://muse.example/manifest.json';
const AGY = '9.3.0';
const MUSE = '9.4.0-R1234.5';
const SHA = (digit: string) => digit.repeat(64);

const githubRelease = (tag: string, digest: string | null = SHA('a')) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: ['agy_cli_linux_x64.tar.gz', 'agy_cli_linux_arm64.tar.gz'].map(
    (name, i) => ({
      name,
      size: 100 + i,
      digest: digest && `sha256:${digest}`,
      browser_download_url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${tag}/${name}`,
    }),
  ),
});
const museBuild = (file: string, size: number, digit: string) => ({
  url: `https://lookaside.example/muse/?channel=muse&version=${MUSE}&file=${file}`,
  checksum: SHA(digit),
  size,
});
const CHANNEL_JSON = {
  channel: 'muse-stable',
  version: MUSE,
  manifest_url: MANIFEST,
  state: 'public',
};
const MANIFEST_JSON = {
  version: MUSE,
  checksum_algorithm: 'sha256',
  artifacts: {
    x86_linux: museBuild('muse-x86-linux', 300, 'c'),
    aarch64_linux: museBuild('muse-aarch64-linux', 400, 'd'),
  },
};

/**
 * A lookup whose fetch answers each URL with its JSON, a status for a number, and a thrown network error for an Error.
 * `asked` lists the URLs and `authorization` each request's Authorization header, if any.
 */
function stubFetch(
  answers: Record<string, unknown>,
  env: Record<string, string> = {},
) {
  const asked: string[] = [];
  const authorization: Record<string, string | undefined> = {};
  const fetch: Fetch = async (input, init) => {
    const url = String(input);
    asked.push(url);
    authorization[url] =
      new Headers(init?.headers).get('Authorization') ?? undefined;
    const answer = answers[url];
    if (answer instanceof Error) throw answer;
    if (answer === undefined || typeof answer === 'number')
      return new Response('{}', { status: (answer as number) ?? 404 });
    return Response.json(answer);
  };
  const lookup: Lookup = { fetch, env };
  return { lookup, asked, authorization };
}

describe('binaryRelease', () => {
  it("reads an Antigravity CLI release by its tag, and the latest, with each build's published size and SHA-256", async () => {
    const { lookup, asked } = stubFetch({
      [`${RELEASES}/tags/${AGY}`]: githubRelease(AGY),
      [`${RELEASES}/latest`]: githubRelease(AGY),
    });
    const expected: VerifiedRelease = {
      version: AGY,
      x86_64: {
        url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY}/agy_cli_linux_x64.tar.gz`,
        size: 100,
        sha256: SHA('a'),
      },
      aarch64: {
        url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY}/agy_cli_linux_arm64.tar.gz`,
        size: 101,
        sha256: SHA('a'),
      },
    };
    expect(await binaryRelease('antigravity', AGY, lookup)).toEqual(expected);
    expect(await binaryRelease('antigravity', 'latest', lookup)).toEqual(
      expected,
    );
    expect(asked).toEqual([`${RELEASES}/tags/${AGY}`, `${RELEASES}/latest`]);
  });

  it("reads Muse Code's muse-stable release from its channel and manifest", async () => {
    const { lookup } = stubFetch({
      [CHANNEL]: CHANNEL_JSON,
      [MANIFEST]: MANIFEST_JSON,
    });
    for (const version of [MUSE, 'latest'])
      expect(await binaryRelease('muse_code', version, lookup)).toEqual({
        version: MUSE,
        x86_64: {
          url: MANIFEST_JSON.artifacts.x86_linux.url,
          size: 300,
          sha256: SHA('c'),
        },
        aarch64: {
          url: MANIFEST_JSON.artifacts.aarch64_linux.url,
          size: 400,
          sha256: SHA('d'),
        },
      });
  });

  it('reads each pin from its lock with no lookup', async () => {
    const { lookup, asked } = stubFetch({});
    expect(
      await binaryRelease('antigravity', ANTIGRAVITY_LOCK.version, lookup),
    ).toMatchObject({
      x86_64: { sha256: ANTIGRAVITY_LOCK.sha256 },
      aarch64: { sha256: ANTIGRAVITY_LOCK.aarch64.sha256 },
    });
    expect(
      await binaryRelease('muse_code', MUSE_CODE_LOCK.version, lookup),
    ).toMatchObject({
      x86_64: { sha256: MUSE_CODE_LOCK.sha256 },
      aarch64: { sha256: MUSE_CODE_AARCH64_LOCK.sha256 },
    });
    expect(asked).toEqual([]);
  });

  it('refuses a version its vendor publishes no SHA-256 for, naming the agent, the version and what to use', async () => {
    const refusals: [Parameters<typeof binaryRelease>, string][] = [
      [
        [
          'antigravity',
          AGY,
          stubFetch({ [`${RELEASES}/tags/${AGY}`]: githubRelease(AGY, null) })
            .lookup,
        ],
        `Antigravity CLI ${AGY}'s GitHub release has no agy_cli_linux_x64.tar.gz at https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY}/agy_cli_linux_x64.tar.gz with a SHA-256 digest, so agentpicks won't install Antigravity CLI ${AGY} unchecked. Use Antigravity CLI ${ANTIGRAVITY_LOCK.version}, which this agentpicks release pins, or a version Google's GitHub release publishes a SHA-256 for.`,
      ],
      [
        ['antigravity', AGY, stubFetch({}).lookup],
        `GitHub has no Antigravity CLI release ${AGY}, so agentpicks won't install Antigravity CLI ${AGY} unchecked.`,
      ],
      [
        [
          'muse_code',
          '1.4.25-R9361.1',
          stubFetch({ [CHANNEL]: CHANNEL_JSON }).lookup,
        ],
        `Meta publishes a SHA-256 for Muse Code only for its muse-stable release, ${MUSE}, so agentpicks won't install Muse Code 1.4.25-R9361.1 unchecked. Use Muse Code ${MUSE_CODE_LOCK.version}, which this agentpicks release pins, or a version Meta's muse-stable channel publishes a SHA-256 for.`,
      ],
      [
        [
          'muse_code',
          'latest',
          stubFetch({
            [CHANNEL]: CHANNEL_JSON,
            [MANIFEST]: { ...MANIFEST_JSON, checksum_algorithm: 'md5' },
          }).lookup,
        ],
        `Muse Code's manifest is for ${MUSE} with md5 checksums, not ${MUSE} with sha256, so agentpicks won't install Muse Code latest unchecked.`,
      ],
    ];
    for (const [args, message] of refusals)
      await expect(binaryRelease(...args)).rejects.toThrow(message);
  });

  it('refuses when the lookup fails, saying so apart from a missing SHA-256', async () => {
    await expect(
      binaryRelease(
        'antigravity',
        'latest',
        stubFetch({ [`${RELEASES}/latest`]: 403 }).lookup,
      ),
    ).rejects.toThrow(
      `Looking up Antigravity CLI latest on GitHub failed: api.github.com answered HTTP 403, which it gives when this network has made too many requests. Set GITHUB_TOKEN to use your GitHub limit instead. Run again once it answers, or use Antigravity CLI ${ANTIGRAVITY_LOCK.version}, which this agentpicks release pins and needs no lookup.`,
    );
    const offline = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ENOTFOUND' },
    });
    await expect(
      binaryRelease(
        'muse_code',
        'latest',
        stubFetch({ [CHANNEL]: offline }).lookup,
      ),
    ).rejects.toThrow(
      "Looking up Muse Code's muse-stable release failed (ENOTFOUND).",
    );
    await expect(
      binaryRelease('antigravity', '9.3', stubFetch({}).lookup),
    ).rejects.toThrow('An agent version is latest or a release version');
  });
});

describe('GitHub token', () => {
  it('sends GITHUB_TOKEN, or else GH_TOKEN, to api.github.com only, and no header without one', async () => {
    const answers = {
      [`${RELEASES}/latest`]: githubRelease(AGY),
      [CHANNEL]: CHANNEL_JSON,
      [MANIFEST]: MANIFEST_JSON,
      'https://registry.npmjs.org/@openai/codex/latest': { version: '0.180.0' },
    };
    const sent = async (env: Record<string, string>) => {
      const { lookup, authorization } = stubFetch(answers, env);
      await binaryRelease('antigravity', 'latest', lookup);
      await binaryRelease('muse_code', 'latest', lookup);
      await npmVersion('codex', 'latest', lookup);
      return authorization;
    };
    const elsewhere = {
      [CHANNEL]: undefined,
      [MANIFEST]: undefined,
      'https://registry.npmjs.org/@openai/codex/latest': undefined,
    };

    expect(
      await sent({ GITHUB_TOKEN: 'ghs_job', GH_TOKEN: 'gho_user' }),
    ).toEqual({ [`${RELEASES}/latest`]: 'Bearer ghs_job', ...elsewhere });
    expect(await sent({ GH_TOKEN: 'gho_user' })).toEqual({
      [`${RELEASES}/latest`]: 'Bearer gho_user',
      ...elsewhere,
    });
    expect(await sent({})).toEqual({
      [`${RELEASES}/latest`]: undefined,
      ...elsewhere,
    });
    // A rate limit with a token set doesn't tell the caller to set one.
    await expect(
      binaryRelease(
        'antigravity',
        'latest',
        stubFetch({ [`${RELEASES}/latest`]: 403 }, { GITHUB_TOKEN: 'ghs_job' })
          .lookup,
      ),
    ).rejects.toThrow(
      'which it gives when this network has made too many requests. Run again',
    );
  });
});

describe('npmVersion', () => {
  it('looks up each OpenCode release on its own npm package', async () => {
    const { lookup } = stubFetch({
      'https://registry.npmjs.org/opencode-ai/1.19.6': { version: '1.19.6' },
      'https://registry.npmjs.org/@opencode/cli/2.5.1': { version: '2.5.1' },
      'https://registry.npmjs.org/@opencode/cli/latest': { version: '2.5.1' },
    });
    for (const version of ['1.19.6', '2.5.1', 'latest']) {
      expect(await npmVersion('opencode', version, lookup)).toBe(
        version === 'latest' ? '2.5.1' : version,
      );
    }
  });

  it("resolves latest to npm's version now and checks a named one is published", async () => {
    const { lookup, asked } = stubFetch({
      'https://registry.npmjs.org/@openai/codex/latest': { version: '0.180.0' },
      'https://registry.npmjs.org/@openai/codex/0.173.0': {
        version: '0.173.0',
      },
    });
    expect(await npmVersion('codex', 'latest', lookup)).toBe('0.180.0');
    expect(await npmVersion('codex', '0.173.0', lookup)).toBe('0.173.0');
    expect(asked).toHaveLength(2);
    await expect(npmVersion('codex', '0.0.1', lookup)).rejects.toThrow(
      'npm has no @openai/codex 0.0.1. Choose latest or a version npm lists (npm view @openai/codex versions).',
    );
  });
});

describe('checkSandboxVersions', () => {
  it('checks each published npm version once across readiness and run planning', async () => {
    const url = 'https://registry.npmjs.org/@openai/codex/0.173.0';
    const { lookup, asked } = stubFetch({ [url]: { version: '0.173.0' } });
    const agent = { kind: 'codex', sandboxVersion: '0.173.0' } as const;
    await checkSandboxVersions([agent], lookup);
    await checkSandboxVersions([agent], lookup);
    expect(asked).toEqual([url]);
  });

  it('refuses a run when npm cannot confirm the host version', async () => {
    const { lookup } = stubFetch({
      'https://registry.npmjs.org/@earendil-works/pi-coding-agent/0.5.1':
        new TypeError('fetch failed'),
    });
    await expect(
      checkSandboxVersions([{ kind: 'pi', sandboxVersion: '0.5.1' }], lookup),
    ).rejects.toThrow('Run again once npm answers.');
  });

  it("records a binary agent's checked release for the sandbox's install, and looks up nothing for pinned versions", async () => {
    const { lookup, asked } = stubFetch({
      [`${RELEASES}/tags/9.3.1`]: githubRelease('9.3.1'),
    });
    expect(() => agentVersionInstallScript('antigravity', '9.3.1')).toThrow(
      'has no checked vendor build',
    );
    await checkSandboxVersions(
      [
        { kind: 'antigravity', sandboxVersion: '9.3.1' },
        { kind: 'muse_code', sandboxVersion: MUSE_CODE_LOCK.version },
        { kind: 'codex', sandboxVersion: lockedNpmVersion('codex') },
      ],
      lookup,
    );
    expect(asked).toEqual([`${RELEASES}/tags/9.3.1`]);
    expect(agentVersionInstallScript('antigravity', '9.3.1')).toContain(
      `sha256=${SHA('a')}`,
    );
  });
});
