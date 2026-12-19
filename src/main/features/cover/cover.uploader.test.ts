import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const logs = vi.hoisted(() => ({
	info: [] as string[],
	warn: [] as string[],
	error: [] as string[],
}))

vi.mock("@main/core/logger", () => ({
	logger: {
		info: (message: string) => logs.info.push(message),
		warn: (message: string) => logs.warn.push(message),
		error: (message: string) => logs.error.push(message),
		debug: () => {},
	},
}))

import { Uploader } from "./cover.uploader"

const EVERY_HOST = [
	"catbox.moe",
	"freeimage.host",
	"imglink.cc",
	"litterbox.catbox.moe",
	"tempfile.org",
	"x0.at",
]

/** What each host answers when the upload succeeds, in that host's own shape. */
const OK_BODY: Record<string, unknown> = {
	"x0.at": "https://x0.at/raced.jpg",
	"catbox.moe": "https://files.catbox.moe/raced.jpg",
	"litterbox.catbox.moe": "https://litter.catbox.moe/raced.jpg",
	"freeimage.host": "https://iili.io/raced.jpg",
	"imglink.cc": { images: [{ url: "https://imglink.cc/cdn/raced.png" }] },
	"tempfile.org": { success: true, files: [{ url: "https://tempfile.org/RaCeD1/" }] },
}

/** The url uploadImage should report once that host wins. */
const OK_URL: Record<string, string> = {
	"x0.at": "https://x0.at/raced.jpg",
	"catbox.moe": "https://files.catbox.moe/raced.jpg",
	"litterbox.catbox.moe": "https://litter.catbox.moe/raced.jpg",
	"freeimage.host": "https://iili.io/raced.jpg",
	"imglink.cc": "https://imglink.cc/cdn/raced.png",
	"tempfile.org": "https://tempfile.org/RaCeD1/preview",
}

/** Long enough that a host answering at 0ms always beats it. */
const SLOW_MS = 80

type Reply =
	| { kind: "url"; delayMs: number }
	| { kind: "junk"; delayMs: number }
	| { kind: "status"; status: number; delayMs: number }
	| { kind: "hang" }

interface Entrant {
	host: string
	signal: AbortSignal
	aborts: number
}

function responseFor(host: string, plan: Reply): unknown {
	if (plan.kind === "status") {
		return { ok: false, status: plan.status, text: async () => "", json: async () => ({}) }
	}

	if (plan.kind === "junk") {
		return {
			ok: true,
			status: 200,
			text: async () => "rate limit exceeded",
			json: async () => ({ success: false, status: "error" }),
		}
	}

	const body = OK_BODY[host]
	return {
		ok: true,
		status: 200,
		text: async () => String(body),
		json: async () => body,
	}
}

/**
 * Stub every host at once and hand back the entrants in the order the uploader
 * started them, each carrying the signal it was given.
 */
function stubRace(plan: (host: string, index: number) => Reply): Entrant[] {
	const entrants: Entrant[] = []

	vi.stubGlobal(
		"fetch",
		vi.fn((url: string, init: { signal: AbortSignal }) => {
			const entrant: Entrant = {
				host: new URL(url).hostname,
				signal: init.signal,
				aborts: 0,
			}
			entrant.signal.addEventListener("abort", () => {
				entrant.aborts++
			})
			entrants.push(entrant)

			const reply = plan(entrant.host, entrants.length - 1)

			return new Promise((resolve, reject) => {
				const timer =
					reply.kind === "hang"
						? null
						: setTimeout(() => resolve(responseFor(entrant.host, reply)), reply.delayMs)

				entrant.signal.addEventListener("abort", () => {
					if (timer) {
						clearTimeout(timer)
					}
					reject(new DOMException("The operation was aborted.", "AbortError"))
				})
			})
		}),
	)

	return entrants
}

function artwork(): Buffer {
	return Buffer.from([0xff, 0xd8, 0xff, 0xdb])
}

