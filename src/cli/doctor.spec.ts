/**
 * ABOUTME: Covers `agentpicks doctor` on a fake machine and a fake Docker: each check's ok, warn
 * and fail, the exit code, the --json shape, disk/image/cache accounting, and that no credential
 * value reaches its text or JSON output.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MUSE_CODE_LOCK } from '../run/muse-code-lock';
import { sandboxImageContext } from '../sandbox-image/context';
import { DockerRequiredError } from '../sandbox/docker';
import { planAgent } from './agent-plan';
import { lockedNpmVersion } from './agent-releases';
import { chooseAgent } from './discover';
import { doctorCommand, type DoctorHost } from './doctor';
import { TARGET } from './fake-devtune';
import { FAKE_HOME, FAKE_NOW, fakeHost, SHIPPED_DOCKERFILE } from './fake-host';
import { savedSession } from './fake-oauth';
import { RUNNER } from './help';
import { detectRepository, runRefusal } from './init-detect';
import { main } from './main';
import { defaultStack, firstReadyAgent } from './quick-try';
import { SANDBOX_IMAGE_FORMAT } from './sandbox-image';
import {
  createCliContext,
  fakeSandboxProvider,
  tempDirFixture,
} from './test-utils/cli-harness';

const TAG = `agentpicks-sandbox:${RUNNER.version}`;
const SAVED_LOGIN = `${FAKE_HOME}/.config/agentpicks/credentials.json`;
const HOUR = 3_600_000;
const NEXT = 'Next: agentpicks try';
const SANDBOX_LAYERS = ['sha256:almalinux', 'sha256:runtimes'];
const RECIPE = sandboxImageContext(SHIPPED_DOCKERFILE, 'x86_64').recipe;
const checkLines = (lines: string[]) =>
  lines.at(-1)?.startsWith('Next:') ? lines.slice(0, -2) : lines;

// `.Size` as the containerd image store reports it: the unpacked layers plus their compressed copies.
const sandboxInspect = ({
  platform = 'linux/amd64',
  digests = [],
  labels = { 'dev.devtune.agentpicks.recipe': RECIPE },
  size = 690_000_000,
}: {
  platform?: string;
  digests?: string[];
  labels?: Record<string, string>;
  size?: number;
} = {}) =>
  `${platform} ${size} ${JSON.stringify(SANDBOX_LAYERS)} ${JSON.stringify(digests)} ${JSON.stringify(labels)}`;
/** `docker history --human=false --format {{.Size}}` for the sandbox image: its layers' unpacked sizes, 549 MB. */
const SANDBOX_HISTORY = '300000000\n0\n249000000\n';

type Reply = { exitCode: number; stdout: string; stderr: string };
type CacheRecord = {
  ID: string;
  Parents: string[] | null;
  Description: string;
  Shared: boolean;
  Size: string;
};
/** The descriptions BuildKit wrote for the agent images' install step and the sandbox image's trust stage. */
const CACHE_STEPS = [
  'mount / from exec bash -lc bash /opt/agent-picks/install-agent.sh && rm -rf ~/.npm',
  'mount / from exec bash -lc bash /tmp/agentpicks-image/trust.sh && rm -rf /tmp/agentpicks-image',
];
let cacheIds = 0;
const cacheRecord = (
  step: 0 | 1 | string,
  Size: string,
  Shared = false,
  Parents: string[] | null = null,
  ID = `r${++cacheIds}`,
): CacheRecord => ({
  ID,
  Parents,
  Description: typeof step === 'string' ? step : CACHE_STEPS[step]!,
  Shared,
  Size,
});

