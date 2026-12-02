//! FlipCall — parimutuel prediction pools on Solana, settled by Pyth.
//!
//! One account type covers both games:
//!   kind = ABOVE   "Will <coin> be above <strike> at <close_ts>?"  (YES = side A, NO = side B)
//!   kind = UPDOWN  "UP or DOWN vs the price at <bet_until>?"       (UP = side A, DOWN = side B)
//!
//! Money flow: players send SOL into the market PDA. Winners split the whole pot pro rata
//! after a fee. The program never takes a side, so there is no house balance to drain.
//! If one side is empty, the price is a tie, or nobody settles in time, everyone is refunded.
//!
//! Price source: any Pyth PriceUpdateV2 account (owned by the Pyth receiver program,
//! fully verified) whose feed id matches the market. Sponsored feeds (SOL, BTC on devnet)
//! work as-is; for other coins the settler posts a fresh update in the same transaction
//! (Pyth pull model). The program reads the account bytes directly, no extra crates.

use anchor_lang::prelude::*;
use anchor_lang::system_program;

declare_id!("9xFeAeYNPqrDf4mMjGpVyYRK1fetMPhF5Vyqtt8MmfLH");

pub const PYTH_RECEIVER: Pubkey = Pubkey::new_from_array([12, 183, 250, 187, 82, 247, 166, 72, 187, 91, 49, 125, 154, 1, 139, 144, 87, 203, 2, 71, 116, 250, 254, 1, 230, 196, 223, 152, 204, 56, 88, 129]); // rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
/// sha256("account:PriceUpdateV2")[..8]
pub const PRICE_UPDATE_DISC: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];

pub const KIND_ABOVE: u8 = 0;
pub const KIND_UPDOWN: u8 = 1;

pub const STATUS_OPEN: u8 = 0; // taking bets
pub const STATUS_LOCKED: u8 = 1; // UPDOWN: start price recorded
pub const STATUS_SETTLED: u8 = 2; // winner known (or refund)

pub const OUTCOME_NONE: u8 = 0;
pub const OUTCOME_A: u8 = 1;
pub const OUTCOME_B: u8 = 2;
pub const OUTCOME_REFUND: u8 = 3;

/// A price must be published within this many seconds after the target time to count.
pub const PRICE_WINDOW: i64 = 180;
/// After close_ts + this, anyone can void a market that was never settled.
pub const VOID_AFTER: i64 = 600;
pub const MAX_FEE_BPS: u16 = 500;
pub const MIN_BET: u64 = 10_000_000; // 0.01 SOL

#[program]
pub mod flipcall {
    use super::*;

    /// Open a new pool. Anyone can create one; the creator receives the fee.
    pub fn create_market(
        ctx: Context<CreateMarket>,
        id: u64,
        feed_id: [u8; 32],
        kind: u8,
        strike: i64,
        expo: i32,
        bet_until: i64,
        close_ts: i64,
        cap: u64,
        fee_bps: u16,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(kind == KIND_ABOVE || kind == KIND_UPDOWN, FcError::BadKind);
        require!(bet_until > now && close_ts > bet_until, FcError::BadTimes);
        require!(fee_bps <= MAX_FEE_BPS, FcError::FeeTooHigh);
        require!(cap >= MIN_BET, FcError::CapTooSmall);
        if kind == KIND_ABOVE {
            require!(strike > 0, FcError::BadStrike);
        }

        let m = &mut ctx.accounts.market;
        m.creator = ctx.accounts.creator.key();
        m.id = id;
        m.feed_id = feed_id;
        m.kind = kind;
        m.strike = if kind == KIND_ABOVE { strike } else { 0 };
        m.expo = expo;
        m.bet_until = bet_until;
        m.close_ts = close_ts;
        m.cap = cap;
        m.fee_bps = fee_bps;
        m.pool_a = 0;
        m.pool_b = 0;
        m.status = STATUS_OPEN;
        m.outcome = OUTCOME_NONE;
        m.settle_price = 0;
        m.fee_paid = false;
        m.bump = ctx.bumps.market;
        emit!(MarketCreated { market: m.key(), kind, strike: m.strike, close_ts });
        Ok(())
    }

