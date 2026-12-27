import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { create, fromBinary, toBinary, toJsonString } from "@bufbuild/protobuf";
import {
	CredentialResponseSchema,
	DiscoverySchema,
	EnrollmentResponseSchema,
	type FleetClient,
	KeyBundleSchema,
	MemberRecordSchema,
	PersonCredentialSchema,
	SandboxTier,
	type SignedEnvelope,
	SignedEnvelopeSchema,
	TrustRecordSchema,
	WitnessedEnvelopeSchema,
} from "@hobo/fleet-core";
import {
	createMemoryKeyStore,
	parsePublicJwk,
	verifyEnvelope,
} from "@hobo/fleet-core/keys";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FLEET_HELP, runFleetCommand } from "../src/fleet-command.js";
import {
	deleteEnrollment,
	deletePerson,
	hoboFleetHome,
	newSignInKey,
	readEnrollment,
	readPerson,
	saveEnrollment,
	savePerson,
} from "../src/fleet-home.js";
import {
	decodeSeed,
	encodePublic,
	encodeSeed,
	publicOfSeed,
} from "../src/fleet-nkeys.js";
import {
	activeSeed,
	createFleetRuntime,
	deviceCredentials,
	journalEvents,
	keyStoreFor,
	provisionWith,
	rotateKeyWith,
	rotationBundle,
	sandboxCap,
	serviceDefinitionPath,
	transportOrder,
} from "../src/fleet-runtime.js";
import { isJsonString } from "../src/json.js";
import { recordingClient } from "./support/fleet-fakes.js";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function temporary(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), "hobo-fleet-runtime-"));
	directories.push(path);
	return path;
}

const quiet = () => undefined;

describe("settings from the environment", () => {
	it("chooses the key store", () => {
		expect(keyStoreFor({ HOBO_FLEET_HOME: "/tmp/x" }).ok).toBe(true);
		expect(
			keyStoreFor({
				HOBO_FLEET_KEYSTORE: "external-signer:/usr/bin/signer --x",
			}).ok,
		).toBe(true);
		expect(keyStoreFor({ HOBO_FLEET_KEYSTORE: "external-signer:" }).ok).toBe(
			false,
		);
		expect(keyStoreFor({ HOBO_FLEET_KEYSTORE: "vault" }).ok).toBe(false);
	});

	it("caps the sandbox tier and orders the transports", () => {
		expect(sandboxCap({ HOBO_FLEET_SANDBOX: "s2" })).toBe(
			SandboxTier.S2_USER_KERNEL,
		);
		expect(sandboxCap({ HOBO_FLEET_SANDBOX: "S1" })).toBe(
			SandboxTier.S1_CONTAINER,
		);
		expect(sandboxCap({ HOBO_FLEET_SANDBOX: "S3" })).toBe(
			SandboxTier.S3_MICROVM,
		);
		expect(sandboxCap({})).toBeUndefined();
		expect(transportOrder({})).toEqual(["p2p", "overlay", "bus-relay"]);
		expect(
			transportOrder({
				HOBO_FLEET_TRANSPORTS: "bus-relay, carrier-pigeon,p2p",
			}),
		).toEqual(["bus-relay", "p2p"]);
	});

	it("refuses a sign-in key that would be kept inside a git checkout", async () => {
		const checkout = await temporary();
		await mkdir(join(checkout, ".git"));
		const runtime = createFleetRuntime({
			env: { HOBO_HOME: join(checkout, "state") },
			progress: quiet,
		});
		const made = await runtime.io.newSignInKey();
		expect(made).toMatchObject({
			ok: false,
			error: { code: "unavailable" },
		});
		expect(!made.ok && made.error.message).toContain(
			"is inside the git checkout",
		);
	});

	it("names the home only when a command needs it, so help works with an unusable one", async () => {
		const env = { HOBO_HOME: "relative" };
		const runtime = createFleetRuntime({ env, progress: quiet });
		expect(await runFleetCommand(["--help"], runtime)).toMatchObject({
			message: FLEET_HELP,
		});
		await expect(runFleetCommand(["logout"], runtime)).rejects.toThrow(
			"HOBO_HOME must be an absolute path",
		);
	});

	it("names the home and the service definition paths", () => {
		expect(hoboFleetHome({ HOBO_FLEET_HOME: "/x" })).toBe("/x");
		expect(
			hoboFleetHome({ HOBO_FLEET_HOME: "/x", HOBO_HOME: "/srv/hobo" }),
		).toBe("/x");
		expect(hoboFleetHome({ HOBO_HOME: "/srv/hobo", HOME: "/h" })).toBe(
			join("/srv/hobo", "fleet"),
		);
		expect(hoboFleetHome({ HOME: "/h" })).toBe(join("/h", ".hobo", "fleet"));
		expect(serviceDefinitionPath("linux", { HOME: "/h" })).toBe(
			"/h/.config/systemd/user/hobo-fleet.service",
		);
		expect(serviceDefinitionPath("darwin", { HOME: "/h" })).toBe(
			"/h/Library/LaunchAgents/dev.hobo.fleet.plist",
		);
		expect(serviceDefinitionPath("win32", { HOME: "/h" })).toContain(
			"hobo-fleet.xml",
		);
		expect(serviceDefinitionPath("aix", { HOME: "/h" })).toBeUndefined();
	});
});

