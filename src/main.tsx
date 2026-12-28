import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import * as Sentry from "@sentry/react";
import App from "./App";
import OfflineApp from "./OfflineApp";
import "./index.css";

// Sentry is env-driven: with no DSN configured the SDK is never
// initialised and the app runs exactly as without it. No account is
// created by this wiring; the DSN decision is the builder's.
const sentryDsn = import.meta.env.VITE_SENTRY_DSN as string | undefined;
if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    tracesSampleRate: 0.1,
  });
}

const convexUrl = import.meta.env.VITE_CONVEX_URL as string | undefined;

const root = createRoot(document.getElementById("root")!);
root.render(
  <StrictMode>
    <Sentry.ErrorBoundary fallback={<p>Twin Gauntlet hit a snag. Reload to return to the arena.</p>}>
      {convexUrl ? (
        <ConvexProvider client={new ConvexReactClient(convexUrl)}>
          <App />
        </ConvexProvider>
      ) : (
        <OfflineApp />
      )}
    </Sentry.ErrorBoundary>
  </StrictMode>,
);
