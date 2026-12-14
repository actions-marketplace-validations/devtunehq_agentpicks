/**
 * ABOUTME: Covers `uploadBundle`, `readBundle`, `agentpicks open`, and `agentpicks upload` (partial
 * resume, duplicate storage tolerance, auth/transport error redaction, bundle integrity/symlink/byte
 * limits, saved webUrl receipts, common-job routing, `--json`, and the terminal status line).
 */
import {
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { RunArtifacts } from '../run/sandbox-run';
import type { BundleSetup } from './bundle';
import { BundleError, UploadError } from './errors';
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
import { FAKE_NOW, fakeHost } from './fake-host';
import { main } from './main';
import { DEFAULT_RUNS_DIR } from './results';
import { expectNamesRun } from './suggested-command';
import {
  createCliContext,
  hex64,
  tempDirFixture,
  writeTestBundle as writeHarnessBundle,
} from './test-utils/cli-harness';
import {
  readBundle,
  UPLOAD_ARTIFACT_BYTE_LIMITS,
  uploadBundle,
} from './upload';

const RUN_ID = '0f9d5a8e-5d1c-4b8e-9a43-3c1f0e6b7a21';
const SECOND_RUN = 'ffffffff-5d1c-4b8e-9a43-3c1f0e6b7a21';
const ARTIFACTS = {
  'meta.json': '{"exitCode":0}',
  'transcript.jsonl': '{"type":"result"}\n',
  'diff.patch': '+Sentry.init()\n',
};
const NAMES = Object.keys(ARTIFACTS);
const signed = (name: string) =>
  `https://storage.test/object/upload/sign/self-run/${name}?token=t-${name}`;
const ALL_SIGNED = {
  'meta.json': signed('meta.json'),
  'transcript.jsonl': signed('transcript.jsonl'),
  'diff.patch': signed('diff.patch'),
};
const PAGE = `https://devtune.test/home/team/projects/demo/agent-picks/runs/t/${RUN_ID}`;
const SECOND_PAGE = PAGE.replace(RUN_ID, SECOND_RUN);
const WEB_ENV = { DEVTUNE_API_BASE_URL: TARGET.baseUrl };
const DEV_ENV = { ...WEB_ENV, DEVTUNE_API_KEY: TARGET.apiKey };

const ERROR_TRACKING_COPY = {
  id: '1a000000-0000-4000-8000-000000000002',
  slug: 'error-tracking-copy',
  name: 'Error tracking',
  kind: 'copy',
  common_job: 'error-tracking',
  snapshot_digest: hex64('b'),
  requests: {},
  tools: [],
  own_tool_key: null,
  competitor_tool_keys: [],
  environments: [],
  agent_models: [],
  building_blocks: null,
};

const tmp = tempDirFixture('agentpicks-upload-');

const writeTestBundle = (
  outDir: string,
  runId = RUN_ID,
  artifacts: RunArtifacts = ARTIFACTS,
  setup?: BundleSetup,
) =>
  writeHarnessBundle(outDir, runId, artifacts, {
    version: '2.1.322',
    runnerVersion: '0.1.0',
    wallSec: 300,
    earlyStop: null,
    setup,
  });

function cli(env: Record<string, string> = {}, now = FAKE_NOW) {
  const openBrowser = vi.fn(async (_url: string) => {});
  const ctx = Object.assign(
    createCliContext({
      io: { ...fakeHost({ env }), now: () => now },
      cwd: tmp.dir(),
    }),
    { openBrowser },
  );
  return { ctx, lines: ctx.lines, errors: ctx.errors, openBrowser };
}

function completedWithPage(runId: string, web_url: string) {
  const reply = completed(runId);
  return {
    ...reply,
    body: { ...reply.body, data: { ...reply.body.data, web_url } },
  };
}

describe('uploadBundle & readBundle', () => {
  it('uploads, resumes partial runs, tolerates duplicate storage, skips completed runs, redacts errors, and checks integrity', async () => {
    const dir = await writeTestBundle(tmp.dir());
    const calls = stubFetch({
      [`POST ${UPLOADS}`]: [created(RUN_ID, NAMES, ALL_SIGNED)],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    await expect(uploadBundle(readBundle(dir), TARGET)).resolves.toEqual({
      runId: RUN_ID,
      statusUrl: `${UPLOADS}/${RUN_ID}`,
      webUrl: null,
      sent: 3,
      analysis: 'pending',
    });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${UPLOADS}`,
      `PUT ${ALL_SIGNED['meta.json']}`,
      `PUT ${ALL_SIGNED['transcript.jsonl']}`,
      `PUT ${ALL_SIGNED['diff.patch']}`,
      `POST ${UPLOADS}/${RUN_ID}/complete`,
    ]);
    for (const c of calls)
      expect(c.headers.Authorization).toBe(
        c.method === 'PUT' ? undefined : `Bearer ${TARGET.apiKey}`,
      );

    // Partial resume
    const resCalls = stubFetch({
      [`POST ${UPLOADS}`]: [
        created(RUN_ID, NAMES, ALL_SIGNED),
        created(RUN_ID, NAMES, {
          'transcript.jsonl': ALL_SIGNED['transcript.jsonl'],
          'diff.patch': ALL_SIGNED['diff.patch'],
        }),
      ],
      [`PUT ${ALL_SIGNED['meta.json']}`]: [{ status: 200, body: {} }],
      [`PUT ${ALL_SIGNED['transcript.jsonl']}`]: [
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('read ECONNRESET'), {
            code: 'ECONNRESET',
          }),
        }),
      ],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    await expect(uploadBundle(readBundle(dir), TARGET)).rejects.toThrow(
      UploadError,
    );
    expect(resCalls.some((c) => c.url.endsWith('/complete'))).toBe(false);
    await expect(uploadBundle(readBundle(dir), TARGET)).resolves.toMatchObject({
      runId: RUN_ID,
      sent: 2,
    });

    // Duplicate (409 inside 400) & already completed
    stubFetch({
      [`POST ${UPLOADS}`]: [created(RUN_ID, NAMES, ALL_SIGNED)],
      [`PUT ${ALL_SIGNED['meta.json']}`]: [
        {
          status: 400,
          body: { statusCode: '409', error: 'Duplicate', message: 'exists' },
        },
      ],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    await expect(uploadBundle(readBundle(dir), TARGET)).resolves.toMatchObject({
      sent: 2,
    });
    const doneCalls = stubFetch({
      [`POST ${UPLOADS}`]: [created(RUN_ID, NAMES, {}, 'completed')],
    });
    await expect(uploadBundle(readBundle(dir), TARGET)).resolves.toMatchObject({
      sent: 0,
    });
    expect(doneCalls).toHaveLength(1);

    // 401 login hint + key-redacted transport error
    stubFetch({
      [`POST ${UPLOADS}`]: [
        {
          status: 401,
          body: {
            error: 'unauthorized',
            message: 'Invalid or missing API key',
            status: 401,
          },
        },
      ],
    });
    await expect(uploadBundle(readBundle(dir), TARGET)).rejects.toThrow(
      new UploadError(
        'Invalid or missing API key. Run agentpicks login, or set DEVTUNE_API_KEY.',
        { status: 401 },
      ),
    );
    stubFetch({
      [`POST ${UPLOADS}`]: [
        new TypeError(`invalid header value Bearer ${TARGET.apiKey}`, {
          cause: Object.assign(new Error(`header ${TARGET.apiKey}`), {
            code: 'ENOTFOUND',
          }),
        }),
      ],
    });
    await expect(uploadBundle(readBundle(dir), TARGET)).rejects.toEqual(
      new UploadError(
        "Couldn't reach DevTune at https://devtune.test/api/v2 (ENOTFOUND). Check the connection and try again.",
        { transient: true },
      ),
    );

    // Setup path local-only; tampered, symlinked, or oversized artifacts refused
    const setup = {
      name: 'errors',
      path: 'examples/errors.yaml',
      from: 'error-tracking',
      id: null,
      job: 'Add error tracking',
    };
    const recorded = await writeTestBundle(tmp.dir(), RUN_ID, ARTIFACTS, setup);
    const { path: _p, ...older } = setup;
    const old = await writeTestBundle(tmp.dir(), SECOND_RUN, ARTIFACTS, older);
    expect(readBundle(recorded).setup).toEqual(setup);
    expect(readBundle(old).setup).toEqual(older);
    const sCalls = stubFetch({
      [`POST ${UPLOADS}`]: [created(RUN_ID, NAMES, ALL_SIGNED)],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    await uploadBundle(readBundle(recorded), TARGET);
    for (const c of sCalls)
      expect(c.body ?? '').not.toContain('examples/errors.yaml');

    writeFileSync(join(recorded, 'artifacts/diff.patch'), '+changed\n');
    expect(() => readBundle(recorded)).toThrow(BundleError);

    const target = tmp.write('elsewhere.patch', ARTIFACTS['diff.patch']);
    rmSync(join(old, 'artifacts/diff.patch'));
    symlinkSync(target, join(old, 'artifacts/diff.patch'));
    expect(() => readBundle(old)).toThrow(BundleError);

    const big = await writeTestBundle(tmp.dir(), RUN_ID, {
      ...ARTIFACTS,
      'diff.patch': '+'.repeat(UPLOAD_ARTIFACT_BYTE_LIMITS['diff.patch'] + 1),
    });
    expect(() => readBundle(big)).toThrow(
      /takes at most 800000 for diff\.patch/,
    );
  });
});

describe('agentpicks open & upload CLI', () => {
  it('opens saved pages, ignores cross-origin URLs, redacts URL passwords, routes common jobs, and emits upload --json', async () => {
    const root = tmp.path('custom bundles');
    const one = await writeTestBundle(root);
    const two = await writeTestBundle(root, SECOND_RUN);
    await writeTestBundle(root, 'afffffff-5d1c-4b8e-9a43-3c1f0e6b7a21');
    const manifestBefore = readFileSync(join(two, 'manifest.json'), 'utf8');
    const calls = stubFetch({
      [`POST ${UPLOADS}`]: [
        created(RUN_ID, NAMES, {}),
        created(SECOND_RUN, NAMES, {}),
      ],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completedWithPage(RUN_ID, PAGE)],
      [`POST ${UPLOADS}/${SECOND_RUN}/complete`]: [
        completedWithPage(SECOND_RUN, SECOND_PAGE),
      ],
    });
    expect(await main(['upload', one], cli(DEV_ENV).ctx)).toBe(0);
    expect(await main(['upload', two], cli(DEV_ENV, FAKE_NOW + 1).ctx)).toBe(0);
    expect(readFileSync(join(two, 'manifest.json'), 'utf8')).toBe(
      manifestBefore,
    );
    const beforeOpen = calls.length;

    const sel = cli(WEB_ENV);
    expect(
      await main(['open', RUN_ID.slice(0, 8), '--dir', root], sel.ctx),
    ).toBe(0);
    expect(sel.openBrowser).toHaveBeenCalledExactlyOnceWith(PAGE);

    const latest = cli({ ...DEV_ENV, DEVTUNE_API_KEY: 'malformed' });
    latest.openBrowser.mockRejectedValueOnce(new Error('no browser'));
    expect(await main(['open', '--dir', root], latest.ctx)).toBe(0);
    expect(latest.openBrowser).toHaveBeenCalledExactlyOnceWith(SECOND_PAGE);
    expect(calls).toHaveLength(beforeOpen);

    // Different-origin ignored; completed retry saves web_url; receipt validation & password redaction
    const defRoot = tmp.path(DEFAULT_RUNS_DIR);
    const d1 = await writeTestBundle(defRoot);
    const d2 = await writeTestBundle(defRoot, SECOND_RUN);
    const existing = created(RUN_ID, NAMES, {}, 'completed');
    stubFetch({
      [`POST ${UPLOADS}`]: [
        {
          ...existing,
          body: {
            ...existing.body,
            data: { ...existing.body.data, web_url: PAGE },
          },
        },
        created(SECOND_RUN, NAMES, {}),
      ],
      [`POST ${UPLOADS}/${SECOND_RUN}/complete`]: [
        completedWithPage(SECOND_RUN, 'https://other.test/run'),
      ],
    });
    expect(await main(['upload', d1], cli(DEV_ENV).ctx)).toBe(0);
    expect(await main(['upload', d2], cli(DEV_ENV, FAKE_NOW + 1).ctx)).toBe(0);
    expect(existsSync(join(d2, '.devtune-upload.json'))).toBe(false);
    const opened = cli(WEB_ENV);
    expect(await main(['open'], opened.ctx)).toBe(0);
    expect(opened.openBrowser).toHaveBeenCalledExactlyOnceWith(PAGE);

    const password = 'hunter2-secret-0007';
    const bad = cli({
      DEVTUNE_API_BASE_URL: `https://dev:${password}@devtune.test/api/v2`,
    });
    expect(await main(['open'], bad.ctx)).toBe(1);
    expect(bad.errors.join('\n')).not.toContain(password);
    expect(bad.openBrowser).not.toHaveBeenCalled();

    for (const [webUrl, expected] of [
      [' HTTPS://DEVTUNE.AI:443/home/../run\n', 'https://devtune.ai/run'],
      ['blob:https://devtune.ai/run', null],
      ['not a url', null],
    ] as const) {
      writeFileSync(
        join(d1, '.devtune-upload.json'),
        JSON.stringify({ runId: RUN_ID, uploadedAt: FAKE_NOW, webUrl }),
      );
      const c = cli();
      expect(await main(['open'], c.ctx)).toBe(expected ? 0 : 1);
      if (expected)
        expect(c.openBrowser).toHaveBeenCalledExactlyOnceWith(expected);
      else expect(c.openBrowser).not.toHaveBeenCalled();
    }

    // Common-job routing & upload --json (warnings, mixed refusal, --verbose refusal)
    tmp.write(
      'agentpicks/error-tracking.yaml',
      `id: ${ERROR_TRACKING_COPY.id}\nfrom: error-tracking\ntools: {own: sentry}\nstacks: [nextjs]\n`,
    );
    const r1 = await writeTestBundle(tmp.path('r1'));
    const c1 = stubFetch({
      [`POST ${UPLOADS}`]: [created(RUN_ID, NAMES, {})],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    expect(await main(['upload', r1], cli(DEV_ENV).ctx)).toBe(0);
    expect(JSON.parse(c1[0]!.body!).request.category).toBe('error-tracking');

    const r2 = await writeTestBundle(tmp.path('r2'), RUN_ID, ARTIFACTS, {
      name: 'error-tracking',
      from: 'error-tracking',
      id: null,
      job: 'Add error tracking',
    });
    stubFetch({
      [`GET ${SETUPS}`]: [setupList([ERROR_TRACKING_COPY])],
      [`POST ${UPLOADS}`]: [created(RUN_ID, NAMES, {})],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    const jWarn = cli(DEV_ENV);
    expect(await main(['upload', r2, '--json'], jWarn.ctx)).toBe(0);
    const warn = JSON.parse(jWarn.lines.join('\n')).bundles[0].warning;
    expectNamesRun(warn, r2);
    expect(warn).toContain('error-tracking-setup');

    const mixRoot = tmp.path('r3');
    const m1 = await writeTestBundle(mixRoot);
    const m2 = await writeTestBundle(mixRoot, SECOND_RUN);
    stubFetch({
      [`POST ${UPLOADS}`]: [
        created(RUN_ID, NAMES, {}),
        refused(409, 'run_exists', 'DevTune already holds this run.'),
      ],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completedWithPage(RUN_ID, PAGE)],
    });
    const jMix = cli(DEV_ENV);
    expect(await main(['upload', mixRoot, '--json'], jMix.ctx)).toBe(1);
    expect(jMix.errors).toEqual([]);
    expect(JSON.parse(jMix.lines[0]!)).toMatchObject({
      bundles: [
        { dir: m1, uploaded: true, runId: RUN_ID, webUrl: PAGE, reason: null },
        {
          dir: m2,
          uploaded: false,
          runId: null,
          reason: expect.stringContaining('DevTune already holds this run.'),
        },
      ],
    });
    expect(
      await main(
        ['upload', tmp.dir(), '--json', '--verbose'],
        cli(DEV_ENV).ctx,
      ),
    ).toBe(1);
  });

  it('shows each bundle on a terminal status line while it uploads, with its place in a batch, around the lines piped upload prints, and none with --json', async () => {
    const root = tmp.path('progress');
    // Sorted between RUN_ID and SECOND_RUN, as upload takes a directory's bundles in name order.
    const MIDDLE_RUN = 'a7c3e2d1-5d1c-4b8e-9a43-3c1f0e6b7a21';
    const upload = async (
      runs: string[],
      terminal: boolean,
      flags: string[] = [],
    ) => {
      rmSync(root, { recursive: true, force: true });
      for (const runId of runs) await writeTestBundle(root, runId);
      // Every bundle but SECOND_RUN uploads; DevTune refuses SECOND_RUN as already held.
      stubFetch({
        [`POST ${UPLOADS}`]: runs.map((runId) =>
          runId === SECOND_RUN
            ? refused(409, 'run_exists', 'DevTune already holds this run.')
            : created(runId, NAMES, {}),
        ),
        ...Object.fromEntries(
          runs.map((runId) => [
            `POST ${UPLOADS}/${runId}/complete`,
            [completedWithPage(runId, PAGE.replace(RUN_ID, runId))],
          ]),
        ),
      });
      const events: string[] = [];
      const { ctx } = cli(DEV_ENV);
      const code = await main(['upload', root, ...flags], {
        ...ctx,
        out: (line) => void events.push(`out: ${line}`),
        err: (line) => void events.push(`err: ${line}`),
        ...(terminal && {
          status: {
            write: (text) => void events.push(`status: ${text}`),
            columns: () => 120,
          },
        }),
      });
      return { code, events };
    };
    const CLEAR = '\r\x1b[2K';
    const uploading = (runId: string, details: string) => [
      `status: ${CLEAR}  Uploading run ${runId.slice(0, 8)} (${details}) (0:00)`,
      `status: ${CLEAR}`,
    ];
    const uploaded = (runId: string, size: string) => [
      `out:   Uploaded run ${runId.slice(0, 8)} (${size}) to DevTune; analysis pending.`,
      `out:   View in DevTune: ${PAGE.replace(RUN_ID, runId)}`,
    ];

    const batch = [RUN_ID, MIDDLE_RUN, SECOND_RUN];
    const piped = await upload(batch, false);
    expect(piped.code).toBe(1);
    const size = piped.events[0]!.match(/\((.*)\) to DevTune/)![1]!;
    // Piped output is byte for byte what it was before the status line named a bundle's place.
    expect(piped.events).toEqual([
      ...uploaded(RUN_ID, size),
      ...uploaded(MIDDLE_RUN, size),
      'err: DevTune already holds this run.',
      expect.stringMatching(/^err: Bundle kept in .+ to upload it later\.$/),
      'out: 2 of 3 bundles uploaded to DevTune.',
    ]);
    const terminal = await upload(batch, true);
    expect(terminal.code).toBe(piped.code);
    expect(terminal.events.filter((e) => !e.startsWith('status: '))).toEqual(
      piped.events,
    );
    expect(terminal.events).toEqual([
      ...uploading(RUN_ID, `1 of 3, ${size}`),
      ...piped.events.slice(0, 2),
      ...uploading(MIDDLE_RUN, `2 of 3, ${size}`),
      ...piped.events.slice(2, 4),
      ...uploading(SECOND_RUN, `3 of 3, ${size}`),
      ...piped.events.slice(4),
    ]);
    // --verbose prints no size, so the status line names the place alone.
    expect(
      (await upload(batch, true, ['--verbose'])).events.filter((e) =>
        e.includes('Uploading run'),
      ),
    ).toEqual([
      uploading(RUN_ID, '1 of 3')[0],
      uploading(MIDDLE_RUN, '2 of 3')[0],
      uploading(SECOND_RUN, '3 of 3')[0],
    ]);

    // One bundle names no place in a batch.
    const single = await upload([RUN_ID], false);
    expect(single).toEqual({ code: 0, events: uploaded(RUN_ID, size) });
    expect(await upload([RUN_ID], true)).toEqual({
      code: 0,
      events: [...uploading(RUN_ID, size), ...single.events],
    });

    // --json prints its one object and no status line, on a terminal or not.
    const json = await upload(batch, false, ['--json']);
    expect(await upload(batch, true, ['--json'])).toEqual(json);
    expect(json.events).toHaveLength(1);
  });
});
