import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqliteConnection } from "@hobo/core/sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	type AgentBudgetPolicy,
	type AgentBudgetWindow,
	AgentProviderFailure,
	type AgentTask,
	budgetedAgentReasoning,
	initializeAgentBudgetWindow,
	openAgentBudgetWindow,
} from "../../src/index.js";

const task: AgentTask = {
	tenant: "tenant",
	principal: "developer",
	owner: "team",
	trigger: "review-1",
	role: "review",
	version: "v1",
	target: "org/repo",
	revision: "a".repeat(40),
	policy: "p1",
	context: "b".repeat(64),
	deadline: 5000,
	maxAttempts: 2,
	maxTokens: 100,
};
const evidence = {
	tenant: task.tenant,
	target: task.target,
	revision: task.revision,
	capturedAt: 100,
	source: "fixture",
	digest: task.context,
};
const route = { provider: "first", billing: "metered" } as const;
const request = {
	concurrent: 1,
	tokens: 50,
	toolCalls: 2,
	attempts: 1,
	contextBytes: 100,
	durationMs: 200,
	spendMicros: 10,
};

function fixture(readBigInts = false) {
	const dir = mkdtempSync(join(tmpdir(), "hobo-budget-"));
	const path = join(dir, "window.db");
	const opened = new Set<SqliteConnection>();
	const connect = () => {
		const database = openSqlite(path, { timeout: 10, readBigInts });
		opened.add(database);
		return database;
	};
	const close = (db: SqliteConnection) => {
		db.close();
		opened.delete(db);
	};
	onTestFinished(() => {
		for (const db of opened) close(db);
		rmSync(dir, { recursive: true, force: true });
	});
	let time = 100;
	const window: AgentBudgetWindow = {
		database: connect(),
		id: "pilot-1",
		startsAtMs: 100,
		expiresAtMs: 4000,
	};
	const policy: AgentBudgetPolicy = {
		nowMs: () => time,
		permit: () => true,
		limit: (scope) => ({
			attempts: 20,
			tokens: scope === "tenant" ? 100 : 1000,
			toolCalls: 100,
			durationMs: 10000,
			spendMicros: 200,
			contextBytes: 10000,
			concurrent: scope === "tenant" ? 1 : 5,
		}),
	};
	return {
		window,
		policy,
		close,
		connect,
		clock: (at: number) => {
			time = at;
		},
		open: () =>
			openAgentBudgetWindow(policy, { ...window, database: connect() }),
	};
}

it("shares capacity across connections, refunds actual usage once and carries unknown spend across restart", () => {
	const { window, policy, open, close } = fixture();
	initializeAgentBudgetWindow(window);
	const first = openAgentBudgetWindow(policy, window);
	const peer = open();
	const ticket = first.reserve(task, route, request);
	expect(() =>
		peer.reserve({ ...task, trigger: "peer" }, route, request),
	).toThrow("exhausted");
	ticket.settle({ ...request, tokens: 20, concurrent: 0 }, true);
	expect(() => ticket.settle(null)).toThrow("already settled");
	close(window.database);
	const restarted = open();
	expect(
		peer.reserve({ ...task, trigger: "peer" }, route, request).settle(null)
			.kind,
	).toBe("unknown");
	expect(() =>
		restarted.reserve({ ...task, trigger: "next" }, route, request),
	).toThrow("exhausted");
	restarted
		.reserve({ ...task, trigger: "next" }, route, { ...request, tokens: 30 })
		.settle(null);
	peer.reserve({ ...task, tenant: "quiet" }, route, request).settle(null);
});

it("retains unacknowledged reservations and refuses a second initialization", () => {
	const { window, policy, open, close, connect } = fixture();
	initializeAgentBudgetWindow(window);
	openAgentBudgetWindow(policy, window).reserve(task, route, request);
	close(window.database);
	expect(() =>
		initializeAgentBudgetWindow({ ...window, database: connect() }),
	).toThrow("window unavailable");
	expect(() =>
		open().reserve({ ...task, trigger: "replacement" }, route, request),
	).toThrow("exhausted");
});

