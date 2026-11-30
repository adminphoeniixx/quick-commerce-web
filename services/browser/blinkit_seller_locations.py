"""Blinkit Seller Hub "Location analytics" (Inventory › Settings › Location analytics).

Same JSON endpoints the page itself calls, through the logged-in Seller Hub tab (SellerApi):
  GET  /serviceability/v2/cities                     all Blinkit cities (≈500) → id by name
  GET  /serviceability/v2/city-details/{city_id}     city product counts + serving dark stores
  POST /serviceability/v2/product-expansion-at-location
                                                     one dark store's products: level, metrics, targets

Light on Blinkit and on the server: only cities where the seller has products are opened (found from
the product-expansion CITY breakdown), and a dark store's product list is fetched only when it has at
least one active / trial / inactive / eligible product. Every call goes through SellerApi (throttled,
stops on HTTP 429). Up to CONCURRENCY calls run at once (product cities, city details and dark
stores each fan out); a stop in one task stops them all.
"""
import asyncio
import time

from blinkit_seller_seo import SellerApi, SellerError, _pages

CONCURRENCY = 4           # Seller Hub calls in flight at once (SellerApi(page, CONCURRENCY))
STORE_PAGE = 50           # products per dark-store call; paged by total_count, so a smaller server cap still works

MAX_CITIES = 250          # hard stop; a seller live in more cities than this is cut at the busiest ones
MAX_STORE_CALLS = 1500    # hard stop across all dark stores of one run
PAGE = 10                 # page size the Seller Hub UI uses


# Product-expansion city names that Location analytics files under another name.
ALIASES = {"gurgaon": "hr-ncr", "gurugram": "hr-ncr", "noida": "up-ncr", "greater noida": "up-ncr",
           "ghaziabad": "up-ncr", "bhubaneshwar": "bhubaneswar"}


def _norm(name) -> str:
    n = " ".join(str(name or "").replace("_", " ").lower().split())
    return ALIASES.get(n, n)


def _counts(stats: dict | None) -> dict:
    s = stats or {}
    return {k: int(s.get(f"{k}_pids_count") or 0) for k in ("active", "trial", "inactive", "launch_awaited")}


async def _gather(coros) -> list:
    """Runs the calls together (SellerApi caps how many are in flight); the first error cancels the rest."""
    async with asyncio.TaskGroup() as tg:
        tasks = [tg.create_task(c) for c in coros]
    return [t.result() for t in tasks]


def _unwrap(e: BaseException) -> BaseException:
    while isinstance(e, BaseExceptionGroup) and e.exceptions:
        e = e.exceptions[0]
    return e


async def _pages_by_total(fetch, key: str, page_size: int) -> list:
    """Like _pages, but trusts total_count: a server that caps the page below page_size is still read in full."""
    rows: list = []
    for page in range(30):
        data = await fetch(page, page_size) or {}
        batch = data.get(key) or []
        rows += batch
        total = data.get("total_count")
        if not batch or (total is not None and len(rows) >= int(total)) or (total is None and len(batch) < page_size):
            break
    return rows


async def _seller_city_names(api: SellerApi) -> dict[str, int]:
    """City name → number of the seller's products listed there (product-expansion, CITY view)."""
    products = await _pages(lambda p: api.call("/product_expansion/performance/list",
                            params={"page": p, "sort_by": "gmv", "filtering_enabled": "true", "limit": PAGE}), "products", PAGE)
    items = [i for i in ((row.get("detail") or {}).get("item_id") for row in products) if i]

    async def cities_of(item):
        return await _pages(lambda pg: api.call(
            f"/product_expansion/performance/details/{item}",
            params={"page": pg, "sort_by": "gmv", "filtering_enabled": "true", "aggregation": "CITY", "item_ids": item, "limit": PAGE}),
            "cities", PAGE)

    names: dict[str, int] = {}
    for cities in await _gather(cities_of(i) for i in items):
        for c in cities:
            n = _norm(c.get("city_name"))
            if n:
                names[n] = names.get(n, 0) + 1
    return names


async def collect_location_analytics(api: SellerApi) -> dict:
    try:
        return await _collect(api)
    except BaseExceptionGroup as g:  # TaskGroup wraps the first failure; callers expect a SellerError
        raise _unwrap(g)


