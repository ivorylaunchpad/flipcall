# Hackathon submission text (copy into the form)

**Project name:** FlipCall

**One-liner:** Parimutuel prediction markets on Solana, settled on-chain by Pyth. Call UP or DOWN on a 5 or 15 minute round, or YES/NO on where the price will be in an hour.

**Links**
- Live demo: https://flipcall-three.vercel.app (open the **Live** tab, connect Phantom or Solflare on devnet)
- GitHub: https://github.com/ivorylaunchpad/flipcall
- Video (40 s, includes a real devnet round from bet to claim): https://flipcall-three.vercel.app/media/flipcall-demo.mp4
- Program (devnet): 5HsivqE6TinrxByfqjQHYr5Nu3pC7NyUj5GE4fVsXTSb

**Description**

FlipCall is the simplest prediction market there is: pick a side, the oracle settles it.

- **Rounds:** UP or DOWN against the price at the start of the round. SOL and BTC, 5 and 15 minutes, a new round every few minutes.
- **Markets:** "Will SOL be above $71 at 11:00 UTC?" YES or NO, opened one hour ahead.

How it works on-chain (native Solana program, no Anchor, 7 instructions):
- Bets go into a market PDA. Players fund each other; the program never takes a side, so there is no house balance to drain.
- Lock and settle read Pyth `PriceUpdateV2` accounts and check owner, full verification, feed id and publish time (within 180 s of the target).
- One side empty, a tie, or no settle within 10 minutes: everyone is refunded. Lock, settle and void are permissionless.
- Payout = pot x 97% x your stake / winning side. 3% fee only when a side wins.
- Every pot is capped and only coins with a Pyth feed are listed, so pushing the price past the line costs more than the prize.

A keeper (Node, no dependencies beyond the official web3.js bundle) opens SOL/BTC rounds and hourly markets, locks, settles, voids and collects fees. It runs 24/7 on a server as a capped systemd service; anyone else can run the same instructions.

Verified on devnet (live/e2e.js, 2 Dec 2026): two players bet UP 0.03 and DOWN 0.01, a late bet was refused, the round locked at Pyth $72.1459 and settled at $72.0156, DOWN won and was paid 0.0388 SOL, the loser got 0, the creator collected 0.0012 SOL. Run again on 3 Dec 2026 with the keeper live on the server (market CcussJB5fqTyUxhexREcaxsFpsvU8LJA5mkJoakWxVC8): lock at $66.0948, settle at $65.8647, same payouts; this run is the one shown in the video.

**Why Solana:** 400 ms blocks and sub-cent fees make 5-minute rounds with small bets practical, and Pyth's pull oracle gives a verifiable price at the exact settle time.

**What was built during the hackathon:** everything in this repo: the Solana program (native and an Anchor version), the client library, the live page layer with wallet betting and claiming, the keeper, the tests, and the deploy. The game idea and visual style come from our earlier UP/DOWN game on another chain (EVM); no code from it runs here.

**Honest limits:** devnet only, not audited. On-chain coins today are SOL and BTC (the feeds Pyth keeps fresh on devnet); ETH and memecoins need a Pyth pull update at settle time, which the program accepts but the keeper does not post yet. The Markets and Rounds tabs are a simulation from a real price snapshot; the Live tab is the real on-chain game. Open-source components: @solana/web3.js 1.98.4 (MIT).
