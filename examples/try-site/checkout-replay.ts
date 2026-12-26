import { readFile, stat } from "node:fs/promises";
import * as Schema from "effect/Schema";
import {
	evidenceByteLimit,
	netsMatch,
	replayCheckoutEvidence,
	replaySelection,
} from "./checkout-evidence.js";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const status = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(100),
	Schema.isLessThanOrEqualTo(599),
);
const host = Schema.String.check(
	Schema.isPattern(/^(AWS|Cloudflare|host-[1-9][0-9]{0,4})$/u),
);
const receipt = Schema.decodeUnknownSync(
	Schema.Struct({
		execution: Schema.Literal("local"),
		pricing: Schema.Literal("demo-monthly-usd"),
		capMicros: Schema.NullOr(count),
		minSavingsToSwitchMicros: count,
		offers: Schema.Array(
			Schema.Struct({
				host,
				healthy: Schema.Boolean,
				estimateMicros: count,
				creditMicros: count,
				netMicros: count,
			}),
		),
		reason: Schema.Literals([
			"credits-preferred",
			"lowest-cost-within-budget",
			"incumbent-held-hysteresis",
			"budget-exhausted",
			"no-healthy-offers",
			"no-route",
			"budget-changed",
			"upstream-unavailable",
		]),
		selected: Schema.NullOr(host),
		heldIncumbent: Schema.NullOr(host),
		attempts: Schema.Array(
			Schema.Struct({
				host,
				status,
				source: Schema.Literals(["transport", "response"]),
			}),
		),
		result: Schema.Struct({ host: Schema.NullOr(host), status }),
	}),
);

function verifyDecision(row: ReturnType<typeof receipt>, incumbent?: string) {
	const [first, retry] = row.attempts;
	const last = row.attempts.at(-1);
	if (
		row.attempts.length > 2 ||
		row.selected !== (first?.host ?? null) ||
		row.result.host !== (last?.host ?? null) ||
		(row.reason === "incumbent-held-hysteresis" ? row.selected : null) !==
			row.heldIncumbent ||
		new Set(row.offers.map((offer) => offer.host)).size !== row.offers.length ||
		!netsMatch(row.offers)
	)
		return false;

	switch (row.reason) {
		case "no-route":
			return row.capMicros === null && !first && row.result.status === 503;
		case "budget-changed":
			return row.capMicros !== null && !first && row.result.status === 503;
		case "upstream-unavailable":
			return row.capMicros !== null && row.result.status === 502;
		default:
			break;
	}

	if (row.capMicros === null) return false;
	const decision = replaySelection({
		offers: row.offers,
		incumbent,
		capMicros: row.capMicros,
		minSavingsToSwitchMicros: row.minSavingsToSwitchMicros,
	});
	if (decision.reason !== row.reason) return false;
	if (decision.selected === null) return row.result.status === 503 && !first;
	return (
		decision.selected === first?.host &&
		last?.status === row.result.status &&
		(!retry || (first.status >= 500 && retry.host === decision.fallback))
	);
}

export function replayCheckoutTrace(text: string) {
	if (Buffer.byteLength(text) > evidenceByteLimit)
		throw new RangeError("Checkout trace is too large");
	const lines = text.trim().split(/\r?\n/u);
	let incumbent: string | undefined;
	const timeline = lines.map((line, index) => {
		try {
			const row = receipt(JSON.parse(line));
			if (!verifyDecision(row, incumbent)) throw new TypeError();
			incumbent = row.result.host ?? incumbent;
			return { step: index + 1, ...row };
		} catch {
			throw new TypeError(`Invalid checkout receipt on line ${index + 1}`);
		}
	});
	return { mode: "offline-replay", billedMicros: null, timeline } as const;
}

if (import.meta.main) {
	try {
		const path = process.argv[2];
		if (!path || process.argv.length !== 3)
			throw new TypeError("Provide one checkout trace file");
		const file = await stat(path);
		if (!file.isFile() || file.size > evidenceByteLimit)
			throw new RangeError("Provide a checkout trace file under one MiB");
		const text = await readFile(path, "utf8");
		const replay = path.endsWith(".json")
			? replayCheckoutEvidence(text)
			: replayCheckoutTrace(text);
		console.log(JSON.stringify(replay, null, 2));
	} catch {
		console.error(
			"Could not replay the checkout trace. Provide one valid evidence .json file or NDJSON receipt file under one MiB.",
		);
		process.exitCode = 1;
	}
}
