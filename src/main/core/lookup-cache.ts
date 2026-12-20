import { Conf } from "@engine/storage"
import type { Clock } from "./clock"

const MAX_RESOLVED = 200
const ACCESS_GRANULARITY_MS = 60_000
const TRANSIENT_TTL_MS = 5_000
const STABLE_TTL_MS = 24 * 60 * 60_000

type Lookup = { version: number; lastAccessedAt: number } & (
	| { status: "resolved" }
	| { status: "unresolved"; expiresAt: number }
)

/** The music and video stores have separate schemas and versions but share a retention policy. */
export abstract class LookupCache<Entry extends Lookup> {
	private readonly conf: Conf<{ entries: Record<string, Entry> }>

	constructor(
		name: string,
		private readonly version: number,
		private readonly clock: Clock,
	) {
		this.conf = new Conf<{ entries: Record<string, Entry> }>({ name, defaults: { entries: {} } })
	}

	public get(key: string): Entry | null {
		const entries = this.conf.get("entries")
		const entry = entries[key]
		if (!entry || entry.version !== this.version) return null

		const now = this.clock.now()
		if (entry.status === "unresolved" && entry.expiresAt <= now) {
			this.remove([key])
			return null
		}
		// A touch rewrites the whole file. Minute resolution is enough for eviction.
		if (now - entry.lastAccessedAt >= ACCESS_GRANULARITY_MS) {
			this.conf.set("entries", { ...entries, [key]: { ...entry, lastAccessedAt: now } })
		}
		return entry
	}

	protected resolved() {
		return { status: "resolved" as const, version: this.version, lastAccessedAt: this.clock.now() }
	}

	protected unresolved(reason: string) {
		const now = this.clock.now()
		return {
			status: "unresolved" as const,
			version: this.version,
			lastAccessedAt: now,
			expiresAt: now + (reason === "provider-error" ? TRANSIENT_TTL_MS : STABLE_TTL_MS),
		}
	}

	protected put(key: string, entry: Entry): void {
		// Conf returns the live object. Only publish changes once its atomic save succeeds.
		const entries = { ...this.conf.get("entries"), [key]: entry }
		if (entry.status === "resolved") {
			evictOldest(entries)
		} else {
			for (const name in entries) {
				const row = entries[name]
				if (row?.status === "unresolved" && row.expiresAt <= entry.lastAccessedAt)
					delete entries[name]
			}
		}
		this.conf.set("entries", entries)
	}

	protected remove(keys: string[]): void {
		if (!keys.length) return
		const entries = { ...this.conf.get("entries") }
		for (const key of keys) delete entries[key]
		this.conf.set("entries", entries)
	}

	protected get entries(): Record<string, Entry> {
		return this.conf.get("entries")
	}
}

// A normal insertion overflows by one. Sort only when importing an oversized cache.
function evictOldest(entries: Record<string, Lookup>): void {
	let count = 0
	let oldest: string | undefined
	let oldestTime = Number.POSITIVE_INFINITY
	for (const key in entries) {
		const row = entries[key]
		if (row?.status !== "resolved") continue
		count++
		if (row.lastAccessedAt < oldestTime) {
			oldest = key
			oldestTime = row.lastAccessedAt
		}
	}
	if (count <= MAX_RESOLVED) return
	if (count === MAX_RESOLVED + 1 && oldest !== undefined) {
		delete entries[oldest]
		return
	}
	const resolved = Object.entries(entries).filter(([, row]) => row.status === "resolved")
	resolved.sort(([, a], [, b]) => a.lastAccessedAt - b.lastAccessedAt)
	for (const [key] of resolved.slice(0, count - MAX_RESOLVED)) delete entries[key]
}
