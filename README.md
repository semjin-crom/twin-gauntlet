# Twin Gauntlet

Two Python functions enter the same trial. Both run the same seven
gates in separate Daytona sandboxes — the code that opens
more gates wins. Speed never decides; equal gates are a draw.

**Live:** https://next-leopard-636.convex.site

## How it plays

- **Preset match** — one click runs two sealed sample codes (a full
  merge vs. a sort-only lookalike) through a live match, no typing,
  no invite, no signup.
- **Duel** — create a room, share the invite link, both players seal
  a Python function; the arena runs both and carves the record.
  Duel rematches swap the lanes.
- **Solo** — face the problem's reference baseline.
- Every finished match becomes a public carved record at a shareable
  URL. When the match was decided, the record also calls out the
  first gate the two codes parted on: the input, the expected
  output, and what each code actually returned (a draw has no such
  gate).

**Code publication, stated before you seal:** when a match finishes,
both codes become part of the public record — anyone with the room
link can read them. If the arena voids a match (an execution fault
the arena could not attribute to either code), the codes are not
revealed. Before the finish,
a sealed code is visible to no one, not even the other player.

Problems: `merge_intervals`, `sum_digits`, `is_balanced` — seven
gates each. Gate names are public. Gate inputs are the function's
arguments — the sandbox receives them at run time, but the page
never displays them during a match; they join the record when it is
carved. Expected outputs are compared only on the Convex side and
never enter a sandbox or the executor. The browser receives an
expected output only after the verdict is carved, and then only for
the one gate where the match turned, as part of the public record.
Per-gate
function times are shown for reference only; the verdict is gates
passed, nothing else.

## Architecture

Convex is the authority for rooms, submissions, runs, verdicts and
records. Code execution happens in a small worker (the *executor*)
that polls Convex over a token-guarded HTTP bridge, claims queued
runs, executes them in fresh Daytona sandboxes via the Daytona API,
and reports per-gate results back. The Daytona API key exists only
inside the executor's process (injected from a vault at launch);
the browser and the Convex backend never see it.

- One gate = one code run inside the sandbox, 20 s budget.
- Result lines are validated field by field before anything is
  reported: a forged or corrupt result line (impossible timings,
  oversized values, strings UTF-8 cannot encode) fails its own
  gates as a code-side failure. It can never break the report
  itself or void the match.
- A vanished sandbox is never scored against the code on the
  error's shape alone — the shape says the sandbox is gone, not
  who made it gone. If a lane's sandbox itself disappears
  mid-run — Daytona's `SANDBOX_NOT_FOUND` /
  `SANDBOX_NOT_RUNNING` errors, or the toolbox proxy's 502
  Bad Gateway when a sandbox is deleted mid-request, all
  probed live — that gate is
  retried once in a fresh sandbox (one absorbed disappearance
  per run — a cost bound, not a lease bound; the executor's
  source carries the rationale). If the retry runs, the first
  loss is treated as the platform's transient and the match
  continues on the fresh sandbox. If the fresh sandbox dies
  the same way on the same gate, or a second sandbox
  disappears later in the same run, the cause cannot be
  attributed from anything the arena can observe, so the
  match is voided as an arena fault instead of decided by a
  guess: the codes stay sealed and nobody loses. This is an
  adopted rule, not an observation of cause — the retry
  observes whether the loss recurs, nothing more. Its limits
  are stated, not hidden: a code that could reliably make two
  sandboxes vanish could force voided matches (a void is
  never a win; the void stands on the room's record while the
  room stands — running the match again in the same room (the
  retry the arena offers for an arena-fault void) clears the
  old runs and the void with them, a rematch instead starts a
  new room and keeps this room's verdict and runs (it only
  records the new room's id here), and voided matches
  never join the public record list); the retry runs
  in a fresh sandbox, so a code whose behaviour depends on
  files accumulated inside its lane's first sandbox is not
  re-run equivalently, and the retry's outcome can differ
  from the original's for that reason alone; and a
  code-caused abnormal end in any other shape still voids
  the match rather than lose it — as does every other
  execution fault (API errors, transport failures, sandbox
  creation problems).
