import { describe, expect, it } from "vitest"
import { describeError } from "./updates.log"

describe("describeError", () => {
	it("keeps the name and drops everything else", () => {
		const error = new Error(
			"connect ETIMEDOUT https://api.github.com/repos/owner/repo/releases/latest",
		)

		expect(describeError(error)).toEqual({ name: "Error" })
	})

	it("keeps the code the host tags its errors with", () => {
		const error = Object.assign(new Error("boom"), { code: "ERR_UPDATER_INVALID_UPDATE_INFO" })

		expect(describeError(error)).toEqual({
			name: "Error",
			code: "ERR_UPDATER_INVALID_UPDATE_INFO",
		})
	})

	it("survives something that is not an error at all", () => {
		expect(describeError("nope")).toEqual({ name: "unknown" })
		expect(describeError(undefined)).toEqual({ name: "unknown" })
	})

	it("never carries a field holding a url", () => {
		const error = Object.assign(new TypeError("bad"), {
			url: "https://github.com/owner/repo/releases/download/v5.0.0/app-setup.exe",
			description: "<html>404</html>",
		})

		expect(JSON.stringify(describeError(error))).not.toContain("github.com")
		expect(describeError(error).name).toBe("TypeError")
	})
})
