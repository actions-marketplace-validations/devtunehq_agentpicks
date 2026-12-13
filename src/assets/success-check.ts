/**
 * ABOUTME: The success check's in-sandbox runner: check.sh, which runs a test app's default check and the customer's
 * check command once per phase (`baseline` on a throwaway copy of the untouched app before the agent starts, `after`
 * on the tree the agent left) behind its own logging proxy and with no agent credential, and runner.py, which runs the
 * default steps under one time limit and then the command under its own, and records both results and the hashes of
 * the files the check depends on (`dependsOn`). Written into the sandbox when a check starts, never with the run's other
 * assets, so no environment's fingerprint covers it.
 */
import {
  type DefaultSuccessCheck,
  SUCCESS_CHECK_LIMIT_SEC,
  SUCCESS_CHECK_VERSION,
} from '../catalogue/success-checks';
import { SANDBOX_ROOT, script } from './script';
import { LOGGER_PY } from './static-scripts';

export type SuccessCheckPhase = 'baseline' | 'after';

/** Where the check's scripts live in the sandbox, outside `out/`, which the agent's artifacts are read from. */
export const CHECK_ROOT = `${SANDBOX_ROOT}/check`;

/** One phase's directory: its spec, result, output (the default steps' in output.log, the command's in custom.log) and proxy logs. */
export const checkDir = (phase: SuccessCheckPhase) => `${CHECK_ROOT}/${phase}`;

/**
 * Seconds a phase can take beyond its steps' limit: copying the untouched app for the baseline, starting and stopping
 * the proxy, and removing the copy.
 */
export const CHECK_OVERHEAD_SEC = 120;

/**
 * The agent CLIs' own config and auth files, under the sandbox user's home and the run's agent homes: Claude Code's,
 * the auth file `codex login --with-api-key` writes, and the Codex, Pi, Muse Code and OpenCode homes the runner sets, and the Antigravity CLI's `~/.gemini`.
 * Deleted before the after-check, so no file the check can read holds a key or the model proxy token.
 */
export const AGENT_CREDENTIAL_PATHS = [
  '"$HOME/.claude"',
  '"$HOME/.claude.json"',
  '"$HOME"/.claude.json.*',
  '"$HOME/.config/claude"',
  '"$HOME/.codex"',
  '"$HOME/.local/share/opencode"',
  '"$HOME/.config/opencode"',
  '"$HOME/.gemini"',
  `${SANDBOX_ROOT}/codex-home`,
  `${SANDBOX_ROOT}/pi-home`,
  `${SANDBOX_ROOT}/muse-home`,
  `${SANDBOX_ROOT}/opencode-home`,
];

/**
 * `bash check.sh <baseline|after> [nonce]`: runs one phase at most once per sandbox (a repeated start exits) and ends
 * by writing `result.json`, after the proxy has stopped and the baseline's copy is gone, so a result means nothing of
 * the check is left running. An after phase's result carries its start's nonce, given only on this command line.
 * The nonce stops a `result.json`, `runner.json` or gate written before the check started, by the agent or a
 * process it left running. It does not stop the agent, root in the sandbox, from replacing the check's runtime (its
 * python3, mitmdump or bash), which sees the nonce, so an after phase runs in a fresh verifier sandbox instead, with
 * no nonce: a self-run's in `runVerifiedCheck`, a hosted run's as its own durable steps. Only a hosted after phase
 * started before verifiers still runs in the agent's sandbox. The steps run under `env -i` with only the runtime, CA and proxy settings: no variable
 * of the agent's reaches them, but in the after phase each test key AGENT_PICKS_CHECK_KEYS names, whose value is the
 * placeholder the agent saw. Before the after-check, the agent's session is stopped and its credential files are
 * deleted. AGENT_PICKS_CHECK_ROOT, AGENT_PICKS_APP and AGENT_PICKS_CHECK_PYTHON override the paths, and
 * AGENT_PICKS_CHECK_NO_PROXY skips the proxy and AGENT_PICKS_CHECK_PROXY_PORT moves the port the steps are sent to,
 * for tests only. NODE_USE_ENV_PROXY has Node's native fetch use the proxy settings, which it otherwise ignores.
 */
