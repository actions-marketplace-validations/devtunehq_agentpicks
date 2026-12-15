/**
 * ABOUTME: `agentpicks doctor`'s image checks: the sandbox image, read through the same reuse check `run` applies
 * (`sandbox-image.ts`), with its unpacked size and where it came from, or what the first run does when it isn't
 * usable; and this version's cached agent images with the unpacked size each adds to the sandbox image, and the build
 * cache `cleanup` removes. No network call: the image's registry digests and recipe label say where it came from.
 */
import { z } from 'zod';

import { DOCKER_SANDBOX_LABEL, type DockerResult } from '../sandbox/docker';
import type { SandboxPlatform } from '../sandbox/platform';
import { dockerFailure } from './docker-setup';
import type { DoctorCheck } from './doctor';
import { RUNNER } from './help';
import type { HostIo } from './host';
import {
  AGENT_IMAGE_LABEL_VALUE,
  dockerBytes,
  IMAGE_BUILD_CACHE_PATTERNS,
  imageBuilder,
  sandboxImageTag,
} from './image';
import {
  parseSandboxImage,
  publishedDigest,
  pullCommand,
  pullDisabled,
  sandboxInputs,
  sandboxImageReuse,
} from './sandbox-image';
import { SELF_RUN_AGENTS } from './self-run-agents';

// The two-agent review used about 9 GB with build cache. Its images alone used about 5 GB.
const CLEANUP_BYTES = 5e9;

/** Bytes in GB, to one decimal place below 100 GB. */
export function gb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(bytes < 100e9 ? 1 : 0).replace(/\.0$/, '')} GB`;
}

/**
 * An image's unpacked size: the sum of its layers' sizes as `docker history` reports them, which leaves out the
 * compressed copy of each layer that the containerd image store keeps as well, and counts in `docker image inspect`'s
 * size. Null when Docker didn't answer with a byte count for every layer, or when they add up to nothing: the
 * containerd store reports 0 for a layer it hasn't unpacked, as an image built for another platform stays until its
 * first run.
 */
export async function readUnpackedBytes(
  ask: (args: string[]) => Promise<DockerResult>,
  ref: string,
): Promise<number | null> {
  const history = await ask([
    'history',
    '--human=false',
    '--format',
    '{{.Size}}',
    ref,
  ]);
  const sizes = history.stdout.split('\n').filter((line) => line.trim());
  if (
    history.exitCode !== 0 ||
    sizes.length === 0 ||
    !sizes.every((size) => /^\d+$/.test(size.trim()))
  )
    return null;
  return sizes.reduce((sum, size) => sum + Number(size), 0) || null;
}

/**
 * The sandbox image for this version: usable as `run` would reuse it, with its unpacked size (`readUnpackedBytes`,
 * `bytes`) and whether it was pulled from
 * ghcr.io (its digest there) or built here; otherwise what the first run does, pull or build (`noPull` is
 * `AGENTPICKS_NO_PULL`), whether no image holds the tag, one for another platform than Docker's does (when the Docker
 * check read one), or another image does. An inspect that failed for another reason than a missing image is a
 * warning: doctor couldn't check.
 */
export function sandboxImageCheck({
  platform,
  inspect,
  bytes,
  invocation,
  dockerfileDir,
  io,
}: {
  platform: SandboxPlatform | null;
  inspect: DockerResult;
  /** The image's unpacked size; null when Docker didn't report it. */
  bytes: number | null;
  invocation: string;
  dockerfileDir: string;
  io: Pick<HostIo, 'env' | 'readFile'>;
}): DoctorCheck {
  const tag = sandboxImageTag(RUNNER.version);
  const unknown = { tag, built: null, sizeBytes: null, source: null };
  const missing =
    inspect.exitCode !== 0 && /no such image/i.test(inspect.stderr);
  const image = parseSandboxImage(inspect.stdout);
  const unchecked: DoctorCheck = {
    check: 'sandbox-image',
    status: 'warn',
    summary: `Sandbox image ${tag}: couldn't check`,
    fix: `Check docker info and docker context ls, then run ${invocation} doctor again.`,
    data: unknown,
  };
  if (!platform) return unchecked;
  let inputs;
  try {
    inputs = sandboxInputs(dockerfileDir, platform, io.readFile);
  } catch (error) {
    return {
      check: 'sandbox-image',
      status: 'fail',
      summary: `Sandbox image ${tag}: could not check the installed package`,
      fix: dockerFailure(error, 'recipe').message,
      data: unknown,
    };
  }
  const { pin, context } = inputs;
  if (!missing && (inspect.exitCode !== 0 || !image.platform.includes('/')))
    return unchecked;
  const noPull = pullDisabled(io.env);
  const firstRun = noPull
    ? 'first run builds it locally with AGENTPICKS_NO_PULL set'
    : pin
      ? 'first run tries ghcr.io, then a local build if needed'
      : 'first run builds it';
  const unusable = (state: string): DoctorCheck => ({
    check: 'sandbox-image',
    status: 'ok',
    summary: `Sandbox image ${tag}: ${state} (${firstRun})`,
    details:
      pin && !noPull
        ? `To check the download separately, run ${pullCommand(pin, platform)}`
        : undefined,
    data: { tag, built: false, sizeBytes: null, source: null },
  });
  if (missing) return unusable('not on this machine yet');
  if (image.platform !== platform)
    return unusable(`not on this machine for ${platform} yet`);
  if (sandboxImageReuse(image, platform, pin, context.recipe) === null)
    return unusable('could not verify the digest or recipe for this tag');
  const digest = publishedDigest(image);
  const size = bytes === null ? '' : `, ${gb(bytes)}`;
  return {
    check: 'sandbox-image',
    status: 'ok',
    summary: `Sandbox image ${tag}${size}, ${digest ? `pulled from ghcr.io (${digest.slice(0, 'sha256:'.length + 8)})` : 'built here'}`,
    data: {
      tag,
      built: true,
      sizeBytes: bytes,
      source: digest ? 'pulled' : 'built-here',
    },
  };
}

