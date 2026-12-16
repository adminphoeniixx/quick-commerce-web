"""Instamart Brand Portal (partner.instamart.in) collector: sales and ads reports.

The portal signs every API call in the browser (x-signature from its own WASM module), so this
module never calls the API itself and never reproduces the signature. It uses the portal's own
"Generate Report" buttons in the logged-in tab, sets the report's date range (and, for ads, the
report type) on the request the page sends, waits for the report and downloads the file the
portal links to. Read-only: generating a report changes nothing in the account.

Limits are the portal's: sales reports up to 31 days, ads daily (Date x Campaign) up to 3 months,
ads summary up to 1 year. Reports appear in the portal's "Available Reports" list (named qcp_*).

  sales   Sales Summary .xlsx: day x dark store x product, UNITS_SOLD and GMV (at MRP)
          -> QCP file import (platform instamart, data type sales)
  ads     Summary + Date x Campaign CSVs -> ads_campaigns / ads_daily payloads (lib/ads/ingest.ts)
  breakdowns  Placement (keyword), Product and City x Campaign CSVs (totals over a period, no date
          column) -> ads_breakdown; Search Query x Campaign (daily) -> ads_keywords (search_query)
  insights    Sales Dashboard metrics (sales, units, orders, customers, SOV, market share, CTR,
          CVR): read from the replies to the dashboard's own requests -> sales_insights
"""
import asyncio
import csv
import io
import json
import time
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlparse

PORTAL = "https://partner.instamart.in"
SALES_REPORTS = PORTAL + "/instamart/sales"
ADS_HOME = PORTAL + "/instamart/advertisement"
IST = timezone(timedelta(hours=5, minutes=30))
SALES_INSIGHTS = PORTAL + "/instamart/sales-insights"
CATALOG = PORTAL + "/im-catalog"
CATALOG_IMAGE = "https://instamart-media-assets.swiggy.com/swiggy/image/upload/fl_lossy,f_auto,q_auto,w_300/"  # 300 px, ~30 KB
CATALOG_MAX_DETAILS = 300  # attribute pages opened per sync (one page load each)
CATALOG_GAP_MS = 1500
SALES_MAX_DAYS, ADS_DAILY_MAX_DAYS, ADS_SUMMARY_MAX_DAYS, ADS_QUERY_MAX_DAYS = 31, 90, 365, 31
# Breakdown reports: report type -> (dimension in QCP, max days per report).
BREAKDOWNS = {
    "REPORT_TYPE_CAMPAIGN_X_PLACEMENT": ("keyword", ADS_DAILY_MAX_DAYS),
    "REPORT_TYPE_CAMPAIGN_X_PRODUCT": ("product", ADS_DAILY_MAX_DAYS),
    "REPORT_TYPE_CAMPAIGN_X_CITY": ("city", ADS_DAILY_MAX_DAYS),
}
SEARCH_QUERY_REPORT = "REPORT_TYPE_CAMPAIGN_X_SEARCH_QUERY"
# Sales Dashboard: the portal accepts one dimension per query (no day x city / day x product)
# and at most 100 rows per page.
INSIGHT_DIMS = {"total": [], "day": ["SALES_METRICS_DIMENSION_TYPE_DAY"],
                "city": ["SALES_METRICS_DIMENSION_TYPE_CITY_ID"], "product": ["SALES_METRICS_DIMENSION_TYPE_PRODUCT_ID"]}
INSIGHT_METRICS = ["SALES_METRICS_METRIC_TYPE_SALES", "SALES_METRICS_METRIC_TYPE_UNITS_SOLD", "SALES_METRICS_METRIC_TYPE_ORDERS",
                   "SALES_METRICS_METRIC_TYPE_CUSTOMERS", "SALES_METRICS_METRIC_TYPE_CTR", "SALES_METRICS_METRIC_TYPE_CVR",
                   "SALES_METRICS_METRIC_TYPE_SOV", "SALES_METRICS_METRIC_TYPE_MARKET_SHARE"]
INSIGHT_PAGE, INSIGHT_DAY_WINDOW, INSIGHT_WINDOW = 100, 100, 7
INSIGHT_MAX_LOADS = 40
POLL_S, REPORT_TIMEOUT_S = 20, 20 * 60
# Report files are served from the portal's S3 bucket; nothing else is downloaded.
REPORT_HOST_SUFFIX = ".amazonaws.com"


