/**
 * ABOUTME: Covers `ensureAgentImage`, `agentImageProvider`, `removeOlderImages`, `removeSupersededAgentImages`,
 * `cleanupDocker`, `removeSessionContainers`, and `runRequirements` against recording fake Docker implementations.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ENVIRONMENTS } from '../catalogue/environments';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { runInSandbox } from '../run/sandbox-run';
import type { DockerResult } from '../sandbox/docker';
import type { SandboxPlatform } from '../sandbox/platform';
import { SandboxSetupError } from '../sandbox/provider';
import { removeSupersededAgentImages } from './agent-image-removal';
import { FAKE_DOCKER_DIR, fakeHost } from './fake-host';
import {
  agentImageProvider,
  buildCacheLine,
  cleanupDocker,
  ensureAgentImage,
  removeOlderImages,
  removeSessionContainers,
  runRequirements,
  type DockerRun,
} from './image';
import { cancelSandboxes, trackSandboxes } from './run-command';
import { describeOutcome } from './run-outcome';
import type { NamedStage } from './run-progress';
import { ensureSandboxImage } from './sandbox-image';

const OK = { exitCode: 0, stdout: '', stderr: '' };
type Reply = Partial<DockerResult> | (() => Partial<DockerResult>);
const fakeDocker = (answers: [string, Reply][]) => {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    const reply = answers.find(([m]) => args.join(' ').startsWith(m))?.[1];
    return { ...OK, ...(typeof reply === 'function' ? reply() : reply) };
  };
  return { run, calls };
};

const LABELLED =
  'image ls --no-trunc --filter label=dev.devtune.agentpicks --format';
const CURRENT =
  'image ls --no-trunc --filter label=dev.devtune.agentpicks.version=0.2.0';
const IMAGES =
  'sha256:new agentpicks-sandbox:0.2.0\nsha256:old agentpicks-sandbox:0.1.0\nsha256:dangling <none>:<none>';
const stageLabel = (stage: string | NamedStage) =>
  typeof stage === 'string' ? stage : stage.label;
const BUILT = { exitCode: 0, output: '' };
const CODEX = {
  kind: 'codex',
  name: 'Codex',
  sandboxVersion: '0.173.0',
} as const;
const SANDBOX = 'agentpicks-sandbox:0.6.0';

function readContext(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }))
      if (entry.isDirectory()) walk(join(path, entry.name));
      else
        files[relative(dir, join(path, entry.name))] = readFileSync(
          join(path, entry.name),
          'utf8',
        );
  };
  walk(dir);
  return files;
}

function agentDocker({
  id = 'sha256:base',
  present = () => false,
  build = () => ({}),
  free = 50e9,
  buildx = true,
}: {
  id?: string;
  present?: () => boolean;
  build?: () => Partial<DockerResult>;
  free?: number;
  buildx?: boolean;
} = {}) {
  const contexts: Record<string, string>[] = [];
  const options: Parameters<DockerRun>[1][] = [];
  const docker = fakeDocker([
    [
      'buildx version',
      buildx
        ? { stdout: 'github.com/docker/buildx v0.12.1\n' }
        : {
            exitCode: 1,
            stderr: "docker: 'buildx' is not a docker command.\n",
          },
    ],
    ['image inspect --format {{.Id}}', { stdout: `${id}\n` }],
    ['run --rm', { stdout: `     Avail\n${free}\n` }],
    [
      'image inspect --format {{.Os}}',
      () =>
        present()
          ? { stdout: 'linux/amd64\n' }
          : { exitCode: 1, stderr: 'No such image' },
    ],
    ['build', build],
  ]);
  const run: DockerRun = async (args, given) => {
    if (args[0] === 'build') {
      contexts.push(readContext(args.at(-1)!));
      options.push(given);
    }
    return docker.run(args);
  };
  return { run, calls: docker.calls, contexts, options };
}

const ensure = (
  overrides: Partial<Parameters<typeof ensureAgentImage>[0]> & {
    run: DockerRun;
  },
) =>
  ensureAgentImage({
    sandbox: SANDBOX,
    agent: CODEX,
    platform: 'linux/amd64',
    stage: () => {},
    ...overrides,
  });

describe('ensureAgentImage', () => {
  const tagFor = (
    agent: Parameters<typeof ensureAgentImage>[0]['agent'],
    {
      id = 'sha256:base',
      platform = 'linux/amd64',
    }: { id?: string; platform?: SandboxPlatform } = {},
  ) =>
    ensure({
      agent,
      platform,
      run: fakeDocker([
        ['image inspect --format {{.Id}}', { stdout: `${id}\n` }],
        ['image inspect --format {{.Os}}', { stdout: `${platform}\n` }],
      ]).run,
    });

  it('keys image tags by sandbox id, agent, version, and arch, and reuses existing tags without building', async () => {
    const tag = await tagFor(CODEX);
    expect(tag).toMatch(
      /^agentpicks-sandbox:0\.6\.0-codex-0\.173\.0-[0-9a-f]{12}$/,
    );
    expect(await tagFor(CODEX)).toBe(tag);
    const others = await Promise.all([
      tagFor({ ...CODEX, sandboxVersion: '0.174.0' }),
      tagFor(CODEX, { id: 'sha256:rebuilt' }),
      tagFor(CODEX, { platform: 'linux/arm64' }),
      tagFor({
        kind: 'claude_code',
        name: 'Claude Code',
        sandboxVersion: '0.173.0',
      }),
    ]);
    expect(new Set([tag, ...others]).size).toBe(5);
    expect(await tagFor({ ...CODEX, sandboxVersion: '1.0.0+build.5' })).toMatch(
      /1\.0\.0_build\.5-[0-9a-f]{12}$/,
    );

    const docker = agentDocker({ present: () => true });
    const log: string[] = [];
    const reused = await ensure({
      run: docker.run,
      stage: (l) => log.push(stageLabel(l)),
    });
    expect(docker.calls).toEqual([
      ['image', 'inspect', '--format', '{{.Id}}', SANDBOX],
      ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', reused],
    ]);
    expect(log).toEqual([]);
  });

  it('builds missing npm and Antigravity images and supports classic builder fallback', async () => {
    let built = false;
    const docker = agentDocker({
      present: () => built,
      build: () => ((built = true), {}),
    });
    const log: string[] = [];
    const tag = await ensure({
      run: docker.run,
      stage: (l) => log.push(stageLabel(l)),
    });
    expect(log).toEqual([
      'Installing Codex 0.173.0 into a cached image (once per version)',
    ]);
    const buildCall = docker.calls.find((c) => c[0] === 'build')!;
    expect(buildCall.slice(0, -1)).toEqual([
      'build',
      '--platform',
      'linux/amd64',
      '--label',
      'dev.devtune.agentpicks=agent',
      '--tag',
      tag,
    ]);
    expect(docker.options).toEqual([{ timeoutMs: 600_000, signal: undefined }]);
    expect(existsSync(buildCall.at(-1)!)).toBe(false);
    const [ctx] = docker.contexts;
    expect(Object.keys(ctx!).sort()).toEqual([
      'Dockerfile',
      'root/opt/agent-picks/install-agent-version.sh',
      'root/opt/agent-picks/install-agent.sh',
    ]);
    expect(ctx!['root/opt/agent-picks/install-agent-version.sh']).toContain(
      "'@openai/codex@0.173.0'",
    );
    const installSh = ctx!['root/opt/agent-picks/install-agent.sh']!;
    expect(
      installSh.trimEnd().endsWith('source $S/install-agent-version.sh'),
    ).toBe(true);

    let classicBuilt = false;
    const classic = agentDocker({
      buildx: false,
      present: () => classicBuilt,
      build: () => ((classicBuilt = true), {}),
    });
    expect(await ensure({ run: classic.run })).toBe(tag);
    expect(classic.options).toEqual([
      { timeoutMs: 600_000, signal: undefined, env: { DOCKER_BUILDKIT: '0' } },
    ]);

    let agBuilt = false;
    const agDocker = agentDocker({
      present: () => agBuilt,
      build: () => ((agBuilt = true), {}),
    });
    await ensure({
      agent: {
        kind: 'antigravity',
        name: 'Antigravity CLI',
        sandboxVersion: ANTIGRAVITY_LOCK.version,
      },
      run: agDocker.run,
    });
    expect(Object.keys(agDocker.contexts[0]!)).not.toContain(
      'root/opt/agent-picks/install-agent-version.sh',
    );
    expect(
      agDocker.contexts[0]!['root/opt/agent-picks/install-antigravity.sh'],
    ).toContain(ANTIGRAVITY_LOCK.sha256);
  });

  it('keeps rejected Docker commands private and preserves cancellation during a build', async () => {
    const docker = agentDocker();
    const interrupt = new AbortController();
    const rejected = (cancel: boolean) =>
      ensure({
        signal: interrupt.signal,
        run: async (args) => {
          if (args[0] !== 'build') return docker.run(args);
          if (cancel) interrupt.abort();
          throw new Error('private-builder-marker');
        },
      });
    const failure = rejected(false);
    await expect(failure).rejects.toBeInstanceOf(SandboxSetupError);
    await expect(failure).rejects.toThrow(/Codex 0\.173\.0.*docker version/);
    await expect(failure).rejects.not.toThrow('private-builder-marker');
    await expect(rejected(true)).rejects.toThrow('This operation was aborted');
  });

  it('keeps the build status when Docker rejects the final image inspection', async () => {
    const docker = agentDocker();
    let built = false;
    const failure = ensure({
      run: async (args) => {
        if (built && args[1] === 'inspect')
          throw new Error('private-inspect-marker');
        if (args[0] !== 'build') return docker.run(args);
        built = true;
        return { ...OK, exitCode: 23, stderr: 'private-build-marker' };
      },
    });
    await expect(failure).rejects.toThrow(/docker build exit 23/);
    await expect(failure).rejects.not.toThrow(/private-.*-marker/);
  });

  it('handles concurrent race, timeouts, aborts, disk check, and missing images', async () => {
    let raced = false;
    expect(
      await ensure({
        run: agentDocker({
          present: () => raced,
          build: () => (
            (raced = true),
            { exitCode: 1, stderr: 'image already exists' }
          ),
        }).run,
      }),
    ).toMatch(/^agentpicks-sandbox:0\.6\.0-codex-/);

    const timed = agentDocker({
      build: () => ({ exitCode: -1, stderr: '#7 [3/4] RUN npm install -g' }),
    });
    await expect(ensure({ run: timed.run })).rejects.toThrow(/timeout 600 s/);
    expect(existsSync(timed.calls.find((c) => c[0] === 'build')!.at(-1)!)).toBe(
      false,
    );

    const interrupt = new AbortController();
    const baseAbort = agentDocker({ build: () => ({ exitCode: -1 }) });
    let inspects = 0;
    const aborted = ensure({
      run: async (args, opts) => {
        const reply = await baseAbort.run(args, opts);
        if (args[1] === 'inspect' && args[3] !== '{{.Id}}' && ++inspects === 2)
          interrupt.abort();
        return reply;
      },
      signal: interrupt.signal,
    });
    await expect(aborted).rejects.toThrow('This operation was aborted');
    await expect(aborted).rejects.not.toBeInstanceOf(SandboxSetupError);

    const lowDisk = agentDocker({ free: 19e9 });
    await expect(
      ensure({ run: lowDisk.run, env: { npm_command: 'exec' } }),
    ).rejects.toThrow(/npx @devtune\/agentpicks cleanup/);
    expect(lowDisk.calls.some((c) => c[0] === 'build')).toBe(false);

    await expect(ensure({ run: agentDocker().run })).rejects.toThrow(
      /agentpicks-sandbox:0\.6\.0-codex-.*docker buildx use default/,
    );
    for (const step of ['image inspect', 'run --rm']) {
      const failure = ensure({
        run: fakeDocker([
          [step, { exitCode: 1, stderr: 'private-probe-marker' }],
        ]).run,
      });
      await expect(failure).rejects.toThrow(/docker version/);
      await expect(failure).rejects.not.toThrow('private-probe-marker');
    }
  });
});

describe('agentImageProvider', () => {
  const noStart = () => {
    throw new Error('no sandbox starts from an unbuilt image');
  };
  const makeProv = (
    run: DockerRun,
    extra: Partial<Parameters<typeof agentImageProvider>[0]> = {},
  ) =>
    agentImageProvider({
      sandbox: SANDBOX,
      agent: CODEX,
      platform: 'linux/amd64',
      run,
      provider: noStart,
      ...extra,
    })(() => {});

  it('memoizes failed builds, reports stage outcomes, and stops builds/starts on interrupt', async () => {
    const docker = agentDocker({
      build: () => ({ exitCode: 1, stderr: 'npm error 404 Not Found\n' }),
    });
    const provider = makeProv(docker.run);
    await expect(provider.create({ timeoutMin: 1 })).rejects.toThrow(
      /docker build exit 1/,
    );
    const callCount = docker.calls.length;
    await expect(provider.create({ timeoutMin: 1 })).rejects.toThrow(
      /docker build exit 1/,
    );
    expect(docker.calls).toHaveLength(callCount);
    expect(docker.calls.filter((c) => c[0] === 'build')).toHaveLength(1);

    const failedRun = async (d: ReturnType<typeof agentDocker>) => {
      const run = await runInSandbox(
        {
          id: 'run-1',
          environment: ENVIRONMENTS[0]!,
          signals: { earlyStop: { installPattern: 'x', codePattern: 'x' } },
          agent: 'codex',
          model: 'default',
          prompt: 'Add error tracking.',
        },
        makeProv(d.run),
        { configure: () => ({}), redact: (t) => t },
      );
      return describeOutcome(
        { runId: 'run-1', run, bundle: null, agentError: [], redact: (t) => t },
        { agent: 'Codex', version: '0.173.0' },
      )[0];
    };
    expect(
      await failedRun(
        agentDocker({
          build: () => ({ exitCode: 1, stderr: 'npm error 404\n' }),
        }),
      ),
    ).toMatch(
      /Failed at installing Codex 0\.173\.0.*docker build exit 1.*network access/,
    );
    expect(
      await failedRun(agentDocker({ build: () => ({ exitCode: -1 }) })),
    ).toMatch(/Failed at installing Codex 0\.173\.0.*600 s/);
    expect(await failedRun(agentDocker())).toMatch(
      /Failed at installing Codex 0\.173\.0.*depot configure-docker --uninstall/,
    );
    expect(await failedRun(agentDocker({ free: 19e9 }))).toMatch(
      /Failed at create.*19 GB free/,
    );

    const interrupt = new AbortController();
    let started = 0;
    const readyProv = makeProv(agentDocker({ present: () => true }).run, {
      signal: interrupt.signal,
      provider: () => ({
        name: 'docker',
        create: async () => {
          started++;
          throw new Error('the fake starts nothing');
        },
        get: async () => {
          throw new Error('unused');
        },
      }),
    });
    await expect(readyProv.create({ timeoutMin: 1 })).rejects.toThrow(
      'the fake starts nothing',
    );
    interrupt.abort();
    await expect(readyProv.create({ timeoutMin: 1 })).rejects.toThrow(
      'This operation was aborted',
    );
    expect(started).toBe(1);

    const builds = new AbortController();
    const base = agentDocker();
    let contextDir = '';
    let stopped = false;
    const run: DockerRun = async (args, opts) => {
      if (args[0] !== 'build') return base.run(args, opts);
      contextDir = args.at(-1)!;
      await new Promise((r) => opts?.signal?.addEventListener('abort', r));
      stopped = true;
      return { ...OK, exitCode: -1 };
    };
    const tracked = [trackSandboxes(makeProv(run, { signal: builds.signal }))];
    const creating = tracked[0]!.provider.create({ timeoutMin: 1 });
    await vi.waitFor(() => expect(contextDir).not.toBe(''));
    expect(existsSync(contextDir)).toBe(true);
    await cancelSandboxes(tracked, builds, 'session-1', run);
    expect(stopped).toBe(true);
    expect(existsSync(contextDir)).toBe(false);
    await expect(creating).rejects.toThrow('This operation was aborted');
    const afterCancel = base.calls.length;
    await expect(
      tracked[0]!.provider.create({ timeoutMin: 1 }),
    ).rejects.toThrow('This operation was aborted');
    expect(base.calls).toHaveLength(afterCancel);
  });
  it("builds the image again, once, for the runs that find another agentpicks's build removed it", async () => {
    const store = imageStore();
    await store.build([
      'build',
      '--label',
      'dev.devtune.agentpicks=image',
      '--label',
      'dev.devtune.agentpicks.version=0.6.0',
      '--tag',
      SANDBOX,
      '/pkg/docker',
    ]);
    const started: string[] = [];
    const forRun = agentImageProvider({
      sandbox: SANDBOX,
      agent: CODEX,
      platform: 'linux/amd64',
      run: store.run,
      provider: (tag) => ({
        name: 'docker',
        create: async () => {
          started.push(tag);
          throw new Error('the fake starts nothing');
        },
        get: async () => {
          throw new Error('unused');
        },
      }),
    });
    const builds = () => store.calls.filter((c) => c[0] === 'build').length;
    const first = forRun(() => {}).create({ timeoutMin: 1 });
    await expect(first).rejects.toThrow('the fake starts nothing');
    const [tag] = started;
    expect(builds()).toBe(1);
    // Another agentpicks's build of a newer Codex removes it while no run of this one holds a container.
    const newer = await ensure({
      run: store.run,
      agent: { ...CODEX, sandboxVersion: '0.174.0' },
    });
    expect(store.images.map((i) => i.ref)).toEqual([SANDBOX, newer]);
    const stages: string[][] = [[], []];
    await Promise.all(
      stages.map((log) =>
        expect(
          forRun((l) => log.push(stageLabel(l))).create({ timeoutMin: 1 }),
        ).rejects.toThrow('the fake starts nothing'),
      ),
    );
    expect(builds()).toBe(3);
    expect(started).toEqual([tag, tag, tag]);
    // Built again without removing the other agentpicks's image in turn.
    expect(store.images.map((i) => i.ref)).toEqual([SANDBOX, newer, tag]);
    expect(stages.flat().sort()).toEqual([
      'Installing Codex 0.173.0 into a cached image (once per version)',
      'Starting the sandbox',
      'Starting the sandbox',
      "Waiting for Codex's image",
    ]);
  });
});

function imageStore(platform: SandboxPlatform = 'linux/amd64') {
  const images: { id: string; ref: string; labels: Map<string, string> }[] = [];
  /** The image each container, running or stopped, was made from, by tag. */
  const containers: string[] = [];
  const land = (args: string[]) => {
    const ref = args[args.indexOf('--tag') + 1]!;
    const df = join(args.at(-1)!, 'Dockerfile');
    const from = existsSync(df)
      ? /^FROM (\S+)/.exec(readFileSync(df, 'utf8'))?.[1]
      : undefined;
    const base = images.find((i) => i.ref === from);
    for (const i of images) if (i.ref === ref) i.ref = '<none>:<none>';
    const labels = new Map([
      ...(base?.labels ?? []),
      ...args
        .filter((_, idx) => args[idx - 1] === '--label')
        .map((l) => l.split('=') as [string, string]),
    ]);
    images.push({ id: `sha256:${images.length + 1}`, ref, labels });
  };
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    const [cmd, sub] = args;
    if (cmd === 'build') land(args);
    if (cmd === 'run') return { ...OK, stdout: '50000000000\n' };
    if (cmd === 'image' && sub === 'inspect') {
      const img = images.find((e) => e.ref === args.at(-1));
      if (!img) return { ...OK, exitCode: 1, stderr: 'No such image' };
      return {
        ...OK,
        stdout:
          args[3] === '{{.Id}}'
            ? `${img.id}\n`
            : args[3] === '{{.Os}}/{{.Architecture}}'
              ? `${platform}\n`
              : `${platform} 1 [] [] ${JSON.stringify(Object.fromEntries(img.labels))}\n`,
      };
    }
    if (cmd === 'image' && sub === 'ls') {
      const [key, value] = args[args.indexOf('--filter') + 1]!.slice(
        'label='.length,
      ).split('=');
      return {
        ...OK,
        stdout: images
          .filter(
            (i) =>
              i.labels.has(key!) &&
              (value === undefined || i.labels.get(key!) === value),
          )
          .map((i) =>
            args.at(-1) === '{{.Repository}}:{{.Tag}}'
              ? i.ref
              : `${i.id} ${i.ref}`,
          )
          .join('\n'),
      };
    }
    if (cmd === 'ps') {
      const ancestor = args
        .find((a) => a.startsWith('ancestor='))
        ?.slice('ancestor='.length);
      return {
        ...OK,
        stdout: containers
          .flatMap((ref, i) => (ref === ancestor ? [`c${i}\n`] : []))
          .join(''),
      };
    }
    if (cmd === 'image' && sub === 'rm')
      for (const ref of args.slice(2).filter((a) => !a.startsWith('--'))) {
        const at = images.findIndex((i) => i.ref === ref || i.id === ref);
        if (at < 0) return { ...OK, exitCode: 1, stderr: 'No such image' };
        // As Docker does, unforced: an image a container was made from stays.
        if (!args.includes('--force') && containers.includes(images[at]!.ref))
          return {
            ...OK,
            exitCode: 1,
            stderr: `conflict: unable to remove repository reference "${ref}" (must force)`,
          };
        images.splice(at, 1);
      }
    return OK;
  };
  return {
    run,
    build: async (args: string[]) => (land(args), BUILT),
    images,
    containers,
    calls,
  };
}

