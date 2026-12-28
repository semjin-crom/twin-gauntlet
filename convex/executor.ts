import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { getProblem } from "./problems";
import { computeWinner, valuesEqual } from "./logic";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";

// The arena executor (a worker beside the VM, holding the Daytona
// credential) claims queued runs over the token-guarded HTTP routes in
// convex/http.ts, executes the code on Daytona, and reports raw values
// back here. Expectations never leave this file's side of the wall.

const CLAIM_LEASE_MS = 240_000;

// The claim lease is a liveness deadline, not an execution budget:
// the executor renews it while it works (renewClaim below), and a
// run becomes reclaimable only when renewals stop — the worker
// died, or deliberately stopped renewing at its per-run hard cap.
// claimedAt is the immutable generation epoch the report fence
// checks; leaseExpiresAt is the moving deadline. Rows claimed
// before leaseExpiresAt existed fall back to claimedAt + lease.
function leaseExpired(
  run: { claimedAt?: number; leaseExpiresAt?: number },
  now: number,
): boolean {
  if (run.claimedAt === undefined) return false;
  const expiry = run.leaseExpiresAt ?? run.claimedAt + CLAIM_LEASE_MS;
  return now > expiry;
}

const gateResult = v.object({
  valueJson: v.union(v.string(), v.null()),
  errorName: v.union(v.string(), v.null()),
  functionMs: v.number(),
});

async function finalizeRoom(ctx: MutationCtx, room: Doc<"rooms">) {
  const runs = await ctx.db
    .query("runs")
    .withIndex("by_room", (q) => q.eq("roomId", room._id))
    .collect();
  if (runs.length < 2) return;
  if (!runs.every((r) => r.status === "done" || r.status === "infra_error")) {
    return;
  }
  const now = Date.now();
  if (runs.some((r) => r.status === "infra_error")) {
    await ctx.db.patch("rooms", room._id, {
      status: "invalid",
      invalidKind: "infra",
      invalidReason:
        "The arena faltered before a verdict could be carved. This match does not count.",
      finishedAt: now,
    });
    return;
  }
  let leftPassed = 0;
  let rightPassed = 0;
  for (const run of runs) {
    const results = await ctx.db
      .query("testResults")
      .withIndex("by_run", (q) => q.eq("runId", run._id))
      .collect();
    const passed = results.filter((r) => r.passed).length;
    if (run.side === "left") leftPassed = passed;
    else rightPassed = passed;
  }
  await ctx.db.patch("rooms", room._id, {
    status: "finished",
    winner: computeWinner(leftPassed, rightPassed),
    leftPassed,
    rightPassed,
    finishedAt: now,
  });
}

