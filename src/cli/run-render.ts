/**
 * ABOUTME: Owns `agentpicks run`'s output while runs go: every line a run writes, its stages, its end and its upload,
 * goes through the run's view. One run at a time, a view is today's single status line (`runProgress`) and the
 * context's own `out` and `err`, so the output is unchanged. Several at a time on a terminal, a block holds one row per
 * running run, redrawn about once a second, whose label names the run's agent and stack, so a stage that names them
 * shows its short form (`NamedStage`'s `row`); a run's output prints above the block once it ends, a run at a time, and lines that come apart from it (`--verbose`
 * steps, its upload) print above the block as they come, prefixed `[k/N] `.
 * Several at a time anywhere else, every line a run writes is prefixed `[k/N] `, stage lines and heartbeats included,
 * with no carriage returns or escape codes.
 */
import type { CliContext } from './main';
import {
  clip,
  runProgress,
  STATUS_TICK_MS,
  type RunProgress,
  type StatusLine,
} from './run-progress';

/** Carriage return, then erase the whole line; then, for each row above, up a line and erase it. */
const CLEAR_LINE = '\r\x1b[2K';
const CLEAR_LINE_ABOVE = '\x1b[1A\x1b[2K';

/** Where one run writes. */
export interface RunView {
  out(line: string): void;
  err(line: string): void;
  progress: RunProgress;
  /** The run has ended: on a terminal, several at a time, prints its output above the block and drops its row. */
  done(): void;
}

export interface RunRenderer {
  /** Stages before any run starts, such as the sandbox image's pull or build: today's status line. */
  progress: RunProgress;
  /** Run `run` of the invocation's runs, `who` naming its agent and stack on its row. */
  view(run: number, who: string): RunView;
  /** Clears the block and shows nothing more on it. */
  stop(): void;
  /** An interrupt: as `stop`, and no stage started later shows. */
  cancel(): void;
}

/**
 * The renderer for `total` runs, `concurrency` at a time. `width` is the longest `who` any run passes, so the rows'
 * stages line up.
 */
export function runRenderer(
  ctx: Pick<CliContext, 'out' | 'err' | 'status'>,
  {
    concurrency,
    total,
    width,
  }: { concurrency: number; total: number; width: number },
): RunRenderer {
  const main = runProgress(ctx);
  if (concurrency <= 1)
    return {
      progress: main,
      view: () => ({
        out: ctx.out,
        err: ctx.err,
        progress: main,
        done: () => {},
      }),
      stop: main.stop,
      cancel: main.cancel,
    };
  const views: RunProgress[] = [];
  const prefixed =
    (run: number, write: (line: string) => void) => (text: string) => {
      for (const line of text.split('\n'))
        write(line ? `[${run}/${total}] ${line}` : `[${run}/${total}]`);
    };
  const block = ctx.status ? rowBlock(ctx.status) : null;
  const shutdown = (end: (progress: RunProgress) => void) => {
    block?.stop();
    end(main);
    for (const progress of views) end(progress);
  };
  return {
    progress: main,
    view(run, who) {
      if (!block) {
        const out = prefixed(run, ctx.out);
        const progress = runProgress({ out });
        views.push(progress);
        return {
          // A blank line separates one run's lines from the next only when they print together.
          out: (line) => {
            if (line) out(line);
          },
          err: prefixed(run, ctx.err),
          progress,
          done: () => {},
        };
      }
      const row = block.add(
        run,
        `  Run ${run} of ${total}  ${who.padEnd(width)}`,
      );
      const apart = {
        out: prefixed(run, (line) => block.above(() => ctx.out(line))),
        err: prefixed(run, (line) => block.above(() => ctx.err(line))),
      };
      const kept: { err: boolean; line: string }[] = [];
      let ended = false;
      const shown = runProgress({ out: apart.out, status: row });
      views.push(shown);
      // The row's label already names the agent and the stack.
      const progress: RunProgress = {
        ...shown,
        stage: (label) =>
          shown.stage(typeof label === 'string' ? label : label.row),
      };
      return {
        out: (line) => {
          if (ended) apart.out(line);
          else kept.push({ err: false, line });
        },
        err: (line) => {
          if (ended) apart.err(line);
          else kept.push({ err: true, line });
        },
        progress,
        done() {
          ended = true;
          block.remove(run);
          block.above(() => {
            for (const { err, line } of kept) (err ? ctx.err : ctx.out)(line);
          });
        },
      };
    },
    stop: () => shutdown((progress) => progress.stop()),
    cancel: () => shutdown((progress) => progress.cancel()),
  };
}

/**
 * Rows on the terminal below everything printed, one per running run, redrawn every `STATUS_TICK_MS`. Each row is
 * the run's label, then what its `runProgress` last drew, cut to the terminal's width.
 */
function rowBlock(status: StatusLine) {
  const rows = new Map<number, { label: string; text: string }>();
  let drawn = 0;
  let stopped = false;
  const clear = () => {
    if (drawn > 0)
      status.write(`${CLEAR_LINE}${CLEAR_LINE_ABOVE.repeat(drawn - 1)}`);
    drawn = 0;
  };
  const draw = () => {
    if (stopped) return;
    const columns = status.columns();
    // `runProgress` already fits each row's text beside its label; only a label longer than the terminal is cut.
    const lines = [...rows.values()].map(({ label, text }) =>
      columns && label.length + text.length > columns - 1
        ? clip(`${label}${text}`, columns - 1)
        : `${label}${text}`,
    );
    const erase =
      drawn > 0 ? `${CLEAR_LINE}${CLEAR_LINE_ABOVE.repeat(drawn - 1)}` : '';
    if (erase || lines.length > 0) status.write(`${erase}${lines.join('\n')}`);
    drawn = lines.length;
  };
  const timer = setInterval(draw, STATUS_TICK_MS);
  // The block never keeps the process alive.
  timer.unref?.();
  return {
    /** Adds run `run`'s row, as the status line its `runProgress` draws on. */
    add(run: number, label: string): StatusLine {
      const row = { label, text: '' };
      rows.set(run, row);
      return {
        write: (text) => {
          const was = row.text;
          row.text = text.startsWith(CLEAR_LINE)
            ? text.slice(CLEAR_LINE.length)
            : text;
          // A row that was blank, as a stage starts or after a line printed above, shows again without waiting a tick.
          if (!was && row.text) draw();
        },
        columns: () => {
          const columns = status.columns();
          return columns === undefined
            ? undefined
            : Math.max(1, columns - label.length);
        },
      };
    },
    remove(run: number) {
      rows.delete(run);
    },
    /** Clears the block, prints with `print`, then draws the block again below it. */
    above(print: () => void) {
      clear();
      print();
      draw();
    },
    stop() {
      clearInterval(timer);
      clear();
      stopped = true;
    },
  };
}
