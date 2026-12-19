import { logger } from "@main/core/logger"
import type { FileMetadata } from "@shared/config/app-config"

const UPLOAD_TIMEOUT_MS = 15_000
const FAILURE_COOLDOWN_MS = 30_000
const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000

class UploadHttpError extends Error {
	constructor(readonly status: number) {
		super(`HTTP ${status}`)
	}
}

function requireOk(response: Response): void {
	if (!response.ok) throw new UploadHttpError(response.status)
}

interface UploadRequest {
	image: Blob
	filename: string
	expiryHours: number
	signal: AbortSignal
}

interface ImageUploadService {
	name: string
	upload: (request: UploadRequest) => Promise<string | null>
	maxFileSize: number
	/** How long the host keeps a file, or null when it keeps it at least as long as asked. */
	retentionHours: number | null
}

/** The attempt that produced a url first, and the controller that must survive. */
interface RaceWinner {
	service: ImageUploadService
	url: string
	controller: AbortController
}

/** A published cover, and how long its url can be trusted to serve the image. */
export interface UploadedImage {
	url: string
	expiryHours: number
}

function isUsableUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value.trim())
		return protocol === "http:" || protocol === "https:"
	} catch {
		return false
	}
}

function errorName(error: unknown): string {
	return error instanceof Error ? error.name : "unknown"
}

/** tempfile.org honours 1, 6, 24 or 48 hours only, so ask for the longest that fits. */
function tempFileExpiry(expiryHours: number): number {
	return [1, 6, 24, 48].filter((hours) => hours <= expiryHours).at(-1) ?? 1
}

export class Uploader {
	private readonly appVersion: string
	private readonly appName = "VLC-Discord-RPC"
	private readonly userAgent: string
	private readonly cooldownUntil = new Map<string, number>()
	private readonly activeUploads = new Set<AbortController>()

	private readonly services: ImageUploadService[] = [
		{
			name: "x0.at",
			upload: this.uploadToX0At.bind(this),
			maxFileSize: 512 * 1024 * 1024,
			retentionHours: null,
		},
		{
			name: "catbox.moe",
			upload: this.uploadToCatbox.bind(this),
			maxFileSize: 200 * 1024 * 1024,
			retentionHours: null,
		},
		{
			name: "litterbox.catbox.moe",
			upload: this.uploadToLitterbox.bind(this),
			maxFileSize: 1024 * 1024 * 1024,
			retentionHours: 72,
		},
		{
			name: "freeimage.host",
			upload: this.uploadToFreeImage.bind(this),
			maxFileSize: 64 * 1024 * 1024,
			retentionHours: null,
		},
		{
			name: "imglink.cc",
			upload: this.uploadToImgLink.bind(this),
			maxFileSize: 25 * 1024 * 1024,
			retentionHours: null,
		},
		{
			name: "tempfile.org",
			upload: this.uploadToTempFile.bind(this),
			maxFileSize: 100 * 1024 * 1024,
			retentionHours: 48,
		},
	]

	constructor(
		appVersion = "5.0.1",
		private readonly uploadsEnabled: () => boolean = () => true,
	) {
		this.appVersion = appVersion
		this.userAgent = `${this.appName}/${this.appVersion}`
		logger.info("Multi-service image uploader initialized")
	}