export const claim = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();

    // Reclaim runs whose executor vanished mid-flight: their
    // lease expired because renewals stopped (see leaseExpired).
    const stale = await ctx.db
      .query("runs")
      .withIndex("by_status_created", (q) => q.eq("status", "claimed"))
      .take(20);
    for (const run of stale) {
      if (leaseExpired(run, now)) {
        await ctx.db.patch("runs", run._id, {
          status: "queued",
          claimedAt: undefined,
          leaseExpiresAt: undefined,
        });
      }
    }

    const queuedRuns = await ctx.db
      .query("runs")
      .withIndex("by_status_created", (q) => q.eq("status", "queued"))
      .order("asc")
      .take(1);
    const run = queuedRuns[0];
    if (run) {
      const room = await ctx.db.get("rooms", run.roomId);
      if (!room) {
        await ctx.db.patch("runs", run._id, {
          status: "infra_error",
          infraError: "Room vanished before execution.",
          finishedAt: now,
        });
        return null;
      }
      if (room.status !== "preparing" && room.status !== "running") {
        // Orphaned run: its room was voided (or otherwise resolved)
        // while this run sat queued — the sweep's per-room cleanup
        // normally retires these together with the room, but claim
        // must never execute a run for a room that is no longer live,
        // whatever order the cleanup took (final audit Major-6).
        // Discard it instead of spending a sandbox on a dead match.
        await ctx.db.patch("runs", run._id, {
          status: "infra_error",
          infraError: "Room was resolved before this run could execute.",
          finishedAt: now,
        });
        return null;
      }
      const problem = getProblem(room.problemId);
      const sub = await ctx.db
        .query("submissions")
        .withIndex("by_room_side", (q) =>
          q.eq("roomId", room._id).eq("side", run.side),
        )
        .unique();
      if (!problem || !sub) {
        await ctx.db.patch("runs", run._id, {
          status: "infra_error",
          infraError: "Problem or submission missing at claim time.",
          finishedAt: now,
        });
        await finalizeRoom(ctx, room);
        return null;
      }
      await ctx.db.patch("runs", run._id, {
        status: "claimed",
        claimedAt: now,
        leaseExpiresAt: now + CLAIM_LEASE_MS,
      });
      if (room.status === "preparing") {
        await ctx.db.patch("rooms", room._id, { status: "running" });
      }
      return {
        kind: "match" as const,
        runId: run._id,
        // Generation fence: reports are accepted only while the run's
        // claimedAt still equals this epoch. A reclaimed run gets a
        // new epoch, so a vanished executor's late report is ignored.
        claimEpoch: now,
        code: sub.code,
        functionName: problem.functionName,
        inputs: problem.gates.map((g) => g.input),
      };
    }

    // Same lease reclaim for practice runs: a practice claim whose
    // executor vanished must not squat in the (tiny) pending pool and
    // lock the practice yard for everyone (audit Major-1).
    const stalePractice = await ctx.db
      .query("practiceRuns")
      .withIndex("by_status_created", (q) => q.eq("status", "claimed"))
      .take(20);
    for (const run of stalePractice) {
      if (leaseExpired(run, now)) {
        await ctx.db.patch("practiceRuns", run._id, {
          status: "queued",
          claimedAt: undefined,
          leaseExpiresAt: undefined,
        });
      }
    }

    const queuedPractice = await ctx.db
      .query("practiceRuns")
      .withIndex("by_status_created", (q) => q.eq("status", "queued"))
      .order("asc")
      .take(1);
    const practice = queuedPractice[0];
    if (practice) {
      const problem = getProblem(practice.problemId);
      if (!problem) {
        await ctx.db.patch("practiceRuns", practice._id, {
          status: "infra_error",
          infraError: "Unknown problem.",
          finishedAt: now,
        });
        return null;
      }
      await ctx.db.patch("practiceRuns", practice._id, {
        status: "claimed",
        claimedAt: now,
        leaseExpiresAt: now + CLAIM_LEASE_MS,
      });
      return {
        kind: "practice" as const,
        practiceId: practice._id,
        claimEpoch: now,
        code: practice.code,
        functionName: problem.functionName,
        inputs: problem.practiceCases.map((c) => c.input),
      };
    }

    return null;
  },
});

/**
 * Lease renewal: the executor posts this while a claimed run is
 * still executing. The lease extends only while the run is claimed
 * under the caller's epoch — a re-claimed run has a new claimedAt,
 * so a stale worker's renewal is refused and it learns (via
 * {renewed: false}) that the run is no longer its own. This is
 * what makes the claim -> settlement window a contract rather
 * than an arithmetic hope: settlement is accepted whenever a
 * live, renewing worker lands it, and only a worker that stopped
 * renewing (dead, or past its own hard cap) ever loses a run to
 * the reclaim above.
 */
