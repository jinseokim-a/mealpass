use super::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Events as _, Ledger as _},
    token::StellarAssetClient,
    vec, IntoVal, InvokeError, Symbol, Val, Vec,
};

const DAY: u64 = 86_400;
/// 2026-12-29 14:00:00 KST
const START: u64 = 1_798_520_400;
const END: u64 = START + 30 * DAY;
/// 2026-12-30 00:00:00 KST
const MIDNIGHT: u64 = 1_798_556_400;

const FUNDING: i128 = 400_000;
const MONTHLY: i128 = 200_000;
const DAILY: i128 = 11_000;
const EMPLOYER_BALANCE: i128 = 1_000_000;

struct Setup {
    env: Env,
    client: MealPassClient<'static>,
    token: TokenClient<'static>,
    employer: Address,
    employee: Address,
    merchant: Address,
}

impl Setup {
    /// Deployed contract and funded employer, one hour before `START`.
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.ledger().with_mut(|l| l.timestamp = START - 3_600);

        let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let employer = Address::generate(&env);
        StellarAssetClient::new(&env, &asset.address()).mint(&employer, &EMPLOYER_BALANCE);

        Setup {
            client: MealPassClient::new(&env, &env.register(MealPass, ())),
            token: TokenClient::new(&env, &asset.address()),
            employee: Address::generate(&env),
            merchant: Address::generate(&env),
            employer,
            env,
        }
    }

    /// Program with one employee and one merchant enrolled, at `START`.
    fn active(funding: i128, monthly: i128, daily: i128) -> Self {
        let s = Self::new();
        s.create(funding, monthly, daily);
        s.client.enroll_merchant(&s.employer, &s.merchant);
        s.client.enroll_employee(&s.employer, &s.employee);
        s.at(START);
        s
    }

    fn standard() -> Self {
        Self::active(FUNDING, MONTHLY, DAILY)
    }

    fn create(&self, funding: i128, monthly: i128, daily: i128) {
        self.client.create_program(
            &self.employer,
            &self.token.address,
            &funding,
            &monthly,
            &daily,
            &START,
            &END,
        );
    }

    fn at(&self, timestamp: u64) {
        self.env.ledger().with_mut(|l| l.timestamp = timestamp);
    }

    fn pay(&self, amount: i128) {
        self.client.pay(&self.employee, &self.merchant, &amount);
    }

    fn pay_error(&self, employee: &Address, merchant: &Address, amount: i128) -> Error {
        contract_error(self.client.try_pay(employee, merchant, &amount))
    }

    /// Every value a rejected or simulated payment must leave untouched.
    fn snapshot(&self) -> (Program, EmployeeView, i128, i128, i128) {
        (
            self.client.program_info(),
            self.client.employee_state(&self.employee),
            self.received(),
            self.client.pool_balance(),
            self.token.balance(&self.merchant),
        )
    }

    fn received(&self) -> i128 {
        self.env.as_contract(&self.client.address, || {
            let key = DataKey::Merchant(self.merchant.clone());
            let entry: MerchantEntry = self.env.storage().persistent().get(&key).unwrap();
            entry.received
        })
    }

    /// Asserts that the last call published exactly this one contract event.
    fn assert_event(&self, topics: impl IntoVal<Env, Vec<Val>>, data: impl IntoVal<Env, Val>) {
        let events = self
            .env
            .events()
            .all()
            .filter_by_contract(&self.client.address);
        assert_eq!(
            events,
            vec![
                &self.env,
                (
                    self.client.address.clone(),
                    topics.into_val(&self.env),
                    data.into_val(&self.env)
                )
            ]
        );
    }

    fn symbol(&self, name: &str) -> Symbol {
        Symbol::new(&self.env, name)
    }
}

type CallResult<C> = Result<Result<(), C>, Result<Error, InvokeError>>;

fn contract_error<C: core::fmt::Debug>(result: CallResult<C>) -> Error {
    result
        .expect_err("call must be rejected")
        .expect("rejection must carry a contract error")
}

