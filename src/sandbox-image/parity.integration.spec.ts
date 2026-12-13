/**
 * ABOUTME: The parity test for the staged sandbox image: builds it and the single-step image it replaced, both from
 * this version's context files for the host's platform, and checks the two hold the same files (type, mode, owner,
 * size, link target and sha256) with the same image config, and that setup resolves the same dependency report
 * (deps.txt, whose sha256 is a run's dependency digest) on both for every stack. Leaves both images,
 * `agentpicks-parity:single-step` and `agentpicks-parity:layered`, for the next run's build cache. Skips, printing
 * why, when `docker info` fails. Run it with `pnpm test:integration`; the default `test:run` leaves it out.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sandboxArchitecture } from '../assets/architecture';
import { buildSandboxAssets } from '../assets/sandbox-assets';
import { SANDBOX_ROOT } from '../assets/script';
import { CATEGORY_EARLY_STOP } from '../catalogue/early-stop.generated';
import { activeEnvironments } from '../catalogue/environments';
import { setupCommand } from '../run/sandbox-run';
import { sandboxPlatform } from '../sandbox/platform';
import {
  SINGLE_STEP_SANDBOX_IMAGE_RUN,
  sandboxImageContext,
  writeSandboxImageContext,
} from './context';

const BASE_DOCKERFILE = join(__dirname, '../../docker/Dockerfile');
const TAGS = {
  single: 'agentpicks-parity:single-step',
  layered: 'agentpicks-parity:layered',
} as const;

/**
 * Files whose content differs between any two builds of the same recipe, single-step builds included, so only their
 * type, mode, owner and path are compared: the Java keystore update-ca-trust writes, and the V8 code cache npm leaves
 * under /tmp.
 */
const BUILD_VARIANT = [
  /^\/etc\/pki\/ca-trust\/extracted\/java\/cacerts$/,
  /^\/tmp\/node-compile-cache\//,
];

/**
 * Every file of the container's root filesystem as `type mode owner size path target`, then `path sha256` for each
 * regular file, leaving out /proc, /sys, /dev and the files Docker mounts into each container.
 */
const MANIFEST_SH = String.raw`set -euo pipefail
skip='( -path /proc -o -path /sys -o -path /dev -o -path /etc/hostname -o -path /etc/hosts -o -path /etc/resolv.conf )'
find / -xdev $skip -prune -o \( -type d -printf '%y\t%#m\t%U:%G\t-\t%p\t\n' \) -o \( ! -type d -printf '%y\t%#m\t%U:%G\t%s\t%p\t%l\n' \)
echo '=== sha256'
find / -xdev $skip -prune -o -type f -print0 | xargs -0 sha256sum | awk '{h=$1; $1=""; sub(/^ +/, ""); print $0 "\t" h}'
`;

function docker(args: string[], input?: string, timeoutSec = 600) {
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    timeout: timeoutSec * 1000,
  });
  if (r.status !== 0)
    throw new Error(
      `docker ${args.slice(0, 2).join(' ')} exited ${r.status ?? r.signal}: ${(r.stderr ?? '').trim().split('\n').slice(-5).join('\n')}`,
    );
  return r.stdout;
}

function dockerUnavailable(): string | null {
  const r = spawnSync('docker', ['info'], { encoding: 'utf8' });
  if (r.error) return r.error.message;
  if (r.status !== 0)
    return r.stderr.trim().split('\n')[0] ?? `exit ${r.status}`;
  return null;
}

/**
 * Each path's record, with the size and hash of a build-variant file left out. Throws unless the listing names the
 * image's Node binary and holds a hash for every regular file and a file for every hash, so a listing cut short never
 * reads as equal.
 */
function manifest(tag: string): Map<string, string> {
  const text = docker(
    [
      'run',
      '--rm',
      '--interactive',
      '--network',
      'none',
      '--entrypoint',
      'bash',
      tag,
    ],
    MANIFEST_SH,
  );
  const [entries = '', hashes = '', ...rest] = text.split('=== sha256\n');
  const records = new Map<string, string>();
  const unhashed = new Set<string>();
  const variant = (path: string) => BUILD_VARIANT.some((re) => re.test(path));
  for (const line of entries.split('\n').filter(Boolean)) {
    const [type, mode, owner, size, path = '', target] = line.split('\t');
    records.set(
      path,
      [type, mode, owner, variant(path) ? '' : size, target].join(' '),
    );
    if (type === 'f') unhashed.add(path);
  }
  for (const line of hashes.split('\n').filter(Boolean)) {
    const at = line.lastIndexOf('\t');
    const path = line.slice(0, at);
    if (!unhashed.delete(path))
      throw new Error(`${tag} lists a hash for ${path} but no such file`);
    if (!variant(path))
      records.set(path, `${records.get(path)} ${line.slice(at + 1)}`);
  }
  if (
    rest.length > 0 ||
    unhashed.size > 0 ||
    !records.has(`${SANDBOX_ROOT}/node/bin/node`)
  )
    throw new Error(`${tag}'s file listing is incomplete`);
  return records;
}

