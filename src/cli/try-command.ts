/**
 * ABOUTME: The `try` command: `run --from error-tracking` with the flags `run --from` takes (parseTryArgs), its lines
 * naming `try` rather than `run --from`.
 */
import { parseTryArgs } from './args';
import type { CliContext } from './main';
import { runOrTry } from './run-command';

/** `agentpicks try`: runs `run --from error-tracking` with the flags given. */
export async function tryCommand(
  argv: string[],
  ctx: CliContext,
): Promise<number> {
  return runOrTry(
    { kind: 'category', args: parseTryArgs(argv, ctx.io.env), tried: true },
    ctx,
  );
}
