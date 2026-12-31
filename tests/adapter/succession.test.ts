/**
 * The owner's succession end to end: the commitment recorded over HTTP, the
 * chain presented by APIAdapter.succeed() to a listening server.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { APIAdapter } from '@haverstack/adapter-api';
import { newStoreSeed } from '@haverstack/core/adapter';
import { base64urlEncode, buildAuthChallengePayload } from '@haverstack/core/wire';
import { issueSuccession, issueSuccessorCommitment } from '@haverstack/ucan';
import { startTestServer, type TestServer } from '../../src/testing.js';
import { newIdentity, type Identity } from '../succession.js';

let server: TestServer;
let owner: Identity;

beforeEach(async () => {
  owner = await newIdentity();
  server = await startTestServer(newStoreSeed({ ownerEntityId: owner.did }));
  await server.ctx.stack.create('_entity@1', { did: owner.did, name: 'Owner' });
});

afterEach(async () => {
  await server.close();
});

async function send(method: string, path: string, body?: unknown, token?: string) {
  return fetch(`${server.url}${path}`, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function signIn({ did, sign }: Identity): Promise<string> {
  const challenge = await send('POST', '/auth/challenge', { did });
  const { nonce } = (await challenge.json()) as { nonce: string };
  const payload = buildAuthChallengePayload({ origin: server.url, did, nonce });
  const signature = base64urlEncode(await sign(payload));
  const res = await send('POST', '/auth/token', { did, nonce, signature });
  return ((await res.json()) as { token: string }).token;
}

describe("APIAdapter.succeed() for the stack owner's identity", () => {
  it('moves owner access from the old key to the new one', async () => {
    const offline = await newIdentity();
    const next = await newIdentity();
    const commitment = await issueSuccessorCommitment({
      identity: owner,
      successorDid: offline.did,
    });
    const oldToken = await signIn(owner);
    const recorded = await send(
      'PATCH',
      '/entity/content',
      { successor: base64urlEncode(commitment.bytes) },
      oldToken,
    );
    expect(recorded.status).toBe(200);

    const succession = await issueSuccession({
      successor: offline,
      identityDid: owner.did,
      newDid: next.did,
    });
    const adapter = await APIAdapter.open({ url: server.url, credential: next });
    const chain = [commitment.bytes, succession.bytes];
    const expected = { from: owner.did, to: next.did };
    expect(await adapter.succeed(chain)).toEqual(expected);
    expect(await adapter.succeed(chain)).toEqual(expected);
    expect(adapter.ownerEntityId).toBe(next.did);

    // GET /tokens is the owner's alone.
    expect((await send('GET', '/tokens', undefined, await signIn(next))).status).toBe(200);
    expect((await send('GET', '/tokens', undefined, oldToken)).status).toBe(403);
  });
});
