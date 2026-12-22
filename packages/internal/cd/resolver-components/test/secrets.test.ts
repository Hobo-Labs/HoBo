import { describe, expect, it } from "vitest";
import { createSecretScanner, REDACTED } from "../src/secrets.js";

const SECRET = "s3cr3t-T0ken-value-42";

describe("secret scanner", () => {
	const scanner = createSecretScanner([`Bearer ${SECRET}`]);

	it.each([
		["raw", `prefix ${SECRET} suffix`],
		["the full header value", `Bearer ${SECRET}`],
		["base64", Buffer.from(SECRET).toString("base64")],
		[
			"base64 inside a larger blob",
			Buffer.from(`xx${SECRET}yy`).toString("base64"),
		],
		["base64url", Buffer.from(`a${SECRET}`).toString("base64url")],
		["hex", Buffer.from(SECRET).toString("hex")],
		["upper hex", Buffer.from(SECRET).toString("hex").toUpperCase()],
		["percent-encoded", encodeURIComponent(`${SECRET}/`)],
		["reversed", [...SECRET].reverse().join("")],
	])("finds the credential encoded as %s", (_label, text) => {
		expect(scanner.find(text)).toBe(true);
	});

	it("does not flag unrelated text", () => {
		expect(scanner.find("the deploy converged in 12 ms")).toBe(false);
		expect(scanner.find("Authorization: Bearer <redacted>")).toBe(false);
	});

	it("redacts every occurrence", () => {
		const redacted = scanner.redact(
			`{"auth":"Bearer ${SECRET}","again":"${SECRET}"}`,
		);
		expect(redacted).toBe(`{"auth":"${REDACTED}","again":"${REDACTED}"}`);
	});

	it("redacts a full header before the token inside it, wherever it starts", () => {
		const header = `Bearer ${SECRET}`;
		expect(createSecretScanner([SECRET, header]).redact(header)).toBe(REDACTED);
	});

	it("finds a value that JSON escapes", () => {
		const quoted = `${SECRET}"\\`;
		const text = JSON.stringify({ auth: quoted });
		expect(createSecretScanner([quoted]).find(text)).toBe(true);
	});

	it("scans from four characters up, encoded too, and never for a scheme word", () => {
		const shortest = createSecretScanner(["q7Zx"]);
		expect(shortest.empty).toBe(false);
		expect(shortest.find("id=q7Zx")).toBe(true);
		expect(shortest.find(Buffer.from("q7Zx").toString("base64"))).toBe(true);
		for (const ignored of ["q7Z", "Bearer", ""])
			expect(createSecretScanner([ignored]).empty, ignored).toBe(true);
	});

	it("an empty scanner finds nothing", () => {
		expect(createSecretScanner([]).find(SECRET)).toBe(false);
	});
});
