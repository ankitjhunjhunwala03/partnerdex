import express from 'express';
import { getConfig } from '../config.js';
import { getDb } from '../db/index.js';
import {
  addKeywords,
  keywordDetail,
  ownHandle,
  RankError,
  rankOverview,
  removeKeyword,
  searchTraffic,
  trackApp,
  untrackApp,
} from '../ranks/store.js';
import { rankCheckJob, startRankCheck } from '../sync/rankCheckJob.js';
import { sendError } from './errors.js';

/**
 * The keyword rank API.
 *
 * Reads and list-keeping, and one button. Nothing here talks to the App Store
 * itself: the daily check belongs to the sync, so that a page load can never be
 * the thing that sends a request to a host we are a guest on. A keyword added
 * here is checked by the next sync pass, which is minutes away.
 *
 * The button is `POST /check`: somebody asking for one app's ranks as they are
 * right now. That is a person's decision, not a page load's, and it starts a
 * forked job (`sync/rankCheckJob.ts`) under the same spacing and the same
 * one-check-at-a-time rule as the daily pass.
 */

function wholeNumber(value: unknown): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

function keywordId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new RankError(`"${raw}" is not a keyword id.`);
  return id;
}

export function ranksRouter(): express.Router {
  const router = express.Router();

  /** The grid: every followed keyword against every followed app. */
  router.get('/', (request, response) => {
    try {
      response.json(rankOverview({ days: wholeNumber(request.query.days), db: getDb() }));
    } catch (error) {
      sendError(response, error);
    }
  });

  /**
   * What listing traffic says about keywords: visits per followed keyword, and
   * the searches worth following next — for one own listing when `handle` names
   * it, otherwise for all of them. Its own route because it scans a different
   * table from the grid and the grid should not wait on it.
   */
  router.get('/traffic', (request, response) => {
    try {
      const handle = typeof request.query.handle === 'string' ? request.query.handle : undefined;
      response.json(searchTraffic({ days: wholeNumber(request.query.days), handle, db: getDb() }));
    } catch (error) {
      sendError(response, error);
    }
  });

  /**
   * Follow keywords. `keywords` is a list, or one string with a keyword per
   * line or separated by commas — the shape a pasted column arrives in.
   * `handle` names the own listing whose list they go on; without it they go
   * on every app's.
   */
  router.post('/keywords', (request, response) => {
    try {
      const body = request.body as { keywords?: unknown; source?: unknown; handle?: unknown };
      const list =
        typeof body?.keywords === 'string'
          ? body.keywords.split(/[\n,]/)
          : Array.isArray(body?.keywords)
            ? body.keywords.filter((entry): entry is string => typeof entry === 'string')
            : null;
      if (!list) {
        throw new RankError('Send the keywords as a list of strings, or one string, in "keywords".');
      }
      response.json(
        addKeywords(list, {
          source: body.source === 'traffic' ? 'traffic' : 'manual',
          handle: typeof body.handle === 'string' && body.handle ? body.handle : undefined,
          db: getDb(),
        }),
      );
    } catch (error) {
      sendError(response, error);
    }
  });

  /** Everyone in the latest results for one keyword. */
  router.get('/keywords/:id', (request, response) => {
    try {
      response.json(
        keywordDetail(keywordId(request.params.id), {
          compareDays: wholeNumber(request.query.compare),
          db: getDb(),
        }),
      );
    } catch (error) {
      sendError(response, error);
    }
  });

  /**
   * Stop following a keyword: on one app's list with `?handle=`, otherwise on
   * all of them.
   */
  router.delete('/keywords/:id', (request, response) => {
    try {
      const handle = typeof request.query.handle === 'string' ? request.query.handle : undefined;
      if (!removeKeyword(keywordId(request.params.id), { handle, db: getDb() })) {
        response.status(404).json({ error: `No followed keyword with id ${request.params.id}.` });
        return;
      }
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  /** The check asked for from the dashboard: running, or how the last one went. */
  router.get('/check', (_request, response) => {
    response.json(rankCheckJob());
  });

  /**
   * Check ranks now, for the keywords on one own listing's list (`handle`) or
   * for every keyword. Answers as soon as the job has started; `GET /check`
   * says how far it has got.
   *
   * Today's reading is replaced, not added to: history is one check a day, and
   * the day's row is whichever check was made last. A keyword checked in the
   * last few minutes is left as it is.
   */
  router.post('/check', (request, response) => {
    try {
      if (getConfig().runtime.keywordRankPages === 0) {
        throw new RankError('Rank tracking is switched off (KEYWORD_RANK_PAGES=0).', 409);
      }
      const body = request.body as { handle?: unknown } | undefined;
      const handle =
        typeof body?.handle === 'string' && body.handle ? ownHandle(body.handle, getDb()) : undefined;
      const { accepted, job } = startRankCheck({ handle });
      if (!accepted) {
        response.status(409).json({ error: 'A rank check is already running.', job });
        return;
      }
      response.status(202).json(job);
    } catch (error) {
      sendError(response, error);
    }
  });

  /** Follow an app by its App Store link. */
  router.post('/apps', (request, response) => {
    try {
      const body = request.body as { url?: unknown };
      if (typeof body?.url !== 'string') {
        throw new RankError('Send the App Store link as a string in "url".');
      }
      response.json(trackApp(body.url, getDb()));
    } catch (error) {
      sendError(response, error);
    }
  });

  router.delete('/apps/:handle', (request, response) => {
    try {
      if (!untrackApp(request.params.handle, getDb())) {
        response.status(404).json({ error: `No followed app with handle ${request.params.handle}.` });
        return;
      }
      response.status(204).end();
    } catch (error) {
      sendError(response, error);
    }
  });

  return router;
}
