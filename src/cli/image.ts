/**
 * ABOUTME: The agent images a self-run starts from, and what the sandbox image's own step (`sandbox-image.ts`) shares
 * with them: images are labelled `dev.devtune.agentpicks` so the runner can find its own, and other runner versions'
 * images are removed once this version's sandbox image is in place. A build whose tag doesn't land in this machine's
 * Docker (a remote builder such as Depot kept it) is refused. Each agent's image is the sandbox image with one agent
 * CLI at one version installed, built in a step of its own before the agent's first run and reused by every later
 * run; building it removes the agent's other images on the same sandbox image tag that no container uses.
 * `cleanupDocker` removes every labelled container, its network, expired orphan networks and labelled images,
 * then the build cache the sandbox and agent images' builds left. Also states what a run needs from Docker, from the
 * provider's limits.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { sandboxArchitecture } from '../assets/architecture';
import {
  AGENT_IMAGE_INSTALL_SH,
  agentImageAssets,
} from '../assets/sandbox-assets';
import { overlayVersion } from '../run/agent-version';
import { SETUP_TIMEOUT_SEC } from '../run/limits';
import {
  SANDBOX_IMAGE_STEPS,
  SINGLE_STEP_SANDBOX_IMAGE_RUN,
} from '../sandbox-image/context';
import {
  assertFreeSpace,
  DOCKER_SANDBOX_CPUS,
  DOCKER_SANDBOX_DISK_CAP_BYTES,
  DOCKER_SANDBOX_LABEL,
  DOCKER_SANDBOX_MEMORY,
  DOCKER_SANDBOX_MIN_FREE_BYTES,
  DOCKER_SANDBOX_NETWORK_LABEL,
  DockerRequiredError,
  docker,
  FREE_SPACE_COMMAND,
  type DockerResult,
  removeSandboxNetwork,
  removeSandboxNetworks,
} from '../sandbox/docker';
import type { SandboxPlatform } from '../sandbox/platform';
import { SandboxSetupError, type SandboxProvider } from '../sandbox/provider';
import {
  AGENT_IMAGE_LABEL_VALUE,
  removeSupersededAgentImages,
} from './agent-image-removal';
import type { HostAgent } from './discover';
import { hostIo, type HostIo } from './host';
import { agentpicksInvocation } from './invocation';
import {
  agentStages,
  type RunProgress,
  STARTING_CHECK_SANDBOX,
  STARTING_SANDBOX,
} from './run-progress';

export const SANDBOX_IMAGE_REPOSITORY = 'agentpicks-sandbox';

/**
 * Runs `docker` with an argument array, with `env` added to this process's environment, killing the client at
 * `timeoutMs` or when `signal` aborts; injectable for tests.
 */
export type DockerRun = (
  args: string[],
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: Record<string, string>;
  },
) => Promise<DockerResult>;

/**
 * Builds an image; resolves to the exit code and Docker's output, which with `stream` goes to this process's stderr as
 * it comes instead (`output` is then empty). `timeoutMs` and `signal` stop the build as `DockerRun` does, resolving
 * -1. Injectable for tests.
 */
export type DockerBuild = (
  args: string[],
  options?: {
    stream?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: Record<string, string>;
  },
) => Promise<{ exitCode: number; output: string }>;

/**
 * What `docker build` needs added to its environment on this machine: nothing when Docker's buildx plugin answers,
 * since `docker build` hands the build to it; else DOCKER_BUILDKIT=0, so the classic builder builds the image, as
 * Docker without buildx does by default, rather than refusing because DOCKER_BUILDKIT=1 asks for BuildKit. The
 * sandbox and agent images' Dockerfiles use only instructions the classic builder reads.
 */
export async function builderEnv(
  run: DockerRun,
): Promise<Record<string, string> | undefined> {
  const buildx = await run(['buildx', 'version']);
  return buildx.exitCode === 0 ? undefined : { DOCKER_BUILDKIT: '0' };
}

