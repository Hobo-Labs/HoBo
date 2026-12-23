import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AwsCredentials, signAwsRequest } from "@hobo/aws-sigv4";
import { AWS_DYNAMODB_PRODUCT_ID, awsResolverRegistry } from "@hobo/cloud-aws";
import { parseResolveRequest } from "@hobo/core";
import { createOpenSesameAwsCredentialResolver } from "@hobo/secrets-opensesame";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAwsEmulator } from "./support/aws-emulator.js";

const REGION = "us-east-1";
const ACCOUNT = "000000000000";
const ROLE = "hobo-deploy";
const ALLOWED_TABLE = "hobo-allowed";
const OTHER_TABLE = "hobo-other";
const CREDENTIAL_REF = "hobo-token://aws/deploy";

type Session = Required<AwsCredentials> & { readonly expiration: string };

const emulatorSuite =
	process.env.HOBO_AWS_EMULATOR === "1" ? describe : describe.skip;

emulatorSuite("OpenSesame STS sessions with AWS Emulator", () => {
	let directory: string;
	let emulator: Awaited<ReturnType<typeof startAwsEmulator>>;
	let session: Session;

	async function rootQuery(
		service: "iam" | "sts",
		parameters: Record<string, string>,
	) {
		const url = `https://${service}.amazonaws.com/`;
		const body = new URLSearchParams(parameters).toString();
		const { headers } = signAwsRequest({
			method: "POST",
			url,
			region: REGION,
			service,
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body,
			credentials: emulator.credentials,
			now: new Date(),
		});
		const response = await emulator.transport({
			method: "POST",
			url,
			headers,
			body,
			timeoutMs: 10_000,
			maxResponseBytes: 65_536,
		});
		if (response.status !== 200)
			throw new Error(`${parameters.Action} answered ${response.status}`);
		return (element: string) => {
			const value = new RegExp(`<${element}>([^<]+)</${element}>`, "u").exec(
				response.body,
			)?.[1];
			if (value === undefined)
				throw new Error(`${parameters.Action} omitted ${element}`);
			return value;
		};
	}

	function dynamo(
		resolveCredential: (ref: string) => Promise<AwsCredentials>,
		table: string,
	) {
		const resolver = awsResolverRegistry({
			region: REGION,
			nowMs: Date.now,
			resolveCredential,
		}).get(AWS_DYNAMODB_PRODUCT_ID);
		if (resolver?.read === undefined)
			throw new Error("no DynamoDB resolver that reads");
		const request = parseResolveRequest({
			ref: {
				slot: "kv",
				productId: AWS_DYNAMODB_PRODUCT_ID,
				logicalId: table,
			},
			desired: { billingMode: "on-demand", partitionKey: "id" },
			credentialRef: CREDENTIAL_REF,
		});
		return {
			create: () => resolver.reconcile(request, emulator.transport),
			read: () => resolver.read?.(request, emulator.transport),
		};
	}

	function readThroughOpenSesame(minted: Session, table = ALLOWED_TABLE) {
		const helperPath = join(directory, "opensesame-credential-process");
		const answer = JSON.stringify({
			Version: 1,
			AccessKeyId: minted.accessKeyId,
			SecretAccessKey: minted.secretAccessKey,
			SessionToken: minted.sessionToken,
			Expiration: minted.expiration,
		});
		writeFileSync(
			helperPath,
			`#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(answer)});\n`,
			{ mode: 0o700 },
		);
		const resolveCredential = createOpenSesameAwsCredentialResolver({
			helperPath,
			socketPath: join(directory, "agent.sock"),
			connectionId: "conn_aws",
			credentialRef: CREDENTIAL_REF,
		});
		return dynamo(resolveCredential, table).read();
	}

	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), "hobo-opensesame-emulator-"));
		emulator = await startAwsEmulator(directory);
		const root = async () => emulator.credentials;
		await dynamo(root, ALLOWED_TABLE).create();
		await dynamo(root, OTHER_TABLE).create();
		await rootQuery("iam", {
			Action: "CreateRole",
			Version: "2010-05-08",
			RoleName: ROLE,
			AssumeRolePolicyDocument: JSON.stringify({
				Version: "2012-10-17",
				Statement: [
					{
						Effect: "Allow",
						Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
						Action: "sts:AssumeRole",
					},
				],
			}),
		});
		await rootQuery("iam", {
			Action: "PutRolePolicy",
			Version: "2010-05-08",
			RoleName: ROLE,
			PolicyName: "read-one-table",
			PolicyDocument: JSON.stringify({
				Version: "2012-10-17",
				Statement: [
					{
						Effect: "Allow",
						Action: "dynamodb:DescribeTable",
						Resource: `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${ALLOWED_TABLE}`,
					},
				],
			}),
		});
		const assumed = await rootQuery("sts", {
			Action: "AssumeRole",
			Version: "2011-06-15",
			RoleArn: `arn:aws:iam::${ACCOUNT}:role/${ROLE}`,
			RoleSessionName: "hobo-opensesame",
		});
		session = {
			accessKeyId: assumed("AccessKeyId"),
			secretAccessKey: assumed("SecretAccessKey"),
			sessionToken: assumed("SessionToken"),
			expiration: assumed("Expiration"),
		};
	}, 60_000);

	afterAll(async () => {
		await emulator?.close();
		rmSync(directory, { recursive: true, force: true });
	});

	it("reads a table with the assumed role's session", async () => {
		await expect(readThroughOpenSesame(session)).resolves.toMatchObject({
			outputs: { tableName: ALLOWED_TABLE, tableStatus: "ACTIVE" },
		});
	});

	it("is limited to what the assumed role may read", async () => {
		await expect(readThroughOpenSesame(session, OTHER_TABLE)).rejects.toThrow(
			/AccessDenied/u,
		);
	});

	it("is refused when the session token is not the one AWS issued", async () => {
		await expect(
			readThroughOpenSesame({ ...session, sessionToken: "not-issued" }),
		).rejects.toThrow(/UnrecognizedClient/u);
	});

	it("is refused when the secret does not match the session", async () => {
		await expect(
			readThroughOpenSesame({ ...session, secretAccessKey: "not-issued" }),
		).rejects.toThrow(/InvalidSignature/u);
	});
});
