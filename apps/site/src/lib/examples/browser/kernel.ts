import { bundledKernelUrl, loadKernelModule } from "unkernel/web";

export function bootAssets<T extends unknown[]>(...assets: T) {
	return Promise.all([loadKernelModule(bundledKernelUrl), ...assets] as const);
}
