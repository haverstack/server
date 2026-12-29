import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Hono } from 'hono';
import { newStoreSeed } from '@haverstack/core/adapter';
import { createApp } from '../../src/app.js';
import type { StackContext } from '../../src/stack.js';
import type { AppEnv } from '../../src/types.js';
import {
  createTestContext,
  logger,
  req,
  tempDbPath,
  testChangesApp,
  testConfig,
  TEST_TOKEN,
} from '../setup.js';
import { openChangeFeed } from '../changeFeedClient.js';
import { newIdentity, prepareSuccession, type Identity } from '../succession.js';

const NOTE_TYPE = 'com.example/note@1';

let dbPath: string;
let ctx: StackContext;
let app: Hono<AppEnv>;
let owner: Identity;
let next: Identity;
let succeed: () => Promise<void>;
let noteId: string;

beforeEach(async () => {
  dbPath = tempDbPath();
  owner = await newIdentity();
  ctx = await createTestContext(dbPath, newStoreSeed({ ownerEntityId: owner.did }));
  app = createApp(ctx, testConfig(dbPath), logger);
  await ctx.stack.defineType({
    id: NOTE_TYPE,
    name: 'Note',
    schema: { title: { kind: 'string' } },
  });
  noteId = (await ctx.stack.create(NOTE_TYPE, { title: 'private' })).id;
  ({ next, succeed } = await prepareSuccession(ctx.stack, owner));
});

afterEach(async () => {
  ctx.changeStreams.closeAll();
  await ctx.queryWorker.close();
  await ctx.stack.close();
  await ctx.tokens.close();
  ctx.nonces.close();
  ctx.installRequests.close();
  await rm(dirname(dbPath), { recursive: true, force: true }).catch(() => {});
});

async function tokenFor(did: string): Promise<string> {
  const { token } = await ctx.tokens.createToken({ principalId: did, subjectId: did });
  return token;
}

/** The note ids a session reads through GET /records, which runs on the worker pool. */
async function queriedNotes(token: string): Promise<string[]> {
  const { status, data } = await req(
    app,
    'GET',
    `/records?typeId=${encodeURIComponent(NOTE_TYPE)}`,
    { token },
  );
  expect(status).toBe(200);
  return (data as { records: { id: string }[] }).records.map((r) => r.id);
}

describe('after the stack owner is succeeded', () => {
  it('authenticates OWNER_TOKEN as the new owner', async () => {
    await succeed();

    const { status, data } = await req(app, 'POST', '/records', {
      token: TEST_TOKEN,
      body: { typeId: NOTE_TYPE, content: { title: 'after' } },
    });
    expect(status).toBe(200);
    expect(data).toMatchObject({ createdBy: { subjectId: next.did } });
  });

  it('issues a token for the new owner when POST /tokens names no principal', async () => {
    await succeed();

    const { status, data } = await req(app, 'POST', '/tokens', { token: TEST_TOKEN, body: {} });
    expect(status).toBe(201);
    expect(data).toMatchObject({ principalId: next.did, subjectId: next.did });
  });

  it('reports the new owner at discovery', async () => {
    await succeed();

    const { data } = await req(app, 'GET', '/.well-known/stack');
    expect(data).toMatchObject({ ownerEntityId: next.did });
  });

  it('answers a worker query under the new owner without a restart', async () => {
    const oldToken = await tokenFor(owner.did);
    const newToken = await tokenFor(next.did);
    // The pool has one worker, so these open the stack the later queries meet.
    expect(await queriedNotes(oldToken)).toEqual([noteId]);
    expect(await queriedNotes(newToken)).toEqual([]);

    await succeed();

    expect(await queriedNotes(oldToken)).toEqual([]);
    expect(await queriedNotes(newToken)).toEqual([noteId]);
    // A worker reopening leaves the process holding the storage lock.
    expect(existsSync(`${dbPath}.lock`)).toBe(true);
  });

  it('refuses the old owner a token when the request body arrives after the change', async () => {
    const oldToken = await tokenFor(owner.did);
    let body!: ReadableStreamDefaultController<Uint8Array>;
    let bodyRequested!: () => void;
    const requested = new Promise<void>((resolve) => {
      bodyRequested = resolve;
    });
    const request = new Request('http://localhost/tokens', {
      method: 'POST',
      // A declared length, so the body limit passes the request on unread.
      headers: {
        Authorization: `Bearer ${oldToken}`,
        'Content-Type': 'application/json',
        'Content-Length': '2',
      },
      body: new ReadableStream<Uint8Array>(
        {
          start: (controller) => {
            body = controller;
          },
          pull: () => bodyRequested(),
        },
        { highWaterMark: 0 },
      ),
      duplex: 'half',
    } as RequestInit);

    const response = app.request(request);
    await requested;
    await succeed();
    body.enqueue(new TextEncoder().encode('{}'));
    body.close();

    expect((await response).status).toBe(403);
  });
});

describe('GET /changes across a succession', () => {
  it('closes a stream opened with OWNER_TOKEN, and only that one', async () => {
    const changes = testChangesApp(ctx, testConfig(dbPath), {
      sessionCheckMs: 20,
      keepaliveMs: 60_000,
    });
    const ownerFeed = await openChangeFeed(changes, '/', { token: TEST_TOKEN });
    const mintedFeed = await openChangeFeed(changes, '/', { token: await tokenFor(owner.did) });
    let mintedEnded = false;
    void mintedFeed.ended.then(() => {
      mintedEnded = true;
    });
    await ownerFeed.waitForFrames(1);

    await succeed();

    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('the stream stayed open')), 2000).unref(),
    );
    await Promise.race([ownerFeed.ended, timeout]);
    expect(mintedEnded).toBe(false);
    await mintedFeed.close();
  });

  it('closes a stream the old owner holds open with includeUnlisted', async () => {
    const changes = testChangesApp(ctx, testConfig(dbPath), {
      sessionCheckMs: 20,
      keepaliveMs: 60_000,
    });
    const feed = await openChangeFeed(changes, '/?includeUnlisted=true', {
      token: await tokenFor(owner.did),
    });
    expect(feed.status).toBe(200);
    await feed.waitForFrames(1);

    await succeed();

    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('the stream stayed open')), 2000).unref(),
    );
    await Promise.race([feed.ended, timeout]);
  });

  it('refuses the old owner includeUnlisted on a stream it had opened before', async () => {
    const token = await tokenFor(owner.did);
    const first = await openChangeFeed(app, '/changes?includeUnlisted=true', { token });
    expect(first.status).toBe(200);
    await first.close();

    await succeed();

    const { status } = await req(app, 'GET', '/changes?includeUnlisted=true', { token });
    expect(status).toBe(403);
  });
});
