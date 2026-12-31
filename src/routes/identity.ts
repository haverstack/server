import { Hono } from 'hono';
import { DelegationRefusedError } from '@haverstack/core';
import { parseSucceedBody } from '@haverstack/core/wire';
import type { WireSucceedResponse } from '@haverstack/wire-types';
import type { Logger } from 'pino';
import type { AppEnv } from '../types.js';
import { knownParams } from '../middleware/params.js';
import { requireAuth } from '../middleware/auth.js';
import { readJson } from '../lib/json.js';
import { decodeChain } from '../lib/delegation.js';
import { authError } from '../wireError.js';

export function identityRoutes(logger: Logger): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // ScopedStack.succeed() decides everything the body's shape and the token
  // don't, a repeat of a recorded succession included.
  // See docs/spec/wire-format.md § Succession.
  app.post('/succeed', knownParams(), requireAuth(), async (c) => {
    const scope = c.get('scope');
    const { delegationChain } = parseSucceedBody(await readJson(c));
    let response: WireSucceedResponse;
    try {
      const { content } = await scope.succeed(await decodeChain(delegationChain));
      response = { from: content.from, to: content.to };
    } catch (err) {
      // Coded here rather than left to errorMiddleware's bodyless 401: a
      // client renews its session on that one, which can't mend a chain.
      if (!(err instanceof DelegationRefusedError)) throw err;
      logger.warn(
        { requestId: c.get('requestId'), did: scope.principalId, reason: err.message },
        'Refused a succession chain',
      );
      return authError(c, 'invalid_delegation', 'Delegation chain refused');
    }

    // It can change who owns the stack. Never the chain itself.
    logger.info(
      { requestId: c.get('requestId'), from: response.from, to: response.to },
      'Recorded an identity succession',
    );
    return c.json(response);
  });

  return app;
}
