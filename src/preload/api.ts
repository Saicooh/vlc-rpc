import type { IpcChannel, IpcEvent, IpcEventPayload, IpcRequest, IpcResponse } from "@shared/ipc"
import type { UpdateAvailability } from "@shared/updates/update.types"
export interface Bridge {
	typedInvoke<C extends IpcChannel>(channel: C): (...args: IpcRequest<C>) => Promise<IpcResponse<C>>
	onEvent<E extends IpcEvent>(event: E, callback: (payload: IpcEventPayload<E>) => void): () => void
}
export function createApi({ typedInvoke, onEvent }: Bridge) {
	return {
		privacy: {
			describe: typedInvoke("privacy:describe"),
			excludeCurrent: typedInvoke("privacy:exclude-current"),
			remove: typedInvoke("privacy:remove"),
		},
		config: {
			get: typedInvoke("config:get") as <T = import("@shared/config/app-config").AppConfig>(
				key?: string,
			) => Promise<T>,
			set: typedInvoke("config:set"),
		},
		metadata: {
			clearCache: typedInvoke("metadata:clear-cache"),
		},
		vlc: {
			getConfig: typedInvoke("vlc:config:get"),
			setupConfig: typedInvoke("vlc:config:set"),
			getStatus: typedInvoke("vlc:status:get"),
			checkStatus: typedInvoke("vlc:status:check"),
		},
		discord: {
			connect: typedInvoke("discord:connect"),
			disconnect: typedInvoke("discord:disconnect"),
			getStatus: typedInvoke("discord:status"),
			updatePresence: typedInvoke("discord:update"),
			startUpdateLoop: typedInvoke("discord:start-loop"),
			stopUpdateLoop: typedInvoke("discord:stop-loop"),
			reconnect: typedInvoke("discord:reconnect"),
			getLastPresence: typedInvoke("discord:presence:last"),
		},
		media: {
			getMediaInfo: typedInvoke("media:get-info"),
			retryLookup: typedInvoke("media:retry-lookup"),
			previewFrames: typedInvoke("media:preview-frames"),
			selectFrame: typedInvoke("media:select-frame"),
			resetFrame: typedInvoke("media:reset-frame"),
		},
		image: {
			getAsDataUrl: typedInvoke("image:proxy"),
		},
		overrides: {
			list: typedInvoke("overrides:list"),
			save: typedInvoke("overrides:save"),
			remove: typedInvoke("overrides:delete"),
		},
		app: {
			minimize: typedInvoke("window:minimize"),
			maximize: typedInvoke("window:maximize"),
			close: typedInvoke("window:close"),
			isMaximized: typedInvoke("window:is-maximized"),
			isVisible: typedInvoke("window:is-visible"),
			setDraft: typedInvoke("window:set-draft"),
			getPlatform: typedInvoke("system:platform"),
			setStartWithSystem: typedInvoke("app:set-start-with-system"),
			onMaximizedChange: (callback: (isMaximized: boolean) => void) => {
				return onEvent("window:maximized-change", callback)
			},
			onVisibilityChange: (callback: (isVisible: boolean) => void) => {
				return onEvent("window:visibility-change", callback)
			},
		},
		update: {
			check: typedInvoke("update:check"),
			download: typedInvoke("update:download"),
			getStatus: typedInvoke("update:status"),
			getCurrent: typedInvoke("update:current"),
			getInstallationType: typedInvoke("update:installation-type"),
			openReleasePage: typedInvoke("update:open-release-page"),
			onAvailability: (callback: (availability: UpdateAvailability) => void) => {
				return onEvent("update:availability", callback)
			},
		},
	}
}
