"""Instamart customer site (swiggy.com/instamart) search, without login: for one delivery area,
which dark store (podId) serves it, and for each keyword every product card in order with its
stock, price and Ad tag. Read-only: it only opens search pages like a shopper.

The delivery area is the site's own `userLocation` cookie (lat/lng). Area names are turned into
lat/lng with OpenStreetMap Nominatim (only the locality name is sent), cached on disk.
"""
import asyncio
import json
import re
import time
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

HOME = "https://www.swiggy.com/instamart"
SEARCH = "https://www.swiggy.com/instamart/search?custom_back=true&query={q}"
SEARCH_API = "/api/instamart/search/v2"
PAUSE_S = 15            # between searches: 10s and quicker runs got HTTP 429
THROTTLE_WAIT_S = 120   # after a 429, wait once and retry
MAX_KEYWORDS = 5
MAX_AREAS = 40
MAX_RESULTS = 40
IST = timezone(timedelta(hours=5, minutes=30))
NOMINATIM = "https://nominatim.openstreetmap.org/search"
CITY_ALIAS = {"noida 1": "noida", "gurgaon": "gurugram", "bangalore": "bengaluru"}
IMAGE_CDN = "https://instamart-media-assets.swiggy.com/swiggy/image/upload/fl_lossy,f_auto,q_auto,h_272,w_252/"
ITEM_CODE = re.compile(r"_(\d{4,})_\d+\.(?:png|jpe?g|webp)$", re.I)


class SearchError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def today() -> str:
    return datetime.now(IST).date().isoformat()


def city_name(city: str) -> str:
    c = (city or "").strip().lower()
    return CITY_ALIAS.get(c, c)


def _rupees(m) -> float | None:
    if not isinstance(m, dict) or m.get("units") in (None, ""):
        return None
    try:
        return float(m["units"]) + (m.get("nanos") or 0) / 1e9
    except (TypeError, ValueError):
        return None


def item_code(images) -> str | None:
    """The Brand Portal ITEM_CODE sits in the catalog image name: ..._458666_2.png."""
    for i in images or []:
        m = ITEM_CODE.search(str(i))
        if m:
            return m.group(1)
    return None


def parse_search(payload: dict) -> tuple[list[dict], str | None]:
    """search/v2 reply -> (product cards in page order, dark store id). Ads stay in their slot."""
    out, pods = [], []

    def walk(x):
        if isinstance(x, dict):
            if "displayName" in x and "variations" in x and "inStock" in x:
                v = (x.get("variations") or [{}])[0] or {}
                price = v.get("price") or {}
                rating = x.get("rating") or {}
                code = item_code(v.get("imageIds"))
                if v.get("podId"):
                    pods.append(str(v["podId"]))
                out.append({
                    "productId": code or str(v.get("skuId") or x.get("productId") or ""),
                    "skuId": v.get("skuId"), "name": x.get("displayName") or v.get("displayName") or "",
                    "brand": x.get("brand") or v.get("brandName") or "", "pack": v.get("quantityDescription") or "",
                    "price": _rupees(price.get("offerPrice")) or _rupees(price.get("mrp")), "mrp": _rupees(price.get("mrp")),
                    "rating": rating.get("value"), "ratingCount": rating.get("count"),
                    "isAd": any((b or {}).get("type") == "BADGE_TYPE_AD" for b in x.get("badges") or []),
                    "soldOut": not bool(x.get("inStock")), "podId": str(v.get("podId") or ""),
                    "image": IMAGE_CDN + str((v.get("imageIds") or [""])[0]) if (v.get("imageIds") or [None])[0] else None,
                })
                return
            for val in x.values():
                walk(val)
        elif isinstance(x, list):
            for val in x:
                walk(val)

    walk(payload)
    pod = max(set(pods), key=pods.count) if pods else None
    return out[:MAX_RESULTS], pod


