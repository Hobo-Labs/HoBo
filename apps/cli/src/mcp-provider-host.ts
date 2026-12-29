import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { CredentialResolver } from "@hobo/cd-core";
import type { VercelClient } from "@hobo/cloud-vercel/deployment-client";
import { z } from "zod";
import type { VercelCliRunner } from "./ci-relay-provision.js";
import type { SecretStoreBindingStore } from "./ci-secret-store.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import type { VercelBuildRunner } from "./vercel-prebuilt.js";

export type ProviderTarget = Readonly<{
	provider: string;
	project: string;
	repository: string;
	environment: string;
	operation: "check" | "deploy";
	team?: string;
	projectId?: string;
	revisionId?: string;
	effects?:
		| "production-provision-and-settings"
		| "production-settings"
		| "production-promotion"
		| "production-provision-and-promotion";
}>;
export type ProviderIdentity = ProviderTarget &
	Readonly<{
		account: string;
		revision: string;
		team: string;
		projectId: string;
	}>;
export type ProviderBinding =
	| {
			kind: "store";
			store: SecretStoreBindingStore;
	  }
	| { kind: "github"; check: () => Promise<boolean> }
	| {
			kind: "deployment";
			provider: "vercel";
			client: VercelClient;
			build: VercelBuildRunner;
			provision: VercelCliRunner;
	  }
	| { kind: "credential"; credentials: CredentialResolver };
export interface ProviderOffer {
	readonly kind: ProviderBinding["kind"];
	readonly name: string;
	readonly source: "mcp" | "token" | "session";
	probe(
		target: ProviderTarget,
		signal: AbortSignal,
	): Promise<ProviderIdentity | undefined>;
	bind(
		identity: ProviderIdentity,
		signal: AbortSignal,
	): Promise<ProviderBinding>;
}
export interface ProviderHost {
	readonly projectDir: string;
	discover(
		target: ProviderTarget,
		signal: AbortSignal,
	): Promise<readonly ProviderOffer[]>;
}
export type ProviderRequirement = (
	target: ProviderTarget,
	access: Access,
	signal: AbortSignal,
) => Promise<Access | undefined>;
interface Context {
	requirement: ProviderRequirement | undefined;
	host: ProviderHost;
	request: ClientRequest;
	signal: AbortSignal;
}
const calls = new AsyncLocalStorage<Context>();
export function providerHostFor(cwd: string) {
	const host = calls.getStore()?.host;
	return host && realpathSync(cwd) === realpathSync(host.projectDir)
		? host
		: undefined;
}
export function currentProviderHost() {
	return calls.getStore()?.host;
}
export function providerRequired() {
	return calls.getStore()?.requirement !== undefined;
}
export async function withProviderHost<T>(
	host: ProviderHost,
	request: ClientRequest,
	signal: AbortSignal | undefined,
	run: () => Promise<T>,
	requirement?: ProviderRequirement,
) {
	const lifetime = new AbortController();
	try {
		return await calls.run(
			{
				host,
				requirement,
				request,
				signal: signal
					? AbortSignal.any([signal, lifetime.signal])
					: lifetime.signal,
			},
			run,
		);
	} finally {
		lifetime.abort();
	}
}
const response = z.object({
	action: z.literal("accept"),
	content: z.object({ choice: z.string() }).strict(),
});
const label = /^[a-zA-Z0-9][a-zA-Z0-9_.@/-]{0,127}$/u;
async function choose(ctx: Context, message: string, choices: string[]) {
	ctx.signal.throwIfAborted();
	const result = response.safeParse(
		await ctx.request("elicitation/create", {
			mode: "form",
			message,
			requestedSchema: {
				type: "object",
				properties: {
					choice: {
						type: "string",
						title: "Connection",
						...(ctx.requirement
							? {
									oneOf: choices.map((value) => ({
										const: value,
										title: value,
									})),
								}
							: { enum: choices }),
					},
				},
				required: ["choice"],
			},
		}),
	);
	ctx.signal.throwIfAborted();
	return result.success && choices.includes(result.data.content.choice)
		? result.data.content.choice
		: undefined;
}
export type StoreIdentity = Pick<ProviderIdentity, "account" | "revision"> & {
	name: string;
	source: ProviderOffer["source"];
};
type Access = {
	storeIdentity?: StoreIdentity;
	store?: SecretStoreBindingStore;
	credentials?: CredentialResolver;
	github?: () => Promise<boolean>;
	deployment?: Extract<ProviderBinding, { kind: "deployment" }>;
	identity?: ProviderIdentity;
	recheck?: () => Promise<boolean>;
};
const decline = {
	code: "HOBO_PROVIDER_DECLINED",
	message:
		"No connection was approved. Retry to choose another connection or native HoBo setup.",
};
const mismatch = {
	code: "HOBO_PROVIDER_TARGET_MISMATCH",
	message:
		"The connection does not match this deployment. Choose another connection or verify the account and target.",
};
const unavailable = {
	code: "HOBO_PROVIDER_UNAVAILABLE",
	message:
		"The connection could not be verified. Retry or select native HoBo setup.",
};

