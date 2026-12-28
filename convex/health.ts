import { query } from "./_generated/server";

// Foundation connectivity check: confirms the deployment answers queries.
export const ping = query({
  args: {},
  handler: async () => {
    return { ok: true, app: "twin-gauntlet" };
  },
});
