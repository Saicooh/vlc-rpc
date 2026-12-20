import { resolve } from "node:path"
import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		environment: "node",
		include: ["src/**/*.test.ts"],
	},
	resolve: {
		alias: {
			"@engine": resolve("src/engine"),
			"@main": resolve("src/main"),
			"@renderer": resolve("src/renderer/src"),
			"@shared": resolve("src/shared"),
		},
	},
})