/** Let the losing attempts reject and log before the assertions read the log. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 20))
}

beforeEach(() => {
	logs.info.length = 0
	logs.warn.length = 0
	logs.error.length = 0
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
	vi.useRealTimers()
})

describe("Uploader race", () => {
	it("never contacts an image host when uploads are disabled", async () => {
		const fetchMock = vi.fn()
		vi.stubGlobal("fetch", fetchMock)
		expect(await new Uploader("5.2.0", () => false).uploadImage(artwork(), "cover.jpg")).toBeNull()
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("cancels in-flight uploads when the user disables them", async () => {
		let enabled = true
		const entrants = stubRace(() => ({ kind: "hang" }))
		const uploader = new Uploader("5.2.0", () => enabled)
		const pending = uploader.uploadImage(artwork(), "cover.jpg")
		enabled = false
		uploader.cancelUploads()
		expect(await pending).toBeNull()
		expect(entrants).toHaveLength(EVERY_HOST.length)
		expect(entrants.every((entrant) => entrant.signal.aborted)).toBe(true)
		expect(await uploader.uploadImage(artwork(), "cover.jpg")).toBeNull()
		expect(entrants).toHaveLength(EVERY_HOST.length)
	})

	it("builds one image from the exact Buffer slice for all upload services", async () => {
		const append = vi.spyOn(FormData.prototype, "append")
		const uploads: Array<{ bytes: number[]; type: string }> = []
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: { body: FormData }) => {
				const image = [...init.body.values()].find((value) => value instanceof Blob) as Blob
				uploads.push({
					bytes: [...new Uint8Array(await image.arrayBuffer())],
					type: image.type,
				})
				return responseFor(new URL(url).hostname, { kind: "url", delayMs: 0 })
			}),
		)

		const imageBuffer = Buffer.from([0, 0xff, 0xd8, 0xff, 0xdb, 0]).subarray(1, 5)
		await new Uploader().uploadImage(imageBuffer, "cover.jpg")

		const appendedImages = append.mock.calls
			.map(([, value]) => value)
			.filter((value): value is Blob => value instanceof Blob)
		expect(appendedImages).toHaveLength(EVERY_HOST.length)
		expect(appendedImages.every((image) => image === appendedImages[0])).toBe(true)
		expect(uploads).toHaveLength(EVERY_HOST.length)
		expect(uploads).toEqual(
			Array.from({ length: EVERY_HOST.length }, () => ({
				bytes: [0xff, 0xd8, 0xff, 0xdb],
				type: "image/jpeg",
			})),
		)
	})

	it("fires the upload at every service at once instead of one after another", async () => {
		const entrants = stubRace((host) =>
			host === "x0.at" ? { kind: "url", delayMs: 0 } : { kind: "hang" },
		)

		await new Uploader().uploadImage(artwork(), "cover.jpg")

		// The five hosts that never answer would have stalled a sequential walk
		expect(entrants.map((entrant) => entrant.host).sort()).toEqual(EVERY_HOST)
	})

	it("returns the url of the service that answers first, not of the slow one", async () => {
		stubRace((host) =>
			host === "litterbox.catbox.moe"
				? { kind: "url", delayMs: 0 }
				: { kind: "url", delayMs: SLOW_MS },
		)

		const url = (await new Uploader().uploadImage(artwork(), "cover.jpg"))?.url ?? null

		expect(url).toBe(OK_URL["litterbox.catbox.moe"])
	})

	it("aborts the services still in flight as soon as one of them wins", async () => {
		const entrants = stubRace((host) =>
			host === "x0.at" ? { kind: "url", delayMs: 0 } : { kind: "hang" },
		)

		await new Uploader().uploadImage(artwork(), "cover.jpg")

		const winner = entrants.find((entrant) => entrant.host === "x0.at")
		const losers = entrants.filter((entrant) => entrant.host !== "x0.at")

		expect(winner?.signal.aborted).toBe(false)
		expect(losers).toHaveLength(EVERY_HOST.length - 1)
		expect(losers.every((loser) => loser.signal.aborted)).toBe(true)
	})

	it("aborts every loser exactly once, even when the winner is the last one started", async () => {
		const entrants = stubRace((_host, index) =>
			index === EVERY_HOST.length - 1 ? { kind: "url", delayMs: 0 } : { kind: "hang" },
		)

		const url = (await new Uploader().uploadImage(artwork(), "cover.jpg"))?.url ?? null

		expect(url).not.toBeNull()
		expect(entrants).toHaveLength(EVERY_HOST.length)
		expect(entrants.at(-1)?.aborts).toBe(0)
		expect(entrants.slice(0, -1).map((entrant) => entrant.aborts)).toEqual([1, 1, 1, 1, 1])
	})

	it("does not let a non-ok status win, and leaves the other services running", async () => {
		stubRace((host) => {
			if (host === "catbox.moe") {
				return { kind: "status", status: 500, delayMs: 0 }
			}
			if (host === "litterbox.catbox.moe") {
				return { kind: "url", delayMs: SLOW_MS }
			}
			return { kind: "hang" }
		})

		const url = (await new Uploader().uploadImage(artwork(), "cover.jpg"))?.url ?? null

		// litterbox.catbox.moe could only answer because catbox.moe failing left it alone
		expect(url).toBe(OK_URL["litterbox.catbox.moe"])
	})

	it("does not let an ok response that is not a url win, and leaves the others running", async () => {
		stubRace((host) => {
			if (host === "x0.at") {
				return { kind: "junk", delayMs: 0 }
			}
			if (host === "tempfile.org") {
				return { kind: "url", delayMs: SLOW_MS }
			}
			return { kind: "hang" }
		})

		const url = (await new Uploader().uploadImage(artwork(), "cover.jpg"))?.url ?? null

		expect(url).toBe(OK_URL["tempfile.org"])
	})

	it("returns null when every service fails, so a failed publish stays distinguishable", async () => {
		stubRace(() => ({ kind: "status", status: 503, delayMs: 0 }))

		const url = (await new Uploader().uploadImage(artwork(), "cover.jpg"))?.url ?? null

		expect(url).toBeNull()
	})

	it("does not log an abort as an error or a failure", async () => {
		stubRace((host) => (host === "x0.at" ? { kind: "url", delayMs: 0 } : { kind: "hang" }))

		await new Uploader().uploadImage(artwork(), "cover.jpg")
		await settle()

		expect(logs.error).toEqual([])
		expect(logs.warn).toEqual([])
	})

	it("times out unanswered uploads and pauses failed hosts before retrying", async () => {
		vi.useFakeTimers()
		const entrants = stubRace(() => ({ kind: "hang" }))
		const uploader = new Uploader()
		const first = uploader.uploadImage(artwork(), "cover.jpg")
		await vi.advanceTimersByTimeAsync(15_000)
		expect(await first).toBeNull()
		expect(entrants).toHaveLength(EVERY_HOST.length)
		expect(entrants.every((entrant) => entrant.signal.aborted)).toBe(true)

		expect(await uploader.uploadImage(artwork(), "cover.jpg")).toBeNull()
		expect(entrants).toHaveLength(EVERY_HOST.length)
		await vi.advanceTimersByTimeAsync(30_000)
		const retry = uploader.uploadImage(artwork(), "cover.jpg")
		expect(entrants).toHaveLength(EVERY_HOST.length * 2)
		await vi.advanceTimersByTimeAsync(15_000)
		expect(await retry).toBeNull()
	})

	it("holds a rate-limited host longer than a service that returned 503", async () => {
		vi.useFakeTimers()
		const entrants = stubRace((host) => ({
			kind: "status",
			status: host === "x0.at" ? 429 : 503,
			delayMs: 0,
		}))
		const uploader = new Uploader()
		const first = uploader.uploadImage(artwork(), "cover.jpg")
		await vi.advanceTimersByTimeAsync(0)
		expect(await first).toBeNull()

		await vi.advanceTimersByTimeAsync(30_000)
		const second = uploader.uploadImage(artwork(), "cover.jpg")
		await vi.advanceTimersByTimeAsync(0)
		expect(await second).toBeNull()
		expect(entrants.filter((entrant) => entrant.host === "x0.at")).toHaveLength(1)
		expect(entrants).toHaveLength(EVERY_HOST.length * 2 - 1)
	})
})

describe("Uploaded cover lifetime", () => {
	it.each([
		["catbox.moe", 168],
		["freeimage.host", 168],
		["imglink.cc", 168],
		["litterbox.catbox.moe", 72],
		["tempfile.org", 48],
	])("keeps a %s url for %i hours at most", async (winner, hours) => {
		stubRace((host) => (host === winner ? { kind: "url", delayMs: 0 } : { kind: "hang" }))

		const uploaded = await new Uploader().uploadImage(artwork(), "cover.jpg", 24 * 7)

		expect(uploaded).toEqual({ url: OK_URL[winner], expiryHours: hours })
	})

	it.each([
		["https://tempfile.org/AbC123/download", true],
		["https://a.uguu.se/xyz.jpg", true],
		["https://tempfile.org/AbC123/preview", false],
		["https://files.catbox.moe/abc.jpg", false],
	])("treats a stored %s as expired: %s", (url, expired) => {
		const future = new Date(Date.now() + 3600 * 1000).toISOString()

		const parsed = new Uploader().parseMetadataTags({ "X-COVER-URL": url, "X-EXPIRY-DATE": future })

		expect(parsed.isExpired).toBe(expired)
	})
})