describe("the person and enrollment files", () => {
	it("round-trips the person token with its key, privately, and forgets it on logout", async () => {
		const home = await temporary();
		expect(await readPerson(home)).toBeUndefined();
		const key = newSignInKey();
		await savePerson(
			home,
			create(PersonCredentialSchema, {
				token: "tok",
				expiresAt: "2999-01-01T00:00:00.000Z",
				principal: "user:ada",
				tenant: "acme",
			}),
			key,
		);
		expect((await stat(join(home, "person.json"))).mode & 0o077).toBe(0);
		const person = await readPerson(home);
		expect(person?.token).toBe("tok");
		expect(person?.key.thumbprint).toBe(key.thumbprint);
		const signature = await person?.key.signer.sign(new Uint8Array([1]));
		expect(signature?.length).toBe(64);
		await deletePerson(home);
		expect(await readPerson(home)).toBeUndefined();
	});

	it("refuses to save a key it did not make, and reads a damaged file as none", async () => {
		const home = await temporary();
		const key = newSignInKey();
		await expect(
			savePerson(home, create(PersonCredentialSchema, {}), { ...key }),
		).rejects.toThrow("only a sign-in key");
		await writeFile(join(home, "person.json"), "{nope");
		expect(await readPerson(home)).toBeUndefined();
		await writeFile(
			join(home, "person.json"),
			'{"token":"t","key":"AAAA","principal":"p","tenant":"t"}',
		);
		expect(await readPerson(home)).toBeUndefined();
	});

	it("round-trips the enrollment and refuses a missing or damaged one", async () => {
		const home = await temporary();
		expect((await readEnrollment(home)).ok).toBe(false);
		await saveEnrollment(home, {
			memberId: "m_1",
			tenant: "acme",
			discovery: create(DiscoverySchema, {
				tenant: "acme",
				relayUrls: ["https://r"],
			}),
		});
		const read = await readEnrollment(home);
		expect(read.ok && read.value.discovery.relayUrls).toEqual(["https://r"]);
		await writeFile(join(home, "enrollment.json"), '{"memberId":1}');
		expect((await readEnrollment(home)).ok).toBe(false);
		await deleteEnrollment(home);
		expect((await readEnrollment(home)).ok).toBe(false);
	});
});

describe("nkeys", () => {
	it("encodes account and curve seeds and their public keys", () => {
		const seed = new Uint8Array(32).fill(7);
		const account = encodeSeed("account", seed);
		expect(account.startsWith("SA")).toBe(true);
		expect(publicOfSeed(account)).toBe(encodePublic("account", seed));
		expect(encodePublic("account", seed).startsWith("A")).toBe(true);
		const curve = encodeSeed("curve", seed);
		expect(curve.startsWith("SX")).toBe(true);
		expect(publicOfSeed(curve)?.startsWith("X")).toBe(true);
		expect(decodeSeed(account)?.seed).toEqual(seed);
		expect(decodeSeed(`${account.slice(0, -1)}A`)).toBeUndefined();
		expect(decodeSeed("not base32!")).toBeUndefined();
		expect(publicOfSeed("SA")).toBeUndefined();
	});
});

