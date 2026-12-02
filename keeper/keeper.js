// FlipCall devnet keeper: opens markets on a clock, locks start prices and settles from Pyth.
// Anyone can run lock/settle/void (the program allows it); this script just does it on time.
//
// Usage (PowerShell):  node keeper\keeper.js            -> runs forever
//                      node keeper\keeper.js --once     -> one pass, then exit
//                      node keeper\keeper.js --address  -> print/create the keeper wallet address only
// Config: keeper\config.json  { "programId": "...", "rpc": "https://api.devnet.solana.com" }
// Wallet: keeper\keeper-devnet.json (created on first run, DEVNET ONLY, never put real funds in it).
'use strict';
const fs = require('fs');
const path = require('path');

const web3 = require('./web3.js')();
const { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = web3;
const FC = require('../live/flipcall.js')(web3);

const DIR = __dirname;
const cfgPath = path.join(DIR, 'config.json');
const keyPath = path.join(DIR, 'keeper-devnet.json');
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
const RPC = cfg.rpc || 'https://api.devnet.solana.com';

// What the keeper offers. Only coins whose devnet Pyth account Pyth keeps fresh (SOL, BTC).
const ROUNDS = [ // UP/DOWN rounds
  { coin: 'SOL', seconds: 300 }, { coin: 'BTC', seconds: 300 },
  { coin: 'SOL', seconds: 900 }, { coin: 'BTC', seconds: 900 },
];
const HOURLY = ['SOL', 'BTC']; // "above $X at the top of the hour" markets
const CAP_SOL = 5;          // pot cap per market
const FEE_BPS = 300;        // 3%
const COIN_INDEX = Object.fromEntries(Object.keys(FC.COINS).map((k, i) => [k, i]));

function log(...a) { console.log(new Date().toISOString().slice(11, 19), ...a); }

function loadKeeper() {
  if (fs.existsSync(keyPath)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyPath, 'utf8'))));
  const kp = Keypair.generate();
  fs.writeFileSync(keyPath, JSON.stringify(Array.from(kp.secretKey)));
  log('Created new devnet keeper wallet', kp.publicKey.toBase58());
  return kp;
}

// Market id packs what the market is, so the keeper never creates a duplicate:
// kind(1) * 1e15 + coin(2 digits) * 1e13 + length code(2 digits) * 1e11 + epoch
const marketId = (kind, coin, lenCode, epoch) => BigInt(kind) * 10n ** 15n + BigInt(COIN_INDEX[coin]) * 10n ** 13n + BigInt(lenCode) * 10n ** 11n + BigInt(epoch);

async function send(conn, payer, ixs, label) {
  try {
    const sig = await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer], { commitment: 'confirmed' });
    log('ok  ', label, sig.slice(0, 16) + '…');
    return true;
  } catch (e) {
    const why = FC.explainError(e) || (e.message || String(e)).split('\n')[0];
    log('fail', label, '→', why);
    return false;
  }
}

async function readPyth(conn, coin) {
  const acc = FC.pythAccount(FC.COINS[coin].feed);
  const info = await conn.getAccountInfo(acc);
  return { account: acc, ...(info ? FC.decodePyth(new Uint8Array(info.data)) : {}) };
}

// Round the strike to a clean number about 0.5% away at most (SOL $72.36 -> $72.5, BTC $59,413 -> $59,500).
function niceStrike(price) {
  const raw = price * 0.005;
  const m = Math.pow(10, Math.floor(Math.log10(raw)));
  const r = raw / m;
  const step = (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10) * m;
  return Number((Math.round(price / step) * step).toPrecision(12));
}

