import { join } from "node:path"
import { is } from "@electron-toolkit/utils"
import { configService } from "@main/core/config"
import { registerHandler } from "@main/core/ipc"
import { logger } from "@main/core/logger"
import type { Client as DiscordClient } from "@main/features/discord"
import { BrowserWindow, app, session, shell } from "electron"
import { isSafeExternalUrl } from "./app.external-url"
import { Startup, shouldStartHidden } from "./app.startup"
import type { Tray } from "./app.tray"

export class Window {
	private mainWindow: BrowserWindow | null = null
	private pendingWindow: Promise<BrowserWindow | null> | null = null
	private showRequested = false
	private cspConfigured = false
	private hasDraft = false

	constructor(
		private readonly discord: DiscordClient,
		private readonly tray: Tray,
		private readonly onWindowClosed?: () => void,
	) {
		this.registerIpcHandlers()
	}

	private registerIpcHandlers(): void {
		registerHandler("window:minimize", () => {
			if (this.canMinimizeToTray()) {
				this.mainWindow?.close()
			} else {
				this.mainWindow?.minimize()
			}
			return undefined
		})

		registerHandler("window:maximize", () => {
			if (this.mainWindow?.isMaximized()) {
				this.mainWindow.unmaximize()
			} else {
				this.mainWindow?.maximize()
			}
			return undefined
		})

		registerHandler("window:close", () => {
			this.mainWindow?.close()
			return undefined
		})

		registerHandler("window:is-maximized", () => {
			return this.mainWindow?.isMaximized() || false
		})

		registerHandler("window:is-visible", () => this.mainWindow?.isVisible() ?? false)
		registerHandler("window:set-draft", (dirty) => {
			this.hasDraft = dirty
			return undefined
		})

		registerHandler("system:platform", () => {
			return process.platform
		})
	}

	private shouldStartMinimized(): boolean {
		return shouldStartHidden(
			configService.get(),
			this.tray.isAvailable(),
			Startup.wasLaunchedAtLogin(),
			process.argv,
		)
	}

	private canMinimizeToTray(): boolean {
		return !app.isQuitting && configService.get("minimizeToTray") && this.tray.isAvailable()
	}

	private configureCsp(): void {
		if (this.cspConfigured) {
			return
		}
		this.cspConfigured = true

		const scriptSrc = is.dev ? "'self' 'unsafe-inline' 'unsafe-eval'" : "'self'"
		session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
			callback({
				responseHeaders: {
					...details.responseHeaders,
					"Content-Security-Policy": [
						`default-src 'self'; script-src ${scriptSrc}; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:;`,
					],
				},
			})
		})
	}

	public async createWindow(options?: { forceShow?: boolean }): Promise<BrowserWindow | null> {
		if (options?.forceShow) {
			this.showRequested = true
		}

		if (this.mainWindow && !this.mainWindow.isDestroyed()) {
			return this.mainWindow
		}

		if (this.pendingWindow) {
			return this.pendingWindow
		}

		const pending = this.openWindow()
		this.pendingWindow = pending
		try {
			return await pending
		} finally {
			if (this.pendingWindow === pending) {
				this.pendingWindow = null
			}
		}
	}

	private async openWindow(): Promise<BrowserWindow | null> {
		await this.tray.whenReady()

		const forceShow = this.showRequested
		this.showRequested = false

		if (!forceShow && this.shouldStartMinimized()) {
			logger.info("Starting minimized to system tray")
			return null
		}

		this.configureCsp()

		const backgroundColor = "#000000" // the chrome plane, so the launch flash matches the rail

		const mainWindow = new BrowserWindow({
			width: 900,
			height: 680,
			minWidth: 750,
			minHeight: 600,
			show: false,
			autoHideMenuBar: true,
			backgroundColor,
			titleBarStyle: "hidden",
			trafficLightPosition: { x: 10, y: 10 },
			frame: false,
			roundedCorners: true,
			transparent: false,
			center: true,
			webPreferences: {
				preload: join(__dirname, "../preload/index.js"),
				sandbox: false,
				contextIsolation: true,
				nodeIntegration: false,
			},
		})
		this.mainWindow = mainWindow

		mainWindow.on("maximize", () => {
			this.mainWindow?.webContents.send("window:maximized-change", true)
		})

		mainWindow.on("unmaximize", () => {
			this.mainWindow?.webContents.send("window:maximized-change", false)
		})

		mainWindow.on("ready-to-show", () => {
			logger.info("Showing main window")
			this.mainWindow?.show()
		})

		mainWindow.webContents.setWindowOpenHandler((details) => {
			if (isSafeExternalUrl(details.url)) {
				void shell.openExternal(details.url).catch((error) => {
					logger.error(`Could not open external link: ${error}`)
				})
			}
			return { action: "deny" }
		})

		// Only a window with unsaved edits needs to stay alive in the tray.
		mainWindow.on("close", (event) => {
			if (this.hasDraft && this.canMinimizeToTray()) {
				event.preventDefault()
				mainWindow.hide()
			}
		})

		// @ts-ignore - 'minimize' event exists but TypeScript definitions might be incomplete
		mainWindow.on("minimize", (event: Electron.Event) => {
			if (this.canMinimizeToTray()) {
				event.preventDefault()
				mainWindow.close()
			}
		})

		mainWindow.on("closed", () => {
			if (this.mainWindow === mainWindow) {
				this.mainWindow = null
				this.hasDraft = false
				this.onWindowClosed?.()
			}
		})

		mainWindow.on("focus", () => {
			if (!this.discord.isConnected()) {
				logger.info("Window focused, trying to reconnect to Discord")
				this.discord.connect().catch((error) => {
					logger.error(`Failed to reconnect to Discord on window focus: ${error}`)
				})
			}
		})

		mainWindow.on("hide", () => {
			mainWindow.webContents.send("window:visibility-change", false)
		})

		mainWindow.on("show", () => {
			mainWindow.webContents.send("window:visibility-change", true)
			if (!this.discord.isConnected()) {
				logger.info("Window shown, trying to reconnect to Discord")
				this.discord.connect().catch((error) => {
					logger.error(`Failed to reconnect to Discord when showing window: ${error}`)
				})
			}
		})

		if (is.dev && process.env.ELECTRON_RENDERER_URL) {
			mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
		} else {
			mainWindow.loadFile(join(__dirname, "../renderer/index.html"))
		}

		logger.info("Main window created")
		return mainWindow
	}

	public showWindow(): void {
		if (!this.mainWindow || this.mainWindow.isDestroyed()) {
			void this.createWindow({ forceShow: true })
		} else {
			this.mainWindow.show()
			if (this.mainWindow.isMinimized()) {
				this.mainWindow.restore()
			}
			this.mainWindow.focus()
		}
	}
}
