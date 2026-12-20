# VLC Discord RP

[![Windows](https://img.shields.io/badge/Windows-0078d4?style=flat&logo=windows&logoColor=white)](https://github.com/Saicooh/vlc-rpc/releases)
[![Release](https://img.shields.io/github/v/release/Saicooh/vlc-rpc?style=flat)](https://github.com/Saicooh/vlc-rpc/releases)
[![License](https://img.shields.io/badge/license-AGPL--3.0-green?style=flat)](LICENSE-CODE)

Show what you are playing in VLC on your Discord profile, with artwork when available. This is a fork of [VLC Discord RP](https://github.com/valentin-marquez/vlc-rpc).

| Music | Anime | Paused |
| --- | --- | --- |
| ![Music](docs/music%20detection.png) | ![Anime](docs/anime%20detection.png) | ![Paused](docs/paused%20detection.png) |

## Fork additions

- **Better anime matching:** Parses episode numbers and subtitles from filenames, including names without release-group tags. Uses AniList aliases and a targeted sequel search when the requested season is missing. Posters are cached separately by season and arc.
- **More video sources:** Uses TVMaze for western TV and Wikipedia images when a catalog has no poster. Resolved videos can link to their source from Discord.
- **Episode details:** Shows episode names when available, with an option to prefer Spanish titles. Optional thumbnails can come from TVMaze or a frame captured from the playing video.
- **Shared playback:** Detects Syncplay sessions and marks the Discord presence as shared.
- **More VLC media support:** Uses the real filename even when VLC shows a different title, recognizes Blu-Ray titles and chapters, and handles live radio streams.
- **Bilingual interface:** Switch between English and Spanish in Settings.

## Install and first run

Download the installer or portable build from [Releases](https://github.com/Saicooh/vlc-rpc/releases). Published builds are for 64-bit Windows 10 and 11.

You also need VLC and the Discord desktop app. In Discord, enable **Settings → Activity Privacy → Display current activity as a status message**. Rich Presence does not work through Discord in a browser.

On first run, the app helps you enable VLC's HTTP interface. **Close VLC before setup and reopen it afterward** so VLC reads the new settings. The app uses a password to connect to VLC on your own computer. If port 9080 is already in use, change it in the app's Settings while VLC is closed, then reopen VLC.

**Coming from 5.x?** Exit the old app from its tray menu first. On its first launch, version 6 copies your preferences, exclusions, caches and corrections. Then uninstall the old one from Windows Settings, or both will start with Windows. Version 5 cannot update itself to 6, so this one time the download is by hand.

The installer can start with Windows. The portable build is a single EXE that uses the WebView2 Runtime on Windows and keeps its settings in your user profile. An internet connection is needed for artwork, episode lookups, and updates. VLC playback information is read locally.

## Using the app

The app stays in the system tray when you close its window. Right click the tray icon to turn Rich Presence off or pause it temporarily.

Use **Layout** to arrange the fields on your Discord card. Music and video have separate layouts. If the app identifies something incorrectly, open **Correction** on Home to change its title or artwork, then manage saved corrections in Settings. Video also has **Retry lookup** to check the catalogs again.

The app checks for new releases. Installed copies can download an update; portable copies open the release page.

On Home, use **Hide this file** to keep a local file off Discord, or **Exclude this folder** to hide everything in its folder and subfolders. Exclusions use the full file path and survive app restarts. Remove an exclusion on Home or under **Hidden content** in Settings. Moving or renaming a file can put it outside the saved exclusion.

Excluded content is cleared from Discord and skips new catalog lookups and image uploads. Uploads in progress are cancelled; this does not remove images already held by a host. A lookup already in progress can finish, but its result cannot republish excluded content. While exclusions exist, the app waits for VLC's file URI before publishing unidentified content. Known radio and web streams remain available.

## Artwork and privacy

The app first checks local artwork and media tags, then searches public catalogs. Audio without useful tags can be identified by an acoustic fingerprint through AcoustID. Uncertain matches may keep the filename or show no cover rather than display the wrong title or image.

Music searches ignore explicit edition labels such as `(Remastered 2011)` while preserving live and remix titles and checking the artist. Video matching still requires a close title or alias match; a season search cannot turn an unrelated result into a match. If no catalog entry identifies a sequel separately, the existing franchise fallback remains available.

**Local artwork and selected video frames are uploaded to a public image host so Discord can display them.** Anyone with the resulting link can view the image while the host keeps it. The app uploads the image under a generated name, without your media filename or path. Uploaded images may expire, so a cover can disappear until you play the file again. You can use a correction with an existing web image instead of uploading local artwork.

Turn off **Allow local image uploads** during first run or in Settings to prevent these uploads. The app uses catalog images or its default icon instead, and episode thumbnails can still come from TVMaze. Turning this off cancels uploads in progress but does not delete images already held by an image host. Catalog lookups and acoustic identification remain separate network requests.

Corrections have different scopes: a video correction follows the title parsed from its filename, tagged audio corrections apply to the album, and corrections for untagged audio follow the file. Moving or renaming an untagged file can therefore make its correction stop applying.

## Troubleshooting

- **Nothing appears on Discord:** Check that the desktop app is open and activity sharing is enabled in Discord's privacy settings.
- **The app cannot reach VLC:** Restart VLC. If that does not help, check the port in the app's Settings and VLC's `vlcrc` file.
- **A title or cover is wrong:** Save a correction. For a repeatable identification bug, [open an issue](https://github.com/Saicooh/vlc-rpc/issues) with the exact filename.
- **An uploaded cover disappeared:** Temporary image hosts can expire uploads. Playing the file again uploads its artwork again.

## Development

The desktop app uses Rust and Tauri v2 with React in WebView2. The presence engine runs the TypeScript rules in a private QuickJS context inside the Rust process. It keeps working when the WebView closes. See [how the desktop app works](docs/TAURI.md) for setup, profile import and measurements.

Use Windows x64, Bun 1.4.2, Node.js 22.18 or newer, Rust stable and the Visual Studio C++ build tools with the Windows SDK.

```bash
bun install
bun run dev
bun run test
bun run test:rust
bun run test:e2e
bun run typecheck
bun run build:win
```

Audio fingerprinting in a local build requires an AcoustID key in `MAIN_VITE_ACOUSTID_KEY`; see [.env.example](.env.example). Without it, that lookup is skipped. See [CONTRIBUTING.md](CONTRIBUTING.md) for code conventions and [docs/CHANGESETS.md](docs/CHANGESETS.md) for changesets.

The Tauri flow tests run on Windows with isolated settings and simulated VLC and Discord connections. See [docs/TESTING.md](docs/TESTING.md) for their scope.

## License and support

Licensed under [AGPL-3.0](LICENSE-CODE). Report bugs and request features in [Issues](https://github.com/Saicooh/vlc-rpc/issues).
