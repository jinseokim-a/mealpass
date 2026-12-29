// One-command testnet demo: checks, build, funding, scenario, record, summary, web files.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runPreflight } from './lib/preflight.mjs';
import { deploymentRecordPath, printSummary, redact, writeDeploymentRecord } from './lib/report.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_PATH = path.join(repoRoot, 'target/wasm32v1-none/release/mealpass.wasm');
const MAX_PERIOD_SECONDS = 62 * 86_400;

const USAGE = `Usage: npm run demo -- [--period <seconds>] [--reuse-deploy]
  --period <seconds>  Demo period, 1 to ${MAX_PERIOD_SECONDS} (default 120)
  --reuse-deploy      Reuse the WASM hash in deployments/testnet.json and skip the upload`;

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      period: { type: 'string', default: '120' },
      'reuse-deploy': { type: 'boolean', default: false },
    },
  });
  const period = /^\d+$/.test(values.period) ? Number(values.period) : NaN;
  if (!(period >= 1 && period <= MAX_PERIOD_SECONDS)) {
    throw new Error(`--period must be a whole number from 1 to ${MAX_PERIOD_SECONDS}`);
  }
  return { period, reuse: values['reuse-deploy'] };
}

function readRecordedWasmHash() {
  let hash;
  try {
    hash = JSON.parse(readFileSync(deploymentRecordPath(repoRoot), 'utf8')).wasm_hash;
  } catch {
    throw new Error('--reuse-deploy needs a readable deployments/testnet.json; run npm run demo first');
  }
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
    throw new Error('--reuse-deploy: wasm_hash in deployments/testnet.json is not a 64-digit hex value');
  }
  return hash;
}

function buildWasm() {
  console.log('Building the contract...');
  try {
    execFileSync('stellar', ['contract', 'build'], {
      cwd: repoRoot,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  } catch {
    throw new Error('stellar contract build failed');
  }
  return readFileSync(WASM_PATH);
}

function buildWebFiles() {
  try {
    execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'build-web.mjs')], {
      cwd: repoRoot,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  } catch {
    throw new Error('the web files could not be built; fix the cause and run npm run build:web');
  }
}

async function main({ period, reuse }) {
  await runPreflight({ period });
  const recordedHash = reuse ? readRecordedWasmHash() : null;

  // Loaded after the preflight, which reports missing packages clearly.
  const { createServer } = await import('./lib/tx.mjs');
  const { createAccounts, fundAccounts } = await import('./lib/accounts.mjs');
  const { wasmHashHexOf } = await import('./lib/deploy.mjs');
  const { runScenario } = await import('./lib/scenario.mjs');

  const wasm = buildWasm();
  const builtHash = wasmHashHexOf(wasm);
  if (reuse && recordedHash !== builtHash) {
    console.warn(`Warning: reusing WASM ${recordedHash}, which differs from the local build ${builtHash}`);
  }

  console.log('Funding 6 temporary testnet accounts...');
  const keys = createAccounts();
  await fundAccounts(keys, { onProgress: (role, pk) => console.log(`  ${role}: ${pk}`) });

  const record = await runScenario({
    server: createServer(),
    contracts: { wasm, wasmHashHex: recordedHash ?? builtHash },
    keys,
    period,
    reuse,
  });

  const savedPath = writeDeploymentRecord(repoRoot, record);
  try {
    printSummary(record, path.relative(repoRoot, savedPath));
    buildWebFiles();
  } catch (error) {
    error.afterRecord = true;
    throw error;
  }
}

let options;
try {
  options = parseOptions(process.argv.slice(2));
} catch (error) {
  console.error(`${redact(error.message)}\n\n${USAGE}`);
  process.exit(1);
}

try {
  await main(options);
} catch (error) {
  // Only the message is printed; error objects may hold internal state.
  console.error(`\nDemo failed: ${redact(error?.message ?? 'unknown error')}`);
  console.error(error?.afterRecord
    ? 'The testnet run succeeded and deployments/testnet.json was saved.'
    : 'deployments/testnet.json was not changed.');
  process.exit(1);
}
