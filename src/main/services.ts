import { SystemClock } from "@main/core/clock"
import { configService } from "@main/core/config"
import { logger } from "@main/core/logger"
import * as Artwork from "@main/features/artwork"
import * as Catalog from "@main/features/catalog"
import * as Cover from "@main/features/cover"
import * as Discord from "@main/features/discord"
import * as Media from "@main/features/media"
import * as Music from "@main/features/music"
import * as Overrides from "@main/features/overrides"
import * as Presence from "@main/features/presence"
import { Handler as PrivacyHandler } from "@main/features/privacy/privacy.handler"
import { Service as PrivacyService } from "@main/features/privacy/privacy.service"
import * as Vlc from "@main/features/vlc"
import type { VlcStatus } from "@shared/vlc/vlc.types"

// Both desktop hosts use this composition root. Keep resolvers, cache keys,
// privacy guards and the publication queue in one place.
export function createServices(version: string, acoustIdKey: string) {
	// Services with no dependency on another feature
	const systemClock = new SystemClock()
	const vlc = new Vlc.Client()
	const privacy = new PrivacyService(vlc, configService)
	const contentAllowed = async (status: VlcStatus) => !(await privacy.isExcluded(status))
	const discord = new Discord.Client(systemClock)
	const imageProxy = new Media.ImageProxy()
	const coverStore = new Cover.Store()
	const uploadsEnabled = () => configService.get("allowLocalArtworkUploads") !== false
	const coverUploader = new Cover.Uploader(version, uploadsEnabled)
	// Services that depend on the above
	const cover = new Cover.Resolver(vlc, coverStore, coverUploader, uploadsEnabled, contentAllowed)
	const overridesStore = new Overrides.Store(systemClock)
	const catalogCache = new Catalog.Cache(systemClock)
	const anilist = new Catalog.AniListProvider()
	const catalogResolver = new Catalog.Resolver(catalogCache, anilist, overridesStore)
	const episodeTitles = new Catalog.EpisodeTitleResolver(
		() => configService.get("preferSpanishEpisodeTitles") === true,
	)
	const videoCover = new Cover.VideoResolver(anilist)
	const episodeThumbnails = new Cover.EpisodeThumbnailResolver(
		coverUploader,
		Cover.captureEpisodeFrame,
		(key) => configService.get("episodeFrameChoices")?.[key],
		uploadsEnabled,
		contentAllowed,
	)
	const musicCache = new Music.Cache(systemClock)
	if (acoustIdKey.length === 0) {
		logger.info("Audio identification is off: this build carries no AcoustID key")
	}
	// One locator for both readers, so the playlist is read once per item and
	// not once per question. The resolver holds it unconditionally: a file
	// with no tags can only be corrected under the file itself, so gating it
	// on the key above would drop corrections from every keyless build.
	const musicLocator = new Music.Locator(vlc)
	const identifier =
		acoustIdKey.length === 0
			? undefined
			: new Music.Identifier(musicLocator, new Music.Fpcalc(), new Music.AcoustId(acoustIdKey))
	const musicResolver = new Music.Resolver(
		musicCache,
		new Music.ITunesProvider(),
		new Music.MusicBrainzProvider(),
		new Music.CoverArtArchive(),
		overridesStore,
		musicLocator,
		identifier,
	)
	const artwork = new Artwork.Resolver(cover, musicResolver, uploadsEnabled)
	// The music resolver a third time, for its narrowest question: audio text
	// is built from tags, and a file that carries none has only what the user
	// typed to build it from.
	const presence = new Presence.Service(
		artwork,
		catalogResolver,
		musicResolver,
		videoCover,
		new Presence.SyncplayDetector(),
		cover,
		episodeTitles,
		episodeThumbnails,
		contentAllowed,
	)

	new Cover.MetadataHandler(coverStore)
	const discordRpcHandler = new Discord.DiscordRpcHandler(
		discord,
		vlc,
		presence,
		systemClock,
		privacy,
	)
	new PrivacyHandler(privacy, vlc, async () => {
		coverUploader.cancelUploads()
		episodeThumbnails.clearCache()
		return discordRpcHandler.refreshPrivacy()
	})
	configService.onChange("allowLocalArtworkUploads", () => {
		if (!uploadsEnabled()) coverUploader.cancelUploads()
		episodeThumbnails.clearCache()
		discordRpcHandler.forceNextUpdate()
	})
	new Cover.EpisodeFrameHandler(
		vlc,
		episodeThumbnails,
		() => discordRpcHandler.forceNextUpdate(),
		contentAllowed,
	)
	new Media.MediaInfoHandler(
		artwork,
		catalogResolver,
		musicResolver,
		vlc,
		imageProxy,
		cover,
		episodeTitles,
		async (status) => {
			await catalogResolver.retryFor(status)
			episodeTitles.clearCache()
			discordRpcHandler.forceNextUpdate()
		},
		(key) =>
			uploadsEnabled() &&
			configService.get("showEpisodeThumbnails") === true &&
			configService.get("episodeFrameChoices")?.[key] !== undefined,
		privacy,
	)
	// Both resolvers, because the key alone does not say which cache holds what
	// the correction replaces. The rpc handler, because evicting a cache does
	// not reach a presence already on screen: that loop diffs on what VLC
	// reports, which a correction leaves untouched.
	new Overrides.Handler(overridesStore, [catalogResolver, musicResolver], discordRpcHandler)
	new Vlc.VlcConfigHandler(vlc)
	new Vlc.VlcStatusHandler(vlc)

	return { discord, discordRpcHandler, imageProxy, systemClock }
}
