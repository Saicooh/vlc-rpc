import type { DiscordPresenceData } from "@shared/presence/presence.types"
import { events, request } from "./host"

/** Shows the details line, rather than the application's name, beside the user. */
const STATUS_DISPLAY_DETAILS = 2

export interface Activity {
	type: NonNullable<DiscordPresenceData["activity_type"]>
	instance: boolean
	largeImageKey: string
	largeImageText?: string
	smallImageKey?: string
	smallImageText?: string
	name?: string
	details?: string
	state?: string
	/** Milliseconds, as Discord's client reads them. */
	startTimestamp?: number
	endTimestamp?: number
	partyId?: string
	partySize?: number
	partyMax?: number
	buttons?: Array<{ label: string; url: string }>
}

type Listener = (value?: unknown) => void

export class Client {
	private listeners = new Map<string, Listener>()
	isConnected = false
	constructor(private readonly options: { clientId: string }) {}
	on(event: "ready" | "disconnected", handler: Listener): void {
		this.listeners.set(event, handler)
	}
	async login(): Promise<void> {
		let disconnected = false
		events.set("disconnected", () => {
			disconnected = true
			this.isConnected = false
			this.listeners.get("disconnected")?.()
		})
		await request("connect", [this.options.clientId])
		if (disconnected) throw new Error("Discord disconnected during login")
		this.isConnected = true
		this.listeners.get("ready")?.()
	}
	async destroy(): Promise<void> {
		this.isConnected = false
		events.delete("disconnected")
		await request("disconnect", [])
	}
	user = {
		clearActivity: () => request<unknown>("activity", [null]),
		/** Discord answers with the activity as it registered it. */
		setActivity: (value: Activity) =>
			request<{ name?: unknown; assets?: { large_image?: unknown } } | null>("activity", [
				{
					type: value.type,
					name: value.name,
					created_at: Date.now(),
					instance: value.instance,
					status_display_type: STATUS_DISPLAY_DETAILS,
					details: value.details || undefined,
					state: value.state || undefined,
					timestamps:
						value.startTimestamp || value.endTimestamp
							? { start: value.startTimestamp, end: value.endTimestamp }
							: undefined,
					assets: {
						large_image: value.largeImageKey,
						small_image: value.smallImageKey,
						large_text: value.largeImageText,
						small_text: value.smallImageText,
					},
					party:
						value.partyId || value.partySize
							? {
									id: value.partyId,
									size: value.partySize ? [value.partySize, value.partyMax] : undefined,
								}
							: undefined,
					buttons: value.buttons,
				},
			]),
	}
}
