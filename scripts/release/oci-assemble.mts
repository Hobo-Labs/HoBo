import { createHash } from "node:crypto";
import {
	closeSync,
	createReadStream,
	createWriteStream,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, posix } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip, gzip } from "node:zlib";

export type DockerfileOp =
	| { kind: "env"; pairs: readonly (readonly [string, string])[] }
	| { kind: "workdir"; path: string }
	| { kind: "user"; user: string }
	| {
			kind: "mkdir";
			paths: readonly string[];
			owned: readonly string[];
			owner: Owner | undefined;
	  }
	| {
			kind: "copy";
			source: string;
			dest: string;
			owner: Owner | undefined;
			from: string | undefined;
	  }
	| { kind: "expose"; ports: readonly string[] }
	| { kind: "volume"; paths: readonly string[] }
	| { kind: "label"; pairs: readonly (readonly [string, string])[] }
	| { kind: "healthcheck"; check: Healthcheck }
	| { kind: "stopsignal"; signal: string }
	| { kind: "entrypoint"; argv: readonly string[] }
	| { kind: "cmd"; argv: readonly string[] };

export type Owner = Readonly<{ uid: number; gid: number }>;

export type Healthcheck = Readonly<{
	Test: readonly string[];
	Interval?: number;
	Timeout?: number;
	StartPeriod?: number;
	Retries?: number;
}>;

export type AssemblyPlan = Readonly<{
	stages: ReadonlyMap<string, string>;
	ops: readonly DockerfileOp[];
}>;

type MutableHealthcheck = {
	-readonly [K in keyof Healthcheck]: Healthcheck[K];
};

export class UnsupportedDockerfile extends Error {}

function logicalLines(text: string): string[] {
	const lines: string[] = [];
	let current = "";
	for (const raw of text.split("\n")) {
		const line = raw.trimEnd();
		if (
			current === "" &&
			(line.trim() === "" || line.trimStart().startsWith("#"))
		)
			continue;
		if (line.endsWith("\\")) {
			current += `${line.slice(0, -1)} `;
			continue;
		}
		lines.push((current + line).trim());
		current = "";
	}
	if (current.trim() !== "") lines.push(current.trim());
	return lines;
}

function words(text: string): string[] {
	const out: string[] = [];
	let current = "";
	let quote: string | undefined;
	let started = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? "";
		if (quote) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && quote === '"' && index + 1 < text.length)
				current += text[++index];
			else current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			started = true;
		} else if (/\s/u.test(char)) {
			if (started) out.push(current);
			current = "";
			started = false;
		} else {
			current += char;
			started = true;
		}
	}
	if (quote) throw new UnsupportedDockerfile(`unterminated quote in ${text}`);
	if (started) out.push(current);
	return out;
}

function expand(
	text: string,
	args: ReadonlyMap<string, string>,
	env: ReadonlyMap<string, string>,
	keepUnknown = false,
): string {
	return text.replace(
		/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu,
		(whole, braced, bare) => {
			const name = braced ?? bare;
			return env.get(name) ?? args.get(name) ?? (keepUnknown ? whole : "");
		},
	);
}

function pairsOf(
	rest: string,
	args: ReadonlyMap<string, string>,
	env: ReadonlyMap<string, string>,
	keepUnknown = false,
): [string, string][] {
	const tokens = words(rest);
	if (tokens.length === 2 && !tokens[0]?.includes("=")) {
		return [[tokens[0] ?? "", expand(tokens[1] ?? "", args, env, keepUnknown)]];
	}
	return tokens.map((token) => {
		const eq = token.indexOf("=");
		if (eq <= 0)
			throw new UnsupportedDockerfile(`expected key=value, got ${token}`);
		return [
			token.slice(0, eq),
			expand(token.slice(eq + 1), args, env, keepUnknown),
		];
	});
}

function jsonArgv(rest: string): string[] {
	const parsed: unknown = JSON.parse(rest);
	if (!Array.isArray(parsed)) {
		throw new UnsupportedDockerfile(
			`expected a JSON string array, got ${rest}`,
		);
	}
	const argv: string[] = [];
	for (const item of parsed) {
		if (Object.prototype.toString.call(item) !== "[object String]") {
			throw new UnsupportedDockerfile(
				`expected a JSON string array, got ${rest}`,
			);
		}
		argv.push(String(item));
	}
	return argv;
}

function parseOwner(value: string): Owner {
	const match = /^(\d+):(\d+)$/u.exec(value);
	if (!match)
		throw new UnsupportedDockerfile(`numeric uid:gid required, got ${value}`);
	return { uid: Number(match[1]), gid: Number(match[2]) };
}

function parseMkdir(command: string): DockerfileOp {
	const [mkdirPart, chownPart, ...extra] = command
		.split("&&")
		.map((part) => words(part.trim()));
	if (extra.length > 0 || mkdirPart?.[0] !== "mkdir" || mkdirPart[1] !== "-p") {
		throw new UnsupportedDockerfile(`RUN ${command}`);
	}
	const paths = mkdirPart.slice(2);
	if (chownPart === undefined)
		return { kind: "mkdir", paths, owned: [], owner: undefined };
	if (chownPart[0] !== "chown" || chownPart[1] === undefined)
		throw new UnsupportedDockerfile(`RUN ${command}`);
	const owned = chownPart.slice(2);
	const covered = (path: string) =>
		paths.some(
			(made) =>
				made === path || made.startsWith(`${path.replace(/\/+$/u, "")}/`),
		);
	if (owned.some((path) => !covered(path)))
		throw new UnsupportedDockerfile(`RUN ${command}`);
	return { kind: "mkdir", paths, owned, owner: parseOwner(chownPart[1]) };
}

const DURATION = /^(\d+)(ms|s|m|h)$/u;
const NANOS = new Map([
	["ms", 1e6],
	["s", 1e9],
	["m", 60e9],
	["h", 3600e9],
]);

function parseHealthcheck(rest: string): Healthcheck {
	const cmdAt = rest.search(/\bCMD\b/u);
	if (cmdAt < 0) throw new UnsupportedDockerfile(`HEALTHCHECK ${rest}`);
	const check: MutableHealthcheck = {
		Test: ["CMD-SHELL", rest.slice(cmdAt + 3).trim()],
	};
	for (const flag of words(rest.slice(0, cmdAt))) {
		const match = /^--([a-z-]+)=(.+)$/u.exec(flag);
		if (!match) throw new UnsupportedDockerfile(`HEALTHCHECK flag ${flag}`);
		const [, name, value = ""] = match;
		if (name === "retries") {
			check.Retries = Number(value);
			continue;
		}
		const duration = DURATION.exec(value);
		if (!duration)
			throw new UnsupportedDockerfile(`HEALTHCHECK duration ${value}`);
		const nanos = Number(duration[1]) * (NANOS.get(duration[2] ?? "") ?? 0);
		if (name === "interval") check.Interval = nanos;
		else if (name === "timeout") check.Timeout = nanos;
		else if (name === "start-period") check.StartPeriod = nanos;
		else throw new UnsupportedDockerfile(`HEALTHCHECK flag ${flag}`);
	}
	return check;
}

