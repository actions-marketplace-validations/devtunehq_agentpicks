/**
 * ABOUTME: Setup resolution, JSON schema parity, CLI docs YAML validation, version notes,
 * success-check listed files, 0.15.0 `finish_line` compatibility, and worktree `gitRoot`.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { findCategoryRequests } from '../catalogue/categories';
import { gradeWorkingCall } from '../run/test-keys';
import { gitRoot } from './files';
import { NEVER_PATTERN, resolveSetup, type ResolvedSetup } from './resolve';
import {
  CHECK_FILE_PATH_MAX,
  CHECK_FILES_MAX,
  CONFIG_NAME_MESSAGE,
  PACKAGE_NAME_MESSAGE,
  PATTERN_MESSAGE,
} from './rules';
import {
  newerFieldsNote,
  setupFileSchema,
  setupJsonSchema,
  type SetupFile,
} from './schema';

const PACKAGE_ROOT = join(__dirname, '../..');
const ERROR_TRACKING = findCategoryRequests('error-tracking')!;

function resolved(name: string, file: unknown): ResolvedSetup {
  const result = resolveSetup(name, setupFileSchema.parse(file));
  expect(result.problems).toEqual([]);
  if (!('setup' in result)) throw new Error('expected setup');
  return result.setup;
}
const problems = (file: unknown) =>
  resolveSetup('broken', setupFileSchema.parse(file)).problems;

const FLAGS: SetupFile['tools'] = {
  own: {
    key: 'acme-flags',
    name: 'Acme Flags',
    domain: 'acme.dev',
    signals: {
      packages: { npm: ['@acme/flags', '@acme/'], pypi: ['acme_flags'] },
      configNames: ['ACME_FLAGS_KEY', 'api.acme.dev'],
    },
  },
  competitors: [
    {
      key: 'launchdarkly',
      name: 'LaunchDarkly',
      signals: { packages: { npm: ['launchdarkly-node-server-sdk'] } },
    },
  ],
};

describe('resolveSetup', () => {
  it('inherits from category, detects custom edits/omissions, builds early-stop patterns, and validates rules', () => {
    expect(
      resolved('errors', { from: 'error-tracking', stacks: ['nextjs'] }),
    ).toMatchObject({
      name: 'errors',
      from: 'error-tracking',
      category: ERROR_TRACKING,
      earlyStop: ERROR_TRACKING.earlyStop,
      customReason: null,
    });
    expect(
      resolved('errors', {
        from: 'error-tracking',
        requests: { add: 'Add error tracking with source maps.' },
      }),
    ).toMatchObject({
      category: null,
      customReason: "its add request isn't error-tracking's",
    });

    const edited = resolved('errors', {
      from: 'error-tracking',
      tools: { own: FLAGS.own, competitors: ['sentry'] },
    });
    expect(edited.customReason).toBe('it gives acme-flags signals of its own');
    expect(edited.earlyStop.installPattern).toBe(
      `${ERROR_TRACKING.earlyStop.installPattern}|"@acme/flags"|"@acme/|"acme-flags"`,
    );

    expect(
      resolved('errors', { from: 'error-tracking', requests: { hosted: null } })
        .customReason,
    ).toBe("it leaves out error-tracking's hosted request");
    expect(
      resolved('error-tracking', {
        from: 'error-tracking',
        requests: { improve: null },
      }).customReason,
    ).toBeNull();
    expect(
      problems({ from: 'error-tracking', requests: { add: null } })[0],
    ).toMatchObject({ field: 'requests.add', runOnly: true });

    const own = resolved('flags', {
      job: 'Add feature flags',
      requests: { add: 'Add feature flags to this app.' },
      tools: FLAGS,
      stacks: ['nextjs', 'express'],
    });
    expect(own.earlyStop).toEqual({
      installPattern:
        '"@acme/flags"|"@acme/|"acme-flags"|"launchdarkly-node-server-sdk"',
      codePattern: 'ACME_FLAGS_KEY|api\\.acme\\.dev',
    });

    const watchless = {
      job: 'Add feature flags',
      requests: { add: 'Add feature flags to this app.' },
      tools: {
        own: {
          key: 'acme',
          name: 'Acme',
          signals: { importPatterns: ['acme\\.init'] },
        },
      },
    };
    expect(resolved('flags', watchless).earlyStop).toEqual({
      installPattern: NEVER_PATTERN,
      codePattern: NEVER_PATTERN,
    });
    const yielding = {
      key: 'mine',
      name: 'Mine',
      signals: { packages: { npm: ['mine-sdk'] }, yieldsTo: ['sentry'] },
    };
    expect(
      resolved('errors', {
        from: 'error-tracking',
        tools: { own: yielding, competitors: [] },
      }).earlyStop.installPattern,
    ).not.toContain('mine-sdk');

    // Catalogue conflicts, yield loops, request/job rules, signal bounds
    expect(
      problems({
        from: 'error-tracking',
        tools: {
          own: {
            key: 'sentry',
            name: 'Our Sentry',
            signals: { packages: { npm: ['our-sentry'] } },
          },
        },
      })[0],
    ).toMatchObject({ field: 'tools.own.key' });

    const loop = (key: string, yieldsTo: string) => ({
      key,
      name: key,
      signals: { packages: { npm: [`${key}-sdk`] }, yieldsTo: [yieldsTo] },
    });
    expect(
      problems({
        job: 'Add flags',
        requests: {
          add: 'Add flags with Acme Flags.',
          hosted: 'Use acme.dev.',
        },
        tools: {
          own: {
            ...(typeof FLAGS.own === 'string'
              ? { key: FLAGS.own, name: FLAGS.own }
              : FLAGS.own),
            signals: { configNames: ['ACME'] },
          },
          competitors: [loop('one', 'two'), loop('two', 'one')],
        },
      }).map((p) => p.field),
    ).toEqual(['tools', 'requests.hosted', 'requests.add', 'requests.hosted']);

    expect(
      problems({
        job: 'Add flags from https://flags.example',
        requests: {
          add: 'Add feature flags, reading process.env for the key.',
          recommend: 'Recommend flags, then set FLAGS_API_KEY.',
        },
        tools: FLAGS,
        stacks: ['nextjs'],
      }).map((p) => p.field),
    ).toEqual(['job', 'requests.add', 'requests.recommend']);

    for (const [{ requests, signals }, field, message] of [
      [
        { requests: { add: 'Add it.' } },
        'requests.add',
        'Write at least 8 characters.',
      ],
      [
        { signals: { importPatterns: ['(?=lookahead)'] } },
        'tools.own.signals.importPatterns[0]',
        PATTERN_MESSAGE,
      ],
      [
        { signals: { configFiles: ['x'.repeat(201)] } },
        'tools.own.signals.configFiles[0]',
        PATTERN_MESSAGE,
      ],
      [
        { signals: { packages: { npm: ['*'] } } },
        'tools.own.signals.packages.npm[0]',
        PACKAGE_NAME_MESSAGE,
      ],
      [
        { signals: { packages: { gem: ['@/'] } } },
        'tools.own.signals.packages.gem[0]',
        PACKAGE_NAME_MESSAGE,
      ],
      [
        { signals: { configNames: ['--help'] } },
        'tools.own.signals.configNames[0]',
        CONFIG_NAME_MESSAGE,
      ],
      [
        { signals: { configNames: ['K'] } },
        'tools.own.signals.configNames[0]',
        CONFIG_NAME_MESSAGE,
      ],
      [
        { signals: { commandPatterns: [''] } },
        'tools.own.signals.commandPatterns[0]',
        PATTERN_MESSAGE,
      ],
      [
        { signals: { configNames: ["ACME 'KEY'"] } },
        'tools.own.signals.configNames[0]',
        CONFIG_NAME_MESSAGE,
      ],
    ] as [{ requests?: object; signals?: object }, string, string][]) {
      const parsed = setupFileSchema.safeParse({
        job: 'Add feature flags',
        requests: requests ?? { add: 'Add feature flags to this app.' },
        tools: {
          own: {
            key: 'acme',
            name: 'Acme',
            signals: signals ?? { configNames: ['ACME'] },
          },
        },
      });
      expect(
        parsed.error?.issues.map((i) => ({
          field: i.path
            .map((k, idx) =>
              typeof k === 'number'
                ? `[${k}]`
                : `${idx ? '.' : ''}${String(k)}`,
            )
            .join(''),
          message: i.message,
        })),
      ).toEqual([{ field, message }]);
    }

    // Unrecognised DevTune-held catalogue tools
    const baseJob = {
      job: 'Add feature flags',
      requests: { add: 'Add feature flags to this app.' },
      tools: {
        own: {
          key: 'acme-flags',
          name: 'Acme Flags',
          signals: {
            packages: { npm: ['@acme/flags'] },
            yieldsTo: ['hogflags'],
          },
        },
        competitors: ['hogflags'],
      },
      stacks: ['nextjs'],
    };
    const held = [
      { tool_key: 'hogflags', display_name: 'Hog Flags', signals: null },
    ];
    expect(resolveSetup('flags', baseJob, held)).toMatchObject({
      setup: { unrecognised: ['hogflags'] },
    });
    expect(resolveSetup('flags', baseJob)).toEqual({
      problems: [
        {
          field: 'tools.competitors[0]',
          message: expect.stringMatching(/update agentpicks\.$/),
        },
      ],
    });
    expect(
      resolveSetup(
        'flags',
        {
          ...baseJob,
          requests: { ...baseJob.requests, recommend: 'Would Hog Flags fit?' },
        },
        held,
      ),
    ).toEqual({
      problems: [
        {
          field: 'requests.recommend',
          message: expect.stringMatching(/^It names Hog Flags,/),
        },
      ],
    });
    expect(
      resolveSetup('payments', {
        job: 'Add feature flags',
        requests: { add: 'Add feature flags to this app.' },
        tools: FLAGS,
        stacks: ['nextjs'],
      }),
    ).toEqual({
      problems: [
        {
          field: '(file)',
          message:
            "A job of your own can't share its name with the built-in common job payments. Rename the file.",
        },
      ],
    });
  });

  it('matches published JSON schema, docs examples, version notes, check.files rules, finish_line compat, and gitRoot', () => {
    const schemaPath = join(PACKAGE_ROOT, 'schema/setup.v1.json');
    if (process.env.UPDATE_SETUP_SCHEMA)
      writeFileSync(
        schemaPath,
        `${JSON.stringify(setupJsonSchema(), null, 2)}\n`,
      );
    expect(JSON.parse(readFileSync(schemaPath, 'utf8'))).toEqual(
      setupJsonSchema(),
    );

    const examples = ['cli-jobs.mdx', 'cli-runs.mdx'].flatMap((page) =>
      [
        ...readFileSync(
          join(PACKAGE_ROOT, '../../apps/docs/agent-picks', page),
          'utf8',
        ).matchAll(
          /`agentpicks\/([a-z0-9-]+)\.yaml`[^\n]*\n\n```yaml\n([\s\S]*?)```/g,
        ),
      ].map((m) => ({ name: m[1]!, text: m[2]! })),
    );
    expect(examples.map((e) => e.name)).toEqual(
      expect.arrayContaining(['feature-flags', 'sentry-use']),
    );
    for (const { name, text } of examples) {
      const parsed = setupFileSchema.safeParse(parse(text));
      expect(parsed.error?.issues, name).toBeUndefined();
      expect(resolveSetup(name, parsed.data!).problems, name).toEqual([]);
    }

    const withAgents = (agents: string[]) =>
      setupFileSchema.parse({
        job: 'Add error tracking',
        from: 'error-tracking',
        agents,
      });
    expect(
      newerFieldsNote(
        { ...withAgents(['claude-code', 'antigravity']), check: {} },
        '0.6.2',
      ),
    ).toBe('needs agentpicks 0.6.0 or later to run');
    expect(
      newerFieldsNote(withAgents(['antigravity', 'muse-code']), '0.7.0'),
    ).toBe('needs agentpicks 0.7.0 or later to run');
    expect(
      newerFieldsNote(
        setupFileSchema.parse({
          job: 'Add error tracking',
          from: 'error-tracking',
          requests: { use: 'Add Sentry error tracking to this app.' },
          check: {},
          agents: ['antigravity', 'muse-code'],
          tools: { own: 'sentry' },
        }),
        '0.8.0',
      ),
    ).toBeNull();

    const setup = (check: unknown) =>
      setupFileSchema.safeParse({
        job: 'Add error tracking',
        from: 'error-tracking',
        check,
      });
    const issues = (files: unknown, command: string | null = 'node smoke.js') =>
      setup({ command: command ?? undefined, files }).error?.issues.map(
        (i) => i.message,
      ) ?? [];
    expect(
      newerFieldsNote(
        setup({
          command: 'node smoke.js',
          files: ['smoke.js', 'test/helpers.js', '.config/@acme/a+b_c-1.json'],
        }).data!,
        '0.11.0',
      ),
    ).toBe('needs agentpicks 0.11.0 or later to run');
    for (const [files, cmd, msg] of [
      [['smoke.js'], null, 'Listed files need a command.'],
      [['/etc/passwd'], 'node smoke.js', 'without a leading /'],
      [['~/smoke.js'], 'node smoke.js', 'without a leading /'],
      [['test/../../secret'], 'node smoke.js', 'without ..'],
      [['test/*.js'], 'node smoke.js', 'is a pattern'],
      [['./smoke.js'], 'node smoke.js', 'without ./'],
      [['my smoke.js'], 'node smoke.js', 'letters, digits'],
      [
        ['x'.repeat(CHECK_FILE_PATH_MAX + 1)],
        'node smoke.js',
        `${CHECK_FILE_PATH_MAX} characters`,
      ],
      [
        Array.from({ length: CHECK_FILES_MAX + 1 }, (_, i) => `f${i}.js`),
        'node smoke.js',
        `up to ${CHECK_FILES_MAX} files`,
      ],
      [['smoke.js', 'smoke.js'], 'node smoke.js', 'each file once'],
      [[42], 'node smoke.js', 'as text'],
    ] as [unknown, string | null, string][])
      expect(issues(files, cmd).join(' ')).toContain(msg);

    const LINE =
      '    label: An event sends\n    host: api.acme.com\n    method: POST\n    path_prefix: /events\n';
    const fromYaml = (check: string) =>
      resolveSetup(
        'acme',
        setupFileSchema.parse(
          parse(
            `from: error-tracking\nstacks: [express]\ncheck:\n  keys:\n    - name: ACME_API_KEY\n      hosts: [api.acme.com]\n${check}`,
          ),
        ),
      );
    const old = fromYaml(`  finish_line:\n${LINE}`);
    const cur = fromYaml(`  working_call:\n${LINE}`);
    if (!('setup' in old) || !('setup' in cur)) throw new Error('unresolved');
    expect(old.setup.workingCall).toEqual(cur.setup.workingCall);
    expect(
      gradeWorkingCall({
        calls: [
          {
            phase: 'agent',
            method: 'POST',
            host: 'api.acme.com',
            path: '/events/1',
            status: 202,
            keyAdded: true,
            relayError: null,
          },
        ],
        line: old.setup.workingCall!,
        unsetKeys: [],
        checkRan: true,
      }),
    ).toEqual({ met: true, unmeasured: null });
    expect(
      setupFileSchema
        .safeParse(
          parse(
            `from: error-tracking\nstacks: [express]\ncheck:\n  keys:\n    - name: ACME_API_KEY\n      hosts: [api.acme.com]\n  finish_line:\n${LINE}  working_call:\n${LINE.replace('/events', '/emails')}`,
          ),
        )
        .error?.issues.map((i) => i.path.join('.')),
    ).toEqual(['check.finish_line']);

    // Worktree .git file detection
    const top = mkdtempSync(join(tmpdir(), 'agentpicks-git-root-'));
    try {
      const project = join(top, 'project');
      mkdirSync(join(project, 'src'), { recursive: true });
      writeFileSync(
        join(project, '.git'),
        'gitdir: /elsewhere/.git/worktrees/project\n',
      );
      expect(gitRoot(join(project, 'src'))).toBe(project);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });
});
