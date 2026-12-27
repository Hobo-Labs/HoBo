import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_LOADER =
	/node:internal\/modules\/|\/ts-loader\.mts[:)]|\/node_modules\/(?:vite|vitest|@vitest\/[^/]+)\//u;
const CALLER_FRAME = 4;

const log = process.env.HOBO_SCRIPTS_READS;
const root = process.env.HOBO_SCRIPTS_READS_ROOT;

if (log && root) {
	const { appendFileSync, realpathSync } = fs;
	const seen = new Set<string>();
	let inside = false;

	const loadsModule = (): boolean => {
		const limit = Error.stackTraceLimit;
		Error.stackTraceLimit = CALLER_FRAME;
		const frames = (new Error().stack ?? "").split("\n");
		Error.stackTraceLimit = limit;
		return MODULE_LOADER.test(frames[CALLER_FRAME] ?? "");
	};

	const note = (source: fs.PathOrFileDescriptor): void => {
		const test = process.env.HOBO_SCRIPTS_READS_TEST;
		if (!test) return;
		const named = resolve(
			source instanceof URL ? fileURLToPath(source) : String(source),
		);
		const key = `${test}\t${named}`;
		if (seen.has(key) || loadsModule()) return;
		seen.add(key);
		let path: string;
		try {
			path = relative(root, realpathSync.native(named));
		} catch {
			return;
		}
		if (path === "" || path.startsWith("..") || path.startsWith(".git/"))
			return;
		if (path.split(sep).includes("node_modules")) return;
		appendFileSync(log, `${test}\t${path}\n`);
	};

	const recorded = <Read extends CallableFunction>(read: Read): Read =>
		new Proxy(read, {
			apply(target, self, args) {
				const call = () => Function.prototype.apply.call(target, self, args);
				if (inside) return call();
				note(args[0]);
				inside = true;
				try {
					return call();
				} finally {
					inside = false;
				}
			},
		});

	Object.assign(fs, {
		readFileSync: recorded(fs.readFileSync),
		readFile: recorded(fs.readFile),
		openSync: recorded(fs.openSync),
		open: recorded(fs.open),
		createReadStream: recorded(fs.createReadStream),
		copyFileSync: recorded(fs.copyFileSync),
		copyFile: recorded(fs.copyFile),
		cpSync: recorded(fs.cpSync),
		cp: recorded(fs.cp),
	});
	Object.assign(fs.promises, {
		readFile: recorded(fs.promises.readFile),
		open: recorded(fs.promises.open),
		copyFile: recorded(fs.promises.copyFile),
		cp: recorded(fs.promises.cp),
	});
	syncBuiltinESMExports();

	const entry = process.argv[1] ?? "";
	if (
		process.env.NODE_TEST_CONTEXT?.startsWith("child") &&
		entry.startsWith(`${root}/scripts/test/`)
	) {
		process.env.HOBO_SCRIPTS_READS_TEST = relative(root, entry);
		fs.readFileSync(entry);
	}
}
