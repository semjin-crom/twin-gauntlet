# Twin Gauntlet

Two Python functions enter the same trial. Both run the same seven
hidden gates in separate Daytona sandboxes — the code that opens
more gates wins. Speed never decides; equal gates are a draw.

**Live:** https://next-leopard-636.convex.site

## How it plays

- **Preset match** — one click runs two sealed sample codes (a full
  merge vs. a sort-only lookalike) through a live match, no typing,
  no invite, no signup.
- **Duel** — create a room, share the invite link, both players seal
  a Python function; the arena runs both and carves the record.
- **Solo** — face the problem's reference baseline.
- Every finished match becomes a public carved record at a shareable
  URL, including the gate where the match turned: the input, the
  expected output, and what each code actually returned.

Problems: `merge_intervals`, `sum_digits`, `is_balanced` — seven
hidden gates each (names public, inputs hidden until the record is
carved). Per-gate function times are shown for reference only; the
verdict is gates passed, nothing else.

## Architecture

Convex is the authority for rooms, submissions, runs, verdicts and
records. Code execution happens in a small worker (the *executor*)
that polls Convex over a token-guarded HTTP bridge, claims queued
runs, executes them in fresh Daytona sandboxes via the Daytona API,
and reports per-gate results back. The Daytona API key exists only
inside the executor's process (injected from a vault at launch);
the browser and the Convex backend never see it.

- One gate = one code run inside the sandbox, 20 s budget.
- Each lane gets one fresh sandbox (1 vCPU / 1 GiB, network blocked),
  deleted immediately after the run. The record carries both sandbox
  ids and each lane's whole-run time, so the identical-conditions
  claim is checkable, not just stated.
- The executor heartbeats every 30 s; the lobby shows live status
  and, when no executor is up, offers the latest carved record as a
  clearly labeled replay instead of pretending to run live.

Guards: code capped at 20,000 characters, 200 rooms per day, at most
8 matches running at once, rooms expire after 24 hours, sandbox
network blocked, sandboxes always deleted.

## Layout

- `convex/` — schema, problems (public views + hidden gates),
  rooms, executor bridge, practice runs, hourly sweep.
- `src/` — React arena UI (lobby, room, doors, torches, records).
- `executor/executor.py` — the Daytona worker described above.
- `tests/` — pure-logic tests for problems and sandbox protocol.
- `scripts/verify-match.mts` — end-to-end verification against a
  live deployment (baseline draw, duel, rematch, practice, preset).

## Running locally

```sh
npm install
npx convex dev          # dev deployment + codegen
npm run dev             # Vite dev server
# executor (needs a Daytona API key in the environment):
TG_CONVEX_SITE=https://<deployment>.convex.site \
TG_EXECUTOR_TOKEN=<same value as the Convex env var> \
python3 executor/executor.py
```

Set `EXECUTOR_TOKEN` on the Convex deployment (`npx convex env set`)
to the same value the executor presents.

## License

MIT — see `LICENSE`. Third-party notices in `THIRD_PARTY_NOTICES.md`.
