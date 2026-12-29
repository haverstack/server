import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildTestApp, req, TEST_TOKEN, OTHER_ENTITY_ID, type TestApp } from '../setup.js';

let t: TestApp;
beforeEach(async () => {
  t = await buildTestApp();
});
afterEach(async () => {
  await t.cleanup();
});

async function designate(permissions?: { kind: 'anyone'; label: 'read' }[]) {
  const group = await t.ctx.stack.create('_group@1', { name: 'Members' }, { permissions });
  const { status } = await req(t.app, 'PATCH', '/records/_config/content', {
    token: TEST_TOKEN,
    body: { rosterId: group.id },
  });
  expect(status).toBe(200);
  return group.id;
}

const outsiderToken = async () =>
  (await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID })).token;

describe('GET /roster', () => {
  it('serves the designated _group record to a requester who can read it', async () => {
    const id = await designate();
    const { status, data } = await req(t.app, 'GET', '/roster', { token: TEST_TOKEN });
    expect(status).toBe(200);
    expect(data).toMatchObject({ id, typeId: '_group@1', content: { name: 'Members' } });
  });

  it('serves a world-readable roster without a session', async () => {
    const id = await designate([{ kind: 'anyone', label: 'read' }]);
    const { status, data } = await req(t.app, 'GET', '/roster');
    expect(status).toBe(200);
    expect(data).toMatchObject({ id });
  });

  it('answers an unreadable roster exactly as no roster, with and without a session', async () => {
    const token = await outsiderToken();
    const read = async () => [
      await req(t.app, 'GET', '/roster', { token }),
      await req(t.app, 'GET', '/roster'),
    ];
    const none = await read();
    await designate();
    const unreadable = await read();
    expect(none.map((r) => r.status)).toEqual([404, 404]);
    expect(unreadable).toEqual(none);
  });

  it('refuses an unknown query param', async () => {
    const { status } = await req(t.app, 'GET', '/roster?includeDeleted=true', {
      token: TEST_TOKEN,
    });
    expect(status).toBe(400);
  });
});
