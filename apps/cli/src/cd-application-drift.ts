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

export async function askHost<T>(ask: () => Promise<T>): Promise<T> {
	try {
		return await ask();
	} catch {
		throw new HostUnanswered();
	}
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
