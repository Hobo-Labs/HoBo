import { execSync } from "node:child_process";

const name = "Fixture";
execSync(`cd fixture && git config user.name ${name}`);
