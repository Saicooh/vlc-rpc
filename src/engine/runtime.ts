import { Buffer } from "buffer"
import { host, request, sync } from "./host"
import { logger } from "./logger"

class Controller {
	private readonly listeners = new Set<() => void>()
	signal = {
		aborted: false,
		addEventListener: (_: string, fn: () => void) => this.listeners.add(fn),
		removeEventListener: (_: string, fn: () => void) => this.listeners.delete(fn),
	}
	abort() {
		this.signal.aborted = true
		for (const fn of this.listeners) fn()
		this.listeners.clear()
	}
}
const timers = new Map<number, Controller>()
let nextTimer = 0
function schedule(callback: () => void, ms = 0, repeat = false) {
	const id = ++nextTimer
	const controller = new Controller()
	timers.set(id, controller)
	// The native side takes whole milliseconds and reads anything else as zero.
	const delay = Math.max(0, Math.trunc(ms) || 0)
	const tick = () =>
		request("sleep", [delay], controller.signal as unknown as AbortSignal)
			.then(
				() => {
					if (!timers.has(id)) return
					if (repeat) void tick()
					else timers.delete(id)
					callback()
				},
				() => {},
			)
			.catch((error) => logger.error(String(error)))
	void tick()
	return id
}
function cancel(id: number) {
	timers.get(id)?.abort()
	timers.delete(id)
}

class WebUrl {
	readonly protocol: string
	readonly pathname: string
	private readonly href: string
	username = ""
	password = ""
	constructor(input: string, base?: string) {
		const [href, protocol, path] = sync<[string, string, string]>("url", input, base)
		this.href = href
		this.protocol = protocol
		this.pathname = path
	}
	toString() {
		return this.password
			? this.href.replace(
					"://",
					`://${encodeURIComponent(this.username)}:${encodeURIComponent(this.password)}@`,
				)
			: this.href
	}
}
class SearchParams {
	constructor(private readonly params: Record<string, string>) {}
	toString() {
		return Object.entries(this.params)
			.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
			.join("&")
	}
}
class ImageBlob {
	readonly data: string
	readonly type: string
	constructor(parts: Uint8Array[], options: { type: string }) {
		this.data = Buffer.concat(parts).toString("base64")
		this.type = options.type
	}
}
class Multipart {
	fields: unknown[] = []
	append(key: string, value: string | ImageBlob, name?: string) {
		this.fields.push([key, value, name])
	}
}

interface Reply {
	status: number
	headers: Record<string, string>
	text?: string
	binary?: string
}
async function fetchResource(url: string, init: RequestInit = {}) {
	const body = init.body
	const response = await request<Reply>(
		"http",
		[
			String(url),
			init.method ?? "GET",
			init.headers ?? {},
			body instanceof Multipart ? body.fields : body?.toString(),
		],
		init.signal ?? undefined,
	)
	const bytes = () =>
		response.binary !== undefined
			? Buffer.from(response.binary, "base64")
			: Buffer.from(response.text ?? "")
	const text = () => response.text ?? bytes().toString("utf8")
	return {
		ok: response.status >= 200 && response.status < 300,
		status: response.status,
		headers: { get: (key: string) => response.headers[key.toLowerCase()] ?? null },
		json: async () => JSON.parse(text()),
		text: async () => text(),
		arrayBuffer: async () => Uint8Array.from(bytes()).buffer,
		body: {
			cancel: async () => {},
			getReader() {
				let done = false
				return {
					async read() {
						if (done) return { done }
						done = true
						return { done: false, value: bytes() }
					},
					cancel: async () => {},
					releaseLock() {},
				}
			},
		},
	}
}

Object.assign(globalThis, {
	Buffer,
	console: { ...logger, log: logger.info, debug: logger.info },
	process: {
		platform: "win32",
		arch: "x64",
		argv: host.argv,
		env: host.env,
		resourcesPath: host.root,
		cwd: () => host.root,
	},
	setTimeout: schedule,
	setImmediate: schedule,
	clearTimeout: cancel,
	clearInterval: cancel,
	setInterval: (fn: () => void, ms: number) => schedule(fn, ms, true),
	AbortController: Controller,
	URL: WebUrl,
	URLSearchParams: SearchParams,
	Blob: ImageBlob,
	FormData: Multipart,
	fetch: fetchResource,
})