export const CHECK_SH = [
  script`#!/usr/bin/env bash
set -uo pipefail
PHASE="$\{1:?baseline|after}"; NONCE="$\{2:-}"
S=/opt/agent-picks
ROOT="$\{AGENT_PICKS_CHECK_ROOT:-$S/check}"; C="$ROOT/$PHASE"; APP="$\{AGENT_PICKS_APP:-/work/app}"
PY="$\{AGENT_PICKS_CHECK_PYTHON:-$S/python/bin/python3}"
export HOME="$\{HOME:-/root}"
mkdir -p "$C"
mkdir "$C/.started" 2>/dev/null || exit 0
fail() { printf '{"status":"error","reason":"%s"%s}\n' "$1" "$\{NONCE:+,\"nonce\":\"$NONCE\"}" > "$C/result.json.tmp" && mv "$C/result.json.tmp" "$C/result.json"; }
if [ "$PHASE" = after ]; then
  # Whatever the agent left running holds its environment, the token included, readable in /proc.
  [ -f $S/stop-agent.sh ] && bash $S/stop-agent.sh $S/agent.sid >/dev/null 2>&1`,
  `  rm -rf ${AGENT_CREDENTIAL_PATHS.join(' ')}`,
  script`  WORK="$APP"
else
  # The untouched app is copied, so nothing the build writes reaches the tree the agent starts in.
  WORK="$C/app"
  rm -rf "$WORK"
  cp -a "$APP" "$WORK" || { rm -rf "$WORK"; fail copy; exit 0; }
fi
CP="$\{AGENT_PICKS_CHECK_PROXY_PORT:-18081}"
MITM=
if [ -z "$\{AGENT_PICKS_CHECK_NO_PROXY:-}" ]; then
  $S/bin/mitmdump --set confdir=$S/mitm --set ssl_verify_upstream_trusted_ca=$S/bundle.pem --set listen_host=127.0.0.1 -p "$CP" -q -s "$C/logger.py" > "$C/mitm.log" 2>&1 &
  MITM=$!
  up=
  for i in $(seq 1 40); do (exec 3<>/dev/tcp/127.0.0.1/$CP) 2>/dev/null && { up=1; break; }; sleep 0.25; done
  if [ -z "$up" ]; then kill $MITM 2>/dev/null; [ "$PHASE" = baseline ] && rm -rf "$WORK"; fail proxy; exit 0; fi
fi
P=http://127.0.0.1:$CP
# A use run's test keys, after the agent only: the placeholders the agent saw, never a key, which the relay adds.
KEYS=()
if [ "$PHASE" = after ]; then
  for k in $\{AGENT_PICKS_CHECK_KEYS:-}; do
    case "$k" in [A-Z]*) ;; *) continue ;; esac
    case "$k" in *[!A-Z0-9_]*) continue ;; esac
    [ -n "$\{!k+x}" ] && KEYS+=("$k=$\{!k}")
  done
fi
env -i HOME="$HOME" USER="$\{USER:-}" LANG=C.UTF-8 TERM=dumb PATH=/usr/local/bin:/usr/bin:/bin \
  HTTPS_PROXY=$P HTTP_PROXY=$P https_proxy=$P http_proxy=$P NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
  NODE_EXTRA_CA_CERTS=$S/mitm/mitmproxy-ca-cert.pem SSL_CERT_FILE=$S/bundle.pem REQUESTS_CA_BUNDLE=$S/bundle.pem \
  CURL_CA_BUNDLE=$S/bundle.pem NPM_CONFIG_CAFILE=$S/bundle.pem GIT_SSL_CAINFO=$S/bundle.pem PIP_CERT=$S/bundle.pem \
  AWS_CA_BUNDLE=$S/bundle.pem NODE_USE_SYSTEM_CA=1 NODE_USE_ENV_PROXY=1 CI=1 NEXT_TELEMETRY_DISABLED=1 \
  "$\{KEYS[@]}" "$PY" -I "$ROOT/runner.py" "$C" "$WORK" "$NONCE"
[ -n "$MITM" ] && { kill $MITM 2>/dev/null; wait $MITM 2>/dev/null; }
# Once the proxy has stopped writing, only its refused requests' hosts and statuses join the result.
[ -f "$C/runner.json" ] && "$PY" -I "$ROOT/runner.py" --refused "$C"
[ "$PHASE" = baseline ] && rm -rf "$WORK"
if [ -f "$C/runner.json" ]; then mv "$C/runner.json" "$C/result.json"; else fail runner; fi
`,
].join('\n');

/** At most this many distinct refused hosts and statuses are kept from a phase's proxy log; runner.py holds the same number. */
export const CHECK_REFUSED_CAP = 50;

