/**
 * ABOUTME: Copies the agent's work tree out of a hosted sandbox into a verifier on the same provider, through the
 * worker: one fixed archive command in the agent's sandbox, whose output the worker reads back as untrusted bytes,
 * unpacks in memory under a cap and passes through an untrusted `TreeFilter`, then writes into the verifier, where
 * root unpacks only the headers the filter wrote. The tree is held in memory and never stored.
 */
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gzipSync } from 'node:zlib';

import { SANDBOX_ROOT, shellQuote } from '../assets/script';
import { TreeFilter } from '../run/tree-filter';
import type { Sandbox } from './provider';

/** A hosted sandbox's byte reads and writes, which a copy through the worker moves the archive with. */
export interface TreeBytes {
  /** The file's bytes, null when it does not exist; throws past `maxBytes`. */
  readBytes(path: string, maxBytes: number): Promise<Buffer | null>;
  writeBytes(path: string, bytes: Uint8Array): Promise<void>;
}

/** The most compressed bytes the archive read back from the agent's sandbox may hold. */
export const HOSTED_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** The most the archive may unpack to on the worker, before the filter leaves anything out. */
export const HOSTED_UNPACKED_BYTES = 256 * 1024 * 1024;

/** Whether `box` reads and writes bytes, as a hosted sandbox a copy can go through does. */
export function hasTreeBytes(box: Sandbox): box is Sandbox & TreeBytes {
  const bytes = box as Partial<TreeBytes>;
  return (
    typeof bytes.readBytes === 'function' &&
    typeof bytes.writeBytes === 'function'
  );
}

/**
 * Reads `stream` into one buffer, failing past `maxBytes`: a web stream is cancelled there, and a Node stream's
 * iteration ends, which destroys it.
 */
export async function bytesWithin(
  stream: AsyncIterable<Uint8Array | string> | ReadableStream<Uint8Array>,
  maxBytes: number,
  path: string,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  const take = (chunk: Uint8Array | string) => {
    const part = Buffer.from(chunk);
    size += part.length;
    parts.push(part);
    return size <= maxBytes;
  };
  const over = () =>
    new Error(`reading ${path}: over the ${maxBytes} byte limit`);
  if ('getReader' in stream) {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!take(value)) {
        await reader.cancel();
        throw over();
      }
    }
  } else {
    for await (const chunk of stream) if (!take(chunk)) throw over();
  }
  return Buffer.concat(parts);
}

/**
 * The one command a copy runs in the agent's sandbox: stops the agent's session and what it left running, as the
 * check always did before reading the tree, then archives the directory `path` into `archive`, leaving out at the
 * source what `through` would drop anyway (its excluded directories that hold no kept path) except, from the .venv
 * at the app's root, the directories down to each package's `*.dist-info` and its direct_url.json, which the filter
 * lists the agent's Python packages from. Exits nonzero when the listing or the archive failed, a file changing as
 * tar read it included; the stop's own result is not read, since whatever it left running shows there.
 */
