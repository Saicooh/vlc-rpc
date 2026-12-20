import type { Clock } from "@main/core/clock"
import { LookupCache } from "@main/core/lookup-cache"
import type { CacheEntry, IdentifiedName, MusicResult, UnresolvedReason } from "./music.types"

// Version 4 retries misses using the remaster-label matcher.
export const CACHE_VERSION = 4

export class Cache extends LookupCache<CacheEntry> {
	constructor(clock: Clock) {
		super("music-cache", CACHE_VERSION, clock)
	}

	public setResolved(key: string, result: MusicResult): void {
		this.put(key, { ...this.resolved(), result })
	}

	/**
	 * The name is optional and only ever arrives with `no-cover`: the audio was
	 * identified and the archive had no artwork for it, which is a miss the cover
	 * has to remember and an answer the text can still use.
	 */
	public setUnresolved(key: string, reason: UnresolvedReason, name?: IdentifiedName): void {
		this.put(key, { ...this.unresolved(reason), reason, ...(name === undefined ? {} : { name }) })
	}

	/** A single album correction can invalidate many tracks. Save them all in one write. */
	public deleteWhere(matches: (key: string) => boolean): void {
		this.remove(Object.keys(this.entries).filter(matches))
	}
}
