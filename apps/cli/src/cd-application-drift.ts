import type { CredentialResolver } from "@hobo/cd-core";
import type { HttpTransport } from "@hobo-labs/core";

const FIELD_LIMIT = 50;

export type ResourceDrift = Readonly<{
	resource: string;
	physicalId: string;
	driftKind: string;
}>;

export class ApplicationDrift extends Error {
	readonly resources: readonly ResourceDrift[];
	constructor(resources: readonly ResourceDrift[]) {
		super("The delivered application no longer matches its build.");
		this.name = "ApplicationDrift";
		this.resources = resources;
	}
}

export class HostUnanswered extends Error {
	constructor() {
		super("The delivery target did not answer.");
		this.name = "HostUnanswered";
	}
}

export function hostContact(host: {
	http: HttpTransport;
	credentials: CredentialResolver;
}) {
	const contact: ("answered" | "silent" | "refused")[] = [];
	const http: HttpTransport = async (request) => {
		try {
			const answer = await host.http(request);
			contact.push("answered");
			return answer;
		} catch (error) {
			contact.push("silent");
			throw error;
		}
	};
	const credentials: CredentialResolver = {
		async resolve(ref, scope) {
			try {
				return await host.credentials.resolve(ref, scope);
			} catch (error) {
				contact.push("refused");
				throw error;
			}
		},
	};
	async function ask<T>(
		run: () => Promise<T>,
		unaskedIsSilent: boolean,
	): Promise<T> {
		contact.length = 0;
		try {
			return await run();
		} catch (error) {
			const last = contact.at(-1);
			if (last === "silent" || (!last && unaskedIsSilent))
				throw new HostUnanswered();
			throw error;
		}
	}
	return { http, credentials, ask };
}

export function modified(fields: readonly string[]): string {
	const named = fields
		.slice(0, FIELD_LIMIT)
		.map((field) => field.replace(/[^\w ./@+-]/gu, "_"));
	return `modified:${named.join(",")}`;
}

export function driftObservations(error: ApplicationDrift, kind: string) {
	return error.resources.map((drift) => ({ kind, healthy: false, ...drift }));
}