    /// Back side A (YES / UP) or side B (NO / DOWN). Adding to your own side is allowed;
    /// switching sides is not.
    pub fn place_bet(ctx: Context<PlaceBet>, side: u8, amount: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_OPEN, FcError::NotOpen);
        require!(now < m.bet_until, FcError::BettingClosed);
        require!(side == OUTCOME_A || side == OUTCOME_B, FcError::BadSide);
        require!(amount >= MIN_BET, FcError::BetTooSmall);
        let total = m.pool_a.checked_add(m.pool_b).unwrap().checked_add(amount).ok_or(FcError::Overflow)?;
        require!(total <= m.cap, FcError::PotCapReached);

        let b = &mut ctx.accounts.bet;
        if b.amount == 0 {
            b.market = m.key();
            b.player = ctx.accounts.player.key();
            b.side = side;
            b.claimed = false;
            b.bump = ctx.bumps.bet;
        } else {
            require!(b.side == side, FcError::SideMismatch);
        }

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.player.to_account_info(),
                    to: m.to_account_info(),
                },
            ),
            amount,
        )?;

        b.amount = b.amount.checked_add(amount).ok_or(FcError::Overflow)?;
        if side == OUTCOME_A {
            m.pool_a += amount;
        } else {
            m.pool_b += amount;
        }
        emit!(BetPlaced { market: m.key(), player: b.player, side, amount });
        Ok(())
    }

    /// UPDOWN only: record the start price. Anyone can call it once betting closes.
    pub fn lock(ctx: Context<UsePrice>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        require!(m.kind == KIND_UPDOWN, FcError::BadKind);
        require!(m.status == STATUS_OPEN, FcError::NotOpen);
        require!(now >= m.bet_until, FcError::TooEarly);
        let (price, expo, publish_time) = read_pyth(&ctx.accounts.price_update, &m.feed_id)?;
        require!(
            publish_time >= m.bet_until && publish_time <= m.bet_until + PRICE_WINDOW,
            FcError::PriceOutsideWindow
        );
        m.strike = price;
        m.expo = expo;
        m.status = STATUS_LOCKED;
        emit!(MarketLocked { market: m.key(), price });
        Ok(())
    }

    /// Decide the winner from the Pyth price published at (or just after) close_ts.
    pub fn settle(ctx: Context<UsePrice>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        require!(m.status != STATUS_SETTLED, FcError::AlreadySettled);
        require!(now >= m.close_ts, FcError::TooEarly);
        let (price, expo, publish_time) = read_pyth(&ctx.accounts.price_update, &m.feed_id)?;
        require!(
            publish_time >= m.close_ts && publish_time <= m.close_ts + PRICE_WINDOW,
            FcError::PriceOutsideWindow
        );
        m.settle_price = price;

        m.outcome = if m.pool_a == 0 || m.pool_b == 0 {
            OUTCOME_REFUND
        } else if m.kind == KIND_UPDOWN && m.status != STATUS_LOCKED {
            OUTCOME_REFUND // start price was never recorded
        } else {
            require!(expo == m.expo, FcError::ExpoMismatch);
            if price > m.strike {
                OUTCOME_A
            } else if price < m.strike {
                OUTCOME_B
            } else if m.kind == KIND_ABOVE {
                OUTCOME_A // "above or equal" pays YES
            } else {
                OUTCOME_REFUND // UPDOWN tie
            }
        };
        m.status = STATUS_SETTLED;
        emit!(MarketSettled { market: m.key(), outcome: m.outcome, price });
        Ok(())
    }

    /// Safety valve: if nobody settled in time, anyone can turn the market into a full refund.
    pub fn void(ctx: Context<Void>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        require!(m.status != STATUS_SETTLED, FcError::AlreadySettled);
        require!(now > m.close_ts + VOID_AFTER, FcError::TooEarly);
        m.outcome = OUTCOME_REFUND;
        m.status = STATUS_SETTLED;
        emit!(MarketSettled { market: m.key(), outcome: OUTCOME_REFUND, price: 0 });
        Ok(())
    }

    /// Pay a winner (or refund everyone after a refund outcome). The bet account is closed.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let payout: u64 = {
            let m = &ctx.accounts.market;
            let b = &ctx.accounts.bet;
            require!(m.status == STATUS_SETTLED, FcError::NotSettled);
            require!(!b.claimed, FcError::AlreadyClaimed);
            if m.outcome == OUTCOME_REFUND {
                b.amount
            } else if b.side == m.outcome {
                let total = (m.pool_a as u128) + (m.pool_b as u128);
                let after_fee = total * (10_000 - m.fee_bps as u128) / 10_000;
                let win_pool = (if m.outcome == OUTCOME_A { m.pool_a } else { m.pool_b }) as u128;
                (after_fee * (b.amount as u128) / win_pool) as u64
            } else {
                0
            }
        };

        if payout > 0 {
            let from = ctx.accounts.market.to_account_info();
            let to = ctx.accounts.player.to_account_info();
            move_lamports(&from, &to, payout)?;
        }
        ctx.accounts.bet.claimed = true;
        emit!(Claimed {
            market: ctx.accounts.market.key(),
            player: ctx.accounts.player.key(),
            payout
        });
        Ok(())
    }

    /// Creator takes the fee once the market is settled with a winner.
    pub fn collect_fee(ctx: Context<CollectFee>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_SETTLED, FcError::NotSettled);
        require!(m.outcome == OUTCOME_A || m.outcome == OUTCOME_B, FcError::NoFee);
        require!(!m.fee_paid, FcError::AlreadyClaimed);
        let total = (m.pool_a as u128) + (m.pool_b as u128);
        let fee = (total * m.fee_bps as u128 / 10_000) as u64;
        m.fee_paid = true;
        if fee > 0 {
            let from = m.to_account_info();
            let to = ctx.accounts.creator.to_account_info();
            move_lamports(&from, &to, fee)?;
        }
        Ok(())
    }
}