describe("ops provision", () => {
	const config = JSON.stringify({
		tenant: "acme",
		natsUrls: ["nats://n:4222"],
	});

	const seedOf = (byte: number) =>
		encodeSeed("account", new Uint8Array(32).fill(byte));
	const publicOf = (byte: number) => publicOfSeed(seedOf(byte)) ?? "";
	const keySlot = (which: string, bytes: readonly number[], active = 1) =>
		JSON.stringify({
			v: 1,
			active: `${which}#${active}`,
			keys: bytes.map((byte, index) => ({
				kid: `${which}#${index + 1}`,
				seed: seedOf(byte),
				publicKey: publicOf(byte),
			})),
		});
	const xkeySeed = encodeSeed("curve", new Uint8Array(32).fill(6));
	const provisioned = {
		accountPublicKey: "AACC",
		staticCredentials: {
			authority: "a",
			witness: "w",
			provisioner: "p",
			sentinel: "s",
		},
		scopedSeeds: {
			observer: seedOf(2),
			executor: seedOf(3),
			dispatcher: seedOf(4),
		},
		calloutSeeds: { xkeySeed, accountSigningSeed: seedOf(5) },
		signingKeys: {
			account: [publicOf(5)],
			scoped: {
				observer: [publicOf(2)],
				executor: [publicOf(3)],
				dispatcher: [publicOf(4)],
			},
		},
	};
	const ceremony = async () => {
		const secrets = createMemorySecretsPort();
		await secrets.put(
			"hobo-fleet/acme/operator-signing",
			keySlot("operator-signing", [1]),
		);
		const read = async (name: string) => {
			const value = await secrets.access(`hobo-fleet/acme/${name}`);
			return value.status === "ok" ? value.material : undefined;
		};
		return { secrets, read };
	};

	it("stores the static users, the key slots and the xkey the account names", async () => {
		const { secrets, read } = await ceremony();
		const seen: string[] = [];
		const result = await provisionWith({
			configText: config,
			secrets,
			replicas: 3,
			provision: async (input) => {
				seen.push(
					`${input.tenant}:${input.replicas}:${input.operatorSigningSeed === seedOf(1)}`,
				);
				return provisioned;
			},
		});
		expect(result.ok).toBe(true);
		expect(seen).toEqual(["acme:3:true"]);
		expect(await read("nats-authority")).toBe("a");
		expect(await read("nats-sentinel")).toBe("s");
		expect(await read("account-signing")).toBe(keySlot("account-signing", [5]));
		expect(await read("scoped-executor")).toBe(keySlot("scoped-executor", [3]));
		expect(await read("callout-xkey")).toBe(xkeySeed);
	});

	it.each(["tenant/callout", ""])(
		"writes the xkey where the authority reads it for override %j",
		async (calloutXkeySecret) => {
			const { secrets, read } = await ceremony();
			const result = await provisionWith({
				configText: JSON.stringify({
					tenant: "acme",
					natsUrls: ["nats://n:4222"],
					calloutXkeySecret,
				}),
				secrets,
				replicas: 1,
				provision: async () => provisioned,
			});
			const target = calloutXkeySecret || "hobo-fleet/acme/callout-xkey";
			expect(result.ok && result.value).toContain(target);
			const stored = await secrets.access(target);
			expect(stored.status === "ok" && stored.material === xkeySeed).toBe(true);
			if (calloutXkeySecret) expect(await read("callout-xkey")).toBeUndefined();
		},
	);

	it("writes each static user to the configured secret and leaves the defaults alone", async () => {
		const { secrets, read } = await ceremony();
		const result = await provisionWith({
			configText: JSON.stringify({
				tenant: "acme",
				natsUrls: ["nats://n:4222"],
				natsCredentialsSecret: "custom/authority",
				natsSentinelCredentialsSecret: "custom/sentinel",
				witnessNatsCredentialsSecret: "custom/witness",
			}),
			secrets,
			replicas: 1,
			provision: async () => provisioned,
		});
		for (const user of ["authority", "sentinel", "witness"] as const) {
			const target = `custom/${user}`;
			expect(result.ok && result.value).toContain(target);
			const stored = await secrets.access(target);
			expect(stored.status === "ok" && stored.material).toBe(
				provisioned.staticCredentials[user],
			);
			expect(await read(`nats-${user}`)).toBeUndefined();
		}
		expect(await read("nats-provisioner")).toBe("p");
	});

	it.each(["account-signing", "rotation/scoped-observer"])(
		"rejects secret paths overlapping %s before publishing",
		async (reserved) => {
			const { secrets } = await ceremony();
			const result = await provisionWith({
				configText: JSON.stringify({
					tenant: "acme",
					natsUrls: ["nats://n:4222"],
					calloutXkeySecret: `hobo-fleet/acme/${reserved}`,
				}),
				secrets,
				replicas: 1,
				provision: async () => provisioned,
			});
			expect(!result.ok && result.error.code).toBe("invalid-request");
		},
	);

	it("replaces an xkey and a slot the account does not name and keeps a rotated slot", async () => {
		const { secrets, read } = await ceremony();
		const rotated = keySlot("scoped-observer", [2, 8], 2);
		await secrets.put("hobo-fleet/acme/scoped-observer", rotated);
		await secrets.put(
			"hobo-fleet/acme/scoped-executor",
			keySlot("scoped-executor", [9]),
		);
		await secrets.put(
			"hobo-fleet/acme/callout-xkey",
			encodeSeed("curve", new Uint8Array(32).fill(7)),
		);
		const result = await provisionWith({
			configText: config,
			secrets,
			replicas: 1,
			provision: async () => ({
				...provisioned,
				signingKeys: {
					...provisioned.signingKeys,
					scoped: {
						...provisioned.signingKeys.scoped,
						observer: [publicOf(8)],
					},
				},
			}),
		});
		expect(result.ok).toBe(true);
		expect(await read("scoped-observer")).toBe(rotated);
		expect(await read("scoped-executor")).toBe(keySlot("scoped-executor", [3]));
		expect(await read("callout-xkey")).toBe(xkeySeed);
	});

	it("names the slot to restore when the account lists only keys it does not hold", async () => {
		const { secrets, read } = await ceremony();
		const result = await provisionWith({
			configText: config,
			secrets,
			replicas: 1,
			provision: async () => ({
				...provisioned,
				signingKeys: { ...provisioned.signingKeys, account: [publicOf(8)] },
			}),
		});
		expect(!result.ok && result.error.message).toContain(
			"hobo-fleet/acme/account-signing; restore that slot",
		);
		expect(await read("account-signing")).toBeUndefined();
	});

	const added = async () => ({
		ok: true as const,
		value: { reached: "add" as const },
	});
	const progress = (oldKid: string, newKid: string) =>
		JSON.stringify({ v: 1, reached: "add", oldKid, newKid });

	it("does not publish on an unrelated failure", async () => {
		const { secrets } = await ceremony();
		const failed = {
			ok: false,
			error: { code: "unavailable", message: "service down" },
		} as const;
		const publish = vi.fn(async () => failed);
		const result = await rotateKeyWith({
			configText: config,
			secrets,
			which: "scoped-observer",
			rotate: async () => failed,
			publish,
		});
		expect(result).toEqual(failed);
		expect(publish).not.toHaveBeenCalled();
	});

	it("publishes a rotated account key through publishAccountSigningKeys when the rotation cannot", async () => {
		const secrets = createMemorySecretsPort();
		const operator = seedOf(1);
		for (const [name, bytes] of [
			["operator-signing", [1]],
			["account-signing", [6]],
			["scoped-executor", [4]],
			["scoped-dispatcher", [5]],
		] as const)
			await secrets.put(`hobo-fleet/acme/${name}`, keySlot(name, bytes));
		await secrets.put(
			"hobo-fleet/acme/scoped-observer",
			keySlot("scoped-observer", [8, 2, 3], 2),
		);
		await secrets.put(
			"hobo-fleet/acme/rotation/scoped-observer",
			progress("scoped-observer#2", "scoped-observer#3"),
		);
		const published: unknown[] = [];
		const unpublished = async () => ({
			ok: false as const,
			error: {
				code: "unavailable" as const,
				message: "the key is added but not yet published",
			},
		});
		const result = await rotateKeyWith({
			configText: config,
			secrets,
			which: "scoped-observer",
			rotate: added,
			publish: async (input) => {
				published.push({
					servers: input.servers,
					tenant: input.tenant,
					operator: input.operatorSigningSeed === operator,
					rotateOnly: input.rotateOnly,
					signingKeys: input.signingKeys,
				});
				return { ok: true, value: { accountPublicKey: "AACC" } };
			},
		});
		const key = (byte: number) =>
			publicOfSeed(encodeSeed("account", new Uint8Array(32).fill(byte)));
		expect(published).toEqual([
			{
				servers: ["nats://n:4222"],
				tenant: "acme",
				operator: true,
				rotateOnly: "observer",
				signingKeys: {
					account: [key(6)],
					scoped: {
						observer: [key(2), key(3)],
						executor: [key(4)],
						dispatcher: [key(5)],
					},
				},
			},
		]);
		expect(!result.ok && result.error.message).toContain(
			"published through publishAccountSigningKeys",
		);
		const done = await rotateKeyWith({
			configText: config,
			secrets,
			which: "account-signing",
			rotate: async () => ({ ok: true, value: { reached: "done" } }),
			publish: async () => {
				throw new Error("not reached");
			},
		});
		expect(done).toEqual({ ok: true, value: { reached: "done" } });
		const witness = await rotateKeyWith({
			configText: config,
			secrets,
			which: "witness",
			rotate: unpublished,
			publish: async () => {
				throw new Error("not reached");
			},
		});
		expect(!witness.ok && witness.error.message).toBe(
			"the key is added but not yet published",
		);
	});

	it("names the slot a NATS rotation cannot publish without", async () => {
		const secrets = createMemorySecretsPort();
		const result = await rotateKeyWith({
			configText: config,
			secrets,
			which: "account-signing",
			rotate: added,
			publish: async () => {
				throw new Error("not reached");
			},
		});
		expect(!result.ok && result.error.message).toContain(
			"hobo-fleet/acme/operator-signing",
		);
	});

	it("publishes nothing when any slot it needs is refused or is not a key slot", async () => {
		const slot = JSON.stringify({
			v: 1,
			active: "k",
			keys: [
				{ kid: "k", seed: "S", publicKey: "P" },
				{ kid: "n", seed: "T", publicKey: "Q" },
			],
		});
		const names = [
			"operator-signing",
			"rotation/account-signing",
			"account-signing",
			"scoped-observer",
			"scoped-executor",
			"scoped-dispatcher",
		];
		const unpublished = {
			ok: false,
			error: { code: "unavailable", message: "not published" },
		} as const;
		const rotated = async (
			secrets: ReturnType<typeof createMemorySecretsPort>,
			configText = config,
		) => {
			const publish = vi.fn(async () => unpublished);
			const result = await rotateKeyWith({
				configText,
				secrets,
				which: "account-signing",
				rotate: added,
				publish,
			});
			expect(result.ok).toBe(false);
			return publish.mock.calls.length;
		};
		const stored = async (absent?: string) => {
			const secrets = createMemorySecretsPort();
			for (const name of names)
				if (name !== absent)
					await secrets.put(
						`hobo-fleet/acme/${name}`,
						name === "rotation/account-signing" ? progress("k", "n") : slot,
					);
			return secrets;
		};
		expect(await rotated(await stored())).toBe(1);
		expect(await rotated(await stored(), "[")).toBe(0);
		for (const name of names) {
			expect(await rotated(await stored(name)), `${name} absent`).toBe(0);
			const sealed = await stored();
			const closed: typeof sealed = {
				...sealed,
				access: async (asked, ...rest) =>
					asked.endsWith(name)
						? {
								status: "denied",
								code: "access-denied",
								reason: "sealed",
							}
						: sealed.access(asked, ...rest),
			};
			expect(await rotated(closed), `${name} refused`).toBe(0);
			for (const damaged of ["{}", "nope"]) {
				const secrets = await stored();
				await secrets.put(`hobo-fleet/acme/${name}`, damaged);
				expect(await rotated(secrets), `${name} ${damaged}`).toBe(0);
			}
		}
	});

	it("refuses without the ceremony's key, a tenant or servers, and reports a failed provision", async () => {
		const secrets = createMemorySecretsPort();
		const fail = async () => {
			throw new Error("nats down");
		};
		const noKey = await provisionWith({
			configText: config,
			secrets,
			replicas: 1,
			provision: fail,
		});
		expect(!noKey.ok && noKey.error.message).toContain("ops ceremony");
		expect(
			(
				await provisionWith({
					configText: "{}",
					secrets,
					replicas: 1,
					provision: fail,
				})
			).ok,
		).toBe(false);
		expect(
			(
				await provisionWith({
					configText: "[",
					secrets,
					replicas: 1,
					provision: fail,
				})
			).ok,
		).toBe(false);
		expect(
			(
				await provisionWith({
					configText: '{"tenant":"acme"}',
					secrets,
					replicas: 1,
					provision: fail,
				})
			).ok,
		).toBe(false);
		await secrets.put(
			"hobo-fleet/acme/operator-signing",
			JSON.stringify({
				v: 1,
				active: "k",
				keys: [{ kid: "k", seed: "S", publicKey: "O" }],
			}),
		);
		const failed = await provisionWith({
			configText: config,
			secrets,
			replicas: 1,
			provision: fail,
		});
		expect(!failed.ok && failed.error.message).toContain("nats down");
		for (const sealed of [
			"operator-signing",
			"account-signing",
			"scoped-executor",
		]) {
			const closed = await provisionWith({
				configText: config,
				secrets: {
					...secrets,
					access: async (name) =>
						name.endsWith(sealed)
							? { status: "denied", code: "access-denied", reason: "sealed" }
							: secrets.access(name),
				},
				replicas: 1,
				provision: async () => provisioned,
			});
			expect(!closed.ok && closed.error.message).toContain(
				`${sealed}: access-denied`,
			);
		}
	});

	it("reads the active seed of a slot", () => {
		expect(
			activeSeed(
				'{"v":1,"active":"b","keys":[{"kid":"a","seed":"x"},{"kid":"b","seed":"y"}]}',
			),
		).toBe("y");
		expect(activeSeed('{"v":1,"active":"c","keys":[]}')).toBeUndefined();
		expect(activeSeed("nope")).toBeUndefined();
	});
});

