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

  it("records a removal, and ends the former member's log at it", async () => {
    const memberDid = 'did:key:removed';
    const { token } = await t.ctx.adapter.createToken({ subjectId: memberDid });
    const group = await t.ctx.stack.create('_group@1', { name: 'Members' });
    // Entries on different Records are ordered by time alone, so each write takes its own.
    const write = async (method: string, path: string, body: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const { status, data } = await req(t.app, method, path, { token: TEST_TOKEN, body });
      expect(status, JSON.stringify(data)).toBe(200);
      return data as { id: string };
    };
    const member = (entityId: string) => ({
      kind: 'relationship',
      label: 'member',
      target: { kind: 'entity', entityId },
    });
    const change = (op: 'add' | 'remove', entityId: string) =>
      write('POST', `/records/${group.id}/associations`, {
        changes: [{ op, association: member(entityId) }],
      });

    await write('PATCH', '/records/_config/content', { rosterId: group.id });
    await change('add', memberDid);
    await change('remove', memberDid);
    // Later changes, one on the roster and one on another Record.
    await change('add', 'did:key:later');
    const grant = await write('POST', '/records', {
      typeId: '_grant@1',
      content: {
        baseId: 'com.example/note',
        actions: ['create'],
        grantee: { kind: 'group', groupId: group.id, role: 'member' },
      },
    });

    const moves = ({ entries }: WireGovernanceLogResponse) =>
      entries.map(({ recordId, entry }) => ({ recordId, associations: entry.associations }));
    const moved = (op: 'add' | 'remove', entityId: string) => ({
      recordId: group.id,
      associations: [{ op, association: member(entityId) }],
    });

    const owner = await page('');
    expect(moves(owner).slice(2)).toEqual([
      moved('add', memberDid),
      moved('remove', memberDid),
      moved('add', 'did:key:later'),
      { recordId: grant.id, associations: undefined },
    ]);

    const former = await req(t.app, 'GET', '/governance', { token });
    expect(former.status).toBe(200);
    const log = former.data as WireGovernanceLogResponse;
    expect(moves(log)).toEqual([moved('add', memberDid), moved('remove', memberDid)]);
    expect(log.cursor).toBeNull();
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
