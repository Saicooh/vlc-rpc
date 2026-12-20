import type { Clock } from "@main/core/clock"
import { LookupCache } from "@main/core/lookup-cache"
import type { CacheEntry, CachedWork, UnresolvedReason } from "./catalog.types"

// Bump when parsing or matching changes invalidate saved video results.
const CACHE_VERSION = 3

export class Cache extends LookupCache<CacheEntry> {
	constructor(clock: Clock) {
		super("catalog-cache", CACHE_VERSION, clock)
	}

	public setResolved(key: string, work: CachedWork): void {
		this.put(key, { ...this.resolved(), work })
	}

	public setUnresolved(key: string, reason: UnresolvedReason): void {
		this.put(key, this.unresolved(reason))
	}

	public delete(key: string): void {
		if (Object.hasOwn(this.entries, key)) this.remove([key])
	}
}
