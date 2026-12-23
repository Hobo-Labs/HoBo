import { parseArgs } from "node:util";

import {
	requireDigest,
	withStoreReader,
	withStoreWriter,
} from "./retained-store.mts";
import { storeLocation } from "./store-location.mts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		home: { type: "string" },
		store: { type: "string" },
		"external-store": { type: "boolean", default: false },
		bundle: { type: "string" },
		backup: { type: "string" },
	},
});
const root = await storeLocation({
	home: values.home,
	store: values.store,
	external: values["external-store"],
});
const bundle = () => requireDigest(values.bundle, "bundle");
const backup = () => requireDigest(values.backup, "backup archive");

const command = positionals.join(" ");
const withStore = ["list", "verify"].includes(command)
	? withStoreReader
	: withStoreWriter;

await withStore(root, async (store) => {
	switch (command) {
		case "list": {
			const { bundles, backups } = await store.state();
			for (const retained of bundles) {
				console.log(retained);
				for (const [archive, needed] of backups)
					if (needed === retained) console.log(`  backup ${archive}`);
			}
			return;
		}
		case "verify":
			await store.verifyBlobs(bundle());
			console.log("Every retained file matches its checksum.");
			return;
		case "keep":
			await store.verifyBlobs(bundle());
			await store.pin(bundle(), backup());
			console.log("The bundle is kept while this backup can be restored.");
			return;
		case "release":
			await store.release(backup());
			console.log("The backup no longer keeps its bundle.");
			return;
		case "forget":
			console.log(`Removed ${await store.forget(bundle())} retained files.`);
			return;
		case "clean":
			console.log(`Removed ${await store.clean()} unused files.`);
			return;
		default:
			throw new Error("Choose list, verify, keep, release, forget or clean.");
	}
});
