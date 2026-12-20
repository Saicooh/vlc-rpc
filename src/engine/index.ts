import "./runtime"
import { configService as config } from "@main/core/config"
import { AppInfoHandler } from "@main/features/app/app-info.handler"
import { Startup, shouldStartHidden } from "@main/features/app/app.startup"
import { type InstallKind, UpdateHandler, Updater } from "@main/features/updates"
import { createServices } from "@main/services"
import { TEMPORARY_DISABLES, TRAY_LABELS } from "@shared/tray"
import { events, host, sync } from "./host"

declare const __ACOUSTID_KEY__: string
const { discord, discordRpcHandler, imageProxy, systemClock } = createServices(
	host.version,
	__ACOUSTID_KEY__,
)
const install: InstallKind = host.installed
	? { kind: "installed" }
	: { kind: "portable", reason: "portable-launcher" }
const startup = new Startup(install)
new AppInfoHandler(startup)
const updater = new Updater(systemClock, install)
new UpdateHandler(updater)
updater.bindNotifications((value) => sync("availability", value))

function refreshMenu() {
	const enabled = discord.isRpcEnabled()
	const settings = config.get()
	const language = settings.interfaceLanguage === "es" ? "es" : "en"
	const labels = TRAY_LABELS[language]
	let rpc: string = enabled ? labels.richPresence : labels.richPresenceOff
	if (!enabled && settings.rpcDisabledUntil) {
		const date = new Date(settings.rpcDisabledUntil)
		const time = [date.getHours(), date.getMinutes()]
			.map((n) => String(n).padStart(2, "0"))
			.join(":")
		rpc = labels.richPresenceUntil.replace("{time}", time)
	}
	sync("menu", labels, settings.minimizeToTray, settings.startWithSystem, rpc, enabled)
}
for (const key of [
	"minimizeToTray",
	"startWithSystem",
	"interfaceLanguage",
	"rpcEnabled",
	"rpcDisabledUntil",
] as const) {
	config.onChange(key, refreshMenu)
}
events.set("menu", (id) => {
	try {
		if (id === "minimize") config.set("minimizeToTray", !config.get("minimizeToTray"))
		if (id === "start") {
			const enabled = !config.get("startWithSystem")
			if (startup.setStartAtLogin(enabled)) config.set("startWithSystem", enabled)
		}
		if (id === "rpc") {
			if (discord.isRpcEnabled()) discord.disableRpc()
			else discord.enableRpc()
		}
		const temporary = TEMPORARY_DISABLES.find((item) => item.label === id)
		if (temporary) discord.disableRpcTemporary(temporary.minutes)
	} finally {
		// Windows flips the check mark on click, even when saving fails.
		discordRpcHandler.forceNextUpdate()
		refreshMenu()
	}
})
events.set("shown", () => {
	updater.checkOnOpenedWindow()
	void discord.connect()
})
events.set("closed", () => imageProxy.clear())
events.set("quit", () => {
	updater.stop()
	discordRpcHandler.stopUpdateLoop()
	void discord.close()
})
refreshMenu()
if (host.installed) startup.setStartAtLogin(config.get("startWithSystem"))
discordRpcHandler.startUpdateLoop()
updater.start()
sync("ready", shouldStartHidden(config.get(), true, Startup.wasLaunchedAtLogin(), host.argv))
