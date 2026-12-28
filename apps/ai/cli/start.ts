import { createCdOwnerSessions } from "@hobo/cli/cd-release-session";
import { gatewayServer } from "../platform/server.js";
import { load } from "./load.js";

const cwd = process.cwd();
const env = process.env;
const config = await load(cwd, env, createCdOwnerSessions({ cwd, env }));
gatewayServer(config, config.port);
