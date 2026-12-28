# Third-party notices

## Fonts

No font files are bundled in this repository. All typefaces load
from public font APIs at runtime (stylesheet links in `index.html`):

| Font | Source | License |
|---|---|---|
| General Sans (body) | Fontshare API (`api.fontshare.com`) | Indian Type Foundry Free Font License — permits use via the API; redistribution of the font files is not permitted, so none are included here |
| Cinzel (display) | Google Fonts API | SIL Open Font License 1.1 |
| IBM Plex Mono (code) | Google Fonts API | SIL Open Font License 1.1 |

If a font API is unreachable, the stacks fall back to system fonts
(Helvetica Neue / Arial for body, Georgia / serif for display,
ui-monospace for code).

## npm dependencies

Runtime and build dependencies (see `package.json` /
`package-lock.json`) are MIT or Apache-2.0 licensed — React, Vite
(MIT); Convex, `@convex-dev/static-hosting`, TypeScript
(Apache-2.0); `@sentry/react` (MIT per its package metadata). No
copyleft obligations apply to this repository's own code, which is
MIT (see `LICENSE`).

## Services

Execution runs on Daytona sandboxes and state on Convex; both are
external services used under their own terms, not redistributed
here.
