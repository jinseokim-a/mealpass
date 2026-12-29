// Shared network constants, transaction submission, view calls and error decoding.
import {
  Address, BASE_FEE, Networks, Operation, SorobanDataBuilder,
  TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { redact } from './report.mjs';

export { redact };

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const EXPLORER_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
export const EXPLORER_CONTRACT_BASE = 'https://stellar.expert/explorer/testnet/contract/';

/** Contract error names by number, as defined in contracts/mealpass/src/lib.rs. */
export const ERROR_NAMES = Object.freeze({
  1: 'AlreadyInitialized',
  2: 'ProgramNotFound',
  3: 'Unauthorized',
  4: 'InvalidConfig',
  5: 'InvalidAmount',
  6: 'InvalidAddress',
  7: 'ProgramClosed',
  8: 'PeriodNotStarted',
  9: 'PeriodEnded',
  10: 'MerchantNotEnrolled',
  11: 'NotEnrolled',
  12: 'AlreadyEnrolled',
  13: 'OverDailyCap',
  14: 'OverMonthlyCap',
  15: 'InsufficientPool',
  16: 'NotPeriodEnded',
  17: 'AlreadyClosed',
});

const TX_TIMEOUT_SECONDS = 60;
const SEND_ATTEMPTS = 8;

export class ContractCallError extends Error {
  constructor({ fnName, code = null, name = null, detail = '' }) {
    const reason = code === null ? '' : ` with error ${code} ${name ?? 'Unknown'}`;
    super(redact(`${fnName} failed${reason}${detail ? `: ${detail}` : ''}`));
    this.name = 'ContractCallError';
    this.fnName = fnName;
    this.errorCode = code;
    this.errorName = name;
  }
}

export const createServer = () => new rpc.Server(RPC_URL);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ScVal and ledger key builders

export const i128 = (n) => nativeToScVal(BigInt(n), { type: 'i128' });
export const u64 = (n) => nativeToScVal(BigInt(n), { type: 'u64' });
export const addr = (pk) => Address.fromString(pk).toScVal();

function contractDataLedgerKey(contractId, key) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contractId).toScAddress(),
    key,
    durability: xdr.ContractDataDurability.persistent,
  }));
}

export const instanceKey = (contractId) =>
  contractDataLedgerKey(contractId, xdr.ScVal.scvLedgerKeyContractInstance());

export const wasmCodeKey = (wasmHash) =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));

export const dataKeyScVal = (variant, pk) =>
  xdr.ScVal.scvVec(pk ? [xdr.ScVal.scvSymbol(variant), addr(pk)] : [xdr.ScVal.scvSymbol(variant)]);

export const contractDataKey = (contractId, variant, pk) =>
  contractDataLedgerKey(contractId, dataKeyScVal(variant, pk));

// Error decoding

/** Contract error number from diagnostic events, or null. */
export function contractErrorFromEvents(events) {
  for (const ev of events ?? []) {
    const topic = ev.event?.body?.v0?.topics?.[1];
    if (topic?.type === 'scvError' && topic.error.type === 'sceContract') {
      return Number(topic.error.contractCode);
    }
  }
  return null;
}

/** Contract error number from a failed simulation, or null. */
export function contractErrorFromSimulation(sim) {
  const fromEvents = contractErrorFromEvents(sim.events);
  if (fromEvents !== null) return fromEvents;
  const match = /Error\(Contract, #(\d+)\)/.exec(sim.error ?? '');
  return match ? Number(match[1]) : null;
}

function simulationError(fnName, sim) {
  const code = contractErrorFromSimulation(sim);
  const detail = `simulation: ${String(sim.error ?? 'no result').split('\n')[0].slice(0, 200)}`;
  return new ContractCallError({ fnName, code, name: ERROR_NAMES[code] ?? null, detail });
}

/** Actual fee in stroops as text, or null. */
export function feeOf(final) {
  return final?.resultXdr?.feeCharged?.toString() ?? null;
}

// Reads

/** Retries a read-only request. Never use it for sending transactions. */
export async function retryRead(read, { attempts = 4, delayMs = 1000 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await sleep(delayMs * attempt);
    }
  }
}

/** Highest sequence number this process has used, per source account. */
const usedSequences = new Map();

/** Loads an account, waiting until RPC has caught up with our last transaction. */
async function loadAccount(server, pk) {
  const used = usedSequences.get(pk) ?? 0n;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const account = await retryRead(() => server.getAccount(pk));
    if (BigInt(account.sequenceNumber()) >= used) return account;
    await sleep(1000);
  }
  throw new Error(`RPC returns an outdated sequence number for ${pk}`);
}

async function buildTx(server, pk, op) {
  return new TransactionBuilder(await loadAccount(server, pk), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  }).addOperation(op).setTimeout(TX_TIMEOUT_SECONDS).build();
}

/** Simulates a call and returns the raw result, successful or not. */
export async function simulateCall({ server, signer, contract, fnName, args = [] }) {
  const tx = await buildTx(server, signer.publicKey(), contract.call(fnName, ...args));
  const sim = await retryRead(() => server.simulateTransaction(tx));
  return { sim, tx };
}

/** Reads a view function through simulation; no transaction is sent. */
export async function simulateView({ server, sourcePk, contract, fnName, args = [] }) {
  const tx = await buildTx(server, sourcePk, contract.call(fnName, ...args));
  const sim = await retryRead(() => server.simulateTransaction(tx));
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw simulationError(fnName, sim);
  return scValToNative(sim.result.retval);
}

// Submission

