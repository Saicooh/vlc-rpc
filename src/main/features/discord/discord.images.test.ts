import { afterEach, describe, expect, it, vi } from "vitest"
import { DiscordImages } from "./discord.images"

const source = "https://example.test/frame.jpg"
const asset = "mp:external/key/https/example.test/frame.jpg"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

describe("Discord image checks", () => {
	it("only checks external proxy assets and leaves application icons alone", async () => {
		const images = new DiscordImages(Date)
		const fetchImage = vi.fn()
		vi.stubGlobal("fetch", fetchImage)
		for (const value of [undefined, "12345", "logo", source, "mp:attachments/file"]) {
			expect(await images.verify(source, value)).toBe(true)
		}
		expect(await images.verify("logo", asset)).toBe(true)
		expect(fetchImage).not.toHaveBeenCalled()
	})

	it("keeps a frame that becomes available on retry, including after a pause", async () => {
		vi.useFakeTimers()
		const images = new DiscordImages(Date)
		const fetchImage = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 502 }))
			.mockResolvedValueOnce(new Response("jpeg", { headers: { "content-type": "image/jpeg" } }))
		vi.stubGlobal("fetch", fetchImage)
		const first = images.verify(source, asset)
		await vi.advanceTimersByTimeAsync(1000)
		expect(await first).toBe(true)
		expect(await images.verify(source, asset)).toBe(true)
		expect(fetchImage).toHaveBeenCalledTimes(2)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("ignores a non-image response for five minutes without blocking other frames", async () => {
		vi.useFakeTimers()
		const images = new DiscordImages(Date)
		vi.stubGlobal(
			"fetch",
			async () => new Response("error", { headers: { "content-type": "text/html" } }),
		)
		const pending = images.verify(source, asset)
		await vi.advanceTimersByTimeAsync(1000)
		expect(await pending).toBe(false)
		expect(images.allowed(source)).toBe(false)
		expect(images.allowed("https://example.test/another.jpg")).toBe(true)
		await vi.advanceTimersByTimeAsync(5 * 60_000)
		expect(images.allowed(source)).toBe(true)
	})
})
