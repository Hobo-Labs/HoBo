import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import {
	type ParsedKeyId,
	type ParsedSealedBody,
	type ParsedSubjectRef,
	parseKeyId,
	parseSealedBody,
	parseSubjectRef,
} from "../_generated/cue/lifecycle/parse.js";
import { TenantLifecycleError } from "./errors.js";

export interface TenantKeyScope {
	readonly tenant: string;
	readonly subject?: string;
}

export interface TenantKeyMaterial {
	readonly keyId: string;
	readonly wrapped: string;
}

export interface TenantKeyTombstone extends TenantKeyScope {
	readonly statement: string;
	readonly shreddedAt: string;
}

export type TenantKeyRecord =
	| ({ readonly state: "live" } & TenantKeyMaterial)
	| { readonly state: "shredded"; readonly tombstone: TenantKeyTombstone };

export interface TenantClosure {
	readonly tenant: string;
	readonly closedAt: string;
}

export interface TenantKeyStore {
	closure(tenant: string): Promise<TenantClosure | undefined>;
	close(closure: TenantClosure): Promise<TenantClosure>;
	closures(): AsyncIterable<TenantClosure>;
	find(scope: TenantKeyScope): Promise<TenantKeyRecord | undefined>;
	mint(
		scope: TenantKeyScope,
		material: TenantKeyMaterial,
	): Promise<TenantKeyRecord>;
	shred(tombstone: TenantKeyTombstone): Promise<TenantKeyTombstone>;
	tombstones(): AsyncIterable<TenantKeyTombstone>;
}

export interface TenantKeyWrapper {
	wrap(key: Uint8Array, context: string): Promise<string>;
	unwrap(wrapped: string, context: string): Promise<Uint8Array>;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function derive(key: Uint8Array, purpose: string): Buffer {
	return Buffer.from(
		hkdfSync("sha256", key, Buffer.alloc(0), purpose, KEY_BYTES),
	);
}

function encrypt(key: Buffer, plain: Uint8Array, context: string): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(context));
	const body = Buffer.concat([cipher.update(plain), cipher.final()]);
	return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
}

function decrypt(key: Buffer, sealed: string, context: string): Buffer {
	const raw = Buffer.from(sealed, "base64url");
	if (raw.byteLength < IV_BYTES + TAG_BYTES)
		throw new TenantLifecycleError("sealed-event-invalid", "truncated seal");
	const decipher = createDecipheriv(
		"aes-256-gcm",
		key,
		raw.subarray(0, IV_BYTES),
		{ authTagLength: TAG_BYTES },
	);
	decipher.setAAD(Buffer.from(context));
	decipher.setAuthTag(raw.subarray(raw.byteLength - TAG_BYTES));
	try {
		return Buffer.concat([
			decipher.update(raw.subarray(IV_BYTES, raw.byteLength - TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		throw new TenantLifecycleError(
			"sealed-event-invalid",
			"seal does not authenticate",
		);
	}
}

export function bindingContext(...parts: readonly string[]): string {
	return JSON.stringify(parts);
}

export function createTenantKeyWrapper(secret: Uint8Array): TenantKeyWrapper {
	if (secret.byteLength < KEY_BYTES)
		throw new RangeError("tenant key wrapping needs at least 32 secret bytes");
	const key = derive(secret, "hobo.tenant-key-wrap/v1");
	return Object.freeze({
		wrap: async (plain: Uint8Array, context: string) =>
			encrypt(key, plain, context),
		unwrap: async (wrapped: string, context: string) =>
			decrypt(key, wrapped, context),
	});
}

export class DataKey {
	readonly id: ParsedKeyId;
	readonly #seal: Buffer;
	readonly #reference: Buffer;

	constructor(id: string, secret: Uint8Array) {
		this.id = parseKeyId(id);
		this.#seal = derive(secret, "hobo.tenant-seal/v1");
		this.#reference = derive(secret, "hobo.tenant-reference/v1");
	}

	seal(plain: string, context: string): ParsedSealedBody {
		return parseSealedBody(
			encrypt(this.#seal, Buffer.from(plain, "utf8"), context),
		);
	}

	open(body: string, context: string): string {
		return decrypt(this.#seal, body, context).toString("utf8");
	}

	reference(...parts: readonly string[]): string {
		return createHmac("sha256", this.#reference)
			.update(bindingContext(...parts))
			.digest("hex");
	}

	subject(id: string): ParsedSubjectRef {
		return parseSubjectRef(this.reference("subject", id));
	}
}

export interface TenantKeyCustody {
	readonly keys: TenantKeyStore;
	readonly wrapper: TenantKeyWrapper;
	readonly operatorTenant: string;
	readonly sealedBefore: (scope: TenantKeyScope) => Promise<boolean>;
}

export class KeyRing {
	readonly #custody: TenantKeyCustody;
	readonly #held = new Map<string, Promise<DataKey | "shredded">>();

	constructor(custody: TenantKeyCustody) {
		this.#custody = custody;
	}

	writing(scope: TenantKeyScope): Promise<DataKey | "shredded"> {
		return this.#hold(scope, async () => {
			const { keys, wrapper, operatorTenant, sealedBefore } = this.#custody;
			const found = await keys.find(scope);
			if (found !== undefined) return this.#open(scope, found);
			if (scope.subject === undefined && scope.tenant !== operatorTenant)
				await this.writing({ tenant: operatorTenant });
			if (await sealedBefore(scope)) {
				const raced = await keys.find(scope);
				if (raced !== undefined) return this.#open(scope, raced);
				throw new TenantLifecycleError(
					"key-missing",
					`the key store lost a key that sealed events of ${scope.tenant}; restore the key store`,
				);
			}
			const keyId = randomBytes(16).toString("hex");
			const wrapped = await wrapper.wrap(
				randomBytes(KEY_BYTES),
				this.#context(scope, keyId),
			);
			return this.#open(scope, await keys.mint(scope, { keyId, wrapped }));
		});
	}

	async reading(
		scope: TenantKeyScope,
		keyId: string,
	): Promise<DataKey | "shredded"> {
		const key = await this.#hold(scope, async () => {
			const found = await this.#custody.keys.find(scope);
			if (found === undefined)
				throw new TenantLifecycleError(
					"key-missing",
					`the key store holds neither a key nor an erasure record for ${scope.tenant}`,
				);
			return this.#open(scope, found);
		});
		if (key !== "shredded" && key.id !== keyId)
			throw new TenantLifecycleError(
				"sealed-event-invalid",
				`an event of ${scope.tenant} names a key that the key store does not hold`,
			);
		return key;
	}

	#hold(
		scope: TenantKeyScope,
		load: () => Promise<DataKey | "shredded">,
	): Promise<DataKey | "shredded"> {
		const slot = bindingContext(scope.tenant, scope.subject ?? "");
		const held = this.#held.get(slot) ?? load();
		this.#held.set(slot, held);
		return held;
	}

	#context(scope: TenantKeyScope, keyId: string): string {
		return bindingContext("wrap", scope.tenant, scope.subject ?? "", keyId);
	}

	async #open(
		scope: TenantKeyScope,
		record: TenantKeyRecord,
	): Promise<DataKey | "shredded"> {
		if (record.state === "shredded") return "shredded";
		return new DataKey(
			record.keyId,
			await this.#custody.wrapper.unwrap(
				record.wrapped,
				this.#context(scope, record.keyId),
			),
		);
	}
}
