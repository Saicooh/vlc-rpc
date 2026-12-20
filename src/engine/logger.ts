import { sync } from "./host"

function write(level: string) {
	return (message: string, ...args: unknown[]) => sync("log", level, String(message), args)
}

export const logger = { info: write("info"), warn: write("warn"), error: write("error") }
