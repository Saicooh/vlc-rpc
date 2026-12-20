# Testing

`bun run test` runs the unit and feature suites without VLC, Discord or network access.
`bun run typecheck` also checks the desktop test harness.

On Windows, run `bun run test:rust` for native tests and `bun run test:e2e` for the Tauri desktop flows. Each session gets an isolated WebView2 profile and a temporary loopback port for Playwright. The test binary passes the port directly to WebView2 because elevated Windows runners ignore browser flags supplied through the environment. The `e2e` feature also enables window controls on standard input. Production builds omit both test controls.

The scenarios cover the following behavior.

- First-run configuration writes VLC's HTTP settings and preserves the local image upload choice
  through setup and an app restart.
- VLC and Discord disconnections clear or restore activity, with presence commands reaching a
  simulated Discord server over its RPC protocol.
- A correction reaches Discord, survives closing the window to the tray, and remains after restart.
- Hiding a file survives restart; folder exclusions cover subfolders, allow similarly named sibling
  folders and can be removed. The controls support keyboard use, Spanish and 200% zoom.
- Tray choices reach Discord, and one that cannot be saved leaves the app running.
- Tagged music, privacy on pause, anime and Unicode titles, and permission checks for episode frames.
- Artwork bytes, the custom profile button for a cached AniList result, and Spanish episode preferences.

Each test gets a temporary profile, VLC configuration and RPC pipe. The test build uses local transports and simulated process discovery. The renderer and application rules run from compiled bundles. External fetch requests are rejected, and the tests do not use the
developer's Discord or VLC settings. Temporary profiles are removed after the app exits.

These flows exercise the compiled app with simulated peers. They do not install NSIS packages,
test a real Discord account, or download and install updates. Unit tests separately verify that
disabling local uploads prevents host requests, aborts uploads already running, ignores saved
local artwork URLs and keeps catalog thumbnails available.

Failed flows save a screenshot under `test-results/`, which CI uploads as an artifact. Successful
first-run tests also save the onboarding and privacy settings screenshots there for visual review.

Grouped-commit validation on 2026-10-05: `bun run test` passed 944 tests in 64 files;
`bun run test:e2e` passed all 4 flows after building the app and checking Node, renderer and E2E
types. `bun run lint:check` and `git diff --check` passed. The detection, numbered-film,
performance and privacy commits were also checked from isolated intermediate snapshots.
