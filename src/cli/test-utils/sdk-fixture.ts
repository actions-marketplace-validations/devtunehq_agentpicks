/** ABOUTME: Local npm release pins and packages for the comparison tests. No registry needed. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { tempDirFixture } from './cli-harness';

export const args = [
  'compare-sdk',
  '--package',
  '@example/sdk',
  '--baseline',
  'base',
  '--check',
  'check.mjs',
  '--json',
];
export const check = 'export default sdk => sdk.twice(3) === 6';

export function sdkFixture() {
  const tmp = tempDirFixture('sdk-check-');
  function pack(
    dir: string,
    version = '1.0.0',
    overrides: Record<string, unknown> = {},
    files: Record<string, string> = {},
  ) {
    const name = '@example/sdk';
    tmp.write(
      dir + '/package/package.json',
      JSON.stringify({ name, version, main: 'dist/index.js', ...overrides }),
    );
    tmp.write(dir + '/package/dist/index.js', 'exports.twice = n => n * 2');
    for (const [path, text] of Object.entries(files))
      tmp.write(dir + '/package/' + path, text);
    const path = tmp.path(dir, 'sdk.tgz');
    execFileSync('tar', ['-czf', path, '-C', tmp.path(dir), 'package']);
    const integrity =
      'sha512-' +
      createHash('sha512').update(readFileSync(path)).digest('base64');
    tmp.write(
      dir + '/package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { [name]: version } },
          ['node_modules/' + name]: {
            version,
            integrity,
            resolved:
              'https://registry.npmjs.org/@example/sdk/-/sdk-' +
              version +
              '.tgz',
          },
        },
      }),
    );
    return integrity;
  }
  return { ...tmp, pack };
}