/**
 * An image's unpacked size (`readUnpackedBytes`; an agent image's includes the layers it is built on), and its
 * layers.
 */
export interface ImageSize {
  bytes: number;
  /** Null when Docker didn't report them. */
  layers: string[] | null;
}

/** `{{json .RootFS.Layers}}` from `docker image inspect`; null when it isn't a list of layers. */
function imageLayers(text: string): string[] | null {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // No layers to compare: the image is counted whole.
  }
  return Array.isArray(parsed) && parsed.every((l) => typeof l === 'string')
    ? parsed
    : null;
}

/**
 * This runner version's cached agent images (`ensureAgentImage`), found by their label, their layers read in one
 * inspect and each sized by its history, all under doctor's Docker deadline (`ask`). Null when Docker didn't list,
 * inspect or size them.
 */
export async function readAgentImages(
  ask: (args: string[]) => Promise<DockerResult>,
): Promise<(ImageSize & { tag: string })[] | null> {
  const ls = await ask([
    'image',
    'ls',
    '--filter',
    `label=${DOCKER_SANDBOX_LABEL}=${AGENT_IMAGE_LABEL_VALUE}`,
    '--filter',
    `label=${DOCKER_SANDBOX_LABEL}.version=${RUNNER.version}`,
    '--format',
    '{{.Repository}}:{{.Tag}}',
  ]);
  if (ls.exitCode !== 0) return null;
  const tags = ls.stdout
    .split('\n')
    .map((tag) => tag.trim())
    .filter((tag) => tag && !tag.includes('<none>'));
  if (tags.length === 0) return [];
  const [inspect, sizes] = await Promise.all([
    ask(['image', 'inspect', '--format', '{{json .RootFS.Layers}}', ...tags]),
    Promise.all(tags.map((tag) => readUnpackedBytes(ask, tag))),
  ]);
  const layers = inspect.stdout.trim().split('\n');
  if (
    inspect.exitCode !== 0 ||
    layers.length !== tags.length ||
    sizes.includes(null)
  )
    return null;
  return tags.map((tag, i) => ({
    tag,
    bytes: sizes[i]!,
    layers: imageLayers(layers[i]!),
  }));
}

/** The fields of a `docker buildx du --format json` line `readBuildCache` reads. */
const BuildCacheRecord = z.object({
  ID: z.string(),
  Parents: z.array(z.string()).nullable(),
  Description: z.string(),
  Shared: z.boolean(),
  Size: z.string(),
});

/**
 * The bytes the build cache records `cleanup` can remove hold on the builder `docker build` used, read with one
 * `docker buildx du` under doctor's Docker deadline (`ask`); it changes nothing. A record counts when its whole
 * description matches one of `IMAGE_BUILD_CACHE_PATTERNS` and every record built on it counts too, since BuildKit
 * keeps a record while another is built on it: a local sandbox image's records under an agent image's `COPY root/ /`
 * record don't count. A record BuildKit reports as shared is left out, since its disk may be the cached images' own
 * layers: the figure can read below `docker system df` and below what `cleanup` frees. Null when the builder can't be
 * known or Docker doesn't answer with records it can parse: no buildx, a buildx without `du --format`, or any failure.
 */