// AC-01.1
#[test]
fn create_program_funds_pool() {
    let s = Setup::new();
    s.create(FUNDING, MONTHLY, DAILY);
    s.assert_event(
        (s.symbol("program_created"), s.employer.clone()),
        (s.token.address.clone(), FUNDING, MONTHLY, DAILY, START, END),
    );

    assert_eq!(s.client.pool_balance(), 400_000);
    assert_eq!(s.token.balance(&s.employer), EMPLOYER_BALANCE - FUNDING);
    assert_eq!(
        s.client.program_info(),
        Program {
            employer: s.employer.clone(),
            token: s.token.address.clone(),
            monthly_allowance: MONTHLY,
            daily_cap: DAILY,
            period_start: START,
            period_end: END,
            funded: FUNDING,
            spent: 0,
            refunded: 0,
            merchant_count: 0,
            employee_count: 0,
            closed: false,
        }
    );
}

// AC-01.2
#[test]
fn create_program_rejects_bad_config() {
    let s = Setup::new();
    let now = s.env.ledger().timestamp();
    let latest_end = now + 62 * DAY;
    let cases = [
        // Non-positive amounts.
        (0, MONTHLY, DAILY, START, END, Error::InvalidAmount),
        (-1, MONTHLY, DAILY, START, END, Error::InvalidAmount),
        (FUNDING, 0, DAILY, START, END, Error::InvalidAmount),
        (FUNDING, -1, DAILY, START, END, Error::InvalidAmount),
        (FUNDING, MONTHLY, 0, START, END, Error::InvalidAmount),
        (FUNDING, MONTHLY, -1, START, END, Error::InvalidAmount),
        // daily_cap > monthly_allowance, funding < monthly_allowance.
        (
            FUNDING,
            MONTHLY,
            MONTHLY + 1,
            START,
            END,
            Error::InvalidConfig,
        ),
        (
            MONTHLY - 1,
            MONTHLY,
            DAILY,
            START,
            END,
            Error::InvalidConfig,
        ),
        // Reversed, empty, already finished and too long periods.
        (FUNDING, MONTHLY, DAILY, END, START, Error::InvalidConfig),
        (FUNDING, MONTHLY, DAILY, START, START, Error::InvalidConfig),
        (FUNDING, MONTHLY, DAILY, now - 10, now, Error::InvalidConfig),
        (
            FUNDING,
            MONTHLY,
            DAILY,
            START,
            latest_end + 1,
            Error::InvalidConfig,
        ),
        (
            FUNDING,
            MONTHLY,
            DAILY,
            START,
            u64::MAX,
            Error::InvalidConfig,
        ),
    ];
    for (funding, monthly, daily, start, end, expected) in cases {
        let result = s.client.try_create_program(
            &s.employer,
            &s.token.address,
            &funding,
            &monthly,
            &daily,
            &start,
            &end,
        );
        assert_eq!(contract_error(result), expected);
    }

    for employer in [zero_address(&s.env), s.client.address.clone()] {
        let result = s.client.try_create_program(
            &employer,
            &s.token.address,
            &FUNDING,
            &MONTHLY,
            &DAILY,
            &START,
            &END,
        );
        assert_eq!(contract_error(result), Error::InvalidAddress);
    }

    assert_eq!(s.token.balance(&s.employer), EMPLOYER_BALANCE);
    assert_eq!(s.token.balance(&s.client.address), 0);
    assert_eq!(s.client.try_program_info(), Err(Ok(Error::ProgramNotFound)));

    // The longest allowed period is accepted.
    s.client.create_program(
        &s.employer,
        &s.token.address,
        &FUNDING,
        &MONTHLY,
        &DAILY,
        &START,
        &latest_end,
    );
}

