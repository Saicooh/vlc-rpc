import { expect, test } from "./fixtures"

test.skip(process.platform !== "win32", "Published builds and this desktop harness target Windows")

test("hides a file across restart, excludes subfolders and restores visibility", async ({
	session,
}, testInfo) => {
	let page = session.page
	await expect.poll(() => session.commands.at(-1)?.args?.activity?.details).toBeTruthy()
	await expect(page.getByRole("button", { name: "Hide this file", exact: true })).toBeVisible()
	const hide = page.getByRole("button", { name: "Hide this file", exact: true })
	await hide.focus()
	await expect(hide).toBeFocused()
	await hide.press("Enter")
	await expect(page.getByRole("button", { name: "Show this file again" })).toBeVisible()
	await expect.poll(() => session.commands.at(-1)?.args?.activity).toBeUndefined()
	await expect
		.poll(() => page.evaluate(() => window.api.discord.getLastPresence()))
		.toMatchObject({ kind: "cleared", reason: "content-excluded" })
	await page.screenshot({ path: testInfo.outputPath("hidden-file.png") })
	await expect(
		page.getByText(
			"This file name carries no title, so there is nothing to file a correction under.",
		),
	).not.toBeVisible()
	await session.restart()
	page = session.page
	await expect(page.getByRole("button", { name: "Show this file again" })).toBeVisible()
	expect(await page.evaluate(() => window.api.config.get("contentExclusions"))).toHaveLength(1)
	await page.getByRole("button", { name: "Show this file again" }).click()
	await expect.poll(() => session.commands.at(-1)?.args?.activity?.details).toBeTruthy()
	session.playFile("file:///C:/Private/Lesson.mkv")
	await expect(page.getByText("C:\\Private\\Lesson.mkv", { exact: true })).toBeVisible()
	await page.getByRole("button", { name: "Exclude this folder", exact: true }).click()
	await expect(page.getByRole("button", { name: "Stop excluding this folder" })).toBeVisible()
	await session.zoom(2)
	const restoreFolder = page.getByRole("button", { name: "Stop excluding this folder" })
	await restoreFolder.scrollIntoViewIfNeeded()
	await expect(restoreFolder).toBeInViewport()
	const rect = await restoreFolder.boundingBox()
	const viewport = await page.evaluate(() => ({
		width: window.innerWidth,
		height: window.innerHeight,
	}))
	expect(rect).not.toBeNull()
	if (!rect) throw new Error("Folder control is missing")
	expect(rect.x + rect.width).toBeLessThanOrEqual(viewport.width)
	const panelRect = await page
		.getByRole("region", { name: "Discord visibility" })
		.locator(":scope > div")
		.boundingBox()
	if (!panelRect) throw new Error("Visibility panel is missing")
	expect(panelRect.x + panelRect.width).toBeLessThanOrEqual(viewport.width)
	await page.screenshot({ path: testInfo.outputPath("excluded-folder-zoom.png") })
	await session.zoom(1)
	session.playFile("file:///C:/Private/Week%201/Lesson.mkv")
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.api.media.getMediaInfo().then((info) => info?.content_privacy?.hidden),
			),
		)
		.toBe(true)
	await expect.poll(() => session.commands.at(-1)?.args?.activity).toBeUndefined()
	session.playFile("file:///C:/Private-other/Lesson.mkv")
	await expect.poll(() => session.commands.at(-1)?.args?.activity?.details).toBeTruthy()
	await page.getByRole("link", { name: "Settings" }).click()
	await page
		.getByRole("region", { name: "Hidden content" })
		.screenshot({ path: testInfo.outputPath("saved-exclusions.png") })
	await page.getByRole("button", { name: "Remove exclusion", exact: false }).click()
	await expect(page.getByText("No files or folders are excluded.")).toBeVisible()
	await page.getByLabel("Interface language").selectOption("es")
	await expect(page.getByText("No hay archivos ni carpetas excluidos.")).toBeVisible()
	await page.screenshot({ path: testInfo.outputPath("exclusions-es.png") })
})

