/**
 * ABOUTME: Pinned OpenCode provider catalogue for the priced models, captured from https://models.opencode.ai/api.json.
 * The gateway entry is that catalogue's `vercel` provider for the gateway models, renamed `gateway` and called over
 * the gateway's OpenAI-compatible Chat Completions API (`@ai-sdk/openai-compatible`), which the model proxy meters.
 */

const EFFORT_5 = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_6 = ['none', ...EFFORT_5] as const;
const EFFORT_3 = ['low', 'high', 'max'] as const;
const EFFORT_4 = ['none', ...EFFORT_3] as const;
const ALL_MODALITIES = { input: ['text', 'image', 'pdf'], output: ['text'] };
const TEXT_ONLY = { input: ['text'], output: ['text'] };
const TEXT_IMAGE = { input: ['text', 'image'], output: ['text'] };
const LIMIT_1M = { context: 1000000, output: 128000 };
const LIMIT_OPENAI = { context: 1050000, input: 922000, output: 128000 };
const PRO_MODE = { provider: { body: { reasoning: { mode: 'pro' } } } };
const ULTRAFAST_MODE = { provider: { body: { service_tier: 'ultrafast' } } };

interface CostRates {
  input: number;
  output: number;
  cache_read: number;
  cache_write?: number;
}

const costWithTier = (
  base: CostRates,
  over: CostRates,
  size: number,
  includeOver200k = false,
) => ({
  ...base,
  tiers: [{ ...over, tier: { type: 'context', size } }],
  ...(includeOver200k ? { context_over_200k: over } : {}),
});

interface ModelSpec<C extends string | undefined = string | undefined> {
  id: string;
  name: string;
  description: string;
  family: string;
  attachment?: boolean;
  reasoning_options: readonly Record<string, unknown>[];
  temperature?: boolean;
  knowledge?: string;
  release_date: string;
  last_updated?: string;
  modalities?: { input: string[]; output: string[] };
  open_weights?: boolean;
  limit?: { context: number; input?: number; output: number };
  experimental?: Record<string, unknown>;
  cost: Record<string, unknown>;
  canonical_model_id?: C;
}

function buildModel(s: ModelSpec) {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    family: s.family,
    attachment: s.attachment ?? true,
    reasoning: true,
    reasoning_options: s.reasoning_options,
    tool_call: true,
    structured_output: true,
    temperature: s.temperature ?? false,
    ...(s.knowledge !== undefined ? { knowledge: s.knowledge } : {}),
    release_date: s.release_date,
    last_updated: s.last_updated ?? s.release_date,
    modalities: s.modalities ?? ALL_MODALITIES,
    open_weights: s.open_weights ?? false,
    limit: s.limit ?? LIMIT_1M,
    ...(s.experimental !== undefined ? { experimental: s.experimental } : {}),
    cost: s.cost,
  };
}

function model<const C extends string>(
  s: ModelSpec<C> & { canonical_model_id: C },
): ReturnType<typeof buildModel> & { canonical_model_id: C };
function model(s: ModelSpec<undefined>): ReturnType<typeof buildModel>;
function model(s: ModelSpec) {
  return s.canonical_model_id !== undefined
    ? { ...buildModel(s), canonical_model_id: s.canonical_model_id }
    : buildModel(s);
}

const openaiModes = (fastCost: CostRates, ultrafast = true) => ({
  modes: {
    fast: { cost: fastCost, provider: { body: { service_tier: 'priority' } } },
    pro: PRO_MODE,
    ...(ultrafast ? { ultrafast: ULTRAFAST_MODE } : {}),
  },
});