function fakeDocker({
  version = '29.9.2',
  versionReply,
  info = 'x86_64\t/var/lib/docker\tArch Linux\tdevbox',
  image = sandboxInspect(),
  imageReply,
  endpoint = 'unix:///var/run/docker.sock',
  agentImages = [],
  agentImagesReply,
  buildCache = [],
  buildCacheReply,
  sandboxHistory = SANDBOX_HISTORY,
  throws = false,
}: {
  version?: string;
  versionReply?: Reply;
  info?: string;
  image?: string | null;
  imageReply?: Reply;
  endpoint?: string | null;
  agentImages?: [string, number, string[]][];
  agentImagesReply?: Reply;
  buildCache?: CacheRecord[];
  buildCacheReply?: Reply;
  sandboxHistory?: string | Reply;
  throws?: boolean;
} = {}) {
  const calls: string[][] = [];
  const ok = (stdout: string): Reply => ({ exitCode: 0, stdout, stderr: '' });
  const run = async (args: string[]): Promise<Reply> => {
    calls.push(args);
    if (throws) throw new DockerRequiredError('no docker command on PATH');
    if (args[0] === 'version') return versionReply ?? ok(`${version}\n`);
    if (args[0] === 'info') return ok(`${info}\n`);
    if (args[0] === 'context' && args[1] === 'show') return ok('default\n');
    if (args[0] === 'buildx' && args[1] === 'du') {
      if (buildCacheReply) return buildCacheReply;
      return ok(buildCache.map((r) => `${JSON.stringify(r)}\n`).join(''));
    }
    if (args[0] === 'context')
      return endpoint === null
        ? { exitCode: 1, stdout: '', stderr: 'context not found' }
        : ok(`${endpoint}\n`);
    if (args[0] === 'image' && args[1] === 'ls')
      return (
        agentImagesReply ?? ok(agentImages.map(([t]) => `${t}\n`).join(''))
      );
    if (args[0] === 'history') {
      const tag = args.at(-1)!;
      if (tag === TAG)
        return image === null
          ? { exitCode: 1, stdout: '', stderr: `No such image: ${TAG}` }
          : typeof sandboxHistory === 'string'
            ? ok(sandboxHistory)
            : sandboxHistory;
      // An agent image's unpacked size, as its layers' sizes.
      const [, size] = agentImages.find(([t]) => t === tag)!;
      return ok(`${size - 1000}\n0\n1000\n`);
    }
    if (args[0] === 'image' && args[3] === '{{json .RootFS.Layers}}')
      return ok(
        args
          .slice(4)
          .map((tag) => {
            const [, , layers] = agentImages.find(([t]) => t === tag)!;
            return `${JSON.stringify(layers)}\n`;
          })
          .join(''),
      );
    if (args[0] === 'image' && imageReply) return imageReply;
    if (args[0] === 'image')
      return image === null
        ? { exitCode: 1, stdout: '', stderr: `No such image: ${TAG}` }
        : ok(`${image}\n`);
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { run, calls };
}

type HostWithoutProbe = Omit<DoctorHost, 'agentVersion'> &
  Partial<Pick<DoctorHost, 'agentVersion'>>;
function doctorHost(
  docker = fakeDocker(),
  { node = '24.11.0', free = 120e9, deadline = 5000 } = {},
): HostWithoutProbe & { measured: string[] } {
  const measured: string[] = [];
  return {
    nodeVersion: node,
    hostname: 'devbox',
    freeBytes: (p) => (measured.push(p), free),
    docker: docker.run,
    dockerDeadlineMs: deadline,
    measured,
  };
}

const READY = {
  commands: { claude: '2.1.322 (Claude Code)' },
  env: {
    ANTHROPIC_API_KEY: 'sk-ant-env-secret-0001',
    DEVTUNE_API_KEY: TARGET.apiKey,
    DEVTUNE_PROJECT_ID: TARGET.projectId,
  },
};
async function doctor(
  machine: Parameters<typeof fakeHost>[0],
  host: HostWithoutProbe = doctorHost(),
  argv: string[] = [],
) {
  const ctx = createCliContext({ io: fakeHost(machine) });
  const code = await doctorCommand(argv, ctx, {
    agentVersion: async (path) => ctx.io.version(path),
    ...host,
  });
  return { code, lines: ctx.lines, errors: ctx.errors };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('an npm agent with no matching release', () => {
  const temp = tempDirFixture('agentpicks-missing-release-');

  it('refuses run and quick try before Docker, gives the fix in doctor and skips the agent in init defaults', async () => {
    const machine = {
      commands: { opencode: '2.5.1' },
      files: {
        [`${FAKE_HOME}/.config/opencode/opencode.json`]:
          '{"model":"openai/gpt-5"}',
      },
      env: { OPENAI_API_KEY: 'test-key' },
      fetch: vi.fn(async () => new Response(null, { status: 404 })),
    };
    const { lines } = await doctor(machine, doctorHost(), ['--json']);
    const agent = JSON.parse(lines.join('\n')).checks.find(
      (check: { agent?: string }) => check.agent === 'opencode',
    );
    expect(agent).toMatchObject({
      ready: false,
      fix: expect.stringMatching(
        /OpenCode 2\.5\.1.*npm view @opencode\/cli versions/,
      ),
    });

    for (const argv of [
      ['run', '--from', 'error-tracking', '--agent', 'opencode'],
      ['try'],
    ]) {
      const ctx = createCliContext({
        io: fakeHost(machine),
        cwd: temp.dir(),
        provider: fakeSandboxProvider().provider,
      });
      expect(await main(argv, ctx)).toBe(1);
      expect(ctx.errors).toContain(agent.fix);
      expect(ctx.dockerCalls).toEqual([]);
    }
    const detected = await detectRepository(temp.dir(), fakeHost(machine));
    expect(detected.agents).toEqual([]);
    // Each command retries the missing release, even in the same process.
    expect(machine.fetch).toHaveBeenCalledTimes(4);
  });
});

describe('agentpicks doctor', () => {
  it('checks a ready machine, picks the first ready agent for Next:, and omits Next: when blocked', async () => {
    const okRes = await doctor(READY);
    expect(okRes.code).toBe(0);
    expect(okRes.errors).toEqual([]);
    expect(okRes.lines.at(-1)).toBe(NEXT);
    expect(defaultStack('error-tracking')).toBe('express');

    const codex = {
      commands: { ...READY.commands, codex: 'codex-cli 0.173.0' },
      env: { ...READY.env, OPENAI_API_KEY: 'sk-openai-env-secret-0007' },
    };
    const { ANTHROPIC_API_KEY: _, ...noClaudeEnv } = codex.env;
    for (const machine of [codex, { ...codex, env: noClaudeEnv }]) {
      const { code, lines } = await doctor(machine);
      expect(code).toBe(0);
      expect(lines.at(-1)).toBe(NEXT);
      expect(await firstReadyAgent(fakeHost(machine))).toBe(
        machine === codex ? 'claude-code' : 'codex',
      );
    }
    // Claude Code's version unread in doctor's time: try may still pick it, so Next: names the agent.
    const slowClaude = {
      ...doctorHost(),
      agentVersion: async (path: string) =>
        path.endsWith('/claude') ? null : 'codex-cli 0.173.0',
    };
    expect((await doctor(codex, slowClaude)).lines.at(-1)).toBe(
      `${NEXT} --agent codex`,
    );

    expect(
      (
        await doctor({
          commands: READY.commands,
          env: { ANTHROPIC_API_KEY: 'sk-ant-env-secret-0001' },
        })
      ).lines.at(-1),
    ).toBe(NEXT);
    expect(
      (
        await doctor({
          commands: READY.commands,
          env: {
            ANTHROPIC_API_KEY: 'sk-ant-env-secret-0001',
            AGENTPICKS_REQUIRE_UPLOAD: '1',
          },
        })
      ).lines.at(-1),
    ).toBe(`${NEXT} --no-upload`);

    for (const [machine, host] of [
      [{ ...READY, env: noClaudeEnv }, doctorHost()],
      [READY, doctorHost(fakeDocker({ throws: true }))],
      [READY, doctorHost(fakeDocker(), { free: 12e9 })],
      [
        { ...READY, env: { ...READY.env, DEVTUNE_API_KEY: 'bad-secret' } },
        doctorHost(),
      ],
      [READY, { ...doctorHost(), freeBytes: () => null }],
    ] as const) {
      expect(
        (await doctor(machine, host)).lines.some((l) => l.startsWith('Next:')),
      ).toBe(false);
    }
  });

  it('reports Node, Docker daemon/deadline/info/arch, and disk space failures and warnings', async () => {
    expect(
      (await doctor(READY, doctorHost(fakeDocker(), { node: '18.19.0' }))).code,
    ).toBe(1);
    const noDocker = await doctor(
      READY,
      doctorHost(fakeDocker({ throws: true })),
    );
    expect(noDocker.code).toBe(1);
    expect(noDocker.lines[1]).toContain('no docker command');

    for (const [stderr, exitCode, expected] of [
      ['Cannot connect to the Docker daemon', 1, "isn't reachable"],
      ['permission denied while trying to connect', 1, 'refused'],
      ['', -1, 'within 5 s'],
    ] as const) {
      const res = await doctor(
        READY,
        doctorHost(
          fakeDocker({ versionReply: { exitCode, stdout: '', stderr } }),
        ),
      );
      expect(res.code).toBe(1);
      expect(res.lines[1]).toContain(expected);
    }

    const slow = fakeDocker();
    const slowRes = await doctor(
      READY,
      doctorHost(
        {
          ...slow,
          run: (args) =>
            args[0] === 'version' || args[0] === 'info'
              ? slow.run(args)
              : new Promise(() => {}),
        },
        { deadline: 20 },
      ),
    );
    expect(slowRes.code).toBe(0);
    expect(slowRes.lines[2]).toContain('not measured');
    expect(
      (
        await doctor(
          READY,
          doctorHost(
            { ...slow, run: () => new Promise(() => {}) },
            { deadline: 20 },
          ),
        )
      ).lines[1],
    ).toContain('0.02 s');

    const base = fakeDocker();
    const infoFail = await doctor(
      READY,
      doctorHost({
        ...base,
        run: async (args) =>
          args[0] === 'info'
            ? { exitCode: 1, stdout: '', stderr: 'tcp://dev:pw-0009@host' }
            : base.run(args),
      }),
    );
    expect(infoFail.code).toBe(1);
    expect(infoFail.lines.join('\n')).not.toContain('pw-0009');

    const badArch = await doctor(
      READY,
      doctorHost(
        fakeDocker({
          info: 'private unsupported platform\t/var/lib/docker\tArch Linux\tdevbox',
          imageReply: { exitCode: 1, stdout: '', stderr: 'i/o timeout' },
        }),
      ),
    );
    expect(badArch.code).toBe(1);
    expect(badArch.lines.join()).not.toContain('private');

    const lowDisk = await doctor(
      { ...READY, env: { ...READY.env, npm_command: 'exec' } },
      doctorHost(fakeDocker(), { free: 12.34e9 }),
    );
    expect(lowDisk.code).toBe(1);
    expect(lowDisk.lines[3]).toContain('npx @devtune/agentpicks cleanup');

    for (const options of [
      { info: 'x86_64\t/var/lib/docker\tDocker Desktop\tdocker-desktop' },
      { info: 'x86_64\t/var/lib/docker\tUbuntu 24.04\tcolima' },
      { endpoint: 'tcp://203.0.113.9:2376' },
      { endpoint: 'ssh://dev@devbox' },
      { endpoint: null },
    ]) {
      const host = doctorHost(fakeDocker(options));
      const res = await doctor(READY, host);
      expect(res.code).toBe(0);
      expect(host.measured).toEqual([]);
      expect(res.lines[2]).toContain('not measured');
    }
  });

  it('keeps an unanswered Docker probe in the JSON report without exposing its exception', async () => {
    const result = await doctor(
      READY,
      {
        ...doctorHost(),
        docker: async () => {
          throw new Error('private Docker endpoint');
        },
      },
      ['--json'],
    );
    expect(result.code).toBe(1);
    expect(result.lines.join()).not.toContain('private');
    expect(JSON.parse(result.lines[0]!).checks).toContainEqual(
      expect.objectContaining({
        check: 'docker',
        status: 'fail',
        fix: expect.stringContaining('docker version'),
      }),
    );
  });

  it('reports a broken install as a failed image check even on a cold machine', async () => {
    for (const [file, text] of [
      ['images.json', JSON.stringify({ sandbox: 'private invalid reference' })],
      ['Dockerfile', ''],
    ] as const) {
      const files = { [`/pkg/docker/${file}`]: text };
      const d = fakeDocker({ image: null });
      const result = await doctor({ ...READY, files }, doctorHost(d), [
        '--json',
      ]);
      expect(result.code).toBe(1);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]).not.toContain('private');
      expect(JSON.parse(result.lines[0]!)).toMatchObject({
        ok: false,
        checks: expect.arrayContaining([
          expect.objectContaining({
            check: 'sandbox-image',
            status: 'fail',
            built: null,
            fix: expect.stringContaining('@devtune/agentpicks'),
          }),
        ]),
      });
      expect(d.calls.some(([cmd]) => cmd === 'pull' || cmd === 'build')).toBe(
        false,
      );
    }
  });

  it('reports sandbox image provenance, agent image sizes, build cache, and cleanup thresholds', async () => {
    const ref = `ghcr.io/devtunehq/agentpicks-sandbox@sha256:3f2a91c0${'0'.repeat(56)}`;
    const pinned = {
      '/pkg/docker/images.json': JSON.stringify({ sandbox: ref }),
    };
    const imageLine = async (
      image: string | null,
      files: Record<string, string> = {},
      env: Record<string, string> = {},
    ) => {
      const d = fakeDocker({ image });
      const res = await doctor(
        { ...READY, files, env: { ...READY.env, ...env } },
        doctorHost(d),
      );
      expect(res.code).toBe(0);
      expect(d.calls.every((c) => c[0] !== 'pull')).toBe(true);
      return res.lines.join('\n');
    };
    expect(await imageLine(null, pinned)).toContain(
      `docker pull --platform linux/amd64 ${ref}`,
    );
    expect(await imageLine(null)).toContain('first run builds it');
    const disabled = await imageLine(null, pinned, { AGENTPICKS_NO_PULL: '1' });
    expect(disabled).toContain('AGENTPICKS_NO_PULL');
    expect(disabled).not.toContain('docker pull');
    expect(
      await imageLine(sandboxInspect({ digests: [ref] }), pinned),
    ).toContain('pulled from ghcr.io (sha256:3f2a91c0)');
    expect(
      await imageLine(sandboxInspect({ platform: 'linux/arm64' }), pinned),
    ).toContain('linux/amd64');
    expect(await imageLine(sandboxInspect({ labels: {} }), pinned)).toContain(
      `docker pull --platform linux/amd64 ${ref}`,
    );
    expect(
      (
        await doctor(
          READY,
          doctorHost(
            fakeDocker({
              imageReply: { exitCode: 1, stdout: '', stderr: 'i/o timeout' },
            }),
          ),
        )
      ).lines[3],
    ).toContain("couldn't check");

    const sharedDocker = fakeDocker({
      agentImages: [
        [
          `${TAG}-claude_code-2.1.336-0123456789ab`,
          2_849_000_000,
          [...SANDBOX_LAYERS, 'sha256:claude'],
        ],
        [
          `${TAG}-codex-0.174.0-ba9876543210`,
          2_749_000_000,
          ['sha256:almalinux', 'sha256:runtimes-before', 'sha256:codex'],
        ],
      ],
    });
    const imgJson = JSON.parse(
      (await doctor(READY, doctorHost(sharedDocker), ['--json'])).lines[0]!,
    ).checks[4];
    expect(sharedDocker.calls.find((c) => c[0] === 'image')).toEqual([
      'image',
      'inspect',
      '--format',
      SANDBOX_IMAGE_FORMAT,
      TAG,
    ]);
    expect(imgJson.images).toEqual([
      {
        tag: `${TAG}-claude_code-2.1.336-0123456789ab`,
        sizeBytes: 2_300_000_000,
        beyondSandboxImage: true,
      },
      {
        tag: `${TAG}-codex-0.174.0-ba9876543210`,
        sizeBytes: 2_749_000_000,
        beyondSandboxImage: false,
      },
    ]);

    expect(
      (
        await doctor(
          READY,
          doctorHost(
            fakeDocker({
              image: null,
              agentImages: [
                [`${TAG}-pi-1.8.0-0123456789ab`, 2_849_000_000, SANDBOX_LAYERS],
              ],
            }),
          ),
        )
      ).lines[4],
    ).toBe('ok    Agent images, 2.8 GB: Pi 1.8.0 2.8 GB');
    const lsFail = await doctor(
      READY,
      doctorHost(
        fakeDocker({
          agentImagesReply: {
            exitCode: 1,
            stdout: '',
            stderr: 'tcp://dev:pw-0009@host',
          },
        }),
      ),
    );
    expect(lsFail.code).toBe(0);
    expect(lsFail.lines.join('\n')).not.toContain('pw-0009');

    for (const size of [4.9e9, 5e9]) {
      const { lines } = await doctor(
        { ...READY, env: { ...READY.env, npm_command: 'exec' } },
        doctorHost(
          fakeDocker({ agentImages: [[`${TAG}-agent`, size, SANDBOX_LAYERS]] }),
        ),
      );
      expect(
        lines.some((l) => l.includes('npx @devtune/agentpicks cleanup')),
      ).toBe(size >= 5e9);
    }

    const cacheJson = JSON.parse(
      (
        await doctor(
          READY,
          doctorHost(
            fakeDocker({
              agentImages: [
                [
                  `${TAG}-claude_code-2.1.336-0123456789ab`,
                  3e9,
                  SANDBOX_LAYERS,
                ],
              ],
              buildCache: [cacheRecord(0, '1.6GB'), cacheRecord(1, '625.9MB')],
            }),
          ),
          ['--json'],
        )
      ).lines[0]!,
    ).checks[4];
    expect(cacheJson).toMatchObject({
      totalBytes: 2_451_000_000,
      buildCacheBytes: 2_225_900_000,
    });

    const filteredCache = await doctor(
      READY,
      doctorHost(
        fakeDocker({
          buildCacheReply: {
            exitCode: 0,
            stdout: [
              cacheRecord('other step', '9GB'),
              cacheRecord(0, '1GB'),
              cacheRecord(0, '3GB', true),
            ]
              .map((r) => JSON.stringify(r))
              .join('\n'),
            stderr: '',
          },
        }),
      ),
    );
    expect(filteredCache.lines[4]).toBe('ok    Agent Picks build cache, 1 GB');
    expect(
      (
        await doctor(
          READY,
          doctorHost(
            fakeDocker({ buildCache: [cacheRecord(0, '4700000000')] }),
          ),
        )
      ).lines[4],
    ).toBe('ok    Agent Picks build cache, 4.7 GB');
    expect(
      (
        await doctor(
          READY,
          doctorHost(fakeDocker({ buildCache: [cacheRecord(1, '40MB')] })),
        )
      ).lines.join('\n'),
    ).not.toContain('build cache');

    for (const [opts, env] of [
      [{ buildCacheReply: { exitCode: 1, stdout: '', stderr: 'bad' } }, {}],
      [
        { buildCacheReply: { exitCode: 0, stdout: 'ID SIZE\n', stderr: '' } },
        {},
      ],
      [{ buildCache: [cacheRecord(0, '4.7GB')] }, { BUILDX_BUILDER: 'depot' }],
    ] as [Parameters<typeof fakeDocker>[0], Record<string, string>][]) {
      const d = fakeDocker({
        ...opts,
        agentImages: [
          [`${TAG}-claude_code-2.1.336-0123456789ab`, 3e9, SANDBOX_LAYERS],
        ],
      });
      expect(
        JSON.parse(
          (
            await doctor(
              { ...READY, env: { ...READY.env, ...env } },
              doctorHost(d),
              ['--json'],
            )
          ).lines[0]!,
        ).checks[4].buildCacheBytes,
      ).toBeNull();
    }
  });

  it('counts only the build cache cleanup can remove: a stage chain counts until something else is built on it', async () => {
    // A local sandbox build's records as BuildKit described them, each built on the one before.
    const chain = [
      cacheRecord(
        'mount / from exec /bin/sh -c dnf install -y -q bind-utils',
        '280000000',
        false,
        null,
        'dnf',
      ),
      cacheRecord(
        '[ 3/13] COPY stages/trust.sh /tmp/agentpicks-image/',
        '5000',
        false,
        ['dnf'],
        'c1',
      ),
      cacheRecord(1, '4434000', false, ['c1'], 'r1'),
      cacheRecord(
        '[11/13] COPY root/opt/agent-picks/agent-tools.tsv root/opt/agent-picks/install-runtimes.sh /opt/agent-picks/',
        '26000',
        false,
        ['r1'],
        'c2',
      ),
      cacheRecord(
        '[12/13] COPY stages/tools.sh /tmp/agentpicks-image/',
        '5000',
        false,
        ['c2'],
        'c3',
      ),
      cacheRecord(
        'mount / from exec bash -lc bash /tmp/agentpicks-image/tools.sh && rm -rf /tmp/agentpicks-image ~/.npm',
        '1029000000',
        false,
        ['c3'],
        'r2',
      ),
    ];
    // An agent image built on it: its install step is Agent Picks', its `COPY root/ /` isn't recognisably so.
    const agent = [
      cacheRecord('[2/3] COPY root/ /', '8900', false, ['r2'], 'f'),
      cacheRecord(0, '578800000', false, ['f'], 'a'),
    ];
    const bytes = async (buildCache: CacheRecord[]) =>
      JSON.parse(
        (
          await doctor(
            READY,
            doctorHost(
              fakeDocker({
                buildCache,
                agentImages: [
                  [
                    `${TAG}-claude_code-2.1.336-0123456789ab`,
                    3e9,
                    SANDBOX_LAYERS,
                  ],
                ],
              }),
            ),
            ['--json'],
          )
        ).lines[0]!,
      ).checks[4].buildCacheBytes;
    expect(await bytes(chain)).toBe(5000 + 4434000 + 26000 + 5000 + 1029000000);
    expect(await bytes([...chain, ...agent])).toBe(578800000);
  });

  it("sizes each image by its unpacked layers, not the containerd store's total, and shows no size without a history", async () => {
    // agentpicks-sandbox:0.16.0 and its Claude Code image on a containerd store: `.Size` 2,454,884,459 counts the
    // compressed layers as well as the unpacked ones, 1,753,518,080.
    const claude = `${TAG}-claude_code-2.1.346-7928086208c5`;
    const sized = fakeDocker({
      image: sandboxInspect({ size: 2_454_884_459 }),
      sandboxHistory: '1345286144\n20480\n196317184\n0\n211894272\n',
      agentImages: [
        [claude, 2_059_284_480, [...SANDBOX_LAYERS, 'sha256:claude']],
      ],
    });
    const { lines } = await doctor(READY, doctorHost(sized));
    expect(lines[3]).toBe(`ok    Sandbox image ${TAG}, 1.8 GB, built here`);
    expect(lines[4]).toBe(
      'ok    Agent images, 0.3 GB beyond the sandbox image: Claude Code 2.1.346 0.3 GB',
    );
    const { checks } = JSON.parse(
      (await doctor(READY, doctorHost(sized), ['--json'])).lines[0]!,
    );
    expect(checks[3].sizeBytes).toBe(1_753_518_080);
    expect(checks[4].images[0].sizeBytes).toBe(305_766_400);

    for (const sandboxHistory of [
      { exitCode: 1, stdout: '', stderr: 'i/o timeout' },
      { exitCode: 0, stdout: '1.35GB\n0B\n', stderr: '' },
      { exitCode: 0, stdout: '', stderr: '' },
      { exitCode: 0, stdout: '0\n0\n0\n', stderr: '' },
    ]) {
      const unsized = fakeDocker({
        image: sandboxInspect({ size: 2_454_884_459 }),
        sandboxHistory,
      });
      expect((await doctor(READY, doctorHost(unsized))).lines[3]).toBe(
        `ok    Sandbox image ${TAG}, built here`,
      );
      expect(
        JSON.parse(
          (await doctor(READY, doctorHost(unsized), ['--json'])).lines[0]!,
        ).checks[3].sizeBytes,
      ).toBeNull();
    }
  });

  it('checks agent readiness, provider keys, model settings, parallel probes, and DevTune login states', async () => {
    expect((await doctor({ env: READY.env })).code).toBe(1);

    const multi = await doctor({
      commands: { opencode: '1.0.0', pi: '0.5.0' },
      env: {
        OPENAI_API_KEY: 'only-a-test-key',
        XDG_CONFIG_HOME: '/cfg',
        PI_CODING_AGENT_DIR: '/pi',
      },
      files: {
        '/cfg/opencode/opencode.jsonc': '{"model": "openai/gpt-6-luna"}',
        '/pi/settings.json':
          '{"defaultProvider": "anthropic", "defaultModel": "claude-sonnet-5-5"}',
      },
    });
    expect(multi.lines.join('\n')).toContain('ok    OpenCode 1.0.0');
    expect(multi.lines.join('\n')).toContain('warn  Pi 0.5.0');
    expect(multi.lines.join('\n')).not.toContain('only-a-test-key');

    for (const [cmd, file] of [
      ['opencode', '/cfg/opencode/opencode.json'],
      ['pi', '/pi/settings.json'],
    ] as const) {
      const m = {
        commands: { [cmd]: '1.0.0' },
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-env-secret-0001',
          XDG_CONFIG_HOME: '/cfg',
          PI_CODING_AGENT_DIR: '/pi',
        },
      };
      const unset = await doctor(m);
      expect(unset.code).toBe(1);
      const setting = /Set (.*) in \//.exec(unset.lines[5]!)![1]!;
      expect(
        (await doctor({ ...m, files: { [file]: `{${setting}}` } })).code,
      ).toBe(0);
    }

    const badModelIo = fakeHost({
      commands: { opencode: '1.0.0' },
      env: { XDG_CONFIG_HOME: '/cfg' },
      files: {
        '/cfg/opencode/opencode.json':
          '{"model": "anthropic/claude-sonnet-5-5"}',
      },
    });
    expect(() =>
      planAgent(
        chooseAgent(badModelIo, {
          agent: 'opencode',
          model: 'claude-sonnet-5-5',
        }),
      ),
    ).toThrow(/--model/);
    expect(() =>
      planAgent({
        kind: 'opencode',
        name: 'OpenCode',
        path: '/usr/local/bin/opencode',
        version: '2.4.4',
        sandboxVersion: '2.4.4',
        model: 'anthropic/',
        modelSource: '--model',
      }),
    ).toThrow(/anthropic\//);

    const started: string[] = [];
    const gate = Promise.withResolvers<void>();
    const pHost = doctorHost();
    pHost.agentVersion = async (path) => {
      started.push(path);
      if (started.length === 2) gate.resolve();
      await gate.promise;
      return path.endsWith('/claude') ? '2.1.322 (Claude Code)' : null;
    };
    const pRes = await doctor(
      { ...READY, commands: { ...READY.commands, codex: '' } },
      pHost,
    );
    expect(started).toEqual(['/usr/local/bin/claude', '/usr/local/bin/codex']);
    expect(pRes.code).toBe(0);
    expect(
      (await doctor(READY, { ...doctorHost(), agentVersion: async () => null }))
        .code,
    ).toBe(1);

    const withLogin = (
      saved: unknown,
      env: Record<string, string> = { DEVTUNE_API_BASE_URL: TARGET.baseUrl },
    ) =>
      doctor({
        commands: READY.commands,
        env: { ANTHROPIC_API_KEY: 'sk-ant-env-secret-0001', ...env },
        files: { [SAVED_LOGIN]: JSON.stringify(saved) },
      });

    expect(
      checkLines((await withLogin(savedSession(FAKE_NOW + HOUR))).lines).at(-1),
    ).toContain(TARGET.projectId);
    expect(
      checkLines(
        (
          await withLogin(
            { projectId: TARGET.projectId, apiKey: TARGET.apiKey },
            {},
          )
        ).lines,
      ).at(-1),
    ).toContain(SAVED_LOGIN);
    expect(
      checkLines(
        (
          await doctor({
            ...READY,
            env: { ...READY.env, DEVTUNE_PROJECT_ID: '' },
          })
        ).lines,
      ).at(-1),
    ).toContain('read from DevTune on upload');
    expect(
      checkLines(
        (
          await withLogin({
            ...savedSession(FAKE_NOW + HOUR),
            scopes: ['visibility.read'],
          })
        ).lines,
      ).at(-2),
    ).toContain('agent_picks.run');

    const { baseUrl: _, ...withoutBaseUrl } = savedSession(FAKE_NOW + HOUR);
    for (const saved of [
      withoutBaseUrl,
      { ...savedSession(FAKE_NOW + HOUR), tokenEndpoint: 'not a url' },
    ]) {
      const bad = await withLogin(saved);
      expect(bad.code).toBe(1);
      expect(bad.lines.at(-1)).toContain("can't be read");
    }
  });

  it('marks a binary agent not ready when run would refuse its version, as run says, and looks up nothing for a pin', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      return url === 'https://api.meta.ai/muse-code/channels/muse-stable'
        ? Response.json({
            version: MUSE_CODE_LOCK.version,
            manifest_url: 'https://muse.example/manifest.json',
            state: 'public',
          })
        : new Response('{}', { status: 503 });
    });
    const muse = (
      release: string,
      others: Record<string, string> = {
        claude: lockedNpmVersion('claude_code'),
      },
    ) => ({
      commands: {
        ...others,
        muse: `Muse Code ${release.split('-')[0]} (${release})`,
      },
      env: { ...READY.env, META_API_KEY: 'meta-key-0000000000' },
    });
    const agentLine = (lines: string[], name: string) =>
      lines.find((line) => line.includes(`${name} `) && line.includes(' at '));

    // Claude Code and Muse Code at its pin are ready with no lookup.
    const pinned = await doctor(muse(MUSE_CODE_LOCK.version));
    expect(agentLine(pinned.lines, 'Muse Code')).toContain('ready to run');
    expect(asked).toEqual([]);

    // A Muse Code release that is neither the pin nor muse-stable: not ready, with run's own refusal as the fix.
    const onlyMuse = fakeHost(muse('1.4.25-R9361.1', {}));
    const refusal = (
      await runRefusal(chooseAgent(onlyMuse, { agent: 'muse-code' }), onlyMuse)
    )?.message;
    expect(refusal).toBeTruthy();
    const old = await doctor(muse('1.4.25-R9361.1'));
    expect(agentLine(old.lines, 'Muse Code')).toContain('not ready to run');
    expect(old.lines.join('\n')).toContain(refusal);
    const json = await doctor(muse('1.4.25-R9361.1'), doctorHost(), ['--json']);
    expect(JSON.parse(json.lines.join('\n')).checks).toContainEqual(
      expect.objectContaining({
        check: 'agent',
        agent: 'muse-code',
        ready: false,
        fix: expect.stringContaining(refusal!),
      }),
    );
    // Neither quick try nor init detection chooses it.
    await expect(firstReadyAgent(onlyMuse)).rejects.toThrow(refusal);
    expect((await detectRepository('/', onlyMuse)).agents).toEqual([]);

    // A lookup that fails is a failed lookup, not ready.
    const agy = await doctor({
      commands: { agy: '9.3.0' },
      env: { GEMINI_API_KEY: 'AIza-customer-key-0000' },
    });
    expect(agentLine(agy.lines, 'Antigravity CLI')).toContain(
      'not ready to run',
    );
  });

  it('prints --json shape, never leaks secrets/URLs/passwords in text or JSON, and refuses bad CLI flags', async () => {
    const jsonRes = await doctor(
      { ...READY, commands: { ...READY.commands, opencode: '2.4.4' } },
      doctorHost(fakeDocker({ image: null })),
      ['--json'],
    );
    expect(jsonRes.code).toBe(0);
    expect(JSON.parse(jsonRes.lines[0]!)).toMatchObject({
      ok: true,
      checks: [
        { check: 'node', status: 'ok', version: '24.11.0', required: '>=20' },
        { check: 'docker', status: 'ok', version: '29.9.2' },
        { check: 'docker-disk', status: 'ok', freeBytes: 120e9 },
        { check: 'sandbox-image', status: 'ok', built: false, tag: TAG },
        { check: 'agent', status: 'ok', agent: 'claude-code', ready: true },
        { check: 'agent', status: 'warn', agent: 'opencode', ready: false },
        {
          check: 'devtune',
          status: 'ok',
          signIn: 'api-key',
          projectId: TARGET.projectId,
        },
      ],
    });

    const forbidden = [
      'sk-ant-env-secret-0001',
      'sk-ant-oat01-file-secret-0003',
      'sk-ant-ort01-refresh-secret-0004',
      'codex-refresh-secret-0005',
      'codex-id-secret-0006',
      'access-one',
      'refresh-one',
      TARGET.apiKey,
      'hunter2-secret-0007',
      'hunter2secret0007',
      'pass word-secret-0008',
      'alice-user',
      's3cret-pass',
      'SyntheticKey0010',
      'SyntheticFile0012',
    ];
    const signIns = {
      [`${FAKE_HOME}/.claude/.credentials.json`]: JSON.stringify({
        claudeAiOauth: {
          accessToken: 'sk-ant-oat01-file-secret-0003',
          refreshToken: 'sk-ant-ort01-refresh-secret-0004',
          expiresAt: FAKE_NOW + 8 * HOUR,
        },
      }),
      [`${FAKE_HOME}/.codex/auth.json`]: JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: 'codex-id-secret-0006',
          access_token: 'codex-access-expired',
          refresh_token: 'codex-refresh-secret-0005',
        },
      }),
    };
    const leakDocker = fakeDocker({
      versionReply: {
        exitCode: 1,
        stdout: '',
        stderr:
          'unable to parse `tcp://dev:pass word-secret-0008@203.0.113.9:2376`',
      },
    });
    for (const [machine, host] of [
      [
        {
          commands: { ...READY.commands, codex: 'codex-cli 0.173.0' },
          env: {
            ...READY.env,
            DEVTUNE_API_BASE_URL: TARGET.baseUrl,
            ANTHROPIC_BASE_URL: 'https://alice-user:s3cret-pass@localhost:8443',
          },
          files: {
            ...signIns,
            [SAVED_LOGIN]: JSON.stringify(savedSession(FAKE_NOW + HOUR)),
          },
        },
        doctorHost(),
      ],
      [
        {
          ...READY,
          env: {
            ...READY.env,
            DEVTUNE_API_BASE_URL:
              'https://dev:hunter2-secret-0007@devtune.test/api/v2',
          },
        },
        doctorHost(leakDocker),
      ],
      [
        {
          ...READY,
          env: {
            ...READY.env,
            DEVTUNE_API_KEY: 'not a key SyntheticKey0010',
            DEVTUNE_PROJECT_ID: 'dtk_live_hunter2secret0007',
          },
          files: { [SAVED_LOGIN]: '{not json SyntheticFile0012' },
        },
        doctorHost(),
      ],
    ] as [Parameters<typeof fakeHost>[0], HostWithoutProbe][]) {
      for (const argv of [[], ['--json']]) {
        const output = [
          ...(await doctor(machine, host, argv)).lines,
          ...(await doctor(machine, host, argv)).errors,
        ].join('\n');
        for (const secret of forbidden) expect(output).not.toContain(secret);
      }
    }

    const badCtx = createCliContext({ io: fakeHost(READY) });
    expect(await main(['doctor', '--verbose'], badCtx)).toBe(1);
    expect(badCtx.errors[0]).toContain('--json only');
  });
});
