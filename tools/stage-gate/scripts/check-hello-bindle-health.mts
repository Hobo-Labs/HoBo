import { execFileSync } from "node:child_process";
import { transpileBytes } from "@bytecodealliance/jco-transpile";
import {
	buildHelloBindleComponent,
	emitEvidence,
} from "./hello-bindle-fixture.mts";

const build = await buildHelloBindleComponent();
const { files, imports } = await transpileBytes(build.component.bytes, {
	name: "guest",
	instantiation: "async",
	wasiShim: false,
});
if (imports.length > 0) {
	console.error(`component needs host imports: ${imports.join(", ")}`);
	process.exit(1);
}

const { "guest.js": guest, ...others } = files;
if (!guest) {
	console.error("transpiled component has no guest.js");
	process.exit(1);
}
const cores = Object.fromEntries(
	Object.entries(others)
		.filter(([name]) => name.endsWith(".wasm"))
		.map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")]),
);
const health = execFileSync(process.execPath, ["--input-type=module", "-"], {
	encoding: "utf8",
	input: `${Buffer.from(guest).toString("utf8")}
const cores = ${JSON.stringify(cores)};
const component = await instantiate(
	(name) => WebAssembly.compile(Buffer.from(cores[name], "base64")),
	{},
);
process.stdout.write(component.health());
`,
});
if (health !== "hello-bindle:ok") {
	console.error(`health export returned ${JSON.stringify(health)}`);
	process.exit(1);
}

emitEvidence({
	component_digest: build.component.digest,
	digest_sha256: build.component.digest,
	byte_length: String(build.component.bytes.length),
	media_type: build.component.mediaType,
	health_stdout: health,
});
