#![no_std]
//! MealPass: an employer-funded meal allowance pool.
//!
//! One contract instance holds one program. Tokens leave the contract only
//! towards an enrolled merchant (`pay`) or back to the employer
//! (`close_period`).

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, Env,
};

#[cfg(test)]
mod test;

/// Korea Standard Time is UTC+9 all year round.
const KST_OFFSET_SECONDS: u64 = 32_400;
const SECONDS_PER_DAY: u64 = 86_400;
/// A period must end within 62 days of creation.
const MAX_PERIOD_SECONDS: u64 = 62 * SECONDS_PER_DAY;

/// 30 days and 90 days at 17,280 ledgers per day.
const THRESHOLD: u32 = 518_400;
const EXTEND_TO: u32 = 1_555_200;

/// Account strkey whose 32-byte public key is all zeros.
const ZERO_ADDRESS: &str = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/// Storage keys. `Program` is an instance entry, the others are persistent.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Program,
    Merchant(Address),
    Employee(Address),
}

/// Program configuration and running totals.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Program {
    /// Funder and the only possible refund recipient.
    pub employer: Address,
    pub token: Address,
    /// Limit per employee for the whole period.
    pub monthly_allowance: i128,
    /// Limit per employee for one KST day.
    pub daily_cap: i128,
    /// Unix seconds, inclusive.
    pub period_start: u64,
    /// Unix seconds, exclusive.
    pub period_end: u64,
    pub funded: i128,
    pub spent: i128,
    pub refunded: i128,
    pub merchant_count: u32,
    pub employee_count: u32,
    pub closed: bool,
}

/// Stored usage of one employee. The key's existence means "enrolled".
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EmployeeState {
    /// Total spent on `last_spent_day`.
    pub today_spent: i128,
    pub period_spent: i128,
    /// Day index of the latest payment, 0 before the first one.
    pub last_spent_day: u32,
}

/// Stored total of one merchant. The key's existence means "enrolled".
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantEntry {
    pub received: i128,
}

/// Employee usage as of the current ledger time. Never stored.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EmployeeView {
    pub today_spent: i128,
    pub period_spent: i128,
    pub today_remaining: i128,
    pub period_remaining: i128,
    pub day_index: u32,
}

/// Contract errors. The numbers are part of the public interface.
#[contracterror]
#[repr(u32)]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Error {
    AlreadyInitialized = 1,
    ProgramNotFound = 2,
    Unauthorized = 3,
    InvalidConfig = 4,
    InvalidAmount = 5,
    InvalidAddress = 6,
    ProgramClosed = 7,
    PeriodNotStarted = 8,
    PeriodEnded = 9,
    MerchantNotEnrolled = 10,
    NotEnrolled = 11,
    AlreadyEnrolled = 12,
    OverDailyCap = 13,
    OverMonthlyCap = 14,
    InsufficientPool = 15,
    NotPeriodEnded = 16,
    AlreadyClosed = 17,
}

#[contractevent(topics = ["program_created"], data_format = "vec")]
pub struct ProgramCreated {
    #[topic]
    pub employer: Address,
    pub token: Address,
    pub funding: i128,
    pub monthly_allowance: i128,
    pub daily_cap: i128,
    pub period_start: u64,
    pub period_end: u64,
}

#[contractevent(topics = ["merchant_enrolled"], data_format = "single-value")]
pub struct MerchantEnrolled {
    #[topic]
    pub merchant: Address,
    pub merchant_count: u32,
}

#[contractevent(topics = ["employee_enrolled"], data_format = "single-value")]
pub struct EmployeeEnrolled {
    #[topic]
    pub employee: Address,
    pub employee_count: u32,
}

/// Totals are the values after the payment has been applied.
#[contractevent(topics = ["paid"], data_format = "vec")]
pub struct Paid {
    #[topic]
    pub employee: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub day_index: u32,
    pub today_spent: i128,
    pub period_spent: i128,
}

#[contractevent(topics = ["period_closed"], data_format = "vec")]
pub struct PeriodClosed {
    #[topic]
    pub employer: Address,
    pub refunded: i128,
    pub spent: i128,
}

/// Entries loaded while validating a payment, reused to apply it.
struct PaymentContext {
    employee_state: EmployeeState,
    merchant_entry: MerchantEntry,
    used_today: i128,
    today: u32,
}

#[contract]
pub struct MealPass;

