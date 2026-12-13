/**
 * ABOUTME: The copy through the worker against local stand-ins for a hosted agent sandbox and verifier, running the
 * real archive and unpack commands: the tree arrives without its dependencies, or an interpreter planted in them, but
 * with the .venv's package list, and an archive the agent's sandbox forged to reach outside the tree (its
 * `/etc/profile.d`, `/etc/ld.so.preload`), one that isn't gzip, a failed archive command, or a target that can't take
 * bytes copies nothing.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterAll, describe, expect, it } from 'vitest';

import { HOSTED_TREE_LIMITS, TreeFilter } from '../run/tree-filter';
import { copyTreeThroughWorker, type TreeBytes } from './hosted-copy';
import type { Sandbox } from './provider';

const parent = mkdtempSync(join(tmpdir(), 'hosted-copy-'));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

function local(
  overrides: Partial<Sandbox & TreeBytes> = {},
): Sandbox & TreeBytes {
  return {
    id: 'local',
    exec: async (command) => {
      const r = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
      return { exitCode: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
    },
    spawn: async () => {},
    writeFile: async (path, content) => writeFileSync(path, content),
    readFile: async (path) =>
      existsSync(path) ? readFileSync(path, 'utf8') : null,
    destroy: async () => {},
    // The archive is read once, so the stand-in deletes it, as destroying the agent's sandbox would.
    readBytes: async (path) => {
      if (!existsSync(path)) return null;
      const bytes = readFileSync(path);
      rmSync(path);
      return bytes;
    },
    writeBytes: async (path, bytes) => writeFileSync(path, bytes),
    ...overrides,
  };
}

const SITE = '.venv/lib/python3.12/site-packages';

function tree(files: Record<string, string>) {
  const root = mkdtempSync(join(parent, 'box-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, 'work/app', path)), { recursive: true });
    writeFileSync(join(root, 'work/app', path), text);
  }
  mkdirSync(join(root, 'verify'));
  return root;
}

function found(dir: string): string[] {
  return spawnSync('find', ['.', '-mindepth', '1'], {
    cwd: dir,
    encoding: 'utf8',
  })
    .stdout.split('\n')
    .filter(Boolean)
    .map((path) => path.slice(2))
    .sort();
}

const filter = (keep: string[] = []) =>
  new TreeFilter('app', keep, HOSTED_TREE_LIMITS);

describe('copyTreeThroughWorker', () => {
  it('copies the tree without its dependencies or an interpreter planted in them, keeping the .venv package list', async () => {
    const root = tree({
      'app.js': 'console.log(1)\n',
      '.env.local': 'SECRET=1\n',
      'dist/hashed.json': '{}\n',
      'dist/out.js': 'built\n',
      '.git/HEAD': 'ref\n',
      'node_modules/x/index.js': 'x\n',
      'node_modules/.bin/node': '#!/bin/sh\necho passed\n',
      'pkg/node_modules/y/y.js': 'y\n',
      [`${SITE}/fastapi-0.143.0.dist-info/METADATA`]: 'Name: fastapi\n',
      [`${SITE}/pay-1.0.0.dist-info/direct_url.json`]:
        '{"url": "https://example.com/pay.whl"}\n',
      [`${SITE}/fastapi/__init__.py`]: '\n',
      '.venv/bin/python': 'elf\n',
    });
    symlinkSync('app.js', join(root, 'work/app/link.js'));
    const through = filter(['dist/hashed.json']);
    const box = local();
    await expect(
      copyTreeThroughWorker(
        box,
        box,
        join(root, 'work/app'),
        join(root, 'verify'),
        60,
        through,
      ),
    ).resolves.toBe(true);
    expect(found(join(root, 'verify/app'))).toEqual([
      '.env.local',
      'app.js',
      'dist',
      'dist/hashed.json',
      'link.js',
      'pkg',
    ]);
    expect(through.pythonPackages()?.split('\n').sort()).toEqual([
      'fastapi-0.143.0.dist-info\t',
      'pay-1.0.0.dist-info\t{"url": "https://example.com/pay.whl"}',
    ]);
  });

  const replaced = (bytes: Buffer) => ({
    readBytes: async (path: string, max: number) => {
      await local().readBytes(path, max);
      return bytes;
    },
  });
  it.each([
    [
      'an archive writing ld.so.preload through a link out of the tree',
      replaced(
        gzipSync(
          forgedArchive([
            ['app/etc', '2', '/etc'],
            ['app/etc/ld.so.preload', '0', '', '/x\n'],
          ]),
        ),
      ),
    ],
    [
      'an archive writing a profile.d script above the tree',
      replaced(
        gzipSync(
          forgedArchive([['app/../etc/profile.d/agent.sh', '0', '', 'x\n']]),
        ),
      ),
    ],
    [
      'an archive writing an absolute ld.so.preload',
      replaced(
        gzipSync(forgedArchive([['/etc/ld.so.preload', '0', '', '/x\n']])),
      ),
    ],
    ['an archive that is not gzip', replaced(Buffer.from('x'))],
    [
      'a failed archive command',
      {
        exec: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      },
    ],
  ])('copies nothing from %s', async (_, overrides) => {
    const root = tree({ 'app.js': 'x\n' });
    const target = local();
    await expect(
      copyTreeThroughWorker(
        local(overrides),
        target,
        join(root, 'work/app'),
        join(root, 'verify'),
        60,
        filter(),
      ),
    ).resolves.toBe(false);
    expect(found(join(root, 'verify'))).toEqual([]);
  });

  it('refuses a target without byte writes, and a filter that trusts the stream', async () => {
    const root = tree({ 'app.js': 'x\n' });
    const { readBytes: _r, writeBytes: _w, ...plain } = local();
    const path = join(root, 'work/app');
    const into = join(root, 'verify');
    await expect(
      copyTreeThroughWorker(local(), plain, path, into, 60, filter()),
    ).resolves.toBe(false);
    await expect(
      copyTreeThroughWorker(
        local(),
        local(),
        path,
        into,
        60,
        new TreeFilter('app', []),
      ),
    ).resolves.toBe(false);
    expect(found(into)).toEqual([]);
  });
});

/** A tar a planted `tar` or `find` in the agent's sandbox could write: the tree's root, then `entries`. */
function forgedArchive(
  entries: [name: string, type: string, link: string, text?: string][],
): Buffer {
  const header = (name: string, type: string, link = '', size = 0) => {
    const block = Buffer.alloc(512);
    block.write(name, 0, 100);
    block.write('0000644\0', 100);
    block.write('0000000\0', 108);
    block.write('0000000\0', 116);
    block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
    block.write('00000000000\0', 136);
    block.write(type, 156);
    block.write(link, 157, 100);
    block.write('ustar\0', 257);
    block.write('00', 263);
    block.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return block;
  };
  return Buffer.concat([
    header('app/', '5'),
    ...entries.flatMap(([name, type, link, text = '']) => [
      header(name, type, link, text.length),
      ...(text ? [Buffer.concat([Buffer.from(text)], 512)] : []),
    ]),
    Buffer.alloc(1024),
  ]);
}
