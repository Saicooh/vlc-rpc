/**
 * The update feed, the release assets and any error raised against them carry
 * urls, and an error object carries whatever fields the library hung on it.
 * Everything this feature logs goes through here first.
 */

export interface LoggableError {
	name: string
	code?: string
}

export function describeError(error: unknown): LoggableError {
	if (!(error instanceof Error)) {
		return { name: "unknown" }
	}

	const code = "code" in error && typeof error.code === "string" ? error.code : undefined

	return code === undefined ? { name: error.name } : { name: error.name, code }
}