async function pass(conn, programId, keeper) {
  const now = Math.floor(Date.now() / 1000);
  const accs = await conn.getProgramAccounts(programId, { filters: [{ dataSize: FC.MARKET_LEN }] });
  const markets = accs.map((a) => FC.decodeMarket(a.pubkey, new Uint8Array(a.account.data))).filter(Boolean);
  const mine = new Set(markets.filter((m) => m.creator.equals(keeper.publicKey)).map((m) => m.id.toString()));
  const prices = {};
  for (const c of ['SOL', 'BTC']) prices[c] = await readPyth(conn, c);

  // 1) open the next two rounds on each clock
  for (const r of ROUNDS) {
    const epoch = Math.floor(now / r.seconds);
    for (const e of [epoch + 1, epoch + 2]) {
      const id = marketId(FC.KIND.UPDOWN, r.coin, r.seconds / 60, e);
      if (mine.has(id.toString())) continue;
      const start = e * r.seconds;
      if (start - now < 20) continue; // too close to open safely
      const { ix } = FC.ixCreate(programId, {
        creator: keeper.publicKey, id, feedHex: FC.COINS[r.coin].feed, kind: FC.KIND.UPDOWN,
        betUntil: start, closeTs: start + r.seconds, capLamports: BigInt(CAP_SOL * LAMPORTS_PER_SOL), feeBps: FEE_BPS,
      });
      await send(conn, keeper, [ix], `open ${r.coin} ${r.seconds / 60}m round ${e}`);
    }
  }
  // 2) hourly "above" markets for the next full hour
  for (const coin of HOURLY) {
    const p = prices[coin];
    if (!p.value || now - p.publishTime > 300) { log('skip', coin, 'hourly: Pyth price is stale'); continue; }
    const hour = Math.floor(now / 3600) + 1;
    const id = marketId(FC.KIND.ABOVE, coin, 60, hour);
    if (mine.has(id.toString())) continue;
    const close = hour * 3600;
    const strikeUsd = niceStrike(p.value);
    const { ix } = FC.ixCreate(programId, {
      creator: keeper.publicKey, id, feedHex: FC.COINS[coin].feed, kind: FC.KIND.ABOVE,
      strike: FC.toFeedUnits(strikeUsd, p.expo), expo: p.expo,
      betUntil: close - 300, closeTs: close, capLamports: BigInt(CAP_SOL * LAMPORTS_PER_SOL), feeBps: FEE_BPS,
    });
    await send(conn, keeper, [ix], `open ${coin} above $${strikeUsd} by ${new Date(close * 1000).toISOString().slice(11, 16)}Z`);
  }

  // 3) lock, settle, void, collect: for every market (anyone may crank them)
  for (const m of markets) {
    if (!m.coin || !prices[m.coin]) continue; // coins without a fresh devnet feed are cranked elsewhere
    const p = prices[m.coin];
    if (m.kind === 'UPDOWN' && m.status === 'open' && now >= m.betUntil) {
      if (p.publishTime >= m.betUntil && p.publishTime <= m.betUntil + 180) {
        await send(conn, keeper, [FC.ixLock(programId, { market: m.pubkey, priceAccount: p.account })], `lock ${m.coin} ${m.pubkey.toBase58().slice(0, 6)}`);
      }
    }
    if (m.status !== 'settled' && now >= m.closeTs) {
      if (p.publishTime >= m.closeTs && p.publishTime <= m.closeTs + 180) {
        await send(conn, keeper, [FC.ixSettle(programId, { market: m.pubkey, priceAccount: p.account })], `settle ${m.coin} ${m.pubkey.toBase58().slice(0, 6)}`);
      } else if (now > m.closeTs + 600) {
        await send(conn, keeper, [FC.ixVoid(programId, { market: m.pubkey })], `void ${m.coin} ${m.pubkey.toBase58().slice(0, 6)} (no price in window)`);
      }
    }
    if (m.status === 'settled' && !m.feePaid && (m.outcome === 'A' || m.outcome === 'B') && m.creator.equals(keeper.publicKey)) {
      await send(conn, keeper, [FC.ixCollectFee(programId, { creator: keeper.publicKey, market: m.pubkey })], `fee ${m.pubkey.toBase58().slice(0, 6)}`);
    }
  }
}

async function main() {
  const keeper = loadKeeper();
  if (process.argv.includes('--address')) { console.log(keeper.publicKey.toBase58()); return; }
  if (!cfg.programId) { console.error('Set "programId" in keeper/config.json after deploying.'); process.exit(1); }
  const programId = new PublicKey(cfg.programId);
  const conn = new Connection(RPC, 'confirmed');
  const bal = await conn.getBalance(keeper.publicKey);
  log('keeper', keeper.publicKey.toBase58(), 'balance', (bal / LAMPORTS_PER_SOL).toFixed(4), 'SOL', 'program', cfg.programId);
  if (bal < 0.01 * LAMPORTS_PER_SOL) log('warning: keeper needs ~0.05 devnet SOL to open markets');
  do {
    try { await pass(conn, programId, keeper); } catch (e) { log('pass error', e.message); }
    if (process.argv.includes('--once')) break;
    await new Promise((r) => setTimeout(r, 10000));
  } while (true);
}
main();
