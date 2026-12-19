import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@hobo-labs/core/json";
import { isJsonString } from "@hobo-labs/core/json-value";

declare const mintedFormToken: unique symbol;
declare const authorizedForm: unique symbol;

export type FormToken = string & { readonly [mintedFormToken]: true };

export type FormAuthority<Owner> = Readonly<{
	owner: Owner;
	[authorizedForm]: true;
}>;

const LIVE_FORM_TOKENS = 4;
const FORM_TOKEN_BYTES = 32;
const MAX_PRESENTED_LENGTH = 256;

function sha256(text: string): Buffer {
	return createHash("sha256").update(text, "utf8").digest();
}

export class FormGrant {
	#digests: Buffer[] = [];

	mint(): FormToken {
		const token = randomBytes(FORM_TOKEN_BYTES).toString("base64url");
		this.#digests.push(sha256(token));
		if (this.#digests.length > LIVE_FORM_TOKENS) this.#digests.shift();
		return token as FormToken;
	}

	revoke(): void {
		this.#digests = [];
	}

	matches(presented: string): boolean {
		if (presented.length === 0 || presented.length > MAX_PRESENTED_LENGTH)
			return false;
		const digest = sha256(presented);
		let matched = false;
		for (const minted of this.#digests)
			matched = timingSafeEqual(digest, minted) || matched;
		return matched;
	}
}

export function authorizeForm<Owner extends Readonly<{ form: FormGrant }>>(
	owner: Owner,
	presented: JsonValue | undefined,
): FormAuthority<Owner> | undefined {
	if (!isJsonString(presented) || !owner.form.matches(presented))
		return undefined;
	return { owner } as FormAuthority<Owner>;
}