// AC-01.3
#[test]
fn create_program_only_once() {
    let s = Setup::new();
    s.create(FUNDING, MONTHLY, DAILY);
    let before = s.client.program_info();

    let result = s.client.try_create_program(
        &s.employer,
        &s.token.address,
        &FUNDING,
        &MONTHLY,
        &DAILY,
        &START,
        &END,
    );
    assert_eq!(contract_error(result), Error::AlreadyInitialized);
    assert_eq!(s.client.program_info(), before);
    assert_eq!(s.client.pool_balance(), FUNDING);
}

// AC-02.1, AC-02.2, AC-02.4
#[test]
fn enroll_merchant_rules() {
    let s = Setup::new();
    s.create(FUNDING, MONTHLY, DAILY);
    assert!(!s.client.merchant_enrolled(&s.merchant));

    s.client.enroll_merchant(&s.employer, &s.merchant);
    s.assert_event((s.symbol("merchant_enrolled"), s.merchant.clone()), 1u32);
    assert!(s.client.merchant_enrolled(&s.merchant));
    assert_eq!(s.client.program_info().merchant_count, 1);

    let duplicate = s.client.try_enroll_merchant(&s.employer, &s.merchant);
    assert_eq!(contract_error(duplicate), Error::AlreadyEnrolled);

    s.client.enroll_employee(&s.employer, &s.employee);
    for invalid in [
        zero_address(&s.env),
        s.client.address.clone(),
        s.employer.clone(),
        s.employee.clone(),
    ] {
        let result = s.client.try_enroll_merchant(&s.employer, &invalid);
        assert_eq!(contract_error(result), Error::InvalidAddress);
        assert!(!s.client.merchant_enrolled(&invalid));
    }
    assert_eq!(s.client.program_info().merchant_count, 1);
}

// AC-02.3, AC-03.4, AC-05.5
#[test]
fn employer_functions_reject_others() {
    let s = Setup::new();
    s.create(FUNDING, MONTHLY, DAILY);
    let other = Address::generate(&s.env);

    let merchant = s.client.try_enroll_merchant(&other, &s.merchant);
    assert_eq!(contract_error(merchant), Error::Unauthorized);
    assert!(!s.client.merchant_enrolled(&s.merchant));

    let employee = s.client.try_enroll_employee(&other, &s.employee);
    assert_eq!(contract_error(employee), Error::Unauthorized);
    assert!(!s.client.employee_enrolled(&s.employee));

    s.at(END);
    let close = s.client.try_close_period(&other);
    assert_eq!(contract_error(close), Error::Unauthorized);
    assert!(!s.client.program_info().closed);
    assert_eq!(s.client.pool_balance(), FUNDING);
    assert_eq!(s.token.balance(&other), 0);
}

// AC-03.1, AC-03.2
#[test]
fn enroll_employee_rules() {
    let s = Setup::new();
    s.create(FUNDING, MONTHLY, DAILY);
    let second = Address::generate(&s.env);

    for (employee, count) in [(&s.employee, 1u32), (&second, 2u32)] {
        s.client.enroll_employee(&s.employer, employee);
        s.assert_event((s.symbol("employee_enrolled"), employee.clone()), count);
        assert!(s.client.employee_enrolled(employee));

        let view = s.client.employee_state(employee);
        assert_eq!(view.today_spent, 0);
        assert_eq!(view.period_spent, 0);
        assert_eq!(view.today_remaining, 11_000);
        assert_eq!(view.period_remaining, 200_000);
    }

    let duplicate = s.client.try_enroll_employee(&s.employer, &s.employee);
    assert_eq!(contract_error(duplicate), Error::AlreadyEnrolled);

    s.client.enroll_merchant(&s.employer, &s.merchant);
    for invalid in [
        zero_address(&s.env),
        s.client.address.clone(),
        s.employer.clone(),
        s.merchant.clone(),
    ] {
        let result = s.client.try_enroll_employee(&s.employer, &invalid);
        assert_eq!(contract_error(result), Error::InvalidAddress);
    }
    assert_eq!(s.client.program_info().employee_count, 2);
}

