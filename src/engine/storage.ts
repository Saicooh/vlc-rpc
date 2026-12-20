import { sync } from "./host"

// Keep the original filenames, unrecognised fields and JSON schema. Rust
// commits each change by replacing a temporary file in the same directory.
export class Conf {
	readonly fileName: string
	private data: Record<string, unknown>
	constructor({ name, defaults }: { name: string; defaults: Record<string, unknown> }) {
		this.fileName = name
		this.data = { ...defaults, ...sync<Record<string, unknown>>("load", name) }
	}
	get store() {
		return this.data
	}
	get(key: string) {
		return this.data[key]
	}
	set(key: string, value: unknown) {
		const updated = { ...this.data, [key]: value }
		sync("save", this.fileName, updated)
		this.data = updated
	}
	delete(key: string) {
		this.set(key, undefined)
	}
}
