import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");
const oxlint = join(root, "node_modules/.bin/oxlint");
const plugin = join(root, "tools/oxlint/anti-slop/index.ts");

const FIXTURES = {
	"direct-crypto.ts": `import { createPublicKey, verify } from "node:crypto";

export function verifyToken(token: string, jwk: JsonWebKey): boolean {
	const [header = "", payload = "", signature = ""] = token.split(".");
	const { alg } = JSON.parse(Buffer.from(header, "base64url").toString());
	return verify(
		alg === "EdDSA" ? null : "sha256",
		Buffer.from(\`\${header}.\${payload}\`),
		createPublicKey({ key: jwk, format: "jwk" }),
		Buffer.from(signature, "base64url"),
	);
}
`,
	"direct-crypto-namespace.ts": `import * as crypto from "node:crypto";

export function verifyToken(token: string, key: crypto.KeyObject): boolean {
	const [header = "", payload = "", signature = ""] = token.split(".");
	if (JSON.parse(Buffer.from(header, "base64url").toString()).kid !== "k1") return false;
	return crypto
		.createVerify("RSA-SHA256")
		.update(\`\${header}.\${payload}\`)
		.verify(key, Buffer.from(signature, "base64url"));
}
`,
	"direct-jose.ts": `import * as jose from "jose";
import { jwtVerify } from "jose";

export async function verifyToken(token: string, key: CryptoKey) {
	await jose.compactVerify(token, key);
	return jwtVerify(token, key);
}
`,
	"raw-signature.ts": `import { verify } from "node:crypto";

export function verifyEnvelope(data: Buffer, signature: Buffer, key: string): boolean {
	return verify(null, data, key, signature);
}
`,
	"through-port.ts": `import { verifyJwt } from "@hobo/fleet-core/keys";

export function verifyToken(token: string, jwks: { keys: [] }) {
	const [header] = token.split(".");
	return { header, verified: verifyJwt(token, jwks, { algorithms: ["RS256"], issuer: "https://issuer.example", audience: "api", now: Date.now }) };
}
`,
};

const dir = mkdtempSync(join(tmpdir(), "no-direct-token-verify-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function lint() {
	const config = join(dir, "oxlintrc.json");
	writeFileSync(
		config,
		JSON.stringify({
			categories: { correctness: "off" },
			jsPlugins: [{ name: "anti-slop", specifier: plugin }],
			rules: { "anti-slop/no-direct-token-verify": "error" },
		}),
	);
	for (const [name, source] of Object.entries(FIXTURES))
		writeFileSync(join(dir, name), source);
	const result = spawnSync(
		oxlint,
		["-c", config, "--format=unix", ...Object.keys(FIXTURES)],
		{ cwd: dir, encoding: "utf8" },
	);
	assert.ok(
		result.status === 0 || result.status === 1,
		`oxlint did not run: ${result.stderr}`,
	);
	const findings = new Map<string, number>();
	for (const line of result.stdout.split("\n")) {
		const match = /^([^:]+\.ts):\d+:\d+: .*no-direct-token-verify/u.exec(line);
		if (match?.[1] !== undefined)
			findings.set(match[1], (findings.get(match[1]) ?? 0) + 1);
	}
	return findings;
}

describe("anti-slop/no-direct-token-verify", () => {
	const findings = lint();

	it("reports node:crypto signature checks on compact JOSE tokens", () => {
		assert.equal(findings.get("direct-crypto.ts"), 1);
		assert.equal(findings.get("direct-crypto-namespace.ts"), 1);
	});

	it("reports every direct jose verification", () => {
		assert.equal(findings.get("direct-jose.ts"), 2);
	});

	it("leaves raw signatures and the fleet-core port alone", () => {
		assert.equal(findings.get("raw-signature.ts"), undefined);
		assert.equal(findings.get("through-port.ts"), undefined);
	});
});
