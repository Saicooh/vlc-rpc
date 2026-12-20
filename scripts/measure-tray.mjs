import { execFileSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { Session } from "../tests/e2e/fixtures.ts"

process.env.VLC_RPC_DESKTOP = "tauri"
process.env.VLC_RPC_E2E_BINARY = "src-tauri/target/measurement/vlc-rpc.exe"

for (let trial = 1; trial <= 3; trial++) {
	const session = new Session()
	try {
		await session.start(false, true)
		await delay(10000)
		if (!session.pid || !session.commands.some((message) => message.args?.activity?.details))
			throw new Error("No playback activity")
		const processes = JSON.parse(
			execFileSync(
				"powershell.exe",
				[
					"-NoProfile",
					"-Command",
					"Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess,CreatingProcessID,WorkingSetPrivate,PrivateBytes | ConvertTo-Json -Compress",
				],
				{ encoding: "utf8" },
			),
		)
		const ids = new Set([session.pid])
		for (const pid of ids)
			for (const p of processes) if (p.CreatingProcessID === pid) ids.add(p.IDProcess)
		const tree = processes.filter((p) => ids.has(p.IDProcess))
		if (session.exitCode() !== null || !tree.length) throw new Error("The application exited")
		const mib = (key) =>
			Number((tree.reduce((sum, p) => sum + Number(p[key]), 0) / 1048576).toFixed(2))
		console.log({
			trial,
			firstActivityMs: session.firstActivityMs,
			processes: tree.length,
			privateWorkingSetMiB: mib("WorkingSetPrivate"),
			privateBytesMiB: mib("PrivateBytes"),
		})
	} finally {
		await session.stop()
	}
}
