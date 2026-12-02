//! FlipCall (lite): parimutuel prediction pools on Solana, settled by Pyth.
//! Native program (no Anchor) so it costs far less to deploy. Same rules as program/src/lib.rs.
//!
//! kind 0 ABOVE : "Will <coin> be >= strike at close_ts?"  side 1 = YES, side 2 = NO
//! kind 1 UPDOWN: "UP or DOWN vs the price at bet_until?"  side 1 = UP,  side 2 = DOWN
//! Players send SOL into the market PDA; winners split the pot pro rata after the fee.
//! One side empty, an UPDOWN tie, or nobody settling in time => everyone is refunded.
//! Price comes from any fully verified Pyth PriceUpdateV2 account for the market's feed id.
//!
//! Instructions (first data byte):
//!  0 create  [creator s w, market w, system]   id u64, feed [32], kind u8, strike i64, expo i32,
//!                                               bet_until i64, close_ts i64, cap u64, fee_bps u16
//!  1 bet     [player s w, market w, bet w, system]  side u8, amount u64
//!  2 lock    [market w, pyth price update]
//!  3 settle  [market w, pyth price update]
//!  4 void    [market w]
//!  5 claim   [player s w, market w, bet w]
//!  6 fee     [creator s w, market w]
//! PDAs: market = ["m", creator, id_le], bet = ["b", market, player]

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::Sysvar,
};

entrypoint!(process);

/// rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ (Pyth receiver)
const PYTH_RECEIVER: Pubkey = Pubkey::new_from_array([
    12, 183, 250, 187, 82, 247, 166, 72, 187, 91, 49, 125, 154, 1, 139, 144, 87, 203, 2, 71, 116,
    250, 254, 1, 230, 196, 223, 152, 204, 56, 88, 129,
]);
/// sha256("account:PriceUpdateV2")[..8]
const PRICE_DISC: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];

const MARKET_TAG: u8 = 1;
const BET_TAG: u8 = 2;
const MARKET_LEN: usize = 140;
const BET_LEN: usize = 75;

const PRICE_WINDOW: i64 = 180;
const VOID_AFTER: i64 = 600;
const MAX_FEE_BPS: u16 = 500;
const MIN_BET: u64 = 10_000_000; // 0.01 SOL

const OPEN: u8 = 0;
const LOCKED: u8 = 1;
const SETTLED: u8 = 2;
const SIDE_A: u8 = 1;
const SIDE_B: u8 = 2;
const REFUND: u8 = 3;

// market layout
const M_CREATOR: usize = 1;
const M_ID: usize = 33;
const M_FEED: usize = 41;
const M_KIND: usize = 73;
const M_STRIKE: usize = 74;
const M_EXPO: usize = 82;
const M_BET_UNTIL: usize = 86;
const M_CLOSE: usize = 94;
const M_CAP: usize = 102;
const M_FEE: usize = 110;
const M_POOL_A: usize = 112;
const M_POOL_B: usize = 120;
const M_STATUS: usize = 128;
const M_OUTCOME: usize = 129;
const M_SETTLE_PX: usize = 130;
const M_FEE_PAID: usize = 138;
const M_BUMP: usize = 139;
// bet layout
const B_MARKET: usize = 1;
const B_PLAYER: usize = 33;
const B_SIDE: usize = 65;
const B_AMOUNT: usize = 66;
const B_BUMP: usize = 74;

// error codes (shown as custom program error 0x..)
const E_BAD_INPUT: u32 = 1;
const E_BAD_ACCOUNT: u32 = 2;
const E_NOT_SIGNER: u32 = 3;
const E_TIMES: u32 = 4;
const E_NOT_OPEN: u32 = 5;
const E_CLOSED: u32 = 6;
const E_CAP: u32 = 7;
const E_SIDE: u32 = 8;
const E_TOO_EARLY: u32 = 9;
const E_PRICE_WINDOW: u32 = 10;
const E_SETTLED: u32 = 11;
const E_NOT_SETTLED: u32 = 12;
const E_NOT_PYTH: u32 = 13;
const E_WRONG_FEED: u32 = 14;
const E_EXPO: u32 = 15;
const E_FUNDS: u32 = 16;
const E_NO_FEE: u32 = 17;

