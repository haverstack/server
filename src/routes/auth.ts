import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  verifyAuthChallenge,
  base64urlDecode,
  parseAuthChallengeBody,
  parseAuthTokenBody,
} from '@haverstack/core/wire';
import { DelegationRefusedError } from '@haverstack/core';
import { WIRE_AUTH_ERROR_STATUS } from '@haverstack/wire-types';
import type {
  WireAuthChallengeResponse,
  WireAuthTokenResponse,
  WireAuthErrorCode,
} from '@haverstack/wire-types';
import type { Context } from 'hono';
import type { TokenSession } from '@haverstack/core/wire';
import type { Logger } from 'pino';
import type { AppEnv } from '../types.js';
import { knownParams } from '../middleware/params.js';
import type { StackContext } from '../stack.js';
import { readJson } from '../lib/json.js';
import { createExpiredTokenSweeper } from '../lib/tokenSweep.js';
import { SELF_SERVICE_TTL_MS } from '../lib/selfService.js';
import { delegatedSession, isSigningDidKey, verifyDid } from '../lib/delegation.js';

// Proving key possession proves the principal and nothing about whom it may
// act for, so only a delegation the subject signed gives a token another
// subject. Delegated or not, it gets the self-service lifetime; a chain's own
// expiry is the stack's to check, on every request.

// Stamped on every handshake-issued token. GET /tokens is the owner's only
// view of what exists, and these labels are how it tells a self-service token
// from one the owner minted, and a signed delegation from one it asserted.
const AUTH_TOKEN_LABEL = 'did-challenge';
const DELEGATED_TOKEN_LABEL = 'did-delegation';

/**
 * `{ error: { code, message } }` for the handshake-specific codes,
 * deliberately outside WireErrorCode — no Stack operation has begun at
 * this point, so none of these maps to a StackError. See
 * docs/spec/wire-format.md § Authentication.
 */
function authError(c: Context<AppEnv>, code: WireAuthErrorCode, message: string): Response {
  return c.json({ error: { code, message } }, WIRE_AUTH_ERROR_STATUS[code] as ContentfulStatusCode);
}

export function authRoutes(ctx: StackContext, authOrigin: string, logger: Logger): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const sweepExpiredTokens = createExpiredTokenSweeper(ctx.tokens, logger);

  // POST /auth/challenge — issues a nonce bound to the requested DID.
  // Unauthenticated: this is how a token is earned in the first place.
  app.post('/challenge', knownParams(), async (c) => {
    const body = parseAuthChallengeBody(await readJson(c));
    if (!isSigningDidKey(body.did)) {
      return authError(c, 'invalid_did', 'Not a valid did:key');
    }
    const { nonce, expiresAt } = ctx.nonces.issue(body.did);
    const response: WireAuthChallengeResponse = { nonce, expiresAt: expiresAt.toISOString() };
    return c.json(response);
  });

  // POST /auth/token — redeems a signed nonce for a bearer token.
  // Unauthenticated for the same reason.
  app.post('/token', knownParams(), async (c) => {
    const body = parseAuthTokenBody(await readJson(c));
    if (!isSigningDidKey(body.did)) {
      return authError(c, 'invalid_did', 'Not a valid did:key');
    }

    // Spent on this call regardless of what happens next — single-use
    // means a redemption attempt consumes the nonce, not merely a
    // successful one.
    const result = ctx.nonces.redeem(body.did, body.nonce);
    if (result === 'unknown') return authError(c, 'unknown_nonce', 'Unknown or already-used nonce');
    if (result === 'expired') return authError(c, 'expired_nonce', 'Challenge has expired');

    let signatureBytes: Uint8Array;
    try {
      signatureBytes = base64urlDecode(body.signature);
    } catch {
      return authError(c, 'invalid_signature', 'Signature does not verify');
    }

    // Built from our own configured public origin (authOrigin), never from
    // a request header — Host/X-Forwarded-Host are client-controlled, and
    // deriving the signed origin from either would let a client choose
    // which origin it signs for, silently reopening the relay attack the
    // origin binding exists to prevent.
    const verified = await verifyAuthChallenge(
      { origin: authOrigin, did: body.did, nonce: body.nonce },
      signatureBytes,
      { verifyDid },
    ).catch(() => false);
    if (!verified) return authError(c, 'invalid_signature', 'Signature does not verify');

    // Only now is the chain examined: an unproven caller learns nothing
    // about it. A refusal issues nothing, never an undelegated token.
    let session: TokenSession = { principalId: body.did, subjectId: body.did };
    if (body.delegationChain !== undefined) {
      try {
        session = await delegatedSession(ctx.stack, body.delegationChain, body.did);
      } catch (err) {
        if (!(err instanceof DelegationRefusedError)) throw err;
        logger.warn(
          { requestId: c.get('requestId'), did: body.did, reason: err.message },
          'Refused a delegation chain at the handshake',
        );
        return authError(c, 'invalid_delegation', 'Delegation chain refused');
      }
    }

    // Reclaim expired rows before adding one. Throttled internally, so this
    // is a no-op on all but the first handshake of each interval.
    await sweepExpiredTokens();

    const expiresAt = new Date(Date.now() + SELF_SERVICE_TTL_MS);
    const { token } = await ctx.tokens.createToken(session, {
      expiresAt,
      label: session.delegationChain ? DELEGATED_TOKEN_LABEL : AUTH_TOKEN_LABEL,
    });

    // Reported from the value just written rather than read back through
    // listTokens(), an unpaginated scan of every token ever issued — on an
    // unauthenticated route that makes each handshake cost more than the
    // last. The store persists the Date unchanged, so a read-back could
    // only return what is already here.
    const response: WireAuthTokenResponse = {
      token,
      expiresAt: expiresAt.toISOString(),
      principalId: session.principalId,
      subjectId: session.subjectId,
    };

    // The one place a bearer token comes into existence without the owner
    // doing anything, so it is the one place a log line is the only record
    // that it happened. errorMiddleware already logs denied-but-verified
    // requests; this is its counterpart on the granting side.
    logger.info(
      {
        requestId: c.get('requestId'),
        did: body.did,
        subjectId: session.subjectId,
        expiresAt: expiresAt.toISOString(),
      },
      'Issued a token via the DID challenge-response handshake',
    );
    return c.json(response);
  });

  return app;
}