async def _collect(api: SellerApi) -> dict:
    started = time.time()
    all_cities = (await api.call("/serviceability/v2/cities") or {})
    city_list = all_cities.get("cities") or []
    by_name = {_norm(c.get("city_name")): c for c in city_list if c.get("city_id")}

    seller_cities = await _seller_city_names(api)
    wanted, seen = [], set()
    for n, _ in sorted(seller_cities.items(), key=lambda kv: -kv[1]):
        c = by_name.get(n)
        if c and c["city_id"] not in seen:  # Noida and Ghaziabad are both UP-NCR
            seen.add(c["city_id"])
            wanted.append(c)
    if not wanted and all_cities.get("default_city_id"):
        wanted = [c for c in city_list if c.get("city_id") == all_cities["default_city_id"]]
    unmatched = sorted(n for n in seller_cities if n not in by_name)

    # 1) every wanted city's details at once
    details = await _gather(api.optional(f"/serviceability/v2/city-details/{int(c['city_id'])}") for c in wanted[:MAX_CITIES])

    # 2) every dark store with products, across all cities, at once
    store_calls = 0

    async def store_products(cid, fid):
        nonlocal store_calls

        async def fetch(page, size):
            nonlocal store_calls
            if store_calls >= MAX_STORE_CALLS:
                return {}
            store_calls += 1
            return await api.call("/serviceability/v2/product-expansion-at-location", {
                "page": page, "city_id": cid, "facility_ids": [fid], "item_ids": None, "product_ids": None,
                "limit": size, "product_name": None, "upcs": None, "levels": None, "status": None})
        try:
            return [_product(r) for r in await _pages_by_total(fetch, "products", STORE_PAGE)], None
        except SellerError as e:
            # One flaky store must not lose the whole run; login / block / 429 still stop it.
            if e.code != "api_error":
                raise
            return [], str(e)[:200]

    jobs = [(d.get("city_id"), s.get("facility_id")) for d in details if isinstance(d, dict) and "error" not in d
            for s in d.get("darkstores") or [] if s.get("facility_id") and any(_counts(s.get("products_stats")).values())]
    fetched = dict(zip([fid for _, fid in jobs], await _gather(store_products(cid, fid) for cid, fid in jobs)))

    cities = []
    for city, d in zip(wanted[:MAX_CITIES], details):
        if not isinstance(d, dict) or "error" in d:
            cities.append({"cityId": city["city_id"], "cityName": city.get("city_name"), "error": (d or {}).get("error") if isinstance(d, dict) else "no data"})
            continue
        stores = []
        for s in d.get("darkstores") or []:
            fid = s.get("facility_id")
            products, store_error = fetched.get(fid, ([], None))
            stores.append({"facilityId": fid, "name": s.get("name"), "servingWarehouse": s.get("serving_warehouse"),
                           "counts": _counts(s.get("products_stats")), "products": products, **({"error": store_error} if store_error else {})})
        cities.append({"cityId": d.get("city_id"), "cityName": d.get("city_name"), "counts": _counts(d.get("products_stats")), "darkstores": stores})

    return {"fetchedAt": int(time.time()), "seconds": round(time.time() - started), "calls": api.calls,
            "citiesAvailable": len(city_list), "unmatchedCities": unmatched, "cities": cities}


def _product(r: dict) -> dict:
    d, m, t, a = r.get("detail") or {}, r.get("metric") or {}, r.get("metric_target") or {}, r.get("assessment_period") or {}
    keys = ("cpd", "gmv", "complaint", "availability")
    return {
        "productId": d.get("product_id"), "itemId": d.get("item_id"), "name": d.get("product_name"), "upc": d.get("upc"),
        "unit": d.get("unit"), "category": d.get("business_category_name"), "imageUrl": d.get("image_url"),
        "level": d.get("expansion_level"), "status": r.get("status"), "tags": d.get("tags") or [],
        "metric": {k: m.get(k) for k in keys}, "target": {k: t.get(k) for k in keys},
        "periodStart": a.get("start_date"), "periodEnd": a.get("end_date"), "waiver": a.get("waiver"),
        # reviews arrive as plain strings on some stores and as objects on others
        "remarks": [(x.get("remark") or x.get("comment") or x) if isinstance(x, dict) else x for x in (r.get("reviews") or [])][:5],
    }


__all__ = ["collect_location_analytics", "SellerApi", "SellerError"]
