/**
 * Message shapes exchanged between the main thread and a query worker.
 * Both sides structured-clone these over `postMessage` — no custom
 * serialization needed for the plain-data fields (StackQuery's Date
 * filters and QueryResult's records clone natively), but a thrown
 * StackError needs the same wire encoding used at the HTTP boundary
 * (serializeError/deserializeError from @haverstack/wire-types) since a
 * custom Error subclass doesn't survive structured clone as itself.
 * DelegationRefusedError has no wire encoding, so it crosses as a flag.
 */
import type { StackQuery, QueryResult } from '@haverstack/core';
import type { TokenSession } from '@haverstack/core/wire';
import type { WireError } from '@haverstack/wire-types';

/**
 * Passed as `workerData` when a query worker is spawned. dbPath is the
 * whole of it: a worker calls LocalAdapter.open(), which reads the
 * stack's config out of the database itself — only creating a store takes
 * one as input, and workers never create one.
 */
export type QueryWorkerInit = {
  dbPath: string;
};

export type QueryRequest = {
  id: number;
  /** The request's session, or null for anonymous; the worker rebuilds its scope with scopeForSession(). */
  session: TokenSession | null;
  query: StackQuery;
  /**
   * The stack's owner as of dispatch. A worker's adapter holds the owner in
   * memory and sees no other connection's change to it, so the worker reopens
   * on a mismatch rather than answer under a replaced owner.
   */
  ownerEntityId: string;
};

export type QueryResponse =
  | { id: number; ok: true; result: QueryResult }
  | {
      id: number;
      ok: false;
      /** Set when the failure is a StackError with a wire mapping; reconstructed via deserializeError(). */
      wire: { status: number; body: WireError } | null;
      /** Set when the session's chain was refused; rebuilt as DelegationRefusedError. */
      delegationRefused?: boolean;
      /** Always set, for logging — the only signal left for an unanticipated bug. */
      message: string;
    };
