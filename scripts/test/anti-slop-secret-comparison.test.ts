import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";

const root = resolve(import.meta.dirname, "../..");
const RULE = "no-variable-time-secret-comparison";
const PLUGIN = join(root, "tools/oxlint/anti-slop/index.ts");

const REJECTED = [
	'import { createHmac, sign } from "node:crypto";',
	"declare const presented: string;",
	"declare const request: { headers: { authorization: string; apiKey: string } };",
	"declare const session: { token: string; password: string };",
	"declare const key: Buffer;",
	"export function checks(token: string, bearer: string, clientSecret: string) {",
	'\tconst expected = createHmac("sha256", key).update(presented).digest("hex");',
	'\tconst hmac = createHmac("sha256", key);',
	"\tconst signed = sign(null, Buffer.from(presented), key);",
	"\treturn [",
	"\t\ttoken === presented,",
	"\t\tbearer !== presented,",
	"\t\tclientSecret == presented,",
	"\t\tsession.password != presented,",
	"\t\tsession.token === request.headers.authorization,",
	"\t\trequest.headers.apiKey === presented,",
	"\t\texpected === presented,",
	'\t\thmac.digest("hex") === presented,',
	"\t\tsigned.equals(Buffer.from(presented)),",
	"\t\tBuffer.compare(Buffer.from(presented), signed) === 0,",
	"\t\tBuffer.from(presented).equals(Buffer.from(token)),",
	"\t\tsession?.token === presented,",
	"\t];",
	"}",
	"",
].join("\n");

const REJECTED_LINES = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];

const ALLOWED = [
	'import { createHash } from "node:crypto";',
	"declare const presented: string;",
	"declare const SyntaxKind: { CommaToken: number };",
	'declare const EVENTS: { TokenIssued: "token.issued" };',
	"declare const lease: { fenceToken: number; resumeToken: string; nextToken: string };",
	"declare const kind: number;",
	"declare const event: { type: string };",
	"export function checks(token: string | undefined, secretName: string, tokenRef: string) {",
	'\tconst digest = createHash("sha256").update(presented).digest("hex");',
	'\tconst bytes = Buffer.from(presented, "base64url");',
	'\tconst MAGIC = "hobo";',
	"\tconst sign = (left: number, right: number) => left - right;",
	"\treturn [",
	"\t\ttoken === undefined,",
	'\t\ttoken !== "",',
	'\t\ttypeof token === "string",',
	"\t\ttoken?.length === 32,",
	"\t\tsecretName === presented,",
	"\t\ttokenRef === presented,",
	"\t\tdigest === presented,",
	"\t\tkind === SyntaxKind.CommaToken,",
	"\t\tevent.type === EVENTS.TokenIssued,",
	"\t\tlease.fenceToken === 3,",
	"\t\tlease.resumeToken === lease.nextToken,",
	'\t\tbytes.toString("base64url") !== presented,',
	'\t\tpresented === `sha256=${"0".repeat(64)}`,',
	"\t\ttoken === MAGIC,",
	"\t\tMath.sign(kind) === 1,",
	"\t\tsign(kind, 1) !== -sign(1, kind),",
	"\t];",
	"}",
	"",
].join("\n");

const scratch = mkdtempSync(join(tmpdir(), "hobo-secret-comparison-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function lint(): Map<string, number[]> {
	const config = join(scratch, "oxlintrc.json");
	writeFileSync(
		config,
		JSON.stringify({
			categories: { correctness: "off" },
			jsPlugins: [{ name: "anti-slop", specifier: PLUGIN }],
			rules: { [`anti-slop/${RULE}`]: "error" },
		}),
	);
	writeFileSync(join(scratch, "rejected.ts"), REJECTED);
	writeFileSync(join(scratch, "allowed.ts"), ALLOWED);
	const result = spawnSync(
		join(root, "node_modules/.bin/oxlint"),
		["-c", config, "--format=unix", "--threads=1", scratch],
		{ cwd: root, encoding: "utf8" },
	);
	assert.ok(result.status === 0 || result.status === 1, result.stderr);
	const lines = new Map<string, number[]>();
	for (const finding of result.stdout.matchAll(
		/^(.+?):(\d+):\d+: .*\[Error\/anti-slop\(no-variable-time-secret-comparison\)\]$/gmu,
	)) {
		const file = finding[1]?.split("/").at(-1) ?? "";
		lines.set(file, [...(lines.get(file) ?? []), Number(finding[2])]);
	}
	return lines;
}

describe(`anti-slop/${RULE}`, () => {
	const findings = lint();

	it("refuses every variable-time comparison of a secret in the negative control", () => {
		assert.deepEqual(findings.get("rejected.ts"), REJECTED_LINES);
	});

	it("allows public constants, descriptive names, positions and self re-encodings", () => {
		assert.deepEqual(findings.get("allowed.ts"), undefined);
	});

	it("is enabled as an error for the whole repository", () => {
		assert.equal(oxlintConfig.rules?.[`anti-slop/${RULE}`], "error");
	});
});
