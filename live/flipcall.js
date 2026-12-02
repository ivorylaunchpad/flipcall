// FlipCall client library: builds instructions for the lite native program and decodes its accounts.
// Works in Node (pass the web3 module) and in the browser (window.solanaWeb3).
// Layouts must match program-lite/src/lib.rs exactly.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.FlipCall = factory;
})(typeof self !== 'undefined' ? self : this, function makeFlipCall(web3) {
  const { PublicKey, TransactionInstruction, SystemProgram } = web3;

  const PYTH_RECEIVER = new PublicKey('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
  const PYTH_PUSH_ORACLE = new PublicKey('pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT');

  // Coins we list. Feed ids are Pyth's; sponsored = Pyth keeps the devnet account fresh itself.
  const COINS = {
    BTC: { feed: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43', sponsoredDevnet: true },
    SOL: { feed: 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d', sponsoredDevnet: true },
    ETH: { feed: 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace', sponsoredDevnet: false },
    PENGU: { feed: 'bed3097008b9b5e3c93bec20be79cb43986b85a996475589351a21e67bae9b61', sponsoredDevnet: false },
    TRUMP: { feed: '879551021853eec7a7dc827578e8e69da7e4fa8148339aa0d3d5296405be4b1a', sponsoredDevnet: false },
    BONK: { feed: '72b021217ca3fe68922a19aaf990109cb9d84e9ad004b4d2025ad6f529314419', sponsoredDevnet: false },
    WIF: { feed: '4ca4beeca86f0d164160323817a4e42b10010a724c2217c6ee41b54cd4cc61fc', sponsoredDevnet: false },
    FARTCOIN: { feed: '58cd29ef0e714c5affc44f269b2c1899a52da4169d7acc147b9da692e6953608', sponsoredDevnet: false },
    PNUT: { feed: '116da895807f81f6b5c5f01b109376e7f6834dc8b51365ab7cdfa66634340e54', sponsoredDevnet: false },
  };

  const KIND = { ABOVE: 0, UPDOWN: 1 };
  const SIDE = { A: 1, B: 2 };
  const STATUS = ['open', 'locked', 'settled'];
  const OUTCOME = ['none', 'A', 'B', 'refund'];
  const MARKET_LEN = 140;
  const BET_LEN = 75;
  const ERRORS = {
    1: 'Bad input', 2: 'Wrong account', 3: 'Missing signature', 4: 'Bad times', 5: 'Market not open',
    6: 'Betting has closed', 7: 'Pot cap reached', 8: 'Wrong side (you already backed the other side)',
    9: 'Too early', 10: 'Pyth price outside the settle window', 11: 'Already settled', 12: 'Not settled yet',
    13: 'Not a verified Pyth price', 14: 'Pyth price is for a different coin', 15: 'Price exponent changed',
    16: 'Not enough funds in the pool', 17: 'No fee to collect',
  };

  const hex = (h) => Uint8Array.from(h.match(/../g).map((b) => parseInt(b, 16)));
  const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
  const enc = new TextEncoder();

  // little-endian writer / reader (BigInt for 64-bit)
  class W {
    constructor(n) { this.b = new Uint8Array(n); this.v = new DataView(this.b.buffer); this.o = 0; }
    u8(x) { this.v.setUint8(this.o, x); this.o += 1; return this; }
    u16(x) { this.v.setUint16(this.o, x, true); this.o += 2; return this; }
    i32(x) { this.v.setInt32(this.o, x, true); this.o += 4; return this; }
    u64(x) { this.v.setBigUint64(this.o, BigInt(x), true); this.o += 8; return this; }
    i64(x) { this.v.setBigInt64(this.o, BigInt(x), true); this.o += 8; return this; }
    bytes(u8) { this.b.set(u8, this.o); this.o += u8.length; return this; }
  }
  const dv = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  function marketPda(programId, creator, id) {
    const idb = new W(8).u64(id).b;
    return PublicKey.findProgramAddressSync([enc.encode('m'), creator.toBytes(), idb], programId)[0];
  }
  function betPda(programId, market, player) {
    return PublicKey.findProgramAddressSync([enc.encode('b'), market.toBytes(), player.toBytes()], programId)[0];
  }
  // Pyth sponsored price account (shard 0) for a feed id.
  function pythAccount(feedHex) {
    return PublicKey.findProgramAddressSync([new Uint8Array([0, 0]), hex(feedHex)], PYTH_PUSH_ORACLE)[0];
  }

  // ---------- instructions ----------
  function ixCreate(programId, { creator, id, feedHex, kind, strike = 0n, expo = 0, betUntil, closeTs, capLamports, feeBps }) {
    const market = marketPda(programId, creator, id);
    const data = new W(80).u8(0).u64(id).bytes(hex(feedHex)).u8(kind).i64(strike).i32(expo)
      .i64(betUntil).i64(closeTs).u64(capLamports).u16(feeBps).b;
    return {
      market,
      ix: new TransactionInstruction({
        programId, data,
        keys: [
          { pubkey: creator, isSigner: true, isWritable: true },
          { pubkey: market, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
      }),
    };
  }
  function ixBet(programId, { player, market, side, lamports }) {
    const bet = betPda(programId, market, player);
    return new TransactionInstruction({
      programId, data: new W(10).u8(1).u8(side).u64(lamports).b,
      keys: [
        { pubkey: player, isSigner: true, isWritable: true },
        { pubkey: market, isSigner: false, isWritable: true },
        { pubkey: bet, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
    });
  }
  const ixPrice = (tag) => (programId, { market, priceAccount }) => new TransactionInstruction({
    programId, data: Uint8Array.of(tag),
    keys: [
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: priceAccount, isSigner: false, isWritable: false },
    ],
  });
  const ixLock = ixPrice(2);
  const ixSettle = ixPrice(3);
  function ixVoid(programId, { market }) {
    return new TransactionInstruction({ programId, data: Uint8Array.of(4), keys: [{ pubkey: market, isSigner: false, isWritable: true }] });
  }
  function ixClaim(programId, { player, market }) {
    return new TransactionInstruction({
      programId, data: Uint8Array.of(5),
      keys: [
        { pubkey: player, isSigner: true, isWritable: true },
        { pubkey: market, isSigner: false, isWritable: true },
        { pubkey: betPda(programId, market, player), isSigner: false, isWritable: true },
      ],
    });
  }
  function ixCollectFee(programId, { creator, market }) {
    return new TransactionInstruction({
      programId, data: Uint8Array.of(6),
      keys: [
        { pubkey: creator, isSigner: true, isWritable: true },
        { pubkey: market, isSigner: false, isWritable: true },
      ],
    });
  }

  // ---------- decoders ----------
  function decodeMarket(pubkey, u8) {
    if (u8.length !== MARKET_LEN || u8[0] !== 1) return null;
    const v = dv(u8);
    const feedHex = toHex(u8.slice(41, 73));
    const coin = Object.keys(COINS).find((k) => COINS[k].feed === feedHex) || null;
    return {
      pubkey, coin, feedHex,
      creator: new PublicKey(u8.slice(1, 33)),
      id: v.getBigUint64(33, true),
      kind: u8[73] === 0 ? 'ABOVE' : 'UPDOWN',
      strike: v.getBigInt64(74, true),
      expo: v.getInt32(82, true),
      betUntil: Number(v.getBigInt64(86, true)),
      closeTs: Number(v.getBigInt64(94, true)),
      cap: v.getBigUint64(102, true),
      feeBps: v.getUint16(110, true),
      poolA: v.getBigUint64(112, true),
      poolB: v.getBigUint64(120, true),
      status: STATUS[u8[128]],
      outcome: OUTCOME[u8[129]],
      settlePrice: v.getBigInt64(130, true),
      feePaid: u8[138] === 1,
    };
  }
  function decodeBet(pubkey, u8) {
    if (u8.length !== BET_LEN || u8[0] !== 2) return null;
    const v = dv(u8);
    return {
      pubkey,
      market: new PublicKey(u8.slice(1, 33)),
      player: new PublicKey(u8.slice(33, 65)),
      side: u8[65],
      amount: v.getBigUint64(66, true),
    };
  }
  // Pyth PriceUpdateV2: disc 8 | write auth 32 | verification 1 (Full) | feed 32 | price i64 | conf u64 | expo i32 | publish i64
  function decodePyth(u8) {
    if (!u8 || u8.length < 101 || u8[40] !== 1) return null;
    const v = dv(u8);
    const price = v.getBigInt64(73, true);
    const expo = v.getInt32(89, true);
    return { feedHex: toHex(u8.slice(41, 73)), price, expo, publishTime: Number(v.getBigInt64(93, true)), value: Number(price) * 10 ** expo };
  }
  const toFeedUnits = (usd, expo) => BigInt(Math.round(usd / 10 ** expo));
  const fromFeedUnits = (units, expo) => Number(units) * 10 ** expo;

  // Payout multiple a side would get right now (before fee), like the program computes it.
  function multiple(m, side, feeBps = m.feeBps) {
    const a = Number(m.poolA), b = Number(m.poolB);
    const mine = side === SIDE.A ? a : b;
    return mine > 0 ? ((a + b) * (10000 - feeBps)) / 10000 / mine : 0;
  }
  function explainError(err) {
    const m = String(err && (err.message || err)).match(/custom program error: 0x([0-9a-f]+)/i);
    return m ? ERRORS[parseInt(m[1], 16)] || `Program error ${parseInt(m[1], 16)}` : null;
  }

  return {
    PYTH_RECEIVER, COINS, KIND, SIDE, MARKET_LEN, BET_LEN, ERRORS,
    marketPda, betPda, pythAccount,
    ixCreate, ixBet, ixLock, ixSettle, ixVoid, ixClaim, ixCollectFee,
    decodeMarket, decodeBet, decodePyth, toFeedUnits, fromFeedUnits, multiple, explainError, toHex, hex,
  };
});
