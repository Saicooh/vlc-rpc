# The desktop app

VLC Discord RP is a Rust program built with Tauri v2. Version 6.0.0 replaced the Electron app that ended with 5.3.1; that code is in the git history, at tag `v5.3.1`.

## How it runs

- Rust owns the window, the tray and its menu, Discord's pipe, HTTP, Windows startup, files, external programs and updates.
- The rules that decide what reaches Discord are TypeScript, in `src/main`. `scripts/build-engine.mjs` bundles them and `src-tauri/build.rs` compiles the bundle with the same QuickJS version used at runtime. The executable embeds the bytecode. The presence thread runs QuickJS, its timers, network operations and asynchronous Tauri commands.
- `src/engine` is everything those rules may ask of Rust. QuickJS has no Node library, so the few `node:` functions the rules import are answered there too. Unit tests run the same rules against the real Node library.
- The interface is React in WebView2. It reaches the app only through `src/renderer/src/host.ts`. Closing the window frees WebView2 and the tray keeps publishing. A draft keeps a hidden window alive until it is saved or discarded.
- Installed copies update from the fork's GitHub releases. They check the installer against the SHA-256 digest GitHub publishes for it, and run it only when asked. Portable copies open the release page.

## Coming from 5.x

The first launch copies four JSON files from `%APPDATA%\vlc-rpc` into `%APPDATA%\vlc-rpc-tauri`: settings, manual corrections, music cache and video cache. The copy is staged and takes its final name only after every file parses. A failed import leaves the source untouched and names the unreadable file in a dialog. Fix or move that file, then launch again. Treat both folders as private, because the settings include VLC's HTTP password.

The two profiles are independent after that. Version 5 and version 6 install side by side, so uninstall the old one from Windows Settings. With both installed, two clients start with Windows and compete for Discord.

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

The AcoustID key goes into the engine bundle only when the build supplies it. The build embeds fpcalc and unpacks it to a temporary folder for each fingerprint. Without the key that lookup is skipped.

Restart `bun run dev` after editing the rules or the interface. Direct Cargo commands need `bun run build:assets` first.

On Windows GNU, `windows-gnu.manifest` combines Tauri's Common Controls dependency with long path support and the `asInvoker` execution level. The linker script excludes the duplicate resource from MinGW's `default-manifest.o`. MSVC uses Tauri's default manifest.

## Measurements

`bun run measure:tray` measures the tray by itself, on Windows with Node 22.18 or later. It starts an optimized test build three times, each with a new profile, a simulated movie and a fake Discord, and samples the private memory of the whole process tree after ten seconds.

Run `node scripts/measure-tray.mjs --cpu` after that build to simulate advancing playback. Each trial warms up for ten seconds, counts CPU cycles of the Rust process and VLC status requests for 30 seconds, then samples memory. Add `--close` to simulate a server that closes the connection after each reply. Compare the median cycles per poll on the same machine with similar background load. Set `VLC_RPC_E2E_BINARY` to test a different measurement build.

### Compared with the Electron version

The published 5.3.1 installer, unpacked, against 6.0.0 on a Ryzen 5 9600 with Windows 11. Memory is the private working set of the whole process tree, and processor time is per minute of use.

|                                           | 5.3.1 (Electron) | 6.0.0 (Rust) | Ratio  |
| ----------------------------------------- | ---------------- | ------------ | ------ |
| Installer                                 | 117.6 MB         | 4.1 MB       | 28x    |
| Installed                                 | 400.7 MB         | 10.7 MB      | 37x    |
| Processes in the tray                     | 4                | 1            |        |
| Memory in the tray, playing               | 113.6 MiB        | 6.0 MiB      | 19x    |
| Memory in the tray after using the window | 111.0 MiB        | 7.7 MiB      | 14x    |
| Memory with the window open               | 113.1 MiB        | 69.5 MiB     | 1.6x   |
| Processor in the tray, playing            | 989 ms           | 44 ms        | 22x    |
| Processor in the tray, VLC closed         | 318 ms           | 28 ms        | 11x    |
| Processor with the window open, playing   | 17,707 ms        | 507 ms       | 35x    |
| Log written per minute in the tray        | 8.2 kB           | 1.7 kB       | 4.8x   |
| Launch to first Discord activity          | 498 ms           | 307 ms       | 1.6x   |
| Launch to window drawn                    | 406 ms           | 337 ms       | 1.2x   |
| Reopen the window from the tray           | 10 ms            | 276 ms       | slower |

Each figure is the median of three rounds, or of six openings for the last row. Both versions used the same simulated VLC, a two-hour movie and a fake Discord, with online lookups blocked.

- The Electron window figure varied the most, from 11,300 to 19,400 ms.
- Version 5 also started `tasklist.exe` regularly. That time is not counted here, so its real cost is higher.
- The WebView2 runtime comes with Windows 11 and is shared with other apps, so it is not part of the installed size. Its processes are part of the memory with the window open.
- Version 5 hid its window and kept it loaded. Version 6 closes it and builds it again, which is why reopening takes longer and the tray uses less.
