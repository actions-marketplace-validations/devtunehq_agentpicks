/**
 * ABOUTME: Filters the tar stream of the agent's work tree on its way from the agent's sandbox to the verifier, on the
 * host: every file, link and directory passes byte for byte, ignored files such as .env.local included, except
 * version control, build output, installed dependencies and tool caches, which never reach the verifier, and the files
 * the check hashes, which pass wherever they are. From the .venv it drops, it keeps the names of the Python packages
 * the agent installed and where each came from. A stream it can't read fails the copy. A stream the agent's own sandbox
 * wrote (a hosted copy, `UntrustedTree`) is capped, held to plain files, directories and links that write nothing
 * through another entry, and passes under headers the filter writes itself, so the unpack never parses the agent's.
 */
import { Transform, type TransformCallback } from 'node:stream';

/** Paths left out at the app's root: version control, build output, vendored gems and Yarn's install output. */
export const EXCLUDED_AT_ROOT = [
  '.git',
  '.next',
  'dist',
  'build',
  'vendor/bundle',
  'vendor/cache',
  'tmp/cache',
  '.yarn/cache',
  '.yarn/unplugged',
  '.yarn/install-state.gz',
];

/** Directories left out wherever they are: installed dependencies and tool caches. */
export const EXCLUDED_ANYWHERE = [
  'node_modules',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.turbo',
  '.svelte-kit',
  '.parcel-cache',
];

const BLOCK = 512;
/** The most an extended header (a long name or PAX records) may hold. */
const EXTENSION_CAP = 1024 * 1024;
/** The largest direct_url.json, in bytes, the filter reads; a larger one is listed unread, from its header alone. */
export const DIRECT_URL_CAP = 4000;
const DIST_INFO_DIR =
  /^\.venv\/lib\/python[^/]*\/site-packages\/([^/]+\.dist-info)$/;
const DIRECT_URL =
  /^\.venv\/lib\/python[^/]*\/site-packages\/([^/]+\.dist-info)\/direct_url\.json$/;

/**
 * The caps for a stream the agent's own sandbox wrote, which a hosted copy reads back: past either, the copy fails.
 */
export interface UntrustedTree {
  /** The most bytes of file data that pass. */
  bytes: number;
  /** The most entries that pass. */
  entries: number;
  /** Inspect an npm archive in full, including dist, refusing links and vendored modules. */
  packageFile?: (path: string, bytes: Buffer, mode: number) => void;
}

/** The caps a hosted copy reads the agent's tree under, well past a source tree without its dependencies. */
export const HOSTED_TREE_LIMITS: UntrustedTree = {
  bytes: 64 * 1024 * 1024,
  entries: 50_000,
};

/** The longest path or link target an untrusted entry may name, in bytes: Linux's PATH_MAX. */
const UNTRUSTED_PATH_MAX = 4096;
/** The entry types an untrusted stream may pass: plain files, directories, symbolic links and hard links. */
const UNTRUSTED_TYPES = new Set(['0', '\0', '5', '2', '1']);
/** The PAX records an untrusted stream may hold; any other, such as a sparse file's map, fails it. */
const UNTRUSTED_PAX_KEYS = new Set([
  'path',
  'linkpath',
  'size',
  'mtime',
  'atime',
  'ctime',
  'uid',
  'gid',
  'uname',
  'gname',
]);

class UnreadableTree extends Error {}

/** A NUL-terminated header field as text. */
function field(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString('utf8');
}

/** A header's numeric field: octal text, or base-256 when its first byte has the high bit. */
function numeric(block: Buffer, start: number, length: number): number {
  const raw = block.subarray(start, start + length);
  if (raw[0]! & 0x80) {
    let value = raw[0]! & 0x7f;
    for (const byte of raw.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const text = field(block, start, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new UnreadableTree('size');
  return text ? parseInt(text, 8) : 0;
}

function checksumHolds(block: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  return numeric(block, 148, 8) === sum;
}

/** PAX records, `<length> <key>=<value>\n` each. */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) throw new UnreadableTree('pax');
    const length = Number(data.subarray(at, space).toString('ascii'));
    if (
      !Number.isInteger(length) ||
      length <= space - at ||
      at + length > data.length
    )
      throw new UnreadableTree('pax');
    const record = data.subarray(space + 1, at + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq < 0) throw new UnreadableTree('pax');
    records.set(record.slice(0, eq), record.slice(eq + 1));
    at += length;
  }
  return records;
}

