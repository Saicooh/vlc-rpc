import { sync } from "@engine/host"

function write(level: "info" | "warn" | "error") {
	return (message: string, ...args: unknown[]): void => {
		sync("log", level, String(message), args)
	}
}

export const logger = { info: write("info"), warn: write("warn"), error: write("error") }
