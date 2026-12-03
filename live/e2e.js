// End-to-end test of the deployed FlipCall program on devnet, using the real Pyth SOL feed.
// Two test players take opposite sides of a short UP/DOWN round; the round locks, settles from Pyth,
// both claim, and the payouts are checked against the parimutuel math.
// Run: node live\e2e.js   (needs keeper/config.json programId and keys/deployer-devnet.json with SOL)
'use strict';
const fs = require('fs');
const path = require('path');
const web3 = require('../keeper/web3.js')();
const FC = require('./flipcall.js')(web3);
const { Connection, Keypair, PublicKey, Transaction, SystemProgram, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = web3;

const root = path.join(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'keeper/config.json'), 'utf8'));
const programId = new PublicKey(cfg.programId);
const conn = new Connection(cfg.rpc || 'https://api.devnet.solana.com', 'confirmed');
const deployer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(root, 'keys/deployer-devnet.json')))));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function send(ixs, signers, label) {
  for (let i = 0; i < 4; i++) {
    try {
      const sig = await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: 'confirmed' });
      log('ok', label, sig.slice(0, 20) + '…'); return sig;
    } catch (e) {
      const why = FC.explainError(e) || (e.message || '').split('\n')[0];
      if (/rate|429|blockhash|timeout|expired|block height/i.test(why) && i < 3) { await sleep(3000); continue; }
      throw new Error(`${label}: ${why}`);
    }
  }
}
async function market(pk) { const a = await conn.getAccountInfo(pk); return FC.decodeMarket(pk, new Uint8Array(a.data)); }
async function pyth() { const pk = FC.pythAccount(FC.COINS.SOL.feed); const a = await conn.getAccountInfo(pk); return { pk, ...FC.decodePyth(new Uint8Array(a.data)) }; }

(async () => {
  const p1 = Keypair.generate(), p2 = Keypair.generate();
  log('deployer', deployer.publicKey.toBase58(), (await conn.getBalance(deployer.publicKey)) / 1e9, 'SOL');
  await send([
    SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: p1.publicKey, lamports: 0.2 * LAMPORTS_PER_SOL }),
    SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: p2.publicKey, lamports: 0.2 * LAMPORTS_PER_SOL }),
  ], [deployer], 'fund two test players');

  const now = Math.floor(Date.now() / 1000);
  const id = BigInt(Date.now());
  const betUntil = now + 45, closeTs = now + 105;
  const { ix, market: mk } = FC.ixCreate(programId, { creator: deployer.publicKey, id, feedHex: FC.COINS.SOL.feed, kind: FC.KIND.UPDOWN,
    betUntil, closeTs, capLamports: BigInt(LAMPORTS_PER_SOL), feeBps: 300 });
  await send([ix], [deployer], 'create SOL UP/DOWN round (bets close in 45s, ends in 105s)');
  log('market', mk.toBase58());

  await send([FC.ixBet(programId, { player: p1.publicKey, market: mk, side: 1, lamports: 30000000n })], [p1], 'player 1 bets UP 0.03');
  await send([FC.ixBet(programId, { player: p2.publicKey, market: mk, side: 2, lamports: 10000000n })], [p2], 'player 2 bets DOWN 0.01');
  let m = await market(mk);
  if (m.poolA !== 30000000n || m.poolB !== 10000000n) throw new Error('pools wrong');
  log('pools ok: UP 0.03 / DOWN 0.01');

  // betting must be refused after bet_until
  while (Date.now() / 1000 < betUntil + 2) await sleep(2000);
  try { await send([FC.ixBet(programId, { player: p2.publicKey, market: mk, side: 2, lamports: 10000000n })], [p2], 'late bet'); throw new Error('late bet was accepted'); }
  catch (e) { if (/accepted/.test(e.message)) throw e; log('late bet refused as expected →', e.message.split(': ').pop()); }

  // lock with a Pyth update published inside [bet_until, bet_until+180]
  for (;;) {
    if ((await market(mk)).status !== 'open') { log('already locked by the keeper'); break; }
    const p = await pyth();
    if (p.publishTime >= betUntil) { await send([FC.ixLock(programId, { market: mk, priceAccount: p.pk })], [deployer], `lock at Pyth $${p.value.toFixed(4)}`); break; }
    if (Date.now() / 1000 > betUntil + 170) throw new Error('no fresh Pyth price to lock');
    await sleep(4000);
  }
  m = await market(mk); log('status', m.status, 'start price', FC.fromFeedUnits(m.strike, m.expo));

  while (Date.now() / 1000 < closeTs + 1) await sleep(3000);
  for (;;) {
    if ((await market(mk)).status === 'settled') { log('already settled by the keeper'); break; }
    const p = await pyth();
    if (p.publishTime >= closeTs) { await send([FC.ixSettle(programId, { market: mk, priceAccount: p.pk })], [deployer], `settle at Pyth $${p.value.toFixed(4)}`); break; }
    if (Date.now() / 1000 > closeTs + 170) throw new Error('no fresh Pyth price to settle');
    await sleep(4000);
  }
  m = await market(mk);
  log('outcome', m.outcome, 'settle price', FC.fromFeedUnits(m.settlePrice, m.expo));

  const before1 = await conn.getBalance(p1.publicKey), before2 = await conn.getBalance(p2.publicKey);
  await send([FC.ixClaim(programId, { player: p1.publicKey, market: mk })], [p1], 'player 1 claim');
  await send([FC.ixClaim(programId, { player: p2.publicKey, market: mk })], [p2], 'player 2 claim');
  const d1 = (await conn.getBalance(p1.publicKey)) - before1, d2 = (await conn.getBalance(p2.publicKey)) - before2;
  const betRent = await conn.getMinimumBalanceForRentExemption(FC.BET_LEN);
  const fee = 5000;
  const pay1 = d1 - betRent + fee, pay2 = d2 - betRent + fee; // strip the closed bet-account rent and the tx fee
  const pot = 40000000, afterFee = pot * 0.97;
  const expect = m.outcome === 'A' ? [afterFee, 0] : m.outcome === 'B' ? [0, afterFee] : [30000000, 10000000];
  log(`payouts: player1 ${pay1 / 1e9} SOL (expected ${expect[0] / 1e9}), player2 ${pay2 / 1e9} SOL (expected ${expect[1] / 1e9})`);
  if (Math.abs(pay1 - expect[0]) > 2 || Math.abs(pay2 - expect[1]) > 2) throw new Error('payouts do not match');
  if (m.outcome === 'A' || m.outcome === 'B') {
    const b = await conn.getBalance(deployer.publicKey);
    await send([FC.ixCollectFee(programId, { creator: deployer.publicKey, market: mk })], [deployer], 'creator collects 3% fee');
    log('fee received', ((await conn.getBalance(deployer.publicKey)) - b + 5000) / 1e9, 'SOL (expected 0.0012)');
  }
  log('E2E PASS', 'market', mk.toBase58());
})().catch((e) => { console.error('E2E FAIL', e.message); process.exit(1); });