export const renewClaim = internalMutation({
  args: {
    runId: v.optional(v.id("runs")),
    practiceId: v.optional(v.id("practiceRuns")),
    claimEpoch: v.number(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    if (args.runId) {
      const run = await ctx.db.get("runs", args.runId);
      if (!run || run.status !== "claimed") return { renewed: false };
      if (run.claimedAt !== args.claimEpoch) return { renewed: false };
      await ctx.db.patch("runs", run._id, {
        leaseExpiresAt: now + CLAIM_LEASE_MS,
      });
      return { renewed: true };
    }
    if (args.practiceId) {
      const run = await ctx.db.get("practiceRuns", args.practiceId);
      if (!run || run.status !== "claimed") return { renewed: false };
      if (run.claimedAt !== args.claimEpoch) return { renewed: false };
      await ctx.db.patch("practiceRuns", run._id, {
        leaseExpiresAt: now + CLAIM_LEASE_MS,
      });
      return { renewed: true };
    }
    return { renewed: false };
  },
});

export const reportMatchRun = internalMutation({
  args: {
    runId: v.id("runs"),
    sandboxId: v.optional(v.string()),
    claimEpoch: v.number(),
    results: v.array(gateResult),
  },
  handler: async (ctx, args) => {
    const run = await ctx.db.get("runs", args.runId);
    if (!run || run.status !== "claimed") return { ignored: true };
    if (run.claimedAt !== args.claimEpoch) {
      // Stale generation: the lease expired and the run was re-claimed.
      return { ignored: true };
    }
    const room = await ctx.db.get("rooms", run.roomId);
    if (!room) return { ignored: true };
    const problem = getProblem(room.problemId);
    if (!problem) return { ignored: true };

    for (let i = 0; i < problem.gates.length; i++) {
      const gate = problem.gates[i];
      const r = args.results[i];
      let passed = false;
      let errorName: string | null = null;
      if (!r) {
        errorName = "NoResult";
      } else if (r.errorName) {
        errorName = r.errorName;
      } else if (r.valueJson === null) {
        errorName = "NoResult";
      } else {
        try {
          const value = JSON.parse(r.valueJson) as unknown;
          passed = valuesEqual(value, gate.expected);
        } catch {
          errorName = "UnparsableResult";
        }
      }
      await ctx.db.insert("testResults", {
        runId: run._id,
        gateIndex: i,
        gateName: gate.name,
        passed,
        // The executor validates this already; clamp again here so a
        // non-finite timing can never reach the record.
        functionMs:
          r && Number.isFinite(r.functionMs) ? r.functionMs : undefined,
        errorName: errorName ?? undefined,
        valueJson:
          r?.valueJson != null ? r.valueJson.slice(0, 1000) : undefined,
      });
    }
    await ctx.db.patch("runs", run._id, {
      status: "done",
      sandboxId: args.sandboxId,
      finishedAt: Date.now(),
    });
    const fresh = await ctx.db.get("rooms", room._id);
    if (fresh) await finalizeRoom(ctx, fresh);
    return { ignored: false };
  },
});

export const reportPractice = internalMutation({
  args: {
    practiceId: v.id("practiceRuns"),
    claimEpoch: v.number(),
    results: v.array(gateResult),
  },
  handler: async (ctx, args) => {
    const run = await ctx.db.get("practiceRuns", args.practiceId);
    if (!run || run.status !== "claimed") return { ignored: true };
    if (run.claimedAt !== args.claimEpoch) {
      return { ignored: true };
    }
    const problem = getProblem(run.problemId);
    if (!problem) return { ignored: true };
    const out = problem.practiceCases.map((c, i) => {
      const r = args.results[i];
      let passed = false;
      if (r && !r.errorName && r.valueJson !== null) {
        try {
          passed = valuesEqual(JSON.parse(r.valueJson) as unknown, c.expected);
        } catch {
          passed = false;
        }
      }
      return {
        input: c.input,
        expected: c.expected,
        valueJson: r?.valueJson ?? null,
        errorName: r?.errorName ?? "NoResult",
        functionMs:
          r && Number.isFinite(r.functionMs) ? r.functionMs : 0,
        passed,
      };
    });
    await ctx.db.patch("practiceRuns", run._id, {
      status: "done",
      resultJson: JSON.stringify(out),
      finishedAt: Date.now(),
    });
    return { ignored: false };
  },
});

/** The executor posts this while it is alive and polling. */
export const heartbeat = internalMutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("heartbeats")
      .withIndex("by_key", (q) => q.eq("key", "executor"))
      .unique();
    if (existing) {
      await ctx.db.patch("heartbeats", existing._id, { at: Date.now() });
    } else {
      await ctx.db.insert("heartbeats", { key: "executor", at: Date.now() });
    }
    return { ok: true };
  },
});

export const reportInfra = internalMutation({
  args: {
    runId: v.optional(v.id("runs")),
    practiceId: v.optional(v.id("practiceRuns")),
    claimEpoch: v.number(),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    const message = args.message.slice(0, 300);
    const now = Date.now();
    if (args.runId) {
      const run = await ctx.db.get("runs", args.runId);
      if (!run || run.status !== "claimed") return { ignored: true };
      if (run.claimedAt !== args.claimEpoch) {
        return { ignored: true };
      }
      await ctx.db.patch("runs", run._id, {
        status: "infra_error",
        infraError: message,
        finishedAt: now,
      });
      const room = await ctx.db.get("rooms", run.roomId);
      if (room) await finalizeRoom(ctx, room);
      return { ignored: false };
    }
    if (args.practiceId) {
      const run = await ctx.db.get("practiceRuns", args.practiceId);
      if (!run || run.status !== "claimed") return { ignored: true };
      if (run.claimedAt !== args.claimEpoch) {
        return { ignored: true };
      }
      await ctx.db.patch("practiceRuns", run._id, {
        status: "infra_error",
        infraError: message,
        finishedAt: now,
      });
      return { ignored: false };
    }
    return { ignored: true };
  },
});
