import type {
	deploymentViewProjection,
	topologyViewProjection,
} from "@hobo/control-plane";
import type { DeploymentRecords } from "./deployment-records.js";

export type View = ReturnType<typeof deploymentViewProjection.get>;
export type Graph = ReturnType<typeof topologyViewProjection.get>;

export async function inspect(records: DeploymentRecords, projectDir: string) {
	const { records: found } = await records.read(projectDir, "x");
	return found.map((record) => record.mode);
}

export const receiptSchema = "hobo.local-deployment/v1";
