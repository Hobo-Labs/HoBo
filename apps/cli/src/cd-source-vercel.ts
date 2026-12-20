import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import type { CdContext, CredentialResolver, Digest } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import {
	parseRelease,
	ReleaseBindingRecordSchema,
	type ReleaseSelection,
	releaseId,
} from "@hobo/cd-core/freight";
import { createVercelProductionAdapter } from "@hobo/cloud-vercel";
import {
	createBoundedFetchTransport,
	type HttpTransport,
} from "@hobo-labs/core";
import type {
	CdOperatorGrant,
	CdStagedVercelInput,
} from "./_generated/cue/hobo/types.js";
import { activeProductionGrant } from "./cd-production-authority.js";

export type StagedSourceAccess = Readonly<{
	grant(signal: AbortSignal): Promise<CdOperatorGrant | undefined>;
	http?: HttpTransport;
}>;

const locator = "hobo-secret://vercel/source";

function unavailable(): never {
	throw new Error("Staged release input unavailable.");
}

export function enrollVercelSource(
	input: CdStagedVercelInput,
	tenant: string,
	authority: Digest,
	valid: (ctx: CdContext) => Promise<boolean>,
	credentials?: CredentialResolver,
	access?: StagedSourceAccess,
) {
	const parsed = parseRelease(input.releaseJson);
	if (!parsed.ok) return unavailable();
	const release = parsed.value;
	const [member] = release.members;
	if (
		release.members.length !== 1 ||
		member?.type !== "staged" ||
		member.os !== "portable" ||
		member.arch !== "universal" ||
		member.subject.case !== "revision" ||
		member.subject.value.provider !== input.kind
	)
		return unavailable();
	const {
		account: teamId,
		project: projectId,
		id: deploymentId,
	} = member.subject.value;
	const { domain, previousDeploymentId, source } = input;
	const scope = { teamId, projectId, deploymentId, previousDeploymentId };
	const id = releaseId(release);
	const candidateId = sha256Digest(
		Buffer.from(canonicalJson([authority, source, id])),
	);
	const evidence = sha256Digest(
		Buffer.from(
			canonicalJson([
				"hobo.vercel.staged/v1",
				tenant,
				candidateId,
				scope,
				domain,
			]),
		),
	);
	const selection: ReleaseSelection = {
		release,
		bindings: [
			create(ReleaseBindingRecordSchema, {
				key: member.key,
				evidenceRefs: [evidence],
			}),
		],
		selection: { kind: "review", ref: candidateId },
	};
	async function inspect(ctx: CdContext, action: "inspect-source" | "adopt") {
		const { principal, signal } = ctx;
		if (
			!credentials ||
			!access ||
			!signal ||
			principal.kind !== "user" ||
			principal.delegatedBy !== undefined
		)
			return false;
		const authorized = async () => {
			if (!(await valid(ctx))) return false;
			const grant = await access.grant(signal);
			return (
				!!grant &&
				grant.actor === principal.id &&
				grant.apps.includes(release.app) &&
				(action === "inspect-source" || grant.role === "proposal-agent") &&
				activeProductionGrant(grant, ctx.now()) &&
				!signal.aborted
			);
		};
		const http =
			access.http ??
			createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
		const adapter = createVercelProductionAdapter(
			{
				teamId,
				async verifyProjectControl(request) {
					return (
						request.action === "observe" &&
						request.teamId === teamId &&
						request.projectId === projectId &&
						request.operationId === candidateId &&
						isDeepStrictEqual(request.desired, {
							...scope,
							domains: [domain],
							action: "inspect",
						}) &&
						(await authorized())
					);
				},
				async resolveCredential(ref) {
					if (ref !== locator || !(await authorized())) return unavailable();
					const { token } = await credentials.resolve(
						input.credentialRef,
						`source:vercel:${teamId}:${projectId}`,
					);
					if (!token || signal.aborted) return unavailable();
					return token;
				},
			},
			async (request) => {
				if (request.method !== "GET" || !(await authorized()))
					return unavailable();
				return http(request);
			},
			locator,
		);
		try {
			const result = await adapter.inspect(
				{ ...scope, domains: [domain] },
				candidateId,
			);
			return (
				result.status === "eligible" &&
				result.currentDeploymentId === previousDeploymentId &&
				result.readySubstate === "STAGED" &&
				(await authorized())
			);
		} catch {
			return false;
		}
	}
	return {
		source,
		app: release.app,
		pin: Object.freeze({ candidateId, releaseId: id }),
		selection,
		inspect,
	};
}
