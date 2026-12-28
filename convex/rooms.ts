import { mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { getProblem, publicProblem, PRESET_MATCH, PROBLEMS } from "./problems";
import { makeRoomCode, sanitizeName } from "./logic";
import type { Doc, Id } from "./_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "./_generated/server";

export const CODE_MAX = 20000;
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const DAILY_ROOM_CAP = 200;
const MAX_ACTIVE_MATCHES = 8;
export { MAX_ACTIVE_MATCHES };

async function bumpDailyCounter(
  ctx: MutationCtx,
  prefix: string,
): Promise<number> {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${prefix}:${day}`;
  const existing = await ctx.db
    .query("counters")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  if (existing) {
    await ctx.db.patch("counters", existing._id, { count: existing.count + 1 });
    return existing.count + 1;
  }
  await ctx.db.insert("counters", { key, count: 1 });
  return 1;
}

async function getRoomByCode(ctx: MutationCtx | { db: MutationCtx["db"] }, code: string) {
  return await ctx.db
    .query("rooms")
    .withIndex("by_code", (q) => q.eq("code", code.toUpperCase()))
    .unique();
}

async function findFreeRoomCode(
  ctx: { db: DatabaseReader },
): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = makeRoomCode();
    const clash = await ctx.db
      .query("rooms")
      .withIndex("by_code", (q) => q.eq("code", candidate))
      .unique();
    if (!clash) return candidate;
  }
  throw new Error("Could not find a free room code. Try again.");
}

async function activeMatchCount(ctx: { db: DatabaseReader }): Promise<number> {
  const preparing = await ctx.db
    .query("rooms")
    .withIndex("by_status_created", (q) => q.eq("status", "preparing"))
    .take(MAX_ACTIVE_MATCHES + 1);
  const running = await ctx.db
    .query("rooms")
    .withIndex("by_status_created", (q) => q.eq("status", "running"))
    .take(MAX_ACTIVE_MATCHES + 1);
  return preparing.length + running.length;
}

// The executor heartbeats while it polls (see convex/executor.ts).
// Older than this, the arena is treated as away: live matches cannot
// be promised, and the lobby offers a recorded match instead.
const EXECUTOR_FRESH_MS = 90_000;

async function executorUp(ctx: { db: DatabaseReader }): Promise<boolean> {
  const beat = await ctx.db
    .query("heartbeats")
    .withIndex("by_key", (q) => q.eq("key", "executor"))
    .unique();
  return beat !== null && Date.now() - beat.at < EXECUTOR_FRESH_MS;
}

function sideOf(
  room: Doc<"rooms">,
  sessionId: string,
): "left" | "right" | null {
  if (room.hostSessionId === sessionId) return "left";
  if (room.guestSessionId && room.guestSessionId === sessionId) return "right";
  return null;
}

// Session ids the arena itself uses (preset lanes, the solo baseline).
// They are public knowledge — the preset codes ship in the repo — so a
// visitor presenting one must never be treated as that lane's fighter
// (audit Minor: third parties could otherwise rematch/retry preset
// records, or submit as the baseline).
const RESERVED_SESSIONS = new Set(["preset-left", "preset-right", "baseline"]);

function assertOwnSession(sessionId: string) {
  if (RESERVED_SESSIONS.has(sessionId)) throw new Error("Bad session.");
}

/** Create the run rows for both sides and move the room out of waiting. */
export async function startMatch(ctx: MutationCtx, room: Doc<"rooms">) {
  const now = Date.now();
  for (const side of ["left", "right"] as const) {
    await ctx.db.insert("runs", {
      roomId: room._id,
      side,
      status: "queued",
      createdAt: now,
    });
  }
  await ctx.db.patch("rooms", room._id, {
    status: "preparing",
    startedAt: now,
    winner: undefined,
    invalidReason: undefined,
    invalidKind: undefined,
    finishedAt: undefined,
  });
}

export const listProblems = query({
  args: {},
  handler: async () => {
    return PROBLEMS.map(publicProblem);
  },
});

export const createRoom = mutation({
  args: {
    sessionId: v.string(),
    name: v.string(),
    problemId: v.string(),
    mode: v.union(v.literal("duel"), v.literal("baseline")),
  },
  handler: async (ctx, args) => {
    const problem = getProblem(args.problemId);
    if (!problem) throw new Error("Unknown problem.");
    if (args.sessionId.length < 8) throw new Error("Bad session.");
    assertOwnSession(args.sessionId);
    const count = await bumpDailyCounter(ctx, "rooms");
    if (count > DAILY_ROOM_CAP) {
      throw new Error("The arena is closed for today. Come back tomorrow.");
    }
    const code = await findFreeRoomCode(ctx);
    const now = Date.now();
    await ctx.db.insert("rooms", {
      code,
      mode: args.mode,
      problemId: problem.id,
      testVersion: problem.testVersion,
      hostSessionId: args.sessionId,
      hostName: sanitizeName(args.name),
      status: "waiting",
      createdAt: now,
      expiresAt: now + ROOM_TTL_MS,
    });
    return { code };
  },
});

// Preset matches are unauthenticated and start a real (paid) match,
// so they get their own brakes on top of the shared daily room cap
// (audit Major-8): a fresh preset room created moments ago is simply
// re-served to the next click instead of spawning another match, and
// the number of preset rooms per day is capped separately.
const PRESET_DEDUPE_MS = 120_000;
const PRESET_DAILY_CAP = 100;

async function presetInFlightRoom(
  ctx: { db: DatabaseReader },
): Promise<Doc<"rooms"> | null> {
  // The dedupe target is whatever the preset pointer names — a
  // single state row, not a scan over recent rooms. A scan window
  // (take(5), then take(100)) could always be overflowed by a burst
  // of other rooms created after the preset, silently defeating the
  // dedupe (audit Major-8; the window-free pointer is the diff
  // audit's condition). Only a preset match still in flight
  // counts: a finished one must NOT swallow the next click — after
  // a verdict the button has to start a fresh live match, not
  // reopen the carved record as if it were still running (final
  // audit R-1 — the finished-inclusive dedupe was a regression
  // introduced by the Major-8 throttle).
  const pointer = await ctx.db
    .query("presetPointer")
    .withIndex("by_key", (q) => q.eq("key", "current"))
    .unique();
  if (!pointer?.roomId) return null;
  const room = await ctx.db.get("rooms", pointer.roomId);
  if (!room || room.mode !== "preset") return null;
  if (
    room.status !== "waiting" &&
    room.status !== "preparing" &&
    room.status !== "running"
  ) {
    return null;
  }
  return room;
}

async function pointPresetAt(ctx: MutationCtx, roomId: Id<"rooms">) {
  // Writing the one pointer row is also the serialization point:
  // two createPresetMatch mutations racing both touch this row, so
  // Convex's optimistic concurrency makes one retry and see the
  // other's room instead of spawning a second match.
  const existing = await ctx.db
    .query("presetPointer")
    .withIndex("by_key", (q) => q.eq("key", "current"))
    .unique();
  if (existing) {
    await ctx.db.patch("presetPointer", existing._id, {
      roomId,
      updatedAt: Date.now(),
    });
  } else {
    await ctx.db.insert("presetPointer", {
      key: "current",
      roomId,
      updatedAt: Date.now(),
    });
  }
}

/**
 * The one-click preset match: both sample codes (PRESET_MATCH) are
 * sealed by the arena itself and the match starts immediately, so a
 * lone visitor reaches a live, decided match with no typing and no
 * invite. The visitor watches as a spectator; the finished room is a
 * carved record like any other.
 */
export const createPresetMatch = mutation({
  args: {},
  handler: async (ctx) => {
    const problem = getProblem(PRESET_MATCH.problemId);
    if (!problem) throw new Error("Unknown problem.");
    const recent = await presetInFlightRoom(ctx);
    if (recent && Date.now() - recent.createdAt < PRESET_DEDUPE_MS) {
      // A preset match is in flight right now: send this click to
      // the same room instead of spending another match. Finished
      // rooms never reach this branch (see presetInFlightRoom), so
      // a click after a verdict starts a new match.
      return { code: recent.code };
    }
    const presetCount = await bumpDailyCounter(ctx, "preset");
    if (presetCount > PRESET_DAILY_CAP) {
      throw new Error(
        "The preset matches are done for today. Create a room to play.",
      );
    }
    const count = await bumpDailyCounter(ctx, "rooms");
    if (count > DAILY_ROOM_CAP) {
      throw new Error("The arena is closed for today. Come back tomorrow.");
    }
    const code = await findFreeRoomCode(ctx);
    const now = Date.now();
    const roomId = await ctx.db.insert("rooms", {
      code,
      mode: "preset",
      problemId: problem.id,
      testVersion: problem.testVersion,
      hostSessionId: "preset-left",
      hostName: PRESET_MATCH.leftName,
      guestSessionId: "preset-right",
      guestName: PRESET_MATCH.rightName,
      status: "waiting",
      createdAt: now,
      expiresAt: now + ROOM_TTL_MS,
    });
    // Name the new room as the in-flight preset before anything
    // else can interleave: later clicks join this room via the
    // pointer (see presetInFlightRoom).
    await pointPresetAt(ctx, roomId);
    await ctx.db.insert("submissions", {
      roomId,
      side: "left",
      sessionId: "preset-left",
      code: problem.baselineCode,
      submittedAt: now,
    });
    await ctx.db.insert("submissions", {
      roomId,
      side: "right",
      sessionId: "preset-right",
      code: PRESET_MATCH.rightCode,
      submittedAt: now,
    });
    const room = await ctx.db.get("rooms", roomId);
    if (room && (await activeMatchCount(ctx)) < MAX_ACTIVE_MATCHES) {
      await startMatch(ctx, room);
    }
    // If the arena is full the room stays waiting with both codes
    // sealed; the hourly sweep starts it as soon as a lane frees.
    return { code };
  },
});

/** Lobby status: is the executor answering, and what is the newest
 * carved record (the recorded-match fallback when it is not)? */
export const arenaStatus = query({
  args: {},
  handler: async (ctx) => {
    const up = await executorUp(ctx);
    const finished = await ctx.db
      .query("rooms")
      .withIndex("by_status_finished", (q) => q.eq("status", "finished"))
      .order("desc")
      .take(1);
    return {
      executorUp: up,
      latestRecordCode: finished[0]?.code ?? null,
    };
  },
});

export const joinRoom = mutation({
  args: { code: v.string(), sessionId: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    assertOwnSession(args.sessionId);
    const room = await getRoomByCode(ctx, args.code);
    if (!room) throw new Error("No room with that code.");
    const mine = sideOf(room, args.sessionId);
    if (mine) return { side: mine };
    if (room.mode === "baseline") {
      throw new Error("This is a solo room against the baseline.");
    }
    if (room.guestSessionId) {
      throw new Error("This room already has two fighters.");
    }
    if (room.status !== "waiting") {
      throw new Error("This match has already begun.");
    }
    await ctx.db.patch("rooms", room._id, {
      guestSessionId: args.sessionId,
      guestName: sanitizeName(args.name),
    });
    return { side: "right" as const };
  },
});

export const submitCode = mutation({
  args: { code: v.string(), sessionId: v.string(), codeText: v.string() },
  handler: async (ctx, args) => {
    if (args.codeText.length === 0) throw new Error("Your code is empty.");
    if (args.codeText.length > CODE_MAX) {
      throw new Error(`Code is limited to ${CODE_MAX} characters.`);
    }
    assertOwnSession(args.sessionId);
    const room = await getRoomByCode(ctx, args.code);
    if (!room) throw new Error("No room with that code.");
    if (room.status !== "waiting") {
      throw new Error("This match has already begun.");
    }
    const side = sideOf(room, args.sessionId);
    if (!side) throw new Error("You are not a fighter in this room.");
    const existing = await ctx.db
      .query("submissions")
      .withIndex("by_room_side", (q) =>
        q.eq("roomId", room._id).eq("side", side),
      )
      .unique();
    if (existing) throw new Error("Your code is already sealed.");

    const now = Date.now();
    await ctx.db.insert("submissions", {
      roomId: room._id,
      side,
      sessionId: args.sessionId,
      code: args.codeText,
      submittedAt: now,
    });

    if (room.mode === "baseline") {
      const problem = getProblem(room.problemId);
      if (!problem) throw new Error("Unknown problem.");
      await ctx.db.insert("submissions", {
        roomId: room._id,
        side: "right",
        sessionId: "baseline",
        code: problem.baselineCode,
        submittedAt: now,
      });
      if ((await activeMatchCount(ctx)) >= MAX_ACTIVE_MATCHES) {
        // Same rule as duels (audit Major-2): the cap holds on every
        // entry path. Both codes stay sealed; the sweep starts the
        // match when a slot frees.
        return { started: false, busy: true };
      }
      await startMatch(ctx, room);
      return { started: true };
    }

    const other = await ctx.db
      .query("submissions")
      .withIndex("by_room_side", (q) =>
        q.eq("roomId", room._id).eq("side", side === "left" ? "right" : "left"),
      )
      .unique();
    if (other) {
      if ((await activeMatchCount(ctx)) >= MAX_ACTIVE_MATCHES) {
        // Both codes are sealed; the hourly sweep starts the match as
        // soon as a slot frees. (Throwing here would roll the seal back.)
        return { started: false, busy: true };
      }
      await startMatch(ctx, room);
      return { started: true };
    }
    return { started: false };
  },
});

export const retryMatch = mutation({
  args: { code: v.string(), sessionId: v.string() },
  handler: async (ctx, args) => {
    assertOwnSession(args.sessionId);
    const room = await getRoomByCode(ctx, args.code);
    if (!room) throw new Error("No room with that code.");
    if (!sideOf(room, args.sessionId)) {
      throw new Error("You are not a fighter in this room.");
    }
    if (room.status !== "invalid" || room.invalidKind !== "infra") {
      throw new Error("Only a match voided by an arena fault can be run again.");
    }
    if ((await activeMatchCount(ctx)) >= MAX_ACTIVE_MATCHES) {
      // The cap holds here too (audit Major-2) — checked before the
      // old runs are deleted, so a refused retry changes nothing.
      throw new Error("The arena is full right now. Try again in a little while.");
    }
    const runs = await ctx.db
      .query("runs")
      .withIndex("by_room", (q) => q.eq("roomId", room._id))
      .collect();
    for (const run of runs) {
      const results = await ctx.db
        .query("testResults")
        .withIndex("by_run", (q) => q.eq("runId", run._id))
        .collect();
      for (const r of results) await ctx.db.delete("testResults", r._id);
      await ctx.db.delete("runs", run._id);
    }
    await startMatch(ctx, room);
    return { started: true };
  },
});

export const rematch = mutation({
  args: { code: v.string(), sessionId: v.string() },
  handler: async (ctx, args) => {
    assertOwnSession(args.sessionId);
    const room = await getRoomByCode(ctx, args.code);
    if (!room) throw new Error("No room with that code.");
    if (!sideOf(room, args.sessionId)) {
      throw new Error("You are not a fighter in this room.");
    }
    if (room.status !== "finished" && room.status !== "invalid") {
      throw new Error("The match is not over yet.");
    }
    if (room.rematchRoomId) {
      const next = await ctx.db.get("rooms", room.rematchRoomId);
      if (next) return { code: next.code };
    }
    const count = await bumpDailyCounter(ctx, "rooms");
    if (count > DAILY_ROOM_CAP) {
      throw new Error("The arena is closed for today. Come back tomorrow.");
    }
    const code = await findFreeRoomCode(ctx);
    const now = Date.now();
    // Duel rematches swap the lanes (as hackathon.md has always
    // said): the second match is not a replay of the first. Solo
    // rooms keep their shape — the right lane there is the baseline,
    // not a person, so there is nothing to swap.
    const swap =
      room.mode === "duel" && room.guestSessionId !== undefined;
    const newId: Id<"rooms"> = await ctx.db.insert("rooms", {
      code,
      mode: room.mode,
      problemId: room.problemId,
      testVersion: room.testVersion,
      hostSessionId: swap ? room.guestSessionId! : room.hostSessionId,
      hostName: swap ? (room.guestName ?? room.hostName) : room.hostName,
      guestSessionId: swap ? room.hostSessionId : room.guestSessionId,
      guestName: swap ? room.hostName : room.guestName,
      status: "waiting",
      createdAt: now,
      expiresAt: now + ROOM_TTL_MS,
      rematchOf: room._id,
    });
    await ctx.db.patch("rooms", room._id, { rematchRoomId: newId });
    return { code };
  },
});

interface SideView {
  name: string;
  isBaseline: boolean;
  submitted: boolean;
  runStatus: string | null;
  passed: number | null;
  totalMs: number | null;
  /** Sandbox wall time for this lane's run (claim → report), ms. */
  runMs: number | null;
  /** Daytona sandbox id for this lane's run, once the record is carved. */
  sandboxId: string | null;
  gates: {
    name: string;
    state: "pending" | "passed" | "failed";
    functionMs: number | null;
    errorName: string | null;
  }[];
  code: string | null;
}

interface GateOutcome {
  gateIndex: number;
  passed: boolean;
  errorName: string | null;
  valueJson: string | null;
}

export const getRoom = query({
  args: { code: v.string(), sessionId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const room = await ctx.db
      .query("rooms")
      .withIndex("by_code", (q) => q.eq("code", args.code.toUpperCase()))
      .unique();
    if (!room) return null;
    const problem = getProblem(room.problemId);
    if (!problem) return null;

    const submissions = await ctx.db
      .query("submissions")
      .withIndex("by_room", (q) => q.eq("roomId", room._id))
      .collect();
    const runs = await ctx.db
      .query("runs")
      .withIndex("by_room", (q) => q.eq("roomId", room._id))
      .collect();

    // Code-publication rule (decided 2026-12-28, pre-submission
    // audit C-3; stated in the UI before sealing and in the README):
    // when a match finishes, both codes become part of the public
    // carved record — that is what "View both codes" is. If the arena
    // voids a match (invalid), the codes are NOT revealed: the match
    // does not count, and neither fighter published anything by
    // having their run interrupted.
    const revealCodes =
      room.status === "finished" && room.startedAt !== undefined;

    const buildSide = async (
      side: "left" | "right",
    ): Promise<{ view: SideView; outcomes: GateOutcome[] | null }> => {
      const sub = submissions.find((s) => s.side === side);
      const run = runs.find((r) => r.side === side);
      let gates: SideView["gates"] = problem.gates.map((g) => ({
        name: g.name,
        state: "pending" as const,
        functionMs: null,
        errorName: null,
      }));
      let passed: number | null = null;
      let totalMs: number | null = null;
      let outcomes: GateOutcome[] | null = null;
      if (run && run.status === "done") {
        const results = await ctx.db
          .query("testResults")
          .withIndex("by_run", (q) => q.eq("runId", run._id))
          .collect();
        results.sort((a, b) => a.gateIndex - b.gateIndex);
        gates = problem.gates.map((g, i) => {
          const r = results.find((x) => x.gateIndex === i);
          return {
            name: g.name,
            state: r ? (r.passed ? "passed" : "failed") : "pending",
            functionMs: r?.functionMs ?? null,
            errorName: r?.errorName ?? null,
          };
        });
        passed = results.filter((r) => r.passed).length;
        totalMs = results.reduce((acc, r) => acc + (r.functionMs ?? 0), 0);
        outcomes = results.map((r) => ({
          gateIndex: r.gateIndex,
          passed: r.passed,
          errorName: r.errorName ?? null,
          valueJson: r.valueJson ?? null,
        }));
      }
      const isBaseline =
        room.mode === "baseline" && side === "right";
      return {
        view: {
          name: isBaseline
            ? "Baseline"
            : side === "left"
              ? room.hostName
              : (room.guestName ?? "Waiting for a challenger"),
          isBaseline,
          submitted: !!sub,
          runStatus: run?.status ?? null,
          passed,
          totalMs,
          runMs:
            run?.claimedAt !== undefined && run?.finishedAt !== undefined
              ? run.finishedAt - run.claimedAt
              : null,
          sandboxId: revealCodes ? (run?.sandboxId ?? null) : null,
          gates,
          code: revealCodes && sub ? sub.code : null,
        },
        outcomes,
      };
    };

    const [leftData, rightData] = await Promise.all([
      buildSide("left"),
      buildSide("right"),
    ]);
    const left = leftData.view;
    const right = rightData.view;

    // The gate where the match turned: the first gate the two codes
    // parted on. Only for a decided match — a draw has no such gate.
    // Inputs and expectations join the public record only now, with
    // the verdict already carved (same reveal rule as the codes).
    let keyGate: {
      gateIndex: number;
      gateName: string;
      input: unknown;
      expected: unknown;
      left: GateOutcome;
      right: GateOutcome;
    } | null = null;
    if (
      room.status === "finished" &&
      room.winner &&
      room.winner !== "draw" &&
      leftData.outcomes &&
      rightData.outcomes
    ) {
      for (let i = 0; i < problem.gates.length; i++) {
        const a = leftData.outcomes.find((o) => o.gateIndex === i);
        const b = rightData.outcomes.find((o) => o.gateIndex === i);
        if (a && b && a.passed !== b.passed) {
          keyGate = {
            gateIndex: i,
            gateName: problem.gates[i].name,
            input: problem.gates[i].input,
            expected: problem.gates[i].expected,
            left: a,
            right: b,
          };
          break;
        }
      }
    }

    let rematchCode: string | null = null;
    if (room.rematchRoomId) {
      const next = await ctx.db.get("rooms", room.rematchRoomId);
      rematchCode = next?.code ?? null;
    }

    return {
      code: room.code,
      mode: room.mode,
      status: room.status,
      problem: publicProblem(problem),
      left,
      right,
      winner: room.winner ?? null,
      invalidReason: room.invalidReason ?? null,
      invalidKind: room.invalidKind ?? null,
      startedAt: room.startedAt ?? null,
      finishedAt: room.finishedAt ?? null,
      createdAt: room.createdAt,
      yourSide: args.sessionId ? sideOf(room, args.sessionId) : null,
      guestJoined: !!room.guestSessionId,
      guestName: room.guestName ?? null,
      rematchCode,
      keyGate,
      executorUp: await executorUp(ctx),
    };
  },
});

export const listRecentRecords = query({
  args: {},
  handler: async (ctx) => {
    const finished = await ctx.db
      .query("rooms")
      .withIndex("by_status_finished", (q) => q.eq("status", "finished"))
      .order("desc")
      .take(40);
    const withTime = finished
      .filter((r) => r.finishedAt !== undefined)
      .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
      .slice(0, 8);
    return withTime.map((r) => {
      const problem = getProblem(r.problemId);
      return {
        code: r.code,
        problemTitle: problem?.title ?? r.problemId,
        functionName: problem?.functionName ?? "",
        leftName: r.hostName,
        rightName:
          r.mode === "baseline" ? "Baseline" : (r.guestName ?? ""),
        leftPassed: r.leftPassed ?? 0,
        rightPassed: r.rightPassed ?? 0,
        gateCount: problem?.gates.length ?? 0,
        winner: r.winner ?? null,
        finishedAt: r.finishedAt ?? 0,
      };
    });
  },
});
