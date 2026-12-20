import { electronAPI } from "@electron-toolkit/preload"
import { contextBridge } from "electron"
import { exposeLogger } from "electron-winston/preload"
import { createApi } from "./api"
import { onEvent, typedInvoke } from "./typed-bridge"

// The renderer logs through electron-winston, and reads config through the
// typed bridge below rather than through electron-conf's own renderer client.
exposeLogger()

const api = createApi({ typedInvoke, onEvent })

if (process.contextIsolated) {
	try {
		contextBridge.exposeInMainWorld("electron", electronAPI)
		contextBridge.exposeInMainWorld("api", api)
	} catch (error) {
		console.error(error)
	}
} else {
	// @ts-ignore (define in dts)
	window.electron = electronAPI
	// @ts-ignore (define in dts)
	window.api = api
}
