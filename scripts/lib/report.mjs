// Output helpers: redaction, the deployment record file and the terminal summary.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Replaces anything shaped like a Stellar secret key. */
export function redact(text) {
  return String(text).replace(/S[A-Z2-7]{55}/g, '[redacted]');
}

export function deploymentRecordPath(repoRoot) {
  return path.join(repoRoot, 'deployments', 'testnet.json');
}

/** Replaces deployments/testnet.json in one step; the old file survives any failure. */
export function writeDeploymentRecord(repoRoot, record) {
  const target = deploymentRecordPath(repoRoot);
  const temporary = `${target}.tmp`;
  const json = `${JSON.stringify(record, null, 2)}\n`;
  if (redact(json) !== json) {
    throw new Error('Deployment record contains a secret key pattern; nothing was written');
  }
  mkdirSync(path.dirname(target), { recursive: true });
  try {
    writeFileSync(temporary, json);
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return target;
}

export function printSummary(record, savedPath = 'deployments/testnet.json') {
  const row = (cells) => {
    const widths = [3, 5, 20, 8, 23];
    return cells.map((cell, i) => String(cell).padEnd(widths[i] ?? 0)).join(' ').trimEnd();
  };

  const lines = [
    '',
    `Contract ID: ${record.contract_id}`,
    `Explorer:    ${record.contract_explorer_url}`,
    '',
    row(['#', 'Step', 'Function', 'Status', 'Error', 'Hash']),
    ...record.txs.map((tx, i) => row([
      i + 1,
      tx.step,
      tx.function,
      tx.status,
      tx.error_code === null ? '-' : `${tx.error_code} ${tx.error_name}`,
      tx.hash ?? '-',
    ])),
    '',
    `Pool balance: ${record.final_state.pool_balance}`,
    `Spent: ${record.final_state.spent}`,
    `Refunded: ${record.final_state.refunded}`,
    `Saved: ${savedPath}`,
  ];
  console.log(lines.join('\n'));
}
