import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpTransport, TransportResponse } from "@hobo/core";
import {
	createManualClock,
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";

import type { JsonValue } from "../src/json.js";
import {
	ACCOUNT_SETTING,
	connectCloudflare,
	type GateDeps,
	type GateInput,
	gateEvidence,
	gateWorkerName,
	openGateYard,
	runCloudflareRestartGate,
} from "./support/cloudflare-restart-gate.js";
import { uploadedWorkerMetadata } from "./support/worker-upload.js";

const RUN = "0a1b2c3d";
const WORKER = gateWorkerName(RUN);
const ACCOUNT = "acct-0123456789";
const TOKEN = "cf-test-token-abcdefghijklmnop";
const SCRIPT = `/client/v4/accounts/${ACCOUNT}/workers/scripts/${WORKER}`;

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function dataDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "hobo-restart-gate-"));
	directories.push(directory);
	return directory;
}

function openStore(directory: string): RuntimeLocalEventStore {
	return createRuntimeLocalEventStore({
		dataDir: directory,
		clock: createManualClock(),
	});
}

function reply(status: number, result: JsonValue): TransportResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			success: status === 200,
			errors: status === 200 ? [] : [{ code: status, message: ACCOUNT }],
			result,
		}),
	};
}

interface FakeWorker {
	source: string;
	version: number;
	tags: JsonValue;
	bindings: JsonValue;
}

function fakeCloudflare(
	options: {
		readonly existing?: string;
		readonly failedDeletes?: number;
		readonly dropUploadReply?: boolean;
		readonly replaceAfter?: "upload" | "refused deletion";
		readonly redeployAfterReads?: number;
		readonly rewritesSource?: boolean;
		readonly unreadable?: "content" | "settings";
		readonly droppedVersionReads?: number;
		readonly staleReadsAfterDelete?: number;
	} = {},
) {
	const calls: string[] = [];
	let versions = 0;
	let versionReads = 0;
	let failedDeletes = options.failedDeletes ?? 0;
	let staleReads = 0;
	let worker: FakeWorker | undefined =
		options.existing === undefined
			? undefined
			: { source: options.existing, version: 0, tags: [], bindings: [] };
	const transport: HttpTransport = async (request) => {
		const { pathname } = new URL(request.url);
		calls.push(`${request.method} ${pathname}`);
		expect(request.headers?.authorization).toBe(`Bearer ${TOKEN}`);
		if (request.method === "PUT" && pathname === SCRIPT) {
			const module = String(request.body)
				.split("\r\n\r\n")
				.at(-1)
				?.split("\r\n--")[0];
			const metadata = uploadedWorkerMetadata(String(request.body));
			versions += 1;
			worker = {
				source: `${module ?? ""}${options.rewritesSource ? "//" : ""}`,
				version: versions,
				tags: metadata.tags ?? [],
				bindings: metadata.bindings ?? [],
			};
			if (options.replaceAfter === "upload") {
				worker = {
					source: "export default {};",
					version: 2,
					tags: [],
					bindings: [],
				};
			}
			if (options.dropUploadReply) throw new TypeError("socket closed");
			return reply(200, { id: WORKER });
		}
		if (
			worker !== undefined &&
			staleReads > 0 &&
			pathname.endsWith("/settings")
		) {
			staleReads -= 1;
			if (staleReads === 0) worker = undefined;
		}
		if (worker === undefined) return reply(404, null);
		if (
			request.method === "GET" &&
			pathname ===
				(options.unreadable === "settings" ? `${SCRIPT}/settings` : SCRIPT) &&
			options.unreadable !== undefined
		)
			return reply(500, null);
		if (request.method === "DELETE" && pathname === SCRIPT) {
			if (failedDeletes > 0) {
				failedDeletes -= 1;
				if (options.replaceAfter === "refused deletion") {
					worker = {
						source: "export default {};",
						version: 2,
						tags: [],
						bindings: [],
					};
				}
				return reply(500, null);
			}
			staleReads = options.staleReadsAfterDelete ?? 0;
			if (staleReads === 0) worker = undefined;
			return reply(200, null);
		}
		if (request.method === "GET" && pathname === SCRIPT)
			return {
				status: 200,
				headers: { "content-type": "application/javascript" },
				body: worker.source,
			};
		if (request.method === "GET" && pathname === `${SCRIPT}/settings`)
			return reply(200, {
				compatibility_date: "2025-01-01",
				bindings: worker.bindings,
				tags: worker.tags,
			});
		if (request.method === "GET" && pathname === `${SCRIPT}/subdomain`)
			return reply(200, { enabled: false });
		if (request.method === "GET" && pathname === `${SCRIPT}/deployments`) {
			versionReads += 1;
			if (versionReads <= (options.droppedVersionReads ?? 0))
				throw new TypeError("socket closed");
			if (versionReads === options.redeployAfterReads) worker.version += 1;
			return reply(200, {
				deployments: [
					{
						versions: [
							{ version_id: `version-${worker.version}`, percentage: 100 },
						],
					},
				],
			});
		}
		return reply(405, null);
	};
	return {
		transport,
		calls,
		uploads: () => calls.filter((call) => call.startsWith("PUT ")).length,
		writes: () => calls.filter((call) => !call.startsWith("GET ")),
		exists: () => worker !== undefined,
	};
}