class InstamartError(Exception):
    """code: login_required | blocked | report_failed | timeout | api_error"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def ist_today() -> date:
    return datetime.now(IST).date()


def windows(start: date, end: date, days: int) -> list[tuple[date, date]]:
    """Split [start, end] into consecutive windows of at most `days` days (newest last)."""
    out, s = [], start
    while s <= end:
        e = min(end, s + timedelta(days=days - 1))
        out.append((s, e))
        s = e + timedelta(days=1)
    return out


def _ist_bounds(start: date, end: date) -> tuple[str, str]:
    a = datetime(start.year, start.month, start.day, tzinfo=IST).astimezone(timezone.utc)
    b = datetime(end.year, end.month, end.day, 23, 59, 59, 999000, tzinfo=IST).astimezone(timezone.utc)
    f = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S.") + f"{d.microsecond // 1000:03d}Z"
    return f(a), f(b)


def _range_of(r: dict) -> tuple[str, str]:
    dr = r.get("dateRange") or {}
    f = lambda d: f"{d['year']:04d}-{d['month']:02d}-{d['day']:02d}" if d else ""
    return f(dr.get("startDate")), f(dr.get("endDate"))


async def portal_page(ctx):
    page = next((p for p in ctx.pages if (urlparse(p.url).hostname or "").endswith("instamart.in")), None)
    if not page:
        page = await ctx.new_page()
        await page.goto(ADS_HOME, wait_until="domcontentloaded", timeout=60000)
    return page


async def ensure_logged_in(page) -> None:
    await page.wait_for_timeout(1500)
    host_path = urlparse(page.url)
    text = (await page.evaluate("document.body ? document.body.innerText.slice(0, 3000) : ''")).lower()
    if "/login" in host_path.path or "enter otp" in text or "send otp" in text:
        raise InstamartError("login_required", "Instamart Brand Portal is logged out: log in (email + OTP) in the agent Chrome first")
    if "access denied" in text or "you have been blocked" in text:
        raise InstamartError("blocked", "The Instamart portal returned a block page")


async def settle_route(action) -> None:
    """Finish an intercepted request, ignoring a route that is already gone (page left, tab closed).
    An error raised in a route handler would otherwise surface at the next Playwright call, such as
    closing the browser, and fail a sync whose reports were all downloaded."""
    try:
        await action
    except Exception:  # noqa: BLE001 - nothing is left to answer
        pass


class Portal:
    """Drives report generation in one logged-in portal tab. Keeps a log of what it did."""

    def __init__(self, page):
        self._page = page
        self.log: list[dict] = []

    @property
    def page(self):
        # Waiting for reports takes minutes; if the tab gets closed meanwhile, carry on in a new one
        # (same Chrome profile, same login).
        if self._page.is_closed():
            raise InstamartError("api_error", "tab closed")
        return self._page

    async def _fresh(self):
        if self._page.is_closed():
            self._page = await self._page.context.new_page()
            self.log.append({"note": "portal tab was closed; opened a new one"})
        return self._page

    async def _dismiss_popups(self) -> None:
        """Close promo modals ("December booking is now live!" etc.) that block clicks on the portal."""
        modal = self.page.locator('[data-floating-ui-portal-root="modal"]')
        for _ in range(3):
            if not await modal.count():
                return
            await self.page.keyboard.press("Escape")
            await self.page.wait_for_timeout(400)
            if not await modal.count():
                return
            close = modal.locator('button[aria-label*="lose" i], [class*="close" i]').first
            try:
                if await close.count():
                    await close.click(timeout=2000)
                    await self.page.wait_for_timeout(400)
                    continue
            except Exception:
                pass
            # No close control found: drop the overlay so the page underneath is clickable.
            await modal.evaluate_all("els => els.forEach(e => e.remove())")
            self.log.append({"note": "removed a portal popup that blocked clicks"})
            return

    async def _open_ads_reports(self, lists: list):
        await self._fresh()

        async def on_resp(r):
            if r.url.endswith("/advertiser/metrics/report/list"):
                try:
                    lists.append(json.loads(await r.text()))
                except Exception:
                    pass
        self.page.on("response", on_resp)
        try:
            await self.page.goto(ADS_HOME, wait_until="domcontentloaded", timeout=60000)
            await ensure_logged_in(self.page)
            await self.page.wait_for_timeout(3000)
            await self._dismiss_popups()
            # The second "Reports" in the side menu is the ADS one (the first is SALES).
            await self.page.get_by_text("Reports", exact=True).nth(1).click(timeout=15000)
            for _ in range(40):
                if lists:
                    break
                await self.page.wait_for_timeout(250)
        finally:
            self.page.remove_listener("response", on_resp)

    async def _open_sales_reports(self, lists: list):
        await self._fresh()

        async def on_resp(r):
            if r.url.endswith("/api/v1/sales/reports"):
                try:
                    lists.append(json.loads(await r.text()))
                except Exception:
                    pass
        self.page.on("response", on_resp)
        try:
            await self.page.goto(SALES_REPORTS, wait_until="domcontentloaded", timeout=60000)
            await ensure_logged_in(self.page)
            for _ in range(60):
                if lists:
                    break
                await self.page.wait_for_timeout(250)
        finally:
            self.page.remove_listener("response", on_resp)

    async def _generate(self, open_fn, pattern: str, rewrite) -> dict:
        """Open the report page, press Generate Report with the request body rewritten, return the reply."""
        created: list = []

        async def route(r):
            body = json.loads(r.request.post_data_buffer.decode())
            rewrite(body)
            resp = await r.fetch(post_data=json.dumps(body))
            try:
                created.append({"status": resp.status, "json": json.loads(await resp.text())})
            except Exception:
                created.append({"status": resp.status, "json": None})
            await settle_route(r.fulfill(response=resp))

        await self._fresh()
        await self.page.route(pattern, route)
        try:
            await open_fn([])
            await self.page.wait_for_timeout(1500)
            await self._dismiss_popups()
            await self.page.get_by_role("button", name="Generate Report").click(timeout=15000)
            for _ in range(60):
                if created:
                    break
                await self.page.wait_for_timeout(250)
        finally:
            await self.page.unroute(pattern)
        if not created:
            raise InstamartError("api_error", "Pressing Generate Report sent no request (the page may have changed)")
        if created[0]["status"] != 200:
            raise InstamartError("api_error", f"Report request refused: HTTP {created[0]['status']}")
        return created[0]["json"] or {}

    async def request_sales(self, start: date, end: date) -> tuple[str, str]:
        if (end - start).days + 1 > SALES_MAX_DAYS:
            raise ValueError("Sales reports cover at most 31 days")
        a, b = _ist_bounds(start, end)

        def rewrite(body):
            body["sales_metrics_query"]["interval"] = {"start_time": a, "end_time": b}
        await self._generate(self._open_sales_reports, "**/api/v1/sales/report", rewrite)
        self.log.append({"requested": "sales", "from": start.isoformat(), "to": end.isoformat()})
        return start.isoformat(), end.isoformat()

    async def request_ads(self, report_type: str, start: date, end: date, name: str) -> str:
        limit = (ADS_SUMMARY_MAX_DAYS if report_type == "REPORT_TYPE_SUMMARY"
                 else ADS_QUERY_MAX_DAYS if report_type == SEARCH_QUERY_REPORT else ADS_DAILY_MAX_DAYS)
        if (end - start).days + 1 > limit:
            raise ValueError(f"{report_type} covers at most {limit} days")

        def rewrite(body):
            body["report_type"] = report_type
            body["report_name"] = name
            for f in body["advertiser_metrics_query"]["filters"]["filters"]:
                if f.get("metric_filter") == "METRIC_FILTER_TYPE_DATE":
                    f["values"] = [{"s_value": start.isoformat()}, {"s_value": end.isoformat()}]
        await self._generate(self._open_ads_reports, "**/api/v1/advertiser/metrics/report", rewrite)
        self.log.append({"requested": report_type, "name": name, "from": start.isoformat(), "to": end.isoformat()})
        return name

    async def _wait(self, open_fn, pick, wanted: list) -> dict:
        """Poll the report list until every wanted report has a download URL. Returns key -> url."""
        deadline, urls = time.time() + REPORT_TIMEOUT_S, {}
        while True:
            lists: list = []
            await open_fn(lists)
            for r in (lists[-1].get("reports", []) if lists else []):
                k = pick(r)
                if k in wanted and k not in urls:
                    if r.get("reportStatus") == "STATUS_FAILED":
                        raise InstamartError("report_failed", f"Instamart could not build report {k}")
                    if r.get("downloadUrl"):
                        urls[k] = r["downloadUrl"]
            if all(k in urls for k in wanted):
                return urls
            if time.time() > deadline:
                raise InstamartError("timeout", f"Reports not ready after {REPORT_TIMEOUT_S // 60} minutes: {[k for k in wanted if k not in urls]}")
            await asyncio.sleep(POLL_S)

    async def wait_sales(self, ranges: list[tuple[str, str]]) -> dict:
        return await self._wait(self._open_sales_reports, _range_of, ranges)

    async def wait_ads(self, names: list[str]) -> dict:
        return await self._wait(self._open_ads_reports, lambda r: r.get("name"), names)

    async def download(self, url: str) -> bytes:
        u = urlparse(url)
        if u.scheme != "https" or not (u.hostname or "").endswith(REPORT_HOST_SUFFIX):
            raise InstamartError("api_error", f"Unexpected report host {u.hostname!r}")
        for attempt in range(3):  # a dropped connection must not lose a report the portal took minutes to build
            try:
                r = await (await self._fresh()).context.request.get(url, timeout=120000)
                break
            except Exception as e:  # noqa: BLE001 - the message holds the signed link: never pass it on
                self.log.append({"download_retry": attempt + 1, "error": type(e).__name__})
                if attempt == 2:
                    raise InstamartError("api_error", "Report download failed: the connection dropped 3 times") from None
                await asyncio.sleep(3 * (attempt + 1))
        if r.status != 200:
            raise InstamartError("api_error", f"Report download failed: HTTP {r.status}")
        return await r.body()


    async def _open_until(self, url: str, ready, wait_s: int) -> bool:
        """Open a portal page and wait until `ready()`. Waits for the page's data, not for its load
        event, and opens it again (3 times in all) when it hangs."""
        for attempt in range(3):
            try:
                await self.page.goto(url, wait_until="commit", timeout=30000)
            except Exception as e:  # noqa: BLE001 - tried again, and logged
                self.log.append({"page_error": url, "try": attempt + 1, "error": str(e)[:120]})
                await self.page.wait_for_timeout(3000)
                continue
            for i in range(wait_s * 4):
                if ready():
                    return True
                if i == 20:  # 5 s without data: a logged-out or block page never sends any
                    await ensure_logged_in(self.page)
                await self.page.wait_for_timeout(250)
        return False

    async def catalog(self, max_details: int = CATALOG_MAX_DETAILS) -> dict:
        """Read My Catalog the way its pages do: the list page's own list_spins / get_spin_metrics
        replies, then each product's attribute page (get_spin_details). Read-only: the attribute page
        is an edit form, but nothing on it is clicked or submitted.
        -> {"spins": [...], "total": n, "metrics": {...}, "details": {spinId: {...}}}"""
        got: dict = {}

        async def on_resp(r):
            name = r.url.rsplit("/", 1)[-1].split("?", 1)[0]
            if "brand-portal-service" in r.url and name in ("list_spins", "get_spin_metrics", "get_spin_details") and r.status == 200:
                try:
                    got.setdefault(name, []).append(await r.json())
                except Exception:  # noqa: BLE001 - a reply that is not JSON is skipped
                    pass

        page = await self._fresh()
        page.on("response", on_resp)
        try:
            if not await self._open_until(CATALOG, lambda: got.get("list_spins"), 25):
                raise InstamartError("api_error", "My Catalog did not load after 3 tries. Sync again later.")
            await page.wait_for_timeout(1500)  # the health score comes in its own reply
            first = got["list_spins"][0]
            spins = [s for reply in got["list_spins"] for s in reply.get("spins", [])]
            spins = list({s["id"]: s for s in spins}.values())
            details: dict = {}
            misses = 0  # products in a row without a reply
            for s in spins[:max_details]:
                find = lambda sid=s["id"]: next((d for d in got.get("get_spin_details", []) if d.get("spinId") == sid), None)
                if await self._open_until(f"{CATALOG}/spin/{s['id']}/edit-attributes", find, 15):
                    details[s["id"]], misses = find(), 0
                else:
                    misses += 1
                    if misses == 3:  # the portal stopped answering: keep what is here
                        break
                await page.wait_for_timeout(CATALOG_GAP_MS)
        finally:
            page.remove_listener("response", on_resp)
        metrics = {m.get("metricName"): (m.get("metricValue") or {}).get("stringValue") for reply in got.get("get_spin_metrics", []) for m in reply.get("metricsResults", [])}
        self.log.append({"catalog": len(spins), "total": first.get("totalSpinsCount"), "details": len(details), "more": bool(first.get("nextPageToken"))})
        return {"spins": spins, "total": first.get("totalSpinsCount"), "metrics": metrics, "details": details}

    async def sales_insights(self, queries: list[dict]) -> list[dict]:
        """Run Sales Dashboard queries through the dashboard's own requests.

        Each page load sends a few POST /api/v1/sales/metric requests; each one is sent with the next
        query's dimension, date range and page instead (the page signs it as usual), and the reply is
        kept. Reloads until every query (and every further page of rows) has a reply.
        queries: {"key", "dimension" (INSIGHT_DIMS key), "from", "to"} -> [{**query, "rows"}]."""
        todo = [dict(q, offset=0) for q in queries]
        done: dict = {}
        in_flight = 0  # queries sent whose reply is not in yet

        async def route(r):
            nonlocal in_flight
            if not todo:
                await settle_route(r.continue_())
                return
            q = todo.pop(0)
            in_flight += 1
            try:
                await answer(r, q)
            finally:
                in_flight -= 1

        async def answer(r, q):
            try:
                body = json.loads(r.request.post_data_buffer.decode())
                m = body["salesMetricsQuery"]
                a, b = date.fromisoformat(q["from"]), date.fromisoformat(q["to"])
                m["dimensions"] = INSIGHT_DIMS[q["dimension"]]
                m["metrics"] = INSIGHT_METRICS
                m["paginationContext"] = {"offset": str(q["offset"]), "size": INSIGHT_PAGE}
                m["tagFilters"] = []
                m["filter"] = {"logicalOperator": "LOGICAL_OPERATOR_AND", "filters": [{
                    "field": "METRIC_FILTER_TYPE_DATE", "comparisonOperator": "COMPARISON_OPERATOR_BETWEEN", "values": [],
                    "dateRange": {"startDate": {"year": a.year, "month": a.month, "day": a.day},
                                  "endDate": {"year": b.year, "month": b.month, "day": b.day}}}]}
                resp = await r.fetch(post_data=json.dumps(body))
                text = await resp.text()
            except Exception as e:  # noqa: BLE001 - reported once the page loads stop
                raise_later.append(InstamartError("api_error", f"Sales dashboard query failed: {str(e)[:200]}"))
                await settle_route(r.abort())
                return
            if resp.status != 200:
                self.log.append({"insights_error": q["key"], "status": resp.status, "reply": text[:200]})
                raise_later.append(InstamartError("api_error", f"Sales dashboard query refused: HTTP {resp.status} {text[:200]}"))
            else:
                reply = json.loads(text)
                done.setdefault(q["key"], dict(q, rows=[]))["rows"].extend(reply.get("rows", []))
                nxt = reply.get("nextOffset")
                if nxt and str(nxt) != str(q["offset"]):
                    todo.insert(0, dict(q, offset=int(nxt)))
            await settle_route(r.fulfill(response=resp))

        raise_later: list = []
        await self._fresh()
        await self.page.route("**/api/v1/sales/metric", route)
        try:
            for _ in range(INSIGHT_MAX_LOADS):
                if not todo or raise_later:
                    break
                before = len(todo)
                await self.page.goto(SALES_INSIGHTS, wait_until="domcontentloaded", timeout=60000)
                await ensure_logged_in(self.page)
                for _ in range(60):  # up to 15 s for the dashboard's requests
                    await self.page.wait_for_timeout(250)
                    if (not todo and not in_flight) or raise_later:
                        break
                # Leaving the page drops requests still waiting for a reply, and a reply can add a
                # further page of rows to `todo`: let them finish first (up to 30 s more).
                for _ in range(120):
                    if not in_flight:
                        break
                    await self.page.wait_for_timeout(250)
                if len(todo) == before and not raise_later:
                    raise InstamartError("api_error", "The sales dashboard sent no data requests (the page may have changed)")
        finally:
            await self.page.unroute("**/api/v1/sales/metric")
        if raise_later:
            raise raise_later[0]
        missing = [q["key"] for q in queries if q["key"] not in done]
        if todo or missing:
            raise InstamartError("timeout", f"Sales dashboard queries left after {INSIGHT_MAX_LOADS} page loads: {len(todo) or len(missing)}")
        self.log.append({"insights": len(queries), "replies": len(done)})
        return [done[q["key"]] for q in queries if q["key"] in done]

# ── ads CSV → QCP payloads ──────────────────────────────────────────────────────────

def csv_rows(data: bytes) -> list[dict]:
    """The ads CSV starts with a 'Selected Filters' block; the table starts at the CAMPAIGN_ID header."""
    lines = data.decode("utf-8-sig", "replace").splitlines()
    start = next((i for i, l in enumerate(lines) if l.startswith(("CAMPAIGN_ID,", "METRICS_DATE,"))), None)
    if start is None:
        return []
    return [r for r in csv.DictReader(io.StringIO("\n".join(lines[start:]))) if r.get("CAMPAIGN_ID")]


def num(v) -> float:
    try:
        return float(str(v).replace("%", "").replace(",", "").strip())
    except (TypeError, ValueError):
        return 0.0


def _status(v: str) -> str:
    s = (v or "").replace("CAMPAIGN_STATUS_", "")
    # BOOKED = scheduled/booked (the dashboard can still show it as paused): kept as is, never shown as ACTIVE.
    return {"LIVE": "ACTIVE", "RUNNING": "ACTIVE"}.get(s, s or "UNKNOWN")


def _type(r: dict) -> str:
    bid = (r.get("BIDDING_TYPE") or "").replace("BIDDING_STRATEGY_TYPE_", "")
    return f"INSTAMART_{bid}" if bid else "INSTAMART"


def campaigns_payload(summary: list[dict], start: date, end: date) -> dict:
    campaigns, details = [], {}
    for r in summary:
        cid = r["CAMPAIGN_ID"]
        campaigns.append({"id": cid, "campaign_name": r.get("CAMPAIGN_NAME") or cid, "campaign_type": _type(r),
                          "campaign_status": _status(r.get("CAMPAIGN_STATUS", "")),
                          "start_ts": f"{r['CAMPAIGN_START_DATE']} 00:00:00+05:30" if r.get("CAMPAIGN_START_DATE") else None,
                          "end_ts": f"{r['CAMPAIGN_END_DATE']} 23:59:59+05:30" if r.get("CAMPAIGN_END_DATE") else None})
        details[cid] = {
            "name": r.get("CAMPAIGN_NAME"), "objective_type": None if r.get("GOAL") in (None, "", "NA") else r["GOAL"],
            "campaign_budget": num(r.get("TOTAL_BUDGET")), "pacing_type": r.get("BUDGET_TYPE") or None,
            "billed_amount": num(r.get("TOTAL_BUDGET_BURNT")), "impressions_served": num(r.get("TOTAL_IMPRESSIONS")),
            "campaign_sales": num(r.get("TOTAL_GMV")), "campaign_atc": num(r.get("TOTAL_A2C")),
            "clicks": num(r.get("TOTAL_CLICKS")), "conversions": num(r.get("TOTAL_CONVERSIONS")), "roi": num(r.get("TOTAL_ROI")),
            "city_count": num(r.get("CITY_COUNT")), "keyword_count": num(r.get("KEYWORD_COUNT")), "product_count": num(r.get("PRODUCT_COUNT")),
            "bidding": r.get("BIDDING_TYPE"), "ecpm": r.get("eCPM"), "ecpc": r.get("eCPC"),
            "lifetime_window": {"from": start.isoformat(), "to": end.isoformat()}, "source": "instamart_summary_report",
        }
    return {"from": start.isoformat(), "to": end.isoformat(), "campaigns": campaigns, "details": details}


def daily_payload(rows: list[dict], start: date, end: date) -> dict:
    series: dict = {}
    for r in rows:
        d = (r.get("METRICS_DATE") or "")[:10]
        if not d:
            continue
        total, direct = num(r.get("TOTAL_GMV")), num(r.get("TOTAL_DIRECT_GMV_7_DAYS"))
        series.setdefault(r["CAMPAIGN_ID"], {})[d] = {
            "budget_consumed": num(r.get("TOTAL_BUDGET_BURNT")), "impressions": num(r.get("TOTAL_IMPRESSIONS")),
            "ctr": num(r.get("TOTAL_CTR")),  # percent, like Blinkit's
            "total_atc": num(r.get("TOTAL_A2C")), "direct_atc": 0, "indirect_atc": 0,
            "total_sales": total, "direct_sales": min(direct, total), "indirect_sales": max(total - direct, 0),
            "total_quantities_sold": num(r.get("TOTAL_CONVERSIONS")), "direct_quantities_sold": 0, "indirect_quantities_sold": 0,
            "new_users_acquired": num(r.get("TOTAL_ATTRIBUTED_USER_COUNT")),
        }
    return {"from": start.isoformat(), "to": end.isoformat(), "campaigns": series}


# ── breakdown reports → QCP payloads ────────────────────────────────────────────────

def opt_num(v) -> float | None:
    """Optional number: the portal writes NA (or nothing) where a metric does not apply."""
    t = str(v if v is not None else "").replace("%", "").replace(",", "").strip()
    if t in ("", "NA", "-"):
        return None
    try:
        return float(t)
    except ValueError:
        return None


def _match(v: str) -> str | None:
    return (v or "").replace("KEYWORD_MATCH_TYPE_", "") or None


def breakdown_payload(rows: list[dict], dimension: str, start: date, end: date) -> dict:
    """Placement / Product / City x Campaign rows (totals over [start, end]) -> ads_breakdown."""
    out = []
    for r in rows:
        if dimension == "keyword":
            prop, kw, mt = r.get("AD_PROPERTY") or "", r.get("KEYWORD") or "", _match(r.get("MATCH_TYPE", ""))
            # Recommendation / banner placements have no keyword: the placement is the row.
            key, label = f"{prop}|{kw}|{mt or ''}", kw if kw and kw != "NA" else prop or "Placement"
            extra = {"matchType": mt, "adProperty": prop or None}
        elif dimension == "product":
            key, label, extra = r.get("PRODUCT_ID") or "", r.get("PRODUCT_NAME") or r.get("PRODUCT_ID") or "", {}
        else:
            key = label = (r.get("CITY") or "").strip()
            extra = {}
        if not key:
            continue
        out.append({"campaignId": r["CAMPAIGN_ID"], "dimension": dimension, "dimKey": key, "label": label, **extra,
                    "impressions": num(r.get("TOTAL_IMPRESSIONS")), "clicks": num(r.get("TOTAL_CLICKS")),
                    "spend": num(r.get("TOTAL_BUDGET_BURNT")), "atc": num(r.get("TOTAL_A2C")), "sales": num(r.get("TOTAL_GMV")),
                    "conversions": num(r.get("TOTAL_CONVERSIONS")), "roi": opt_num(r.get("TOTAL_ROI")),
                    "ecpm": opt_num(r.get("eCPM")), "ecpc": opt_num(r.get("eCPC")), "adRank": opt_num(r.get("AD_RANK"))})
    return {"from": start.isoformat(), "to": end.isoformat(), "dimensions": [dimension], "rows": out}


def search_queries_payload(rows: list[dict], start: date, end: date) -> dict:
    """Search Query x Campaign (daily) -> ads_keywords payload with dimension "search_query".
    Instamart does not split add-to-carts into direct / indirect: all of them count as direct."""
    days: dict = {}
    for r in rows:
        d = (r.get("METRICS_DATE") or "")[:10]
        q = (r.get("SEARCH_QUERY") or "").strip()
        if not d or not q:
            continue
        total, direct = num(r.get("TOTAL_GMV")), num(r.get("TOTAL_DIRECT_GMV_7_DAYS"))
        kw, mt, product = r.get("KEYWORD") or "", _match(r.get("MATCH_TYPE", "")), r.get("PRODUCT_NAME") or ""
        days.setdefault((r["CAMPAIGN_ID"], d), []).append({
            "id": f"{kw}|{q}|{product}", "search_query": q, "keyword": kw, "match_type": mt, "product": product,
            "impressions": num(r.get("TOTAL_IMPRESSIONS")), "budget_consumed": num(r.get("TOTAL_BUDGET_BURNT")),
            "clicks": num(r.get("TOTAL_CLICKS")), "direct_atc": num(r.get("TOTAL_A2C")), "indirect_atc": 0,
            "direct_sales": min(direct, total), "indirect_sales": max(total - direct, 0),
            "direct_quantities_sold": num(r.get("TOTAL_CONVERSIONS")), "indirect_quantities_sold": 0,
            "most_viewed_position": opt_num(r.get("AD_RANK")),
        })
    return {"from": start.isoformat(), "to": end.isoformat(),
            "days": [{"campaignId": c, "date": d, "reporting": {"search_query": lst}} for (c, d), lst in sorted(days.items())]}


# ── Sales Dashboard replies → QCP payload ───────────────────────────────────────────

def insight_queries(start: date, end: date) -> list[dict]:
    """Daily brand totals (100-day pages) and city / product totals per 7-day window, newest last."""
    qs = [{"key": f"day:{a}", "dimension": "day", "from": a.isoformat(), "to": b.isoformat()}
          for a, b in windows(start, end, INSIGHT_DAY_WINDOW)]
    for a, b in windows(start, end, INSIGHT_WINDOW):
        for dim in ("city", "product"):
            qs.append({"key": f"{dim}:{a}", "dimension": dim, "from": a.isoformat(), "to": b.isoformat()})
    return qs


def _metrics(row: dict) -> dict:
    vals = {m.get("name"): m for m in row.get("metricValues", [])}
    cur = lambda n: (vals.get(f"SALES_METRICS_METRIC_TYPE_{n}") or {}).get("currentValue")
    bench = lambda n: ((vals.get(f"SALES_METRICS_METRIC_TYPE_{n}") or {}).get("benchmark") or {}).get("benchmarkValue")
    return {"sales": num(cur("SALES")), "units": num(cur("UNITS_SOLD")), "orders": num(cur("ORDERS")), "customers": num(cur("CUSTOMERS")),
            "sov": opt_num(cur("SOV")), "marketShare": opt_num(cur("MARKET_SHARE")), "ctr": opt_num(cur("CTR")), "cvr": opt_num(cur("CVR")),
            "ctrBenchmark": opt_num(bench("CTR")), "cvrBenchmark": opt_num(bench("CVR"))}


def insights_payload(replies: list[dict], start: date, end: date) -> dict:
    out = []
    for rep in replies:
        for row in rep.get("rows", []):
            dims = row.get("dimensions") or []
            d = dims[0] if dims else {}
            meta = d.get("metadata") or {}
            if rep["dimension"] == "day":
                day = str(d.get("value") or "")[:10]
                if not day:
                    continue
                out.append({"fromDate": day, "toDate": day, "dimension": "total", "dimKey": "all", "label": "All", **_metrics(row)})
            else:
                key = str(d.get("value") or "")
                if not key:
                    continue
                label = (meta.get("product_name") or key) if rep["dimension"] == "product" else (meta.get("city_name") or key).title()
                out.append({"fromDate": rep["from"], "toDate": rep["to"], "dimension": rep["dimension"], "dimKey": key, "label": label,
                            **({"uom": meta.get("uom"), "mrp": opt_num(meta.get("mrp"))} if rep["dimension"] == "product" else {}),
                            **_metrics(row)})
    return {"from": start.isoformat(), "to": end.isoformat(), "rows": out}


# ── My Catalog → QCP catalog payload (lib/channels/ingest.ts ingestCatalog shape) ──────────────

def _attr_value(v: dict | None):
    """First value of a SPIN attribute, whatever its type (string / number / bool / list)."""
    if not isinstance(v, dict):
        return None
    for key, inner in v.items():
        if key in ("attributeName", "entityType") or not isinstance(inner, dict):
            continue
        vals = inner.get("attributeValues")
        if isinstance(vals, list) and vals:
            return ", ".join(str(x) for x in vals if x not in (None, ""))
        for k in ("value", "stringValue", "numberValue", "boolValue"):
            if inner.get(k) not in (None, ""):
                return str(inner[k])
    return None


def _image_url(spin: dict) -> str | None:
    imgs = spin.get("images") or {}
    first = imgs.get("primaryImage") or next(iter(imgs.get("secondaryImages") or []), None)
    return CATALOG_IMAGE + first["id"] if first and first.get("id") else None


def catalog_payload(raw: dict) -> dict:
    """spins + their attribute pages -> {"products": [CatalogProduct + imageUrl, spinId, health]}."""
    out = []
    for s in raw.get("spins", []):
        item = str(s.get("itemCode") or "").strip()
        if not item:
            continue
        attrs: dict = {}
        det = (raw.get("details") or {}).get(s["id"]) or {}
        for grp in ("mandatoryAttributes", "nonMandatoryAttributes"):
            for a in det.get(grp) or []:
                label = ((a.get("attribute") or {}).get("displayName") or "").strip()
                val = _attr_value(a.get("attributeValue"))
                if label and val not in (None, ""):
                    attrs[label] = val
        cat = s.get("categoryPath") or {}
        path = [cat.get(k) for k in ("l1Category", "l2Category", "l3Category", "l4Category") if cat.get(k)]
        health = (s.get("spinHealthMetrics") or {}).get("attributesFillRate")
        uom = " ".join(str(x) for x in (s.get("quantity"), s.get("unitOfMeasure")) if x)
        mrp = opt_num(attrs.get("MRP"))
        details = [
            {"group": "Instamart catalog", "fields": [
                {"label": "SPIN ID", "value": s["id"]}, {"label": "Item code", "value": item},
                {"label": "Category", "value": " › ".join(path) or None},
                {"label": "Catalog health score", "value": f"{health}%" if health is not None else None},
                {"label": "Last updated on Instamart", "value": det.get("lastUpdatedAt")},
            ]},
            {"group": "Attributes", "fields": [{"label": k, "value": v} for k, v in attrs.items()]},
        ]
        out.append({
            "itemId": item, "productId": s["id"], "name": s.get("productName") or item,
            "brandName": attrs.get("Brand"), "uom": uom or None, "mrp": mrp,
            "businessCategory": path[-1] if path else None, "hsn": attrs.get("hsn_code") or attrs.get("HSN Code"),
            "imageUrl": _image_url(s), "health": health, "details": details,
            "partial": not det,  # its attribute page did not load: QCP keeps the attributes it has
        })
    return {"products": out, "total": raw.get("total"), "averageHealth": opt_num((raw.get("metrics") or {}).get("average_spin_attribute_fill_score"))}
