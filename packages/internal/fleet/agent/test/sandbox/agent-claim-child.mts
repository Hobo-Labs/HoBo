import { claimAgentDirectory } from "../../src/sandbox/agent-directory.js";

const { path } = await claimAgentDirectory(process.argv[2] ?? "");
process.stdout.write(`${path}\n`);
setInterval(() => undefined, 60_000);
