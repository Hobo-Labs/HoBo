import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import {
	HOBO_ADAPTER_HONO_FRAMEWORK,
	HOBO_ADAPTER_HONO_PACKAGE,
	isHonoFetchApp,
} from "../src/index.js";

describe("@hobo/bindles-hono", () => {
	it("exposes package identity for boundary evidence", () => {
		expect(HOBO_ADAPTER_HONO_PACKAGE).toBe("@hobo/bindles-hono");
		expect(HOBO_ADAPTER_HONO_FRAMEWORK).toBe("hono");
	});

	it("isHonoFetchApp detects fetch surface", () => {
		const app = new Hono();
		expect(isHonoFetchApp(app)).toBe(true);
		expect(isHonoFetchApp({})).toBe(false);
		expect(isHonoFetchApp(null)).toBe(false);
	});
});
