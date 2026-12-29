# MealPass

> A company meal allowance that only works at nearby restaurants — capped per day, expires at period end, and the unused balance returns to the employer.

A company deposits its meal budget into a Soroban contract. Employees can pay only restaurants the company has enrolled, within a daily cap and a period allowance. Each payment moves straight from the contract to the restaurant and never passes through an employee wallet. After the period ends, the remaining deposit can go only to the employer's address.

**Who it is for:** small companies without a cafeteria that work with a few nearby restaurants.

- **Live dashboard:** https://mealpass.pages.dev
- **Network:** Stellar Testnet
- **Contract ID:** [`CBAEM5WHGMH2DMGLNZ6X2DZIWG73CI5JNVDGA7C2H3KW3FBNRK2BXR3M`](https://stellar.expert/explorer/testnet/contract/CBAEM5WHGMH2DMGLNZ6X2DZIWG73CI5JNVDGA7C2H3KW3FBNRK2BXR3M)
- **Source repository:** https://github.com/jinseokim-a/mealpass
- **Built for:** Stellar Hacks: Full Orbit (DoraHacks)
- **License:** MIT

| Layer | Stack |
|---|---|
| Contract | One Rust contract (WASM), Soroban SDK 30.0.0 |
| Network and token | Stellar Testnet, XLM Stellar Asset Contract (SAC) |
| Scripts | Node.js 22.12 or newer, `@stellar/stellar-sdk` 17.4.0, `qrcode` 1.5.4 |
| Dashboard | Static HTML, CSS and JavaScript, four screens, no framework |

## Key evidence at a glance

**Three payments that break the rules, each rejected on testnet:**

| Error | What was attempted | Ledger | Transaction |
|---|---|---:|---|
| `#10 MerchantNotEnrolled` | Employee A pays an unregistered restaurant | 6503816 | [`1b6a3ff5414d85765b9a5198187619ff9da7240334c29a7ec5ef73c36961e21e`](https://stellar.expert/explorer/testnet/tx/1b6a3ff5414d85765b9a5198187619ff9da7240334c29a7ec5ef73c36961e21e) |
| `#13 OverDailyCap` | Employee A exceeds the daily cap | 6503817 | [`fddffeddce65dd7be2870526faa1926ce2a302ea53e3faddf89f0f6330966ecc`](https://stellar.expert/explorer/testnet/tx/fddffeddce65dd7be2870526faa1926ce2a302ea53e3faddf89f0f6330966ecc) |
| `#9 PeriodEnded` | Employee B pays after the period ended | 6503833 | [`630f3f94c593b82e9195aa25937c60cb1b74cb44917173100e7e4f01358bc52e`](https://stellar.expert/explorer/testnet/tx/630f3f94c593b82e9195aa25937c60cb1b74cb44917173100e7e4f01358bc52e) |

**Refund:** `close_period` returned 383,000 to the employer in ledger 6503834: [`2f9341c0587f43f9c05732098e6e5c50ba2fe44e192e42e0f455e1faf31b366c`](https://stellar.expert/explorer/testnet/tx/2f9341c0587f43f9c05732098e6e5c50ba2fe44e192e42e0f455e1faf31b366c)

**Settlement: 400,000 funded = 17,000 paid + 383,000 refunded** (closed, pool 0).

**Tax mapping:** Korea's Income Tax Act, Article 12, subparagraph 3, item (reo), sets KRW 200,000 per month as a non-taxable meal allowance. The demo borrows that number as `monthly_allowance = 200,000`. This is a parameter mapping only, not a claim that the exemption requirements are met and not tax advice.

**Quick start:** one command reproduces the full scenario.

> **Warning:** `npm run demo` deploys a new testnet contract and overwrites `deployments/testnet.json`. Run it in a separate temporary clone to preserve the recorded evidence. See [How to run locally](#how-to-run-locally).

```bash
npm ci
npm run demo
```

`npm test` runs the 20 contract unit tests.

## Contents

1. [Key evidence at a glance](#key-evidence-at-a-glance)
2. [What it does](#what-it-does)
3. [Why this is different, and why Stellar](#why-this-is-different-and-why-stellar)
4. [Who it is for](#who-it-is-for)
5. [Live evidence: deployed contract and transactions](#live-evidence-deployed-contract-and-transactions)
6. [Architecture and 4-screen dashboard](#architecture-and-4-screen-dashboard)
7. [Korea Income Tax Act Article 12 mapping](#korea-income-tax-act-article-12-mapping)
8. [How to run locally](#how-to-run-locally)
9. [Dashboard screenshots](#dashboard-screenshots)
10. [Known limitations and security notes](#known-limitations-and-security-notes)
11. [Contract reference](#contract-reference)
12. [Repository layout](#repository-layout)
13. [License](#license)
14. [한국어 요약](#한국어-요약)

## What it does

The contract enforces four rules.

| Rule | What the contract checks | Pass | Fail |
|---|---|---|---|
| Enrolled restaurants only | Is the restaurant address on the enrolled list? | Payment continues | `MerchantNotEnrolled` (10) |
| Daily cap | Spent today + this amount ≤ `daily_cap` | Payment continues | `OverDailyCap` (13) |
| Period allowance | Spent this period + this amount ≤ `monthly_allowance` | Payment continues | `OverMonthlyCap` (14) |
| No use after the period | Ledger time < `period_end` | Payment continues | `PeriodEnded` (9) |

How `pay(employee, merchant, amount)` works:

1. The employee signs.
2. The contract checks, in this order: program exists and is not closed, period is active, restaurant is enrolled, employee is enrolled, amount is above zero, daily cap, period allowance, pool balance. The first failed check decides the error.
3. The token contract runs `transfer(contract → merchant, amount)`.
4. The contract updates the employee, restaurant and program totals.
5. The contract emits a `Paid` event.

If the transfer fails, the whole transaction is reverted.

```text
employer deposits → employee signs → contract checks the rules → restaurant is paid → period ends → employer closes and is refunded
```

What the contract deliberately leaves out:

- There is no function to change the administrator, change limits, remove an enrollment, upgrade the contract or withdraw funds in an emergency.
- There is no function that sends tokens to an employee, so the contract gives employees no way to cash out a balance.

## Why this is different, and why Stellar

The voucher itself is not new. Mobile meal vouchers such as 식권대장 and 비플식권 already exist, and so do corporate cards. The demand is real, and this is a comparison with those services, not a new category. What MealPass claims as different is narrower: who enforces the rules, who can check a rejection, and where the money can go.

| Question | Typical meal voucher or corporate card | MealPass |
|---|---|---|
| Who enforces the limit? | The operator's server or the card network's rules | Public contract code |
| Who can prove a rejection? | The operator, from its internal records | Anyone, by looking up a failed transaction and its error number |
| When is the restaurant paid? | On the operator's settlement cycle | In the same transaction as the payment |
| Where does the unused balance go? | Depends on the contract with the operator | `close_period` can send it only to the employer's address |
| Can the employee cash out? | Depends on the service's policy | No function sends tokens to an employee |

Fees and settlement cycles vary by service. They have not been verified, so they are not compared here.

### Key differences

- **Employees hold a limit, not a token.** An employee needs a key to sign payments, but no meal money ever sits in an employee wallet. There is nothing to recover and no transfer restriction to add, and the standard XLM SAC works unchanged.
- **The rules cannot be overridden.** The contract has no function to change limits, change the administrator, remove enrollments, upgrade or withdraw in an emergency.
- **Payment and record move together.** The payment to the restaurant and the state update happen in one transaction. If either fails, both are reverted.

### Why Stellar

| What MealPass needs | What it uses on Stellar |
|---|---|
| Rules checked before money moves | A Soroban contract with no administrator override |
| Payment and restaurant transfer as one step | One `pay` call that invokes the SAC `transfer` |
| Records that others can check | A public ledger, contract events and an RPC anyone can query |
| No new token | The existing XLM SAC |
| Quick confirmation | Ledgers that close about every 5 seconds on testnet |

### Likely objections

- **"A database would do."** That is true for one company managing only its own staff. A shared ledger matters when the company and the restaurants need the same settlement record.
- **"Put transfer restrictions on a token."** The employee would then hold a token, and cash-out and transfer restrictions would be needed. MealPass gives the employee a limit, not a balance.
- **"The company can change the rules."** No function changes the limits or the period after creation. The company can add restaurants and employees during the period, and it cannot withdraw before the period ends.
- **"Is the refund automatic?"** No. A contract does not run itself, so the employer calls `close_period` after the period ends. The contract fixes the earliest time, the amount and the destination.
- **"Is employee spending public?"** Yes. Addresses, amounts and times are on a public ledger. This is listed under [known limitations](#known-limitations-and-security-notes).

## Who it is for

MealPass is designed for a small company that has no cafeteria and deals with a few restaurants nearby. The buyer is the employer, because the employer gets the main benefits: unused money comes back, and payments outside the rules are rejected.

This version does not solve three barriers to adoption:

- Restaurants would need to exchange tokens for Korean won.
- Employees would need a wallet.
- The tax treatment would need professional review.

No company, employee or restaurant has been interviewed, and there are no active customers. The case for the product is qualitative only.

## Live evidence: deployed contract and transactions

Unless noted otherwise, every value in this section comes from [`deployments/testnet.json`](deployments/testnet.json). The dashboard's copy, `web/deployments/testnet.json`, is byte-for-byte identical.

| Item | Value |
|---|---|
| Contract ID | `CBAEM5WHGMH2DMGLNZ6X2DZIWG73CI5JNVDGA7C2H3KW3FBNRK2BXR3M` |
| Contract explorer | [View on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CBAEM5WHGMH2DMGLNZ6X2DZIWG73CI5JNVDGA7C2H3KW3FBNRK2BXR3M) |
| Network | Stellar Testnet |
| RPC URL | `https://soroban-testnet.stellar.org` |
| WASM hash | `44dad994271265f1c50c7d58d55d12fe8bcc61eebefd89ab97d738e5e3c41c14` |
| Token | XLM SAC, `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` (symbol XLM, decimals 7) |
| Recorded at | 2026-12-29 20:13:54 KST |
| Record file | [`deployments/testnet.json`](deployments/testnet.json) |
| Dashboard | https://mealpass.pages.dev |

### Program parameters

| Parameter | Value |
|---|---|
| `funding` | 400,000 |
| `monthly_allowance` | 200,000 per employee |
| `daily_cap` | 11,000 per employee |
| `period_start` | 1798542701 (2026-12-29 20:11:41 KST) |
| `period_end` | 1798542821 (2026-12-29 20:13:41 KST) |
| Period length | 120 seconds |
| `period_note` | One month compressed into 120 seconds for a testnet demo. |

Amounts are demo units: 1 stroop is displayed as KRW 1. This is not an exchange rate.

### Accounts

These are public addresses of temporary test accounts.

| Role | Address |
|---|---|
| `employer` | `GD4NHLEIEYQRTUVKZIV5UV5MJBOE3U42VXGVOWSJUG7OX3Z5WOLX7WEM` |
| `employee_a` | `GBHQBFZE23ZW2WFTF4OSX3JNQE4JCRW7YM7SEJQZ5O3EDCAUYP3O6KEJ` |
| `employee_b` | `GDPMV36T2KWOGH6YMC3ULEIPAS7GTB5HUNGEUCXTFVI3CHZMZHUEVAB5` |
| `merchant_kimbap` | `GBJQQERUIGZ2PTU5OD7QDVNNF7S3RFMZJSFKUUOP6AWQLPVFM64HD4G6` |
| `merchant_bunsik` | `GA5EO4IRLYRMVYG7SJXQDIWPHFFWWSTJBCYXDF6CLWAMT5R44A2UUM2Y` |
| `outsider` | `GD5PJJXT5477XX4GXAPZ5VGCHABUP653Q3SZCRZGNGSLGEMJP2ZCOEWN` |

### Settlement

**400,000 funded = 17,000 paid to merchants + 383,000 refunded to the employer**

The final state is `closed: true` with a pool balance of `0`.

| Account | Spent | Remaining allowance at close | Received |
|---|---:|---:|---:|
| Employee A | 8,000 | 192,000 | — |
| Employee B | 9,000 | 191,000 | — |
| Kimbap restaurant | — | — | 8,000 |
| Bunsik (snack) restaurant | — | — | 9,000 |
| Outsider (not enrolled) | — | — | 0 |

The remaining allowance is an unused limit, not money the employee holds.

### Transaction evidence

The table lists all 13 contract transactions from the recorded run: 10 succeeded and 3 were rejected as expected. Friendbot account funding is not included.

| # | Step | Action | Function | Result | Ledger | Time (KST) | Transaction hash (links to Stellar Expert) |
|---:|---:|---|---|---|---:|---|---|
| 1 | 1 | Upload WASM | `uploadContractWasm` | SUCCESS | 6503807 | 2026-12-29 20:11:36 | [`57a4a12d71ed64253702cffb41903ebc60dd30f6e6fba43c5da7de5a745366bd`](https://stellar.expert/explorer/testnet/tx/57a4a12d71ed64253702cffb41903ebc60dd30f6e6fba43c5da7de5a745366bd) |
| 2 | 1 | Deploy contract | `createCustomContract` | SUCCESS | 6503808 | 2026-12-29 20:11:41 | [`eddd23b99204e823074e8c558079382618ca6c2c12cea2d3e068c1201340a479`](https://stellar.expert/explorer/testnet/tx/eddd23b99204e823074e8c558079382618ca6c2c12cea2d3e068c1201340a479) |
| 3 | 2 | Create program | `create_program` | SUCCESS | 6503809 | 2026-12-29 20:11:46 | [`f431914fa4668c3b8278eaa391d59dfb21088066377f5063b7f264cd941c7c39`](https://stellar.expert/explorer/testnet/tx/f431914fa4668c3b8278eaa391d59dfb21088066377f5063b7f264cd941c7c39) |
| 4 | 3 | Enroll merchant: kimbap restaurant | `enroll_merchant` | SUCCESS | 6503810 | 2026-12-29 20:11:51 | [`b0dbbd270bffb325deb4963a8699906f7be22dddb1dfebd3ea974297476b9696`](https://stellar.expert/explorer/testnet/tx/b0dbbd270bffb325deb4963a8699906f7be22dddb1dfebd3ea974297476b9696) |
| 5 | 3 | Enroll merchant: snack restaurant | `enroll_merchant` | SUCCESS | 6503811 | 2026-12-29 20:11:56 | [`ad531725c326c645535b9a7d6c73b34cc09cafff90b65cefdb1042d4a130db6d`](https://stellar.expert/explorer/testnet/tx/ad531725c326c645535b9a7d6c73b34cc09cafff90b65cefdb1042d4a130db6d) |
| 6 | 4 | Enroll employee A | `enroll_employee` | SUCCESS | 6503812 | 2026-12-29 20:12:01 | [`dd37f9b73abb452305e9e3c8b4177767b122aff72d80ef369b9d0a5154497a93`](https://stellar.expert/explorer/testnet/tx/dd37f9b73abb452305e9e3c8b4177767b122aff72d80ef369b9d0a5154497a93) |
| 7 | 4 | Enroll employee B | `enroll_employee` | SUCCESS | 6503813 | 2026-12-29 20:12:06 | [`da27c7e9c5961426e38a073cfb4d8e5ae1366ebf9e4d1911edf5c45dab0141c4`](https://stellar.expert/explorer/testnet/tx/da27c7e9c5961426e38a073cfb4d8e5ae1366ebf9e4d1911edf5c45dab0141c4) |
| 8 | 5 | Employee A pays the kimbap restaurant | `pay` | SUCCESS | 6503814 | 2026-12-29 20:12:11 | [`76f7fd24ba867115a800fc69588da69d2c97831a084fa2dee2ef1186932b0e98`](https://stellar.expert/explorer/testnet/tx/76f7fd24ba867115a800fc69588da69d2c97831a084fa2dee2ef1186932b0e98) |
| 9 | 5 | Employee B pays the snack restaurant | `pay` | SUCCESS | 6503815 | 2026-12-29 20:12:16 | [`7dd130d5f535eb614549b7f9137595aaca9c48abb2225f8633a792fa03212b2b`](https://stellar.expert/explorer/testnet/tx/7dd130d5f535eb614549b7f9137595aaca9c48abb2225f8633a792fa03212b2b) |
| 10 | 6 | Rejected: unregistered restaurant | `pay` | FAILED: #10 MerchantNotEnrolled | 6503816 | 2026-12-29 20:12:21 | [`1b6a3ff5414d85765b9a5198187619ff9da7240334c29a7ec5ef73c36961e21e`](https://stellar.expert/explorer/testnet/tx/1b6a3ff5414d85765b9a5198187619ff9da7240334c29a7ec5ef73c36961e21e) |
| 11 | 7 | Rejected: daily cap exceeded | `pay` | FAILED: #13 OverDailyCap | 6503817 | 2026-12-29 20:12:26 | [`fddffeddce65dd7be2870526faa1926ce2a302ea53e3faddf89f0f6330966ecc`](https://stellar.expert/explorer/testnet/tx/fddffeddce65dd7be2870526faa1926ce2a302ea53e3faddf89f0f6330966ecc) |
| 12 | 8 | Rejected: period ended | `pay` | FAILED: #9 PeriodEnded | 6503833 | 2026-12-29 20:13:46 | [`630f3f94c593b82e9195aa25937c60cb1b74cb44917173100e7e4f01358bc52e`](https://stellar.expert/explorer/testnet/tx/630f3f94c593b82e9195aa25937c60cb1b74cb44917173100e7e4f01358bc52e) |
| 13 | 9 | Close period and refund the employer | `close_period` | SUCCESS | 6503834 | 2026-12-29 20:13:51 | [`2f9341c0587f43f9c05732098e6e5c50ba2fe44e192e42e0f455e1faf31b366c`](https://stellar.expert/explorer/testnet/tx/2f9341c0587f43f9c05732098e6e5c50ba2fe44e192e42e0f455e1faf31b366c) |

The failed transactions are also included on-chain; their state changes and events were reverted, and the error numbers were read from the diagnostic events (`diagnosticEventsXdr`).

**Testnet evidence and unit-test evidence are different.** The period allowance error (`OverMonthlyCap`) is proven only by the unit test suite (20 tests), not on testnet.

### Rejected-transaction RPC evidence

Horizon's `resultXdr` for these transactions does not contain the contract error number. The number comes from the diagnostic events (`diagnosticEventsXdr`) in the RPC `getTransaction` response.

The raw JSON-RPC `getTransaction` responses for the three rejected transactions were saved before the RPC retention window expires:

| Saved response | Status | Contract error in the diagnostic events |
|---|---|---|
| [`deployments/evidence/rejected-tx-10.json`](deployments/evidence/rejected-tx-10.json) | `FAILED` | #10 `MerchantNotEnrolled` |
| [`deployments/evidence/rejected-tx-13.json`](deployments/evidence/rejected-tx-13.json) | `FAILED` | #13 `OverDailyCap` |
| [`deployments/evidence/rejected-tx-9.json`](deployments/evidence/rejected-tx-9.json) | `FAILED` | #9 `PeriodEnded` |

They were fetched from `https://soroban-testnet.stellar.org` on 2026-12-30, around 01:13 KST.

The RPC keeps about 7 days of history (120,960 ledgers at about 5 seconds per ledger), so the live RPC copy of these transactions expires around 2027-01-05 20:12 KST. The saved files keep the evidence after that. `npm run demo` also reproduces the same three rejections with the same error numbers, read from the diagnostic events of the new run.

## Architecture and 4-screen dashboard

### Contract

```text
Employer ── create_program(funding) ──▶ Contract pool ── pay ──▶ Enrolled merchant
   ▲                                        │
   └────────── close_period (refund) ───────┘
```

- **One contract, one program.** All contract code is in [`contracts/mealpass/src/lib.rs`](contracts/mealpass/src/lib.rs). Each contract instance holds one program.
- **Storage.** `Program` is an instance entry. `Merchant(Address)` and `Employee(Address)` are persistent entries. When an entry is saved with less than 30 days of lifetime left, its lifetime is extended to 90 days, counted at 17,280 ledgers per day.
- **Token.** MealPass does not issue a token. `create_program` takes a `token` address, and the demo uses the XLM SAC.
- **Day boundary.** The daily cap resets at midnight KST: `day_index = (ledger_ts + 32_400) / 86_400`.

### Dashboard

`web/` is a static site with no framework, backend or CDN. It is **read-only**: there are no buttons to sign, pay, enroll or close a period. The only interactions are navigation and links, copying an address, `Refresh`, and the `All` / `Rejected` filter.

| Route | Screen | What it shows |
|---|---|---|
| `#/` | Overview / 개요 | Contract ID, program parameters, funded, spent and refunded totals, the tax-rule parameter mapping and recent transactions |
| `#/employees` | Employees / 직원 QR 식권 | Each employee's daily and period usage, an identification QR code and payment activity |
| `#/merchants` | Merchants / 가맹 식당 | Amount received by each restaurant, the blocked outside restaurant, and all or only rejected payments |
| `#/settlement` | Settlement / 정산·검증 | The settlement equation, enrolled accounts and all 13 transactions with explorer links |

How the dashboard reads data:

1. It loads `deployments/testnet.json` from the site and draws the screen.
2. It calls `getLedgerEntries` on the testnet RPC once, with a 5-second limit, using the keys in `web/deployments/ledger-keys.json`.
3. If the call succeeds, it shows `Live from testnet RPC` and the time of the check.
4. If the call fails, it keeps the saved values and shows `Showing saved results from ...`.
5. If the values differ, it shows `Live value differs from the saved record`.

Supporting files:

- `scripts/build-web.mjs` copies the JSON record byte for byte, then generates six ledger keys and two QR SVG files.
- `scripts/serve.mjs` serves `web/` locally, at `127.0.0.1:4173` by default. It accepts only GET and HEAD requests.
- `web/_headers` sets the Cloudflare Pages security headers, including the Content Security Policy (CSP).

## Korea Income Tax Act Article 12 mapping

Under Article 12, subparagraph 3, item (reo) of Korea's Income Tax Act (소득세법 제12조 제3호 러목), a meal allowance of up to KRW 200,000 per month received by an employee is non-taxable. The demo borrows this number as a recognizable default: `monthly_allowance = 200,000`.

The table maps common meal-voucher conditions to contract rules. The conditions come from tax guidance and industry practice as well as the law, so this is not a list of statutory requirements.

| Condition | MealPass on-chain rule | What the contract guarantees | What it does not guarantee |
|---|---|---|---|
| Cannot be exchanged for cash | No function sends tokens to an employee | Employees have no path to withdraw a balance | It cannot stop a restaurant and an employee from colluding to exchange cash |
| Cannot be used for anything but meals | Payments go only to enrolled restaurant addresses | Payments to addresses that are not enrolled are rejected | It cannot stop non-meal purchases at an enrolled restaurant |
| The company contracts with outside food providers | Only the employer can enroll restaurants | The company controls enrollment | It does not check that a supply contract exists |
| Convenience stores and coffee shops are excluded | An address that is not enrolled cannot be paid | Payments outside the list are rejected | It cannot identify business types; the company is responsible for the list |
| Use is limited in time | Payments are rejected from `period_end`, and the balance is refunded to the employer when it closes the period | The allowance cannot be used after the period | It does not judge whether the length of the period is appropriate |
| Meals are provided on workdays | A cap limits each day's total | Daily spending cannot exceed the cap | It cannot identify workdays; blocking weekends and holidays is not implemented |

The `daily_cap` of 11,000 is a demo parameter chosen as an example limit for one lunch. It is not a tax rule.

**This is a parameter mapping, not a claim that the tax-exemption requirements are met. MealPass has not been reviewed by a tax professional, this is not legal or tax advice, and no tax treatment is claimed.**

**Amounts are demo units: 1 stroop is displayed as KRW 1. This is not an exchange rate.**

The KRW 200,000 monthly meal allowance rule and the rules for meal vouchers are separate paths. How they apply when used together has not been verified.

## How to run locally

### Requirements

- Node.js 22.12 or newer
- Rust through `rustup`; [`rust-toolchain.toml`](rust-toolchain.toml) pins toolchain `1.101.0` and the `wasm32v1-none` target
- Stellar CLI 30.1.0 or newer

No environment variables or secrets are needed. Apart from installing tools and dependencies, only `npm run demo` requires a network connection.

### Commands

```bash
npm ci
npm test              # cargo test — 20 unit tests
npm run build:wasm    # stellar contract build → target/wasm32v1-none/release/mealpass.wasm
npm run build:web     # copy deployments/testnet.json into web/, regenerate ledger keys and QR SVGs
npm run web:dev       # serve web/ at http://127.0.0.1:4173/
npm run check:secrets # scan files that could be committed for Stellar secret key patterns
```

`npm run web:dev` keeps running until you press Ctrl+C.

| Command | What it does | Network |
|---|---|---|
| `npm test` | Runs the 20 contract unit tests | Only to download dependencies the first time |
| `npm run build:wasm` | Builds the contract WASM | Only to download dependencies the first time |
| `npm run build:web` | Copies the record and generates ledger keys and QR codes | Not needed |
| `npm run web:dev` | Serves the dashboard locally | Only for the live RPC check; saved values work without it |
| `npm run demo` | Deploys and runs the full testnet scenario | Required: Stellar Testnet RPC and Friendbot |
| `npm run check:secrets` | Scans files that could be committed; exits with code 1 if it finds a problem | Not needed |

### Run the testnet demo

`npm run demo` is the one command that starts your demo.

> **Warning:** `npm run demo` deploys a new testnet contract and overwrites `deployments/testnet.json`. To preserve the evidence record above, run it in a separate temporary clone, not in this checkout.

```bash
npm run demo
```

The command does the following:

1. Checks the tools and the testnet RPC. Close to midnight KST, it waits for the next day so that daily totals stay consistent.
2. Builds the WASM.
3. Funds six temporary testnet accounts through Friendbot.
4. Runs the 13-transaction scenario: 10 succeed and 3 are rejected.
5. Saves `deployments/testnet.json`.
6. Prints a summary.
7. Runs `build-web` to update the dashboard files.

| Option | Effect |
|---|---|
| `--period SECONDS` | Sets the period length, from 1 second to 62 days. The default is 120. A period that is too short for the network makes the demo fail. |
| `--reuse-deploy` | Reuses the WASM hash in `deployments/testnet.json` and skips the upload, so the run has 12 transactions. It still creates a new contract and overwrites the record. |

Pass options after `--`, for example `npm run demo -- --period 240`.

To look at the recorded result without installing anything, open the read-only dashboard at https://mealpass.pages.dev.

## Dashboard screenshots

<details>
<summary>Dashboard screenshots (5 full-page images)</summary>

![Overview screen on desktop](docs/dashboard-overview-desktop.png)

*Overview / 개요: contract, program parameters, totals and recent transactions.*

![Employees screen on desktop](docs/dashboard-employees-desktop.png)

*Employees / 직원 QR 식권: usage against both limits, identification QR codes and activity.*

![Merchants screen on desktop](docs/dashboard-merchants-desktop.png)

*Merchants / 가맹 식당: amounts received and the payment to an outside restaurant that the contract blocked.*

![Settlement screen on desktop](docs/dashboard-settlement-desktop.png)

*Settlement / 정산·검증: the settlement equation and all 13 transactions.*

![Overview screen on mobile](docs/dashboard-overview-mobile.png)

*Overview / 개요 on a mobile screen.*

</details>

## Known limitations and security notes

### What is mocked or not done

1. Testnet only. No real funds have been used.
2. The contract has not been audited.
3. All companies, employees and restaurants in the demo are test accounts.
4. Amounts are demo units: 1 stroop is displayed as KRW 1. This is not an exchange rate.
5. The demo compresses one month into 120 seconds. Ledger time is not manipulated.
6. The demo script signs for every role with temporary test keys.
7. The dashboard is read-only. Wallet connection is not implemented.
8. QR codes only identify an employee. Scan-to-pay is not implemented.
9. Refunds are not automatic. The employer must call `close_period` after the period ends.
10. The daily cap resets at midnight KST and is not configurable.
11. One program per contract instance, with the same limits for every employee.
12. Enrolled employees and restaurants cannot be removed during a period.
13. The contract checks addresses, not what was purchased or whether it was a workday.
14. Collusion between an employee and an enrolled restaurant is not prevented.
15. Payment addresses, amounts and times are public.
16. Other SAC tokens are accepted by design but have not been demonstrated.
17. This is not legal or tax advice, and no tax treatment is claimed.

Further details:

- `OverMonthlyCap` (14) is proven only by unit tests.
- There has been no external security audit.
- There are no functions to change the administrator or limits, remove enrollments, upgrade the contract or make an emergency withdrawal.
- `pay` always requires the employee's signature through `employee.require_auth()`.
- The testnet RPC retention window was 120,960 ledgers, about 7 days, when checked. The history of record is therefore `deployments/testnet.json`; event queries are only a secondary source. The raw RPC responses for the three rejected transactions are preserved in [`deployments/evidence/`](deployments/evidence/).

### Security notes

- **Keys.** The demo creates secret keys in memory only. It does not save them to files, logs, JSON or commits. `.gitignore` excludes `.env*`, `*.key`, `*.pem` and `.stellar/`.
- **Secret scan.** `npm run check:secrets` checks files that could be committed for the Stellar secret seed format and exits with code 1 if it finds one. It can also check an optional local list of banned terms, which is not in the repository.
- **Dashboard.** The site is static and read-only and contains no signing code. The CSP in `web/_headers` includes `default-src 'self'; script-src 'self'; connect-src 'self' https://soroban-testnet.stellar.org`.
- **Privacy.** Every payment remains on a public ledger.

## Contract reference

### State-changing functions

| Function | Signer | What it does | Errors |
|---|---|---|---|
| `create_program(employer, token, funding, monthly_allowance, daily_cap, period_start, period_end)` | `employer` | Validates the settings, moves `funding` into the contract and stores the program | `AlreadyInitialized`, `InvalidAmount`, `InvalidConfig`, `InvalidAddress` |
| `enroll_merchant(employer, merchant)` | `employer` | Enrolls a restaurant | `ProgramNotFound`, `Unauthorized`, `ProgramClosed`, `PeriodEnded`, `InvalidAddress`, `AlreadyEnrolled` |
| `enroll_employee(employer, employee)` | `employer` | Enrolls an employee if the funding covers one more full allowance | Same as `enroll_merchant`, plus `InsufficientPool` |
| `pay(employee, merchant, amount)` | `employee` | Checks the rules and pays the restaurant from the pool | `ProgramNotFound`, `ProgramClosed`, `PeriodNotStarted`, `PeriodEnded`, `MerchantNotEnrolled`, `NotEnrolled`, `InvalidAmount`, `OverDailyCap`, `OverMonthlyCap`, `InsufficientPool` |
| `close_period(employer)` | `employer` | After `period_end`, refunds the whole remaining balance to the employer and closes the program | `ProgramNotFound`, `Unauthorized`, `AlreadyClosed`, `NotPeriodEnded` |

### Read-only functions

These functions need no signature and do not change state.

| Function | Returns |
|---|---|
| `program_info()` | The stored program: settings, totals, counts and closed status |
| `employee_state(employee)` | Amounts spent and remaining for today and the period, plus the day index; `NotEnrolled` if the employee is not enrolled |
| `merchant_enrolled(merchant)` | `true` or `false` |
| `employee_enrolled(employee)` | `true` or `false` |
| `pool_balance()` | The contract's current token balance |
| `quote_pay(employee, merchant, amount)` | The result of the same validation as `pay`, without a signature or transfer |

### Errors

| Code | Name | When it occurs |
|---:|---|---|
| 1 | `AlreadyInitialized` | `create_program` is called when a program already exists |
| 2 | `ProgramNotFound` | A function is called before the program is created |
| 3 | `Unauthorized` | The `employer` argument differs from the stored employer |
| 4 | `InvalidConfig` | The limits, funding or period do not fit together |
| 5 | `InvalidAmount` | An amount is zero or negative |
| 6 | `InvalidAddress` | The address is the zero address, the contract itself or a role overlap that is not allowed |
| 7 | `ProgramClosed` | Enrollment or payment after the program is closed |
| 8 | `PeriodNotStarted` | Payment when `now < period_start` |
| 9 | `PeriodEnded` | Enrollment or payment when `now ≥ period_end` |
| 10 | `MerchantNotEnrolled` | Payment to a restaurant that is not enrolled |
| 11 | `NotEnrolled` | Payment by, or lookup of, an employee who is not enrolled |
| 12 | `AlreadyEnrolled` | The same restaurant or employee is enrolled again |
| 13 | `OverDailyCap` | The daily cap would be exceeded |
| 14 | `OverMonthlyCap` | The period allowance would be exceeded |
| 15 | `InsufficientPool` | The funding cannot cover another employee's allowance, or the pool balance is too low |
| 16 | `NotPeriodEnded` | `close_period` is called before `period_end` |
| 17 | `AlreadyClosed` | `close_period` is called a second time |

A missing signature is a host authorization error, not `Unauthorized` (3), and returns none of these codes.

### Events

| Event | First topic | Other topics | Data |
|---|---|---|---|
| `ProgramCreated` | `program_created` | `employer` | `token`, `funding`, `monthly_allowance`, `daily_cap`, `period_start`, `period_end` |
| `MerchantEnrolled` | `merchant_enrolled` | `merchant` | `merchant_count` |
| `EmployeeEnrolled` | `employee_enrolled` | `employee` | `employee_count` |
| `Paid` | `paid` | `employee`, `merchant` | `amount`, `day_index`, `today_spent`, `period_spent` |
| `PeriodClosed` | `period_closed` | `employer` | `refunded`, `spent` |

### Unit tests

The 20 tests in [`contracts/mealpass/src/test.rs`](contracts/mealpass/src/test.rs) cover successful funding, enrollment, payment and refund, the employee signature requirement, matching results from `quote_pay` and `pay`, and these rejections and boundaries: period allowance exceeded (14), employee not enrolled (11), zero or negative amount (5), enrollment beyond the funding (15), closing during the period (16), closing twice (17), and the daily cap reset at midnight KST.

They also cover two employer-side rules:

- **Employer signature** (`employer_functions_require_auth`): `create_program`, `enroll_merchant`, `enroll_employee` and `close_period` abort at the host when called without a signature. Signed calls record only the employer's authorization.
- **Late enrollment** (`enroll_rejected_after_period_end_and_close`): enrollment works until one second before `period_end`, returns `PeriodEnded` (9) at `period_end`, and returns `ProgramClosed` (7) after `close_period`.

## Repository layout

```text
mealpass/
├── Cargo.toml
├── Cargo.lock
├── rust-toolchain.toml
├── package.json
├── package-lock.json
├── README.md
├── LICENSE
├── .gitignore
├── contracts/
│   └── mealpass/
│       ├── Cargo.toml
│       └── src/
│           ├── lib.rs             contract
│           └── test.rs            20 unit tests
├── scripts/
│   ├── demo.mjs                   one-command testnet demo
│   ├── build-web.mjs              generates dashboard files
│   ├── serve.mjs                  local static server
│   ├── check-secrets.mjs          secret key scan
│   └── lib/
│       ├── preflight.mjs
│       ├── accounts.mjs
│       ├── deploy.mjs
│       ├── tx.mjs
│       ├── scenario.mjs
│       └── report.mjs
├── deployments/
│   ├── testnet.json               evidence record
│   └── evidence/                  raw RPC responses for the rejected transactions
│       ├── rejected-tx-10.json    #10 MerchantNotEnrolled
│       ├── rejected-tx-13.json    #13 OverDailyCap
│       └── rejected-tx-9.json     #9 PeriodEnded
├── docs/                          five dashboard screenshots
└── web/
    ├── index.html
    ├── app.js
    ├── styles.css
    ├── config.js
    ├── _headers
    ├── assets/                    favicon and two generated QR SVGs
    └── deployments/               generated: testnet.json, ledger-keys.json
```

## License

[MIT](LICENSE). Copyright (c) 2026 JinSeo Kim.

## 한국어 요약

- MealPass는 회사가 식대를 Soroban 컨트랙트에 예치하고, 직원이 회사가 등록한 식당에서만 하루 한도와 기간 한도 안에서 결제하는 식권입니다.
- 돈은 직원 지갑을 거치지 않고 컨트랙트에서 식당으로 바로 갑니다. 기간이 끝난 뒤 회사가 마감하면 남은 예치금은 회사 주소로만 돌아갑니다.
- 라이브 대시보드: https://mealpass.pages.dev (읽기 전용이며 지갑 연결과 결제 기능은 없습니다)
- 컨트랙트 ID: `CBAEM5WHGMH2DMGLNZ6X2DZIWG73CI5JNVDGA7C2H3KW3FBNRK2BXR3M`
- 한 달을 120초로 압축한 테스트넷 데모에서 트랜잭션 13건을 기록했습니다. 10건은 성공했고, 3건은 규칙에 따라 거절됐습니다.
- 정산 결과는 예치 400,000 = 식당 지급 17,000 + 회사 환급 383,000입니다. 금액은 데모 단위이며 환율이 아닙니다.
- 소득세법 제12조의 월 20만 원이라는 숫자를 파라미터로 빌렸을 뿐입니다. 비과세 요건을 충족한다는 주장이 아니며 세무 검토도 받지 않았습니다.
- 테스트넷 전용입니다. 실제 자금은 쓰지 않았고 컨트랙트는 보안 감사를 받지 않았습니다.
