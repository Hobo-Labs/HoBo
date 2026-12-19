import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createUpstashBlobCredentials,
	upstashBlobFailureDomains,
} from "../src/blob-credentials.js";

const account = "0123456789abcdef0123456789abcdef";
const bucket = "12345678-1234-1234-1234-123456789abc";
const now = 1_800_000_000_000;
const CREDENTIALS_URL = "https://blob.upstash.io/v1/credentials";

const BLOB_CREDENTIALS_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-upstash-blob-credentials.pact.json",
		import.meta.url,
	),
);
const BLOB_CREDENTIALS_PACT = parsePactDocument(
	JSON.parse(readFileSync(BLOB_CREDENTIALS_PACT_PATH, "utf8")),
	BLOB_CREDENTIALS_PACT_PATH,
);

const REFRESH_LIFECYCLE: PactLifecycle = {
	initial: "unminted",
	created: "minted",
	creates: ["POST /v1/credentials"],
	answers: {
		minted: {
			"POST /v1/credentials": "mint a refreshed private bucket session",
		},
	},
	transitions: { "POST /v1/credentials": "minted" },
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
		BLOB_CREDENTIALS_PACT,
		lifecycle ? { lifecycle } : {},
	);
	worlds.push(world);
	return world;
}

type FixtureOptions = Readonly<{
	revalidateAfterResponse?: boolean;
	token?: string;
	lifecycle?: PactLifecycle;
	transport?: HttpTransport;
}>;

function fixture(options: FixtureOptions = {}) {
	let clock = now;
	let token = options.token ?? "credential_token_1";
	let reservations = 0;
	let deny = false;
	let rejectGuard = false;
	let intercept: (() => Promise<void>) | undefined;
	const world = pactWorld(options.lifecycle);
	const provider = options.transport ?? world.transport;
	const transport: HttpTransport = async (request) => {
		expect(request.url).toBe(CREDENTIALS_URL);
		await intercept?.();
		return provider(request);
	};
	const cache = createUpstashBlobCredentials({
		upstashAccountId: "upstash-account",
		bucketId: bucket,
		r2AccountId: account,
		resolveToken: async () => token,
		transport,
		now: () => clock,
		reserveMint: async () => {
			reservations++;
			if (deny) throw new Error("quota denied");
			const guard = async () => {
				if (rejectGuard) throw new Error("sensitive-admission-detail");
			};
			return {
				claim: guard,
				revalidate: options.revalidateAfterResponse ? guard : async () => {},
			};
		},
	});
	return {
		cache,
		world,
		requests: () => world.calls.length,
		reservations: () => reservations,
		setToken(value: string) {
			token = value;
		},
		setClock(value: number) {
			clock = value;
		},
		setIntercept(value: typeof intercept) {
			intercept = value;
		},
		deny() {
			deny = true;
		},
		rejectGuard() {
			rejectGuard = true;
		},
	};
}

const sessionOutsideTheContract =
	(change: Readonly<Record<string, string>>): HttpTransport =>
	async () => ({
		status: 200,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			endpoint: `https://${account}.r2.cloudflarestorage.com`,
			bucket,
			region: "auto",
			visibility: "private",
			accessKeyId: "access",
			secretAccessKey: "secret",
			sessionToken: "session",
			expiresAt: Math.floor((now + 600_000) / 1000),
			...change,
		}),
	});

