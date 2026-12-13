/**
 * ABOUTME: Checks a committed starter survives every hop byte for byte: the sandbox capture
 * parsed into entries, the generated module's literals, and the packed upload that setup's
 * `unpack` lays down.
 */
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { UNPACK_FN } from '../assets/static-scripts';
import {
  entryBytes,
  packEntries,
  packLockedStarters,
  parsePackedEntries,
  unpackLockedStarters,
  type LockedEntry,
  type LockedStarter,
} from './locked-files';

const binary = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
const tricky =
  'a `tick` and ${notInterpolated} and \\backslash\\ and\r\nCRLF\ttab\n';

const entries: LockedEntry[] = [
  { path: 'empty-dir', kind: 'dir' },
  {
    path: 'bin/run',
    kind: 'file',
    executable: true,
    text: '#!/bin/sh\necho hi\n',
  },
  { path: 'empty.txt', kind: 'file', executable: false, text: '' },
  {
    path: 'icon.ico',
    kind: 'file',
    executable: false,
    base64: binary.toString('base64'),
  },
  {
    path: 'nested/deep/tricky.txt',
    kind: 'file',
    executable: false,
    text: tricky,
  },
  { path: 'CLAUDE.md', kind: 'link', target: 'nested/deep/tricky.txt' },
];

describe('locked files', () => {
  it('parses what it packs, keeping text as text and binary as base64', () => {
    const parsed = parsePackedEntries(packEntries(entries));
    expect(parsed).toEqual(entries);
  });

  it('packs and unpacks starters deterministically with deduplicated content and exact bytes', () => {
    const repeatedLarge = Array.from(
      { length: 200 },
      (_, i) =>
        `  "pkg-${i}": { "version": "1.0.${i}", "integrity": "sha512-abc" },`,
    ).join('\n');
    const starters: Record<string, LockedStarter> = {
      beta: {
        files: [
          ...entries,
          {
            path: 'package-lock.json',
            kind: 'file',
            executable: false,
            text: `${repeatedLarge}\n  "extra": "beta"\n`,
          },
        ],
        locks: [entries[1]!],
      },
      alpha: {
        files: [
          ...entries,
          {
            path: 'package-lock.json',
            kind: 'file',
            executable: false,
            text: `${repeatedLarge}\n  "extra": "alpha"\n`,
          },
        ],
        locks: [],
      },
    };
    const packed1 = packLockedStarters(starters);
    const packed2 = packLockedStarters({
      alpha: starters.alpha!,
      beta: starters.beta!,
    });
    expect(packed1.equals(packed2)).toBe(true);
    expect(packed1.readUInt32LE(4)).toBe(0);
    expect(packed1[9]).toBe(3);

    const unpacked = unpackLockedStarters(packed1);
    expect(unpacked).toEqual(starters);
    const file = unpacked.beta!.files.find(
      (e) => e.path === 'nested/deep/tricky.txt',
    );
    expect(file && file.kind === 'file' && entryBytes(file).toString()).toBe(
      tricky,
    );
  });

  it('is laid down byte for byte by unpack, modes and links included', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-picks-unpack-'));
    const packed = join(dir, 'starter.tsv');
    writeFileSync(packed, packEntries(entries));
    const root = join(dir, 'app');
    execFileSync('bash', [
      '-c',
      `set -euo pipefail\n${UNPACK_FN}\nmkdir -p "$1"\nunpack "$1" "$2"`,
      'unpack',
      root,
      packed,
    ]);
    expect(statSync(join(root, 'empty-dir')).isDirectory()).toBe(true);
    expect(statSync(join(root, 'bin/run')).mode & 0o777).toBe(0o755);
    expect(statSync(join(root, 'empty.txt')).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(root, 'empty.txt'))).toHaveLength(0);
    expect(readFileSync(join(root, 'icon.ico')).equals(binary)).toBe(true);
    expect(readFileSync(join(root, 'nested/deep/tricky.txt'), 'utf8')).toBe(
      tricky,
    );
    expect(readlinkSync(join(root, 'CLAUDE.md'))).toBe(
      'nested/deep/tricky.txt',
    );
  });

  it('refuses a malformed capture', () => {
    expect(() => parsePackedEntries('600\tsecret\t\n')).toThrow(/unknown mode/);
    expect(() => parsePackedEntries('nonsense\n')).toThrow(/malformed/);
  });
});
