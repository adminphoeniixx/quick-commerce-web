"""Instamart report parsing: run with `python -m pytest services/browser/test_instamart.py`."""
from datetime import date

import instamart as im

SUMMARY = b"""Selected Filters,"",""
From Date,06/12/2025,""
"","",""
CAMPAIGN_ID,CAMPAIGN_NAME,GOAL,CAMPAIGN_START_DATE,CAMPAIGN_END_DATE,CAMPAIGN_STATUS,BIDDING_TYPE,BUDGET_TYPE,CITY_COUNT,KEYWORD_COUNT,PRODUCT_COUNT,TOTAL_IMPRESSIONS,TOTAL_BUDGET,TOTAL_BUDGET_BURNT,TOTAL_CLICKS,TOTAL_CTR,TOTAL_A2C,TOTAL_GMV,TOTAL_CONVERSIONS,TOTAL_ROI
c1,FF Insta,NA,2026-01-04,,CAMPAIGN_STATUS_PAUSED,BIDDING_STRATEGY_TYPE_CPM,Daily,4,20,0,895405,1000,177425.738,2344,0.26%,0,30800.0,132,0.17
"""
DAILY = b"""Selected Filters,""
"",""
METRICS_DATE,CAMPAIGN_ID,CAMPAIGN_NAME,TOTAL_IMPRESSIONS,TOTAL_BUDGET_BURNT,TOTAL_CLICKS,TOTAL_CTR,TOTAL_A2C,TOTAL_GMV,TOTAL_CONVERSIONS,TOTAL_ATTRIBUTED_USER_COUNT,TOTAL_DIRECT_GMV_7_DAYS
2026-03-31,c1,FF Insta,9,4.5,1,11.11%,2,500.0,3,NA,400.0
2026-03-30,c1,FF Insta,8,4.0,1,12.50%,0,0.0,0,NA,0.0
"""


def test_summary_to_campaigns():
    p = im.campaigns_payload(im.csv_rows(SUMMARY), date(2025, 12, 6), date(2026, 12, 4))
    assert p["campaigns"] == [{"id": "c1", "campaign_name": "FF Insta", "campaign_type": "INSTAMART_CPM", "campaign_status": "PAUSED",
                               "start_ts": "2026-01-04 00:00:00+05:30", "end_ts": None}]
    d = p["details"]["c1"]
    assert (d["billed_amount"], d["campaign_sales"], d["impressions_served"], d["objective_type"]) == (177425.738, 30800.0, 895405.0, None)


def test_daily_series():
    p = im.daily_payload(im.csv_rows(DAILY), date(2026, 3, 30), date(2026, 3, 31))
    m = p["campaigns"]["c1"]["2026-03-31"]
    assert (m["budget_consumed"], m["impressions"], m["ctr"], m["total_atc"], m["total_sales"]) == (4.5, 9.0, 11.11, 2.0, 500.0)
    assert (m["direct_sales"], m["indirect_sales"], m["total_quantities_sold"], m["new_users_acquired"]) == (400.0, 100.0, 3.0, 0.0)
    assert sorted(p["campaigns"]["c1"]) == ["2026-03-30", "2026-03-31"]


def test_windows_and_ist_bounds():
    w = im.windows(date(2025, 12, 5), date(2026, 12, 4), 31)
    assert len(w) == 12 and w[0] == (date(2025, 12, 5), date(2026, 1, 4)) and w[-1][1] == date(2026, 12, 4)
    assert all((b - a).days < 31 for a, b in w)
    assert im._ist_bounds(date(2026, 11, 4), date(2026, 12, 4)) == ("2026-11-03T18:30:00.000Z", "2026-12-04T18:29:59.999Z")


def test_not_a_report():
    assert im.csv_rows(b"<html>error</html>") == []


