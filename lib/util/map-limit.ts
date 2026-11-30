// Run an async function over many items with at most `limit` running at once, keeping input order.
// For DB work keep `limit` well under the Prisma pool size (default: CPU count × 2 + 1).
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Default parallelism for DB writes during an import. */
export const DB_PARALLEL = 6;
