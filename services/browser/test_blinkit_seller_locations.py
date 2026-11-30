"""Unit tests for the parallel Location analytics collector and SellerApi's shared limits, against a
fake Seller Hub. Run: python -m pytest services/browser/test_blinkit_seller_locations.py  (or python this_file)"""
import asyncio
import json
from urllib.parse import urlparse, parse_qs

import blinkit_seller_seo as seo
import blinkit_seller_locations as loc

seo.THROTTLE_S = 0.001  # keep the tests fast; the pacing logic is the same
seo.MIN_START_GAP_S = 0.005


class FakeHub:
    """Seller Hub with 3 products, 2 cities, 3 dark stores; caps store pages at `cap` rows."""

    def __init__(self, cap=50, fail_429_after=None, latency=0.01):
        self.cap, self.fail_429_after, self.latency = cap, fail_429_after, latency
        self.in_flight = self.max_in_flight = self.calls = 0
        self.store_products = {101: [f"P{i}" for i in range(16)], 102: ["P1"], 201: ["P2", "P3"]}

    def answer(self, path, body):
        u = urlparse(path)
        p, q = u.path.replace(seo.API, ""), {k: v[0] for k, v in parse_qs(u.query).items()}
        if p == "/serviceability/v2/cities":
            return {"cities": [{"city_id": 1, "city_name": "HR-NCR"}, {"city_id": 2, "city_name": "Delhi"}]}
        if p == "/product_expansion/performance/list":
            return {"products": [{"detail": {"item_id": i}} for i in (11, 12, 13)], "total_count": 3}
        if p.startswith("/product_expansion/performance/details/"):
            return {"cities": [{"city_name": "Gurgaon"}, {"city_name": "Delhi"}], "total_count": 2}
        if p.startswith("/serviceability/v2/city-details/"):
            cid = int(p.rsplit("/", 1)[1])
            stores = {1: [101, 102, 103], 2: [201]}[cid]
            stats = lambda f: {"active_pids_count": len(self.store_products.get(f, []))}
            return {"city_id": cid, "city_name": {1: "HR-NCR", 2: "Delhi"}[cid], "products_stats": {"active_pids_count": 3},
                    "darkstores": [{"facility_id": f, "name": f"Store {f}", "products_stats": stats(f)} for f in stores]}
        if p == "/serviceability/v2/product-expansion-at-location":
            rows = self.store_products[body["facility_ids"][0]]
            size = min(body["limit"], self.cap)
            page = rows[body["page"] * size:(body["page"] + 1) * size]
            return {"products": [{"detail": {"product_id": r, "product_name": r}, "status": "ACTIVE"} for r in page], "total_count": len(rows)}
        raise AssertionError(f"unexpected call {p}")


class FakePage:
    def __init__(self, hub):
        self.hub = hub

    async def evaluate(self, js, args):
        path, body, _headers = args
        h = self.hub
        h.calls += 1
        h.in_flight += 1
        h.max_in_flight = max(h.max_in_flight, h.in_flight)
        try:
            await asyncio.sleep(h.latency)
            if h.fail_429_after is not None and h.calls > h.fail_429_after:
                return {"status": 429, "json": None}
            return {"status": 200, "json": {"data": h.answer(path, body)}}
        finally:
            h.in_flight -= 1


def api_for(hub, concurrency):
    api = seo.SellerApi(FakePage(hub), concurrency)
    api.headers = {"access_token": "x"}  # already logged in
    return api


def test_collects_every_store_with_four_calls_in_flight():
    hub = FakeHub()
    out = asyncio.run(loc.collect_location_analytics(api_for(hub, 4)))
    stores = {s["facilityId"]: s for c in out["cities"] for s in c["darkstores"]}
    assert sorted(c["cityName"] for c in out["cities"]) == ["Delhi", "HR-NCR"]
    assert len(stores[101]["products"]) == 16 and len(stores[201]["products"]) == 2
    assert stores[103]["products"] == []  # no products there: never fetched
    assert 2 <= hub.max_in_flight <= 4


def test_reads_all_pages_when_the_server_caps_the_page_size():
    hub = FakeHub(cap=10)  # we ask for 50, Blinkit returns 10: total_count drives paging
    out = asyncio.run(loc.collect_location_analytics(api_for(hub, 4)))
    s101 = next(s for c in out["cities"] for s in c["darkstores"] if s["facilityId"] == 101)
    assert [p["productId"] for p in s101["products"]] == [f"P{i}" for i in range(16)]


def test_single_slot_runs_one_call_at_a_time():
    hub = FakeHub()
    asyncio.run(loc.collect_location_analytics(api_for(hub, 1)))
    assert hub.max_in_flight == 1


def test_a_second_429_stops_every_task():
    hub = FakeHub(fail_429_after=4)
    api = api_for(hub, 4)
    api_pause = 0.05
    orig = seo.time.time
    # make the shared 60s pause short for the test by shifting the clock forward on each read
    t = [orig()]

    def fake_time():
        t[0] += api_pause
        return t[0]
    seo.time.time = fake_time
    try:
        try:
            asyncio.run(loc.collect_location_analytics(api))
            raise AssertionError("expected rate_limited")
        except seo.SellerError as e:
            assert e.code == "rate_limited"
    finally:
        seo.time.time = orig
    calls_at_stop = hub.calls
    assert calls_at_stop < 40  # stopped early instead of finishing the run


def test_starts_are_spaced_across_tasks():
    hub = FakeHub(latency=0.05)
    starts = []
    orig = FakePage.evaluate

    async def timed(self, js, args):
        starts.append(asyncio.get_running_loop().time())
        return await orig(self, js, args)
    FakePage.evaluate = timed
    try:
        asyncio.run(loc.collect_location_analytics(api_for(hub, 4)))
    finally:
        FakePage.evaluate = orig
    gaps = [b - a for a, b in zip(starts, starts[1:])]
    assert hub.max_in_flight >= 2          # still overlapping network waits
    assert min(gaps) >= seo.MIN_START_GAP_S * 0.8  # but never two starts closer than the gap


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
