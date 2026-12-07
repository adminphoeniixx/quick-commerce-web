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
