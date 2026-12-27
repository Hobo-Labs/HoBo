import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createSecretlessConnector,
	openPostgresSecretlessLease,
	type SecretlessConnector,
	type SecretlessSessionFailure,
} from "../src/index.js";
import { unusedPort } from "./support/secretless-servers.js";

const ADMIN = process.env.HOBO_TEST_POSTGRES_URL;
const holder = { tenantId: "t-acme", workloadId: "w-api" };

const CLIENT = `
import { Client } from "pg";
const client = new Client({
	host: "127.0.0.1",
	port: Number(process.env.ENDPOINT.split(":").at(-1)),
	application_name: "workload",
});
client.on("error", () => undefined);
const report = { env: process.env };
try {
	await client.connect();
	const { rows } = await client.query(
		"select current_user as who, current_database() as db, current_setting('application_name') as app, repeat('x', 200000) as payload",
	);
	const [{ payload, ...session }] = rows;
	Object.assign(report, session, { received: payload.length });
	const running = client.query("select pg_sleep(30)").catch(({ code }) => code);
	const canceller = new Client({ host: "127.0.0.1", port: client.port });
	canceller.connection.on("connect", () =>
		canceller.connection.cancel(client.processID, client.secretKey),
	);
	canceller.connection.connect(client.port, "127.0.0.1");
	report.cancelled = await running;
	await client.end();
} catch (error) {
	report.error = error.message;
}
process.stdout.write(JSON.stringify(report));
`;

async function runWorkload(endpoint: string) {
	const child = spawn(
		process.execPath,
		["--input-type=module", "--eval", CLIENT],
		{
			cwd: import.meta.dirname,
			env: { ENDPOINT: endpoint, USER: "workload" },
		},
	);
	const [output, errors] = await Promise.all([
		text(child.stdout),
		text(child.stderr),
		once(child, "close"),
	]);
	expect(errors).toBe("");
	return { output, report: JSON.parse(output) };
}

describe.skipIf(!ADMIN)("postgres sessions on a real server", () => {
	const role = `secretless_${randomBytes(6).toString("hex")}`;
	const password = `pw-${randomBytes(18).toString("hex")}`;
	const failures: SecretlessSessionFailure[] = [];
	let admin: Client;
	let connector: SecretlessConnector;
	let targetRef: string;
	let originalRules: string;

	const writeAccessRules = async (rules: string) => {
		const { rows } = await admin.query(
			"select lo_from_bytea(0, convert_to($1, 'UTF8')) as draft",
			[rules],
		);
		const [{ draft }] = rows;
		await admin.query("select lo_export($1, current_setting('hba_file'))", [
			draft,
		]);
		await admin.query("select lo_unlink($1)", [draft]);
		await admin.query("select pg_reload_conf()");
	};

	beforeAll(async () => {
		admin = new Client({ connectionString: ADMIN });
		await admin.connect();
		await admin.query(`create role ${role} login password '${password}'`);
		await admin.query(`create database ${role} owner ${role}`);
		const { rows } = await admin.query(
			"select pg_read_file(current_setting('hba_file')) as rules",
		);
		originalRules = rows[0].rules;
		await writeAccessRules(
			`host all ${role} all scram-sha-256\n${originalRules}`,
		);
		targetRef = `postgres://${role}@${admin.host}:${admin.port}/${role}?sslmode=disable`;
		connector = createSecretlessConnector({
			onSessionFailure: (failure) => failures.push(failure),
		});
	});

	afterAll(async () => {
		await connector?.close();
		await writeAccessRules(originalRules);
		await admin.query(`drop database ${role} with (force)`);
		await admin.query(`drop role ${role}`);
		await admin.end();
	});

	const openLease = (credentialMaterial: string, target = targetRef) =>
		openPostgresSecretlessLease(connector, {
			targetRef: target,
			credentialMaterial,
			...holder,
		});

	it("serves a client process that holds no password", async () => {
		const lease = await openLease(password);
		const { output, report } = await runWorkload(lease.localEndpoint);
		expect(report).toMatchObject({
			who: role,
			db: role,
			app: "workload",
			received: 200_000,
			cancelled: "57014",
		});
		const mediated = await connector.mediate(lease.leaseId, holder);
		expect(mediated).toMatchObject({ ok: true, protocol: "postgres" });
		if (!mediated.ok) throw new Error(mediated.detail);
		expect(mediated.handshakeBytes).toBeGreaterThan(300);
		expect(mediated.bytesProxied).toBeGreaterThan(200_000);
		expect(mediated.bytesProxied).toBeLessThan(202_000);
		expect(failures).toEqual([]);
		for (const visible of [output, lease, connector.listLeases(), mediated])
			expect(JSON.stringify(visible)).not.toContain(password);
	});

	it("reports the server's refusal of a wrong password", async () => {
		failures.length = 0;
		const wrong = `${password}-wrong`;
		const lease = await openLease(wrong);
		const refusal = {
			reason: "authentication-failed",
			detail: `password authentication failed for user "${role}"`,
		};
		expect(await connector.mediate(lease.leaseId, holder)).toEqual({
			ok: false,
			...refusal,
		});
		const { output, report } = await runWorkload(lease.localEndpoint);
		expect(report.error).toBe(
			"the secretless connector could not connect: authentication-failed",
		);
		expect(failures).toEqual([
			{ leaseId: lease.leaseId, protocol: "postgres", ...refusal },
		]);
		expect(output).not.toContain(wrong);
	});

	it("reports a missing database and a server that is not there", async () => {
		const missing = await openLease(
			password,
			targetRef.replace(`/${role}?`, "/absent?"),
		);
		expect(await connector.mediate(missing.leaseId, holder)).toEqual({
			ok: false,
			reason: "target-refused",
			detail: 'database "absent" does not exist',
		});
		const nowhere = await openLease(
			password,
			`postgres://${role}@127.0.0.1:${await unusedPort()}/${role}`,
		);
		expect(await connector.mediate(nowhere.leaseId, holder)).toMatchObject({
			ok: false,
			reason: "target-unreachable",
		});
		const { report } = await runWorkload(nowhere.localEndpoint);
		expect(report.error).toBe(
			"the secretless connector could not connect: target-unreachable",
		);
	});
});
