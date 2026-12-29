# Build Break — Week 4

- **App name:** Twin Gauntlet
- **Live URL:** https://next-leopard-636.convex.site
- **Public GitHub repo:** https://github.com/semjin-crom/twin-gauntlet
- **Partner stack:** convex, daytona

## One-line summary

Two Python codes run the same seven gates in separate Daytona sandboxes. More gates opened wins.

## What it does

Twin Gauntlet is a code-duel arena. Two Python functions take on
the same problem; each runs the same seven gates starting in
its own fresh Daytona sandbox (1 vCPU / 1 GiB, network blocked).
If a sandbox vanishes mid-run, its lane finishes in a
replacement sandbox; sandbox deletion is attempted as a match
resolves (the finishing sandbox after its report; a replaced
sandbox when it is replaced). The code that opens more gates wins — speed is
shown for reference only and never decides; equal gates are a draw.

- **Preset match:** one click from the lobby runs two sealed sample
  codes (a full merge vs. a sort-only lookalike on Merge intervals)
  through a complete live match — no typing, no invite, no signup.
- **Duels and solo runs:** create a room, share the invite link, or
  face the reference baseline alone. Duel rematches swap the lanes,
  so the second match is not a replay of the first.
- **Carved records:** every finished match is a public record at a
  shareable URL, including both codes (publication is stated on the
  sealing screen before anyone submits; a match the arena voids
  reveals nothing). The record names the Daytona sandbox id each
  lane finished in and each lane's run time — measured from the
  executor's claim to its report; the finishing sandbox's deletion
  is attempted after the report, and a replaced sandbox's deletion
  is attempted when it is replaced — so the identical-conditions
  claim is checkable. When the match was decided, it also calls out
  the first gate the two codes parted on: the input, the expected
  output, and what each code actually returned.
- If the execution worker is down, the lobby says so and offers the
  latest carved record as a clearly labeled replay rather than a
  fake live run.

Gate inputs are the functions' arguments: the sandbox receives
them, the page never displays them during a match, and they join
the record when it is carved. Expected outputs are compared only
inside Convex and never enter a sandbox or the executor.

## How the partners are used

- **Convex** is the authority: rooms, sealed submissions, run
  queue, verdicts, public records, and the static hosting for the
  React front end. An hourly sweep expires stale rooms, starts
  queued matches, and voids matches whose executor never reported.
- **Daytona** runs the code: each lane starts in one fresh
  sandbox per match, created and executed by a small
  worker that bridges Convex and the Daytona API and attempts
  each sandbox's deletion when its lane is done; if a sandbox
  vanishes and its gate is retried, the lane finishes in a
  replacement sandbox and the record names the replacement.
  The worker's claim lease renews while it works — every 30 s,
  under the claim's epoch — so a slow run is never reclaimed
  out from under a live worker; a run is hard-capped at 600 s
  — checked at each gate boundary, past which the worker
  settles it as an arena fault instead of starting another
  gate (the cap is a gate-boundary check, not an interrupt:
  a gate or report already in flight at the cap can still
  land — and can settle only while the run is still claimed
  under its original epoch and the report itself succeeds —
  and the same-gate retry after a disappearance starts from
  inside the gate loop without a fresh budget check, so it
  can begin just past the cap too — either way a run can
  settle normally just past it, on those same conditions)
  — and a worker
  that dies outright leaves runs that
  become reclaimable within one lease of the last renewal.
  Sandbox creation fails closed — if the network block were
  ever refused, the worker refuses to run the code. The
  Daytona key never reaches the browser or the Convex backend.
  A vanished sandbox is never scored against the code on the
  error's shape alone: if a lane's sandbox itself disappears
  mid-run (Daytona's `SANDBOX_NOT_FOUND` /
  `SANDBOX_NOT_RUNNING` errors, or the toolbox proxy's 502
  Bad Gateway when a sandbox is deleted mid-request — all
  probed live), that gate is
  retried once in a fresh sandbox — one absorbed disappearance
  per run, a cost bound the worker sets for itself. If the retry
  runs, the loss is treated as the platform's transient and
  the match continues. If the fresh sandbox dies the same way
  on the same gate, or a second sandbox disappears later in
  the same run, the cause cannot be attributed from anything
  the arena can observe, so the match is voided as an arena
  fault: the codes stay sealed and nobody loses. That is an
  adopted rule, not an observation of cause — the retry
  observes whether the loss recurs, nothing more. Known
  limits: a code that could reliably make two sandboxes
  vanish could force voided matches (a void is never a win;
  the void stands on the room's record while the room stands —
  running the match again in the same room (the retry the
  arena offers for an arena-fault void) clears the old runs
  and the void with them, a rematch instead starts a new room
  and keeps this room's verdict and runs (it only records the
  new room's id here), and voided matches never join
  the public record list); the retry runs in a fresh
  sandbox, so code whose behaviour depends on files
  accumulated inside its first sandbox is not re-run
  equivalently; and a code-caused abnormal end in any other
  shape still voids the match rather than lose it, as does
  every other execution fault.

