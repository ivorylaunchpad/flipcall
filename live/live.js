// FlipCall live layer. Runs only where the page can reach a Solana RPC (localhost, Vercel).
// Inside the claude.ai artifact the network is blocked, so the page stays in demo mode.
// What it adds: real Pyth prices for SOL and BTC, and a "Live · devnet" tab with the on-chain
// markets of the FlipCall program, where a real wallet (Phantom, Solflare) can bet and claim.
(function () {
  'use strict';
  const CFG = window.FLIPCALL_CONFIG || {};
  const RPC = CFG.rpc || 'https://api.devnet.solana.com';
  const CLUSTER = CFG.cluster || 'devnet';
  const WEB3_URLS = ['vendor/web3.iife.min.js', 'https://unpkg.com/@solana/web3.js@1.98.4/lib/index.iife.min.js'];
  const LIVE_COINS = ['SOL', 'BTC'];
  const L = (window.LIVE = { ok: false, programReady: false, markets: [], bets: [], wallet: null, provider: null, sol: null, prices: {}, busy: false });
  let FC = null, web3 = null, conn = null, programId = null;

  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const short = (k) => { const s = k.toBase58 ? k.toBase58() : String(k); return s.slice(0, 4) + '…' + s.slice(-4); };
  const exTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`;
  const exAddr = (a) => `https://explorer.solana.com/address/${a}?cluster=${CLUSTER}`;
  const lam = (x) => Number(x) / 1e9;

  async function rpc(method, params, timeoutMs = 8000) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctl.signal,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
    } finally { clearTimeout(t); }
  }
  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('load ' + src)); document.head.appendChild(s); });
  }

  // ---------- prices ----------
  async function pollPrices() {
    const keys = LIVE_COINS.map((c) => FC.pythAccount(FC.COINS[c].feed).toBase58());
    const res = await rpc('getMultipleAccounts', [keys, { encoding: 'base64' }]);
    res.value.forEach((acc, i) => {
      if (!acc) return;
      const p = FC.decodePyth(b64(acc.data[0])); if (!p) return;
      const coin = LIVE_COINS[i]; L.prices[coin] = p;
      const a = typeof ASSET !== 'undefined' && ASSET[coin];
      if (a) { a.px = p.value; a.live = true; }
    });
  }

  // ---------- program accounts ----------
  async function pollChain() {
    if (!programId) return;
    const res = await rpc('getProgramAccounts', [programId.toBase58(), { encoding: 'base64', filters: [{ dataSize: FC.MARKET_LEN }] }]);
    L.markets = res.map((r) => FC.decodeMarket(new web3.PublicKey(r.pubkey), b64(r.account.data[0]))).filter(Boolean)
      .sort((a, b) => a.betUntil - b.betUntil);
    L.programReady = true;
    if (L.wallet) {
      const bets = await rpc('getProgramAccounts', [programId.toBase58(), { encoding: 'base64',
        filters: [{ dataSize: FC.BET_LEN }, { memcmp: { offset: 33, bytes: L.wallet.toBase58() } }] }]);
      L.bets = bets.map((r) => FC.decodeBet(new web3.PublicKey(r.pubkey), b64(r.account.data[0]))).filter(Boolean);
      L.sol = lam(await conn.getBalance(L.wallet));
    }
  }

  // ---------- wallet ----------
  function provider() {
    return (window.phantom && window.phantom.solana) || window.solflare || window.backpack || (window.solana && window.solana.connect ? window.solana : null);
  }
  L.connect = async function () {
    const p = provider();
    if (!p) { toast('No Solana wallet found. Install Phantom or Solflare, or open this page in its in-app browser.', 'info'); return; }
    try {
      const r = await p.connect();
      L.provider = p; L.wallet = new web3.PublicKey((r && r.publicKey) || p.publicKey);
      toast('Wallet connected: ' + short(L.wallet) + '. Use devnet SOL.', 'info');
      await pollChain(); render();
    } catch (e) { toast('Wallet connection was cancelled', 'info'); }
  };
  async function send(ixs) {
    const tx = new web3.Transaction().add(...ixs);
    tx.feePayer = L.wallet;
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    tx.recentBlockhash = blockhash;
    // Sign in the wallet, send through our devnet RPC (works even if the wallet UI is set to mainnet).
    const signed = await L.provider.signTransaction(tx);
    const sig = await conn.sendRawTransaction(signed.serialize());
    await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
    return sig;
  }
  function failMsg(e) {
    const s = String(e && (e.message || e));
    if (/insufficient|0x1\b|lamports/i.test(s)) return 'Not enough devnet SOL in your wallet';
    if (/User rejected|rejected the request/i.test(s)) return 'You cancelled in the wallet';
    return FC.explainError(e) || s.split('\n')[0].slice(0, 140);
  }

  // ---------- text helpers ----------
  const hm = (ts) => new Date(ts * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const strikeUsd = (m) => FC.fromFeedUnits(m.strike, m.expo);
  function question(m) {
    if (m.kind === 'ABOVE') return `${m.coin} above $${fmtUSD(strikeUsd(m))} at ${hm(m.closeTs)}?`;
    const mins = Math.round((m.closeTs - m.betUntil) / 60);
    return `${m.coin} ${mins}m round: UP or DOWN from ${hm(m.betUntil)} to ${hm(m.closeTs)}?`;
  }
  const names = (m) => (m.kind === 'ABOVE' ? ['YES', 'NO'] : ['UP', 'DOWN']);
  const phase = (m, now) => (m.status === 'settled' ? 'settled' : now < m.betUntil ? 'open' : now < m.closeTs ? 'running' : 'settling');

  // ---------- slip hooks used by index.html ----------
  L.slipTarget = function (slip) {
    const m = L.markets.find((x) => x.pubkey.toBase58() === slip.ref);
    const nowS = Date.now() / 1000;
    if (!m || m.status !== 'open' || nowS >= m.betUntil) return null;
    const n = names(m);
    return {
      asset: m.coin, kind: 'chain', ref: slip.ref, names: n, cap: lam(m.cap), title: question(m),
      sub: `On-chain · fee ${m.feeBps / 100}% · ${short(m.pubkey)}`,
      pool: () => ({ A: lam(m.poolA), B: lam(m.poolB) }), add: () => {},
      closes: m.betUntil * 1000, closesLabel: 'Betting closes in', label: question(m), min: 0.01, onchain: true,
      cp: () => {
        if (m.kind === 'UPDOWN') return `<div class="h"><span class="tag">AI</span>Co-pilot read</div>The start price locks from Pyth at ${hm(m.betUntil)}. Over a short window UP and DOWN are close to 50/50, so the side that pays more is the better value if you have no view.`;
        const pY = probAbove(m.coin, strikeUsd(m), m.closeTs * 1000 - Date.now());
        const a = lam(m.poolA), b = lam(m.poolB), crowd = a + b > 0 ? a / (a + b) : 0.5;
        return `<div class="h"><span class="tag">AI</span>Co-pilot read</div>
          <div class="nums"><div><b>${(crowd * 100).toFixed(0)}%</b><span>crowd</span></div><div><b>${(pY * 100).toFixed(0)}%</b><span>model</span></div><div><b>$${fmtUSD(ASSET[m.coin].px)}</b><span>Pyth now</span></div></div>
          The model uses the live Pyth price and the time left. It is a guide, not a promise.`;
      },
    };
  };
  L.bet = async function (t, side, amountSol) {
    if (!L.wallet) { await L.connect(); if (!L.wallet) return; }
    if (amountSol < 0.01) { toast('Minimum bet is 0.01 SOL', 'info'); return; }
    if (L.busy) return; L.busy = true;
    try {
      toast('Confirm in your wallet…', 'info');
      const ix = FC.ixBet(programId, { player: L.wallet, market: new web3.PublicKey(t.ref), side: side === 'A' ? 1 : 2, lamports: BigInt(Math.round(amountSol * 1e9)) });
      const sig = await send([ix]);
      toast(`On-chain: ${t.names[side === 'A' ? 0 : 1]} for ${amountSol} SOL`, 'win');
      L.lastSig = sig; closeSlip(); await pollChain(); render();
    } catch (e) { toast(failMsg(e), 'loss'); } finally { L.busy = false; }
  };
  async function claim(bet) {
    if (L.busy) return; L.busy = true;
    try {
      toast('Confirm the claim in your wallet…', 'info');
      const sig = await send([FC.ixClaim(programId, { player: L.wallet, market: bet.market })]);
      L.lastSig = sig; toast('Claimed. Check your wallet.', 'win'); await pollChain(); render();
    } catch (e) { toast(failMsg(e), 'loss'); } finally { L.busy = false; }
  }

  // ---------- view ----------
  function card(m, nowS) {
    const n = names(m), ph = phase(m, nowS);
    const a = lam(m.poolA), b = lam(m.poolB), tot = a + b;
    const pctA = tot > 0 ? Math.round((a / tot) * 100) : 50;
    const left = ph === 'open' ? m.betUntil - nowS : ph === 'running' ? m.closeTs - nowS : 0;
    const pill = { open: 'Open', running: m.kind === 'UPDOWN' ? (m.status === 'locked' ? 'Live' : 'Locking') : 'Betting closed', settling: 'Settling', settled: 'Settled' }[ph];
    let mid;
    if (ph === 'settled') {
      const res = m.outcome === 'refund' ? 'Refunded' : `${m.outcome === 'A' ? n[0] : n[1]} won`;
      mid = `<div class="chance"><span>${res}</span><small>at $${fmtUSD(FC.fromFeedUnits(m.settlePrice, m.expo))}</small></div>`;
    } else {
      const sub = m.kind === 'UPDOWN' && m.status === 'locked' ? `${n[0]} side · start $${fmtUSD(strikeUsd(m))}`
        : tot > 0 ? `of the pot on ${n[0]}` : 'no bets yet';
      mid = `<div class="chance"><span>${tot > 0 ? pctA + '%' : '—'}</span><small>${sub}</small></div>`;
    }
    const btns = ph === 'open'
      ? `<div class="sides"><button class="press up" type="button" data-s="A"><span>${n[0]}</span><span class="x">${FC.multiple(m, 1).toFixed(2)}×</span></button>
         <button class="press down" type="button" data-s="B"><span>${n[1]}</span><span class="x">${FC.multiple(m, 2).toFixed(2)}×</span></button></div>`
      : '';
    const el2 = document.createElement('article'); el2.className = 'mk'; el2.dataset.id = m.pubkey.toBase58();
    el2.innerHTML = `<div class="mkhead">${stk(m.coin)}<div style="min-width:0"><div class="tags"><span class="tf">${pill}</span><span class="tf">on-chain</span></div><div class="mkq">${esc(question(m))}</div></div></div>
      <div class="mkmid">${mid}<span class="spacer"></span><div class="cd"><div class="t">${left > 0 ? fmtLeft(left * 1000) : '—'}</div><div class="l">${ph === 'open' ? 'to bet' : ph === 'running' ? 'to settle' : ''}</div></div></div>
      ${btns}
      <div class="mkfoot"><span>pot ${tot.toFixed(2)}/${lam(m.cap)} SOL</span><a href="${exAddr(m.pubkey.toBase58())}" target="_blank" rel="noopener" style="color:inherit">explorer ↗</a></div>`;
    el2.querySelectorAll('[data-s]').forEach((x) => (x.onclick = () => openSlip('chain', m.pubkey.toBase58(), x.dataset.s)));
    return el2;
  }
  function render() {
    if (mode !== 'live') return;
    const feed = document.getElementById('feed'); feed.innerHTML = '';
    const nowS = Date.now() / 1000;
    const head = document.createElement('div'); head.className = 'box';
    const pr = LIVE_COINS.map((c) => { const p = L.prices[c]; return p ? `<b>${c}</b> $${fmtUSD(p.value)} <span style="color:var(--faint)">${Math.max(0, Math.round(nowS - p.publishTime))}s ago</span>` : `<b>${c}</b> …`; }).join(' &nbsp;·&nbsp; ');
    head.innerHTML = `<div class="boxh">Live on Solana ${CLUSTER} <span class="cnt">${programId ? `<a href="${exAddr(programId.toBase58())}" target="_blank" rel="noopener" style="color:inherit">program ${short(programId)} ↗</a>` : 'program not deployed yet'}</span></div>
      <div class="slipb" style="gap:10px">
        <div style="font-family:var(--mono);font-size:13px">Pyth: ${pr}</div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          ${L.wallet ? `<span class="tf">wallet ${short(L.wallet)} · ${L.sol == null ? '…' : L.sol.toFixed(3)} SOL</span>` : `<button class="press gold" type="button" id="liveConnect" style="padding:9px 14px">Connect Phantom (devnet)</button>`}
          <span style="font-size:12.5px;color:var(--muted)">Uses devnet SOL, which has no value. Settled by the Pyth price on-chain; anyone can trigger settle.</span>
        </div>
        ${L.lastSig ? `<a href="${exTx(L.lastSig)}" target="_blank" rel="noopener" style="font-family:var(--mono);font-size:12px;color:var(--gold)">Last transaction ↗</a>` : ''}
      </div>`;
    feed.appendChild(head);
    const c = head.querySelector('#liveConnect'); if (c) c.onclick = L.connect;

    if (!programId) {
      feed.appendChild(Object.assign(document.createElement('div'), { className: 'box', innerHTML: '<div class="empty">The FlipCall program is not deployed to devnet yet. Prices above are live from Pyth; markets appear here as soon as the program and keeper are running.</div>' }));
      return;
    }
    const open = L.markets.filter((m) => phase(m, nowS) === 'open');
    const running = L.markets.filter((m) => ['running', 'settling'].includes(phase(m, nowS)));
    const section = (title, list, empty) => {
      const h = document.createElement('h3'); h.textContent = title; h.style.cssText = 'font-size:22px;margin:18px 0 10px';
      feed.appendChild(h);
      if (!list.length) { feed.appendChild(Object.assign(document.createElement('div'), { className: 'box', innerHTML: `<div class="empty">${empty}</div>` })); return; }
      const g = document.createElement('div'); g.className = 'grid'; list.forEach((m) => g.appendChild(card(m, nowS))); feed.appendChild(g);
    };
    section('Open for bets', open, 'No market is taking bets right now. The keeper opens new rounds every few minutes.');
    section('In play', running.slice(0, 8), 'Nothing in play.');
    if (L.wallet) {
      const h = document.createElement('h3'); h.textContent = 'Your on-chain bets'; h.style.cssText = 'font-size:22px;margin:18px 0 10px'; feed.appendChild(h);
      const box = document.createElement('div'); box.className = 'box';
      if (!L.bets.length) box.innerHTML = '<div class="empty">No on-chain bets from this wallet yet.</div>';
      else {
        const list = document.createElement('div'); list.className = 'list'; list.style.maxHeight = 'none';
        L.bets.forEach((bt) => {
          const m = L.markets.find((x) => x.pubkey.equals(bt.market));
          const n = m ? names(m) : ['A', 'B'];
          const won = m && m.status === 'settled' && (m.outcome === 'refund' || (m.outcome === 'A' ? 1 : 2) === bt.side);
          const state = !m ? 'market closed' : m.status !== 'settled' ? 'waiting for settle' : won ? (m.outcome === 'refund' ? 'refund ready' : 'won, claim it') : 'lost';
          const row = document.createElement('div'); row.className = 'pos';
          row.innerHTML = `<span class="s ${bt.side === 1 ? 'a' : 'b'}">${n[bt.side - 1]}</span><div class="m"><div class="ln">${m ? esc(question(m)) : short(bt.market)}</div><div class="sm">${lam(bt.amount)} SOL · ${state}</div></div>
            <div class="p">${m && m.status === 'settled' ? `<button class="press ${won ? 'gold' : 'plain'}" type="button" style="padding:6px 10px;font-size:13px">${won ? 'Claim' : 'Close'}</button>` : ''}</div>`;
          const btn = row.querySelector('button'); if (btn) btn.onclick = () => claim(bt);
          list.appendChild(row);
        });
        box.appendChild(list);
      }
      feed.appendChild(box);
    }
  }
  L.render = render;
  L.update = function () { if (mode === 'live' && !document.querySelector('#slip.sheet') && !document.activeElement?.closest?.('#slipBody')) render(); };

  // ---------- boot ----------
  (async function boot() {
    try { await rpc('getHealth', [], 4000); } catch (e) { return; } // no network: demo mode only
    try {
      for (const u of WEB3_URLS) { try { await loadScript(u); if (window.solanaWeb3) break; } catch (e) { /* try the next copy */ } }
      web3 = window.solanaWeb3; if (!web3) throw new Error('web3.js did not load');
      FC = window.FlipCall(web3); conn = new web3.Connection(RPC, 'confirmed');
      if (CFG.programId) programId = new web3.PublicKey(CFG.programId);
    } catch (e) { console.warn('live layer off:', e.message); return; }
    L.ok = true;
    document.documentElement.classList.add('is-live');
    const chip = document.getElementById('modeChip');
    if (chip) { chip.textContent = 'Devnet · live Pyth'; chip.title = 'SOL and BTC prices are live from Pyth on Solana devnet.'; }
    const tab = document.getElementById('liveTab'); if (tab) tab.hidden = false;
    const loop = async () => { try { await pollPrices(); } catch (e) {} };
    const loopChain = async () => { try { await pollChain(); L.update(); } catch (e) { console.warn(e.message); } };
    await loop(); await loopChain();
    setInterval(loop, 4000); setInterval(loopChain, 6000);
  })();
})();
