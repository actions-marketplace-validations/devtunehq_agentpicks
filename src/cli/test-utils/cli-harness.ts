/**
 * ABOUTME: Shared CLI test harness for `packages/agentpicks/src/cli/*.spec.ts`: temp-dir and git-repo
 * lifecycles, CliContext builder, fake SandboxProvider, test bundle writer, and canonical DevTune setup fixtures.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, vi } from 'vitest';

import type { BundleCheck } from '../../bundle/schema';
import { findCategoryRequests } from '../../catalogue/categories';
import type { EarlyStopPatterns } from '../../catalogue/early-stop';
import { CATEGORY_EARLY_STOP } from '../../catalogue/early-stop.generated';
import type { AgentKind } from '../../run/agent-kind';
import type { RunArtifacts } from '../../run/sandbox-run';
import type { SandboxPlatform } from '../../sandbox/platform';
import type {
  Sandbox,
  SandboxExecOptions,
  SandboxProvider,
} from '../../sandbox/provider';
import { writeBundle, type BundleSetup } from '../bundle';
import { TARGET, templateToolRows } from '../fake-devtune';
import { fakeHost, fakeImageDocker } from '../fake-host';
import type { HostIo } from '../host';
import type { CliContext } from '../main';

export const hex64 = (c: string) => c.repeat(64);
export const TEST_KEY = 'sk-ant-api03-secret-value-000000';
export const TEST_DIGEST = `sha256:${hex64('c')}`;
export const CLAUDE_CMD = { claude: '2.1.322 (Claude Code)' };
export const DEVTUNE_ENV = {
  DEVTUNE_API_KEY: TARGET.apiKey,
  DEVTUNE_PROJECT_ID: TARGET.projectId,
  DEVTUNE_API_BASE_URL: TARGET.baseUrl,
};
export const NEXTJS_ENV = {
  id: 'e0000000-0000-4000-8000-000000000001',
  slug: 'nextjs',
};

export const testPackageJson = (deps = '') =>
  `=== ./package.json\n{\n  "name": "app",\n  "dependencies": {\n    "next": "15.0.0"${deps}\n  }\n}\n`;

/** Registers a temp directory cleaned up after each test (along with global stubs). */
export function tempDirFixture(prefix: string, init?: (dir: string) => void) {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), prefix));
    init?.(dir);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir: () => dir,
    path: (...parts: string[]) => join(dir, ...parts),
    write: (rel: string, content: string) => {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
      return full;
    },
  };
}

/** Registers a temp git repo with `.git/HEAD` and `agentpicks/` directory. */
export function gitRepoFixture(prefix: string, extraDirs: string[] = []) {
  return tempDirFixture(prefix, (dir) => {
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(dir, 'agentpicks'));
    for (const d of extraDirs) mkdirSync(join(dir, d), { recursive: true });
  });
}

export interface FakeRunOptions {
  setupExit?: number;
  artifacts?: Record<string, string>;
  egressRejects?: boolean;
  egressExit?: number;
  agentRejects?: string;
}

