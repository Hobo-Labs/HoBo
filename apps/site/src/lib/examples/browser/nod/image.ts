import type { BlockDevice } from "unkernel/web";
import type { Pinned } from "./guest.js";

export interface DistroImage {
	readonly size: number;
	readonly partBytes: number;
	readonly parts: readonly Pinned[];
	readonly source: Pinned;
}

export const imagePartBytes = 4 * 1024 * 1024;
export const imagePartName = /^debian-[0-9a-f]{64}\.part$/;
const partsInMemory = 8;
const loadAttempts = 3;
const readOnlyFlag = 1;

export function splitImage(
	bytes: Uint8Array,
	source: Pinned,
	sha256: (part: Uint8Array) => string,
) {
	const files = new Map<string, Uint8Array>();
	const parts: Pinned[] = [];
	for (let offset = 0; offset < bytes.length; offset += imagePartBytes) {
		const part = bytes.subarray(offset, offset + imagePartBytes);
		const digest = sha256(part);
		const url = `debian-${digest}.part`;
		files.set(url, part);
		parts.push({ url, sha256: digest });
	}
	const image: DistroImage = {
		size: bytes.length,
		partBytes: imagePartBytes,
		parts,
		source,
	};
	return { image, files };
}

export function imageDisk(
	image: DistroImage,
	load: (part: Pinned) => Promise<Uint8Array>,
): BlockDevice {
	const loaded = new Map<number, Promise<Uint8Array>>();

	async function fetchPart(index: number) {
		const part = image.parts[index];
		if (!part) throw new RangeError("The Linux image ends before this read.");
		for (let attempt = 1; ; attempt++) {
			try {
				return await load(part);
			} catch (error) {
				if (attempt === loadAttempts) throw error;
			}
		}
	}

	function partAt(index: number) {
		const bytes = loaded.get(index) ?? fetchPart(index);
		loaded.delete(index);
		loaded.set(index, bytes);
		bytes.catch(() => {
			if (loaded.get(index) === bytes) loaded.delete(index);
		});
		for (const oldest of loaded.keys()) {
			if (loaded.size <= partsInMemory) break;
			loaded.delete(oldest);
		}
		return bytes;
	}

	return {
		size: image.size,
		flags: readOnlyFlag,
		readOnly: true,
		async read(offset, views) {
			let position = offset;
			for (const view of views) {
				let filled = 0;
				while (filled < view.length) {
					const start = position % image.partBytes;
					const part = await partAt(Math.floor(position / image.partBytes));
					const chunk = part.subarray(start, start + view.length - filled);
					if (chunk.length === 0)
						throw new RangeError("The Linux image ends before this read.");
					view.set(chunk, filled);
					filled += chunk.length;
					position += chunk.length;
				}
			}
		},
		write() {
			throw new Error("The Linux image is read-only.");
		},
	};
}