/// Read (price, exponent, publish_time) from a Pyth PriceUpdateV2 account.
/// Layout: disc[8] | write_authority[32] | verification(1 = Full) | feed_id[32] | price i64 |
///         conf u64 | exponent i32 | publish_time i64 | ...
fn read_pyth(acc: &UncheckedAccount, feed_id: &[u8; 32]) -> Result<(i64, i32, i64)> {
    require_keys_eq!(*acc.owner, PYTH_RECEIVER, FcError::NotPyth);
    let d = acc.try_borrow_data()?;
    require!(d.len() >= 101, FcError::NotPyth);
    require!(d[0..8] == PRICE_UPDATE_DISC, FcError::NotPyth);
    require!(d[40] == 1, FcError::NotFullyVerified);
    require!(&d[41..73] == feed_id, FcError::WrongFeed);
    let price = i64::from_le_bytes(d[73..81].try_into().unwrap());
    let expo = i32::from_le_bytes(d[89..93].try_into().unwrap());
    let publish_time = i64::from_le_bytes(d[93..101].try_into().unwrap());
    Ok((price, expo, publish_time))
}

fn move_lamports(from: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<()> {
    let rent_floor = Rent::get()?.minimum_balance(from.data_len());
    let available = from.lamports().checked_sub(rent_floor).ok_or(FcError::Overflow)?;
    require!(amount <= available, FcError::Overflow);
    **from.try_borrow_mut_lamports()? -= amount;
    **to.try_borrow_mut_lamports()? += amount;
    Ok(())
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct CreateMarket<'info> {
    #[account(
        init,
        payer = creator,
        space = 8 + Market::SIZE,
        seeds = [b"market", creator.key().as_ref(), &id.to_le_bytes()],
        bump
    )]
    pub market: Account<'info, Market>,
    #[account(mut)]
    pub creator: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PlaceBet<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed,
        payer = player,
        space = 8 + Bet::SIZE,
        seeds = [b"bet", market.key().as_ref(), player.key().as_ref()],
        bump
    )]
    pub bet: Account<'info, Bet>,
    #[account(mut)]
    pub player: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UsePrice<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    /// CHECK: owner, discriminator, verification level and feed id are checked in read_pyth.
    pub price_update: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Void<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        close = player,
        seeds = [b"bet", market.key().as_ref(), player.key().as_ref()],
        bump = bet.bump,
        has_one = market,
        has_one = player
    )]
    pub bet: Account<'info, Bet>,
    #[account(mut)]
    pub player: Signer<'info>,
}

