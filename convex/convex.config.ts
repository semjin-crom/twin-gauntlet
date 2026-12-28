import { defineApp } from "convex/server";
import { v } from "convex/values";
import staticHosting from "@convex-dev/static-hosting/convex.config";

const app = defineApp({
  env: {
    // App-internal bridge secret for the arena executor worker
    // (convex/http.ts). Optional so deploys succeed before it is set;
    // the executor routes refuse every request while it is unset.
    EXECUTOR_TOKEN: v.optional(v.string()),
  },
});
app.use(staticHosting);

export default app;
