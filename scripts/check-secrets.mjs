// Scans files that could be committed for secret keys and locally banned terms.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BANNED_TERMS_PATH = path.join(repoRoot, '.local', 'banned-terms.txt');
const SECRET_KEY = /\bS[A-Z2-7]{55}\b/;

/** Tracked files plus new files that are not ignored. */
function listFiles() {
  const output = execFileSync(
    'git',
    ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  return [...new Set(output.split('\0').filter(Boolean))];
}

/** Lines of a text file, or null for deleted, special and binary files. */
function readLines(file) {
  const absolute = path.join(repoRoot, file);
  if (!statSync(absolute, { throwIfNoEntry: false })?.isFile()) return null;
  const content = readFileSync(absolute);
  return content.includes(0) ? null : content.toString('utf8').split('\n');
}

function loadBannedTerms() {
  if (!existsSync(BANNED_TERMS_PATH)) return null;
  return readFileSync(BANNED_TERMS_PATH, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => new RegExp(line, 'i'));
}

/** Generated files can match a term by coincidence. */
const isGenerated = (file) => /lock/i.test(file) || /^(web\/)?deployments\//.test(file);

const bannedTerms = loadBannedTerms();
let secretCount = 0;
let bannedCount = 0;

for (const file of listFiles()) {
  const lines = readLines(file);
  if (lines === null) continue;
  const checkTerms = bannedTerms !== null && !isGenerated(file);
  lines.forEach((line, index) => {
    if (SECRET_KEY.test(line)) {
      secretCount += 1;
      console.error(`${file}:${index + 1}: Stellar secret key pattern found (value redacted)`);
    }
    if (checkTerms && bannedTerms.some((term) => term.test(line))) {
      bannedCount += 1;
      console.error(`${file}:${index + 1}: [banned term]`);
    }
  });
}

console.log(`Secret scan: ${secretCount} findings.`);
console.log(bannedTerms === null
  ? 'Banned-term list not present; skipped.'
  : `Banned-term scan: ${bannedCount} findings.`);
process.exitCode = secretCount + bannedCount > 0 ? 1 : 0;