## Build log

- **2026-12-28 — Feasibility spike.** Measured Daytona sandbox
  creation / execution / deletion and the noise floor of in-sandbox
  timing: identical code on both sides differed by as much as real
  skill gaps, so speed was excluded from the verdict by measurement,
  not by taste. Evidence: `spike/spike.py`, `spike/README.md`.
- **2026-12-28 — Arena v1.** Core loop (rooms, sealing, gate-by-gate
  Daytona runs, carved records, rematch) built and verified end to
  end against the development deployment with live matches.
  Evidence: `scripts/verify-match.mts`.
- **2026-12-28 — Production launch.** Production deployment
  (`next-leopard-636`, the live URL above) with the executor running
  as a supervised service; unauthenticated end-to-end verification
  over the public API (baseline draw, duel, rematch, practice,
  preset 7–2 with sandbox ids on the record). Evidence:
  `executor/run-prod.sh`, `scripts/verify-match.mts`.
- **2026-12-28 — Pre-submission audit fixes.** An adversarial audit
  of the whole submission package found, and this build fixed: the
  sandbox module missing from this repo (now `spike/`), result
  forgery paths that could void a losing match (marked result
  lines, field validation, report retries), the code-publication
  rule (stated before sealing; finished matches only), the
  8-match cap now enforced on every entry path, practice/claim
  lease recovery, preset-match throttling, and the duel rematch
  lane swap this file previously claimed before it existed.
- **2026-12-28 — Diff-audit follow-up.** A closure re-audit found
  one sibling of the forgery paths above still open: a forged
  result line whose `error` field carried a lone UTF-16 surrogate
  made the worker's own report fail to encode, stranding the run
  until the sweep voided the match. Result-line string fields are
  now checked for UTF-8 encodability (an unrepresentable field
  fails its own gates), and the report transport sanitizes every
  payload string as a second barrier; the path is verified closed
  against the live production deployment. The same entry states
  the abnormal-end classification limit recorded under "How the
  partners are used": measured shapes only, not proven
  exhaustive.
- **2026-12-28 — Diff-audit conditions (late-arriving review).**
  One of the diff audit's review seats returned a conditional Go
  with two conditions, both now implemented. (1) Attribution of a vanished
  sandbox is decided by a fresh-sandbox retry of the gate, as
  described under "How the partners are used" — an error's shape
  alone no longer scores a run as the code's failure. (This
  entry originally closed with the stronger claim that a
  platform-side loss is not counted against submitted code;
  the final-confirmation follow-up below records why that
  stated the rule more strongly than the implementation
  warrants, and how the rule was tightened.)
  (2) Preset-match dedupe no longer scans a window of recent
  rooms: a single pointer row names the in-flight preset room,
  so the dedupe holds no matter how many other rooms were
  created since (the previous take(100) scan could be
  overflowed).
- **2026-12-28 — Final-confirmation follow-up.** The closure
  audit of the items above closed the surrogate path, the
  preset dedupe and the lobby wording, but found the retry
  had brought a regression of its own: with a retry available
  on every gate, a run's worst case could exceed the worker's
  240-second claim lease, stranding its report behind the
  generation fence until the sweep voided the match — the
  same family of path the audits had closed twice before.
  The retry is now capped at one absorbed disappearance per
  run, which bounds a run at eight code runs (160 seconds)
  plus two sandbox creations, inside the lease; the bound is
  exercised by a fake-sandbox drive of the worker and by live
  matches whose sandboxes are deleted from outside mid-run.
  The same audit's late-arriving review set the second
  condition implemented here: a disappearance the retry
  cannot resolve is no longer scored as the code's failure
  at all — the match is voided as an arena fault instead,
  with the known limit (a code that could reliably make two
  sandboxes vanish could force voids; a void is never a win)
  stated under "How the partners are used". The record's
  sandbox wording now also matches what a retried lane
  actually does.
