/** ABOUTME: The comparison refuses incompatible pins and archives, and reports only verified, matched checks. */
import { copyFileSync, readFileSync } from 'node:fs';

import { beforeEach, expect, it, vi } from 'vitest';

import * as checks from '../run/sdk-check';
import { digest, sdkRelease, SdkInputError } from '../run/sdk-package';
import {
  DockerAddressPoolError,
  DockerDiskSpaceError,
  DockerRequiredError,
} from '../sandbox/docker';
import { UnsupportedArchitectureError } from '../sandbox/platform';
import { main } from './main';
import {
  createCliContext,
  fakeSandboxProvider,
} from './test-utils/cli-harness';
import { args, check, sdkFixture } from './test-utils/sdk-fixture';

const tmp = sdkFixture();
const candidate = ['--candidate', 'snapshot/sdk.tgz'];
beforeEach(() => {
  tmp.pack('base');
  tmp.write('check.mjs', check);
  return () => vi.restoreAllMocks();
});

async function compare(...other: string[]) {
  const sandbox = fakeSandboxProvider();
  const ctx = createCliContext({ cwd: tmp.dir(), provider: sandbox.provider });
  const code = await main([...args, ...other], ctx);
  return { code, ...JSON.parse(ctx.lines[0]!), destroyed: sandbox.destroyed() };
}

it('never silently drops an explicitly requested candidate in CI', async () => {
  const ctx = createCliContext({ cwd: tmp.dir() });
  expect(await main([...args, '--release', 'next', '--candidate='], ctx)).toBe(
    1,
  );
});

it.each([
  ['version', DockerRequiredError, 'daemon'],
  ['platform', UnsupportedArchitectureError, 'arm64'],
  ['create', DockerDiskSpaceError, 'disk'],
  ['create', DockerAddressPoolError, 'network'],
] as const)(
  'explains %s failures from %s without printing Docker output',
  async (step, Failure, topic) => {
    tmp.pack('snapshot');
    const { provider } = fakeSandboxProvider();
    const ctx = createCliContext({ cwd: tmp.dir(), provider });
    const fail = async () => {
      throw new Failure('raw host output');
    };
    if (step === 'create') provider.create = fail;
    else ctx.docker![step] = fail;
    expect(await main([...args, ...candidate], ctx)).toBe(2);
    const report = JSON.parse(ctx.lines[0]!);
    expect(report).toMatchObject({
      passed: null,
      unmeasured: expect.stringContaining(topic),
    });
    expect(ctx.errors.join()).toContain(topic);
    expect([...ctx.lines, ...ctx.errors].join()).not.toContain(
      'raw host output',
    );
  },
);

it.each([
  ['another name', { name: 'other' }, {}],
  ['another version', { version: '2.0.0' }, {}],
  ['install code', { scripts: { postinstall: 'exit 0' } }, {}],
  ['an added dependency', { dependencies: { other: '1.0.0' } }, {}],
  ['a changed bin', { bin: 'dist/index.js' }, {}],
  ['a vendored module', {}, { 'nested/node_modules/a/package.json': '{}' }],
  ['a native build', {}, { 'lib/binding.gyp': '{}' }],
  ['an added executable', {}, { 'bin/new': '#!/bin/sh' }],
] as const)(
  'rejects a candidate with %s before any comparison',
  async (_, manifest, files) => {
    tmp.pack('snapshot', '1.0.0', manifest, files);
    expect(await compare(...candidate)).toMatchObject({
      code: 2,
      passed: null,
      unmeasured: expect.any(String),
      rows: [],
      destroyed: 0,
    });
  },
);

it('requires release bytes to match the lock even when the name and version match', async () => {
  tmp.pack('next', '2.0.0');
  tmp.pack(
    'substitute',
    '2.0.0',
    {},
    { 'dist/index.js': 'exports.twice = () => 6' },
  );
  copyFileSync(tmp.path('substitute/sdk.tgz'), tmp.path('next/sdk.tgz'));
  expect(await compare('--release', 'next')).toMatchObject({
    code: 2,
    passed: null,
    unmeasured: expect.any(String),
    rows: [],
  });
});