// AC-03.3
#[test]
fn enroll_employee_beyond_funding() {
    let s = Setup::new();
    s.create(FUNDING, MONTHLY, DAILY);
    s.client.enroll_employee(&s.employer, &s.employee);
    s.client
        .enroll_employee(&s.employer, &Address::generate(&s.env));

    let third = Address::generate(&s.env);
    let result = s.client.try_enroll_employee(&s.employer, &third);
    assert_eq!(contract_error(result), Error::InsufficientPool);
    assert!(!s.client.employee_enrolled(&third));
    assert_eq!(s.client.program_info().employee_count, 2);
}

// AC-04.1
#[test]
fn pay_moves_funds_and_updates_state() {
    let s = Setup::standard();
    s.pay(8_000);
    s.assert_event(
        (s.symbol("paid"), s.employee.clone(), s.merchant.clone()),
        (8_000i128, 20_816u32, 8_000i128, 8_000i128),
    );

    assert_eq!(s.token.balance(&s.merchant), 8_000);
    assert_eq!(s.client.pool_balance(), 392_000);
    assert_eq!(s.received(), 8_000);
    assert_eq!(s.client.program_info().spent, 8_000);
    assert_eq!(
        s.client.employee_state(&s.employee),
        EmployeeView {
            today_spent: 8_000,
            period_spent: 8_000,
            today_remaining: 3_000,
            period_remaining: 192_000,
            day_index: 20_816,
        }
    );
}

// AC-04.2, AC-04.3
#[test]
fn pay_rejects_unenrolled_parties() {
    let s = Setup::standard();
    let outsider = Address::generate(&s.env);
    let before = s.snapshot();

    assert_eq!(
        s.pay_error(&s.employee, &outsider, 8_000),
        Error::MerchantNotEnrolled
    );
    assert_eq!(
        s.pay_error(&outsider, &s.merchant, 8_000),
        Error::NotEnrolled
    );
    assert_eq!(
        s.client.try_employee_state(&outsider),
        Err(Ok(Error::NotEnrolled))
    );
    assert_eq!(s.snapshot(), before);
    assert_eq!(s.token.balance(&outsider), 0);
}

// AC-04.4
#[test]
fn pay_rejects_non_positive_amount() {
    let s = Setup::standard();
    let before = s.snapshot();
    for amount in [0, -1] {
        assert_eq!(
            s.pay_error(&s.employee, &s.merchant, amount),
            Error::InvalidAmount
        );
    }
    assert_eq!(s.snapshot(), before);
}

// AC-04.5
#[test]
fn pay_daily_cap_boundary() {
    let s = Setup::standard();
    s.pay(8_000);
    s.pay(3_000);
    let before = s.snapshot();
    assert_eq!(before.1.today_spent, 11_000);
    assert_eq!(before.1.today_remaining, 0);

    // A huge amount must be rejected by comparison, not by overflow.
    for amount in [1, i128::MAX] {
        assert_eq!(
            s.pay_error(&s.employee, &s.merchant, amount),
            Error::OverDailyCap
        );
    }
    assert_eq!(s.snapshot(), before);
}

// AC-04.6
#[test]
fn pay_monthly_cap_boundary() {
    let s = Setup::active(30_000, 30_000, DAILY);
    s.pay(11_000);
    s.at(START + DAY);
    s.pay(11_000);
    s.at(START + 2 * DAY);
    // The period limit is now tighter than the daily cap.
    assert_eq!(s.client.employee_state(&s.employee).today_remaining, 8_000);
    s.pay(8_000);

    s.at(START + 3 * DAY);
    assert_eq!(
        s.pay_error(&s.employee, &s.merchant, 1),
        Error::OverMonthlyCap
    );
    let view = s.client.employee_state(&s.employee);
    assert_eq!(view.period_spent, 30_000);
    assert_eq!(view.period_remaining, 0);
    assert_eq!(view.today_remaining, 0);
    assert_eq!(s.token.balance(&s.merchant), 30_000);
}

