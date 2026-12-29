import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { WireGovernanceLogResponse } from '@haverstack/wire-types';
import { buildTestApp, req, TEST_TOKEN, type TestApp } from '../setup.js';

let t: TestApp;
beforeEach(async () => {
  t = await buildTestApp();
});
afterEach(async () => {
  await t.cleanup();
});

/** A designated roster whose log holds `members` additions beside its creation and designation. */
async function seedLog(members: number) {
  const group = await t.ctx.stack.create('_group@1', { name: 'Members' });
  await req(t.app, 'PATCH', '/records/_config/content', {
    token: TEST_TOKEN,
    body: { rosterId: group.id },
  });
  for (let i = 0; i < members; i++) {
    await t.ctx.stack.editAssociations(group.id, [
      {
        op: 'add',
        association: {
          kind: 'relationship',
          label: 'member',
          target: { kind: 'entity', entityId: `did:key:member${i}` },
        },
      },
    ]);
  }
}

async function page(query: string) {
  const { status, data } = await req(t.app, 'GET', `/governance${query}`, { token: TEST_TOKEN });
  expect(status).toBe(200);
  return data as WireGovernanceLogResponse;
}

const places = ({ entries }: WireGovernanceLogResponse) =>
  entries.map(({ recordId, entry }) => `${recordId}:${entry.seq}`);

describe('GET /governance', () => {
  it('yields every entry once, in order, when cursor is followed through a small limit', async () => {
    await seedLog(5);
    const whole = await page('');
    expect(whole.entries).toHaveLength(7);
    expect(whole.cursor).toBeNull();

    const walked: string[] = [];
    let after = '';
    for (;;) {
      const next = await page(`?limit=2${after}`);
      walked.push(...places(next));
      if (next.cursor === null) break;
      after = `&after=${encodeURIComponent(next.cursor)}`;
    }
    expect(walked).toEqual(places(whole));
  });

  it('caps a page at 500 entries and reports a cursor while more follow', async () => {
    await seedLog(500);
    for (const query of ['', '?limit=10000']) {
      const first = await page(query);
      expect(first.entries).toHaveLength(500);
      expect(first.cursor).not.toBeNull();
      const rest = await page(`?after=${encodeURIComponent(first.cursor!)}`);
      expect(rest.entries).toHaveLength(2);
      expect(rest.cursor).toBeNull();
    }
  }, 60_000);

  it('refuses an anonymous request as ScopedStack does, with no session gate of its own', async () => {
    const { status, data } = await req(t.app, 'GET', '/governance');
    expect(status).toBe(404);
    expect(data).toMatchObject({ error: { code: 'not_found' } });
  });
});