/** A header's numeric field as a plain count: zero when it is negative or past what a number holds. */
function count(block: Buffer, start: number, length: number): number {
  const value = numeric(block, start, length);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** A ustar header the filter writes itself: owned by root, with no user or group name and no device. */
function ustarHeader(entry: {
  name: string;
  type: string;
  size: number;
  mode: number;
  mtime: number;
  linkname: string;
}): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, start: number, length: number) =>
    block.write(
      `${value.toString(8).padStart(length - 1, '0')}\0`,
      start,
      length,
      'latin1',
    );
  block.write(entry.name, 0, 100, 'utf8');
  octal(entry.mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(entry.size, 124, 12);
  octal(entry.mtime, 136, 12);
  block.write(entry.type, 156, 1, 'latin1');
  block.write(entry.linkname, 157, 100, 'utf8');
  block.write('ustar\0', 257, 6, 'latin1');
  block.write('00', 263, 2, 'latin1');
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return block;
}

/** A PAX header the filter writes itself, with its records padded to whole blocks. */
function paxHeader(records: Record<string, string>): Buffer[] {
  const lines = Object.entries(records).map(([key, value]) => {
    const body = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(body);
    while (String(length).length + Buffer.byteLength(body) !== length)
      length = String(length).length + Buffer.byteLength(body);
    return `${length}${body}`;
  });
  const data = Buffer.from(lines.join(''), 'utf8');
  return [
    ustarHeader({
      name: 'PaxHeader',
      type: 'x',
      size: data.length,
      mode: 0o644,
      mtime: 0,
      linkname: '',
    }),
    Buffer.concat([data], Math.ceil(data.length / BLOCK) * BLOCK),
  ];
}

/**
 * The tar stream of the directory `root` (the copied directory's name, the first part of every entry's path) with the
 * excluded directories left out, except `keep` (paths under the app's root) and the directories above them. After the
 * stream ends, `pythonPackages()` lists the Python packages the agent's .venv held.
 *
 * With `untrusted`, for a stream the agent's own sandbox wrote, it fails the stream past those caps, on a global
 * header or a PAX record other than a name, link, size, time or owner, and on any entry that passes but isn't a plain
 * file, directory, symbolic link or hard link to a file passed before it; that is named twice; that sits under a file
 * or link passed before it, or replaces a directory above one; that names a path or link past PATH_MAX, or a path
 * with a `.` or empty part; or, for the tree itself, that isn't a directory. Each entry that passes goes out under a ustar header the filter writes, with a
 * PAX header of its own for a long name: root's, its mode's permission bits only, no device, and no other record.
 */
export class TreeFilter extends Transform {
  private readonly keep: Set<string>;
  private readonly keepDirs = new Set<string>();
  private head = Buffer.alloc(0);
  /** Bytes left of the current entry's data, padding included. */
  private left = 0;
  private forward = false;
  private captured: Buffer[] | null = null;
  private onData: ((data: Buffer) => void) | null = null;
  /** Extended headers read for the next entry, passed or dropped with it. */
  private pending: Buffer[] = [];
  private pendingPath: string | null = null;
  private pendingSize: number | null = null;
  private pendingLink: string | null = null;
  private ended = false;
  private venv = false;
  private readonly packages = new Map<string, string>();
  /** Untrusted only: how many entries and file bytes passed, every path passed, and which were files or links. */
  private passedEntries = 0;
  private passedBytes = 0;
  private readonly passed = new Set<string>();
  private readonly files = new Set<string>();
  private readonly leaves = new Set<string>();
  /** Untrusted only: the directories above every path passed. */
  private readonly above = new Set<string>();