	public async uploadImage(
		imageBuffer: Buffer,
		filename: string,
		expiryHours = 24,
	): Promise<UploadedImage | null> {
		if (!this.uploadsEnabled()) return null
		const fileSize = imageBuffer.length

		for (const service of this.services) {
			if (fileSize > service.maxFileSize) {
				logger.warn(
					`Skipping ${service.name}: file too large (${fileSize} > ${service.maxFileSize})`,
				)
			}
		}

		const entrants = this.services.filter(
			(service) =>
				fileSize <= service.maxFileSize &&
				(this.cooldownUntil.get(service.name) ?? 0) <= Date.now(),
		)
		if (entrants.length === 0) return null
		logger.info(`Racing ${entrants.length} upload services: ${filename} (${fileSize} bytes)`)
		const image = new Blob([Uint8Array.from(imageBuffer)], { type: this.getMimeType(filename) })

		const attempts = entrants.map((service) => {
			const controller = new AbortController()
			this.activeUploads.add(controller)
			return {
				controller,
				result: this.attempt(service, controller, { image, filename, expiryHours }),
			}
		})

		let winner: RaceWinner
		try {
			winner = await Promise.any(attempts.map((attempt) => attempt.result))
		} catch {
			if (this.uploadsEnabled()) logger.error("All upload services failed")
			return null
		} finally {
			for (const attempt of attempts) this.activeUploads.delete(attempt.controller)
		}

		// Every entrant is uploading the same bytes, so the moment one of them has a
		// url the rest are spending the user's bandwidth on an answer nobody reads.
		for (const attempt of attempts) {
			if (attempt.controller !== winner.controller) {
				attempt.controller.abort()
			}
		}

		if (!this.uploadsEnabled() || winner.controller.signal.aborted) return null
		logger.info(`Upload won by ${winner.service.name}: ${winner.url}`)
		// Kept for as long as the winner keeps the file, so a short lived host
		// is uploaded again once its copy is gone instead of serving nothing.
		const kept =
			winner.service.name === "tempfile.org"
				? tempFileExpiry(expiryHours)
				: (winner.service.retentionHours ?? expiryHours)
		return { url: winner.url, expiryHours: Math.min(expiryHours, kept) }
	}

	public cancelUploads(): void {
		for (const controller of this.activeUploads) controller.abort()
		this.activeUploads.clear()
	}

	private async attempt(
		service: ImageUploadService,
		controller: AbortController,
		request: Omit<UploadRequest, "signal">,
	): Promise<RaceWinner> {
		let timedOut = false
		const timeout = setTimeout(() => {
			if (controller.signal.aborted) return
			timedOut = true
			controller.abort()
		}, UPLOAD_TIMEOUT_MS)
		try {
			const url = await service.upload({ ...request, signal: controller.signal })

			if (url && isUsableUrl(url)) {
				return { service, url, controller }
			}

			logger.warn(`Upload to ${service.name} answered without a usable url`)
			this.cooldownUntil.set(service.name, Date.now() + FAILURE_COOLDOWN_MS)
		} catch (error) {
			// Losing the race is how all but one upload ends, and the abort that ends
			// them is the expected outcome, not a failure worth a line in the log.
			if (!controller.signal.aborted || timedOut) {
				logger.warn(`Upload to ${service.name} failed: ${errorName(error)}`)
				this.cooldownUntil.set(
					service.name,
					Date.now() +
						(error instanceof UploadHttpError && error.status === 429
							? RATE_LIMIT_COOLDOWN_MS
							: FAILURE_COOLDOWN_MS),
				)
			}
		} finally {
			clearTimeout(timeout)
		}

		// Promise.any settles on the first fulfilled promise, so an attempt without a
		// url has to reject for the race to move on to the services still in flight.
		throw new Error(`${service.name} produced no url`)
	}

	private async uploadToX0At({ image, filename, signal }: UploadRequest): Promise<string | null> {
		const formData = new FormData()
		formData.append("file", image, filename)

		const response = await fetch("https://x0.at/", {
			method: "POST",
			body: formData,
			headers: {
				"User-Agent": this.userAgent,
			},
			signal,
		})

		requireOk(response)

		const result = await response.text()
		return result.trim().startsWith("http") ? result.trim() : null
	}

	private async uploadToCatbox({ image, filename, signal }: UploadRequest): Promise<string | null> {
		const formData = new FormData()

		formData.append("reqtype", "fileupload")
		formData.append("fileToUpload", image, filename)

		const response = await fetch("https://catbox.moe/user/api.php", {
			method: "POST",
			body: formData,
			headers: {
				"User-Agent": this.userAgent,
			},
			signal,
		})

		requireOk(response)

		const result = await response.text()
		return result.trim().startsWith("http") ? result.trim() : null
	}

	private async uploadToImgLink({
		image,
		filename,
		signal,
	}: UploadRequest): Promise<string | null> {
		const formData = new FormData()

		formData.append("file", image, filename)
		// Public uploads land in the site's gallery, and a cover is nobody's to browse.
		formData.append("visibility", "private")

		const response = await fetch("https://imglink.cc/api/upload", {
			method: "POST",
			body: formData,
			headers: {
				"User-Agent": this.userAgent,
			},
			signal,
		})

		requireOk(response)

		const result = await response.json()
		const url = result.images?.[0]?.url
		return typeof url === "string" ? url : null
	}

