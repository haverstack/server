/**
 * An app holding a delegation, end to end: APIAdapter reads discovery,
 * performs the handshake with the chain, and acts for the subject against a
 * listening server.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { APIAdapter } from '@haverstack/adapter-api';
import { Stack } from '@haverstack/core';
import { generateDidKeypair } from '@haverstack/core/did';
import { didCredentialFromKeypair } from '@haverstack/core/wire';
import { issueDelegation } from '@haverstack/ucan';
import { startTestServer, type TestServer } from '../../src/testing.js';
import { ecdsaCredential } from '../ecdsaCredential.js';
import { familyOf } from '../setup.js';

const NOTE = 'com.example.delegated/note@1';

describe('APIAdapter with a credential that carries a chain', () => {
  let server: TestServer;
  beforeEach(async () => {
    server = await startTestServer();
    await server.ctx.stack.defineType({
      id: NOTE,
      name: 'Note',
      schema: { title: { kind: 'string' } },
    });
  });
  afterEach(async () => {
    await server.close();
  });

  it('signs in as the app and writes for the subject', async () => {
    const subject = ecdsaCredential('ES256');
    const app = didCredentialFromKeypair(await generateDidKeypair());
    await server.ctx.stack.grantType(familyOf(NOTE), {
      actions: ['create', 'read-own'],
      grantee: { kind: 'entity', entityId: subject.did },
    });
    const delegation = await issueDelegation({
      issuer: subject,
      audience: app.did,
      subject: subject.did,
      cmd: '/haverstack/record',
      pol: [['==', '.baseId', familyOf(NOTE)]],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const stack = await Stack.open(
      await APIAdapter.open({
        url: server.url,
        credential: { ...app, delegationChain: [delegation.bytes] },
        ownerEntityId: server.ctx.stack.ownerEntityId,
      }),
    );
    const written = await stack.create(NOTE, { title: 'for the subject' });

    expect(written.createdBy).toMatchObject({ subjectId: subject.did, principalId: app.did });
    expect((await stack.get(written.id))?.content).toEqual({ title: 'for the subject' });
    await stack.close();
  });
});
