import type { Pool, PoolClient } from "pg";
import { BillingDeniedError, BillingUnavailableError } from "./types.js";

export interface BillingTimeouts {
	readonly connectionTimeoutMs?: number;
	readonly lockTimeoutMs?: number;
	readonly statementTimeoutMs?: number;
	readonly transactionTimeoutMs?: number;
}

export type BillingTransaction = <T>(
	operation: (client: PoolClient) => Promise<T>,
) => Promise<T>;

function timeout(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > 60000)
		throw new Error("billing timeouts must be within 1..60000 ms");
	return value;
}

async function withDeadline<T>(
	pending: Promise<T>,
	milliseconds: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(message)), milliseconds);
	});
	try {
		return await Promise.race([pending, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

function deferConnectionErrorToQuery(): void {}

function releaseClient(client: PoolClient, reusable: boolean): void {
	client.release(!reusable);
	if (reusable) client.off("error", deferConnectionErrorToQuery);
}

export function createBillingTransaction(
	pool: Pool,
	options: BillingTimeouts,
): BillingTransaction {
	const connectionTimeoutMs = timeout(options.connectionTimeoutMs ?? 5000);
	const lockTimeoutMs = timeout(options.lockTimeoutMs ?? 5000);
	const statementTimeoutMs = timeout(options.statementTimeoutMs ?? 15000);
	const transactionTimeoutMs = timeout(options.transactionTimeoutMs ?? 30000);

	async function acquire(): Promise<PoolClient> {
		let abandoned = false;
		const pending = pool.connect().then((client) => {
			client.on("error", deferConnectionErrorToQuery);
			if (abandoned) releaseClient(client, true);
			return client;
		});
		try {
			return await withDeadline(
				pending,
				connectionTimeoutMs,
				"billing connection acquisition timed out",
			);
		} catch (error) {
			abandoned = true;
			throw error;
		}
	}

	async function committed<T>(
		client: PoolClient,
		operation: (client: PoolClient) => Promise<T>,
	): Promise<T> {
		await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
		await client.query(
			"SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true),set_config('idle_in_transaction_session_timeout',$3,true)",
			[
				`${lockTimeoutMs}ms`,
				`${statementTimeoutMs}ms`,
				`${Math.min(lockTimeoutMs, transactionTimeoutMs)}ms`,
			],
		);
		try {
			const result = await operation(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			if (error instanceof BillingDeniedError) await client.query("ROLLBACK");
			throw error;
		}
	}

	return async (operation) => {
		let client: PoolClient | undefined;
		let reusable = false;
		try {
			client = await acquire();
			const result = await withDeadline(
				committed(client, operation),
				transactionTimeoutMs,
				"billing transaction timed out",
			);
			reusable = true;
			return result;
		} catch (error) {
			if (error instanceof BillingDeniedError) {
				reusable = true;
				throw error;
			}
			throw new BillingUnavailableError(
				error instanceof Error ? error : new Error(String(error)),
			);
		} finally {
			if (client) releaseClient(client, reusable);
		}
	};
}
