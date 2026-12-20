/**
 * Fetches Chromaprint's fpcalc, which turns an audio file into an acoustic
 * fingerprint. It is a third party binary, so it is downloaded per build rather
 * than committed: updating Chromaprint is then a version bump here instead of a
 * four megabyte blob in the repository's history.
 *
 * Runs on postinstall, and again before packaging. Both are idempotent.
 */
import { execFileSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const VERSION = "1.6.1"
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const BINARY = "fpcalc.exe"
/** src-tauri/build.rs embeds it from here. */
const DEST = join(ROOT, "resources/bin/win32-x64", BINARY)
const ASSET = `https://github.com/acoustid/chromaprint/releases/download/v${VERSION}/chromaprint-fpcalc-${VERSION}-windows-x86_64.zip`

async function exists(path) {
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

async function findBinary(dir, name) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			const found = await findBinary(full, name)
			if (found) return found
		} else if (entry.name === name) {
			return full
		}
	}
	return null
}

async function main() {
	if (process.platform !== "win32") {
		console.log("fpcalc: only the Windows build carries it, skipping")
		return
	}
	if (await exists(DEST)) {
		console.log("fpcalc: already present")
		return
	}

	console.log(`fpcalc: downloading ${VERSION}`)
	const response = await fetch(ASSET)
	if (!response.ok) {
		throw new Error(`fpcalc: download failed with ${response.status} for ${ASSET}`)
	}

	const work = await mkdtemp(join(tmpdir(), "fpcalc-"))
	try {
		const archive = join(work, "fpcalc.zip")
		await writeFile(archive, Buffer.from(await response.arrayBuffer()))

		// Windows ships bsdtar, which reads zip. Expand-Archive through powershell 5.1 broke
		// when launched from pwsh 7, which hands it the PowerShell 7 Archive module.
		const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
		execFileSync(tar, ["-xf", archive, "-C", work], { stdio: "inherit" })

		const found = await findBinary(work, BINARY)
		if (!found) {
			throw new Error(`fpcalc: ${BINARY} was not in the archive`)
		}

		// Copy rather than rename: the extraction lands in the OS temp directory,
		// and a CI runner commonly puts that on a different volume from the
		// workspace, where a rename fails with EXDEV. The temp tree is removed
		// below either way.
		await mkdir(dirname(DEST), { recursive: true })
		await copyFile(found, DEST)
		console.log("fpcalc: installed")
	} finally {
		await rm(work, { recursive: true, force: true })
	}
}

// Two callers want opposite things from a failure. On postinstall the binary is
// optional, the app degrades to skipping one identification step, and taking the
// whole install down over a network blip would block every contributor and every
// CI run. Before packaging a release it is not optional: shipping without it
// means that step is dead in the build, silently, so there it has to stop.
const soft = process.argv.includes("--soft")

main().catch((error) => {
	console.error(error.message)
	if (soft) {
		console.error("fpcalc: continuing without it, audio fingerprinting will be skipped")
		return
	}
	// Not process.exit: the fetch may still hold an open handle, and tearing that
	// down mid flight turns a clear 404 into a libuv assertion.
	process.exitCode = 1
})
