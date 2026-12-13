/**
 * ABOUTME: Token usage reading over review bundles & proxy/transcript logs, results/inspect token
 * formatting & JSON output, and flagship model pre-Docker warnings.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  REVIEW_BUNDLES,
  writeReviewBundles,
} from '../__fixtures__/usage-bundles';
import { chooseAgent } from '../cli/discover';
import { FAKE_HOME, fakeHost } from '../cli/fake-host';
import { main, type CliContext } from '../cli/main';
import {
  createCliContext,
  tempDirFixture,
} from '../cli/test-utils/cli-harness';
import type { RunArtifactName, RunArtifacts } from '../run/sandbox-run';
import { flagshipWarning, isFlagship } from './flagship';
import { readUsage, type RunUsage, type UsageInput } from './read-usage';
import {
  resultsTokensLine,
  tokensWords,
  unmeasuredUsage,
  usageDetail,
  usageSection,
  type UsageRow,
} from './usage-text';

const review = (prefix: string) =>
  REVIEW_BUNDLES.find(({ runId }) => runId.startsWith(prefix))!;
const usageOf = (prefix: string) => {
  const { agent, artifacts } = review(prefix);
  return readUsage({ agent: agent.kind, artifacts, truncated: new Set() });
};
const total = (u: RunUsage) =>
  u.source === null ? u : { source: u.source, ...u.total };
const counts = (
  freshInput: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
) => ({
  freshInput,
  cacheRead,
  cacheWrite,
  totalInput: freshInput + cacheRead + cacheWrite,
  output,
});
const unmeasured = (reason: string) => ({ source: null, unmeasured: reason });
const input = (
  agent: UsageInput['agent'],
  artifacts: RunArtifacts,
  truncated: RunArtifactName[] = [],
): UsageInput => ({ agent, artifacts, truncated: new Set(truncated) });
const claudeResult = (modelUsage: unknown) =>
  `${JSON.stringify({ type: 'assistant', message: { content: [] } })}\n${JSON.stringify({ type: 'result', subtype: 'success', modelUsage, total_cost_usd: 1.5 })}\n`;
const modelCounts = (
  inputTokens: number,
  cacheReadInputTokens: number,
  cacheCreationInputTokens: number,
  outputTokens: number,
) => ({
  inputTokens,
  cacheReadInputTokens,
  cacheCreationInputTokens,
  outputTokens,
  costUSD: 0.5,
});
const assistant = (id: string | undefined, read: number, write: number) =>
  JSON.stringify({
    type: 'assistant',
    message: {
      ...(id && { id }),
      model: 'claude-opus-5-5',
      content: [],
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: write,
        cache_read_input_tokens: read,
        output_tokens: 8,
      },
    },
  });
const turn = (usage: Record<string, number>) =>
  `{"type":"turn.started"}\n${JSON.stringify({ type: 'turn.completed', usage })}\n`;

interface Call {
  id: string;
  method?: string;
  host?: string;
  path?: string;
  end?: { status: number } | { error: string } | null;
}
function proxyLogs(calls: Call[], usage: unknown[]): RunArtifacts {
  const line = ({
    id,
    method = 'POST',
    host = 'api.anthropic.com',
    path = '/v1/messages?beta=true',
  }: Call) => ({ t: 1, id, method, host, path });
  const jsonl = (rows: unknown[]) =>
    rows.map((r) => `${JSON.stringify(r)}\n`).join('');
  return {
    'requests-started.jsonl': jsonl(calls.map(line)),
    'requests.jsonl': jsonl(
      calls.flatMap((c) => {
        const end = c.end === undefined ? { status: 200 } : c.end;
        return end === null ? [] : [{ ...line(c), ...end }];
      }),
    ),
    'llm-usage.jsonl': jsonl(usage),
  };
}
const anthropicRow = (output_tokens = 40) => ({
  t: 1,
  model: 'claude-sonnet-5-5',
  usage: {
    input_tokens: 10,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 100,
    output_tokens,
  },
});
const openAiRow = (
  usage: unknown = {
    input_tokens: 500,
    input_tokens_details: { cached_tokens: 300 },
    output_tokens: 25,
  },
) => ({ provider: 'openai', model: 'gpt-6-luna', usage, t: 1 });
const COVERED: Call[] = [
  { id: 'a1' },
  { id: 'a2' },
  { id: 'o1', host: 'api.openai.com', path: '/v1/responses' },
  { id: 'n1', method: 'GET', host: 'registry.npmjs.org', path: '/next' },
];
const COVERED_ROWS = [anthropicRow(), anthropicRow(), openAiRow()];
const STOPPED = '{"killed":true,"graceSec":60}';

describe('readUsage', () => {
  it('reads review bundles, Claude Code modelUsage/early-stop turns, and Codex turns', () => {
    expect(total(usageOf('1f5a759c'))).toEqual({
      source: 'codex-turns',
      ...counts(39_345, 781_056, 0, 4_393),
    });
    expect(total(usageOf('95a123de'))).toEqual({
      source: 'codex-turns',
      ...counts(37_192, 163_712, 0, 2_514),
    });
    expect(total(usageOf('280d9b61'))).toEqual({
      source: 'claude-code-result',
      ...counts(18, 175_788, 10_995, 4_504),
    });
    for (const prefix of ['740e305f', 'b3369d1e', 'e34119c7'])
      expect(usageOf(prefix)).toEqual(
        unmeasured('stopped before Claude Code reported its usage'),
      );

    expect(
      readUsage(
        input('claude_code', {
          'transcript.jsonl': claudeResult({
            'claude-opus-5-5': modelCounts(10, 1000, 200, 300),
            'claude-haiku-5-5': modelCounts(5, 50, 0, 20),
          }),
        }),
      ),
    ).toEqual({
      source: 'claude-code-result',
      total: counts(15, 1050, 200, 320),
      models: [
        { model: 'claude-opus-5-5', ...counts(10, 1000, 200, 300) },
        { model: 'claude-haiku-5-5', ...counts(5, 50, 0, 20) },
      ],
    });

    const turns = [
      assistant('msg_1', 25_612, 1_197),
      assistant('msg_1', 25_612, 1_197),
      assistant('msg_2', 26_809, 400),
    ].join('\n');
    expect(
      readUsage(
        input('claude_code', {
          'transcript.jsonl': `${turns}\n`,
          'earlystop.json': STOPPED,
        }),
      ),
    ).toEqual({
      ...unmeasured('stopped before Claude Code reported its usage'),
      beforeEarlyStop: {
        freshInput: 4,
        cacheRead: 52_421,
        cacheWrite: 1_597,
        totalInput: 54_022,
      },
    });
    expect(
      readUsage(
        input('claude_code', {
          ...proxyLogs(COVERED, COVERED_ROWS),
          'transcript.jsonl': `${turns}\n`,
          'earlystop.json': STOPPED,
        }),
      ).source,
    ).toBe('proxy');

    const valid = claudeResult({ 'claude-opus-5-5': modelCounts(1, 2, 3, 4) });
    for (const [arts, trunc, reason] of [
      [
        { 'transcript.jsonl': '{"type":"assistant"}\n' },
        [],
        'Claude Code ended without reporting its usage',
      ],
      [
        { 'transcript.jsonl': '{"type":"result"}\n' },
        [],
        "Claude Code's result event holds no usage per model",
      ],
      [
        { 'transcript.jsonl': valid },
        ['transcript.jsonl'],
        'transcript.jsonl was cut short at its size limit',
      ],
      [{}, [], 'the bundle has no transcript.jsonl'],
    ] as [RunArtifacts, RunArtifactName[], string][])
      expect(readUsage(input('claude_code', arts, trunc))).toEqual(
        unmeasured(reason),
      );

    // Codex
    const finished = { 'meta.json': '{"exitCode": 0}' };
    const done = turn({ input_tokens: 10, output_tokens: 5 });
    expect(
      readUsage({
        ...input('codex', {
          ...finished,
          'transcript.jsonl':
            turn({
              input_tokens: 1000,
              cached_input_tokens: 600,
              cache_write_input_tokens: 100,
              output_tokens: 50,
            }) +
            turn({
              input_tokens: 500,
              cached_input_tokens: 400,
              output_tokens: 20,
            }),
        }),
        model: 'gpt-6-luna',
      }),
    ).toEqual({
      source: 'codex-turns',
      total: counts(400, 1000, 100, 70),
      models: [{ model: 'gpt-6-luna', ...counts(400, 1000, 100, 70) }],
    });
    for (const [arts, trunc, reason] of [
      [
        { ...finished, 'transcript.jsonl': `${done}{"type":"turn.started"}\n` },
        [],
        '1 of 2 Codex turns completed',
      ],
      [
        { ...finished, 'transcript.jsonl': '{"type":"thread.started"}\n' },
        [],
        'Codex reported no usage',
      ],
      [
        { 'meta.json': '{"exitCode": 124}', 'transcript.jsonl': done },
        [],
        'Codex was stopped before it finished',
      ],
      [{ 'transcript.jsonl': done }, [], 'the bundle has no meta.json'],
      [
        { ...finished, 'transcript.jsonl': turn({ input_tokens: 10 }) },
        [],
        "a Codex turn's usage doesn't read",
      ],
      [
        { ...finished, 'transcript.jsonl': done },
        ['transcript.jsonl'],
        'transcript.jsonl was cut short at its size limit',
      ],
    ] as [RunArtifacts, RunArtifactName[], string][])
      expect(readUsage(input('codex', arts, trunc))).toEqual(
        unmeasured(reason),
      );
  });

  it('reads proxy coverage for HTTP/WS/ChatGPT/count_tokens and flags every coverage gap', () => {
    expect(
      readUsage(input('opencode', proxyLogs(COVERED, COVERED_ROWS))),
    ).toEqual({
      source: 'proxy',
      total: counts(220, 2300, 200, 105),
      models: [
        { model: 'claude-sonnet-5-5', ...counts(20, 2000, 200, 80) },
        { model: 'gpt-6-luna', ...counts(200, 300, 0, 25) },
      ],
    });
    const wsCalls: Call[] = [
      {
        id: 'ws',
        method: 'GET',
        host: 'api.openai.com',
        path: '/v1/responses',
        end: { status: 101 },
      },
      {
        id: 'ws#1',
        method: 'WS',
        host: 'api.openai.com',
        path: '/v1/responses',
      },
    ];
    expect(
      readUsage(
        input('codex', {
          ...proxyLogs(
            [
              {
                id: 'm',
                method: 'GET',
                host: 'chatgpt.com',
                path: '/backend-api/codex/models',
              },
              {
                id: 'x',
                host: 'ab.chatgpt.com',
                path: '/otlp/v1/metrics',
                end: { status: 202 },
              },
              ...wsCalls,
            ],
            [openAiRow()],
          ),
          'meta.json': '{"exitCode": 0}',
          'transcript.jsonl': '{"type":"turn.started"}\n',
        }),
      ).source,
    ).toBe('proxy');
    expect(
      readUsage(
        input(
          'opencode',
          proxyLogs(
            [...COVERED, { id: 'c1', path: '/v1/messages/count_tokens' }],
            COVERED_ROWS,
          ),
        ),
      ).source,
    ).toBe('proxy');

    for (const [arts, trunc, reason] of [
      [
        proxyLogs([...COVERED, { id: 'a3', end: null }], COVERED_ROWS),
        [],
        'a model call was cut off or failed before its usage was recorded',
      ],
      [
        proxyLogs([...COVERED, { id: 'a3' }], COVERED_ROWS),
        [],
        'the proxy recorded usage for 3 model responses, and 4 finished',
      ],
      [
        proxyLogs(COVERED, [anthropicRow(), anthropicRow(0), openAiRow()]),
        [],
        'the proxy recorded a model response without its usage',
      ],
      [
        proxyLogs(
          [...COVERED, { id: 'g1', host: 'llm-gateway.example.test' }],
          COVERED_ROWS,
        ),
        [],
        "the agent called a model at llm-gateway.example.test/v1/messages, whose usage the proxy doesn't record",
      ],
      [
        proxyLogs(
          [
            {
              id: 'g1',
              host: 'chatgpt.com',
              path: '/backend-api/codex/responses',
              method: 'GET',
              end: { status: 101 },
            },
          ],
          [],
        ),
        [],
        "the agent called a model at chatgpt.com/backend-api/codex/responses, whose usage the proxy doesn't record",
      ],
      [
        proxyLogs(
          [
            ...COVERED,
            {
              id: 'g1',
              host: 'generativelanguage.googleapis.com',
              path: '/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse',
            },
          ],
          COVERED_ROWS,
        ),
        [],
        "the agent called a model at generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent, whose usage the proxy doesn't record",
      ],
      [proxyLogs([], []), [], 'the proxy recorded no model usage'],
      [
        { ...proxyLogs(COVERED, COVERED_ROWS), 'requests.jsonl': '{"id":\n' },
        [],
        "1 line of requests.jsonl doesn't read as a request",
      ],
      [
        proxyLogs(COVERED, COVERED_ROWS),
        ['llm-usage.jsonl'],
        'llm-usage.jsonl was cut short at its size limit',
      ],
      [
        { 'requests.jsonl': '', 'requests-started.jsonl': '' },
        [],
        'the bundle has no llm-usage.jsonl',
      ],
    ] as [RunArtifacts, RunArtifactName[], string][])
      expect(readUsage(input('opencode', arts, trunc)), reason).toEqual(
        unmeasured(reason),
      );

    expect(readUsage(input('muse_code', review('e34119c7').artifacts))).toEqual(
      unmeasured(
        "the agent called a model at llm-gateway.example.test/v1/messages, whose usage the proxy doesn't record",
      ),
    );
  });
});

describe('usage display and flagship warnings', () => {
  const tmp = tempDirFixture('agentpicks-usage-');

  it('displays Tokens/Usage in results & inspect (text, markdown, JSON) and formats summary helpers', async () => {
    await writeReviewBundles(join(tmp.dir(), 'agentpicks-runs'));
    const out = async (argv: string[]) => {
      const ctx = createCliContext({ io: fakeHost({}), cwd: tmp.dir() });
      expect(await main(argv, ctx), ctx.errors.join('\n')).toBe(0);
      return ctx.lines;
    };

    const TOKENS =
      'Tokens: 1.2M input, 11k output over 3 of 6 runs; 3 Unmeasured.';
    expect(await out(['results'])).toContain(TOKENS);
    expect(await out(['results', '--markdown'])).toContain(TOKENS);
    const rows: { runId: string; usage: UsageRow }[] = JSON.parse(
      (await out(['results', '--json'])).join('\n'),
    );
    const byId = Object.fromEntries(
      rows.map((r) => [r.runId.slice(0, 8), r.usage]),
    );
    expect(byId['280d9b61']).toMatchObject({
      totalInput: 186_801,
      output: 4_504,
      source: 'claude-code-result',
    });
    expect(byId['740e305f']).toEqual(
      unmeasuredUsage('stopped before Claude Code reported its usage'),
    );

    const inspectJson = JSON.parse(
      (await out(['inspect', '280d9b61', '--json'])).join('\n'),
    );
    expect(inspectJson.usage).toMatchObject({
      totalInput: 186_801,
      cost: null,
      models: [{ model: 'claude-opus-5-5', output: 4_504 }],
    });
    expect(
      usageSection(
        usageDetail(
          readUsage({
            agent: 'codex',
            artifacts: review('1f5a759c').artifacts,
            truncated: new Set(),
          }),
        ),
        (t) => t,
      )[3],
    ).toContain('Unmeasured');

    const measured = (totalInput: number, output: number): UsageRow => ({
      freshInput: totalInput,
      cacheRead: 0,
      cacheWrite: 0,
      output,
      totalInput,
      source: 'proxy',
      unmeasured: null,
      beforeEarlyStop: null,
    });
    const gap = unmeasuredUsage('the proxy recorded no model usage');
    const stopped: UsageRow = {
      ...unmeasuredUsage('stopped before Claude Code reported its usage'),
      beforeEarlyStop: {
        freshInput: 24,
        cacheRead: 244_637,
        cacheWrite: 13_212,
        totalInput: 257_873,
      },
    };
    expect(resultsTokensLine([])).toBeNull();
    expect(resultsTokensLine([measured(950, 40)])).toBe(
      'Tokens: 950 input, 40 output over 1 run.',
    );
    expect(resultsTokensLine([measured(186_801, 4_504), stopped, gap])).toBe(
      "Tokens: 190k input, 4.5k output over 1 of 3 runs; 2 Unmeasured. 260k input in the turns before 1 run's early stop.",
    );
    expect(tokensWords(stopped)).toContain('257,873 input');
  });

  it('classifies flagship models and warns before Docker at >=3 runs from local config', async () => {
    for (const m of [
      'opus',
      'opus[1m]',
      'fable',
      'claude-opus-5-5',
      'anthropic/claude-opus-5-5',
      'gpt-6-astra',
      'gpt-6.2-sol-2026-11-20',
      'openai/gpt-6.1-sol',
    ])
      expect(isFlagship(m), m).toBe(true);
    for (const m of [
      'sonnet',
      'gpt-6-luna',
      'default',
      'opusplan',
      'gpt-6.1-solar',
    ])
      expect(isFlagship(m), m).toBe(false);

    const SETTINGS = `${FAKE_HOME}/.claude/settings.json`;
    const CODEX_CONFIG = `${FAKE_HOME}/.codex/config.toml`;
    const host = (files: Record<string, string>) =>
      fakeHost({
        commands: {
          claude: '2.1.335 (Claude Code)',
          codex: 'codex-cli 0.174.0',
        },
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-test-secret-value',
          OPENAI_API_KEY: 'test-openai-value',
        },
        files,
      });
    const claude = (model: string, flag?: string) =>
      chooseAgent(host({ [SETTINGS]: JSON.stringify({ model }) }), {
        agent: 'claude-code',
        ...(flag ? { model: flag } : {}),
      });
    expect(flagshipWarning(claude('opus[1m]'), 3)).toContain('--model sonnet');
    expect(flagshipWarning(claude('opus[1m]'), 3, { several: true })).toContain(
      '--agent claude-code --model sonnet',
    );
    expect(flagshipWarning(claude('opus[1m]'), 2)).toBeNull();
    expect(flagshipWarning(claude('sonnet', 'opus'), 10)).toBeNull();

    const before = async (argv: string[]) => {
      const events: string[] = [];
      const refuse = async (args: string[]) => {
        events.push(`docker ${args[0]}`);
        throw new Error('stop');
      };
      const ctx: CliContext = {
        io: host({
          [SETTINGS]: JSON.stringify({ model: 'opus[1m]' }),
          [CODEX_CONFIG]: 'model = "gpt-6.2-astra"\n',
        }),
        cwd: tmp.dir(),
        dockerfileDir: '/pkg/docker',
        stdinIsTerminal: false,
        out: (l) => events.push(l),
        err: (l) => events.push(`error: ${l}`),
        docker: {
          version: async () => '29.9.2',
          platform: async () => 'linux/amd64',
          run: refuse,
          build: refuse,
          provider: () => {
            throw new Error('stop');
          },
        },
      };
      await main(['run', ...argv, '--no-upload'], ctx).catch(() => 1);
      return events.slice(
        0,
        events.findIndex((e) => e.startsWith('docker ')),
      );
    };

    const base = [
      '--from',
      'error-tracking',
      '--stack',
      'nextjs',
      '--agent',
      'claude-code',
    ];
    expect((await before([...base, '--runs', '3'])).join('\n')).toContain(
      'flagship model',
    );
    expect((await before([...base, '--runs', '2'])).join('\n')).not.toContain(
      'flagship',
    );
    expect(
      (await before([...base, '--runs', '3', '--model', 'opus'])).join('\n'),
    ).not.toContain('flagship');

    mkdirSync(join(tmp.dir(), '.git'));
    writeFileSync(join(tmp.dir(), '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(tmp.dir(), 'agentpicks'));
    writeFileSync(
      join(tmp.dir(), 'agentpicks', 'both.yaml'),
      'from: error-tracking\nstacks: [nextjs]\nagents: [claude-code, codex]\n',
    );
    const multi = (await before(['both', '--runs', '3'])).join('\n');
    expect(multi).toContain('--agent claude-code --model sonnet');
    expect(multi).toContain('--agent codex --model gpt-6-luna');
  });
});
