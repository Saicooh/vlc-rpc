import { isProcessRunning } from "@engine/desktop"
import { logger } from "@main/core/logger"

export interface SyncplayStatus {
	isRunning(): Promise<boolean>
}

/** Process-based Syncplay detection, cached so the presence loop stays cheap. */
export class SyncplayDetector implements SyncplayStatus {
	private isRunningValue = false
	private lastCheck = 0
	private readonly checkInterval = 15_000

	public async isRunning(): Promise<boolean> {
		const now = Date.now()
		if (now - this.lastCheck < this.checkInterval) return this.isRunningValue

		this.lastCheck = now
		const previous = this.isRunningValue
		this.isRunningValue = await isProcessRunning("Syncplay.exe").catch(() => false)
		if (this.isRunningValue !== previous) {
			logger.info(`Syncplay ${this.isRunningValue ? "detected" : "no longer detected"}`)
		}

		return this.isRunningValue
	}
}
