import type { Clock } from "@main/core/clock"
import type { Service as PresenceService } from "@main/features/presence"
import type { Client as VlcClient } from "@main/features/vlc"
import type { DiscordPresenceData } from "@shared/presence/presence.types"
import type { VlcStatus } from "@shared/vlc/vlc.types"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Client as DiscordClient } from "./discord.client"

const {
	mockPresenceUpdateInterval,
	mockHideWhenPaused,
	mockSpanishTitles,
	mockThumbnails,
	mockUploads,
} = vi.hoisted(() => ({
	mockPresenceUpdateInterval: { value: 1500 },
	mockHideWhenPaused: { value: false },
	mockSpanishTitles: { value: false },
	mockThumbnails: { value: false },
	mockUploads: { value: true },
}))

vi.mock("@main/core/logger", () => ({
	logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

vi.mock("@main/core/ipc", () => ({ registerHandler: () => {} }))

vi.mock("@main/core/config", () => ({
	configService: {
		get: (key?: string) =>
			key === "allowLocalArtworkUploads"
				? mockUploads.value
				: key === "presenceUpdateInterval"
					? mockPresenceUpdateInterval.value
					: key === "hideActivityWhenPaused"
						? mockHideWhenPaused.value
						: key === "preferSpanishEpisodeTitles"
							? mockSpanishTitles.value
							: key === "showEpisodeThumbnails"
								? mockThumbnails.value
								: key === "largeImage"
									? "vlc_logo"
									: {},
		set: () => {},
		delete: () => {},
	},
}))

// The VLC barrel asks the host what is running.
vi.mock("@engine/desktop", () => ({ isProcessRunning: async () => false }))

// The presence barrel reaches the catalog cache, which opens its own Conf store.
vi.mock("@engine/storage", () => ({
	Conf: class {
		get(): Record<string, never> {
			return {}
		}
		set(): void {}
	},
}))

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
	mockPresenceUpdateInterval.value = 1500
	mockHideWhenPaused.value = false
	mockSpanishTitles.value = false
	mockThumbnails.value = false
	mockUploads.value = true
})

import { DiscordRpcHandler } from "./discord.handler"

class FakeClock implements Clock {
	private currentMs = 0

	now(): number {
		return this.currentMs
	}

	advance(ms: number): void {
		this.currentMs += ms
	}
}

function status(overrides: Partial<VlcStatus> = {}): VlcStatus {
	return {
		active: true,
		status: "playing",
		timestamp: 0,
		plid: 3,
		playback: { position: 10, time: 10, duration: 200, rate: 1 },
		mediaType: "audio",
		media: { title: "Probablemente" },
		...overrides,
	}
}

/** What Discord answers with when the arrangement names no activity of its own. */
const APPLICATION_NAME = "VLC"

function fakeDiscord(connected = true) {
	const calls = { update: 0, clear: 0, connect: 0 }
	let isConnected = connected
	let rpcEnabled = true
	let updateAccepted = true
	const client = {
		isRpcEnabled: () => rpcEnabled,
		isConnected: () => isConnected,
		connect: async () => {
			calls.connect++
			isConnected = true
			return true
		},
		update: async () => {
			calls.update++
			return updateAccepted
		},
		applicationName: () => APPLICATION_NAME,
		clear: async () => {
			calls.clear++
			return true
		},
	}
	return {
		client: client as unknown as DiscordClient,
		calls,
		setConnected: (value: boolean) => {
			isConnected = value
		},
		setRpcEnabled: (value: boolean) => {
			rpcEnabled = value
		},
		setUpdateAccepted: (value: boolean) => {
			updateAccepted = value
		},
	}
}

function fakeVlc(getStatus: () => VlcStatus | null) {
	return { readStatus: async () => getStatus() } as unknown as VlcClient
}

const PRESENCE: DiscordPresenceData = { details: "x", state: "y" }

function fakePresence(data: DiscordPresenceData | null = PRESENCE) {
	return { getDiscordPresence: async () => data } as unknown as PresenceService
}

describe("DiscordRpcHandler update loop", () => {
	it("replaces a frame that Discord accepted but cannot serve, even without a VLC change", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const frame = "https://files.catbox.moe/frame.jpg"
		const poster = "https://catalog.test/poster.jpg"
		const current = status({ mediaType: "video", media: { title: "Show", episodeTitle: "Title" } })
		const sent: string[] = []
		vi.spyOn(discord.client, "update").mockImplementation(async ({ large_image }) => {
			if (!large_image) throw new Error("Missing cover")
			sent.push(large_image)
			Object.assign(discord.client, {
				largeImageAsset: large_image.replace("https://", "mp:external/hash/https/"),
			})
			return true
		})
		const fetchImage = vi.fn(async (url: string) =>
			url.endsWith("frame.jpg?width=128&height=128")
				? new Response(null, { status: 502 })
				: new Response("poster", { headers: { "content-type": "image/jpeg" } }),
		)
		vi.stubGlobal("fetch", fetchImage)
		const presence = {
			getDiscordPresence: async (
				_status: VlcStatus,
				_window: unknown,
				allowed: (url: string) => boolean,
			) => ({
				large_image: [frame, poster].find(allowed) ?? "vlc_logo",
			}),
		} as unknown as PresenceService
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => current),
			presence,
			new FakeClock(),
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(1000)
		expect(sent).toEqual([frame])
		expect(discord.calls.clear).toBe(1)
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "artwork-retry" })
		await vi.advanceTimersByTimeAsync(5000)
		expect(sent).toEqual([frame, poster])
		expect(discord.calls.clear).toBe(1)
		expect(fetchImage).toHaveBeenCalledTimes(3)
		expect(fetchImage.mock.calls[0]?.[0]).toBe(
			"https://media.discordapp.net/external/hash/https/files.catbox.moe/frame.jpg?width=128&height=128",
		)
		expect(handler.getLastPresence()).toMatchObject({
			kind: "sent",
			presence: { large_image: poster },
		})
		handler.stopUpdateLoop()
	})

	it("clears immediately and cancels image checks when the file becomes excluded", async () => {
		vi.useFakeTimers()
		let excluded = false
		const discord = fakeDiscord()
		Object.assign(discord.client, {
			largeImageAsset: "mp:external/key/https/example.test/frame.jpg",
		})
		const fetchImage = vi.fn(
			(_url: string, { signal }: RequestInit) =>
				new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("aborted"))),
				),
		)
		vi.stubGlobal("fetch", fetchImage)
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => status()),
			fakePresence({ large_image: "https://example.test/frame.jpg" }),
			new FakeClock(),
			{ isExcluded: async () => excluded },
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(fetchImage).toHaveBeenCalledOnce()
		excluded = true
		await handler.refreshPrivacy()
		expect(fetchImage.mock.calls[0]?.[1].signal?.aborted).toBe(true)
		expect(discord.calls.clear).toBe(1)
		await vi.advanceTimersByTimeAsync(6000)
		expect(discord.calls.update).toBe(1)
		expect(fetchImage).toHaveBeenCalledOnce()
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "content-excluded" })
		handler.stopUpdateLoop()
	})

	it("discards a VLC status read that finishes after the loop is stopped", async () => {
		vi.useFakeTimers()
		let finish!: (value: VlcStatus) => void
		const readStatus = vi.fn(
			() =>
				new Promise<VlcStatus>((resolve) => {
					finish = resolve
				}),
		)
		const getDiscordPresence = vi.fn(async () => PRESENCE)
		const discord = fakeDiscord()
		const handler = new DiscordRpcHandler(
			discord.client,
			{ readStatus } as unknown as VlcClient,
			{ getDiscordPresence } as unknown as PresenceService,
			new FakeClock(),
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(1500)
		expect(readStatus).toHaveBeenCalledOnce()
		handler.stopUpdateLoop()
		finish(status())
		await vi.advanceTimersByTimeAsync(0)
		expect(getDiscordPresence).not.toHaveBeenCalled()
		expect(discord.calls.update).toBe(0)
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "loop-stopped" })
	})

	it("keeps polling during a slow lookup and discards its answer after the track changes", async () => {
		vi.useFakeTimers()
		let current = status()
		let finish!: (value: DiscordPresenceData) => void
		const getDiscordPresence = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<DiscordPresenceData>((resolve) => {
						finish = resolve
					}),
			)
			.mockResolvedValue({ details: "New track" })
		const discord = fakeDiscord()
		const update = vi.spyOn(discord.client, "update")
		const readStatus = vi.fn(async () => current)
		const handler = new DiscordRpcHandler(
			discord.client,
			{ readStatus } as unknown as VlcClient,
			{ getDiscordPresence } as unknown as PresenceService,
			new FakeClock(),
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(3000)
		expect(readStatus).toHaveBeenCalledTimes(3)
		expect(getDiscordPresence).toHaveBeenCalledOnce()
		current = status({ plid: 4, media: { title: "New track" } })
		await vi.advanceTimersByTimeAsync(1500)
		expect(update).toHaveBeenCalledExactlyOnceWith({ details: "New track" })
		finish({ details: "Old track" })
		await vi.advanceTimersByTimeAsync(0)
		expect(update).toHaveBeenCalledTimes(1)
		expect(handler.getLastPresence()).toMatchObject({
			kind: "sent",
			presence: { details: "New track" },
		})
		handler.stopUpdateLoop()
	})

	it.each(["pause", "disable", "unavailable"] as const)(
		"clears on %s while enrichment is pending",
		async (action) => {
			vi.useFakeTimers()
			let current: VlcStatus | null = status()
			let finish!: (value: DiscordPresenceData) => void
			const getDiscordPresence = vi.fn(
				() =>
					new Promise<DiscordPresenceData>((resolve) => {
						finish = resolve
					}),
			)
			const discord = fakeDiscord()
			const handler = new DiscordRpcHandler(
				discord.client,
				fakeVlc(() => current),
				{ getDiscordPresence } as unknown as PresenceService,
				new FakeClock(),
			)
			handler.startUpdateLoop()
			await vi.advanceTimersByTimeAsync(0)
			if (action === "pause") {
				mockHideWhenPaused.value = true
				current = status({ status: "paused" })
			} else if (action === "disable") discord.setRpcEnabled(false)
			else current = null
			await vi.advanceTimersByTimeAsync(1500)
			expect(discord.calls.clear).toBe(1)
			finish(PRESENCE)
			await vi.advanceTimersByTimeAsync(0)
			expect(discord.calls.update).toBe(0)
			handler.stopUpdateLoop()
		},
	)

	it("invalidates a pending lookup when a correction forces another update", async () => {
		vi.useFakeTimers()
		let finish!: (value: DiscordPresenceData) => void
		const getDiscordPresence = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<DiscordPresenceData>((resolve) => {
						finish = resolve
					}),
			)
			.mockResolvedValue({ details: "Corrected" })
		const discord = fakeDiscord()
		const update = vi.spyOn(discord.client, "update")
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => status()),
			{ getDiscordPresence } as unknown as PresenceService,
			new FakeClock(),
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		handler.forceNextUpdate()
		await vi.advanceTimersByTimeAsync(1500)
		finish({ details: "Uncorrected" })
		await vi.advanceTimersByTimeAsync(0)
		expect(update).toHaveBeenCalledExactlyOnceWith({ details: "Corrected" })
		handler.stopUpdateLoop()
	})

	it("does not publish a lookup that finishes after the loop is stopped", async () => {
		vi.useFakeTimers()
		let finish!: (value: DiscordPresenceData) => void
		const getDiscordPresence = vi.fn(
			() =>
				new Promise<DiscordPresenceData>((resolve) => {
					finish = resolve
				}),
		)
		const discord = fakeDiscord()
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => status()),
			{ getDiscordPresence } as unknown as PresenceService,
			new FakeClock(),
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		handler.stopUpdateLoop()
		finish(PRESENCE)
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(0)
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "loop-stopped" })
	})
	it("clears excluded content before any lookup and restores it when the exclusion is removed", async () => {
		vi.useFakeTimers()
		let hidden = true
		const discord = fakeDiscord()
		const getDiscordPresence = vi.fn(async () => PRESENCE)
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => status()),
			{ getDiscordPresence } as unknown as PresenceService,
			new FakeClock(),
			{ isExcluded: async () => hidden },
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.clear).toBe(1)
		expect(getDiscordPresence).not.toHaveBeenCalled()
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "content-excluded" })
		hidden = false
		await handler.refreshPrivacy()
		expect(discord.calls.update).toBe(1)
		handler.stopUpdateLoop()
	})
	it("clears immediately while a lookup is pending and never publishes its late answer", async () => {
		vi.useFakeTimers()
		let hidden = false
		let finish!: (value: DiscordPresenceData) => void
		const getDiscordPresence = vi.fn(
			() =>
				new Promise<DiscordPresenceData>((resolve) => {
					finish = resolve
				}),
		)
		const discord = fakeDiscord()
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => status()),
			{ getDiscordPresence } as unknown as PresenceService,
			new FakeClock(),
			{ isExcluded: async () => hidden },
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(getDiscordPresence).toHaveBeenCalledOnce()
		hidden = true
		await handler.refreshPrivacy()
		expect(discord.calls.clear).toBe(1)
		finish(PRESENCE)
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(0)
		handler.stopUpdateLoop()
	})
	it("discards an activity resolved before uploads were disabled and retries on the next tick", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const presence = {
			getDiscordPresence: async () => {
				mockUploads.value = false
				return PRESENCE
			},
		} as unknown as PresenceService
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => status()),
			presence,
			new FakeClock(),
		)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(0)
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(1)
		handler.stopUpdateLoop()
	})

	it("rechecks a missing episode title during playback and sends it when found", async () => {
		vi.useFakeTimers()
		const clock = new FakeClock()
		const discord = fakeDiscord()
		let episodeTitle: string | null = null
		const presence = {
			getDiscordPresence: async () => ({
				details: "Some Show",
				state: episodeTitle ? `S1E3 · ${episodeTitle}` : "S1E3",
			}),
		} as unknown as PresenceService
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() =>
				status({
					mediaType: "video",
					media: { filename: "Some.Show.S01E03.mkv", title: "Some Show" },
					playback: { position: 0.1, time: 10 + clock.now() / 1000, duration: 2000, rate: 1 },
				}),
			),
			presence,
			clock,
		)

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		clock.advance(5 * 60_000)
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(1)

		clock.advance(5 * 60_000)
		episodeTitle = "The Long Night"
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)
		expect(handler.getLastPresence()).toMatchObject({
			kind: "sent",
			presence: { state: "S1E3 · The Long Night" },
		})
	})

	it("retries a missing cover during the same playback and sends it when found", async () => {
		vi.useFakeTimers()
		const clock = new FakeClock()
		const discord = fakeDiscord()
		let image = "vlc_logo"
		const presence = {
			getDiscordPresence: async () => ({ details: "Film", large_image: image }),
		} as unknown as PresenceService
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() =>
				status({
					playback: { position: 0.1, time: 10 + clock.now() / 1000, duration: 200, rate: 1 },
				}),
			),
			presence,
			clock,
		)

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		clock.advance(30_000)
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(1)
		expect(handler.getLastPresence()).toMatchObject({ kind: "sent", sentAt: 0 })

		clock.advance(30_000)
		image = "https://example.test/poster.jpg"
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)
		expect(handler.getLastPresence()).toMatchObject({
			kind: "sent",
			presence: { large_image: image },
		})
	})

	it("clears on pause when opted in and sends again on resume", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		let current = status()
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => current),
			fakePresence(),
			new FakeClock(),
		)
		mockHideWhenPaused.value = true

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		current = status({ status: "paused" })
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.clear).toBe(1)
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "playback-paused" })
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.clear).toBe(1)

		current = status()
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)
	})

	it("keeps the preview and Discord in sync when a pause clear finishes late", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		let current = status()
		let finishClear: ((accepted: boolean) => void) | undefined
		const clear = vi.spyOn(discord.client, "clear")
		clear
			.mockImplementationOnce(
				() =>
					new Promise<boolean>((resolve) => {
						finishClear = resolve
					}),
			)
			.mockResolvedValue(true)
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => current),
			fakePresence(),
			new FakeClock(),
		)
		mockHideWhenPaused.value = true

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		current = status({ status: "paused" })
		await vi.advanceTimersByTimeAsync(1500)
		expect(clear).toHaveBeenCalledTimes(1)

		current = status()
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(1)
		finishClear?.(true)
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)
		expect(handler.getLastPresence().kind).toBe("sent")

		current = status({ status: "paused" })
		await vi.advanceTimersByTimeAsync(1500)
		expect(clear).toHaveBeenCalledTimes(2)
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "playback-paused" })
	})

	it("continues to show paused activity by default", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => status({ status: "paused" })),
			fakePresence(),
			new FakeClock(),
		)

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)
		expect(discord.calls.clear).toBe(0)
	})
	it("sends once for the initial tick, then skips an unchanged one", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(1)
	})

	it("refreshes the same episode when an experimental setting changes", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const video = status({
			mediaType: "video",
			media: { title: "Some.Show.S01E03.mkv" },
		})
		const handler = new DiscordRpcHandler(
			discord.client,
			fakeVlc(() => video),
			fakePresence(),
			new FakeClock(),
		)

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)
		mockSpanishTitles.value = true
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)
		mockThumbnails.value = true
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(3)
	})

	it("resends after forceNextUpdate, even though VLC reports the same thing", async () => {
		// A manual correction changes the cover without changing anything VLC
		// reports, so the presenceKey is identical and the diff would skip it. The
		// user would then watch the old cover for the rest of the episode.
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(1)

		handler.forceNextUpdate()
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)

		// And only the next one: the forced resend is not a mode it stays in.
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)
	})

	it("sends again when plid changes, a new track", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		let currentStatus = status({ plid: 3 })
		const vlc = fakeVlc(() => currentStatus)
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		currentStatus = status({ plid: 4 })
		await vi.advanceTimersByTimeAsync(1500)
		expect(discord.calls.update).toBe(2)
	})

	it("forces a resend after a reconnect, even with an unchanged presenceKey", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		discord.setConnected(false)
		await vi.advanceTimersByTimeAsync(1500)
		discord.setConnected(true)
		await vi.advanceTimersByTimeAsync(1500)

		expect(discord.calls.update).toBe(2)
	})

	it("clears the presence when VLC reports no status", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => null)
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		expect(discord.calls.clear).toBe(1)
		expect(discord.calls.update).toBe(0)
	})

	it("clears the presence and sends no update while the RPC is disabled", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		expect(discord.calls.update).toBe(1)

		discord.setRpcEnabled(false)
		await vi.advanceTimersByTimeAsync(1500)

		expect(discord.calls.clear).toBe(1)
		expect(discord.calls.update).toBe(1)
	})

	it("clears once while disabled instead of on every poll", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		discord.setRpcEnabled(false)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		await vi.advanceTimersByTimeAsync(1500 * 5)

		expect(discord.calls.clear).toBe(1)
	})

	it("resends the presence once the RPC is enabled again", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		discord.setRpcEnabled(false)
		await vi.advanceTimersByTimeAsync(1500)

		discord.setRpcEnabled(true)
		await vi.advanceTimersByTimeAsync(1500)

		expect(discord.calls.update).toBe(2)
	})

	it("clamps a stale, pre-existing presenceUpdateInterval of 1 up to the 1500ms floor", async () => {
		mockPresenceUpdateInterval.value = 1
		vi.useFakeTimers()
		const setTimeoutSpy = vi.spyOn(global, "setTimeout")
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()

		const intervalCall = setTimeoutSpy.mock.calls.find(([, ms]) => ms === 1500)
		expect(intervalCall).toBeDefined()

		setTimeoutSpy.mockRestore()
	})

	it("uses a changed poll interval on the next scheduled tick", async () => {
		vi.useFakeTimers()
		const setTimeoutSpy = vi.spyOn(global, "setTimeout")
		const handler = new DiscordRpcHandler(
			fakeDiscord().client,
			fakeVlc(() => status()),
			fakePresence(),
			new FakeClock(),
		)
		handler.startUpdateLoop()
		mockPresenceUpdateInterval.value = 3000
		await vi.advanceTimersByTimeAsync(1500)

		expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === 3000)).toBe(true)
		handler.stopUpdateLoop()
		setTimeoutSpy.mockRestore()
	})
})

