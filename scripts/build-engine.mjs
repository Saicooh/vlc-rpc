import { build } from "esbuild"
import { loadEnv } from "vite"

// Only this bundle runs in the private QuickJS context. The WebView never
// receives the native bindings, the AcoustID key or the filesystem adapter.
const bindings = {
	electron: "desktop",
	"electron-updater": "updates",
	"@electron-toolkit/utils": "desktop",
	"electron-conf/main": "storage",
	"@xhayper/discord-rpc": "rpc",
	"node:fs": "files",
	"node:fs/promises": "files",
	"node:child_process": "files",
	"node:crypto": "files",
	"node:util": "files",
	"node:url": "files",
	"node:path": "paths",
	"node:os": "files",
	"@main/core/logger": "logger",
}
const env = loadEnv("production", process.cwd(), "MAIN_VITE_")
await build({
	entryPoints: ["src/engine/index.ts"],
	bundle: true,
	format: "iife",
	platform: "neutral",
	mainFields: ["module", "main"],
	target: "es2022",
	outfile: "out/engine.js",
	minify: true,
	charset: "utf8",
	alias: {
		...Object.fromEntries(
			Object.entries(bindings).map(([key, file]) => [key, `./src/engine/${file}.ts`]),
		),
		"@main": "./src/main",
		"@shared": "./src/shared",
		buffer: "buffer/",
	},
	define: { __ACOUSTID_KEY__: JSON.stringify(env.MAIN_VITE_ACOUSTID_KEY ?? "") },
})
