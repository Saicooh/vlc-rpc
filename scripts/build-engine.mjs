import { build } from "esbuild"
import { loadEnv } from "vite"

// Only this bundle runs in the private QuickJS context. The WebView never
// receives the native bindings, the AcoustID key or the filesystem adapter.
// QuickJS has no Node library, so the few functions the rules use from it are
// answered by the host. The unit tests run the same rules against the real one.
const node = {
	"node:fs": "files",
	"node:fs/promises": "files",
	"node:child_process": "files",
	"node:crypto": "files",
	"node:util": "files",
	"node:url": "files",
	"node:path": "paths",
	"node:os": "files",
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
			Object.entries(node).map(([name, file]) => [name, `./src/engine/${file}.ts`]),
		),
		"@engine": "./src/engine",
		"@main": "./src/main",
		"@shared": "./src/shared",
		buffer: "buffer/",
	},
	define: { __ACOUSTID_KEY__: JSON.stringify(env.MAIN_VITE_ACOUSTID_KEY ?? "") },
})
