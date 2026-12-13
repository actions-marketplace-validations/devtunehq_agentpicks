/**
 * ABOUTME: Writes the published sandbox image's build context for each architecture, from the package's own source
 * (src/sandbox-image/context.ts, bundled with esbuild), and prints one JSON line naming each context's directory and
 * recipe hash. `node packages/agentpicks/scripts/write-image-contexts.mjs <out-dir>`; the release's image step runs it.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'esbuild';

const out = process.argv[2];
if (!out) throw new Error('usage: write-image-contexts.mjs <out-dir>');

const bundleDir = mkdtempSync(join(tmpdir(), 'agentpicks-image-context-'));
try {
  const startersPackBase64 = readFileSync(
    fileURLToPath(new URL('../src/locks/starters.pack.gz', import.meta.url)),
  ).toString('base64');
  const bundle = join(bundleDir, 'context.mjs');
  await build({
    entryPoints: [
      fileURLToPath(
        new URL('../src/sandbox-image/context.ts', import.meta.url),
      ),
    ],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    mainFields: ['module', 'main'],
    define: {
      __AGENTPICKS_STARTERS_PACK_GZ_BASE64__:
        JSON.stringify(startersPackBase64),
    },
    outfile: bundle,
    logLevel: 'warning',
  });
  const { sandboxImageContext, writeSandboxImageContext } = await import(
    pathToFileURL(bundle).href
  );
  const base = readFileSync(
    fileURLToPath(new URL('../docker/Dockerfile', import.meta.url)),
    'utf8',
  );
  const contexts = {};
  for (const architecture of ['x86_64', 'aarch64']) {
    const dir = resolve(out, architecture);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const context = sandboxImageContext(base, architecture);
    writeSandboxImageContext(dir, context);
    contexts[architecture] = { dir, recipe: context.recipe };
  }
  writeFileSync(1, `${JSON.stringify(contexts)}\n`);
} finally {
  rmSync(bundleDir, { recursive: true, force: true });
}