export function fakeSandboxProvider(run: FakeRunOptions = {}) {
  const execs: { command: string; options?: SandboxExecOptions }[] = [];
  const writes: string[] = [];
  const written = new Map<string, string>();
  let destroyed = 0;
  const artifacts: Record<string, string> = run.artifacts ?? {
    'meta.json': '{"exitCode":0,"wallSec":12.5}',
    'transcript.jsonl': '{"type":"result"}\n',
    'diff.patch': '+Sentry.init()\n',
  };
  const box: Sandbox & { imageDigest(): Promise<string> } = {
    id: 'fake-container',
    async exec(command, options) {
      execs.push({ command, options });
      if (command.includes('/api/public/egress-ip')) {
        if (run.egressRejects) throw new Error('docker exec failed');
        if (run.egressExit)
          return {
            exitCode: run.egressExit,
            stdout: '',
            stderr: 'curl: (22) The requested URL returned error: 404',
          };
        return { exitCode: 0, stdout: '203.0.113.7\n', stderr: '' };
      }
      if (command.includes('run-agent.sh') && run.agentRejects)
        throw new Error(run.agentRejects);
      if (command.includes('setup.sh'))
        return {
          exitCode: run.setupExit ?? 0,
          stdout: 'setup log',
          stderr: '',
        };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async spawn() {},
    async writeFile(path, content) {
      writes.push(path);
      written.set(path, content);
    },
    async readFile(path) {
      return artifacts[path.split('/').at(-1)!] ?? null;
    },
    async destroy() {
      destroyed++;
    },
    imageDigest: async () => TEST_DIGEST,
  };
  const provider: SandboxProvider = {
    name: 'fake',
    create: async () => box,
    get: async () => box,
  };
  return { provider, execs, writes, written, destroyed: () => destroyed };
}

export function createCliContext({
  io = fakeHost(),
  cwd = '/work',
  provider,
  platform = 'linux/amd64',
  stdinIsTerminal = false,
  splitLines = false,
  docker,
}: {
  io?: HostIo;
  cwd?: string;
  provider?: SandboxProvider;
  platform?: SandboxPlatform;
  stdinIsTerminal?: boolean;
  splitLines?: boolean;
  docker?: CliContext['docker'];
} = {}): CliContext & {
  lines: string[];
  errors: string[];
  dockerCalls: string[];
  labels: Record<string, string>[];
} {
  const lines: string[] = [];
  const errors: string[] = [];
  const dockerCalls: string[] = [];
  const labels: Record<string, string>[] = [];
  const activeProvider = provider ?? fakeSandboxProvider().provider;
  return {
    io,
    out: (line) =>
      splitLines ? lines.push(...line.split('\n')) : lines.push(line),
    err: (line) => errors.push(line),
    cwd,
    dockerfileDir: '/pkg/docker',
    stdinIsTerminal,
    lines,
    errors,
    dockerCalls,
    labels,
    docker:
      docker ??
      (provider !== undefined
        ? {
            version: async () => (dockerCalls.push('version'), '29.9.2'),
            platform: async () => (dockerCalls.push('platform'), platform),
            ...fakeImageDocker(platform, (args) =>
              dockerCalls.push(args.join(' ')),
            ),
            provider: (_image, given) => (labels.push(given), activeProvider),
          }
        : undefined),
  };
}

export function signedInHost(extraEnv: Record<string, string> = {}) {
  return fakeHost({
    commands: CLAUDE_CMD,
    env: { ANTHROPIC_API_KEY: TEST_KEY, ...DEVTUNE_ENV, ...extraEnv },
  });
}

export async function writeTestBundle(
  outDir: string,
  runId: string,
  artifacts: RunArtifacts,
  {
    kind = 'claude_code',
    version = '1.0.0',
    model = 'opus',
    category = 'error-tracking',
    setup,
    earlyStop = CATEGORY_EARLY_STOP['error-tracking']!,
    use,
    startedAt = '2026-11-11T12:00:00Z',
    wallSec = 0,
    commit,
    stack = 'nextjs',
    runnerVersion = '0.2.0',
    prompt = 'Add error tracking to this app.',
  }: {
    kind?: AgentKind;
    version?: string;
    model?: string;
    category?: string;
    setup?: BundleSetup;
    earlyStop?: EarlyStopPatterns | null;
    use?: BundleCheck | 'unchecked';
    startedAt?: string;
    wallSec?: number;
    commit?: string;
    stack?: string;
    runnerVersion?: string;
    prompt?: string;
  } = {},
) {
  const finishedAt = new Date(
    Date.parse(startedAt) + wallSec * 1000,
  ).toISOString();
  rmSync(join(outDir, runId), { recursive: true, force: true });
  const written = await writeBundle({
    outDir,
    manifest: {
      runId,
      runner: { name: '@devtune/agentpicks', version: runnerVersion },
      agent: { kind, version, model },
      host: { os: 'linux', arch: 'x64' },
      sandbox: { provider: 'docker', imageDigest: TEST_DIGEST, egressIp: null },
      ...(commit
        ? { repository: { remoteUrl: 'github.com/acme/app', commit } }
        : {
            stack: {
              slug: stack,
              starter: stack,
              lockDigest: hex64('a'),
            },
          }),
      request: {
        category,
        intent: use ? 'use' : 'add',
        prompt,
      },
      ...(use && use !== 'unchecked' ? { check: use } : {}),
      startedAt,
      finishedAt,
    },
    ...(setup ? { setup } : {}),
    ...(earlyStop ? { earlyStop } : {}),
    artifacts,
    counts: new Map(),
  });
  return written.dir;
}

const ERRORS = findCategoryRequests('error-tracking')!;

export function errorTrackingCopySetup(
  digest = hex64('b'),
  id = '1a000000-0000-4000-8000-000000000002',
) {
  return {
    id,
    slug: 'error-tracking-copy',
    name: 'Error tracking',
    kind: 'copy' as const,
    common_job: 'error-tracking',
    snapshot_digest: digest,
    requests: Object.fromEntries(
      ['add', 'recommend', 'hosted', 'improve'].map((intent) => [
        intent,
        ERRORS.prompts.find((p) => p.intent === intent)?.text ?? null,
      ]),
    ),
    tools: [
      {
        tool_key: 'sentry',
        display_name: 'Sentry',
        brand_domain: 'sentry.io',
        signals: {
          packages: {},
          configNames: [],
          importPatterns: [],
          brandDomains: [],
        },
      },
      ...templateToolRows('error-tracking', ['sentry']),
    ],
    own_tool_key: 'sentry',
    competitor_tool_keys: [],
    environments: [NEXTJS_ENV],
    agent_models: [{ agent: 'claude_code', model: 'claude-sonnet-5-5' }],
    building_blocks: null,
  };
}

export function ciCopySetup(digest = hex64('b')) {
  return {
    id: '1a000000-0000-4000-8000-0000000000c1',
    slug: 'ci-copy',
    name: 'CI/CD',
    kind: 'copy' as const,
    common_job: 'ci',
    snapshot_digest: digest,
    requests: Object.fromEntries(
      findCategoryRequests('ci')!.prompts.map((p) => [p.intent, p.text]),
    ),
    tools: templateToolRows('ci'),
    own_tool_key: null,
    competitor_tool_keys: [],
    environments: [NEXTJS_ENV],
    agent_models: [{ agent: 'claude_code', model: 'claude-sonnet-5-5' }],
    building_blocks: null,
  };
}
