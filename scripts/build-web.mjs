// Builds the generated dashboard files in web/ from deployments/testnet.json.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, xdr } from '@stellar/stellar-sdk';
import QRCode from 'qrcode';
import { deploymentRecordPath, redact } from './lib/report.mjs';
import { contractDataKey, instanceKey } from './lib/tx.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const ACCOUNT_ID = /^G[A-Z2-7]{55}$/;
const SECRET_KEY = /\bS[A-Z2-7]{55}\b/;
const QR_OPTIONS = {
  type: 'svg',
  errorCorrectionLevel: 'M',
  margin: 2,
  width: 240,
  color: { dark: '#1B1F1D', light: '#FFFFFF' },
};

/** Reads and validates the record, keeping its exact bytes for the copy. */
function readRecord() {
  let bytes;
  try {
    bytes = readFileSync(deploymentRecordPath(repoRoot));
  } catch (error) {
    throw new Error(`deployments/testnet.json cannot be read (${error.code}); run npm run demo first`);
  }
  let record;
  try {
    record = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('deployments/testnet.json is not valid JSON');
  }

  const required = [
    ['contract_id', record?.contract_id, CONTRACT_ID],
    ['token.address', record?.token?.address, CONTRACT_ID],
    ...['employee_a', 'employee_b', 'merchant_kimbap', 'merchant_bunsik']
      .map((role) => [`accounts.${role}`, record?.accounts?.[role], ACCOUNT_ID]),
  ];
  const invalid = required
    .filter(([, value, pattern]) => typeof value !== 'string' || !pattern.test(value))
    .map(([field]) => field);
  if (invalid.length > 0) {
    throw new Error(`deployments/testnet.json has missing or invalid fields: ${invalid.join(', ')}`);
  }
  return { bytes, record };
}

/** Ledger key of the token balance held by the contract. */
function poolBalanceKey(tokenAddress, contractId) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(tokenAddress).toScAddress(),
    key: xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol('Balance'),
      Address.fromString(contractId).toScVal(),
    ]),
    durability: xdr.ContractDataDurability.persistent,
  }));
}

function buildLedgerKeys({ contract_id: contractId, token, accounts, generated_at: generatedAt }) {
  const entry = (id, kind, address, key) => ({ id, kind, address, key: key.toXdr('base64') });
  const stateEntry = (id, kind, variant) =>
    entry(id, kind, accounts[id], contractDataKey(contractId, variant, accounts[id]));

  return {
    network: 'testnet',
    contract_id: contractId,
    token_address: token.address,
    generated_at: generatedAt,
    entries: [
      entry('program', 'program', null, instanceKey(contractId)),
      stateEntry('employee_a', 'employee', 'Employee'),
      stateEntry('employee_b', 'employee', 'Employee'),
      stateEntry('merchant_kimbap', 'merchant', 'Merchant'),
      stateEntry('merchant_bunsik', 'merchant', 'Merchant'),
      entry('pool_balance', 'pool_balance', null, poolBalanceKey(token.address, contractId)),
    ],
  };
}

const buildQr = (contractId, employee) =>
  QRCode.toString(`mealpass:testnet:${contractId}:${employee}`, QR_OPTIONS);

/** Writes every temporary file first, so a failed write replaces nothing. */
function writeFiles(files) {
  for (const { file, content } of files) {
    if (SECRET_KEY.test(content.toString('utf8'))) {
      throw new Error(`${file} would contain a secret key pattern; nothing was written`);
    }
  }
  const pending = files.map(({ file, content }) => {
    const target = path.join(repoRoot, file);
    return { target, temporary: `${target}.tmp`, content };
  });
  try {
    for (const { target, temporary, content } of pending) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(temporary, content);
    }
    for (const { target, temporary } of pending) renameSync(temporary, target);
  } catch (error) {
    for (const { temporary } of pending) rmSync(temporary, { force: true });
    throw error;
  }
}

async function main() {
  const { bytes, record } = readRecord();
  const { contract_id: contractId, accounts } = record;
  const ledgerKeys = buildLedgerKeys(record);
  const copyPath = 'web/deployments/testnet.json';
  const keysPath = 'web/deployments/ledger-keys.json';
  const qrPaths = ['web/assets/qr-employee-a.svg', 'web/assets/qr-employee-b.svg'];

  writeFiles([
    { file: copyPath, content: bytes },
    { file: keysPath, content: `${JSON.stringify(ledgerKeys, null, 2)}\n` },
    { file: qrPaths[0], content: await buildQr(contractId, accounts.employee_a) },
    { file: qrPaths[1], content: await buildQr(contractId, accounts.employee_b) },
  ]);

  if (!readFileSync(path.join(repoRoot, copyPath)).equals(bytes)) {
    throw new Error(`${copyPath} differs from deployments/testnet.json`);
  }
  console.log([
    'Web files built:',
    `  ${copyPath} (${bytes.length} bytes, identical to the source)`,
    `  ${keysPath} (${ledgerKeys.entries.length} ledger keys)`,
    ...qrPaths.map((file) => `  ${file}`),
  ].join('\n'));
}

try {
  await main();
} catch (error) {
  console.error(`Web build failed: ${redact(error?.message ?? 'unknown error')}`);
  process.exitCode = 1;
}
