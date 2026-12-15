/**
 * ABOUTME: A machine for CLI tests: the files, commands on PATH (with their `--version` output),
 * environment and platform a test gives it, at a fixed clock, with the package's sandbox Dockerfile at
 * `/pkg/docker`; and a Docker whose image builds land the sandbox image and each agent's image in it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { HostIo } from './host';

export const FAKE_HOME = '/home/dev';
export const FAKE_NOW = Date.parse('2026-11-11T12:00:00Z');

/** Where a test's CLI context finds the package's `docker` directory, and the Dockerfile the package ships. */
export const FAKE_DOCKER_DIR = '/pkg/docker';
export const SHIPPED_DOCKERFILE = readFileSync(
  join(__dirname, '../../docker/Dockerfile'),
  'utf8',
);

export function fakeHost({
  files = {},
  commands = {},
  env = {},
  platform = 'linux',
  fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'registry.npmjs.org')
      return Response.json({ version: url.pathname.split('/').at(-1) });
    return globalThis.fetch(input, init);
  },
}: {
  files?: Record<string, string>;
  /** Command name to its `--version` output. */
  commands?: Record<string, string>;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  fetch?: typeof globalThis.fetch;
} = {}): HostIo {
  return {
    env,
    fetch,
    home: FAKE_HOME,
    platform,
    arch: 'x64',
    which: (command) =>
      Object.hasOwn(commands, command) ? `/usr/local/bin/${command}` : null,
    version: (path) => commands[path.split('/').at(-1)!] ?? null,
    readFile: (path) =>
      ({ [`${FAKE_DOCKER_DIR}/Dockerfile`]: SHIPPED_DOCKERFILE, ...files })[
        path
      ] ?? null,
    now: () => FAKE_NOW,
  };
}

/**
 * `docker` and `docker build` for CLI tests: every command succeeds, `image inspect` finds an image
 * (`sha256:image`) for `platform`, with the labels its build gave it, once a build has tagged it (the sandbox image's
 * through `build`, an agent's through `docker build`), as it does on a machine whose builds load into its own Docker,
 * and a container's `df` finds 50 GB free. `record` sees each command.
 */
export function fakeImageDocker(
  platform: string,
  record: (args: string[]) => void = () => {},
) {
  const tags = new Map<string, Record<string, string>>();
  const land = (args: string[]) =>
    tags.set(
      args[args.indexOf('--tag') + 1] ?? '',
      Object.fromEntries(
        args
          .filter((_, i) => args[i - 1] === '--label')
          .map((label) => [
            label.slice(0, label.indexOf('=')),
            label.slice(label.indexOf('=') + 1),
          ]),
      ),
    );
  return {
    run: async (args: string[]) => {
      record(args);
      if (args[0] === 'build') land(args);
      const labels =
        args[0] === 'image' && args[1] === 'inspect'
          ? tags.get(args.at(-1) ?? '')
          : undefined;
      return {
        exitCode: 0,
        stdout:
          args[0] === 'run'
            ? '50000000000\n'
            : labels && args[3] === '{{.Os}}/{{.Architecture}}'
              ? `${platform}\n`
              : labels && args[3]?.startsWith('{{.Os}}/{{.Architecture}} ')
                ? `${platform} 1000 [] [] ${JSON.stringify(labels)}\n`
                : 'sha256:image\n',
        stderr: '',
      };
    },
    build: async (args: string[]) => (land(args), { exitCode: 0, output: '' }),
  };
}