export function hostedArchiveCommand(
  path: string,
  archive: string,
  through: TreeFilter,
): string {
  const base = posix.basename(path);
  const { atRoot, anywhere } = through.sourceExcludes();
  const prune = [
    ...atRoot.map((dir) => `-path ${shellQuote(`${base}/${dir}`)}`),
    ...anywhere.map((name) => `-name ${shellQuote(name)}`),
    // Below the root .venv, all but the kept directories and files the clause before this one printed.
    ...(anywhere.includes('.venv')
      ? [`-path ${shellQuote(`${base}/.venv/*`)}`]
      : []),
  ];
  const venv = anywhere.includes('.venv')
    ? `-regex ${shellQuote(`${base.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&')}/\\.venv(/lib(/python[^/]*(/site-packages(/[^/]+\\.dist-info(/direct_url\\.json)?)?)?)?)?`)} -print0 -o `
    : '';
  return [
    `bash ${SANDBOX_ROOT}/stop-agent.sh ${SANDBOX_ROOT}/agent.sid >/dev/null 2>&1`,
    `cd ${shellQuote(posix.dirname(path))} || exit 1`,
    `find ${shellQuote(base)} -regextype posix-extended ${venv}${prune.length ? `\\( ${prune.join(' -o ')} \\) -prune -o ` : ''}-print0 | tar --create --file=- --null --verbatim-files-from --no-recursion --files-from=- | gzip -1 > ${shellQuote(archive)}`,
    'codes="${PIPESTATUS[*]}"',
    `chmod 644 ${shellQuote(archive)}`,
    '[ "$codes" = "0 0 0" ] || exit 1',
  ].join('\n');
}

/** Root's unpack in the verifier: replaces `into/<base>` with what the filter wrote, then deletes the archive. */
function unpackCommand(archive: string, into: string, base: string): string {
  return [
    'set -e',
    `trap 'rm -f ${shellQuote(archive)}' EXIT`,
    `rm -rf ${shellQuote(`${into}/${base}`)}`,
    `tar --extract --gzip --file=${shellQuote(archive)} --no-same-owner --no-same-permissions --directory=${shellQuote(into)}`,
  ].join('\n');
}

/** Passes bytes through, failing once more than `max` have passed. */
class Capped extends Transform {
  private seen = 0;
  constructor(private readonly max: number) {
    super();
  }
  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: TransformCallback,
  ): void {
    this.seen += chunk.length;
    if (this.seen > this.max)
      done(new Error(`the archive unpacks past ${this.max} bytes`));
    else done(null, chunk);
  }
}

/**
 * Copies the directory `path` of `source` into the directory `into` of `target`, through `through`, which must check
 * an untrusted stream: the archive command runs in `source`, its bytes come back to the worker under
 * `HOSTED_ARCHIVE_BYTES`, unpack in memory under `HOSTED_UNPACKED_BYTES`, pass the filter, and go into `target`, where
 * root unpacks them. True once copied; false when `target` can't take bytes, the filter doesn't check an untrusted
 * stream, the archive or the unpack failed, the filter refused the stream, or the copy outlasted `timeoutSec`.
 * A sandbox call that throws throws.
 */
export async function copyTreeThroughWorker(
  source: Sandbox & TreeBytes,
  target: Sandbox,
  path: string,
  into: string,
  timeoutSec: number,
  through: Transform | undefined,
): Promise<boolean> {
  if (
    !(through instanceof TreeFilter) ||
    !through.checksUntrusted ||
    !hasTreeBytes(target)
  )
    return false;
  const archive = `/tmp/agentpicks-tree-${randomUUID()}.tgz`;
  const deadline = Date.now() + timeoutSec * 1000;
  const left = () => Math.max(1, Math.floor((deadline - Date.now()) / 1000));
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutSec * 1000);
  });
  const copy = async (): Promise<boolean> => {
    const archived = await source.exec(
      hostedArchiveCommand(path, archive, through),
      { timeoutSec: left() },
    );
    if (archived.exitCode !== 0) return false;
    const bytes = await source.readBytes(archive, HOSTED_ARCHIVE_BYTES);
    if (!bytes) return false;
    const out: Buffer[] = [];
    through.on('data', (chunk: Buffer) => out.push(chunk));
    try {
      await pipeline(
        Readable.from([bytes]),
        createGunzip(),
        new Capped(HOSTED_UNPACKED_BYTES),
        through,
      );
    } catch {
      // The archive didn't unpack, or the filter refused it.
      return false;
    }
    await target.writeBytes(archive, gzipSync(Buffer.concat(out)));
    const unpacked = await target.exec(
      unpackCommand(archive, into, posix.basename(path)),
      { timeoutSec: left() },
    );
    return unpacked.exitCode === 0;
  };
  try {
    return await Promise.race([copy(), expired]);
  } finally {
    clearTimeout(timer);
  }
}
