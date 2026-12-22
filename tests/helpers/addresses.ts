import { StrKey } from '@stellar/stellar-sdk';

/** Deterministic valid Stellar G... public key for test fixtures. */
export function makePublicKey(seed: number): string {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32BE(seed >>> 0, 28);
  return StrKey.encodeEd25519PublicKey(buf);
}

/** Deterministic valid Stellar C... contract id for test fixtures. */
export function makeContractId(seed: number): string {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32BE(seed >>> 0, 28);
  return StrKey.encodeContract(buf);
}

export const TEST_CLIENT = makePublicKey(1);
export const TEST_FREELANCER = makePublicKey(2);
export const TEST_CLIENT_2 = makePublicKey(3);
export const TEST_FREELANCER_2 = makePublicKey(4);
export const TEST_OTHER = makePublicKey(5);
export const TEST_TOKEN = makeContractId(10);
export const TEST_TOKEN_2 = makeContractId(11);
