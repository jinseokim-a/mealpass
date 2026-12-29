// Runs the demo scenario on testnet and compares every step with its expected state.
import { Contract } from '@stellar/stellar-sdk';
import { publicKeys } from './accounts.mjs';
import { deployContract, uploadWasm } from './deploy.mjs';
import {
  ContractCallError, ERROR_NAMES, EXPLORER_CONTRACT_BASE, RPC_URL, XLM_SAC,
  addr, contractDataKey, contractErrorFromSimulation, feeOf, i128, instanceKey, retryRead,
  sendFailedPay, simulateCall, simulateView, sleep, submitContractCall, txRecord, u64, wasmCodeKey,
} from './tx.mjs';

const FUNDING = 400_000n;
const MONTHLY_ALLOWANCE = 200_000n;
const DAILY_CAP = 11_000n;
const PAY_A = 8_000n;
const PAY_B = 9_000n;
const OVER_CAP_AMOUNT = 4_000n;
const LATE_AMOUNT = 1_000n;
const SPENT = PAY_A + PAY_B;
const REFUND = FUNDING - SPENT;

const PROGRAM_NOT_FOUND = 2;
const PERIOD_ENDED = 9;
const MERCHANT_NOT_ENROLLED = 10;
const OVER_DAILY_CAP = 13;

const RERUN_HINT = 'The demo period was too short for the current network speed; rerun with npm run demo -- --period 240';
const MERCHANT_ROLES = ['merchant_kimbap', 'merchant_bunsik', 'outsider'];

function assertThat(condition, message) {
  if (!condition) throw new Error(message);
}

/** Describes the first difference, or returns null. Objects are compared by the expected keys. */
function difference(actual, expected) {
  if (expected === null || typeof expected !== 'object') {
    return actual === expected ? null : `expected ${expected}, got ${actual}`;
  }
  for (const [key, value] of Object.entries(expected)) {
    if (actual?.[key] !== value) return `${key}: expected ${value}, got ${actual?.[key]}`;
  }
  return null;
}

/** Reads until the value matches, allowing for a short RPC delay, then fails. */
async function expectState(label, read, expected) {
  let problem;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0) await sleep(1500);
    try {
      const actual = await read();
      problem = difference(actual, expected);
      if (problem === null) return actual;
    } catch (error) {
      problem = error.message;
    }
  }
  throw new Error(`State check failed (${label}): ${problem}`);
}

const latestCloseTime = async (server) =>
  Number((await retryRead(() => server.getLatestLedger())).closeTime);

async function waitForPeriodEnd(server, periodEnd) {
  let lastShown = null;
  for (;;) {
    const left = periodEnd - await latestCloseTime(server);
    if (left <= 0) return;
    if (left !== lastShown) console.log(`Waiting for period end: ${left}s`);
    lastShown = left;
    await sleep(2000);
  }
}

/**
 * `contracts` is `{ wasm, wasmHashHex }`; `wasm` is not used when `reuse` is
 * true. `keys` is the result of createAccounts(). Returns the full record.
 */
