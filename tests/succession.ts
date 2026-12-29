/** A real owner succession, in process. See docs/spec/identity.md § Succeeding the owner. */
import { generateDidKeypair } from '@haverstack/core/did';
import { base64urlEncode, didCredentialFromKeypair } from '@haverstack/core/wire';
import { issueSuccession, issueSuccessorCommitment } from '@haverstack/ucan';
import type { Stack } from '@haverstack/core';

export type Identity = ReturnType<typeof didCredentialFromKeypair>;

export async function newIdentity(): Promise<Identity> {
  return didCredentialFromKeypair(await generateDidKeypair());
}

/**
 * Commits `owner` to an offline key on its card, creating the card if the
 * stack has none. The returned function performs the succession.
 */
export async function prepareSuccession(stack: Stack, owner: Identity) {
  const offline = await newIdentity();
  const next = await newIdentity();
  const commitment = await issueSuccessorCommitment({
    identity: owner,
    successorDid: offline.did,
  });
  const successor = base64urlEncode(commitment.bytes);
  const card = await stack.getOwnerEntity();
  if (card) await stack.patchContent(card.id, { successor });
  else await stack.create('_entity@1', { did: owner.did, name: 'Owner', successor });

  const succeed = async () => {
    const succession = await issueSuccession({
      successor: offline,
      identityDid: owner.did,
      newDid: next.did,
    });
    await stack.succeed([commitment.bytes, succession.bytes]);
  };
  return { next, succeed };
}
