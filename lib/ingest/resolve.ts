// Shared resolution helpers used by all ingestion services (with per-run caches).
import { prisma } from "@/lib/db";

export async function skuMap(brandId: bigint): Promise<Map<string, bigint>> {
  const skus = await prisma.sku.findMany({ where: { brandId }, select: { id: true, skuCode: true } });
  return new Map(skus.map((s) => [s.skuCode, s.id]));
}

export function makeListingResolver(platformId: number) {
  const cache = new Map<string, Promise<bigint>>();
  return (skuId: bigint): Promise<bigint> => {
    const key = skuId.toString();
    let p = cache.get(key);
    if (!p) {
      p = prisma.platformListing.upsert({
        where: { skuId_platformId: { skuId, platformId } },
        create: { skuId, platformId },
        update: {},
        select: { id: true },
      }).then((l) => l.id);
      p.catch(() => cache.delete(key));
      cache.set(key, p);
    }
    return p;
  };
}

// Resolvers cache the lookup promise, not the id, so parallel callers asking for the same name share
// one query (and one create) instead of racing to insert it twice.
export function makeCityResolver() {
  const cache = new Map<string, Promise<number>>();
  return (name: string): Promise<number> => {
    let p = cache.get(name);
    if (!p) {
      p = (async () => {
        const city = await prisma.city.findFirst({ where: { name }, select: { id: true } })
          ?? await prisma.city.create({ data: { name }, select: { id: true } });
        return city.id;
      })();
      p.catch(() => cache.delete(name));
      cache.set(name, p);
    }
    return p;
  };
}

export function makeKeywordResolver(brandId: bigint) {
  const cache = new Map<string, Promise<bigint>>();
  return (term: string): Promise<bigint> => {
    let p = cache.get(term);
    if (!p) {
      p = prisma.keyword.upsert({
        where: { brandId_term: { brandId, term } },
        create: { brandId, term },
        update: {},
        select: { id: true },
      }).then((kw) => kw.id);
      p.catch(() => cache.delete(term));
      cache.set(term, p);
    }
    return p;
  };
}
