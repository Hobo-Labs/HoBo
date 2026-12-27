import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdContext } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	parseReleaseActionRequest,
	type ReleaseActionPorts,
} from "@hobo/cd-core/service";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CdOperatorRequest } from "../src/cd-listener.js";
import { productionAccess } from "../src/cd-production-host.js";
import type { ProductionInputs } from "../src/cd-production-inputs.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { CD_SVID_SIGNING_KEY } from "../src/cd-svid-issuer.js";

const origin = "https://127.0.0.1";
const bearer = "b".repeat(43);
const digest = (text: string) => sha256Digest(Buffer.from(text));
const candidateId = digest("candidate");
const releaseId = digest("release");

let directory: string;
let runtime: CdRuntime;
let tls: ReturnType<typeof certificate>;

function certificate() {
	const key = join(directory, "key.pem");
	const cert = join(directory, "cert.pem");
	execFileSync(
		"openssl",
		[
			...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
			...["-subj", "/CN=127.0.0.1"],
			...["-addext", "subjectAltName=IP:127.0.0.1"],
			...["-keyout", key, "-out", cert],
		],
		{ stdio: "ignore" },
	);
	return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "hobo-cd-access-"));
	tls = certificate();
	const issuer = generateKeyPairSync("rsa", { modulusLength: 2048 })
		.privateKey.export({ format: "pem", type: "pkcs8" })
		.toString();
	const opened = await openCdRuntime({
		env: {},
		home: directory,
		cwd: directory,
		simulate: false,
		publicOrigin: origin,
		readSecret: async (name) =>
			name === CD_SVID_SIGNING_KEY ? issuer : undefined,
	});
	if (!opened.ok) throw new Error("Expected a runtime");
	runtime = opened.value;
});

afterAll(async () => {
	await runtime.close();
	rmSync(directory, { recursive: true, force: true });
});

function owner() {
	const grant = {
		actor: "publisher",
		apps: ["shop"],
		role: "proposal-agent",
		sessionDigest: digest(bearer),
		issuedAt: Date.now(),
		expiresAt: Date.now() + 60_000,
	};
	const host = {
		v: 1,
		audience: "cd-operator",
		tenant: "local",
		origin,
		grants: [grant],
	};
	const entries = new Map([
		["HOBO_CD_OPERATOR_TLS_KEY", tls.key],
		["HOBO_CD_OPERATOR_TLS_CERT", tls.cert],
		["HOBO_CD_OPERATOR_CURSOR_KEY", "a".repeat(64)],
	]);
	const read = async (entry: string) =>
		entry === "HOBO_CD_OPERATOR_HOST"
			? JSON.stringify(host)
			: (entries.get(entry) ?? "");
	return { grant, host, entries, read };
}

type Owner = ReturnType<typeof owner>;

describe("opening the release host", () => {
	it.each<[string, (o: Owner) => void]>([
		["no TLS key", (o) => o.entries.delete("HOBO_CD_OPERATOR_TLS_KEY")],
		["no certificate", (o) => o.entries.delete("HOBO_CD_OPERATOR_TLS_CERT")],
		[
			"a short cursor key",
			(o) => o.entries.set("HOBO_CD_OPERATOR_CURSOR_KEY", "a".repeat(63)),
		],
		[
			"a certificate for another address",
			(o) => {
				o.host.origin = "https://127.0.0.2";
			},
		],
		[
			"a certificate for another host",
			(o) => {
				o.host.origin = "https://cd.example.test";
			},
		],
	])("is refused with %s", async (_case, alter) => {
		const o = owner();
		alter(o);
		await expect(productionAccess(o.read, "local")).rejects.toThrow(
			"Release host unavailable",
		);
	});

	it.each([-1, 3])(
		"is refused %s days from the certificate's issue",
		async (days) => {
			const o = owner();
			vi.useFakeTimers({
				now: Date.now() + days * 86_400_000,
				toFake: ["Date"],
			});
			try {
				await expect(productionAccess(o.read, "local")).rejects.toThrow(
					"Release host unavailable",
				);
			} finally {
				vi.useRealTimers();
			}
		},
	);
});

