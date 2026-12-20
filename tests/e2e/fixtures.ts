import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer as httpServer } from "node:http"
import { type Socket, createServer as ipcServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { type Browser, chromium } from "@playwright/test"
import { type ElectronApplication, type Page, _electron, test as base } from "@playwright/test"
import type { AppConfig } from "@shared/config/app-config"

interface RpcMessage {
	cmd: string
	nonce?: string
	args?: { activity?: { details?: string; state?: string } }
}

export class Session {
	private app!: ElectronApplication
	private launchedAt = 0
	firstActivityMs?: number
	private native?: ChildProcess
	private browser?: Browser
	private readonly tauri = process.env.VLC_RPC_DESKTOP === "tauri"

	private async attach() {
		const portFile = join(this.root, "profile/WebView2/EBWebView/DevToolsActivePort")
		let error: unknown
		for (let i = 0; i < 120; i++) {
			if (this.native?.exitCode !== null) break
			try {
				const port = Number((await readFile(portFile, "utf8")).split("\n")[0])
				const endpoint = `http://127.0.0.1:${port}`
				const browser = await chromium.connectOverCDP(endpoint, { timeout: 1500 })
				this.browser = browser
				const context = browser.contexts()[0]
				if (!context) throw new Error("Missing WebView2 context")
				const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 2000 }))
				await page.waitForFunction(() => Boolean(window.api?.vlc), undefined, { timeout: 5000 })
				await page.waitForLoadState("domcontentloaded", { timeout: 3000 })
				page.on("pageerror", (err) => console.error("WebView2:", err.message))
				this.page = page
				return
			} catch (reason) {
				error = reason
				await delay(100)
			}
		}
		const log = await readFile(join(this.root, "profile/desktop.log"), "utf8").catch(() => "")
		throw new Error(
			`WebView2 did not start. Exit ${this.native?.exitCode} ${error} ${log.slice(-1500)}`,
		)
	}
	async zoom(factor: number) {
		if (!this.tauri)
			return this.app.evaluate(
				({ BrowserWindow }, value) =>
					BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(value),
				factor,
			)
		const before = await this.page.evaluate(() => window.innerWidth)
		this.native?.stdin?.write(factor === 2 ? "zoom-in\n" : "zoom-out\n")
		await this.page.waitForFunction((width) => window.innerWidth !== width, before)
	}
	async capture() {
		if (this.tauri) return this.page.screenshot()
		const data = await this.app.evaluate(async ({ BrowserWindow }) => {
			const window = BrowserWindow.getAllWindows()[0]
			if (!window) throw new Error("Missing Electron window")
			return (await window.webContents.capturePage()).toPNG().toString("base64")
		})
		return Buffer.from(data, "base64")
	}
	async visible() {
		if (this.tauri) return this.page.evaluate(() => window.api.app.isVisible())
		return this.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())
	}
	async windowCount() {
		if (this.tauri) return this.page.isClosed() ? 0 : 1
		return this.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
	}
	exitCode() {
		return this.tauri ? this.native?.exitCode : this.app.process().exitCode
	}
	async show(recreate = false) {
		if (this.tauri) {
			this.native?.stdin?.write("show\n")
			if (recreate) await this.attach()
			return
		}
		const reopened = recreate ? this.app.waitForEvent("window") : null
		await this.app.evaluate(({ app }) => app.emit("activate"))
		if (reopened) this.page = await reopened
	}
	/** The tray menu is native, so the test build takes its clicks on stdin. */
	clickTray(id: string) {
		this.native?.stdin?.write(`menu ${id}\n`)
	}
	/** A read-only file makes every attempt to save the settings fail. */
	async lockConfig(locked: boolean) {
		await chmod(join(this.root, "profile/vlc-rpc-config.json"), locked ? 0o444 : 0o666)
	}
	async log() {
		return readFile(join(this.root, "profile/desktop.log"), "utf8")
	}
	private async close() {
		if (!this.tauri) return this.app?.close()
		const child = this.native
		if (child && child.exitCode === null) {
			const closed = once(child, "exit")
			child.stdin?.end("exit\n")
			const timeout = setTimeout(() => child.kill(), 4000)
			await closed
			clearTimeout(timeout)
		}
		await this.browser?.close().catch(() => {})
	}

	page!: Page
	discordOnline = true
	readonly commands: RpcMessage[] = []
	private readonly sockets = new Set<Socket>()
	private readonly pipe = `\\\\.\\pipe\\vlc-rpc-e2e-${randomUUID()}`
	private port = 0
	private root = ""
	private rawStatus = ""
	private playlist = ""
	async seedAnime() {
		const work = {
			title: "Anime Demo",
			poster: this.coverUrl,
			mediaKind: "tv",
			sourceUrl: "https://anilist.co/anime/123",
			sourceName: "AniList",
		}
		const entry = { status: "resolved", version: 3, work, lastAccessedAt: Date.now() }
		await writeFile(
			join(this.root, "profile/catalog-cache.json"),
			JSON.stringify({ entries: { "tv:Anime Demo|1": entry } }),
		)
	}
	get coverUrl() {
		return `http://localhost:${this.port}/cover.png`
	}
	private readonly vlc = httpServer((request, response) => {
		if (request.url === "/cover.png") {
			response.setHeader("Content-Type", "image/png")
			response.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]))
			return
		}
		if (request.headers.authorization !== `Basic ${Buffer.from(":e2e").toString("base64")}`) {
			response.writeHead(401)
			response.end()
			return
		}
		response.setHeader("Content-Type", "application/json")
		response.end(request.url?.includes("playlist") ? this.playlist : this.rawStatus)
	})
	private readonly discord = ipcServer((socket) => {
		if (!this.discordOnline) {
			socket.destroy()
			return
		}
		this.sockets.add(socket)
		socket.on("close", () => this.sockets.delete(socket))
		socket.on("error", () => {})
		let buffer = Buffer.alloc(0)
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk])
			while (buffer.length >= 8) {
				const length = buffer.readUInt32LE(4)
				if (buffer.length < length + 8) break
				const opcode = buffer.readUInt32LE(0)
				const message = JSON.parse(buffer.subarray(8, length + 8).toString()) as RpcMessage
				buffer = buffer.subarray(length + 8)
				const reply =
					opcode === 0
						? {
								cmd: "DISPATCH",
								evt: "READY",
								data: { user: { id: "1", username: "E2E", discriminator: "0", avatar: null } },
							}
						: {
								cmd: message.cmd,
								nonce: message.nonce,
								data: { ...message.args?.activity, name: "VLC Discord RP" },
							}
				if (opcode === 1) {
					this.commands.push(message)
					if (message.args?.activity?.details && !this.firstActivityMs)
						this.firstActivityMs = Math.round(performance.now() - this.launchedAt)
				}
				const payload = Buffer.from(JSON.stringify(reply))
				const header = Buffer.alloc(8)
				header.writeUInt32LE(1, 0)
				header.writeUInt32LE(payload.length, 4)
				socket.write(Buffer.concat([header, payload]))
			}
		})
	})

	get pid() {
		return this.native?.pid
	}
	async start(firstRun: boolean, trayOnly = false): Promise<void> {
		this.root = await mkdtemp(join(tmpdir(), "vlc-rpc-e2e-"))
		await mkdir(join(this.root, "profile"))
		await mkdir(join(this.root, "vlc"))
		await new Promise<void>((done) => this.vlc.listen(0, "localhost", done))
		const address = this.vlc.address()
		if (!address || typeof address === "string") throw new Error("Missing VLC HTTP port")
		this.port = address.port
		await new Promise<void>((done, fail) => {
			this.discord.once("error", fail)
			this.discord.listen(this.pipe, done)
		})
		const fixtureRoot = resolve("src/main/features/vlc/__fixtures__")
		this.rawStatus = await readFile(join(fixtureRoot, "video-movie.status.json"), "utf8")
		this.playlist = await readFile(join(fixtureRoot, "video-movie.playlist.json"), "utf8")
		const config: Partial<AppConfig> = {
			isFirstRun: firstRun,
			startWithSystem: false,
			allowLocalArtworkUploads: firstRun,
			vlc: { httpPort: this.port, httpPassword: "e2e", httpEnabled: true },
		}
		await writeFile(join(this.root, "profile/vlc-rpc-config.json"), JSON.stringify(config))
		await writeFile(
			join(this.root, "vlc/vlcrc"),
			`[core]\nextraintf=http\nhttp-port=${this.port}\nhttp-password=e2e\n`,
		)
		await this.launch(trayOnly)
	}

	private async launch(trayOnly = false): Promise<void> {
		const env = Object.fromEntries(
			Object.entries(process.env).filter(
				(entry): entry is [string, string] =>
					entry[1] !== undefined && entry[0] !== "ELECTRON_RUN_AS_NODE",
			),
		)
		if (this.tauri) {
			this.launchedAt = performance.now()
			this.native = spawn(
				resolve(process.env.VLC_RPC_E2E_BINARY ?? "src-tauri/target/debug/vlc-rpc.exe"),
				trayOnly ? ["--start-minimized"] : [],
				{
					env: {
						...env,
						APPDATA: this.root,
						VLC_RPC_E2E_ROOT: this.root,
						VLC_RPC_E2E_PIPE: this.pipe,
						VLC_RPC_E2E_PORT: String(this.port),
						WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0",
					},
					stdio: ["pipe", "inherit", "inherit"],
					windowsHide: true,
				},
			)
			if (!trayOnly) await this.attach()
			return
		}
		this.app = await _electron.launch({
			args: [resolve("tests/e2e/launch.cjs")],
			env: {
				...env,
				APPDATA: this.root,
				VLC_RPC_E2E_ROOT: this.root,
				VLC_RPC_E2E_PIPE: this.pipe,
				VLC_RPC_E2E_PORT: String(this.port),
			},
		})
		this.page = await this.app.firstWindow()
		await this.page.waitForLoadState("domcontentloaded")
	}

	async restart(): Promise<void> {
		await this.close()
		await this.launch()
	}

	async playFixture(name: "audio-tagged-no-art" | "video-tv-show" | "video-anime" | "paused") {
		const dir = resolve("src/main/features/vlc/__fixtures__")
		const raw = JSON.parse(await readFile(join(dir, `${name}.status.json`), "utf8"))
		raw.currentplid = Number(JSON.parse(this.rawStatus).currentplid) + 1
		this.rawStatus = JSON.stringify(raw)
		const filename = raw.information.category.meta.filename
		this.playlist = JSON.stringify({
			children: [
				{
					id: String(raw.currentplid),
					name: filename,
					uri: `file:///C:/Series/${encodeURIComponent(filename)}`,
					current: "current",
				},
			],
		})
	}

	playFile(uri: string): void {
		const raw = JSON.parse(this.rawStatus)
		raw.currentplid += 1
		const filename = decodeURIComponent(uri.split("/").at(-1) ?? "clip.mkv")
		raw.information.category.meta.filename = filename
		this.rawStatus = JSON.stringify(raw)
		this.playlist = JSON.stringify({
			children: [{ id: String(raw.currentplid), uri, name: filename, current: "current" }],
		})
	}

	async setVlcOnline(online: boolean): Promise<void> {
		if (online) {
			await new Promise<void>((done) => this.vlc.listen(this.port, "localhost", done))
		} else {
			this.vlc.closeAllConnections()
			await new Promise<void>((done) => this.vlc.close(() => done()))
		}
	}

	disconnectDiscord(): void {
		this.discordOnline = false
		for (const socket of this.sockets) socket.destroy()
	}

	async vlcrc(): Promise<string> {
		return readFile(join(this.root, "vlc/vlcrc"), "utf8")
	}

	async stop(): Promise<void> {
		try {
			await this.close()
		} finally {
			for (const socket of this.sockets) socket.destroy()
			this.vlc.closeAllConnections()
			await Promise.all([
				new Promise<void>((done) => this.vlc.close(() => done())),
				new Promise<void>((done) => this.discord.close(() => done())),
			])
			if (
				resolve(dirname(this.root)) === resolve(tmpdir()) &&
				basename(this.root).startsWith("vlc-rpc-e2e-")
			) {
				await rm(this.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
			}
		}
	}
}

export const test = base.extend<{ session: Session; firstRun: boolean }>({
	firstRun: [false, { option: true }],
	session: async ({ firstRun }, use, testInfo) => {
		const session = new Session()
		try {
			await session.start(firstRun)
			await use(session)
		} finally {
			if (session.page && testInfo.status !== testInfo.expectedStatus) {
				await session.page.screenshot({ path: testInfo.outputPath("failure.png") }).catch(() => {})
			}
			await session.stop()
		}
	},
})

export { expect } from "@playwright/test"
