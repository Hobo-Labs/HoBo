import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SERVICE = new URL("./hello-bindle/src/service.ts", import.meta.url);

function resolveSourceDateEpoch(): string {
	const raw = process.env.SOURCE_DATE_EPOCH?.trim();
	if (!raw) {
		return "2024-01-01T00:00:00.000Z";
	}
	if (/^\d+$/.test(raw)) {
		return new Date(Number.parseInt(raw, 10) * 1000).toISOString();
	}
	return raw;
}

export async function buildHelloBindleComponent() {
	const { createRealComponentize, parseSourceDateEpoch } = await import(
		"@hobo/runtime-componentize"
	);
	const { componentize } = await createRealComponentize();
	return componentize({
		sourceRoot: dirname(dirname(fileURLToPath(SERVICE))),
		sourceDateEpoch: parseSourceDateEpoch(resolveSourceDateEpoch()),
	});
}

export function emitEvidence(payload: Record<string, string>): void {
	console.log(JSON.stringify(payload));
}
