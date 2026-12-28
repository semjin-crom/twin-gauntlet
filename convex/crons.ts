import { cronJobs } from "convex/server";
import { internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { MAX_ACTIVE_MATCHES, startMatch } from "./rooms";

// Hourly sweep: expire rooms that never started, void matches whose
// executor disappeared, and start sealed matches that waited out a
// busy-arena moment in submitCode.
export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();

    const waiting = await ctx.db
      .query("rooms")
      .withIndex("by_status_created", (q) => q.eq("status", "waiting"))
      .take(100);
    let startedCount = 0;
    for (const room of waiting) {
      if (room.expiresAt < now) {
        await ctx.db.patch("rooms", room._id, {
          status: "invalid",
          invalidKind: "expired",
          invalidReason: "The room expired before the match began.",
          finishedAt: now,
        });
        continue;
      }
      // A duel room with both codes sealed but never started (busy arena
      // at submit time) starts here once a slot is free.
      const subs = await ctx.db
        .query("submissions")
        .withIndex("by_room", (q) => q.eq("roomId", room._id))
        .collect();
      if (subs.length >= 2 && startedCount < 2) {
        const preparing = await ctx.db
          .query("rooms")
          .withIndex("by_status_created", (q) => q.eq("status", "preparing"))
          .take(MAX_ACTIVE_MATCHES + 1);
        const running = await ctx.db
          .query("rooms")
          .withIndex("by_status_created", (q) => q.eq("status", "running"))
          .take(MAX_ACTIVE_MATCHES + 1);
        if (preparing.length + running.length < MAX_ACTIVE_MATCHES) {
          await startMatch(ctx, room);
          startedCount++;
        }
      }
    }

    // Runs claimed long ago and never reported: the executor is gone.
    // (The claim lease in executor.claim normally recycles these first;
    // this is the backstop that voids the match honestly.)
    const claimed = await ctx.db
      .query("runs")
      .withIndex("by_status_created", (q) => q.eq("status", "claimed"))
      .take(50);
    for (const run of claimed) {
      if (run.claimedAt !== undefined && now - run.claimedAt > 30 * 60 * 1000) {
        await ctx.db.patch("runs", run._id, {
          status: "infra_error",
          infraError: "Executor never reported back.",
          finishedAt: now,
        });
        const room = await ctx.db.get("rooms", run.roomId);
        if (room && (room.status === "preparing" || room.status === "running")) {
          // Retire the room's other unfinished runs in the same
          // pass: voiding the room alone used to strand a queued
          // sibling, which a later claim could then pick up and
          // execute for a match that no longer exists (final audit
          // Major-6). The claim-side status check is the second
          // lock; this cleanup keeps the record itself consistent.
          const siblings = await ctx.db
            .query("runs")
            .withIndex("by_room", (q) => q.eq("roomId", room._id))
            .collect();
          for (const sibling of siblings) {
            if (sibling.status === "queued" || sibling.status === "claimed") {
              await ctx.db.patch("runs", sibling._id, {
                status: "infra_error",
                infraError: "Match voided by the arena sweep.",
                finishedAt: now,
              });
            }
          }
          await ctx.db.patch("rooms", room._id, {
            status: "invalid",
            invalidKind: "infra",
            invalidReason:
              "The arena faltered before a verdict could be carved. This match does not count.",
            finishedAt: now,
          });
        }
      }
    }

    // Matches that started long ago and never resolved — including
    // rooms whose runs were never even claimed (the executor was away
    // when the match started). A real match resolves in minutes; after
    // 30 minutes the room is voided honestly instead of holding its
    // arena slot forever (audit Major-6).
    for (const status of ["preparing", "running"] as const) {
      const stuck = await ctx.db
        .query("rooms")
        .withIndex("by_status_created", (q) => q.eq("status", status))
        .take(50);
      for (const room of stuck) {
        if (
          room.startedAt !== undefined &&
          now - room.startedAt > 30 * 60 * 1000
        ) {
          const runs = await ctx.db
            .query("runs")
            .withIndex("by_room", (q) => q.eq("roomId", room._id))
            .collect();
          for (const run of runs) {
            if (run.status === "queued" || run.status === "claimed") {
              await ctx.db.patch("runs", run._id, {
                status: "infra_error",
                infraError: "Match voided by the arena sweep.",
                finishedAt: now,
              });
            }
          }
          await ctx.db.patch("rooms", room._id, {
            status: "invalid",
            invalidKind: "infra",
            invalidReason:
              "The arena faltered before a verdict could be carved. This match does not count.",
            finishedAt: now,
          });
        }
      }
    }

    // Practice claims get the same backstop (the claim lease normally
    // recycles them first): a vanished executor must not squat in the
    // pending pool and lock the practice yard (audit Major-1).
    const claimedPractice = await ctx.db
      .query("practiceRuns")
      .withIndex("by_status_created", (q) => q.eq("status", "claimed"))
      .take(50);
    for (const run of claimedPractice) {
      if (run.claimedAt !== undefined && now - run.claimedAt > 30 * 60 * 1000) {
        await ctx.db.patch("practiceRuns", run._id, {
          status: "infra_error",
          infraError: "Executor never reported back.",
          finishedAt: now,
        });
      }
    }
  },
});

const crons = cronJobs();
crons.hourly("arena-sweep", { minuteUTC: 17 }, internal.crons.sweep, {});
export default crons;
