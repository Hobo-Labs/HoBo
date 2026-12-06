import { LeaseStore as CoreLeaseStore } from "@hobo/ci-core/store";
import { githubCiProviders } from "./provider-contracts.js";

export class LeaseStore extends CoreLeaseStore {
	constructor(
		path: string,
		database?: ConstructorParameters<typeof CoreLeaseStore>[1],
		options?: Partial<
			NonNullable<ConstructorParameters<typeof CoreLeaseStore>[2]>
		>,
	) {
		super(path, database, { providers: githubCiProviders, ...options });
	}
}
