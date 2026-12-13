/**
 * ABOUTME: The committed form of a generated project: its files exactly as the generator left
 * them (lockfiles included) plus any lock kept outside the project, how a sandbox capture of
 * one is parsed, how it is packed for upload and how all starters are deduplicated and
 * gzip-packed into `starters.pack.gz`.
 */

declare const __AGENTPICKS_NODE_REQUIRE__:
  | ((specifier: string) => unknown)
  | undefined;

/**
 * Loads a Node built-in without a static import so browser bundles that import the root barrel
 * (checked by `src/root-export.spec.ts`) never pull Node-only modules into client code.
 */
export function nodeBuiltin<T>(specifier: string): T {
  const getBuiltin = (
    globalThis.process as
      | (NodeJS.Process & { getBuiltinModule?: (id: string) => unknown })
      | undefined
  )?.getBuiltinModule;
  if (typeof getBuiltin === 'function') {
    return getBuiltin(specifier) as T;
  }
  if (typeof __AGENTPICKS_NODE_REQUIRE__ === 'function') {
    return __AGENTPICKS_NODE_REQUIRE__(specifier) as T;
  }
  throw new Error(
    `Cannot load ${specifier}: locked starters require Node.js (>=20.16 or the bundled CLI).`,
  );
}

export type LockedEntry =
  | { path: string; kind: 'file'; executable: boolean; text: string }
  | { path: string; kind: 'file'; executable: boolean; base64: string }
  | { path: string; kind: 'dir' }
  | { path: string; kind: 'link'; target: string };

export interface LockedStarter {
  /** The project as the generator produced it, without what the frozen install recreates. */
  files: LockedEntry[];
  /** Locks the generator does not produce, kept out of the project (Python's hashed requirements). */
  locks: LockedEntry[];
}

/** The file's bytes. */
export function entryBytes(
  entry: Extract<LockedEntry, { kind: 'file' }>,
): Buffer {
  return 'text' in entry
    ? Buffer.from(entry.text, 'utf8')
    : Buffer.from(entry.base64, 'base64');
}

/**
 * Packs entries for `unpack` in make-env.sh and setup.sh: one line per entry,
 * `<644|755|dir|link>\t<path>\t<base64 of the content or link target>`.
 */
export function packEntries(entries: LockedEntry[]): string {
  return entries
    .map((e) => {
      if (e.kind === 'dir') return `dir\t${e.path}\t`;
      if (e.kind === 'link')
        return `link\t${e.path}\t${Buffer.from(e.target).toString('base64')}`;
      return `${e.executable ? '755' : '644'}\t${e.path}\t${entryBytes(e).toString('base64')}`;
    })
    .map((line) => `${line}\n`)
    .join('');
}

/** Bytes that survive a round trip through UTF-8 and need no escaping beyond a template literal's. */
function asText(bytes: Buffer): string | null {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return null;
  // Control characters other than tab, newline and carriage return stay base64.
  for (const char of text) {
    const code = char.charCodeAt(0);
    if ((code < 0x20 && !'\t\n\r'.includes(char)) || code === 0x7f) return null;
  }
  return text;
}

/** Parses the packed lines a sandbox capture writes, the inverse of `packEntries`. */
export function parsePackedEntries(packed: string): LockedEntry[] {
  return packed
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [mode, path, data = ''] = line.split('\t');
      if (!mode || !path) throw new Error(`malformed locked entry: ${line}`);
      if (mode === 'dir') return { path, kind: 'dir' };
      const bytes = Buffer.from(data, 'base64');
      if (mode === 'link')
        return { path, kind: 'link', target: bytes.toString('utf8') };
      if (mode !== '644' && mode !== '755')
        throw new Error(`unknown mode ${mode} for ${path}`);
      const executable = mode === '755';
      const text = asText(bytes);
      return text === null
        ? { path, kind: 'file', executable, base64: data }
        : { path, kind: 'file', executable, text };
    });
}

type PackedLineRef = number | [start: number, count: number];

type PackedEntry =
  | ['d', path: string]
  | ['l', path: string, target: string]
  | ['t' | 'b', path: string, executable: 0 | 1, blobIndex: number];

interface PackedStartersBundle {
  v: 1;
  lines: string[];
  blobs: (string | PackedLineRef[])[];
  starters: Record<string, [files: PackedEntry[], locks: PackedEntry[]]>;
}

const LINE_DEDUP_MIN_BYTES = 4096;

function encodeLineRuns(indices: number[]): PackedLineRef[] {
  const out: PackedLineRef[] = [];
  for (let i = 0; i < indices.length; ) {
    const start = indices[i]!;
    let j = i + 1;
    while (j < indices.length && indices[j] === indices[j - 1]! + 1) j++;
    if (j - i >= 3) {
      out.push([start, j - i]);
    } else {
      for (let k = i; k < j; k++) out.push(indices[k]!);
    }
    i = j;
  }
  return out;
}

function decodeLineRuns(refs: PackedLineRef[], lines: string[]): string {
  const out: string[] = [];
  for (const ref of refs) {
    if (Array.isArray(ref)) {
      const [start, count] = ref;
      for (let offset = 0; offset < count; offset++) {
        const line = lines[start + offset];
        if (line === undefined) {
          throw new Error(
            `Invalid packed starter line index: ${start + offset}`,
          );
        }
        out.push(line);
      }
    } else {
      const line = lines[ref];
      if (line === undefined) {
        throw new Error(`Invalid packed starter line index: ${ref}`);
      }
      out.push(line);
    }
  }
  return out.join('\n');
}