describe('removeOlderImages', () => {
  it('keeps concurrent sibling agent images on the new version and sweeps older ones', async () => {
    const store = imageStore();
    const sandboxCfg = (version: string) => ({
      version,
      platform: 'linux/amd64' as const,
      dockerfileDir: FAKE_DOCKER_DIR,
      readFile: fakeHost().readFile,
      env: {},
      run: store.run,
      build: store.build,
    });
    await ensureSandboxImage(sandboxCfg('0.5.0'));
    const older = await ensure({
      sandbox: 'agentpicks-sandbox:0.5.0',
      run: store.run,
    });
    let other = '';
    const res = await ensureSandboxImage({
      ...sandboxCfg('0.6.0'),
      run: async (args, opts) => {
        if (args[1] === 'ls' && !other)
          other = await ensure({
            sandbox: 'agentpicks-sandbox:0.6.0',
            run: store.run,
          });
        return store.run(args, opts);
      },
    });
    expect(res.removed.sort()).toEqual(
      ['agentpicks-sandbox:0.5.0', older].sort(),
    );
    expect(store.images.map((i) => i.ref)).toEqual([
      'agentpicks-sandbox:0.6.0',
      other,
    ]);

    const store2 = imageStore();
    const sBuild = [
      'build',
      '--label',
      'dev.devtune.agentpicks=image',
      '--label',
      'dev.devtune.agentpicks.version=0.6.0',
      '--tag',
      SANDBOX,
      '/pkg/docker',
    ];
    await store2.build(sBuild);
    let moved = false;
    const mine = await ensure({
      run: async (args, opts) => {
        if (args[0] === 'build' && !moved) {
          moved = true;
          await store2.build(sBuild);
          await removeOlderImages('0.6.0', store2.run);
        }
        return store2.run(args, opts);
      },
    });
    // removeOlderImages kept mine, built on this version's earlier sandbox build.
    expect(store2.images.map((i) => i.ref)).toContain(mine);
    // The same agent on the rebuilt sandbox image supersedes it (`removeSupersededAgentImages`).
    const theirs = await ensure({ run: store2.run });
    expect(theirs).not.toBe(mine);
    let landed = '';
    expect(
      await removeOlderImages('0.6.0', async (args, opts) => {
        const listed = await store2.run(args, opts);
        if (args[1] === 'ls' && !landed)
          landed = await ensure({
            run: store2.run,
            agent: {
              kind: 'claude_code',
              name: 'Claude Code',
              sandboxVersion: '2.1.335',
            },
          });
        return listed;
      }),
    ).toEqual([]);
    expect(store2.images.map((i) => i.ref)).toEqual([
      '<none>:<none>',
      SANDBOX,
      theirs,
      landed,
    ]);

    const d1 = fakeDocker([
      [CURRENT, { stdout: 'sha256:new agentpicks-sandbox:0.2.0' }],
      [
        LABELLED,
        {
          stdout:
            'sha256:new agentpicks-sandbox:0.2.0\nsha256:codex agentpicks-sandbox:0.1.0-codex-0.173.0-0123456789ab\nsha256:old ghcr.io/devtunehq/agentpicks-sandbox:<none>\nsha256:old agentpicks-sandbox:0.1.0',
        },
      ],
    ]);
    expect(await removeOlderImages('0.2.0', d1.run)).toEqual([
      'agentpicks-sandbox:0.1.0-codex-0.173.0-0123456789ab',
      'agentpicks-sandbox:0.1.0',
    ]);
    const tags = {
      stdout:
        'sha256:new agentpicks-sandbox:0.2.0\nsha256:new agentpicks-sandbox:latest\n',
    };
    const d2 = fakeDocker([
      [LABELLED, tags],
      [CURRENT, tags],
    ]);
    expect(await removeOlderImages('0.2.0', d2.run)).toEqual([]);
    expect(d2.calls.some((c) => c[1] === 'rm')).toBe(false);
  });
});