/** How many of a failed build's last output lines its error shows, and in at most how many characters. */
const BUILD_TAIL_LINES = 40;
const BUILD_TAIL_CHARS = 1200;

/**
 * What follows `failed (docker build exit N)` in a failed build's error: where Docker's output went with `verbose`,
 * else its last lines, short enough that a run's error (cut at 1500 characters) still ends with them.
 */
export function buildFailure(verbose: boolean, output: string): string {
  if (verbose) return "; Docker's output is above.";
  const lines = output.trimEnd().split('\n').slice(-BUILD_TAIL_LINES);
  while (lines.length > 1 && lines.join('\n').length > BUILD_TAIL_CHARS)
    lines.shift();
  return `. The end of Docker's output:\n${lines.join('\n').slice(-BUILD_TAIL_CHARS)}`;
}

export function sandboxImageTag(version: string): string {
  return `${SANDBOX_IMAGE_REPOSITORY}:${version}`;
}

/**
 * What one run gets and needs from Docker, from the provider's limits: its container's CPUs and memory limit, and the
 * free disk it checks for. Several runs at once need more of Docker's memory (`runsAtOnceMemory`).
 */
export function runRequirements(): string {
  return `Each run gets a fresh container with ${DOCKER_SANDBOX_CPUS} CPUs and ${DOCKER_SANDBOX_MEMORY.replace('g', ' GB')} of memory, needs ${DOCKER_SANDBOX_MIN_FREE_BYTES / 1e9} GB free on Docker's disk and may write up to ${DOCKER_SANDBOX_DISK_CAP_BYTES / 1e9} GB there while it runs.`;
}

/**
 * The command an agent image's build runs. BuildKit describes the cache record of that step by it, and no other
 * build's step runs it, so it names the build cache `cleanupDocker` removes.
 */
const AGENT_IMAGE_RUN = `bash ${AGENT_IMAGE_INSTALL_SH} && rm -rf ~/.npm`;

export { AGENT_IMAGE_LABEL_VALUE } from './agent-image-removal';

/**
 * The tag of an agent's image: the sandbox tag, the agent and its version, then the first 12 hex digits of
 * `digest`, which covers everything else the image is built from.
 */
export function agentImageTag(
  sandbox: string,
  agent: HostAgent['kind'],
  version: string,
  digest: string,
): string {
  return `${sandbox}-${agent}-${version.replace(/[^\w.-]/g, '_')}-${digest.slice(0, 12)}`;
}

/**
 * The sandboxes of one agent's runs, which start from the agent's image on the sandbox image `sandbox`, through
 * `provider`. Called with a run's `stage`, it gives that run's provider: the first creation of any run ensures the
 * image (`ensureAgentImage`), showing the install on that run's stage, so the image is built just before the agent's
 * first run, and at most once. A run that starts while another run's build is going, or before it starts, shows
 * `Waiting for <agent>'s image` from the build's start until the image is ready. Each creation checks the image is
 * still there, and when another agentpicks has removed it since, ensures it again, shared by the runs that find it
 * gone, without removing the agent's other images, so two agentpicks on two versions of one agent don't take turns
 * removing each other's. Each creation then starts its run's `Starting
 * the sandbox` stage, or `Starting the check sandbox` for a success check's own sandbox. A failed build
 * fails that creation at `job` (`SandboxSetupError`), as a failed install did, and every later one with the same
 * error without building again, leaving other agents' runs alone. Aborting `signal` stops a build in progress.
 */
