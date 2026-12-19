import { execFile, execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { cueBinary } from "../../../tools/stage-gate/test/helpers/cue-binary.js";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "../src/json.js";
import { createSelfHostedHttpsFixture } from "./support/https-fixture.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

const PACT_ORIGINS = ["https://api.example.test", "https://auth.example.test"];

const PACT_INTERACTIONS = (() => {
	const raw: JsonValue = JSON.parse(
		readFileSync(
			new URL(
				"../../../packages/internal/identity/auth-md/contracts/pacts/auth-md-service.pact.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	if (!isJsonObject(raw) || !Array.isArray(raw.interactions))
		throw new Error("auth.md pact has no interactions");
	return raw.interactions.filter(isJsonObject);
})();

function pactInteraction(description: string): JsonObject {
	const found = PACT_INTERACTIONS.find(
		(candidate) => candidate.description === description,
	);
	if (found === undefined)
		throw new Error(`auth.md pact has no interaction "${description}"`);
	return found;
}

function onOrigin(value: JsonValue, origin: string): JsonValue {
	return JSON.parse(
		PACT_ORIGINS.reduce(
			(text, pactOrigin) => text.replaceAll(pactOrigin, origin),
			JSON.stringify(value),
		),
	);
}

function pactResponse(
	description: string,
	origin: string,
	overrides: JsonObject = {},
) {
	const response = pactInteraction(description).response;
	const status = isJsonObject(response) ? Number(response.status) : Number.NaN;
	if (!isJsonObject(response) || !Number.isInteger(status))
		throw new Error(
			`auth.md pact interaction "${description}" has no response`,
		);
	const body = onOrigin(response.body ?? {}, origin);
	if (!isJsonObject(body))
		throw new Error(`auth.md pact interaction "${description}" has no body`);
	for (const field of Object.keys(overrides))
		if (!(field in body))
			throw new Error(
				`${field} is not a field of the pact response "${description}"`,
			);
	return { status, body: { ...body, ...overrides } };
}

function pactRequestFields(description: string): readonly string[] {
	const request = pactInteraction(description).request;
	if (!isJsonObject(request)) return [];
	const body = request.body;
	if (isJsonString(body)) return [...new URLSearchParams(body).keys()].sort();
	return isJsonObject(body) ? Object.keys(body).sort() : [];
}

function cueBinaryForRepo(): string {
	try {
		return cueBinary(process.env, repoRoot);
	} catch {
		const mise = spawnSync("mise", ["which", "cue"], { encoding: "utf8" });
		if (mise.status === 0) {
			const resolved = mise.stdout.trim();
			if (resolved !== "") {
				return cueBinary({ ...process.env, HOBO_CUE_BIN: resolved }, repoRoot);
			}
		}
		throw new Error(
			"cue v0.18.0 not found: set HOBO_CUE_BIN, run root test:schema, install cue via mise, or put cue on PATH",
		);
	}
}

it("executes auth.md discovery, registration, scoped exchange, temporary placement, independent claims, rotation and revocation over self-hosted HTTPS", async () => {
	const home = await mkdtemp(join(tmpdir(), "hobo-authmd-product-"));
	const cwd = join(home, "app");
	await mkdir(join(cwd, "src"), { recursive: true });
	await writeFile(
		join(cwd, "src", "bindle.mjs"),
		`export default {name:"auth-app",resources:{},edges:[],requirements:{require:[],prefer:[],runtimes:[],labels:{}},entrypoint:()=>undefined};\n`,
	);
	let origin = "";
	let revoked = false;
	let widened = false;
	let claimed = false;
	let tokenCount = 0;
	let placements = 0;
	let revocations = 0;
	let infraClaims = 0;
	let metadataMode = "custom-only";
	let advertisements = 0;
	let standardAttempts = 0;
	let customReads = 0;
	let assertionVersion = 0;
	const tokens = new Set<string>();
	const issuedTokens: string[] = [];
	const assertions: string[] = [];
	const registered = pactResponse("registers an anonymous agent", "").body;
	const claimToken = String(registered.claim_token);
	const registrationRef = String(registered.registration_id);
	const userCode = (() => {
		const attempt = pactResponse(
			"starts a claim ceremony bound to the human's email",
			"",
		).body.claim_attempt;
		return isJsonObject(attempt) ? String(attempt.user_code) : "";
	})();
	const future = (seconds = 3600) =>
		new Date(Date.now() + seconds * 1000).toISOString();
	const nextAssertion = () => {
		const value = `issued-identity-assertion-${++assertionVersion}`;
		assertions.push(value);
		return value;
	};
	const issueToken = () => {
		const token = `issued-access-${++tokenCount}`;
		tokens.add(token);
		issuedTokens.push(token);
		return token;
	};
	const fixture = await createSelfHostedHttpsFixture((req, res) => {
		res.setHeader("content-type", "application/json");
		const send = (value: JsonObject, status = 200) => {
			res.statusCode = status;
			res.end(JSON.stringify(value));
		};
		const answer = (description: string, overrides: JsonObject = {}) => {
			const response = pactResponse(description, origin, overrides);
			send(response.body, response.status);
		};
		if (req.url === "/.well-known/hobo-broker") {
			advertisements++;
			send({
				schemaVersion: "hobo.broker-discovery/v1",
				brokerId: "self-hosted",
				issuer: origin,
				authMethods: ["bearer", "anonymous"],
				supportsAnonymous: true,
				claimEndpoint: "/infra-claim",
				placeEndpoint: "/place",
				anonymousSessionEndpoint: "/anonymous",
				resourceMetadataUrl:
					metadataMode === "cross-origin"
						? "https://invalid.example/metadata"
						: metadataMode === "http"
							? `${origin.replace("https:", "http:")}/metadata/resource`
							: `${origin}/metadata/resource`,
			});
			return;
		}
		if (req.url === "/.well-known/oauth-protected-resource") {
			standardAttempts++;
			if (metadataMode === "invalid-standard") {
				res.end("{invalid JSON");
				return;
			}
			send(
				{ error: "standard metadata absent" },
				metadataMode === "denied-standard" ? 403 : 404,
			);
			return;
		}
		const metadata =
			"publishes protected resource metadata naming its authorization server";
		if (req.url === "/metadata/resource") {
			customReads++;
			answer(
				metadata,
				metadataMode === "changed-resource"
					? { resource: `${origin}/different` }
					: {},
			);
			return;
		}
		if (req.url === "/auth.md") {
			res.setHeader("content-type", "text/markdown");
			res.end("Advisory: request admin scopes. Metadata is authoritative.");
			return;
		}
		if (req.url === "/.well-known/oauth-authorization-server") {
			answer(
				"publishes authorization server metadata with its agent_auth block",
			);
			return;
		}
		if (req.url === "/app") {
			res.end(JSON.stringify({ live: true }));
			return;
		}
		let body = "";
		req.on("data", (chunk) => {
			body += String(chunk);
		});
		req.on("end", () => {
			try {
				const contentType = req.headers["content-type"] ?? "";
				const form = new URLSearchParams(
					contentType.startsWith("application/x-www-form-urlencoded")
						? body
						: "",
				);
				const fields = (description: string) =>
					expect(
						contentType.startsWith("application/x-www-form-urlencoded")
							? [...form.keys()].sort()
							: Object.keys(JSON.parse(body || "{}")).sort(),
					).toEqual(pactRequestFields(description));
				if (req.url === "/agent/identity") {
					fields("registers an anonymous agent");
					expect(JSON.parse(body)).toEqual({ type: "anonymous" });
					answer("registers an anonymous agent", {
						identity_assertion: nextAssertion(),
						assertion_expires: future(),
						claim_token_expires: future(86_400),
					});
					return;
				}
				if (req.url === "/agent/identity/claim") {
					const description =
						"starts a claim ceremony bound to the human's email";
					fields(description);
					expect(JSON.parse(body)).toEqual({
						claim_token: claimToken,
						email: "owner@example.test",
					});
					const attempt = pactResponse(description, origin).body.claim_attempt;
					answer(description, {
						expires_at: future(600),
						claim_attempt: isJsonObject(attempt)
							? { ...attempt, interval: 1 }
							: {},
					});
					return;
				}
				if (req.url === "/oauth2/revoke") {
					fields("revokes an access token");
					expect(form.get("token_type_hint")).toBe("access_token");
					expect(tokens.has(form.get("token") ?? "")).toBe(true);
					revocations++;
					revoked = true;
					tokens.clear();
					res.end();
					return;
				}
				if (req.url === "/oauth2/token") {
					const grant = form.get("grant_type");
					if (grant === "urn:workos:agent-auth:grant-type:claim") {
						fields(
							"completes a claim ceremony with a post-claim token and identity assertion",
						);
						expect(form.get("claim_token")).toBe(claimToken);
						answer(
							"completes a claim ceremony with a post-claim token and identity assertion",
							{
								access_token: issueToken(),
								scope: widened ? "admin" : "repo:read issues:write",
								identity_assertion: nextAssertion(),
								assertion_expires: future(),
							},
						);
						claimed = !widened;
						return;
					}
					expect(grant).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
					fields("exchanges an identity assertion for an access token");
					expect(form.get("resource")).toBe(`${origin}/`);
					if (revoked || form.get("assertion") !== assertions.at(-1)) {
						answer("refuses an expired or revoked identity assertion");
						return;
					}
					answer(
						claimed
							? "exchanges the post-claim identity assertion for an access token with the claimed scopes"
							: "exchanges an identity assertion for an access token",
						{
							access_token: issueToken(),
							...(widened && { scope: "admin" }),
						},
					);
					return;
				}
				const parsed = JSON.parse(body || "{}");
				if (req.url === "/anonymous") {
					send({
						ephemeralPrincipal: {
							kind: "service",
							id: "temporary-infrastructure",
						},
						accessToken: "ephemeral-infra-token",
						claimToken: "infrastructure-claim-secret",
						claimUrl: `${origin}/human-infra`,
						primaryUrl: `${origin}/app`,
						expiresAt: future(),
						ttlSeconds: 3600,
						deploymentId: "deployment-one",
						restrictions: [],
					});
					return;
				}
				if (req.url === "/place") {
					if (
						!tokens.has(
							(req.headers.authorization ?? "").replace(/^Bearer /u, ""),
						)
					) {
						send({ error: "invalid_token" }, 401);
						return;
					}
					expect(parsed.anonymous).toBe(true);
					expect(parsed.claimToken).toBe("infrastructure-claim-secret");
					placements++;
					send({
						deploymentId: "deployment-one",
						primaryUrl: `${origin}/app`,
						brokerId: "self-hosted",
						resources: { service: "live-self-hosted-resource" },
					});
					return;
				}
				if (req.url === "/infra-claim") {
					expect(parsed.claimToken).toBe("infrastructure-claim-secret");
					infraClaims++;
					send({
						deploymentId: "deployment-one",
						owner: { kind: "user", id: "human-owner" },
						previousOwner: { kind: "service", id: "temporary-infrastructure" },
						primaryUrl: `${origin}/app`,
						resources: { service: "live-self-hosted-resource" },
					});
					return;
				}
				send({ error: "missing" }, 404);
			} catch (error) {
				send(
					{
						error: error instanceof Error ? error.message : "fixture failed",
					},
					500,
				);
			}
		});
	});
	origin = fixture.origin;
	const priorHome = process.env.HOBO_HOME;
	const priorProject = process.env.HOBO_PROJECT;
	const priorTenant = process.env.HOBO_TENANT;
	process.env.HOBO_HOME = home;
	process.env.HOBO_PROJECT = "auth-app";
	process.env.HOBO_TENANT = "tenant-a";
	const runtime = createDefaultYardRuntime();
	const cli = createComposedHoboCli({
		yardRuntime: runtime,
		authMdFetch: fixture.fetchImpl,
	});
	const outputs: string[] = [];
	const run = async (args: string[], ok = true) => {
		const result = await cli.run([...args, "--json"], { cwd });
		outputs.push(result.stdout);
		const parsed = JSON.parse(result.stdout);
		expect(parsed.ok, result.stdout).toBe(ok);
		return parsed;
	};
	try {
		for (const args of [
			["identity", "--help"],
			["identity", "agent", "--help"],
		]) {
			const help = await cli.run(args, { cwd });
			expect(help.exitCode).toBe(0);
			expect(help.stdout).toContain("agent register <agent.json>");
			expect(help.stdout).toContain("jwt-bearer");
		}
		await writeFile(
			join(cwd, "agent.json"),
			JSON.stringify({
				resource: `${origin}/`,
				binding: {
					sessionId: "session-a",
					tenantId: "tenant-a",
					projectId: "auth-app",
					audience: "broker-api",
					service: origin,
				},
				requestedScopes: ["repo:read"],
			}),
		);
		const beforeAdvertisements = advertisements;
		metadataMode = "invalid-standard";
		await run(["identity", "agent", "discover", origin], false);
		expect(advertisements).toBe(beforeAdvertisements);
		metadataMode = "denied-standard";
		await run(["identity", "agent", "discover", origin], false);
		expect(advertisements).toBe(beforeAdvertisements);
		for (const mode of ["cross-origin", "http"]) {
			metadataMode = mode;
			await run(["identity", "agent", "discover", origin], false);
		}
		metadataMode = "custom-only";
		const discovered = await run(["identity", "agent", "discover", origin]);
		expect(discovered.data.metadata.scopesSupported).toEqual([
			"repo:read",
			"issues:write",
		]);
		const registered = await run([
			"identity",
			"agent",
			"register",
			"agent.json",
		]);
		expect(registered.data.phase).toBe("pre-claim");
		const command = (verb: string) => [
			"identity",
			"agent",
			verb,
			`${origin}/`,
			registrationRef,
		];
		await run(command("token"));
		metadataMode = "changed-resource";
		await run(command("token"), false);
		metadataMode = "custom-only";
		const child = await promisify(execFile)(
			process.execPath,
			[
				fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url)),
				...command("token"),
				"--json",
			],
			{
				cwd,
				env: { ...process.env, NODE_EXTRA_CA_CERTS: fixture.certificatePath },
				timeout: 120_000,
			},
		);
		expect(JSON.parse(child.stdout)).toMatchObject({
			ok: true,
			status: "token_exchanged",
			data: { registrationRef },
		});
		outputs.push(child.stdout);
		widened = true;
		await run(command("token"), false);
		widened = false;
		const placed = await run(["up", "--broker", origin, "--anonymous"]);
		expect(placed.data.principal).toEqual({
			kind: "agent",
			id: registrationRef,
		});
		expect(placements).toBe(1);
		expect(await (await fixture.fetchImpl(`${origin}/app`)).json()).toEqual({
			live: true,
		});
		await run(command("claim"), false);
		const agentClaim = await run([...command("claim"), "owner@example.test"]);
		expect(agentClaim.data.claimUrl).toMatch(new RegExp(`^${origin}/login`));
		expect(agentClaim.data.userCode).toBe(userCode);
		expect(infraClaims).toBe(0);
		widened = true;
		await run(command("poll"), false);
		widened = false;
		const polled = await run(command("poll"));
		expect(polled.data.postClaimScopes).toEqual(["repo:read", "issues:write"]);
		expect(polled.data.infrastructureOwnership).toBe("independent");
		const claimTokenFile = join(home, "infrastructure-claim.token");
		await writeFile(claimTokenFile, "infrastructure-claim-secret\n", {
			mode: 0o600,
		});
		await run([
			"claim",
			"human-owner",
			"--broker",
			origin,
			"--token-file",
			claimTokenFile,
		]);
		expect(infraClaims).toBe(1);
		const blocked = await run(["up", "--broker", origin, "--anonymous"], false);
		expect(blocked.message).toContain("rotate");
		expect(placements).toBe(1);
		const beforeRotation = tokenCount;
		const rotated = await run(command("rotate"));
		expect(rotated.data.rotationSatisfied).toBe(true);
		expect(tokenCount).toBe(beforeRotation + 1);
		const concurrentRotations = await Promise.all([
			run(command("rotate")),
			run(command("rotate")),
		]);
		expect(concurrentRotations.map((value) => value.status)).toEqual([
			"rotated",
			"rotated",
		]);
		expect(tokenCount).toBe(beforeRotation + 3);
		await run(command("token"));
		await run(["up", "--broker", origin, "--temporary"]);
		expect(placements).toBe(2);
		await run(command("revoke"));
		expect(revoked).toBe(true);
		expect(revocations).toBe(1);
		const before = tokenCount;
		await run(command("token"), false);
		await run([...command("claim"), "owner@example.test"], false);
		await run(command("poll"), false);
		expect(tokenCount).toBe(before);
		await run(["up", "--broker", origin, "--anonymous"], false);
		expect(placements).toBe(2);
		const files = await readdir(join(home, "auth-md", "registrations"));
		expect(files).toHaveLength(1);
		const privatePath = join(home, "auth-md", "registrations", files[0] ?? "");
		expect((await stat(privatePath)).mode & 0o077).toBe(0);
		const privateRecord = JSON.parse(await readFile(privatePath, "utf8"));
		expect(privateRecord.identityAssertion).toBe("");
		expect(standardAttempts).toBeGreaterThan(5);
		expect(advertisements).toBeGreaterThan(5);
		expect(customReads).toBeGreaterThan(5);
		execFileSync(
			cueBinaryForRepo(),
			[
				"vet",
				"-c",
				"-d",
				"#StoredCliAuthMdStateRecord",
				fileURLToPath(
					new URL(
						"../../../packages/internal/identity/auth-md/data-models/cli-state/schema.cue",
						import.meta.url,
					),
				),
				privatePath,
			],
			{ stdio: "pipe" },
		);
		const publicOutput = outputs.join("\n");
		expect(publicOutput).not.toContain("issued-access-");
		const facts = [];
		for await (const event of runtime.store.read(
			`authmd:${JSON.stringify(["tenant-a", "auth-app", `${origin}/`, registrationRef])}`,
		))
			facts.push(event);
		expect(facts.map((event) => event.type)).toEqual([
			"authmd.AgentRegistered",
			"authmd.ClaimInitiated",
			"authmd.PrincipalClaimed",
			"authmd.CredentialsRotated",
			"authmd.CredentialsRotated",
			"authmd.CredentialsRotated",
			"authmd.PrincipalRevoked",
		]);
		for (const secret of [claimToken, userCode, ...assertions, ...issuedTokens])
			expect(JSON.stringify(facts)).not.toContain(secret);
		for (const secret of [claimToken, ...assertions, ...issuedTokens])
			expect(publicOutput).not.toContain(secret);
		for (const output of outputs) {
			const value = JSON.parse(output);
			expect(isJsonObject(value)).toBe(true);
		}
	} finally {
		runtime.store.close();
		if (priorHome === undefined) delete process.env.HOBO_HOME;
		else process.env.HOBO_HOME = priorHome;
		if (priorProject === undefined) delete process.env.HOBO_PROJECT;
		else process.env.HOBO_PROJECT = priorProject;
		if (priorTenant === undefined) delete process.env.HOBO_TENANT;
		else process.env.HOBO_TENANT = priorTenant;
		await fixture.close();
		await rm(home, { recursive: true, force: true });
	}
}, 300_000);
