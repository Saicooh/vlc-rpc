import { sync } from "./host"

// Keep the original filenames, unrecognised fields and JSON schema. Rust
// commits each change by replacing a temporary file in the same directory.
export class Conf<T extends object> {
	readonly fileName: string
	private data: T
	constructor({ name, defaults }: { name: string; defaults: T }) {
		this.fileName = name
		this.data = { ...defaults, ...sync<Partial<T>>("load", name) }
	}
	get store(): T {
		return this.data
	}
	get<K extends keyof T>(key: K): T[K] {
		return this.data[key]
	}
	set<K extends keyof T>(key: K, value: T[K]): void {
		this.save({ ...this.data, [key]: value })
	}
	delete(key: keyof T): void {
		this.save({ ...this.data, [key]: undefined })
	}
	/** A write that fails throws, and the value in memory stays what is on disk. */
	private save(updated: T): void {
		sync("save", this.fileName, updated)
		this.data = updated
	}
}
