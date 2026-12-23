import { cp, mkdir, mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ArtifactRef,
	BuildManifestRecord,
	CdContext,
	Digest,
} from "@hobo/cd-core";
import {
	createArtifactStore,
	parseDigest,
	sha256Digest,
} from "@hobo/cd-core/artifacts";
import { parseBuildManifest } from "@hobo/cd-core/builds";
import "@hobo/data-node-sqlite/install";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

import { removeWhenInterrupted } from "./cleanup.mts";

const stream = "nod-retained-bundles";
const tenant = "nod";
const events = {
	retained: "nod.BundleRetained",
	pinned: "nod.BackupPinned",
	released: "nod.BackupReleased",
	forgotten: "nod.BundleForgotten",
} as const;

export type RetainedStore = Awaited<ReturnType<typeof openRetainedStore>>;

export function requireDigest(value: string | undefined, label: string) {
	const digest = parseDigest(value ?? "");
	if (!digest)
		throw new Error(`Give the ${label} as sha256:<64 lowercase hex digits>.`);
	return digest;
}

export async function openRetainedStore(root: string, journal: string) {
	const now = () => Date.now();
	const store = createRuntimeLocalEventStore({
		dataDir: journal,
		clock: { now: () => new Date(now()).toISOString() },
	});
	const context: CdContext = {
		tenant,
		principal: { kind: "user", id: "nod-owner" },
		now,
	};
	const blobs = createArtifactStore(
		{ backend: "filesystem", root },
		{ store, tenant, now },
	);

	async function read(digest: Digest, name: string) {
		const bytes = await blobs.get(digest);
		if (!bytes)
			throw new Error(
				`The retained copy of ${name} is missing. Recover the store from its backup before retrying.`,
			);
		return bytes;
	}

	async function manifest(bundle: Digest): Promise<BuildManifestRecord> {
		const parsed = parseBuildManifest(
			await read(bundle, "the bundle manifest"),
		);
		if (!parsed.ok)
			throw new Error("The retained bundle manifest is not readable.");
		return parsed.value;
	}

	async function state() {
		const bundles = new Set<Digest>();
		const forgotten = new Set<Digest>();
		const backups = new Map<Digest, Digest>();
		let seq = 0;
		for await (const event of store.read(stream)) {
			seq = event.seq;
			const data = event.data as { bundle?: string; backup?: string };
			const bundle = requireDigest(data.bundle, "recorded bundle");
			if (event.type === events.retained) {
				bundles.add(bundle);
				forgotten.delete(bundle);
			} else if (event.type === events.forgotten) {
				bundles.delete(bundle);
				forgotten.add(bundle);
			} else {
				const backup = requireDigest(data.backup, "recorded backup");
				if (event.type === events.pinned) backups.set(backup, bundle);
				else backups.delete(backup);
			}
		}
		return { bundles, forgotten, backups, seq };
	}

	async function append(
		type: string,
		data: { bundle: Digest; backup?: Digest },
		expectedSeq: number,
	) {
		await store.append(stream, [{ type, v: 1, data }], {
			expectedSeq,
			actor: context.principal,
			tenant,
		});
	}

	async function reachableFrom(bundles: ReadonlySet<Digest>) {
		const reachable = new Set<string>(bundles);
		for (const kept of bundles)
			for (const artifact of (await manifest(kept)).artifacts)
				reachable.add(artifact.digest);
		return reachable;
	}

	async function clean() {
		const { bundles, seq } = await state();
		if (seq === 0 && (await present(join(root, "blobs"))))
			throw new Error(
				`The journal at ${root} records no bundle, so nothing was removed. Recover the journal from its backup, or delete the store if it never held a bundle.`,
			);
		await rm(join(root, "tmp"), { recursive: true, force: true });
		const reachable = await reachableFrom(bundles);
		let removed = 0;
		for await (const digest of blobs.list(new AbortController().signal)) {
			if (reachable.has(digest)) continue;
			await blobs.delete(digest, "No retained Nod bundle uses it.", context);
			removed += 1;
		}
		return removed;
	}

	const added = new Set<Digest>();
	return {
		read,
		manifest,
		state,
		async put(bytes: Uint8Array, name: string, kind: ArtifactRef["kind"]) {
			const digest = sha256Digest(bytes);
			if (!(await blobs.has(digest))) added.add(digest);
			return blobs.put(
				bytes,
				{ name, kind, mediaType: "application/octet-stream" },
				context,
			);
		},
		async discardAdded() {
			for (const digest of added)
				await blobs.delete(digest, "The bundle was not completed.", context);
			added.clear();
		},
		clean,
		async retained(bundle: Digest) {
			const { bundles, seq } = await state();
			if (!bundles.has(bundle)) await append(events.retained, { bundle }, seq);
		},
		async verifyBlobs(bundle: Digest) {
			for (const artifact of (await manifest(bundle)).artifacts)
				if (artifact.ecosystem === "store")
					await read(
						requireDigest(artifact.digest, "recorded artifact"),
						artifact.name,
					);
		},
		async pin(bundle: Digest, backup: Digest) {
			const { bundles, backups, seq } = await state();
			if (!bundles.has(bundle))
				throw new Error("Retain this bundle before recording a backup of it.");
			const current = backups.get(backup);
			if (current === bundle) return;
			if (current)
				throw new Error("This backup is already recorded for another bundle.");
			await append(events.pinned, { bundle, backup }, seq);
		},
		async release(backup: Digest) {
			const { backups, seq } = await state();
			const bundle = backups.get(backup);
			if (!bundle) throw new Error("No bundle is kept for this backup.");
			await append(events.released, { bundle, backup }, seq);
		},
		async forget(bundle: Digest) {
			const { bundles, forgotten, backups, seq } = await state();
			if (!bundles.has(bundle) && !forgotten.has(bundle))
				throw new Error("This store does not hold that bundle.");
			if ([...backups.values()].includes(bundle))
				throw new Error(
					"A restorable backup still needs this bundle. Release the backup first.",
				);
			bundles.delete(bundle);
			await reachableFrom(bundles);
			if (!forgotten.has(bundle))
				await append(events.forgotten, { bundle }, seq);
			return clean();
		},
		close: () => store.close(),
	};
}