def load_cache(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except Exception:
        return {}


async def geocode(area: str, city: str, cache_path: Path) -> tuple[float, float] | None:
    """Locality -> (lat, lng) via OpenStreetMap; cached so each area is looked up once."""
    key = f"{area.strip().lower()}|{city_name(city)}"
    cache = load_cache(cache_path)
    if key in cache:
        return tuple(cache[key]) if cache[key] else None
    q = f"{area}, {city_name(city)}, India"
    async with httpx.AsyncClient(timeout=20, headers={"User-Agent": "qcp-agent/1.0"}) as http:
        r = await http.get(NOMINATIM, params={"q": q, "format": "json", "limit": 1, "countrycodes": "in"})
    await asyncio.sleep(1.1)  # Nominatim allows one request a second
    hit = (r.json() or [None])[0] if r.status_code == 200 else None
    cache[key] = [float(hit["lat"]), float(hit["lon"])] if hit else None
    cache_path.write_text(json.dumps(cache, indent=1))
    return tuple(cache[key]) if cache[key] else None


async def set_area(ctx, lat: float, lng: float, label: str) -> None:
    loc = {"address": label, "lat": lat, "lng": lng, "id": "", "annotation": "", "name": ""}
    await ctx.add_cookies([{"name": "userLocation", "value": urllib.parse.quote(json.dumps(loc)),
                            "domain": "www.swiggy.com", "path": "/"}])


async def search(page, keyword: str) -> tuple[list[dict], str | None]:
    """Open the search page for `keyword` at the current area and read its search/v2 reply."""
    for attempt in range(2):
        got: list = []

        async def on_resp(r):
            if SEARCH_API in r.url and r.request.method == "POST":
                try:
                    got.append((r.status, await r.text()))
                except Exception:
                    pass
        page.on("response", on_resp)
        try:
            await page.goto(SEARCH.format(q=urllib.parse.quote_plus(keyword)), wait_until="domcontentloaded", timeout=60000)
            for _ in range(60):
                if got:
                    break
                await page.wait_for_timeout(250)
        finally:
            page.remove_listener("response", on_resp)
        if not got:
            raise SearchError("no_results", f"Instamart search did not answer for {keyword!r}")
        status, body = got[-1]
        throttled = status == 429 or '"statusCode":429' in body[:80]
        if throttled and attempt == 0:
            await asyncio.sleep(THROTTLE_WAIT_S)
            continue
        if throttled:
            raise SearchError("throttled", "Instamart is limiting searches (HTTP 429). Try again later.")
        if status != 200:
            raise SearchError("api_error", f"Instamart search HTTP {status}")
        try:
            return parse_search(json.loads(body))
        except json.JSONDecodeError:
            raise SearchError("api_error", "Instamart search sent an unreadable reply")
    raise SearchError("throttled", "Instamart is limiting searches")


async def check_areas(ctx, page, areas: list[dict], keywords: list[str], cache_path: Path, on_area=None) -> dict:
    """areas: [{area, city}]. Returns {date, areas: [{area, city, lat, lng, podId, results|error}]}."""
    done, first = [], True
    for a in areas[:MAX_AREAS]:
        entry = {"area": a["area"], "city": a["city"]}
        try:
            pt = await geocode(a["area"], a["city"], cache_path)
            if not pt:
                entry["error"] = "location not found"
                done.append(entry)
                continue
            entry["lat"], entry["lng"] = pt
            await set_area(ctx, pt[0], pt[1], f"{a['area'].title()}, {city_name(a['city']).title()}")
            results, pods = [], []
            for kw in keywords[:MAX_KEYWORDS]:
                if not first:
                    await asyncio.sleep(PAUSE_S)
                first = False
                products, pod = await search(page, kw)
                results.append({"keyword": kw, "products": products})
                if pod:
                    pods.append(pod)
            entry["podId"] = max(set(pods), key=pods.count) if pods else None
            entry["results"] = results
        except SearchError as e:
            entry["error"] = str(e)
            done.append(entry)
            if e.code == "throttled":
                break  # stop the run: more searches now would only deepen the block
            continue
        done.append(entry)
        if on_area:
            await on_area(entry)
    return {"date": today(), "checkedAt": time.time(), "areas": done}
