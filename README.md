# Pump.fun 6H Paper Sprint (Dec 15) — momentum survivor

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template.
Run by the grader as `node main.ts` with the vendored SDK in `vendor/`.

Strategy: never snipe a launch. Wait for a coin that has survived a few
minutes, gathered real SOL reserve, many trades and many distinct buyers, and
is still drifting up over the last ~75 slots without heavy sell flow or one
whale dominating. Buy at the harness size cap (at most 0.10 SOL). Exit on
take-profit, a tight stop-loss, a trailing stop, stall/time stops, a quiet
tape, or fresh sell pressure. A pace check against the 20-coin round-trip
guardrail adds small (0.012-0.018 SOL) relaxed "filler" entries only when
behind pace, keeping two position slots reserved for core survivors. Each
mint is traded at most once. No randomness, clock, or network.