export async function pollTx(server, hash, { attempts = 40, intervalMs = 1500 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await server.getTransaction(hash);
      if (response.status !== 'NOT_FOUND') return response;
    } catch {
      // A failed read says nothing about the transaction; ask again.
    }
    await sleep(intervalMs);
  }
  throw new Error(`Transaction ${hash} was not found after ${attempts} checks`);
}

/**
 * Signs, sends and waits for a transaction. Only the identical signed
 * transaction is ever sent again, and only after its hash is not found.
 */
export async function sendSignedTx(server, tx, signer) {
  tx.sign(signer);
  const hash = Buffer.from(tx.hash()).toString('hex');
  const finish = (final) => {
    usedSequences.set(tx.source, BigInt(tx.sequence));
    return { hash, final };
  };

  for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await sleep(2000);
      const known = await retryRead(() => server.getTransaction(hash));
      if (known.status !== 'NOT_FOUND') return finish(known);
    }

    let sent;
    try {
      sent = await server.sendTransaction(tx);
    } catch {
      continue; // The response was lost, so the hash check above decides.
    }
    if (sent.status === 'PENDING' || sent.status === 'DUPLICATE') {
      return finish(await pollTx(server, hash));
    }
    if (sent.status === 'ERROR') {
      const known = await retryRead(() => server.getTransaction(hash));
      if (known.status !== 'NOT_FOUND') return finish(known);
      const reason = sent.errorResult?.result?.type ?? 'unknown reason';
      throw new Error(`Transaction ${hash} was rejected by the network: ${reason}`);
    }
  }
  throw new Error(`Transaction ${hash} could not be sent after ${SEND_ATTEMPTS} attempts`);
}

/** Simulates, assembles, signs and submits one operation. */
export async function submitOperation({ server, signer, op, expect = 'SUCCESS', fnName = 'operation' }) {
  const tx = await buildTx(server, signer.publicKey(), op);
  const sim = await retryRead(() => server.simulateTransaction(tx));
  if (!rpc.Api.isSimulationSuccess(sim)) throw simulationError(fnName, sim);

  const { hash, final } = await sendSignedTx(server, rpc.assembleTransaction(tx, sim).build(), signer);
  if (final.status !== expect) {
    const code = contractErrorFromEvents(final.diagnosticEventsXdr);
    throw new ContractCallError({
      fnName,
      code,
      name: ERROR_NAMES[code] ?? null,
      detail: `transaction ${hash} is ${final.status}, expected ${expect}`,
    });
  }
  return { hash, final, sim };
}

export async function submitContractCall({ server, signer, contract, fnName, args = [], expect = 'SUCCESS' }) {
  return submitOperation({ server, signer, op: contract.call(fnName, ...args), expect, fnName });
}

/**
 * Submits a `pay` call that the contract is expected to reject, so that the
 * rejection is recorded on the ledger. A failed simulation returns no
 * transaction data, so footprint, resources and authorization are built here.
 *
 * `resources` comes from a successful `pay` simulation. `simulatedCode` is the
 * error number seen in simulation, used only if no diagnostic event is returned.
 */
export async function sendFailedPay({
  server, employeeKeypair, employeePk, contract, contractId, merchantPk, amount,
  readOnlyKeys, resources, simulatedCode = null,
}) {
  const payOp = contract.call('pay', addr(employeePk), addr(merchantPk), i128(amount));
  const { hostFunction } = payOp.body.invokeHostFunctionOp;
  // Authorization must match this exact call, so it cannot be reused from another one.
  const sourceAuth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        hostFunction.invokeContract,
      ),
      subInvocations: [],
    }),
  });

  const withMargin = (n) => Math.ceil(n * 1.5);
  const resourceFee = (resources.resourceFee * 15n) / 10n + 100_000n;
  const sorobanData = new SorobanDataBuilder()
    .setFootprint(readOnlyKeys, [])
    .setResources(
      withMargin(resources.instructions),
      withMargin(resources.diskReadBytes),
      withMargin(resources.writeBytes),
    )
    .setResourceFee(resourceFee)
    .build();

  const tx = new TransactionBuilder(await loadAccount(server, employeePk), {
    fee: (BigInt(BASE_FEE) + resourceFee).toString(),
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: hostFunction, auth: [sourceAuth] }))
    .setSorobanData(sorobanData)
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();

  const { hash, final } = await sendSignedTx(server, tx, employeeKeypair);
  if (final.status !== 'FAILED') {
    throw new Error(`pay on ${contractId}: transaction ${hash} is ${final.status}, expected FAILED`);
  }

  const diagnosticCode = contractErrorFromEvents(final.diagnosticEventsXdr);
  const errorCode = diagnosticCode ?? simulatedCode;
  if (errorCode === null) {
    throw new Error(`pay on ${contractId}: transaction ${hash} failed without a contract error number`);
  }
  return {
    hash,
    final,
    status: 'FAILED',
    errorCode,
    errorName: ERROR_NAMES[errorCode] ?? null,
    errorSource: diagnosticCode === null ? 'simulation' : 'diagnostic_event',
  };
}

/** One entry of `txs` in deployments/testnet.json. */
export function txRecord({
  step, label, fn, argsSummary, hash, status, errorCode = null, errorName = null,
  evidence = 'onchain', errorSource = null, createdAt = null, ledger = null,
  feeCharged = null, payment = null,
}) {
  return {
    step,
    label,
    function: fn,
    args_summary: argsSummary,
    hash,
    status,
    error_code: errorCode,
    error_name: errorName,
    evidence,
    error_source: errorSource,
    explorer_url: hash ? EXPLORER_TX_BASE + hash : null,
    created_at: createdAt === null ? null : Number(createdAt),
    ledger: ledger === null ? null : Number(ledger),
    fee_charged: feeCharged === null ? null : String(feeCharged),
    payment,
  };
}