describe("an operator request", () => {
	const headers = { authorization: `Bearer ${bearer}`, host: "127.0.0.1" };
	const request = (
		method: string,
		path: string,
		changed: CdOperatorRequest["headers"] = {},
	): CdOperatorRequest => ({
		method,
		path,
		headers: { ...headers, ...changed },
	});

	it.each<[string, CdOperatorRequest, boolean]>([
		["lists releases", request("GET", "/v1/cd/releases"), true],
		["acts on a release", request("POST", "/v1/cd/actions/adopt"), true],
		["deletes", request("DELETE", "/v1/cd/releases"), false],
		["posts outside the actions", request("POST", "/v1/cd/releases"), false],
		["reads the feed", request("GET", "/v1/cd/feed"), false],
		["reads another view", request("GET", "/v1/cd/sets"), false],
		["streams every Set", request("GET", "/v1/cd/stream"), false],
		[
			"has an invalid page",
			request("GET", "/v1/cd/releases?limit=none"),
			false,
		],
		[
			"carries a cookie",
			request("GET", "/v1/cd/releases", { cookie: "session=1" }),
			false,
		],
		[
			"names another host",
			request("GET", "/v1/cd/releases", { host: "cd.example.test" }),
			false,
		],
		[
			"has no session",
			request("GET", "/v1/cd/releases", { authorization: "" }),
			false,
		],
	])(
		"that %s is admitted only on a release route",
		async (_case, input, admitted) => {
			const { access } = await productionAccess(owner().read, "local");
			expect(await access.authorizeOperator(input)).toBe(admitted);
		},
	);
});

describe("an operator session", () => {
	const session = `Bearer ${bearer}`;

	it("is bound to the owner's grant until the owner withdraws it", async () => {
		const o = owner();
		const access = await productionAccess(o.read, "local");
		const { signal } = new AbortController();
		const { authenticate } = access.operators(runtime, {});
		expect(await access.sourceGrant(signal)).toBeUndefined();
		expect(
			await authenticate({ kind: "bearer", value: session }, signal),
		).toMatchObject({
			tenant: "local",
			principal: { kind: "user", id: "publisher" },
			apps: ["shop"],
		});
		expect(await access.sourceGrant(signal)).toEqual(o.grant);
		o.host.grants = [{ ...o.grant, role: "release-approver" }];
		expect(await access.sourceGrant(signal)).toBeUndefined();
		o.host.grants = [o.grant];
		o.host.origin = "https://cd.example.test";
		expect(await access.sourceGrant(signal)).toBeUndefined();
	});

	it.each<[string, string, (o: Owner) => void]>([
		["is not a bearer token", "Basic secret", () => {}],
		["is too short", "Bearer short", () => {}],
		["was never granted", `Bearer ${"c".repeat(43)}`, () => {}],
		[
			"has expired",
			session,
			(o) => {
				o.grant.issuedAt -= 120_000;
				o.grant.expiresAt -= 120_000;
			},
		],
		[
			"is granted for longer than the limit",
			session,
			(o) => {
				o.grant.expiresAt += 900_000;
			},
		],
		[
			"was granted at another origin",
			session,
			(o) => {
				o.host.origin = "https://cd.example.test";
			},
		],
	])("that %s is refused", async (_case, value, alter) => {
		const o = owner();
		const access = await productionAccess(o.read, "local");
		const { authenticate } = access.operators(runtime, {});
		alter(o);
		const { signal } = new AbortController();
		expect(await authenticate({ kind: "bearer", value }, signal)).toBe(
			undefined,
		);
		expect(await access.sourceGrant(signal)).toBeUndefined();
	});

	it("is not called ungranted while the owner's grants cannot be read", async () => {
		const o = owner();
		const access = await productionAccess(o.read, "local");
		const { authenticate } = access.operators(runtime, {});
		o.host.v = 2;
		const { signal } = new AbortController();
		await expect(
			authenticate({ kind: "bearer", value: session }, signal),
		).rejects.toThrow("Operator grants are unreadable");
	});

	it("is refused once its request ends", async () => {
		const access = await productionAccess(owner().read, "local");
		const { authenticate } = access.operators(runtime, {});
		expect(
			await authenticate(
				{ kind: "bearer", value: session },
				AbortSignal.abort(),
			),
		).toBeUndefined();
	});
});

