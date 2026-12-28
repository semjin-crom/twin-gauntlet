import { mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { getProblem } from "./problems";
import { CODE_MAX } from "./rooms";

const MAX_PENDING_PRACTICE = 4;

export const requestPractice = mutation({
  args: { sessionId: v.string(), problemId: v.string(), codeText: v.string() },
  handler: async (ctx, args) => {
    if (args.codeText.length === 0) throw new Error("Your code is empty.");
    if (args.codeText.length > CODE_MAX) {
      throw new Error(`Code is limited to ${CODE_MAX} characters.`);
    }
    const problem = getProblem(args.problemId);
    if (!problem) throw new Error("Unknown problem.");
    const queued = await ctx.db
      .query("practiceRuns")
      .withIndex("by_status_created", (q) => q.eq("status", "queued"))
      .take(MAX_PENDING_PRACTICE + 1);
    const claimed = await ctx.db
      .query("practiceRuns")
      .withIndex("by_status_created", (q) => q.eq("status", "claimed"))
      .take(MAX_PENDING_PRACTICE + 1);
    if (queued.length + claimed.length >= MAX_PENDING_PRACTICE) {
      throw new Error("The practice yard is busy. Try again in a moment.");
    }
    const id = await ctx.db.insert("practiceRuns", {
      sessionId: args.sessionId,
      problemId: args.problemId,
      code: args.codeText,
      status: "queued",
      createdAt: Date.now(),
    });
    return { id };
  },
});

export const getPractice = query({
  args: { id: v.id("practiceRuns") },
  handler: async (ctx, args) => {
    const run = await ctx.db.get("practiceRuns", args.id);
    if (!run) return null;
    return {
      status: run.status,
      results: run.resultJson
        ? (JSON.parse(run.resultJson) as unknown[])
        : null,
      // The stored infraError is an internal executor message (raw
      // exception text); the public answer is a fixed sentence.
      infraError:
        run.status === "infra_error"
          ? "The practice run could not be completed."
          : null,
    };
  },
});