it("denies missing, mismatched, expired and superseded windows before inference", () => {
	const { window, open, policy, clock } = fixture();
	expect(open).toThrow("window unavailable");
	expect(() => initializeAgentBudgetWindow({ ...window, id: "" })).toThrow(
		"window unavailable",
	);
	initializeAgentBudgetWindow(window);
	for (const delta of [
		{ id: "other" },
		{ expiresAtMs: 4001 },
		{ startsAtMs: 1 },
	]) {
		expect(() =>
			openAgentBudgetWindow(policy, { ...window, ...delta }),
		).toThrow("window unavailable");
	}
	const pool = open();
	for (const now of [99, 3801, 4000]) {
		clock(now);
		expect(() => pool.reserve(task, route, request)).toThrow("inactive");
	}
	clock(3800);
	const ticket = pool.reserve(task, route, request);
	clock(4000);
	ticket.settle(null);
	window.database.exec("UPDATE agent_budget_window SET version=2");
	expect(() => pool.reserve(task, route, request)).toThrow(
		"window unavailable",
	);
});

it("preserves billing consent, provider pauses and tenant quota pauses", () => {
	const { window, open, clock } = fixture(true);
	initializeAgentBudgetWindow(window);
	const pool = open();
	pool.reserve(task, route, request).settle(null);
	expect(() =>
		open().reserve(
			task,
			{ ...route, billing: "subscription" },
			{ ...request, spendMicros: 0 },
		),
	).toThrow("denied");
	pool.throttle(route, 150);
	const peer = open();
	peer.throttle(route, 110);
	expect(() => peer.reserve(task, route, request)).toThrow("cooling down");
	clock(150);
	const ticket = peer.reserve(task, route, request);
	ticket.failure(new AgentProviderFailure("quota", 500));
	ticket.settle(null);
	expect(() => open().reserve(task, route, request)).toThrow("quota exhausted");
	pool.reserve({ ...task, tenant: "second" }, route, request).settle(null);
});

it("rolls back every scope if billing cannot commit, and refuses unreadable capacity", () => {
	const { window, open } = fixture();
	initializeAgentBudgetWindow(window);
	const db = window.database;
	const pool = open();
	db.exec(
		"CREATE TRIGGER refuse_billing BEFORE INSERT ON agent_budget_records WHEN NEW.kind='billing' BEGIN SELECT RAISE(ABORT,'fixture'); END",
	);
	expect(() => pool.reserve(task, route, request)).toThrow(
		"window unavailable",
	);
	expect(
		db.prepare("SELECT COUNT(*) AS count FROM agent_budget_records").get()
			?.count,
	).toBe(0);
	db.exec("DROP TRIGGER refuse_billing");
	pool.reserve(task, route, request).settle(null);
	db.exec("UPDATE agent_budget_records SET payload=X'' WHERE kind='usage'");
	expect(() => open().reserve(task, route, request)).toThrow(
		"window unavailable",
	);
});

it("refuses to dispatch when the budget writer is unavailable", async () => {
	const { window, open } = fixture();
	initializeAgentBudgetWindow(window);
	const infer = vi.fn(async () => {
		throw new Error("unexpected inference");
	});
	const reason = budgetedAgentReasoning({
		budget: open(),
		route,
		estimate: () => request,
		infer,
	});
	window.database.exec("BEGIN IMMEDIATE");
	try {
		await expect(
			reason(task, evidence, new AbortController().signal),
		).rejects.toThrow("window unavailable");
		expect(infer).not.toHaveBeenCalled();
	} finally {
		window.database.exec("ROLLBACK");
	}
	open().reserve(task, route, request).settle(null);
});

function interruptCommit(db: SqliteConnection) {
	let fault: "before" | "after" | "persistent" | undefined;
	const database: SqliteConnection = {
		prepare: (sql) => db.prepare(sql),
		close: () => db.close(),
		exec(sql) {
			if (sql !== "COMMIT" || !fault) return db.exec(sql);
			const when = fault;
			if (when !== "persistent") fault = undefined;
			if (when === "after") db.exec(sql);
			throw new Error("fixture interruption");
		},
	};
	return {
		database,
		interrupt: (when: "before" | "after" | "persistent") => {
			fault = when;
		},
	};
}

it.each(["before", "after"] as const)(
	"preserves exactly one refund on interruption %s commit",
	(when) => {
		const { window, policy, open } = fixture();
		initializeAgentBudgetWindow(window);
		const { database, interrupt } = interruptCommit(window.database);
		const ticket = openAgentBudgetWindow(policy, {
			...window,
			database,
		}).reserve(task, route, request);
		const peer = open();
		const enter = () =>
			peer.reserve({ ...task, trigger: "peer" }, route, {
				...request,
				tokens: 5,
			});
		interrupt(when);
		expect(() => ticket.settle(null)).toThrow("window unavailable");
		if (when === "before") {
			expect(enter).toThrow("exhausted");
			ticket.settle(null);
		}
		const other = enter();
		expect(() => ticket.settle(null)).toThrow("already settled");
		expect(() =>
			ticket.failure(new AgentProviderFailure("quota", 500)),
		).toThrow("already settled");
		expect(enter).toThrow("exhausted");
		other.settle(null);
	},
);