type Pin = Awaited<ReturnType<ProductionInputs["inspect"]>>;
function sourceInputs(
	pin: Pin,
	adopted = releaseId,
	tenant = "local",
): ProductionInputs {
	return {
		tenant,
		credentialRefs: [],
		get runtime(): never {
			throw new Error("The operators read no runtime inputs");
		},
		inspect: async () => pin,
		adopt: async () => ({ ok: true, value: { releaseId: adopted } }),
	};
}

async function bound(inputs?: ProductionInputs) {
	const o = owner();
	const access = await productionAccess(o.read, "local");
	const operators = access.operators(runtime, inputs ? { inputs } : {});
	const { signal } = new AbortController();
	await operators.authenticate(
		{ kind: "bearer", value: `Bearer ${bearer}` },
		signal,
	);
	const ctx: CdContext = { ...runtime.ctx, now: Date.now, signal };
	const ports = operators.bind(runtime);
	return { ports, ctx, grant: o.grant };
}

function command(verb: string, params: Record<string, string>) {
	const parsed = parseReleaseActionRequest({
		v: 1,
		app: "shop",
		subjectId: verb === "execute" ? releaseId : "site",
		verb,
		params,
		...(verb === "inspect-source"
			? undefined
			: {
					expectedVersion: 1,
					idempotencyKey: "adopt-site",
					reason: "Adopt the site",
				}),
	});
	if (!parsed) throw new Error(`Expected a ${verb} request`);
	return parsed;
}

const inspect = command("inspect-source", { subscription: "site" });
const adopt = command("adopt", { candidateId });
const execute = command("execute", { planDigest: releaseId });
const pinned = { candidateId, releaseId };
const identity = {
	operationId: digest("operation"),
	requestDigest: digest("request"),
};
async function readySubject() {
	const { ports, ctx } = await bound(sourceInputs(pinned));
	const subject = await ports.current(adopt, ctx);
	if (!subject) throw new Error("Expected a subject");
	return subject;
}
const code = (
	result: Awaited<ReturnType<ReleaseActionPorts["releases"]["adopt"]>>,
) => (result.ok ? "ok" : result.reasons[0]?.code);