export function agentImageProvider({
  provider,
  ...image
}: Omit<Parameters<typeof ensureAgentImage>[0], 'stage' | 'removeOthers'> & {
  provider: (image: string) => SandboxProvider;
}): (stage: RunProgress['stage']) => SandboxProvider {
  const waitingLabel = agentStages.waiting(image.agent.name);
  let built: Promise<string> | undefined;
  let building = false;
  let ready = false;
  // Runs that came while the image was being looked up, told once its build starts.
  const waiting = new Set<RunProgress['stage']>();
  return (stage) => ({
    name: 'docker',
    create: async (options) => {
      const wait = () => {
        if (building) stage(waitingLabel);
        else waiting.add(stage);
      };
      // Looks the image up, building it on this run's stage when it is missing.
      const ensure = (removeOthers: boolean) => {
        building = false;
        ready = false;
        return ensureAgentImage({
          ...image,
          removeOthers,
          stage: (label, options) => {
            building = true;
            stage(label, options);
            for (const each of waiting) each(waitingLabel);
            waiting.clear();
          },
        }).finally(() => {
          ready = true;
          waiting.clear();
        });
      };
      if (built && !ready) wait();
      const found = (built ??= ensure(true));
      let tag = await found;
      // A built image skips ensureAgentImage's own check: once the run is interrupted, no sandbox starts.
      image.signal?.throwIfAborted();
      // Another agentpicks that built another version of the agent may have removed this image since it was built or
      // found (`removeSupersededAgentImages`): it is looked up again, and built again, once, for the runs that find it
      // gone.
      if (!(await imageFor(tag, image.platform, image.run ?? docker))) {
        if (built === found) built = ensure(false);
        else if (!ready) wait();
        tag = await built;
        image.signal?.throwIfAborted();
      }
      // Once, after any install, so a run that builds the image shows the install, then the sandbox starting.
      stage(options.check ? STARTING_CHECK_SANDBOX : STARTING_SANDBOX);
      return provider(tag).create(options);
    },
    get: (id) => provider(image.sandbox).get(id),
  });
}

/**
 * The agent's image on the sandbox image `sandbox`, which holds the runtimes: the agent CLI at its sandbox version,
 * installed by setup.sh's own install steps for it (`agentImageAssets`), with npm's download cache dropped in the
 * same step. Its tag
 * is the cache key: the sandbox image's id, the agent, its version, the platform's architecture and every file the
 * build reads. It is reused when the tag exists for `platform`; else, once Docker's disk has the room a run needs,
 * it is built in a `docker build` of its own from files that hold no sign-in material, as a stage of its own (`stage`),
 * on the classic builder when Docker has no buildx (`builderEnv`).
 * The build is stopped at the setup deadline, or when `signal` aborts, and its build files are removed either way;
 * once `signal` has aborted, nothing more is built.
 * Runs start containers from the image and never mount it, so no run can change what a later run starts from. A
 * failed build whose tag another agentpicks built meanwhile (two runs started at once) reuses that image. Once a build
 * leaves the tag in place, with `removeOthers`, the agent's other cached images on `sandbox` are removed
 * (`removeSupersededAgentImages`).
 */
