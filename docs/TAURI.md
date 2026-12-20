# Windows desktop migration

## Trying this branch

Exit VLC Discord RP from the tray before switching versions. The portable build is the simplest way to try the new host without registering a Windows startup entry. The installed and portable builds need the Microsoft Edge WebView2 runtime. The NSIS installer can bootstrap it.

The first launch copies four JSON files from `%APPDATA%\vlc-rpc` into `%APPDATA%\vlc-rpc-tauri`. They contain your settings, manual corrections, music cache and video cache. The copy is staged and renamed as a directory only after every existing file parses. A failed import leaves the source untouched and shows a dialog naming the unreadable file. Fix or move that file before relaunching. Treat both profiles as private because the settings include VLC's HTTP password.

After import the two profiles are independent. Switching back means exiting the Tauri app and launching the previous build. Changes made after migration stay in their respective profiles. Both apps control the same VLC installation. Running the VLC setup wizard changes the shared `vlcrc` file and backs up its previous contents. Disable startup in the old app before enabling it in the new one to avoid two clients at login.

## How it runs

- Rust owns the Tauri event loop, native tray and menus, window lifecycle, Discord IPC, asynchronous HTTP, Windows startup, file access, external programs and update downloads.
- The presence worker embeds QuickJS on its own thread. `scripts/build-engine.mjs` bundles the shared TypeScript service graph and maps platform dependencies to the adapters in `src/engine`. The bundle is embedded into the executable. It needs neither Node nor Electron at runtime.
- React uses the same typed request and event contract as the previous host. WebView2 receives only the UI bundle. It has no access to QuickJS native bindings. The tray keeps playing status alive with no window. A draft keeps a hidden window alive until saved or discarded.
- Tauri's installer and portable copies use the fork's GitHub releases. Installed copies verify the installer against the SHA-256 digest of the corresponding release asset before starting it on request. Portable copies link to the release page. The initial switch from Electron is manual. Tauri releases use a separate update path from Electron's blockmap and feed.

## Building and testing

Use the Windows x64 MSVC Rust target with the C++ desktop workload and the Windows SDK for release builds. Put the compiler, Cargo, Bun and Node on PATH. If your Rust host uses GNU, keep MinGW-w64 available for build scripts and add the release target with `rustup target add x86_64-pc-windows-msvc`.

```sh
bun install --frozen-lockfile
bun run dev
bun run test
bun run test:rust
bun run test:e2e
bun run build:portable
bun run build:win
```

`build:portable` produces a single `dist/vlc-rpc-<version>-portable.exe`. Both packaging commands target MSVC so the executable includes the WebView2 loader. You can move the EXE by itself to any Windows x64 machine with the WebView2 Runtime. `build:win` also creates an installer that can download the runtime if needed.

The AcoustID key is embedded only in the private engine bundle when supplied at build time. The build embeds fpcalc and extracts it to a temporary directory only for fingerprinting. No key means the acoustic lookup is skipped.

For development, restart `bun run dev` after editing the shared rules or renderer. The desktop command builds both assets before compiling Rust. Direct Cargo commands need `bun run build:assets` first. The previous host remains available through `bun run dev:electron` and `bun run build:win:electron` for comparison.

## Tray measurements

Run `bun run measure:tray` on Windows with Node 22.18 or later. It builds an optimized test binary in its own Cargo profile. Three fresh sessions play the same simulated movie with a local VLC HTTP endpoint and Discord named pipe. Each starts minimized with a new profile, disables external lookups and samples private working set and private bytes for the process tree after ten seconds. First activity measures time from process launch to the first nonempty Discord activity. It excludes UI creation. Real playback, network providers, local images and an open window can change these figures considerably.
