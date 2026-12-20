import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const { version } = JSON.parse(readFileSync("package.json", "utf8"))
const source = resolve("src-tauri/target/release")
const target = resolve("dist", `vlc-rpc-${version}`)
mkdirSync("dist", { recursive: true })
copyFileSync(
	resolve(source, `bundle/nsis/VLC Discord RP_${version}_x64-setup.exe`),
	`${target}-setup.exe`,
)

// The GNU WebView2 bindings link the loader dynamically. MSVC links it
// statically, so official x64 builds can ship just the executable.
const host = execFileSync("rustc", ["-vV"], { encoding: "utf8" })
if (host.includes("host: x86_64-pc-windows-gnu")) {
	const portable = `${target}-portable`
	mkdirSync(portable, { recursive: true })
	const files = ["vlc-rpc.exe", "WebView2Loader.dll"]
	for (const file of files) copyFileSync(resolve(source, file), resolve(portable, file))
	// Git Bash puts GNU tar first on PATH. It cannot write ZIP files.
	const tar = resolve(process.env.SystemRoot ?? "C:/Windows", "System32/tar.exe")
	execFileSync(tar, ["-a", "-cf", `${portable}.zip`, "-C", portable, ...files])
} else if (host.includes("host: x86_64-pc-windows-msvc")) {
	copyFileSync(resolve(source, "vlc-rpc.exe"), `${target}-portable.exe`)
} else {
	throw new Error("Use the Windows x64 toolchain to package VLC Discord RP.")
}