export async function ensureAgentImage({
  sandbox,
  agent,
  platform,
  stage,
  env,
  run = docker,
  build = dockerBuild,
  signal,
  verbose = false,
  removeOthers = true,
}: {
  sandbox: string;
  agent: Pick<HostAgent, 'kind' | 'name' | 'sandboxVersion'>;
  platform: SandboxPlatform;
  /**
   * Starts the run's progress stage for the install, which shows only when it builds; with `verbose`, `streamed`, so
   * it prints before Docker's output.
   */
  stage: RunProgress['stage'];
  env?: HostIo['env'];
  run?: DockerRun;
  /** Runs the build with `verbose`, which streams Docker's output; without it the build goes through `run`. */
  build?: DockerBuild;
  signal?: AbortSignal;
  /** Streams Docker's output to stderr, as the sandbox image build does with --verbose. */
  verbose?: boolean;
  /** Removes the agent's other images on `sandbox` once this one is built (`removeSupersededAgentImages`). */
  removeOthers?: boolean;
}): Promise<string> {
  // An interrupted invocation's later runs start nothing.
  signal?.throwIfAborted();
  const { tag, dockerfile, assets } = await agentImageRecipe({
    sandbox,
    agent,
    platform,
    run,
  });
  if (await imageFor(tag, platform, run)) return tag;
  assertFreeSpace(
    await run([
      'run',
      '--rm',
      '--pull',
      'never',
      '--platform',
      platform,
      sandbox,
      ...FREE_SPACE_COMMAND,
    ]),
    `a container from ${sandbox}`,
    undefined,
    env,
  );
  // With --verbose, Docker's own output is the progress, on stderr, where a status line would garble it.
  stage(agentStages.installing(agent.name, agent.sandboxVersion), {
    streamed: verbose,
  });
  const context = mkdtempSync(join(tmpdir(), 'agentpicks-agent-image-'));
  try {
    writeFileSync(join(context, 'Dockerfile'), dockerfile);
    for (const asset of assets) {
      const path = join(context, 'root', asset.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, asset.content);
    }
    const args = [
      'build',
      '--platform',
      platform,
      '--label',
      `${DOCKER_SANDBOX_LABEL}=${AGENT_IMAGE_LABEL_VALUE}`,
      '--tag',
      tag,
      context,
    ];
    const env = await builderEnv(run);
    const limits = {
      timeoutMs: SETUP_TIMEOUT_SEC * 1000,
      signal,
      ...(env ? { env } : {}),
    };
    const built = verbose
      ? await build(args, { ...limits, stream: true })
      : await run(args, limits).then((r) => ({
          exitCode: r.exitCode,
          output: r.stdout + r.stderr,
        }));
    signal?.throwIfAborted();
    if (await imageFor(tag, platform, run)) {
      // Only once this image is in place, so a failed build leaves the agent's older images.
      if (removeOthers)
        await removeSupersededAgentImages(sandbox, agent.kind, tag, run);
      return tag;
    }
    // An interrupt during that inspect is the interrupt, not a failed install.
    signal?.throwIfAborted();
    const installing = `Installing ${agent.name} ${agent.sandboxVersion} into the image ${tag}`;
    if (built.exitCode === -1)
      throw new SandboxSetupError(
        `${installing} took longer than ${SETUP_TIMEOUT_SEC} s, so docker build was stopped${buildFailure(verbose, built.output)}`,
      );
    if (built.exitCode !== 0)
      throw new SandboxSetupError(
        `${installing} failed (docker build exit ${built.exitCode})${buildFailure(verbose, built.output)}`,
      );
    throw new SandboxSetupError(remoteBuilderMessage(tag, platform));
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

/**
 * What an agent's image on the sandbox image `sandbox` is built from, and its tag, which is the cache key: the sandbox
 * image's id, the agent, its version, the platform's architecture and every file the build reads.
 */
async function agentImageRecipe({
  sandbox,
  agent,
  platform,
  run,
}: {
  sandbox: string;
  agent: Pick<HostAgent, 'kind' | 'sandboxVersion'>;
  platform: SandboxPlatform;
  run: DockerRun;
}) {
  const base = await run(['image', 'inspect', '--format', '{{.Id}}', sandbox]);
  if (base.exitCode !== 0)
    throw new Error(
      `inspecting the sandbox image ${sandbox} failed: ${base.stderr.trim()}`,
    );
  // A self-run installs the version the agent reports here over its pin, unless that is the pin.
  const architecture = sandboxArchitecture(platform);
  const agentVersion = overlayVersion(agent.kind, agent.sandboxVersion);
  const assets = agentImageAssets(agent.kind, {
    ...(agentVersion ? { agentVersion } : {}),
    architecture,
  });
  const dockerfile = `FROM ${sandbox}\nCOPY root/ /\nRUN ["bash", "-lc", "${AGENT_IMAGE_RUN}"]\n`;
  const baseId = base.stdout.trim();
  // The architecture is keyed by itself: an agent whose install downloads nothing per architecture has the same files
  // on both.
  const hash = createHash('sha256').update(
    `${baseId}\0${architecture}\0${dockerfile}`,
  );
  for (const asset of assets) hash.update(`\0${asset.path}\0${asset.content}`);
  const tag = agentImageTag(
    sandbox,
    agent.kind,
    agent.sandboxVersion,
    hash.digest('hex'),
  );
  return { tag, dockerfile, assets };
}

/** Whether the agent's image on `sandbox` is already in this machine's Docker for `platform`, so no run builds it. */
export async function agentImageReady(
  image: Parameters<typeof agentImageRecipe>[0],
): Promise<boolean> {
  const { tag } = await agentImageRecipe(image);
  return imageFor(tag, image.platform, image.run);
}

/** Whether `tag` is in this machine's Docker, built for `platform`. */
async function imageFor(
  tag: string,
  platform: SandboxPlatform,
  run: DockerRun,
): Promise<boolean> {
  const inspect = await run([
    'image',
    'inspect',
    '--format',
    '{{.Os}}/{{.Architecture}}',
    tag,
  ]);
  return inspect.exitCode === 0 && inspect.stdout.trim() === platform;
}

/** Why a run can't start after a build that left no `tag` for `platform` in this machine's Docker. */
export function remoteBuilderMessage(
  tag: string,
  platform: SandboxPlatform,
): string {
  return `docker build finished, but this machine's Docker has no ${tag} for ${platform}, so no run can start. The build went to a builder that keeps its images elsewhere, such as Depot after depot configure-docker. Run depot configure-docker --uninstall, or docker buildx use default, then run ${agentpicksInvocation()} again.`;
}

/**
 * Removes every labelled image another runner version built: its sandbox image, builds of it left untagged, and
 * agents' images on it, which carry its version label from the sandbox image. Every image of `version` stays, even
 * a build no tag names any more (one for another platform, or another agentpicks' build of the same tag) and the
 * agents' images on it, since another agentpicks may be about to start a run from one; `cleanupDocker` removes those,
 * and a build of an agent's image removes that agent's others (`removeSupersededAgentImages`).
 */
export async function removeOlderImages(
  version: string,
  run: DockerRun = docker,
): Promise<string[]> {
  // Listed before this version's images, so an image that lands between the two listings stays.
  const images = await labelledImages(run);
  const current = new Set(
    (
      await labelledImages(run, `${DOCKER_SANDBOX_LABEL}.version=${version}`)
    ).map((image) => image.id),
  );
  return removeImages(
    images.filter((image) => !current.has(image.id)),
    run,
  );
}

/**
 * Removes every labelled container and its network, expired orphan networks, then every labelled image and the build
 * cache of the sandbox image's stages and the agent images' install step (`pruneImageBuildCache`), reading the
 * environment and Docker CLI config as `docker build` does.
 */
export async function cleanupDocker(
  run: DockerRun = docker,
  host: Pick<HostIo, 'env' | 'home' | 'readFile'> = hostIo(),
): Promise<{
  containers: string[];
  images: string[];
  /** Null when it wasn't removed, or Docker's answer can't show it was. */
  buildCacheBytes: number | null;
}> {
  const containers = await removeContainers(
    `label=${DOCKER_SANDBOX_LABEL}`,
    run,
  );
  await removeSandboxNetworks(undefined, run);
  const images = await removeImages(await labelledImages(run), run);
  // After the images: BuildKit keeps a record an image still shares.
  return {
    containers,
    images,
    buildCacheBytes: await pruneImageBuildCache(run, host),
  };
}

/**
 * What `agentpicks cleanup` prints about the build cache `cleanupDocker` removed (`buildCacheBytes`): an error, with
 * how to look at it, when some of it may be left; a line when Docker reports freeing some; nothing when Docker reports
 * none, which an older Docker that ignores the filter reports too, or has no buildx, so the images left none.
 */
export function buildCacheLine(
  bytes: number | null,
): { error: boolean; line: string } | null {
  if (bytes === null)
    return {
      error: true,
      line: "agentpicks couldn't remove all the build cache its image builds left. Run docker system df to see Docker's build cache.",
    };
  return bytes > 0
    ? {
        error: false,
        line: `Removed ${Number((bytes / 1e9).toFixed(1))} GB of build cache the sandbox and agent images' builds left.`,
      }
    : null;
}

/**
 * `text` as a regular expression that matches only itself, with each metacharacter in a class of its own: Docker's
 * filter syntax refuses a backslash, so none can be escaped that way.
 */
function literalPattern(text: string): string {
  if (/[\\[\]^"]/.test(text))
    throw new Error(`no filter pattern without a backslash matches ${text}`);
  return text.replace(/[.*+?$(){}|]/g, '[$&]');
}

/** The whole description BuildKit writes for a `RUN ["bash", "-lc", command]` step's record, as a pattern. */
function runPattern(command: string): string {
  return `^${literalPattern(`mount / from exec bash -lc ${command}`)}$`;
}

/**
 * The whole description BuildKit writes for a `COPY` step's record, as a pattern: the step's number and the
 * Dockerfile's step count come first (`[ 3/13] COPY …`), matched by their shape, with any character closing them since
 * a `]` can't be written the same way for Docker's filter and for JavaScript.
 */
function copyPattern(copy: string): string {
  return `^[[] *[0-9]+/[0-9]+. ${literalPattern(`COPY ${copy}`)}$`;
}

/**
 * Patterns for the whole descriptions of the build cache records `cleanupDocker` removes, leaf to root, in a syntax
 * Docker's filter and JavaScript read alike: the agent images' install step, then the sandbox image's stages from the
 * last step to the first (`SANDBOX_IMAGE_STEPS`, which a local build of the sandbox image leaves and a pulled one
 * doesn't), then the single step an older agentpicks built it in. An agent image's `COPY root/ /` step is left out: any
 * Dockerfile can describe a step that way.
 */
export const IMAGE_BUILD_CACHE_PATTERNS: readonly string[] = [
  runPattern(AGENT_IMAGE_RUN),
  ...[...SANDBOX_IMAGE_STEPS]
    .reverse()
    .map((step) =>
      'copy' in step ? copyPattern(step.copy) : runPattern(step.run),
    ),
  runPattern(SINGLE_STEP_SANDBOX_IMAGE_RUN),
];

/** The `docker buildx prune` filter for the build cache records whose description matches `pattern`. */
function buildCacheFilter(pattern: string): string {
  return `description~="${pattern}"`;
}

/**
 * Removes the build cache records `IMAGE_BUILD_CACHE_PATTERNS` describe, one prune each in its order, from the builder
 * `docker build` used, and returns the bytes Docker reports freed. Docker can't label build cache, so the records are
 * found by their whole descriptions, and no other cache is touched. BuildKit removes only records nothing uses: a
 * build in progress keeps its own, an image still on disk keeps the record it shares, and a record keeps the one it
 * was built on, which is why the order runs leaf to root. A local sandbox image's records stay while an agent image's
 * `COPY root/ /` record is built on them.
 * `docker build` builds on the current Docker context's builder, whatever `docker buildx use` chose, unless
 * BUILDX_BUILDER is set (the docker CLI's version decides whether it is honoured) or the Docker CLI config aliases
 * `builder` (`docker buildx install`), when it builds on buildx's chosen builder. Zero, with no prune, when Docker
 * has no buildx, since the images then built on the classic builder (`builderEnv`). Null, with nothing removed, when
 * the builder can't be known, and whenever Docker doesn't answer any prune with the total it freed: a buildx or
 * daemon that refuses the filter, or any other failure.
 */
async function pruneImageBuildCache(
  run: DockerRun,
  host: Pick<HostIo, 'env' | 'home' | 'readFile'>,
): Promise<number | null> {
  // Without buildx the images built on the classic builder (`builderEnv`), which leaves no BuildKit cache.
  if (await builderEnv(run)) return 0;
  const builder = await imageBuilder(run, host);
  if (builder === null) return null;
  let freed: number | null = 0;
  // One prune per filter: how BuildKit combines several filters in one prune isn't documented.
  for (const pattern of IMAGE_BUILD_CACHE_PATTERNS) {
    const r = await run([
      'buildx',
      'prune',
      '--builder',
      builder,
      '--force',
      '--filter',
      buildCacheFilter(pattern),
    ]);
    const total = /^Total:\s*(\S+)\s*$/m.exec(r.stdout)?.[1];
    const bytes = r.exitCode === 0 && total ? dockerBytes(total) : null;
    freed = freed === null || bytes === null ? null : freed + bytes;
  }
  return freed;
}

/**
 * The builder `docker build` used (`pruneImageBuildCache`): the current Docker context's, named by `docker context
 * show`; null when it can't be known.
 */
export async function imageBuilder(
  run: DockerRun,
  host: Pick<HostIo, 'env' | 'home' | 'readFile'>,
): Promise<string | null> {
  if (host.env.BUILDX_BUILDER || !buildsOnContextBuilder(host)) return null;
  const context = await run(['context', 'show']);
  const builder = context.stdout.trim();
  return context.exitCode === 0 && /^\S+$/.test(builder) ? builder : null;
}

/**
 * Whether the Docker CLI config (`$DOCKER_CONFIG/config.json`, else `~/.docker/config.json`) leaves `docker build` on
 * the context's builder: no `builder` alias. A config that can't be parsed leaves it unknown, so false.
 */
function buildsOnContextBuilder({
  env,
  home,
  readFile,
}: Pick<HostIo, 'env' | 'home' | 'readFile'>): boolean {
  const text = readFile(
    join(env.DOCKER_CONFIG || join(home, '.docker'), 'config.json'),
  );
  if (text === null) return true;
  try {
    const config: unknown = JSON.parse(text);
    if (typeof config !== 'object' || config === null) return false;
    // Docker reads the config's keys case-insensitively (`Aliases` works too).
    const aliases = Object.entries(config).find(
      ([key]) => key.toLowerCase() === 'aliases',
    )?.[1];
    if (aliases === undefined) return true;
    if (typeof aliases !== 'object' || aliases === null) return false;
    return !Object.keys(aliases).some((key) => key.toLowerCase() === 'builder');
  } catch {
    return false;
  }
}

/** Bytes in a size Docker prints (`4.541GB`, `8.504kB`, `0B`), in its decimal units; null for one it can't read. */
export function dockerBytes(size: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(B|kB|KB|MB|GB|TB)$/.exec(size);
  if (!match) return null;
  const units = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };
  return Math.round(Number(match[1]) * units[match[2] as keyof typeof units]);
}

/** The label that names the `agentpicks` invocation a container or network belongs to. */
export const SESSION_LABEL = `${DOCKER_SANDBOX_LABEL}.session`;

/**
 * Removes every container this invocation made, found by its session label, so one whose
 * `docker run` was interrupted before its id came back is removed too.
 */
export function removeSessionContainers(
  session: string,
  run: DockerRun = docker,
): Promise<string[]> {
  return removeContainers(`label=${SESSION_LABEL}=${session}`, run);
}

/** Removes matching containers and their networks, using IDs captured before Docker detaches them. */
async function removeContainers(
  filter: string,
  run: DockerRun,
): Promise<string[]> {
  const ps = await run([
    'ps',
    '--all',
    '--filter',
    filter,
    '--format',
    `{{.ID}} {{.Label "${DOCKER_SANDBOX_NETWORK_LABEL}"}}`,
  ]);
  if (ps.exitCode !== 0)
    throw new Error(
      `listing agentpicks containers failed: ${ps.stderr.trim()}`,
    );
  const listed = ps.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.trim().split(' '));
  const containers = listed.map(([id]) => id!);
  if (containers.length > 0) {
    const rm = await run(['rm', '--force', ...containers]);
    if (rm.exitCode !== 0 && !/no such container/i.test(rm.stderr))
      throw new Error(
        `removing agentpicks containers failed: ${rm.stderr.trim()}`,
      );
  }
  for (const [, network] of listed) {
    if (network) await removeSandboxNetwork(network, run);
  }
  return containers;
}

/**
 * Every image Docker lists with `label` (a key, or `key=value`), intermediate images left out: the legacy builder
 * writes each label as a build step, so its intermediate images carry the label too and are parents of the
 * image, which Docker refuses to remove. Removing an image removes its untagged parents with it.
 */
async function labelledImages(
  run: DockerRun,
  label = DOCKER_SANDBOX_LABEL,
): Promise<{ id: string; ref: string }[]> {
  const r = await run([
    'image',
    'ls',
    '--no-trunc',
    '--filter',
    `label=${label}`,
    '--format',
    '{{.ID}} {{.Repository}}:{{.Tag}}',
  ]);
  if (r.exitCode !== 0)
    throw new Error(`listing agentpicks images failed: ${r.stderr.trim()}`);
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, ref] = line.trim().split(' ');
      return { id: id!, ref: ref ?? '' };
    });
}

