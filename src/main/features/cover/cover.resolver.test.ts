import { promises as fs, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { Client as VlcClient } from "@main/features/vlc"
import type { VlcStatus } from "@shared/vlc/vlc.types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Store } from "./cover.store"
import type { UploadedImage, Uploader } from "./cover.uploader"

vi.mock("@main/core/logger", () => ({
	logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))
vi.mock("@main/core/config", () => ({ configService: { get: () => undefined } }))

import { Resolver, imageExtension } from "./cover.resolver"

function status(media: VlcStatus["media"]): VlcStatus {
	return {
		active: true,
		status: "playing",
		timestamp: 0,
		plid: 3,
		playback: { position: 0, time: 0, duration: 200, rate: 1 },
		mediaType: "audio",
		media,
	}
}

function fakeStore(): Store {
	return {
		vlcUriToFilePath: () => null,
		readMetadataTags: async () => null,
		writeMetadataTags: async () => true,
	} as unknown as Store
}

function fakeUploader(uploadImage: Uploader["uploadImage"] = async () => null): Uploader {
	return {
		parseMetadataTags: () => ({
			imageUrl: null,
			isExpired: false,
		}),
		generateMetadataTags: () => ({}),
		uploadImage,
	} as unknown as Uploader
}

/** A playing file whose URI VLC can report, which publishing an upload requires. */
function fakeVlc(): VlcClient {
	return {
		getCurrentFileUri: async () => "file:///music/song.mp3",
	} as unknown as VlcClient
}

describe("Artwork paths", () => {
	afterEach(() => vi.restoreAllMocks())

	it.runIf(process.platform === "win32")(
		"keeps the server and share for artwork and metadata",
		async () => {
			const store = new Store()
			const read = vi.spyOn(fs, "readFile").mockResolvedValue(Buffer.from([0xff, 0xd8]))
			const lookup = vi.spyOn(store, "readMetadataTags").mockResolvedValue(null)
			const save = vi.spyOn(store, "writeMetadataTags").mockResolvedValue(true)
			const url = "https://example.test/cover.jpg"
			const uploader = fakeUploader(async () => ({ url, expiryHours: 24 }))
			const resolver = new Resolver(fakeVlc(), store, uploader)
			const track = status({
				sourceUri: "file://nas/m%C3%BAsica/track%201.flac",
				artworkUrl: "file://nas/m%C3%BAsica/cover%20%231.jpg",
			})
			expect(await resolver.fetch(track)).toEqual({ kind: "published", url })
			expect(read).toHaveBeenCalledWith("\\\\nas\\música\\cover #1.jpg")
			expect(lookup).toHaveBeenCalledWith("\\\\nas\\música\\track 1.flac")
			expect(save).toHaveBeenCalledWith("\\\\nas\\música\\track 1.flac", {})
		},
	)

	it("does not treat an encoded separator as part of a file path", async () => {
		const store = new Store()
		const read = vi.spyOn(fs, "readFile").mockRejectedValue(new Error("Unexpected read"))
		const upload = vi.fn()
		const resolver = new Resolver(fakeVlc(), store, fakeUploader(upload))
		const artworkUrl = "file:///C:/Music/a%2Fb.jpg"
		expect(store.vlcUriToFilePath(artworkUrl)).toBeNull()
		expect(await resolver.fetch(status({ artworkUrl }))).toEqual({ kind: "publish-failed" })
		expect(read).not.toHaveBeenCalled()
		expect(upload).not.toHaveBeenCalled()
	})
})

describe("Resolver caching", () => {
	it("resolves once and reuses the result across calls with the same coverKey", async () => {
		let calls = 0
		const vlc = {
			getCurrentFileUri: async () => {
				calls++
				return null
			},
		} as unknown as VlcClient
		const resolver = new Resolver(vlc, fakeStore(), fakeUploader())

		await resolver.fetch(
			status({
				artworkUrl: "https://example.org/art.jpg",
				artist: "Christian Nodal",
				album: "Ahora",
				title: "Probablemente",
			}),
		)
		await resolver.fetch(
			status({
				artworkUrl: "https://example.org/art.jpg",
				artist: "Christian Nodal",
				album: "Ahora",
				title: "Otra Cancion",
			}),
		)

		expect(calls).toBe(1)
	})

	it("re-resolves when the album changes, a different coverKey", async () => {
		let calls = 0
		const vlc = {
			getCurrentFileUri: async () => {
				calls++
				return null
			},
		} as unknown as VlcClient
		const resolver = new Resolver(vlc, fakeStore(), fakeUploader())

		await resolver.fetch(
			status({
				artworkUrl: "https://example.org/art.jpg",
				artist: "Christian Nodal",
				album: "Ahora",
			}),
		)
		await resolver.fetch(
			status({
				artworkUrl: "https://example.org/art.jpg",
				artist: "Christian Nodal",
				album: "Forajido",
			}),
		)

		expect(calls).toBe(2)
	})

	it("does not touch the cache when there is no media info", async () => {
		let calls = 0
		const vlc = {
			getCurrentFileUri: async () => {
				calls++
				return null
			},
		} as unknown as VlcClient
		const resolver = new Resolver(vlc, fakeStore(), fakeUploader())

		expect(await resolver.fetch(null)).toEqual({ kind: "no-artwork" })
		expect(calls).toBe(0)

		await resolver.fetch(
			status({
				artworkUrl: "https://example.org/art.jpg",
				artist: "Christian Nodal",
				album: "Ahora",
			}),
		)
		expect(calls).toBe(1)
	})
})

describe("Resolver outcomes", () => {
	let root: string
	let artworkUrl: string

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "cover-"))
		const artworkPath = join(root, "cover.jpg")
		writeFileSync(artworkPath, Buffer.from([0xff, 0xd8, 0xff, 0xdb]))
		artworkUrl = pathToFileURL(artworkPath).href
	})

	afterEach(() => {
		rmSync(root, { recursive: true, force: true })
	})

	it("uses a known media URI without requesting the playlist again", async () => {
		const vlc = fakeVlc()
		const playlist = vi.spyOn(vlc, "getCurrentFileUri")
		const store = fakeStore()
		const pathFor = vi.spyOn(store, "vlcUriToFilePath")
		const resolver = new Resolver(vlc, store, fakeUploader())
		const sourceUri = "file:///C:/music/track.mp3"
		await resolver.fetch(status({ sourceUri, artworkUrl }))
		expect(playlist).not.toHaveBeenCalled()
		expect(pathFor).toHaveBeenCalledWith(sourceUri)
	})

	it("shares an upload between concurrent consumers of the same album", async () => {
		let finish!: (uploaded: UploadedImage) => void
		const uploadImage = vi.fn(
			() =>
				new Promise<UploadedImage>((resolve) => {
					finish = resolve
				}),
		)
		const vlc = fakeVlc()
		const playlist = vi.spyOn(vlc, "getCurrentFileUri")
		const resolver = new Resolver(vlc, fakeStore(), fakeUploader(uploadImage))
		const playing = status({ artist: "Artist", album: "Album", artworkUrl })
		const first = resolver.fetch(playing)
		const second = resolver.fetch({ ...playing, media: { ...playing.media, title: "Next track" } })
		await vi.waitFor(() => expect(uploadImage).toHaveBeenCalledOnce())
		finish({ url: "https://example.test/shared.jpg", expiryHours: 168 })
		expect(await first).toEqual(await second)
		expect(playlist).toHaveBeenCalledOnce()
		expect(uploadImage).toHaveBeenCalledOnce()
	})

	it("does not retain a cancelled shared upload after the user enables uploads again", async () => {
		let enabled = true
		let finish!: (uploaded: UploadedImage) => void
		const uploadImage = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<UploadedImage>((resolve) => {
						finish = resolve
					}),
			)
			.mockResolvedValue({ url: "https://example.test/retry.jpg", expiryHours: 168 })
		const resolver = new Resolver(fakeVlc(), fakeStore(), fakeUploader(uploadImage), () => enabled)
		const playing = status({ title: "Song", artworkUrl })
		const first = resolver.fetch(playing)
		const second = resolver.fetch(playing)
		await vi.waitFor(() => expect(uploadImage).toHaveBeenCalledOnce())
		enabled = false
		finish({ url: "https://example.test/old.jpg", expiryHours: 168 })
		expect(await first).toEqual({ kind: "uploads-disabled" })
		expect(await second).toEqual({ kind: "uploads-disabled" })
		enabled = true
		expect(await resolver.fetch(playing)).toEqual({
			kind: "published",
			url: "https://example.test/retry.jpg",
		})
	})

	it("blocks cached local artwork while disabled and resumes when enabled", async () => {
		let enabled = true
		const uploadImage = vi.fn(async () => ({
			url: "https://example.test/local.jpg",
			expiryHours: 168,
		}))
		const resolver = new Resolver(fakeVlc(), fakeStore(), fakeUploader(uploadImage), () => enabled)
		const playing = status({ title: "Song", artworkUrl })
		expect(await resolver.fetch(playing)).toEqual({
			kind: "published",
			url: "https://example.test/local.jpg",
		})
		enabled = false
		expect(await resolver.fetch(playing)).toEqual({ kind: "uploads-disabled" })
		expect(uploadImage).toHaveBeenCalledTimes(1)
		enabled = true
		expect((await resolver.fetch(playing)).kind).toBe("published")
	})

	it("does not read or upload local artwork when disabled", async () => {
		const vlc = { getCurrentFileUri: vi.fn() } as unknown as VlcClient
		const uploadImage = vi.fn()
		const resolver = new Resolver(vlc, fakeStore(), fakeUploader(uploadImage), () => false)
		expect(await resolver.fetch(status({ artworkUrl }))).toEqual({ kind: "uploads-disabled" })
		expect(vlc.getCurrentFileUri).not.toHaveBeenCalled()
		expect(uploadImage).not.toHaveBeenCalled()
	})

	it("publishes the artwork embedded in the file and reports its url", async () => {
		const uploader = fakeUploader(async () => ({
			url: "https://files.catbox.moe/cover.jpg",
			expiryHours: 168,
		}))
		const resolver = new Resolver(fakeVlc(), fakeStore(), uploader)

		const outcome = await resolver.fetch(
			status({ artist: "Christian Nodal", album: "Ahora", artworkUrl }),
		)

		expect(outcome).toEqual({ kind: "published", url: "https://files.catbox.moe/cover.jpg" })
	})

	it("publishes local artwork from a video without sharing audio's album cache", async () => {
		const uploader = fakeUploader(async () => ({
			url: "https://0x0.st/video-cover.jpg",
			expiryHours: 168,
		}))
		const resolver = new Resolver(fakeVlc(), fakeStore(), uploader)
		const video = { ...status({ filename: "film.mkv", artworkUrl }), mediaType: "video" as const }

		expect(await resolver.fetch(video)).toEqual({
			kind: "published",
			url: "https://0x0.st/video-cover.jpg",
		})
	})

	it("reports no artwork when the file has none embedded", async () => {
		const vlc = fakeVlc()
		const playlist = vi.spyOn(vlc, "getCurrentFileUri")
		const resolver = new Resolver(vlc, fakeStore(), fakeUploader())

		const outcome = await resolver.fetch(status({ artist: "Christian Nodal", album: "Ahora" }))
		expect(playlist).not.toHaveBeenCalled()

		expect(outcome).toEqual({ kind: "no-artwork" })
	})

	it("reports a failed publish, not a file without artwork, when the upload fails", async () => {
		const resolver = new Resolver(
			fakeVlc(),
			fakeStore(),
			fakeUploader(async () => null),
		)

		const outcome = await resolver.fetch(
			status({ artist: "Christian Nodal", album: "Ahora", artworkUrl }),
		)

		expect(outcome).toEqual({ kind: "publish-failed" })
	})

	it("reports a failed publish when the artwork file cannot be read", async () => {
		const resolver = new Resolver(
			fakeVlc(),
			fakeStore(),
			fakeUploader(async () => ({ url: "https://files.catbox.moe/cover.jpg", expiryHours: 168 })),
		)

		const outcome = await resolver.fetch(
			status({
				artist: "Christian Nodal",
				album: "Ahora",
				artworkUrl: pathToFileURL(join(root, "missing.jpg")).href,
			}),
		)

		expect(outcome).toEqual({ kind: "publish-failed" })
	})

	it("does not cache a failed publish, so the next call retries the upload", async () => {
		let uploads = 0
		const uploader = fakeUploader(async () => {
			uploads++
			return uploads === 1 ? null : { url: "https://files.catbox.moe/cover.jpg", expiryHours: 168 }
		})
		const resolver = new Resolver(fakeVlc(), fakeStore(), uploader)
		const media = { artist: "Christian Nodal", album: "Ahora", artworkUrl }

		const first = await resolver.fetch(status(media))
		const second = await resolver.fetch(status(media))

		expect(first).toEqual({ kind: "publish-failed" })
		expect(second).toEqual({ kind: "published", url: "https://files.catbox.moe/cover.jpg" })
		expect(uploads).toBe(2)
	})
})

describe("Artwork file name", () => {
	it.each([
		[[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0], "png"],
		[[0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0], "jpg"],
		[[0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0], "gif"],
		[[0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], "webp"],
	])("names %j as .%s", (bytes, extension) => {
		expect(imageExtension(Buffer.from(bytes))).toBe(extension)
	})
})