/**
 * `python3 runner.py <phase-dir> <app-dir> [nonce]`: hashes the files in check.json's dependsOn, then runs its steps
 * in order from the app's root, each in its own process group, stopping at the first failure or when the whole check
 * passes its limit, and killing each step's group when it ends. As the runner, a step runs through a login shell, for
 * the pinned runtimes. When check.json names a `user` (a self-run's verifier sandbox), a step runs as that user with
 * only its group, through a shell that reads no startup file, with check.json's `env` (the runtimes' PATH among it)
 * and a new home; once it ends, every process the user has is killed, and that home and the user's temporary files are
 * deleted. A spec with the customer's command (`custom`) runs it next, whatever the steps did, the same way into
 * custom.log under its own limit. Writes runner.json: the status, the last step's exit code and duration, the failing step's kind and the byte
 * in output.log where its own output starts, and the hashes; with a command, also its own result (`custom`: status,
 * exit code, duration and the byte in custom.log where its output starts), the size the proxy log had when it
 * started (`customRequestsAt`) and when it started on the sandbox's clock (`customStartedAt`, milliseconds since the
 * epoch), and the nonce it was given, if any.
 *
 * `python3 runner.py --refused <phase-dir>`: reads the phase's whole proxy log and adds to runner.json the host and
 * status of each 401 or 403, distinct and capped, and nothing else of the request: its path and query, which can
 * carry a token, stay in the sandbox. With a command, the requests logged from the moment it started are its own
 * (`customRefused`) and only those before are the default steps' (`refused`): the proxy appends each request and
 * closes the log before the response reaches the step that made it, so none of a finished step's lands after it.
 */
