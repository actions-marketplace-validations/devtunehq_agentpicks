/** ABOUTME: Freeze and validate local npm releases and a same-version candidate before starting Docker. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';

import {
  NPM_NAME,
  NPM_REGISTRY_HOST,
  PLAIN_VERSION,
  isObject,
} from './source-rules';
import { TreeFilter } from './tree-filter';

export const sdkName = new RegExp('^' + NPM_NAME + '$');
const lockPath = new RegExp(
  '^node_modules/' + NPM_NAME + '(?:/node_modules/' + NPM_NAME + ')*$',
);
const sha512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
export const digest = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');

export class SdkInputError extends Error {}

export function readInput(file: string, limit: number): Buffer {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !stat.size || stat.size > limit)
        throw new SdkInputError('Invalid file size');
      const data = Buffer.alloc(stat.size);
      if (readSync(fd, data) !== data.length)
        throw new SdkInputError('Partial read');
      return data;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new SdkInputError(
      `Expected a readable, nonempty file of at most ${limit} bytes at ${file}`,
    );
  }
}

function json(text: string) {
  try {
    const data: unknown = JSON.parse(text);
    if (isObject(data)) return data;
  } catch {
    // Don't include a fragment of an input in diagnostics.
  }
  throw new SdkInputError('Invalid JSON object');
}

function releasePin(dir: string, name: string) {
  const text = readInput(join(dir, 'package-lock.json'), 5_000_000).toString();
  const lock = json(text);
  const packages = lock.packages;
  const path = 'node_modules/' + name;
  if (lock.lockfileVersion !== 3 || !isObject(packages))
    throw new SdkInputError('Expected an npm v3 lockfile');
  const root = packages[''];
  const entry = packages[path];
  if (
    !isObject(root) ||
    !isObject(entry) ||
    typeof entry.version !== 'string' ||
    !PLAIN_VERSION.test(entry.version) ||
    !isDeepStrictEqual(root.dependencies, { [name]: entry.version }) ||
    root.devDependencies ||
    root.optionalDependencies ||
    root.peerDependencies ||
    root.workspaces
  )
    throw new SdkInputError('Lock only the requested SDK at one exact version');
  for (const [key, item] of Object.entries(packages)) {
    if (!key) continue;
    const at = key.lastIndexOf('/node_modules/');
    const installedAs =
      at < 0
        ? key.slice('node_modules/'.length)
        : key.slice(at + '/node_modules/'.length);
    if (
      !lockPath.test(key) ||
      !isObject(item) ||
      item.link ||
      typeof item.version !== 'string' ||
      !PLAIN_VERSION.test(item.version)
    )
      throw new SdkInputError('Invalid npm dependency entry');
    // npm aliases install under another name. Only transitive entries may do so.
    const dep = item.name === undefined ? installedAs : item.name;
    if (
      typeof dep !== 'string' ||
      !sdkName.test(dep) ||
      (key === path && dep !== name)
    )
      throw new SdkInputError('Invalid npm package identity');
    // Every ancestor is checked by this loop. A nested bundle has no fetch of
    // its own and must terminate at a pinned registry package other than the SDK.
    if (item.inBundle === true) {
      const parent = key.slice(0, at);
      if (
        at < 0 ||
        parent === path ||
        !Object.hasOwn(packages, parent) ||
        item.resolved !== undefined ||
        item.integrity !== undefined
      )
        throw new SdkInputError(
          'Expected a bundled dependency under a pinned package',
        );
      continue;
    }
    if (
      (item.inBundle !== undefined && item.inBundle !== false) ||
      typeof item.integrity !== 'string' ||
      !sha512.test(item.integrity) ||
      item.resolved !==
        `https://${NPM_REGISTRY_HOST}/${dep}/-/${dep.split('/').at(-1)}-${item.version}.tgz`
    )
      throw new SdkInputError(
        'Expected exact public npm packages with SHA-512 integrity',
      );
  }
  return {
    name,
    entry,
    version: entry.version,
    integrity: entry.integrity,
    packages,
    lockDigest: digest(text),
  };
}

type Pin = ReturnType<typeof releasePin>;
const fields = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bin',
];

export interface SdkPackage {
  pin: Pin;
  tarball: Buffer;
  integrity: string;
  files: Map<string, string>;
  manifest: Record<string, unknown>;
}

async function inspect(
  file: string,
  pin: Pin,
  baseline?: SdkPackage,
): Promise<SdkPackage> {
  const tarball = readInput(file, 10_000_000);
  const integrity =
    'sha512-' + createHash('sha512').update(tarball).digest('base64');
  if (!baseline && integrity !== pin.integrity)
    throw new SdkInputError('Release SHA-512 differs from the lockfile');
  const files = new Map<string, string>();
  let manifest: Record<string, unknown> = {};
  const filter = new TreeFilter('package', [], {
    entries: 5000,
    bytes: 50_000_000,
    packageFile(path, data, mode) {
      if (
        baseline &&
        !baseline.files.has(path) &&
        (mode & 0o111 || data.toString('ascii', 0, 2) === '#!')
      )
        throw new SdkInputError('Candidate adds an executable');
      files.set(path, digest(data));
      if (path === 'package.json') manifest = json(data.toString());
    },
  });
  try {
    const unpacked = gunzipSync(tarball, { maxOutputLength: 50_000_000 });
    filter.resume();
    const done = finished(filter);
    filter.end(unpacked);
    await done;
  } catch (error) {
    if (error instanceof SdkInputError) throw error;
    throw new SdkInputError('Invalid, unsafe or oversized npm archive');
  }
  if (manifest.name !== pin.name || manifest.version !== pin.version)
    throw new SdkInputError(
      'Package name or version differs from the release pin',
    );
  const scripts = manifest.scripts ?? {};
  if (
    !isObject(scripts) ||
    ['preinstall', 'install', 'postinstall'].some((key) =>
      Object.hasOwn(scripts, key),
    ) ||
    manifest.gypfile ||
    manifest.hasInstallScript ||
    'bundleDependencies' in manifest ||
    'bundledDependencies' in manifest
  )
    throw new SdkInputError(
      'Install hooks and bundled dependencies are unsupported',
    );
  if (
    baseline &&
    fields.some(
      (key) => !isDeepStrictEqual(manifest[key], baseline.manifest[key]),
    )
  )
    throw new SdkInputError('Candidate changes dependencies or bin');
  return { pin, tarball, integrity, files, manifest };
}

export function sdkRelease(dir: string, name: string) {
  return inspect(join(dir, 'sdk.tgz'), releasePin(dir, name));
}

export function sdkCandidate(file: string, baseline: SdkPackage) {
  return inspect(file, baseline.pin, baseline);
}
