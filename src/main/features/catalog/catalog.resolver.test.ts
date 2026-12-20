import type { VlcStatus } from "@shared/vlc/vlc.types"
import { describe, expect, it, vi } from "vitest"

vi.mock("@main/core/logger", () => ({
	logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

import type { VideoOverride } from "@main/features/overrides"
import madoka from "./__fixtures__/anilist-madoka-candidates.json"
import type { Cache } from "./catalog.cache"
import { type OverrideSource, Resolver } from "./catalog.resolver"
import type { CacheEntry, Candidate, CatalogProvider } from "./catalog.types"

function status(title: string): VlcStatus {
	return {
		active: true,
		status: "playing",
		timestamp: 0,
		plid: 1,
		playback: { position: 0, time: 0, duration: 1200, rate: 1 },
		mediaType: "video",
		media: { title },
	}
}

function fakeCache() {
	const store = new Map<string, CacheEntry>()
	const calls = { get: 0, setResolved: 0, setUnresolved: 0, delete: 0 }
	const unresolvedReasons: string[] = []
	const cache = {
		get: (key: string) => {
			calls.get++
			return store.get(key) ?? null
		},
		setResolved: (
			key: string,
			work: { title: string; poster: string | null; mediaKind: "movie" | "tv" },
		) => {
			calls.setResolved++
			store.set(key, { status: "resolved", version: 1, work, lastAccessedAt: 0 })
		},
		setUnresolved: (key: string, reason: string) => {
			calls.setUnresolved++
			unresolvedReasons.push(reason)
			store.set(key, {
				status: "unresolved",
				version: 1,
				expiresAt: 999_999_999,
				lastAccessedAt: 0,
			})
		},
		delete: (key: string) => {
			calls.delete++
			store.delete(key)
		},
	}
	return { cache: cache as unknown as Cache, calls, unresolvedReasons, store }
}

function fakeProvider(results: Candidate[] | (() => Candidate[]), fails = false) {
	const calls = { search: 0 }
	const provider: CatalogProvider = {
		search: async () => {
			calls.search++
			if (fails) throw new Error("provider down")
			return typeof results === "function" ? results() : results
		},
	}
	return { provider, calls }
}

function fakeOverrides(
	entries: Record<string, VideoOverride> = {},
	refused: readonly string[] = [],
) {
	const calls = { get: 0, accepts: 0 }
	const overrides: OverrideSource = {
		get: (key: string) => {
			calls.get++
			return entries[key] ?? null
		},
		// Which keys the store turns down is the store's rule and is tested there.
		// A test that cares names the key it expects to be turned down.
		accepts: (key: string) => {
			calls.accepts++
			return !refused.includes(key)
		},
	}
	return { overrides, calls }
}

/** The store as it stands for a user who has never corrected anything. */
function noOverrides(): OverrideSource {
	return fakeOverrides().overrides
}

function videoOverride(fields: Partial<Pick<VideoOverride, "title" | "cover" | "mediaKind">>) {
	const override: VideoOverride = {
		kind: "video",
		sourceFilename: "whatever.mkv",
		savedAt: 0,
		...fields,
	}
	return override
}

describe("Blu-Ray disc identity", () => {
	it("files corrections under the volume label, never the shared index.bdmv name", () => {
		const resolver = new Resolver(fakeCache().cache, fakeProvider([]).provider, noOverrides())
		const first = status("UPXX-1016")
		first.media.filename = "index.bdmv"
		first.media.sourceUri = "bluray:///D:/"
		const second = status("ABCD-2020")
		second.media.filename = "index.bdmv"
		second.media.sourceUri = "bluray:///D:/"
		expect(resolver.overrideTargetFor(first)?.key).not.toBe(resolver.overrideTargetFor(second)?.key)
	})
	it("does not query providers for an opaque volume label", async () => {
		const { cache } = fakeCache()
		const provider = fakeProvider([])
		const resolver = new Resolver(cache, provider.provider, noOverrides())
		const disc = status("UPXX-1016")
		disc.media.sourceUri = "bluray:///D:/"
		expect(await resolver.resolve(disc)).toBeNull()
		expect(provider.calls.search).toBe(0)
	})
})

function candidate(overrides: Partial<Candidate> = {}): Candidate {
	return {
		provider: "anilist",
		id: "1",
		title: "Some Show",
		aliases: [],
		mediaKind: "tv",
		posterUrl: "https://example.com/p.jpg",
		...overrides,
	}
}

describe("Resolver.resolve", () => {
	it("recognizes the reported Madoka release with one franchise fallback and caches its poster", async () => {
		const { cache, calls } = fakeCache()
		const search = vi.fn(async (title: string) =>
			title === "Mahou Shoujo Madoka Magica" ? (madoka as Candidate[]) : [],
		)
		const resolver = new Resolver(cache, { search }, noOverrides())
		const file = status(
			"[FS] Mahou Shoujo Madoka Magica the Movie III - Rebellion (BD 1920x1080 x264 AAC)[35F2E72D].mkv",
		)
		const result = await resolver.resolve(file)
		const movie = madoka.find(({ id }) => id === "11981")
		expect(result).toMatchObject({
			title: movie?.title,
			poster: movie?.posterUrl,
			mediaKind: "movie",
			sourceUrl: "https://anilist.co/anime/11981",
		})
		expect(result?.episode).toBeUndefined()
		expect(result?.season).toBeUndefined()
		expect(await resolver.resolve(file)).toEqual(result)
		expect(calls.setResolved).toBe(1)
		expect(search.mock.calls.map(([title]) => title)).toEqual([
			"Mahou Shoujo Madoka Magica the Movie III - Rebellion",
			"Mahou Shoujo Madoka Magica",
		])
	})

	it("does not use a broad movie fallback after an exact numbered-film match", async () => {
		const search = vi.fn(async () => madoka as Candidate[])
		const resolver = new Resolver(fakeCache().cache, { search }, noOverrides())
		expect(
			(await resolver.resolve(status("[FS] Mahou Shoujo Madoka Magica Movie III - Rebellion.mkv")))
				?.sourceUrl,
		).toBe("https://anilist.co/anime/11981")
		expect(search).toHaveBeenCalledTimes(1)
	})

	it("treats an unavailable movie fallback as a transient provider error", async () => {
		const { cache, unresolvedReasons } = fakeCache()
		const search = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"))
		const resolver = new Resolver(cache, { search }, noOverrides())
		expect(
			await resolver.resolve(status("[FS] Mahou Shoujo Madoka Magica Movie III - Rebellion.mkv")),
		).toBeNull()
		expect(unresolvedReasons).toEqual(["provider-error"])
	})

	it("returns null for non video media", async () => {
		const { cache } = fakeCache()
		const { provider: anilist } = fakeProvider([])
		const resolver = new Resolver(cache, anilist, noOverrides())

		const audioStatus: VlcStatus = { ...status("x"), mediaType: "audio" }
		expect(await resolver.resolve(audioStatus)).toBeNull()
	})

	it("routes fansub naming to AniList", async () => {
		const { cache } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([
			candidate({ title: "Sora wa Akai Kawa no Hotori" }),
		])
		const resolver = new Resolver(cache, anilist, noOverrides())

		const result = await resolver.resolve(
			status("[SubsPlease] Sora wa Akai Kawa no Hotori - 11 (1080p) [ABCDEF12].mkv"),
		)

		expect(result?.title).toBe("Sora wa Akai Kawa no Hotori")
		expect(result?.episode).toBe(11)
		expect(anilistCalls.search).toBe(1)
	})

	it("routes ambiguous naming to AniList, since anime is often named the western way", async () => {
		const { cache } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([
			candidate({ title: "Some Show" }),
		])
		const resolver = new Resolver(cache, anilist, noOverrides())

		const result = await resolver.resolve(status("[SubsPlease] Some Show S01E07 1080p.mkv"))

		expect(result?.title).toBe("Some Show")
		expect(anilistCalls.search).toBe(1)
	})

	it("recognizes anime without a release-group tag", async () => {
		const { cache, unresolvedReasons } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([
			candidate({ title: "Some Show" }),
		])
		const resolver = new Resolver(cache, anilist, noOverrides())

		const result = await resolver.resolve(status("Some.Show.S01E07.1080p.WEB-DL.mp4"))

		expect(result?.title).toBe("Some Show")
		expect(anilistCalls.search).toBe(1)
		expect(unresolvedReasons).toEqual([])
	})

	it("rejects an unrelated anime result for a western series", async () => {
		const { cache, unresolvedReasons } = fakeCache()
		const { provider } = fakeProvider([candidate({ title: "The Last Airbender" })])
		const resolver = new Resolver(cache, provider, noOverrides())
		expect(await resolver.resolve(status("The.Last.of.Us.S01E03.mkv"))).toBeNull()
		expect(unresolvedReasons).toEqual(["no-match"])
	})

	it("finds the requested season when the base search only returned the original", async () => {
		const search = vi.fn(async (title: string) =>
			title === "Overlord Season 2"
				? [candidate({ id: "second", title: "Overlord II" })]
				: [candidate({ id: "first", title: "Overlord" })],
		)
		const resolver = new Resolver(fakeCache().cache, { search }, noOverrides())
		expect((await resolver.resolve(status("Overlord.S02E04.mkv")))?.title).toBe("Overlord II")
		expect(search.mock.calls.map(([title]) => title)).toEqual(["Overlord", "Overlord Season 2"])
	})

	it("tries a season query after an empty base search", async () => {
		const search = vi.fn(async (title: string) =>
			title === "Overlord Season 2" ? [candidate({ title: "Overlord II" })] : [],
		)
		const resolver = new Resolver(fakeCache().cache, { search }, noOverrides())
		expect((await resolver.resolve(status("Overlord.S02E04.mkv")))?.title).toBe("Overlord II")
	})

	it("keeps each episode number when two episodes share a pending season lookup", async () => {
		let finish: (candidates: Candidate[]) => void = () => {}
		const search = vi.fn(
			() =>
				new Promise<Candidate[]>((resolve) => {
					finish = resolve
				}),
		)
		const resolver = new Resolver(fakeCache().cache, { search }, noOverrides())
		const first = resolver.resolve(status("Overlord.S01E03.mkv"))
		const next = resolver.resolve(status("Overlord.S01E04.mkv"))
		finish([candidate({ title: "Overlord" })])
		expect((await first)?.episode).toBe(3)
		expect((await next)?.episode).toBe(4)
		expect(search).toHaveBeenCalledOnce()
	})

	it("returns a cache hit without calling any provider, overlaying the fresh episode", async () => {
		const { cache, store } = fakeCache()
		store.set("tv:Some Show|1", {
			status: "resolved",
			version: 1,
			work: { title: "Some Show", poster: "https://example.com/p.jpg", mediaKind: "tv" },
			lastAccessedAt: 0,
		})
		const { provider: anilist, calls: anilistCalls } = fakeProvider([])
		const resolver = new Resolver(cache, anilist, noOverrides())

		const result = await resolver.resolve(status("Some.Show.S01E07.1080p.WEB-DL.mp4"))

		expect(result).toEqual({
			title: "Some Show",
			poster: "https://example.com/p.jpg",
			mediaKind: "tv",
			season: 1,
			episode: 7,
		})
		expect(anilistCalls.search).toBe(0)
	})

	it("dedupes two concurrent calls for the same key into a single provider search", async () => {
		const { cache } = fakeCache()
		let resolveSearch: (value: Candidate[]) => void = () => {}
		const pending = new Promise<Candidate[]>((resolve) => {
			resolveSearch = resolve
		})
		const { provider: anilist, calls } = fakeProvider(() => {
			throw new Error("should not be called synchronously")
		})
		anilist.search = async () => {
			calls.search++
			return pending
		}
		const resolver = new Resolver(cache, anilist, noOverrides())

		const filename = "[SubsPlease] Some Show - 07 (1080p) [ABCDEF12].mkv"
		const first = resolver.resolve(status(filename))
		const second = resolver.resolve(status(filename))

		resolveSearch([candidate({ title: "Some Show" })])
		const [firstResult, secondResult] = await Promise.all([first, second])

		expect(calls.search).toBe(1)
		expect(firstResult?.title).toBe("Some Show")
		expect(secondResult?.title).toBe("Some Show")
	})

	it("caches as unresolved and returns null when nothing passes the scorer", async () => {
		const { cache, calls } = fakeCache()
		const { provider: anilist } = fakeProvider([candidate({ title: "Totally Different Title" })])
		const resolver = new Resolver(cache, anilist, noOverrides())

		const result = await resolver.resolve(
			status("[SubsPlease] Some Show - 07 (1080p) [ABCDEF12].mkv"),
		)

		expect(result).toBeNull()
		expect(calls.setUnresolved).toBe(1)
	})

	it("caches a miss as a transient provider failure, not no results, when AniList fails", async () => {
		const { cache, unresolvedReasons } = fakeCache()
		const { provider: anilist } = fakeProvider([], true)
		const resolver = new Resolver(cache, anilist, noOverrides())

		const result = await resolver.resolve(status("[SubsPlease] Some Show S01E07 1080p.mkv"))

		expect(result).toBeNull()
		expect(unresolvedReasons).toEqual(["provider-error"])
	})

	it("returns an override without asking a provider and without reading the cache", async () => {
		const { cache, calls: cacheCalls } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([
			candidate({ title: "Some Show" }),
		])
		const { overrides } = fakeOverrides({
			"tv:Some Show|1": videoOverride({ title: "The Show It Really Is" }),
		})
		const resolver = new Resolver(cache, anilist, overrides)

		const result = await resolver.resolve(status("Some.Show.S01E07.1080p.WEB-DL.mp4"))

		expect(result?.title).toBe("The Show It Really Is")
		expect(anilistCalls.search).toBe(0)
		expect(cacheCalls.get).toBe(0)
		expect(cacheCalls.setResolved).toBe(0)
		expect(cacheCalls.setUnresolved).toBe(0)
	})

	it("carries the title, the cover and the media kind of an override into the result", async () => {
		const { cache } = fakeCache()
		const { provider: anilist } = fakeProvider([candidate({ title: "Some Show" })])
		const { overrides } = fakeOverrides({
			"tv:Some Show|1": videoOverride({
				title: "The Show It Really Is",
				cover: "https://example.com/by-hand.jpg",
				mediaKind: "movie",
			}),
		})
		const resolver = new Resolver(cache, anilist, overrides)

		const result = await resolver.resolve(status("Some.Show.S01E07.1080p.WEB-DL.mp4"))

		// The kind is the override's even though the filename says S01E07, which
		// is the whole point: the parse is what the user was correcting. Season
		// and episode still come from the filename, they are not overridable.
		expect(result).toEqual({
			title: "The Show It Really Is",
			poster: "https://example.com/by-hand.jpg",
			mediaKind: "movie",
			season: 1,
			episode: 7,
		})
	})

	it("fills the fields an override leaves out from the local parse, not from a provider", async () => {
		const { cache, calls: cacheCalls } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([
			candidate({ title: "Some Show", posterUrl: "https://example.com/anilist.jpg" }),
		])
		const { overrides } = fakeOverrides({
			"tv:Some Show|1": videoOverride({ cover: "https://example.com/by-hand.jpg" }),
		})
		const resolver = new Resolver(cache, anilist, overrides)

		const result = await resolver.resolve(status("Some.Show.S01E07.1080p.WEB-DL.mp4"))

		expect(result).toEqual({
			title: "Some Show",
			poster: "https://example.com/by-hand.jpg",
			mediaKind: "tv",
			season: 1,
			episode: 7,
		})
		expect(anilistCalls.search).toBe(0)
		expect(cacheCalls.get).toBe(0)
	})

	it("leaves the poster empty when an override carries no cover, rather than resolving one", async () => {
		const { cache } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([
			candidate({ title: "Some Movie", mediaKind: "movie" }),
		])
		const { overrides } = fakeOverrides({
			"movie:Some Movie|2019": videoOverride({ title: "The Movie It Really Is" }),
		})
		const resolver = new Resolver(cache, anilist, overrides)

		const result = await resolver.resolve(status("Some.Movie.2019.1080p.BluRay.x264.mp4"))

		expect(result).toEqual({
			title: "The Movie It Really Is",
			poster: null,
			mediaKind: "movie",
			season: undefined,
			episode: undefined,
		})
		expect(anilistCalls.search).toBe(0)
	})

	it("resolves as usual when the store holds no override for the key", async () => {
		const { cache } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([
			candidate({ title: "Some Show" }),
		])
		const { overrides, calls: overrideCalls } = fakeOverrides({
			"tv:Another Show|1": videoOverride({ title: "Not This One" }),
		})
		const resolver = new Resolver(cache, anilist, overrides)

		const result = await resolver.resolve(status("[SubsPlease] Some Show S01E07 1080p.mkv"))

		expect(result?.title).toBe("Some Show")
		expect(overrideCalls.get).toBe(1)
		expect(anilistCalls.search).toBe(1)
	})
})

describe("Resolver.evictOverride", () => {
	function seed(store: Map<string, CacheEntry>, key: string, title: string): void {
		store.set(key, {
			status: "resolved",
			version: 1,
			work: { title, poster: "https://example.com/p.jpg", mediaKind: "tv" },
			lastAccessedAt: 0,
		})
	}

	it("drops the entry cached under the key the override corrects", () => {
		const { cache, store, calls } = fakeCache()
		const { provider: anilist } = fakeProvider([])
		const resolver = new Resolver(cache, anilist, noOverrides())
		seed(store, "tv:Some Show|1", "Some Show")

		resolver.evictOverride("tv:Some Show|1")

		expect(store.has("tv:Some Show|1")).toBe(false)
		expect(calls.delete).toBe(1)
	})

	it("leaves every other cached work alone", () => {
		const { cache, store } = fakeCache()
		const { provider: anilist } = fakeProvider([])
		const resolver = new Resolver(cache, anilist, noOverrides())
		seed(store, "tv:Some Show|1", "Some Show")
		seed(store, "tv:Some Show|2", "Some Show")

		resolver.evictOverride("tv:Some Show|1")

		expect(store.has("tv:Some Show|2")).toBe(true)
	})
})

describe("Resolver.overrideTargetFor", () => {
	it("names the key of a work nothing can identify, the case the correction exists for", () => {
		const { cache, calls: cacheCalls } = fakeCache()
		const { provider: anilist, calls: anilistCalls } = fakeProvider([])
		const { overrides } = fakeOverrides()
		const resolver = new Resolver(cache, anilist, overrides)

		// A correction target is available without any network lookup.
		const target = resolver.overrideTargetFor(status("Some.Movie.2019.1080p.BluRay.x264.mp4"))

		expect(target).toEqual({ kind: "metadata", key: "movie:Some Movie|2019", active: false })
		expect(anilistCalls.search).toBe(0)
		expect(cacheCalls.get).toBe(0)
	})

	it("names the same key the resolution consults, so the two cannot drift", async () => {
		const { cache } = fakeCache()
		const { provider: anilist } = fakeProvider([candidate({ title: "Some Show" })])
		const { overrides, calls } = fakeOverrides({
			"tv:Some Show|1": videoOverride({ title: "The Show It Really Is" }),
		})
		const resolver = new Resolver(cache, anilist, overrides)
		const playing = status("Some.Show.S01E07.1080p.WEB-DL.mp4")

		const target = resolver.overrideTargetFor(playing)
		const result = await resolver.resolve(playing)

		expect(target?.key).toBe("tv:Some Show|1")
		expect(result?.title).toBe("The Show It Really Is")
		expect(calls.get).toBe(2)
	})

	it("reports a key an override is already saved under as active", () => {
		const { cache } = fakeCache()
		const { provider: anilist } = fakeProvider([])
		const { overrides } = fakeOverrides({
			"tv:Some Show|1": videoOverride({ title: "The Show It Really Is" }),
		})
		const resolver = new Resolver(cache, anilist, overrides)

		expect(resolver.overrideTargetFor(status("Some.Show.S01E07.1080p.WEB-DL.mp4"))).toEqual({
			kind: "metadata",
			key: "tv:Some Show|1",
			active: true,
		})
	})

	it("reports no key when the store would refuse the one this filename produces", () => {
		const { cache } = fakeCache()
		const { provider: anilist } = fakeProvider([])
		// `catalogKey` is pure and never sees the empty title guard, so a name
		// with nothing but a group tag and a resolution yields `video:` exactly.
		const { overrides } = fakeOverrides({}, ["video:"])
		const resolver = new Resolver(cache, anilist, overrides)

		expect(resolver.overrideTargetFor(status("[Erai-raws] 1080p"))).toBeNull()
	})

	it("reports no key for a status it would not resolve either", () => {
		const { cache } = fakeCache()
		const { provider: anilist } = fakeProvider([])
		const { overrides } = fakeOverrides()
		const resolver = new Resolver(cache, anilist, overrides)

		expect(resolver.overrideTargetFor(status(""))).toBeNull()
		expect(
			resolver.overrideTargetFor({ ...status("Some.Movie.2019.mkv"), mediaType: "audio" }),
		).toBeNull()
	})
})

it("keeps an existing correction saved under a truncated title", async () => {
	const { cache } = fakeCache()
	const { provider, calls } = fakeProvider([])
	const { overrides } = fakeOverrides({ "tv:日|1": videoOverride({ title: "Corrected series" }) })
	const resolver = new Resolver(cache, provider, overrides)
	const media = status("日本語.S01E03.mkv")
	expect(resolver.overrideTargetFor(media)).toMatchObject({ key: "tv:日|1", active: true })
	expect((await resolver.resolve(media))?.title).toBe("Corrected series")
	expect(calls.search).toBe(0)
})
