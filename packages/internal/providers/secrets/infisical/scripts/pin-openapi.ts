import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
	loadPactDirectory,
	pinOpenApiOperations,
} from "@hobo/testing-contract-harness";

const INFISICAL_OPENAPI_URL = "https://app.infisical.com/api/docs/json";
const pacts = fileURLToPath(new URL("../contracts/pacts", import.meta.url));
const pinned = new URL(
	"../contracts/openapi/infisical.openapi.json",
	import.meta.url,
);

const fromFlag = process.argv.indexOf("--from");
const localCopy = fromFlag === -1 ? undefined : process.argv[fromFlag + 1];
const text =
	localCopy === undefined
		? await (await fetch(INFISICAL_OPENAPI_URL)).text()
		: await readFile(localCopy, "utf8");

const document = pinOpenApiOperations(
	JSON.parse(text),
	await loadPactDirectory(pacts),
	{
		url: INFISICAL_OPENAPI_URL,
		retrievedAt: new Date().toISOString().slice(0, 10),
		sha256: createHash("sha256").update(text).digest("hex"),
	},
);
await writeFile(pinned, `${JSON.stringify(document, null, "\t")}\n`);
