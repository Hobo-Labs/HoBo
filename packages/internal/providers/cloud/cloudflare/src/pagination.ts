import type { DnsPagination } from "./_generated/cue/data_models/types.js";

export const pageSize = 100;

export interface PageProgress {
	readonly first: DnsPagination | undefined;
	readonly page: number;
	readonly count: number;
	readonly seen: number;
}

export function checkPagination(
	inventory: string,
	info: DnsPagination | undefined,
	{ first, page, count, seen }: PageProgress,
): number {
	if (!info) {
		if (page === 1 && count < pageSize) return count;
		throw new Error(`cloudflare: missing ${inventory} pagination`);
	}
	const { per_page: size, total_count: total, total_pages: pages } = info;
	if (
		info.page !== page ||
		info.count !== count ||
		count !== Math.min(size, total - seen) ||
		(pages !== Math.ceil(total / size) && !(total === 0 && pages === 1)) ||
		(first && (size !== first.per_page || total !== first.total_count))
	) {
		throw new Error(`cloudflare: inconsistent ${inventory} pagination`);
	}
	return total;
}
