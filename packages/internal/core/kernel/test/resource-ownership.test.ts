import { describe, expect, it } from "vitest";
import {
	claimOwnership,
	type FoundResource,
	guardMutations,
	type MutationAuthority,
	parseResolveRequest,
	type ResolveRequest,
	ResolverError,
	resourceOwnerMark,
	resourceOwnerNameMark,
	type TransportMethod,
	type TransportRequest,
} from "../src/index.js";

const OWNER = `sha256:${"ab".repeat(32)}`;
const OTHER = `sha256:${"cd".repeat(32)}`;

function request(
	fields: { owner?: string; physicalId?: string; imports?: string[] } = {},
): ResolveRequest {
	return parseResolveRequest({
		ref: {
			slot: "bucket",
			productId: "aws.s3/v1",
			logicalId: "uploads",
			...(fields.physicalId === undefined
				? undefined
				: { physicalId: fields.physicalId }),
		},
		desired: {},
		credentialRef: "owner://AWS",
		...(fields.owner === undefined ? undefined : { owner: fields.owner }),
		...(fields.imports === undefined ? undefined : { imports: fields.imports }),
	});
}

function markOf(owner: string): string {
	const parsed = request({ owner }).owner;
	if (parsed === undefined) throw new Error("the owner was dropped");
	return resourceOwnerMark(parsed);
}

function bucket(fields: Partial<FoundResource> = {}): FoundResource {
	return {
		label: "S3 bucket",
		name: "uploads",
		physicalId: "arn:uploads",
		evidence: { kind: "mark", field: "hobo-owner tag", value: undefined },
		...fields,
	};
}

function marked(value: string | undefined): FoundResource {
	return bucket({
		evidence: { kind: "mark", field: "hobo-owner tag", value },
	});
}

const RECORDED = bucket({ evidence: { kind: "recorded-id" } });

function refusal(run: () => void): ResolverError {
	try {
		run();
	} catch (error) {
		if (error instanceof ResolverError) return error;
		throw error;
	}
	throw new Error("ownership was granted");
}

describe("claimOwnership", () => {
	it.each([
		["whole digest", OWNER],
		["label-safe mark", markOf(OWNER)],
	])("proves a resource by the %s of the requesting owner", (_, mark) => {
		expect(
			claimOwnership(request({ owner: OWNER }), marked(mark)).physicalId,
		).toBe("arn:uploads");
	});

	it("proves an unmarkable resource by its recorded id", () => {
		expect(
			claimOwnership(
				request({ owner: OWNER, physicalId: "arn:uploads" }),
				RECORDED,
			).physicalId,
		).toBe("arn:uploads");
	});

	it("proves an unmarkable resource whose generated name carries the owner", () => {
		const parsed = request({ owner: OWNER });
		if (parsed.owner === undefined) throw new Error("the owner was dropped");
		const name = `hobo-${resourceOwnerNameMark(parsed.owner)}`;
		expect(claimOwnership(parsed, { ...RECORDED, name }).physicalId).toBe(
			"arn:uploads",
		);
	});

	it("proves an explicitly pinned resource when the caller has no owner", () => {
		expect(
			claimOwnership(request({ physicalId: "arn:uploads" }), marked(undefined))
				.physicalId,
		).toBe("arn:uploads");
	});

	it.each([
		["an unmarked", marked(undefined)],
		["an unrecorded", RECORDED],
	])("proves %s resource whose name the operator imported", (_, found) => {
		expect(
			claimOwnership(request({ owner: OWNER, imports: ["uploads"] }), found)
				.physicalId,
		).toBe("arn:uploads");
	});

	it.each([
		[
			"an import of another name",
			{ owner: OWNER, imports: ["upload"] },
			RECORDED,
		],
		[
			"another owner's mark on an imported name",
			{ owner: OWNER, imports: ["uploads"] },
			marked(markOf(OTHER)),
		],
		["an unmarked resource", { owner: OWNER }, marked(undefined)],
		["another owner's mark", { owner: OWNER }, marked(markOf(OTHER))],
		[
			"another owner's mark on a recorded id",
			{ owner: OWNER, physicalId: "arn:uploads" },
			marked(markOf(OTHER)),
		],
		[
			"a missing mark on a recorded id",
			{ owner: OWNER, physicalId: "arn:uploads" },
			marked(undefined),
		],
		[
			"a customer name containing the generated name",
			{ owner: OWNER },
			{ ...RECORDED, name: `customer-hobo-${"ab".repeat(13)}-backup` },
		],
		["an unrecorded id", { owner: OWNER }, RECORDED],
		[
			"a different recorded id",
			{ owner: OWNER, physicalId: "arn:other" },
			RECORDED,
		],
		["no owner and no recorded id", {}, marked(markOf(OWNER))],
	])("refuses %s", (_label, fields, found) => {
		const error = refusal(() => claimOwnership(request(fields), found));
		expect(error.code).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(error.productId).toBe("aws.s3/v1");
	});

	it("names what it found and how to hand it over", () => {
		expect(
			refusal(() =>
				claimOwnership(request({ owner: OWNER }), marked(undefined)),
			).message,
		).toBe(
			`S3 bucket "uploads" (arn:uploads) already exists and carries no hobo-owner tag. HoBo did not change or delete it. Give "uploads" another name in the Bindle, or rename or remove the existing resource yourself. To hand it to this deployment, set its hobo-owner tag to "${markOf(OWNER)}", or add "uploads" to the names it imports.`,
		);
	});

	it("does not offer to take over another deployment's resource", () => {
		expect(
			refusal(() =>
				claimOwnership(request({ owner: OWNER }), marked(markOf(OTHER))),
			).message,
		).not.toContain("To hand it to this deployment");
	});
});

