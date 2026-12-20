declare module "path-browserify-win32" {
	const paths: typeof import("node:path")
	export default paths
}

// QuickJS implements the typed array Base64 methods ahead of our TypeScript lib.
interface Uint8Array {
	toBase64(): string
}
