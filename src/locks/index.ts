/**
 * ABOUTME: Loads the committed Agent Picks starters (and agent tools under `agent-tools` /
 * `pi-tools`) from the deduplicated gzip bundle `starters.pack.gz`, lazily inflated on first
 * access so browser bundles and CLI commands that do not touch starters pay no startup cost.
 */
import {
  nodeBuiltin,
  unpackLockedStarters,
  type LockedStarter,
} from './locked-files';

declare const __AGENTPICKS_STARTERS_PACK_GZ_BASE64__: string | undefined;

function readStartersPackBytes(): Buffer {
  if (typeof __AGENTPICKS_STARTERS_PACK_GZ_BASE64__ === 'string') {
    return Buffer.from(__AGENTPICKS_STARTERS_PACK_GZ_BASE64__, 'base64');
  }
  const fs = nodeBuiltin<typeof import('node:fs')>('node:fs');
  const path = nodeBuiltin<typeof import('node:path')>('node:path');
  const candidates: string[] = [];
  if (typeof __dirname === 'string') {
    candidates.push(path.join(__dirname, 'starters.pack.gz'));
  }
  if (typeof import.meta?.url === 'string') {
    const url = nodeBuiltin<typeof import('node:url')>('node:url');
    candidates.push(
      path.join(
        path.dirname(url.fileURLToPath(import.meta.url)),
        'starters.pack.gz',
      ),
    );
  }
  const cwd = process.cwd();
  candidates.push(
    path.resolve(cwd, 'packages/agentpicks/src/locks/starters.pack.gz'),
    path.resolve(cwd, '../../packages/agentpicks/src/locks/starters.pack.gz'),
    path.resolve(cwd, 'src/locks/starters.pack.gz'),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate);
    }
  }
  throw new Error(
    `Missing packed starters bundle (starters.pack.gz); checked: ${candidates.join(', ')}`,
  );
}

let cachedStarters: Record<string, LockedStarter> | undefined;

function loadLockedStarters(): Record<string, LockedStarter> {
  if (!cachedStarters) {
    cachedStarters = unpackLockedStarters(readStartersPackBytes());
  }
  return cachedStarters;
}

export const LOCKED_STARTERS: Record<string, LockedStarter> = new Proxy(
  {} as Record<string, LockedStarter>,
  {
    get(_target, prop) {
      const starters = loadLockedStarters();
      return Reflect.get(starters, prop, starters);
    },
    has(_target, prop) {
      return Reflect.has(loadLockedStarters(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(loadLockedStarters());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(
        loadLockedStarters(),
        prop,
      );
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
    getPrototypeOf() {
      return Object.prototype;
    },
  },
);