export function planDockerfile(
	text: string,
	buildArgs: ReadonlyMap<string, string>,
): AssemblyPlan {
	const args = new Map<string, string>();
	const env = new Map<string, string>();
	const stages = new Map<string, string>();
	const ops: DockerfileOp[] = [];
	let base: string | undefined;
	for (const line of logicalLines(text)) {
		const space = line.search(/\s/u);
		const instruction = (space < 0 ? line : line.slice(0, space)).toUpperCase();
		const rest = space < 0 ? "" : line.slice(space + 1).trim();
		if (instruction === "ARG") {
			const [name = "", fallback] = rest.split("=", 2);
			args.set(name, buildArgs.get(name) ?? args.get(name) ?? fallback ?? "");
			continue;
		}
		if (instruction === "FROM") {
			const [image = "", as, alias] = words(rest);
			const resolved = expand(image, args, new Map());
			if (as?.toUpperCase() === "AS" && alias) {
				stages.set(alias, resolved);
				continue;
			}
			if (base !== undefined)
				throw new UnsupportedDockerfile("more than one final FROM");
			base = resolved;
			continue;
		}
		if (base === undefined)
			throw new UnsupportedDockerfile(`${instruction} before FROM`);
		switch (instruction) {
			case "ENV": {
				const pairs = pairsOf(rest, args, env, true);
				for (const [key, value] of pairs) env.set(key, value);
				ops.push({ kind: "env", pairs });
				break;
			}
			case "WORKDIR":
				ops.push({ kind: "workdir", path: expand(rest, args, env) });
				break;
			case "USER":
				ops.push({ kind: "user", user: expand(rest, args, env) });
				break;
			case "RUN":
				ops.push(parseMkdir(rest));
				break;
			case "COPY": {
				const tokens = words(rest);
				let owner: Owner | undefined;
				let from: string | undefined;
				while (tokens[0]?.startsWith("--")) {
					const flag = tokens.shift() ?? "";
					if (flag.startsWith("--chown=")) owner = parseOwner(flag.slice(8));
					else if (flag.startsWith("--from=")) from = flag.slice(7);
					else throw new UnsupportedDockerfile(`COPY flag ${flag}`);
				}
				if (tokens.length !== 2)
					throw new UnsupportedDockerfile(`COPY ${rest}`);
				ops.push({
					kind: "copy",
					source: tokens[0] ?? "",
					dest: tokens[1] ?? "",
					owner,
					from,
				});
				break;
			}
			case "EXPOSE":
				ops.push({
					kind: "expose",
					ports: words(rest).map((port) =>
						port.includes("/") ? port : `${port}/tcp`,
					),
				});
				break;
			case "VOLUME":
				ops.push({
					kind: "volume",
					paths: rest.startsWith("[") ? jsonArgv(rest) : words(rest),
				});
				break;
			case "LABEL":
				ops.push({ kind: "label", pairs: pairsOf(rest, args, env) });
				break;
			case "HEALTHCHECK":
				ops.push({ kind: "healthcheck", check: parseHealthcheck(rest) });
				break;
			case "STOPSIGNAL":
				ops.push({ kind: "stopsignal", signal: rest });
				break;
			case "ENTRYPOINT":
				ops.push({ kind: "entrypoint", argv: jsonArgv(rest) });
				break;
			case "CMD":
				ops.push({ kind: "cmd", argv: jsonArgv(rest) });
				break;
			default:
				throw new UnsupportedDockerfile(`instruction ${instruction}`);
		}
	}
	if (base === undefined) throw new UnsupportedDockerfile("no FROM");
	stages.set("", base);
	return { stages, ops };
}

type TarEntry = Readonly<{
	path: string;
	type: "file" | "dir" | "symlink" | "link";
	mode: number;
	owner: Owner;
	mtime: number;
	size: number;
	source?: string;
	offset?: number;
	linkname?: string;
	identity?: string;
}>;

