import { Buffer } from "buffer"
import { logger } from "@main/core/logger"
import { host, request, sync } from "./host"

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
declare function nativeTimer(id: number, delay: number | null): void
const timers = new Map<number, () => void>()
let nextTimer = 0
function schedule(callback: () => void, ms = 0, repeat = false) {
	const id = ++nextTimer
	const delay = Number.isFinite(ms) ? Math.max(0, Math.trunc(ms)) : 0
	timers.set(id, () => {
		if (repeat) nativeTimer(id, delay)
		else timers.delete(id)
		callback()
	})
	nativeTimer(id, delay)
	return id
}
function cancel(id: number) {
	if (timers.delete(id)) nativeTimer(id, null)
}

class WebUrl {
	readonly protocol: string
	readonly pathname: string
	private readonly href: string
	constructor(input: string, base?: string) {
		const [href, protocol, path] = sync<[string, string, string]>("url", input, base)
		this.href = href
		this.protocol = protocol
		this.pathname = path
	}
	toString() {
		return this.href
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
declare function nativeImage(data: Uint8Array): object
class ImageBlob {
	readonly data: object
	readonly type: string
	constructor([image]: [Uint8Array], options: { type: string }) {
		this.data = nativeImage(image)
		this.type = options.type
	}
}
class Multipart {
	fields: unknown[] = []
	images: object[] = []
	append(key: string, value: string | ImageBlob, name?: string) {
		if (typeof value === "string") {
			this.fields.push([key, value])
		} else {
			this.fields.push([key, { type: value.type }, name])
			this.images.push(value.data)
		}
	}
}

interface Reply {
	status: number
	headers: Record<string, string>
	text?: string
	binary?: ArrayBuffer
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
		body instanceof Multipart ? body.images : undefined,
	)
	const bytes = () =>
		response.binary ? Buffer.from(response.binary) : Buffer.from(response.text ?? "")
	const text = () => response.text ?? bytes().toString("utf8")
	return {
		get base64() {
			return response.binary ? new Uint8Array(response.binary).toBase64() : undefined
		},
		ok: response.status >= 200 && response.status < 300,
		status: response.status,
		headers: { get: (key: string) => response.headers[key.toLowerCase()] ?? null },
		json: async () => JSON.parse(text()),
		text: async () => text(),
		arrayBuffer: async () => response.binary ?? bytes().buffer,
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
	fireTimer(id: number) {
		try {
			timers.get(id)?.()
		} catch (error) {
			logger.error(String(error))
		}
	},
	console: { ...logger, log: logger.info, debug: logger.info },
	process: { argv: host.argv, env: host.env },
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
