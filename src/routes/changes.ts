import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { AppEnv } from '../types.js';
import type { StackContext } from '../stack.js';
import type { Config } from '../config.js';
import type { RecordChange } from '@haverstack/core';
import { DelegationRefusedError, StackBadRequestError } from '@haverstack/core';
import { parseChangeParams } from '@haverstack/core/wire';
import { serializeChange, isValidCursor } from '@haverstack/wire-types';
import type { ChangeResetReason } from '@haverstack/wire-types';
import type { Logger } from 'pino';
import { safeCompare } from '../middleware/auth.js';
import { assertSessionHolds } from '../lib/delegation.js';
import { FrameGate } from '../lib/frameGate.js';
import { Held } from '../lib/held.js';
import { decodeCursor } from '../lib/resumeCursor.js';
import { ResumeBufferRegistry, resumeBufferKey, type ResumeEntry } from '../lib/resumeBuffer.js';

// Keepalive cadence, and how often an authenticated session is re-checked
// against the token store — a stream's authority is fixed at connect, so
// without the re-check a revoked token keeps delivering for as long as the
// connection lives. Neither value reaches a client, so neither is an env var.
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_SESSION_CHECK_MS = 30_000;
// A client whose in-flight frame count crosses this is closed rather than
// left to queue: one that can't tell it missed a frame can't repair it
// either, so dropping silently is worse than disconnecting.
const DEFAULT_MAX_PENDING_FRAMES = 1000;
// Per-buffer ring depth and how long a buffer keeps being fed after its
// last connection disconnects — see src/lib/resumeBuffer.ts. Not part of
// the wire contract either: a client never learns these numbers, only
// their consequence (`overflow` or `cursor_expired`).
const DEFAULT_RESUME_BUFFER_DEPTH = 1000;
const DEFAULT_RESUME_RETENTION_MS = 5 * 60 * 1000;

export type ChangeRouteOptions = {
  keepaliveMs?: number;
  sessionCheckMs?: number;
  maxPendingFrames?: number;
  /**
   * Whether a presented cursor is honored at all. Default true and never
   * false in production, since discovery advertises resume unconditionally.
   * It exists because `resume: false` is real, spec-defined behavior
   * (`ready` with no `cursor`, then `reset` with reason `not_supported`) that
   * a conformance fixture needs a way to reach.
   */
  resume?: boolean;
  resumeBufferDepth?: number;
  resumeRetentionMs?: number;
};

/**
 * Raw cursor text presented on this connection, if any — `Last-Event-ID`
 * takes priority over `?since=` (a browser EventSource-style reconnect
 * sends the header; `?since=` exists for a client whose transport can't
 * set one). Not yet validated or decoded — see isValidCursor()/decodeCursor().
 */
function presentedCursorRaw(c: Context<AppEnv>, url: URL): string | undefined {
  return c.req.header('Last-Event-ID') ?? url.searchParams.get('since') ?? undefined;
}