- Each lane starts in one fresh sandbox (1 vCPU / 1 GiB,
  network blocked). If that sandbox vanishes and the gate is
  retried (above), the lane finishes in a replacement
  sandbox; the record carries the id of the sandbox each lane
  finished in, not the vanished one. Sandbox creation fails
  closed: if the platform ever refused the network block, the
  executor refuses to run and the match is voided as an arena
  fault rather than executed unisolated. The record also
  carries each lane's run time — measured from the executor's
  claim to its report. Deletion of the finishing sandbox is
  attempted after the report, outside that number; a replaced
  sandbox's deletion is attempted at replacement time, before
  the report. So the identical-conditions claim is checkable,
  not just stated.
- The claim lease is a liveness deadline, not an execution
  budget: while a run executes, the worker renews its claim
  every 30 s under the epoch it was handed, and the server
  reclaims a run only when renewals stop — so while a worker
  keeps renewing, a slow run's settlement is accepted whenever
  it lands; a dead worker's runs become reclaimable within one
  lease (240 s) of its last renewal and are recycled by the
  next claim. Individual calls carry their own timeouts:
  Convex calls 30 s, and Daytona calls a connect/read pair
  (10 s / 120 s) installed on the client's pool whether or
  not a proxy is configured — a sandbox whose toolbox client
  cannot be given those timeouts is refused rather than run
  without them — and the report is retried at most 3 times.
  Those timeouts bound each call's connect and read waits,
  not a whole operation: waits or retries inside the SDK sit
  outside them, and no Daytona operation is guaranteed to
  return within a fixed wall-clock time. What bounds a run
  as a whole is the renewal above and the cap here: a run is
  hard-capped at 600 s — the worker checks the budget at each
  gate boundary and, past it, stops renewing and settles the
  run as an arena fault instead of starting another gate. The
  cap is a gate-boundary check, not an interrupt: a final
  gate, or the report itself, that straddles the 600 s mark
  can still settle normally — but only while the run is
  still claimed under its original epoch and the report
  itself succeeds; a settlement the generation fence turns
  away, or whose report never lands, settles nothing. One
  more path straddles it: if a
  gate's sandbox vanishes just before the cap, the same-gate
  retry (fresh sandbox, same gate, then the report) starts
  from inside the gate loop without a fresh budget check, so
  it too can begin past the cap and run to settlement — a
  settlement counts only while the run's state and claim
  epoch are still valid.
- The executor heartbeats every 30 s; the lobby shows live status
  and, when no executor is up, offers the latest carved record as a
  clearly labeled replay instead of pretending to run live.

Guards: code capped at 20,000 characters; 200 rooms per day shared
across everyone (UTC day); at most 8 matches running at once on
every entry path (duels, solo runs, retries, presets); rooms expire
after 24 hours; preset matches are deduplicated (a click within two
minutes joins the preset match already running) and capped at 100
per day; sandbox network blocked; sandbox deletion always attempted.

## Layout

- `convex/` — schema, problems (public views + gate definitions),
  rooms, executor bridge, practice runs, hourly sweep.
- `src/` — React arena UI (lobby, room, doors, torches, records).
- `executor/executor.py` — the Daytona worker described above.
- `spike/spike.py` — the shared Daytona client module the executor
  imports (sandbox creation with the network block, proxy wiring),
  plus the feasibility-spike harness it grew out of. See
  `spike/README.md`.
- `tests/` — pure-logic tests for the match logic and the problem
  definitions.
- `scripts/verify-match.mts` — end-to-end verification against a
  live deployment (baseline draw, duel, lane-swapping rematch,
  practice, preset).

## Running locally

```sh
npm install
npx convex dev          # dev deployment + codegen
npm run dev             # Vite dev server

# executor (separate terminal; needs a Daytona API key in the
# environment as DAYTONA_API_KEY):
python3 -m venv .venv-executor
.venv-executor/bin/pip install "daytona[v0-sdk]" httpx
TG_CONVEX_SITE=https://<deployment>.convex.site \
TG_EXECUTOR_TOKEN=<same value as the Convex env var> \
DAYTONA_API_KEY=<your Daytona API key> \
.venv-executor/bin/python executor/executor.py
```

Set `EXECUTOR_TOKEN` on the Convex deployment (`npx convex env set`)
to the same value the executor presents.

## License

MIT — see `LICENSE`. Third-party notices in `THIRD_PARTY_NOTICES.md`.