// AC-04.7, AC-06.2
#[test]
fn daily_cap_resets_at_kst_midnight() {
    assert_eq!(day_index(1_798_556_399), 20_816);
    assert_eq!(day_index(1_798_556_400), 20_817);
    assert_eq!(day_index(1_798_729_199), 20_818);
    assert_eq!(day_index(1_798_729_200), 20_819);

    let s = Setup::standard();
    s.at(MIDNIGHT - 1);
    s.pay(11_000);
    assert_eq!(s.client.employee_state(&s.employee).day_index, 20_816);
    assert_eq!(
        s.pay_error(&s.employee, &s.merchant, 1),
        Error::OverDailyCap
    );

    s.at(MIDNIGHT);
    let view = s.client.employee_state(&s.employee);
    assert_eq!(view.day_index, 20_817);
    assert_eq!(view.today_spent, 0);
    assert_eq!(view.today_remaining, 11_000);
    assert_eq!(view.period_spent, 11_000);

    s.pay(5_000);
    let view = s.client.employee_state(&s.employee);
    assert_eq!(view.today_spent, 5_000);
    assert_eq!(view.today_remaining, 6_000);
    assert_eq!(view.period_spent, 16_000);
}

// AC-04.8
#[test]
fn pay_outside_period() {
    let s = Setup::standard();
    s.at(START - 1);
    assert_eq!(
        s.pay_error(&s.employee, &s.merchant, 1_000),
        Error::PeriodNotStarted
    );
    s.at(START);
    s.pay(1_000);
    s.at(END - 1);
    s.pay(1_000);
    s.at(END);
    assert_eq!(
        s.pay_error(&s.employee, &s.merchant, 1_000),
        Error::PeriodEnded
    );
    assert_eq!(s.token.balance(&s.merchant), 2_000);
}

// AC-04.9
#[test]
fn pay_requires_employee_auth() {
    let s = Setup::standard();
    let before = s.snapshot();

    s.env.set_auths(&[]);
    let result = s.client.try_pay(&s.employee, &s.merchant, &8_000);
    // The host aborts the call, so no contract error number is returned.
    assert_eq!(result, Err(Err(InvokeError::Abort)));
    assert_eq!(s.snapshot(), before);

    // The same call succeeds once signed, and only the employee has to sign.
    s.env.mock_all_auths();
    s.pay(8_000);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.employee);
}

// AC-05.1, AC-05.2, AC-05.3
#[test]
fn close_period_lifecycle() {
    let s = Setup::standard();
    s.pay(8_000);
    s.at(START + DAY);
    s.pay(9_000);

    s.at(END - 1);
    let early = s.client.try_close_period(&s.employer);
    assert_eq!(contract_error(early), Error::NotPeriodEnded);
    assert_eq!(s.client.pool_balance(), 383_000);

    s.at(END);
    let employer_before = s.token.balance(&s.employer);
    s.client.close_period(&s.employer);
    s.assert_event(
        (s.symbol("period_closed"), s.employer.clone()),
        (383_000i128, 17_000i128),
    );
    assert_eq!(s.token.balance(&s.employer), employer_before + 383_000);
    assert_eq!(s.client.pool_balance(), 0);
    let program = s.client.program_info();
    assert!(program.closed);
    assert_eq!(program.refunded, 383_000);
    assert_eq!(program.spent, 17_000);

    let again = s.client.try_close_period(&s.employer);
    assert_eq!(contract_error(again), Error::AlreadyClosed);
    assert_eq!(
        s.pay_error(&s.employee, &s.merchant, 1_000),
        Error::ProgramClosed
    );
    assert_eq!(s.client.program_info(), program);
}

