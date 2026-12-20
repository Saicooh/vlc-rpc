import { configService } from "@main/core/config"
import { logger } from "@main/core/logger"
import { bluRayFolderTitle, isBluRaySource } from "@shared/vlc/bluray"
import type { VlcConnectionReason, VlcConnectionStatus, VlcStatus } from "@shared/vlc/vlc.types"
import { detectVideoStream } from "./vlc.mapper"
import type { VlcMetadata, VlcPlaylistItem, VlcPlaylistResponse, VlcRawStatus } from "./vlc.types"

const VIDEO_URI_RETRY_MS = 5000

/** Drops a trailing media extension, and only that: a dot inside a title stays. */
function stripExtension(filename: string): string {
	return filename.replace(/\.[a-z0-9]{2,4}$/i, "")
}

function taggedEpisodeTitle(
	title: string | undefined,
	showName: string | undefined,
): string | undefined {
	if (!title || !showName) return undefined
	let candidate = title.trim()
	const show = showName.trim()
	if (
		candidate.toLocaleLowerCase().startsWith(show.toLocaleLowerCase()) &&
		(candidate.length === show.length || /^[\s:–—-]/.test(candidate.slice(show.length)))
	) {
		candidate = candidate.slice(show.length).replace(/^[\s:–—-]+/, "")
	}
	candidate = candidate
		.replace(/^(?:S\d{1,2}E\d{1,3}|(?:Season\s+\d+\s*,?\s*)?Episode\s+\d+)\s*[-:–—]?\s*/i, "")
		.trim()
	return candidate && !/^\d+$/.test(candidate) ? candidate : undefined
}

/**
 * Node's fetch throws `TypeError: fetch failed` and hangs the socket error off
 * `cause`, so the refused connection that means "VLC is not open" sits one or
 * two levels down. Reading only the top level is what made the commonest state
 * of all classify itself as an unknown error.
 */
function reasonForRequestFailure(error: unknown): VlcConnectionReason {
	const seen = new Set<unknown>()
	let current = error

	while (typeof current === "object" && current !== null && !seen.has(current)) {
		seen.add(current)
		const { name, code, cause } = current as { name?: unknown; code?: unknown; cause?: unknown }

		if (name === "AbortError" || name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT") {
			return "timeout"
		}
		if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ECONNABORTED") {
			return "not-running"
		}

		current = cause
	}

	return "unknown-error"
}

export class Client {
	private lastRawStatus = ""
	private lastStatus: VlcStatus | null = null
	/** What VLC said about the item itself, without the fields that only move with playback. */
	private lastItem = ""
	private itemStatus: VlcStatus | null = null
	private coverExpiresAt = Number.POSITIVE_INFINITY
	private playlistUrl = ""
	private pendingStatus: Promise<VlcStatus | null> | null = null
	private statusUrl = ""
	private authHeader: Record<string, string> = {}
	private lastVideoUriKey: string | null = null
	private lastVideoUri: string | null = null
	private lastVideoUriAttemptKey: string | null = null
	private nextVideoUriRetryAt = 0

	constructor() {
		this.updateConnectionInfo()
	}

	public updateConnectionInfo(): void {
		const { httpPort, httpPassword } = configService.get("vlc")
		const base = `http://localhost:${httpPort}/requests/`
		this.statusUrl = new URL("status.json", base).toString()
		this.playlistUrl = new URL("playlist.json", base).toString()
		// Basic auth with an empty username, as required by VLC.
		this.authHeader = {
			Authorization: `Basic ${Buffer.from(`:${httpPassword || ""}`).toString("base64")}`,
			Accept: "application/json",
		}
		this.pendingStatus = null
		this.lastStatus = null
		this.itemStatus = null
		this.lastVideoUriKey = null
		this.lastVideoUriAttemptKey = null
		logger.info(`VLC status service configured for ${base}`)
	}

	/**
	 * Timeout for a single request to VLC, from config, clamped so a corrupt
	 * or missing value cannot hang a request forever or make the app hammer
	 * VLC with sub-second aborts.
	 */
	private statusTimeoutMs(): number {
		const configured = configService.get("statusTimeout")
		const raw =
			typeof configured === "number" && configured > 0 && configured <= 10
				? configured * 1000
				: configured
		return Math.max(500, Math.min(10000, raw || 2000))
	}

	private async request(url: string): Promise<{ status: number; content: string }> {
		const controller = new AbortController()
		const timeout = setTimeout(() => controller.abort(), this.statusTimeoutMs())
		try {
			const response = await fetch(url, { headers: this.authHeader, signal: controller.signal })
			return {
				status: response.status,
				content: response.status === 200 ? await response.text() : "",
			}
		} finally {
			clearTimeout(timeout)
		}
	}