describe("the device credentials protocol", () => {
	it("writes the nonce before asking and the new generation after", async () => {
		const store = createMemoryKeyStore();
		const calls: string[] = [];
		const base = recordingClient(calls, { pollPending: 0, failures: {} });
		const client: FleetClient = {
			...base,
			credentials: async (request) => {
				const state = await store.readState();
				expect(state.pendingRefreshNonce).toEqual(request.request.refreshNonce);
				return {
					ok: true,
					value: create(CredentialResponseSchema, {
						svid: "svid-1",
						generation: 5,
					}),
				};
			},
		};
		const answer = await deviceCredentials(store, () => client);
		expect(answer.ok && answer.value.svid).toBe("svid-1");
		const state = await store.readState();
		expect(state.generation).toBe(5);
		expect(state.pendingRefreshNonce).toBeUndefined();
	});

	it("keeps the nonce when the authority refuses, so a retry reuses it", async () => {
		const store = createMemoryKeyStore();
		const calls: string[] = [];
		const client = recordingClient(calls, {
			pollPending: 0,
			failures: { credentials: { code: "unavailable", message: "down" } },
		});
		expect((await deviceCredentials(store, () => client)).ok).toBe(false);
		const first = (await store.readState()).pendingRefreshNonce;
		expect(first).toBeDefined();
		await deviceCredentials(store, () => client);
		expect((await store.readState()).pendingRefreshNonce).toEqual(first);
	});

	it("signs the next key bundle with the identity key", async () => {
		const keys = await createMemoryKeyStore().open();
		const envelope = await rotationBundle(
			keys,
			4,
			Date.parse("2026-11-13T00:00:00Z"),
			3_600_000,
		);
		const jwk = parsePublicJwk(keys.identityJwk);
		expect(
			jwk.ok && verifyEnvelope(envelope, "hobo-fleet/key-bundle/v1", jwk.value),
		).toBe(true);
		const bundle = fromBinary(KeyBundleSchema, envelope.payload);
		expect(bundle.sequence).toBe(4);
		expect(bundle.keys.map((key) => key.keyId)).toEqual([
			`${keys.memberId}#sign`,
			`${keys.memberId}#seal`,
		]);
		expect(bundle.notAfter).toBe("2026-11-13T01:00:00.000Z");
	});
});