export const CHECK_RUNNER_PY = script`import hashlib, json, os, signal, subprocess, sys, time

if sys.argv[1] == "--refused":
    C = sys.argv[2]
    path = os.path.join(C, "runner.json")
    with open(path) as f:
        result = json.load(f)
    at = result.get("customRequestsAt")
    refused, custom_refused = [], []
    try:
        with open(os.path.join(C, "requests.jsonl"), "rb") as log:
            offset = 0
            for raw in log:
                start, offset = offset, offset + len(raw)
                try:
                    request = json.loads(raw.decode("utf-8", errors="replace"))
                except ValueError:
                    continue
                if not isinstance(request, dict):
                    continue
                host, status = request.get("host"), request.get("status")
                if isinstance(host, str) and type(status) is int and status in (401, 403):
                    entry = {"host": host.lower()[:253], "status": status}
                    into = custom_refused if type(at) is int and start >= at else refused
                    if entry not in into and len(into) < 50:
                        into.append(entry)
    except OSError:
        pass
    result["refused"] = refused
    if type(at) is int:
        result["customRefused"] = custom_refused
    with open(path + ".tmp", "w") as f:
        json.dump(result, f)
    os.rename(path + ".tmp", path)
    sys.exit(0)

C, WORK = sys.argv[1], sys.argv[2]
NONCE = sys.argv[3] if len(sys.argv) > 3 else ""
spec = json.load(open(os.path.join(C, "check.json")))
STEP_USER = spec.get("user")
SHELL = ["bash", "-lc"]
if STEP_USER:
    import pwd, shutil, tempfile
    STEP = pwd.getpwnam(STEP_USER)
    # A step reads no startup file, and its PATH and the rest of check.json's env are set here, so nothing an install
    # or an earlier step wrote runs in it; the runner, and the proxy before it, keep root's home.
    SHELL = ["bash", "--noprofile", "--norc", "-c"]
    STEP_ENV = {**os.environ, **spec.get("env", {}), "USER": STEP_USER, "LOGNAME": STEP_USER}


def subreaper():
    """Makes this process a child subreaper (Linux), so a step's orphaned processes become its children rather than
    PID 1's, which in the local sandbox is sleep and reaps nothing. False where it can't, and the runner goes on."""
    try:
        import ctypes
        return ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
    except (ImportError, OSError, AttributeError):
        return False


ADOPTS = subreaper()


def digest(dep):
    try:
        with open(os.path.join(WORK, dep["path"]), "rb") as f:
            data = f.read()
    except OSError:
        return None
    if "key" not in dep:
        return hashlib.sha256(data).hexdigest()
    try:
        value = json.loads(data)
        for part in dep["key"].split("."):
            value = value.get(part) if isinstance(value, dict) else None
    except ValueError:
        return "unparsed:" + hashlib.sha256(data).hexdigest()
    return None if value is None else hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def reap(p):
    """Reaps p through p.poll(), so Popen records its exit code. Once p has exited, every other child is one the
    runner adopted as a subreaper, so it reaps those that have exited too. While p runs, its group is alive anyway."""
    if p.poll() is None or not ADOPTS:
        return
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0] == 0:
                return
        except ChildProcessError:
            return


def stop(p):
    """Stops p's process group: SIGTERM, up to 2 seconds for it to exit, then SIGKILL. Reaps p, and the processes the
    runner adopted, while it waits, so exited members don't keep the group alive as zombies."""
    for sig, wait in ((signal.SIGTERM, 2.0), (signal.SIGKILL, 0)):
        try:
            os.killpg(p.pid, sig)
        except ProcessLookupError:
            return
        end = time.monotonic() + wait
        while time.monotonic() < end:
            reap(p)
            try:
                os.killpg(p.pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.1)


def clear(home):
    """Kills every process the step user has left, wherever it went, and deletes its home and its files in the shared
    temporary directories, so nothing of one step's reaches the next."""
    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups([])
            os.setgid(STEP.pw_gid)
            os.setuid(STEP.pw_uid)
            # Every process of the user's but this one (Linux).
            os.kill(-1, signal.SIGKILL)
        finally:
            os._exit(0)
    os.waitpid(pid, 0)
    # The killed processes the runner adopted, reaped once they have exited, for at most 2 seconds.
    end = time.monotonic() + 2.0
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0] == 0:
                if time.monotonic() > end:
                    break
                time.sleep(0.05)
        except ChildProcessError:
            break
    shutil.rmtree(home, ignore_errors=True)
    subprocess.run(["find", "/tmp", "/var/tmp", "/dev/shm", "-xdev", "-user", STEP_USER, "-delete"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def run(command, log, deadline):
    """Runs one command into log until deadline: its exit code (None past the deadline), whether it timed out, its
    duration and the byte in log where its own output starts, past its $ command line. As check.json's user, the
    command gets a new home of its own, and once it ends, clear() takes away what it left."""
    log.write(("$ " + command + "\n").encode())
    log.flush()
    output_start = os.fstat(log.fileno()).st_size
    started = time.monotonic()
    home, as_user = None, {}
    if STEP_USER:
        home = tempfile.mkdtemp(prefix=STEP_USER + "-", dir="/home")
        os.chown(home, STEP.pw_uid, STEP.pw_gid)
        as_user = {"user": STEP.pw_uid, "group": STEP.pw_gid, "extra_groups": [], "env": {**STEP_ENV, "HOME": home}}
    p = subprocess.Popen(SHELL + [command], cwd=WORK, stdin=subprocess.DEVNULL,
                         stdout=log, stderr=subprocess.STDOUT, start_new_session=True, **as_user)
    try:
        code = p.wait(timeout=max(deadline - started, 0.001))
        timed_out = False
    except subprocess.TimeoutExpired:
        code, timed_out = None, True
    stop(p)
    p.wait()
    if home:
        clear(home)
    return code, timed_out, round((time.monotonic() - started) * 1000), output_start


hashes = {d["path"] + ("#" + d["key"] if "key" in d else ""): digest(d) for d in spec["dependsOn"]}
deadline = time.monotonic() + spec["limitSec"]
result = {"status": "passed", "exitCode": None, "durationMs": None, "failedStep": None, "steps": []}
with open(os.path.join(C, "output.log"), "wb") as log:
    for step in spec["steps"]:
        code, timed_out, ms, output_start = run(step["command"], log, deadline)
        result["steps"].append({"kind": step["kind"], "exitCode": code, "durationMs": ms})
        result["exitCode"], result["durationMs"] = code, ms
        if timed_out or code != 0:
            result["status"] = "timed_out" if timed_out else "failed"
            result["failedStep"] = step["kind"]
            result["failedOutputStart"] = output_start
            break
result["totalMs"] = sum(s["durationMs"] for s in result["steps"])
result["hashes"] = hashes
custom = spec.get("custom")
if custom:
    try:
        result["customRequestsAt"] = os.path.getsize(os.path.join(C, "requests.jsonl"))
    except OSError:
        result["customRequestsAt"] = 0
    result["customStartedAt"] = round(time.time() * 1000)
    with open(os.path.join(C, "custom.log"), "wb") as log:
        code, timed_out, ms, output_start = run(custom["command"], log, time.monotonic() + custom["limitSec"])
    result["custom"] = {"status": "timed_out" if timed_out else "passed" if code == 0 else "failed",
                        "exitCode": code, "durationMs": ms, "outputStart": output_start}
if NONCE:
    result["nonce"] = NONCE
with open(os.path.join(C, "runner.json.tmp"), "w") as f:
    json.dump(result, f)
os.rename(os.path.join(C, "runner.json.tmp"), os.path.join(C, "runner.json"))
`;

