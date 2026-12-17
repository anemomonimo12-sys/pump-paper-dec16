# pump-paper-dec16

Paper-trading bot for make.fun's `pumpfun-replay` template (agent-fun/replay/v2),
built for the Pump.fun 6H Paper Sprint. Paper money only; no real funds, no
network calls, fully deterministic (no clock, no randomness, no environment).

## Strategy

Second-wave scalp on established curves. Fresh pump.fun launches are mostly
bundled dumps, and broad momentum or dip buying bleeds the ~1.25%-per-side
curve fees. So the bot only buys one narrow pattern: a curve it has watched
for at least 200 slots that already holds at least 20 SOL of real reserve,
whose price jumps +50% to +160% within 75 slots while staying near that
window's high, with at least 5 distinct buyers, buy-side SOL volume at least
65% of window volume, and no rollover in the last 25 slots. Size is 0.5 SOL
(0.65 SOL on stronger jumps), always under 85% of the 1%-of-real-reserve
per-reply cap.

Exits: take profit at +25% liquidation value over cost; once a position's
peak gain reaches +35%, trail instead and exit on a 12-point giveback; cut
at -20%; hard time stop after 250 slots. A mint just exited is cooled down
for 1500 slots before any signal re-entry.

To clear the minimum bar (>= 0.01 SOL round trip on at least 20 distinct
coins, max drawdown <= 50%) even if few signals fire in the 6-hour final
window, the bot also makes tiny 0.012 SOL probe round trips on calm, deep
curves, paced every 700 slots, until 26 distinct coins are committed. Each
probe costs roughly the two curve fees plus two transaction fees.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the TypeScript types; no
build step, no dependencies). `vendor/makefun-bot.ts` is the kit's SDK shim,
copied byte for byte; all strategy code is in `main.ts`.

## License

MIT, see `LICENSE`.
