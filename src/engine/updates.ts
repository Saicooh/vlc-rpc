import { events, request, sync } from "./host"

interface UpdateEvents {
	"update-available": { version: string }
	"update-not-available": null
	"download-progress": { percent: number }
	"update-downloaded": { version: string }
	error: unknown
}

type Listeners = { [E in keyof UpdateEvents]?: (payload: UpdateEvents[E]) => void }
const listeners: Listeners = {}
events.set("progress", (percent) => listeners["download-progress"]?.({ percent: Number(percent) }))

export const autoUpdater = {
	on<E extends keyof UpdateEvents>(name: E, listener: (payload: UpdateEvents[E]) => void): void {
		Object.assign(listeners, { [name]: listener })
	},
	async checkForUpdates(): Promise<void> {
		try {
			const version = await request<string | null>("checkUpdate", [])
			if (version) listeners["update-available"]?.({ version })
			else listeners["update-not-available"]?.(null)
		} catch (error) {
			listeners.error?.(error)
			throw error
		}
	},
	async downloadUpdate(): Promise<void> {
		try {
			const version = await request<string>("downloadUpdate", [])
			listeners["update-downloaded"]?.({ version })
		} catch (error) {
			listeners.error?.(error)
			throw error
		}
	},
	quitAndInstall(): void {
		sync("installUpdate")
	},
}