PLACEMENT = b"""Selected Filters,""
"",""
CAMPAIGN_ID,CAMPAIGN_NAME,AD_PROPERTY,KEYWORD,MATCH_TYPE,eCPM,eCPC,TOTAL_IMPRESSIONS,TOTAL_BUDGET_BURNT,TOTAL_CLICKS,TOTAL_A2C,TOTAL_GMV,TOTAL_CONVERSIONS,TOTAL_ROI,AD_RANK
c1,FF frozen!!,Guaranteed Top Slot Ads,frozen fun,KEYWORD_MATCH_TYPE_EXACT,0.5,NA,55,27.5,10,5,0.0,0,0.0,1.0
c2,FF Insta,Re-Order,NA,,0.2,NA,8,1.6,0,0,190.0,1,0.12,NA
"""
PRODUCT = b"""CAMPAIGN_ID,PRODUCT_ID,PRODUCT_NAME,TOTAL_IMPRESSIONS,TOTAL_BUDGET_BURNT,TOTAL_CLICKS,TOTAL_A2C,TOTAL_GMV,TOTAL_CONVERSIONS,TOTAL_ROI,eCPM,eCPC,AD_RANK
c1,3G5OGUNK3T,frozen fun mango sorbet,3,1.5,0,0,0.0,0,0.0,0.5,NA,1.0
"""
CITY = b"""CAMPAIGN_ID,CITY,TOTAL_IMPRESSIONS,TOTAL_BUDGET_BURNT,TOTAL_CLICKS,TOTAL_A2C,TOTAL_GMV,TOTAL_CONVERSIONS
c1,Delhi,44,22.0,8,4,0.0,0
c1,,1,1,0,0,0,0
"""
QUERIES = b"""Selected Filters,""
METRICS_DATE,CAMPAIGN_ID,KEYWORD,MATCH_TYPE,SEARCH_QUERY,PRODUCT_NAME,TOTAL_IMPRESSIONS,TOTAL_BUDGET_BURNT,TOTAL_CLICKS,TOTAL_A2C,TOTAL_GMV,TOTAL_CONVERSIONS,TOTAL_DIRECT_GMV_7_DAYS,AD_RANK
2026-06-30,c1,frozen fun,KEYWORD_MATCH_TYPE_EXACT,frozen fun,cookie dough cup,2,1.0,1,1,300.0,2,200.0,1.0
2026-06-30,c1,frozen fun,KEYWORD_MATCH_TYPE_EXACT,frozen fun,belgian cup,1,0.5,0,0,0.0,0,0.0,NA
2026-06-29,c1,frozen fun,KEYWORD_MATCH_TYPE_EXACT,frizen,belgian cup,1,0.5,0,0,0.0,0,0.0,1.0
"""


def test_placement_breakdown():
    p = im.breakdown_payload(im.csv_rows(PLACEMENT), "keyword", date(2026, 6, 1), date(2026, 6, 30))
    assert (p["from"], p["to"], p["dimensions"]) == ("2026-06-01", "2026-06-30", ["keyword"])
    a, b = p["rows"]
    assert (a["dimKey"], a["label"], a["matchType"], a["adProperty"]) == ("Guaranteed Top Slot Ads|frozen fun|EXACT", "frozen fun", "EXACT", "Guaranteed Top Slot Ads")
    assert (a["impressions"], a["spend"], a["clicks"], a["atc"], a["ecpm"], a["ecpc"], a["adRank"]) == (55.0, 27.5, 10.0, 5.0, 0.5, None, 1.0)
    # A placement without a keyword is labelled by the placement.
    assert (b["label"], b["matchType"], b["sales"], b["roi"], b["adRank"]) == ("Re-Order", None, 190.0, 0.12, None)


def test_product_and_city_breakdown():
    p = im.breakdown_payload(im.csv_rows(PRODUCT), "product", date(2026, 6, 1), date(2026, 6, 30))
    assert [(r["dimKey"], r["label"]) for r in p["rows"]] == [("3G5OGUNK3T", "frozen fun mango sorbet")]
    c = im.breakdown_payload(im.csv_rows(CITY), "city", date(2026, 6, 1), date(2026, 6, 30))
    assert [(r["dimKey"], r["impressions"]) for r in c["rows"]] == [("Delhi", 44.0)]  # rows without a city are skipped


def test_search_queries_payload():
    p = im.search_queries_payload(im.csv_rows(QUERIES), date(2026, 6, 29), date(2026, 6, 30))
    assert [(d["date"], len(d["reporting"]["search_query"])) for d in p["days"]] == [("2026-06-29", 1), ("2026-06-30", 2)]
    q = p["days"][1]["reporting"]["search_query"][0]
    assert (q["search_query"], q["match_type"], q["id"]) == ("frozen fun", "EXACT", "frozen fun|frozen fun|cookie dough cup")
    assert (q["direct_sales"], q["indirect_sales"], q["direct_atc"], q["direct_quantities_sold"], q["most_viewed_position"]) == (200.0, 100.0, 1.0, 2.0, 1.0)


def _metric_row(dim, value, meta, sales, ctr, sov, ctr_bench=None):
    m = lambda n, v, b=None: {"name": f"SALES_METRICS_METRIC_TYPE_{n}", "currentValue": v, "benchmark": {"benchmarkValue": b} if b else None}
    return {"dimensions": [{"name": dim, "value": value, "metadata": meta}] if dim else [],
            "metricValues": [m("SALES", sales), m("UNITS_SOLD", 3), m("ORDERS", 2), m("CUSTOMERS", 2), m("CTR", ctr, ctr_bench), m("SOV", sov)]}


