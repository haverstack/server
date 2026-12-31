/**
 * P-256 and secp256k1 did:key credentials, shaped as core's DidCredential.
 * Core mints Ed25519 keys only, so tests of the other key types UCAN
 * accepts build their own. Signatures are 64-byte compact and low-S, the
 * one form @haverstack/ucan verifies.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { didKeyFromPublicKey } from '@haverstack/ucan';
import type { DidCredential } from '@haverstack/core/wire';

const CURVES = {
  ES256: {
    namedCurve: 'P-256',
    order: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  },
  ES256K: {
    namedCurve: 'secp256k1',
    order: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  },
};

export function ecdsaCredential(alg: keyof typeof CURVES): DidCredential {
  const { namedCurve, order } = CURVES[alg];
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  const compressed = Buffer.concat([Buffer.from([2 + (y[31]! & 1)]), x]);

  return {
    did: didKeyFromPublicKey(alg, compressed),
    sign: async (payload) => {
      const signature = sign('sha256', payload, { key: privateKey, dsaEncoding: 'ieee-p1363' });
      let s = BigInt(`0x${signature.subarray(32).toString('hex')}`);
      if (s > order / 2n) s = order - s;
      const low = Buffer.from(s.toString(16).padStart(64, '0'), 'hex');
      return new Uint8Array(Buffer.concat([signature.subarray(0, 32), low]));
    },
  };
}
