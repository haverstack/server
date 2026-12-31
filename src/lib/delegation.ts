/**
 * Signed delegations, as this server meets them. Every Stack it opens goes
 * through openStack(), so the request thread, a query worker and a test
 * context read a chain the same way. All chain checks are core's and
 * @haverstack/ucan's. Neither the chain verifier nor the handshake's is
 * given a `resolveKey`, so only did:key identities are supported, and a key
 * that can be delegated to can also sign in. See
 * docs/spec/access-control.md § Signed delegations.
 */
import { DelegationRefusedError, Stack } from '@haverstack/core';
import { base64urlDecode, type TokenSession } from '@haverstack/core/wire';
import {
  decodeDelegation,
  delegationVerifier,
  didVerifier,
  parseDidKey,
  stripFragment,
} from '@haverstack/ucan';

// Checked before any decoding: @haverstack/ucan's base58 decode is quadratic
// in an unbounded length, so one oversized DID would stall every request.
// The longest key type it accepts is under 60 characters as a did:key.
const MAX_DID_KEY_LENGTH = 128;

/** The handshake's `verifyDid`, resolving keys as the chain verifier does. */
export const verifyDid = didVerifier();

/** Whether this server can authenticate a DID: a bare did:key of a type UCAN accepts. */
export function isSigningDidKey(did: string): boolean {
  // A fragment names a key, not a principal, so it is never an identity here.
  if (did.length > MAX_DID_KEY_LENGTH || did.includes('#')) return false;
  try {
    return parseDidKey(did) !== null;
  } catch {
    return false;
  }
}

async function decodeLink(encoded: string): Promise<Uint8Array> {
  let bytes: Uint8Array;
  let issuer: string;
  try {
    bytes = base64urlDecode(encoded);
    issuer = (await decodeDelegation(bytes)).iss;
  } catch (cause) {
    throw new DelegationRefusedError('The delegation chain does not decode.', { cause });
  }
  // The verifier decodes each issuer's key, so the same bound applies here.
  if (stripFragment(issuer).length > MAX_DID_KEY_LENGTH) {
    throw new DelegationRefusedError('A delegation issuer is too long to be a did:key.');
  }
  return bytes;
}

/**
 * The envelopes of a base64url chain, in the order given. Throws
 * DelegationRefusedError when one won't decode.
 */
export function decodeChain(encoded: readonly string[]): Promise<Uint8Array[]> {
  return Promise.all(encoded.map(decodeLink));
}

/**
 * The session a token request's chain asks for, verified as delegated to
 * `principalId`. The subject is read from the verified chain alone. Throws
 * DelegationRefusedError when the chain won't decode or doesn't hold; any
 * other error is a failure to answer, not a refusal.
 */
export async function delegatedSession(
  stack: Stack,
  encoded: readonly string[],
  principalId: string,
): Promise<TokenSession> {
  const delegationChain = await decodeChain(encoded);
  if (!stack.verifyDelegationChain) {
    throw new DelegationRefusedError('This stack was opened without `verifyDelegation`.');
  }
  const { subjectId } = await stack.verifyDelegationChain(delegationChain, { principalId });
  return { principalId, subjectId, delegationChain };
}

export function openStack(
  adapter: Parameters<typeof Stack.open>[0],
  options?: Parameters<typeof Stack.open>[1],
): Promise<Stack> {
  return Stack.open(adapter, { ...options, verifyDelegation: delegationVerifier() });
}

/**
 * Throws DelegationRefusedError when the session's chain no longer holds.
 * A scope refuses by itself on every operation; this is for the places
 * that answer a session without performing one.
 */
export async function assertSessionHolds(
  stack: Stack,
  session: TokenSession | null,
): Promise<void> {
  if (!session?.delegationChain) return;
  const { principalId, subjectId, delegationChain } = session;
  if (!stack.verifyDelegationChain) {
    throw new DelegationRefusedError('This stack was opened without `verifyDelegation`.');
  }
  await stack.verifyDelegationChain(delegationChain, { principalId, subjectId });
}
