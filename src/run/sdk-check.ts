/** ABOUTME: Install a pinned SDK in a fresh verifier and run the same local Node integration check without a network. */
import { SANDBOX_ROOT, script } from '../assets/script';
import { RUNTIME_PATH } from '../assets/static-scripts';
import { CHECK_RUNNER_PY, checkSpecJson } from '../assets/success-check';
import {
  CHECK_USER,
  DEPS_USER,
  PREPARE_VERIFIER_COMMAND,
} from '../assets/verifier-scripts';
import { SUCCESS_CHECK_LIMIT_SEC } from '../catalogue/success-checks';
import { docker, type DockerSandbox } from '../sandbox/docker';
import type { Sandbox } from '../sandbox/provider';
import { digest, type SdkPackage } from './sdk-package';
import { checkPhaseResultSchema } from './success-check';

const app = '/work/app';
const root = SANDBOX_ROOT + '/sdk';
const install = `set -e
cd ${app}
base64 -d ${root}/package.b64 > sdk.tgz
mkdir node_modules
chown ${DEPS_USER} node_modules
setpriv --reuid=${DEPS_USER} --regid=${DEPS_USER} --clear-groups env -i HOME=/tmp PATH=${RUNTIME_PATH} npm ci --ignore-scripts --no-fund --no-audit --fetch-retries=0
`;

// Read the installed tree independently of npm's exit status. The script imports no SDK code.
const verify = script`import {createHash} from 'node:crypto';
import {readFileSync,lstatSync,readdirSync} from 'node:fs';
import {deepStrictEqual,equal} from 'node:assert/strict';
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const {name,version,integrity,files}=read('expected.json');
const dir='node_modules/'+name;
const installed=read('node_modules/.package-lock.json').packages[dir];
equal(installed.version,version);
equal(installed.integrity,integrity);
const hash=(file,algorithm)=>createHash(algorithm).update(readFileSync(file));
equal('sha512-'+hash('sdk.tgz','sha512').digest('base64'), integrity);
const manifest=read(dir+'/package.json');
equal(manifest.name,name);
equal(manifest.version,version);
const actual=new Map();
function scan(path){
  const stat=lstatSync(path);
  if(stat.isDirectory()){
    for(const entry of readdirSync(path)){
      if(path===dir && entry==='node_modules') continue;
      scan(path+'/'+entry);
    }
  }else{
    equal(stat.isFile(),true);
    actual.set(path.slice(dir.length+1),hash(path,'sha256').digest('hex'));
  }
}
scan(dir);
deepStrictEqual(actual,new Map(files));
`;

// Only the boolean goes to descriptor 3. Ordinary output and files the SDK creates aren't verdicts.
const probe = script`import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import check from './check.mjs';
const {name}=JSON.parse(readFileSync('expected.json','utf8'));
const url=import.meta.resolve(name);
if(!fileURLToPath(url).startsWith(process.cwd()+'/node_modules/'+name+'/')) throw Error();
const result=await check(await import(url));
if(typeof result!=='boolean') process.exit(2);
writeFileSync(3,String(result));
// A client or local stub may still have a socket or timer open.
process.exit(0);
`;

// A successful process with no answer (including an early exit) is incomplete.
const command = script`answer=$(node probe.mjs 3>&1 >&2) || exit 2
case "$answer" in
  true) exit 0 ;;
  false) exit 1 ;;
  *) exit 2 ;;
esac
`;

export class SdkCheckError extends Error {}

export async function checkSdk(
  box: Sandbox,
  sdk: SdkPackage,
  check: string,
  signal: AbortSignal,
  runDocker = docker,
) {
  const { name, version, packages } = sdk.pin;
  const key = 'node_modules/' + name;
  const { integrity } = sdk;
  const exec = async (command: string, reason: string, timeoutSec = 60) => {
    signal.throwIfAborted();
    const result = await box.exec(command, { timeoutSec, signal });
    if (result.exitCode !== 0) throw new SdkCheckError(reason);
    return result.stdout;
  };
  const verifier = box as DockerSandbox;
  const network = verifier.relayContext()?.network;
  const image = await verifier.imageDigest();
  if (!network || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw new SdkCheckError('Missing sandbox identity');
  await exec(
    'mkdir -p /work\n' + PREPARE_VERIFIER_COMMAND,
    'Verifier setup failed',
  );
  const lock = {
    lockfileVersion: 3,
    packages: {
      ...packages,
      [key]: {
        ...sdk.pin.entry,
        resolved: 'file:sdk.tgz',
        integrity,
      },
    },
  };
  const spec = checkSpecJson(
    {
      steps: [{ kind: 'other', command }],
      dependsOn: [{ path: 'check.mjs' }, { path: 'probe.mjs' }],
    },
    undefined,
    undefined,
    { user: CHECK_USER, env: { PATH: RUNTIME_PATH } },
  );
  const inputs = {
    [root + '/package.b64']: sdk.tarball.toString('base64'),
    [root + '/runner.py']: CHECK_RUNNER_PY,
    [root + '/check.json']: spec,
    [root + '/verify.mjs']: verify,
    [app + '/package.json']: JSON.stringify({
      private: true,
      dependencies: { [name]: version },
    }),
    [app + '/package-lock.json']: JSON.stringify(lock),
    [app + '/expected.json']: JSON.stringify({
      name,
      version,
      integrity,
      files: [...sdk.files],
    }),
    [app + '/probe.mjs']: probe,
    [app + '/check.mjs']: check,
  };
  for (const [path, content] of Object.entries(inputs)) {
    signal.throwIfAborted();
    await box.writeFile(path, content);
  }
  await exec(install, 'npm ci failed', 300);
  const disconnected = await runDocker(
    ['network', 'disconnect', network, box.id],
    { timeoutMs: 30_000, signal },
  );
  if (disconnected.exitCode !== 0)
    throw new SdkCheckError('Could not disconnect the verifier network');
  await exec(
    `cd ${app} && ${SANDBOX_ROOT}/node/bin/node ${root}/verify.mjs`,
    'Installed SDK differs from the pinned package',
  );
  const stdout = await exec(
    `set -e
env -i PATH=${RUNTIME_PATH} CI=1 python3 -I ${root}/runner.py ${root} ${app}
cat ${root}/runner.json`,
    'Check runner failed',
    SUCCESS_CHECK_LIMIT_SEC + 30,
  );
  const result = checkPhaseResultSchema.parse(JSON.parse(stdout));
  if (
    !(
      (result.status === 'passed' && result.exitCode === 0) ||
      (result.status === 'failed' && result.exitCode === 1)
    ) ||
    result.hashes?.['check.mjs'] !== digest(check) ||
    result.hashes['probe.mjs'] !== digest(probe)
  )
    throw new SdkCheckError(
      result.status === 'timed_out'
        ? 'Check timed out'
        : 'Expected a completed SDK import and a boolean check result',
    );
  return { image, passed: result.status === 'passed' };
}