it.each(["window", "deadline"])(
	"rechecks the %s after commit before dispatch",
	async (bound) => {
		const { window, policy, open } = fixture();
		initializeAgentBudgetWindow(window);
		const time = vi.fn().mockReturnValueOnce(3800).mockReturnValue(3801);
		const budget = openAgentBudgetWindow({ ...policy, nowMs: time }, window);
		const infer = vi.fn(async () => {
			throw new Error("unexpected inference");
		});
		const reason = budgetedAgentReasoning({
			budget,
			route,
			estimate: () => ({
				...request,
				durationMs: bound === "window" ? 200 : 100,
			}),
			infer,
		});
		await expect(
			reason(
				{ ...task, deadline: bound === "window" ? 5000 : 3900 },
				evidence,
				new AbortController().signal,
			),
		).rejects.toThrow("reservation held");
		expect(infer).not.toHaveBeenCalled();
		expect(() =>
			open().reserve({ ...task, trigger: "next" }, route, request),
		).toThrow("exhausted");
	},
);

it("enforces a shared provider spend cap across tenants and restarts", () => {
	const { window, policy, connect } = fixture();
	initializeAgentBudgetWindow(window);
	const debit = (tenant: string) =>
		openAgentBudgetWindow(
			{
				...policy,
				limit: (scope, t, r) => ({
					...policy.limit(scope, t, r),
					spendMicros: scope === "provider" ? 20 : 200,
				}),
			},
			{ ...window, database: connect() },
		)
			.reserve({ ...task, tenant }, route, request)
			.settle(null);
	debit("one");
	debit("two");
	expect(() => debit("three")).toThrow("exhausted");
});

it("retries only the settlement of a valid inference receipt after a rolled-back commit", async () => {
	const { window, policy, open } = fixture();
	initializeAgentBudgetWindow(window);
	const { database, interrupt } = interruptCommit(window.database);
	const budget = openAgentBudgetWindow(policy, { ...window, database });
	const proposal = {
		taskDigest: "c".repeat(64),
		action: "report",
		target: task.target,
		revision: task.revision,
		policy: task.policy,
		evidenceDigest: task.context,
		expiresAt: 900,
		reversal: "withdraw",
		intentDigest: "d".repeat(64),
	};
	const infer = vi.fn(async () => {
		interrupt("before");
		return { proposal, reported: { ...request, tokens: 10, concurrent: 0 } };
	});
	const reason = budgetedAgentReasoning({
		budget,
		route,
		estimate: () => request,
		infer,
	});
	await expect(
		reason(task, evidence, new AbortController().signal),
	).resolves.toEqual(proposal);
	expect(infer).toHaveBeenCalledTimes(1);
	const peer = open();
	peer
		.reserve({ ...task, trigger: "peer" }, route, { ...request, tokens: 90 })
		.settle(null);
	expect(() =>
		peer.reserve({ ...task, trigger: "extra" }, route, {
			...request,
			tokens: 1,
		}),
	).toThrow("exhausted");
});

it.each(["before", "after", "persistent"] as const)(
	"retains quota and receipt on %s pause interruption",
	async (when) => {
		const { window, policy, open, clock } = fixture();
		initializeAgentBudgetWindow(window);
		const { database, interrupt } = interruptCommit(window.database);
		const budget = openAgentBudgetWindow(policy, { ...window, database });
		const infer = vi.fn(async () => {
			interrupt(when);
			throw new AgentProviderFailure("quota", 500, {
				...request,
				concurrent: 0,
				tokens: 10,
			});
		});
		const reason = budgetedAgentReasoning({
			budget,
			route,
			estimate: () => request,
			infer,
		});
		const response = reason(task, evidence, new AbortController().signal);
		const peer = open();
		const enter = (tokens: number) =>
			peer.reserve({ ...task, trigger: "peer" }, route, { ...request, tokens });
		if (when === "persistent") {
			await expect(response).rejects.toThrow("window unavailable");
			expect(() => enter(1)).toThrow("budget exhausted");
		} else {
			await expect(response).rejects.toThrow("quota exhausted");
			expect(() => enter(1)).toThrow("quota exhausted");
			clock(500);
			enter(90).settle(null);
			expect(() => enter(1)).toThrow("budget exhausted");
		}
		expect(infer).toHaveBeenCalledTimes(1);
	},
);
