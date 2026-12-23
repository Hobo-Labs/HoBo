import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AWS_DYNAMODB_PRODUCT_ID, awsResolverRegistry } from "@hobo/cloud-aws";
import {
	type HttpTransport,
	parseResolveRequest,
	type TransportRequest,
} from "@hobo/core";
import { createOpenSesameAwsCredentialResolver } from "@hobo/secrets-opensesame";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { pactBackedTransport } from "@hobo/testing-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REGION = "us-east-1";
const NOW_MS = Date.parse("2026-08-19T12:00:00.000Z");
const CREDENTIAL_REF = "hobo-token://aws/deploy";
const SESSION = {
	accessKeyId: "fake-minted-key",
	secretAccessKey: "fake-minted-secret",
	sessionToken: "fake-minted-session-token",
};

const pactPath = fileURLToPath(
	new URL(
		"../../../packages/internal/providers/cloud/aws/contracts/provider-aws-s3-dynamodb.pact.json",
		import.meta.url,
	),
);
const pact = parsePactDocument(
	JSON.parse(readFileSync(pactPath, "utf8")),
	pactPath,
);

describe("AWS resolvers with an OpenSesame STS session", () => {
	let directory: string;

	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "hobo-aws-opensesame-"));
	});

	afterAll(() => {
		rmSync(directory, { recursive: true, force: true });
	});

	function describeTableWith(expiration: string) {
		const helperPath = join(directory, "opensesame-credential-process");
		const answer = JSON.stringify({
			Version: 1,
			AccessKeyId: SESSION.accessKeyId,
			SecretAccessKey: SESSION.secretAccessKey,
			SessionToken: SESSION.sessionToken,
			Expiration: expiration,
		});
		writeFileSync(
			helperPath,
			`#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(answer)});\n`,
			{ mode: 0o700 },
		);
		const resolver = awsResolverRegistry({
			region: REGION,
			nowMs: NOW_MS,
			resolveCredential: createOpenSesameAwsCredentialResolver({
				helperPath,
				socketPath: join(directory, "agent.sock"),
				connectionId: "conn_aws",
				credentialRef: CREDENTIAL_REF,
			}),
		}).get(AWS_DYNAMODB_PRODUCT_ID);
		if (resolver?.read === undefined) {
			throw new Error("no DynamoDB resolver that reads");
		}
		const world = pactBackedTransport(pact);
		const sent: TransportRequest[] = [];
		const transport: HttpTransport = async (request) => {
			sent.push(request);
			return world.transport(request);
		};
		const outcome = resolver.read(
			parseResolveRequest({
				ref: {
					slot: "kv",
					productId: AWS_DYNAMODB_PRODUCT_ID,
					logicalId: "present-table",
				},
				desired: {},
				credentialRef: CREDENTIAL_REF,
			}),
			transport,
		);
		return { outcome, sent, world };
	}

	it("signs the request with the minted session and sends its token", async () => {
		const { outcome, sent, world } = describeTableWith("2099-01-01T00:00:00Z");

		await expect(outcome).resolves.toMatchObject({
			outputs: { tableName: "present-table", tableStatus: "ACTIVE" },
		});
		expect(sent).toHaveLength(1);
		const [request] = sent;
		if (request === undefined) throw new Error("no AWS request was sent");
		expect(request.headers["x-amz-security-token"]).toBe(SESSION.sessionToken);
		expect(request.headers.authorization).toContain(
			`Credential=${SESSION.accessKeyId}/`,
		);
		expect(request.headers.authorization).toMatch(
			/SignedHeaders=[^,]*x-amz-security-token/u,
		);
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	});

	it("sends nothing when the minted session has expired", async () => {
		const { outcome, sent } = describeTableWith("2000-01-01T00:00:00Z");

		await expect(outcome).rejects.toMatchObject({
			code: "RESOLVER_CREDENTIAL_MISSING",
		});
		expect(sent).toEqual([]);
	});
});