fn e(code: u32) -> ProgramError {
    ProgramError::Custom(code)
}
fn req(ok: bool, code: u32) -> ProgramResult {
    if ok { Ok(()) } else { Err(e(code)) }
}
fn u64_at(d: &[u8], o: usize) -> u64 { u64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }
fn i64_at(d: &[u8], o: usize) -> i64 { i64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }
fn i32_at(d: &[u8], o: usize) -> i32 { i32::from_le_bytes(d[o..o + 4].try_into().unwrap()) }
fn u16_at(d: &[u8], o: usize) -> u16 { u16::from_le_bytes(d[o..o + 2].try_into().unwrap()) }
fn put(d: &mut [u8], o: usize, b: &[u8]) { d[o..o + b.len()].copy_from_slice(b); }
fn now() -> Result<i64, ProgramError> { Ok(Clock::get()?.unix_timestamp) }

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&tag, args) = data.split_first().ok_or(e(E_BAD_INPUT))?;
    match tag {
        0 => create(program_id, accounts, args),
        1 => bet(program_id, accounts, args),
        2 => lock(program_id, accounts),
        3 => settle(program_id, accounts),
        4 => void(program_id, accounts),
        5 => claim(program_id, accounts),
        6 => collect_fee(program_id, accounts),
        _ => Err(e(E_BAD_INPUT)),
    }
}

/// Create (or finish creating, if someone pre-funded the address) a program-owned PDA.
fn create_pda<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    space: usize,
    seeds: &[&[u8]],
) -> ProgramResult {
    let need = Rent::get()?.minimum_balance(space);
    if target.lamports() == 0 {
        invoke_signed(
            &system_instruction::create_account(payer.key, target.key, need, space as u64, program_id),
            &[payer.clone(), target.clone(), system.clone()],
            &[seeds],
        )
    } else {
        let top = need.saturating_sub(target.lamports());
        if top > 0 {
            invoke(
                &system_instruction::transfer(payer.key, target.key, top),
                &[payer.clone(), target.clone(), system.clone()],
            )?;
        }
        invoke_signed(&system_instruction::allocate(target.key, space as u64), &[target.clone(), system.clone()], &[seeds])?;
        invoke_signed(&system_instruction::assign(target.key, program_id), &[target.clone(), system.clone()], &[seeds])
    }
}

fn market_ok(program_id: &Pubkey, m: &AccountInfo) -> ProgramResult {
    req(m.owner == program_id && m.is_writable, E_BAD_ACCOUNT)?;
    let d = m.try_borrow_data()?;
    req(d.len() == MARKET_LEN && d[0] == MARKET_TAG, E_BAD_ACCOUNT)
}

/// (price, expo, publish_time) from a Pyth PriceUpdateV2 account.
/// disc[8] | write_authority[32] | verification(1 = Full) | feed_id[32] | price i64 | conf u64 | expo i32 | publish_time i64
fn read_pyth(acc: &AccountInfo, feed: &[u8]) -> Result<(i64, i32, i64), ProgramError> {
    req(*acc.owner == PYTH_RECEIVER, E_NOT_PYTH)?;
    let d = acc.try_borrow_data()?;
    req(d.len() >= 101 && d[0..8] == PRICE_DISC && d[40] == 1, E_NOT_PYTH)?;
    req(&d[41..73] == feed, E_WRONG_FEED)?;
    Ok((i64_at(&d, 73), i32_at(&d, 89), i64_at(&d, 93)))
}

/// Pay out of a program-owned account without dipping below its rent floor.
fn pay(from: &AccountInfo, to: &AccountInfo, amount: u64) -> ProgramResult {
    let floor = Rent::get()?.minimum_balance(from.data_len());
    req(from.lamports().saturating_sub(floor) >= amount, E_FUNDS)?;
    **from.try_borrow_mut_lamports()? -= amount;
    **to.try_borrow_mut_lamports()? += amount;
    Ok(())
}

fn create(program_id: &Pubkey, accounts: &[AccountInfo], a: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let market = next_account_info(it)?;
    let system = next_account_info(it)?;
    req(creator.is_signer, E_NOT_SIGNER)?;
    req(a.len() == 79, E_BAD_INPUT)?;
    let id = &a[0..8];
    let feed = &a[8..40];
    let kind = a[40];
    let strike = i64_at(a, 41);
    let expo = i32_at(a, 49);
    let bet_until = i64_at(a, 53);
    let close_ts = i64_at(a, 61);
    let cap = u64_at(a, 69);
    let fee = u16_at(a, 77);
    let t = now()?;
    req(kind <= 1 && fee <= MAX_FEE_BPS && cap >= MIN_BET && (kind == 1 || strike > 0), E_BAD_INPUT)?;
    req(bet_until > t && close_ts > bet_until, E_TIMES)?;

    let (pda, bump) = Pubkey::find_program_address(&[b"m", creator.key.as_ref(), id], program_id);
    req(pda == *market.key, E_BAD_ACCOUNT)?;
    create_pda(program_id, creator, market, system, MARKET_LEN, &[b"m", creator.key.as_ref(), id, &[bump]])?;

    let mut d = market.try_borrow_mut_data()?;
    d[0] = MARKET_TAG;
    put(&mut d, M_CREATOR, creator.key.as_ref());
    put(&mut d, M_ID, id);
    put(&mut d, M_FEED, feed);
    d[M_KIND] = kind;
    put(&mut d, M_STRIKE, &(if kind == 0 { strike } else { 0 }).to_le_bytes());
    put(&mut d, M_EXPO, &expo.to_le_bytes());
    put(&mut d, M_BET_UNTIL, &bet_until.to_le_bytes());
    put(&mut d, M_CLOSE, &close_ts.to_le_bytes());
    put(&mut d, M_CAP, &cap.to_le_bytes());
    put(&mut d, M_FEE, &fee.to_le_bytes());
    d[M_STATUS] = OPEN;
    d[M_BUMP] = bump;
    Ok(())
}

