import { events, request, sync } from "./host"

type Listener = (payload?: unknown) => void
const listeners = new Map<string, Listener>()
events.set("progress", (percent) => listeners.get("download-progress")?.({ percent }))
export const autoUpdater = {
	on: (name: string, fn: Listener) => listeners.set(name, fn),
	async checkForUpdates() {
		try {
			const version = await request<string | null>("checkUpdate", [])
			listeners.get(version ? "update-available" : "update-not-available")?.({ version })
		} catch (error) {
			listeners.get("error")?.(error)
			throw error
		}
	},
	async downloadUpdate() {
		try {
			const version = await request<string>("downloadUpdate", [])
			listeners.get("update-downloaded")?.({ version })
		} catch (error) {
			listeners.get("error")?.(error)
			throw error
		}
	},
	quitAndInstall() {
		sync("installUpdate")
	},
}
