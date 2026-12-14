/** ABOUTME: Exercise the CLI on controlled tarballs inside cached Docker sandboxes without any agent or registry. */
import { execFileSync, type SpawnOptions, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { expect, it, vi } from 'vitest';

import { docker, DockerSandboxProvider } from '../sandbox/docker';
import { RUNNER } from './help';
import { sandboxImageTag } from './image';
import { main } from './main';
import * as images from './sandbox-image';
import { createCliContext } from './test-utils/cli-harness';
import { args, check, sdkFixture } from './test-utils/sdk-fixture';

const tmp = sdkFixture();
const image =
  process.env.AGENTPICKS_TEST_IMAGE || sandboxImageTag(RUNNER.version);
const available =
  spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' })
    .status === 0;
if (!available)
  process.stderr.write(
    'Skipping compare-sdk. No cached Docker image ' + image + '\n',
  );
const labels = { 'dev.devtune.agentpicks.integration': randomUUID() };

// Restrict expiry sweeps to the containers and networks this test started.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn(file: string, argv: string[], options: SpawnOptions) {
      const inventory =
        argv[0] === 'ps' || (argv[0] === 'network' && argv[1] === 'ls');
      return actual.spawn(
        file,
        file === 'docker' && inventory
          ? [
              ...argv,
              '--filter',
              'label=' + Object.entries(labels)[0]!.join('='),
            ]
          : argv,
        options,
      );
    },
  };
});

it.skipIf(!available)(
  'imports the exact installed SDK and distinguishes a broken candidate from an incomplete check',
  async () => {
    vi.spyOn(images, 'ensureSandboxImage').mockResolvedValue({
      tag: image,
      source: 'present',
      removed: [],
    });
    const provider = new DockerSandboxProvider({ image, labels });
    const ctx = createCliContext({
      cwd: tmp.dir(),
      docker: {
        provider: () => provider,
        platform: () => provider.platform(),
        version: () => provider.dockerVersion(),
      },
    });
    const manifest = { scripts: { prepare: 'exit 1' } };
    const baseline = tmp.pack('base', '1.0.0', manifest);
    const release = tmp.pack('next', '2.0.0', manifest);
    tmp.pack('snapshot', '1.0.0', manifest, {
      'dist/index.js': 'exports.twice = n => n * 3',
    });
    const packed = execFileSync(
      'npm',
      ['pack', '--offline', '--ignore-scripts', '--silent'],
      {
        cwd: tmp.path('snapshot/package'),
        encoding: 'utf8',
      },
    ).trim();
    const candidatePath = tmp.path('snapshot/package', packed);
    const candidate =
      'sha512-' +
      createHash('sha512').update(readFileSync(candidatePath)).digest('base64');
    // Both true and false must settle even with a live handle in the SDK process.
    tmp.write('check.mjs', 'setInterval(() => {}, 10000);\n' + check);
    const command = [
      ...args,
      '--release',
      'next',
      '--candidate',
      candidatePath,
    ];
    expect(await main(command, ctx), ctx.lines.join() + ctx.errors.join()).toBe(
      1,
    );
    expect(JSON.parse(ctx.lines[0]!)).toMatchObject({
      passed: false,
      rows: [
        { arm: 'baseline', integrity: baseline, passed: true },
        { arm: 'release', integrity: release, passed: true },
        { arm: 'candidate', integrity: candidate, passed: false },
      ],
    });
    tmp.write(
      'check.mjs',
      'export default () => {setInterval(() => {}, 10000); console.log("true")}',
    );
    expect(await main(command, ctx)).toBe(2);
    expect(JSON.parse(ctx.lines[1]!)).toMatchObject({
      passed: null,
      unmeasured: expect.any(String),
      rows: [],
    });
    // Simulate an installed package with the right manifest and lock, but different code.
    tmp.write('check.mjs', check);
    ctx.docker!.run = async (argv, options) => {
      const result = await docker(argv, options);
      if (argv[0] === 'network' && argv[1] === 'disconnect') {
        const change = await docker([
          'exec',
          argv[3]!,
          'touch',
          '/work/app/node_modules/@example/sdk/extra.js',
        ]);
        expect(change.exitCode).toBe(0);
      }
      return result;
    };
    expect(await main(command, ctx)).toBe(2);
    expect(JSON.parse(ctx.lines[2]!)).toMatchObject({
      passed: null,
      unmeasured: expect.stringContaining('Installed SDK'),
      rows: [],
    });
  },
);