fn bet(program_id: &Pubkey, accounts: &[AccountInfo], a: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let player = next_account_info(it)?;
    let market = next_account_info(it)?;
    let bet = next_account_info(it)?;
    let system = next_account_info(it)?;
    req(player.is_signer, E_NOT_SIGNER)?;
    req(a.len() == 9, E_BAD_INPUT)?;
    let side = a[0];
    let amount = u64_at(a, 1);
    req(side == SIDE_A || side == SIDE_B, E_SIDE)?;
    req(amount >= MIN_BET, E_BAD_INPUT)?;
    market_ok(program_id, market)?;
    {
        let d = market.try_borrow_data()?;
        req(d[M_STATUS] == OPEN, E_NOT_OPEN)?;
        req(now()? < i64_at(&d, M_BET_UNTIL), E_CLOSED)?;
        let total = u64_at(&d, M_POOL_A)
            .checked_add(u64_at(&d, M_POOL_B))
            .and_then(|x| x.checked_add(amount))
            .ok_or(e(E_CAP))?;
        req(total <= u64_at(&d, M_CAP), E_CAP)?;
    }

    let (pda, bump) = Pubkey::find_program_address(&[b"b", market.key.as_ref(), player.key.as_ref()], program_id);
    req(pda == *bet.key && bet.is_writable, E_BAD_ACCOUNT)?;
    if bet.owner != program_id {
        create_pda(program_id, player, bet, system, BET_LEN, &[b"b", market.key.as_ref(), player.key.as_ref(), &[bump]])?;
        let mut b = bet.try_borrow_mut_data()?;
        b[0] = BET_TAG;
        put(&mut b, B_MARKET, market.key.as_ref());
        put(&mut b, B_PLAYER, player.key.as_ref());
        b[B_SIDE] = side;
        b[B_BUMP] = bump;
    } else {
        let b = bet.try_borrow_data()?;
        req(b.len() == BET_LEN && b[0] == BET_TAG, E_BAD_ACCOUNT)?;
        req(b[B_SIDE] == side, E_SIDE)?;
    }

    invoke(
        &system_instruction::transfer(player.key, market.key, amount),
        &[player.clone(), market.clone(), system.clone()],
    )?;

    {
        let mut b = bet.try_borrow_mut_data()?;
        let v = u64_at(&b, B_AMOUNT) + amount;
        put(&mut b, B_AMOUNT, &v.to_le_bytes());
    }
    let mut d = market.try_borrow_mut_data()?;
    let o = if side == SIDE_A { M_POOL_A } else { M_POOL_B };
    let v = u64_at(&d, o) + amount;
    put(&mut d, o, &v.to_le_bytes());
    Ok(())
}

fn lock(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let market = next_account_info(it)?;
    let price = next_account_info(it)?;
    market_ok(program_id, market)?;
    let mut d = market.try_borrow_mut_data()?;
    req(d[M_KIND] == 1 && d[M_STATUS] == OPEN, E_NOT_OPEN)?;
    let bet_until = i64_at(&d, M_BET_UNTIL);
    req(now()? >= bet_until, E_TOO_EARLY)?;
    let (px, expo, pt) = read_pyth(price, &d[M_FEED..M_FEED + 32])?;
    req(pt >= bet_until && pt <= bet_until + PRICE_WINDOW, E_PRICE_WINDOW)?;
    put(&mut d, M_STRIKE, &px.to_le_bytes());
    put(&mut d, M_EXPO, &expo.to_le_bytes());
    d[M_STATUS] = LOCKED;
    Ok(())
}