export async function selectProviders(
	cwd: string,
	target: ProviderTarget,
	{ matchesYard = true }: { matchesYard?: boolean } = {},
): Promise<Access | typeof decline> {
	const ctx = calls.getStore();
	if (!ctx) return {};
	try {
		if (!providerHostFor(cwd)) return ctx.requirement ? mismatch : {};
		if (!Object.values(target).every((value) => label.test(value)))
			return mismatch;
		const { signal } = ctx;
		signal.throwIfAborted();
		const offers = await ctx.host.discover(
			Object.freeze({ ...target }),
			signal,
		);
		if (offers.length && !matchesYard) return mismatch;
		const access: Access = {};
		const checks: Array<() => Promise<boolean>> = [];
		for (const role of ["store", "github", "deployment"]) {
			const items = offers.filter(
				(o) =>
					o.kind === role || (role === "deployment" && o.kind === "credential"),
			);
			if (!items.length) {
				if (ctx.requirement) return unavailable;
				continue;
			}
			const names = items.map((item) => item.name);
			if (
				names.some((name) => !label.test(name) || name === "native") ||
				new Set(names).size !== names.length
			)
				return unavailable;
			const destination = [
				target.provider,
				target.team,
				target.project,
				target.environment,
				target.repository,
				target.revisionId,
				target.effects?.includes("provision")
					? "May provision production resources"
					: undefined,
				target.effects?.endsWith("settings")
					? "May update production settings"
					: undefined,
				target.operation === "deploy" && target.environment === "production"
					? "May switch production traffic to this build and roll back if verification fails"
					: undefined,
			]
				.filter(Boolean)
				.join(" · ");
			const selected = await choose(
				ctx,
				ctx.requirement
					? `Choose an independent ${role} connection for ${destination}. Cancel to leave the previous save on hold.`
					: `Inspect a ${role} connection for ${destination}? ${items.map((o) => `${o.name} (${o.source})`).join(", ")}. Choose native for HoBo's existing workflow.`,
				ctx.requirement ? names : [...names, "native"],
			);
			if (selected === "native") {
				continue;
			}
			const item = items.find((o) => o.name === selected);
			if (!item) return decline;
			const inspect = () => item.probe(Object.freeze({ ...target }), signal);
			const found = await inspect();
			if (
				!found ||
				found.project !== target.project ||
				found.repository !== target.repository ||
				found.environment !== target.environment ||
				found.provider !== target.provider ||
				found.operation !== target.operation ||
				found.revisionId !== target.revisionId ||
				found.effects !== target.effects ||
				(target.team !== undefined && found.team !== target.team) ||
				(target.projectId !== undefined &&
					found.projectId !== target.projectId) ||
				![found.account, found.team, found.projectId, found.revision].every(
					(v) => z.string().regex(label).safeParse(v).success,
				)
			)
				return mismatch;
			const identity = Object.freeze({ ...found });
			if (
				access.identity &&
				(access.identity.team !== identity.team ||
					access.identity.projectId !== identity.projectId)
			)
				return mismatch;
			if (
				(await choose(
					ctx,
					`Allow ${item.name} as ${identity.account} for this ${target.operation} only? Confirm ${destination}, team ${identity.team}, project ${identity.projectId}.`,
					["allow", "cancel"],
				)) !== "allow"
			)
				return decline;
			const check = async () => {
				if (signal.aborted) return false;
				const next = await inspect().catch(() => undefined);
				return !signal.aborted && !!next && isDeepStrictEqual(identity, next);
			};
			if (!(await check())) return mismatch;
			const port = await item.bind(identity, signal);
			signal.throwIfAborted();
			if (port.kind !== item.kind) return mismatch;
			switch (port.kind) {
				case "store":
					if (ctx.requirement) {
						if (item.source !== "session" && item.source !== "mcp")
							return mismatch;
						access.storeIdentity = {
							name: item.name,
							source: item.source,
							account: identity.account,
							revision: identity.revision,
						};
					}
					access.store = port.store;

					break;
				case "credential":
					access.credentials = port.credentials;
					break;
				case "github":
					access.github = () => port.check();
					if (!(await port.check())) return mismatch;
					break;
				case "deployment":
					if (
						port.provider !== target.provider ||
						!z.function().safeParse(port.build).success ||
						!z.function().safeParse(port.provision).success ||
						!z.function().safeParse(port.client.createDeployment).success ||
						!z.function().safeParse(port.client.promoteDeployment).success ||
						(await port.client.readProject(target.project)).id !==
							identity.projectId
					)
						return mismatch;
					access.deployment = port;
					break;
			}
			access.identity = identity;
			checks.push(check);
		}
		signal.throwIfAborted();
		if (checks.length)
			access.recheck = async () => {
				for (const check of checks) if (!(await check())) return false;
				return !access.github || (await access.github().catch(() => false));
			};
		if (ctx.requirement)
			return (await ctx.requirement(target, access, signal)) ?? mismatch;
		return access;
	} catch {
		return unavailable;
	}
}
