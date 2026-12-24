import { writeFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, StatementSync } from "node:sqlite";

export type StopPoint = Readonly<{
	type: string;
	stream: string;
	marker: string;
}>;

export function stopAfterCommit({ type, stream, marker }: StopPoint) {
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
}
