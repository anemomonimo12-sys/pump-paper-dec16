# pump-paper-dec16

Paper-trading bot for make.fun's `pumpfun-replay` template (agent-fun/replay/v2),
built for the Pump.fun 6H Paper Sprint. Paper money only; no real funds, no
network calls, fully deterministic.

## Strategy

Established-curve momentum scalp. Fresh pump.fun launches are mostly bundled
dumps, and broad momentum or dip buying bleeds the ~1.25%-per-side curve fees.
On the published dev window one narrow pattern paid consistently: a curve that
already holds at least 20 SOL of real reserve, observed for at least 200 slots,
whose price jumps at least 50% within 75 slots while sitting near that window's
high (a second wave of buyers on a coin with real depth). The bot buys that
pattern at up to 0.5 SOL (the 1%-of-real-reserve per-reply cap binds first),
takes profit at +25% liquidation value over cost, cuts at -20%, and exits after
250 slots regardless.

To clear the minimum bar (>= 0.01 SOL round trip on at least 20 distinct
coins) even if few signals fire in the 6-hour final window, it also makes tiny
0.012 SOL probe round trips on calm, deep curves, paced through the run, until
24 distinct coins are committed. Each probe costs roughly the two curve fees
plus two transaction fees.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the TypeScript types; no
build step, no dependencies). `vendor/makefun-bot.ts` is the kit's SDK shim,
copied byte for byte; all strategy code is in `main.ts`.

## License

MIT, see `LICENSE`.