export function changeRoutes(
  ctx: StackContext,
  config: Config,
  logger: Logger,
  opts: ChangeRouteOptions = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const keepaliveMs = opts.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
  const sessionCheckMs = opts.sessionCheckMs ?? DEFAULT_SESSION_CHECK_MS;
  const maxPendingFrames = opts.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES;
  const resumeEnabled = opts.resume ?? true;
  const resumeBuffers = new ResumeBufferRegistry({
    depth: opts.resumeBufferDepth ?? DEFAULT_RESUME_BUFFER_DEPTH,
    retentionMs: opts.resumeRetentionMs ?? DEFAULT_RESUME_RETENTION_MS,
  });

  // Single-process only: events exist only in the process owning the
  // stack's storage (docs/spec/change-feed.md § Feed implementation
  // checklist), and query workers only read. A second process subscribing
  // to its own Stack over the same storage would see nothing and look fine
  // in testing — worth knowing before scaling this horizontally.
  app.get('/', async (c) => {
    const url = new URL(c.req.url);
    const auth = c.get('auth');
    const scope = c.get('scope');
    const { filter, includeRecords } = parseChangeParams(url);
    const presentedRaw = presentedCursorRaw(c, url);

    // A charset-invalid cursor is refused rather than treated as a cache
    // miss: no conformant server could have minted it, so there is nothing
    // to reconcile. isValidCursor() is the rule minted cursors meet on the way
    // out, applied here on the way in.
    if (resumeEnabled && presentedRaw !== undefined && !isValidCursor(presentedRaw)) {
      throw new StackBadRequestError(`Invalid cursor: "${presentedRaw}"`);
    }

    // Never accepted: a bearer token is read only from the Authorization
    // header (authMiddleware), never from a query param — the feed is
    // consumed via fetch with a streaming body precisely so a client never
    // needs to put a credential somewhere a browser might log or cache it.
    const bearerToken = c.req.header('Authorization')?.slice('Bearer '.length);

    /** Writes one frame; false once the gate has tripped and the connection is closing. */
    type Send = (event: string, data: unknown, id?: string) => boolean;
    type Feed = {
      run: (send: Send) => Promise<void>;
      unsubscribe: () => void;
      /** Calls `listener` if the subscription fails, which ends the connection. */
      onEnd: (listener: () => void) => void;
    };

    // For a failed delivery or replay. Either way a frame is missing, so the
    // connection closes and the client reconciles on reconnect. A refused
    // delegation is an expected end rather than a fault.
    const reportFailure = (err: unknown) => {
      const context = { err, requestId: c.get('requestId') };
      if (err instanceof DelegationRefusedError) logger.info(context, 'Change feed refused');
      else logger.error(context, 'Change feed connection ended with an error');
    };

    // `resume: false` — a discovery-conformant server that mints no cursors
    // at all, reachable only through WellknownRouteOptions' matching test
    // toggle. Changes arriving before the stream opens are held for it.
    const plainFeed = async (): Promise<Feed> => {
      const held = new Held<RecordChange>();
      let failed = false;
      let end: (() => void) | undefined;
      const unsubscribe = await scope.subscribe((change: RecordChange) => held.push(change), {
        filter,
        includeRecords,
        onError: (err) => {
          reportFailure(err);
          failed = true;
          end?.();
        },
      });
      return {
        unsubscribe,
        onEnd: (listener) => {
          end = listener;
          if (failed) listener();
        },
        run: async (send) => {
          send('ready', {});
          if (presentedRaw !== undefined) {
            const reason: ChangeResetReason = 'not_supported';
            send('reset', { reason });
          }
          held.open((change) => send('record', serializeChange(change)));
        },
      };
    };

    const resumableFeed = async (): Promise<Feed> => {
      // A retained buffer subscribes nothing, so the chain is checked here,
      // where a refusal is still an ordinary error response.
      await assertSessionHolds(ctx.stack, auth);

      const key = resumeBufferKey({
        delegationChain: auth?.delegationChain,
        principalId: scope.principalId,
        subjectId: scope.subjectId,
        ownerEntityId: ctx.stack.ownerEntityId,
        filter,
        includeRecords,
      });
      const buffer = await resumeBuffers.acquire(key, (onChange, onFailure) =>
        scope.subscribe(onChange, {
          filter,
          includeRecords,
          onError: (err) => {
            reportFailure(err);
            onFailure();
          },
        }),
      );

      // Attached before anything below awaits, so there is no gap
      // between what the backlog snapshot covers and what the live
      // buffer reports. Live arrivals are held until the
      // permission-rechecking replay finishes, so a change appended
      // mid-replay can't overtake an older, still-pending backlog frame.
      const live = new Held<ResumeEntry>();
      const detachLive = buffer.subscribeLive((entry) => live.push(entry));

      let detachEnd: (() => void) | undefined;

      return {
        unsubscribe: () => {
          detachLive();
          detachEnd?.();
          resumeBuffers.release(key, buffer);
        },
        onEnd: (listener) => {
          detachEnd = buffer.onEnd(listener);
        },
        run: async (send) => {
          let resetReason: ChangeResetReason | undefined;
          let backlog: ResumeEntry[] = [];
          // A change arriving between the live attach and the backlog
          // snapshot is in both, and is replayed once.
          let replayedUpTo = 0;
          if (presentedRaw !== undefined) {
            const decoded = decodeCursor(presentedRaw);
            if (!decoded || decoded.bufferId !== buffer.id) {
              // Unrecognized outright, or names a buffer instance that isn't
              // this key's current one (evicted past its retention window,
              // or minted for a filter this cursor doesn't actually match).
              resetReason = 'cursor_expired';
            } else {
              const outcome = buffer.entriesAfter(decoded.n);
              if (outcome.status === 'ok') {
                backlog = outcome.entries;
                replayedUpTo = backlog.at(-1)?.n ?? 0;
              } else {
                resetReason = outcome.status;
              }
            }
          }

          send('ready', { cursor: buffer.headCursor() });

          if (resetReason) {
            send('reset', { reason: resetReason });
          } else {
            for (const entry of backlog) {
              // A purge frame isn't re-checkable: the mutation-time
              // decision is the only one there will ever be
              // (docs/spec/events.md). Everything else still has its record
              // ID, so a grant revoked during the gap is caught here.
              if (!entry.isPurge) {
                const stillReadable = await scope.get(entry.recordId);
                if (!stillReadable) continue;
              }
              // Once the gate trips this connection is closing, so the
              // remaining entries are permission checks nobody will read.
              if (!send('record', entry.frame, entry.frame.cursor)) break;
            }
          }

          live.open(
            (entry) => entry.n <= replayedUpTo || send('record', entry.frame, entry.frame.cursor),
          );
        },
      };
    };

    // Subscribed before the stream opens, so whatever subscribe() refuses,
    // includeUnlisted from anyone but the owner acting alone among it, is
    // answered as an ordinary error response rather than a 200 that closes
    // silently. A reused resume buffer was subscribed for this same session,
    // chain and filter, and its chain is checked again before it is used.
    const feed = resumeEnabled ? await resumableFeed() : await plainFeed();

    return streamSSE(c, async (stream) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      stream.onAbort(() => resolveDone());
      const unregister = ctx.changeStreams.add(() => resolveDone());
      feed.onEnd(() => resolveDone());

      const gate = new FrameGate(maxPendingFrames, () => resolveDone());
      /** Returns false once the gate has tripped — this connection is closing. */
      function send(event: string, data: unknown, id?: string): boolean {
        return gate.send(() =>
          stream.writeSSE({ event, data: JSON.stringify(data), ...(id !== undefined && { id }) }),
        );
      }

      // Torn down in the finally whether the connection ended by abort, by
      // a revoked session, or by a throw. A throw is caught rather than left
      // to hono, which would answer it by writing the raw error message to
      // the client as an `error` frame.
      let keepalive: NodeJS.Timeout | undefined;
      let sessionCheck: NodeJS.Timeout | undefined;

      try {
        await feed.run(send);

        // Through the gate like any other write: a client not draining its
        // keepalives isn't draining anything, and counting them is what
        // keeps "in-flight frames are bounded" true of the whole stream
        // rather than of `record` frames alone.
        keepalive = setInterval(() => {
          gate.send(() => stream.write(': keepalive\n\n'));
        }, keepaliveMs);

        // A revoked or expired token, or a refused chain, must stop delivering.
        // The owner's static bearer token never expires, but it names whoever
        // owns the stack, so a succession ends its stream for the client to
        // reconnect as the new owner. An anonymous one has nothing to re-check.
        // Core allows includeUnlisted at subscribe and not again per delivery,
        // so a stream holding it ends once its session is no longer the owner.
        const isOwnerToken =
          bearerToken !== undefined && safeCompare(bearerToken, config.ownerToken);
        const recheckSession = () => {
          if (isOwnerToken) {
            if (auth?.principalId !== ctx.stack.ownerEntityId) resolveDone();
            return;
          }
          if (filter.includeUnlisted && !scope.ownerActingAlone) {
            resolveDone();
            return;
          }
          void ctx.tokens
            .lookupToken(bearerToken!)
            .then(async (session) => {
              if (!session) return resolveDone();
              await assertSessionHolds(ctx.stack, session);
            })
            // A refused chain, or a store that can't answer. Closing is
            // the honest answer — the client reconnects through the path
            // that already handles a 401 — and it keeps a rejection
            // here from going unhandled.
            .catch(() => resolveDone());
        };
        sessionCheck =
          auth && bearerToken ? setInterval(recheckSession, sessionCheckMs) : undefined;

        await done;
      } catch (err) {
        // Hono answers an uncaught throw here by writing the raw error
        // message to the client as an `error` frame. Catching keeps internal
        // detail off a stream any anonymous caller can open, and a closed
        // connection is a repair the client already knows how to make.
        reportFailure(err);
      } finally {
        if (keepalive) clearInterval(keepalive);
        if (sessionCheck) clearInterval(sessionCheck);
        feed.unsubscribe();
        unregister();
      }
    });
  });

  return app;
}
