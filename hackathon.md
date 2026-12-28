# Build Break — Week 4

- **App name:** Twin Gauntlet
- **Live URL:** https://next-leopard-636.convex.site
- **Public GitHub repo:** https://github.com/semjin-crom/twin-gauntlet
- **Partner stack:** convex, daytona

## One-line summary

Play 20 Questions' sterner cousin: two Python codes run the same seven hidden gates in separate Daytona sandboxes, and the gates decide.

## What it does

Twin Gauntlet is a code-duel arena. Two Python functions take on
the same problem; each runs the same seven hidden gates in its own
fresh Daytona sandbox (1 vCPU / 1 GiB, network blocked, deleted
after the run). The code that opens more gates wins — speed is
shown for reference only and never decides; equal gates are a draw.

- **Preset match:** one click from the lobby runs two sealed sample
  codes (a full merge vs. a sort-only lookalike on Merge intervals)
  through a complete live match — no typing, no invite, no signup.
- **Duels and solo runs:** create a room, share the invite link, or
  face the reference baseline alone. Rematches swap the lanes.
- **Carved records:** every finished match is a public record at a
  shareable URL. The record names both Daytona sandbox ids and each
  lane's whole-run time, so the identical-conditions claim is
  checkable, and it calls out the gate where the match turned —
  the input, the expected output, and what each code actually
  returned.
- If the execution worker is down, the lobby says so and offers the
  latest carved record as a clearly labeled replay rather than a
  fake live run.

## How the partners are used

- **Convex** is the authority: rooms, sealed submissions, run
  queue, verdicts, public records, and the static hosting for the
  React front end. An hourly sweep expires stale rooms and starts
  queued matches.
- **Daytona** runs the code: one fresh sandbox per lane per match,
  created, executed and deleted by a small worker that bridges
  Convex and the Daytona API. The Daytona key never reaches the
  browser or the Convex backend.
