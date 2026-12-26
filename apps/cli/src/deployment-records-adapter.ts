import type { YardRuntime } from "@hobo/commands";
import {
	deploymentViewProjection,
	topologyViewProjection,
} from "@hobo/control-plane";
import type { CdHostOpener } from "./cd-delivery-command.js";
import {
	createDeploymentRecords,
	type DeploymentRecordSources,
	type DeploymentRecords,
} from "./deployment-records.js";
import { defaultHoboHome } from "./hobo-home.js";
import { readLocalDeployment } from "./local-deployment.js";
import {
	localDeploymentHidden,
	visibleDeployment,
} from "./project-ownership.js";

export interface DeploymentRecordStores {
	readonly store: YardRuntime["store"];
	readonly env?: NodeJS.ProcessEnv;
	readonly home?: string;
	readonly openCd?: CdHostOpener;
	readonly alive?: (pid: number) => boolean;
}

export async function loadDeploymentRecordReaders(): Promise<void> {
	const { loadDefaultCdHost } = await import("./cd-delivery-command.js");
	await loadDefaultCdHost();
}

export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

export function deploymentRecordSources(
	stores: DeploymentRecordStores,
): DeploymentRecordSources {
	const { store } = stores;
	return Object.freeze({
		async yard(deploymentId: string, projectDir: string) {
			const { events } = await visibleDeployment(
				store,
				projectDir,
				deploymentId,
			);
			const view = deploymentViewProjection.get(
				deploymentViewProjection.fold(events),
				deploymentId,
			);
			if (!view) return undefined;
			return {
				recordedAt: events.at(-1)?.ts ?? "",
				view,
				topology: topologyViewProjection.get(
					topologyViewProjection.fold(events),
					deploymentId,
				),
			};
		},
		async local(projectDir: string) {
			return (await localDeploymentHidden(projectDir))
				? undefined
				: readLocalDeployment(projectDir);
		},
		alive: stores.alive ?? processAlive,
		async promotions(projectDir: string) {
			const env = stores.env ?? process.env;
			const open =
				stores.openCd ??
				(await import("./cd-delivery-command.js")).openDefaultCdHost;
			const opened = await open({
				simulate: false,
				cwd: projectDir,
				env,
				home: stores.home ?? defaultHoboHome(env),
			});
			if (!opened.ok) throw new Error("The CD journal could not be opened");
			try {
				return await opened.value.host.cd.promotions.list({ limit: 200 });
			} finally {
				await opened.value.close();
			}
		},
	});
}

export function openDeploymentRecords(
	stores: DeploymentRecordStores,
): DeploymentRecords {
	return createDeploymentRecords(deploymentRecordSources(stores));
}
