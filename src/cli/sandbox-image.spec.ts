/**
 * ABOUTME: Covers `ensureSandboxImage`, `sandboxImageReuse`, `parseSandboxImage`, `pinnedImage`, and
 * `sandboxInputs` parity with the release context script: digest pulls, recipe reuse/replacement,
 * fallback builds, classic builder, interrupt handling, and remote-builder/build failure errors.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  SANDBOX_IMAGE_STAGES,
  sandboxImageContext,
  sandboxImageStageRun,
} from '../sandbox-image/context';
import type { SandboxPlatform } from '../sandbox/platform';
import { FAKE_DOCKER_DIR, fakeHost, SHIPPED_DOCKERFILE } from './fake-host';
import { hostIo } from './host';
import type { DockerBuild, DockerRun } from './image';
import {
  ensureSandboxImage,
  sandboxInputs,
  parseSandboxImage,
  pinnedImage,
  SANDBOX_IMAGE_FORMAT,
  sandboxImageReuse,
} from './sandbox-image';
import { tempDirFixture } from './test-utils/cli-harness';

const TAG = 'agentpicks-sandbox:0.2.0';
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const REF = `ghcr.io/devtunehq/agentpicks-sandbox@${DIGEST}`;
const IMAGES_JSON = `${JSON.stringify({ sandbox: REF }, null, 2)}\n`;
const RECIPE = {
  'linux/amd64': sandboxImageContext(SHIPPED_DOCKERFILE, 'x86_64').recipe,
  'linux/arm64': sandboxImageContext(SHIPPED_DOCKERFILE, 'aarch64').recipe,
};
const PUBLISHED_LABELS = {
  'dev.devtune.agentpicks': 'image',
  'dev.devtune.agentpicks.version': '0.2.0',
  'dev.devtune.agentpicks.recipe': RECIPE['linux/amd64'],
  'org.opencontainers.image.source': 'https://github.com/devtunehq/agentpicks',
};

interface Image {
  id: string;
  platform: string;
  repoDigests: string[];
  labels: Record<string, string>;
  tags: string[];
}

function daemon({
  images = [],
  pullReply,
  pulledPlatform,
  buildx = true,
}: {
  images?: Omit<Image, 'id'>[];
  pullReply?: { exitCode: number; stdout?: string; stderr: string };
  pulledPlatform?: string;
  buildx?: boolean;
} = {}) {
  const store: Image[] = images.map((img, i) => ({
    ...img,
    id: `sha256:old${i}`,
  }));
  const calls: string[][] = [];
  const dockerfiles: string[] = [];
  const buildOptions: Parameters<DockerBuild>[1][] = [];
  const retag = (tag: string, image: Image) => {
    for (const each of store) each.tags = each.tags.filter((t) => t !== tag);
    image.tags.push(tag);
  };
  const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
  const run: DockerRun = async (args) => {
    calls.push(args);
    const [cmd, sub] = args;
    if (cmd === 'buildx' && sub === 'version')
      return buildx
        ? ok('github.com/docker/buildx v0.12.1\n')
        : {
            exitCode: 1,
            stdout: '',
            stderr: "docker: 'buildx' is not a docker command.\n",
          };
    if (cmd === 'pull') {
      if (pullReply) return { stdout: '', ...pullReply };
      const platform = pulledPlatform ?? args[2]!;
      if (
        !store.some(
          (i) => i.repoDigests.includes(args[3]!) && i.platform === platform,
        )
      ) {
        for (const each of store)
          each.repoDigests = each.repoDigests.filter((r) => r !== args[3]);
        store.push({
          id: `sha256:pulled${store.length}`,
          platform,
          repoDigests: [args[3]!],
          labels: PUBLISHED_LABELS,
          tags: [],
        });
      }
      return ok(`Digest: ${DIGEST}\n`);
    }
    if (cmd === 'tag') {
      const img = store.find((i) => i.repoDigests.includes(args[1]!));
      if (!img) return { exitCode: 1, stdout: '', stderr: 'No such image\n' };
      retag(args[2]!, img);
      return ok();
    }
    if (cmd === 'image' && sub === 'inspect') {
      expect(args[3]).toBe(SANDBOX_IMAGE_FORMAT);
      const img = store.find((i) => i.tags.includes(args[4]!));
      if (!img)
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Error: No such image: ${args[4]}\n`,
        };
      const digests = [
        ...img.repoDigests,
        ...img.tags.map((t) => `${t.split(':')[0]}@${img.id}`),
      ];
      return ok(
        `${img.platform} 2454884458 [] ${JSON.stringify(digests)} ${JSON.stringify(img.labels)}\n`,
      );
    }
    if (cmd === 'image' && sub === 'ls') {
      const [key, value] = args[args.indexOf('--filter') + 1]!.slice(
        'label='.length,
      ).split('=');
      return ok(
        store
          .filter(
            (i) =>
              key! in i.labels &&
              (value === undefined || i.labels[key!] === value),
          )
          .flatMap((i) =>
            i.tags.length
              ? i.tags.map((t) => `${i.id} ${t}`)
              : [`${i.id} <none>:<none>`],
          )
          .join('\n'),
      );
    }
    if (cmd === 'image' && sub === 'rm') {
      for (const ref of args.slice(3)) {
        const at = store.findIndex((i) => i.id === ref || i.tags.includes(ref));
        if (at >= 0) store.splice(at, 1);
      }
      return ok();
    }
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  const build: DockerBuild = async (args, opts) => {
    calls.push(args);
    buildOptions.push(opts);
    dockerfiles.push(readFileSync(join(args.at(-1)!, 'Dockerfile'), 'utf8'));
    const labels = Object.fromEntries(
      args
        .filter((_, i) => args[i - 1] === '--label')
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    const img: Image = {
      id: `sha256:built${store.length}`,
      platform: args[args.indexOf('--platform') + 1]!,
      repoDigests: [],
      labels,
      tags: [],
    };
    store.push(img);
    retag(args[args.indexOf('--tag') + 1]!, img);
    return { exitCode: 0, output: '' };
  };
  return { run, build, calls, dockerfiles, buildOptions, store };
}

async function ensure(
  docker: ReturnType<typeof daemon>,
  {
    pinned = true,
    env = {},
    platform = 'linux/amd64',
    signal,
    run = docker.run,
    build = docker.build,
  }: {
    pinned?: boolean;
    env?: Record<string, string>;
    platform?: SandboxPlatform;
    signal?: AbortSignal;
    run?: DockerRun;
    build?: DockerBuild;
  } = {},
) {
  const steps: string[] = [];
  const notices: string[] = [];
  const result = await ensureSandboxImage({
    version: '0.2.0',
    platform,
    dockerfileDir: FAKE_DOCKER_DIR,
    readFile: fakeHost({
      files: pinned ? { [`${FAKE_DOCKER_DIR}/images.json`]: IMAGES_JSON } : {},
    }).readFile,
    env,
    run,
    build,
    before: async (step) => void steps.push(step),
    notice: (line) => notices.push(line),
    signal,
  });
  return { result, steps, notices };
}

const commands = (calls: string[][]) =>
  calls.map((c) => c.slice(0, c[0] === 'image' ? 2 : 1).join(' '));

function expectRecipeBuild(
  docker: ReturnType<typeof daemon>,
  platform: SandboxPlatform = 'linux/amd64',
) {
  const build = docker.calls.find((c) => c[0] === 'build')!;
  expect(build.slice(0, -1)).toEqual([
    'build',
    '--platform',
    platform,
    '--label',
    'dev.devtune.agentpicks=image',
    '--label',
    'dev.devtune.agentpicks.version=0.2.0',
    '--label',
    `dev.devtune.agentpicks.recipe=${RECIPE[platform]}`,
    '--tag',
    TAG,
  ]);
  // Each install stage runs under the command `cleanup` and `doctor` find its build cache by.
  for (const stage of SANDBOX_IMAGE_STAGES)
    expect(docker.dockerfiles[0]).toContain(
      `RUN ["bash", "-lc", "${sandboxImageStageRun(stage)}"]`,
    );
}

const tmp = tempDirFixture('agentpicks-recipe-parity-');

describe('ensureSandboxImage', () => {
  it('pulls pinned digest removing older version, falls back to local build on pull failure/wrong arch, and retries pull after failed build', async () => {
    const d1 = daemon({
      images: [
        {
          platform: 'linux/amd64',
          repoDigests: [],
          labels: {
            'dev.devtune.agentpicks': 'image',
            'dev.devtune.agentpicks.version': '0.1.0',
          },
          tags: ['agentpicks-sandbox:0.1.0'],
        },
      ],
    });
    const pulled = await ensure(d1);
    expect(pulled.result).toEqual({
      tag: TAG,
      source: 'pulled',
      removed: ['agentpicks-sandbox:0.1.0'],
    });
    expect(pulled.steps).toEqual(['pull']);
    expect(commands(d1.calls)).toEqual([
      'image inspect',
      'pull',
      'tag',
      'image inspect',
      'image ls',
      'image ls',
      'image rm',
    ]);

    // Pull fails -> builds locally with notice
    const d2 = daemon({
      pullReply: {
        exitCode: 1,
        stderr: 'dial tcp: lookup ghcr.io: no such host\nmore\n',
      },
    });
    const fb = await ensure(d2);
    expect(fb.notices.join()).not.toContain('dial tcp');
    expect(fb.steps).toEqual(['pull', 'build']);
    expect(fb.result.source).toBe('built');
    expectRecipeBuild(d2);

    // Wrong pulled platform -> builds locally
    const d3 = daemon({ pulledPlatform: 'linux/arm64' });
    const wrongPlat = await ensure(d3);
    expect(wrongPlat.result.source).toBe('built');
    expect(wrongPlat.notices[0]).toContain('verify');

    // Failed pull + failed build retries pull on next attempt
    const d4 = daemon();
    let pulls = 0;
    const retryRun: DockerRun = async (a, o) =>
      a[0] === 'pull' && pulls++ === 0
        ? { exitCode: 1, stdout: '', stderr: 'denied\n' }
        : d4.run(a, o);
    await expect(
      ensure(d4, {
        run: retryRun,
        build: async () => ({ exitCode: 1, output: 'err\n' }),
      }),
    ).rejects.toMatchObject({
      step: 'build',
      message: expect.stringContaining(REF),
    });
    expect((await ensure(d4, { run: retryRun })).result.source).toBe('pulled');
    expect(pulls).toBe(2);
  });

  it('skips pull when unpinned or AGENTPICKS_NO_PULL, supports classic builder & arm64, and handles interrupts/failures', async () => {
    for (const opts of [
      { pinned: false },
      { env: { AGENTPICKS_NO_PULL: '1' } },
    ]) {
      const d = daemon();
      const res = await ensure(d, opts);
      expect(res.steps).toEqual(['build']);
      expect(d.calls.some((c) => c[0] === 'pull')).toBe(false);
      expectRecipeBuild(d);
    }

    const noBuildx = daemon({ buildx: false });
    await ensure(noBuildx, { pinned: false });
    expect(noBuildx.buildOptions).toEqual([
      { signal: undefined, env: { DOCKER_BUILDKIT: '0' } },
    ]);

    const arm = daemon();
    await ensure(arm, { pinned: false, platform: 'linux/arm64' });
    expectRecipeBuild(arm, 'linux/arm64');
    expect(RECIPE['linux/arm64']).not.toBe(RECIPE['linux/amd64']);

    // Interrupted pull writes no tag
    const dInt = daemon();
    const ac = new AbortController();
    await expect(
      ensure(dInt, {
        signal: ac.signal,
        run: async (a, o) => {
          if (a[0] === 'pull') {
            ac.abort();
            return { exitCode: -1, stdout: '', stderr: '' };
          }
          return dInt.run(a, o);
        },
      }),
    ).rejects.toThrow('This operation was aborted');
    expect(commands(dInt.calls)).toEqual(['image inspect']);

    // A successful build without a verifiable local tag cannot start a run.
    await expect(
      ensure(daemon(), {
        pinned: false,
        build: async () => ({ exitCode: 0, output: '' }),
      }),
    ).rejects.toMatchObject({
      step: 'verify',
      message: expect.stringMatching(
        /depot configure-docker --uninstall.*docker buildx use default/,
      ),
    });
  });

  it.each(['pull', 'tag'])(
    'recovers from a rejected %s without showing daemon output',
    async (step) => {
      const d = daemon();
      const { result, notices } = await ensure(d, {
        run: async (args, options) => {
          if (args[0] === step) throw new Error('private Docker endpoint');
          return d.run(args, options);
        },
      });
      expect(result.source).toBe('built');
      expect(notices.join()).toContain(step);
      expect(notices.join()).not.toContain('private');
    },
  );

  it('stops on an interrupted tag without starting a fallback build', async () => {
    const d = daemon();
    const stop = new AbortController();
    await expect(
      ensure(d, {
        signal: stop.signal,
        run: async (args, options) => {
          if (args[0] === 'tag') {
            stop.abort();
            throw new Error('interrupted');
          }
          return d.run(args, options);
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(d.dockerfiles).toEqual([]);
  });

  it('withholds an unverified build and never suggests a pull when disabled', async () => {
    const d = daemon();
    await expect(
      ensure(d, {
        env: { AGENTPICKS_NO_PULL: '1' },
        run: async (args, options) =>
          args[1] === 'inspect'
            ? { exitCode: 0, stdout: 'linux/amd64 1 [] [] {}', stderr: '' }
            : d.run(args, options),
      }),
    ).rejects.toMatchObject({
      step: 'verify',
      message: expect.not.stringContaining(REF),
    });
    expect(commands(d.calls)).not.toContain('image rm');
  });

  it('reuses valid pinned/recipe images and replaces mismatched recipe, unlabeled, or wrong-platform tags', async () => {
    for (const [repoDigests, labels] of [
      [[REF], {}],
      [[], { 'dev.devtune.agentpicks.recipe': RECIPE['linux/amd64'] }],
    ] as const) {
      for (const env of [{}, { AGENTPICKS_NO_PULL: '1' }] as Record<
        string,
        string
      >[]) {
        const d = daemon({
          images: [
            {
              platform: 'linux/amd64',
              repoDigests: [...repoDigests],
              labels,
              tags: [TAG],
            },
          ],
        });
        const res = await ensure(d, { env });
        expect(res.result).toEqual({
          tag: TAG,
          source: 'present',
          removed: [],
        });
        expect(commands(d.calls)).toEqual(['image inspect']);
      }
    }

    for (const held of [
      {
        platform: 'linux/amd64',
        repoDigests: ['agentpicks-sandbox@sha256:handmade'],
        labels: { 'dev.devtune.agentpicks.recipe': 'sha256:older' },
      },
      {
        platform: 'linux/amd64',
        repoDigests: [],
        labels: {} as Record<string, string>,
      },
      { platform: 'linux/arm64', repoDigests: [REF], labels: PUBLISHED_LABELS },
    ]) {
      for (const pinned of [true, false]) {
        const d = daemon({ images: [{ ...held, tags: [TAG] }] });
        const { result } = await ensure(d, { pinned });
        expect(result.source).toBe(pinned ? 'pulled' : 'built');
        expect(d.store.find((i) => i.tags.includes(TAG))!.platform).toBe(
          'linux/amd64',
        );
        expect(d.calls.some((c) => c[1] === 'rm')).toBe(false);
      }
    }
  });
});

describe('sandboxImageReuse, pinnedImage, and release recipe parity', () => {
  it('checks digest/platform reuse, parses labels with spaces, validates images.json, and matches release script recipes', () => {
    const pin = { ref: REF, digest: DIGEST };
    expect(
      sandboxImageReuse(
        parseSandboxImage(
          `linux/amd64 1 [] ["agentpicks-sandbox@sha256:${'cd'.repeat(32)}"] null`,
        ),
        'linux/amd64',
        pin,
        null,
      ),
    ).toBeNull();
    expect(
      sandboxImageReuse(
        parseSandboxImage(`linux/amd64 1 [] ["${REF}"] null`),
        'linux/amd64',
        pin,
        null,
      ),
    ).toBe('pulled');
    expect(
      sandboxImageReuse(
        parseSandboxImage(`linux/amd64 1 [] ["${REF}"] null`),
        'linux/arm64',
        pin,
        null,
      ),
    ).toBeNull();
    expect(
      parseSandboxImage(
        'linux/amd64 5 ["sha256:a"] [] {"note":"a b","dev.devtune.agentpicks.recipe":"sha256:r"}',
      ),
    ).toEqual({
      platform: 'linux/amd64',
      bytes: 5,
      layers: ['sha256:a'],
      repoDigests: [],
      recipe: 'sha256:r',
    });
    expect(parseSandboxImage('linux/amd64 5 null [] null').recipe).toBeNull();

    expect(pinnedImage('/pkg/docker', () => IMAGES_JSON)).toEqual(pin);
    expect(pinnedImage('/pkg/docker', () => null)).toBeNull();
    for (const bad of [
      '{',
      '{}',
      JSON.stringify({ sandbox: 'ghcr.io/devtunehq/agentpicks-sandbox:0.2.0' }),
      JSON.stringify({ sandbox: `docker.io/someone/else@${DIGEST}` }),
    ])
      expect(() => pinnedImage('/pkg/docker', () => bad)).toThrow(
        "doesn't name the sandbox image by digest",
      );

    // Release script recipe parity
    const printed: unknown = JSON.parse(
      execFileSync(
        process.execPath,
        [join(__dirname, '../../scripts/write-image-contexts.mjs'), tmp.dir()],
        { encoding: 'utf8' },
      ),
    );
    const dockerDir = join(__dirname, '../../docker');
    const read = hostIo().readFile;
    expect(printed).toMatchObject({
      x86_64: {
        recipe: sandboxInputs(dockerDir, 'linux/amd64', read).context.recipe,
      },
      aarch64: {
        recipe: sandboxInputs(dockerDir, 'linux/arm64', read).context.recipe,
      },
    });
  });
});
