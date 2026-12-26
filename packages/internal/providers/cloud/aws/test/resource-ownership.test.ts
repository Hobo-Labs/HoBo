import { parseResolveRequest } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { expect, it } from "vitest";
import {
	AWS_DYNAMODB_PRODUCT_ID,
	AWS_LAMBDA_PRODUCT_ID,
	AWS_S3_PRODUCT_ID,
	AWS_SECRETS_MANAGER_PRODUCT_ID,
	AWS_SNS_PRODUCT_ID,
	AWS_SQS_FIFO_PRODUCT_ID,
	AWS_SQS_PRODUCT_ID,
	AWS_SSM_PARAMETER_PRODUCT_ID,
	awsResolverRegistry,
} from "../src/index.js";
import {
	createFakeAws,
	emptyAccount,
	FAKE_ACCOUNT,
	FAKE_REGION,
	type FakeAccount,
} from "./support/fake-aws.js";

const LAMBDA = {
	image: `${FAKE_ACCOUNT}.dkr.ecr.${FAKE_REGION}.amazonaws.com/app@sha256:${"c".repeat(64)}`,
	executionRoleArn: `arn:aws:iam::${FAKE_ACCOUNT}:role/app`,
	memoryMb: 128,
	timeoutSeconds: 10,
	architecture: "arm64",
	reservedConcurrency: 1,
	artifactDigest: `sha256:${"d".repeat(64)}`,
};

interface OwnedProduct {
	readonly desired: JsonObject;
	readonly seed: (account: FakeAccount) => void;
}

const PRODUCTS: ReadonlyMap<string, OwnedProduct> = new Map([
	[
		AWS_S3_PRODUCT_ID,
		{
			desired: { versioning: true, publicAccessBlocked: true },
			seed: ({ buckets }) =>
				buckets.set("uploads", {
					location: FAKE_REGION,
					versioning: undefined,
					publicAccessBlocked: false,
				}),
		},
	],
	[
		AWS_DYNAMODB_PRODUCT_ID,
		{
			desired: { billingMode: "on-demand" },
			seed: ({ tables }) =>
				tables.set("uploads", {
					partitionKey: "pk",
					billingMode: "PROVISIONED",
				}),
		},
	],
	[
		AWS_SQS_PRODUCT_ID,
		{
			desired: { visibilityTimeoutSeconds: 45 },
			seed: ({ queues }) => queues.set("uploads", { attributes: {} }),
		},
	],
	[
		AWS_SQS_FIFO_PRODUCT_ID,
		{
			desired: { visibilityTimeoutSeconds: 45 },
			seed: ({ queues }) => queues.set("uploads.fifo", { attributes: {} }),
		},
	],
	[
		AWS_SNS_PRODUCT_ID,
		{
			desired: { contentBasedDeduplication: true },
			seed: ({ topics }) => topics.set("uploads", { attributes: {} }),
		},
	],
	[
		AWS_SECRETS_MANAGER_PRODUCT_ID,
		{
			desired: { description: "HoBo's", forceDelete: true },
			seed: ({ secrets }) =>
				secrets.set("uploads", {
					description: "the customer's",
					kmsKeyId: undefined,
				}),
		},
	],
	[
		AWS_SSM_PARAMETER_PRODUCT_ID,
		{
			desired: { value: "HoBo's" },
			seed: ({ parameters }) =>
				parameters.set("uploads", { value: "the customer's", type: "String" }),
		},
	],
	[
		AWS_LAMBDA_PRODUCT_ID,
		{
			desired: LAMBDA,
			seed: ({ functions }) =>
				functions.set("uploads", {
					Configuration: {
						FunctionArn: `arn:aws:lambda:${FAKE_REGION}:${FAKE_ACCOUNT}:function:uploads`,
						FunctionName: "uploads",
						PackageType: "Image",
						State: "Active",
						LastUpdateStatus: "Successful",
					},
				}),
		},
	],
]);

function inventoryOf(account: FakeAccount): string {
	return JSON.stringify(
		Object.values(account).map((resources) => [...resources]),
	);
}

describeResourceOwnership("aws", {
	registry: awsResolverRegistry({
		region: FAKE_REGION,
		nowMs: 0,
		resolveCredential: async () => ({
			accessKeyId: "AKIAHOBOFAKEKEYID001",
			secretAccessKey: "n0tARealSecretAccessKey0000000000000000x",
		}),
	}),
	world: (productId) => {
		const product = PRODUCTS.get(productId);
		if (product === undefined)
			throw new Error(`${productId} has no ownership fixture`);
		const account = emptyAccount();
		return {
			proof: "mark",
			transport: createFakeAws(account).transport,
			request: (identity) =>
				parseResolveRequest({
					ref: {
						slot: "bucket",
						productId,
						logicalId: "uploads",
						...(identity.physicalId === undefined
							? undefined
							: { physicalId: identity.physicalId }),
					},
					desired: product.desired,
					credentialRef: "owner://AWS",
					owner: identity.owner,
				}),
			seedForeign: () => product.seed(account),
			inventory: () => inventoryOf(account),
		};
	},
});

it("leaves a bucket alone that appeared between the lookup and the create", async () => {
	const account = emptyAccount();
	const { transport } = createFakeAws(account);
	const product = PRODUCTS.get(AWS_S3_PRODUCT_ID);
	const settings: string[] = [];
	const registry = awsResolverRegistry({
		region: FAKE_REGION,
		nowMs: 0,
		resolveCredential: async () => ({
			accessKeyId: "AKIAHOBOFAKEKEYID001",
			secretAccessKey: "n0tARealSecretAccessKey0000000000000000x",
		}),
	});
	await expect(
		registry.get(AWS_S3_PRODUCT_ID)?.reconcile(
			parseResolveRequest({
				ref: {
					slot: "bucket",
					productId: AWS_S3_PRODUCT_ID,
					logicalId: "uploads",
				},
				desired: { versioning: true, publicAccessBlocked: true },
				credentialRef: "owner://AWS",
				owner: `sha256:${"a1".repeat(32)}`,
			}),
			async (request) => {
				const { search } = new URL(request.url);
				if (request.method === "PUT" && search === "") {
					product?.seed(account);
					return { status: 200, headers: {}, body: "" };
				}
				if (request.method === "PUT") settings.push(search);
				return transport(request);
			},
		),
	).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
	expect(settings).toEqual([]);
});