export const OPENCODE_MODELS = {
  anthropic: {
    id: 'anthropic',
    env: [],
    npm: '@ai-sdk/anthropic',
    name: 'Anthropic',
    doc: 'https://docs.anthropic.com/en/docs/about-claude/models',
    models: {
      'claude-fable-5-2': model({
        id: 'claude-fable-5-2',
        name: 'Claude Fable 5.2',
        description:
          'Claude model for demanding reasoning and long-horizon agentic work',
        family: 'claude-fable',
        reasoning_options: [{ type: 'effort', values: EFFORT_5 }],
        knowledge: '2026-06',
        release_date: '2026-11-09',
        experimental: {
          modes: {
            fast: {
              cost: { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
              provider: { body: { speed: 'fast' } },
            },
          },
        },
        cost: { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
        canonical_model_id: 'anthropic/claude-fable-5-2',
      }),
      'claude-opus-5-5': model({
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        description:
          'Claude model for long-running agentic coding and knowledge work',
        family: 'claude-opus',
        reasoning_options: [{ type: 'effort', values: EFFORT_5 }],
        knowledge: '2026-06',
        release_date: '2026-09-22',
        experimental: {
          modes: {
            fast: {
              cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
              provider: {
                body: { speed: 'fast' },
                headers: { 'anthropic-beta': 'fast-mode-2026-02-01' },
              },
            },
          },
        },
        cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
        canonical_model_id: 'anthropic/claude-opus-5-5',
      }),
      'claude-sonnet-5': model({
        id: 'claude-sonnet-5',
        name: 'Claude Sonnet 5',
        description:
          'Everyday Claude agent model for coding, planning, browsing, and general work',
        family: 'claude-sonnet',
        reasoning_options: [
          { type: 'toggle' },
          { type: 'effort', values: EFFORT_5 },
        ],
        knowledge: '2026-01-31',
        release_date: '2026-06-29',
        last_updated: '2026-06-30',
        cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
      }),
      'claude-sonnet-5-5': model({
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        description:
          'Fast Claude model for everyday coding, agents, and knowledge work',
        family: 'claude-sonnet',
        reasoning_options: [{ type: 'effort', values: EFFORT_5 }],
        knowledge: '2026-06',
        release_date: '2026-09-28',
        cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
        canonical_model_id: 'anthropic/claude-sonnet-5-5',
      }),
      'claude-haiku-5-5': model({
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        description:
          'Fast Claude model for responsive assistance, classification, and lightweight agents',
        family: 'claude-haiku',
        reasoning_options: [
          { type: 'toggle' },
          { type: 'effort', values: EFFORT_5 },
        ],
        knowledge: '2026-06',
        release_date: '2026-10-07',
        cost: costWithTier(
          { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
          { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 },
          100000,
        ),
        canonical_model_id: 'anthropic/claude-haiku-5-5',
      }),
      'claude-haiku-4-5': model({
        id: 'claude-haiku-4-5',
        name: 'Claude Haiku 4.5 (latest)',
        description:
          'Fast Claude lane for lightweight agents, office tasks, and responsive chat',
        family: 'claude-haiku',
        reasoning_options: [{ type: 'budget_tokens', min: 1024 }],
        temperature: true,
        knowledge: '2025-02-28',
        release_date: '2025-10-15',
        limit: { context: 200000, output: 64000 },
        cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
        canonical_model_id: 'anthropic/claude-haiku-4-5',
      }),
    },
  },
  openai: {
    id: 'openai',
    env: [],
    npm: '@ai-sdk/openai',
    name: 'OpenAI',
    doc: 'https://platform.openai.com/docs/models',
    models: {
      'gpt-6.2-astra': model({
        id: 'gpt-6.2-astra',
        name: 'GPT-6.2 Astra',
        description:
          'A frontier reasoning model for coding, computer use, and professional work such as slides, spreadsheets, and documents.',
        family: 'gpt-astra',
        reasoning_options: [{ type: 'effort', values: EFFORT_5 }],
        knowledge: '2026-05-18',
        release_date: '2026-11-17',
        limit: LIMIT_OPENAI,
        experimental: openaiModes({
          input: 16,
          output: 80,
          cache_read: 0.8,
          cache_write: 20,
        }),
        cost: costWithTier(
          { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
          { input: 16, output: 60, cache_read: 0.8, cache_write: 20 },
          272000,
          true,
        ),
        canonical_model_id: 'openai/gpt-6.2-astra',
      }),
      'gpt-6.2-sol': model({
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        description:
          'An efficient reasoning model for everyday work, multistep agentic workflows, and coding.',
        family: 'gpt-sol',
        reasoning_options: [{ type: 'effort', values: EFFORT_5 }],
        knowledge: '2026-06-01',
        release_date: '2026-11-17',
        limit: LIMIT_OPENAI,
        experimental: openaiModes({
          input: 4,
          output: 20,
          cache_read: 0.2,
          cache_write: 5,
        }),
        cost: costWithTier(
          { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
          { input: 4, output: 15, cache_read: 0.2, cache_write: 5 },
          272000,
          true,
        ),
        canonical_model_id: 'openai/gpt-6.2-sol',
      }),
      'gpt-6-luna': model({
        id: 'gpt-6-luna',
        name: 'GPT-6 Luna',
        description:
          "OpenAI's most efficient model for focused, high-volume tasks",
        family: 'gpt-luna',
        reasoning_options: [{ type: 'effort', values: EFFORT_6 }],
        knowledge: '2026-05-18',
        release_date: '2026-09-22',
        limit: LIMIT_OPENAI,
        experimental: openaiModes(
          { input: 0.2, output: 1, cache_read: 0.02, cache_write: 0.25 },
          false,
        ),
        cost: costWithTier(
          { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
          { input: 0.2, output: 0.75, cache_read: 0.02, cache_write: 0.25 },
          272000,
          true,
        ),
        canonical_model_id: 'openai/gpt-6-luna',
      }),
    },
  },
  gateway: {
    id: 'gateway',
    env: [],
    npm: '@ai-sdk/openai-compatible',
    name: 'Vercel AI Gateway',
    doc: 'https://vercel.com/docs/ai-gateway',
    models: {
      'zai/glm-5.3': model({
        id: 'zai/glm-5.3',
        name: 'GLM 5.3',
        description:
          'Flagship GLM model for long-horizon coding, agents, and complex project delivery',
        family: 'glm',
        attachment: false,
        reasoning_options: [{ type: 'effort', values: EFFORT_3 }],
        temperature: true,
        release_date: '2026-08-14',
        modalities: TEXT_ONLY,
        open_weights: true,
        limit: { context: 1000000, output: 1000000 },
        cost: { input: 1.4, output: 4.4, cache_read: 0.14 },
        canonical_model_id: 'zhipuai/glm-5.3',
      }),
      'zai/glm-5.3-flash': model({
        id: 'zai/glm-5.3-flash',
        name: 'GLM 5.3 Flash',
        description:
          'Native multimodal GLM model for efficient coding and long-horizon agent tasks',
        family: 'glm-flash',
        reasoning_options: [{ type: 'effort', values: EFFORT_3 }],
        temperature: true,
        release_date: '2026-08-26',
        modalities: TEXT_IMAGE,
        open_weights: true,
        limit: { context: 1000000, output: 131000 },
        cost: { input: 0.15, output: 0.5, cache_read: 0.03 },
        canonical_model_id: 'zhipuai/glm-5.3-flash',
      }),
      'deepseek/deepseek-v4.1-flash-1017': model({
        id: 'deepseek/deepseek-v4.1-flash-1017',
        name: 'DeepSeek V4.1 Flash 1017',
        description:
          'Fast DeepSeek model for efficient chat, coding help, and agent loops',
        family: 'deepseek-flash',
        reasoning_options: [{ type: 'effort', values: EFFORT_4 }],
        temperature: true,
        knowledge: '2025-05',
        release_date: '2026-10-17',
        modalities: TEXT_IMAGE,
        open_weights: true,
        limit: { context: 1048576, output: 262144 },
        cost: { input: 0.3, output: 1.2, cache_read: 0.007 },
        canonical_model_id: 'deepseek/deepseek-v4.1-flash-1017',
      }),
      'deepseek/deepseek-v4.1-flash-1214': model({
        id: 'deepseek/deepseek-v4.1-flash-1214',
        name: 'DeepSeek V4.1 Flash 1214',
        description:
          'December 14 update of DeepSeek V4.1 Flash with improved long-horizon agentic tasks, computer use, and project building',
        family: 'deepseek-flash',
        reasoning_options: [{ type: 'effort', values: EFFORT_4 }],
        temperature: true,
        knowledge: '2025-05',
        release_date: '2026-12-14',
        modalities: TEXT_IMAGE,
        open_weights: true,
        limit: { context: 1048576, output: 262144 },
        cost: { input: 0.3, output: 1.2, cache_read: 0.007 },
        canonical_model_id: 'deepseek/deepseek-v4.1-flash-1214',
      }),
      'deepseek/deepseek-v4-pro-0813': model({
        id: 'deepseek/deepseek-v4-pro-0813',
        name: 'DeepSeek V4 Pro 0813',
        description:
          'Flagship DeepSeek model for coding, reasoning, and agentic work',
        family: 'deepseek-thinking',
        attachment: false,
        reasoning_options: [{ type: 'effort', values: EFFORT_4 }],
        temperature: true,
        release_date: '2026-08-13',
        last_updated: '2026-08-22',
        modalities: TEXT_ONLY,
        open_weights: true,
        limit: { context: 1000000, output: 384000 },
        cost: { input: 0.66, output: 1.98, cache_read: 0.066 },
        canonical_model_id: 'deepseek/deepseek-v4-pro-0813',
      }),
    },
  },
} as const;

export const OPENCODE_MODELS_JSON = JSON.stringify(OPENCODE_MODELS);