describe('removeSupersededAgentImages', () => {
  const sandboxIn = (store: ReturnType<typeof imageStore>, version = '0.6.0') =>
    store.build([
      'build',
      '--label',
      'dev.devtune.agentpicks=image',
      '--label',
      `dev.devtune.agentpicks.version=${version}`,
      '--tag',
      `agentpicks-sandbox:${version}`,
      '/pkg/docker',
    ]);
  const codexAt = (sandboxVersion: string) => ({ ...CODEX, sandboxVersion });
  const CLAUDE = {
    kind: 'claude_code',
    name: 'Claude Code',
    sandboxVersion: '2.1.346',
  } as const;
  const refs = (store: ReturnType<typeof imageStore>) =>
    store.images.map((i) => i.ref);

  it("removes an agent's other images on its sandbox image tag once its new one is in place, and no other agent's", async () => {
    const store = imageStore();
    await sandboxIn(store);
    await ensure({ run: store.run, agent: codexAt('0.173.0') });
    const claude = await ensure({ run: store.run, agent: CLAUDE });
    const v2 = await ensure({ run: store.run, agent: codexAt('0.174.0') });
    expect(refs(store)).toEqual([SANDBOX, claude, v2]);
    // Reusing an image that is already built removes nothing.
    const rms = () => store.calls.filter((c) => c[1] === 'rm').length;
    const before = rms();
    expect(await ensure({ run: store.run, agent: CLAUDE })).toBe(claude);
    expect(rms()).toBe(before);
  });

  it('keeps an image a container was made from until a later build finds it unused, and one Docker refuses to remove', async () => {
    const store = imageStore();
    await sandboxIn(store);
    const v1 = await ensure({ run: store.run, agent: codexAt('0.173.0') });
    store.containers.push(v1);
    const v2 = await ensure({ run: store.run, agent: codexAt('0.174.0') });
    expect(refs(store)).toEqual([SANDBOX, v1, v2]);
    expect(store.calls.some((c) => c[1] === 'rm' && c[2] === v1)).toBe(false);
    store.containers.length = 0;
    const v3 = await ensure({ run: store.run, agent: codexAt('0.175.0') });
    expect(refs(store)).toEqual([SANDBOX, v3]);

    // A container made between the check and the removal: Docker refuses it, unforced, and the rest still go.
    const docker = fakeDocker([
      [
        'image ls',
        {
          stdout: `${SANDBOX}-codex-0.173.0-0123456789ab\n${SANDBOX}-codex-0.174.0-0123456789ab\n<none>:<none>\n`,
        },
      ],
      [
        `image rm ${SANDBOX}-codex-0.173.0`,
        { exitCode: 1, stderr: 'conflict: unable to remove (must force)' },
      ],
    ]);
    expect(
      await removeSupersededAgentImages(
        SANDBOX,
        'codex',
        `${SANDBOX}-codex-0.175.0-0123456789ab`,
        docker.run,
      ),
    ).toEqual([`${SANDBOX}-codex-0.174.0-0123456789ab`]);
    expect(docker.calls.filter((c) => c[1] === 'rm')).toEqual([
      ['image', 'rm', `${SANDBOX}-codex-0.173.0-0123456789ab`],
      ['image', 'rm', `${SANDBOX}-codex-0.174.0-0123456789ab`],
    ]);
    // A container check Docker doesn't answer keeps the image.
    const unknown = fakeDocker([
      ['image ls', { stdout: `${SANDBOX}-codex-0.173.0-0123456789ab\n` }],
      ['ps', { exitCode: 1, stderr: 'Cannot connect to the Docker daemon' }],
    ]);
    expect(
      await removeSupersededAgentImages(SANDBOX, 'codex', 'x', unknown.run),
    ).toEqual([]);
    expect(unknown.calls.some((c) => c[1] === 'rm')).toBe(false);
  });

  it('keeps every image when the build fails, and fails nothing when Docker refuses the listing', async () => {
    const store = imageStore();
    await sandboxIn(store);
    const v1 = await ensure({ run: store.run, agent: codexAt('0.173.0') });
    await expect(
      ensure({
        agent: codexAt('0.174.0'),
        run: async (args, opts) =>
          args[0] === 'build'
            ? { ...OK, exitCode: 1, stderr: 'npm error 404\n' }
            : store.run(args, opts),
      }),
    ).rejects.toThrow(/docker build exit 1/);
    expect(refs(store)).toEqual([SANDBOX, v1]);

    const refused = fakeDocker([
      ['image ls', { exitCode: 1, stderr: 'permission denied' }],
    ]);
    expect(
      await removeSupersededAgentImages(SANDBOX, 'codex', 'x', refused.run),
    ).toEqual([]);
    expect(refused.calls.some((c) => c[1] === 'rm')).toBe(false);
  });

  it("leaves an older sandbox version's images to removeOlderImages", async () => {
    const store = imageStore();
    await sandboxIn(store, '0.5.0');
    const old = await ensure({
      sandbox: 'agentpicks-sandbox:0.5.0',
      run: store.run,
      agent: codexAt('0.173.0'),
    });
    await sandboxIn(store, '0.6.0');
    const v2 = await ensure({ run: store.run, agent: codexAt('0.174.0') });
    expect(refs(store)).toEqual(['agentpicks-sandbox:0.5.0', old, SANDBOX, v2]);
    expect(await removeOlderImages('0.6.0', store.run)).toEqual([
      'agentpicks-sandbox:0.5.0',
      old,
    ]);
    expect(refs(store)).toEqual([SANDBOX, v2]);
  });
});

