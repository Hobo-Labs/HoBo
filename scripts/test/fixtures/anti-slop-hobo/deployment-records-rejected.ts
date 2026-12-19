import * as controlPlane from "@hobo/control-plane";
import { deploymentViewProjection } from "@hobo/control-plane";
import { readLocalDeployment } from "./local-deployment.js";

export async function inspectLocal(projectDir: string) {
	return readLocalDeployment(projectDir);
}

export async function inspectLazily(projectDir: string) {
	const { readLocalDeployment: read } = await import("./local-deployment.js");
	return read(projectDir);
}

export function receiptPath(projectDir: string) {
	return `${projectDir}/.hobo/local-deployment.json`;
}

export const receiptFile = "local-deployment.json";

export async function graph(store: never) {
	await deploymentViewProjection.rebuildFromZero(store, "deployment:x");
	return controlPlane.topologyViewProjection.rebuildFromZero(
		store,
		"deployment:x",
	);
}
