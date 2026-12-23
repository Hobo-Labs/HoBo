import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamHead } from "@hobo/core";
import { expect, it } from "vitest";

export interface FencedStreamStore {
	append(
		streamId: string,
		expectedRevision: number,
		types: readonly string[],
	): Promise<void>;
	appendFenced(
		streamId: string,
		expectedRevision: number,
		types: readonly string[],
		fence: bigint,
	): Promise<void>;
	claim(streamId: string): bigint;
	read(
		streamId: string,
	): Promise<readonly { readonly seq: number; readonly type: string }[]>;
	head(
		streamId: string,
	): Pick<StreamHead, "revision" | "ownerEpoch"> | undefined;
	close(): void;
}

export type OpenFencedStreamStore = (dataDir: string) => FencedStreamStore;

async function withStreamStore(
	openStore: OpenFencedStreamStore,
	use: (
		store: FencedStreamStore,
		reopen: () => FencedStreamStore,
	) => Promise<void>,
): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), "hobo-stream-fencing-"));
	let store = openStore(directory);
	try {
		await use(store, () => {
			store.close();
			store = openStore(directory);
			return store;
		});
	} finally {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

export function streamFencingSuite(openStore: OpenFencedStreamStore): void {
	it("refuses a whole batch at a stale revision", () =>
		withStreamStore(openStore, async (store) => {
			await store.append("orders", 0, ["order.Placed", "order.Paid"]);
			await expect(
				store.append("orders", 1, ["order.Raced", "order.Lost"]),
			).rejects.toThrow();
			await store.append("orders", 2, ["order.Shipped"]);
			expect(await store.read("orders")).toMatchObject([
				{ seq: 1, type: "order.Placed" },
				{ seq: 2, type: "order.Paid" },
				{ seq: 3, type: "order.Shipped" },
			]);
		}));

	it("fences one stream permanently and leaves the others open", () =>
		withStreamStore(openStore, async (store) => {
			const first = store.claim("orders");
			await store.appendFenced("orders", 0, ["order.Placed"], first);
			await expect(
				store.append("orders", 1, ["order.Unfenced"]),
			).rejects.toThrow(/fence/i);

			const second = store.claim("orders");
			expect(second).toBe(first + 1n);
			await store.appendFenced("orders", 1, ["order.Paid"], second);
			await expect(
				store.appendFenced("orders", 2, ["order.Late"], first),
			).rejects.toThrow(/stale/i);

			await store.append("invoices", 0, ["invoice.Issued"]);
			expect(store.head("orders")).toMatchObject({
				revision: 2,
				ownerEpoch: second,
			});
			expect(store.head("invoices")).toMatchObject({
				revision: 1,
				ownerEpoch: 0n,
			});
		}));

	it("keeps order, revisions and fences after reopening", () =>
		withStreamStore(openStore, async (before, reopen) => {
			const fence = before.claim("orders");
			await before.appendFenced(
				"orders",
				0,
				["order.Placed", "order.Paid"],
				fence,
			);
			await before.append("invoices", 0, ["invoice.Issued"]);

			const after = reopen();
			expect(await after.read("orders")).toMatchObject([
				{ seq: 1, type: "order.Placed" },
				{ seq: 2, type: "order.Paid" },
			]);
			await expect(
				after.append("orders", 2, ["order.Unfenced"]),
			).rejects.toThrow(/fence/i);
			await expect(
				after.append("invoices", 0, ["invoice.Raced"]),
			).rejects.toThrow();
			await after.appendFenced(
				"orders",
				2,
				["order.Shipped"],
				after.claim("orders"),
			);
			expect(after.head("orders")).toMatchObject({
				revision: 3,
				ownerEpoch: fence + 1n,
			});
		}));
}