#[derive(Accounts)]
pub struct CollectFee<'info> {
    #[account(mut, has_one = creator)]
    pub market: Account<'info, Market>,
    #[account(mut)]
    pub creator: Signer<'info>,
}

#[account]
pub struct Market {
    pub creator: Pubkey,
    pub id: u64,
    pub feed_id: [u8; 32],
    pub kind: u8,
    pub strike: i64,
    pub expo: i32,
    pub bet_until: i64,
    pub close_ts: i64,
    pub cap: u64,
    pub fee_bps: u16,
    pub pool_a: u64,
    pub pool_b: u64,
    pub status: u8,
    pub outcome: u8,
    pub settle_price: i64,
    pub fee_paid: bool,
    pub bump: u8,
}
impl Market {
    pub const SIZE: usize = 32 + 8 + 32 + 1 + 8 + 4 + 8 + 8 + 8 + 2 + 8 + 8 + 1 + 1 + 8 + 1 + 1;
}

#[account]
pub struct Bet {
    pub market: Pubkey,
    pub player: Pubkey,
    pub side: u8,
    pub amount: u64,
    pub claimed: bool,
    pub bump: u8,
}
impl Bet {
    pub const SIZE: usize = 32 + 32 + 1 + 8 + 1 + 1;
}

#[event]
pub struct MarketCreated { pub market: Pubkey, pub kind: u8, pub strike: i64, pub close_ts: i64 }
#[event]
pub struct BetPlaced { pub market: Pubkey, pub player: Pubkey, pub side: u8, pub amount: u64 }
#[event]
pub struct MarketLocked { pub market: Pubkey, pub price: i64 }
#[event]
pub struct MarketSettled { pub market: Pubkey, pub outcome: u8, pub price: i64 }
#[event]
pub struct Claimed { pub market: Pubkey, pub player: Pubkey, pub payout: u64 }

#[error_code]
pub enum FcError {
    #[msg("Unknown market kind")] BadKind,
    #[msg("Times must be in the future and betting must close before the market closes")] BadTimes,
    #[msg("Fee is above the 5% limit")] FeeTooHigh,
    #[msg("Pot cap is below the minimum bet")] CapTooSmall,
    #[msg("Strike must be positive")] BadStrike,
    #[msg("Market is not taking bets")] NotOpen,
    #[msg("Betting has closed for this market")] BettingClosed,
    #[msg("Side must be 1 (YES/UP) or 2 (NO/DOWN)")] BadSide,
    #[msg("Minimum bet is 0.01 SOL")] BetTooSmall,
    #[msg("This bet would go over the pot cap")] PotCapReached,
    #[msg("You already backed the other side here")] SideMismatch,
    #[msg("Math overflow")] Overflow,
    #[msg("Too early")] TooEarly,
    #[msg("Pyth price was not published inside the settle window")] PriceOutsideWindow,
    #[msg("Market already settled")] AlreadySettled,
    #[msg("Market is not settled yet")] NotSettled,
    #[msg("Already claimed")] AlreadyClaimed,
    #[msg("Price exponent changed; cannot compare")] ExpoMismatch,
    #[msg("Account is not a Pyth price update")] NotPyth,
    #[msg("Pyth update is not fully verified")] NotFullyVerified,
    #[msg("Pyth update is for a different coin")] WrongFeed,
    #[msg("No fee on a refunded market")] NoFee,
}
