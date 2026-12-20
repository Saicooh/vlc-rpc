import equal from "fast-deep-equal"
import { host, request, sync } from "./host"

export const isDeepStrictEqual = equal
export const randomUUID = () => sync<string>("uuid")
export const createHash = () => ({
	update: (value: string) => ({ digest: () => sync<string>("sha1", value) }),
})
export const homedir = () => host.root
export const tmpdir = () => host.tmp
export const fileURLToPath = (url: string) => sync<string>("filePath", String(url))
export const existsSync = (file: string) => file.endsWith("\\fpcalc.exe") && host.fpcalc
export const access = (file: string) => request("access", [file])
export const mkdtemp = () => request<string>("tempDir", [])
export const rm = (file: string) => request("remove", [file])
export async function stat(file: string) {
	const info = await request<{ file: boolean; size: number; mtimeMs: number }>("stat", [file])
	return { ...info, isFile: () => info.file, mode: 0o600 }
}
export async function readFile(file: string, opts?: string | { signal?: AbortSignal }) {
	if (typeof opts === "string") return request<string>("readText", [file])
	return Buffer.from(await request<string>("readBytes", [file], opts?.signal), "base64")
}
export const promises = {
	access,
	rm,
	stat,
	readFile,
	mkdir: (path: string) => request("mkdir", [path]),
	writeFile: (path: string, data: string) => request("write", [path, data]),
	copyFile: (a: string, b: string) => request("copy", [a, b]),
	rename: (a: string, b: string) => request("rename", [a, b]),
}
type RunOptions = { timeout: number; maxBuffer?: number }
function run(file: string, args: string[], options: RunOptions) {
	return request<string>("exec", [file, args, options.timeout, options.maxBuffer])
}
export function execFile(
	file: string,
	args: string[],
	options: RunOptions,
	cb: (error: unknown, stdout: string) => void,
) {
	void run(file, args, options).then(
		(result) => cb(null, result),
		(error) => cb(error, ""),
	)
}
export function promisify() {
	return async (file: string, args: string[], opts: RunOptions) => ({
		stdout: await run(file, args, opts),
	})
}
