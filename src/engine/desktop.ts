import { handlers, host, sync } from "./host"

export const is = { dev: host.dev }
export const app = {
	getVersion: () => host.version,
	getAppPath: () => host.root,
	isPackaged: !host.dev,
	setLoginItemSettings: ({ openAtLogin }: { openAtLogin: boolean }) => sync("login", openAtLogin),
}
export const shell = { openExternal: (url: string) => sync("external", url) }
export const ipcMain = {
	handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) {
		if (handlers.has(channel)) throw new Error(`Duplicate IPC handler ${channel}`)
		handlers.set(channel, (...args) => handler(null, ...args))
	},
}
