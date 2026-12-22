import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Lockfile, parseLockfile } from "../lib/pnpm-lockfile.mts";

const projects = {
	lint: ["@biomejs/biome", "@oxlint/plugins", "oxlint"],
	examples: ["oxc-transform"],
};

function dependencyRecords(lock: Lockfile, roots: readonly string[]) {
	const packages = new Set<string>();
	const snapshots = new Set<string>();
	const queue = [...roots];
	for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
		if (snapshots.has(key)) continue;
		const snapshot = lock.snapshots.get(key);
		const record = key.replace(/\(.*$/u, "");
		if (!snapshot || !lock.packages.has(record))
			throw new Error(`Expected a locked registry package for ${key}`);
		snapshots.add(key);
		packages.add(record);
		for (const [name, version] of snapshot.deps) {
			const direct = `${name}@${version}`;
			queue.push(lock.snapshots.has(direct) ? direct : version);
		}
	}
	return {
		packages: [...lock.packages].filter(([key]) => packages.has(key)),
		snapshots: [...lock.snapshots].filter(([key]) => snapshots.has(key)),
	};
}

export function toolProject(source: string, name: keyof typeof projects) {
	const tools = projects[name];
	const lock = parseLockfile(source);
	const root = new Map(lock.importers.get(".")?.deps);
	const devDependencies: Record<string, string> = {};
	const entries: string[] = [];
	for (const name of tools) {
		const version = root.get(name);
		if (
			!version ||
			!/^\d+\.\d+\.\d+$/u.test(version) ||
			!lock.packages.has(`${name}@${version}`) ||
			!lock.snapshots.has(`${name}@${version}`)
		) {
			throw new Error(`Expected a locked registry version of ${name}`);
		}
		devDependencies[name] = version;
		entries.push(
			`      '${name}':\n        specifier: ${version}\n        version: ${version}`,
		);
	}
	if (!source.startsWith("lockfileVersion: '9.0'\n"))
		throw new Error("Unsupported pnpm lockfile format");
	const records = dependencyRecords(
		lock,
		tools.map((name) => `${name}@${root.get(name)}`),
	);
	const packages = records.packages.map(([, block]) => block).join("\n\n");
	const snapshots = records.snapshots
		.map(([, value]) => value.block)
		.join("\n\n");
	return {
		manifest: JSON.stringify({ private: true, devDependencies }),
		lockfile: `lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n${entries.join("\n")}\n\npackages:\n\n${packages}\n\nsnapshots:\n\n${snapshots}\n`,
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const name = process.argv[2];
	if (name !== "lint" && name !== "examples")
		throw new Error("Specify lint or examples");
	const project = toolProject(readFileSync("pnpm-lock.yaml", "utf8"), name);
	const dir = `.tmp/${name}-tools`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(`${dir}/package.json`, project.manifest);
	writeFileSync(`${dir}/pnpm-lock.yaml`, project.lockfile);
}
