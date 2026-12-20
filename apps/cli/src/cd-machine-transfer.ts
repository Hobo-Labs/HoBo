import type { CdContext } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import type {
	ReleaseContentAuthority,
	ReleaseContentRequest,
} from "@hobo/cd-core/feed";
import { planIdentity, releaseTargetId } from "@hobo/cd-core/promotion";
import type { createReleaseContinuation } from "@hobo/cd-core/service";
import type { DeliveryActions } from "@hobo-labs/platform-sdk/operators";
import type {
	EnrolledMachineYard,
	ManagedRelease,
} from "./_generated/cue/controller/types.js";
import { stageReleaseApplication } from "./cd-release-sources.js";
import type { CdRuntime } from "./cd-runtime.js";
import { isJsonNumber, isJsonObject } from "./json.js";

type MachineRow = Readonly<{
	input: ManagedRelease;
	machine: EnrolledMachineYard;
}>;
type Follow = Pick<
	ReturnType<typeof createReleaseContinuation>,
	"authorizeContent"
>;
type Controls = Pick<DeliveryActions, "authorizeContent">;
type Host = Pick<CdRuntime, "store" | "cd" | "releaseRetention">;

export async function consumeMachineRange(
	store: CdRuntime["store"],
	scope: ReleaseContentRequest,
	ctx: CdContext,
) {
	const {
		tenant,
		campId,
		setId,
		releaseId,
		reconcilerId,
		keyThumbprint,
		length,
	} = scope;
	if (
		ctx.tenant !== tenant ||
		ctx.principal.kind !== "agent" ||
		ctx.principal.delegatedBy !== undefined ||
		ctx.principal.id !== reconcilerId ||
		ctx.signal?.aborted ||
		!Number.isSafeInteger(length) ||
		length < 0
	)
		return false;
	const streamId =
		"cd-machine-transfer-" +
		planIdentity([
			tenant,
			campId,
			setId,
			releaseId,
			reconcilerId,
			keyThumbprint,
		]);
	for (let attempt = 0; attempt < 10; attempt++) {
		const head = store.getStreamHead?.(streamId)?.revision;
		let bytes = 0,
			seq = 0;
		for await (const e of store.read(streamId, head || undefined)) {
			if (
				e.tenant !== tenant ||
				e.streamId !== streamId ||
				e.type !== "release.MachineRangeCharged" ||
				e.v !== 1 ||
				e.seq !== (seq ? seq + 1 : head || 1) ||
				!isJsonObject(e.data) ||
				!isJsonNumber(e.data.bytes) ||
				!Number.isSafeInteger(e.data.bytes) ||
				e.data.bytes < bytes
			)
				return false;
			bytes = e.data.bytes;
			seq = e.seq;
		}
		if (
			(head && seq < head) ||
			seq >= 16384 ||
			bytes + length > 10 * 256 * 1024 * 1024 ||
			ctx.signal?.aborted
		)
			return false;
		try {
			await store.append(
				streamId,
				[
					{
						type: "release.MachineRangeCharged",
						data: { bytes: bytes + length },
					},
				],
				{ expectedSeq: seq, actor: ctx.principal, tenant },
			);
			return true;
		} catch {
			if (store.getStreamHead?.(streamId)?.revision === seq) return false;
		}
	}
	return false;
}

export function machineTransfer(rows: readonly MachineRow[]) {
	let binding: { host: Host; controls: Controls } | undefined;
	let follow: Follow | undefined;
	const match = (scope: ReleaseContentRequest) =>
		rows.find(
			({ input, machine }) =>
				input.target.campId === scope.campId &&
				input.releaseId === scope.releaseId &&
				machine.reconcilerId === scope.reconcilerId &&
				machine.keyThumbprint === scope.keyThumbprint,
		);
	const leases = new Map<string, number>();
	const authority: ReleaseContentAuthority = {
		requireLease: true,
		leaseChanged(campId, active) {
			if (
				active &&
				rows.some(
					({ input, machine }) =>
						input.target.campId === campId &&
						machine.reconcilerId === active.reconcilerId &&
						machine.keyThumbprint === active.keyThumbprint,
				)
			)
				leases.set(campId, active.expiresAtMs);
			else leases.delete(campId);
		},
		async authorize(scope, ctx) {
			if (!match(scope)) return;
			return follow?.authorizeContent(scope, ctx);
		},
		async consume(scope, ctx) {
			return (
				!!binding &&
				!!follow &&
				!!match(scope) &&
				consumeMachineRange(binding.host.store, scope, ctx)
			);
		},
	};
	const content: NonNullable<
		Parameters<typeof createReleaseContinuation>[0]["content"]
	> = async (command, scope, ctx) => {
		const row = match(scope);
		if (!binding || !row) return;
		const { host, controls } = binding;
		const approval = await controls.authorizeContent(command, scope, ctx);
		if (
			!approval ||
			approval.memberKey !== row.input.memberKey ||
			approval.targetId !== releaseTargetId(row.input.target)
		)
			return;
		const staged = await stageReleaseApplication(
			{ ...host, ctx },
			scope.releaseId,
			approval.memberKey,
		);
		if (
			!staged.ok ||
			staged.value.retention.mode === "reference" ||
			staged.value.binding.freightId !== scope.freightId
		)
			return;
		const { application, retention } = staged.value;
		if (
			application.spec.kind !== "static" ||
			!application.spec.files.includes(scope.path)
		)
			return;
		const bytes = application.files.get(scope.path);
		if (
			!bytes ||
			bytes.length !== scope.size ||
			sha256Digest(bytes) !== scope.digest ||
			!retention.digests.includes(scope.digest)
		)
			return;
		return {
			decision: approval.decision,
			planDigest: approval.planDigest,
			expiresAt: approval.expiresAt,
			retention,
			files: [{ path: scope.path, digest: scope.digest, size: scope.size }],
		};
	};
	return {
		authority,
		content,
		downloading(now: number) {
			for (const [campId, expiry] of leases) {
				if (expiry > now) return true;
				leases.delete(campId);
			}
			return false;
		},
		bind(host: Host, controls: Controls) {
			if (binding) throw new Error("Machine transfer is already bound.");
			binding = { host, controls };
		},
		attach(continuation: Follow) {
			if (!binding || follow)
				throw new Error("Machine continuation is unavailable.");
			follow = continuation;
		},
	};
}