type FakeCloudflare = ReturnType<typeof fakeCloudflare>;

function gate(
	cloudflare: FakeCloudflare,
	input: Partial<GateInput> = {},
	deps: Partial<GateDeps> = {},
) {
	let time = Date.UTC(2026, 11, 23);
	return runCloudflareRestartGate(
		{
			run: RUN,
			dataDir: dataDir(),
			accountId: ACCOUNT,
			credential: async () => TOKEN,
			...input,
		},
		{
			transport: cloudflare.transport,
			sleep: async (ms) => {
				time += ms;
			},
			now: () => time,
			...deps,
		},
	);
}

function losingProvisioned(
	store: RuntimeLocalEventStore,
): RuntimeLocalEventStore {
	return {
		...store,
		append: async (stream, events, options) => {
			if (events.some(({ type }) => type === "resource.Provisioned"))
				throw new Error("the process died before the journal write");
			return await store.append(stream, events, options);
		},
	};
}

describe("Cloudflare restart gate", () => {
	it("deploys once, keeps identity, revision and policy across a restart, then tears down from the journal", async () => {
		const cloudflare = fakeCloudflare();
		const receipt = await gate(cloudflare);

		expect(receipt.failure).toBeUndefined();
		expect(receipt.outcome).toBe("passed");
		expect(receipt.policy).toMatchObject({
			decision: "allow",
			policyIds: ["restart-gate/disposable-worker-only"],
		});
		expect(receipt.first).toMatchObject({
			worker: WORKER,
			versionId: "version-1",
		});
		expect(receipt.restarted).toEqual(receipt.first);
		expect(receipt.readback).toEqual({
			worker: WORKER,
			artifactDigest: receipt.first?.artifactDigest,
			versionId: "version-1",
		});
		expect(receipt.cleanup).toEqual({
			confirmedAbsent: true,
			removedBy: "yard",
		});
		expect(cloudflare.writes()).toEqual([`PUT ${SCRIPT}`, `DELETE ${SCRIPT}`]);
		expect(cloudflare.exists()).toBe(false);
		const evidence = gateEvidence(receipt, [TOKEN, ACCOUNT]);
		expect(evidence).toContain('"outcome": "passed"');
	});

	it.each([
		{
			missing: "the target account",
			input: { accountId: undefined },
			failure: `${ACCOUNT_SETTING} is not set`,
		},
		{
			missing: "the credential",
			input: { credential: async () => "" },
			failure: "the owner's store session gave no Cloudflare token",
		},
		{
			missing: "the owner's session",
			input: {
				credential: async () => {
					throw new Error(TOKEN);
				},
			},
			failure: "the owner's store session gave no Cloudflare token",
		},
	])(
		"refuses without a request when $missing is missing",
		async ({ input, failure }) => {
			const cloudflare = fakeCloudflare();
			const receipt = await gate(cloudflare, input);
			expect(receipt).toMatchObject({ outcome: "refused", failure });
			expect(cloudflare.calls).toEqual([]);
		},
	);

	it("sends nothing to Cloudflare when policy denies the deployment", async () => {
		const cloudflare = fakeCloudflare();
		const receipt = await gate(cloudflare, {
			policyPack: {
				id: "deny-all",
				version: "1.0.0",
				rules: [
					{
						id: "deny",
						when: () => true,
						decide: () => ({ effect: "deny", reason: "frozen" }),
					},
				],
			},
		});
		expect(receipt.outcome).toBe("refused");
		expect(receipt.policy).toMatchObject({
			decision: "deny",
			policyIds: ["deny"],
		});
		expect(cloudflare.calls).toEqual([]);
	});

	it("neither replaces nor deletes a Worker it did not create", async () => {
		const cloudflare = fakeCloudflare({ existing: "export default {};" });
		const receipt = await gate(cloudflare);
		expect(receipt.outcome).toBe("refused");
		expect(cloudflare.writes()).toEqual([]);
		expect(cloudflare.exists()).toBe(true);
	});

	it("does not deploy again after a crash between the deploy and its journal write", async () => {
		const cloudflare = fakeCloudflare();
		const directory = dataDir();
		const connected = connectCloudflare({
			run: RUN,
			accountId: ACCOUNT,
			token: TOKEN,
			transport: cloudflare.transport,
		});
		const crashed = openStore(directory);
		await expect(
			openGateYard(connected, RUN, losingProvisioned(crashed)).up(),
		).rejects.toThrow("the process died before the journal write");
		crashed.close();
		expect(cloudflare.exists()).toBe(true);

		const reopened = openStore(directory);
		const result = await openGateYard(connected, RUN, reopened).up();
		reopened.close();
		expect(result.status).toBe("needs-human");
		expect(cloudflare.uploads()).toBe(1);
	});

	it("fails and still deletes the Worker after that crash", async () => {
		const cloudflare = fakeCloudflare();
		const receipt = await gate(
			cloudflare,
			{},
			{ openStore: (directory) => losingProvisioned(openStore(directory)) },
		);
		expect(receipt).toMatchObject({
			outcome: "failed",
			failure: "unexpected failure (Error)",
			cleanup: { confirmedAbsent: true, removedBy: "gate" },
		});
		expect(cloudflare.exists()).toBe(false);
	});

	it("fails and deletes the Worker when the upload's reply is lost", async () => {
		const cloudflare = fakeCloudflare({ dropUploadReply: true });
		const receipt = await gate(cloudflare);
		expect(receipt).toMatchObject({
			outcome: "failed",
			cleanup: { confirmedAbsent: true, removedBy: "gate" },
		});
		expect(receipt.first).toBeUndefined();
		expect(cloudflare.uploads()).toBe(1);
		expect(cloudflare.exists()).toBe(false);
	});

	it("keeps another Worker that replaced the upload before its lost reply", async () => {
		const cloudflare = fakeCloudflare({
			dropUploadReply: true,
			replaceAfter: "upload",
		});
		const receipt = await gate(cloudflare);
		expect(cloudflare.writes()).toEqual([`PUT ${SCRIPT}`]);
		expect(cloudflare.exists()).toBe(true);
		expect(receipt).toMatchObject({
			outcome: "failed",
			cleanup: { confirmedAbsent: false },
		});
	});

	it("checks ownership again before retrying a refused deletion", async () => {
		const cloudflare = fakeCloudflare({
			failedDeletes: 1,
			replaceAfter: "refused deletion",
		});
		const receipt = await gate(cloudflare);
		expect(cloudflare.writes()).toEqual([`PUT ${SCRIPT}`, `DELETE ${SCRIPT}`]);
		expect(cloudflare.exists()).toBe(true);
		expect(receipt).toMatchObject({
			outcome: "failed",
			cleanup: { confirmedAbsent: false },
		});
	});

	it("fails when the reopened Yard lost its journal", async () => {
		const cloudflare = fakeCloudflare();
		const receipt = await gate(
			cloudflare,
			{},
			{ openStore: () => openStore(dataDir()) },
		);
		expect(receipt).toMatchObject({
			outcome: "failed",
			failure: "the Yard journal has no policy.Decided fact",
		});
		expect(cloudflare.exists()).toBe(false);
	});

	it.each([
		{
			when: "during the restart",
			redeployAfterReads: 2,
			failure: "the deployment identity or revision changed across the restart",
		},
		{
			when: "before the readback",
			redeployAfterReads: 3,
			failure:
				"Cloudflare serves something other than the journaled deployment",
		},
	])(
		"fails and cleans up when the revision changes $when",
		async ({ redeployAfterReads, failure }) => {
			const cloudflare = fakeCloudflare({ redeployAfterReads });
			const receipt = await gate(cloudflare);
			expect(receipt).toMatchObject({
				outcome: "failed",
				failure,
				cleanup: { confirmedAbsent: true, removedBy: "yard" },
			});
			expect(cloudflare.exists()).toBe(false);
		},
	);

	it("fails with a receipt and cleans up when the journal cannot be reopened", async () => {
		const cloudflare = fakeCloudflare();
		let opened = 0;
		const receipt = await gate(
			cloudflare,
			{},
			{
				openStore: (directory) => {
					opened += 1;
					if (opened > 1) throw new RangeError("the disk is full");
					return openStore(directory);
				},
			},
		);
		expect(receipt).toMatchObject({
			outcome: "failed",
			first: { worker: WORKER },
			failure: "unexpected failure (RangeError)",
			cleanup: { confirmedAbsent: true, removedBy: "gate" },
		});
		expect(cloudflare.exists()).toBe(false);
	});

	it("fails when Cloudflare holds other code than policy allowed", async () => {
		const cloudflare = fakeCloudflare({ rewritesSource: true });
		const receipt = await gate(cloudflare);
		expect(receipt).toMatchObject({
			outcome: "failed",
			failure:
				"Cloudflare holds something other than the artifact policy allowed",
		});
		expect(cloudflare.exists()).toBe(false);
	});

	it("passes through a dropped version read and a deletion that takes a moment to show", async () => {
		const cloudflare = fakeCloudflare({
			droppedVersionReads: 1,
			staleReadsAfterDelete: 3,
		});
		const receipt = await gate(cloudflare);
		expect(receipt.failure).toBeUndefined();
		expect(receipt.outcome).toBe("passed");
		expect(cloudflare.writes()).toEqual([`PUT ${SCRIPT}`, `DELETE ${SCRIPT}`]);
	});

	it("deletes its own Worker when only its content is unreadable", async () => {
		const cloudflare = fakeCloudflare({ unreadable: "content" });
		const receipt = await gate(cloudflare);
		expect(receipt).toMatchObject({
			outcome: "failed",
			cleanup: { confirmedAbsent: true, removedBy: "gate" },
		});
		expect(cloudflare.exists()).toBe(false);
	});

	it("keeps the Worker when unreadable settings prevent proof of ownership", async () => {
		const cloudflare = fakeCloudflare({ unreadable: "settings" });
		const receipt = await gate(cloudflare);
		expect(receipt).toMatchObject({
			outcome: "failed",
			cleanup: {
				confirmedAbsent: false,
				failure: "Cloudflare answered 500 for the Worker",
			},
		});
		expect(cloudflare.writes()).toEqual([`PUT ${SCRIPT}`]);
		expect(cloudflare.exists()).toBe(true);
	});

	it("retries a refused deletion, and does not pass when the Yard's own teardown failed", async () => {
		const cloudflare = fakeCloudflare({ failedDeletes: 2 });
		const receipt = await gate(cloudflare);
		expect(receipt).toMatchObject({
			outcome: "failed",
			cleanup: { confirmedAbsent: true, removedBy: "gate" },
		});
		expect(cloudflare.exists()).toBe(false);
	});

	it("reports a Worker it could not delete", async () => {
		const cloudflare = fakeCloudflare({ failedDeletes: Number.MAX_VALUE });
		const receipt = await gate(cloudflare);
		expect(receipt).toMatchObject({
			outcome: "failed",
			cleanup: {
				confirmedAbsent: false,
				failure: "Cloudflare answered 500 to the deletion",
			},
		});
		expect(() => gateEvidence(receipt, [TOKEN, ACCOUNT])).not.toThrow();
	});

	it("does not write evidence that carries a withheld value", async () => {
		const receipt = await gate(fakeCloudflare());
		expect(() => gateEvidence(receipt, [WORKER])).toThrow(
			"the evidence would carry a withheld value",
		);
	});
});
