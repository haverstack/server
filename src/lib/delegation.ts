/**
 * Signed delegations, as this server meets them. Every Stack it opens goes
 * through openStack(), so the request thread, a query worker and a test
 * context read a chain the same way. All chain checks are core's and
 * @haverstack/ucan's. No `resolveKey` is given, so only did:key identities
 * are supported. See docs/spec/access-control.md § Signed delegations.
 */
import { DelegationRefusedError, Stack } from '@haverstack/core';
import type { TokenSession } from '@haverstack/core/wire';
import { delegationVerifier } from '@haverstack/ucan';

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