test.describe("First run", () => {
	test.use({ firstRun: true })
	test("configures VLC and keeps the upload choice across setup and restart", async ({
		session,
	}, testInfo) => {
		const page = session.page
		const uploads = page.getByRole("checkbox", { name: "Allow local image uploads" })
		await expect(uploads).toBeChecked()
		await page.getByText("Allow local image uploads", { exact: true }).click()
		await expect(uploads).not.toBeChecked()
		await expect(uploads).toBeEnabled()
		await uploads.focus()
		await uploads.press("Space")
		await expect(uploads).toBeChecked()
		await expect(uploads).toBeEnabled()
		await uploads.press("Space")
		await expect(uploads).not.toBeChecked()
		await expect(uploads).toBeEnabled()
		await page.screenshot({ path: testInfo.outputPath("onboarding.png") })
		await page.getByRole("button", { name: "Get started" }).click()
		// The isolated port is read through the same bridge as the settings screen.
		const vlc = await page.evaluate(() => window.api.vlc.getConfig())
		await page.getByLabel("HTTP port").fill(String(vlc.httpPort))
		await page.getByLabel("HTTP password").fill("e2e")
		await page.getByRole("button", { name: "Configure VLC" }).click()
		await expect(page.getByRole("heading", { name: "VLC is configured" })).toBeVisible()
		expect(await session.vlcrc()).toContain(`http-port=${vlc.httpPort}`)
		await page.getByRole("button", { name: "Finish setup" }).click()
		await expect(page.getByRole("link", { name: "Settings" })).toBeVisible()
		await session.restart()
		await session.page.getByRole("link", { name: "Settings" }).click()
		await expect(
			session.page.getByRole("checkbox", { name: "Allow local image uploads" }),
		).not.toBeChecked()
		await session.page.screenshot({ path: testInfo.outputPath("privacy-settings.png") })
		await session.page.getByLabel("Interface language").selectOption("es")
		await expect(
			session.page.getByRole("checkbox", { name: "Permitir subir imágenes locales" }),
		).not.toBeChecked()
		await session.page.screenshot({ path: testInfo.outputPath("privacy-settings-es.png") })
	})
})

test("recovers from VLC and Discord disconnections and publishes over RPC", async ({ session }) => {
	const page = session.page
	await expect
		.poll(() => session.commands.some((message) => message.args?.activity?.details))
		.toBe(true)
	await expect(page.getByRole("button", { name: "VLC connected", exact: true })).toBeVisible()
	await session.setVlcOnline(false)
	await expect(page.getByRole("button", { name: "VLC not open", exact: true })).toBeVisible()
	await expect.poll(() => session.commands.at(-1)?.args?.activity).toBeUndefined()
	await session.setVlcOnline(true)
	await expect(page.getByRole("button", { name: "VLC connected", exact: true })).toBeVisible()
	await expect.poll(() => session.commands.at(-1)?.args?.activity?.details).toBeTruthy()
	session.disconnectDiscord()
	await expect.poll(() => page.evaluate(() => window.api.discord.getStatus())).toBe(false)
	session.discordOnline = true
	expect(await page.evaluate(() => window.api.discord.reconnect())).toBe(true)
	await expect(page.getByRole("button", { name: "Discord connected", exact: true })).toBeVisible()
	await expect.poll(() => session.commands.at(-1)?.args?.activity?.details).toBeTruthy()
})

test("saves a correction, survives closing to the tray and restores it after restart", async ({
	session,
}) => {
	const page = session.page
	await page.getByRole("button", { name: "Correct this file" }).click()
	await page.getByLabel("Title", { exact: true }).fill("My corrected movie")
	await page.getByRole("button", { name: "Minimize", exact: true }).click()
	await expect.poll(() => session.visible()).toBe(false)
	await session.show()
	await expect(page.getByLabel("Title", { exact: true })).toHaveValue("My corrected movie")
	await page.getByRole("button", { name: "Save correction" }).click()
	await expect
		.poll(() => session.commands.at(-1)?.args?.activity?.details)
		.toContain("My corrected movie")
	await page.getByRole("button", { name: "Close", exact: true }).click()
	await expect.poll(() => session.page.isClosed()).toBe(true)
	expect(session.exitCode()).toBeNull()
	await session.show(true)
	await expect(session.page.getByRole("button", { name: "Edit correction" })).toBeVisible()
	await session.restart()
	await expect(session.page.getByRole("button", { name: "Edit correction" })).toBeVisible()
	await expect
		.poll(() => session.commands.at(-1)?.args?.activity?.details)
		.toContain("My corrected movie")
	await session.page.getByRole("link", { name: "Settings" }).click()
	await session.page.getByLabel("Interface language").selectOption("es")
	const search = session.page.getByRole("searchbox", { name: "Buscar en tus correcciones" })
	await search.fill("inexistente")
	await expect(
		session.page.getByText("No se encontraron correcciones para esa búsqueda."),
	).toBeVisible()
	await search.fill("corrected movie")
	await expect(session.page.getByText("My corrected movie", { exact: true })).toBeVisible()
})

