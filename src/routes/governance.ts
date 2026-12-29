import { Hono } from 'hono';
import { parseGovernanceLogParams } from '@haverstack/core/wire';
import { serializeGovernanceLogEntry } from '@haverstack/wire-types';
import type { WireGovernanceLogResponse } from '@haverstack/wire-types';
import type { AppEnv } from '../types.js';
import { MAX_PAGE } from '../lib/page.js';

/**
 * GET /governance — the changes made to who governs the stack. Open to
 * anonymous requests: every refusal, and which entries a requester sees,
 * is ScopedStack.getGovernanceLog()'s to decide. Its cursor is opaque and
 * reports whether more follows, so the page cap is passed as the limit.
 * See docs/spec/wire-format.md § Governance log.
 */
export function governanceRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const query = parseGovernanceLogParams(new URL(c.req.url));
    const { entries, cursor } = await c.get('scope').getGovernanceLog({
      ...query,
      limit: Math.min(query.limit ?? MAX_PAGE, MAX_PAGE),
    });
    const body: WireGovernanceLogResponse = {
      entries: entries.map(serializeGovernanceLogEntry),
      cursor,
    };
    return c.json(body);
  });

  return app;
}
