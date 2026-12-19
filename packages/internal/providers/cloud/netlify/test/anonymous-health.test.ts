import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { observeNetlifyAnonymousSite } from "../src/anonymous-health.js";

const PASSWORD_GATE_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-netlify-drop-password-gate.pact.json",
		import.meta.url,
	),
);
const PASSWORD_GATE_PACT = parsePactDocument(
	JSON.parse(readFileSync(PASSWORD_GATE_PACT_PATH, "utf8")),
	PASSWORD_GATE_PACT_PATH,
);

const UNPROTECTED_DEPLOYMENT: PactLifecycle = {
	initial: "unprotected",
	created: "unprotected",
	creates: [],
	answers: {
		unprotected: {
			"GET /": "an unprotected deployment serves its page to any visitor",
		},
	},
	transitions: {},
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function pactWorld(lifecycle?: PactLifecycle): PactWorld {
	const world = pactBackedTransport(
		PASSWORD_GATE_PACT,
		lifecycle ? { lifecycle } : {},
	);
	worlds.push(world);
	return world;
}

function recording(world: PactWorld) {
	const calls: TransportRequest[] = [];
	const transport: HttpTransport = async (request) => {
		calls.push(request);
		return world.transport(request);
	};
	return { calls, transport };
}

const stationUrl = "https://owned.netlify.app/";
const claimUrl =
	"https://app.netlify.com/drop/owned#drop_token=claim-0001&password=password-0001";
describe("anonymous deployment data-plane health", () => {
	it("uses the observed password form and keeps its cookie on the exact deployment origin", async () => {
		const { transport, calls } = recording(pactWorld());
		const result = await observeNetlifyAnonymousSite({
			stationUrl,
			claimUrl,
			expectedMarker: "expected artifact marker",
			transport,
		});
		expect(result).toEqual({
			httpStatus: 200,
			markerObserved: true,
			passwordGateObserved: true,
		});
		expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "GET"]);
		expect(calls[1]?.body).toBe("form-name=form+1&password=password-0001");
		expect(calls[2]?.headers.cookie).toBe("nf-session=session-0001");
		expect(
			calls.every((c) => new URL(c.url).origin === new URL(stationUrl).origin),
		).toBe(true);
		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain("password-0001");
		expect(serialized).not.toContain("session-0001");
		expect(serialized).not.toContain("claim-0001");
	});
	it("does not send a password or cookie to a redirect target", async () => {
		const calls: TransportRequest[] = [];
		const transport: HttpTransport = async (request) => {
			calls.push(request);
			return calls.length === 1
				? { status: 401, headers: {}, body: '<input name="password">' }
				: {
						status: 302,
						headers: {
							location: "https://foreign.netlify.app/",
							"set-cookie": "nf-session=value",
						},
						body: "",
					};
		};
		await expect(
			observeNetlifyAnonymousSite({
				stationUrl,
				claimUrl,
				expectedMarker: "marker",
				transport,
			}),
		).rejects.toThrow(/redirect/);
		expect(calls).toHaveLength(2);
	});
	it("refuses foreign origins before sending any claim authority", async () => {
		let sent = false;
		await expect(
			observeNetlifyAnonymousSite({
				stationUrl: "https://netlify.app.evil.example/",
				claimUrl,
				expectedMarker: "marker",
				transport: async () => {
					sent = true;
					throw new Error("sent");
				},
			}),
		).rejects.toThrow(/origin/);
		expect(sent).toBe(false);
	});
	it("does not treat a successful login as artifact health when the marker is absent", async () => {
		expect(
			await observeNetlifyAnonymousSite({
				stationUrl,
				claimUrl,
				expectedMarker: "marker-absent-from-the-page",
				transport: pactWorld().transport,
			}),
		).toEqual({
			httpStatus: 200,
			markerObserved: false,
			passwordGateObserved: true,
		});
	});
	it("does not treat an unrelated HTTP 200 as artifact health", async () => {
		const world = pactWorld(UNPROTECTED_DEPLOYMENT);
		expect(
			await observeNetlifyAnonymousSite({
				stationUrl,
				claimUrl,
				expectedMarker: "marker-absent-from-the-page",
				transport: world.transport,
			}),
		).toEqual({
			httpStatus: 200,
			markerObserved: false,
			passwordGateObserved: false,
		});
		expect(world.calls.map((call) => call.method)).toEqual(["GET"]);
	});
	it("reports a login the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(PASSWORD_GATE_PACT);
		await observeNetlifyAnonymousSite({
			stationUrl,
			claimUrl:
				"https://app.netlify.com/drop/owned#drop_token=claim-0001&password=wrong-password",
			expectedMarker: "expected artifact marker",
			transport: world.transport,
		});
		expect(world.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "body-mismatch", method: "POST" }),
		]);
	});
});
