import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { WIRE_AUTH_ERROR_STATUS } from '@haverstack/wire-types';
import type { WireAuthErrorCode } from '@haverstack/wire-types';
import type { AppEnv } from './types.js';

/**
 * `{ error: { code, message } }` responses for failures outside the core
 * `StackError` taxonomy — thrown core errors instead flow through
 * `errorMiddleware` via `serializeError()`. `code` is a server-local
 * extension for these (not `WireErrorCode`). A 401 refusing a session
 * has no body and doesn't come through here.
 */
export function wireError(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return c.json({ error: { code, message } }, status);
}

/**
 * `{ error: { code, message } }` for the authentication codes, deliberately
 * outside WireErrorCode: they refuse a credential being presented, not a
 * Stack operation. See docs/spec/wire-format.md § Authentication.
 */
export function authError(c: Context<AppEnv>, code: WireAuthErrorCode, message: string): Response {
  return c.json({ error: { code, message } }, WIRE_AUTH_ERROR_STATUS[code] as ContentfulStatusCode);
}