function octal(value: number, width: number): string {
	return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function header(
	name: string,
	entry: TarEntry,
	typeflag: string,
	size: number,
	linkname = "",
): Buffer {
	const block = Buffer.alloc(512);
	block.write(name, 0, 100, "utf8");
	block.write(octal(entry.mode & 0o7777, 8), 100, 8, "ascii");
	block.write(octal(entry.owner.uid, 8), 108, 8, "ascii");
	block.write(octal(entry.owner.gid, 8), 116, 8, "ascii");
	block.write(octal(size, 12), 124, 12, "ascii");
	block.write(octal(entry.mtime, 12), 136, 12, "ascii");
	block.write("        ", 148, 8, "ascii");
	block.write(typeflag, 156, 1, "ascii");
	block.write(linkname, 157, 100, "utf8");
	block.write("ustar\0", 257, 6, "ascii");
	block.write("00", 263, 2, "ascii");
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(octal(sum, 7), 148, 7, "ascii");
	return block;
}

function padded(data: Buffer): Buffer[] {
	const rest = data.length % 512;
	return rest === 0 ? [data] : [data, Buffer.alloc(512 - rest)];
}

function paxRecord(key: string, value: string): string {
	const body = ` ${key}=${value}\n`;
	let length = Buffer.byteLength(body) + 1;
	while (Buffer.byteLength(`${length}${body}`) !== length) length++;
	return `${length}${body}`;
}

type StageTars = ReadonlyMap<string, number>;

function readAt(fd: number, offset: number, size: number): Buffer {
	const data = Buffer.allocUnsafe(size);
	let done = 0;
	while (done < size) {
		const read = readSync(fd, data, done, size - done, offset + done);
		if (read === 0) throw new Error("stage layer ended early");
		done += read;
	}
	return data;
}

function tarHeader(entry: TarEntry): Buffer[] {
	const chunks: Buffer[] = [];
	const name = entry.type === "dir" ? `${entry.path}/` : entry.path;
	const linkname = entry.linkname ?? "";
	const pax: string[] = [];
	if (Buffer.byteLength(name) > 100) pax.push(paxRecord("path", name));
	if (Buffer.byteLength(linkname) > 100)
		pax.push(paxRecord("linkpath", linkname));
	if (pax.length > 0) {
		const body = Buffer.from(pax.join(""), "utf8");
		chunks.push(header("PaxHeader", entry, "x", body.length), ...padded(body));
	}
	const typeflag = { file: "0", dir: "5", symlink: "2", link: "1" }[entry.type];
	const size = entry.type === "file" ? entry.size : 0;
	chunks.push(
		header(name.slice(0, 100), entry, typeflag, size, linkname.slice(0, 100)),
	);
	return chunks;
}

function tarData(entry: TarEntry, stageTars: StageTars): Buffer[] {
	if (entry.type !== "file") return [];
	if (entry.offset !== undefined) {
		const stageTar = stageTars.get(entry.identity ?? "");
		if (stageTar === undefined)
			throw new Error(`stage layer ${entry.identity} is not loaded`);
		return padded(readAt(stageTar, entry.offset, entry.size));
	}
	return entry.source === undefined ? [] : padded(readFileSync(entry.source));
}

type IgnoreRule = Readonly<{
	negate: boolean;
	requiredText: string;
	pattern: RegExp;
}>;

export function parseDockerignore(text: string): IgnoreRule[] {
	const rules: IgnoreRule[] = [];
	for (const raw of text.split("\n")) {
		let line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const negate = line.startsWith("!");
		if (negate) line = line.slice(1).trim();
		line = posix.normalize(line).replace(/^\/+|\/+$/gu, "");
		if (line === "" || line === ".") continue;
		let source = "";
		for (let index = 0; index < line.length; index++) {
			const char = line[index] ?? "";
			if (char === "*" && line[index + 1] === "*") {
				const slash = line[index + 2] === "/";
				source += slash ? "(?:.*/)?" : ".*";
				index += slash ? 2 : 1;
			} else if (char === "*") source += "[^/]*";
			else if (char === "?") source += "[^/]";
			else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
		}
		const requiredText = line
			.split(/\*\*\/|[?*]/u)
			.reduce((a, b) => (a.length >= b.length ? a : b), "");
		rules.push({
			negate,
			requiredText,
			pattern: new RegExp(`^${source}$`, "u"),
		});
	}
	return rules;
}

export function matchedRules(
	rules: readonly IgnoreRule[],
	path: string,
	inherited: readonly boolean[] = [],
): boolean[] {
	return rules.map(
		(rule, index) => inherited[index] === true || rule.pattern.test(path),
	);
}

function lastMatchingRule(
	rules: readonly IgnoreRule[],
	path: string,
	inherited: number,
): number {
	for (let i = rules.length - 1; i > inherited; i--) {
		const rule = rules[i];
		if (rule && path.includes(rule.requiredText) && rule.pattern.test(path))
			return i;
	}
	return inherited;
}

function ancestorsMatched(rules: readonly IgnoreRule[], path: string): number {
	let match = -1;
	const parts = path.split("/");
	for (let depth = 1; depth <= parts.length; depth++)
		match = lastMatchingRule(rules, parts.slice(0, depth).join("/"), match);
	return match;
}

export function ignored(rules: readonly IgnoreRule[], path: string): boolean {
	return rules[ancestorsMatched(rules, path)]?.negate === false;
}

type WalkContext = Readonly<{
	owner: Owner;
	out: TarEntry[];
	inodes: Map<string, string>;
	rules: readonly IgnoreRule[];
}>;

function walk(
	source: string,
	dest: string,
	relativePath: string | undefined,
	context: WalkContext,
	inherited: number,
): boolean {
	const { owner, out, inodes, rules } = context;
	const matched =
		relativePath !== undefined && relativePath !== "" && rules.length > 0
			? lastMatchingRule(rules, relativePath, inherited)
			: inherited;
	const skip = relativePath !== undefined && rules[matched]?.negate === false;
	const stat = lstatSync(source);
	const base = {
		path: dest,
		owner,
		mtime: Math.floor(stat.mtimeMs / 1000),
		mode: stat.mode,
		identity: `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`,
	};
	if (stat.isDirectory()) {
		const at = out.length;
		out.push({ ...base, type: "dir", size: 0 });
		let kept = !skip;
		for (const name of readdirSync(source).sort()) {
			const child =
				relativePath === undefined || rules.length === 0
					? undefined
					: relativePath === ""
						? name
						: `${relativePath}/${name}`;
			if (walk(`${source}/${name}`, `${dest}/${name}`, child, context, matched))
				kept = true;
		}
		if (!kept) out.splice(at, 1);
		return kept;
	}
	if (skip) return false;
	if (stat.isSymbolicLink()) {
		out.push({
			...base,
			type: "symlink",
			size: 0,
			linkname: readlinkSync(source),
		});
		return true;
	}
	if (!stat.isFile())
		throw new UnsupportedDockerfile(`unsupported file type at ${source}`);
	const inode = `${stat.dev}:${stat.ino}`;
	const first = stat.nlink > 1 ? inodes.get(inode) : undefined;
	if (first !== undefined) {
		out.push({ ...base, type: "link", size: 0, linkname: first });
		return true;
	}
	if (stat.nlink > 1) inodes.set(inode, dest);
	out.push({ ...base, type: "file", size: stat.size, source });
	return true;
}

const ROOT: Owner = { uid: 0, gid: 0 };

function parentDirs(
	path: string,
	epoch: number,
	owner: Owner,
	existing: Set<string>,
	out: TarEntry[],
): void {
	const parts = path.split("/").filter(Boolean);
	for (let depth = 1; depth < parts.length; depth++) {
		const dir = parts.slice(0, depth).join("/");
		if (existing.has(dir)) continue;
		existing.add(dir);
		out.push({
			path: dir,
			type: "dir",
			mode: 0o40755,
			owner,
			mtime: epoch,
			size: 0,
		});
	}
}

function numericUser(user: string): Owner {
	if (user === "root") return ROOT;
	const [uid = "", gid = uid] = user.split(":");
	if (!/^\d+$/u.test(uid) || !/^\d+$/u.test(gid))
		throw new UnsupportedDockerfile(`numeric USER required, got ${user}`);
	return { uid: Number(uid), gid: Number(gid) };
}

export type LayerInputs = Readonly<{
	baseDirs: ReadonlySet<string>;
	baseUser: string;
	contextDir: string;
	ignore: readonly IgnoreRule[];
	stages: ReadonlyMap<string, readonly TarEntry[]>;
	epoch: number;
}>;

function stageCopy(
	tree: readonly TarEntry[],
	source: string,
	dest: string,
	owner: Owner | undefined,
	out: TarEntry[],
): void {
	const from = source.replace(/^\/+|\/+$/gu, "");
	const rebase = (path: string) =>
		path === from ? dest : `${dest}${path.slice(from.length)}`;
	const inside = (path: string) => path === from || path.startsWith(`${from}/`);
	let found = false;
	for (const entry of tree) {
		if (!inside(entry.path)) continue;
		found = true;
		const copied: TarEntry = {
			...entry,
			path: rebase(entry.path),
			owner: owner ?? entry.owner,
		};
		if (entry.type !== "link") {
			out.push(copied);
			continue;
		}
		const target = entry.linkname ?? "";
		if (!inside(target))
			throw new UnsupportedDockerfile(
				`hard link ${entry.path} leaves the copied ${from}`,
			);
		out.push({ ...copied, linkname: rebase(target) });
	}
	if (!found)
		throw new UnsupportedDockerfile(`COPY --from source ${from} not found`);
}

export function layerEntries(
	plan: AssemblyPlan,
	inputs: LayerInputs,
): TarEntry[] {
	const entries: TarEntry[] = [];
	const dirs = new Set<string>(inputs.baseDirs);
	const created = new Set<string>();
	const inodes = new Map<string, string>();
	let workdir = "/";
	let user = numericUser(inputs.baseUser || "0:0");
	const resolve = (path: string) =>
		posix.resolve(workdir, path).replace(/^\/+/u, "");
	const directory = (path: string, owner: Owner, parents: Owner) => {
		if (inputs.baseDirs.has(path)) {
			throw new UnsupportedDockerfile(
				`${path} already exists in the base image`,
			);
		}
		parentDirs(`${path}/x`, inputs.epoch, parents, dirs, entries);
		const entry: TarEntry = {
			path,
			type: "dir",
			mode: 0o40755,
			owner,
			mtime: inputs.epoch,
			size: 0,
		};
		const at = entries.findIndex((item) => item.path === path);
		if (at >= 0) entries[at] = entry;
		else entries.push(entry);
		dirs.add(path);
		created.add(path);
	};
	for (const op of plan.ops) {
		if (op.kind === "user") user = numericUser(op.user);
		else if (op.kind === "workdir") {
			workdir = posix.resolve(workdir, op.path);
			const path = resolve(".");
			if (path !== "" && !dirs.has(path)) directory(path, user, user);
		} else if (op.kind === "mkdir") {
			const owned = new Set(op.owned.map(resolve));
			for (const raw of op.paths) {
				const path = resolve(raw);
				const parts = path.split("/");
				for (let depth = 1; depth <= parts.length; depth++) {
					const dir = parts.slice(0, depth).join("/");
					const owner = owned.has(dir) && op.owner ? op.owner : user;
					if (dirs.has(dir) && !created.has(dir)) {
						if (owned.has(dir))
							throw new UnsupportedDockerfile(`chown of existing ${dir}`);
						continue;
					}
					if (!created.has(dir) || owned.has(dir)) directory(dir, owner, user);
				}
			}
		} else if (op.kind === "copy") {
			const tree =
				op.from === undefined ? undefined : inputs.stages.get(op.from);
			if (op.from !== undefined && tree === undefined)
				throw new UnsupportedDockerfile(
					`COPY --from=${op.from} has no assembled stage image`,
				);
			const source = join(inputs.contextDir, op.source.replace(/^\/+/u, ""));
			const dest = resolve(op.dest);
			const merge = created.has(dest);
			if (dirs.has(dest) && !merge)
				throw new UnsupportedDockerfile(`COPY onto existing ${dest}`);
			const owner = op.owner ?? ROOT;
			parentDirs(dest, inputs.epoch, owner, dirs, entries);
			const before = entries.length;
			if (tree !== undefined) {
				const from = op.source.replace(/^\/+|\/+$/gu, "");
				if (inputs.baseDirs.has(from))
					throw new UnsupportedDockerfile(
						`COPY --from source ${from} also exists in the toolchain image`,
					);
				stageCopy(tree, op.source, dest, op.owner, entries);
			} else {
				const relativePath = posix
					.normalize(op.source)
					.replace(/^\/+|\/+$/gu, "");
				const start = relativePath === "." ? "" : relativePath;
				const parent = start ? posix.dirname(start) : ".";
				walk(
					source,
					dest,
					start,
					{ owner, out: entries, inodes, rules: inputs.ignore },
					parent === "." ? -1 : ancestorsMatched(inputs.ignore, parent),
				);
			}
			if (merge) {
				const root = entries.findIndex(
					(entry, index) => index >= before && entry.path === dest,
				);
				if (root >= 0) {
					if (entries[root]?.type !== "dir")
						throw new UnsupportedDockerfile(
							`COPY of a file onto directory ${dest}`,
						);
					entries.splice(root, 1);
				}
			}
			for (const entry of entries.slice(before))
				if (entry.type === "dir") dirs.add(entry.path);
		}
	}
	return entries;
}

function tarString(block: Buffer, start: number, length: number): string {
	const end = block.indexOf(0, start);
	return block.toString(
		"utf8",
		start,
		end < 0 || end > start + length ? start + length : end,
	);
}

type DirEvent = readonly ["dir" | "whiteout" | "opaque", string];

const PLAIN_TAR_LAYER = "application/vnd.oci.image.layer.v1.tar";
const GZIP_TAR_LAYER = `${PLAIN_TAR_LAYER}+gzip`;

function readLayerTar(path: string, mediaType: string) {
	if (mediaType === PLAIN_TAR_LAYER) return createReadStream(path);
	if (!gzipLayerType(mediaType))
		throw new UnsupportedDockerfile(`unsupported OCI layer type ${mediaType}`);
	const file = createReadStream(path);
	const gunzip = createGunzip();
	file.on("error", (error) => gunzip.destroy(error));
	return file.pipe(gunzip);
}

function gzipLayerType(mediaType: string): boolean {
	return (
		mediaType === GZIP_TAR_LAYER ||
		mediaType === "application/vnd.docker.image.rootfs.diff.tar.gzip"
	);
}

async function layerDirectoryEvents(
	path: string,
	mediaType: string,
): Promise<DirEvent[]> {
	const events: DirEvent[] = [];
	let pending: Buffer = Buffer.alloc(0);
	let skip = 0;
	let paxPath: string | undefined;
	let paxBody: Buffer | undefined;
	let paxRemaining = 0;
	for await (const chunk of readLayerTar(path, mediaType)) {
		pending =
			pending.length === 0
				? (chunk as Buffer)
				: Buffer.concat([pending, chunk as Buffer]);
		while (true) {
			if (skip > 0) {
				const take = Math.min(skip, pending.length);
				if (paxBody && paxRemaining > 0) {
					const part = pending.subarray(0, Math.min(take, paxRemaining));
					paxBody = Buffer.concat([paxBody, part]);
					paxRemaining -= part.length;
				}
				pending = pending.subarray(take);
				skip -= take;
				if (skip > 0) break;
				if (paxBody) {
					for (const record of paxBody.toString("utf8").split("\n")) {
						const match = /^\d+ path=(.*)$/u.exec(record);
						if (match) paxPath = match[1];
					}
					paxBody = undefined;
				}
			}
			if (pending.length < 512) break;
			const block = pending.subarray(0, 512);
			pending = pending.subarray(512);
			if (block.every((byte) => byte === 0)) continue;
			const size = Number.parseInt(tarString(block, 124, 12).trim() || "0", 8);
			const type = String.fromCharCode(block[156] ?? 48);
			skip = Math.ceil(size / 512) * 512;
			if (type === "x") {
				paxBody = Buffer.alloc(0);
				paxRemaining = size;
				continue;
			}
			const prefix = tarString(block, 345, 155);
			const name =
				paxPath ??
				(prefix
					? `${prefix}/${tarString(block, 0, 100)}`
					: tarString(block, 0, 100));
			paxPath = undefined;
			const clean = name.replace(/^\.?\/+/u, "").replace(/\/+$/u, "");
			const leaf = posix.basename(clean);
			if (leaf.startsWith(".wh.")) {
				const parent = posix.dirname(clean);
				if (leaf === ".wh..wh..opq") events.push(["opaque", parent]);
				else events.push(["whiteout", posix.join(parent, leaf.slice(4))]);
			} else if (type === "5" && clean !== "") events.push(["dir", clean]);
		}
	}
	return events;
}

async function unpackLayer(
	blob: string,
	tarPath: string,
	mediaType: string,
): Promise<void> {
	if (existsSync(tarPath)) return;
	mkdirSync(dirname(tarPath), { recursive: true });
	const partial = `${tarPath}.partial-${process.pid}`;
	try {
		await pipeline(readLayerTar(blob, mediaType), createWriteStream(partial));
		renameSync(partial, tarPath);
	} finally {
		rmSync(partial, { force: true });
	}
}

function paxFields(body: Buffer): Map<string, string> {
	const fields = new Map<string, string>();
	for (const record of body.toString("utf8").split("\n")) {
		const match = /^\d+ ([^=]+)=(.*)$/u.exec(record);
		if (match?.[1] !== undefined) fields.set(match[1], match[2] ?? "");
	}
	return fields;
}

const TAR_TYPES = new Map<string, TarEntry["type"]>([
	["0", "file"],
	["\0", "file"],
	["5", "dir"],
	["2", "symlink"],
	["1", "link"],
]);

export function parseLayerTar(tarPath: string, identity: string): TarEntry[] {
	const entries: TarEntry[] = [];
	const fd = openSync(tarPath, "r");
	const length = lstatSync(tarPath).size;
	let pax = new Map<string, string>();
	let offset = 0;
	try {
		while (offset + 512 <= length) {
			const block = readAt(fd, offset, 512);
			offset += 512;
			if (block.every((byte) => byte === 0)) continue;
			const size = Number.parseInt(tarString(block, 124, 12).trim() || "0", 8);
			const flag = String.fromCharCode(block[156] ?? 48);
			const start = offset;
			offset += Math.ceil(size / 512) * 512;
			if (flag === "x") {
				pax = paxFields(readAt(fd, start, size));
				continue;
			}
			if (flag === "g") continue;
			entries.push(tarHeaderEntry(block, pax, start, size, flag, identity));
			pax = new Map();
		}
	} finally {
		closeSync(fd);
	}
	return entries;
}

function tarHeaderEntry(
	block: Buffer,
	pax: ReadonlyMap<string, string>,
	start: number,
	size: number,
	flag: string,
	identity: string,
): TarEntry {
	const prefix = tarString(block, 345, 155);
	const raw =
		pax.get("path") ??
		(prefix
			? `${prefix}/${tarString(block, 0, 100)}`
			: tarString(block, 0, 100));
	const path = raw.replace(/^\.?\/+/u, "").replace(/\/+$/u, "");
	const type = TAR_TYPES.get(flag);
	if (type === undefined || posix.basename(path).startsWith(".wh."))
		throw new UnsupportedDockerfile(
			`stage layer entry ${path} (type ${flag}) cannot be copied`,
		);
	const linkname = pax.get("linkpath") ?? tarString(block, 157, 100);
	const mode = Number.parseInt(tarString(block, 100, 8).trim() || "0", 8);
	const entry: TarEntry = {
		path,
		type,
		mode,
		owner: {
			uid: Number(
				pax.get("uid") ??
					Number.parseInt(tarString(block, 108, 8).trim() || "0", 8),
			),
			gid: Number(
				pax.get("gid") ??
					Number.parseInt(tarString(block, 116, 8).trim() || "0", 8),
			),
		},
		mtime: Math.floor(
			Number(
				pax.get("mtime") ??
					Number.parseInt(tarString(block, 136, 12).trim() || "0", 8),
			),
		),
		size: type === "file" ? size : 0,
		identity,
	};
	if (type === "file") return { ...entry, offset: start };
	if (type === "dir") return entry;
	return {
		...entry,
		linkname: type === "link" ? linkname.replace(/^\.?\/+/u, "") : linkname,
	};
}

type StageListing = Readonly<{
	diffId?: string;
	entries: readonly TarEntry[];
}>;

type StageLayer = Readonly<{
	blob: string;
	tar: string;
	listing: StageListing;
	mediaType: string;
}>;

const BLOB_DIGEST = /^sha256:[0-9a-f]{64}$/u;

function blobDigestParts(digest: string): readonly [string, string] {
	if (!BLOB_DIGEST.test(digest))
		throw new Error(
			`OCI layout names a malformed blob digest: ${JSON.stringify(digest)}`,
		);
	return ["sha256", digest.slice("sha256:".length)];
}

function stageFileName(digest: string, extension: string): string {
	return `stage-${blobDigestParts(digest).join("-")}.${extension}`;
}

function stageListingPath(dir: string, digest: string): string {
	return join(dir, stageFileName(digest, "json"));
}

export type StageImage = Readonly<{
	tree: readonly TarEntry[];
	layers: ReadonlyMap<string, StageLayer>;
}>;

export async function stageImage(
	layout: string,
	base: Manifest,
	workDir: string,
): Promise<StageImage> {
	const stage = readBaseImage(layout).manifest;
	const shared = base.layers.length;
	const prefix = stage.layers
		.slice(0, shared)
		.every((layer, index) => layer.digest === base.layers[index]?.digest);
	if (!prefix || stage.layers.length <= shared)
		throw new UnsupportedDockerfile(
			"stage image does not extend the toolchain image",
		);
	const tree = new Map<string, TarEntry>();
	const layers = new Map<string, StageLayer>();
	for (const layer of stage.layers.slice(shared)) {
		const blob = blobPath(layout, layer.digest);
		const tar = join(workDir, stageFileName(layer.digest, "tar"));
		const path = stageListingPath(workDir, layer.digest);
		let listing: StageListing;
		if (existsSync(path)) listing = readJson<StageListing>(path);
		else {
			await unpackLayer(blob, tar, layer.mediaType);
			listing = { entries: parseLayerTar(tar, layer.digest) };
			writeFileSync(`${path}.tmp`, JSON.stringify(listing));
			renameSync(`${path}.tmp`, path);
		}
		layers.set(layer.digest, {
			blob,
			tar,
			listing,
			mediaType: layer.mediaType,
		});
		for (const entry of listing.entries) tree.set(entry.path, entry);
	}
	return { tree: [...tree.values()], layers };
}

function applyDirEvents(dirs: Set<string>, events: readonly DirEvent[]): void {
	const removals = events.filter(([kind]) => kind !== "dir");
	for (const [kind, path] of removals) {
		if (kind === "whiteout") dirs.delete(path);
		for (const dir of dirs) if (dir.startsWith(`${path}/`)) dirs.delete(dir);
	}
	for (const [kind, path] of events) if (kind === "dir") dirs.add(path);
}

export async function baseDirectories(
	layout: string,
	manifest: { layers: readonly Descriptor[] },
	cache: LayerCache | undefined,
): Promise<Set<string>> {
	const key = createHash("sha256")
		.update(
			manifest.layers
				.map((layer) => `${layer.digest} ${layer.mediaType}`)
				.join("\n"),
		)
		.digest("hex");
	const cached = cache ? join(cache.dir, `base-dirs-${key}.json`) : undefined;
	if (cached && existsSync(cached)) return new Set(readJson<string[]>(cached));
	const dirs = new Set<string>();
	const perLayer = await Promise.all(
		manifest.layers.map((layer) =>
			layerDirectoryEvents(blobPath(layout, layer.digest), layer.mediaType),
		),
	);
	for (const events of perLayer) applyDirEvents(dirs, events);
	if (cached) {
		mkdirSync(dirname(cached), { recursive: true });
		writeFileSync(`${cached}.tmp`, JSON.stringify([...dirs].sort()));
		renameSync(`${cached}.tmp`, cached);
	}
	return dirs;
}

type Marker = Readonly<Record<never, never>>;

export type ContainerConfig = {
	User?: string;
	Env?: string[];
	WorkingDir?: string;
	Labels?: Readonly<Record<string, string>>;
	ExposedPorts?: Readonly<Record<string, Marker>>;
	Volumes?: Readonly<Record<string, Marker>>;
	Healthcheck?: Healthcheck;
	StopSignal?: string;
	Entrypoint?: readonly string[];
	Cmd?: readonly string[];
	ArgsEscaped?: boolean;
};

export type HistoryEntry = Readonly<{
	created?: string;
	created_by?: string;
	comment?: string;
	empty_layer?: boolean;
}>;

export type ImageConfig = {
	architecture?: string;
	os?: string;
	variant?: string;
	created?: string;
	config?: ContainerConfig;
	rootfs?: { type: string; diff_ids: string[] };
	history?: HistoryEntry[];
};

export function applyConfig(
	base: ImageConfig,
	plan: AssemblyPlan,
	labels: ReadonlyMap<string, string>,
	diffIds: readonly string[],
	created: string,
): ImageConfig {
	const config: ContainerConfig = { ...base.config };
	const env = new Map<string, string>();
	for (const item of config.Env ?? []) {
		const eq = item.indexOf("=");
		env.set(item.slice(0, eq), item.slice(eq + 1));
	}
	const labelMap = new Map(Object.entries(config.Labels ?? {}));
	const ports = new Map(Object.entries(config.ExposedPorts ?? {}));
	const volumes = new Map(Object.entries(config.Volumes ?? {}));
	let workdir = config.WorkingDir || "/";
	for (const op of plan.ops) {
		if (op.kind === "env")
			for (const [key, value] of op.pairs)
				env.set(key, expand(value, new Map(), env));
		else if (op.kind === "workdir") workdir = posix.resolve(workdir, op.path);
		else if (op.kind === "user") config.User = op.user;
		else if (op.kind === "expose")
			for (const port of op.ports) ports.set(port, {});
		else if (op.kind === "volume")
			for (const path of op.paths) volumes.set(path, {});
		else if (op.kind === "label")
			for (const [key, value] of op.pairs) labelMap.set(key, value);
		else if (op.kind === "healthcheck") config.Healthcheck = op.check;
		else if (op.kind === "stopsignal") config.StopSignal = op.signal;
		else if (op.kind === "entrypoint") {
			config.Entrypoint = op.argv;
			delete config.Cmd;
		} else if (op.kind === "cmd") config.Cmd = op.argv;
	}
	for (const [key, value] of labels) labelMap.set(key, value);
	config.ArgsEscaped = true;
	config.Env = [...env].map(([key, value]) => `${key}=${value}`);
	config.WorkingDir = workdir;
	if (ports.size > 0) config.ExposedPorts = Object.fromEntries(ports);
	if (volumes.size > 0) config.Volumes = Object.fromEntries(volumes);
	config.Labels = Object.fromEntries(
		[...labelMap].sort(([a], [b]) => a.localeCompare(b)),
	);
	return {
		...base,
		created,
		config,
		rootfs: {
			type: "layers",
			diff_ids: [...(base.rootfs?.diff_ids ?? []), ...diffIds],
		},
		history: [
			...(base.history ?? []),
			...diffIds.map(() => ({
				created,
				created_by: "hobo oci-assemble",
				comment: "release app layer",
			})),
		],
	};
}

type Descriptor = {
	mediaType: string;
	digest: string;
	size: number;
	annotations?: Record<string, string>;
};

function sha256(data: Buffer | string): string {
	return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function blobPath(layout: string, digest: string): string {
	return join(layout, "blobs", ...blobDigestParts(digest));
}

function writeBlob(
	layout: string,
	data: Buffer | string,
): Descriptor & { bytes: Buffer } {
	const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
	const digest = sha256(bytes);
	const path = blobPath(layout, digest);
	mkdirSync(dirname(path), { recursive: true });
	if (!existsSync(path)) writeFileSync(path, bytes);
	return { mediaType: "", digest, size: bytes.length, bytes };
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

type Manifest = {
	schemaVersion: 2;
	mediaType?: string;
	config: Descriptor;
	layers: Descriptor[];
	manifests?: Descriptor[];
};

export type BaseImage = Readonly<{ manifest: Manifest; config: ImageConfig }>;

export function readBaseImage(layout: string): BaseImage {
	let doc = readJson<Manifest>(join(layout, "index.json"));
	while (Array.isArray(doc.manifests)) {
		const runnable = doc.manifests.filter(
			(entry) =>
				entry.annotations?.["vnd.docker.reference.type"] !==
				"attestation-manifest",
		);
		if (runnable.length !== 1)
			throw new UnsupportedDockerfile(
				`base layout names ${runnable.length} images`,
			);
		doc = readJson<Manifest>(blobPath(layout, runnable[0]?.digest ?? ""));
	}
	return {
		manifest: doc,
		config: readJson<ImageConfig>(blobPath(layout, doc.config.digest)),
	};
}

function linkOrCopy(from: string, to: string): void {
	if (existsSync(to)) return;
	mkdirSync(dirname(to), { recursive: true });
	try {
		linkSync(from, to);
	} catch {
		writeFileSync(to, readFileSync(from));
	}
}

export type LayerCache = Readonly<{ dir: string }>;

const GZIP_MEMBER_BYTES = 4 * 1024 * 1024;
const GZIP_OPTIONS = { memLevel: 9, chunkSize: 256 * 1024 } as const;

export function layerCompression(
	entries: readonly Pick<TarEntry, "type" | "path" | "size">[],
): 0 | 2 | 4 {
	if (
		entries[0]?.path.startsWith("plugins/") &&
		entries.every((entry) =>
			/^plugins\/[^/]+\/node_modules(?:\/|$)/u.test(entry.path),
		) &&
		entries.reduce((bytes, entry) => bytes + entry.size, 0) > 128 * 1024 * 1024
	)
		return 2;
	let packed = false;
	for (const entry of entries) {
		if (entry.type !== "file") continue;
		if (entry.path.startsWith("sdk/artifacts/") && entry.path.endsWith(".tgz"))
			packed = true;
		else if (entry.path !== "sdk/artifacts/MANIFEST.json") return 4;
	}
	return packed ? 0 : 4;
}

function statKey(
	entries: readonly TarEntry[],
	level: number,
	memberBytes: number,
): string {
	const hash = createHash("sha256");
	hash.update(`gzip:${memberBytes}:${GZIP_OPTIONS.memLevel}:${level}\0`);
	for (const entry of entries) {
		hash.update(
			`${entry.path}\0${entry.type}\0${entry.mode}\0${entry.owner.uid}:${entry.owner.gid}\0${entry.mtime}\0${entry.size}\0${entry.linkname ?? ""}\0${entry.identity ?? ""}\n`,
		);
	}
	return hash.digest("hex");
}

type BuiltLayer = Readonly<{ digest: string; diffId: string; size: number }>;

const gzipAsync = promisify(gzip);

class LayerWriter {
	readonly #fd: number;
	readonly #level: number;
	readonly #memberBytes: number;
	readonly #diff = createHash("sha256");
	readonly #gz = createHash("sha256");
	readonly #inFlight: Promise<Buffer>[] = [];
	readonly #limit = Math.min(5, availableParallelism() + 1);
	#pending: Buffer[] = [];
	#pendingBytes = 0;
	size = 0;
	written = 0;

	constructor(path: string, level: number, memberBytes: number) {
		this.#memberBytes = memberBytes;
		this.#level = level;
		this.#fd = openSync(path, "w");
	}

	async write(chunk: Buffer): Promise<void> {
		this.#diff.update(chunk);
		this.written += chunk.length;
		let rest = chunk;
		while (this.#pendingBytes + rest.length >= this.#memberBytes) {
			const take = this.#memberBytes - this.#pendingBytes;
			this.#pending.push(rest.subarray(0, take));
			rest = rest.subarray(take);
			await this.#flushMember();
		}
		if (rest.length > 0) {
			this.#pending.push(rest);
			this.#pendingBytes += rest.length;
		}
	}

	async #flushMember(): Promise<void> {
		const member = Buffer.concat(this.#pending);
		this.#pending = [];
		this.#pendingBytes = 0;
		this.#inFlight.push(
			gzipAsync(member, { ...GZIP_OPTIONS, level: this.#level }),
		);
		while (this.#inFlight.length >= this.#limit) await this.#drainOne();
	}

	async #drainOne(): Promise<void> {
		const gz = await this.#inFlight.shift();
		if (gz === undefined) return;
		this.#gz.update(gz);
		writeSync(this.#fd, gz);
		this.size += gz.length;
	}

	async finish(): Promise<Readonly<{ digest: string; diffId: string }>> {
		if (this.#pendingBytes > 0) await this.#flushMember();
		while (this.#inFlight.length > 0) await this.#drainOne();
		closeSync(this.#fd);
		return {
			digest: `sha256:${this.#gz.digest("hex")}`,
			diffId: `sha256:${this.#diff.digest("hex")}`,
		};
	}
}

function sameEntry(entry: TarEntry, recorded: TarEntry): boolean {
	return (
		entry.path === recorded.path &&
		entry.type === recorded.type &&
		entry.mode === recorded.mode &&
		entry.owner.uid === recorded.owner.uid &&
		entry.owner.gid === recorded.owner.gid &&
		entry.mtime === recorded.mtime &&
		entry.size === recorded.size &&
		(entry.linkname ?? "") === (recorded.linkname ?? "") &&
		(entry.type !== "file" ||
			(entry.identity === recorded.identity &&
				entry.offset === recorded.offset))
	);
}

export function reusedStageLayer(
	entries: readonly TarEntry[],
	stageLayers: ReadonlyMap<string, StageLayer>,
): (BuiltLayer & { blob: string }) | undefined {
	for (const [digest, stage] of stageLayers) {
		const { diffId, entries: recorded } = stage.listing;
		if (
			!gzipLayerType(stage.mediaType) ||
			diffId === undefined ||
			recorded.length !== entries.length
		)
			continue;
		if (
			entries.every((entry, index) => {
				const other = recorded[index];
				return other !== undefined && sameEntry(entry, other);
			})
		)
			return {
				digest,
				diffId,
				size: lstatSync(stage.blob).size,
				blob: stage.blob,
			};
	}
	return undefined;
}

async function buildLayer(
	memberBytes: number,
	index: number,
	entries: readonly TarEntry[],
	layout: string,
	cache: LayerCache | undefined,
	stageLayers: ReadonlyMap<string, StageLayer>,
): Promise<BuiltLayer> {
	const level = layerCompression(entries);
	const key = cache
		? join(cache.dir, `${statKey(entries, level, memberBytes)}.json`)
		: undefined;
	if (key && existsSync(key)) {
		const hit = readJson<BuiltLayer>(key);
		const cached = blobPath(cache?.dir ?? "", hit.digest);
		if (existsSync(cached)) {
			linkOrCopy(cached, blobPath(layout, hit.digest));
			return hit;
		}
	}
	const stageTars = new Map<string, number>();
	const partial = join(layout, `layer.partial-${process.pid}-${index}`);
	const writer = new LayerWriter(partial, level, memberBytes);
	const recorded: TarEntry[] = [];
	try {
		for (const entry of entries) {
			const digest = entry.identity ?? "";
			const stage =
				entry.offset === undefined ? undefined : stageLayers.get(digest);
			if (stage !== undefined && !stageTars.has(digest)) {
				await unpackLayer(stage.blob, stage.tar, stage.mediaType);
				stageTars.set(digest, openSync(stage.tar, "r"));
			}
			for (const chunk of tarHeader(entry)) await writer.write(chunk);
			const { source: _source, offset: _offset, ...metadata } = entry;
			recorded.push(
				entry.type === "file"
					? { ...metadata, offset: writer.written }
					: metadata,
			);
			for (const chunk of tarData(entry, stageTars)) await writer.write(chunk);
		}
		await writer.write(Buffer.alloc(1024));
	} finally {
		for (const fd of stageTars.values()) closeSync(fd);
	}
	const hashes = await writer.finish();
	const layer = { ...hashes, size: writer.size };
	const target = blobPath(layout, layer.digest);
	mkdirSync(dirname(target), { recursive: true });
	renameSync(partial, target);
	if (cache) {
		const listing: StageListing = {
			diffId: layer.diffId,
			entries: recorded.map((entry) => ({ ...entry, identity: layer.digest })),
		};
		const path = stageListingPath(cache.dir, layer.digest);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(`${path}.tmp`, JSON.stringify(listing));
		renameSync(`${path}.tmp`, path);
	}
	if (key && cache) {
		linkOrCopy(target, blobPath(cache.dir, layer.digest));
		mkdirSync(dirname(key), { recursive: true });
		writeFileSync(`${key}.tmp`, JSON.stringify(layer));
		renameSync(`${key}.tmp`, key);
	}
	return layer;
}

export type AssembleOptions = Readonly<{
	dockerfile: string;
	buildArgs: ReadonlyMap<string, string>;
	labels: ReadonlyMap<string, string>;
	baseLayout: string;
	contextDir: string;
	stageLayout?: (ref: string) => string | undefined;
	outDir: string;
	refName?: string;
	cache?: LayerCache;
	epoch?: number;
	created?: string;
}>;

type Platform = { architecture?: string; os?: string; variant?: string };

type RefAnnotations = Readonly<{
	"io.containerd.image.name": string;
	"org.opencontainers.image.ref.name": string;
}>;

type RootDescriptor = Descriptor & {
	platform: Platform;
	annotations?: RefAnnotations;
};

function refAnnotations(ref: string): RefAnnotations {
	const slash = ref.lastIndexOf("/");
	const colon = ref.lastIndexOf(":");
	const tag = colon > slash ? ref.slice(colon + 1) : "latest";
	const repo = colon > slash ? ref.slice(0, colon) : ref;
	const first = repo.split("/")[0] ?? "";
	const domain =
		repo.includes("/") &&
		(first.includes(".") || first.includes(":") || first === "localhost");
	const full = domain
		? repo
		: `docker.io/${repo.includes("/") ? repo : `library/${repo}`}`;
	return {
		"io.containerd.image.name": `${full}:${tag}`,
		"org.opencontainers.image.ref.name": tag,
	};
}

function dockerignoreText(dockerfile: string, contextDir: string): string {
	for (const candidate of [
		`${dockerfile}.dockerignore`,
		join(contextDir, ".dockerignore"),
	]) {
		if (existsSync(candidate)) return readFileSync(candidate, "utf8");
	}
	return "";
}

export type AssembledImage = Readonly<{
	digest: string;
	size: number;
	config: string;
	layers: readonly BuiltLayer[];
}>;

function rejectOverlappingFiles(entries: readonly TarEntry[]): void {
	const paths = new Map<string, TarEntry["type"]>();
	for (const { path, type } of entries) {
		const prior = paths.get(path);
		if (prior !== undefined && (prior !== "dir" || type !== "dir"))
			throw new UnsupportedDockerfile(`overlapping file at ${path}`);
		paths.set(path, type);
	}
}

function siteArchive(path: string): boolean {
	return (
		path.startsWith("site/dist/") &&
		(path.endsWith(".zip") || path.endsWith(".xz"))
	);
}

function layerGroup(path: string): string {
	const modules =
		/(?:^|\/)node_modules(?:\/(@hobo(?:-labs)?\/[^/]+)|\/|$)/u.exec(path);
	if (path.startsWith("plugins/")) {
		const plugin = path.split("/", 2).join("/");
		return modules ? `${plugin}/node_modules` : plugin;
	}
	if (modules) return modules[1] ?? "dependencies";
	if (siteArchive(path)) return "archives";
	if (path.startsWith("sdk/artifacts/") && path.endsWith(".tgz")) return path;
	if (path.endsWith(".wasm")) return "wasm";
	if (path === "site/dist/_astro" || path.startsWith("site/dist/_astro/"))
		return "assets";
	return "application";
}

function splitHardlinkSafeLayers(
	entries: readonly TarEntry[],
): readonly (readonly TarEntry[])[] {
	const groups = new Map<string, TarEntry[]>();
	const shared = new Set([
		"dependencies",
		"assets",
		"wasm",
		"application",
		"archives",
	]);
	let individualCount = 0;
	for (const entry of entries) {
		let key = layerGroup(entry.path);
		if (entry.type === "link" && key !== layerGroup(entry.linkname ?? ""))
			return [entries];
		if (!shared.has(key) && !groups.has(key)) {
			if (individualCount < 20) individualCount++;
			else key = "overflow";
		}
		const group = groups.get(key);
		if (group) group.push(entry);
		else groups.set(key, [entry]);
	}
	if (groups.size <= 1) return [entries];
	const application = groups.get("application");
	groups.delete("application");
	const ordered = [...groups.values()];
	if (application) ordered.push(application);
	return ordered;
}

export async function assembleOciImage(
	options: AssembleOptions,
): Promise<AssembledImage> {
	const plan = planDockerfile(
		readFileSync(options.dockerfile, "utf8"),
		options.buildArgs,
	);
	const epoch = options.epoch ?? 0;
	const created = options.created ?? new Date(epoch * 1000).toISOString();
	const base = readBaseImage(options.baseLayout);
	rmSync(options.outDir, { recursive: true, force: true });
	mkdirSync(options.outDir, { recursive: true });
	for (const descriptor of base.manifest.layers) {
		linkOrCopy(
			blobPath(options.baseLayout, descriptor.digest),
			blobPath(options.outDir, descriptor.digest),
		);
	}
	const stages = new Map<string, readonly TarEntry[]>();
	const stageLayers = new Map<string, StageLayer>();
	const stageWork =
		options.cache?.dir ?? join(options.outDir, "..", "stage-work");
	mkdirSync(stageWork, { recursive: true });
	for (const op of plan.ops) {
		if (op.kind !== "copy" || op.from === undefined || stages.has(op.from))
			continue;
		const ref = plan.stages.get(op.from);
		const layout = ref === undefined ? undefined : options.stageLayout?.(ref);
		if (layout === undefined)
			throw new UnsupportedDockerfile(
				`COPY --from=${op.from} needs an assembled ${ref ?? op.from} layout`,
			);
		const image = await stageImage(layout, base.manifest, stageWork);
		stages.set(op.from, image.tree);
		for (const [digest, blob] of image.layers) stageLayers.set(digest, blob);
	}
	const filesystem = plan.ops.some(
		(op) => op.kind === "copy" || op.kind === "workdir" || op.kind === "mkdir",
	);
	const entries = filesystem
		? layerEntries(plan, {
				baseDirs: await baseDirectories(
					options.baseLayout,
					base.manifest,
					options.cache,
				),
				baseUser: (base.config.config?.User as string | undefined) ?? "",
				contextDir: options.contextDir,
				ignore: parseDockerignore(
					dockerignoreText(options.dockerfile, options.contextDir),
				),
				stages,
				epoch,
			})
		: [];
	const layers: BuiltLayer[] = [];
	try {
		rejectOverlappingFiles(entries);
		const groups = filesystem ? splitHardlinkSafeLayers(entries) : [];
		const parallelSite =
			stageLayers.size === 0 &&
			groups.length <= 4 &&
			entries.some((entry) => entry.path.startsWith("site/dist/")) &&
			entries.reduce((total, entry) => total + entry.size, 0) <=
				64 * 1024 * 1024;
		const build = (group: readonly TarEntry[], index: number) =>
			buildLayer(
				group[0]?.path.startsWith("plugins/")
					? 2 * 1024 * 1024
					: GZIP_MEMBER_BYTES,
				index,
				group,
				options.outDir,
				options.cache,
				stageLayers,
			);
		if (parallelSite) {
			const results = await Promise.allSettled(groups.map(build));
			for (const result of results) {
				if (result.status === "rejected") throw result.reason;
				layers.push(result.value);
			}
		} else {
			for (const group of groups) {
				const reused = reusedStageLayer(group, stageLayers);
				if (reused === undefined)
					layers.push(await build(group, layers.length));
				else {
					linkOrCopy(reused.blob, blobPath(options.outDir, reused.digest));
					layers.push({
						digest: reused.digest,
						diffId: reused.diffId,
						size: reused.size,
					});
				}
			}
		}
	} finally {
		for (const stage of stageLayers.values())
			rmSync(stage.tar, { force: true });
	}
	const config = applyConfig(
		base.config,
		plan,
		options.labels,
		layers.map((layer) => layer.diffId),
		created,
	);
	const configBlob = writeBlob(options.outDir, JSON.stringify(config));
	const manifest = {
		schemaVersion: 2,
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		config: {
			mediaType: "application/vnd.oci.image.config.v1+json",
			digest: configBlob.digest,
			size: configBlob.size,
		},
		layers: [
			...base.manifest.layers,
			...layers.map((layer) => ({
				mediaType: GZIP_TAR_LAYER,
				digest: layer.digest,
				size: layer.size,
			})),
		],
	};
	const manifestBlob = writeBlob(options.outDir, JSON.stringify(manifest));
	const platform: Platform = {};
	if (config.architecture !== undefined)
		platform.architecture = config.architecture;
	if (config.os !== undefined) platform.os = config.os;
	if (config.variant !== undefined) platform.variant = config.variant;
	const root: RootDescriptor = {
		mediaType: manifest.mediaType,
		digest: manifestBlob.digest,
		size: manifestBlob.size,
		platform,
	};
	if (options.refName !== undefined) {
		root.annotations = refAnnotations(options.refName);
	}
	writeFileSync(
		join(options.outDir, "oci-layout"),
		JSON.stringify({ imageLayoutVersion: "1.0.0" }),
	);
	writeFileSync(
		join(options.outDir, "index.json"),
		JSON.stringify({
			schemaVersion: 2,
			mediaType: "application/vnd.oci.image.index.v1+json",
			manifests: [root],
		}),
	);
	return {
		digest: manifestBlob.digest,
		size: manifestBlob.size,
		config: configBlob.digest,
		layers,
	};
}
