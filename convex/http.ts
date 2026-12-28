import { httpRouter } from "convex/server";
import { registerStaticRoutes } from "@convex-dev/static-hosting";
import { components, internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { env } from "./_generated/server";

const http = httpRouter();

// Serve the built frontend (uploaded by @convex-dev/static-hosting) from
// this same deployment, so the live app lives at <deployment>.convex.site.
registerStaticRoutes(http, components.staticHosting);

// --- Arena executor bridge -------------------------------------------------
// The executor worker holds the Daytona credential (Secure Vault /
// connector) and runs submitted code in sandboxes. It claims work and
// reports raw results through these two token-guarded routes. The token
// is an app-internal bridge secret set with `npx convex env set`.

function authorized(request: Request): boolean {
  const token = env.EXECUTOR_TOKEN;
  if (!token) return false;
  const header = request.headers.get("authorization") ?? "";
  return header === `Bearer ${token}`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

http.route({
  path: "/executor/claim",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!authorized(request)) return json({ error: "unauthorized" }, 401);
    const job = await ctx.runMutation(internal.executor.claim, {});
    if (!job) return json({ job: null });
    return json({ job });
  }),
});

http.route({
  path: "/executor/heartbeat",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!authorized(request)) return json({ error: "unauthorized" }, 401);
    await ctx.runMutation(internal.executor.heartbeat, {});
    return json({ ok: true });
  }),
});

http.route({
  path: "/executor/renew",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!authorized(request)) return json({ error: "unauthorized" }, 401);
    let body: {
      runId?: string;
      practiceId?: string;
      claimEpoch?: number;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "bad json" }, 400);
    }
    // Same rule as reports: a renewal must carry its claim epoch,
    // so only the worker that claimed the run can extend its lease.
    if (typeof body.claimEpoch !== "number") {
      return json({ error: "missing claimEpoch" }, 400);
    }
    if (!body.runId && !body.practiceId) {
      return json({ error: "missing target" }, 400);
    }
    const result = await ctx.runMutation(internal.executor.renewClaim, {
      runId: body.runId as never,
      practiceId: body.practiceId as never,
      claimEpoch: body.claimEpoch,
    });
    return json(result);
  }),
});

http.route({
  path: "/executor/report",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!authorized(request)) return json({ error: "unauthorized" }, 401);
    let body: {
      kind?: string;
      runId?: string;
      practiceId?: string;
      sandboxId?: string;
      claimEpoch?: number;
      results?: {
        valueJson: string | null;
        errorName: string | null;
        functionMs: number;
      }[];
      infraError?: string;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "bad json" }, 400);
    }
    // Reports must carry the claim epoch they were handed at claim
    // time (final audit Major-7): an epoch-less report is refused
    // here instead of passing the generation fence unchecked.
    if (typeof body.claimEpoch !== "number") {
      return json({ error: "missing claimEpoch" }, 400);
    }
    // The mutation's verdict travels back to the worker: a report
    // the generation fence turned away comes back {ignored: true},
    // so the executor's own log can tell a landed settlement from
    // a fenced one instead of treating every HTTP 200 as success.
    if (body.infraError) {
      const result = await ctx.runMutation(internal.executor.reportInfra, {
        runId: body.runId as never,
        practiceId: body.practiceId as never,
        claimEpoch: body.claimEpoch,
        message: body.infraError,
      });
      return json({ ok: true, ...result });
    }
    if (!body.results) return json({ error: "missing results" }, 400);
    if (body.kind === "practice" && body.practiceId) {
      const result = await ctx.runMutation(internal.executor.reportPractice, {
        practiceId: body.practiceId as never,
        claimEpoch: body.claimEpoch,
        results: body.results,
      });
      return json({ ok: true, ...result });
    }
    if (body.runId) {
      const result = await ctx.runMutation(internal.executor.reportMatchRun, {
        runId: body.runId as never,
        sandboxId: body.sandboxId,
        claimEpoch: body.claimEpoch,
        results: body.results,
      });
      return json({ ok: true, ...result });
    }
    return json({ error: "missing target" }, 400);
  }),
});

export default http;
