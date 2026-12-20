import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@main/core/logger", () => ({
	logger: { info: () => {}, warn: () => {}, error: () => {} },
}))

import { ImageProxy } from "./media.image-proxy"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

describe("ImageProxy cache", () => {
	it("uses the native Base64 body without reading it a second time", async () => {
		const read = vi.fn()
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				headers: new Headers(),
				base64: "AP8=",
				body: { getReader: read },
			})),
		)
		expect(await new ImageProxy().getImageAsDataUrl("https://example.test/cover.PNG?v=1")).toBe(
			"data:image/png;base64,AP8=",
		)
		expect(read).not.toHaveBeenCalled()
	})

	it("rejects oversized native images even without a length header", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				headers: new Headers(),
				base64: "AAAA".repeat(Math.ceil((8 * 1024 * 1024) / 3)),
			})),
		)
		expect(await new ImageProxy().getImageAsDataUrl("https://example.test/huge.png")).toBeNull()
	})

	it("shares a pending download and retries after a shared failure", async () => {
		let finish!: (response: Response) => void
		const fetchImage = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<Response>((resolve) => {
						finish = resolve
					}),
			)
			.mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))
		vi.stubGlobal("fetch", fetchImage)
		const proxy = new ImageProxy()
		const first = proxy.getImageAsDataUrl("https://example.test/image.png")
		const second = proxy.getImageAsDataUrl("https://example.test/image.png")
		expect(fetchImage).toHaveBeenCalledOnce()
		finish(new Response(null, { status: 503 }))
		expect(await first).toBeNull()
		expect(await second).toBeNull()
		expect(await proxy.getImageAsDataUrl("https://example.test/image.png")).toContain("base64,AQID")
		expect(fetchImage).toHaveBeenCalledTimes(2)
	})

	it("aborts a download that never returns headers", async () => {
		vi.useFakeTimers()
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_source: string, init: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
							once: true,
						})
					}),
			),
		)
		const download = new ImageProxy().getImageAsDataUrl("https://example.test/stalled.png")
		await vi.advanceTimersByTimeAsync(8000)
		expect(await download).toBeNull()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("keeps the timeout active until the response body is complete", async () => {
		vi.useFakeTimers()
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async (_source: string, init: RequestInit) =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new Uint8Array([1]))
								init.signal?.addEventListener(
									"abort",
									() => controller.error(new Error("aborted")),
									{ once: true },
								)
							},
						}),
					),
			),
		)
		const download = new ImageProxy().getImageAsDataUrl("https://example.test/slow-body.png")
		await vi.advanceTimersByTimeAsync(8000)
		expect(await download).toBeNull()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("rejects an oversized Content-Length before reading the image", async () => {
		const cancel = vi.fn()
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(new ReadableStream({ cancel }), {
						headers: { "content-length": String(8 * 1024 * 1024 + 1) },
					}),
			),
		)
		expect(await new ImageProxy().getImageAsDataUrl("https://example.test/huge.png")).toBeNull()
		expect(cancel).toHaveBeenCalledOnce()
	})

	it("bounds streamed bytes when the size header is missing", async () => {
		const cancel = vi.fn()
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						new ReadableStream({
							pull(controller) {
								controller.enqueue(new Uint8Array(3 * 1024 * 1024))
							},
							cancel,
						}),
					),
			),
		)
		expect(await new ImageProxy().getImageAsDataUrl("https://example.test/stream.png")).toBeNull()
		expect(cancel).toHaveBeenCalledOnce()
	})
	it("evicts the least recently used image after twenty distinct sources", async () => {
		const fetchImage = vi.fn(
			async () =>
				new Response(new Uint8Array([1, 2, 3]), {
					headers: { "content-type": "image/png" },
				}),
		)
		vi.stubGlobal("fetch", fetchImage)
		const proxy = new ImageProxy()
		const source = (index: number) => `https://example.test/${index}.png`

		for (let index = 0; index < 20; index++) await proxy.getImageAsDataUrl(source(index))
		await proxy.getImageAsDataUrl(source(0))
		await proxy.getImageAsDataUrl(source(20))
		await proxy.getImageAsDataUrl(source(0))
		expect(fetchImage).toHaveBeenCalledTimes(21)

		await proxy.getImageAsDataUrl(source(1))
		expect(fetchImage).toHaveBeenCalledTimes(22)
	})
})

describe("ImageProxy cache bounds", () => {
	const mockFetch = vi.fn()

	function imageResponse(body: string, contentType = "image/png"): Response {
		return new Response(Buffer.from(body), {
			status: 200,
			headers: { "content-type": contentType },
		})
	}

	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
		mockFetch.mockReset()
		vi.stubGlobal("fetch", mockFetch)
	})

	it("reuses cached images and refreshes LRU order on hit", async () => {
		mockFetch.mockImplementation(async (url: string) => imageResponse(`img:${url}`))
		const proxy = new ImageProxy(2, 3600)

		const a1 = await proxy.getImageAsDataUrl("https://example.com/a.png")
		await proxy.getImageAsDataUrl("https://example.com/b.png")
		// Touch a so b becomes least recently used.
		const a2 = await proxy.getImageAsDataUrl("https://example.com/a.png")
		expect(a2).toBe(a1)
		expect(mockFetch).toHaveBeenCalledTimes(2)

		// Adding c evicts b, not a.
		await proxy.getImageAsDataUrl("https://example.com/c.png")
		expect(mockFetch).toHaveBeenCalledTimes(3)

		await proxy.getImageAsDataUrl("https://example.com/a.png")
		expect(mockFetch).toHaveBeenCalledTimes(3)

		await proxy.getImageAsDataUrl("https://example.com/b.png")
		expect(mockFetch).toHaveBeenCalledTimes(4)
	})

	it("drops expired entries after the TTL elapses", async () => {
		mockFetch.mockImplementation(async () => imageResponse("payload"))
		const proxy = new ImageProxy(5, 60)

		await proxy.getImageAsDataUrl("https://example.com/cover.png")
		expect(mockFetch).toHaveBeenCalledTimes(1)

		vi.advanceTimersByTime(61_000)

		await proxy.getImageAsDataUrl("https://example.com/cover.png")
		expect(mockFetch).toHaveBeenCalledTimes(2)
	})

	it("does not refill a closed window’s cache from a late download", async () => {
		let finish!: (response: Response) => void
		mockFetch.mockImplementationOnce(
			() =>
				new Promise<Response>((resolve) => {
					finish = resolve
				}),
		)
		mockFetch.mockImplementation(async () => imageResponse("reopened"))
		const proxy = new ImageProxy()
		const url = "https://example.com/cover.png"
		const old = proxy.getImageAsDataUrl(url)
		proxy.clear()
		const current = await proxy.getImageAsDataUrl(url)
		finish(imageResponse("old"))
		await old
		expect(await proxy.getImageAsDataUrl(url)).toBe(current)
		expect(mockFetch).toHaveBeenCalledTimes(2)
	})

	it("evicts all entries when cleared", async () => {
		mockFetch.mockImplementation(async () => imageResponse("payload"))
		const proxy = new ImageProxy(5, 3600)

		await proxy.getImageAsDataUrl("https://example.com/cover.png")
		expect(mockFetch).toHaveBeenCalledTimes(1)

		proxy.clear()

		await proxy.getImageAsDataUrl("https://example.com/cover.png")
		expect(mockFetch).toHaveBeenCalledTimes(2)
	})
})