#[contractimpl]
impl MealPass {
    /// Creates the program and moves `funding` from the employer to the contract.
    ///
    /// Signer: `employer`.
    /// Errors: `AlreadyInitialized`, `InvalidAmount`, `InvalidConfig`,
    /// `InvalidAddress`.
    #[allow(clippy::too_many_arguments)]
    pub fn create_program(
        env: Env,
        employer: Address,
        token: Address,
        funding: i128,
        monthly_allowance: i128,
        daily_cap: i128,
        period_start: u64,
        period_end: u64,
    ) -> Result<(), Error> {
        employer.require_auth();

        if env.storage().instance().has(&DataKey::Program) {
            return Err(Error::AlreadyInitialized);
        }
        if funding <= 0 || monthly_allowance <= 0 || daily_cap <= 0 {
            return Err(Error::InvalidAmount);
        }
        if daily_cap > monthly_allowance || monthly_allowance > funding {
            return Err(Error::InvalidConfig);
        }
        let now = env.ledger().timestamp();
        if period_start >= period_end || now >= period_end {
            return Err(Error::InvalidConfig);
        }
        let until_end = period_end.checked_sub(now).ok_or(Error::InvalidConfig)?;
        if until_end > MAX_PERIOD_SECONDS {
            return Err(Error::InvalidConfig);
        }
        let contract = env.current_contract_address();
        if employer == zero_address(&env) || employer == contract {
            return Err(Error::InvalidAddress);
        }

        TokenClient::new(&env, &token).transfer(&employer, &contract, &funding);

        let program = Program {
            employer: employer.clone(),
            token: token.clone(),
            monthly_allowance,
            daily_cap,
            period_start,
            period_end,
            funded: funding,
            spent: 0,
            refunded: 0,
            merchant_count: 0,
            employee_count: 0,
            closed: false,
        };
        save_program(&env, &program);

        ProgramCreated {
            employer,
            token,
            funding,
            monthly_allowance,
            daily_cap,
            period_start,
            period_end,
        }
        .publish(&env);
        Ok(())
    }

    /// Enrolls a merchant that may receive payments.
    ///
    /// Signer: `employer`.
    /// Errors: `ProgramNotFound`, `Unauthorized`, `ProgramClosed`,
    /// `PeriodEnded`, `InvalidAddress`, `AlreadyEnrolled`.
    pub fn enroll_merchant(env: Env, employer: Address, merchant: Address) -> Result<(), Error> {
        employer.require_auth();
        let mut program = load_program_for_enrollment(&env, &employer)?;

        require_enrollable_address(&env, &program, &merchant)?;
        let storage = env.storage().persistent();
        if storage.has(&DataKey::Employee(merchant.clone())) {
            return Err(Error::InvalidAddress);
        }
        let key = DataKey::Merchant(merchant.clone());
        if storage.has(&key) {
            return Err(Error::AlreadyEnrolled);
        }

        program.merchant_count = program
            .merchant_count
            .checked_add(1)
            .ok_or(Error::InvalidConfig)?;
        save_merchant(&env, &key, &MerchantEntry { received: 0 });
        save_program(&env, &program);

        MerchantEnrolled {
            merchant,
            merchant_count: program.merchant_count,
        }
        .publish(&env);
        Ok(())
    }

    /// Enrolls an employee if the funding covers one more full allowance.
    ///
    /// Signer: `employer`.
    /// Errors: `ProgramNotFound`, `Unauthorized`, `ProgramClosed`,
    /// `PeriodEnded`, `InvalidAddress`, `AlreadyEnrolled`, `InsufficientPool`.
    pub fn enroll_employee(env: Env, employer: Address, employee: Address) -> Result<(), Error> {
        employer.require_auth();
        let mut program = load_program_for_enrollment(&env, &employer)?;

        require_enrollable_address(&env, &program, &employee)?;
        let storage = env.storage().persistent();
        if storage.has(&DataKey::Merchant(employee.clone())) {
            return Err(Error::InvalidAddress);
        }
        let key = DataKey::Employee(employee.clone());
        if storage.has(&key) {
            return Err(Error::AlreadyEnrolled);
        }

        let employee_count = program
            .employee_count
            .checked_add(1)
            .ok_or(Error::InsufficientPool)?;
        // A product that overflows is larger than any possible funding.
        let required = i128::from(employee_count)
            .checked_mul(program.monthly_allowance)
            .ok_or(Error::InsufficientPool)?;
        if program.funded < required {
            return Err(Error::InsufficientPool);
        }

        program.employee_count = employee_count;
        let state = EmployeeState {
            today_spent: 0,
            period_spent: 0,
            last_spent_day: 0,
        };
        save_employee(&env, &key, &state);
        save_program(&env, &program);

        EmployeeEnrolled {
            employee,
            employee_count,
        }
        .publish(&env);
        Ok(())
    }

