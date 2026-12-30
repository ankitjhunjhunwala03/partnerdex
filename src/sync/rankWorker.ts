import { closeDb, getDb } from '../db/index.js';
import { RECHECK_FRESH_MS, syncKeywordRanks } from '../ranks/sync.js';
import { reportAndExit, reportUpdate } from './fork.js';

/**
 * A rank check asked for from the dashboard, running off the request thread.
 *
 * The same check the daily sync makes, forced, for the keywords on one app's
 * list (`--app=<handle>`) or every keyword without it. Forked for the reason
 * every worker here is: it is minutes long, and its writes are synchronous.
 *
 * It can run while a sync does, which makes it a second writer. A sync's
 * rebuild holds the write lock for seconds at a stretch, so this process waits
 * a full minute for the lock rather than the usual five seconds — here that
 * wait blocks nobody — instead of recording "database is locked" against a
 * keyword whose search went fine.
 */

const handle = process.argv.find((argument) => argument.startsWith('--app='))?.slice('--app='.length);

const db = getDb();
db.pragma('busy_timeout = 60000');

syncKeywordRanks(db, {
  force: true,
  handle: handle || undefined,
  freshMs: RECHECK_FRESH_MS,
  onProgress: (message) => console.log(`[partnerdex:ranks] ${message.trim()}`),
  onKeyword: reportUpdate,
}).then(
  (result) => {
    closeDb();
    reportAndExit({ ok: true, result });
  },
  (cause: unknown) => {
    closeDb();
    const error = cause instanceof Error ? cause : new Error(String(cause));
    reportAndExit({ ok: false, message: error.message, stack: error.stack });
  },
);