describe("the owner on a request", () => {
	it.each(["", "ab".repeat(32), `sha256:${"AB".repeat(32)}`, "sha256:ab"])(
		"refuses %j",
		(owner) => {
			expect(refusal(() => request({ owner })).message).toMatch(/^owner: /u);
		},
	);
});

describe("the imports on a request", () => {
	it.each([[[""]], [["two words"]]])("refuses %j", (imports) => {
		expect(refusal(() => request({ imports })).message).toMatch(/^imports: /u);
	});
});

describe("guardMutations", () => {
	const owned = claimOwnership(
		request({ owner: OWNER }),
		marked(markOf(OWNER)),
	);

	async function send(
		method: TransportMethod,
		authority: MutationAuthority | undefined,
	): Promise<TransportRequest | undefined> {
		let sent: TransportRequest | undefined;
		const guarded = guardMutations(async (outbound) => {
			sent = outbound;
			return { status: 200, headers: {}, body: "" };
		}, "aws.s3/v1");
		await guarded({
			method,
			url: "https://api.example.com/uploads",
			headers: {},
			timeoutMs: 1,
			maxResponseBytes: 1,
			...(authority === undefined ? undefined : { authority }),
		}).catch((error: ResolverError) => {
			expect(error.code).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		});
		return sent;
	}

	const FORGED: MutationAuthority = Object.create(Object.getPrototypeOf(owned));

	it.each([
		["GET", undefined, true],
		["HEAD", undefined, true],
		["POST", "observe", true],
		["POST", "create", true],
		["PUT", "create", true],
		["PATCH", "create", true],
		["POST", owned, true],
		["PUT", owned, true],
		["PATCH", owned, true],
		["DELETE", owned, true],
		["POST", undefined, false],
		["PUT", undefined, false],
		["PATCH", undefined, false],
		["DELETE", undefined, false],
		["PUT", "observe", false],
		["PATCH", "observe", false],
		["DELETE", "observe", false],
		["DELETE", "create", false],
		["DELETE", FORGED, false],
		["PUT", FORGED, false],
	] as const)(
		"%s with %o reaches the provider: %s",
		async (method, authority, reaches) => {
			const sent = await send(method, authority);
			expect(sent !== undefined).toBe(reaches);
		},
	);
});