describe('cleanupDocker, removeSessionContainers, and runRequirements', () => {
  const machine = (
    env: Record<string, string> = {},
    files: Record<string, string> = {},
  ) => ({ env, home: '/home/me', readFile: (p: string) => files[p] ?? null });
  const FILTER =
    'description~="^mount / from exec bash -lc bash /opt/agent-picks/install-agent[.]sh && rm -rf ~/[.]npm$"';
  const SANDBOX_FILTER =
    'description~="^mount / from exec bash -lc bash /opt/agent-picks/install-runtimes[.]sh && rm -rf ~/[.]npm$"';
  const PRUNED = 'ID\tRECLAIMABLE\tSIZE\nTotal:\t4.541GB\n';

  it('removes labelled containers, networks, images (including digest-pulled), and scoped buildx cache', async () => {
    const docker = fakeDocker([
      ['ps', { stdout: 'c1 net1\nc2\n' }],
      [
        'network ls',
        {
          stdout: `orphan 1\nattached 1\nstarting ${Math.ceil(Date.now() / 1000) + 60}\n`,
        },
      ],
      [
        'network rm attached',
        { exitCode: 1, stderr: 'network attached has active endpoints' },
      ],
      [
        LABELLED,
        {
          stdout: `sha256:codex agentpicks-sandbox:0.2.0-codex-0.173.0-0123456789ab\n${IMAGES}`,
        },
      ],
      ['context show', { stdout: 'desktop-linux\n' }],
      ['buildx prune', { stdout: PRUNED }],
    ]);
    expect(await cleanupDocker(docker.run, machine())).toEqual({
      containers: ['c1', 'c2'],
      images: [
        'agentpicks-sandbox:0.2.0-codex-0.173.0-0123456789ab',
        'agentpicks-sandbox:0.2.0',
        'agentpicks-sandbox:0.1.0',
        'sha256:dangling',
      ],
      buildCacheBytes: 13 * 4_541_000_000,
    });
    expect(
      docker.calls.filter((c) => c[0] === 'network' && c[1] === 'rm'),
    ).toEqual([
      ['network', 'rm', 'net1'],
      ['network', 'rm', 'orphan'],
      ['network', 'rm', 'attached'],
    ]);
    const prunes = docker.calls.slice(-13);
    expect(
      prunes.every(
        (c) =>
          c.slice(0, 6).join(' ') ===
          'buildx prune --builder desktop-linux --force --filter',
      ),
    ).toBe(true);
    expect(prunes[0]![6]).toBe(FILTER);
    expect(prunes[12]![6]).toBe(SANDBOX_FILTER);
    const agentPat = new RegExp(/^description~="(.*)"$/.exec(FILTER)![1]!);
    expect(
      agentPat.test(
        'mount / from exec bash -lc bash /opt/agent-picks/install-agent.sh && rm -rf ~/.npm',
      ),
    ).toBe(true);
    expect(
      agentPat.test(
        'mount / from exec bash -lc bash /opt/agent-picks/install-agent.sh && rm -rf ~/.npm && echo mine',
      ),
    ).toBe(false);

    const pulled = `sha256:${'7'.repeat(64)}`;
    const d2 = fakeDocker([
      [
        LABELLED,
        {
          stdout: `${pulled} agentpicks-sandbox:0.11.1\n${pulled} ghcr.io/devtunehq/agentpicks-sandbox:<none>\nsha256:dangling <none>:<none>`,
        },
      ],
      ['context show', { stdout: 'default\n' }],
      ['buildx prune', { stdout: 'Total:\t0B\n' }],
    ]);
    expect((await cleanupDocker(d2.run, machine())).images).toEqual([
      'agentpicks-sandbox:0.11.1',
      'sha256:dangling',
    ]);
    expect(d2.calls.find((c) => c[0] === 'image' && c[1] === 'rm')).toEqual([
      'image',
      'rm',
      '--force',
      'agentpicks-sandbox:0.11.1',
      pulled,
      'sha256:dangling',
    ]);

    const d3 = fakeDocker([
      ['context show', { stdout: 'default\n' }],
      ['buildx prune', { stdout: 'Total:\t0B\n' }],
    ]);
    expect(await cleanupDocker(d3.run, machine())).toEqual({
      containers: [],
      images: [],
      buildCacheBytes: 0,
    });
  });

  it("prunes a local sandbox build's build cache leaf to root, its COPY steps included, and no other record", async () => {
    // Records as BuildKit described them on a local build, each built on the one before (BuildKit removes a record
    // only once nothing is built on it), with an agent image built on a pulled sandbox image, and others' records.
    const stage = (name: string) =>
      `mount / from exec bash -lc bash /tmp/agentpicks-image/${name}.sh && rm -rf /tmp/agentpicks-image${name === 'tools' ? ' ~/.npm' : ''}`;
    const copy = (step: string, name: string) =>
      `[${step}/13] COPY stages/${name}.sh /tmp/agentpicks-image/`;
    const chain = [
      'pulled from docker.io/library/almalinux:9.8',
      'mount / from exec /bin/sh -c dnf install -y -q bind-utils',
      copy(' 3', 'trust'),
      stage('trust'),
      copy(' 5', 'node'),
      stage('node'),
      copy(' 7', 'python'),
      stage('python'),
      copy(' 9', 'mitmproxy'),
      stage('mitmproxy'),
      '[11/13] COPY root/opt/agent-picks/agent-tools.tsv root/opt/agent-picks/install-runtimes.sh /opt/agent-picks/',
      copy('12', 'tools'),
      stage('tools'),
    ].map((description, i) => ({
      id: `s${i}`,
      parent: i ? `s${i - 1}` : null,
      description,
    }));
    const others = [
      {
        id: 'pulled',
        parent: null,
        description: 'pulled from ghcr.io/devtunehq/agentpicks-sandbox',
      },
      { id: 'agent-copy', parent: 'pulled', description: '[2/3] COPY root/ /' },
      {
        id: 'agent',
        parent: 'agent-copy',
        description:
          'mount / from exec bash -lc bash /opt/agent-picks/install-agent.sh && rm -rf ~/.npm',
      },
      { id: 'theirs-copy', parent: null, description: '[2/3] COPY root/ /' },
      {
        id: 'theirs',
        parent: null,
        description: 'mount / from exec /bin/sh -c echo hi',
      },
    ];
    const store = new Map([...chain, ...others].map((r) => [r.id, r]));
    const run: DockerRun = async (args) => {
      if (args[0] === 'context') return { ...OK, stdout: 'desktop-linux\n' };
      if (args[0] !== 'buildx' || args[1] !== 'prune') return OK;
      const pattern = new RegExp(
        /^description~="(.*)"$/.exec(args.at(-1)!)![1]!,
      );
      const freed = [...store.values()].filter(
        (r) =>
          pattern.test(r.description) &&
          ![...store.values()].some((c) => c.parent === r.id),
      );
      for (const r of freed) store.delete(r.id);
      return { ...OK, stdout: `Total:\t${freed.length}B\n` };
    };
    expect((await cleanupDocker(run, machine())).buildCacheBytes).toBe(12);
    expect([...store.keys()]).toEqual([
      's0',
      's1',
      'pulled',
      'agent-copy',
      'theirs-copy',
      'theirs',
    ]);
  });

  it('skips build cache prune when builder is unknown/aliased/missing buildx, and reports unparsed totals', async () => {
    for (const [env, files, ctxReply] of [
      [{ BUILDX_BUILDER: 'depot' }, {}, { stdout: 'default\n' }],
      [{}, {}, { exitCode: 1, stderr: 'context not found\n' }],
      [
        {},
        { '/home/me/.docker/config.json': '{"aliases":{"builder":"buildx"}}' },
        { stdout: 'default\n' },
      ],
      [
        { DOCKER_CONFIG: '/etc/docker-cli' },
        { '/etc/docker-cli/config.json': '{"Aliases":{"Builder":"buildx"}}' },
        { stdout: 'default\n' },
      ],
      [
        {},
        { '/home/me/.docker/config.json': '{"aliases": ' },
        { stdout: 'default\n' },
      ],
    ] as const) {
      const d = fakeDocker([['context show', ctxReply]]);
      expect(
        (await cleanupDocker(d.run, machine(env, files))).buildCacheBytes,
      ).toBeNull();
      expect(d.calls.some((c) => c[1] === 'prune')).toBe(false);
    }

    const plain = fakeDocker([
      ['context show', { stdout: 'default\n' }],
      ['buildx prune', { stdout: 'Total:\t0B\n' }],
    ]);
    expect(
      (
        await cleanupDocker(
          plain.run,
          machine({}, { '/home/me/.docker/config.json': '{"auths": {}}' }),
        )
      ).buildCacheBytes,
    ).toBe(0);

    for (const reply of [
      { exitCode: 1, stderr: "docker: 'buildx' is not a docker command.\n" },
      { exitCode: 1, stderr: 'unknown command: docker buildx\n' },
    ]) {
      const d = fakeDocker([
        ['context show', { stdout: 'default\n' }],
        ['buildx', reply],
      ]);
      for (const env of [{}, { BUILDX_BUILDER: 'depot' }] as Record<
        string,
        string
      >[])
        expect(
          buildCacheLine(
            (await cleanupDocker(d.run, machine(env))).buildCacheBytes,
          ),
        ).toBeNull();
      expect(d.calls.some((c) => c[1] === 'prune')).toBe(false);
    }

    for (const reply of [
      { exitCode: 1, stderr: 'ERROR: invalid filter operator\n' },
      { exitCode: 125, stderr: 'invalid filter "description"\n' },
      { stdout: 'Deleted build cache objects:\nz88w\n' },
      { exitCode: 1, stdout: 'Total:\t4.541GB\n' },
    ]) {
      const d = fakeDocker([
        ['context show', { stdout: 'default\n' }],
        ['buildx prune', reply],
      ]);
      expect(
        (await cleanupDocker(d.run, machine())).buildCacheBytes,
      ).toBeNull();
    }
    let n = 0;
    const half = fakeDocker([
      ['context show', { stdout: 'default\n' }],
      [
        'buildx prune',
        () => (n++ === 0 ? { stdout: PRUNED } : { exitCode: 1, stderr: 'err' }),
      ],
    ]);
    expect(
      (await cleanupDocker(half.run, machine())).buildCacheBytes,
    ).toBeNull();
    expect(buildCacheLine(null)?.error).toBe(true);
    expect(buildCacheLine(4_541_000_000)).toMatchObject({
      error: false,
      line: expect.stringContaining('4.5 GB'),
    });
    expect(buildCacheLine(0)).toBeNull();
  });

  it('removes session containers/networks and formats runRequirements', async () => {
    const docker = fakeDocker([['ps', { stdout: 'c3 net3\n' }]]);
    expect(await removeSessionContainers('s-1', docker.run)).toEqual(['c3']);
    expect(docker.calls.slice(1)).toEqual([
      ['rm', '--force', 'c3'],
      ['network', 'rm', 'net3'],
    ]);
    expect(runRequirements()).toContain('20 GB free');
  });
});
