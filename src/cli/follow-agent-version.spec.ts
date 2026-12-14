/**
 * ABOUTME: Drives `agentpicks run` for the Antigravity CLI and Muse Code at a host version other than the pin, with
 * the vendor lookup on a stubbed fetch: the sandbox installs the vendor's checked build of that version and the
 * bundle records it, and a version with no published SHA-256 is refused before any sandbox starts.
 */
import { readdirSync, readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { bundleManifestSchema } from '../bundle/schema';
import { MUSE_CODE_LOCK } from '../run/muse-code-lock';
import { chooseAgent } from './discover';
import { fakeHost } from './fake-host';
import { main } from './main';
import {
  createCliContext,
  fakeSandboxProvider,
  tempDirFixture,
} from './test-utils/cli-harness';

const temp = tempDirFixture('agentpicks-follow-version-');
const RELEASES =
  'https://api.github.com/repos/google-antigravity/antigravity-cli/releases';
const CHANNEL = 'https://api.meta.ai/muse-code/channels/muse-stable';
const MANIFEST = 'https://muse.example/manifest.json';
const AGY = '9.3.0';
const MUSE = '9.4.0-R1234.5';
const ARTIFACTS = {
  'meta.json': '{"exitCode":0,"wallSec":12.5}',
  'transcript.jsonl': `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })}\n${JSON.stringify({ payload_type: 'run.terminal.completed', payload: { terminal: 'completed', text: 'Done.' } })}\n`,
};

const githubRelease = (tag: string, digest: string | null) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: ['agy_cli_linux_x64.tar.gz', 'agy_cli_linux_arm64.tar.gz'].map(
    (name) => ({
      name,
      size: 4242,
      digest: digest && `sha256:${digest}`,
      browser_download_url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${tag}/${name}`,
    }),
  ),
});
const museBuild = (file: string) => ({
  url: `https://lookaside.example/muse/?channel=muse&version=${MUSE}&file=${file}`,
  checksum: 'e'.repeat(64),
  size: 5151,
});

/** Stubs the global fetch with each URL's JSON; any other URL answers 404. */
function stubVendors(answers: Record<string, unknown>): string[] {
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

// A run records each release it checks for the rest of the process, so each test's host has its own version.
const HOSTS = {
  antigravity: (version = AGY) =>
    fakeHost({
      commands: { agy: `${version}\n` },
      env: { GEMINI_API_KEY: 'AIza-customer-key-0000' },
    }),
  muse: (version = MUSE) =>
    fakeHost({
      commands: { muse: `Muse Code ${version.split('-')[0]} (${version})` },
      env: { META_API_KEY: 'meta-key-0000000000' },
    }),
};

async function selfRun(host: keyof typeof HOSTS, version?: string) {
  const fake = fakeSandboxProvider({ artifacts: ARTIFACTS });
  const created = vi.spyOn(fake.provider, 'create');
  const ctx = createCliContext({
    io: HOSTS[host](version),
    cwd: temp.dir(),
    provider: fake.provider,
    stdinIsTerminal: true,
  });
  const code = await main(
    [
      'run',
      '--no-upload',
      '--from',
      'error-tracking',
      '--stack',
      'nextjs',
      '--out',
      'out',
    ],
    ctx,
  );
  return { code, ctx, fake, created };
}

const manifest = () => {
  const [runId] = readdirSync(temp.path('out')).filter(
    (name) => !name.startsWith('.'),
  );
  return bundleManifestSchema.parse(
    JSON.parse(readFileSync(temp.path('out', runId!, 'manifest.json'), 'utf8')),
  );
};

describe("a self-run of a binary agent at the host's version", () => {
  it("installs the Antigravity CLI's GitHub build of that version, checked by size, SHA-256 and --version, and records it", async () => {
    const asked = stubVendors({
      [`${RELEASES}/tags/${AGY}`]: githubRelease(AGY, 'f'.repeat(64)),
    });
    const { code, ctx, fake } = await selfRun('antigravity');
    expect(code, [...ctx.lines, ...ctx.errors].join('\n')).toBe(0);
    expect(asked).toEqual([`${RELEASES}/tags/${AGY}`]);
    const install = fake.written.get(
      '/opt/agent-picks/install-agent-version.sh',
    )!;
    expect(install).toContain(
      `x86_64) url='https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY}/agy_cli_linux_x64.tar.gz'; size=4242; sha256=${'f'.repeat(64)} ;;`,
    );
    expect(install).toContain('sha256sum -c -');
    expect(install).toContain(`case "$(agy --version 2>&1)" in\n  *'${AGY}'*`);
    expect(fake.written.get('/opt/agent-picks/setup.sh')).toBeDefined();
    expect(manifest().agent).toMatchObject({
      kind: 'antigravity',
      version: AGY,
    });
    expect(ctx.lines).toContain(
      `Agent: Antigravity CLI ${AGY} at /usr/local/bin/agy, model default (from the agent's default)`,
    );
  });

  it("installs Muse Code's muse-stable build of that version from its manifest, and records it", async () => {
    stubVendors({
      [CHANNEL]: {
        version: MUSE,
        manifest_url: MANIFEST,
        state: 'public',
      },
      [MANIFEST]: {
        version: MUSE,
        checksum_algorithm: 'sha256',
        artifacts: {
          x86_linux: museBuild('muse-x86-linux'),
          aarch64_linux: museBuild('muse-aarch64-linux'),
        },
      },
    });
    const { code, ctx, fake } = await selfRun('muse');
    expect(code, ctx.errors.join('\n')).toBe(0);
    const install = fake.written.get(
      '/opt/agent-picks/install-agent-version.sh',
    )!;
    expect(install).toContain(`size=5151; sha256=${'e'.repeat(64)} ;;`);
    expect(install).toContain(`*'${MUSE}'*) ;;`);
    expect(manifest().agent).toMatchObject({
      kind: 'muse_code',
      version: MUSE,
    });
  });

  it('refuses a version its vendor publishes no SHA-256 for before any sandbox starts', async () => {
    const [agy, muse] = ['9.3.1', '9.4.1-R1235.1'];
    stubVendors({
      [`${RELEASES}/tags/${agy}`]: githubRelease(agy, null),
      [CHANNEL]: {
        version: MUSE_CODE_LOCK.version,
        manifest_url: MANIFEST,
        state: 'public',
      },
    });
    for (const [host, version, message] of [
      [
        'antigravity',
        agy,
        `so agentpicks won't install Antigravity CLI ${agy} unchecked.`,
      ],
      [
        'muse',
        muse,
        `Meta publishes a SHA-256 for Muse Code only for its muse-stable release, ${MUSE_CODE_LOCK.version}, so agentpicks won't install Muse Code ${muse} unchecked. Use Muse Code ${MUSE_CODE_LOCK.version}, which this agentpicks release pins`,
      ],
    ] as const) {
      const { code, ctx, created } = await selfRun(host, version);
      expect(code).toBe(1);
      expect(ctx.errors.join('\n')).toContain(message);
      expect(created).not.toHaveBeenCalled();
      expect(ctx.dockerCalls).toEqual([]);
    }
  });
});

describe("Muse Code's host version", () => {
  it('reads the release Meta names when --version prints one, and the plain version otherwise', () => {
    const cases: [string, string][] = [
      ['Muse Code 1.4.25 (1.4.25-R9361.1)', '1.4.25-R9361.1'],
      ['1.4.28-R10562.1\n', '1.4.28-R10562.1'],
      // No whole release named: the plain version, which no vendor build matches, so a run refuses it.
      ['Muse Code 1.4.25 (1.4.25-R9361)', '1.4.25'],
      ['Muse Code 1.4.25 (11.4.25-R9361.1.2)', '1.4.25'],
    ];
    for (const [output, version] of cases)
      expect(
        chooseAgent(fakeHost({ commands: { muse: output } }), {
          agent: 'muse-code',
        }),
      ).toMatchObject({ version, sandboxVersion: version });
  });
});