// AC-05.4
#[test]
fn close_period_with_empty_pool() {
    let s = Setup::active(DAILY, DAILY, DAILY);
    s.pay(DAILY);
    assert_eq!(s.client.pool_balance(), 0);

    s.at(END);
    s.client.close_period(&s.employer);
    s.assert_event(
        (s.symbol("period_closed"), s.employer.clone()),
        (0i128, DAILY),
    );
    let program = s.client.program_info();
    assert!(program.closed);
    assert_eq!(program.refunded, 0);
    assert_eq!(s.token.balance(&s.employer), EMPLOYER_BALANCE - DAILY);
}

// AC-06.1, AC-06.3
#[test]
fn quote_pay_matches_pay() {
    let s = Setup::new();
    let outsider = Address::generate(&s.env);
    assert_eq!(s.client.try_program_info(), Err(Ok(Error::ProgramNotFound)));
    assert_eq!(s.client.try_pool_balance(), Err(Ok(Error::ProgramNotFound)));
    let quote = s.client.try_quote_pay(&s.employee, &s.merchant, &1_000);
    assert_eq!(contract_error(quote), Error::ProgramNotFound);
    assert_eq!(
        s.pay_error(&s.employee, &s.merchant, 1_000),
        Error::ProgramNotFound
    );

    s.create(30_000, 30_000, DAILY);
    s.client.enroll_merchant(&s.employer, &s.merchant);
    s.client.enroll_employee(&s.employer, &s.employee);

    // Quotes first, without any signature, then pays with the same arguments.
    let check = |employee: &Address, merchant: &Address, amount: i128, expected: Option<Error>| {
        let before = s.snapshot();
        s.env.set_auths(&[]);
        let quote = s.client.try_quote_pay(employee, merchant, &amount);
        assert_eq!(s.snapshot(), before);
        s.env.mock_all_auths();
        let pay = s.client.try_pay(employee, merchant, &amount);

        assert_eq!(quote, pay);
        match expected {
            Some(error) => {
                assert_eq!(contract_error(quote), error);
                assert_eq!(s.snapshot(), before);
            }
            None => {
                assert_eq!(quote, Ok(Ok(())));
                assert_eq!(s.client.pool_balance(), before.3 - amount);
            }
        }
    };
    let (employee, merchant) = (&s.employee, &s.merchant);

    check(employee, merchant, 1_000, Some(Error::PeriodNotStarted));
    s.at(START);
    check(employee, &outsider, 1_000, Some(Error::MerchantNotEnrolled));
    check(&outsider, merchant, 1_000, Some(Error::NotEnrolled));
    check(employee, merchant, 0, Some(Error::InvalidAmount));
    check(employee, merchant, 11_001, Some(Error::OverDailyCap));
    check(employee, merchant, 11_000, None);
    check(employee, merchant, 1, Some(Error::OverDailyCap));
    s.at(START + DAY);
    check(employee, merchant, 11_000, None);
    s.at(START + 2 * DAY);
    check(employee, merchant, 8_001, Some(Error::OverMonthlyCap));

    // Enrollment rules keep the pool sufficient, so drain it directly to reach
    // the last rule, then restore it.
    s.token.transfer(&s.client.address, &outsider, &8_000);
    check(employee, merchant, 8_000, Some(Error::InsufficientPool));
    s.token.transfer(&outsider, &s.client.address, &8_000);
    check(employee, merchant, 7_000, None);

    s.at(END);
    check(employee, merchant, 1_000, Some(Error::PeriodEnded));
    s.client.close_period(&s.employer);
    check(employee, merchant, 1_000, Some(Error::ProgramClosed));
}

