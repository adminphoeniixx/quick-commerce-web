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
SALES_MAX_DAYS, ADS_DAILY_MAX_DAYS, ADS_SUMMARY_MAX_DAYS = 31, 90, 365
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
            await r.fulfill(response=resp)

        await self._fresh()
        await self.page.route(pattern, route)
        try:
            await open_fn([])
            await self.page.wait_for_timeout(1500)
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
        limit = ADS_SUMMARY_MAX_DAYS if report_type == "REPORT_TYPE_SUMMARY" else ADS_DAILY_MAX_DAYS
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
        r = await (await self._fresh()).context.request.get(url, timeout=120000)
        if r.status != 200:
            raise InstamartError("api_error", f"Report download failed: HTTP {r.status}")
        return await r.body()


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
