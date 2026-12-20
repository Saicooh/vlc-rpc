import type { SetActivity } from "@xhayper/discord-rpc"
import { events, request } from "./host"

export const StatusDisplayType = { DETAILS: 2 }
type Listener = (value?: unknown) => void
export class Client {
	private listeners = new Map<string, Listener>()
	isConnected = false
	constructor(private readonly options: { clientId: string }) {}
	on(event: string, handler: Listener) {
		this.listeners.set(event, handler)
	}
	async login() {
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
	async destroy() {
		this.isConnected = false
		events.delete("disconnected")
		await request("disconnect", [])
	}
	user = {
		clearActivity: () => request("activity", [null]),
		setActivity: (value: SetActivity) =>
			request<{ name?: unknown; assets?: { large_image?: unknown } } | null>("activity", [
				{
					type: value.type,
					name: value.name,
					created_at: Date.now(),
					instance: !!value.instance,
					status_display_type: value.statusDisplayType,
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
