// Uploads the contract WASM and creates a new contract instance.
import { createHash, randomBytes } from 'node:crypto';
import { Address, Operation } from '@stellar/stellar-sdk';
import { feeOf, submitOperation } from './tx.mjs';

const receipt = ({ hash, final }) => ({
  hash,
  ledger: final.ledger,
  createdAt: final.createdAt,
  feeCharged: feeOf(final),
});

export const wasmHashHexOf = (wasm) => createHash('sha256').update(wasm).digest('hex');

export async function uploadWasm({ server, signer, wasm }) {
  const op = Operation.uploadContractWasm({ wasm });
  const result = await submitOperation({ server, signer, op, fnName: 'uploadContractWasm' });
  return { ...receipt(result), wasmHashHex: wasmHashHexOf(wasm) };
}

export async function deployContract({ server, signer, wasmHash }) {
  const op = Operation.createCustomContract({
    address: Address.fromString(signer.publicKey()),
    wasmHash,
    salt: randomBytes(32),
  });
  const result = await submitOperation({ server, signer, op, fnName: 'createCustomContract' });
  if (!result.final.returnValue) {
    throw new Error(`createCustomContract: transaction ${result.hash} returned no contract address`);
  }
  return { ...receipt(result), contractId: Address.fromScVal(result.final.returnValue).toString() };
}
