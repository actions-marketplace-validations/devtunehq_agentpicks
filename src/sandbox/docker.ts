/**
 * ABOUTME: Docker implementation of the sandbox provider, for self-runs on the customer's
 * machine. Drives the `docker` CLI with argument arrays (never a shell string built from
 * input): each sandbox is a fresh, labelled container on its own bridge, capped at the
 * hosted sandbox's size, whose PID 1 is a sleep that ends it at the run's time limit, when
 * Docker removes it (the next `create` or `get` removes any the daemon missed), with commands run as root
 * through `bash -lc`. Docker has no portable per-container disk cap, so a host-side watchdog
 * removes a container whose writes pass the disk cap. The cap is not exact: a fast writer can
 * overshoot it by one poll interval of writes, and it holds only while the runner is alive.
 */
import { spawn as spawnProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { HostIo } from '../cli/host';
import { agentpicksInvocation } from '../cli/invocation';
import { bashLc, execFlags, KILL_AFTER_SEC } from './docker-exec';
import { dockerPipe } from './docker-pipe';
import type { DockerRelayContext } from './docker-relay';
import { type SandboxPlatform, sandboxPlatform } from './platform';
import type { Sandbox, SandboxProvider } from './provider';

/** The local tag `docker build` gives the image from packages/agentpicks/docker. */
export const DOCKER_SANDBOX_IMAGE = 'agentpicks-sandbox:el9';

/** Marks the containers and networks this provider creates, so the runner can find its own. */
export const DOCKER_SANDBOX_LABEL = 'dev.devtune.agentpicks';
const LABEL_VALUE = 'sandbox';
const NETWORK_LABEL_VALUE = 'network';
/** The unix second after which the sandbox and its network are past their run's time limit. */
export const DOCKER_SANDBOX_EXPIRES_LABEL = `${DOCKER_SANDBOX_LABEL}.expires`;
/** Records the sandbox's network ID so cleanup and reattachment can remove it by ID. */
export const DOCKER_SANDBOX_NETWORK_LABEL = `${DOCKER_SANDBOX_LABEL}.network`;

/** 2 vCPUs, the size the runner asks Vercel Sandbox for (vercel.ts) and E2B's template gets (e2b-template.ts). */
export const DOCKER_SANDBOX_CPUS = 2;
/** 4 GB, what Vercel Sandbox gives 2 vCPUs and E2B's template is built with (e2b-template.ts); no swap beyond it. */
export const DOCKER_SANDBOX_MEMORY = '4g';
/**
 * Processes and threads in the container. Neither hosted provider documents a limit, so this
 * is room for the agent CLI, its MCP and language servers, and the starters' npm, pip and
 * bundler installs with their worker threads, well under a host's default pid_max.
 */
export const DOCKER_SANDBOX_PIDS_LIMIT = 4096;

/**
 * Free space Docker's data filesystem must have before a sandbox is handed out: room for the
 * disk cap with headroom left for the rest of the machine.
 */
export const DOCKER_SANDBOX_MIN_FREE_BYTES = 20e9;
/**
 * Most a sandbox may write to its container layer before the watchdog removes it. A real
 * `nextjs` setup writes 2.2 GB, so this leaves room for the agent's installs and builds.
 */
export const DOCKER_SANDBOX_DISK_CAP_BYTES = 15e9;
/**
 * How often the watchdog reads the container's size. One `docker container inspect --size`
 * walks the writable layer: 180 ms after a `nextjs` setup (43k files), 710 ms with 243k files.
 */
export const DOCKER_SANDBOX_DISK_POLL_MS = 5000;

/** Refuses a sandbox because Docker's data filesystem has too little free space. */
export class DockerDiskSpaceError extends Error {
  override readonly name = 'DockerDiskSpaceError';

  readonly step = 'disk';

  constructor(free: number, required: number, env: HostIo['env']) {
    super(
      `Docker's disk has ${gb(free)} free, and a sandbox needs ${gb(required)}. ${dockerDiskSpaceFix(env)}`,
    );
  }
}

/** How to free space on Docker's disk when a sandbox doesn't have enough room. */
export function dockerDiskSpaceFix(env: HostIo['env']) {
  return `Run ${agentpicksInvocation(env)} cleanup to remove what agentpicks created, or docker system prune for unused Docker data.`;
}

/**
 * The command `assertFreeSpace` reads, run inside a container: there it measures Docker's data filesystem, which on
 * Docker Desktop is not the host's.
 */
export const FREE_SPACE_COMMAND = ['df', '-B1', '--output=avail', '/'];

/**
 * Refuses with `DockerDiskSpaceError` unless `df`, `FREE_SPACE_COMMAND`'s result in a container (`where` names it),
 * reports `minFree` free on Docker's disk; an unreadable result refuses too.
 */
export function assertFreeSpace(
  df: DockerResult,
  where: string,
  minFree = DOCKER_SANDBOX_MIN_FREE_BYTES,
  env: HostIo['env'] = process.env,
): void {
  const free = df.stdout.trim().split('\n').at(-1)?.trim() ?? '';
  if (df.exitCode !== 0 || !/^\d+$/.test(free))
    throw new Error(
      `reading free disk space in ${where} failed: ${df.stderr.trim()}`,
    );
  if (Number(free) < minFree)
    throw new DockerDiskSpaceError(Number(free), minFree, env);
}

/** Refuses a self-run because Docker is missing or not running. */
export class DockerRequiredError extends Error {
  override readonly name = 'DockerRequiredError';
}

export interface DockerSandbox extends Sandbox {
  /** The id (`sha256:…`) of the image the container runs, for the run manifest. */
  imageDigest(): Promise<string>;
  /**
   * Where a relay container for this sandbox starts (`startDockerRelay`): its network, image, platform, labels and
   * deadline. Null for a sandbox found again by `get`, which no run starts a relay for.
   */
  relayContext(): DockerRelayContext | null;
}

export interface DockerSandboxProviderOptions {
  /** Defaults to `DOCKER_SANDBOX_IMAGE`, which must already be built or pulled. */
  image?: string;
  /**
   * How long past `timeoutSec` an exec's `docker` client may run before it is killed and
   * the exec returns -1. `timeout` stops the command within `KILL_AFTER_SEC` of the limit,
   * so after that only output a detached descendant still holds open keeps the client waiting.
   */
  timeoutGraceSec?: number;
  /** Defaults to `DOCKER_SANDBOX_MIN_FREE_BYTES`. */
  minFreeBytes?: number;
  /** Launch environment for disk-space recovery instructions. */
  env?: HostIo['env'];
  /** Defaults to `DOCKER_SANDBOX_DISK_CAP_BYTES`. */
  diskCapBytes?: number;
  /** Defaults to `DOCKER_SANDBOX_DISK_POLL_MS`. */
  diskPollMs?: number;
  /** More labels for every container and network, such as one naming their runner invocation. */
  labels?: Record<string, string>;
}

export interface DockerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export class DockerSandboxProvider implements SandboxProvider {
  readonly name = 'docker';

  constructor(private readonly options: DockerSandboxProviderOptions = {}) {}

  /**
   * Starts a sandbox once Docker's disk has `minFreeBytes` free, and watches its writes
   * against `diskCapBytes` from the host. The cap is not exact: a fast writer can overshoot
   * it by up to one poll interval of writes, and only while the runner is alive. If the runner
   * dies, the container still stops at its deadline, and Docker removes it and its disk then.
   */
  async create({ timeoutMin }: { timeoutMin: number }): Promise<DockerSandbox> {
    await this.dockerVersion();
    await removeExpired();
    const image = this.options.image ?? DOCKER_SANDBOX_IMAGE;
    const platform = await this.platform();
    const lifetimeSec = Math.ceil(timeoutMin * 60);
    const expires = nowSec() + lifetimeSec;
    const labels = (value: string) =>
      Object.entries({
        ...this.options.labels,
        [DOCKER_SANDBOX_LABEL]: value,
        [DOCKER_SANDBOX_EXPIRES_LABEL]: String(expires),
      }).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
    // The same unique name lets us remove a container even if Docker fails before printing its ID.
    // A fresh expiry protects the unattached network from sweeps while the container starts.
    const name = `agentpicks-${randomUUID()}`;
    const created = await docker([
      'network',
      'create',
      '--driver',
      'bridge',
      ...labels(NETWORK_LABEL_VALUE),
      name,
    ]);
    if (created.exitCode !== 0) {
      const message = `creating a sandbox network failed: ${firstLine(created.stderr)}`;
      if (ADDRESS_POOLS_EXHAUSTED.test(created.stderr))
        throw new DockerAddressPoolError(
          `${message}. ${DockerAddressPoolError.remedy}`,
        );
      throw new Error(message);
    }
    const network = created.stdout.trim();
    // `sleep` is PID 1, so it is the timer: the kernel delivers a signal from inside the
    // container to its init only if init handles it, and sleep handles none (SIGKILL and
    // SIGSTOP can have no handler), so a root workload cannot stop, kill or end it and the
    // container exits at the deadline. `--init` would make tini PID 1 and the sleep an
    // ordinary process that a workload can SIGSTOP to keep the container alive. The cost:
    // nothing reaps orphans, which stay zombies until the container ends, each holding a
    // slot under the PID limit. `--rm` has Docker remove the container, and its disk, when the
    // sleep ends, with no runner alive. `--log-driver none` keeps no log: a root workload can
    // write to PID 1's stdout (`/proc/1/fd/1`), and a log file is outside the layer the disk
    // watchdog measures.
    let id = name;
    try {
      const r = await docker([
        'run',
        '--detach',
        '--rm',
        '--name',
        name,
        '--network',
        network,
        '--log-driver',
        'none',
        '--pull',
        'never',
        '--platform',
        platform,
        ...labels(LABEL_VALUE),
        '--label',
        `${DOCKER_SANDBOX_NETWORK_LABEL}=${network}`,
        '--cpus',
        String(DOCKER_SANDBOX_CPUS),
        '--memory',
        DOCKER_SANDBOX_MEMORY,
        '--memory-swap',
        DOCKER_SANDBOX_MEMORY,
        '--pids-limit',
        String(DOCKER_SANDBOX_PIDS_LIMIT),
        image,
        'sleep',
        String(lifetimeSec),
      ]);
      if (r.exitCode !== 0) {
        throw new Error(
          `starting a sandbox from ${image} failed: ${r.stderr.trim()}`,
        );
      }
      id = r.stdout.trim();
      // Before any workload runs, so `df` is ours.
      assertFreeSpace(
        await docker(['exec', id, ...FREE_SPACE_COMMAND]),
        `sandbox ${id}`,
        this.options.minFreeBytes,
        this.options.env,
      );
    } catch (error) {
      // A later expiry sweep can retry cleanup.
      await Promise.allSettled([removeSandbox(id, network)]);
      throw error;
    }
    return this.wrap(id, network, {
      image,
      platform,
      labels: this.options.labels ?? {},
      expires,
    });
  }

  async get(id: string): Promise<DockerSandbox | null> {
    await removeExpired();
    const r = await docker([
      'inspect',
      '--type',
      'container',
      '--format',
      `{{.State.Status}} {{index .Config.Labels "${DOCKER_SANDBOX_LABEL}"}} {{index .Config.Labels "${DOCKER_SANDBOX_NETWORK_LABEL}"}}`,
      id,
    ]);
    if (r.exitCode !== 0) {
      if (isNoSuchContainer(r.stderr)) return null;
      throw new Error(`inspecting sandbox ${id} failed: ${r.stderr.trim()}`);
    }
    const [status, label, network] = r.stdout.trim().split(' ');
    return status === 'running' && label === LABEL_VALUE
      ? this.wrap(id, network)
      : null;
  }

  /** The Docker Engine version; refuses with `DockerRequiredError` when the daemon is unreachable. */
  async dockerVersion(): Promise<string> {
    const r = await docker(['version', '--format', '{{.Server.Version}}']);
    if (r.exitCode !== 0) {
      throw new DockerRequiredError(
        `agentpicks requires Docker, and the Docker daemon isn't reachable. Start Docker and try again. (${firstLine(r.stderr)})`,
      );
    }
    return r.stdout.trim();
  }

  /**
   * The host's own platform, which the image is built for and the sandbox runs as, so nothing
   * is emulated; `UnsupportedArchitectureError` for an architecture with no sandbox build.
   * An image built for the other platform is not reused: `docker run` refuses it.
   */
  async platform(): Promise<SandboxPlatform> {
    const r = await docker(['info', '--format', '{{.Architecture}}']);
    if (r.exitCode !== 0) {
      throw new Error(
        `reading Docker's architecture failed: ${firstLine(r.stderr)}`,
      );
    }
    return sandboxPlatform(r.stdout.trim());
  }

  private wrap(
    id: string,
    network?: string,
    site?: Omit<DockerRelayContext, 'sandboxId' | 'network'>,
  ): DockerSandbox {
    const graceSec = this.options.timeoutGraceSec ?? KILL_AFTER_SEC + 20;
    const watchdog = watchDisk(
      id,
      this.options.diskCapBytes ?? DOCKER_SANDBOX_DISK_CAP_BYTES,
      this.options.diskPollMs ?? DOCKER_SANDBOX_DISK_POLL_MS,
      network,
    );
    /** Throws the watchdog's reason, or `assertRunning`'s, when the container is gone. */
    const assertRunning = async (signal?: AbortSignal) => {
      if (watchdog.removedReason) throw new Error(watchdog.removedReason);
      try {
        await assertContainerRunning(id, signal);
      } catch (error) {
        throw watchdog.removedReason
          ? new Error(watchdog.removedReason)
          : error;
      }
    };
    const assertNotRemoved = () => {
      if (watchdog.removedReason) throw new Error(watchdog.removedReason);
    };
    return {
      id,
      async exec(command, options = {}) {
        assertNotRemoved();
        const r = await docker(
          ['exec', ...execFlags(options), id, ...bashLc(command, options)],
          {
            env: options.env,
            timeoutMs:
              options.timeoutSec === undefined
                ? undefined
                : (options.timeoutSec + graceSec) * 1000,
            signal: options.signal,
          },
        );
        // -1 is a client killed at the deadline or by the signal: return it without asking a daemon that may be hung.
        if (r.exitCode > 0) await assertRunning(options.signal);
        // Stopped while asking: as stopped as the command itself.
        return options.signal?.aborted ? { ...r, exitCode: -1 } : r;
      },
      async spawn(command, options = {}) {
        assertNotRemoved();
        const r = await docker(
          [
            'exec',
            '--detach',
            ...execFlags(options),
            id,
            ...bashLc(command, options),
          ],
          { env: options.env },
        );
        if (r.exitCode !== 0) {
          await assertRunning();
          throw new Error(
            `starting a command in sandbox ${id} failed: ${r.stderr.trim()}`,
          );
        }
      },
      async writeFile(path, content) {
        assertNotRemoved();
        // The path is an argument to a fixed script, never part of it.
        const r = await docker(
          [
            'exec',
            '--interactive',
            '--user',
            'root',
            id,
            'bash',
            '-c',
            'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"',
            'bash',
            path,
          ],
          { input: content },
        );
        if (r.exitCode !== 0) {
          await assertRunning();
          throw new Error(`writing ${path} failed: ${r.stderr.trim()}`);
        }
      },
      async readFile(path) {
        assertNotRemoved();
        const r = await docker([
          'exec',
          '--user',
          'root',
          id,
          'cat',
          '--',
          path,
        ]);
        if (r.exitCode === 0) return r.stdout;
        await assertRunning();
        return null;
      },
      async copyTreeTo(path, target, into, timeoutSec, through) {
        assertNotRemoved();
        // Paused, nothing in the container can change the tree while Docker reads it.
        if ((await docker(['pause', id])).exitCode !== 0) return false;
        return dockerPipe(
          ['cp', `${id}:${path}`, '-'],
          ['cp', '-', `${target.id}:${into}`],
          timeoutSec * 1000,
          through,
        );
      },
      async destroy() {
        watchdog.stop();
        await removeSandbox(id, network);
      },
      relayContext: () =>
        site && network ? { ...site, sandboxId: id, network } : null,
      async imageDigest() {
        const r = await docker([
          'inspect',
          '--type',
          'container',
          '--format',
          '{{.Image}}',
          id,
        ]);
        if (r.exitCode !== 0) {
          throw new Error(
            `inspecting sandbox ${id} failed: ${r.stderr.trim()}`,
          );
        }
        return r.stdout.trim();
      },
    };
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Removes a network once Docker has detached its last container. */
export async function removeSandboxNetwork(
  id: string,
  run: (args: string[]) => Promise<DockerResult> = docker,
): Promise<void> {
  const rm = await run(['network', 'rm', id]);
  if (
    rm.exitCode !== 0 &&
    !/no such network|network .+ not found|has active endpoints|network .+ is in use/i.test(
      rm.stderr,
    )
  ) {
    throw new Error(
      `removing sandbox network ${id} failed: ${rm.stderr.trim()}`,
    );
  }
}

/** Sweeps expired networks globally, or all networks of a session that has stopped creating them. */
export async function removeSandboxNetworks(
  scope: { expiredAt: number } | { sessionLabel: string } = {
    expiredAt: nowSec(),
  },
  run: (args: string[]) => Promise<DockerResult> = docker,
): Promise<void> {
  const r = await run([
    'network',
    'ls',
    '--no-trunc',
    '--filter',
    `label=${DOCKER_SANDBOX_LABEL}=${NETWORK_LABEL_VALUE}`,
    ...('sessionLabel' in scope
      ? ['--filter', `label=${scope.sessionLabel}`]
      : []),
    '--format',
    `{{.ID}} {{.Label "${DOCKER_SANDBOX_EXPIRES_LABEL}"}}`,
  ]);
  if (r.exitCode !== 0) {
    throw new Error(`listing sandbox networks failed: ${r.stderr.trim()}`);
  }
  for (const line of r.stdout.trim().split('\n')) {
    const [id, expires] = line.trim().split(' ');
    if (
      id &&
      ('sessionLabel' in scope ||
        (expires && Number(expires) <= scope.expiredAt))
    ) {
      await removeSandboxNetwork(id, run);
    }
  }
}

/** Removes a sandbox before its network, including when Docker has already auto-removed it. */
async function removeSandbox(id: string, network?: string): Promise<void> {
  const r = await docker(['rm', '--force', id]);
  if (r.exitCode !== 0 && !isNoSuchContainer(r.stderr)) {
    throw new Error(`removing sandbox ${id} failed: ${r.stderr.trim()}`);
  }
  if (network) await removeSandboxNetwork(network);
}

/**
 * Removes expired containers and their networks. The PID 1 sleep
 * ends a sandbox on time unless its clock was frozen (a host suspend) or the daemon
 * restarted; this is the host's backstop, on the next `create` or `get`.
 */
async function removeExpired(): Promise<void> {
  const now = nowSec();
  const r = await docker([
    'ps',
    '--all',
    '--filter',
    `label=${DOCKER_SANDBOX_LABEL}=${LABEL_VALUE}`,
    '--format',
    `{{.ID}} {{.Label "${DOCKER_SANDBOX_EXPIRES_LABEL}"}}`,
  ]);
  if (r.exitCode !== 0) {
    throw new Error(`listing sandboxes failed: ${r.stderr.trim()}`);
  }
  const expired = r.stdout
    .split('\n')
    .map((line) => line.trim().split(' '))
    .filter(([, expires]) => expires && Number(expires) <= now)
    .map(([id]) => id!);
  if (expired.length > 0) {
    const rm = await docker(['rm', '--force', ...expired]);
    // Another runner may remove the same containers first.
    if (rm.exitCode !== 0 && !isNoSuchContainer(rm.stderr)) {
      throw new Error(`removing expired sandboxes failed: ${rm.stderr.trim()}`);
    }
  }
  await removeSandboxNetworks({ expiredAt: now });
}

function gb(bytes: number): string {
  return `${Number((bytes / 1e9).toFixed(1))} GB`;
}

/**
 * Polls the container's writable-layer size from the host, out of the workload's reach, with
 * non-overlapping, unref'd timers. Past `capBytes` it removes the container, which frees the
 * disk at once, and records why. Stops on `stop()` and once the container is gone or exited.
 */
function watchDisk(
  id: string,
  capBytes: number,
  pollMs: number,
  network?: string,
) {
  const state = {
    removedReason: null as string | null,
    stopped: false,
    timer: undefined as NodeJS.Timeout | undefined,
    stop() {
      state.stopped = true;
      clearTimeout(state.timer);
    },
  };
  const poll = async () => {
    const r = await docker([
      'container',
      'inspect',
      '--size',
      '--format',
      '{{.State.Status}} {{.SizeRw}}',
      id,
    ]);
    if (state.stopped) return;
    const [status, size] = r.stdout.trim().split(' ');
    // A failed read retries at the next tick; only a gone or exited container ends the watch.
    if (r.exitCode !== 0 && !isNoSuchContainer(r.stderr)) return schedule();
    if (r.exitCode !== 0 || status !== 'running') return state.stop();
    if (Number(size) > capBytes) {
      const rm = await docker(['rm', '--force', id]);
      if (rm.exitCode === 0 || isNoSuchContainer(rm.stderr)) {
        state.removedReason = `sandbox ${id} was removed after writing more than ${gb(capBytes)}`;
        state.stop();
        if (network) await removeSandboxNetwork(network);
        return;
      }
    }
    schedule();
  };
  const schedule = () => {
    if (state.stopped) return;
    // A failed read is retried at the next tick rather than ending the watch.
    state.timer = setTimeout(() => void poll().catch(schedule), pollMs);
    state.timer.unref();
  };
  schedule();
  return state;
}

/** Throws, naming the container, when it has stopped or no longer exists. */
async function assertContainerRunning(
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  const r = await docker(
    ['inspect', '--type', 'container', '--format', '{{.State.Status}}', id],
    { signal },
  );
  // Stopped by the caller, which no longer waits for an answer.
  if (signal?.aborted) return;
  if (r.exitCode !== 0) {
    throw new Error(`sandbox ${id} no longer exists`);
  }
  const status = r.stdout.trim();
  if (status !== 'running') {
    throw new Error(`sandbox ${id} is ${status}, not running`);
  }
}

function isNoSuchContainer(stderr: string): boolean {
  return /no such (?:container|object)/i.test(stderr);
}

/**
 * Docker's refusal when every address pool is in use, so no network can be created until one is removed: the daemon's
 * wording in recent releases, then in older ones.
 */
const ADDRESS_POOLS_EXHAUSTED =
  /all predefined address pools have been fully subnetted|could not find an available, non-overlapping IPv4 address pool/i;
/** Removing networks one by one, since a prune would remove other unused networks the user may want. */
export class DockerAddressPoolError extends Error {
  static readonly remedy =
    'List Docker networks with docker network ls, remove ones you no longer use with docker network rm <name>, then retry.';
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? '';
}

/**
 * Most bytes one `docker` call may print on each of stdout and stderr; past it the client
 * is killed and the call throws. The largest reads a run makes are `collectArtifacts` in
 * agent-picks run-one.ts: diff.patch is cut to 400 KB by RUN_AGENT_SH and source-files.json
 * to SOURCE_ARTIFACT_BYTES, but transcript.jsonl, requests.jsonl, mitm.log and agent.err
 * have no bound at source. The largest bound a reader applies to them is trace.ts's
 * MAX_TRACE_BYTES (16 MiB of transcript kept), so the cap is four times that.
 */
export const DOCKER_OUTPUT_CAP_BYTES = 64 * 1024 * 1024;

/**
 * Runs `docker` with an argument array. A missing executable refuses the run with
 * `DockerRequiredError`; a client still running at `timeoutMs`, or when `signal` aborts, is killed with its process
 * group and reports -1 (a `docker build` killed so stops building); one printing past `DOCKER_OUTPUT_CAP_BYTES` on a
 * stream is killed the same way and the call throws.
 * The client runs in a process group of its own, so a Ctrl-C at the terminal reaches only the
 * runner: a `docker run` it would cut off mid-request finishes and returns the container's id,
 * and the runner removes the container itself.
 */
export function docker(
  args: string[],
  options: {
    input?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<DockerResult> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess('docker', args, {
      env: options.env ? { ...process.env, ...options.env } : process.env,
      detached: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const bytes = { stdout: 0, stderr: 0 };
    let overflowed: 'stdout' | 'stderr' | null = null;
    // The client's whole process group: `docker build` hands off to Buildx, which shares the client's output.
    const kill = () => {
      try {
        if (child.pid === undefined) child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group already exited.
      }
    };
    const capture =
      (stream: 'stdout' | 'stderr', chunks: Buffer[]) => (chunk: Buffer) => {
        if (overflowed) return;
        bytes[stream] += chunk.length;
        if (bytes[stream] > DOCKER_OUTPUT_CAP_BYTES) {
          overflowed = stream;
          chunks.length = 0;
          kill();
          return;
        }
        chunks.push(chunk);
      };
    let stopped = false;
    const stop = () => {
      stopped = true;
      kill();
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(stop, options.timeoutMs);
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', capture('stdout', stdout));
    child.stderr.on('data', capture('stderr', stderr));
    let settled = false;
    child.on('error', (error: NodeJS.ErrnoException) => {
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
      reject(
        error.code === 'ENOENT'
          ? new DockerRequiredError(
              'agentpicks requires Docker, and no docker command is on PATH. Install Docker and try again.',
            )
          : error,
      );
    });
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
      if (overflowed) {
        reject(
          new Error(
            `docker ${args[0]} printed more than ${DOCKER_OUTPUT_CAP_BYTES / 1024 / 1024} MiB on ${overflowed}, the cap per stream, so it was stopped`,
          ),
        );
        return;
      }
      resolve({
        exitCode: stopped ? -1 : (code ?? -1),
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    };
    // Once the client is killed, output a process outside its group still holds open keeps nothing waiting.
    child.on('exit', (code) => {
      if (!stopped && !overflowed) return;
      child.stdout.destroy();
      child.stderr.destroy();
      settle(code);
    });
    child.on('close', settle);
    // A client that exits before reading its input closes the pipe; the exit code reports it.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
  });
}
