/**
 * ABOUTME: The host-side filter of the agent's tree against ustar, PAX, and GNU tar archives:
 * ignored files and hashed files pass, dependency/build/cache dirs are excluded, Python packages
 * and oversized direct_url.json are tracked, and truncated/corrupt streams fail. A stream the agent's own sandbox
 * wrote passes under the filter's own headers, and fails on anything that could write outside the tree or past a cap.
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
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { afterAll, describe, expect, it } from 'vitest';

import { reinstallPlan } from './dependency-sources';
import { DIRECT_URL_CAP, TreeFilter, type UntrustedTree } from './tree-filter';

const parent = mkdtempSync(join(tmpdir(), 'tree-filter-'));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

const LONG = `${'d'.repeat(120)}/${'e'.repeat(120)}`;
const SITE = '.venv/lib/python3.12/site-packages';
const PASSED: Record<string, string> = {
  'app.js': 'console.log(1)\n',
  '.env.local': 'SECRET=1\n',
  'vendor/assets/app.css': 'css\n',
  '.yarn/releases/yarn-4.9.2.cjs': 'yarn\n',
  'dist/hashed.json': '{}\n',
};
const LEFT_OUT: Record<string, string> = {
  'node_modules/x/index.js': 'x\n',
  'lib/node_modules/y/y.js': 'y\n',
  'dist/out.js': 'built\n',
  'vendor/cache/pay-1.0.0.gem': 'gem\n',
  '.yarn/cache/semver-npm-7.7.2-aca305edfb.zip': 'zip\n',
  '.yarn/unplugged/esbuild-npm-0.25.5-1/node_modules/esbuild/bin': 'bin\n',
  '.yarn/install-state.gz': 'state\n',
  'src/__pycache__/m.pyc': 'pyc\n',
  [`${SITE}/fastapi-0.143.0.dist-info/METADATA`]: 'Name: fastapi\n',
  [`${SITE}/pay-1.0.0.dist-info/direct_url.json`]:
    '{"url": "https://example.com/pay.whl",\n "archive_info": {}}\n',
};
const LONG_NAMES = { [`${LONG}/kept.txt`]: 'long\n', 'é.txt': 'accent\n' };
const LONG_LEFT_OUT = { [`${LONG}/node_modules/z.js`]: 'z\n' };

function archive(format: string, tree: Record<string, string>): Buffer {
  const dir = mkdtempSync(join(parent, 'in-'));
  for (const [p, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, 'app', p)), { recursive: true });
    writeFileSync(join(dir, 'app', p), text);
  }
  const r = spawnSync(
    'tar',
    ['-C', dir, `--format=${format}`, '-cf', '-', 'app'],
    {
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (r.status !== 0) throw new Error(r.stderr.toString());
  return r.stdout;
}

async function filtered(
  input: Buffer,
  keep: string[] = [],
  untrusted: UntrustedTree | null = null,
) {
  const filter = new TreeFilter('app', keep, untrusted);
  const out: Buffer[] = [];
  const chunks = Array.from({ length: Math.ceil(input.length / 700) }, (_, i) =>
    input.subarray(i * 700, (i + 1) * 700),
  );
  filter.on('data', (chunk: Buffer) => out.push(chunk));
  await pipeline(Readable.from(chunks), filter);
  return { tar: Buffer.concat(out), filter };
}

function files(tar: Buffer): Record<string, string> {
  const dir = mkdtempSync(join(parent, 'out-'));
  const r = spawnSync('tar', ['-C', dir, '-xf', '-'], { input: tar });
  if (r.status !== 0) throw new Error(r.stderr.toString());
  const found = spawnSync('find', ['app', '-type', 'f'], {
    cwd: dir,
    encoding: 'utf8',
  });
  return Object.fromEntries(
    found.stdout
      .split('\n')
      .filter(Boolean)
      .map((p) => [p.slice('app/'.length), readFileSync(join(dir, p), 'utf8')]),
  );
}

describe('TreeFilter', () => {
  it.each([
    ['ustar', {}, {}],
    ['pax', LONG_NAMES, LONG_LEFT_OUT],
    ['gnu', LONG_NAMES, LONG_LEFT_OUT],
  ])(
    'filters %s archive and lists .venv packages',
    async (format, long, longOut) => {
      const { tar, filter } = await filtered(
        archive(format, { ...PASSED, ...LEFT_OUT, ...long, ...longOut }),
        ['dist/hashed.json'],
      );
      expect(files(tar)).toEqual({ ...PASSED, ...long });
      expect(filter.pythonPackages()?.split('\n').sort()).toEqual([
        'fastapi-0.143.0.dist-info\t',
        'pay-1.0.0.dist-info\t{"url": "https://example.com/pay.whl", "archive_info": {}}',
      ]);
    },
  );

  it('handles oversized direct_url.json, missing .venv, and truncated/corrupt streams', async () => {
    const big = `{"url": "https://example.com/big.whl"}${' '.repeat(DIRECT_URL_CAP)}`;
    const pythonPackages = (
      await filtered(
        archive('pax', {
          [`${SITE}/big-1.0.0.dist-info/direct_url.json`]: big,
        }),
      )
    ).filter.pythonPackages();
    expect(pythonPackages).toBe('big-1.0.0.dist-info\t?');
    expect(
      reinstallPlan({
        packageJson: null,
        npmLock: null,
        npmrc: null,
        pnpmLock: null,
        pnpmWorkspace: null,
        yarnLock: null,
        yarnrc: null,
        yarnrcYml: null,
        bunLock: null,
        gemfile: false,
        gemfileLock: null,
        bundleConfig: null,
        uvLock: null,
        requirements: null,
        pythonPackages,
        linked: [],
      }),
    ).toEqual({ refused: "big's direct_url.json can't be read." });

    expect(
      (
        await filtered(archive('pax', { 'main.py': 'x = 1\n' }))
      ).filter.pythonPackages(),
    ).toBeNull();

    const good = archive('pax', PASSED);
    const bad = Buffer.from(good);
    bad[10] = bad[10]! ^ 0xff;
    await expect(filtered(good.subarray(0, 1124))).rejects.toThrow();
    await expect(filtered(bad)).rejects.toThrow();
  });
});

/** One hand-made tar entry: a ustar header, as any tar could write it, and its data padded to whole blocks. */
function entry(
  name: string,
  type: string,
  {
    data = '',
    link = '',
    mode = 0o644,
    size,
  }: { data?: string; link?: string; mode?: number; size?: number } = {},
): Buffer {
  const header = Buffer.alloc(512);
  const body = Buffer.from(data);
  header.write(name, 0, 100);
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  header.write('0001750\0', 108);
  header.write('0001750\0', 116);
  header.write(`${(size ?? body.length).toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write(type, 156);
  header.write(link, 157, 100);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write('agent', 265);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat(
    [header, body],
    512 + Math.ceil(body.length / 512) * 512,
  );
}

const pax = (records: string) =>
  entry('PaxHeader', 'x', {
    data: records
      .split('\n')
      .filter(Boolean)
      .map((record) => {
        let length = record.length + 2;
        length += String(length).length;
        if (String(length).length + record.length + 2 !== length) length++;
        return `${length} ${record}\n`;
      })
      .join(''),
  });

const tarOf = (...entries: Buffer[]) =>
  Buffer.concat([...entries, Buffer.alloc(1024)]);
const dir = (name: string) => entry(name, '5', { mode: 0o755 });
const LIMITS: UntrustedTree = { bytes: 1000, entries: 10 };

describe('TreeFilter on a stream the agent sandbox wrote', () => {
  it('passes the same files and links under its own headers', async () => {
    const tree = { ...PASSED, ...LEFT_OUT, ...LONG_NAMES, ...LONG_LEFT_OUT };
    const input = archive('pax', tree);
    const trusted = files((await filtered(input, ['dist/hashed.json'])).tar);
    const { tar, filter } = await filtered(input, ['dist/hashed.json'], {
      bytes: 1024 * 1024,
      entries: 1000,
    });
    expect(files(tar)).toEqual(trusted);
    expect(filter.pythonPackages()?.split('\n')).toHaveLength(2);
    const listed = spawnSync('tar', ['-tvf', '-', '--numeric-owner'], {
      input: tar,
      encoding: 'utf8',
    }).stdout;
    expect(listed).not.toContain('1000/1000');
    expect(listed).toContain('0/0');

    const linked = await filtered(
      tarOf(
        dir('app/'),
        entry('app/run.sh', '0', { data: 'echo hi\n', mode: 0o4755 }),
        entry('app/again.sh', '1', { link: 'app/run.sh' }),
        entry('app/latest', '2', { link: '../../etc' }),
      ),
      [],
      LIMITS,
    );
    const out = mkdtempSync(join(parent, 'linked-'));
    expect(
      spawnSync('tar', ['-C', out, '-xf', '-'], { input: linked.tar }).status,
    ).toBe(0);
    expect(readFileSync(join(out, 'app/again.sh'), 'utf8')).toBe('echo hi\n');
    const modes = spawnSync(
      'stat',
      ['-c', '%a %F', join(out, 'app/run.sh'), join(out, 'app/latest')],
      {
        encoding: 'utf8',
      },
    ).stdout;
    expect(modes).toBe('755 regular file\n777 symbolic link\n');
  });

  it.each([
    [
      'a global header',
      'a global header',
      [entry('pax_global_header', 'g', { data: '20 comment=agent\n' })],
    ],
    ['a device node', 'an entry type', [entry('app/null', '3')]],
    ['a FIFO', 'an entry type', [entry('app/pipe', '6')]],
    [
      'a sparse file',
      'a PAX record',
      [pax('GNU.sparse.map=0,10\n'), entry('app/big', '0', { data: 'x' })],
    ],
    [
      'a file under a link',
      'an entry under a file or link',
      [
        entry('app/out', '2', { link: '/etc' }),
        entry('app/out/profile.d/x.sh', '0', { data: 'x' }),
      ],
    ],
    [
      'a directory under a file',
      'an entry under a file or link',
      [entry('app/a', '0', { data: 'x' }), dir('app/a/b/')],
    ],
    [
      'an entry named twice',
      'an entry twice',
      [entry('app/a', '0', { data: 'x' }), entry('app/a', '0', { data: 'y' })],
    ],
    [
      'a link over a directory',
      'a file or link over a directory',
      [
        entry('app/d/x', '0', { data: 'x' }),
        entry('app/d', '2', { link: '/etc' }),
      ],
    ],
    [
      'a hard link to no file before it',
      'a hard link to no file before it',
      [
        entry('app/a', '1', { link: 'app/b' }),
        entry('app/b', '0', { data: 'x' }),
      ],
    ],
    [
      'a hard link outside the tree',
      'an entry outside the tree',
      [entry('app/shadow', '1', { link: 'etc/shadow' })],
    ],
    [
      'a parent path',
      'an entry outside the tree',
      [entry('app/../etc/ld.so.preload', '0', { data: 'x' })],
    ],
    [
      'data on a link',
      'data on an entry that holds none',
      [entry('app/l', '2', { link: 'x', size: 512 }), Buffer.alloc(512)],
    ],
    [
      'a link under a dot',
      'a path',
      [
        dir('app/d/'),
        entry('app/d/./x', '2', { link: '/etc' }),
        entry('app/d/x/f', '0', { data: 'x' }),
      ],
    ],
    [
      'a second spelling',
      'a path',
      [
        entry('app/a', '0', { data: 'x' }),
        entry('app/./a', '0', { data: 'y' }),
      ],
    ],
    [
      'too many entries',
      'too many entries',
      Array.from({ length: 11 }, (_, i) => entry(`app/f${i}`, '0')),
    ],
    [
      'too many bytes',
      'too many bytes',
      [entry('app/big', '0', { data: 'x'.repeat(1001) })],
    ],
  ])('fails %s', async (_, reason, entries) => {
    await expect(
      filtered(tarOf(dir('app/'), ...entries), [], LIMITS),
    ).rejects.toThrow(reason);
  });

  it('fails a tree whose root is not a directory', async () => {
    await expect(
      filtered(tarOf(entry('app', '2', { link: '/' })), [], LIMITS),
    ).rejects.toThrow('a path');
  });

  it('leaves out at the source only what no kept path is under', () => {
    const excludes = new TreeFilter(
      'app',
      ['dist/hashed.json', 'pkg/node_modules/x/check.js'],
      LIMITS,
    ).sourceExcludes();
    expect(excludes.atRoot).not.toContain('dist');
    expect(excludes.atRoot).toContain('.git');
    expect(excludes.anywhere).not.toContain('node_modules');
    expect(excludes.anywhere).toContain('.venv');
  });
});