describe("DiscordRpcHandler last sent presence", () => {
	it("reports nothing looked at yet before the first poll", () => {
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		expect(handler.getLastPresence()).toEqual({ kind: "unknown" })
	})

	it("reports the very data it handed to Discord, and when it went out", async () => {
		vi.useFakeTimers()
		const clock = new FakeClock()
		clock.advance(4200)
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), clock)

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		expect(handler.getLastPresence()).toEqual({
			kind: "sent",
			presence: PRESENCE,
			sentAt: 4200,
			applicationName: APPLICATION_NAME,
		})
	})

	it("keeps reporting the last sent presence across a poll the diff skipped", async () => {
		vi.useFakeTimers()
		const clock = new FakeClock()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), clock)

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		clock.advance(1500)
		await vi.advanceTimersByTimeAsync(1500)

		expect(discord.calls.update).toBe(1)
		expect(handler.getLastPresence()).toEqual({
			kind: "sent",
			presence: PRESENCE,
			sentAt: 0,
			applicationName: APPLICATION_NAME,
		})
	})

	it("reports nothing sent when Discord refused the update", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		discord.setUpdateAccepted(false)
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		expect(discord.calls.update).toBe(1)
		expect(handler.getLastPresence()).toEqual({ kind: "unknown" })
	})

	it("reports a cleared presence while the RPC is disabled", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		discord.setRpcEnabled(false)
		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "rpc-disabled" })
	})

	it("reports a cleared presence when VLC reports no status", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => null)
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "vlc-unavailable" })
	})

	it("reports a cleared presence when the state machine produced none", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status({ status: "stopped" }))
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(null), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "playback-stopped" })
	})

	it("reports a cleared presence once the loop stops, the activity is gone", async () => {
		vi.useFakeTimers()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), new FakeClock())

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)
		handler.stopUpdateLoop()

		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "loop-stopped" })
	})

	it("reports the fresh presence after the RPC comes back on", async () => {
		vi.useFakeTimers()
		const clock = new FakeClock()
		const discord = fakeDiscord()
		const vlc = fakeVlc(() => status())
		const handler = new DiscordRpcHandler(discord.client, vlc, fakePresence(), clock)

		handler.startUpdateLoop()
		await vi.advanceTimersByTimeAsync(0)

		discord.setRpcEnabled(false)
		clock.advance(1500)
		await vi.advanceTimersByTimeAsync(1500)
		expect(handler.getLastPresence()).toEqual({ kind: "cleared", reason: "rpc-disabled" })

		discord.setRpcEnabled(true)
		clock.advance(1500)
		await vi.advanceTimersByTimeAsync(1500)

		expect(handler.getLastPresence()).toEqual({
			kind: "sent",
			presence: PRESENCE,
			sentAt: 3000,
			applicationName: APPLICATION_NAME,
		})
	})
})
