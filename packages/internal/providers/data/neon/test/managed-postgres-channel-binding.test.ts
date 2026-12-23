import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeNeonManagedSession } from "../src/managed-postgres.js";
import {
	type Authentication,
	type SessionIdentity,
	servePostgresSession,
	trustedCertificate,
} from "./postgres-session-server.js";

const identity: SessionIdentity = {
	database: "postgres",
	username: "test",
	primary: true,
	readWrite: true,
	canCreate: true,
	version: 170000,
};

describe("managed Neon channel binding", () => {
	let certificate: Awaited<ReturnType<typeof trustedCertificate>>;

	beforeAll(async () => {
		certificate = await trustedCertificate();
	});

	afterAll(() => certificate.distrust());

	async function probe(
		authentication: Authentication,
		observed = identity,
		password = "test-only",
	) {
		const server = await servePostgresSession({
			certificate,
			authentication,
			password: "test-only",
			identity: observed,
		});
		try {
			const outcome = await probeNeonManagedSession({
				host: "127.0.0.1",
				port: server.port,
				database: identity.database,
				username: identity.username,
				password,
			}).then(
				() => "verified",
				(error: Error) => error.message,
			);
			return { outcome, sent: server.received(), queries: server.queries };
		} finally {
			await server.close();
		}
	}

	const refused = "Neon direct PostgreSQL session could not be verified";

	it.each(["plain-scram", "md5", "cleartext", "trust"] as const)(
		"refuses %s without sending a password or a query",
		async (authentication) => {
			const { outcome, sent } = await probe(authentication);
			expect(outcome).toBe(refused);
			expect(
				sent.length === 0 || sent.equals(Buffer.from([88, 0, 0, 0, 4])),
			).toBe(true);
		},
	);

	it("verifies a primary over SCRAM-PLUS, though ordinary SCRAM is offered first", async () => {
		const { outcome, sent, queries } = await probe("plus");
		expect(outcome).toBe("verified");
		expect(sent.subarray(5).toString("utf8")).toMatch(/^SCRAM-SHA-256-PLUS\0/u);
		expect(queries.map((query) => query.split(" ", 1)[0])).toEqual([
			"SELECT",
			"LISTEN",
			"SELECT",
			"UNLISTEN",
		]);
	});

	it.each<Partial<SessionIdentity>>([
		{ database: "other" },
		{ username: "other" },
		{ primary: false },
		{ readWrite: false },
		{ canCreate: false },
		{ version: 159999 },
	])("refuses a session that reports %o", async (change) => {
		const { outcome, queries } = await probe("plus", {
			...identity,
			...change,
		});
		expect(outcome).toBe(refused);
		expect(queries).toHaveLength(1);
	});

	it("sends no query after the server cannot confirm the password", async () => {
		const { outcome, queries } = await probe("plus", identity, "other");
		expect(outcome).toBe(refused);
		expect(queries).toEqual([]);
	});
});
