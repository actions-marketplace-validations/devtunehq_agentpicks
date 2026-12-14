/**
 * ABOUTME: The Antigravity CLI's pinned install and headless launch. `modelProvider: "gemini"` puts the CLI on a Gemini
 * API key instead of a Google sign-in. Hosted runs reach the Gemini API only through DevTune's model proxy:
 * `GOOGLE_GEMINI_BASE_URL` points it at the proxy and the run's token is its `GEMINI_API_KEY`. A self-run passes the
 * customer's own `GEMINI_API_KEY`, and their `GOOGLE_GEMINI_BASE_URL` when they set one.
 */
import { script } from '../assets/script';
import { ANTIGRAVITY_LOCK } from './antigravity-lock';

/**
 * Downloads the tarball a pin set names, refuses it unless its size and SHA-256 match the pin, and links its binary as
 * `agy`.
 */
export function installAntigravityScript(build: {
  url: string;
  size: number;
  sha256: string;
}) {
  return `#!/usr/bin/env bash
set -euo pipefail
S=/opt/agent-picks
mkdir -p $S/antigravity
curl -fsSL --proto '=https' -o $S/antigravity/agy.tar.gz '${build.url}'
test "$(wc -c < $S/antigravity/agy.tar.gz | tr -d ' ')" = ${build.size}
echo '${build.sha256}  '$S/antigravity/agy.tar.gz | sha256sum -c - >/dev/null
tar -xzf $S/antigravity/agy.tar.gz -C $S/antigravity antigravity
rm $S/antigravity/agy.tar.gz
chmod 0755 $S/antigravity/antigravity
ln -sf $S/antigravity/antigravity $S/node/bin/agy
`;
}

/** install-antigravity.sh for this code's Antigravity CLI. */
export const INSTALL_ANTIGRAVITY_SH =
  installAntigravityScript(ANTIGRAVITY_LOCK);

/**
 * run-agent.sh owns the session, timeout and artifact collection around this command. Approvals are off
 * (\`--dangerously-skip-permissions\`), as every agent runs unattended in its own sandbox. The setting is passed for
 * this session only, and the CLI's own updater is off so the pinned binary is the one that runs. A model of `default`
 * leaves the CLI on its own default.
 */
export const RUN_ANTIGRAVITY_SH = script`#!/usr/bin/env bash
set -euo pipefail
MODEL="$\{1:?model}"; PROMPT_FILE="$\{2:?prompt file}"
: "$\{GEMINI_API_KEY:?}"
export AGY_CLI_DISABLE_AUTO_UPDATE=1
if [ "$MODEL" = default ]; then set --; else set -- --model "$MODEL"; fi
exec agy -p "$(cat "$PROMPT_FILE")" --output-format stream-json --dangerously-skip-permissions \
  --settings '{"modelProvider":"gemini"}' "$@" < /dev/null
`;

/**
 * `agy -p` can exit zero on a failed turn; this names how a run that did not succeed ended, from the stream's last
 * `result` record, or that the stream never wrote one. Hosted runs and self-runs both judge it.
 */
export function antigravityTranscriptError(text: string): string | null {
  const end = text
    .split('\n')
    .flatMap((line) => {
      const record = parseRecord(line);
      return record?.event === 'result' && isRecord(record.result)
        ? [record.result]
        : [];
    })
    .at(-1);
  if (!end) return 'Antigravity CLI transcript did not settle';
  if (end.status === 'SUCCESS') return null;
  const error = typeof end.error === 'string' ? end.error : null;
  return `Antigravity CLI stopped: ${String(end.status)}${error ? `: ${error}` : ''}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One JSON object line, or null for a line cut off when the agent was stopped. */
function parseRecord(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Extends only the Antigravity CLI's setup. */
export function antigravitySetupScript(base: string): string {
  return base.replace(
    't1=$(date +%s)',
    () => '. $S/install-antigravity.sh\nt1=$(date +%s)',
  );
}

/** Extends only the Antigravity CLI's launch, retaining the common timeout, session and collector. */
export function antigravityRunScript(base: string): string {
  return base.replace(
    'else\n  printenv OPENAI_API_KEY',
    () => `elif [ "$AGENT" = agy ]; then
  setsid -w bash $S/agent-session.sh $S/agent.sid timeout "$TIMEOUT" bash $S/run-antigravity.sh "$MODEL" "$PROMPT_FILE" > $OUT/transcript.jsonl 2> $OUT/agent.err
  code=$?
else
  printenv OPENAI_API_KEY`,
  );
}