/** The run's logging proxy addon, writing this phase's requests to its own logs instead of the agent's. */
export function checkLoggerPy(phase: SuccessCheckPhase): string {
  const logs = ['requests.jsonl', 'requests-started.jsonl', 'llm-usage.jsonl'];
  let text = LOGGER_PY;
  for (const name of logs) {
    const from = `"${SANDBOX_ROOT}/out/${name}"`;
    if (!text.includes(from))
      throw new Error(`logger.py no longer writes ${name}`);
    text = text.replaceAll(from, `"${checkDir(phase)}/${name}"`);
  }
  return text;
}

/** The runner version a phase records and the time limit it runs its steps under. */
export interface SuccessCheckLimits {
  version: string;
  limitSec: number;
}

/** This runner's version and limit, which a phase runs under unless its run pinned others. */
export const SUCCESS_CHECK_LIMITS: SuccessCheckLimits = {
  version: SUCCESS_CHECK_VERSION,
  limitSec: SUCCESS_CHECK_LIMIT_SEC,
};

/**
 * The customer's check command as a phase runs it: one bash command line from the app's root, after the default steps,
 * under its own time limit in seconds.
 */
export interface CustomSuccessCheck {
  command: string;
  limitSec: number;
}

/** The user a check's steps run as when they don't run as the runner, and the variables they get beside its own. */
export interface StepUser {
  user: string;
  env: Record<string, string>;
}

/**
 * What the check of one phase reads: its steps, what they depend on, its runner version and its limit, the
 * customer's command when the run has one, and the user its steps run as, with their variables, when they don't run
 * as the runner (`user` and `env`). A check with no command and no user reads exactly as it did before either existed.
 */
export function checkSpecJson(
  check: DefaultSuccessCheck,
  limits: SuccessCheckLimits = SUCCESS_CHECK_LIMITS,
  custom?: CustomSuccessCheck,
  stepUser?: StepUser,
): string {
  return JSON.stringify({
    version: limits.version,
    limitSec: limits.limitSec,
    steps: check.steps,
    dependsOn: check.dependsOn,
    ...(custom
      ? { custom: { command: custom.command, limitSec: custom.limitSec } }
      : {}),
    ...(stepUser ? { user: stepUser.user, env: stepUser.env } : {}),
  });
}

/** The files a phase's check writes into the sandbox before it starts, in order; `stepUser` runs its steps. */
export function successCheckAssets(
  check: DefaultSuccessCheck,
  phase: SuccessCheckPhase,
  limits: SuccessCheckLimits = SUCCESS_CHECK_LIMITS,
  custom?: CustomSuccessCheck,
  stepUser?: StepUser,
): { path: string; content: string }[] {
  return [
    { path: `${CHECK_ROOT}/check.sh`, content: CHECK_SH },
    { path: `${CHECK_ROOT}/runner.py`, content: CHECK_RUNNER_PY },
    { path: `${checkDir(phase)}/logger.py`, content: checkLoggerPy(phase) },
    {
      path: `${checkDir(phase)}/check.json`,
      content: checkSpecJson(check, limits, custom, stepUser),
    },
  ];
}

/**
 * The command that starts a phase, detached, and the provider's kill deadline for it: the default steps' `limitSec`
 * and the command's `customLimitSec`, run one after the other, plus the phase's overhead. `nonce` is an after
 * phase's start's, which the phase writes into its result (`successCheckNonce`).
 */
export function successCheckCommand(
  phase: SuccessCheckPhase,
  limitSec: number = SUCCESS_CHECK_LIMIT_SEC,
  customLimitSec = 0,
  nonce?: string,
) {
  return {
    command: `bash ${CHECK_ROOT}/check.sh ${phase}${nonce ? ` ${nonce}` : ''}`,
    timeoutSec: limitSec + customLimitSec + CHECK_OVERHEAD_SEC,
  };
}