describe("audit journal files", () => {
	it("reads an exported journal as event envelopes", () => {
		const events = journalEvents(
			JSON.stringify([
				{
					id: "e1",
					type: "fleet.TrustRotated",
					v: 1,
					streamId: "fleet-trust",
					seq: 1,
					ts: "2026-11-13T00:00:00.000Z",
					actor: { kind: "service", id: "authority" },
					tenant: "acme",
					data: { record: "", sequence: 2 },
				},
			]),
		);
		expect(events[0]?.type).toBe("fleet.TrustRotated");
		expect(() => journalEvents("{}")).toThrow("not a JSON array");
	});
});

describe("the runtime", () => {
	it("refuses clients without an authority URL or a sign-in", async () => {
		const home = await temporary();
		const none = createFleetRuntime({
			env: { HOBO_FLEET_HOME: home },
			progress: quiet,
		});
		const refused = await none.client({ kind: "none" });
		expect(!refused.ok && refused.error.message).toContain(
			"HOBO_FLEET_AUTHORITY_URL",
		);
		const runtime = createFleetRuntime({
			env: {
				HOBO_FLEET_HOME: home,
				HOBO_FLEET_AUTHORITY_URL: "https://fleet.test",
			},
			progress: quiet,
		});
		expect((await runtime.client({ kind: "none" })).ok).toBe(true);
		const key = newSignInKey();
		expect(
			(
				await runtime.client({
					kind: "sign-in",
					signer: key.signer,
					publicJwk: key.publicJwk,
				})
			).ok,
		).toBe(true);
		const person = await runtime.client({ kind: "person" });
		expect(!person.ok && person.error.code).toBe("unauthenticated");
		await savePerson(
			home,
			create(PersonCredentialSchema, {
				token: "t",
				principal: "p",
				tenant: "acme",
			}),
			key,
		);
		expect((await runtime.client({ kind: "person" })).ok).toBe(true);
	});

	it("asks for device credentials through the SIGN key before a device call", async () => {
		const home = await temporary();
		const requests: string[] = [];
		const runtime = createFleetRuntime({
			env: {
				HOBO_FLEET_HOME: home,
				HOBO_FLEET_AUTHORITY_URL: "https://fleet.test",
			},
			progress: quiet,
			fetch: async (input, init) => {
				requests.push(
					`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`,
				);
				return Response.json(
					{ code: "member-unknown", message: "who" },
					{ status: 404 },
				);
			},
		});
		const device = await runtime.client({ kind: "device" });
		expect(device.ok).toBe(false);
		expect(requests[0]).toMatch(/^POST \/v1\/fleet\/members\/.+\/credentials$/);
	});

	it("generates, loads and deletes this device's keys", async () => {
		const home = await temporary();
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: home },
			progress: quiet,
		});
		const keys = await runtime.local.generateKeys();
		expect(keys.ok).toBe(true);
		const loaded = await runtime.local.loadKeyStore();
		expect(loaded.ok && keys.ok && loaded.value).toBe(
			`member ${keys.ok ? keys.value.memberId : ""}`,
		);
		const member = await runtime.io.deviceMemberId();
		expect(member.ok && keys.ok && member.value === keys.value.memberId).toBe(
			true,
		);
		await runtime.local.deleteKeys();
		await runtime.local.deletePersonToken();
	});

	it("installs nothing for status and uninstall when no definition exists", async () => {
		const home = await temporary();
		const runtime = createFleetRuntime({
			env: {
				HOBO_FLEET_HOME: home,
				HOME: home,
				XDG_CONFIG_HOME: join(home, "config"),
			},
			progress: quiet,
		});
		if (process.platform !== "linux") return;
		const path =
			serviceDefinitionPath("linux", {
				HOME: home,
				XDG_CONFIG_HOME: join(home, "config"),
			}) ?? "";
		expect(await runtime.local.installService("status")).toEqual({
			ok: true,
			value: "Not installed.",
		});
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, "[Unit]\n");
		expect(await runtime.local.installService("status")).toEqual({
			ok: true,
			value: `Installed at ${path}.`,
		});
		const removed = await runtime.local.installService("uninstall");
		expect(removed.ok && removed.value).toContain("Removed");
		expect(await runtime.local.installService("uninstall")).toEqual({
			ok: true,
			value: "Not installed.",
		});
	});

	it("checks the bus by connecting to the first discovered server", async () => {
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: await temporary() },
			progress: quiet,
		});
		const server = createServer((socket) => socket.end());
		await new Promise<void>((done) =>
			server.listen(0, "127.0.0.1", () => done()),
		);
		const address = server.address();
		const port = address !== null && !isJsonString(address) ? address.port : 0;
		const reachable = await runtime.local.busConnect(
			create(DiscoverySchema, { natsUrls: [`nats://127.0.0.1:${port}`] }),
		);
		expect(reachable.ok).toBe(true);
		await new Promise<void>((done) => server.close(() => done()));
		const closed = await runtime.local.busConnect(
			create(DiscoverySchema, { natsUrls: [`nats://127.0.0.1:${port}`] }),
		);
		expect(!closed.ok && closed.error.message).toContain("ECONNREFUSED");
		expect(
			(await runtime.local.busConnect(create(DiscoverySchema, {}))).ok,
		).toBe(false);
		expect(
			(
				await runtime.local.busConnect(
					create(DiscoverySchema, { natsUrls: ["::"] }),
				)
			).ok,
		).toBe(false);
	});

	it("verifies the audit chain only against a trust record it has", async () => {
		const home = await temporary();
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: home },
			progress: quiet,
		});
		const missing = await runtime.local.verifyAuditChain([], [], {});
		expect(!missing.ok && missing.error.message).toContain("--trust");
		const trustFile = join(home, "trust.json");
		const record = create(TrustRecordSchema, { tenant: "acme", sequence: 1 });
		await writeFile(
			trustFile,
			toJsonString(
				WitnessedEnvelopeSchema,
				create(WitnessedEnvelopeSchema, {
					authority: create(SignedEnvelopeSchema, {
						payload: toBinary(TrustRecordSchema, record),
					}),
				}),
			),
		);
		const empty = await runtime.local.verifyAuditChain([], [], { trustFile });
		expect(empty).toEqual({ ok: true, value: { entries: 0, finalThrough: 0 } });
	});

	it("reads secrets from files, writes text, and saves an enrollment", async () => {
		const home = await temporary();
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: home, HOBO_FLEET_TENANT: "acme" },
			progress: quiet,
		});
		await writeFile(join(home, "token"), "hft_secret\n");
		expect(await runtime.io.readSecret(join(home, "token"))).toBe("hft_secret");
		await runtime.io.writeText(join(home, "out.txt"), "hello");
		expect(await runtime.io.readText(join(home, "out.txt"))).toBe("hello");
		expect(runtime.io.tenant()).toBe("acme");
		const member: SignedEnvelope = create(SignedEnvelopeSchema, {
			payload: toBinary(
				MemberRecordSchema,
				create(MemberRecordSchema, {
					memberId: "m_1",
					tenant: "acme",
					displayName: "box",
				}),
			),
		});
		const saved = await runtime.io.saveEnrollment(
			create(EnrollmentResponseSchema, {
				memberRecord: member,
				discovery: create(DiscoverySchema, { tenant: "acme" }),
			}),
		);
		expect(saved.ok).toBe(true);
		expect(
			JSON.parse(await readFile(join(home, "enrollment.json"), "utf8"))
				.memberId,
		).toBe("m_1");
		expect(
			(await runtime.io.saveEnrollment(create(EnrollmentResponseSchema, {})))
				.ok,
		).toBe(false);
	});

	it("reads a secret and a batch from standard input, and writes output unchanged", async () => {
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: await temporary() },
			progress: quiet,
		});
		const input = vi.spyOn(process, "stdin", "get");
		const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		try {
			const piped = (...chunks: readonly (string | Uint8Array)[]) => {
				const stream = new PassThrough();
				for (const chunk of chunks) stream.write(chunk);
				stream.end();
				input.mockReturnValue(stream as never);
			};
			piped("hft_", "secret\n");
			expect(await runtime.io.readSecret("-")).toBe("hft_secret");
			const bytes = new Uint8Array([0, 255, 10]);
			piped(bytes);
			expect(await runtime.io.readStdin()).toEqual(bytes);
			await runtime.io.writeStdout(bytes);
			expect(output).toHaveBeenCalledWith(bytes);
		} finally {
			input.mockRestore();
			output.mockRestore();
		}
	});

	it("receives the sign-in redirect on its loopback address", async () => {
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: await temporary() },
			progress: quiet,
		});
		const loopback = await runtime.io.loopback();
		expect(loopback.redirectUri).toMatch(
			/^http:\/\/127\.0\.0\.1:\d+\/callback$/,
		);
		const answer = await fetch(`${loopback.redirectUri}?state=s1&code=c1`);
		expect(answer.status).toBe(200);
		expect(await loopback.result).toEqual({ state: "s1", code: "c1" });
		loopback.close();
	});

	it("refuses the operations without a secret store adapter", async () => {
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: await temporary() },
			progress: quiet,
		});
		for (const result of [
			await runtime.local.runCeremony("fleet.json"),
			await runtime.local.rotateKey("fleet.json", "witness"),
			await runtime.local.backup("fleet.json", "a"),
			await runtime.local.restore("fleet.json", "a"),
			await runtime.local.provisionTopology({
				configPath: "fleet.json",
				replicas: 1,
			}),
		])
			expect(!result.ok && result.error.code).toBe("unavailable");
	});

	it("runs the operations with the secret store it is given", async () => {
		const home = await temporary();
		const configPath = join(home, "fleet.json");
		await writeFile(
			configPath,
			JSON.stringify({ tenant: "acme", dataDir: join(home, "data") }),
		);
		const secrets = createMemorySecretsPort();
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: home },
			progress: quiet,
			openSecrets: async () => ({ ok: true, value: secrets }),
			log: quiet,
		});
		const ceremony = await runtime.local.runCeremony(configPath);
		expect(ceremony.ok && ceremony.value.shares).toHaveLength(2);
		const provision = await runtime.local.provisionTopology({
			configPath,
			replicas: 1,
		});
		expect(!provision.ok && provision.error.message).toContain("natsUrls");
		expect((await runtime.local.rotateKey(configPath, "witness")).ok).toBe(
			false,
		);
	});

	it("signs a person in with a key of their own that the next command reuses", async () => {
		const home = await temporary();
		const runtime = createFleetRuntime({
			env: { HOBO_FLEET_HOME: home },
			progress: quiet,
		});
		const key = await runtime.io.newSignInKey();
		if (!key.ok) throw new Error(key.error.message);
		await runtime.io.savePerson(
			create(PersonCredentialSchema, {
				token: "person-token",
				principal: "user:ada",
				tenant: "acme",
			}),
			key.value,
		);
		const person = await readPerson(home);
		expect(person?.token).toBe("person-token");
		await runtime.local.deletePersonToken();
		expect(await readPerson(home)).toBeUndefined();
	});
});
