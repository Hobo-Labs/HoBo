import { DatabaseSync } from "node:sqlite";

const [path = "", holdMs = ""] = process.argv.slice(2);
const db = new DatabaseSync(path);
db.exec("BEGIN IMMEDIATE");
process.stdout.write("locked\n");
setTimeout(() => {
	db.exec("COMMIT");
	db.close();
}, Number(holdMs));
