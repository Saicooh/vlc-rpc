import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "./catalog.parser"

function corpus(): string[] {
	const raw = readFileSync(join(__dirname, "__fixtures__", "anime-filenames.json"), "utf-8")
	return JSON.parse(raw)
}

describe("parse, fansub naming", () => {
	it("extracts title and absolute episode from a SubsPlease release", () => {
		const result = parse("[SubsPlease] Sora wa Akai Kawa no Hotori - 11 (1080p) [0D37EB83].mkv")
		expect(result.title).toBe("Sora wa Akai Kawa no Hotori")
		expect(result.season).toBeUndefined()
		expect(result.episode).toBe(11)
		expect(result.signal).toBe("fansub")
	})

	it("reads a Part suffix on a hyphenated title as the season", () => {
		const result = parse(
			"[Erai-raws] Yoroi-Shinden Samurai Troopers Part 2 - 11 [1080p CR WEBRip HEVC AAC][MultiSub][12E44D90]",
		)
		expect(result.title).toBe("Yoroi-Shinden Samurai Troopers")
		expect(result.season).toBe(2)
		expect(result.episode).toBe(11)
		expect(result.signal).toBe("fansub")
	})

	it("strips a leading dash left over from a group tag followed by its own separator", () => {
		const result = parse("[Doomdos] - Lingwu Continent - 215 [2160p IQ WEB-DL]")
		expect(result.title).toBe("Lingwu Continent")
		expect(result.episode).toBe(215)
		expect(result.signal).toBe("fansub")
	})

	it("keeps the clean TV-mode title and season when a filename has season but no episode", () => {
		const result = parse("[Group] Show S02 [1080p].mkv")
		expect(result.title).toBe("Show")
		expect(result.season).toBe(2)
		expect(result.episode).toBeUndefined()
		expect(result.signal).toBe("fansub")
	})
})

describe("parse, bare season markers the library does not read", () => {
	it("reads an episode after an explicit season in an Erai-raws release", () => {
		const result = parse(
			"[Erai-raws] Uma Musume - Pretty Derby Season 3 - 04 [1080p][Multiple Subtitle][173E422F]",
		)
		expect(result.title).toBe("Uma Musume - Pretty Derby")
		expect(result.season).toBe(3)
		expect(result.episode).toBe(4)
		expect(result.subtitle).toBeUndefined()
	})

	it("reads a bare S2 suffix as the season", () => {
		const result = parse(
			"[ASW] Otome Game Sekai wa Mob ni Kibishii Sekai desu S2 - 11 [1080p HEVC x265 10Bit][AAC]",
		)
		expect(result.title).toBe("Otome Game Sekai wa Mob ni Kibishii Sekai desu")
		expect(result.season).toBe(2)
		expect(result.episode).toBe(11)
		expect(result.signal).toBe("fansub")
	})

	it("reads a spelled out Season suffix as the season", () => {
		const result = parse(
			"[Doomdos] - Skeleton Knight in Another World Season 2 - 11 [2160p IQ WEB-DL]",
		)
		expect(result.title).toBe("Skeleton Knight in Another World")
		expect(result.season).toBe(2)
		expect(result.episode).toBe(11)
		expect(result.signal).toBe("fansub")
	})

	it("reads an ordinal 2nd Season suffix as the season", () => {
		const result = parse(
			"[SubsPlease] Re:Zero kara Hajimeru Isekai Seikatsu 2nd Season - 05 (1080p) [ABCD1234].mkv",
		)
		expect(result.title).toBe("ReZero kara Hajimeru Isekai Seikatsu")
		expect(result.season).toBe(2)
		expect(result.episode).toBe(5)
		expect(result.signal).toBe("fansub")
	})

	it("never eats a trailing number that belongs to the title", () => {
		const result = parse("[SubsPlease] Mob Psycho 100 - 11 (1080p) [ABCD1234].mkv")
		expect(result.title).toBe("Mob Psycho 100")
		expect(result.season).toBeUndefined()
		expect(result.episode).toBe(11)
	})

	it("leaves a season word that sits in the middle of the title alone", () => {
		const result = parse("[Erai-raws] Made in Abyss Season 2 The Golden City - 11 [1080p]")
		expect(result.title).toBe("Made in Abyss Season 2 The Golden City")
		expect(result.season).toBeUndefined()
		expect(result.episode).toBe(11)
	})
})

