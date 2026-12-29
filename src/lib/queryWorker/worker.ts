/**
 * Query worker entry point. One of these owns a second (or third, ...)
 * LocalAdapter connection to the same stack.db as the main thread's.
 * That's legal against docs/spec/adapters.md's storage-ownership lock —
 * acquireLock() in @haverstack/sqlite-shared keys purely on process.pid,
 * and worker_threads share process.pid with the thread that spawned
 * them, so every worker's open() sees `ownedBySelf: true` — and legal
 * against SQLite itself, since WAL mode is built for exactly this:
 * multiple connections against one file, coordinated by the engine.
 *
 * Runs Stack.query()/ScopedStack.query() off the request thread per
 * docs/spec/wire-format.md § Bounding query cost, so a slow full-text
 * search blocks only this worker — the main thread stays free to accept
 * and answer other requests, and can terminate this worker outright if
 * the query outlives its deadline (see pool.ts).
 */
import { parentPort, workerData } from 'node:worker_threads';
import { LocalAdapter } from '@haverstack/adapter-local';
import { DelegationRefusedError } from '@haverstack/core';
import { serializeError } from '@haverstack/wire-types';
import type { QueryRequest, QueryResponse, QueryWorkerInit } from './protocol.js';
import { scopeForSession } from '../scope.js';
import { openStack } from '../delegation.js';

if (!parentPort) {
  throw new Error('query worker must be run as a worker_thread, not the main thread');
}

const init = workerData as QueryWorkerInit;

// The database already exists — the main thread's initStack() created or
// opened it, and seeded system types, before any worker is spawned (see
// pool.ts). open()'s default `create: 'never'` reflects that: there is no
// first-run path to handle here.
const adapter = await LocalAdapter.open({ path: init.dbPath });
const stack = await openStack(adapter);

parentPort.on('message', async (req: QueryRequest) => {
  const port = parentPort!;
  try {
    const scoped = scopeForSession(stack, req.session);
    const result = await scoped.query(req.query);
    port.postMessage({ id: req.id, ok: true, result } satisfies QueryResponse);
  } catch (err) {
    const wire = serializeError(err);
    port.postMessage({
      id: req.id,
      ok: false,
      wire,
      delegationRefused: err instanceof DelegationRefusedError,
      message: err instanceof Error ? err.message : String(err),
    } satisfies QueryResponse);
  }
});