def test_insight_queries_and_payload():
    qs = im.insight_queries(date(2026, 11, 7), date(2026, 12, 6))
    assert qs[0] == {"key": "day:2026-11-07", "dimension": "day", "from": "2026-11-07", "to": "2026-12-06"}
    assert sum(q["dimension"] == "city" for q in qs) == 5 and sum(q["dimension"] == "product" for q in qs) == 5
    replies = [
        {"key": "day:x", "dimension": "day", "from": "2026-11-07", "to": "2026-12-06",
         "rows": [_metric_row("SALES_METRICS_DIMENSION_TYPE_DAY", "2026-11-30", {}, 570, 0.59, 0.0008, 1.13)]},
        {"key": "city:x", "dimension": "city", "from": "2026-11-07", "to": "2026-11-13",
         "rows": [_metric_row("SALES_METRICS_DIMENSION_TYPE_CITY_ID", "4", {"city_name": "delhi"}, 100, 0.4, None)]},
        {"key": "product:x", "dimension": "product", "from": "2026-11-07", "to": "2026-11-13",
         "rows": [_metric_row("SALES_METRICS_DIMENSION_TYPE_PRODUCT_ID", "GE6KOUGP4W", {"product_name": "FF Cheesecake Cup", "uom": "100 ml", "mrp": "190.00"}, 190, 0.44, 0.01)]},
    ]
    p = im.insights_payload(replies, date(2026, 11, 7), date(2026, 12, 6))
    t, c, pr = p["rows"]
    assert (t["fromDate"], t["toDate"], t["dimension"], t["dimKey"], t["sales"], t["ctr"], t["ctrBenchmark"], t["sov"]) == ("2026-11-30", "2026-11-30", "total", "all", 570.0, 0.59, 1.13, 0.0008)
    assert (c["dimKey"], c["label"], c["fromDate"], c["toDate"], c["sov"], c["cvr"]) == ("4", "Delhi", "2026-11-07", "2026-11-13", None, None)
    assert (pr["dimKey"], pr["label"], pr["uom"], pr["mrp"], pr["units"]) == ("GE6KOUGP4W", "FF Cheesecake Cup", "100 ml", 190.0, 3.0)


def test_history_windows_become_their_own_steps(monkeypatch):
    """ads_backfill adds one step per past window; a window the portal refuses fails alone."""
    import asyncio
    import json
    from types import SimpleNamespace
    import platforms

    asked = []

    class FakePortal:
        def __init__(self, page):
            pass

        async def request_ads(self, rtype, a, b, name):
            asked.append((rtype, a.isoformat(), b.isoformat()))
            if (rtype, a.isoformat()) == (im.SEARCH_QUERY_REPORT, "2026-02-04"):
                raise im.InstamartError("api_error", "Report request refused: HTTP 400")

        async def wait_ads(self, names):
            return {n: n for n in names}

        async def download(self, url):
            return b"METRICS_DATE,CAMPAIGN_ID,KEYWORD,MATCH_TYPE,SEARCH_QUERY,PRODUCT_NAME,TOTAL_IMPRESSIONS\n2026-01-20,c1,frozen fun,KEYWORD_MATCH_TYPE_EXACT,frozen fun,Cup,5\n"

    class FakePage:
        async def goto(self, *a, **k):
            pass

        async def wait_for_timeout(self, ms):
            pass

    async def logged_in(page, platform):
        pass

    monkeypatch.setattr(im, "Portal", FakePortal)
    monkeypatch.setattr(platforms, "ensure_session", logged_in)
    body = SimpleNamespace(areas=None, mode="recent", sales=False, catalog=False, search=None, ads_backfill=SimpleNamespace(
        queries=["2026-01-04..2026-02-03", "2026-02-04..2026-03-06"], breakdowns=["2026-04-29..2026-07-27"]))

    async def run():
        out = {}
        for kind, rng, _, fn in await platforms.PLATFORMS["instamart"].plan_sync(FakePage(), body):
            if kind in ("ads_keywords", "ads_breakdown"):
                try:
                    out[(kind, rng)] = json.loads((await fn())[1])
                except platforms.SyncError as e:
                    out[(kind, rng)] = str(e)
        return out
    out = asyncio.run(run())
    good = out[("ads_keywords", "2026-01-04..2026-02-03")]
    assert (good["from"], good["to"], good["days"][0]["reporting"]["search_query"][0]["search_query"]) == ("2026-01-04", "2026-02-03", "frozen fun")
    assert "HTTP 400" in out[("ads_keywords", "2026-02-04..2026-03-06")]
    assert {r for k, r in out if k == "ads_breakdown" and r.endswith("2026-07-27")} == {f"{d} 2026-04-29..2026-07-27" for d in ("keyword", "product", "city")}
    assert sum(a == "2026-04-29" for _, a, _ in asked) == 3
