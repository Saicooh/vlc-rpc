import { promises as fs } from "node:fs"
import { fileURLToPath } from "node:url"
import { imageMimeType } from "@main/core/image"
import { logger } from "@main/core/logger"

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const IMAGE_TIMEOUT_MS = 8000

/**
 * Images reach the renderer as data URLs: the window's Content Security Policy
 * allows `data:` and `blob:` for images and nothing remote.
 */
export class ImageProxy {
	private cache = new Map<string, { dataUrl: string; timestamp: number; bytes: number }>()
	private readonly inflight = new Map<string, Promise<string | null>>()
	private cacheBytes = 0
	private readonly maxCacheBytes = 32 * 1024 * 1024
	private generation = 0

	constructor(
		private readonly maxCacheEntries = 20,
		private readonly cacheTtl = 3600,
	) {
		logger.info("Image proxy service initialized")
	}

	public clear(): void {
		this.generation++
		this.cache.clear()
		this.cacheBytes = 0
		this.inflight.clear()
	}

	public async getImageAsDataUrl(source: string | null | undefined): Promise<string | null> {
		if (!source) {
			return null
		}

		const cached = this.cache.get(source)
		if (cached && Date.now() / 1000 - cached.timestamp < this.cacheTtl) {
			this.cache.delete(source)
			this.cache.set(source, cached)
			return cached.dataUrl
		}
		if (cached) this.removeCached(source)

		const pending = this.inflight.get(source)
		if (pending) return pending
		const generation = this.generation
		const request = this.loadImage(source).then((dataUrl) => {
			if (dataUrl && this.generation === generation) this.cacheImage(source, dataUrl)
			return dataUrl
		})
		this.inflight.set(source, request)
		try {
			return await request
		} finally {
			if (this.inflight.get(source) === request) this.inflight.delete(source)
		}
	}

	private async loadImage(source: string): Promise<string | null> {
		const controller = new AbortController()
		const timeout = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS)
		try {
			let base64: string
			let contentType: string

			if (source.startsWith("file://")) {
				const filePath = fileURLToPath(source)
				logger.info(`Loading local file: ${this.sanitizeUrl(filePath)}`)
				if ((await fs.stat(filePath)).size > MAX_IMAGE_BYTES) throw new Error("Image too large")
				base64 = await fs.readFile(filePath, { encoding: "base64", signal: controller.signal })
				contentType = imageMimeType(filePath)
			} else if (source.startsWith("http://") || source.startsWith("https://")) {
				logger.info(`Fetching remote image: ${this.sanitizeUrl(source)}`)
				const response = await fetch(source, {
					signal: controller.signal,
					headers: {
						"User-Agent": "VLC-Discord-RP/5.0 (https://github.com/Saicooh/vlc-rpc)",
					},
				})

				if (!response.ok) {
					throw new Error(`Failed to fetch image: ${response.status} ${response.statusText}`)
				}

				base64 = await this.readImageBody(response)
				contentType = response.headers.get("content-type") || imageMimeType(source)
			} else {
				logger.warn(`Unsupported image source format: ${this.sanitizeUrl(source)}`)
				return null
			}

			// Check the actual bytes too, in case a file grew after stat or a server lied.
			const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
			if ((base64.length / 4) * 3 - padding > MAX_IMAGE_BYTES) throw new Error("Image too large")
			return `data:${contentType};base64,${base64}`
		} catch (error) {
			controller.abort()
			logger.error(
				`Error converting image to data URL: ${error}, Source: ${this.sanitizeUrl(source)}`,
			)
			return null
		} finally {
			clearTimeout(timeout)
		}
	}

	private async readImageBody(response: Response & { base64?: string }): Promise<string> {
		if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
			await response.body?.cancel()
			throw new Error("Image too large")
		}
		// The native host exposes a lazy encoder for a complete binary response.
		const encoded = response.base64
		if (encoded !== undefined) return encoded
		if (!response.body) return ""
		const reader = response.body.getReader()
		const chunks: Uint8Array[] = []
		let bytes = 0
		try {
			while (true) {
				const { done, value } = await reader.read()
				if (done) break
				bytes += value.byteLength
				if (bytes > MAX_IMAGE_BYTES) {
					await reader.cancel()
					throw new Error("Image too large")
				}
				chunks.push(value)
			}
			return Buffer.concat(chunks, bytes).toString("base64")
		} finally {
			reader.releaseLock()
		}
	}

	private cacheImage(source: string, dataUrl: string): void {
		// Base64 is ASCII. Encoding the entire image to count its bytes costs another full copy.
		const bytes = dataUrl.length
		if (bytes > this.maxCacheBytes) return
		const now = Math.floor(Date.now() / 1000)
		for (const [key, entry] of this.cache) {
			if (now - entry.timestamp >= this.cacheTtl) this.removeCached(key)
		}
		this.removeCached(source)
		this.cache.set(source, { dataUrl, timestamp: now, bytes })
		this.cacheBytes += bytes
		while (this.cache.size > this.maxCacheEntries || this.cacheBytes > this.maxCacheBytes) {
			const oldest = this.cache.keys().next().value
			if (oldest === undefined) break
			this.removeCached(oldest)
		}
	}

	private removeCached(source: string): void {
		const entry = this.cache.get(source)
		if (!entry) return
		this.cacheBytes -= entry.bytes
		this.cache.delete(source)
	}

	/** A local path is logged as its last two segments: the rest is the user's disk. */
	private sanitizeUrl(url: string): string {
		if (url.startsWith("file://") || (!url.startsWith("http://") && !url.startsWith("https://"))) {
			const parts = url.split(/[/\\]/)
			return `.../${parts.slice(-2).join("/")}`
		}

		return url
	}
}
