export type Price = {
	amount: number;
	currency: string;
	discount?: number;
};

export function total(prices: readonly Price[]): number {
	return prices.reduce((sum, price) => sum + price.amount - (price.discount ?? 0), 0);
}
