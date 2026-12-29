import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Hono } from 'hono';
import { generateDidKeypair } from '@haverstack/core/did';
import { didCredentialFromKeypair } from '@haverstack/core/wire';
import { issueDelegation } from '@haverstack/ucan';
import {
  buildTestApp,
  req,
  testChangesApp,
  testConfig,
  familyOf,
  TEST_TOKEN,
  type TestApp,
} from '../setup.js';
import { openChangeFeed } from '../changeFeedClient.js';
import type { AppEnv } from '../../src/types.js';

const NOTE_TYPE = 'com.example/note@1';
const NOTES = `typeId=${encodeURIComponent(NOTE_TYPE)}`;
const nowSeconds = () => Math.floor(Date.now() / 1000);

let t: TestApp;
let subject: ReturnType<typeof didCredentialFromKeypair>;
let appDid: string;
let noteId: string;

beforeEach(async () => {
  t = await buildTestApp();
  await t.ctx.stack.defineType({
    id: NOTE_TYPE,
    name: 'Note',
    schema: { title: { kind: 'string' } },
  });
  subject = didCredentialFromKeypair(await generateDidKeypair());
  appDid = (await generateDidKeypair()).did;
  const note = await t.ctx.stack.create(
    NOTE_TYPE,
    { title: 'shared' },
    {
      permissions: [
        { kind: 'permission', label: 'read', grantee: { kind: 'entity', entityId: subject.did } },
      ],
    },
  );
  noteId = note.id;
});

afterEach(async () => {
  await t.cleanup();
});

/** A token for the app acting for the subject, on a chain the subject signed. */
async function delegatedToken(exp = nowSeconds() + 3600) {
  const delegation = await issueDelegation({
    issuer: subject,
    audience: appDid,
    subject: subject.did,
    cmd: '/haverstack/record/read',
    pol: [['==', '.baseId', familyOf(NOTE_TYPE)]],
    exp,
  });
  const { token } = await t.ctx.tokens.createToken({
    principalId: appDid,
    subjectId: subject.did,
    delegationChain: [delegation.bytes],
  });
  return { token, cid: delegation.cid.toString() };
}

/** The owner revokes over the wire; returns the _revocation record's id. */
async function revoke(cid: string): Promise<string> {
  const { status, data } = await req(t.app, 'POST', '/records', {
    token: TEST_TOKEN,
    body: { typeId: '_revocation@1', content: { cid } },
  });
  expect(status).toBe(200);
  return (data as { id: string }).id;
}

const reads = (): Array<[string, string, unknown?]> => [
  ['GET', `/records/${noteId}`],
  ['GET', '/records'],
  ['POST', '/records/query', {}],
];

async function expectRefused(token: string, method: string, path: string, body?: unknown) {
  const res = await req(t.app, method, path, { token, body });
  expect({ path, status: res.status, data: res.data }).toEqual({ path, status: 401, data: '' });
}

describe('a delegated session', () => {
  it('reads by id and queries through the worker pool what the delegation allows', async () => {
    const { token } = await delegatedToken();
    await t.ctx.stack.create(NOTE_TYPE, { title: 'not shared with the subject' });

    const byId = await req(t.app, 'GET', `/records/${noteId}`, { token });
    expect(byId.status).toBe(200);

    for (const [method, path, body] of reads().slice(1)) {
      const { status, data } = await req(t.app, method, path, { token, body });
      expect(status).toBe(200);
      expect((data as { records: Array<{ id: string }> }).records.map((r) => r.id)).toEqual([
        noteId,
      ]);
    }
  });

  it('gets a bodyless 401 once the owner revokes a link of its chain', async () => {
    const { token, cid } = await delegatedToken();
    expect((await req(t.app, 'GET', `/records/${noteId}`, { token })).status).toBe(200);

    await revoke(cid);

    for (const [method, path, body] of reads()) {
      await expectRefused(token, method, path, body);
    }
  });

  it('gets a bodyless 401 on an expired chain', async () => {
    const { token } = await delegatedToken(nowSeconds() - 3600);
    for (const [method, path, body] of reads()) {
      await expectRefused(token, method, path, body);
    }
  });

  it('is refused on an owner-only surface even when the owner is both parties', async () => {
    const { ownerEntityId } = t.ctx.stack;
    const { token } = await t.ctx.tokens.createToken({
      principalId: ownerEntityId,
      subjectId: ownerEntityId,
      delegationChain: [new Uint8Array([1])],
    });
    await expectRefused(token, 'GET', '/tokens');
  });

  it('is refused alike on every surface that answers a session', async () => {
    const { token, cid } = await delegatedToken();
    await revoke(cid);

    const surfaces: Array<[string, string, unknown?]> = [
      ['GET', '/types'],
      ['GET', '/entity'],
      ['GET', '/head'],
      ['GET', '/blobs'],
      ['GET', '/attachments/nope'],
      ['DELETE', `/records/${noteId}`],
      ['GET', '/tokens'],
      ['GET', '/installs/requests'],
      ['GET', '/changes'],
    ];
    for (const [method, path, body] of surfaces) {
      await expectRefused(token, method, path, body);
    }
  });
});

