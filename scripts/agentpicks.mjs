#!/usr/bin/env node
/** ABOUTME: Builds the workspace CLI on first use. Packed installs run the bundle directly. */
import { existsSync } from 'node:fs';

if (!existsSync(new URL('../dist/cli.js', import.meta.url))) {
  await import('./build.mjs');
}

await import('../dist/cli.js');
