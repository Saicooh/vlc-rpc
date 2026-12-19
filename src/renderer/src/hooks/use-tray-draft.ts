import { logger } from "@renderer/lib/utils"
import { useLayoutEffect } from "react"

let drafts = 0

function setDraft(dirty: boolean): void {
	void window.api.app.setDraft(dirty).catch((error) => {
		logger.error(`Could not update the window's draft state: ${error}`)
	})
}

/** Keep an unsaved draft in this window when it goes to the tray. */
export function useTrayDraft(dirty: boolean): void {
	useLayoutEffect(() => {
		if (!dirty) return
		drafts++
		if (drafts === 1) setDraft(true)
		return () => {
			drafts--
			if (drafts === 0) setDraft(false)
		}
	}, [dirty])
}
