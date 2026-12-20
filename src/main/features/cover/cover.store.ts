import { promises as fs } from "node:fs"
import { configService } from "@main/core/config"
import { logger } from "@main/core/logger"
import type { FileMetadata } from "@shared/config/app-config"

/** One spelling per file, since Windows reads paths without regard to case. */
function normalizeFilePath(filePath: string): string {
	return filePath.replace(/\\/g, "/").toLowerCase()
}

/** Where each uploaded cover lives and until when, kept inside the app's settings. */
export class Store {
	public vlcUriToFilePath(uri: string): string | null {
		if (!uri.startsWith("file://")) return null
		try {
			return decodeURIComponent(uri.replace("file://", "")).replace(/^\//, "").replace(/\//g, "\\")
		} catch (error) {
			logger.error(`Error converting VLC URI to file path: ${error}`)
			return null
		}
	}

	public async writeMetadataTags(filePath: string, tags: Partial<FileMetadata>): Promise<boolean> {
		try {
			await fs.access(filePath)
		} catch {
			logger.error(`File not found: ${filePath}`)
			return false
		}

		try {
			const key = normalizeFilePath(filePath)
			const stored = configService.get("fileMetadata") || {}
			const existing: Partial<FileMetadata> = stored[key] ?? {}
			stored[key] = {
				"X-COVER-URL": tags["X-COVER-URL"] || existing["X-COVER-URL"] || "",
				"X-APP-VERSION": tags["X-APP-VERSION"] || existing["X-APP-VERSION"] || "",
				"X-PROCESSED-BY": tags["X-PROCESSED-BY"] || existing["X-PROCESSED-BY"] || "",
				"X-EXPIRY-DATE": tags["X-EXPIRY-DATE"] || existing["X-EXPIRY-DATE"] || "",
			}
			configService.set("fileMetadata", stored)
			logger.info(`Stored cover metadata for: ${key}`)
			return true
		} catch (error) {
			logger.error(`Error storing metadata: ${error}`)
			return false
		}
	}

	public async readMetadataTags(filePath: string): Promise<FileMetadata | null> {
		return configService.get("fileMetadata")?.[normalizeFilePath(filePath)] ?? null
	}

	/** Forgets every uploaded cover and says how many there were. */
	public clear(): number {
		const count = Object.keys(configService.get("fileMetadata") ?? {}).length
		configService.set("fileMetadata", {})
		return count
	}
}