describe("release actions", () => {
	it("give the granted role to the granted actor and app only", async () => {
		const { ports, ctx, grant } = await bound();
		const scope = { app: "shop", subjectId: "site", verb: "adopt" } as const;
		const actor = { kind: "user", id: "publisher" } as const;
		expect(await ports.role(actor, scope, ctx)).toBe("proposal-agent");
		expect(await ports.role({ ...actor, id: "other" }, scope, ctx)).toBe(
			undefined,
		);
		expect(
			await ports.role({ kind: "agent", id: "publisher" }, scope, ctx),
		).toBeUndefined();
		expect(await ports.role(actor, { ...scope, app: "other" }, ctx)).toBe(
			undefined,
		);
		expect(
			await ports.role(actor, scope, { ...ctx, now: () => grant.expiresAt }),
		).toBeUndefined();
		expect(await ports.role(actor, scope, runtime.ctx)).toBeUndefined();
	});

	it("are refused when neither inputs nor a controller are bound", async () => {
		const { ports, ctx } = await bound();
		const subject = await readySubject();
		expect(await ports.current(inspect, ctx)).toBeUndefined();
		expect(await ports.current(execute, ctx)).toBeUndefined();
		expect(await ports.authorize(adopt, subject, ctx)).toMatchObject({
			allowed: false,
			reason: "STALE_PLAN",
		});
		expect(await ports.authorize(execute, subject, ctx)).toMatchObject({
			allowed: false,
			reason: "REVOKED",
		});
		expect(await ports.providerEvidence("operation", ctx)).toEqual({
			status: "unknown",
		});
		expect(code(await ports.sources.inspect(inspect, ctx))).toBe(
			"SOURCE_DENIED",
		);
		const intent = { ...identity, subject, request: adopt };
		expect(code(await ports.releases.adopt(intent, ctx))).toBe("STALE_PLAN");
		expect(code(await ports.decisions.review(intent, ctx))).toBe("UNSUPPORTED");
		expect(code(await ports.controller.dispatch(intent, ctx))).toBe(
			"UNSUPPORTED",
		);
	});

	it("inspect and adopt the pinned candidate", async () => {
		const { ports, ctx, grant } = await bound(sourceInputs(pinned));
		const subject = await ports.current(adopt, ctx);
		expect(subject).toMatchObject({
			targetId: candidateId,
			planDigest: releaseId,
			expiresAt: grant.expiresAt,
			state: "ready",
		});
		if (!subject) throw new Error("Expected a subject");
		expect(await ports.authorize(adopt, subject, ctx)).toMatchObject({
			allowed: true,
		});
		expect(await ports.sources.inspect(inspect, ctx)).toEqual({
			ok: true,
			value: [candidateId, releaseId],
		});
		expect(
			await ports.releases.adopt({ ...identity, subject, request: adopt }, ctx),
		).toEqual({ ok: true, value: [releaseId] });
	});

	it("refuse a candidate other than the reviewed one", async () => {
		const { ports, ctx } = await bound(sourceInputs(pinned));
		const subject = await readySubject();
		const other = command("adopt", { candidateId: digest("other") });
		expect(await ports.authorize(other, subject, ctx)).toMatchObject({
			allowed: false,
			reason: "STALE_PLAN",
		});
		expect(
			code(
				await ports.releases.adopt(
					{ ...identity, subject, request: other },
					ctx,
				),
			),
		).toBe("STALE_PLAN");
		const elsewhere = command("inspect-source", { subscription: "docs" });
		expect(await ports.current(elsewhere, ctx)).toBeUndefined();
		expect(code(await ports.sources.inspect(elsewhere, ctx))).toBe(
			"SOURCE_DENIED",
		);
	});

	it("report an adoption that produced another release as uncertain", async () => {
		const { ports, ctx } = await bound(sourceInputs(pinned, digest("other")));
		const subject = await readySubject();
		expect(
			code(
				await ports.releases.adopt(
					{ ...identity, subject, request: adopt },
					ctx,
				),
			),
		).toBe("UNKNOWN_OUTCOME");
	});

	it.each<[string, Pin]>([
		["no candidate", undefined],
		["a release without a digest", { ...pinned, releaseId: "latest" }],
	])("wait while the source offers %s", async (_case, pin) => {
		const { ports, ctx } = await bound(sourceInputs(pin));
		expect(await ports.current(inspect, ctx)).toBeUndefined();
		expect(code(await ports.sources.inspect(inspect, ctx))).toBe(
			"SOURCE_PENDING",
		);
	});

	it("belong to one runtime at the owner's origin and tenant", async () => {
		const access = await productionAccess(owner().read, "local");
		const foreign = (changed: Partial<CdRuntime>) => ({
			...runtime,
			...changed,
		});
		const { config } = runtime;
		for (const other of [
			foreign({ publicOrigin: "https://cd.example.test" }),
			foreign({ config: { ...config, simulate: true } }),
			foreign({ config: { ...config, tenant: "other" } }),
		])
			expect(() => access.operators(other, {})).toThrow("unavailable");
		expect(() =>
			access.operators(runtime, {
				inputs: sourceInputs(pinned, releaseId, "other"),
			}),
		).toThrow("unavailable");
		expect(() => access.operators(runtime, {}).bind(foreign({}))).toThrow(
			"unavailable",
		);
	});
});
