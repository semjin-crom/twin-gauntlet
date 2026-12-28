import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Twin Gauntlet data model (PLAN §3).
// A match pins its problem + test-suite version at start. Each side runs
// in its own Daytona sandbox, executed by the arena executor, which
// returns raw values only — expectations live in convex/problems.ts and
// never leave the trusted side, so submitted code can never read them.
export default defineSchema({
  rooms: defineTable({
    code: v.string(),
    mode: v.union(
      v.literal("duel"),
      v.literal("baseline"),
      v.literal("preset"),
    ),
    problemId: v.string(),
    testVersion: v.string(),
    hostSessionId: v.string(),
    hostName: v.string(),
    guestSessionId: v.optional(v.string()),
    guestName: v.optional(v.string()),
    status: v.union(
      v.literal("waiting"),
      v.literal("preparing"),
      v.literal("running"),
      v.literal("finished"),
      v.literal("invalid"),
    ),
    createdAt: v.number(),
    expiresAt: v.number(),
    startedAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
    winner: v.optional(
      v.union(v.literal("left"), v.literal("right"), v.literal("draw")),
    ),
    leftPassed: v.optional(v.number()),
    rightPassed: v.optional(v.number()),
    invalidReason: v.optional(v.string()),
    invalidKind: v.optional(v.union(v.literal("infra"), v.literal("expired"))),
    rematchOf: v.optional(v.id("rooms")),
    rematchRoomId: v.optional(v.id("rooms")),
  })
    .index("by_code", ["code"])
    .index("by_status_created", ["status", "createdAt"])
    .index("by_status_finished", ["status", "finishedAt"]),

  submissions: defineTable({
    roomId: v.id("rooms"),
    side: v.union(v.literal("left"), v.literal("right")),
    sessionId: v.string(),
    code: v.string(),
    submittedAt: v.number(),
  })
    .index("by_room", ["roomId"])
    .index("by_room_side", ["roomId", "side"]),

  runs: defineTable({
    roomId: v.id("rooms"),
    side: v.union(v.literal("left"), v.literal("right")),
    status: v.union(
      v.literal("queued"),
      v.literal("claimed"),
      v.literal("done"),
      v.literal("infra_error"),
    ),
    sandboxId: v.optional(v.string()),
    createdAt: v.number(),
    claimedAt: v.optional(v.number()),
    // Claim-lease expiry, extended by the executor's renewals while
    // it works (executor.renewClaim). claimedAt stays the immutable
    // generation epoch; this field is the moving deadline the
    // reclaim check reads. Absent on rows claimed before the field
    // existed — readers fall back to claimedAt + CLAIM_LEASE_MS.
    leaseExpiresAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
    infraError: v.optional(v.string()),
  })
    .index("by_room", ["roomId"])
    .index("by_status_created", ["status", "createdAt"]),

  testResults: defineTable({
    runId: v.id("runs"),
    gateIndex: v.number(),
    gateName: v.string(),
    passed: v.boolean(),
    functionMs: v.optional(v.number()),
    errorName: v.optional(v.string()),
    // The raw value the code returned (JSON), kept so the finished
    // record can show what each side actually produced on the gate
    // where the match turned. Only exposed once the room is finished.
    valueJson: v.optional(v.string()),
  }).index("by_run", ["runId"]),

  practiceRuns: defineTable({
    sessionId: v.string(),
    problemId: v.string(),
    code: v.string(),
    status: v.union(
      v.literal("queued"),
      v.literal("claimed"),
      v.literal("done"),
      v.literal("infra_error"),
    ),
    createdAt: v.number(),
    claimedAt: v.optional(v.number()),
    // Same claim-lease expiry as runs (see the runs table).
    leaseExpiresAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
    // JSON: [{input, expected, valueJson, errorName, functionMs, passed}]
    // Practice cases are public, so expected values may be stored here.
    resultJson: v.optional(v.string()),
    infraError: v.optional(v.string()),
  })
    .index("by_status_created", ["status", "createdAt"])
    .index("by_session", ["sessionId", "createdAt"]),

  counters: defineTable({
    key: v.string(),
    count: v.number(),
  }).index("by_key", ["key"]),

  // Preset-match dedupe pointer: a single state row naming the
  // preset room currently in flight, so a burst of clicks joins that
  // room. A pointer — not a scan over recent rooms — makes the
  // dedupe independent of how many other rooms were created since
  // (diff-audit follow-up: a review condition on Major-8; a scan
  // window, however wide, can always be overflowed).
  presetPointer: defineTable({
    key: v.string(),
    roomId: v.optional(v.id("rooms")),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Executor liveness: the arena executor posts a heartbeat while it
  // is polling, so the lobby can tell live matches are available (and
  // offer a clearly-labelled recorded match when they are not).
  heartbeats: defineTable({
    key: v.string(),
    at: v.number(),
  }).index("by_key", ["key"]),
});
