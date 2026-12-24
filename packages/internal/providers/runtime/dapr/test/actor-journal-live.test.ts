import { distributedActorHostSuite } from "@hobo/testing-conformance/runtime-authoring";
import { describe } from "vitest";
import {
	daprBinariesFromEnv,
	startDaprDeployment,
} from "./support/dapr-deployment.js";

const binaries = daprBinariesFromEnv();

describe.skipIf(binaries === undefined)(
	"the Dapr actor journal on daprd and a Redis-protocol state store",
	() => {
		distributedActorHostSuite(
			() => {
				if (binaries === undefined) throw new Error("no Dapr binaries");
				return startDaprDeployment(binaries, 2_000);
			},
			{
				timeoutMs: 60_000,
				crashBackend: (deployment) => deployment.crashStateStoreAndSidecars(),
			},
		);
	},
);
