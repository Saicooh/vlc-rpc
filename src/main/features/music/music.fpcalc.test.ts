import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("@main/core/logger", () => ({
	logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

vi.mock("@engine/desktop", () => ({ hasFpcalc: true }))

import { Fpcalc, parseFpcalc } from "./music.fpcalc"

function fixture(name: string): string {
	return readFileSync(join(__dirname, "__fixtures__", `${name}.json`), "utf-8")
}

describe("parseFpcalc", () => {
	it("reads the fingerprint and the duration out of a real fpcalc capture", () => {
		const outcome = parseFpcalc(fixture("fpcalc-output"))

		expect(outcome.kind).toBe("fingerprinted")
		if (outcome.kind !== "fingerprinted") return
		expect(outcome.duration).toBe(232.97)
		expect(outcome.fingerprint.startsWith("AQADtMqSJMlKKci4Qz3aww8znDmUb8ebwj1y1E6E")).toBe(true)
	})

	it("fails on output that is not json rather than throwing at the caller", () => {
		expect(parseFpcalc("ERROR: could not decode audio").kind).toBe("failed")
	})

	it("fails on a json object with an empty fingerprint or no duration", () => {
		expect(parseFpcalc('{"duration":232.97,"fingerprint":""}').kind).toBe("failed")
		expect(parseFpcalc('{"fingerprint":"AQAD"}').kind).toBe("failed")
		expect(parseFpcalc('{"duration":0,"fingerprint":"AQAD"}').kind).toBe("failed")
	})
})

describe("Fpcalc", () => {
	it("reports itself unavailable in a build made without the binary", async () => {
		const fpcalc = new Fpcalc(false)

		expect(fpcalc.available).toBe(false)
		expect(await fpcalc.fingerprint(join(__dirname, "music.fpcalc.test.ts"))).toEqual({
			kind: "absent",
		})
	})
})
