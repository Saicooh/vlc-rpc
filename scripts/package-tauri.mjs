import { copyFileSync, mkdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { run } from "@tauri-apps/cli"

// Select the static WebView2 loader even when rustc itself runs on a GNU host.
const triple = "x86_64-pc-windows-msvc"
const portableOnly = process.argv.includes("--portable-only")
const { version } = JSON.parse(readFileSync("package.json", "utf8"))
const source = resolve(process.env.CARGO_TARGET_DIR ?? "src-tauri/target", triple, "release")
// Resolve output paths before Tauri changes the working directory to src-tauri.
const output = resolve("dist")
const target = resolve(output, `vlc-rpc-${version}`)
process.env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS ??= "-C target-feature=+crt-static"
await run([
	"build",
	"--target",
	triple,
	...(portableOnly ? ["--no-bundle"] : ["--bundles", "nsis"]),
	"--",
	"--locked",
])

mkdirSync(output, { recursive: true })
copyFileSync(resolve(source, "vlc-rpc.exe"), `${target}-portable.exe`)
console.log(`Portable executable: ${target}-portable.exe`)
if (!portableOnly) {
	copyFileSync(
		resolve(source, `bundle/nsis/VLC Discord RP_${version}_x64-setup.exe`),
		`${target}-setup.exe`,
	)
}
