import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	type LoopbackCapturePage,
	startLoopbackCapturePage,
} from "../src/secret-capture/loopback.js";
import { http } from "./secret-capture-support.js";

const OPEN = `cap_${"A".repeat(22)}`;
const SHUT = `cap_${"B".repeat(22)}`;
const submission = { token: "token", sealed: { iv: "iv" } };

let page: LoopbackCapturePage;
let submitted: string[] = [];

beforeAll(async () => {
	page = await startLoopbackCapturePage({
		page: (ticketId, nonce) =>
			ticketId === OPEN ? `<script nonce="${nonce}"></script>` : undefined,
		async submit(ticketId, token, sealed) {
			submitted.push(JSON.stringify({ ticketId, token, sealed }));
			if (token === "broken") throw new Error("synthetic-detail");
			return { status: 200, body: { stored: true } };
		},
	});
});
beforeEach(() => {
	submitted = [];
});
afterAll(() => page.close());

const post = (body: string, headers: Record<string, string> = {}) =>
	http(`${page.origin}/capture/${OPEN}`, {
		method: "POST",
		headers: {
			origin: page.origin,
			"content-type": "application/json",
			...headers,
		},
		body,
	});

describe("the loopback capture page's requests", () => {
	it("serves an open capture and says when one is closed", async () => {
		const open = await http(`${page.origin}/capture/${OPEN}`);
		expect(open.status).toBe(200);
		const nonce = /nonce="([^"]+)"/u.exec(open.body)?.[1];
		expect(open.headers["content-security-policy"]).toContain(
			`script-src 'nonce-${nonce}'`,
		);
		const shut = await http(`${page.origin}/capture/${SHUT}`);
		expect(shut.status).toBe(410);
		expect(shut.body).toContain("This capture is closed");
	});

	it("passes on exactly what the form sent", async () => {
		expect(await post(JSON.stringify(submission))).toMatchObject({
			status: 200,
			body: JSON.stringify({ stored: true }),
		});
		expect(submitted).toEqual([
			JSON.stringify({ ticketId: OPEN, ...submission }),
		]);
	});

	it.each([
		["text that is not JSON", "{"],
		["a list", "[]"],
		["no token", JSON.stringify({ sealed: {} })],
		["no sealed value", JSON.stringify({ token: "token" })],
		[
			"more than 64 KiB",
			JSON.stringify({ ...submission, padding: "x".repeat(8_000_000) }),
		],
	])("refuses a submission with %s", async (_case, body) => {
		expect((await post(body)).status).toBe(400);
		expect(submitted).toEqual([]);
	});

	it("refuses other paths, queries, methods and content types", async () => {
		const at = `${page.origin}/capture/${OPEN}`;
		expect((await http(`${page.origin}/`)).status).toBe(404);
		expect((await http(`${at}?token=1`)).status).toBe(404);
		expect((await http(at, { method: "DELETE" })).status).toBe(405);
		expect(
			(await post(JSON.stringify(submission), { "content-type": "text/plain" }))
				.status,
		).toBe(403);
		expect(submitted).toEqual([]);
	});

	it("answers a failed submission without its reason", async () => {
		const failed = await post(
			JSON.stringify({ ...submission, token: "broken" }),
		);
		expect(failed).toMatchObject({ status: 500, body: "error" });
	});
});
