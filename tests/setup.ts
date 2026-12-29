import { dirname } from 'node:path';
import { rm } from 'node:fs/promises';
import { createApp } from '../src/app.js';
import type { StackContext } from '../src/stack.js';
import { Hono } from 'hono';
import type { AppEnv } from '../src/app.js';
import type { BaseId } from '@haverstack/core';
import { changeRoutes, type ChangeRouteOptions } from '../src/routes/changes.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { errorMiddleware } from '../src/middleware/errors.js';
import type { Config } from '../src/config.js';
import {
  TEST_ENTITY_ID,
  TEST_TOKEN,
  OTHER_ENTITY_ID,
  TEST_BASE_URL,
  logger,
  tempDbPath,
  createTestContext,
  testConfig,
} from '../src/testing.js';

export {
  TEST_ENTITY_ID,
  TEST_TOKEN,
  OTHER_ENTITY_ID,
  TEST_BASE_URL,
  logger,
  tempDbPath,
  createTestContext,
  testConfig,
};

export type TestApp = {
  app: Hono<AppEnv>;
  ctx: StackContext;
  dbPath: string;
  cleanup: () => Promise<void>;
};

export async function buildTestApp(): Promise<TestApp> {
  const dbPath = tempDbPath();
  const ctx = await createTestContext(dbPath);
  const config = testConfig(dbPath);
  const app = createApp(ctx, config, logger);

  const cleanup = async () => {
    await ctx.queryWorker.close();
    await ctx.stack.close();
    await ctx.tokens.close();
    ctx.nonces.close();
    ctx.installRequests.close();
    // Remove the whole temp directory (includes the .db file and attachments/).
    await rm(dirname(dbPath), { recursive: true, force: true }).catch(() => {});
  };

  return { app, ctx, dbPath, cleanup };
}

export type ReqOpts = {
  /** Adds Authorization: Bearer <token> header. */
  token?: string;
  /** JSON-serialised as the request body with Content-Type: application/json. */
  body?: unknown;
  /** Additional headers merged after auth/content-type. */
  headers?: Record<string, string>;
};

/**
 * Fire a request at the Hono test app and return status + parsed JSON body.
 */
export async function req(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  opts: ReqOpts = {},
): Promise<{ status: number; data: unknown }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  Object.assign(headers, opts.headers);

  const res = await app.request(path, {
    method,
    headers,
    ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
  });

  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

/** The family a versioned TypeId belongs to — what a type-level grant names. */
export function familyOf(typeId: string): BaseId {
  return typeId.slice(0, typeId.indexOf('@')) as BaseId;
}

/**
 * changeRoutes() alone doesn't run authMiddleware or answer errors — both
 * are wired up by createApp(), which these tests bypass so they can pass ChangeRouteOptions
 * (keepaliveMs, sessionCheckMs, maxPendingFrames) that createApp() has no
 * way to thread through. Without it, c.get('auth') would stay undefined
 * for every request here regardless of the header sent, silently falling
 * back to the anonymous view.
 */
export function testChangesApp(ctx: StackContext, config: Config, opts: ChangeRouteOptions = {}) {
  const app = new Hono<AppEnv>();
  app.onError(errorMiddleware(logger, ctx.stack));
  app.use(authMiddleware(config.ownerToken, ctx));
  app.route('/', changeRoutes(ctx, config, logger, opts));
  return app;
}
