import { writeFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, StatementSync } from "node:sqlite";

const [type, stream, marker] = process.argv.slice(-3);
if (!type || !stream || !marker)
	throw new Error("Name the event, its stream prefix and the marker file");

let written = false;
const run = StatementSync.prototype.run;
StatementSync.prototype.run = function (...values: SQLInputValue[]) {
	const result = run.call(this, ...values);
	if (
		values.includes(type) &&
		values.some((value) => String(value).startsWith(stream))
	)
		written = true;
	return result;
};
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
	exec.call(this, sql);
	if (sql !== "COMMIT" || !written) return;
	writeFileSync(marker, String(process.pid));
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