    /// Pays `amount` from the pool directly to an enrolled merchant.
    ///
    /// Signer: `employee`.
    /// Errors, in order: `ProgramNotFound`, `ProgramClosed`,
    /// `PeriodNotStarted`, `PeriodEnded`, `MerchantNotEnrolled`, `NotEnrolled`,
    /// `InvalidAmount`, `OverDailyCap`, `OverMonthlyCap`, `InsufficientPool`.
    pub fn pay(env: Env, employee: Address, merchant: Address, amount: i128) -> Result<(), Error> {
        employee.require_auth();
        let mut program = load_program(&env)?;
        let now = env.ledger().timestamp();
        let PaymentContext {
            mut employee_state,
            mut merchant_entry,
            used_today,
            today,
        } = validate_pay(&env, &program, &employee, &merchant, amount, now)?;

        TokenClient::new(&env, &program.token).transfer(
            &env.current_contract_address(),
            &merchant,
            &amount,
        );

        employee_state.today_spent = add_amount(used_today, amount)?;
        employee_state.period_spent = add_amount(employee_state.period_spent, amount)?;
        employee_state.last_spent_day = today;
        merchant_entry.received = add_amount(merchant_entry.received, amount)?;
        program.spent = add_amount(program.spent, amount)?;

        save_employee(&env, &DataKey::Employee(employee.clone()), &employee_state);
        save_merchant(&env, &DataKey::Merchant(merchant.clone()), &merchant_entry);
        save_program(&env, &program);

        Paid {
            employee,
            merchant,
            amount,
            day_index: today,
            today_spent: employee_state.today_spent,
            period_spent: employee_state.period_spent,
        }
        .publish(&env);
        Ok(())
    }

    /// Closes the program after `period_end` and refunds the whole remaining
    /// balance to the employer. An empty pool closes with a refund of 0.
    ///
    /// Signer: `employer`.
    /// Errors: `ProgramNotFound`, `Unauthorized`, `AlreadyClosed`,
    /// `NotPeriodEnded`.
    pub fn close_period(env: Env, employer: Address) -> Result<(), Error> {
        employer.require_auth();
        let mut program = load_program(&env)?;
        if program.employer != employer {
            return Err(Error::Unauthorized);
        }
        if program.closed {
            return Err(Error::AlreadyClosed);
        }
        if env.ledger().timestamp() < program.period_end {
            return Err(Error::NotPeriodEnded);
        }

        let balance = contract_balance(&env, &program);
        if balance > 0 {
            TokenClient::new(&env, &program.token).transfer(
                &env.current_contract_address(),
                &employer,
                &balance,
            );
        }

        program.refunded = balance;
        program.closed = true;
        save_program(&env, &program);

        PeriodClosed {
            employer,
            refunded: balance,
            spent: program.spent,
        }
        .publish(&env);
        Ok(())
    }

    /// Returns the stored program.
    ///
    /// Signer: none.
    /// Errors: `ProgramNotFound`.
    pub fn program_info(env: Env) -> Result<Program, Error> {
        load_program(&env)
    }

    /// Returns an employee's usage and remaining limits at the current ledger
    /// time. `today_spent` is 0 if the latest payment was on another KST day.
    ///
    /// Signer: none.
    /// Errors: `ProgramNotFound`, `NotEnrolled`.
    pub fn employee_state(env: Env, employee: Address) -> Result<EmployeeView, Error> {
        let program = load_program(&env)?;
        let state = load_employee(&env, &employee)?;
        let today = day_index(env.ledger().timestamp());

        let today_spent = spent_on(&state, today);
        let period_remaining = remaining(
            program.monthly_allowance,
            state.period_spent,
            Error::OverMonthlyCap,
        )?;
        let daily_remaining = remaining(program.daily_cap, today_spent, Error::OverDailyCap)?;
        Ok(EmployeeView {
            today_spent,
            period_spent: state.period_spent,
            today_remaining: daily_remaining.min(period_remaining),
            period_remaining,
            day_index: today,
        })
    }

    /// Returns whether `merchant` is enrolled as a merchant.
    ///
    /// Signer: none.
    /// Errors: none.
    pub fn merchant_enrolled(env: Env, merchant: Address) -> bool {
        env.storage().persistent().has(&DataKey::Merchant(merchant))
    }

    /// Returns whether `employee` is enrolled as an employee.
    ///
    /// Signer: none.
    /// Errors: none.
    pub fn employee_enrolled(env: Env, employee: Address) -> bool {
        env.storage().persistent().has(&DataKey::Employee(employee))
    }

    /// Returns the contract's current token balance.
    ///
    /// Signer: none.
    /// Errors: `ProgramNotFound`.
    pub fn pool_balance(env: Env) -> Result<i128, Error> {
        let program = load_program(&env)?;
        Ok(contract_balance(&env, &program))
    }