describe("Upstash Blob scoped credentials", () => {
	it("shares a private bucket session, refreshes before expiry and charges each mint", async () => {
		const f = fixture({ lifecycle: REFRESH_LIFECYCLE });
		const [a, b] = await Promise.all([
			f.cache.resolveCredentials(),
			f.cache.resolveCredentials(),
		]);
		expect(a).toEqual({
			accessKeyId: "access",
			secretAccessKey: "secret",
			sessionToken: "session",
		});
		expect(b).toEqual(a);
		expect(Object.isFrozen(a)).toBe(true);
		expect(f.requests()).toBe(1);
		expect(f.reservations()).toBe(1);
		f.setClock(now + 575_000);
		const refreshed = await f.cache.resolveSession();
		expect(refreshed.expiresAtMs).toBe(now + 1_000_000);
		expect(f.requests()).toBe(2);
		expect(f.reservations()).toBe(2);
		expect(f.world.state()).toBe("minted");
	});

	it.each([
		["credential_token_public", "public bucket"],
		["credential_token_foreign", "foreign bucket"],
		["credential_token_expiring", "nearly expired session"],
	])("refuses the session minted for %s (%s)", async (token) => {
		const f = fixture({ token });
		await expect(f.cache.resolveCredentials()).rejects.toThrow();
		expect(f.requests()).toBe(1);
	});

	it("reports a revoked bucket token as rejected", async () => {
		const f = fixture({ token: "credential_token_revoked" });
		await expect(f.cache.resolveCredentials()).rejects.toThrow("rejected");
	});

	it.each([
		[{ endpoint: "https://attacker.example" }, "foreign endpoint"],
		[
			{ endpoint: `https://${account}.r2.cloudflarestorage.com/extra` },
			"endpoint path",
		],
		[{ region: "us-east-1" }, "unexpected region"],
	])("refuses a session outside the contract: %s (%s)", async (change) => {
		const f = fixture({ transport: sessionOutsideTheContract(change) });
		await expect(f.cache.resolveCredentials()).rejects.toThrow();
	});

	it("does not call Upstash when the Broker denies the mint", async () => {
		const f = fixture();
		f.deny();
		await expect(f.cache.resolveCredentials()).rejects.toThrow(
			"budget-unavailable",
		);
		expect(f.requests()).toBe(0);
	});

	it("does not send if the reservation cannot be revalidated", async () => {
		const f = fixture();
		f.rejectGuard();
		await expect(f.cache.resolveCredentials()).rejects.toThrow(
			"budget-unavailable",
		);
		expect(f.requests()).toBe(0);
	});

	it("discards a response when its explicitly revalidated hold is revoked in flight", async () => {
		const f = fixture({ revalidateAfterResponse: true });
		f.setIntercept(async () => f.rejectGuard());
		await expect(f.cache.resolveCredentials()).rejects.toThrow("unavailable");
		expect(f.requests()).toBe(1);
		await expect(f.cache.resolveCredentials()).rejects.toThrow(
			"budget-unavailable",
		);
		expect(f.requests()).toBe(1);
	});

	it("rejects redirects and never exposes a provider error containing the token", async () => {
		const redirected = fixture({
			transport: async () => ({
				status: 302,
				headers: { location: "https://example.test/" },
				body: "",
			}),
		});
		await expect(redirected.cache.resolveCredentials()).rejects.toThrow(
			"unavailable",
		);
		const leaked = fixture();
		leaked.setIntercept(async () => {
			throw new Error("credential_token_1");
		});
		const failure = await leaked.cache
			.resolveCredentials()
			.catch((error: Error) => error);
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).toContain("unavailable");
		expect(String(failure)).not.toContain("credential_token_1");
	});

	it("discards a late session from a rotated token", async () => {
		const f = fixture();
		let release: (() => void) | undefined;
		let entered: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let first = true;
		f.setIntercept(async () => {
			if (first) {
				first = false;
				entered?.();
				await gate;
			}
		});
		const old = f.cache.resolveCredentials();
		await waiting;
		f.setToken("credential_token_2");
		await f.cache.resolveCredentials();
		release?.();
		await expect(old).rejects.toThrow("credential-rotated");
		expect(f.requests()).toBe(2);
	});

	it("reports a bucket token the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(BLOB_CREDENTIALS_PACT);
		const cache = createUpstashBlobCredentials({
			upstashAccountId: "upstash-account",
			bucketId: bucket,
			r2AccountId: account,
			resolveToken: async () => "credential_token_unrecorded",
			transport: world.transport,
			now: () => now,
			reserveMint: async () => ({
				claim: async () => {},
				revalidate: async () => {},
			}),
		});
		await cache.resolveCredentials().catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});

	it("records Cloudflare as an underlying common failure domain", () => {
		expect(upstashBlobFailureDomains("account", account)).toContain(
			"cloudflare:r2",
		);
	});
});
