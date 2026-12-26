import { createHash } from "node:crypto";

export function deliveryKey(
	request: Readonly<{ campId?: string; toSetId?: string; reason: string }>,
): string {
	const { campId = "", toSetId = "", reason } = request;
	return createHash("sha256")
		.update(JSON.stringify([campId, toSetId, reason]))
		.digest("hex");
}
