// The host supplies these functions in a private context on one Rust thread.
// Only channels registered by registerHandler are reachable from the renderer.
declare function nativeSync(op: string, args: string): string
declare function nativeStart(id: number, op: string, args: string, images?: object[]): void
declare function nativeCancel(id: number): void
declare function nativeReply(id: number, ok: boolean, body: string): void
export function sync<T>(op: string, ...args: unknown[]): T {
	const [error, value] = JSON.parse(nativeSync(op, JSON.stringify(args)))
	if (error) throw Object.assign(new Error(error), { code: error })
	return value
}

export const host = sync<{
	version: string
	dev: boolean
	installed: boolean
	tmp: string
	argv: string[]
	env: Record<string, string>
	fpcalc: boolean
}>("environment")

let next = 0
const waiting = new Map<number, (error: string | null, value: unknown) => void>()
export function request<T>(
	op: string,
	args: unknown[],
	signal?: AbortSignal,
	images?: object[],
): Promise<T> {
	return new Promise((resolve, reject) => {
		const id = ++next
		const abort = () => {
			waiting.delete(id)
			nativeCancel(id)
			reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
		}
		if (signal?.aborted) return abort()
		signal?.addEventListener("abort", abort)
		waiting.set(id, (error, value) => {
			signal?.removeEventListener("abort", abort)
			if (error)
				reject(
					Object.assign(new Error(error), {
						code: error,
						name: error === "TimeoutError" ? error : "Error",
					}),
				)
			else resolve(value as T)
		})
		nativeStart(id, op, JSON.stringify(args), images)
	})
}

export type Handler = (...args: unknown[]) => unknown
export const handlers = new Map<string, Handler>()
export const events = new Map<string, (data: unknown) => void>()
Object.assign(globalThis, {
	complete(id: number, error: string | null, value: unknown) {
		const done = waiting.get(id)
		waiting.delete(id)
		done?.(error, value)
	},
	async dispatch(id: number, channel: string, body: string) {
		try {
			const handler = handlers.get(channel)
			if (!handler) throw new Error("Unknown channel")
			const result = await handler(...JSON.parse(body))
			nativeReply(id, true, JSON.stringify(result ?? null))
		} catch (error) {
			nativeReply(id, false, String(error))
		}
	},
	// An event has no caller to reject. One that cannot save its change is
	// logged here, because an escaped exception ends the engine and the app.
	notify(channel: string, data: string) {
		try {
			events.get(channel)?.(JSON.parse(data))
		} catch (error) {
			sync("log", "error", `Could not handle ${channel}: ${error}`)
		}
	},
})