  constructor(
    private readonly root: string,
    keep: readonly string[],
    private readonly untrusted: UntrustedTree | null = null,
  ) {
    super();
    this.keep = new Set(keep.map((path) => path.replace(/^\.\//, '')));
    for (const path of this.keep) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++)
        this.keepDirs.add(parts.slice(0, i).join('/'));
    }
  }

  /**
   * The Python packages the agent's .venv held, read from the stream: one line per `*.dist-info` directory, its name
   * and, after a tab, its direct_url.json on one line when it has one (`?` when that isn't a plain file or is larger
   * than `DIRECT_URL_CAP`); null when the tree has no .venv directory.
   */
  pythonPackages(): string | null {
    if (!this.venv) return null;
    return [...this.packages].map(([dir, url]) => `${dir}\t${url}`).join('\n');
  }

  /** Whether the filter checks and rewrites a stream the agent's own sandbox wrote (`untrusted`). */
  get checksUntrusted(): boolean {
    return this.untrusted !== null;
  }

  /**
   * What an archive command can leave out at the source, before the stream reaches the filter: the excluded
   * directories at the app's root, and the names excluded anywhere, that hold no kept path.
   */
  sourceExcludes(): { atRoot: string[]; anywhere: string[] } {
    const keep = [...this.keep];
    return {
      atRoot: EXCLUDED_AT_ROOT.filter(
        (dir) =>
          !keep.some((path) => path === dir || path.startsWith(`${dir}/`)),
      ),
      anywhere: EXCLUDED_ANYWHERE.filter(
        (name) => !keep.some((path) => path.split('/').includes(name)),
      ),
    };
  }

  /** Whether the entry at `path`, relative to the app's root, is left out. */
  excluded(path: string): boolean {
    if (path === '' || this.keep.has(path) || this.keepDirs.has(path))
      return false;
    if (
      EXCLUDED_AT_ROOT.some((dir) => path === dir || path.startsWith(`${dir}/`))
    )
      return true;
    return path.split('/').some((part) => EXCLUDED_ANYWHERE.includes(part));
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: TransformCallback,
  ): void {
    try {
      this.consume(chunk);
      done();
    } catch (error) {
      done(error instanceof Error ? error : new UnreadableTree(String(error)));
    }
  }

  override _flush(done: TransformCallback): void {
    done(this.ended ? null : new UnreadableTree('the stream ended early'));
  }

  private consume(chunk: Buffer): void {
    let at = 0;
    while (at < chunk.length && !this.ended) {
      if (this.left === 0) {
        const take = chunk.subarray(at, at + BLOCK - this.head.length);
        at += take.length;
        this.head = Buffer.concat([this.head, take]);
        if (this.head.length < BLOCK) return;
        const block = this.head;
        this.head = Buffer.alloc(0);
        this.header(block);
        if (this.left === 0) this.entryEnd();
      } else {
        const take = chunk.subarray(
          at,
          at + Math.min(this.left, chunk.length - at),
        );
        at += take.length;
        this.left -= take.length;
        if (this.forward) this.push(take);
        this.captured?.push(take);
        if (this.left === 0) this.entryEnd();
      }
    }
    if (this.untrusted?.packageFile && chunk.subarray(at).some((byte) => byte))
      throw new UnreadableTree('trailing data');
  }

  private header(block: Buffer): void {
    if (block.every((byte) => byte === 0)) {
      // The end of the archive; anything after it is padding.
      this.push(Buffer.alloc(BLOCK * 2));
      this.ended = true;
      return;
    }
    if (!checksumHolds(block)) throw new UnreadableTree('checksum');
    const type = String.fromCharCode(block[156]!);
    if (this.untrusted && type === 'g')
      throw new UnreadableTree('a global header');
    const extended = type === 'x' || type === 'L' || type === 'K';
    const size = (!extended && this.pendingSize) || numeric(block, 124, 12);
    this.left = Math.ceil(size / BLOCK) * BLOCK;
    if (extended) {
      // An extended header for the next entry: kept until that entry decides whether both pass.
      if (size > EXTENSION_CAP) throw new UnreadableTree('extension');
      this.pending.push(block);
      this.forward = false;
      this.captured = [];
      this.onData = (padded) => {
        this.pending.push(padded);
        const data = padded.subarray(0, size);
        if (type === 'x') {
          const records = paxRecords(data);
          if (
            this.untrusted &&
            [...records.keys()].some((key) => !UNTRUSTED_PAX_KEYS.has(key))
          )
            throw new UnreadableTree('a PAX record');
          const path = records.get('path');
          if (path !== undefined) this.pendingPath = path;
          const link = records.get('linkpath');
          if (link !== undefined) this.pendingLink = link;
          const large = records.get('size');
          if (large !== undefined) {
            if (!/^\d+$/.test(large)) throw new UnreadableTree('size');
            this.pendingSize = Number(large);
          }
        } else {
          const end = data.indexOf(0);
          const name = data
            .subarray(0, end < 0 ? data.length : end)
            .toString('utf8');
          if (type === 'L') this.pendingPath = name;
          else this.pendingLink = name;
        }
      };
      return;
    }
    if (type === 'g') {
      // A global header applies to the whole archive, so it always passes.
      this.forward = true;
      this.push(block);
      this.captured = null;
      this.onData = null;
      return;
    }
    const path = this.relative(this.pendingPath ?? this.headerPath(block));
    const link = this.pendingLink ?? field(block, 157, 100);
    const extensions = this.pending;
    this.pending = [];
    this.pendingPath = null;
    this.pendingSize = null;
    this.pendingLink = null;
    const inspect = this.untrusted?.packageFile;
    this.forward = !!inspect || !this.excluded(path);
    if (this.forward && this.untrusted)
      this.admit(path, type, size, link, block, this.untrusted);
    else if (this.forward)
      for (const part of [...extensions, block]) this.push(part);
    this.captured = null;
    this.onData = null;
    if (inspect) {
      if (
        path.includes('\\') ||
        path.split('/').includes('node_modules') ||
        path.split('/').at(-1) === 'binding.gyp'
      )
        throw new UnreadableTree('unsupported package path');
      if (type === '5') return;
      if (type !== '0' && type !== '\0')
        throw new UnreadableTree('package link');
      this.captured = [];
      this.onData = (data) =>
        inspect(path, data.subarray(0, size), count(block, 100, 8));
      return;
    }
    if (path === '.venv' && type === '5') this.venv = true;
    const dir = DIST_INFO_DIR.exec(path);
    if (dir && type === '5' && !this.packages.has(dir[1]!))
      this.packages.set(dir[1]!, '');
    const url = DIRECT_URL.exec(path);
    if (url) {
      if ((type !== '0' && type !== '\0') || size > DIRECT_URL_CAP)
        this.packages.set(url[1]!, '?');
      else {
        this.captured = [];
        this.onData = (padded) =>
          this.packages.set(
            url[1]!,
            padded
              .subarray(0, size)
              .toString('utf8')
              .replace(/[\n\r\t]/g, ''),
          );
      }
    }
  }

  /**
   * Checks an untrusted entry that passes and writes its own headers for it, as the class describes: the unpack
   * then parses only what the filter wrote, and the agent's bytes reach it as file data alone.
   */
  private admit(
    path: string,
    type: string,
    size: number,
    link: string,
    block: Buffer,
    limits: UntrustedTree,
  ): void {
    const named = (value: string) =>
      value !== '' &&
      !value.includes('\0') &&
      Buffer.byteLength(value) <= UNTRUSTED_PATH_MAX;
    // One spelling per path, so the duplicate and under-a-link checks see every entry: no `.` or empty part.
    const plain = (value: string) =>
      value.split('/').every((part) => part !== '' && part !== '.');
    if (!UNTRUSTED_TYPES.has(type)) throw new UnreadableTree('an entry type');
    const file = type === '0' || type === '\0';
    if (!file && size !== 0)
      throw new UnreadableTree('data on an entry that holds none');
    if (path === '' ? type !== '5' : !named(path) || !plain(path))
      throw new UnreadableTree('a path');
    if (this.passed.has(path)) throw new UnreadableTree('an entry twice');
    const parts = path.split('/');
    const parents = parts
      .slice(1)
      .map((_, i) => parts.slice(0, i + 1).join('/'));
    if (parents.some((parent) => this.leaves.has(parent)))
      throw new UnreadableTree('an entry under a file or link');
    if (type !== '5' && this.above.has(path))
      throw new UnreadableTree('a file or link over a directory');
    let linkname = '';
    if (type === '2') {
      if (!named(link)) throw new UnreadableTree('a link target');
      linkname = link;
    } else if (type === '1') {
      const target = this.relative(link);
      if (!plain(target) || !this.files.has(target))
        throw new UnreadableTree('a hard link to no file before it');
      linkname = `${this.root}/${target}`;
    }
    if (++this.passedEntries > limits.entries)
      throw new UnreadableTree('too many entries');
    if (file && (this.passedBytes += size) > limits.bytes)
      throw new UnreadableTree('too many bytes');
    this.passed.add(path);
    if (type !== '5') this.leaves.add(path);
    if (file) this.files.add(path);
    for (const parent of parents) this.above.add(parent);
    const name = path === '' ? this.root : `${this.root}/${path}`;
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(linkname) > 100)
      for (const part of paxHeader({
        path: name,
        ...(linkname ? { linkpath: linkname } : {}),
      }))
        this.push(part);
    this.push(
      ustarHeader({
        name,
        type: file ? '0' : type,
        size: file ? size : 0,
        mode: count(block, 100, 8) & 0o777,
        mtime: count(block, 136, 12),
        linkname,
      }),
    );
  }

  /** Hands the entry's data, padding included, to what captured it. */
  private entryEnd(): void {
    const { captured, onData } = this;
    this.captured = null;
    this.onData = null;
    if (captured) onData?.(Buffer.concat(captured));
  }

  /** The entry's path from its header: a ustar prefix joined to its name. */
  private headerPath(block: Buffer): string {
    const name = field(block, 0, 100);
    const ustar = block.subarray(257, 263).toString('latin1') === 'ustar\0';
    const prefix = ustar ? field(block, 345, 155) : '';
    return prefix ? `${prefix}/${name}` : name;
  }

  /** The entry's path relative to the copied directory; a path outside it can't be read. */
  private relative(path: string): string {
    const trimmed = path.replace(/^\.\//, '').replace(/\/+$/, '');
    if (trimmed === this.root) return '';
    if (!trimmed.startsWith(`${this.root}/`))
      throw new UnreadableTree('an entry outside the tree');
    const rest = trimmed.slice(this.root.length + 1);
    if (rest.split('/').some((part) => part === '..'))
      throw new UnreadableTree('an entry outside the tree');
    return rest;
  }
}
