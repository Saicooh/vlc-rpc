import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
	root: "src/renderer",
	plugins: [
		react(),
		tailwindcss(),
		{
			name: "tauri-bridge",
			transformIndexHtml: {
				order: "pre",
				handler(html) {
					return html
						.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "")
						.replace(
							'<script type="module"',
							'<script type="module" src="/src/tauri.ts"></script>\n  <script type="module"',
						)
				},
			},
		},
	],
	build: { outDir: resolve("out/tauri"), emptyOutDir: true, target: "es2022" },
	resolve: {
		alias: {
			"@renderer": resolve("src/renderer/src"),
			"@shared": resolve("src/shared"),
			"@resources": resolve("resources"),
			"electron-winston/renderer": resolve("src/renderer/src/tauri-logger.ts"),
		},
	},
})
