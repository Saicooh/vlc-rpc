import { type Handler, handlers } from "@engine/host"
import type { IpcChannel, IpcRequest, IpcResponse } from "@shared/ipc"

/**
 * The channel, its request args and its response all come from the
 * `IpcInvokeChannelMap` contract, so a handler that drifts from it fails to
 * compile rather than at runtime.
 */
export function registerHandler<C extends IpcChannel>(
	channel: C,
	handler: (...args: IpcRequest<C>) => Promise<IpcResponse<C>> | IpcResponse<C>,
): void {
	if (handlers.has(channel)) throw new Error(`Duplicate handler for ${channel}`)
	handlers.set(channel, handler as Handler)
}
