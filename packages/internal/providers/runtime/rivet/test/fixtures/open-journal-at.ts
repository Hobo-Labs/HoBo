import "../../../../../../../test/setup/install-sqlite-provider.ts";
import { createActorLocalJournal } from "../../src/journal.js";

const [path = ""] = process.argv.slice(2);
process.stdout.write("ready\n");
process.stdin.once("data", () => {
	createActorLocalJournal(path).close();
	process.exit(0);
});