fn settle(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let market = next_account_info(it)?;
    let price = next_account_info(it)?;
    market_ok(program_id, market)?;
    let mut d = market.try_borrow_mut_data()?;
    req(d[M_STATUS] != SETTLED, E_SETTLED)?;
    let close_ts = i64_at(&d, M_CLOSE);
    req(now()? >= close_ts, E_TOO_EARLY)?;
    let (px, expo, pt) = read_pyth(price, &d[M_FEED..M_FEED + 32])?;
    req(pt >= close_ts && pt <= close_ts + PRICE_WINDOW, E_PRICE_WINDOW)?;
    let kind = d[M_KIND];
    let outcome = if u64_at(&d, M_POOL_A) == 0 || u64_at(&d, M_POOL_B) == 0 {
        REFUND
    } else if kind == 1 && d[M_STATUS] != LOCKED {
        REFUND
    } else {
        req(expo == i32_at(&d, M_EXPO), E_EXPO)?;
        let strike = i64_at(&d, M_STRIKE);
        if px > strike {
            SIDE_A
        } else if px < strike {
            SIDE_B
        } else if kind == 0 {
            SIDE_A // "above or equal" pays YES
        } else {
            REFUND // UPDOWN tie
        }
    };
    put(&mut d, M_SETTLE_PX, &px.to_le_bytes());
    d[M_OUTCOME] = outcome;
    d[M_STATUS] = SETTLED;
    Ok(())
}

fn void(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let market = next_account_info(&mut accounts.iter())?;
    market_ok(program_id, market)?;
    let mut d = market.try_borrow_mut_data()?;
    req(d[M_STATUS] != SETTLED, E_SETTLED)?;
    req(now()? > i64_at(&d, M_CLOSE) + VOID_AFTER, E_TOO_EARLY)?;
    d[M_OUTCOME] = REFUND;
    d[M_STATUS] = SETTLED;
    Ok(())
}

fn claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let player = next_account_info(it)?;
    let market = next_account_info(it)?;
    let bet = next_account_info(it)?;
    req(player.is_signer && player.is_writable, E_NOT_SIGNER)?;
    market_ok(program_id, market)?;
    req(bet.owner == program_id && bet.is_writable, E_BAD_ACCOUNT)?;

    let payout: u64 = {
        let d = market.try_borrow_data()?;
        let b = bet.try_borrow_data()?;
        req(b.len() == BET_LEN && b[0] == BET_TAG, E_BAD_ACCOUNT)?;
        req(&b[B_MARKET..B_MARKET + 32] == market.key.as_ref(), E_BAD_ACCOUNT)?;
        req(&b[B_PLAYER..B_PLAYER + 32] == player.key.as_ref(), E_BAD_ACCOUNT)?;
        req(d[M_STATUS] == SETTLED, E_NOT_SETTLED)?;
        let amount = u64_at(&b, B_AMOUNT);
        let outcome = d[M_OUTCOME];
        if outcome == REFUND {
            amount
        } else if b[B_SIDE] == outcome {
            let pa = u64_at(&d, M_POOL_A) as u128;
            let pb = u64_at(&d, M_POOL_B) as u128;
            let fee = u16_at(&d, M_FEE) as u128;
            let win = if outcome == SIDE_A { pa } else { pb };
            ((pa + pb) * (10_000 - fee) / 10_000 * amount as u128 / win) as u64
        } else {
            0
        }
    };
    if payout > 0 {
        pay(market, player, payout)?;
    }
    // Close the bet account: rent goes back to the player, data wiped so it can never be reused.
    let rent_back = bet.lamports();
    **bet.try_borrow_mut_lamports()? = 0;
    **player.try_borrow_mut_lamports()? += rent_back;
    bet.try_borrow_mut_data()?.fill(0);
    Ok(())
}

fn collect_fee(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let market = next_account_info(it)?;
    req(creator.is_signer && creator.is_writable, E_NOT_SIGNER)?;
    market_ok(program_id, market)?;
    let fee = {
        let mut d = market.try_borrow_mut_data()?;
        req(&d[M_CREATOR..M_CREATOR + 32] == creator.key.as_ref(), E_BAD_ACCOUNT)?;
        req(d[M_STATUS] == SETTLED, E_NOT_SETTLED)?;
        req((d[M_OUTCOME] == SIDE_A || d[M_OUTCOME] == SIDE_B) && d[M_FEE_PAID] == 0, E_NO_FEE)?;
        d[M_FEE_PAID] = 1;
        let total = u64_at(&d, M_POOL_A) as u128 + u64_at(&d, M_POOL_B) as u128;
        (total * u16_at(&d, M_FEE) as u128 / 10_000) as u64
    };
    if fee > 0 {
        pay(market, creator, fee)?;
    }
    Ok(())
}
