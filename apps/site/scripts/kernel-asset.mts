const unusedSections = ["name", "unkernel.kernel.smp.kwpatch"];

export function singleCpuKernel(kernel: Uint8Array): Uint8Array {
	const bytes = Buffer.from(kernel);
	const missing = new Set(unusedSections);
	const kept = [bytes.subarray(0, 8)];
	let offset = 8;
	const readLength = () => {
		let value = 0;
		for (let shift = 0; ; shift += 7) {
			const byte = bytes.readUInt8(offset++);
			value += (byte & 127) * 2 ** shift;
			if (byte < 128) return value;
		}
	};
	while (offset < bytes.length) {
		const start = offset;
		const isCustom = bytes.readUInt8(offset++) === 0;
		const size = readLength();
		const end = offset + size;
		const nameLength = isCustom ? readLength() : 0;
		const name = bytes.toString("utf8", offset, offset + nameLength);
		if (!isCustom || !missing.delete(name))
			kept.push(bytes.subarray(start, end));
		offset = end;
	}
	if (missing.size > 0)
		throw new Error(`The Linux kernel has no ${[...missing].join(" or ")}`);
	return Buffer.concat(kept);
}