test("keeps tagged music, pause privacy, Unicode and episode frame choices", async ({
	session,
}) => {
	const { page } = session
	await session.playFixture("audio-tagged-no-art")
	const activity = () => JSON.stringify(session.commands.at(-1)?.args?.activity ?? {})
	await expect.poll(activity).toContain("Probablemente")
	await expect.poll(activity).toContain("Christian Nodal")
	await page.evaluate(() => window.api.config.set("hideActivityWhenPaused", true))
	await session.playFixture("paused")
	await expect.poll(() => session.commands.at(-1)?.args?.activity).toBeUndefined()
	await session.playFixture("video-anime")
	await expect.poll(activity).toContain("Some Anime")
	session.playFile("file:///C:/Series/%E6%97%A5%E6%9C%AC%E8%AA%9E.S01E03.mkv")
	await expect.poll(activity).toContain("日本語")
	await session.playFixture("video-tv-show")
	await expect.poll(activity).toContain("Some Show")
	const key = await page.evaluate(async () => {
		const status = await window.api.vlc.getStatus(true)
		return [status?.media.sourceUri, 1, 3].join("|")
	})
	await page.evaluate(() => window.api.config.set("showEpisodeThumbnails", true))
	expect(await page.evaluate(() => window.api.media.previewFrames())).toBeNull()
	expect(await page.evaluate((id) => window.api.media.selectFrame(id, 0.4), key)).toBe(false)
	await page.evaluate(() => window.api.config.set("allowLocalArtworkUploads", true))
	expect(await page.evaluate((id) => window.api.media.selectFrame(id, 0.4), key)).toBe(true)
	expect(await page.evaluate(() => window.api.config.get("episodeFrameChoices"))).toEqual({
		[key]: 0.4,
	})
	expect(await page.evaluate((id) => window.api.media.resetFrame(id), key)).toBe(true)
	await page.evaluate(() => window.api.config.set("allowLocalArtworkUploads", false))
	expect(await page.evaluate(() => window.api.config.get("episodeFrameChoices"))).toEqual({})
})

test("moves the playback clock without animating the page", async ({ session }) => {
	const { page } = session
	const bar = page.locator(".bg-brand.origin-left")
	const clock = page.locator("span", { hasText: /^\d+:\d\d(:\d\d)?$/ }).first()
	await expect(bar).toBeVisible()
	const before = await clock.textContent()
	const width = (await bar.boundingBox())?.width ?? 0
	await expect.poll(() => clock.textContent()).not.toBe(before)
	await page.waitForTimeout(2500)
	expect((await bar.boundingBox())?.width ?? 0).toBeGreaterThan(width)
	expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

test("applies tray choices and survives one that cannot be saved", async ({ session }) => {
	const { page } = session
	const activity = () => session.commands.at(-1)?.args?.activity
	const enabled = () => page.evaluate(() => window.api.config.get("rpcEnabled"))
	await expect.poll(activity).toBeTruthy()

	await session.lockConfig(true)
	session.clickTray("rpc")
	await expect.poll(() => session.log()).toContain("Could not handle menu")
	expect(session.exitCode()).toBeNull()
	expect(await enabled()).toBe(true)
	await session.lockConfig(false)

	session.clickTray("rpc")
	await expect.poll(enabled).toBe(false)
	await expect.poll(activity).toBeUndefined()
	session.clickTray("rpc")
	await expect.poll(activity).toBeTruthy()

	session.clickTray("disable15")
	await expect.poll(activity).toBeUndefined()
	const until = Number(await page.evaluate(() => window.api.config.get("rpcDisabledUntil")))
	expect(until - Date.now()).toBeGreaterThan(14 * 60_000)
	expect(until - Date.now()).toBeLessThanOrEqual(15 * 60_000)

	const blocked = await page.evaluate(
		() =>
			!document.body.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
			),
	)
	expect(blocked).toBe(true)
})

test("proxies artwork bytes and preserves local-only settings", async ({ session }) => {
	const { page } = session
	const image = await page.evaluate((url) => window.api.image.getAsDataUrl(url), session.coverUrl)
	expect(image).toEqual("data:image/png;base64,iVBORw0KGgoA/w==")
	expect(await page.evaluate(() => window.api.app.setStartWithSystem(true))).toBe(false)
	expect(await page.evaluate(() => window.api.update.getCurrent())).toEqual({ kind: "none" })
	expect(await page.evaluate(() => window.api.update.getStatus())).toMatchObject({
		isPortable: true,
	})
	await page.evaluate(async () => {
		await window.api.config.set("preferSpanishEpisodeTitles", true)
		await window.api.config.set("customButtonLabel", "Leer")
		await window.api.config.set("customButtonUrl", "https://example.org/serie")
		await window.api.config.set("customButtonEnabled", true)
	})
	await session.seedAnime()
	session.playFile("file:///C:/Series/Anime.Demo.S01E03.mkv")
	await session.restart()
	await expect
		.poll(() => JSON.stringify(session.commands.at(-1)?.args?.activity ?? {}))
		.toContain("https://example.org/serie")
	expect(
		await session.page.evaluate(() => window.api.config.get("preferSpanishEpisodeTitles")),
	).toBe(true)
})
