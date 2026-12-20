import { host, request, sync } from "./host"

export const isDev = host.dev
export const appVersion = host.version
/** A build made without the fingerprint binary still runs every other lookup. */
export const hasFpcalc = host.fpcalc

export function setLoginItem(enabled: boolean): void {
	sync("login", enabled)
}

export function openExternal(url: string): void {
	sync("external", url)
}

export function isProcessRunning(name: string): Promise<boolean> {
	return request<boolean>("running", [name])
}