export async function runScenario({ server, contracts, keys, period, reuse = false }) {
  const accounts = publicKeys(keys);
  const { employer, employee_a: employeeA, employee_b: employeeB } = accounts;
  const txs = [];

  const record = (entry) => {
    const tx = txRecord(entry);
    assertThat(
      Number.isSafeInteger(tx.created_at) && Number.isSafeInteger(tx.ledger) && tx.fee_charged !== null,
      `Transaction ${tx.hash} has no ledger, time or fee`,
    );
    txs.push(tx);
    const error = tx.error_code === null ? '' : ` ${tx.error_code} ${tx.error_name}`;
    console.log(`[step ${tx.step}] ${tx.label}: ${tx.status}${error} ${tx.hash}`);
  };

  // Step 1: upload and deploy
  let { wasmHashHex } = contracts;
  if (!reuse) {
    const upload = await uploadWasm({ server, signer: keys.employer, wasm: contracts.wasm });
    wasmHashHex = upload.wasmHashHex;
    record({
      ...upload, step: 1, label: 'Upload WASM', fn: 'uploadContractWasm',
      argsSummary: `mealpass.wasm, sha256 ${wasmHashHex}`, status: 'SUCCESS',
    });
  }
  const wasmHash = Buffer.from(wasmHashHex, 'hex');
  const deployment = await deployContract({ server, signer: keys.employer, wasmHash });
  record({
    ...deployment, step: 1, label: 'Deploy contract', fn: 'createCustomContract',
    argsSummary: `employer deploys WASM ${wasmHashHex}`, status: 'SUCCESS',
  });

  const { contractId } = deployment;
  const contract = new Contract(contractId);
  const token = new Contract(XLM_SAC);

  const view = (fnName, ...args) =>
    simulateView({ server, sourcePk: employer, contract, fnName, args });
  const programInfo = () => view('program_info');
  const poolBalance = () => view('pool_balance');
  const employeeState = (pk) => view('employee_state', addr(pk));
  const merchantBalances = async () => {
    const balances = {};
    for (const role of MERCHANT_ROLES) {
      balances[role] = await simulateView({
        server, sourcePk: employer, contract: token, fnName: 'balance', args: [addr(accounts[role])],
      });
    }
    return balances;
  };

  const call = async (step, label, signer, fnName, args, argsSummary, payment = null) => {
    const result = await submitContractCall({ server, signer, contract, fnName, args });
    const { hash, final } = result;
    record({
      step, label, fn: fnName, argsSummary, hash, status: final.status, payment,
      createdAt: final.createdAt, ledger: final.ledger, feeCharged: feeOf(final),
    });
    return result;
  };

  const describePayment = (from, to, amount) => ({
    argsSummary: `${from} -> ${to}, ${amount}`,
    payment: { from, to, amount: amount.toString() },
  });
  const pay = (step, label, from, to, amount) => {
    const { argsSummary, payment } = describePayment(from, to, amount);
    const args = [addr(accounts[from]), addr(accounts[to]), i128(amount)];
    return call(step, label, keys[from], 'pay', args, argsSummary, payment);
  };

  /** Confirms the expected rejection in simulation, then records it on the ledger. */
  const rejectedPay = async ({ step, label, from, to, amount, code, dataKeys, resources }) => {
    const assertCode = (actual, source) => {
      if (actual === code) return;
      throw new ContractCallError({
        fnName: 'pay', code: actual, name: ERROR_NAMES[actual] ?? null,
        detail: `${source}, expected ${code} ${ERROR_NAMES[code]}`,
      });
    };

    const args = [addr(accounts[from]), addr(accounts[to]), i128(amount)];
    let simulatedCode = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt > 0) await sleep(1500);
      const { sim } = await simulateCall({ server, signer: keys[from], contract, fnName: 'pay', args });
      simulatedCode = contractErrorFromSimulation(sim);
      if (simulatedCode === code || simulatedCode === PERIOD_ENDED) break;
    }
    assertCode(simulatedCode, 'simulation');

    const result = await sendFailedPay({
      server, employeeKeypair: keys[from], employeePk: accounts[from], contract, contractId,
      merchantPk: accounts[to], amount, resources, simulatedCode,
      readOnlyKeys: [instanceKey(contractId), wasmCodeKey(wasmHash), ...dataKeys],
    });
    assertCode(result.errorCode, `transaction ${result.hash}`);
    record({
      ...result, ...describePayment(from, to, amount), step, label, fn: 'pay',
      createdAt: result.final.createdAt, ledger: result.final.ledger, feeCharged: feeOf(result.final),
    });
  };

  await expectState('no program after deployment', async () => {
    try {
      await programInfo();
      return null;
    } catch (error) {
      if (error instanceof ContractCallError && error.errorCode !== null) return error.errorCode;
      throw error;
    }
  }, PROGRAM_NOT_FOUND);

  let periodStart;
  let periodEnd;
  let balancesBefore;
  let resources;
  let paidStateA;
  let paidStateB;

  // Steps 2 to 7 must finish before the period ends.
  const runInsidePeriod = async () => {
    // Step 2: create the program, using ledger time only
    periodStart = await latestCloseTime(server);
    periodEnd = periodStart + period;
    const t0 = Date.now();
    await call(2, 'Create program', keys.employer, 'create_program', [
      addr(employer), addr(XLM_SAC), i128(FUNDING), i128(MONTHLY_ALLOWANCE), i128(DAILY_CAP),
      u64(periodStart), u64(periodEnd),
    ], `funding ${FUNDING}, monthly_allowance ${MONTHLY_ALLOWANCE}, daily_cap ${DAILY_CAP}, period ${period}s`);
    await expectState('pool after create_program', poolBalance, FUNDING);
    await expectState('program after create_program', programInfo, {
      employer,
      token: XLM_SAC,
      funded: FUNDING,
      monthly_allowance: MONTHLY_ALLOWANCE,
      daily_cap: DAILY_CAP,
      period_start: BigInt(periodStart),
      period_end: BigInt(periodEnd),
      spent: 0n,
      refunded: 0n,
      merchant_count: 0,
      employee_count: 0,
      closed: false,
    });

    // Step 3: enroll merchants
    const enroll = (step, label, fnName, role) =>
      call(step, label, keys.employer, fnName, [addr(employer), addr(accounts[role])], `employer enrolls ${role}`);

    await enroll(3, 'Enroll merchant: kimbap restaurant', 'enroll_merchant', 'merchant_kimbap');
    await expectState('kimbap restaurant enrolled', () => view('merchant_enrolled', addr(accounts.merchant_kimbap)), true);
    await expectState('merchant count', programInfo, { merchant_count: 1 });
    await enroll(3, 'Enroll merchant: snack restaurant', 'enroll_merchant', 'merchant_bunsik');
    await expectState('snack restaurant enrolled', () => view('merchant_enrolled', addr(accounts.merchant_bunsik)), true);
    await expectState('merchant count', programInfo, { merchant_count: 2 });

    // Step 4: enroll employees
    const freshEmployee = { today_spent: 0n, period_spent: 0n, period_remaining: MONTHLY_ALLOWANCE };
    await enroll(4, 'Enroll employee A', 'enroll_employee', 'employee_a');
    await expectState('employee A enrolled', () => employeeState(employeeA), freshEmployee);
    await enroll(4, 'Enroll employee B', 'enroll_employee', 'employee_b');
    await expectState('employee B enrolled', () => employeeState(employeeB), freshEmployee);
    await expectState('employee count', programInfo, { employee_count: 2 });

    // Step 5: two accepted payments
    balancesBefore = await merchantBalances();
    const stateAfterPaying = (amount) => ({
      today_spent: amount,
      today_remaining: DAILY_CAP - amount,
      period_spent: amount,
      period_remaining: MONTHLY_ALLOWANCE - amount,
    });

    const payA = await pay(5, 'Employee A pays the kimbap restaurant', 'employee_a', 'merchant_kimbap', PAY_A);
    const sorobanData = payA.sim.transactionData.build();
    resources = {
      instructions: sorobanData.resources.instructions,
      diskReadBytes: sorobanData.resources.diskReadBytes,
      writeBytes: sorobanData.resources.writeBytes,
      resourceFee: sorobanData.resourceFee,
    };
    paidStateA = await expectState('employee A after paying', () => employeeState(employeeA), stateAfterPaying(PAY_A));
    await expectState('pool after payment A', poolBalance, FUNDING - PAY_A);

    await pay(5, 'Employee B pays the snack restaurant', 'employee_b', 'merchant_bunsik', PAY_B);
    paidStateB = await expectState('employee B after paying', () => employeeState(employeeB), stateAfterPaying(PAY_B));
    await expectState('pool after payment B', poolBalance, REFUND);

    // Step 6: rejection 1
    await rejectedPay({
      step: 6, label: 'Rejected: unregistered restaurant',
      from: 'employee_a', to: 'outsider', amount: PAY_A, code: MERCHANT_NOT_ENROLLED, resources,
      dataKeys: [contractDataKey(contractId, 'Merchant', accounts.outsider)],
    });
    await expectState('pool after rejection 1', poolBalance, REFUND);
    await expectState('employee A after rejection 1', () => employeeState(employeeA), paidStateA);

    // Step 7: rejection 2
    await rejectedPay({
      step: 7, label: 'Rejected: daily cap exceeded',
      from: 'employee_a', to: 'merchant_bunsik', amount: OVER_CAP_AMOUNT, code: OVER_DAILY_CAP, resources,
      dataKeys: [
        contractDataKey(contractId, 'Merchant', accounts.merchant_bunsik),
        contractDataKey(contractId, 'Employee', employeeA),
      ],
    });
    const elapsed = Date.now() - t0;
    console.log(`Create program to rejection 2: ${(elapsed / 1000).toFixed(1)}s`);
    assertThat(elapsed < period * 1000, RERUN_HINT);
    await expectState('pool after rejection 2', poolBalance, REFUND);
    await expectState('employee A after rejection 2', () => employeeState(employeeA), paidStateA);
  };

  try {
    await runInsidePeriod();
  } catch (error) {
    if (error instanceof ContractCallError && error.errorCode === PERIOD_ENDED) {
      throw new Error(`${error.message}. ${RERUN_HINT}`);
    }
    throw error;
  }

  // Step 8: rejection 3, after the ledger clock has really passed the period end
  await waitForPeriodEnd(server, periodEnd);
  await rejectedPay({
    step: 8, label: 'Rejected: period ended',
    from: 'employee_b', to: 'merchant_bunsik', amount: LATE_AMOUNT, code: PERIOD_ENDED, resources,
    dataKeys: [],
  });
  await expectState('pool after rejection 3', poolBalance, REFUND);

  // Step 9: close the period and refund the employer
  const employerBalance = async () =>
    BigInt((await retryRead(() => server.getAccountEntry(employer))).balance);
  const employerBefore = await employerBalance();
  const close = await call(
    9, 'Close period and refund the employer', keys.employer, 'close_period', [addr(employer)],
    'employer closes the period; refund to employer',
  );
  const closedProgram = { closed: true, funded: FUNDING, spent: SPENT, refunded: REFUND };
  await expectState('program after close_period', programInfo, closedProgram);
  await expectState('pool after close_period', poolBalance, 0n);
  // The employer also pays the transaction fee in XLM.
  await expectState(
    'employer balance after refund', employerBalance,
    employerBefore + REFUND - BigInt(feeOf(close.final)),
  );

  // Step 10: read everything again and check the totals against each other
  const program = await expectState('final program', programInfo, closedProgram);
  const pool = await expectState('final pool', poolBalance, 0n);
  const periodTotals = (amount) => ({
    period_spent: amount,
    period_remaining: MONTHLY_ALLOWANCE - amount,
  });
  const finalA = await expectState('final employee A', () => employeeState(employeeA), periodTotals(PAY_A));
  const finalB = await expectState('final employee B', () => employeeState(employeeB), periodTotals(PAY_B));
  const received = await expectState('merchant receipts', async () => {
    const now = await merchantBalances();
    return Object.fromEntries(MERCHANT_ROLES.map((role) => [role, now[role] - balancesBefore[role]]));
  }, { merchant_kimbap: PAY_A, merchant_bunsik: PAY_B, outsider: 0n });

  assertThat(
    finalA.period_spent + finalB.period_spent === program.spent
      && program.spent === received.merchant_kimbap + received.merchant_bunsik,
    'Employee totals, merchant receipts and program spending do not match',
  );
  assertThat(
    pool === 0n && program.refunded === program.funded - program.spent,
    'Refund does not equal funding minus spending',
  );

  const expectedTxCount = reuse ? 12 : 13;
  assertThat(txs.length === expectedTxCount, `Expected ${expectedTxCount} transactions, got ${txs.length}`);

  // The view resets today_spent at KST midnight, so a run that crosses it
  // keeps the total read on the payment day.
  const employeeSummary = (paid, final) => {
    if (final.day_index === paid.day_index) {
      assertThat(final.today_spent === paid.today_spent, 'Daily total changed after the payment');
    }
    return {
      today_spent: paid.today_spent.toString(),
      period_spent: final.period_spent.toString(),
      period_remaining: final.period_remaining.toString(),
    };
  };

  return {
    network: 'testnet',
    generated_at: new Date().toISOString(),
    rpc_url: RPC_URL,
    contract_id: contractId,
    contract_explorer_url: EXPLORER_CONTRACT_BASE + contractId,
    wasm_hash: wasmHashHex,
    token: {
      address: XLM_SAC,
      symbol: 'XLM',
      decimals: 7,
      unit_note: 'Demo unit: 1 stroop is displayed as KRW 1. Not an exchange rate.',
    },
    program: {
      funding: program.funded.toString(),
      monthly_allowance: program.monthly_allowance.toString(),
      daily_cap: program.daily_cap.toString(),
      period_start: periodStart,
      period_end: periodEnd,
      period_note: `One month compressed into ${period} seconds for a testnet demo.`,
    },
    accounts,
    txs,
    final_state: {
      closed: program.closed,
      pool_balance: pool.toString(),
      spent: program.spent.toString(),
      refunded: program.refunded.toString(),
      employee_a: employeeSummary(paidStateA, finalA),
      employee_b: employeeSummary(paidStateB, finalB),
      merchant_kimbap_received: received.merchant_kimbap.toString(),
      merchant_bunsik_received: received.merchant_bunsik.toString(),
      outsider_received: received.outsider.toString(),
    },
  };
}
