// Checks tools, RPC health and the KST day boundary before any transaction is sent.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KST_OFFSET_SECONDS = 32_400;
const SECONDS_PER_DAY = 86_400;
const MIDNIGHT_MARGIN_SECONDS = 180;
const AFTER_MIDNIGHT_SECONDS = 5;

const STELLAR_HELP = 'stellar-cli 30.1.0 or newer is required. Install: cargo install --locked stellar-cli@30.1.0';
const RUSTC_HELP = 'rustc 1.101.0 or newer is required. Install: rustup install 1.101.0';
const TARGET_HELP = 'Rust target wasm32v1-none is required. Install: rustup target add wasm32v1-none';

/** Extracts the first x.y.z version from a text, or null. */
export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? match.slice(1, 4).map(Number) : null;
}

/** True if `actual` is the same as or newer than `minimum`; both are x.y.z texts. */
export function isVersionAtLeast(actual, minimum) {
  const a = parseVersion(actual);
  const b = parseVersion(minimum);
  if (!a || !b) return false;
  const i = a.findIndex((part, index) => part !== b[index]);
  return i === -1 || a[i] > b[i];
}

/** Seconds from a unix time to the next 00:00 in Korea (1 to 86,400). */
export function secondsUntilKstMidnight(unixSeconds) {
  return SECONDS_PER_DAY - ((unixSeconds + KST_OFFSET_SECONDS) % SECONDS_PER_DAY);
}

export function needsMidnightWait(unixSeconds, period) {
  return secondsUntilKstMidnight(unixSeconds) < period + MIDNIGHT_MARGIN_SECONDS;
}

/** Standard output of a tool, or null if it is missing or fails. */
function toolOutput(command, args) {
  try {
    return execFileSync(command, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function checkTools() {
  const problems = [];
  const node = process.versions.node;
  if (!isVersionAtLeast(node, '22.12.0')) {
    problems.push(`Node.js ${node} is too old. Install Node.js 22.12 or newer`);
  }

  const versionOf = (command, pattern, minimum, help) => {
    const output = toolOutput(command, ['--version']);
    const version = pattern.exec(output ?? '')?.[1];
    if (!version || !isVersionAtLeast(version, minimum)) {
      problems.push(`${help} (found: ${version ?? 'none'})`);
    }
    return version;
  };
  const stellar = versionOf('stellar', /^stellar(?:-cli)?\s+(\d+\.\d+\.\d+)/m, '30.1.0', STELLAR_HELP);
  const rustc = versionOf('rustc', /^rustc\s+(\d+\.\d+\.\d+)/m, '1.101.0', RUSTC_HELP);

  const targets = toolOutput('rustup', ['target', 'list', '--installed']);
  if (targets === null) {
    problems.push(`rustup is required (https://rustup.rs). ${TARGET_HELP}`);
  } else if (!targets.split(/\s+/).includes('wasm32v1-none')) {
    problems.push(TARGET_HELP);
  }

  if (problems.length > 0) {
    throw new Error(`Preflight failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return { node, stellar, rustc };
}

/** Loaded late so that missing packages are reported like any other missing tool. */
async function loadTxModule() {
  try {
    return await import('./tx.mjs');
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('Preflight failed:\n  - npm packages are missing. Install: npm install');
    }
    throw error;
  }
}

async function checkRpc() {
  const { RPC_URL, createServer, retryRead } = await loadTxModule();
  let health;
  try {
    health = await retryRead(() => createServer().getHealth());
  } catch (error) {
    throw new Error(`Preflight failed:\n  - RPC ${RPC_URL} is not reachable: ${error.message}`);
  }
  if (health.status !== 'healthy') {
    throw new Error(`Preflight failed:\n  - RPC ${RPC_URL} is not healthy: ${health.status}`);
  }
  return health.status;
}

async function waitForKstMidnight(period) {
  const now = Date.now() / 1000;
  if (!needsMidnightWait(now, period)) return;

  console.log('Waiting for the KST day to roll over so daily totals stay consistent...');
  // The deadline is fixed once, so a very long period cannot wait forever.
  const deadline = now + secondsUntilKstMidnight(now) + AFTER_MIDNIGHT_SECONDS;
  for (;;) {
    const left = deadline - Date.now() / 1000;
    if (left <= 0) return;
    console.log(`  ${Math.ceil(left)}s left`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, 2) * 1000));
  }
}

export async function runPreflight({ period }) {
  const tools = checkTools();
  const rpcStatus = await checkRpc();
  console.log(`Tools: Node ${tools.node}, stellar-cli ${tools.stellar}, rustc ${tools.rustc}, wasm32v1-none`);
  console.log(`Testnet RPC: ${rpcStatus}`);
  await waitForKstMidnight(period);
}
