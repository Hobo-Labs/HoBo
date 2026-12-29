import type { SqliteConnection } from "@hobo/core/sqlite";
import { chatError } from "../core/chat-wire.js";

const groups = new Map([
	["user", "actor"],
	["model", "model"],
	["provider", "provider"],
	["tag", "item.value"],
	["credential_type", "'byok'"],
	["day", "date(started/1000,'unixepoch')"],
	["hour", "strftime('%Y-%m-%dT%H:00:00Z',started/1000,'unixepoch')"],
]);
function day(value: string | null) {
	if (!value || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return;
	const ms = Date.parse(value);
	if (Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value))
		return ms;
}
export function report(
	db: SqliteConnection,
	team: string,
	params: URLSearchParams,
) {
	const start = day(params.get("start_date"));
	const end = day(params.get("end_date"));
	const group = params.get("group_by") ?? "day";
	const key =
		group === "day" && params.get("date_part") === "hour" ? "hour" : group;
	const expression = groups.get(key);
	if (!expression || start === undefined || end === undefined || end < start)
		return chatError(400, "Select a valid date range and grouping.");
	const clauses = ["team=?", "started>=?", "started<?"];
	const args: (number | string)[] = [team, start, end + 86400000];
	for (const [param, column] of [
		["user_id", "actor"],
		["provider", "provider"],
		["model", "model"],
		["credential_type", "'byok'"],
	] as const) {
		const value = params.get(param);
		if (value !== null) {
			clauses.push(column + "=?");
			args.push(value);
		}
	}
	if (params.has("tags")) {
		clauses.push(
			"EXISTS (SELECT 1 FROM json_each(tags) WHERE value IN (SELECT value FROM json_each(?)))",
		);
		args.push(JSON.stringify(params.get("tags")?.split(",")) ?? "[]");
	}
	const join = key === "tag" ? ",json_each(tags) item" : "";
	const rows = db
		.prepare(`SELECT ${expression} bucket,count(*) request_count,sum(prompt) input_tokens,sum(completion) output_tokens,
		coalesce(sum(cost),0)/1000000.0 total_cost,
		sum(CASE WHEN cost_basis='estimated' THEN cost ELSE 0 END)/1000000.0 estimated_cost,
		sum(CASE WHEN cost_basis='reported' THEN cost ELSE 0 END)/1000000.0 reported_cost,
		sum(CASE WHEN cost_basis IS NULL THEN coalesce(cost,0) ELSE 0 END)/1000000.0 unclassified_cost,
		sum(cost IS NULL) unpriced_count,sum(finish='error') error_count,
		avg(latency) avg_latency_ms FROM generations ${join} WHERE ${clauses.join(" AND ")} GROUP BY bucket ORDER BY bucket`)
		.all(...args);
	return Response.json({
		results: rows.map(({ bucket, ...usage }) => ({ [key]: bucket, ...usage })),
	});
}