	/** The key freeimage.host publishes in its own API docs for anyone to use. */
	private readonly freeImageKey = "6d207e02198a847aa98d0a2a901485a5"

	private async uploadToFreeImage({
		image,
		filename,
		signal,
	}: UploadRequest): Promise<string | null> {
		const formData = new FormData()

		formData.append("key", this.freeImageKey)
		formData.append("action", "upload")
		formData.append("format", "txt")
		formData.append("source", image, filename)

		const response = await fetch("https://freeimage.host/api/1/upload", {
			method: "POST",
			body: formData,
			headers: {
				"User-Agent": this.userAgent,
			},
			signal,
		})

		requireOk(response)

		const result = await response.text()
		return result.trim().startsWith("http") ? result.trim() : null
	}

	private async uploadToLitterbox({
		image,
		filename,
		signal,
	}: UploadRequest): Promise<string | null> {
		const formData = new FormData()

		formData.append("reqtype", "fileupload")
		formData.append("time", "72h")
		formData.append("fileToUpload", image, filename)

		const response = await fetch("https://litterbox.catbox.moe/resources/internals/api.php", {
			method: "POST",
			body: formData,
			headers: {
				"User-Agent": this.userAgent,
			},
			signal,
		})

		requireOk(response)

		const result = await response.text()
		return result.trim().startsWith("http") ? result.trim() : null
	}

	private async uploadToTempFile({
		image,
		filename,
		expiryHours,
		signal,
	}: UploadRequest): Promise<string | null> {
		const formData = new FormData()

		formData.append("files", image, filename)
		formData.append("expiryHours", tempFileExpiry(expiryHours).toString())

		const response = await fetch("https://tempfile.org/api/upload/local", {
			method: "POST",
			body: formData,
			headers: {
				"User-Agent": this.userAgent,
			},
			signal,
		})

		requireOk(response)

		const result = await response.json()
		const url = result.success && result.files?.[0]?.url

		if (typeof url !== "string") {
			return null
		}

		// The url tempfile.org reports is an html landing page, and its /download
		// path is behind a Cloudflare challenge that answers 403. Discord needs the
		// bytes, which /preview serves as the image itself.
		return `${url.replace(/\/+$/, "")}/preview`
	}

	private getMimeType(filename: string): string {
		const ext = filename.toLowerCase().split(".").pop()

		switch (ext) {
			case "jpg":
			case "jpeg":
				return "image/jpeg"
			case "png":
				return "image/png"
			case "gif":
				return "image/gif"
			case "webp":
				return "image/webp"
			case "bmp":
				return "image/bmp"
			default:
				return "image/jpeg"
		}
	}

	public generateMetadataTags(imageUrl: string, expiryDate?: Date): Partial<FileMetadata> {
		const tags: Partial<FileMetadata> = {
			"X-COVER-URL": imageUrl,
			"X-APP-VERSION": this.appVersion,
			"X-PROCESSED-BY": this.appName,
		}

		if (expiryDate) {
			tags["X-EXPIRY-DATE"] = expiryDate.toISOString()
		}

		return tags
	}

	public parseMetadataTags(metadata: Partial<FileMetadata>): {
		imageUrl: string | null
		isExpired: boolean
		appVersion: string | null
		processedBy: string | null
	} {
		const imageUrl = metadata["X-COVER-URL"] || null
		const appVersion = metadata["X-APP-VERSION"] || null
		const processedBy = metadata["X-PROCESSED-BY"] || null
		const expiryDateStr = metadata["X-EXPIRY-DATE"]

		// Urls an older version stored that never served the image, or no longer
		// do: tempfile.org /download is blocked, and uguu.se is gone.
		let isExpired =
			imageUrl !== null && /tempfile\.org\/.+\/download$|[/.]uguu\.se\//.test(imageUrl)
		if (!isExpired && expiryDateStr) {
			try {
				const expiryDate = new Date(expiryDateStr)
				isExpired = expiryDate.getTime() < Date.now()
			} catch (error) {
				logger.warn(`Invalid expiry date format: ${expiryDateStr}`)
			}
		}

		return {
			imageUrl,
			isExpired,
			appVersion,
			processedBy,
		}
	}
}