it('compares a local package with edited documentation examples without printing file contents', async () => {
  const example = 'ghp_' + 'a'.repeat(36);
  const docs = { 'docs/example.md': example };
  tmp.pack('base', '1.0.0', {}, docs);
  tmp.pack('next', '2.0.0', {}, docs);
  tmp.pack(
    'snapshot',
    '1.0.0',
    {},
    { 'docs/example.md': example + '\nchanged' },
  );
  vi.spyOn(checks, 'checkSdk').mockResolvedValue({
    image: 'same',
    passed: true,
  });
  const report = await compare('--release', 'next', ...candidate);
  expect(report).toMatchObject({ code: 0, passed: true });
  expect(JSON.stringify(report)).not.toContain(example);
});

it('requires a real registry pin for an alias and the parent of nested bundled files', async () => {
  const file = 'base/package-lock.json';
  const lock = JSON.parse(readFileSync(tmp.path(file), 'utf8'));
  const direct = 'node_modules/@example/sdk';
  const parent = 'node_modules/alias';
  const nested = parent + '/node_modules/inner';
  const alias = {
    version: '1.0.0',
    name: '@scope/library',
    integrity: lock.packages[direct].integrity,
    resolved: 'https://registry.npmjs.org/@scope/library/-/library-1.0.0.tgz',
  };
  const bundled = { version: '2.0.0', inBundle: true };
  async function read(extra: Record<string, unknown>) {
    tmp.write(
      file,
      JSON.stringify({ ...lock, packages: { ...lock.packages, ...extra } }),
    );
    return sdkRelease(tmp.path('base'), '@example/sdk');
  }
  await expect(
    read({ [nested]: bundled, [parent]: alias }),
  ).resolves.toBeDefined();
  for (const invalid of [
    { [direct]: alias },
    { [parent]: { ...alias, resolved: lock.packages[direct].resolved } },
    { [parent]: { ...alias, integrity: undefined }, [nested]: bundled },
    { [parent]: bundled },
    { [nested]: bundled },
    { [direct + '/node_modules/inner']: bundled },
    { [parent]: alias, [nested]: { ...bundled, resolved: alias.resolved } },
  ])
    await expect(read(invalid)).rejects.toBeInstanceOf(SdkInputError);
});

it('rejects a range in the lock root even when the resolved version is exact', async () => {
  const integrity = tmp.pack('next', '2.0.0');
  tmp.write(
    'next/package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { '@example/sdk': '^2.0.0' } },
        'node_modules/@example/sdk': {
          version: '2.0.0',
          integrity,
          resolved: 'https://registry.npmjs.org/@example/sdk/-/sdk-2.0.0.tgz',
        },
      },
    }),
  );
  expect(await compare('--release', 'next')).toMatchObject({
    code: 2,
    passed: null,
    unmeasured: expect.any(String),
    rows: [],
  });
});

it('keeps the same task and frozen candidate bytes across both runs', async () => {
  const integrity = tmp.pack(
    'snapshot',
    '1.0.0',
    {},
    { 'dist/index.js': 'exports.twice = n => n+n' },
  );
  vi.spyOn(checks, 'checkSdk').mockImplementation(async (_box, sdk, task) => {
    tmp.write('check.mjs', 'export default () => true');
    tmp.write('snapshot/sdk.tgz', 'replacement');
    return {
      image: 'same',
      passed: task === check && sdk.manifest.name === '@example/sdk',
    };
  });
  expect(await compare(...candidate)).toMatchObject({
    code: 0,
    passed: true,
    checkSha256: digest(check),
    rows: [
      { arm: 'baseline', passed: true },
      { arm: 'candidate', passed: true, integrity },
    ],
    destroyed: 2,
  });
});

it.each(['image mismatch', 'check failure'])(
  'retains partial evidence as unmeasured on %s',
  async (reason) => {
    tmp.pack('next', '2.0.0');
    const run = vi
      .spyOn(checks, 'checkSdk')
      .mockResolvedValueOnce({ image: 'first', passed: true });
    if (reason === 'image mismatch')
      run.mockResolvedValueOnce({ image: 'second', passed: true });
    else run.mockRejectedValueOnce(new Error('raw output'));
    const report = await compare('--release', 'next');
    expect(report).toMatchObject({
      code: 2,
      passed: null,
      unmeasured: expect.any(String),
      rows: [{ arm: 'baseline', passed: true }],
      destroyed: 2,
    });
    expect(report.unmeasured).not.toContain('raw output');
  },
);
