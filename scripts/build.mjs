/**
 * ABOUTME: Bundles the agentpicks CLI into one runnable CommonJS file, dist/cli.js, with its
 * dependencies inlined except the native file-lock addon, and marks it executable.
 */
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const startersPackBase64 = readFileSync(
  fileURLToPath(new URL('../src/locks/starters.pack.gz', import.meta.url)),
).toString('base64');

const options = {
  entryPoints: [fileURLToPath(new URL('../src/cli.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  // Prefer a package's ES module build: jsonc-parser's `main` is a UMD build whose requires
  // esbuild cannot follow.
  mainFields: ['module', 'main'],
  // A native addon can't be inlined; npm installs it beside the CLI as a dependency.
  external: ['fs-native-extensions'],
  // Inline the gzipped starter bundle so dist/cli.js stays a single self-contained file,
  // and provide CommonJS require as a Node 20.0-20.15 fallback for process.getBuiltinModule.
  define: {
    __AGENTPICKS_NODE_REQUIRE__: 'require',
    __AGENTPICKS_STARTERS_PACK_GZ_BASE64__: JSON.stringify(startersPackBase64),
    'import.meta.url': 'undefined',
  },
  banner: { js: '#!/usr/bin/env node' },
  legalComments: 'linked',
  logLevel: 'warning',
};

// Concurrent workspace launches can build together. Make the executable visible
// only after both files are complete, and keep staging files out of the tarball.
const staging = await mkdtemp(
  fileURLToPath(new URL('../.agentpicks-build-', import.meta.url)),
);
try {
  const outfile = join(staging, 'cli.js');
  await build({ ...options, outfile });
  await chmod(outfile, 0o755);
  await mkdir(dist, { recursive: true });
  await rename(`${outfile}.LEGAL.txt`, join(dist, 'cli.js.LEGAL.txt'));
  await rename(outfile, join(dist, 'cli.js'));
} finally {
  await rm(staging, { recursive: true, force: true });
}
