import type { PoolHost } from "@alchemy.run/rivet/Host";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import * as Effect from "effect/Effect";

const unclaimedDockerfile = Effect.die(
	new AlchemyIacError(
		"RIVET_SOURCE_MISMATCH",
		"a RivetKit module claim cannot deploy a Dockerfile",
	),
);

export const rejectUnclaimedDockerfile: PoolHost["Service"]["deployDockerfile"] =
	() => unclaimedDockerfile;