describe("parse, fansub naming of movies", () => {
	it.each(["", ".mkv"])("cleans the Madoka Movie III release with extension %s", (extension) => {
		const result = parse(
			`[FS] Mahou Shoujo Madoka Magica the Movie III - Rebellion (BD 1920x1080 x264 AAC)[35F2E72D]${extension}`,
			6960,
		)
		expect(result).toEqual({
			title: "Mahou Shoujo Madoka Magica the Movie III - Rebellion",
			subtitle: undefined,
			season: undefined,
			episode: undefined,
			year: undefined,
			signal: "fansub",
		})
	})

	it("preserves the film year while removing parenthesized Blu-ray metadata", () => {
		const result = parse("[FS] Madoka Movie III - Rebellion (2013) (BD 1920x1080 x264 AAC).mkv")
		expect(result.title).toBe("Madoka Movie III - Rebellion")
		expect(result.year).toBe(2013)
		expect(result.episode).toBeUndefined()
	})

	it("does not mistake Movie Part 3 for an episode", () => {
		const result = parse("[FS] Madoka Movie Part 3 - Rebellion (BD 1920x1080 x264 AAC).mkv")
		expect(result.title).toBe("Madoka Movie Part 3 - Rebellion")
		expect(result.season).toBeUndefined()
		expect(result.episode).toBeUndefined()
	})

	it("preserves meaningful parentheses inside the movie title", () => {
		const result = parse(
			"[FS] Show (The Beginning) Movie III - Rebellion (BD 1920x1080 x264 AAC).mkv",
		)
		expect(result.title).toBe("Show (The Beginning) Movie III - Rebellion")
	})

	it("falls back to a movie parse when the TV attempt found no episode", () => {
		const result = parse("[EMBER] Suzume no Tojimari (2022) [BDRip 1080p HEVC].mkv")
		expect(result.title).toBe("Suzume no Tojimari")
		expect(result.year).toBe(2022)
		expect(result.season).toBeUndefined()
		expect(result.episode).toBeUndefined()
		expect(result.signal).toBe("fansub")
	})

	it("drops the dangling parenthesis a movie parse leaves behind", () => {
		const result = parse("[SubsPlease] Demon Slayer Movie - Infinity Castle (1080p) [ABCD1234].mkv")
		expect(result.title).toBe("Demon Slayer Movie - Infinity Castle")
		expect(result.episode).toBeUndefined()
		expect(result.signal).toBe("fansub")
	})

	it("never reads a release hash as a year", () => {
		const result = parse("[SubsPlease] Demon Slayer Movie - Infinity Castle (1080p) [ABCD1234].mkv")
		expect(result.year).toBeUndefined()

		for (const filename of corpus()) {
			const { year } = parse(filename)
			expect(year === undefined || Number.isFinite(year)).toBe(true)
		}
	})
})

describe("parse, ambiguous naming, group tag plus season/episode", () => {
	it("classifies a bracketed group using S/E numbering as ambiguous, not fansub", () => {
		const result = parse(
			"[ToonsHub] KAMUI Hes Behind You S00E11 1080p AMZN WEB-DL DDP2.0 H.264 (Multi-Subs)",
		)
		expect(result.title).toBe("KAMUI Hes Behind You")
		expect(result.season).toBe(0)
		expect(result.episode).toBe(11)
		expect(result.signal).toBe("ambiguous")
	})

	it("strips a trailing English translation in parens from the title", () => {
		const result = parse(
			"[Judas] Kimi ga Shinu made Koi o Shitai (I Want to Love You Till Your Dying Day) - S01E11 [1080p][HEVC x265 10bit][Multi-Subs] (Weekly)",
		)
		expect(result.title).toBe("Kimi ga Shinu made Koi o Shitai")
		expect(result.season).toBe(1)
		expect(result.episode).toBe(11)
		expect(result.signal).toBe("ambiguous")
	})

	it("keeps the season the library found, even next to a trailing season word", () => {
		const result = parse(
			"[AnoZu] Yoroi-Shinden Samurai Troopers S01E23 1080p CR WEB-DL AAC 2.0 H.264 | Yoroi Shin Den Samurai Troopers Part 2",
		)
		expect(result.title).toBe("Yoroi-Shinden Samurai Troopers")
		expect(result.season).toBe(1)
		expect(result.episode).toBe(23)
	})
})