/**
 * Deduplicates identical file contents and shared lines across all starters and compresses the
 * bundle with a deterministic RFC 1952 gzip header (mtime=0, OS=3).
 */
export function packLockedStarters(
  starters: Record<string, LockedStarter>,
): Buffer {
  const sortedKeys = Object.keys(starters).sort();
  const uniqueBlobs = new Map<string, { kind: 't' | 'b'; content: string }>();
  for (const key of sortedKeys) {
    const starter = starters[key]!;
    for (const list of [starter.files, starter.locks]) {
      for (const entry of list) {
        if (entry.kind !== 'file') continue;
        const kind = 'text' in entry ? 't' : 'b';
        const content = 'text' in entry ? entry.text : entry.base64;
        const blobKey = `${kind}:${content}`;
        if (!uniqueBlobs.has(blobKey)) {
          uniqueBlobs.set(blobKey, { kind, content });
        }
      }
    }
  }

  // Largest blobs first so shared lockfiles populate contiguous runs in `lines`.
  // Compare code units (not localeCompare) so ordering is identical across locales.
  const orderedBlobs = [...uniqueBlobs.entries()].sort(
    (a, b) =>
      b[1].content.length - a[1].content.length ||
      (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );

  const lines: string[] = [];
  const lineIndex = new Map<string, number>();
  const internLine = (line: string): number => {
    const existing = lineIndex.get(line);
    if (existing !== undefined) return existing;
    const index = lines.length;
    lineIndex.set(line, index);
    lines.push(line);
    return index;
  };

  const blobIndex = new Map<string, number>();
  const blobs: (string | PackedLineRef[])[] = [];
  for (const [blobKey, { kind, content }] of orderedBlobs) {
    blobIndex.set(blobKey, blobs.length);
    if (kind === 't' && content.length > LINE_DEDUP_MIN_BYTES) {
      blobs.push(encodeLineRuns(content.split('\n').map(internLine)));
    } else {
      blobs.push(content);
    }
  }

  const packList = (entries: LockedEntry[]): PackedEntry[] =>
    entries.map((entry) => {
      if (entry.kind === 'dir') return ['d', entry.path];
      if (entry.kind === 'link') return ['l', entry.path, entry.target];
      const kind = 'text' in entry ? 't' : 'b';
      const content = 'text' in entry ? entry.text : entry.base64;
      return [
        kind,
        entry.path,
        entry.executable ? 1 : 0,
        blobIndex.get(`${kind}:${content}`)!,
      ];
    });

  const packedStarters: PackedStartersBundle['starters'] = {};
  for (const key of sortedKeys) {
    const starter = starters[key]!;
    packedStarters[key] = [packList(starter.files), packList(starter.locks)];
  }

  const payload: PackedStartersBundle = {
    v: 1,
    lines,
    blobs,
    starters: packedStarters,
  };
  const zlib = nodeBuiltin<typeof import('node:zlib')>('node:zlib');
  const compressed = Buffer.from(
    zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 }),
  );
  // Deterministic RFC 1952 header: mtime = 0, OS = 3 (Unix).
  compressed.writeUInt32LE(0, 4);
  compressed[9] = 3;
  return compressed;
}

/** Inflates and reconstructs a starter map packed by `packLockedStarters`. */
export function unpackLockedStarters(
  packed: Uint8Array,
): Record<string, LockedStarter> {
  const zlib = nodeBuiltin<typeof import('node:zlib')>('node:zlib');
  const parsed = JSON.parse(
    zlib.gunzipSync(packed).toString('utf8'),
  ) as Partial<PackedStartersBundle>;
  if (
    parsed.v !== 1 ||
    !Array.isArray(parsed.lines) ||
    !Array.isArray(parsed.blobs) ||
    !parsed.starters ||
    typeof parsed.starters !== 'object'
  ) {
    throw new Error('Invalid packed starters bundle format');
  }

  const { lines } = parsed;
  const resolvedBlobs = parsed.blobs.map((blob) =>
    Array.isArray(blob) ? decodeLineRuns(blob, lines) : blob,
  );

  const unpackList = (entries: PackedEntry[]): LockedEntry[] =>
    entries.map((entry) => {
      if (entry[0] === 'd') return { path: entry[1], kind: 'dir' };
      if (entry[0] === 'l')
        return { path: entry[1], kind: 'link', target: entry[2] };
      const content = resolvedBlobs[entry[3]];
      if (content === undefined) {
        throw new Error(`Invalid packed starter blob index: ${entry[3]}`);
      }
      const executable = entry[2] === 1;
      return entry[0] === 't'
        ? { path: entry[1], kind: 'file', executable, text: content }
        : { path: entry[1], kind: 'file', executable, base64: content };
    });

  const out: Record<string, LockedStarter> = {};
  for (const [key, [files, locks]] of Object.entries(parsed.starters)) {
    out[key] = {
      files: unpackList(files),
      locks: unpackList(locks),
    };
  }
  return out;
}
