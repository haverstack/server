import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SYSTEM_TYPES, generateId } from '@haverstack/core';
import {
  buildTestApp,
  req,
  TEST_TOKEN,
  TEST_ENTITY_ID,
  OTHER_ENTITY_ID,
  type TestApp,
  familyOf,
} from '../setup.js';

const NOTE_TYPE_ID = 'com.example.test/note@1';
const GRANT_TYPE_ID = `${SYSTEM_TYPES.GRANT}@1`;

async function seedType(ctx: TestApp['ctx']) {
  return ctx.stack.defineType({
    id: NOTE_TYPE_ID,
    name: 'Note',
    schema: {
      title: { kind: 'string' as const },
      body: { kind: 'text' as const, required: true as const },
    },
  });
}

async function seedRecord(ctx: TestApp['ctx'], overrides: Record<string, unknown> = {}) {
  return ctx.stack.create(NOTE_TYPE_ID, { body: 'Hello world', ...overrides });
}

describe('Records', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await buildTestApp();
    await seedType(t.ctx);
  });
  afterEach(async () => {
    await t.cleanup();
  });

  describe('POST /records', () => {
    it('creates a record and returns a server-generated id', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: {
          typeId: NOTE_TYPE_ID,
          content: { body: 'Test note' },
        },
      });
      expect(status).toBe(200);
      const d = data as Record<string, unknown>;
      expect(typeof d.id).toBe('string');
      expect(d.typeId).toBe(NOTE_TYPE_ID);
      expect((d.content as Record<string, unknown>).body).toBe('Test note');
    });

    it('returns 400 when typeId is missing', async () => {
      const { status } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { content: { body: 'x' } },
      });
      expect(status).toBe(400);
    });

    it('returns 401 without auth', async () => {
      const { status } = await req(t.app, 'POST', '/records', {
        body: { typeId: NOTE_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(401);
    });

    it('returns 400 for a typeId that has not been defined', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: 'com.example.test/article@1', content: { body: 'x' } },
      });
      expect(status).toBe(400);
      const d = data as { error: { code: string; message: string } };
      expect(d.error.code).toBe('bad_request');
      expect(d.error.message).toBe(
        'Unknown type: "com.example.test/article@1". Call defineType() first.',
      );
    });

    it('returns 422 when a required content field is missing', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: {} },
      });
      expect(status).toBe(422);
      const d = data as { error: { code: string; message: string; details: unknown[] } };
      expect(d.error.code).toBe('validation');
      expect(typeof d.error.message).toBe('string');
      expect(Array.isArray(d.error.details)).toBe(true);
      expect(d.error.details.length).toBeGreaterThan(0);
    });
  });

  describe('GET /records/:id', () => {
    it('returns a record by id', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'GET', `/records/${record.id}`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      expect((data as Record<string, unknown>).id).toBe(record.id);
    });

    it('returns 404 for unknown id', async () => {
      const { status } = await req(t.app, 'GET', '/records/nonexistent', { token: TEST_TOKEN });
      expect(status).toBe(404);
    });

    it('anonymous gets 404 + WWW-Authenticate for a private record, not 403', async () => {
      const record = await seedRecord(t.ctx);
      const res = await t.app.request(`/records/${record.id}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    });

    it('anonymous can read a public record', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'public content' },
        {
          permissions: [{ kind: 'anyone', label: 'read' }],
        },
      );
      const { status, data } = await req(t.app, 'GET', `/records/${record.id}`);
      expect(status).toBe(200);
      expect((data as Record<string, unknown>).id).toBe(record.id);
    });

    it('entity with a read grant can read the record', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'shared content' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'GET', `/records/${record.id}`, { token });
      expect(status).toBe(200);
    });

    it('entity without a grant gets 404, not 403, and no WWW-Authenticate (already authenticated)', async () => {
      const record = await seedRecord(t.ctx);
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const res = await t.app.request(`/records/${record.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(404);
      expect(res.headers.get('WWW-Authenticate')).toBeNull();
    });
  });

  describe('GET /records', () => {
    it('returns records list', async () => {
      await seedRecord(t.ctx, { body: 'Note 1' });
      await seedRecord(t.ctx, { body: 'Note 2' });
      const { status, data } = await req(t.app, 'GET', '/records', { token: TEST_TOKEN });
      expect(status).toBe(200);
      const d = data as { records: unknown[] };
      expect(d.records).toHaveLength(2);
    });

    it('filters by typeId query param', async () => {
      await seedRecord(t.ctx);
      const { data } = await req(
        t.app,
        'GET',
        `/records?typeId=${encodeURIComponent(NOTE_TYPE_ID)}`,
        { token: TEST_TOKEN },
      );
      expect((data as { records: unknown[] }).records).toHaveLength(1);
    });

    it('filters by createdBefore/createdAfter query params', async () => {
      await seedRecord(t.ctx);
      const future = new Date(Date.now() + 60_000).toISOString();
      const past = new Date(0).toISOString();

      const { data: before } = await req(
        t.app,
        'GET',
        `/records?createdBefore=${encodeURIComponent(future)}`,
        { token: TEST_TOKEN },
      );
      expect((before as { records: unknown[] }).records).toHaveLength(1);

      const { data: after } = await req(
        t.app,
        'GET',
        `/records?createdAfter=${encodeURIComponent(future)}`,
        { token: TEST_TOKEN },
      );
      expect((after as { records: unknown[] }).records).toHaveLength(0);

      const { data: narrow } = await req(
        t.app,
        'GET',
        `/records?createdAfter=${encodeURIComponent(past)}&createdBefore=${encodeURIComponent(future)}`,
        { token: TEST_TOKEN },
      );
      expect((narrow as { records: unknown[] }).records).toHaveLength(1);
    });

    it('filters by relatedTo, narrowed further by relatedToLabel', async () => {
      const target = await seedRecord(t.ctx, { body: 'target' });
      const child = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'child' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'child',
              target: { kind: 'record', recordId: target.id },
            },
          ],
        },
      );
      await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'sibling' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'sibling',
              target: { kind: 'record', recordId: target.id },
            },
          ],
        },
      );

      const { data: unlabeled } = await req(
        t.app,
        'GET',
        `/records?relatedTo=${encodeURIComponent(target.id)}`,
        { token: TEST_TOKEN },
      );
      expect((unlabeled as { records: Array<{ id: string }> }).records).toHaveLength(2);

      const { data: labeled } = await req(
        t.app,
        'GET',
        `/records?relatedTo=${encodeURIComponent(target.id)}&relatedToLabel=child`,
        { token: TEST_TOKEN },
      );
      const labeledRecords = (labeled as { records: Array<{ id: string }> }).records;
      expect(labeledRecords).toHaveLength(1);
      expect(labeledRecords[0]!.id).toBe(child.id);
    });

    it('filters by relatedToEntity, distinct from relatedTo', async () => {
      const entityChild = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'entity-child' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'author',
              target: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );

      const { status, data } = await req(
        t.app,
        'GET',
        `/records?relatedToEntity=${encodeURIComponent(OTHER_ENTITY_ID)}`,
        { token: TEST_TOKEN },
      );
      expect(status).toBe(200);
      const records = (data as { records: Array<{ id: string }> }).records;
      expect(records).toHaveLength(1);
      expect(records[0]!.id).toBe(entityChild.id);
    });

    it('filters by relatedToNs, and relatedToId narrows to one target in the namespace', async () => {
      const syndicated = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'syndicated' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'syndicated-to',
              target: {
                kind: 'external',
                ns: 'atproto',
                id: 'at://did:plc:abc/app.bsky.feed.post/1',
              },
            },
          ],
        },
      );
      await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'other-namespace' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'syndicated-to',
              target: { kind: 'external', ns: 'activitypub', id: 'https://example.social/1' },
            },
          ],
        },
      );

      const { data: nsOnly } = await req(t.app, 'GET', '/records?relatedToNs=atproto', {
        token: TEST_TOKEN,
      });
      const nsRecords = (nsOnly as { records: Array<{ id: string }> }).records;
      expect(nsRecords).toHaveLength(1);
      expect(nsRecords[0]!.id).toBe(syndicated.id);

      const { data: nsAndId } = await req(
        t.app,
        'GET',
        `/records?relatedToNs=atproto&relatedToId=${encodeURIComponent('at://did:plc:abc/app.bsky.feed.post/1')}`,
        { token: TEST_TOKEN },
      );
      const nsIdRecords = (nsAndId as { records: Array<{ id: string }> }).records;
      expect(nsIdRecords).toHaveLength(1);
      expect(nsIdRecords[0]!.id).toBe(syndicated.id);
    });

    it('relatedToLabel alone (no target) matches every target under that label', async () => {
      const recordChild = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'record-child' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'reply-to',
              target: { kind: 'record', recordId: (await seedRecord(t.ctx)).id },
            },
          ],
        },
      );
      const entityChild = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'entity-child' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'reply-to',
              target: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );

      const { status, data } = await req(t.app, 'GET', '/records?relatedToLabel=reply-to', {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      const ids = (data as { records: Array<{ id: string }> }).records.map((r) => r.id).sort();
      expect(ids).toEqual([recordChild.id, entityChild.id].sort());
    });

    it('an absent relatedToStack matches only local record targets', async () => {
      const target = await seedRecord(t.ctx, { body: 'target' });
      const local = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'local' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'ref',
              target: { kind: 'record', recordId: target.id },
            },
          ],
        },
      );
      await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'remote' },
        {
          associations: [
            {
              kind: 'relationship',
              label: 'ref',
              target: {
                kind: 'record',
                recordId: target.id,
                stackUrl: 'https://other.example/stack',
              },
            },
          ],
        },
      );

      const { data: withoutStack } = await req(
        t.app,
        'GET',
        `/records?relatedTo=${encodeURIComponent(target.id)}`,
        { token: TEST_TOKEN },
      );
      const withoutStackRecords = (withoutStack as { records: Array<{ id: string }> }).records;
      expect(withoutStackRecords).toHaveLength(1);
      expect(withoutStackRecords[0]!.id).toBe(local.id);

      const { data: withStack } = await req(
        t.app,
        'GET',
        `/records?relatedTo=${encodeURIComponent(target.id)}&relatedToStack=${encodeURIComponent('https://other.example/stack')}`,
        { token: TEST_TOKEN },
      );
      const withStackRecords = (withStack as { records: Array<{ id: string }> }).records;
      expect(withStackRecords).toHaveLength(1);
      expect(withStackRecords[0]!.id).not.toBe(local.id);
    });

    // Mixed relatedTo scopes, and a qualifier param without the param it
    // qualifies, are parsing rejections pinned once at the unit level in
    // @haverstack/core's wire-request.test.ts rather than here — see
    // server#114. What stays below is validation deeper than parsing: an
    // empty relatedToStack/relatedToId passes the parser raw and is only
    // rejected by target validation, which the parser doesn't own.

    it('rejects an empty relatedToStack with 400 rather than treating it as local or a wildcard', async () => {
      const target = await seedRecord(t.ctx, { body: 'target' });
      const { status, data } = await req(
        t.app,
        'GET',
        `/records?relatedTo=${encodeURIComponent(target.id)}&relatedToStack=`,
        { token: TEST_TOKEN },
      );
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    it('rejects an empty relatedToId with 400', async () => {
      const { status, data } = await req(
        t.app,
        'GET',
        '/records?relatedToNs=atproto&relatedToId=',
        {
          token: TEST_TOKEN,
        },
      );
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    it('anonymous query returns only public records', async () => {
      await seedRecord(t.ctx, { body: 'private' });
      await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'public' },
        { permissions: [{ kind: 'anyone', label: 'read' }] },
      );
      const { data } = await req(t.app, 'GET', '/records');
      const d = data as { records: Array<{ content: { body: string } }> };
      expect(d.records).toHaveLength(1);
      expect(d.records[0].content.body).toBe('public');
    });
  });

  describe('POST /records/query', () => {
    it('accepts a full StackQuery body', async () => {
      await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'POST', '/records/query', {
        token: TEST_TOKEN,
        body: {
          filter: { typeId: NOTE_TYPE_ID },
          sort: { field: 'createdAt', direction: 'desc' },
          limit: 10,
        },
      });
      expect(status).toBe(200);
      const d = data as { records: unknown[] };
      expect(d.records).toHaveLength(1);
    });

    it('anonymous query returns only public records', async () => {
      await seedRecord(t.ctx, { body: 'private' });
      await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'public' },
        { permissions: [{ kind: 'anyone', label: 'read' }] },
      );
      const { status, data } = await req(t.app, 'POST', '/records/query', {
        body: { filter: { typeId: NOTE_TYPE_ID } },
      });
      expect(status).toBe(200);
      const d = data as { records: Array<{ content: { body: string } }> };
      expect(d.records).toHaveLength(1);
      expect(d.records[0].content.body).toBe('public');
    });
  });

  describe('PATCH /records/:id/content', () => {
    it('merges content (does not overwrite unmentioned fields)', async () => {
      const record = await seedRecord(t.ctx, { body: 'original', title: 'My title' });
      const { status, data } = await req(t.app, 'PATCH', `/records/${record.id}/content`, {
        token: TEST_TOKEN,
        body: { body: 'Updated body' },
      });
      expect(status).toBe(200);
      const d = data as Record<string, unknown>;
      const content = d.content as Record<string, unknown>;
      expect(content.body).toBe('Updated body');
      expect(content.title).toBe('My title');
      expect(d.version).toBe(2);
    });

    it('snapshots the previous version on update', async () => {
      const record = await seedRecord(t.ctx);
      await req(t.app, 'PATCH', `/records/${record.id}/content`, {
        token: TEST_TOKEN,
        body: { body: 'v2' },
      });
      const versions = await t.ctx.adapter.getVersions(record.id);
      expect(versions).toHaveLength(1);
      expect(versions[0].version).toBe(1);
    });

    it('returns 403 when requester lacks write access', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'hi' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'PATCH', `/records/${record.id}/content`, {
        token: token,
        body: { body: 'hacked' },
      });
      expect(status).toBe(403);
    });
  });

  describe('DELETE /records/:id', () => {
    it('soft-deletes by default, answering with the deleted record', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'DELETE', `/records/${record.id}`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      expect((data as Record<string, unknown>).deletedAt).toBeDefined();
      const after = await t.ctx.adapter.getRecord(record.id);
      expect(after?.deletedAt).toBeDefined();
    });

    it('purges with ?purge=true (owner), answering with the record it destroyed', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'DELETE', `/records/${record.id}?purge=true`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      expect((data as { id: string }).id).toBe(record.id);
      expect(await t.ctx.adapter.getRecord(record.id)).toBeNull();
    });

    it('names the files a purge stranded in the body it answers with', async () => {
      const uploaded = await t.ctx.stack.putAttachment(new Uint8Array([1, 2, 3]), {
        mimeType: 'image/png',
        filename: 'cover.png',
      });
      const record = await t.ctx.stack.create(NOTE_TYPE_ID, { body: 'with a cover' });
      await t.ctx.stack.editAssociations(record.id, [
        {
          op: 'add',
          association: {
            kind: 'attachment',
            label: 'cover',
            fileId: uploaded.content.fileId,
          },
        },
      ]);

      // Every other row naming the file is gone once this returns, so the
      // body is the requester's one chance to hold the argument
      // deleteAttachment() takes.
      const { status, data } = await req(t.app, 'DELETE', `/records/${record.id}?purge=true`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      const associations = (data as { associations?: Array<{ fileId?: string }> }).associations;
      expect(associations?.map((a) => a.fileId)).toContain(uploaded.content.fileId);
    });

    it('answers 404 for a purge of a record that is not there', async () => {
      const { status } = await req(t.app, 'DELETE', '/records/1hk153x00099?purge=true', {
        token: TEST_TOKEN,
      });
      expect(status).toBe(404);
    });

    it('non-owner with write access can soft-delete', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'shared' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
            {
              kind: 'permission',
              label: 'write',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'DELETE', `/records/${record.id}`, { token });
      expect(status).toBe(200);
      const after = await t.ctx.adapter.getRecord(record.id);
      expect(after?.deletedAt).toBeDefined();
    });

    it('non-owner gets 403 on purge even with write access', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'shared' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
            {
              kind: 'permission',
              label: 'write',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'DELETE', `/records/${record.id}?purge=true`, { token });
      expect(status).toBe(403);
      expect(await t.ctx.adapter.getRecord(record.id)).not.toBeNull();
    });

    it('succeeds when If-Match names the current version', async () => {
      const record = await seedRecord(t.ctx);
      const { status } = await req(t.app, 'DELETE', `/records/${record.id}`, {
        token: TEST_TOKEN,
        headers: { 'If-Match': `"${record.version}"` },
      });
      expect(status).toBe(200);
    });

    it('returns 412 version_conflict on an If-Match mismatch, leaving the record untouched', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'DELETE', `/records/${record.id}`, {
        token: TEST_TOKEN,
        headers: { 'If-Match': `"${record.version + 1}"` },
      });
      expect(status).toBe(412);
      expect((data as { error: { code: string } }).error.code).toBe('version_conflict');
      expect((await t.ctx.adapter.getRecord(record.id))?.deletedAt).toBeUndefined();
    });
  });

  describe('GET /records/:id/journal', () => {
    it.each(['journal', 'versions'])('refuses limit=0 on /%s with 400', async (history) => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'GET', `/records/${record.id}/${history}?limit=0`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });
  });

  describe('_attachment@1 immutable field protection', () => {
    // Enforced by ScopedStack (docs/spec/attachments.md § The _attachment
    // record type) — putAttachment() itself returns the created record, so
    // no separate query is needed to find it.
    async function seedAttachment(ctx: TestApp['ctx']) {
      const record = await ctx.stack.putAttachment(new TextEncoder().encode('hello'), {
        mimeType: 'text/plain',
        filename: 'hello.txt',
      });
      return { fileId: (record.content as { fileId: string }).fileId, record };
    }

    /** Refused as a conflict naming the field, and the record left as it was. */
    async function expectImmutable(body: Record<string, unknown>, field: string) {
      const { record } = await seedAttachment(t.ctx);
      const { status, data } = await req(t.app, 'PATCH', `/records/${record.id}/content`, {
        token: TEST_TOKEN,
        body,
      });
      expect(status).toBe(409);
      const { error } = data as { error: { code: string; message: string } };
      expect(error.code).toBe('conflict');
      expect(error.message).toBe(`Cannot change _attachment.${field}: it is immutable once set.`);
      expect((await t.ctx.stack.get(record.id))?.content).toEqual(record.content);
    }

    it('returns 409 when PATCH attempts to change fileId', async () => {
      await expectImmutable({ fileId: 'tampered-id' }, 'fileId');
    });

    it('returns 409 when PATCH attempts to change size', async () => {
      await expectImmutable({ size: 9999 }, 'size');
    });

    it('returns 409 when PATCH attempts to change mimeType', async () => {
      await expectImmutable({ mimeType: 'text/html' }, 'mimeType');
    });

    it('refuses a PATCH changing several immutable fields, naming the first', async () => {
      await expectImmutable({ fileId: 'x', size: 0, mimeType: 'text/html' }, 'fileId');
    });

    it('allows PATCH to change filename', async () => {
      const { record } = await seedAttachment(t.ctx);
      const { status, data } = await req(t.app, 'PATCH', `/records/${record.id}/content`, {
        token: TEST_TOKEN,
        body: { filename: 'renamed.txt' },
      });
      expect(status).toBe(200);
      const content = (data as { content: Record<string, unknown> }).content;
      expect(content.filename).toBe('renamed.txt');
      expect(content.fileId).toBeDefined();
    });
  });

  describe('_grant@1 write protection', () => {
    it('refuses to grant privileges on _grant/_config/_app (privilege-escalation guard)', async () => {
      // stack.grantType() forecloses the escalation at the source: a grant
      // targeting _grant cannot be handed out at all, so a non-owner has
      // nothing to escalate with.
      await expect(
        t.ctx.stack.grantType(familyOf(GRANT_TYPE_ID), {
          actions: ['update-own'],
          grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
        }),
      ).rejects.toThrow(/privilege escalation/);
    });

    it('returns 403 when non-owner tries to PATCH a grant record, even with direct write permission on it', async () => {
      // ScopedStack refuses writes to any _grant record unconditionally,
      // "whatever its own permissions say" — set an explicit write grant on
      // this one record (bypassing stack.grantType()'s own refusal by creating
      // it directly) to prove the fence holds regardless.
      const grantRecord = await t.ctx.stack.create(
        GRANT_TYPE_ID,
        {
          baseId: familyOf(NOTE_TYPE_ID),
          actions: ['read-own'],
          grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
        },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
            {
              kind: 'permission',
              label: 'write',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const { status } = await req(t.app, 'PATCH', `/records/${grantRecord.id}/content`, {
        token: token,
        body: { actions: ['read-any', 'update-any', 'delete-any'] },
      });
      expect(status).toBe(403);
    });

    it('returns 403 when non-owner tries to soft-DELETE a grant record, even with direct write permission on it', async () => {
      // stack.grantType() doesn't give the grantee read access to the grant
      // record itself, only to what it grants — which 404s under the
      // disclosure rule (docs/spec/disclosure.md) rather than exercise the
      // write-protection fence this test targets. Set an explicit read+write
      // permission directly on the grant record instead (same approach as
      // the PATCH sibling above) so the requester can read it, and the
      // refusal proven here is really "_grant records refuse deletion"
      // rather than "can't read it".
      const grantRecord = await t.ctx.stack.create(
        GRANT_TYPE_ID,
        {
          baseId: familyOf(NOTE_TYPE_ID),
          actions: ['read-own'],
          grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
        },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
            {
              kind: 'permission',
              label: 'write',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const { status } = await req(t.app, 'DELETE', `/records/${grantRecord.id}`, { token });
      expect(status).toBe(403);
      expect(await t.ctx.adapter.getRecord(grantRecord.id)).not.toBeNull();
    });

    it('allows the owner to PATCH a grant record', async () => {
      const grantRecord = await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['read-own'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });

      const { status, data } = await req(t.app, 'PATCH', `/records/${grantRecord.id}/content`, {
        token: TEST_TOKEN,
        body: { actions: ['read-own', 'read-any'] },
      });
      expect(status).toBe(200);
      const content = (data as { content: Record<string, unknown> }).content;
      expect(content.actions).toEqual(['read-own', 'read-any']);
    });

    it('allows the owner to soft-DELETE a grant record', async () => {
      const grantRecord = await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['read-own'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });

      const { status } = await req(t.app, 'DELETE', `/records/${grantRecord.id}`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      const after = await t.ctx.adapter.getRecord(grantRecord.id);
      expect(after?.deletedAt).toBeDefined();
    });

    it('blocks escalation: a write-holder on a grant record cannot expand its actions', async () => {
      // stack.grantType() refuses to grant update-own on _grant (see the first
      // test in this block), so the escalation vector this test guards
      // against is reached the only way open to it: a grant record with an
      // explicit record-level write permission on itself.
      const readGrant = await t.ctx.stack.create(
        GRANT_TYPE_ID,
        {
          baseId: familyOf(NOTE_TYPE_ID),
          actions: ['read-own'],
          grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
        },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
            {
              kind: 'permission',
              label: 'write',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const { status } = await req(t.app, 'PATCH', `/records/${readGrant.id}/content`, {
        token: token,
        body: { typeId: NOTE_TYPE_ID, actions: ['read-any', 'update-any', 'delete-any'] },
      });
      expect(status).toBe(403);

      const unchanged = await t.ctx.adapter.getRecord(readGrant.id);
      expect((unchanged?.content as { actions: string[] }).actions).toEqual(['read-own']);
    });
  });

  // All Stack-level invariants (docs/spec.md § The _config record) —
  // inherited for free, so the server's job is only to test them.
  describe('_config protection', () => {
    it('refuses to delete _config, soft or purge', async () => {
      const { status: soft } = await req(t.app, 'DELETE', '/records/_config', {
        token: TEST_TOKEN,
      });
      expect(soft).toBe(409);

      const { status: purged } = await req(t.app, 'DELETE', '/records/_config?purge=true', {
        token: TEST_TOKEN,
      });
      expect(purged).toBe(409);
    });

    it('refuses to change _config.ownerEntityId', async () => {
      const { status } = await req(t.app, 'PATCH', '/records/_config/content', {
        token: TEST_TOKEN,
        body: { ownerEntityId: OTHER_ENTITY_ID },
      });
      expect(status).toBe(409);
    });

    it('is invisible to query() regardless of filter', async () => {
      const { data } = await req(t.app, 'GET', '/records', { token: TEST_TOKEN });
      const records = (data as { records: Array<{ typeId: string }> }).records;
      expect(records.some((r) => r.typeId.startsWith('_config'))).toBe(false);

      const { data: filtered } = await req(t.app, 'GET', '/records?typeId=_config@1', {
        token: TEST_TOKEN,
      });
      expect((filtered as { records: unknown[] }).records).toHaveLength(0);
    });

    it('refuses a write from a non-owner who cannot read it with 403', async () => {
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      expect((await req(t.app, 'GET', '/records/_config', { token })).status).toBe(404);

      const { status, data } = await req(t.app, 'PATCH', '/records/_config/content', {
        token,
        body: { ownerEntityId: OTHER_ENTITY_ID },
      });
      expect(status).toBe(403);
      expect((data as { error: { code: string } }).error.code).toBe('permission');
    });

    it('is still addressable directly by id for the owner', async () => {
      const { status, data } = await req(t.app, 'GET', '/records/_config', { token: TEST_TOKEN });
      expect(status).toBe(200);
      expect((data as { id: string }).id).toBe('_config');
    });
  });

  describe('_app binding rules', () => {
    const APP_TYPE_ID = `${SYSTEM_TYPES.APP}@1`;

    it('refuses a non-owner create attempt (owner-only to set)', async () => {
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'POST', '/records', {
        token,
        body: {
          typeId: APP_TYPE_ID,
          content: { did: 'did:key:zNonOwner', appId: 'app-x', name: 'X' },
        },
      });
      expect(status).toBe(403);
    });

    it('refuses to grant create on _app (privilege-escalation guard, same as _grant/_config)', async () => {
      await expect(
        t.ctx.stack.grantType(familyOf(APP_TYPE_ID), {
          actions: ['create'],
          grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
        }),
      ).rejects.toThrow(/privilege escalation/);
    });

    it('refuses a second binding claiming an already-bound did', async () => {
      await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: {
          typeId: APP_TYPE_ID,
          content: { did: 'did:key:zShared', appId: 'app-1', name: 'One' },
        },
      });
      const { status } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: {
          typeId: APP_TYPE_ID,
          content: { did: 'did:key:zShared', appId: 'app-2', name: 'Two' },
        },
      });
      expect(status).toBe(409);
    });

    it('refuses to change did or appId once set, but allows name', async () => {
      const { data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: {
          typeId: APP_TYPE_ID,
          content: { did: 'did:key:zImmutable', appId: 'app-immutable', name: 'Original' },
        },
      });
      const id = (data as { id: string }).id;

      const { status: didChange } = await req(t.app, 'PATCH', `/records/${id}/content`, {
        token: TEST_TOKEN,
        body: { did: 'did:key:zChanged' },
      });
      expect(didChange).toBe(409);

      const { status: appIdChange } = await req(t.app, 'PATCH', `/records/${id}/content`, {
        token: TEST_TOKEN,
        body: { appId: 'changed' },
      });
      expect(appIdChange).toBe(409);

      const { status: nameChange, data: renamed } = await req(
        t.app,
        'PATCH',
        `/records/${id}/content`,
        { token: TEST_TOKEN, body: { name: 'Renamed' } },
      );
      expect(nameChange).toBe(200);
      expect((renamed as { content: { name: string } }).content.name).toBe('Renamed');
    });
  });

  describe('reserved content keys', () => {
    // A wire body arrives as JSON text; JSON.parse (unlike a JS object
    // literal) creates a genuine own property named "__proto__", which is
    // exactly the shape a malicious request body would take.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      it(`rejects "${key}" as a content field with 422`, async () => {
        const body = JSON.parse(
          `{"typeId":"${NOTE_TYPE_ID}","content":{"body":"x","${key}":{"evil":true}}}`,
        );
        const { status, data } = await req(t.app, 'POST', '/records', { token: TEST_TOKEN, body });
        expect(status).toBe(422);
        const details = (data as { error: { details: Array<{ path: string }> } }).error.details;
        expect(details.some((d) => d.path === key)).toBe(true);
      });
    }
  });

  describe('non-owner _attachment@1 direct create', () => {
    const ATTACHMENT_TYPE_ID = `${SYSTEM_TYPES.ATTACHMENT}@1`;

    it('refuses a create-grant holder with no readable reference to the fileId', async () => {
      const bytes = new TextEncoder().encode('unreferenced');
      const record = await t.ctx.stack.putAttachment(bytes, { mimeType: 'text/plain' });
      const fileId = (record.content as { fileId: string }).fileId;
      await t.ctx.stack.grantType(familyOf(ATTACHMENT_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const { status } = await req(t.app, 'POST', '/records', {
        token,
        body: {
          typeId: ATTACHMENT_TYPE_ID,
          content: { fileId, mimeType: 'text/plain', size: bytes.byteLength },
        },
      });
      expect(status).toBe(403);
    });

    it('allows a create-grant holder who can already read a record referencing the fileId', async () => {
      const bytes = new TextEncoder().encode('referenced');
      const record = await t.ctx.stack.putAttachment(bytes, { mimeType: 'text/plain' });
      const fileId = (record.content as { fileId: string }).fileId;
      await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'ref' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
          associations: [{ kind: 'attachment', label: 'file', fileId }],
        },
      );
      await t.ctx.stack.grantType(familyOf(ATTACHMENT_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const { status } = await req(t.app, 'POST', '/records', {
        token,
        body: {
          typeId: ATTACHMENT_TYPE_ID,
          content: { fileId, mimeType: 'text/plain', size: bytes.byteLength },
        },
      });
      expect(status).toBe(200);
    });
  });

  describe('Delegation (principal/subject)', () => {
    const APP_ID = 'app-entity-id-00000004';
    const SUBJECT_ID = 'subject-entity-id-00000005';

    it('a delegated session stamps createdBy with the subject and the principal', async () => {
      // Delegated authority is the intersection of both parties' grants.
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: SUBJECT_ID },
      });
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: APP_ID },
      });
      const { token } = await t.ctx.adapter.createToken({
        subjectId: SUBJECT_ID,
        principalId: APP_ID,
      });

      const { status, data } = await req(t.app, 'POST', '/records', {
        token,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'delegated note' } },
      });
      expect(status).toBe(200);
      const d = data as { createdBy: { subjectId: string; principalId?: string } };
      expect(d.createdBy).toEqual({ subjectId: SUBJECT_ID, principalId: APP_ID });
    });

    it('a delegated create is refused when only one party holds the create grant', async () => {
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: SUBJECT_ID },
      });
      // APP_ID (the principal) has no grant of its own.
      const { token } = await t.ctx.adapter.createToken({
        subjectId: SUBJECT_ID,
        principalId: APP_ID,
      });

      const { status } = await req(t.app, 'POST', '/records', {
        token,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'should be refused' } },
      });
      expect(status).toBe(403);
    });

    it('filters by ?createdByPrincipal=', async () => {
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: SUBJECT_ID },
      });
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: APP_ID },
      });
      const { token } = await t.ctx.adapter.createToken({
        subjectId: SUBJECT_ID,
        principalId: APP_ID,
      });
      await req(t.app, 'POST', '/records', {
        token,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'delegated note' } },
      });
      await seedRecord(t.ctx); // owner-authored, no principalId

      const { data } = await req(
        t.app,
        'GET',
        `/records?createdByPrincipal=${encodeURIComponent(APP_ID)}`,
        { token: TEST_TOKEN },
      );
      const records = (data as { records: Array<{ createdBy: { principalId?: string } }> }).records;
      expect(records).toHaveLength(1);
      expect(records[0].createdBy.principalId).toBe(APP_ID);
    });
  });

  describe('POST /records — client-minted id', () => {
    it('accepts a client-supplied id', async () => {
      const id = generateId();
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { id, typeId: NOTE_TYPE_ID, content: { body: 'minted' } },
      });
      expect(status).toBe(200);
      expect((data as { id: string }).id).toBe(id);
    });

    it('generates an id when none is supplied', async () => {
      const { data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'generated' } },
      });
      expect(typeof (data as { id: string }).id).toBe('string');
      expect((data as { id: string }).id).not.toBe('');
    });

    it('rejects a malformed-charset id with 400 bad_request', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { id: '1hk153x0000!', typeId: NOTE_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    it('rejects a wrong-length id with 400 bad_request', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { id: 'short-id', typeId: NOTE_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    it('rejects a reserved "_" prefix id with 400 bad_request', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { id: '_hk153x00001', typeId: NOTE_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    it('rejects a duplicate id with 409 conflict', async () => {
      const id = generateId();
      await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { id, typeId: NOTE_TYPE_ID, content: { body: 'first' } },
      });
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { id, typeId: NOTE_TYPE_ID, content: { body: 'second' } },
      });
      expect(status).toBe(409);
      expect((data as { error: { code: string } }).error.code).toBe('conflict');
    });
  });

  describe('POST /records — createdAt/updatedAt (backdating on import)', () => {
    it('owner acting alone can backdate createdAt, and updatedAt defaults to it', async () => {
      // id omitted: derived from createdAt's timestamp rather than "now".
      const createdAt = new Date('2020-01-01T00:00:00.000Z');
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'imported' }, createdAt },
      });
      expect(status).toBe(200);
      const d = data as { createdAt: string; updatedAt: string };
      expect(new Date(d.createdAt)).toEqual(createdAt);
      expect(new Date(d.updatedAt)).toEqual(createdAt);
    });

    it('owner acting alone can set updatedAt separately from createdAt', async () => {
      const createdAt = new Date('2020-01-01T00:00:00.000Z');
      const updatedAt = new Date('2020-06-01T00:00:00.000Z');
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'imported' }, createdAt, updatedAt },
      });
      expect(status).toBe(200);
      const d = data as { createdAt: string; updatedAt: string };
      expect(new Date(d.createdAt)).toEqual(createdAt);
      expect(new Date(d.updatedAt)).toEqual(updatedAt);
    });

    it('rejects updatedAt earlier than createdAt with 422 validation', async () => {
      const createdAt = new Date('2020-06-01T00:00:00.000Z');
      const updatedAt = new Date('2020-01-01T00:00:00.000Z');
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'x' }, createdAt, updatedAt },
      });
      expect(status).toBe(422);
      expect((data as { error: { code: string } }).error.code).toBe('validation');
    });

    it('rejects updatedAt earlier than a defaulted (now) createdAt with 422 validation', async () => {
      const updatedAt = new Date('2020-01-01T00:00:00.000Z');
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'x' }, updatedAt },
      });
      expect(status).toBe(422);
      expect((data as { error: { code: string } }).error.code).toBe('validation');
    });

    it('rejects a malformed createdAt with 422 validation instead of forwarding an Invalid Date', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'x' }, createdAt: 'not-a-date' },
      });
      expect(status).toBe(422);
      const d = data as { error: { code: string; details: unknown[] } };
      expect(d.error.code).toBe('validation');
      expect(d.error.details).toEqual([
        { path: 'createdAt', message: 'Invalid createdAt: "not-a-date"' },
      ]);
    });

    it("an owner's plain id-only create is unaffected — ordinary id-vs-now skew, not id-vs-createdAt", async () => {
      const id = generateId();
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { id, typeId: NOTE_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(200);
      expect((data as { id: string }).id).toBe(id);
    });

    it('drops createdAt/updatedAt from a grantee create instead of forwarding them into a 403', async () => {
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const createdAt = new Date('2020-01-01T00:00:00.000Z');
      const before = Date.now();

      const { status, data } = await req(t.app, 'POST', '/records', {
        token,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'not backdated' }, createdAt },
      });

      expect(status).toBe(200);
      const d = data as { createdAt: string };
      expect(new Date(d.createdAt).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('drops createdAt/updatedAt from a delegated session with the owner as principal', async () => {
      const { token } = await t.ctx.adapter.createToken({
        subjectId: OTHER_ENTITY_ID,
        principalId: TEST_ENTITY_ID,
      });
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: TEST_ENTITY_ID },
      });
      const createdAt = new Date('2020-01-01T00:00:00.000Z');
      const before = Date.now();

      const { status, data } = await req(t.app, 'POST', '/records', {
        token,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'not backdated' }, createdAt },
      });

      expect(status).toBe(200);
      const d = data as { createdAt: string };
      expect(new Date(d.createdAt).getTime()).toBeGreaterThanOrEqual(before);
    });
  });

  describe('POST /records — unlistedAt', () => {
    it('unlistedAt in the body creates the record already unlisted', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: {
          typeId: NOTE_TYPE_ID,
          content: { body: 'link-shared draft' },
          unlistedAt: new Date().toISOString(),
        },
      });
      expect(status).toBe(200);
      expect((data as { unlistedAt?: string }).unlistedAt).toBeDefined();
    });

    it('refuses unlistedAt from a contributor who cannot read what it creates', async () => {
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'POST', '/records', {
        token,
        body: {
          typeId: NOTE_TYPE_ID,
          content: { body: 'into the box' },
          unlistedAt: new Date().toISOString(),
        },
      });
      expect(status).toBe(403);
    });

    it('an unlisted create is absent from an unfiltered GET /records', async () => {
      const { data: created } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: {
          typeId: NOTE_TYPE_ID,
          content: { body: 'link-shared draft' },
          unlistedAt: new Date().toISOString(),
        },
      });
      const id = (created as { id: string }).id;

      const { data: listed } = await req(t.app, 'GET', '/records', { token: TEST_TOKEN });
      const ids = (listed as { records: { id: string }[] }).records.map((r) => r.id);
      expect(ids).not.toContain(id);

      // Still reachable by id — unlisted withholds enumeration, not access.
      const { status: getStatus } = await req(t.app, 'GET', `/records/${id}`, {
        token: TEST_TOKEN,
      });
      expect(getStatus).toBe(200);
    });

    it('a non-owner grantee who can read what it creates may create unlisted — not owner-only', async () => {
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create', 'read-own'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status, data } = await req(t.app, 'POST', '/records', {
        token,
        body: {
          typeId: NOTE_TYPE_ID,
          content: { body: 'not the owner' },
          unlistedAt: new Date().toISOString(),
        },
      });
      expect(status).toBe(200);
      expect((data as { unlistedAt?: string }).unlistedAt).toBeDefined();
    });

    it('refuses unlistedAt from a contributor who cannot read what it creates', async () => {
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
      });
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'POST', '/records', {
        token,
        body: {
          typeId: NOTE_TYPE_ID,
          content: { body: 'into the box' },
          unlistedAt: new Date().toISOString(),
        },
      });
      expect(status).toBe(403);
    });

    it('refuses unlistedAt from a delegated app acting for a non-owner subject', async () => {
      // Neither identity is the stack owner, so mayGrantAccess() — the same
      // gate the permissions field uses at create time — refuses: a
      // delegated app carries none of the owner's extra trust, and this
      // record is the subject's own to begin with.
      const appId = 'com.example.thirdparty';
      const subjectId = 'entity-third-party-subject';
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: subjectId },
      });
      await t.ctx.stack.grantType(familyOf(NOTE_TYPE_ID), {
        actions: ['create'],
        grantee: { kind: 'entity', entityId: appId },
      });
      const { token } = await t.ctx.adapter.createToken({
        subjectId: subjectId,
        principalId: appId,
      });

      const { status, data } = await req(t.app, 'POST', '/records', {
        token,
        body: {
          typeId: NOTE_TYPE_ID,
          content: { body: 'delegated' },
          unlistedAt: new Date().toISOString(),
        },
      });
      expect(status).toBe(403);
      expect((data as { error: { code: string } }).error.code).toBe('permission');
    });
  });

  describe('PATCH /records/:id/content — If-Match / optimistic concurrency', () => {
    it('succeeds when If-Match names the current version', async () => {
      const record = await seedRecord(t.ctx);
      const { status } = await req(t.app, 'PATCH', `/records/${record.id}/content`, {
        token: TEST_TOKEN,
        body: { body: 'updated' },
        headers: { 'If-Match': `"${record.version}"` },
      });
      expect(status).toBe(200);
    });

    it('returns 412 version_conflict with the versionConflict payload on a mismatch', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'PATCH', `/records/${record.id}/content`, {
        token: TEST_TOKEN,
        body: { body: 'updated' },
        headers: { 'If-Match': `"${record.version + 1}"` },
      });
      expect(status).toBe(412);
      const body = data as {
        error: { code: string; versionConflict: Record<string, unknown> };
      };
      expect(body.error.code).toBe('version_conflict');
      expect(body.error.versionConflict).toMatchObject({
        recordId: record.id,
        expectedVersion: record.version + 1,
        actualVersion: record.version,
      });
    });
  });

  describe('POST /records/:id/undelete', () => {
    it('reverses a soft delete and returns the record with deletedAt absent', async () => {
      const record = await seedRecord(t.ctx);
      await req(t.app, 'DELETE', `/records/${record.id}`, { token: TEST_TOKEN });

      const { status, data } = await req(t.app, 'POST', `/records/${record.id}/undelete`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      const body = data as Record<string, unknown>;
      expect(body.id).toBe(record.id);
      expect(body.deletedAt).toBeUndefined();

      const stored = await t.ctx.adapter.getRecord(record.id);
      expect(stored?.deletedAt).toBeUndefined();
    });

    it('is idempotent — a second call returns the same result', async () => {
      const record = await seedRecord(t.ctx);
      await req(t.app, 'DELETE', `/records/${record.id}`, { token: TEST_TOKEN });

      const first = await req(t.app, 'POST', `/records/${record.id}/undelete`, {
        token: TEST_TOKEN,
      });
      const second = await req(t.app, 'POST', `/records/${record.id}/undelete`, {
        token: TEST_TOKEN,
      });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
    });

    it('returns 403 for a non-owner without write access', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'shared' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      await t.ctx.stack.delete(record.id);
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const { status } = await req(t.app, 'POST', `/records/${record.id}/undelete`, { token });
      expect(status).toBe(403);
    });

    it('returns 404 for a record that does not exist', async () => {
      const { status } = await req(t.app, 'POST', '/records/nonexistent/undelete', {
        token: TEST_TOKEN,
      });
      expect(status).toBe(404);
    });
  });

  describe('PUT and GET /records/:id/permissions', () => {
    it('PUT replaces permissions and returns the updated record', async () => {
      const record = await seedRecord(t.ctx);
      const res = await req(t.app, 'PUT', `/records/${record.id}/permissions`, {
        token: TEST_TOKEN,
        body: { permissions: [{ kind: 'anyone', label: 'read' }] },
      });
      expect(res.status).toBe(200);
      const body = res.data as { permissions: unknown[] };
      expect(body.permissions).toEqual([{ kind: 'anyone', label: 'read' }]);

      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status: anonStatus } = await req(t.app, 'GET', `/records/${record.id}`);
      expect(anonStatus).toBe(200);
      const { status: otherStatus } = await req(t.app, 'GET', `/records/${record.id}`, { token });
      expect(otherStatus).toBe(200);
    });

    it('an empty permissions array makes the record private', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'was public' },
        { permissions: [{ kind: 'anyone', label: 'read' }] },
      );
      await req(t.app, 'PUT', `/records/${record.id}/permissions`, {
        token: TEST_TOKEN,
        body: { permissions: [] },
      });
      // Anonymous can't tell "made private" from "never existed" — the
      // anti-oracle rule — so 404 + WWW-Authenticate, not 403 or a
      // bodyless 401.
      const res = await t.app.request(`/records/${record.id}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    });

    it('GET returns the current permissions', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'x' },
        { permissions: [{ kind: 'anyone', label: 'read' }] },
      );
      const { status, data } = await req(t.app, 'GET', `/records/${record.id}/permissions`, {
        token: TEST_TOKEN,
      });
      expect(status).toBe(200);
      expect((data as { permissions: unknown[] }).permissions).toEqual([
        { kind: 'anyone', label: 'read' },
      ]);
    });

    it('returns 403 to a non-owner without write access', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'x' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'PUT', `/records/${record.id}/permissions`, {
        token: token,
        body: { permissions: [{ kind: 'anyone', label: 'read' }] },
      });
      expect(status).toBe(403);
    });

    it("returns the record even when the change revokes the caller's own read access", async () => {
      // The permissions endpoints are gated on mayReshare(): the owner, or a
      // creator who can read the record. OTHER_ENTITY_ID authored it and
      // reads it only through the element this change removes.
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'x' },
        {
          createdBy: { subjectId: OTHER_ENTITY_ID },
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/permissions`, {
        token: token,
        body: { permissions: [] },
      });
      expect(status).toBe(200);
      expect((data as { id: string }).id).toBe(record.id);

      // Confirms the write actually landed and the caller lost read access —
      // otherwise the 200 above wouldn't distinguish this from any other change.
      const { status: followUp } = await req(t.app, 'GET', `/records/${record.id}`, { token });
      expect(followUp).toBe(404);
    });

    it('leaves version and updatedAt where they stand', async () => {
      const record = await seedRecord(t.ctx);
      const before = await t.ctx.adapter.getRecord(record.id);
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/permissions`, {
        token: TEST_TOKEN,
        body: { permissions: [{ kind: 'anyone', label: 'read' }] },
      });
      expect(status).toBe(200);
      expect((data as { version: number }).version).toBe(before!.version);
      const after = await t.ctx.adapter.getRecord(record.id);
      expect(after!.updatedAt.toISOString()).toBe(before!.updatedAt.toISOString());
    });

    it('checks If-Match, though the write bumps nothing', async () => {
      const record = await seedRecord(t.ctx);
      const { status } = await req(t.app, 'PUT', `/records/${record.id}/permissions`, {
        token: TEST_TOKEN,
        body: { permissions: [{ kind: 'anyone', label: 'read' }] },
        headers: { 'If-Match': `"${record.version + 99}"` },
      });
      expect(status).toBe(412);
    });
  });

  describe('PUT /records/:id/unlisted', () => {
    it('withholds a record from enumeration without changing who may read it', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'x' },
        { permissions: [{ kind: 'anyone', label: 'read' }] },
      );
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: { unlisted: true },
      });
      expect(status).toBe(200);
      expect(typeof (data as { unlistedAt?: string }).unlistedAt).toBe('string');
      // permissions untouched — orthogonal fields — and a listing
      // transition is its own inverse, so it takes no snapshot either.
      expect((data as { version: number }).version).toBe(record.version);

      // Still directly reachable by anyone who could already read it.
      const anon = await req(t.app, 'GET', `/records/${record.id}`);
      expect(anon.status).toBe(200);

      // But absent from an unfiltered query.
      const { data: queried } = await req(t.app, 'GET', '/records', { token: TEST_TOKEN });
      expect(
        (queried as { records: Array<{ id: string }> }).records.some((r) => r.id === record.id),
      ).toBe(false);
    });

    it('{ unlisted: false } relists a record', async () => {
      const record = await seedRecord(t.ctx);
      await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: { unlisted: true },
      });
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: { unlisted: false },
      });
      expect(status).toBe(200);
      expect((data as { unlistedAt?: string }).unlistedAt).toBeUndefined();

      const { data: queried } = await req(t.app, 'GET', '/records', { token: TEST_TOKEN });
      expect(
        (queried as { records: Array<{ id: string }> }).records.some((r) => r.id === record.id),
      ).toBe(true);
    });

    // A key that addresses nothing is 400; a key whose value is the wrong
    // shape is 422. `unlisted` is the key this body defines, so a
    // non-boolean is the second of those.
    it('rejects a non-boolean unlisted value with 422', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: { unlisted: 'true' },
      });
      expect(status).toBe(422);
      const details = (data as { error: { details: Array<{ path: string }> } }).error.details;
      expect(details.some((d) => d.path === 'unlisted')).toBe(true);
    });

    // The same 422 is owed by every per-aspect body, not just the boolean
    // one: each set endpoint replaces its set wholesale, so a non-array is
    // the shape error rather than a content one.
    it.each([
      ['permissions', { permissions: 'nope' }],
      ['associations', { associations: 'nope' }],
    ])('PUT /%s rejects a non-array value with 422', async (key, body) => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/${key}`, {
        token: TEST_TOKEN,
        body,
      });
      expect(status).toBe(422);
      const details = (data as { error: { details: Array<{ path: string }> } }).error.details;
      expect(details.some((d) => d.path === key)).toBe(true);
    });

    it('rejects an unrecognized body key with 400', async () => {
      const record = await seedRecord(t.ctx);
      const { status } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: { unlistd: true },
      });
      expect(status).toBe(400);
    });

    it('rejects a body without unlisted with 400', async () => {
      const record = await seedRecord(t.ctx);
      const { status } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: {},
      });
      expect(status).toBe(400);
    });

    it('returns 403 to a non-owner without write access', async () => {
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'x' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });
      const { status } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: token,
        body: { unlisted: true },
      });
      expect(status).toBe(403);
    });

    it('returns 409 on a soft-deleted record', async () => {
      const record = await seedRecord(t.ctx);
      await req(t.app, 'DELETE', `/records/${record.id}`, { token: TEST_TOKEN });
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: { unlisted: true },
      });
      expect(status).toBe(409);
      expect((data as { error: { code: string } }).error.code).toBe('conflict');
    });

    it('checks If-Match, though the write bumps nothing', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'PUT', `/records/${record.id}/unlisted`, {
        token: TEST_TOKEN,
        body: { unlisted: true },
        headers: { 'If-Match': `"${record.version + 99}"` },
      });
      expect(status).toBe(412);
      expect((data as { error: { code: string } }).error.code).toBe('version_conflict');
    });
  });

  describe('includeUnlisted', () => {
    it('is excluded by default from GET /records and POST /records/query', async () => {
      const record = await seedRecord(t.ctx);
      await t.ctx.stack.setUnlisted(record.id, true);

      const getRes = await req(t.app, 'GET', '/records', { token: TEST_TOKEN });
      expect(
        (getRes.data as { records: Array<{ id: string }> }).records.some((r) => r.id === record.id),
      ).toBe(false);

      const postRes = await req(t.app, 'POST', '/records/query', { token: TEST_TOKEN, body: {} });
      expect(
        (postRes.data as { records: Array<{ id: string }> }).records.some(
          (r) => r.id === record.id,
        ),
      ).toBe(false);
    });

    it('surfaces unlisted records for the owner acting alone', async () => {
      const record = await seedRecord(t.ctx);
      await t.ctx.stack.setUnlisted(record.id, true);

      const { data } = await req(t.app, 'GET', '/records?includeUnlisted=true', {
        token: TEST_TOKEN,
      });
      expect(
        (data as { records: Array<{ id: string }> }).records.some((r) => r.id === record.id),
      ).toBe(true);

      const { data: postData } = await req(t.app, 'POST', '/records/query', {
        token: TEST_TOKEN,
        body: { filter: { includeUnlisted: true } },
      });
      expect(
        (postData as { records: Array<{ id: string }> }).records.some((r) => r.id === record.id),
      ).toBe(true);
    });

    it('is refused with 403 for a non-owner, on both query endpoints', async () => {
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const getRes = await req(t.app, 'GET', '/records?includeUnlisted=true', { token });
      expect(getRes.status).toBe(403);

      const postRes = await req(t.app, 'POST', '/records/query', {
        token,
        body: { filter: { includeUnlisted: true } },
      });
      expect(postRes.status).toBe(403);
    });
  });

  describe('reserved content keys — PATCH', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      it(`rejects "${key}" as a patch field with 422`, async () => {
        const record = await seedRecord(t.ctx);
        const body = JSON.parse(`{"${key}":{"evil":true}}`);
        const { status, data } = await req(t.app, 'PATCH', `/records/${record.id}/content`, {
          token: TEST_TOKEN,
          body: body,
        });
        expect(status).toBe(422);
        const details = (data as { error: { details: Array<{ path: string }> } }).error.details;
        expect(details.some((d) => d.path === key)).toBe(true);
      });
    }
  });

  describe('Pagination defaults', () => {
    it('omits limit -> returns one default-sized page, not everything', async () => {
      for (let i = 0; i < 55; i++) {
        await seedRecord(t.ctx, { body: `note ${i}` });
      }
      const { data } = await req(t.app, 'GET', '/records', { token: TEST_TOKEN });
      const body = data as { records: unknown[]; cursor: string | null };
      expect(body.records.length).toBeLessThan(55);
      expect(body.records.length).toBeGreaterThan(0);
      expect(body.cursor).not.toBeNull();
    });
  });

  describe('Query error shapes', () => {
    it('returns 400 bad_request for a malformed cursor', async () => {
      const { status, data } = await req(t.app, 'POST', '/records/query', {
        token: TEST_TOKEN,
        body: { cursor: 'not-a-valid-cursor' },
      });
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    it('returns 400 bad_request for a cursor naming an unknown sort field', async () => {
      const badCursor = Buffer.from('badfield|123|1hk153x00001').toString('base64');
      const { status, data } = await req(t.app, 'POST', '/records/query', {
        token: TEST_TOKEN,
        body: { cursor: badCursor },
      });
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    function expectBadRequest(result: { status: number; data: unknown }) {
      expect(result.status).toBe(400);
      expect((result.data as { error: { code: string } }).error.code).toBe('bad_request');
    }

    describe('limit', () => {
      it('GET /records?limit=abc does not silently become NaN', async () => {
        expectBadRequest(await req(t.app, 'GET', '/records?limit=abc', { token: TEST_TOKEN }));
      });

      it('GET /records?limit=-5 is rejected, not passed through negative', async () => {
        expectBadRequest(await req(t.app, 'GET', '/records?limit=-5', { token: TEST_TOKEN }));
      });

      it('GET /records?limit=2.7 is rejected, not truncated', async () => {
        expectBadRequest(await req(t.app, 'GET', '/records?limit=2.7', { token: TEST_TOKEN }));
      });

      it('POST /records/query with limit: -5 is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', { token: TEST_TOKEN, body: { limit: -5 } }),
        );
      });

      it('POST /records/query with limit: 2.7 is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', { token: TEST_TOKEN, body: { limit: 2.7 } }),
        );
      });

      it('POST /records/query with a positive integer limit still succeeds', async () => {
        const { status } = await req(t.app, 'POST', '/records/query', {
          token: TEST_TOKEN,
          body: { limit: 10 },
        });
        expect(status).toBe(200);
      });
    });

    describe('date filters', () => {
      it('GET /records?createdBefore=garbage is rejected rather than producing Invalid Date', async () => {
        expectBadRequest(
          await req(t.app, 'GET', '/records?createdBefore=garbage', { token: TEST_TOKEN }),
        );
      });

      it('GET /records?updatedAfter=garbage is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'GET', '/records?updatedAfter=garbage', { token: TEST_TOKEN }),
        );
      });

      it('POST /records/query with an invalid filter.createdAt.before 400s instead of dropping the bound', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { filter: { createdAt: { before: 'garbage' } } },
          }),
        );
      });

      it('POST /records/query with an invalid filter.updatedAt.after 400s instead of dropping the bound', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { filter: { updatedAt: { after: 'garbage' } } },
          }),
        );
      });
    });

    describe('sort', () => {
      it('GET /records?sort=bogus rejects an unknown sort field', async () => {
        expectBadRequest(await req(t.app, 'GET', '/records?sort=bogus', { token: TEST_TOKEN }));
      });

      it('GET /records?sort=createdAt&direction=bogus rejects an unknown direction', async () => {
        expectBadRequest(
          await req(t.app, 'GET', '/records?sort=createdAt&direction=bogus', {
            token: TEST_TOKEN,
          }),
        );
      });

      it('POST /records/query with sort.field: "bogus" is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { sort: { field: 'bogus' } },
          }),
        );
      });

      it('POST /records/query with sort.direction: "bogus" is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { sort: { field: 'createdAt', direction: 'bogus' } },
          }),
        );
      });
    });

    describe('filter shape', () => {
      it('POST /records/query with filter.tags as a non-array is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { filter: { tags: 'not-an-array' } },
          }),
        );
      });

      it('POST /records/query with a mixed-type filter.tags array is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { filter: { tags: ['ok', 5] } },
          }),
        );
      });

      it('POST /records/query with filter.content as a non-object is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { filter: { content: 'not-an-object' } },
          }),
        );
      });

      it('POST /records/query with filter.typeId as a non-string, non-array is rejected', async () => {
        expectBadRequest(
          await req(t.app, 'POST', '/records/query', {
            token: TEST_TOKEN,
            body: { filter: { typeId: 5 } },
          }),
        );
      });
    });
  });

  describe('Payload too large', () => {
    it('returns 413 payload_too_large for an oversized record body', async () => {
      const { status, data } = await req(t.app, 'POST', '/records', {
        token: TEST_TOKEN,
        body: { typeId: NOTE_TYPE_ID, content: { body: 'x'.repeat(2 * 1024 * 1024) } },
      });
      expect(status).toBe(413);
      expect((data as { error: { code: string } }).error.code).toBe('payload_too_large');
    });
  });

  describe('POST /records/:id/migrate', () => {
    const NOTE_V2_TYPE_ID = 'com.example.test/note@2';

    async function seedV2Type(ctx: TestApp['ctx']) {
      return ctx.stack.defineType({
        id: NOTE_V2_TYPE_ID,
        name: 'Note',
        schema: {
          title: { kind: 'string' as const },
          body: { kind: 'text' as const, required: true as const },
        },
        migratesFrom: NOTE_TYPE_ID,
      });
    }

    it('changes typeId, bumps version, and writes the given content (owner)', async () => {
      await seedV2Type(t.ctx);
      const record = await seedRecord(t.ctx, { body: 'original' });

      const { status, data } = await req(t.app, 'POST', `/records/${record.id}/migrate`, {
        token: TEST_TOKEN,
        body: { toTypeId: NOTE_V2_TYPE_ID, content: { body: 'migrated', title: 'New' } },
      });
      expect(status).toBe(200);
      const body = data as Record<string, unknown>;
      expect(body.typeId).toBe(NOTE_V2_TYPE_ID);
      expect(body.version).toBe(2);
      expect((body.content as Record<string, unknown>).body).toBe('migrated');
    });

    it('returns 403 for a non-owner, even one with write access to the record', async () => {
      await seedV2Type(t.ctx);
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'shared' },
        {
          permissions: [
            {
              kind: 'permission',
              label: 'read',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
            {
              kind: 'permission',
              label: 'write',
              grantee: { kind: 'entity', entityId: OTHER_ENTITY_ID },
            },
          ],
        },
      );
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const { status } = await req(t.app, 'POST', `/records/${record.id}/migrate`, {
        token,
        body: { toTypeId: NOTE_V2_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(403);
    });

    it('returns 401 for an unauthenticated request', async () => {
      await seedV2Type(t.ctx);
      const record = await seedRecord(t.ctx);
      const { status } = await req(t.app, 'POST', `/records/${record.id}/migrate`, {
        body: { toTypeId: NOTE_V2_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(401);
    });

    // No schema to fail against, so not a validation error: naming an
    // undefined type is the 400 every write answers it with. See
    // docs/spec/wire-format.md § Error responses.
    it('returns 400 for an unregistered toTypeId', async () => {
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'POST', `/records/${record.id}/migrate`, {
        token: TEST_TOKEN,
        body: { toTypeId: 'com.example.test/nonexistent@1', content: { body: 'x' } },
      });
      expect(status).toBe(400);
      expect((data as { error: { code: string } }).error.code).toBe('bad_request');
    });

    it('returns 422 when content fails the target schema', async () => {
      await seedV2Type(t.ctx);
      const record = await seedRecord(t.ctx);
      const { status, data } = await req(t.app, 'POST', `/records/${record.id}/migrate`, {
        token: TEST_TOKEN,
        body: { toTypeId: NOTE_V2_TYPE_ID, content: {} },
      });
      expect(status).toBe(422);
      expect((data as { error: { code: string } }).error.code).toBe('validation');
    });

    it('returns 404 for a record that does not exist', async () => {
      await seedV2Type(t.ctx);
      const { status } = await req(t.app, 'POST', '/records/nonexistent/migrate', {
        token: TEST_TOKEN,
        body: { toTypeId: NOTE_V2_TYPE_ID, content: { body: 'x' } },
      });
      expect(status).toBe(404);
    });

    it('leaves a pre-migration snapshot in version history', async () => {
      await seedV2Type(t.ctx);
      const record = await seedRecord(t.ctx, { body: 'before' });
      await req(t.app, 'POST', `/records/${record.id}/migrate`, {
        token: TEST_TOKEN,
        body: { toTypeId: NOTE_V2_TYPE_ID, content: { body: 'after' } },
      });
      const versions = await t.ctx.adapter.getVersions(record.id);
      expect(versions.some((v) => v.typeId === NOTE_TYPE_ID)).toBe(true);
    });
  });

  describe('POST /records/:id/restore/:version across type families', () => {
    it('returns 403 for a write holder, who may still restore within the family', async () => {
      const OTHER_FAMILY_ID = 'com.example.test/memo@1';
      await t.ctx.stack.defineType({
        id: OTHER_FAMILY_ID,
        name: 'Memo',
        schema: { body: { kind: 'text' as const, required: true as const } },
      });
      const grantee = { kind: 'entity' as const, entityId: OTHER_ENTITY_ID };
      const record = await t.ctx.stack.create(
        NOTE_TYPE_ID,
        { body: 'as a note' },
        {
          permissions: [
            { kind: 'permission', label: 'read', grantee },
            { kind: 'permission', label: 'write', grantee },
          ],
        },
      );
      // Version 2 is the first under the other family, version 1 the last before it.
      await t.ctx.stack.commitMigration(record.id, OTHER_FAMILY_ID, { body: 'as a memo' });
      await t.ctx.stack.patchContent(record.id, { body: 'edited memo' });
      const { token } = await t.ctx.adapter.createToken({ subjectId: OTHER_ENTITY_ID });

      const within = await req(t.app, 'POST', `/records/${record.id}/restore/2`, { token });
      expect(within.status).toBe(200);

      const across = await req(t.app, 'POST', `/records/${record.id}/restore/1`, { token });
      expect(across.status).toBe(403);
      expect((across.data as { error: { code: string } }).error.code).toBe('permission');
    });
  });
});