	/** Share concurrent polls, but always start a fresh read for a user action. */
	public async readStatus(forceUpdate = false): Promise<VlcStatus | null> {
		if (!configService.get("vlc").httpEnabled) return null
		if (!forceUpdate && this.pendingStatus) return this.pendingStatus
		const read = this.fetchStatus(forceUpdate)
		this.pendingStatus = read
		try {
			return await read
		} finally {
			if (this.pendingStatus === read) this.pendingStatus = null
		}
	}

	private async fetchStatus(forceUpdate: boolean): Promise<VlcStatus | null> {
		try {
			const { status: httpStatus, content } = await this.request(this.statusUrl)
			if (httpStatus !== 200) {
				logger.warn(`Failed to get VLC status: HTTP ${httpStatus}`)
				return null
			}

			const uriUnresolved =
				this.lastStatus &&
				this.lastStatus.media.sourceUri === undefined &&
				this.needsVideoUri(this.lastStatus) &&
				Date.now() >= this.nextVideoUriRetryAt
			const reusable = !forceUpdate && !uriUnresolved && Date.now() < this.coverExpiresAt
			if (reusable && this.lastStatus && content === this.lastRawStatus) {
				return this.lastStatus
			}

			const vlcStatus: VlcRawStatus = JSON.parse(content)
			// Only fields used to build the item matter. Ignore volume, stats and playback progress.
			const item = JSON.stringify([
				vlcStatus.currentplid,
				vlcStatus.state,
				vlcStatus.rate,
				vlcStatus.length,
				vlcStatus.information,
			])
			if (reusable && this.itemStatus && item === this.lastItem) {
				const status: VlcStatus = {
					...this.itemStatus,
					timestamp: Math.floor(Date.now() / 1000),
					playback: { ...this.itemStatus.playback, ...this.readPosition(vlcStatus) },
					media: { ...this.itemStatus.media },
				}
				this.lastStatus = status
				this.lastRawStatus = content
				return status
			}

			const status = this.convertVlcStatus(vlcStatus)
			await this.attachVideoUri(status, vlcStatus.information)
			this.itemStatus = { ...status, media: { ...status.media } }
			this.lastItem = item
			this.lastStatus = status
			this.lastRawStatus = content
			return status
		} catch (error: unknown) {
			const reason = reasonForRequestFailure(error)
			if (reason === "timeout") {
				logger.info("Connection to VLC timed out")
			} else if (reason === "not-running") {
				// VLC is not running or HTTP interface is not listening.
				// This is expected when VLC is closed, avoid spamming logs.
			} else if (error instanceof SyntaxError) {
				logger.error("Invalid JSON in VLC response")
			} else {
				logger.warn(`Error reading VLC status: ${error}`)
			}
			return null
		}
	}

	private readPosition(vlcStatus: VlcRawStatus): { time: number; position: number } {
		return {
			time: Number.parseInt(String(vlcStatus.time || 0), 10),
			position: vlcStatus.position || 0,
		}
	}

	private convertVlcStatus(vlcStatus: VlcRawStatus): VlcStatus {
		this.coverExpiresAt = Number.POSITIVE_INFINITY
		const state = vlcStatus.state || "stopped"
		const { time, position } = this.readPosition(vlcStatus)
		const length = Number.parseInt(String(vlcStatus.length || 0), 10)
		const rate = vlcStatus.rate || 1
		const plid =
			vlcStatus.currentplid !== undefined && vlcStatus.currentplid >= 0
				? vlcStatus.currentplid
				: null

		const status: VlcStatus = {
			active: state !== "stopped",
			status: state,
			timestamp: Math.floor(Date.now() / 1000),
			plid,
			playback: {
				position,
				time,
				duration: length,
				rate,
			},
			mediaType: "audio",
			media: {},
		}

		const information = vlcStatus.information || {}
		const category = information.category || {}

		// See detectVideoStream: matches by shape, not by VLC's localized field names.
		const { isVideo, videoInfo } = detectVideoStream(category)

		status.mediaType = isVideo ? "video" : "audio"
		status.videoInfo = videoInfo

		const meta = (category.meta as VlcMetadata) || {}
		status.media.filename = meta.filename || ""
		if (isVideo && meta.showName?.trim()) {
			status.media.showName = meta.showName.trim()
			status.media.episodeTitle = taggedEpisodeTitle(meta.title, meta.showName)
			if (meta.seasonNumber && /^\d+$/.test(meta.seasonNumber.trim())) {
				status.media.season = Number(meta.seasonNumber)
			}
			if (meta.episodeNumber && /^\d+$/.test(meta.episodeNumber.trim())) {
				status.media.episode = Number(meta.episodeNumber)
			}
		}

		// The filename is the last resort, and it arrives with its extension.
		// Leaving it on puts ".mp3" on the user's profile, which is the exact
		// thing reading the tags is meant to avoid.
		status.media.title =
			meta.title ||
			meta.showName ||
			meta.movie_name ||
			meta.anime_name ||
			(meta.filename ? stripExtension(meta.filename) : "") ||
			"Unknown"

		status.media.artist = meta.artist || ""
		status.media.album = meta.album || ""
		status.media.nowPlaying = meta.now_playing?.trim() || ""

		// Expired covers fall back to local artwork, even while playback is paused.
		status.media.artworkUrl = meta.artwork_url
		if (meta["X-COVER-URL"]) {
			const expiry = Date.parse(meta["X-EXPIRY-DATE"] ?? "")
			if (Number.isNaN(expiry) || expiry > Date.now()) {
				status.media.artworkUrl = meta["X-COVER-URL"]
				if (Number.isFinite(expiry)) this.coverExpiresAt = expiry
			}
		}

		return status
	}