/**
 * Removes images by tag where they have one, by id where they don't; reports each image that went once, by its first
 * tag where it has one. An image pulled by digest and tagged lists under its tag and, untagged, under the digest's
 * repository: one image, removed by both.
 */
async function removeImages(
  images: { id: string; ref: string }[],
  run: DockerRun,
): Promise<string[]> {
  const ref = (image: { id: string; ref: string }) =>
    image.ref.includes('<none>') ? image.id : image.ref;
  const refs = [...new Set(images.map(ref))];
  if (refs.length === 0) return [];
  const r = await run(['image', 'rm', '--force', ...refs]);
  if (r.exitCode !== 0 && !/no such image/i.test(r.stderr))
    throw new Error(`removing agentpicks images failed: ${r.stderr.trim()}`);
  const named = new Map<string, string>();
  for (const image of images)
    if (!image.ref.includes('<none>') && !named.has(image.id))
      named.set(image.id, image.ref);
  return [...new Set(images.map((image) => named.get(image.id) ?? image.id))];
}

/**
 * `docker <args>`, with `env` added to this process's environment: with `stream`, Docker's own output goes to this
 * process's stderr, and `timeoutMs` or `signal` kills the client's process group as `docker` does; without it,
 * `docker` runs it and keeps the output.
 */
export function dockerBuild(
  args: string[],
  { stream = false, timeoutMs, signal, env }: Parameters<DockerBuild>[1] = {},
): Promise<{ exitCode: number; output: string }> {
  if (!stream)
    return docker(args, { timeoutMs, signal, env }).then((r) => ({
      exitCode: r.exitCode,
      output: r.stdout + r.stderr,
    }));
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      stdio: ['ignore', process.stderr, process.stderr],
      env: env ? { ...process.env, ...env } : process.env,
      detached: true,
    });
    let stopped = false;
    const stop = () => {
      stopped = true;
      try {
        if (child.pid === undefined) child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group already exited.
      }
    };
    const timer =
      timeoutMs === undefined ? undefined : setTimeout(stop, timeoutMs);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    child.on('error', (error: NodeJS.ErrnoException) => {
      done();
      reject(
        error.code === 'ENOENT'
          ? new DockerRequiredError(
              'agentpicks requires Docker, and no docker command is on PATH. Install Docker and try again.',
            )
          : error,
      );
    });
    child.on('close', (code) => {
      done();
      resolve({ exitCode: stopped ? -1 : (code ?? 1), output: '' });
    });
  });
}