    /// Runs the same validation as `pay` without signing, transferring or
    /// changing state.
    ///
    /// Signer: none.
    /// Errors: the same as `pay`, in the same order.
    pub fn quote_pay(
        env: Env,
        employee: Address,
        merchant: Address,
        amount: i128,
    ) -> Result<(), Error> {
        let program = load_program(&env)?;
        let now = env.ledger().timestamp();
        validate_pay(&env, &program, &employee, &merchant, amount, now)?;
        Ok(())
    }
}

/// Payment rules shared by `pay` and `quote_pay`. The first failing rule wins.
fn validate_pay(
    env: &Env,
    program: &Program,
    employee: &Address,
    merchant: &Address,
    amount: i128,
    now: u64,
) -> Result<PaymentContext, Error> {
    if program.closed {
        return Err(Error::ProgramClosed);
    }
    if now < program.period_start {
        return Err(Error::PeriodNotStarted);
    }
    if now >= program.period_end {
        return Err(Error::PeriodEnded);
    }
    let merchant_entry: MerchantEntry = env
        .storage()
        .persistent()
        .get(&DataKey::Merchant(merchant.clone()))
        .ok_or(Error::MerchantNotEnrolled)?;
    let employee_state = load_employee(env, employee)?;
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }

    let today = day_index(now);
    let used_today = spent_on(&employee_state, today);
    if amount > remaining(program.daily_cap, used_today, Error::OverDailyCap)? {
        return Err(Error::OverDailyCap);
    }
    let period_remaining = remaining(
        program.monthly_allowance,
        employee_state.period_spent,
        Error::OverMonthlyCap,
    )?;
    if amount > period_remaining {
        return Err(Error::OverMonthlyCap);
    }
    if amount > contract_balance(env, program) {
        return Err(Error::InsufficientPool);
    }

    Ok(PaymentContext {
        employee_state,
        merchant_entry,
        used_today,
        today,
    })
}

/// KST calendar day number of a unix timestamp in seconds.
fn day_index(ts: u64) -> u32 {
    ((ts + KST_OFFSET_SECONDS) / SECONDS_PER_DAY) as u32
}

/// Amount already spent on `today`; an older stored day counts as 0.
fn spent_on(state: &EmployeeState, today: u32) -> i128 {
    if state.last_spent_day == today {
        state.today_spent
    } else {
        0
    }
}

fn remaining(limit: i128, used: i128, error: Error) -> Result<i128, Error> {
    limit.checked_sub(used).ok_or(error)
}

fn add_amount(total: i128, amount: i128) -> Result<i128, Error> {
    total.checked_add(amount).ok_or(Error::InvalidAmount)
}

fn zero_address(env: &Env) -> Address {
    Address::from_str(env, ZERO_ADDRESS)
}

fn contract_balance(env: &Env, program: &Program) -> i128 {
    TokenClient::new(env, &program.token).balance(&env.current_contract_address())
}

fn load_program(env: &Env) -> Result<Program, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Program)
        .ok_or(Error::ProgramNotFound)
}

/// Loads the program and checks that `employer` may still enroll addresses.
fn load_program_for_enrollment(env: &Env, employer: &Address) -> Result<Program, Error> {
    let program = load_program(env)?;
    if program.employer != *employer {
        return Err(Error::Unauthorized);
    }
    if program.closed {
        return Err(Error::ProgramClosed);
    }
    if env.ledger().timestamp() >= program.period_end {
        return Err(Error::PeriodEnded);
    }
    Ok(program)
}

/// Rejects the zero address, the contract itself and the employer.
fn require_enrollable_address(
    env: &Env,
    program: &Program,
    address: &Address,
) -> Result<(), Error> {
    if *address == zero_address(env)
        || *address == env.current_contract_address()
        || *address == program.employer
    {
        return Err(Error::InvalidAddress);
    }
    Ok(())
}

fn load_employee(env: &Env, employee: &Address) -> Result<EmployeeState, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Employee(employee.clone()))
        .ok_or(Error::NotEnrolled)
}

fn save_program(env: &Env, program: &Program) {
    let storage = env.storage().instance();
    storage.set(&DataKey::Program, program);
    storage.extend_ttl(THRESHOLD, EXTEND_TO);
}

fn save_merchant(env: &Env, key: &DataKey, entry: &MerchantEntry) {
    let storage = env.storage().persistent();
    storage.set(key, entry);
    storage.extend_ttl(key, THRESHOLD, EXTEND_TO);
}

fn save_employee(env: &Env, key: &DataKey, state: &EmployeeState) {
    let storage = env.storage().persistent();
    storage.set(key, state);
    storage.extend_ttl(key, THRESHOLD, EXTEND_TO);
}
