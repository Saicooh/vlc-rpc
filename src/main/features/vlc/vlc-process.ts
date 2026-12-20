import { isProcessRunning } from "@engine/desktop"

/** A failed process query is unknown, not proof that VLC is closed. */
export function isVlcRunning(): Promise<boolean | null> {
	return isProcessRunning("vlc.exe").catch(() => null)
}
