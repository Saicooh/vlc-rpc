import { SystemClock } from "@main/core/clock"
import type { UpdateAvailability } from "@shared/updates/update.types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

const { state, updaterMock, logCalls, openExternal } = vi.hoisted(() => {
	const state = {
		checkBehavior: "available" as "available" | "none" | "fails" | "hangs",
		availableVersion: "5.0.0",
	}
	const listeners = new Map<string, Array<(payload: unknown) => void>>()
	const logCalls: Array<{ level: string; message: string; args: unknown[] }> = []

	const emit = (event: string, payload?: unknown): void => {
		for (const listener of listeners.get(event) ?? []) listener(payload)
	}

	const autoUpdater = {
		on(event: string, listener: (payload: unknown) => void): void {
			const list = listeners.get(event) ?? []
			list.push(listener)
			listeners.set(event, list)
		},
		checkForUpdates: vi.fn(async () => {
			if (state.checkBehavior === "hangs") {
				await new Promise<never>(() => {})
			}
			if (state.checkBehavior === "fails") {
				const error = new Error(
					"net::ERR_INTERNET_DISCONNECTED https://api.github.com/repos/o/r/releases/latest",
				)
				emit("error", error)
				throw error
			}
			if (state.checkBehavior === "none") {
				emit("update-not-available", null)
				return
			}

			emit("update-available", { version: state.availableVersion })
		}),
		downloadUpdate: vi.fn(async () => {}),
		quitAndInstall: vi.fn(),
	}

	return {
		state,
		logCalls,
		updaterMock: {
			autoUpdater,
			emit,
			reset(): void {
				listeners.clear()
				autoUpdater.checkForUpdates.mockClear()
				autoUpdater.downloadUpdate.mockClear()
				autoUpdater.quitAndInstall.mockClear()
			},
		},
		openExternal: vi.fn((_url: string) => {}),
	}
})

vi.mock("@main/core/logger", () => ({
	logger: {
		info: (message: string, ...args: unknown[]) => logCalls.push({ level: "info", message, args }),
		warn: (message: string, ...args: unknown[]) => logCalls.push({ level: "warn", message, args }),
		error: (message: string, ...args: unknown[]) =>
			logCalls.push({ level: "error", message, args }),
	},
}))

vi.mock("@engine/desktop", () => ({ appVersion: "4.0.2", isDev: false, openExternal }))

vi.mock("@engine/updates", () => ({ autoUpdater: updaterMock.autoUpdater }))

import { Updater } from "./app.updater"

function makeUpdater(options: { portable?: boolean } = {}) {
	const announced: UpdateAvailability[] = []
	const updater = new Updater(new SystemClock(), options.portable ? "portable" : "setup")
	updater.bindNotifications((value) => announced.push(value))

	return { updater, announced }
}

beforeEach(() => {
	vi.useFakeTimers()
	updaterMock.reset()
	openExternal.mockClear()
	logCalls.length = 0
	state.checkBehavior = "available"
	state.availableVersion = "5.0.0"
})

afterEach(() => {
	vi.useRealTimers()
})

const checks = () => updaterMock.autoUpdater.checkForUpdates.mock.calls.length

describe("A long running install noticing a release", () => {
	it("checks shortly after start and then keeps checking on its own", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "none"

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		expect(checks()).toBe(1)

		await vi.advanceTimersByTimeAsync(6 * HOUR_MS)
		expect(checks()).toBe(2)

		await vi.advanceTimersByTimeAsync(6 * HOUR_MS)
		expect(checks()).toBe(3)

		updater.stop()
	})

	it("stops checking once the app is stopping", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "none"

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		updater.stop()

		await vi.advanceTimersByTimeAsync(24 * HOUR_MS)
		expect(checks()).toBe(1)
	})

	it("never runs two checks at once", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "hangs"

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		expect(checks()).toBe(1)

		expect(await updater.checkNow()).toEqual({ kind: "busy" })
		await vi.advanceTimersByTimeAsync(12 * HOUR_MS)

		expect(checks()).toBe(1)
		updater.stop()
	})

	it("checks when the window is opened, but not on every open", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "none"

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		expect(checks()).toBe(1)

		updater.checkOnOpenedWindow()
		await vi.advanceTimersByTimeAsync(0)
		expect(checks()).toBe(1)

		await vi.advanceTimersByTimeAsync(31 * MINUTE_MS)
		updater.checkOnOpenedWindow()
		await vi.advanceTimersByTimeAsync(0)
		expect(checks()).toBe(2)

		updater.stop()
	})
})

