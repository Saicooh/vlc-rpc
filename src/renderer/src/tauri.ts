import type { IpcEvent, IpcEventPayload } from "@shared/ipc"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { createApi } from "../../preload/api"

window.api = createApi({
	typedInvoke:
		(channel) =>
		(...args) =>
			invoke("request", { channel, args }),
	onEvent<E extends IpcEvent>(event: E, callback: (payload: IpcEventPayload<E>) => void) {
		let active = true
		const stop = listen<IpcEventPayload<E>>(event, ({ payload }) => {
			if (active) callback(payload)
		})
		return () => {
			active = false
			void stop.then((unlisten) => unlisten())
		}
	},
})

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
