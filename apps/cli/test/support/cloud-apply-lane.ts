import { createHash } from "node:crypto";
import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveOutcome,
	ResolverError,
	type ResourceResolver,
} from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";

const MINUTE = 60_000;
const READY_DEADLINE_MS = 15 * MINUTE;
const CLEANUP_DEADLINE_MS = 30 * MINUTE;
const POLL_MS = 10_000;
const UNSEEN_ROUNDS = 30;

export const BILLED_HOURS = 2;

export class CloudLaneFailure extends Error {}

export interface Spend {
	readonly micros: number;
	readonly currency: "USD" | "EUR";
}

export interface CloudLane {
	readonly resolver: ResourceResolver;
	readonly transport: HttpTransport;
	readonly slot: string;
	readonly credentialRef: string;
	readonly desired: JsonObject;
	readonly recordedId?: string;
	settled(
		created: JsonObject,
		observed: JsonObject,
		name: string,
	): boolean | Promise<boolean>;
	quote(): Promise<Spend>;
}

export interface CloudLaneDeps {
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
	readonly report: (detail: string) => void;
}

export interface CloudApplyReceipt {
	readonly schema: "hobo.cloud-apply-receipt/v1";
	readonly product: string;
	readonly run: string;
	readonly startedAt: string;
	readonly finishedAt: string;
	readonly limit: Spend;
	readonly quoted?: Spend;
	readonly applied: boolean;
	readonly readBack: boolean;
	readonly reapplied?: ResolveOutcome["action"];
	readonly failure?: string;
	readonly cleanup: { readonly remaining: number; readonly failure?: string };
}

export function cloudResourceName(run: string): string {
	return `hobo-live-${run}`;
}

export function parseSpendLimit(
	variable: string,
	text: string,
	currency: Spend["currency"],
): Spend {
	const match = /^(\d{1,4})(?:\.(\d{1,6}))?$/u.exec(text);
	if (!match)
		throw new CloudLaneFailure(
			`${variable} must be an amount in ${currency}, such as 0.50`,
		);
	const [, whole = "", fraction = ""] = match;
	return { micros: Number(`${whole}${fraction.padEnd(6, "0")}`), currency };
}

function failureCode(error: Error): string {
	if (error instanceof CloudLaneFailure) return error.message;
	return error instanceof ResolverError ? error.code : "unexpected failure";
}

function wasRefused(answer: number | "unanswered"): boolean {
	return (
		answer !== "unanswered" && answer >= 400 && answer < 500 && answer !== 408
	);
}

export async function runCloudApplyLane(
	run: string,
	lane: CloudLane,
	limit: Spend,
	deps: CloudLaneDeps,
): Promise<CloudApplyReceipt> {
	const { resolver } = lane;
	let firstChange: number | "unanswered" | undefined;
	const transport: HttpTransport = async (call) => {
		const deciding =
			call.method !== "GET" &&
			call.method !== "HEAD" &&
			firstChange === undefined;
		if (deciding) firstChange = "unanswered";
		const response = await lane.transport(call);
		if (deciding) firstChange = response.status;
		return response;
	};
	const { productId } = resolver;
	const read = resolver.read?.bind(resolver);
	const name = cloudResourceName(run);
	const request = (physicalId?: string) =>
		parseResolveRequest({
			ref: {
				slot: lane.slot,
				productId,
				logicalId: name,
				...(physicalId === undefined ? undefined : { physicalId }),
			},
			desired: lane.desired,
			credentialRef: lane.credentialRef,
			owner: `sha256:${createHash("sha256").update(name).digest("hex")}`,
		});
	const describe = (error: Error) => {
		try {
			deps.report(`${productId}: ${error.message}`);
		} catch {
			return failureCode(error);
		}
		return failureCode(error);
	};
	const startedAt = new Date(deps.now()).toISOString();
	let quoted: Spend | undefined;
	let physicalId: string | undefined;
	let applied = false;
	let readBack = false;
	let reapplied: ResolveOutcome["action"] | undefined;
	let failure: string | undefined;
	let cleanup: CloudApplyReceipt["cleanup"] = { remaining: 0 };

	async function apply(): Promise<void> {
		if (!read) throw new CloudLaneFailure("the resolver cannot read back");
		quoted = await lane.quote();
		if (quoted.currency !== limit.currency || quoted.micros > limit.micros)
			throw new CloudLaneFailure(
				"the quoted cost is over the spending limit; nothing was created",
			);
		if ((await read(request(), transport)) !== undefined)
			throw new CloudLaneFailure(
				"the resource already exists; nothing was changed",
			);
		const created = await resolver.reconcile(request(), transport);
		if (created.action !== "create")
			throw new CloudLaneFailure(`the first apply answered ${created.action}`);
		physicalId = created.physicalId;
		applied = true;
		const recorded = request(physicalId);
		const deadline = deps.now() + READY_DEADLINE_MS;
		for (;;) {
			const observed = await read(recorded, transport);
			if (
				observed?.physicalId === physicalId &&
				(await lane.settled(created.outputs, observed.outputs, name))
			)
				break;
			if (deps.now() >= deadline)
				throw new CloudLaneFailure("the resource was not ready in time");
			await deps.sleep(POLL_MS);
		}
		readBack = true;
		reapplied = (
			await resolver.reconcile(recorded, async (call) => {
				if (call.method !== "GET" && call.method !== "HEAD")
					throw new CloudLaneFailure("the second apply attempted a change");
				return transport(call);
			})
		).action;
		if (reapplied !== "noop")
			throw new CloudLaneFailure(`the second apply answered ${reapplied}`);
	}

	async function destroy(): Promise<CloudApplyReceipt["cleanup"]> {
		if (physicalId === undefined && lane.recordedId !== undefined)
			return {
				remaining: 1,
				failure:
					"the create was not confirmed and what is there now may belong to someone else; check the account by hand",
			};
		const targets = [
			...(physicalId === undefined ? [] : [request(physicalId)]),
			...(lane.recordedId === undefined ? [request()] : []),
		];
		const deadline = deps.now() + CLEANUP_DEADLINE_MS;
		let seen = false;
		let quiet = 0;
		for (;;) {
			let problem: string | undefined;
			for (const target of targets) {
				try {
					if ((await read?.(target, transport)) === undefined) continue;
					seen = true;
					await resolver.delete(target, transport);
					if ((await read?.(target, transport)) !== undefined)
						problem = "the resource is still there";
				} catch (error) {
					problem =
						error instanceof Error ? describe(error) : "unexpected failure";
				}
			}
			quiet = problem === undefined ? quiet + 1 : 0;
			if (seen && quiet > 0) return { remaining: 0 };
			if (quiet === UNSEEN_ROUNDS)
				return {
					remaining: 1,
					failure: "nothing was found to delete; check the account by hand",
				};
			if (deps.now() >= deadline)
				return {
					remaining: 1,
					failure: problem ?? "cleanup was not confirmed in time",
				};
			await deps.sleep(POLL_MS);
		}
	}

	try {
		await apply();
	} catch (error) {
		failure = error instanceof Error ? describe(error) : "unexpected failure";
	}
	if (firstChange !== undefined && !wasRefused(firstChange))
		cleanup = await destroy();
	return {
		schema: "hobo.cloud-apply-receipt/v1",
		product: productId,
		run,
		startedAt,
		finishedAt: new Date(deps.now()).toISOString(),
		limit,
		...(quoted === undefined ? undefined : { quoted }),
		applied,
		readBack,
		...(reapplied === undefined ? undefined : { reapplied }),
		...(failure === undefined ? undefined : { failure }),
		cleanup,
	};
}
