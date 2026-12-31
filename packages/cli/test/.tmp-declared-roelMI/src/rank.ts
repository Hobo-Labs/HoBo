export async function rankFeed(input: { items: string[] }): Promise<{ ranked: string[] }> {
  "use training";
  // Rank feed items; stable sort as the initial implementation.
  return { ranked: [...input.items].sort() };
}
