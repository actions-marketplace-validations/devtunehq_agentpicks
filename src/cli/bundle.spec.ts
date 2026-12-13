/**
 * ABOUTME: Bundle writing, artifact redaction, manifest schema validation, and upload-sized
 * truncation caps (tail-trim, whole-line JSONL head-trim, oversized analysis refusal, legacy compat).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bundleArtifactSchema,
  bundleManifestSchema,
  redactionSummarySchema,
  type BundleManifest,
} from '../bundle/schema';
import { redactArtifacts } from '../run/artifact-redaction';
import type { RunArtifacts } from '../run/sandbox-run';
import { writeBundle } from './bundle';
import { completed, created, stubFetch, TARGET, UPLOADS } from './fake-devtune';
import { hex64, tempDirFixture } from './test-utils/cli-harness';
import {
  readBundle,
  UPLOAD_ARTIFACT_BYTE_LIMITS,
  uploadBundle,
} from './upload';

const RUN_ID = '0b9b8c1e-6f1c-4c55-9c2e-3f7d1f0a2b4c';
const LIMIT = UPLOAD_ARTIFACT_BYTE_LIMITS.other;
const MANIFEST: Omit<BundleManifest, 'artifacts' | 'bundleVersion'> = {
  runId: RUN_ID,
  runner: { name: '@devtune/agentpicks', version: '0.1.0' },
  agent: { kind: 'claude_code', version: '2.1.322', model: 'opus' },
  host: { os: 'linux', arch: 'x64' },
  sandbox: {
    provider: 'docker',
    imageDigest: `sha256:${hex64('a')}`,
    egressIp: '203.0.113.7',
  },
  stack: { slug: 'nextjs', starter: 'nextjs', lockDigest: hex64('b') },
  request: {
    category: 'error-tracking',
    intent: 'add',
    prompt: 'Add error tracking.',
  },
  startedAt: '2026-11-11T12:00:00.000Z',
  finishedAt: '2026-11-11T12:07:00.000Z',
};

const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');

const tmp = tempDirFixture('agentpicks-bundle-');
let seq = 0;
afterEach(() => vi.unstubAllGlobals());

const write = (artifacts: RunArtifacts) =>
  writeBundle({
    outDir: join(tmp.dir(), `b${seq++}`),
    manifest: MANIFEST,
    artifacts,
    counts: new Map(),
  });

describe('redactArtifacts, writeBundle, and bundleManifestSchema', () => {
  it('masks explicit, open-rule, quoted-JSON, and agent-written secrets while keeping non-secret fields', () => {
    const secret = 'sk-ant-api03-abcdefghijklmnop';
    const explicit = redactArtifacts(
      {
        'transcript.jsonl': `{"note":"key=${secret}"}\n{"note":"again ${secret}"}`,
        'agent.err': 'already [redacted]',
      },
      [secret],
    );
    expect(Object.values(explicit.artifacts).join('')).not.toContain(secret);
    expect(explicit.counts).toEqual(
      new Map([
        ['transcript.jsonl', 2],
        ['agent.err', 0],
      ]),
    );

    const token = `ghp_${'a1B2c3D4e5'.repeat(3)}abcdef`;
    const key =
      '-----BEGIN PRIVATE KEY-----\nMIIEvQ\nAbCd\n-----END PRIVATE KEY-----';
    const open = redactArtifacts(
      {
        'diff.patch': `+const client = new Octokit({ auth: '${token}' });\n+${key}\n`,
        'manifests.txt': 'postgres://app:hunter22@db:5432/app',
      },
      [],
    );
    expect(open.artifacts['diff.patch']).toBe(
      "+const client = new Octokit({ auth: '[redacted]' });\n+[redacted]\n[redacted]\n[redacted]\n[redacted]\n",
    );
    expect(open.counts.get('diff.patch')).toBe(5);
    expect(open.artifacts['manifests.txt']).toBe(
      'postgres://app:[redacted]@db:5432/app',
    );

    const kept = {
      'transcript.jsonl':
        '{"type":"assistant","message":{"usage":{"input_tokens":12,"output_tokens":340}}}',
      'diff.patch':
        '+SENTRY_AUTH_TOKEN=\ndiff --git a/.gitignore b/.gitignore\n+  authToken: process.env.SENTRY_AUTH_TOKEN,',
      'deps.txt':
        '/work/app/node_modules/eslint-visitor-keys:eslint-visitor-keys@4.2.1\n/work/app/node_modules/jsonwebtoken:jsonwebtoken@9.0.2',
    } as const;
    expect(redactArtifacts(kept, []).artifacts).toEqual(kept);

    const quoted = 'abc"defghi123456789';
    const nestedTranscript = (value: string) =>
      [
        JSON.stringify({
          type: 'user',
          content: [
            {
              type: 'tool_result',
              content: JSON.stringify({ value, note: 'é "kept"' }),
            },
          ],
        }),
        JSON.stringify({
          type: 'user',
          content: JSON.stringify({ result: JSON.stringify({ value }) }),
        }),
      ].join('\n');
    const qRes = redactArtifacts(
      {
        'diff.patch': `+++ b/.env.local\n+AUTH_SECRET='${quoted}'\n`,
        'transcript.jsonl': nestedTranscript(quoted),
      },
      [],
    );
    expect(qRes.artifacts['transcript.jsonl']).toBe(
      nestedTranscript('[redacted]'),
    );
    expect(qRes.artifacts['diff.patch']).toBe(
      "+++ b/.env.local\n+AUTH_SECRET='[redacted]'\n",
    );

    const envSecret = 'q8XvN2pLr7Tk4WbY9mZc3HdF6sJa1GeU';
    const written = redactArtifacts(
      {
        'transcript.jsonl': [
          JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  name: 'Write',
                  input: {
                    file_path: '/work/app/.env.local',
                    content: `# Auth.js\nAUTH_SECRET=${envSecret}\nAUTH_URL=http://localhost:3000\n`,
                  },
                },
              ],
              usage: { input_tokens: 1234, output_tokens: 56 },
            },
          }),
          JSON.stringify({ type: 'user', content: `${envSecret}\n` }),
        ].join('\n'),
        'diff.patch': `diff --git a/.env.local b/.env.local\n+AUTH_SECRET=${envSecret}\n`,
        'source-files.json': JSON.stringify({
          files: [
            { path: '.env.local', content: `AUTH_SECRET="${envSecret}"\n` },
          ],
        }),
        'agent.err': `warning: secret ${envSecret} is weak\n`,
      },
      [],
    );
    for (const name of [
      'transcript.jsonl',
      'diff.patch',
      'source-files.json',
      'agent.err',
    ] as const) {
      expect(written.artifacts[name], name).not.toContain(envSecret);
      expect(written.counts.get(name), name).toBeGreaterThan(0);
    }
    expect(written.artifacts['transcript.jsonl']).toContain(
      '"input_tokens":1234',
    );
    expect(written.artifacts['transcript.jsonl']).toContain(
      'AUTH_URL=http://localhost:3000',
    );
  });

  it('writes complete bundles atomically, rejects invalid manifests, and validates stack/repository rules', async () => {
    const written = await writeBundle({
      outDir: tmp.dir(),
      manifest: MANIFEST,
      artifacts: { 'meta.json': '{"exitCode":0}', 'transcript.jsonl': 'é\n' },
      counts: new Map([
        ['transcript.jsonl', 2],
        ['agent.err', 1],
      ]),
    });
    expect(written.dir).toBe(join(tmp.dir(), RUN_ID));
    expect(readdirSync(tmp.dir())).toEqual([RUN_ID]);
    const manifest = bundleManifestSchema.parse(
      JSON.parse(readFileSync(join(written.dir, 'manifest.json'), 'utf8')),
    );
    expect(manifest.artifacts).toEqual([
      { name: 'meta.json', bytes: 14, sha256: sha256('{"exitCode":0}') },
      { name: 'transcript.jsonl', bytes: 3, sha256: sha256('é\n') },
    ]);
    expect(
      redactionSummarySchema.parse(
        JSON.parse(readFileSync(join(written.dir, 'redactions.json'), 'utf8')),
      ),
    ).toEqual({
      bundleVersion: 1,
      total: 2,
      byArtifact: { 'transcript.jsonl': 2 },
    });

    await expect(
      writeBundle({
        outDir: join(tmp.dir(), 'bad'),
        manifest: {
          ...MANIFEST,
          sandbox: { ...MANIFEST.sandbox, imageDigest: '' },
        },
        artifacts: { 'meta.json': '{}' },
        counts: new Map(),
      }),
    ).rejects.toThrow();
    expect(readdirSync(tmp.dir())).toEqual([RUN_ID]);

    const { stack: _s, ...rest } = MANIFEST;
    const full = (part: Record<string, unknown>) => ({
      bundleVersion: 1,
      ...rest,
      ...part,
      artifacts: [],
    });
    const REPO = {
      remoteUrl: 'https://github.com/acme/app.git',
      commit: 'a'.repeat(40),
    };
    expect(
      bundleManifestSchema.parse(full({ repository: REPO })).repository,
    ).toEqual(REPO);
    expect(() =>
      bundleManifestSchema.parse(
        full({ repository: { ...REPO, remoteUrl: null } }),
      ),
    ).not.toThrow();
    for (const part of [{ stack: MANIFEST.stack, repository: REPO }, {}])
      expect(() => bundleManifestSchema.parse(full(part))).toThrow(
        /a stack or a repository, not both/,
      );
    for (const remoteUrl of [
      'https://user:token@github.com/acme/app.git',
      'https::https://user:SECRET@host.example/repo',
      'https://host.example/repo?private_token=abc',
      'https://host.example/repo#x',
      'user@host.example:repo',
    ])
      expect(() =>
        bundleManifestSchema.parse(
          full({ repository: { ...REPO, remoteUrl } }),
        ),
      ).toThrow(/a remote URL is its host and path alone/);
    expect(() =>
      bundleManifestSchema.parse(
        full({ repository: { ...REPO, commit: 'abc1234' } }),
      ),
    ).toThrow();
  });
});

describe('upload-sized bundle caps', () => {
  it('trims tail logs, preserves exact/post-redaction/under-limit bytes, trims JSONL heads, and refuses oversized analysis artifacts', async () => {
    const line = `${'é'.repeat((1024 * 1024 - 2) / 2)}!\n`;
    const kept = `${line.repeat(49)}last diagnostic\n`;
    const original = `first diagnostic\n${line}${kept}`;
    const bundle = readBundle((await write({ 'mitm.log': original })).dir);
    expect(bundle.contents.get('mitm.log')?.toString()).toBe(kept);
    expect(bundle.manifest.artifacts).toEqual([
      {
        name: 'mitm.log',
        bytes: Buffer.byteLength(kept),
        sha256: sha256(kept),
        truncation: {
          originalBytes: Buffer.byteLength(original),
          keptBytes: Buffer.byteLength(kept),
        },
      },
    ]);
    const url = 'https://storage.test/mitm.log';
    const calls = stubFetch({
      [`POST ${UPLOADS}`]: [
        created(MANIFEST.runId, ['mitm.log'], { 'mitm.log': url }),
      ],
      [`POST ${UPLOADS}/${MANIFEST.runId}/complete`]: [
        completed(MANIFEST.runId),
      ],
    });
    await expect(uploadBundle(bundle, TARGET)).resolves.toMatchObject({
      sent: 1,
    });
    expect(calls[1]?.body).toBe(kept);

    const exactText = 'x'.repeat(LIMIT);
    expect(
      readBundle((await write({ 'agent.err': exactText })).dir).manifest
        .artifacts[0],
    ).toEqual({ name: 'agent.err', bytes: LIMIT, sha256: sha256(exactText) });

    const { artifacts: masked } = redactArtifacts(
      { 'mitm.log': '12345678\n' },
      ['12345678'],
    );
    const post = readBundle(
      (
        await write({
          'mitm.log': `${'x'.repeat(LIMIT - 10)}\n${masked['mitm.log']}`,
        })
      ).dir,
    );
    expect(post.contents.get('mitm.log')?.toString()).toBe('[redacted]\n');
    expect(post.manifest.artifacts[0]).toMatchObject({
      truncation: { originalBytes: LIMIT + 2, keptBytes: 11 },
    });

    // Legacy artifact schema compatibility
    const oldArtifact = bundleArtifactSchema.pick({
      name: true,
      bytes: true,
      sha256: true,
    });
    expect(oldArtifact.parse(bundle.manifest.artifacts[0])).toEqual({
      name: 'mitm.log',
      bytes: Buffer.byteLength(kept),
      sha256: sha256(kept),
    });

    // JSONL head-trim & single oversized record dropped
    for (const name of ['requests-started.jsonl', 'llm-usage.jsonl'] as const) {
      const jLine = `${JSON.stringify({ note: 'é'.repeat(524_280) })}\n`;
      const first = '{"note":"first"}\n';
      const origJ = `${first}${jLine.repeat(51)}{"note":"last"}`;
      const keptJ = `${first}${jLine.repeat(50)}`;
      const b = readBundle((await write({ [name]: origJ })).dir);
      const actual = b.contents.get(name)!.toString();
      expect(actual).toBe(keptJ);
      expect(Buffer.byteLength(actual)).toBeLessThanOrEqual(LIMIT);
      for (const l of actual.trimEnd().split('\n'))
        expect(() => JSON.parse(l)).not.toThrow();

      const over = readBundle(
        (await write({ [name]: JSON.stringify({ note: 'x'.repeat(LIMIT) }) }))
          .dir,
      );
      expect(over.contents.get(name)?.length).toBe(0);
      expect(over.manifest.artifacts[0]).toMatchObject({
        bytes: 0,
        truncation: { originalBytes: LIMIT + 11, keptBytes: 0 },
      });
    }

    // Oversized analysis artifacts refused
    for (const name of [
      'transcript.jsonl',
      'requests.jsonl',
      'diff-truncated.txt',
      'ignored-env.txt',
      'package-json.txt',
      'manifests.txt',
      'baseline-manifests.txt',
    ] as const) {
      const origA = `${'{"note":"x"}\n'.repeat(LIMIT / 13)}${'{"note":"y"}\n'.repeat(2)}`;
      const w = await write({ [name]: origA });
      expect(() => readBundle(w.dir)).toThrow(
        `DevTune takes at most ${LIMIT} for ${name}.`,
      );
    }
  });
});
