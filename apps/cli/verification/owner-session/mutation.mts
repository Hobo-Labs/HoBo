import assert, { AssertionError } from "node:assert/strict";
import { createCipheriv, createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { StoreOperationUncertainError } from "@hobo/ci-cli";
import fc from "fast-check";
import type { createOwnerDevice } from "../../src/owner-device.js";
import type { deliverPaired } from "../../src/owner-device-delivery.js";
import type { readOwnerSession } from "../../src/owner-device-failure.js";

const base = new URL("../../dist/", import.meta.url);
const seed = 839125;
type Device = ReturnType<typeof createOwnerDevice>;

function pair(device: Device) {
	const exchange = createECDH("prime256v1");
	const key = exchange.generateKeys("base64");
	const shared = exchange.computeSecret(device.fingerprint, "base64url");
	const packet = (seq: number, data: Record<string, string>) => {
		const iv = Buffer.alloc(12);
		iv.writeUInt32BE(seq * 2, 8);
		const cipher = createCipheriv("aes-256-gcm", shared, iv);
		const body = Buffer.concat([
			cipher.update(JSON.stringify(data)),
			cipher.final(),
			cipher.getAuthTag(),
		]).toString("base64");
		return { key, seq, body };
	};
	const first = packet(0, { code: device.code });
	const reply = device.packet(first);
	assert.ok(reply);
	return { packet, first, reply };
}

function protocol(create: typeof createOwnerDevice) {
	let now = 0;
	const device = create("fixture", () => now);
	const { packet, first, reply } = pair(device);
	assert.equal(device.packet(first), undefined);
	assert.equal(device.packet({ recover: first }), reply);
	for (const recover of [
		{ ...first, seq: 1 },
		{ ...first, key: "A".repeat(88) },
		{ ...first, body: first.body.slice(2) },
	]) {
		assert.equal(device.packet({ recover }), undefined);
	}
	assert.equal(device.packet({ recover: first, other: true }), undefined);
	const poll = packet(1, {});
	assert.equal(device.packet({ ...poll, key: "A".repeat(88) }), undefined);
	assert.ok(device.packet(poll));
	assert.equal(device.packet(poll), undefined);
	assert.equal(device.packet({ recover: first }), undefined);
	now = 1800000;
	assert.equal(device.active(), false);
	device.close();
}

async function readFaults(read: typeof readOwnerSession) {
	for (const [code, count, expected] of [
		["EINTR", 3, "HOBO_OWNER_STORAGE_BUSY"],
		["EACCES", 1, "HOBO_OWNER_PERSISTENCE_UNAVAILABLE"],
	] as const) {
		let calls = 0;
		const fault = () => {
			calls++;
			throw Object.assign(Error("synthetic"), { code });
		};
		await assert.rejects(read(fault, new AbortController().signal), {
			code: expected,
		});
		assert.equal(calls, count);
	}
	const signal = new AbortController().signal;
	let held = 0;
	await assert.rejects(
		read(() => {
			held++;
			throw new StoreOperationUncertainError();
		}, signal),
		{ code: "HOBO_OWNER_STORE_RECEIPT_MISSING" },
	);
	assert.equal(held, 3);
	let attempts = 0;
	const visible = await read(
		() => ++attempts > 3,
		signal,
		(result) => !result,
	);
	assert.equal(visible, false);
	assert.equal(attempts, 3);
	const stopped = new AbortController();
	stopped.abort();
	let touched = false;
	await assert.rejects(
		read(() => {
			touched = true;
		}, stopped.signal),
		{ code: "HOBO_OWNER_CANCELLED" },
	);
	assert.equal(touched, false);
}

async function delivery(deliver: typeof deliverPaired) {
	for (const mode of [
		"lost",
		"mismatched",
		"pending",
		"wrong-target",
		"wrong-code",
		"empty",
		"refused",
	]) {
		let dispatched = 0;
		let paused = 0;
		const run = deliver(
			async () => ({ action: ++paused === 1 ? "accept" : "cancel" }),
			new AbortController().signal,
			() => {},
			async () => {},
			() => true,
			async (target) => {
				dispatched++;
				if (mode === "lost") throw Error("synthetic");
				const delivery = {
					node: mode === "wrong-target" ? "other" : target,
					state: mode === "pending" ? "STARTING" : "PROMOTED",
					buildId:
						mode === "mismatched" ? target : mode === "empty" ? " " : "one",
				};
				return {
					ok: mode !== "refused",
					tool: "ci",
					status: "ok",
					code: mode === "wrong-code" ? "HOBO_OTHER" : "HOBO_CI_DEPLOYED",
					output: { data: { delivery } },
				};
			},
		);
		await assert.rejects(run, { code: "HOBO_OWNER_DELIVERY_UNCERTAIN" });
		assert.equal(dispatched, mode === "mismatched" ? 2 : 1);
		assert.equal(paused, 1);
	}
}

async function check(
	file: string,
	before: string,
	after: string,
	index: number,
) {
	const url = new URL(`${file}.js?case=${index}`, base);
	const original = readFileSync(new URL(`${file}.js`, base), "utf8");
	if (before)
		assert.equal(
			original.split(before).length,
			2,
			`Missing or ambiguous mutation target ${before}`,
		);
	const source = before ? original.replace(before, after) : original;
	let loaded = false;
	const hooks = registerHooks({
		load(href, context, next) {
			if (href !== url.href) return next(href, context);
			loaded = true;
			return { format: "module", shortCircuit: true, source };
		},
	});
	try {
		const mod = await import(url.href);
		if (!loaded) throw Error("Mutation was not loaded");
		if (file === "owner-device") protocol(mod.createOwnerDevice);
		else if (file === "owner-device-failure")
			await readFaults(mod.readOwnerSession);
		else await delivery(mod.deliverPaired);
	} finally {
		hooks.deregister();
	}
}

const cases = {
	"owner-device": [
		["now() >= deadline", "now() > deadline"],
		["recovery.data.key !== peer", "false"],
		["recovery.data.seq !== 0", "false"],
		["recovery.data.body !== handshake.body", "false"],
		["Object.keys(input).length !== 1", "false"],
		["seq !== next", "false"],
		["peer !== key", "false"],
	],
	"owner-device-failure": [
		["OWNER_READ_ATTEMPTS = 3", "OWNER_READ_ATTEMPTS = 4"],
		["!transient.has(code)", "false"],
		[
			"if (attempt >= OWNER_READ_ATTEMPTS)",
			"if (attempt > OWNER_READ_ATTEMPTS)",
		],
		[
			"waiting && attempt >= OWNER_READ_ATTEMPTS",
			"waiting && attempt > OWNER_READ_ATTEMPTS",
		],
		[
			"!retryResult?.(value) || attempt >= OWNER_READ_ATTEMPTS",
			"!retryResult?.(value) || attempt > OWNER_READ_ATTEMPTS",
		],
	],
	"owner-device-delivery": [
		['pause.kind === "reconcile" ||', "false ||"],
		["attempt.preview === delivery.buildId", "true"],
		["delivery.node === attempt.target", "true"],
		['delivery.state === "PROMOTED"', "true"],
		['reply.code === "HOBO_CI_DEPLOYED"', "true"],
		["delivery.buildId.trim()", "true"],
		["if (reply.ok === true &&", "if (true &&"],
	],
} as const;
let killed = 0,
	index = 0;
for (const [file, mutations] of Object.entries(cases)) {
	await check(file, "", "", index++);
	for (const [before, after] of mutations) {
		try {
			await check(file, before, after, index++);
		} catch (error) {
			if (
				!(error instanceof AssertionError) ||
				error.message.startsWith("Missing or ambiguous")
			)
				throw error;
			killed++;
			continue;
		}
		throw Error(`Surviving mutant ${before}`);
	}
}
const { createOwnerDevice: create } = await import(
	new URL("owner-device.js", base).href
);
fc.assert(
	fc.property(
		fc.array(
			fc.record({
				field: fc.constantFrom("seq", "key", "body"),
				position: fc.nat(80),
			}),
			{ minLength: 1, maxLength: 60 },
		),
		(faults) => {
			const device = create("protocol-fixture");
			try {
				const { first, reply } = pair(device);
				for (const { field, position } of faults) {
					const value = field === "seq" ? "" : first[field];
					const offset = field !== "seq" ? position % value.length : 0;
					const mutation =
						field !== "seq"
							? value.slice(0, offset) +
								(value[offset] === "Z" ? "A" : "Z") +
								value.slice(offset + 1)
							: position + 1;
					assert.equal(
						device.packet({ recover: { ...first, [field]: mutation } }),
						undefined,
					);
					assert.equal(device.packet({ recover: first }), reply);
				}
			} finally {
				device.close();
			}
		},
	),
	{ seed, numRuns: 300 },
);
console.log(
	JSON.stringify({ killed, baselineSuites: 3, protocolTraces: 300, seed }),
);
