// Creates throwaway testnet accounts in memory and funds them with Friendbot.
import { Keypair } from '@stellar/stellar-sdk';
import { FRIENDBOT_URL, createServer, sleep } from './tx.mjs';

const ROLES = ['employer', 'employee_a', 'employee_b', 'merchant_kimbap', 'merchant_bunsik', 'outsider'];
const FRIENDBOT_ATTEMPTS = 5;

/** Keys exist only in this process and are never written anywhere. */
export function createAccounts() {
  return Object.fromEntries(ROLES.map((role) => [role, Keypair.random()]));
}

export function publicKeys(accounts) {
  return Object.fromEntries(ROLES.map((role) => [role, accounts[role].publicKey()]));
}

async function requestFunding(pk) {
  const response = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(pk)}`, {
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.text();
  if (response.ok || (response.status === 400 && body.includes('already funded'))) return;
  throw new Error(`HTTP ${response.status}`);
}

async function fundOne(server, role, pk) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await requestFunding(pk);
      break;
    } catch (error) {
      if (attempt >= FRIENDBOT_ATTEMPTS) {
        throw new Error(`Friendbot could not fund ${role} ${pk}: ${error.message}`);
      }
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await server.getAccount(pk);
      return;
    } catch {
      await sleep(1500);
    }
  }
  throw new Error(`Funded account ${role} ${pk} is not visible on RPC`);
}

export async function fundAccounts(accounts, { onProgress = () => {} } = {}) {
  const server = createServer();
  await Promise.all(Object.entries(publicKeys(accounts)).map(async ([role, pk]) => {
    await fundOne(server, role, pk);
    onProgress(role, pk);
  }));
}
