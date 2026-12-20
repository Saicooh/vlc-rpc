import type { Clock } from "@main/core/clock"
import { isHttpUrl } from "@main/core/image"

const CHECK_TIMEOUT_MS = 3000
const FAILURE_TTL_MS = 5 * 60_000

// SET_ACTIVITY can succeed even when Discord's copy of a working URL returns 502.
// Only request the small preview from Discord, never a host supplied by the reply.
async function loadsImage(url: string, signal: AbortSignal): Promise<boolean> {
	try {
		const response = await fetch(url, { signal })
		await response.body?.cancel()
		return (
			response.ok &&
			response.headers.get("content-type")?.startsWith("image/") === true &&
			String(response.headers.get("content-length")) !== "0"
		)
	} catch {
		return false
	}
}

export class DiscordImages {
	private readonly failedUntil = new Map<string, number>()
	private lastVerified: string | undefined
	private pending: AbortController | undefined

	constructor(private readonly clock: Clock) {}

	readonly allowed = (url: string): boolean => (this.failedUntil.get(url) ?? 0) <= this.clock.now()

	cancel(): void {
		this.pending?.abort()
		this.pending = undefined
	}

	async verify(source: string | undefined, asset: string | undefined): Promise<boolean> {
		this.cancel()
		if (!asset?.startsWith("mp:external/") || !isHttpUrl(source)) return true
		if (!this.allowed(source)) return false
		if (asset === this.lastVerified) return true

		const controller = new AbortController()
		this.pending = controller
		const timeout = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
		const separator = asset.includes("?") ? "&" : "?"
		const preview = `https://media.discordapp.net/${asset.slice(3)}${separator}width=128&height=128`
		try {
			// A freshly uploaded frame may not be ready on the first request.
			let ok = await loadsImage(preview, controller.signal)
			if (!ok && !controller.signal.aborted) {
				await new Promise((resolve) => setTimeout(resolve, 750))
				if (!controller.signal.aborted) ok = await loadsImage(preview, controller.signal)
			}
			if (this.pending !== controller) return true
			if (ok) {
				this.lastVerified = asset
				return true
			}
			this.failedUntil.set(source, this.clock.now() + FAILURE_TTL_MS)
			if (this.failedUntil.size > 50) {
				const oldest = this.failedUntil.keys().next().value
				if (oldest) this.failedUntil.delete(oldest)
			}
			return false
		} finally {
			clearTimeout(timeout)
			if (this.pending === controller) this.pending = undefined
		}
	}
}
