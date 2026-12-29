import { create, toJson } from "@bufbuild/protobuf";
import {
	CreditStatementSchema,
	GenerationUsageSchema,
} from "../src/_generated/gateway_pb.js";
import "@hobo/data-node-sqlite/install";
import { openSqlite } from "@hobo/core/sqlite";
import type { Account } from "../config/accounts.js";
import { chatError } from "../core/chat-wire.js";
import { report } from "./report.js";

type CostDetail = {
	basis: "estimated" | "reported";
	cached: number;
	written: number;
};

const dollars = (value: number) => (value / 1e6).toFixed(6);
export function ledger(path: string) {
	const db = openSqlite(path, { timeout: 5000 });
	db.exec(`CREATE TABLE IF NOT EXISTS generations(
		id TEXT PRIMARY KEY, team TEXT NOT NULL, started INTEGER NOT NULL, model TEXT NOT NULL,
		provider TEXT NOT NULL, actor TEXT NOT NULL,tags TEXT NOT NULL,streamed INTEGER NOT NULL,
		reserved INTEGER NOT NULL,cost INTEGER, prompt INTEGER DEFAULT 0,completion INTEGER DEFAULT 0,
		latency INTEGER DEFAULT 0,duration INTEGER DEFAULT 0,finish TEXT DEFAULT 'pending'
	);
	CREATE INDEX IF NOT EXISTS generations_by_team ON generations(team,started);`);
	db.exec("BEGIN IMMEDIATE");
	try {
		const columns = db.prepare("PRAGMA table_info(generations)").all();
		if (!columns.some((column) => column.name === "cost_basis"))
			db.exec(
				"ALTER TABLE generations ADD COLUMN cost_basis TEXT; ALTER TABLE generations ADD COLUMN cached INTEGER; ALTER TABLE generations ADD COLUMN written INTEGER;",
			);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		db.close();
		throw error;
	}
	function totals(account: Account, now: number) {
		const date = new Date(now);
		const row = db
			.prepare(`SELECT sum(cost) used,sum(reserved) held,
			sum(CASE WHEN started>=? THEN coalesce(cost,0)+reserved ELSE 0 END) monthly,
			sum(CASE WHEN started>? THEN 1 ELSE 0 END) recent FROM generations WHERE team=?`)
			.get(
				Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
				now - 60000,
				account.name,
			);
		return {
			used: Number(row?.used),
			held: Number(row?.held),
			monthly: Number(row?.monthly),
			recent: Number(row?.recent),
		};
	}
	function reserve(
		account: Account,
		model: string,
		actor: string,
		tags: string[],
		streamed: boolean,
		hold: number,
	) {
		const started = Date.now();
		const id = "gen_" + crypto.randomUUID().replaceAll("-", "");
		db.exec("BEGIN IMMEDIATE");
		try {
			const { used, held, monthly, recent } = totals(account, started);
			if (account.rpm !== undefined && recent >= account.rpm)
				return chatError(429, "Team rate limit reached.");
			if (
				(account.credits !== undefined &&
					used + held + hold > account.credits) ||
				(account.monthly !== undefined && monthly + hold > account.monthly)
			)
				return chatError(402, "Insufficient gateway credits.");
			db.prepare(
				"INSERT INTO generations(id,team,started,model,provider,actor,tags,streamed,reserved) VALUES(?,?,?,?,?,?,?,?,?)",
			).run(
				id,
				account.name,
				started,
				model,
				model.split("/")[0] ?? "",
				actor,
				JSON.stringify(tags),
				Number(streamed),
				hold,
			);
		} finally {
			db.exec("COMMIT");
		}
		const finish = (
			actual: string,
			reason: string,
			cost: number | null,
			input = 0,
			output = 0,
			latency = Date.now() - started,
			detail?: CostDetail,
		) => {
			db.prepare(`UPDATE generations SET model=?,provider=?,finish=?,cost=?,reserved=CASE WHEN ? IS NULL THEN reserved ELSE 0 END,
				prompt=?,completion=?,duration=?,latency=?,cost_basis=?,cached=?,written=? WHERE id=? AND finish='pending'`).run(
				actual,
				actual.split("/")[0] ?? "",
				reason,
				cost,
				cost,
				input,
				output,
				Date.now() - started,
				latency,
				cost === null ? null : (detail?.basis ?? null),
				detail?.cached ?? null,
				detail?.written ?? null,
				id,
			);
		};
		return { id, finish, started };
	}
	function read(account: Account, url: URL) {
		if (url.pathname === "/v1/credits") {
			const { used, held, monthly } = totals(account, Date.now());
			const statement = create(CreditStatementSchema, {
				totalUsed: dollars(used),
				reserved: dollars(held),
			});
			if (account.credits !== undefined)
				statement.balance = dollars(account.credits - used - held);
			if (account.monthly !== undefined)
				statement.monthlyRemaining = dollars(account.monthly - monthly);
			return Response.json({
				balance: statement.balance ?? null,
				total_used: statement.totalUsed,
				reserved: statement.reserved,
				monthly_remaining: statement.monthlyRemaining ?? null,
			});
		}
		if (url.pathname === "/v1/report")
			return report(db, account.name, url.searchParams);
		if (url.pathname !== "/v1/generation") return;
		const row = db
			.prepare("SELECT * FROM generations WHERE team=? AND id=?")
			.get(account.name, url.searchParams.get("id"));
		if (!row) return chatError(404, "Generation unavailable.");
		const cost = Number(row.cost) / 1e6;
		const record = create(GenerationUsageSchema, {
			id: String(row.id),
			totalCost: cost,
			costKnown: row.cost !== null,
			createdAt: new Date(Number(row.started)).toISOString(),
			model: String(row.model),
			providerName: String(row.provider),
			streamed: Boolean(row.streamed),
			finishReason: String(row.finish),
			latency: Number(row.latency),
			generationTime: Number(row.duration),
			nativeTokensPrompt: Number(row.prompt),
			nativeTokensCompletion: Number(row.completion),
		});
		const data = toJson(GenerationUsageSchema, record, {
			useProtoFieldName: true,
			alwaysEmitImplicit: true,
		});
		return Response.json({
			data: Object.assign(Object.create(null), data, {
				cost_basis:
					row.cost_basis ?? (row.cost === null ? "unknown" : "unclassified"),
				upstream_inference_cost: row.cost_basis === "reported" ? cost : null,
				usage: cost,
				is_byok: true,
				native_tokens_reasoning: 0,
				native_tokens_cached: row.cached ?? null,
				native_tokens_cache_creation: row.written ?? null,
				billable_web_search_calls: 0,
			}),
		});
	}
	return { reserve, read, close: () => db.close() };
}
export type Ledger = ReturnType<typeof ledger>;
