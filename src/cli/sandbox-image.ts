/**
 * ABOUTME: The sandbox image a self-run's agent images build on, `agentpicks-sandbox:<version>`. A local image under
 * that tag is reused only when it is for the run's platform and is either the image the release published (its
 * digest, pinned in the package's `docker/images.json`) or a local build of the recipe this version builds (its
 * recipe label). Otherwise the published image is pulled by digest and tagged, and when the pull fails, or no pull
 * is allowed (`AGENTPICKS_NO_PULL`, or no `images.json` in a monorepo checkout), the same recipe is built here. Either
 * way older versions' images are removed after. `doctor` reads the image through the same check.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { sandboxArchitecture } from '../assets/architecture';
import {
  sandboxImageContext,
  writeSandboxImageContext,
} from '../sandbox-image/context';
import { DOCKER_SANDBOX_LABEL, docker } from '../sandbox/docker';
import type { SandboxPlatform } from '../sandbox/platform';
import {
  dockerFailure,
  DockerSetupError,
  type DockerStep,
} from './docker-setup';
import type { HostIo } from './host';
import {
  builderEnv,
  type DockerBuild,
  type DockerRun,
  removeOlderImages,
  sandboxImageTag,
} from './image';

/** Where the release publishes the sandbox image. */
export const PUBLISHED_SANDBOX_REPOSITORY =
  'ghcr.io/devtunehq/agentpicks-sandbox';

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The label holding the recipe hash a sandbox image was built from (`sandboxImageContext`). */
export const RECIPE_LABEL = `${DOCKER_SANDBOX_LABEL}.recipe`;

/** The published image the package pins: `<repository>@<digest>`. */
export interface PinnedImage {
  ref: string;
  digest: string;
}

/**
 * The published image `<dockerfileDir>/images.json` pins, or null when there is no such file (a monorepo checkout).
 * Only the release writes the file, after pulling the image back anonymously, so one that doesn't name an image of
 * the published repository by digest is a broken install and refused.
 */
export function pinnedImage(
  dockerfileDir: string,
  readFile: HostIo['readFile'],
): PinnedImage | null {
  const path = join(dockerfileDir, 'images.json');
  const text = readFile(path);
  if (text === null) return null;
  const ref = imagesJson.safeParse(json(text)).data?.sandbox ?? '';
  const digest = ref.slice(`${PUBLISHED_SANDBOX_REPOSITORY}@`.length);
  if (
    !ref.startsWith(`${PUBLISHED_SANDBOX_REPOSITORY}@`) ||
    !SHA256_DIGEST.test(digest)
  )
    throw new DockerSetupError('pin');
  return { ref, digest };
}

/** `images.json` as the release writes it. */
const imagesJson = z.object({ sandbox: z.string() });

/** `text` parsed as JSON, or null when it isn't JSON. */
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Even a cached image needs the package recipe for the reuse check.
export function sandboxInputs(
  dockerfileDir: string,
  platform: SandboxPlatform,
  readFile: HostIo['readFile'],
) {
  try {
    const pin = pinnedImage(dockerfileDir, readFile);
    const base = readFile(join(dockerfileDir, 'Dockerfile'));
    if (!base?.trim()) throw new DockerSetupError('recipe');
    return {
      pin,
      context: sandboxImageContext(base, sandboxArchitecture(platform)),
    };
  } catch (error) {
    throw dockerFailure(error, 'recipe');
  }
}

/** `docker image inspect`'s format for a sandbox image, read by `parseSandboxImage`. */
export const SANDBOX_IMAGE_FORMAT =
  '{{.Os}}/{{.Architecture}} {{.Size}} {{json .RootFS.Layers}} {{json .RepoDigests}} {{json .Config.Labels}}';

/** A sandbox image as Docker describes it. */
export interface SandboxImageState {
  platform: string;
  bytes: number | null;
  /** Null when Docker didn't report them. */
  layers: string[] | null;
  /** `<repository>@<digest>` for each registry digest Docker knows the image by. */
  repoDigests: string[];
  recipe: string | null;
}

/** One `SANDBOX_IMAGE_FORMAT` line; a field Docker left out reads as unknown or empty. */
export function parseSandboxImage(text: string): SandboxImageState {
  const [platform = '', size = '', layers = '', digests = '', ...labels] = text
    .trim()
    .split(' ');
  const recipe = z
    .record(z.string(), z.unknown())
    .safeParse(json(labels.join(' '))).data?.[RECIPE_LABEL];
  const bytes = Number(size);
  return {
    platform,
    bytes: size !== '' && Number.isFinite(bytes) ? bytes : null,
    layers: z.array(z.string()).safeParse(json(layers)).data ?? null,
    repoDigests: z.array(z.string()).safeParse(json(digests)).data ?? [],
    recipe: typeof recipe === 'string' ? recipe : null,
  };
}

/**
 * How a sandbox image may be reused for `platform`: `pulled` when Docker knows it by the pinned digest (compared by
 * digest, since Docker also lists a digest under each local tag's name), `built` when its recipe label is the recipe
 * this version builds, null when neither holds or it is for another platform.
 */
export function sandboxImageReuse(
  image: SandboxImageState,
  platform: SandboxPlatform,
  pin: PinnedImage | null,
  recipe: string | null,
): 'pulled' | 'built' | null {
  if (image.platform !== platform) return null;
  if (pin && image.repoDigests.some((ref) => ref.endsWith(`@${pin.digest}`)))
    return 'pulled';
  return recipe !== null && image.recipe === recipe ? 'built' : null;
}

