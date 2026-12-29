import { Hono } from 'hono';
import { StackNotFoundError } from '@haverstack/core';
import { serializeRecord } from '@haverstack/wire-types';
import type { AppEnv } from '../types.js';
import { knownParams } from '../middleware/params.js';

/**
 * GET /roster — the `_group` Record `_config.rosterId` names, so a member,
 * who cannot read `_config`, can find it. Open to anonymous requests:
 * ScopedStack.getStackRoster() applies the Record's own read check, and
 * answers null alike for no designation and an unreadable roster.
 * See docs/spec/wire-format.md § Roster.
 */
export function rosterRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get('/', knownParams(), async (c) => {
    const record = await c.get('scope').getStackRoster();
    // One message for both causes, naming no ID, so neither is told apart.
    if (!record) throw new StackNotFoundError('No roster found.');
    return c.json(serializeRecord(record));
  });

  return app;
}
