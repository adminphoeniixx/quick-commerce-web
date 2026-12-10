"""Instamart customer-site search parsing: run with `python -m pytest services/browser/test_instamart_search.py`."""
import instamart_search as s


def _card(name, brand, in_stock, pod, image, ad=False, sku="SKU1"):
    return {"displayName": name, "brand": brand, "inStock": in_stock, "isAvail": True, "productId": "P" + sku,
            "rating": {"value": "4.1", "count": "1.2k"}, "badges": [{"type": "BADGE_TYPE_AD", "text": "Ad"}] if ad else [],
            "variations": [{"skuId": sku, "podId": pod, "quantityDescription": "100 ml", "imageIds": [image],
                            "price": {"mrp": {"units": "210", "nanos": 0}, "offerPrice": {"units": "199", "nanos": 500000000}}}]}


def test_parse_search_keeps_order_stock_ads_and_store():
    payload = {"data": {"cards": [{"card": {"card": {"gridElements": {"infoWithStyle": {"items": [
        _card("FROZEN FUN Chocolate Truffle Ice Cream Cup", "FROZEN FUN", False, "1402777", "NI_CATALOG/IMAGES/CIW/2025/12/20/x_458666_2.png", sku="B55"),
        _card("NIC Mango Tub", "NIC Ice Cream", True, "1402777", "NI_CATALOG/IMAGES/a.png", ad=True, sku="9JN"),
        _card("FROZEN FUN Mocha Latte", "FROZEN FUN", True, "1398755", "x_13579_1.png", sku="13M"),
    ]}}}}}]}}
    products, pod = s.parse_search(payload)
    assert pod == "1402777"
    assert [p["productId"] for p in products] == ["458666", "9JN", "13579"]  # portal ITEM_CODE from the image, else the site sku
    assert [(p["soldOut"], p["isAd"]) for p in products] == [(True, False), (False, True), (False, False)]
    assert products[0]["price"] == 199.5 and products[0]["mrp"] == 210.0 and products[0]["pack"] == "100 ml"
    assert products[2]["podId"] == "1398755"


def test_city_name_aliases():
    assert s.city_name("Noida 1") == "noida" and s.city_name("delhi") == "delhi"


if __name__ == "__main__":
    test_parse_search_keeps_order_stock_ads_and_store()
    test_city_name_aliases()
    print("ok")
