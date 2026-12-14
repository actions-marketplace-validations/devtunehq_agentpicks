/**
 * ABOUTME: Muse Code's pinned install and headless launch. A hosted run reaches its model only through DevTune's model
 * proxy, which decides its models and gives it its base URL (`AGENT_PICKS_MUSE_BASE_URL`). A self-run reaches Meta
 * directly on the customer's own sign-in (`RUN_MUSE_SELF_RUN_SH`), with no DevTune address.
 */
import { SANDBOX_ROOT, script } from '../assets/script';
import { MUSE_CODE_LOCK } from './muse-code-lock';

/**
 * Where a self-run writes the customer's Muse Code sign-in: `auth.json` in the config home RUN_MUSE_SELF_RUN_SH sets,
 * under the muse-home the after-check deletes.
 */
export const MUSE_CODE_SELF_RUN_AUTH_PATH = `${SANDBOX_ROOT}/muse-home/config/muse/auth.json`;

/** Downloads the binary a pin set names and refuses it unless its size and SHA-256 match the pin. */
export function installMuseCodeScript(build: {
  url: string;
  size: number;
  sha256: string;
}) {
  return `#!/usr/bin/env bash
set -euo pipefail
S=/opt/agent-picks
mkdir -p $S/muse-code $S/muse-home
curl -fsSL --proto '=https' -o $S/muse-code/muse.download '${build.url}'
test "$(wc -c < $S/muse-code/muse.download | tr -d ' ')" = ${build.size}
echo '${build.sha256}  '$S/muse-code/muse.download | sha256sum -c - >/dev/null
chmod 0755 $S/muse-code/muse.download
mv $S/muse-code/muse.download $S/muse-code/muse
ln -sf $S/muse-code/muse $S/node/bin/muse
`;
}

/** install-muse-code.sh for this code's Muse Code. */
export const INSTALL_MUSE_CODE_SH = installMuseCodeScript(MUSE_CODE_LOCK);

/**
 * run-agent.sh owns the session, timeout and artifact collection around this command. Approvals and Muse Code's own
 * OS sandbox are off (\`--yolo\`), as every agent runs unattended in its own sandbox; no session log is kept.
 */
export const RUN_MUSE_SH = script`#!/usr/bin/env bash
set -euo pipefail
MODEL="$\{1:?model}"; PROMPT_FILE="$\{2:?prompt file}"
exec muse exec --json --yolo --no-session-log --base-url "$\{AGENT_PICKS_MUSE_BASE_URL:?}" \
  --model "$MODEL" --prompt-file "$PROMPT_FILE" < /dev/null
`;

/**
 * A self-run's launch: Meta's default address, the customer's sign-in in a config home of its own (or META_API_KEY,
 * which Muse Code prefers), and a model of `default` leaving the CLI on its own default. Otherwise as RUN_MUSE_SH.
 */
export const RUN_MUSE_SELF_RUN_SH = script`#!/usr/bin/env bash
set -euo pipefail
MODEL="$\{1:?model}"; PROMPT_FILE="$\{2:?prompt file}"
H=/opt/agent-picks/muse-home
export XDG_CONFIG_HOME=$H/config XDG_DATA_HOME=$H/data XDG_CACHE_HOME=$H/cache XDG_STATE_HOME=$H/state
if [ "$MODEL" = default ]; then set --; else set -- --model "$MODEL"; fi
exec muse exec --json --yolo --no-session-log "$@" --prompt-file "$PROMPT_FILE" < /dev/null
`;

/**
 * `muse exec` exits zero only when its turn completed; this names how a run that did not complete ended, from the
 * stream's last `run.terminal.*` record, or that the stream never wrote one. Hosted runs and self-runs both judge it.
 */
export function museCodeTranscriptError(text: string): string | null {
  const terminal = text
    .split('\n')
    .flatMap((line) => {
      const record = parseRecord(line);
      return typeof record?.payload_type === 'string' &&
        record.payload_type.startsWith('run.terminal.')
        ? [isRecord(record.payload) ? record.payload : {}]
        : [];
    })
    .at(-1);
  if (!terminal) return 'Muse Code transcript did not settle';
  if (terminal.terminal === 'completed') return null;
  const reason = typeof terminal.reason === 'string' ? terminal.reason : null;
  return `Muse Code stopped: ${String(terminal.terminal)}${reason ? `: ${reason}` : ''}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One JSON object line, or null for a blank line or one cut off when the agent was stopped. */
function parseRecord(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Extends only Muse Code's setup. */
export function museCodeSetupScript(base: string): string {
  return base.replace(
    't1=$(date +%s)',
    () => '. $S/install-muse-code.sh\nt1=$(date +%s)',
  );
}

/** Extends only Muse Code's launch, retaining the common timeout, session and collector. */
export function museCodeRunScript(base: string): string {
  return base.replace(
    'else\n  printenv OPENAI_API_KEY',
    () => `elif [ "$AGENT" = muse ]; then
  setsid -w bash $S/agent-session.sh $S/agent.sid timeout "$TIMEOUT" bash $S/run-muse.sh "$MODEL" "$PROMPT_FILE" > $OUT/transcript.jsonl 2> $OUT/agent.err
  code=$?
else
  printenv OPENAI_API_KEY`,
  );
}
