import {
	promises as fs,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const APP_CONFIG = { httpPort: 4321, httpPassword: "from-app-config", httpEnabled: false }
const configSetCalls: Array<[string, unknown]> = []

vi.mock("@main/core/logger", () => ({
	logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

vi.mock("@main/core/ipc", () => ({ registerHandler: () => {} }))

vi.mock("@engine/desktop", () => ({ isProcessRunning: async () => false }))

vi.mock("@main/core/config", () => ({
	configService: {
		get: (key?: string) => (key === "vlc" ? { ...APP_CONFIG } : {}),
		set: (key: string, value: unknown) => {
			configSetCalls.push([key, value])
		},
		delete: () => {},
	},
}))

vi.mock("./vlc.client", () => ({
	Client: class {
		updateConnectionInfo() {}
	},
}))

import { VlcConfigHandler } from "./vlc-config.handler"
import { Client } from "./vlc.client"

let root: string

/**
 * Points the handler at a throwaway vlcrc by faking where VLC keeps its config.
 *
 * Awaits `ready` before handing it back. The constructor starts a config sync it
 * cannot await, and `configSetCalls` is shared across tests, so a handler left
 * with that work in flight writes into whichever test happens to be running when
 * it lands.
 */
async function handlerFor(
	fixture: string | null,
	processCheck = async (): Promise<boolean | null> => false,
): Promise<VlcConfigHandler> {
	const vlcDir = join(root, "vlc")
	mkdirSync(vlcDir, { recursive: true })
	if (fixture) {
		copyFileSync(join(__dirname, "__fixtures__", `${fixture}.txt`), join(vlcDir, "vlcrc"))
	}
	process.env.APPDATA = root
	const handler = new VlcConfigHandler(new Client(), processCheck)
	await handler.ready
	return handler
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "vlcrc-"))
	configSetCalls.length = 0
})

afterEach(() => {
	rmSync(root, { recursive: true, force: true })
	vi.restoreAllMocks()
})

describe.runIf(process.platform === "win32")("getVlcConfig", () => {
	it("reads port and password from a configured vlcrc", async () => {
		const config = await (await handlerFor("vlcrc-configured")).getVlcConfig()

		expect(config.httpPort).toBe(9080)
		expect(config.httpPassword).toBe("TestPassword123")
		expect(config.httpEnabled).toBe(true)
	})

	it("reports http as disabled when every setting is commented out", async () => {
		// This fixture is what a fresh VLC install writes: every http setting
		// present but commented. See parseVlcConfig for the parsing fix.
		const config = await (await handlerFor("vlcrc-defaults")).getVlcConfig()

		expect(config.httpEnabled).toBe(false)
	})

	it("falls back to the app's own stored config when vlcrc is missing", async () => {
		// This fallback is intentional and documented on getVlcConfig: callers
		// that need to tell it apart from a real read use readVlcConfigFile via
		// synchronizeConfig instead, tested below.
		const config = await (await handlerFor(null)).getVlcConfig()

		expect(config).toEqual(APP_CONFIG)
	})
})

describe.runIf(process.platform === "win32")("synchronizeConfig", () => {
	// The constructor fires synchronizeConfig() itself, without awaiting it.
	// Awaiting its exposed .ready before resetting configSetCalls keeps that
	// initial run's side effect from leaking into the explicit call below.
	async function settledHandlerFor(fixture: string | null): Promise<VlcConfigHandler> {
		const handler = await handlerFor(fixture)
		configSetCalls.length = 0
		return handler
	}

	it("does not touch the app's config when vlcrc is missing", async () => {
		const handler = await settledHandlerFor(null)
		await handler.synchronizeConfig()

		expect(configSetCalls).toHaveLength(0)
	})

	it("updates the app's config to match a vlcrc that disagrees with it", async () => {
		// APP_CONFIG says httpEnabled: false; this vlcrc says true. Before the
		// fix, comparing getVlcConfig()'s fallback against itself meant a
		// missing file always looked "in sync", and a present but misparsed
		// file could go undetected the same way.
		const handler = await settledHandlerFor("vlcrc-configured")
		await handler.synchronizeConfig()

		expect(configSetCalls).toEqual([
			["vlc", { httpPort: 9080, httpPassword: "TestPassword123", httpEnabled: true }],
		])
	})

	it("leaves the app's config alone when vlcrc already agrees with it", async () => {
		// Written to match APP_CONFIG exactly: same port, no active interface
		// setting so httpEnabled parses false, and no password so it falls back
		// to APP_CONFIG's own, same as APP_CONFIG's stored password.
		mkdirSync(join(root, "vlc"), { recursive: true })
		writeFileSync(join(root, "vlc", "vlcrc"), "[core]\nhttp-port=4321\n")
		process.env.APPDATA = root
		const handler = new VlcConfigHandler(new Client())
		await handler.ready
		configSetCalls.length = 0

		await handler.synchronizeConfig()
		expect(await handler.getVlcConfig()).toEqual(APP_CONFIG)

		expect(configSetCalls).toHaveLength(0)
	})
})

describe.runIf(process.platform === "win32")("setupVlcConfig", () => {
	it("refuses to rewrite vlcrc while VLC is open", async () => {
		const handler = await handlerFor("vlcrc-defaults", async () => true)
		const file = join(root, "vlc", "vlcrc")
		const before = readFileSync(file, "utf-8")
		configSetCalls.length = 0

		const result = await handler.setupVlcConfig({
			httpPort: 9080,
			httpPassword: "secret",
			httpEnabled: true,
		})

		expect(result).toBe("vlc-running")
		expect(readFileSync(file, "utf-8")).toBe(before)
		expect(configSetCalls).toHaveLength(0)
	})

	it("refuses to write when the process check fails", async () => {
		const handler = await handlerFor(null, async () => null)
		configSetCalls.length = 0

		expect(
			await handler.setupVlcConfig({ httpPort: 9080, httpPassword: "secret", httpEnabled: true }),
		).toBe("process-unknown")
		expect(configSetCalls).toHaveLength(0)
	})

	it("writes vlcrc once VLC is closed", async () => {
		const handler = await handlerFor("vlcrc-defaults")
		const file = join(root, "vlc", "vlcrc")
		const original = readFileSync(file, "utf-8")
		configSetCalls.length = 0

		expect(
			await handler.setupVlcConfig({ httpPort: 9080, httpPassword: "secret", httpEnabled: true }),
		).toBe("saved")
		expect(readFileSync(file, "utf-8")).toContain("extraintf=http")
		expect(readFileSync(`${file}.bak`, "utf-8")).toBe(original)
		expect(configSetCalls).toHaveLength(1)
	})

	it("creates a new vlcrc without a backup when the file is absent", async () => {
		const handler = await handlerFor(null)
		const file = join(root, "vlc", "vlcrc")

		expect(
			await handler.setupVlcConfig({ httpPort: 9080, httpPassword: "secret", httpEnabled: true }),
		).toBe("saved")
		expect(readFileSync(file, "utf-8")).toContain("http-port=9080")
		expect(existsSync(`${file}.bak`)).toBe(false)
	})

	it("keeps vlcrc unchanged when reading it fails for a reason other than absence", async () => {
		const handler = await handlerFor("vlcrc-defaults")
		const file = join(root, "vlc", "vlcrc")
		const original = readFileSync(file, "utf-8")
		vi.spyOn(fs, "readFile").mockRejectedValueOnce(
			Object.assign(new Error("denied"), { code: "EACCES" }),
		)
		configSetCalls.length = 0

		expect(
			await handler.setupVlcConfig({ httpPort: 9080, httpPassword: "secret", httpEnabled: true }),
		).toBe("failed")
		expect(readFileSync(file, "utf-8")).toBe(original)
		expect(configSetCalls).toHaveLength(0)
	})

	it("leaves the original file intact if the replacement fails", async () => {
		const handler = await handlerFor("vlcrc-defaults")
		const file = join(root, "vlc", "vlcrc")
		const original = readFileSync(file, "utf-8")
		vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("locked"))
		configSetCalls.length = 0

		expect(
			await handler.setupVlcConfig({ httpPort: 9080, httpPassword: "secret", httpEnabled: true }),
		).toBe("failed")
		expect(readFileSync(file, "utf-8")).toBe(original)
		expect(readFileSync(`${file}.bak`, "utf-8")).toBe(original)
		expect(configSetCalls).toHaveLength(0)
	})
})
