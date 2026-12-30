// MealPass read-only dashboard: draws the saved record, then checks it against testnet RPC.
(() => {
  'use strict';

  const config = window.MEALPASS_CONFIG;
  const KST_OFFSET = 32400;
  const DAY = 86400;
  const TAX_FREE_MONTHLY_KRW = 200000n;
  const COPY_RESET_MS = 2000;

  const EMPLOYEES = {
    employee_a: { name: 'Employee A', short: 'A', qr: './assets/qr-employee-a.svg' },
    employee_b: { name: 'Employee B', short: 'B', qr: './assets/qr-employee-b.svg' },
  };
  const MERCHANTS = {
    merchant_kimbap: { name: 'Kimbap restaurant', short: 'Kimbap' },
    merchant_bunsik: { name: 'Bunsik (snack) restaurant', short: 'Bunsik' },
    outsider: { name: 'Outside restaurant', short: 'Outside' },
  };
  const ENROLLABLE_MERCHANTS = ['merchant_kimbap', 'merchant_bunsik'];
  const EXPLORER = {
    tx: { base: config.explorerTxBase, pattern: /^[0-9a-f]{64}$/i },
    contract: { base: config.explorerContractBase, pattern: /^C[A-Z2-7]{55}$/ },
    account: { base: config.explorerAccountBase, pattern: /^G[A-Z2-7]{55}$/ },
  };

  const state = {
    route: '#/',
    recordStatus: 'loading', // loading | ready | missing | invalid
    record: null,
    live: null,
    liveChanged: false, // the live values differ from the saved ones
    rpcStatus: 'idle', // idle | checking | live | saved
    checkedAt: null,
    filter: 'all',
  };

  // ---- Formatting -------------------------------------------------------

  /** BigInt from an integer string or safe integer, otherwise null. */
  function toBig(value) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
    return Number.isSafeInteger(value) ? BigInt(value) : null;
  }

  const unitFormat = new Intl.NumberFormat('en-US');
  function formatUnits(value) {
    const amount = toBig(value);
    return amount === null ? '—' : unitFormat.format(amount);
  }

  const shorten = (value, size) => (typeof value !== 'string' ? '—'
    : value.length <= size * 2 ? value : `${value.slice(0, size)}…${value.slice(-size)}`);
  const shortAddress = (address) => shorten(address, 4);
  const shortHash = (hash) => shorten(hash, 6);

  const kstFormat = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  function kstParts(secondsOrIso) {
    if (secondsOrIso === null || secondsOrIso === undefined || secondsOrIso === '') return null;
    const seconds = toBig(secondsOrIso);
    const date = new Date(seconds === null ? secondsOrIso : Number(seconds) * 1000);
    if (Number.isNaN(date.getTime())) return null;
    return Object.fromEntries(kstFormat.formatToParts(date).map(({ type, value }) => [type, value]));
  }
  function formatKstTime(secondsOrIso) {
    const p = kstParts(secondsOrIso);
    return p ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` : null;
  }
  function formatKst(secondsOrIso) {
    const time = formatKstTime(secondsOrIso);
    return time === null ? '—' : `${time} KST`;
  }
  function formatKstDay(dayIndex) {
    const p = kstParts(dayIndex * DAY - KST_OFFSET);
    return p ? `${p.year}-${p.month}-${p.day} KST` : '—';
  }

  const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

  // ---- DOM helpers ------------------------------------------------------

  /** Creates an element. Strings become text nodes; on* attributes are listeners. */
  function el(tag, attributes, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes ?? {})) {
      if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined) continue;
      node.append(typeof child === 'object' ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const badge = (text, tone) => el('span', { class: `badge badge--${tone}` }, text);
  const txBadge = (tx) => (tx.status === 'SUCCESS'
    ? badge('SUCCESS', 'success') : badge('REJECTED', 'rejected'));
  const srOnly = (text) => el('span', { class: 'sr-only' }, text);
  const amount = (value) => el('span', { class: 'amount' }, formatUnits(value));
  const card = (...children) => el('section', { class: 'card' }, ...children);
  const fact = (label, ...value) => el('div', null, el('dt', null, label), el('dd', null, ...value));
  const pageHead = (title, korean, ...rest) => el('div', { class: 'page-head' },
    el('h1', null, `${title} / `, el('span', { lang: 'ko' }, korean)), ...rest);

  function outerLink(href, className, ...children) {
    return el('a', { class: className, href, target: '_blank', rel: 'noopener noreferrer' },
      ...children, srOnly(' (opens in a new tab)'));
  }

  /** Explorer link when the identifier is well formed, otherwise the fallback text. */
  function explorerLink(kind, id, children, { fallback = null, className = 'link' } = {}) {
    const { base, pattern } = EXPLORER[kind];
    if (typeof id !== 'string' || !pattern.test(id)) return fallback;
    return outerLink(base + id, className, ...children);
  }

  function txLink(tx, children, className) {
    if (tx.hash === null || tx.hash === undefined) return badge('Simulation only', 'neutral');
    return explorerLink('tx', tx.hash, children, {
      className, fallback: el('span', { class: 'mono' }, shortHash(tx.hash)),
    });
  }

  function announce(text) {
    const region = document.getElementById('announce');
    region.textContent = '';
    setTimeout(() => { region.textContent = text; }, 50);
  }

  /**
   * Copy button plus its message. On failure the full value is shown and selected;
   * pass `visibleCode` when the page already shows it.
   */
  function copyControl(value, noun, visibleCode = null) {
    const feedback = el('div', { class: 'section', hidden: '' });
    const button = el('button', { class: 'button', type: 'button', onclick: copy },
      'Copy', srOnly(` ${noun}`));

    async function copy() {
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        const text = `Copy failed — select the ${noun} below`;
        const code = visibleCode ?? el('code', null, value);
        feedback.replaceChildren(el('p', { class: 'muted' }, text), ...(visibleCode ? [] : [code]));
        feedback.hidden = false;
        window.getSelection()?.selectAllChildren(code);
        announce(text);
        return;
      }
      feedback.hidden = true;
      button.replaceChildren('Copied');
      announce(`Copied ${noun}`);
      clearTimeout(button.resetTimer);
      button.resetTimer = setTimeout(
        () => button.replaceChildren('Copy', srOnly(` ${noun}`)), COPY_RESET_MS);
    }
    return { button, feedback };
  }

  function accountRow(address) {
    const { button, feedback } = copyControl(address, 'address');
    return el('div', { class: 'section' },
      el('div', { class: 'row' },
        el('span', { class: 'mono' }, shortAddress(address)), button,
        explorerLink('account', address, ['Explorer'])),
      feedback);
  }

  // ---- Values from the saved record and from RPC ------------------------

  const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

  function isValidRecord(record) {
    if (!isObject(record) || !isObject(record.program) || !isObject(record.final_state)) return false;
    const { program, final_state: final, txs, accounts } = record;
    const amounts = [program.funding, program.monthly_allowance, program.daily_cap,
      final.pool_balance, final.spent, final.refunded];
    return typeof record.contract_id === 'string'
      && typeof final.closed === 'boolean'
      && amounts.every((value) => typeof value === 'string' && toBig(value) !== null)
      && [program.period_start, program.period_end].every(Number.isSafeInteger)
      && (accounts === undefined || accounts === null || isObject(accounts))
      && Array.isArray(txs)
      && txs.every((tx) => isObject(tx) && (tx.status === 'SUCCESS' || tx.status === 'FAILED')
        && (tx.payment === null || tx.payment === undefined || isObject(tx.payment)));
  }

  const accountOf = (role) => state.record.accounts?.[role] ?? null;
  const succeeded = (tx) => tx.status === 'SUCCESS';
  const payments = () => state.record.txs.filter((tx) => tx.payment);
  const enrollments = (fn) => state.record.txs.filter((tx) => tx.function === fn && succeeded(tx));

  /** A role is enrolled when a successful enrollment transaction names it. */
  const isEnrolled = (fn, role) => accountOf(role) !== null
    && enrollments(fn).some((tx) => String(tx.args_summary).split(/\W+/).includes(role));
  const enrolledEmployees = () => Object.keys(EMPLOYEES)
    .filter((role) => isEnrolled('enroll_employee', role));
  const enrolledMerchants = () => ENROLLABLE_MERCHANTS
    .filter((role) => isEnrolled('enroll_merchant', role));

  function savedValues() {
    const { program, final_state: final, token } = state.record;
    const employees = {};
    for (const role of Object.keys(EMPLOYEES)) {
      const times = payments()
        .filter((tx) => succeeded(tx) && tx.payment.from === role && Number.isSafeInteger(tx.created_at))
        .map((tx) => tx.created_at);
      employees[role] = {
        today: toBig(final[role]?.today_spent),
        period: toBig(final[role]?.period_spent),
        lastDay: times.length > 0 ? Math.floor((Math.max(...times) + KST_OFFSET) / DAY) : null,
      };
    }
    return {
      closed: final.closed,
      funded: toBig(program.funding),
      spent: toBig(final.spent),
      refunded: toBig(final.refunded),
      pool: toBig(final.pool_balance),
      allowance: toBig(program.monthly_allowance),
      dailyCap: toBig(program.daily_cap),
      periodStart: program.period_start,
      periodEnd: program.period_end,
      employer: accountOf('employer'),
      token: token?.address ?? null,
      employeeCount: enrollments('enroll_employee').length,
      merchantCount: enrollments('enroll_merchant').length,
      employees,
      merchants: Object.fromEntries(
        ENROLLABLE_MERCHANTS.map((role) => [role, toBig(final[`${role}_received`])])),
    };
  }

  const currentValues = () => state.live ?? savedValues();

  /** Reads one typed field from a contract struct; throws when it is absent or malformed. */
  function structReader(map) {
    if (!Array.isArray(map)) throw new Error('unexpected ledger value');
    const fields = new Map(map.map(({ key, val }) => [key.symbol, val]));
    return (name, type) => {
      const value = fields.get(name)?.[type];
      const parsed = type === 'i128' ? toBig(value)
        : type === 'u32' || type === 'u64' ? Number(toBig(value) ?? NaN) : value;
      if (parsed === null || parsed === undefined || Number.isNaN(parsed)) {
        throw new Error(`missing ledger field ${name}`);
      }
      return parsed;
    };
  }

  /**
   * With xdrFormat "json" the RPC describes each key as `keyJson` and omits the
   * base64 `key`, so both forms are matched.
   */
  function matchesKey(entry, wanted, ledgerKeys) {
    if (typeof entry.key === 'string') return entry.key === wanted.key;
    const data = entry.keyJson?.contract_data;
    if (!data) return false;
    if (wanted.kind === 'program') {
      return data.contract === ledgerKeys.contract_id && data.key === 'ledger_key_contract_instance';
    }
    const [contract, symbol, address] = {
      employee: [ledgerKeys.contract_id, 'Employee', wanted.address],
      merchant: [ledgerKeys.contract_id, 'Merchant', wanted.address],
      pool_balance: [ledgerKeys.token_address, 'Balance', ledgerKeys.contract_id],
    }[wanted.kind] ?? [];
    return contract !== undefined && data.contract === contract
      && data.key?.vec?.[0]?.symbol === symbol && data.key.vec[1]?.address === address;
  }

  function parseLiveValues(entries, ledgerKeys) {
    const valueOf = (id) => {
      const wanted = ledgerKeys.entries.find((item) => item.id === id);
      const found = wanted && entries.find((entry) => matchesKey(entry, wanted, ledgerKeys));
      const value = found?.dataJson?.contract_data?.val;
      if (!value) throw new Error(`no ledger entry for ${id}`);
      return value;
    };
    const stored = valueOf('program').contract_instance.storage
      .find((item) => item.key?.vec?.[0]?.symbol === 'Program');
    const program = structReader(stored?.val?.map);
    const employees = {};
    for (const role of Object.keys(EMPLOYEES)) {
      const read = structReader(valueOf(role).map);
      employees[role] = {
        today: read('today_spent', 'i128'),
        period: read('period_spent', 'i128'),
        lastDay: read('last_spent_day', 'u32') || null,
      };
    }
    return {
      closed: program('closed', 'bool'),
      funded: program('funded', 'i128'),
      spent: program('spent', 'i128'),
      refunded: program('refunded', 'i128'),
      pool: structReader(valueOf('pool_balance').map)('amount', 'i128'),
      allowance: program('monthly_allowance', 'i128'),
      dailyCap: program('daily_cap', 'i128'),
      periodStart: program('period_start', 'u64'),
      periodEnd: program('period_end', 'u64'),
      employer: program('employer', 'address'),
      token: program('token', 'address'),
      employeeCount: program('employee_count', 'u32'),
      merchantCount: program('merchant_count', 'u32'),
      employees,
      merchants: Object.fromEntries(ENROLLABLE_MERCHANTS.map(
        (role) => [role, structReader(valueOf(role).map)('received', 'i128')])),
    };
  }

  /** Fields whose live value is not the saved one. */
  function findDifferences() {
    if (!state.live) return [];
    const comparable = (values) => [
      ['Closed', values.closed],
      ['Funded', values.funded],
      ['Spent', values.spent],
      ['Refunded', values.refunded],
      ['In contract', values.pool],
      ['Employees', values.employeeCount],
      ['Merchants', values.merchantCount],
      ...Object.entries(EMPLOYEES).flatMap(([role, { name }]) => [
        [`${name}, day spent`, values.employees[role].today],
        [`${name}, period spent`, values.employees[role].period],
      ]),
      ...ENROLLABLE_MERCHANTS.map(
        (role) => [`${MERCHANTS[role].name}, received`, values.merchants[role]]),
    ];
    const show = (value) => (typeof value === 'boolean' ? (value ? 'Yes' : 'No') : formatUnits(value));
    const live = comparable(state.live);
    return comparable(savedValues())
      .map(([label, saved], index) => ({ label, saved: show(saved), live: show(live[index][1]) }))
      .filter((item) => item.saved !== item.live);
  }

  function programStatus({ closed, periodStart, periodEnd }) {
    const now = Date.now() / 1000;
    if (closed) return 'CLOSED';
    if (now < periodStart) return 'NOT STARTED';
    return now < periodEnd ? 'ACTIVE' : 'ENDED';
  }

  const statusBadge = (status) => badge(status, status === 'ACTIVE' ? 'success' : 'status');

  // ---- Shared pieces ----------------------------------------------------

  const errorText = (tx) => (succeeded(tx) ? null
    : [tx.error_code == null ? null : `#${tx.error_code}`, tx.error_name].filter(Boolean).join(' ')
      || 'Unknown error');
  const errorLine = (tx) => (succeeded(tx) ? null : el('p', { class: 'error-name' }, errorText(tx)));
  const roleName = (role) => EMPLOYEES[role]?.name ?? MERCHANTS[role]?.name ?? 'Unknown account';

  function paymentItem(tx, title) {
    return el('li', null,
      el('div', { class: 'row row--between' }, el('strong', null, title), amount(tx.payment.amount)),
      el('div', { class: 'row row--between' },
        el('span', { class: 'muted' }, formatKst(tx.created_at)), txBadge(tx)),
      errorLine(tx),
      el('div', null, txLink(tx, ['View transaction →'])));
  }

  // ---- Screens ----------------------------------------------------------

  function overviewView() {
    const { record } = state;
    const values = currentValues();
    const fullId = el('code', null, record.contract_id);
    const copy = copyControl(record.contract_id, 'Contract ID', fullId);
    const kpi = (label, value) => el('div', { class: 'kpi' },
      el('dt', null, label), el('dd', { class: 'amount amount--key' }, formatUnits(value)));

    return [
      pageHead('Overview', '개요',
        el('p', null, 'A company meal allowance that only works at nearby restaurants. Capped per day. Unused balance returns to the employer.')),
      card(
        el('h2', null, 'Contract'),
        el('div', { class: 'row' },
          el('span', { class: 'muted' }, 'Contract ID'),
          el('span', { class: 'mono' }, shortAddress(record.contract_id)),
          copy.button,
          explorerLink('contract', record.contract_id, ['Explorer'])),
        copy.feedback,
        el('p', null, fullId)),
      card(
        el('div', { class: 'row row--between' },
          el('h2', null, 'Program'), statusBadge(programStatus(values))),
        el('dl', { class: 'facts facts--wide' },
          fact('Employer', explorerLink('account', values.employer,
            [el('span', { class: 'mono' }, shortAddress(values.employer))],
            { fallback: el('span', { class: 'mono' }, shortAddress(values.employer)) })),
          fact('Token', `${record.token?.symbol ?? 'Token'} (SAC) `,
            el('span', { class: 'mono muted' }, shortAddress(values.token))),
          fact('Period allowance', formatUnits(values.allowance)),
          fact('Daily cap', formatUnits(values.dailyCap)),
          fact('Period start', formatKst(values.periodStart)),
          fact('Period end', formatKst(values.periodEnd)),
          fact('Period', `${values.periodEnd - values.periodStart} seconds`,
            el('span', { class: 'muted' },
              record.program.period_note || 'One month compressed for the demo')))),
      el('dl', { class: 'kpis' },
        kpi('Funded', values.funded), kpi('Spent', values.spent),
        kpi('Refunded', values.refunded), kpi('In contract', values.pool),
        kpi('Employees', values.employeeCount), kpi('Merchants', values.merchantCount)),
      el('div', { class: 'card-grid' }, taxCard(values), recentCard(record.txs)),
    ];
  }

  function taxCard({ allowance, funded, dailyCap, employeeCount }) {
    const mapped = allowance === TAX_FREE_MONTHLY_KRW;
    const covers = allowance * BigInt(employeeCount) === funded;
    return card(
      el('h2', null, 'Tax-rule mapping / ', el('span', { lang: 'ko' }, '비과세 식대 매핑')),
      el('dl', { class: 'facts' },
        fact('Income Tax Act Article 12 (소득세법 제12조)', '200,000 KRW per month (월 20만 원)'),
        fact(el('code', null, 'monthly_allowance'),
          `${formatUnits(allowance)} `,
          el('span', { class: 'muted' }, mapped ? '1:1 with the monthly limit' : 'Differs from the monthly limit')),
        fact(el('code', null, 'funding'),
          `${formatUnits(funded)} `,
          covers ? el('span', { class: 'muted' },
            `${plural(employeeCount, 'employee')} × ${formatUnits(allowance)}`) : null),
        fact(el('code', null, 'daily_cap'),
          `${formatUnits(dailyCap)} `, el('span', { class: 'muted' }, 'Demo parameter, not a tax rule'))),
      el('p', { class: 'muted' }, 'Amounts are demo units (1 stroop shown as KRW 1), not an exchange rate.'),
      el('p', { class: 'muted' }, 'This only maps parameters. It does not claim that the tax-exemption requirements are met, and it has not had a tax review.'),
      el('p', { class: 'muted', lang: 'ko' }, '파라미터 대응일 뿐 비과세 요건을 충족한다는 주장이 아니며, 세무 검토를 받지 않았습니다.'));
  }

  function recentCard(txs) {
    const items = txs.slice(-5).reverse().map((tx) => el('li', { class: 'tx-row' },
      el('div', { class: 'tx-row__main' },
        el('div', { class: 'row' },
          el('code', null, tx.function),
          tx.payment ? el('strong', { class: 'amount' }, formatUnits(tx.payment.amount)) : null),
        el('p', { class: 'muted' }, tx.label),
        errorLine(tx)),
      el('div', { class: 'tx-row__side' }, txBadge(tx),
        txLink(tx, [el('span', { 'aria-hidden': 'true' }, '→'), srOnly(`View transaction: ${tx.label}`)],
          'link link--icon'))));
    return card(
      el('h2', null, 'Recent transactions'),
      items.length > 0 ? el('ul', { class: 'items' }, items) : el('p', null, 'No transactions recorded.'),
      items.length > 0 ? el('a', { class: 'link', href: '#/settlement' },
        `See all ${plural(txs.length, 'transaction')}`) : null);
  }

  function employeesView() {
    const roles = enrolledEmployees();
    const values = currentValues();
    return [
      pageHead('Employees', '직원 QR 식권',
        el('p', { class: 'banner banner--muted' }, 'Read-only demo. This page does not sign or send payments.')),
      roles.length > 0
        ? el('div', { class: 'card-grid' }, roles.map((role) => employeeCard(role, values)))
        : card(el('p', null, 'No employees enrolled yet.')),
    ];
  }

  function gauge(title, used, limit, ...notes) {
    const known = used !== null && limit !== null;
    const left = known ? (limit > used ? limit - used : 0n) : null;
    // The bar only needs a ratio, so it is reduced to basis points before leaving BigInt.
    const ratio = known && limit > 0n ? Number(((limit - left) * 10000n) / limit) : 0;
    const usedText = `${formatUnits(used)} used`;
    const leftText = `${formatUnits(left)} left`;
    return el('div', { class: 'gauge' },
      el('div', { class: 'row row--between' }, el('h3', null, title),
        el('span', { class: 'muted' }, `Limit ${formatUnits(limit)}`)),
      el('progress', {
        class: 'gauge__bar', max: '10000', value: String(ratio),
        'aria-label': title, 'aria-valuetext': `${usedText}, ${leftText}`,
      }),
      el('div', { class: 'gauge__values' }, el('span', null, usedText), el('strong', null, leftText)),
      ...notes);
  }

  function qrBox(role, address) {
    const box = el('div', { class: 'qr-box' });
    const image = el('img', {
      class: 'qr', width: '200', height: '200',
      alt: `Identification QR for ${EMPLOYEES[role].name}`,
      onerror: () => {
        const { button, feedback } = copyControl(address, 'address');
        box.replaceChildren(
          el('p', { class: 'muted' }, 'The QR image could not be loaded. Employee address:'),
          el('code', null, address), button, feedback);
      },
    });
    image.setAttribute('src', EMPLOYEES[role].qr);
    box.append(image, el('p', { class: 'muted' }, 'Show this QR at the restaurant. Identification only.'));
    return box;
  }

  function employeeCard(role, values) {
    const status = programStatus(values);
    const ended = status === 'CLOSED' || status === 'ENDED';
    const address = accountOf(role);
    const { today, period, lastDay } = values.employees[role];
    const own = payments().filter((tx) => tx.payment.from === role);
    const activity = [...own.filter(succeeded), ...own.filter((tx) => !succeeded(tx))];
    return card(
      el('div', { class: 'row row--between' },
        el('h2', null, EMPLOYEES[role].name),
        el('div', { class: 'badges' },
          badge('ENROLLED', 'success'), ended ? badge('PERIOD ENDED', 'status') : statusBadge(status))),
      accountRow(address),
      gauge('Daily cap on the demo day', today, values.dailyCap,
        lastDay === null ? null
          : el('p', { class: 'muted' }, `Demo payment day: ${formatKstDay(lastDay)}`),
        ended ? el('p', { class: 'muted' }, 'Period ended. These amounts can no longer be spent.') : null),
      gauge('Period allowance', period, values.allowance),
      qrBox(role, address),
      el('div', { class: 'section' },
        el('h3', null, 'Activity'),
        activity.length > 0
          ? el('ul', { class: 'items' }, activity.map((tx) => paymentItem(tx, roleName(tx.payment.to))))
          : el('p', null, 'No payments yet.')));
  }

  function merchantsView() {
    const values = currentValues();
    const enrolled = enrolledMerchants();
    const cards = Object.keys(MERCHANTS).filter((role) => accountOf(role) !== null).map((role) => {
      const blocked = payments().filter((tx) => tx.payment.to === role
        && !succeeded(tx) && tx.error_name === 'MerchantNotEnrolled').length;
      const received = role === 'outsider'
        ? state.record.final_state.outsider_received : values.merchants[role];
      return card(
        el('div', { class: 'row row--between' },
          el('h2', null, MERCHANTS[role].name),
          enrolled.includes(role) ? badge('ENROLLED', 'success') : badge('NOT ENROLLED', 'neutral')),
        accountRow(accountOf(role)),
        el('div', { class: 'row row--between' },
          el('span', { class: 'muted' }, 'Received'),
          el('span', { class: 'amount amount--key' }, formatUnits(received))),
        blocked > 0 ? el('p', { class: 'error-name' },
          `${plural(blocked, 'payment')} blocked by the contract`) : null);
    });
    return [
      pageHead('Merchants', '가맹 식당'),
      cards.length > 0 ? el('div', { class: 'card-grid card-grid--thirds' }, cards) : null,
      paymentsCard(),
      el('p', { class: 'muted' }, 'Restaurant names are demo labels; these are not real businesses.'),
    ];
  }

  function paymentsCard() {
    const all = payments();
    const shown = state.filter === 'rejected' ? all.filter((tx) => !succeeded(tx)) : all;
    const filterButton = (filter, label) => el('button', {
      class: 'button', type: 'button', 'aria-pressed': String(state.filter === filter),
      onclick: () => {
        state.filter = filter;
        render();
        announce(`${label} payments shown`);
      },
    }, label);
    return card(
      el('div', { class: 'row row--between' },
        el('h2', null, 'Payments'),
        el('div', { class: 'row', role: 'group', 'aria-label': 'Filter payments' },
          filterButton('all', 'All'), filterButton('rejected', 'Rejected'))),
      shown.length > 0
        ? el('ul', { class: 'items' }, shown.map((tx) => paymentItem(
          tx, `${roleName(tx.payment.from)} → ${roleName(tx.payment.to)}`)))
        : el('p', null, all.length > 0 ? 'No rejected payments.' : 'No payments yet.'));
  }

  function settlementView() {
    const values = currentValues();
    const reconciled = values.funded === values.spent + values.refunded + values.pool;
    return [
      pageHead('Settlement', '정산·검증'),
      reconciled ? null : el('p', { class: 'banner banner--error', role: 'alert' }, 'Amounts do not reconcile'),
      el('div', { class: 'card-grid' }, settlementCard(values), rosterCard(values)),
      transactionCard(),
    ];
  }

  function refundEvidence(closed) {
    if (!closed) return el('span', { class: 'muted' }, 'Not closed yet');
    const tx = state.record.txs.findLast((item) => item.function === 'close_period' && succeeded(item));
    return tx ? txLink(tx, ['View refund transaction →'])
      : el('span', { class: 'muted' }, 'The saved record has no closing transaction');
  }

  function settlementCard(values) {
    const { closed, funded, spent, refunded, pool } = values;
    const strong = (value) => el('strong', null, formatUnits(value));
    const line = (label, value) => el('div', { class: 'row row--between' },
      el('span', null, label), el('span', { class: 'amount amount--key' }, formatUnits(value)));
    return card(
      el('div', { class: 'row row--between' },
        el('h2', null, 'Settlement'), statusBadge(programStatus(values))),
      el('p', { class: 'equation' },
        'Funded ', strong(funded), ' − Paid to merchants ', strong(spent), ' = ', strong(funded - spent)),
      closed ? line('Refund completed', refunded) : line('Refund due at close', pool),
      closed ? line('Left in contract', pool) : null,
      el('div', null, refundEvidence(closed)));
  }

  function rosterCard(values) {
    const list = (title, count, roles, names, describe) => el('div', { class: 'section' },
      el('h3', null, `${title} (${count})`),
      roles.length > 0 ? el('ul', { class: 'items' }, roles.map((role) => el('li', null,
        el('div', { class: 'row row--between' },
          el('strong', null, names[role].short),
          el('span', { class: 'mono' }, shortAddress(accountOf(role))),
          el('span', { class: 'amount' }, describe(role)))))) : null);
    return card(
      el('h2', null, 'Enrolled list'),
      list('Enrolled employees', values.employeeCount, enrolledEmployees(), EMPLOYEES,
        (role) => `${formatUnits(values.employees[role].period)} spent`),
      list('Enrolled merchants', values.merchantCount, enrolledMerchants(), MERCHANTS,
        (role) => `${formatUnits(values.merchants[role])} received`));
  }

  function transactionCard() {
    const { txs, contract_id: contractId } = state.record;
    const passed = txs.filter(succeeded).length;
    const copy = copyControl(contractId, 'Contract ID');
    return card(
      el('h2', null, 'Transaction check'),
      el('p', null, el('strong', null,
        `${passed} succeeded, ${txs.length - passed} rejected as expected`)),
      el('div', { class: 'row' },
        el('span', { class: 'muted' }, 'Contract ID'),
        el('span', { class: 'mono' }, shortAddress(contractId)), copy.button),
      copy.feedback,
      el('p', { class: 'muted' }, 'Rejected transactions are expected: the contract blocked them.'),
      txs.length > 0 ? transactionTable(txs) : el('p', null, 'No transactions recorded.'));
  }

  // Explicit roles keep the table semantics when narrow screens change the display type.
  function transactionTable(txs) {
    const columns = [
      ['#', (tx) => tx.step],
      ['Description', (tx) => tx.label],
      ['Function', (tx) => el('span', { class: 'mono' }, tx.function)],
      ['Hash', (tx) => (tx.hash ? txLink(tx, [el('span', { class: 'mono' }, shortHash(tx.hash))]) : '—')],
      ['Status', (tx) => [txBadge(tx),
        succeeded(tx) ? null : el('span', { class: 'muted' }, 'Ledger: FAILED')]],
      ['Error', (tx) => (succeeded(tx) ? '—' : el('span', { class: 'error-name' }, errorText(tx)))],
      ['Time (KST)', (tx) => formatKstTime(tx.created_at) ?? '—'],
      ['Explorer', (tx) => txLink(tx, ['View →'])],
    ];
    const rows = [...txs].sort((a, b) => a.step - b.step);
    return el('table', { class: 'tx-table', role: 'table', 'aria-label': 'All recorded transactions' },
      el('thead', { role: 'rowgroup' }, el('tr', { role: 'row' },
        columns.map(([label]) => el('th', { scope: 'col', role: 'columnheader' }, label)))),
      el('tbody', { role: 'rowgroup' }, rows.map((tx) => el('tr', { role: 'row' },
        columns.map(([label, content]) => el('td', { role: 'cell', 'data-label': label },
          el('div', { class: 'cell' }, content(tx))))))));
  }

  // ---- Rendering and routing --------------------------------------------

  const ROUTES = {
    '#/': { title: 'Overview', korean: '개요', view: overviewView },
    '#/employees': { title: 'Employees', korean: '직원 QR 식권', view: employeesView },
    '#/merchants': { title: 'Merchants', korean: '가맹 식당', view: merchantsView },
    '#/settlement': { title: 'Settlement', korean: '정산·검증', view: settlementView },
  };

  function placeholderView({ title, korean }) {
    const head = pageHead(title, korean);
    if (state.recordStatus === 'missing') {
      return [head, card(
        el('p', null, 'No deployment recorded yet. Run npm run demo.'),
        el('pre', { class: 'command' }, el('code', null, 'npm install && npm run demo')))];
    }
    if (state.recordStatus === 'invalid') {
      return [head, el('div', { class: 'banner banner--error' },
        el('p', null, 'The deployment record could not be read.'),
        outerLink(config.repoUrl, 'link', 'Open the source repository'))];
    }
    const block = () => el('div', { class: 'card', 'aria-hidden': 'true' },
      el('div', { class: 'skeleton skeleton--short' }), el('div', { class: 'skeleton' }),
      el('div', { class: 'skeleton' }));
    return [head, el('p', { class: 'muted' }, 'Loading deployment record'),
      el('div', { class: 'card-grid' }, block(), block())];
  }

  function render() {
    const route = ROUTES[state.route];
    const view = document.getElementById('view');
    const controls = () => [...view.querySelectorAll('a, button')];
    const focused = controls().indexOf(document.activeElement);

    const content = state.recordStatus === 'ready' ? route.view() : placeholderView(route);
    view.replaceChildren(...content.filter(Boolean));
    if (focused >= 0) controls()[focused]?.focus({ preventScroll: true });

    document.title = `${route.title} — MealPass`;
    for (const link of document.querySelectorAll('.site-nav a')) {
      if (link.getAttribute('href') === state.route) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    renderStatus();
  }

  // The strip keeps its nodes, so the Refresh button and the live region stay stable.
  const strip = {
    text: el('p', null),
    button: el('button', { class: 'button', type: 'button', onclick: refresh }, 'Refresh'),
    differences: el('div', { hidden: '' }),
  };
  strip.root = el('div', { class: 'banner banner--muted' },
    el('div', { class: 'row row--between' }, strip.text, strip.button), strip.differences);

  function renderStatus() {
    const container = document.getElementById('status-strip');
    if (!strip.root.isConnected) container.append(strip.root);
    container.hidden = state.recordStatus !== 'ready';
    if (container.hidden) return;

    const checking = state.rpcStatus === 'checking';
    const text = {
      idle: 'Saved record loaded.',
      checking: 'Checking testnet RPC…',
      live: `Live from testnet RPC · ${formatKst(state.checkedAt)}`,
      saved: `Showing saved results from ${formatKst(state.record.generated_at)}`,
    }[state.rpcStatus];
    if (strip.text.textContent !== text) strip.text.textContent = text;
    strip.root.className = state.rpcStatus === 'live' ? 'banner' : 'banner banner--muted';
    strip.button.disabled = checking;
    strip.button.textContent = checking ? 'Refreshing…' : 'Refresh';

    const differences = findDifferences();
    strip.differences.hidden = differences.length === 0;
    strip.differences.replaceChildren(...(differences.length === 0 ? [] : [
      el('p', null, el('strong', null, 'Live value differs from the saved record')),
      el('ul', { class: 'diff' }, differences.map(({ label, saved, live }) => el('li', null,
        el('span', null, label), el('span', null, `Saved ${saved}`), el('span', null, `Live ${live}`)))),
    ]));
  }

  function readRoute() {
    return Object.hasOwn(ROUTES, location.hash) ? location.hash : '#/';
  }

  function onRouteChange() {
    state.route = readRoute();
    render();
    window.scrollTo(0, 0);
    document.getElementById('main').focus({ preventScroll: true });
  }

  // ---- Loading ----------------------------------------------------------

  /** Fetches JSON; the time limit also covers reading the body. */
  async function fetchJson(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.rpcTimeoutMs);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadLiveValues() {
    const ledgerKeys = await fetchJson(config.ledgerKeysUrl, { cache: 'no-store' });
    if (ledgerKeys.contract_id !== state.record.contract_id) {
      throw new Error('ledger keys belong to another contract');
    }
    const reply = await fetchJson(config.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'getLedgerEntries',
        params: { keys: ledgerKeys.entries.map((entry) => entry.key), xdrFormat: 'json' },
      }),
    });
    if (reply.error || !Array.isArray(reply.result?.entries)) throw new Error('RPC returned no entries');
    return parseLiveValues(reply.result.entries, ledgerKeys);
  }

  async function refresh() {
    if (state.rpcStatus === 'checking') return;
    const hadFocus = document.activeElement === strip.button;
    const previousChanged = state.liveChanged;
    state.rpcStatus = 'checking';
    renderStatus();
    try {
      state.live = await loadLiveValues();
      state.checkedAt = new Date().toISOString();
      state.rpcStatus = 'live';
      state.liveChanged = findDifferences().length > 0;
    } catch {
      // Any failure falls back to the saved record, and the strip says so.
      state.live = null;
      state.liveChanged = false;
      state.rpcStatus = 'saved';
    }
    // Redraw only when the figures change, so copy feedback in the view survives.
    if (state.liveChanged || previousChanged) render();
    else renderStatus();
    // Disabling the button dropped its focus; give it back unless the user moved on.
    if (hadFocus && document.activeElement === document.body) strip.button.focus();
  }

  async function loadRecord() {
    try {
      const response = await fetch(config.recordUrl, { cache: 'no-store' });
      // Static hosts may answer a missing file with the index page instead of a 404.
      const isPage = (response.headers.get('Content-Type') ?? '').includes('text/html');
      if (response.status === 404 || (response.ok && isPage)) {
        state.recordStatus = 'missing';
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const record = await response.json();
      if (!isValidRecord(record)) throw new Error('unexpected record format');
      state.record = record;
      state.recordStatus = 'ready';
    } catch {
      state.recordStatus = 'invalid';
    }
  }

  document.addEventListener('DOMContentLoaded', async () => {
    // The skip link must not be read as a route.
    document.querySelector('.skip-link').addEventListener('click', (event) => {
      event.preventDefault();
      document.getElementById('main').focus();
    });
    window.addEventListener('hashchange', onRouteChange);
    state.route = readRoute();
    render();
    await loadRecord();
    render();
    if (state.recordStatus === 'ready') await refresh();
  });
})();