	private async attachVideoUri(
		status: VlcStatus,
		information?: VlcRawStatus["information"],
	): Promise<void> {
		if (!this.needsVideoUri(status)) return
		const key = `${status.plid ?? "none"}|${status.media.filename ?? status.media.title ?? ""}`
		if (key !== this.lastVideoUriKey) {
			if (key !== this.lastVideoUriAttemptKey || Date.now() >= this.nextVideoUriRetryAt) {
				this.lastVideoUri = await this.getCurrentFileUri()
				this.lastVideoUriAttemptKey = key
				// A missing playlist item can be transient. Retain only successful reads,
				// and space retries so an unavailable endpoint is not hit every poll.
				this.lastVideoUriKey = this.lastVideoUri ? key : null
				this.nextVideoUriRetryAt = this.lastVideoUri ? 0 : Date.now() + VIDEO_URI_RETRY_MS
			} else {
				this.lastVideoUri = null
			}
		}
		status.media.sourceUri = this.lastVideoUri ?? undefined
		if (isBluRaySource(this.lastVideoUri ?? undefined)) {
			status.mediaType = "video"
			status.disc = {
				title:
					typeof information?.title === "number" && information.title >= 0
						? information.title + 1
						: null,
				chapter:
					typeof information?.chapter === "number" && information.chapter >= 0
						? information.chapter + 1
						: null,
			}
			const title = bluRayFolderTitle(this.lastVideoUri ?? undefined)
			if (title) {
				status.media.title = title
				status.media.filename = title
			}
		}
	}

	private needsVideoUri(status: VlcStatus): boolean {
		return (
			status.mediaType === "video" ||
			/\.bdmv$/i.test(status.media.filename ?? "") ||
			/^[a-z]{2,8}[-_ ]?\d{3,}$/i.test(status.media.title ?? "")
		)
	}

	/** The URI of the item the playlist marks as current, which status.json does not carry. */
	public async getCurrentFileUri(): Promise<string | null> {
		const vlcConfig = configService.get("vlc")

		if (!vlcConfig.httpEnabled) {
			logger.warn("VLC HTTP interface is not enabled")
			return null
		}

		try {
			const { status, content } = await this.request(this.playlistUrl)
			if (status !== 200) {
				logger.error(`Failed to get VLC playlist: HTTP ${status}`)
				return null
			}

			const playlist: VlcPlaylistResponse = JSON.parse(content)

			const currentItem = this.findCurrentPlayingItem(playlist)
			if (currentItem?.uri) {
				return currentItem.uri
			}

			logger.info("No current playing item found in playlist")
			return null
		} catch (error) {
			// Never the error itself: CONTRIBUTING forbids it because a failed
			// request carries the address it was made against.
			const name = error instanceof Error ? error.name : "unknown error"
			logger.error(`Could not read the VLC playlist: ${name}`)
			return null
		}
	}

	private findCurrentPlayingItem(item: VlcPlaylistResponse): VlcPlaylistItem | null {
		if ("current" in item && (item as VlcPlaylistItem).current === "current") {
			return item as VlcPlaylistItem
		}

		if (item.children) {
			for (const child of item.children) {
				const found = this.findCurrentPlayingItem(child as VlcPlaylistResponse)
				if (found) {
					return found
				}
			}
		}

		return null
	}
	public async checkVlcStatus(): Promise<VlcConnectionStatus> {
		const vlcConfig = configService.get("vlc")

		if (!vlcConfig.httpEnabled) {
			return { isRunning: false, reason: "not-configured" }
		}

		try {
			const { status } = await this.request(this.statusUrl)
			switch (status) {
				case 200:
					return { isRunning: true, reason: "running" }
				case 401:
					return { isRunning: false, reason: "auth-failed" }
				case 404:
					return { isRunning: false, reason: "misconfigured-endpoint" }
				default:
					return { isRunning: false, reason: "unexpected-status" }
			}
		} catch (error: unknown) {
			return { isRunning: false, reason: reasonForRequestFailure(error) }
		}
	}
}
