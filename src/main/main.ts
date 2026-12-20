import { existsSync } from "node:fs"
import { electronApp, optimizer } from "@electron-toolkit/utils"
import { configService } from "@main/core/config"
import { logger } from "@main/core/logger"
import * as App from "@main/features/app"
import * as Updates from "@main/features/updates"
import { app } from "electron"
import { createServices } from "./services"

declare global {
	namespace Electron {
		interface App {
			isQuitting: boolean
		}
	}
}

app.isQuitting = false
// Release GPU resources while the app runs in the tray.
app.disableHardwareAcceleration()

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
	logger.info("Another instance is already running. Quitting this one.")
	app.quit()
} else {
	// Assigned once the composition root below runs inside whenReady(). A
	// second-instance launch that beats it finds undefined and no-ops.
	let window: App.Window | undefined
	let tray: App.Tray | undefined

	app.on("second-instance", () => {
		logger.info("Another instance tried to launch, focusing our window instead")
		window?.showWindow()
	})

	app.on("window-all-closed", (): void => {
		const minimizeToTray = configService.get("minimizeToTray")
		if (!minimizeToTray || !tray?.isAvailable()) {
			app.quit()
		}
	})

	app.whenReady().then(() => {
		logger.info("Application starting", {
			version: app.getVersion(),
			platform: process.platform,
			arch: process.arch,
			argv: process.argv,
			wasLaunchedAtStartup: App.Startup.wasLaunchedAtLogin(),
		})

		electronApp.setAppUserModelId("com.valentinmarquez.vlcdiscordrp")

		// Identifying audio by its sound needs a key of this application's own,
		// injected at build time. A clone without one keeps every other step of
		// the cover chain, and is told so here rather than once per track.
		//
		// electron-vite inlines the expression below before any module exists,
		// while tsconfig.node.json typechecks this file as CommonJS, where the
		// syntax is not allowed. Expecting the error rather than ignoring it: the
		// day that config changes, tsc reports the directive as unused.
		// @ts-expect-error TS1470, import.meta under a CommonJS typecheck
		const acoustIdKey: string = import.meta.env.MAIN_VITE_ACOUSTID_KEY ?? ""
		const { discord, discordRpcHandler, imageProxy, systemClock } = createServices(
			app.getVersion(),
			acoustIdKey,
		)
		// Asked once and answered once: the updater decides what it may offer from
		// this, and start at login is refused for the same copies, so the header
		// and the settings screen cannot disagree about what this copy is.
		const install = Updates.detectInstallKind(
			Updates.probeInstall(process.env, process.resourcesPath, existsSync),
		)
		const updater = new Updates.Updater(systemClock, install)
		const startup = new App.Startup(install)

		// The tray/window cycle, resolved in fixed order
		tray = new App.Tray(startup, discord)
		window = new App.Window(discord, tray, () => imageProxy.clear())
		tray.setWindow(window)

		// Handlers, one per feature
		new App.AppInfoHandler(startup)
		new Updates.UpdateHandler(updater)
		app.on("browser-window-created", (_, browserWindow) => {
			optimizer.watchWindowShortcuts(browserWindow)

			// Reopening from the tray creates a new window that needs update notifications.
			updater.setMainWindow(browserWindow)
		})

		void window.createWindow()

		const startWithSystem = configService.get("startWithSystem")
		startup.setStartAtLogin(startWithSystem)

		discordRpcHandler.startUpdateLoop()

		updater.start()

		app.on("activate", () => {
			window?.showWindow()
		})

		app.on("before-quit", () => {
			app.isQuitting = true
			updater.stop()
		})
	})
}
