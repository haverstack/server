import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import pino from 'pino';
import {
  AUTH_FIXTURE_DID,
  SUCCESSION_FIXTURE_COMMITMENT,
  SUCCESSION_FIXTURE_EXPIRED_LINK,
  SUCCESSION_FIXTURE_FROM,
  SUCCESSION_FIXTURE_LINK,
} from '@haverstack/conformance-fixtures';
import { createApp } from '../../src/app.js';
import { buildTestApp, req, testConfig, TEST_TOKEN, type TestApp } from '../setup.js';

const CHAIN = [SUCCESSION_FIXTURE_COMMITMENT, SUCCESSION_FIXTURE_LINK];

let t: TestApp;
let token: string;
let logs: string[];
let app: TestApp['app'];

beforeEach(async () => {
  t = await buildTestApp();
  logs = [];
  const logger = pino({ level: 'trace' }, { write: (line: string) => void logs.push(line) });
  app = createApp(t.ctx, testConfig(t.dbPath), logger);
  await t.ctx.stack.create('_entity@1', {
    did: SUCCESSION_FIXTURE_FROM,
    name: 'Old identity',
    successor: SUCCESSION_FIXTURE_COMMITMENT,
  });
  const session = { principalId: AUTH_FIXTURE_DID, subjectId: AUTH_FIXTURE_DID };
  ({ token } = await t.ctx.tokens.createToken(session));
});

afterEach(async () => {
  await t.cleanup();
});

const succeed = (body: unknown, opts: { token?: string; path?: string } = { token }) =>
  req(app, 'POST', opts.path ?? '/identity/succeed', { token: opts.token, body });

const loggedAnyOf = (chain: string[]) =>
  logs.some((line) => chain.some((link) => line.includes(link)));

describe('POST /identity/succeed', () => {
  it('answers from and to, and logs them without the chain', async () => {
    const { status, data } = await succeed({ delegationChain: CHAIN });

    expect(status).toBe(200);
    expect(data).toEqual({ from: SUCCESSION_FIXTURE_FROM, to: AUTH_FIXTURE_DID });
    const entry = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.msg === 'Recorded an identity succession');
    expect(entry).toMatchObject({
      level: pino.levels.values.info,
      from: SUCCESSION_FIXTURE_FROM,
      to: AUTH_FIXTURE_DID,
      requestId: expect.any(String),
    });
    expect(loggedAnyOf(CHAIN)).toBe(false);
  });

  it.each([
    ['refused', [SUCCESSION_FIXTURE_COMMITMENT, SUCCESSION_FIXTURE_EXPIRED_LINK]],
    ['undecodable', [SUCCESSION_FIXTURE_COMMITMENT, 'bm90LWFuLWVudmVsb3Bl']],
  ])('answers a %s chain with a coded 401, not logging it', async (_, delegationChain) => {
    const { status, data } = await succeed({ delegationChain });

    expect(status).toBe(401);
    expect(data).toMatchObject({ error: { code: 'invalid_delegation' } });
    expect(loggedAnyOf(delegationChain)).toBe(false);
  });

  it('refuses the owner a chain naming another identity', async () => {
    const { status, data } = await succeed({ delegationChain: CHAIN }, { token: TEST_TOKEN });

    expect(status).toBe(401);
    expect(data).toMatchObject({ error: { code: 'invalid_delegation' } });
  });

  it.each([
    ['no token', undefined],
    ['an unknown token', 'not-a-token'],
  ])('answers %s with a bodyless 401, before reading the body', async (_, bearer) => {
    const { status, data } = await succeed({}, { token: bearer });

    expect(status).toBe(401);
    expect(data).toBe('');
  });

  it('refuses an unknown query param', async () => {
    const { status, data } = await succeed(
      { delegationChain: CHAIN },
      { token, path: '/identity/succeed?force=true' },
    );

    expect(status).toBe(400);
    expect(data).toMatchObject({ error: { code: 'bad_request' } });
  });
});
