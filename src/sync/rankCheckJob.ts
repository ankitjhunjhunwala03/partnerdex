import type { RankSyncResult } from '../ranks/sync.js';
import { runInWorker, workerEntry } from './fork.js';

/**
 * A rank check somebody asked for, as a job rather than a request.
 *
 * The daily check rides on the sync. This is the same check started from the
 * dashboard's "Check ranks now" — for one app's keyword list, right away — and
 * it is shaped like the manual BigQuery ingest next door for the same reasons:
 * the work is forked (`rankWorker.ts`), so the route answers at once and a few
 * minutes of one-a-second searches never sit on the thread that serves
 * everything else; and a second start while one is running is refused, not
 * queued.
 *
 * Unlike that ingest, the child narrates: a check is a known number of
 * keywords, so "12 of 54" is cheap to send and is the difference between a
 * button that is working and one that looks stuck.
 *
 * The state is in-process and forgotten on restart. It is progress reporting;
 * the record of what was checked is the rows the check wrote.
 */

export interface RankCheckProgress {
  done: number;
  total: number;
  keyword: string;
}

export interface RankCheckJob {
  running: boolean;
  /** The own listing whose list is being checked; null is every keyword. */
  handle: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Keywords finished and keywords due, once the child has counted them. */
  done: number;
  total: number;
  /** The last completed run's result, kept so a poll after the fact still answers. */
  result: RankSyncResult | null;
  /** Why the last run failed outright, if it did. */
  error: string | null;
}

type Runner = (
  handle: string | null,
  onProgress: (progress: RankCheckProgress) => void,
) => Promise<RankSyncResult>;

const BLANK: RankCheckJob = {
  running: false,
  handle: null,
  startedAt: null,
  finishedAt: null,
  done: 0,
  total: 0,
  result: null,
  error: null,
};

/**
 * How long the child may say nothing before it is killed. One keyword at its
 * very slowest — every page timing out and being retried — is a few minutes,
 * and the child reports after each keyword.
 */
const STALL_MS = 10 * 60_000;

const forked: Runner = (handle, onProgress) => {
  let lastUpdateAt = Date.now();
  return runInWorker<RankSyncResult>(
    workerEntry(import.meta.url, 'rankWorker'),
    handle ? [`--app=${handle}`] : [],
    {
      onUpdate: (event) => {
        lastUpdateAt = Date.now();
        onProgress(event as RankCheckProgress);
      },
      watchdog: {
        isStalled: () =>
          Date.now() - lastUpdateAt > STALL_MS
            ? 'The rank check stopped making progress and was ended.'
            : null,
      },
    },
  );
};

const state: RankCheckJob = { ...BLANK };
let inFlight: Promise<void> | null = null;
let runner: Runner = forked;

/** Test seam: run something other than a real forked check. */
export function setRankCheckRunner(next: Runner | null): void {
  runner = next ?? forked;
}

export function rankCheckJob(): RankCheckJob {
  return { ...state };
}

/**
 * Start a check, or report that one is already running.
 *
 * Returns immediately in both cases. `accepted: false` means a check was
 * already in flight; the route answers 409 with the job so the caller can
 * follow that one instead.
 */
export function startRankCheck(options: { handle?: string } = {}): {
  accepted: boolean;
  job: RankCheckJob;
} {
  if (state.running) return { accepted: false, job: rankCheckJob() };

  Object.assign(state, BLANK, {
    running: true,
    handle: options.handle ?? null,
    startedAt: new Date().toISOString(),
  });

  inFlight = runner(state.handle, (progress) => {
    state.done = progress.done;
    state.total = progress.total;
  })
    .then(
      (result) => {
        state.result = result;
      },
      (cause: unknown) => {
        state.error = cause instanceof Error ? cause.message : String(cause);
      },
    )
    .finally(() => {
      state.running = false;
      state.finishedAt = new Date().toISOString();
      inFlight = null;
    });

  return { accepted: true, job: rankCheckJob() };
}

/** Test seam: wait for the run in flight, if there is one. */
export function awaitRankCheck(): Promise<void> {
  return inFlight ?? Promise.resolve();
}

/** Test seam: forget every run this process has recorded. */
export function resetRankCheckJob(): void {
  inFlight = null;
  runner = forked;
  Object.assign(state, BLANK);
}
