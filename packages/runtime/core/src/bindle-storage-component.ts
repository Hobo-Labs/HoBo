import {
	type AsyncComponentStart,
	startAsyncComponentSet,
} from "./bindle-async-component.js";
import {
	type AsyncBucketWitHost,
	BINDLE_BUCKET_WIT_INTERFACE,
	type BindleBucketAsyncImports,
} from "./bindle-bucket-host.js";
import {
	type AsyncKvWitHost,
	BINDLE_KV_WIT_INTERFACE,
	type BindleKvAsyncImports,
} from "./bindle-kv-host.js";

export type BindleStorageAsyncImports = BindleKvAsyncImports &
	BindleBucketAsyncImports;
export interface BindleStorageAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: BindleStorageAsyncImports) => T | Promise<T>;
}
export interface BindleStorageAsyncHosts {
	readonly kv: AsyncKvWitHost;
	readonly bucket: AsyncBucketWitHost;
}

export function instantiateBindleStorageAsync<T>(
	kv: AsyncKvWitHost,
	bucket: AsyncBucketWitHost,
	options: {
		readonly component: BindleStorageAsyncComponent<T>;
		readonly verify: (
			component: BindleStorageAsyncComponent<T>,
			hosts: BindleStorageAsyncHosts,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const hosts = Object.freeze({ kv, bucket });
	return startAsyncComponentSet(
		hosts,
		options,
		[
			{
				host: kv,
				interfaceName: BINDLE_KV_WIT_INTERFACE,
				alias: "hobo:keyvalue/store",
			},
			{
				host: bucket,
				interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
				alias: "hobo:blobstore/store",
			},
		],
		"bindle_storage",
	);
}
