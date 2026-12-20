export function isHttpUrl(value: string | null | undefined): value is string {
	if (!value) return false
	try {
		const { protocol } = new URL(value)
		return protocol === "http:" || protocol === "https:"
	} catch {
		return false
	}
}

export function imageMimeType(fileName: string): string {
	const extension = fileName.split(/[?#]/, 1)[0]?.split(".").pop()?.toLowerCase()
	switch (extension) {
		case "png":
		case "gif":
		case "webp":
		case "bmp":
			return `image/${extension}`
		default:
			return "image/jpeg"
	}
}
