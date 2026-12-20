import { execFile } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { Session } from "../tests/e2e/fixtures.ts"

process.env.VLC_RPC_E2E_BINARY ??= "src-tauri/target/measurement/vlc-rpc.exe"
const measureCpu = process.argv.includes("--cpu")
const run = promisify(execFile)
async function powershell(script) {
	const { stdout } = await run("powershell.exe", ["-NoProfile", "-Command", script], {
		windowsHide: true,
	})
	return JSON.parse(stdout)
}

// Process CPU time is too coarsely quantized for a mostly sleeping app.
// Keep the mock servers responsive while Windows counts the native process's cycles.
async function cpuSample(pid, polls) {
	const { start, end, cycles } = await powershell(`
		$ErrorActionPreference = 'Stop'
		Add-Type -Name ProcessCycles -Namespace Bench -MemberDefinition '
			[DllImport("kernel32.dll")]
			public static extern bool QueryProcessCycleTime(IntPtr process, out ulong cycles);'
		$process = Get-Process -Id ${pid}
		function Read-Cycles {
			[uint64]$value = 0
			if (![Bench.ProcessCycles]::QueryProcessCycleTime($process.Handle, [ref]$value)) {
				throw 'Cannot read CPU cycles'
			}
			$value
		}
		$start = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
		$before = Read-Cycles
		Start-Sleep -Seconds 30
		$cycles = (Read-Cycles) - $before
		$end = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
		@{start=$start;end=$end;cycles=$cycles} | ConvertTo-Json -Compress
	`)
	const sample = polls.filter(({ time }) => time >= start && time < end)
	if (!sample.length) throw new Error("No VLC polls during the CPU sample")
	return {
		sampleMs: end - start,
		polls: sample.length,
		connections: new Set(sample.map(({ port }) => port)).size,
		cycles,
		cyclesPerPoll: Math.round(cycles / sample.length),
	}
}

for (let trial = 1; trial <= 3; trial++) {
	const session = new Session()
	try {
		await session.start(false, true)
		const polls = measureCpu ? session.simulateMovie(process.argv.includes("--close")) : undefined
		await delay(10000)
		if (!session.pid || !session.commands.some((message) => message.args?.activity?.details))
			throw new Error("No playback activity")
		const cpu = polls && (await cpuSample(session.pid, polls))
		const processes = await powershell(
			"Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess,CreatingProcessID,WorkingSetPrivate,PrivateBytes | ConvertTo-Json -Compress",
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
			...cpu,
		})
	} finally {
		await session.stop()
	}
}
