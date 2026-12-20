import type { AppConfig } from "@shared/config/app-config"
import type { IpcChannel, IpcEvent, IpcEventPayload, IpcRequest, IpcResponse } from "@shared/ipc"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"

function channel<C extends IpcChannel>(name: C) {
	return (...args: IpcRequest<C>): Promise<IpcResponse<C>> =>
		invoke("request", { channel: name, args })
}

function event<E extends IpcEvent>(name: E) {
	return (callback: (payload: IpcEventPayload<E>) => void): (() => void) => {
		let active = true
		const stop = listen<IpcEventPayload<E>>(name, ({ payload }) => {
			if (active) callback(payload)
		})
		return () => {
			active = false
			void stop.then((unlisten) => unlisten())
		}
	}
}

/** Everything the interface may ask of the app, and the only way it can ask. */
const api = {
	privacy: {
		describe: channel("privacy:describe"),
		excludeCurrent: channel("privacy:exclude-current"),
		remove: channel("privacy:remove"),
	},
	config: {
		get: channel("config:get") as <T = AppConfig>(key?: string) => Promise<T>,
		set: channel("config:set"),
	},
	metadata: {
		clearCache: channel("metadata:clear-cache"),
	},
	vlc: {
		getConfig: channel("vlc:config:get"),
		setupConfig: channel("vlc:config:set"),
		getStatus: channel("vlc:status:get"),
		checkStatus: channel("vlc:status:check"),
	},
	discord: {
		connect: channel("discord:connect"),
		getStatus: channel("discord:status"),
		updatePresence: channel("discord:update"),
		reconnect: channel("discord:reconnect"),
		getLastPresence: channel("discord:presence:last"),
	},
	media: {
		getMediaInfo: channel("media:get-info"),
		retryLookup: channel("media:retry-lookup"),
		previewFrames: channel("media:preview-frames"),
		selectFrame: channel("media:select-frame"),
		resetFrame: channel("media:reset-frame"),
	},
	image: {
		getAsDataUrl: channel("image:proxy"),
	},
	overrides: {
		list: channel("overrides:list"),
		save: channel("overrides:save"),
		remove: channel("overrides:delete"),
	},
	app: {
		minimize: channel("window:minimize"),
		maximize: channel("window:maximize"),
		close: channel("window:close"),
		isMaximized: channel("window:is-maximized"),
		isVisible: channel("window:is-visible"),
		setDraft: channel("window:set-draft"),
		setStartWithSystem: channel("app:set-start-with-system"),
		onMaximizedChange: event("window:maximized-change"),
		onVisibilityChange: event("window:visibility-change"),
	},
	update: {
		check: channel("update:check"),
		download: channel("update:download"),
		getStatus: channel("update:status"),
		getCurrent: channel("update:current"),
		getInstallationType: channel("update:installation-type"),
		openReleasePage: channel("update:open-release-page"),
		onAvailability: event("update:availability"),
	},
}

declare global {
	interface Window {
		api: typeof api
	}
}
window.api = api

document.addEventListener("mousedown", (event) => {
	if (
		event.button !== 0 ||
		!(event.target instanceof Element) ||
		!event.target.closest(".app-titlebar") ||
		event.target.closest(".no-drag, button, input, a")
	)
		return
	if (event.detail === 2) void window.api.app.maximize()
	else void getCurrentWindow().startDragging()
})

// WebView2 offers Reload and Print here. A reload drops an unsaved correction.
document.addEventListener("contextmenu", (event) => {
	const editable = event.target instanceof Element && event.target.closest("input, textarea")
	if (!editable) event.preventDefault()
})

document.addEventListener("click", (event) => {
	const anchor = event.target instanceof Element && event.target.closest("a")
	if (!anchor || anchor.origin === location.origin) return
	event.preventDefault()
	if (["http:", "https:"].includes(anchor.protocol))
		void invoke("open_external", { url: anchor.href })
})
