import { registerHandler } from "@main/core/ipc"
import { logger } from "@main/core/logger"
import type { Store } from "./cover.store"

export class MetadataHandler {
	constructor(store: Store) {
		registerHandler("metadata:clear-cache", async () => {
			try {
				const filesRemoved = store.clear()
				logger.info(`Cleared metadata cache: ${filesRemoved} files removed`)
				return { success: true, message: `Cleared ${filesRemoved} metadata entries`, filesRemoved }
			} catch (error) {
				logger.error(`Error clearing metadata cache: ${error}`)
				return { success: false, message: `Error clearing cache: ${error}`, filesRemoved: 0 }
			}
		})
	}
}
