# Build Break — Week 4

- **App name:** Twin Gauntlet
- **Live URL:** https://next-leopard-636.convex.site
- **Public GitHub repo:** https://github.com/semjin-crom/twin-gauntlet
- **Partner stack:** convex, daytona

## One-line summary

Two Python codes run the same seven gates in separate Daytona sandboxes. More gates opened wins.

## What it does

Twin Gauntlet is a code-duel arena. Two Python functions take on
the same problem; each runs the same seven gates in its own
fresh Daytona sandbox (1 vCPU / 1 GiB, network blocked, deleted
after the run). The code that opens more gates wins — speed is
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
  reveals nothing). The record names both Daytona sandbox ids and
  each lane's run time — measured from the executor's claim to its
  report, deletion after the report — so the identical-conditions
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
- **Daytona** runs the code: one fresh sandbox per lane per match,
  created, executed and deleted by a small worker that bridges
  Convex and the Daytona API. Sandbox creation fails closed — if
  the network block were ever refused, the worker refuses to run
  the code. The Daytona key never reaches the browser or the
  Convex backend.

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
