import { describe, expect, it } from "vitest";
import { hostCredentials, jobTokenCredentials } from "../src/cd-runtime.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";

const scope = "test";

async function refusal(
	ref: string,
	resolver = hostCredentials(),
): Promise<OwnerCredentialUnavailable> {
	try {
		await resolver.resolve(ref, scope);
	} catch (error) {
		if (error instanceof OwnerCredentialUnavailable) return error;
		throw error;
	}
	throw new Error(`expected ${ref} to be refused`);
}

describe("the CD host's default credential resolver", () => {
	it("resolves no GitHub job token, even inside a GitHub Actions job", async () => {
		const refused = await refusal("github-job://GITHUB_TOKEN");
		expect(refused.reason).toBe("unsupported-ref");
	});

	it("reads no credential from the process environment", async () => {
		const environment = await refusal(["env:", "/", "/NPM_TOKEN"].join(""));
		expect(environment.reason).toBe("environment-ref");
		expect(environment.message).toContain("owner://<NAME>");
		const owner = await refusal("owner://CLOUDFLARE_API_TOKEN");
		expect(owner.reason).toBe("no-session");
		expect(owner.message).toContain("choose_secret_store");
	});
});

describe("the per-job token resolver of hosted relay jobs", () => {
	const jobToken = ["env:", "/", "/GITHUB_TOKEN"].join("");
	const env = { GITHUB_TOKEN: "job-token", NPM_TOKEN: "npm-token" };

	it("resolves the per-job GitHub token", async () => {
		await expect(
			jobTokenCredentials(env).resolve(jobToken, scope),
		).resolves.toEqual({ token: "job-token" });
	});

	it("refuses every other environment locator with a typed error", async () => {
		const refused = await refusal(
			["env:", "/", "/NPM_TOKEN"].join(""),
			jobTokenCredentials(env),
		);
		expect(refused.reason).toBe("environment-ref");
		const owner = await refusal("owner://NPM_TOKEN", jobTokenCredentials(env));
		expect(owner.reason).toBe("no-session");
	});
});