describe("GitHub being unreachable", () => {
	it("retries on a widening delay instead of hammering", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "fails"

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		expect(checks()).toBe(1)

		await vi.advanceTimersByTimeAsync(59 * 1000)
		expect(checks()).toBe(1)

		await vi.advanceTimersByTimeAsync(1000)
		expect(checks()).toBe(2)

		await vi.advanceTimersByTimeAsync(5 * MINUTE_MS)
		expect(checks()).toBe(3)

		await vi.advanceTimersByTimeAsync(15 * MINUTE_MS)
		expect(checks()).toBe(4)

		// Out of attempts: the next request waits for the ordinary cadence.
		await vi.advanceTimersByTimeAsync(2 * HOUR_MS)
		expect(checks()).toBe(4)

		updater.stop()
	})

	it("drops a pending retry when the app stops", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "fails"

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		updater.stop()

		await vi.advanceTimersByTimeAsync(2 * HOUR_MS)
		expect(checks()).toBe(1)
	})

	it("does not retry the check when the failure came from the download", async () => {
		const { updater } = makeUpdater()

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		updater.downloadUpdate()
		expect(updaterMock.autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)

		updaterMock.emit("error", new Error("download died"))
		await vi.advanceTimersByTimeAsync(2 * HOUR_MS)

		expect(checks()).toBe(1)
		updater.stop()
	})

	it("answers a user who asked for the check, without quoting the error back", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "fails"

		const answer = await updater.checkNow()
		await vi.advanceTimersByTimeAsync(0)

		// The panel that asked gets the failure to write down, and nothing is put in
		// front of anybody: the error carries the feed url and a url can carry a key.
		expect(answer).toEqual({ kind: "failed" })
		expect(JSON.stringify(answer)).not.toContain("github.com")
		expect(JSON.stringify(answer)).not.toContain("net::ERR")
	})

	it("answers the same user that the release is there, or that nothing is", async () => {
		const { updater } = makeUpdater()

		expect(await updater.checkNow()).toEqual({ kind: "found", version: "5.0.0" })

		state.checkBehavior = "none"
		expect(await updater.checkNow()).toEqual({ kind: "up-to-date" })
	})

	it("logs the name of a failure, never the error and never a url", async () => {
		const { updater } = makeUpdater()
		state.checkBehavior = "fails"

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		updater.stop()

		const serialized = JSON.stringify(logCalls)
		expect(serialized).not.toContain("github.com")
		expect(logCalls.flatMap((call) => call.args).some((arg) => arg instanceof Error)).toBe(false)
		expect(logCalls.some((call) => JSON.stringify(call.args).includes("net::ERR"))).toBe(false)
		expect(logCalls.some((call) => JSON.stringify(call).includes("Error"))).toBe(true)
	})
})

describe("Announcing a release", () => {
	it("says so once per version, not on every check", async () => {
		const { updater, announced } = makeUpdater()

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)

		await vi.advanceTimersByTimeAsync(6 * HOUR_MS)
		await vi.advanceTimersByTimeAsync(6 * HOUR_MS)

		expect(announced).toEqual([{ kind: "available", version: "5.0.0" }])

		updater.stop()
	})

	it("forgets it when a later check says the release is gone", async () => {
		const { updater } = makeUpdater()

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)
		expect(updater.getCurrentUpdate().kind).toBe("available")

		state.checkBehavior = "none"
		await vi.advanceTimersByTimeAsync(6 * HOUR_MS)

		expect(updater.getCurrentUpdate()).toEqual({ kind: "none" })

		updater.stop()
	})

	it("downloads nothing until it is asked to", async () => {
		const { updater } = makeUpdater()

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)

		expect(updaterMock.autoUpdater.downloadUpdate).not.toHaveBeenCalled()

		updater.stop()
	})
})

describe("An installed copy taking the update", () => {
	it("reports the download as it runs, and restarts once it lands", async () => {
		const { updater, announced } = makeUpdater()

		expect(updater.getInstallationType()).toBe("setup")

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)

		updater.downloadUpdate()
		updaterMock.emit("download-progress", { percent: 41.7 })
		updaterMock.emit("update-downloaded", { version: "5.0.0" })
		await vi.advanceTimersByTimeAsync(10)

		expect(announced).toEqual([
			{ kind: "available", version: "5.0.0" },
			{ kind: "downloading", version: "5.0.0", percent: 42 },
			{ kind: "ready", version: "5.0.0" },
		])
		// The press that started this said the app restarts to finish, so it does.
		expect(updaterMock.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)

		updater.stop()
	})

	it("names the version again when the download dies, so it can be taken up once more", async () => {
		const { updater } = makeUpdater()

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)

		updater.downloadUpdate()
		updaterMock.emit("download-progress", { percent: 12 })
		updaterMock.emit("error", new Error("download died"))

		expect(updater.getCurrentUpdate()).toEqual({ kind: "failed", version: "5.0.0" })
		expect(updaterMock.autoUpdater.quitAndInstall).not.toHaveBeenCalled()

		updater.stop()
	})
})

describe("A portable copy", () => {
	it("is offered the release page, not a download it cannot install", async () => {
		const { updater } = makeUpdater({ portable: true })

		expect(updater.getInstallationType()).toBe("portable")

		updater.start()
		await vi.advanceTimersByTimeAsync(3000)

		expect(updater.getCurrentUpdate()).toEqual({ kind: "available", version: "5.0.0" })
		expect(updaterMock.autoUpdater.downloadUpdate).not.toHaveBeenCalled()

		updater.stop()
	})

	it("refuses a download asked for from the renderer", async () => {
		const { updater } = makeUpdater({ portable: true })

		updater.downloadUpdate()
		await vi.advanceTimersByTimeAsync(0)

		expect(updaterMock.autoUpdater.downloadUpdate).not.toHaveBeenCalled()
		expect(openExternal).toHaveBeenCalledTimes(1)
		expect(String(openExternal.mock.calls[0]?.[0])).toContain("github.com/Saicooh/vlc-rpc/releases")
	})

	it("refuses to install over itself", async () => {
		const { updater } = makeUpdater({ portable: true })

		updater.installNow()
		await vi.advanceTimersByTimeAsync(0)

		expect(updaterMock.autoUpdater.quitAndInstall).not.toHaveBeenCalled()
		expect(openExternal).toHaveBeenCalledTimes(1)
	})
})