describe("parse, western naming, no group tag", () => {
	it("drops a directory path before parsing a VLC filename", () => {
		const result = parse("C:\\Videos\\The.Matrix.1999.1080p.BluRay.x264.mp4")
		expect(result.title).toBe("The Matrix")
		expect(result.year).toBe(1999)
	})

	it("classifies a plain S/E filename as western", () => {
		const result = parse("Some.Show.S01E03.1080p.WEB-DL.mp4")
		expect(result.title).toBe("Some Show")
		expect(result.season).toBe(1)
		expect(result.episode).toBe(3)
		expect(result.signal).toBe("western")
	})

	it("extracts a year that sits right before the S/E marker, and strips it from the title", () => {
		const result = parse(
			"Red River 2026 S01E11 Where My Heart Is 1080p CR WEB-DL AAC2.0 H.264-VARYG (Multi-Subs)",
		)
		expect(result.title).toBe("Red River")
		expect(result.year).toBe(2026)
		expect(result.season).toBe(1)
		expect(result.episode).toBe(11)
		expect(result.signal).toBe("western")
	})

	it("recovers a multi-word episode subtitle after the S/E marker", () => {
		const result = parse("Some.Show.S01E03.The Long Night.1080p.WEB-DL.mkv")
		expect(result.subtitle).toBe("The Long Night")
	})

	it("keeps the arc subtitle and removes a franchise year from an underscored release", () => {
		const result = parse("JoJos_Bizarre_Adventure_2012_S06E01_STEEL_BALL_RUN_1080p_NF_WEB.mkv")

		expect(result.title).toBe("JoJos Bizarre Adventure")
		expect(result.subtitle).toBe("Steel Ball Run")
		expect(result.year).toBe(2012)
		expect(result.season).toBe(6)
		expect(result.episode).toBe(1)
	})

	it("recognizes a zero-padded episode in a short release without S/E markers", () => {
		const result = parse(
			"Puella Magi Madoka★Magica - BDRIP - 03 1920x1080 Independent proyects",
			24 * 60 + 11,
		)

		expect(result.title).toBe("Puella Magi Madoka★Magica")
		expect(result.episode).toBe(3)
	})

	it("recovers an absolute episode when a grouped release ends in a filename extension", () => {
		const result = parse("[SR] JoJo's Bizarre Adventure Stardust Crusaders - 37.mkv")

		expect(result.title).toBe("JoJo's Bizarre Adventure Stardust Crusaders")
		expect(result.episode).toBe(37)
		expect(result.signal).toBe("fansub")
	})

	it("removes a trailing movie descriptor from an anime release", () => {
		const result = parse(
			"[Erai-raws] Chainsaw Man - Reze-hen - Movie [1080p CR WEBRip HEVC AAC][MultiSub][EB732A7B]",
		)

		expect(result.title).toBe("Chainsaw Man - Reze-hen")
	})

	it("removes a trailing special descriptor from an anime release", () => {
		const result = parse(
			"[Erai-raws] Fate Strange Fake - Whispers of Dawn - SP [1080p][HEVC][Multiple Subtitle][65A9F263]",
		)

		expect(result.title).toBe("Fate Strange Fake - Whispers of Dawn")
	})

	it("parses a plain movie filename with no season or episode", () => {
		const result = parse("The.Matrix.1999.1080p.BluRay.x264.mp4")
		expect(result.title).toBe("The Matrix")
		expect(result.year).toBe(1999)
		expect(result.season).toBeUndefined()
		expect(result.episode).toBeUndefined()
		expect(result.signal).toBe("western")
	})
})

describe("parse, real corpus from nyaa.si", () => {
	it("never throws and always returns a non-empty title for every captured filename", () => {
		for (const filename of corpus()) {
			const result = parse(filename)
			expect(result.title.length).toBeGreaterThan(0)
		}
	})

	it("classifies every bracket-tagged release as fansub or ambiguous, never western", () => {
		const bracketed = corpus().filter((f) => /^\[[^\]]+\]/.test(f))
		for (const filename of bracketed) {
			const result = parse(filename)
			expect(["fansub", "ambiguous"]).toContain(result.signal)
		}
	})
})

it("preserves an ideographic title before a season and remembers the original correction key", () => {
	expect(parse("日本語.S01E03.mkv")).toMatchObject({
		title: "日本語",
		legacyTitle: "日",
		season: 1,
		episode: 3,
	})
})