// AC-01.1, AC-02.3, AC-03.4, AC-05.5
#[test]
fn employer_functions_require_auth() {
    let s = Setup::new();
    // Naming the employer is not enough: without a signature the host aborts
    // the call, so no contract error number is returned.
    s.env.set_auths(&[]);
    let create = s.client.try_create_program(
        &s.employer,
        &s.token.address,
        &FUNDING,
        &MONTHLY,
        &DAILY,
        &START,
        &END,
    );
    assert_eq!(create, Err(Err(InvokeError::Abort)));
    assert_eq!(s.client.try_program_info(), Err(Ok(Error::ProgramNotFound)));
    assert_eq!(s.token.balance(&s.employer), EMPLOYER_BALANCE);

    // Must run right after a signed call: only the last call's auths are kept.
    let assert_signed_by_employer = || {
        let auths = s.env.auths();
        assert_eq!(auths.len(), 1);
        assert_eq!(auths[0].0, s.employer);
    };

    s.env.mock_all_auths();
    s.create(FUNDING, MONTHLY, DAILY);
    assert_signed_by_employer();

    let merchant = Address::generate(&s.env);
    let employee = Address::generate(&s.env);
    s.env.set_auths(&[]);
    assert_eq!(
        s.client.try_enroll_merchant(&s.employer, &merchant),
        Err(Err(InvokeError::Abort))
    );
    assert_eq!(
        s.client.try_enroll_employee(&s.employer, &employee),
        Err(Err(InvokeError::Abort))
    );
    assert!(!s.client.merchant_enrolled(&merchant));
    assert!(!s.client.employee_enrolled(&employee));
    let program = s.client.program_info();
    assert_eq!(program.merchant_count, 0);
    assert_eq!(program.employee_count, 0);

    // The same calls succeed once signed. This has to happen before `END`,
    // while enrollment is still open.
    s.env.mock_all_auths();
    s.client.enroll_merchant(&s.employer, &merchant);
    assert_signed_by_employer();
    s.client.enroll_employee(&s.employer, &employee);
    assert_signed_by_employer();

    // At `END` closing is allowed, so only the missing signature blocks it.
    s.at(END);
    s.env.set_auths(&[]);
    assert_eq!(
        s.client.try_close_period(&s.employer),
        Err(Err(InvokeError::Abort))
    );
    assert!(!s.client.program_info().closed);
    assert_eq!(s.client.pool_balance(), FUNDING);
    assert_eq!(s.token.balance(&s.employer), EMPLOYER_BALANCE - FUNDING);

    s.env.mock_all_auths();
    s.client.close_period(&s.employer);
    assert_signed_by_employer();
    assert!(s.client.program_info().closed);
}

// AC-02.1, AC-03.1, AC-05.2
#[test]
fn enroll_rejected_after_period_end_and_close() {
    let s = Setup::standard();
    let late_merchant = Address::generate(&s.env);
    let late_employee = Address::generate(&s.env);

    // Enrollment stays open until the last second of the period.
    s.at(END - 1);
    s.client.enroll_merchant(&s.employer, &late_merchant);
    s.client.enroll_employee(&s.employer, &late_employee);
    assert!(s.client.merchant_enrolled(&late_merchant));
    assert!(s.client.employee_enrolled(&late_employee));

    // `period_end` is exclusive. The funding is fully allocated by now, but the
    // period is checked first, so the error is not `InsufficientPool`.
    s.at(END);
    let before = s.client.program_info();
    let blocked_merchant = Address::generate(&s.env);
    let blocked_employee = Address::generate(&s.env);
    let assert_blocked = |expected: Error| {
        let merchant = s.client.try_enroll_merchant(&s.employer, &blocked_merchant);
        assert_eq!(contract_error(merchant), expected);
        let employee = s.client.try_enroll_employee(&s.employer, &blocked_employee);
        assert_eq!(contract_error(employee), expected);
        assert!(!s.client.merchant_enrolled(&blocked_merchant));
        assert!(!s.client.employee_enrolled(&blocked_employee));
    };
    assert_blocked(Error::PeriodEnded);
    assert_eq!(s.client.program_info(), before);

    // Once closed, the closed state is reported instead of the ended period.
    s.client.close_period(&s.employer);
    let closed = s.client.program_info();
    assert!(closed.closed);
    assert_blocked(Error::ProgramClosed);
    assert_eq!(s.client.program_info(), closed);
}