export async function readBuildCache(
  ask: (args: string[]) => Promise<DockerResult>,
  host: Pick<HostIo, 'env' | 'home' | 'readFile'>,
): Promise<number | null> {
  const builder = await imageBuilder(ask, host);
  if (builder === null) return null;
  const du = await ask([
    'buildx',
    'du',
    '--builder',
    builder,
    '--format',
    'json',
  ]);
  if (du.exitCode !== 0) return null;
  const records: z.infer<typeof BuildCacheRecord>[] = [];
  for (const line of du.stdout.split('\n').filter((l) => l.trim())) {
    try {
      records.push(BuildCacheRecord.parse(JSON.parse(line)));
    } catch {
      return null;
    }
  }
  const patterns = IMAGE_BUILD_CACHE_PATTERNS.map((p) => new RegExp(p));
  const children = new Map<string, string[]>();
  for (const record of records)
    for (const parent of record.Parents ?? [])
      children.set(parent, [...(children.get(parent) ?? []), record.ID]);
  const byId = new Map(records.map((record) => [record.ID, record]));
  const removable = new Map<string, boolean>();
  const canRemove = (id: string): boolean => {
    const known = removable.get(id);
    if (known !== undefined) return known;
    const record = byId.get(id);
    const result =
      record !== undefined &&
      patterns.some((p) => p.test(record.Description)) &&
      (children.get(id) ?? []).every(canRemove);
    removable.set(id, result);
    return result;
  };
  let total = 0;
  for (const record of records) {
    if (record.Shared || !canRemove(record.ID)) continue;
    // Docker's docs show a bare byte count; buildx 0.38 prints a size with a unit (`4.096kB`).
    const bytes = /^\d+$/.test(record.Size)
      ? Number(record.Size)
      : dockerBytes(record.Size);
    if (bytes === null) return null;
    total += bytes;
  }
  return total;
}

/**
 * The sandbox image's unpacked size (`readUnpackedBytes`) and its layers from its inspect (`SANDBOX_IMAGE_FORMAT`), or
 * null when Docker didn't report either.
 */
export function sandboxImage(
  inspect: DockerResult,
  bytes: number | null,
): ImageSize | null {
  if (inspect.exitCode !== 0 || bytes === null) return null;
  return { bytes, layers: parseSandboxImage(inspect.stdout).layers };
}

/**
 * One line naming each cached agent image with its unpacked size, and their total, then the build cache `cleanup`
 * removes (`readBuildCache`), so the cost is visible before `cleanup`; none when there are no images and no
 * cache to show. An agent image whose layers start with the sandbox image's shares them, so it is counted beyond the
 * sandbox image, and the lines add up to the images' unpacked size without counting a shared layer twice; one built
 * on an older build of the sandbox image (rebuilt for this version since), or whose layers Docker didn't report, is
 * counted whole. A build cache Docker
 * didn't report (`buildCache` null) is left out of the line and the cleanup threshold. Docker's error text is never
 * printed.
 */
export function agentImagesCheck(
  images: (ImageSize & { tag: string })[] | null,
  sandbox: ImageSize | null,
  buildCache: number | null,
  invocation: string,
): DoctorCheck[] {
  if (images === null)
    return [
      {
        check: 'agent-images',
        status: 'warn',
        summary: "Agent images: couldn't check",
        fix: `Run ${invocation} doctor again; if it still fails, run docker version or restart Docker.`,
        data: {
          count: null,
          totalBytes: null,
          images: null,
          buildCacheBytes: buildCache,
        },
      },
    ];
  // Below 0.05 GB it would read as 0 GB.
  const cache =
    buildCache !== null && gb(buildCache) !== gb(0) ? gb(buildCache) : null;
  if (images.length === 0 && cache === null) return [];
  const own = images.map(({ tag, bytes, layers }) => {
    const base =
      sandbox?.layers?.length &&
      sandbox.layers.every((layer, i) => layers?.[i] === layer)
        ? sandbox.bytes
        : null;
    return {
      tag,
      name: agentImageName(tag),
      bytes: base === null ? bytes : Math.max(0, bytes - base),
      beyond: base !== null,
    };
  });
  const total = own.reduce((sum, image) => sum + image.bytes, 0);
  const all = own.every((image) => image.beyond);
  // Said once when it holds for every image, else on each image it holds for.
  const beyond = ' beyond the sandbox image';
  const named =
    own.length === 0
      ? null
      : `Agent images, ${gb(total)}${all ? beyond : ''}: ${own.map((image) => `${image.name} ${gb(image.bytes)}${!all && image.beyond ? beyond : ''}`).join(', ')}`;
  return [
    {
      check: 'agent-images',
      status: 'ok',
      details:
        total + (sandbox?.bytes ?? 0) + (buildCache ?? 0) >= CLEANUP_BYTES
          ? `Run ${invocation} cleanup to remove Agent Picks images and their build cache.`
          : undefined,
      // With no agent image of this version, the line names only the cache: older versions' images may remain.
      summary:
        named === null
          ? `Agent Picks build cache, ${cache}`
          : `${named}${cache ? `; build cache ${cache}` : ''}`,
      data: {
        count: images.length,
        totalBytes: total,
        images: own.map((image) => ({
          tag: image.tag,
          sizeBytes: image.bytes,
          beyondSandboxImage: image.beyond,
        })),
        buildCacheBytes: buildCache,
      },
    },
  ];
}

/** The agent and version an agent image's tag (`agentImageTag`) names, or the tag itself when it names none. */
function agentImageName(tag: string): string {
  const prefix = `${sandboxImageTag(RUNNER.version)}-`;
  const [, kind, version] =
    /^([a-z_]+)-(.+)-[0-9a-f]{12}$/.exec(
      tag.startsWith(prefix) ? tag.slice(prefix.length) : '',
    ) ?? [];
  const agent = SELF_RUN_AGENTS.find((a) => a.kind === kind);
  return agent && version ? `${agent.name} ${version}` : tag;
}