/** The paths whose record differs between `a` and `b`, or that only one holds. */
function differences(a: Map<string, string>, b: Map<string, string>) {
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((path) => a.get(path) !== b.get(path))
    .sort()
    .map((path) => `${path}: ${a.get(path)} | ${b.get(path)}`);
}

/**
 * The deps.txt setup writes for `slug` in a container from `tag`, set up as a self-run sets up its agent image's
 * container: the self-run assets, then setup.sh with the agent already installed.
 */
function dependencyReport(
  tag: string,
  environment: ReturnType<typeof activeEnvironments>[number],
  architecture: ReturnType<typeof sandboxArchitecture>,
): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentpicks-parity-assets-'));
  const id = docker([
    'run',
    '--detach',
    '--rm',
    '--entrypoint',
    'sleep',
    tag,
    '3600',
  ]).trim();
  try {
    for (const asset of buildSandboxAssets(
      environment,
      { earlyStop: CATEGORY_EARLY_STOP['error-tracking']! },
      'claude_code',
      { architecture, selfRun: true, agentInstalled: true },
    )) {
      mkdirSync(dirname(join(dir, asset.path)), { recursive: true });
      writeFileSync(join(dir, asset.path), asset.content);
    }
    docker(['exec', id, 'mkdir', '-p', `${SANDBOX_ROOT}/out`]);
    docker(['cp', `${dir}/.`, `${id}:/`]);
    docker(
      ['exec', id, 'bash', '-lc', setupCommand({ environment })],
      undefined,
      900,
    );
    return docker(['exec', id, 'cat', `${SANDBOX_ROOT}/out/deps.txt`]);
  } finally {
    spawnSync('docker', ['rm', '--force', id]);
    rmSync(dir, { recursive: true, force: true });
  }
}

const unavailable = dockerUnavailable();
if (unavailable)
  console.warn(`Skipping the sandbox image parity test: ${unavailable}`);

describe.skipIf(unavailable !== null)('the staged sandbox image', () => {
  const platform = sandboxPlatform(
    unavailable
      ? 'x86_64'
      : docker(['info', '--format', '{{.Architecture}}']).trim(),
  );
  const architecture = sandboxArchitecture(platform);
  let work = '';

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'agentpicks-parity-'));
    const base = readFileSync(BASE_DOCKERFILE, 'utf8');
    const context = sandboxImageContext(base, architecture);
    writeSandboxImageContext(join(work, 'layered'), context);
    // The single-step build: the same base and files, under the one install step that ran the whole script.
    writeSandboxImageContext(join(work, 'single'), {
      ...context,
      files: [
        {
          path: 'Dockerfile',
          content: `${base.trimEnd()}\n\nCOPY root/ /\nRUN ["bash", "-lc", "${SINGLE_STEP_SANDBOX_IMAGE_RUN}"]\n`,
        },
        ...context.files.filter((f) => f.path.startsWith('root/')),
      ],
    });
    for (const kind of ['single', 'layered'] as const)
      docker(
        [
          'build',
          '--platform',
          platform,
          '--tag',
          TAGS[kind],
          join(work, kind),
        ],
        undefined,
        1800,
      );
  }, 3_600_000);

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it('holds the same files as the single-step image, with the same config', () => {
    expect(differences(manifest(TAGS.single), manifest(TAGS.layered))).toEqual(
      [],
    );
    const config = (tag: string) =>
      docker(['image', 'inspect', '--format', '{{json .Config}}', tag]);
    expect(config(TAGS.layered)).toBe(config(TAGS.single));
  }, 600_000);

  it.each(activeEnvironments().map((e) => [e.slug, e] as const))(
    '%s: setup resolves the same dependency report on both images',
    (_slug, environment) => {
      const [single, layered] = [TAGS.single, TAGS.layered].map((tag) =>
        dependencyReport(tag, environment, architecture),
      );
      // The same report, so the same dependency digest (its sha256).
      expect(layered).toBe(single);
    },
    1_800_000,
  );
});
