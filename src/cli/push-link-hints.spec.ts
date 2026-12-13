/**
 * ABOUTME: Verifies `push`, `pull`, `run`, and `upload` path hints, interactive conflict menus
 * (replace/new/skip, multi-file skip, `--json` never prompting, custom own-job conflicts), symlink
 * guards on parent folders, multi-copy disambiguation, and deleted-job upload hints.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import { CATEGORY_TOOLS } from '../catalogue/category-tools.generated';
import { findSetup } from '../setup/files';
import { templateContent } from '../setup/template';
import {
  completed,
  created,
  savedSetup,
  SETUPS,
  setupList,
  stubFetch,
  UPLOADS,
} from './fake-devtune';
import { fakeHost } from './fake-host';
import type { MenuQuestion } from './init-menu';
import { main } from './main';
import { PUSH_CHOICES, type PushChoice } from './push-command';
import {
  expectNamesRun,
  suggestedCommand,
  suggestedCommands,
} from './suggested-command';
import {
  CLAUDE_CMD,
  createCliContext,
  errorTrackingCopySetup,
  fakeSandboxProvider,
  hex64,
  NEXTJS_ENV,
  signedInHost,
  TEST_KEY,
  gitRepoFixture,
} from './test-utils/cli-harness';

const COPY_ID = '1a000000-0000-4000-8000-000000000002';
const YOUNGER_ID = '1a000000-0000-4000-8000-000000000003';
const JOB_ID = '1a000000-0000-4000-8000-000000000004';
const RUN_ID = '0f9d5a8e-5d1c-4b8e-9a43-3c1f0e6b7a21';
const HELD = {
  ...errorTrackingCopySetup(hex64('b'), COPY_ID),
  check: { default: true, command: null, timeout: null, files: [] },
};
const YOUNGER = {
  ...HELD,
  id: YOUNGER_ID,
  slug: 'error-tracking-copy-2',
  snapshot_digest: hex64('d'),
};
const SETUP =
  'from: error-tracking\nrequests:\n  use: Add Sentry to this app, and report its errors to Sentry.\ntools: {own: sentry}\nstacks: [nextjs]\nagents: [claude-code]\ncheck:\n  command: npm test\n  files: [package.json]\n';
const TEMPLATE = templateContent('error-tracking')!;
const OTHERS = CATEGORY_TOOLS['error-tracking']!.filter((k) => k !== 'sentry');
const UNLINKED_OBJ = {
  from: 'error-tracking',
  ...TEMPLATE,
  requests: { ...TEMPLATE.requests, use: 'Add Sentry to this app.' },
  tools: { own: 'sentry', others: OTHERS },
  stacks: ['nextjs'],
  agents: ['claude-code'],
};

const repo = gitRepoFixture('agentpicks-push-hints-', ['examples']);
const NAMES = ['error-tracking', 'add-feature-flags'];
const choicesOf = (q: MenuQuestion) => {
  const keys = q.items.map(
    (item) =>
      (Object.keys(PUSH_CHOICES) as PushChoice[]).find((k) =>
        NAMES.some((n) => PUSH_CHOICES[k](n) === item),
      )!,
  );
  return { keys, initial: keys[q.chosen[0]!] };
};

const cli = async (
  argv: string[],
  cwd = '',
  opts: { signedIn?: boolean; answers?: PushChoice[] } = {},
) => {
  const questions: MenuQuestion[] = [];
  const base = createCliContext({
    io:
      opts.signedIn === false
        ? fakeHost({
            commands: CLAUDE_CMD,
            env: { ANTHROPIC_API_KEY: TEST_KEY },
          })
        : signedInHost(),
    cwd: repo.path(cwd),
    provider: fakeSandboxProvider().provider,
    stdinIsTerminal:
      opts.answers !== undefined || opts.signedIn !== undefined ? true : true,
  });
  const ctx = opts.answers
    ? Object.assign(base, {
        interactive: true,
        menu: () => async (q: MenuQuestion) => (
          questions.push(q),
          [choicesOf(q).keys.indexOf(opts.answers!.shift()!)]
        ),
      })
    : base;
  return {
    code: await main(argv, ctx),
    lines: ctx.lines,
    errors: ctx.errors,
    questions,
  };
};

const uploadReplies = () => ({
  [`POST ${UPLOADS}`]: [created(RUN_ID, [], {})],
  [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
});
const puts = (calls: ReturnType<typeof stubFetch>) =>
  calls
    .filter((c) => c.method === 'PUT')
    .map((c) => JSON.parse(c.body!) as Record<string, unknown>);
const firstBundle = () =>
  repo.path(
    'agentpicks-runs',
    readdirSync(repo.path('agentpicks-runs')).find((n) => !n.startsWith('.'))!,
  );

async function pushes(argv: string[], cwd: string, file: string, held = true) {
  const calls = stubFetch({
    [`GET ${SETUPS}`]: [setupList(held ? [HELD] : [])],
    [`PUT ${SETUPS}`]: [savedSetup(COPY_ID, 'error-tracking-copy', hex64('c'))],
  });
  const res = await cli(argv, cwd);
  expect(res.code, res.errors.join('\n')).toBe(0);
  expect(puts(calls)).toMatchObject(
    held
      ? [{ job: COPY_ID, snapshot_digest: hex64('b') }]
      : [expect.any(Object)],
  );
  expect(parse(readFileSync(repo.path(file), 'utf8'))).toMatchObject({
    id: COPY_ID,
    synced: { setup: hex64('c') },
  });
}

async function keptUse(file: string) {
  stubFetch({});
  expect(
    (await cli(['run', file, '--only', 'use', '--no-check', '--no-upload']))
      .code,
  ).toBe(0);
  return firstBundle();
}

describe('path hints across run, upload, pull, and push', () => {
  it.each([
    [
      'outside agentpicks/ with space',
      'examples/my errors.yaml',
      '',
      'examples/my errors.yaml',
      'examples/my errors.yaml',
    ],
    [
      'outside agentpicks/ from its folder',
      'examples/my errors.yaml',
      'examples',
      'my errors.yaml',
      'my errors.yaml',
    ],
    [
      'outside colliding with agentpicks/',
      'examples/errors.yaml',
      '',
      'examples/errors.yaml',
      'examples/errors.yaml',
    ],
    [
      'outside without .yaml',
      'examples/errors',
      'examples',
      './errors',
      './errors',
    ],
    [
      'inside by relative path',
      'agentpicks/errors.yaml',
      'examples',
      '../agentpicks/errors.yaml',
      'errors',
    ],
    [
      'inside with space',
      'agentpicks/my errors.yaml',
      '',
      'my errors',
      'my errors',
    ],
  ])(
    '%s: use refusal & add hint push the exact file',
    async (_, file, cwd, given, named) => {
      repo.write(file, SETUP);
      if (!file.startsWith('agentpicks/'))
        repo.write('agentpicks/errors.yaml', SETUP);
      stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
      const use = await cli(['run', given, '--only', 'use'], cwd);
      expect(use.code).toBe(1);
      const push = suggestedCommand(use.errors.join('\n'));
      expect(push).toEqual(['push', named, '--link', '--job', COPY_ID]);

      stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])], ...uploadReplies() });
      const add = await cli(['run', given], cwd);
      expect(add.code).toBe(0);
      expect(suggestedCommand(add.lines.join('\n'))).toEqual(push);
      await pushes(push, cwd, file);
    },
  );

  it('handles signed-out run hints, kept bundle upload hints (outside/spaced/stale/moved/unlinked), and malformed YAML', async () => {
    const p = repo.write('agentpicks/errors.yaml', SETUP);
    stubFetch({});
    const run = await cli(['run', 'errors'], '', { signedIn: false });
    expect(run.code).toBe(0);
    expect(suggestedCommand(run.lines.join('\n'))).toEqual(['push', 'errors']);
    await pushes(['push', 'errors'], '', 'agentpicks/errors.yaml', false);
    const b = firstBundle();
    const linked = setupList([{ ...HELD, snapshot_digest: hex64('c') }]);
    const pushed = readFileSync(p, 'utf8');
    writeFileSync(p, pushed.replace('nextjs', 'express'));
    stubFetch({ [`GET ${SETUPS}`]: [linked] });
    expect(
      suggestedCommand((await cli(['upload', b])).errors.join('\n')),
    ).toEqual(['push', 'errors']);
    writeFileSync(p, pushed);
    const upCalls = stubFetch({
      [`GET ${SETUPS}`]: [linked],
      ...uploadReplies(),
    });
    expect((await cli(['upload', b])).code).toBe(0);
    expect(
      JSON.parse(upCalls.find((c) => c.method === 'POST')!.body!).request
        .category,
    ).toBe('error-tracking-copy');
    rmSync(b, { recursive: true, force: true });
    rmSync(p);

    // Kept use bundle outside agentpicks/ & fallback when recorded path escapes repo
    repo.write('examples/errors.yaml', SETUP);
    const dir = await keptUse('examples/errors.yaml');
    const mp = join(dir, 'manifest.json');
    const m = JSON.parse(readFileSync(mp, 'utf8'));
    const outside = mkdtempSync(join(tmpdir(), 'agentpicks-outside-'));
    try {
      writeFileSync(join(outside, 'errors.yaml'), SETUP);
      symlinkSync(outside, repo.path('linked'));
      for (const badPath of [
        relative(repo.dir(), join(outside, 'errors.yaml')),
        'linked/errors.yaml',
        undefined,
      ]) {
        writeFileSync(
          mp,
          JSON.stringify({ ...m, setup: { ...m.setup, path: badPath } }),
        );
        stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
        const r = await cli(['upload', dir]);
        expect(r.code).toBe(1);
        expectNamesRun(r.errors[0], dir);
      }
      writeFileSync(mp, JSON.stringify(m));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    await pushes(
      ['push', 'examples/errors.yaml', '--link'],
      '',
      'examples/errors.yaml',
    );
    // Stale kept use run names push & run --only use
    repo.write(
      'examples/errors.yaml',
      readFileSync(repo.path('examples/errors.yaml'), 'utf8').replace(
        'report its errors',
        'report every error',
      ),
    );
    stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
    const stale = await cli(['upload', dir]);
    expect(stale.code).toBe(1);
    expect(suggestedCommand(stale.errors.join('\n'), 'run')).toEqual([
      'run',
      'examples/errors.yaml',
      '--only',
      'use',
    ]);

    // Moved linked file on push/run (edited & clean) + unlinked pull hints + malformed YAML
    for (const [cmd, edited, flags] of [
      ['push', false, []],
      ['push', true, ['--force']],
      ['run', true, ['--force']],
    ] as const) {
      stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
      expect((await cli(['pull', 'error-tracking'])).code).toBe(0);
      const file =
        cmd === 'push' ? 'examples/moved.yaml' : 'examples/my moved.yaml';
      renameSync(repo.path('agentpicks/error-tracking.yaml'), repo.path(file));
      if (edited)
        writeFileSync(
          repo.path(file),
          readFileSync(repo.path(file), 'utf8').replace('claude-code', 'codex'),
        );
      const changed = () =>
        setupList([{ ...HELD, snapshot_digest: hex64('d') }]);
      stubFetch({ [`GET ${SETUPS}`]: [changed()] });
      const res = await cli([cmd, file]);
      expect(res.code).toBe(1);
      const pull = suggestedCommand(res.errors.join('\n'), 'pull');
      expect(pull).toEqual(['pull', file, ...flags]);
      stubFetch({ [`GET ${SETUPS}`]: [changed()] });
      expect((await cli(pull)).code).toBe(0);
      rmSync(repo.path(file));
    }
    repo.write('examples/broken.yaml', 'from: [\n');
    stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
    const broken = await cli(['pull', 'examples/broken.yaml']);
    expect(broken.code).toBe(1);
    expect(broken.errors[0]).not.toContain('linked');
    expect(findSetup('examples/errors.yaml', repo.dir())).toBe(
      repo.path('examples/errors.yaml'),
    );
  });
});

describe('conflict menus, symlinked parents, multi-copy disambiguation, and deleted-job hints', () => {
  it('handles non-TTY hints, --json never prompting, interactive replace/new/skip, custom job conflicts, and already-linked siblings', async () => {
    repo.write('agentpicks/errors.yaml', stringify(UNLINKED_OBJ));
    stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
    const ref = await cli(['push', 'errors']);
    expect(ref.code).toBe(1);
    expect(suggestedCommands(ref.errors[0]!)).toEqual([
      ['push', 'errors', '--link', '--job', COPY_ID],
      ['push', 'errors', '--new'],
    ]);

    stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
    const j = await cli(['push', 'errors', '--json'], '', {
      answers: ['replace'],
    });
    expect(j.code).toBe(1);
    expect(j.questions).toEqual([]);

    const cRep = stubFetch({
      [`GET ${SETUPS}`]: [setupList([HELD])],
      [`PUT ${SETUPS}`]: [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
      ],
    });
    const rRep = await cli(['push', 'errors'], '', { answers: ['replace'] });
    expect(rRep.code).toBe(0);
    expect(rRep.questions.map(choicesOf)).toEqual([
      { keys: ['replace', 'new', 'skip'], initial: 'skip' },
    ]);
    expect(puts(cRep)).toMatchObject([{ job: COPY_ID }]);

    // Multi-file push: skip first, replace second -> exits 1
    rmSync(repo.path('agentpicks/errors.yaml'));
    repo.write('agentpicks/a.yaml', stringify(UNLINKED_OBJ));
    repo.write('agentpicks/b.yaml', stringify(UNLINKED_OBJ));
    stubFetch({
      [`GET ${SETUPS}`]: [setupList([HELD])],
      [`PUT ${SETUPS}`]: [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
      ],
    });
    const multi = await cli(['push'], '', { answers: ['skip', 'replace'] });
    expect(multi.code).toBe(1);
    expect(multi.errors[0]).toContain('agentpicks/a.yaml');
    expect(
      parse(readFileSync(repo.path('agentpicks/b.yaml'), 'utf8')),
    ).toMatchObject({ id: COPY_ID });

    // Already-linked sibling offers only new/skip (never replace)
    stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
    const skip = await cli(['push', 'a'], '', { answers: ['skip'] });
    expect(skip.code).toBe(1);
    expect(skip.questions.map(choicesOf)).toEqual([
      { keys: ['new', 'skip'], initial: 'skip' },
    ]);
    const cNew = stubFetch({
      [`GET ${SETUPS}`]: [setupList([HELD])],
      [`PUT ${SETUPS}`]: [
        savedSetup(YOUNGER_ID, 'error-tracking-copy-2', hex64('e')),
      ],
    });
    expect((await cli(['push', 'a'], '', { answers: ['new'] })).code).toBe(0);
    expect(puts(cNew)).toMatchObject([
      { new_job: true, snapshot_digest: null },
    ]);

    // Custom own job conflict
    const ownJob = {
      id: JOB_ID,
      slug: 'job-add-feature-flags',
      name: 'Add feature flags',
      kind: 'own' as const,
      common_job: null,
      snapshot_digest: hex64('a'),
      requests: {
        add: 'Add feature flags to this app.',
        recommend: 'Recommend a feature flag service.',
        hosted: null,
        improve: null,
      },
      tools: [
        {
          tool_key: 'acme-flags',
          display_name: 'Acme Flags',
          brand_domain: 'acme.dev',
          signals: { packages: { npm: ['@acme/flags'] } },
        },
      ],
      own_tool_key: 'acme-flags',
      competitor_tool_keys: [],
      environments: [NEXTJS_ENV],
      agent_models: [{ agent: 'codex', model: 'gpt-6.2-sol' }],
      building_blocks: null,
    };
    repo.write(
      'agentpicks/flags.yaml',
      stringify({
        job: 'Add feature flags',
        requests: {
          add: 'Add feature flags to this app, behind checkout.',
          recommend: 'Recommend a feature flag service.',
        },
        tools: {
          own: {
            key: 'acme-flags',
            name: 'Acme Flags',
            domain: 'acme.dev',
            signals: { packages: { npm: ['@acme/flags'] } },
          },
        },
        stacks: ['nextjs'],
        agents: ['codex'],
      }),
    );
    stubFetch({ [`GET ${SETUPS}`]: [setupList([ownJob])] });
    expect((await cli(['push', 'flags'], '', { answers: ['skip'] })).code).toBe(
      1,
    );
    const cOwn = stubFetch({
      [`GET ${SETUPS}`]: [setupList([ownJob])],
      [`PUT ${SETUPS}`]: [
        savedSetup(YOUNGER_ID, 'job-add-feature-flags-2', hex64('e')),
      ],
    });
    expect((await cli(['push', 'flags', '--new'])).code).toBe(0);
    expect(puts(cOwn)[0]).toMatchObject({
      line: 'Add feature flags',
      new_job: true,
    });
  });

  it('guards symlinked parent folders, refuses ambiguous copies and linked-elsewhere targets, and hints on deleted jobs', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'agentpicks-outside-'));
    try {
      mkdirSync(join(outside, 'sub'));
      writeFileSync(join(outside, 'sub', 'new-err.yaml'), SETUP);
      symlinkSync(outside, repo.path('linked'));
      for (const [argv, setups] of [
        [['pull', 'linked/sub/new-err.yaml'], [HELD]],
        [['push', 'linked/sub/new-err.yaml'], []],
        [['push', 'linked/sub/new-err.yaml', '--json'], []],
        [['push', 'linked/sub/new-err.yaml', '--link'], [HELD]],
      ] as const) {
        const calls = stubFetch({
          [`GET ${SETUPS}`]: [setupList([...setups])],
        });
        expect((await cli([...argv])).code).toBe(1);
        expect(puts(calls)).toEqual([]);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }

    // Ambiguous copies & non-id --job refused; --link refuses already-linked/unreadable sibling
    repo.write('agentpicks/errors.yaml', SETUP);
    for (const argv of [
      ['push', 'errors'],
      ['push', 'errors', '--link'],
      ['push', 'errors', '--link', '--job', 'error-tracking-2'],
    ]) {
      const c = stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD, YOUNGER])] });
      expect((await cli(argv)).code).toBe(1);
      expect(puts(c)).toEqual([]);
    }
    for (const content of [
      `id: ${COPY_ID}\n${SETUP}`,
      `x-id: &link ${COPY_ID}\nid: *link\n${SETUP}`,
    ]) {
      repo.write('agentpicks/holder.yaml', content);
      const c = stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
      const res = await cli(['push', 'errors', '--link']);
      expect(res.code).toBe(1);
      expect(res.errors.join('\n')).toContain('agentpicks/holder.yaml');
      expect(puts(c)).toEqual([]);
    }
    if (process.getuid?.() !== 0) {
      const locked = repo.write(
        'agentpicks/holder.yaml',
        `id: ${COPY_ID}\n${SETUP}`,
      );
      chmodSync(locked, 0o000);
      try {
        stubFetch({ [`GET ${SETUPS}`]: [setupList([HELD])] });
        expect((await cli(['push', 'errors', '--link'])).code).toBe(1);
      } finally {
        chmodSync(locked, 0o644);
      }
    }
    rmSync(repo.path('agentpicks/holder.yaml'));

    // Deleted job upload hints for kept use and add runs
    const withUse = {
      ...HELD,
      requests: { ...HELD.requests, use: 'Add Sentry to this app.' },
    };
    stubFetch({ [`GET ${SETUPS}`]: [setupList([withUse])] });
    expect((await cli(['pull', 'error-tracking'])).code).toBe(0);
    const useDir = await keptUse('error-tracking');
    stubFetch({ [`GET ${SETUPS}`]: [setupList([YOUNGER])] });
    expect(
      suggestedCommand(
        (await cli(['upload', useDir])).errors.join('\n'),
        'run',
      ),
    ).toEqual(['run', 'error-tracking', '--only', 'use']);
    rmSync(useDir, { recursive: true, force: true });

    stubFetch({ [`GET ${SETUPS}`]: [setupList([withUse])] });
    expect((await cli(['run', 'error-tracking', '--no-upload'])).code).toBe(0);
    const addDir = firstBundle();
    stubFetch({ [`GET ${SETUPS}`]: [setupList([YOUNGER])] });
    const upAdd = await cli(['upload', addDir]);
    expect(suggestedCommand(upAdd.errors.join('\n'))).toEqual([
      'push',
      'error-tracking',
      '--new',
    ]);
    expect(suggestedCommand(upAdd.errors.join('\n'), 'run')).toEqual([
      'run',
      'error-tracking',
    ]);
  });
});