- **2026-12-29 — Diff-confirmation follow-up.** The closure
  audit of the entry above accepted the retry cap as a bound
  on call counts but not as the wall-clock guarantee the
  entry claimed: creation had no deadline, the report's own
  retries sat outside the arithmetic, and a composite
  pathology (repeated full-timeout hangs) could still push
  claim-to-settlement past the 240-second lease. The lease is
  now a liveness deadline instead of an execution budget:
  the worker renews its claim every 30 s under the epoch it
  was handed, the server reclaims a run only when renewals
  stop, and individual calls carry their own timeouts (Convex
  calls 30 s, Daytona calls a connect/read pair on the
  client's pool — per-call connect and read waits, not a
  deadline for a whole operation — and the report
  retried at most 3 times), with a 600-second per-run hard
  cap past which the worker settles the run as an arena fault
  rather than hold the claim. The report route now also
  returns the fence's verdict, so the worker's log can tell a
  landed settlement from a fenced one. The same audit's
  wording qualifications are applied throughout this file
  and the README (the scope of "voids are on the record",
  deletion as an attempt, the unattributable-fault phrasing),
  and the error classification was tightened to the measured
  shapes: a disappearance is tested before a timeout, the
  platform timeout is recognised by its status attribute, its
  daemon error code, or its measured "(408)" string prefix
  rather than loose substrings, and the 502 shape
  requires its measured exception type or status alongside
  the Bad Gateway text.
- **2026-12-29 — Final diff-confirmation follow-up.** The
  closure audit of the entry above returned a conditional go
  with four small conditions, all now closed. (1) A factual
  error is corrected wherever it appeared (README, this file,
  the worker's source): running a match again does not happen
  by rematch — a rematch starts a new room and leaves the old
  room's verdict and runs; what clears a voided room's old runs is the
  same-room retry the arena offers for an arena-fault void.
  (2) The per-call timeouts on Daytona calls are now
  installed on every route in code, not just in prose: the
  pool timeout is installed whether or not a proxy is
  configured, a failed toolbox patch is reported instead of
  swallowed, and the worker refuses a sandbox whose toolbox
  client it could not patch rather than run it without them.
  (3) The remaining
  absolutes are qualified to match the code: the finishing
  sandbox's deletion is attempted (not asserted), the worker's
  stale lease-arithmetic comments now describe the renewal
  contract, and the 600-second cap is stated as the
  gate-boundary check it is — a gate or report in flight at
  the cap can still land, on the settlement conditions the
  cap's own statement carries. (4) The classification's
  documented widths now match the implementation: the
  "(408)"
  mark is anchored to the start of the exception's own string
  form (a prefix, as documented, not a substring anywhere in
  the text), and the sandbox-gone matcher's platform shape
  requires an HTTP status, with the wider module-based branch
  removed; every measured shape was re-probed live after the
  tightening and still reaches its branch. The matchers
  remain heuristics over the exception's rendered text —
  substring tests gated on the shapes above, not comparisons
  of structured fields — and the wording now says so.
- **2026-12-29 — Spot-check wording follow-up.** The final
  spot-check of the entry above returned a go from most seats
  and a conditional go from one, whose remaining conditions
  were wording only; all are now applied, with no behaviour
  change. (1) The Daytona timeouts are described as what they
  are — per-call connect/read timeouts bounding each call's
  waits, installed on every route — not as a deadline for a
  whole operation: waits or retries inside the SDK sit
  outside them, and no Daytona operation is guaranteed to
  return within a fixed wall-clock time. (2) The 600-second
  cap's statement now covers the widest path that straddles
  it: the same-gate retry after a disappearance starts from
  inside the gate loop without a fresh budget check, so it
  can begin just past the cap and run to settlement, which
  counts only while the run's state and claim epoch are
  still valid. (3) The error classification is described at
  its actual width: heuristics over the exception's rendered
  text (substring tests gated on the measured shapes), not
  strict comparisons of structured fields. (4) The rematch
  sentence is narrowed to what the code does: a rematch
  keeps the old room's verdict and runs and only records the
  new room's id there.
- **2026-12-29 — Settlement wording qualified.** Two
  settlement phrases that could be read as unconditional —
  "still settles normally" (README) and "still lands"
  (this file, and the worker's contract comment and
  LeaseKeeper docstring) — now carry their conditions in
  the sentence itself, with no behaviour change. A gate or
  report in flight at the 600-second cap can still land,
  and can settle only while the run is still claimed under
  its original epoch and the report itself succeeds; a
  settlement the generation fence turns away, or whose
  report never lands, settles nothing.