async function present(path: string) {
	return stat(path).then(
		() => true,
		(error) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
}

const journalOf = (root: string) => join(root, "journal");
const lockOf = (root: string) => join(root, "writer.lock");

function busy(root: string) {
	return new Error(
		`Another command is changing this store. If none is running, delete ${lockOf(root)} and retry.`,
	);
}

async function requireStore(root: string) {
	if (!(await present(defaultDbPath(journalOf(root)))))
		throw new Error(
			`There is no retained store with its journal at ${root}. Check the path, that its volume is mounted and that the copy is complete.`,
		);
}

export async function withStoreReader<T>(
	root: string,
	action: (store: RetainedStore) => Promise<T>,
) {
	await requireStore(root);
	if (await present(lockOf(root))) throw busy(root);
	const scratch = await mkdtemp(join(tmpdir(), "nod-store-"));
	const forgetScratch = removeWhenInterrupted(scratch);
	try {
		const journal = join(scratch, "journal");
		await cp(journalOf(root), journal, { recursive: true });
		if (await present(lockOf(root))) throw busy(root);
		const store = await openRetainedStore(root, journal);
		try {
			return await action(store);
		} finally {
			store.close();
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
		forgetScratch();
	}
}

export async function withStoreWriter<T>(
	root: string,
	action: (store: RetainedStore) => Promise<T>,
) {
	await requireStore(root);
	const lock = lockOf(root);
	const held = await open(lock, "wx", 0o600).catch((error) => {
		if (error.code !== "EEXIST") throw error;
		throw busy(root);
	});
	const forgetLock = removeWhenInterrupted(lock);
	try {
		const store = await openRetainedStore(root, journalOf(root));
		try {
			return await action(store);
		} finally {
			store.close();
		}
	} finally {
		await held.close();
		await rm(lock, { force: true });
		forgetLock();
	}
}

export async function createStore(root: string) {
	if (await present(defaultDbPath(journalOf(root)))) return;
	if (await present(join(root, "blobs")))
		throw new Error(
			`${root} holds retained files without their journal. Recover the store from its backup or choose an empty directory.`,
		);
	await mkdir(root, { recursive: true, mode: 0o700 });
	(await openRetainedStore(root, journalOf(root))).close();
}
