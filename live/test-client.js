// Offline + read-only checks for live/flipcall.js. Run: node live\test-client.js
'use strict';
const assert = require('assert');
const web3 = require('../keeper/web3.js')();
const FC = require('./flipcall.js')(web3);
const { PublicKey, Keypair, Connection } = web3;

let pass = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { pass++; console.log('PASS', name); }, (e) => { console.log('FAIL', name, '-', e.message); process.exitCode = 1; });

(async () => {
  const programId = Keypair.generate().publicKey;
  const creator = Keypair.generate().publicKey;
  const player = Keypair.generate().publicKey;

  await ok('Pyth sponsored account derivation matches known SOL/BTC addresses', () => {
    assert.strictEqual(FC.pythAccount(FC.COINS.SOL.feed).toBase58(), '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
    assert.strictEqual(FC.pythAccount(FC.COINS.BTC.feed).toBase58(), '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo');
  });

  await ok('create instruction: 80 bytes, fields at the offsets the program reads', () => {
    const { ix, market } = FC.ixCreate(programId, {
      creator, id: 123456789n, feedHex: FC.COINS.SOL.feed, kind: 1, strike: 0n, expo: -8,
      betUntil: 1800000000, closeTs: 1800000300, capLamports: 5000000000n, feeBps: 300,
    });
    const d = Buffer.from(ix.data);
    assert.strictEqual(d.length, 80);
    assert.strictEqual(d[0], 0);
    const a = d.subarray(1); // program sees args after the tag byte
    assert.strictEqual(a.readBigUInt64LE(0), 123456789n);
    assert.strictEqual(a.subarray(8, 40).toString('hex'), FC.COINS.SOL.feed);
    assert.strictEqual(a[40], 1);
    assert.strictEqual(a.readInt32LE(49), -8);
    assert.strictEqual(a.readBigInt64LE(53), 1800000000n);
    assert.strictEqual(a.readBigInt64LE(61), 1800000300n);
    assert.strictEqual(a.readBigUInt64LE(69), 5000000000n);
    assert.strictEqual(a.readUInt16LE(77), 300);
    assert.ok(market.equals(FC.marketPda(programId, creator, 123456789n)));
    assert.strictEqual(ix.keys.length, 3);
    assert.ok(ix.keys[0].isSigner && ix.keys[1].isWritable);
  });

  await ok('bet instruction: tag 1, side, amount, bet PDA', () => {
    const market = FC.marketPda(programId, creator, 1n);
    const ix = FC.ixBet(programId, { player, market, side: 2, lamports: 25000000n });
    const d = Buffer.from(ix.data);
    assert.deepStrictEqual([d.length, d[0], d[1]], [10, 1, 2]);
    assert.strictEqual(d.readBigUInt64LE(2), 25000000n);
    assert.ok(ix.keys[2].pubkey.equals(FC.betPda(programId, market, player)));
  });

  await ok('market decoder reads a buffer laid out like the program writes it', () => {
    const b = Buffer.alloc(FC.MARKET_LEN);
    b[0] = 1; b.set(creator.toBytes(), 1); b.writeBigUInt64LE(77n, 33);
    Buffer.from(FC.COINS.BTC.feed, 'hex').copy(b, 41); b[73] = 0; b.writeBigInt64LE(6000000000000n, 74);
    b.writeInt32LE(-8, 82); b.writeBigInt64LE(1800000000n, 86); b.writeBigInt64LE(1800000300n, 94);
    b.writeBigUInt64LE(5000000000n, 102); b.writeUInt16LE(300, 110);
    b.writeBigUInt64LE(30000000n, 112); b.writeBigUInt64LE(10000000n, 120);
    b[128] = 2; b[129] = 1; b.writeBigInt64LE(6100000000000n, 130); b[138] = 0;
    const m = FC.decodeMarket(Keypair.generate().publicKey, new Uint8Array(b));
    assert.strictEqual(m.coin, 'BTC');
    assert.strictEqual(m.kind, 'ABOVE');
    assert.strictEqual(FC.fromFeedUnits(m.strike, m.expo), 60000);
    assert.strictEqual(m.status, 'settled');
    assert.strictEqual(m.outcome, 'A');
    // 0.04 SOL pot, 3% fee, YES side 0.03 -> 0.0388/0.03 = 1.2933x
    assert.ok(Math.abs(FC.multiple(m, 1) - 1.29333) < 1e-4);
  });

  await ok('error decoder maps program error codes to plain words', () => {
    assert.strictEqual(FC.explainError(new Error('custom program error: 0x6')), 'Betting has closed');
    assert.strictEqual(FC.explainError(new Error('custom program error: 0x7')), 'Pot cap reached');
  });

  const conn = new Connection('https://api.devnet.solana.com', 'confirmed');
  for (const coin of ['SOL', 'BTC']) {
    await ok(`live devnet Pyth ${coin} decodes to a sane, fresh price`, async () => {
      const info = await conn.getAccountInfo(FC.pythAccount(FC.COINS[coin].feed));
      const p = FC.decodePyth(new Uint8Array(info.data));
      assert.strictEqual(p.feedHex, FC.COINS[coin].feed);
      const age = Math.floor(Date.now() / 1000) - p.publishTime;
      console.log(`     ${coin} $${p.value.toFixed(2)}  expo ${p.expo}  age ${age}s`);
      assert.ok(p.value > (coin === 'BTC' ? 10000 : 10) && age < 600);
    });
  }
  console.log(`${pass} passed`);
})();