/** The digest Docker knows an image by in the published repository, or null for an image never pulled from it. */
export function publishedDigest(image: SandboxImageState): string | null {
  const ref = image.repoDigests.find((r) =>
    r.startsWith(`${PUBLISHED_SANDBOX_REPOSITORY}@`),
  );
  const digest = ref?.slice(ref.indexOf('@') + 1);
  return digest && SHA256_DIGEST.test(digest) ? digest : null;
}

/** Whether the pull is turned off: `AGENTPICKS_NO_PULL` set to a non-empty value. */
export function pullDisabled(env: HostIo['env']): boolean {
  return Boolean(env.AGENTPICKS_NO_PULL);
}

type PullFailure = 'pull' | 'tag' | 'verify';

const pullProblems = {
  pull: 'Could not complete the sandbox image pull from ghcr.io.',
  tag: 'Could not tag the pulled sandbox image.',
  verify: 'Could not verify the sandbox image after the pull.',
};

export function pullCommand(pin: PinnedImage, platform: SandboxPlatform) {
  return `docker pull --platform ${platform} ${pin.ref}`;
}

/**
 * Reuse only a matching image. Try the published digest when allowed, then the local recipe.
 * A failed pull, tag or verification can recover by building. Keep Docker output out of
 * diagnostics, including when both attempts fail. An interrupt or a refused preflight stops setup.
 */
export async function ensureSandboxImage({
  version,
  platform,
  dockerfileDir,
  readFile,
  env,
  run = docker,
  build = docker,
  before,
  notice = () => {},
  signal,
}: {
  version: string;
  platform: SandboxPlatform;
  /** The package's `docker` directory: the shipped Dockerfile and, in a release, `images.json`. */
  dockerfileDir: string;
  readFile: HostIo['readFile'];
  env: HostIo['env'];
  run?: DockerRun;
  build?: DockerBuild;
  before?: (step: 'pull' | 'build') => Promise<void>;
  notice?: (line: string) => void;
  /** Stops a pull or build: an interrupt. */
  signal?: AbortSignal;
}): Promise<{
  tag: string;
  source: 'present' | 'pulled' | 'built';
  removed: string[];
}> {
  const tag = sandboxImageTag(version);
  const { pin, context } = sandboxInputs(dockerfileDir, platform, readFile);
  const usable = async () => {
    const inspect = await run([
      'image',
      'inspect',
      '--format',
      SANDBOX_IMAGE_FORMAT,
      tag,
    ]);
    signal?.throwIfAborted();
    return (
      inspect.exitCode === 0 &&
      sandboxImageReuse(
        parseSandboxImage(inspect.stdout),
        platform,
        pin,
        context.recipe,
      ) !== null
    );
  };
  let step: DockerStep = 'inspect';
  let fallback = '';
  try {
    signal?.throwIfAborted();
    if (await usable()) return { tag, source: 'present', removed: [] };
    let source: 'pulled' | 'built' = 'built';
    if (pin && !pullDisabled(env)) {
      step = 'setup';
      await before?.('pull');
      signal?.throwIfAborted();
      const failure = await pull(pin, tag, platform, run, signal, usable);
      if (failure === null) source = 'pulled';
      else {
        notice(`${pullProblems[failure]} Trying a local build.`);
        fallback = ` ${pullProblems[failure]} To check the pinned image, run ${pullCommand(pin, platform)}`;
      }
    }
    if (source === 'built') {
      signal?.throwIfAborted();
      step = 'setup';
      await before?.('build');
      signal?.throwIfAborted();
      step = 'build';
      await buildLocal();
      step = 'verify';
      if (!(await usable())) throw new DockerSetupError('verify');
    }
    step = 'cleanup';
    const removed = await removeOlderImages(version, run);
    signal?.throwIfAborted();
    return { tag, source, removed };
  } catch (error) {
    signal?.throwIfAborted();
    const failure = dockerFailure(error, step);
    if (!fallback || (failure.step !== 'build' && failure.step !== 'verify'))
      throw failure;
    throw new DockerSetupError(failure.step, fallback);
  }

  async function buildLocal() {
    const dir = mkdtempSync(join(tmpdir(), 'agentpicks-sandbox-image-'));
    try {
      writeSandboxImageContext(dir, context);
      const env = await builderEnv(run);
      signal?.throwIfAborted();
      const { exitCode: code } = await build(
        [
          'build',
          '--platform',
          platform,
          '--label',
          `${DOCKER_SANDBOX_LABEL}=image`,
          '--label',
          `${DOCKER_SANDBOX_LABEL}.version=${version}`,
          '--label',
          `${RECIPE_LABEL}=${context.recipe}`,
          '--tag',
          tag,
          dir,
        ],
        { signal, ...(env ? { env } : {}) },
      );
      signal?.throwIfAborted();
      if (code !== 0) throw new DockerSetupError('build');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** An interrupted pull must never tag or fall back to a build. */
async function pull(
  pin: PinnedImage,
  tag: string,
  platform: SandboxPlatform,
  run: DockerRun,
  signal: AbortSignal | undefined,
  usable: () => Promise<boolean>,
): Promise<PullFailure | null> {
  let step: PullFailure = 'pull';
  try {
    const pulled = await run(['pull', '--platform', platform, pin.ref], {
      signal,
    });
    signal?.throwIfAborted();
    if (pulled.exitCode !== 0) return step;
    step = 'tag';
    const tagged = await run(['tag', pin.ref, tag]);
    signal?.throwIfAborted();
    if (tagged.exitCode !== 0) return step;
    step = 'verify';
    return (await usable()) ? null : step;
  } catch {
    signal?.throwIfAborted();
    return step;
  }
}