describe('GET /changes on a delegated session', () => {
  async function cursorFrom(app: Hono<AppEnv>, path: string, token: string): Promise<string> {
    const conn = await openChangeFeed(app, path, { token });
    try {
      const [ready] = await conn.waitForFrames(1);
      return (ready.data as { cursor: string }).cursor;
    } finally {
      await conn.close();
    }
  }

  /** Lets a subscription's asynchronous delivery run. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it('closes an open connection once its chain is revoked, on the session re-check', async () => {
    const app = testChangesApp(t.ctx, testConfig(t.dbPath), { sessionCheckMs: 20 });
    const { token, cid } = await delegatedToken();
    // The filter keeps the revocation itself from reaching the subscription.
    const conn = await openChangeFeed(app, `/?${NOTES}`, { token });
    try {
      await conn.waitForFrames(1);
      await revoke(cid);
      await conn.ended;
    } finally {
      await conn.close();
    }
  });

  it.each([true, false])(
    'closes as soon as core refuses a delivery (resume: %s)',
    async (resume) => {
      const app = testChangesApp(t.ctx, testConfig(t.dbPath), { resume });
      const { token, cid } = await delegatedToken();
      const conn = await openChangeFeed(app, '/', { token });
      try {
        await conn.waitForFrames(1);
        await revoke(cid);
        await conn.ended;
        expect(conn.frames.map((f) => f.event)).toEqual(['ready']);
      } finally {
        await conn.close();
      }
    },
  );

  it('never shares a resume buffer between sessions holding different chains', async () => {
    const first = await delegatedToken(nowSeconds() + 3600);
    const second = await delegatedToken(nowSeconds() + 7200);
    const cursor = await cursorFrom(t.app, '/changes', first.token);

    const conn = await openChangeFeed(t.app, '/changes', {
      token: second.token,
      headers: { 'Last-Event-ID': cursor },
    });
    try {
      const [, reset] = await conn.waitForFrames(2);
      expect(reset).toMatchObject({ event: 'reset', data: { reason: 'cursor_expired' } });
    } finally {
      await conn.close();
    }
  });

  it('does not reuse a buffer whose subscription was refused, once the chain holds again', async () => {
    const { token, cid } = await delegatedToken();
    const cursor = await cursorFrom(t.app, '/changes', token);

    const revocationId = await revoke(cid);
    await settle();
    const lifted = await req(t.app, 'DELETE', `/records/${revocationId}`, { token: TEST_TOKEN });
    expect(lifted.status).toBe(200);

    const conn = await openChangeFeed(t.app, '/changes', {
      token,
      headers: { 'Last-Event-ID': cursor },
    });
    try {
      const [, reset] = await conn.waitForFrames(2);
      expect(reset).toMatchObject({ event: 'reset', data: { reason: 'cursor_expired' } });
      await t.ctx.stack.patchContent(noteId, { title: 'edited' });
      const [, , frame] = await conn.waitForFrames(3);
      expect(frame).toMatchObject({ event: 'record', data: { recordId: noteId } });
    } finally {
      await conn.close();
    }
  });

  it('answers 401 to a reconnect with a refused chain, before any stream opens', async () => {
    const { token, cid } = await delegatedToken();
    // Filtered, so the buffer outlives the revocation and the reconnect finds it.
    const cursor = await cursorFrom(t.app, `/changes?${NOTES}`, token);
    await revoke(cid);
    await settle();

    const res = await t.app.request(`/changes?${NOTES}`, {
      headers: { Authorization: `Bearer ${token}`, 'Last-Event-ID': cursor },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('Content-Type')).toBeNull();
    expect(await res.text()).toBe('');
  });
});
