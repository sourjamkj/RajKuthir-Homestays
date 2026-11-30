"""Ryan market watch: similar-villa prices vs ours. No Anthropic.

Weekly (Hermes cron, --no-agent: stdout goes straight to Telegram) and on demand
(/prices, a Hermes quick command: no AI). For a weekday, a weekend and the next
peak night, 4 guests, 1 night:
  - similar whole homes near Santiniketan from trivago's public MCP server
    (https://mcp.trivago.com/mcp; prices from Booking.com, Agoda, Airbnb...)
  - our direct price from the site's own public quote (/api/book/quote)
then a median/range table, fixed-rule hints, and (only if RK_GEMINI_KEY is set)
two lines of advice from Gemini on the owner's paid key. Read-only: never
changes a price. Stdlib only.
"""
import json
import os
import re
import statistics
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta

SITE = os.environ.get("SITE_URL", "https://rajkuthirhomestays.casa").rstrip("/")
TRIVAGO = os.environ.get("RK_TRIVAGO_MCP", "https://mcp.trivago.com/mcp")
STATE = os.environ.get("RYAN_MARKET_STATE", "/data/ryan/market.json")
GEMINI_KEY = os.environ.get("RK_GEMINI_KEY", "")
GEMINI_MODEL = os.environ.get("RK_GEMINI_MODEL", "gemini-2.5-flash")
CENTRE = (23.69, 87.68)  # Santiniketan
UA = "Raj-Kuthir-Agent-Ryan/1.0"
OURS = re.compile(r"sobuj|raj ?kuthir", re.I)


def http(url, body=None, headers=None, timeout=25):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, "Content-Type": "application/json", **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read().decode("utf-8"), dict(res.headers)


def sse_json(text):
    """Streamable HTTP answers either plain JSON or SSE `data:` lines."""
    text = text.strip()
    if text.startswith("{"):
        return json.loads(text)
    for line in text.splitlines():
        if line.startswith("data:") and line[5:].strip().startswith("{"):
            msg = json.loads(line[5:])
            if "result" in msg or "error" in msg:
                return msg
    raise ValueError("no JSON-RPC message in response")


def trivago_call(args):
    hdr = {"Accept": "application/json, text/event-stream"}
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "ryan", "version": "1"}}}
    text, headers = http(TRIVAGO, init, hdr)
    sid = headers.get("Mcp-Session-Id") or headers.get("mcp-session-id")
    if sid:
        hdr["Mcp-Session-Id"] = sid
    http(TRIVAGO, {"jsonrpc": "2.0", "method": "notifications/initialized"}, hdr)
    tools = sse_json(http(TRIVAGO, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, hdr)[0])
    names = [t["name"] for t in tools.get("result", {}).get("tools", [])]
    name = next((n for n in names if "radius" in n), None) or next((n for n in names if "search" in n), None)
    if not name:
        raise ValueError("trivago: no search tool (%s)" % names)
    res = sse_json(http(TRIVAGO, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": name, "arguments": args}}, hdr, timeout=40)[0])
    if "error" in res:
        raise ValueError("trivago: %s" % res["error"].get("message"))
    return res["result"]


def rupees(text):
    digits = re.sub(r"[^\d]", "", str(text or ""))
    return int(digits) if digits else None


def comparables(result):
    """Pure: trivago tool result -> [(name, cheapest ₹/night)] for whole homes, ours excluded."""
    out = []
    for block in result.get("content", []):
        if block.get("type") != "text":
            continue
        try:
            payload = json.loads(block["text"])
        except (ValueError, KeyError):
            continue
        items = payload.get("output", payload) if isinstance(payload, dict) else payload
        if isinstance(items, str):
            items = json.loads(items)
        for item in items if isinstance(items, list) else []:
            name = item.get("accommodation_name", "")
            deals = item.get("deals") or []
            whole = "kitchen" in (item.get("top_amenities") or "").lower() or any("entire-house" in (d.get("deal_url") or "") for d in deals)
            prices = [p for p in (rupees(d.get("price_per_night")) for d in deals) if p]
            if whole and prices and not OURS.search(name):
                out.append((name, min(prices)))
    return out


def our_price(night):
    nxt = (date.fromisoformat(night) + timedelta(days=1)).isoformat()
    text, _ = http(SITE + "/api/book/quote", {"checkIn": night, "checkOut": nxt, "adults": 4, "children": 0, "pets": 0})
    q = json.loads(text)
    return q.get("totalPaise", 0) // 100 if q.get("available") else None


def pick_nights(today, peaks):
    """Pure: next Tuesday, next Saturday, next peak night (all after today)."""
    tue = today + timedelta(days=(1 - today.weekday()) % 7 or 7)
    sat = today + timedelta(days=(5 - today.weekday()) % 7 or 7)
    nights = [("Weekday", tue.isoformat()), ("Weekend", sat.isoformat())]
    later = sorted(p["startDate"] for p in peaks if p.get("startDate", "") > today.isoformat())
    if later:
        nights.append(("Peak", later[0]))
    return nights


def hint(ours, med):
    """Pure: fixed rule on where our direct price sits against the median."""
    if ours is None:
        return "not available on our site (booked or blocked)"
    if med is None:
        return "no comparable homes found"
    gap = (ours - med) / med
    if gap < -0.15:
        return "%d%% below the market: room to raise" % round(-gap * 100)
    if gap > 0.15:
        return "%d%% above the market: watch bookings, consider last-minute %%" % round(gap * 100)
    return "in line with the market"


def arrow(now, before):
    if not before or not now:
        return ""
    return " ▲" if now > before * 1.03 else " ▼" if now < before * 0.97 else " ="


def gemini(summary):
    if not GEMINI_KEY:
        return None
    prompt = ("You advise the owner of a 2-bedroom villa homestay in Santiniketan, India, sold direct and on OTAs. "
              "Hard floor ₹2,900/night net; never suggest going below it. Using only these numbers, give at most two short, "
              "concrete pricing suggestions (one line each). No preamble.\n\n" + summary)
    url = "https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent" % GEMINI_MODEL
    try:
        text, _ = http(url, {"contents": [{"parts": [{"text": prompt}]}]}, {"x-goog-api-key": GEMINI_KEY}, timeout=15)
        parts = json.loads(text)["candidates"][0]["content"]["parts"]
        return "".join(p.get("text", "") for p in parts).strip()[:600] or None
    except Exception as exc:  # advice is optional; the table still goes out
        return "(Gemini advice unavailable: %s)" % type(exc).__name__


def report(today=None, fast=False):
    today = today or date.fromisoformat(time.strftime("%Y-%m-%d", time.gmtime(time.time() + 19800)))
    try:
        peaks = json.loads(http(SITE + "/api/rates")[0]).get("peaks", [])
    except Exception:
        peaks = []
    nights = pick_nights(today, peaks)

    def one(label_night):
        label, night = label_night
        nxt = (date.fromisoformat(night) + timedelta(days=1)).isoformat()
        args = {"latitude": CENTRE[0], "longitude": CENTRE[1], "arrival": night, "departure": nxt, "adults": 4, "rooms": 1, "country": "IN", "currency": "INR", "language": "EN_IN"}
        try:
            comps = comparables(trivago_call(args))
        except Exception as exc:
            comps, err = [], type(exc).__name__
        else:
            err = None
        try:
            ours = our_price(night)
        except Exception:
            ours = None
        return label, night, comps, ours, err

    with ThreadPoolExecutor(max_workers=6) as pool:
        rows = list(pool.map(one, nights))

    try:
        last = json.load(open(STATE))
    except Exception:
        last = {}
    lines = ["💰 Market check, 4 guests, 1 night (similar whole homes near Santiniketan, via trivago)"]
    keep = {}
    for label, night, comps, ours, err in rows:
        prices = sorted(p for _, p in comps)
        med = int(statistics.median(prices)) if prices else None
        keep[label] = med
        lines.append("")
        if err and not prices:
            lines.append("%s %s: trivago did not answer (%s)" % (label, night, err))
            continue
        lines.append("%s %s: median ₹%s%s, range ₹%s–₹%s, %d homes" % (
            label, night, f"{med:,}" if med else "–", arrow(med, last.get(label)),
            f"{prices[0]:,}" if prices else "–", f"{prices[-1]:,}" if prices else "–", len(prices)))
        lines.append("Ours (direct): %s → %s" % (f"₹{ours:,}" if ours else "–", hint(ours, med)))
        if comps:
            cheap = sorted(comps, key=lambda c: c[1])[:3]
            lines.append("Cheapest: " + "; ".join("%s ₹%s" % (n[:28], f"{p:,}") for n, p in cheap))
    try:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        json.dump(keep, open(STATE, "w"))
    except Exception:
        pass
    advice = None if fast else gemini("\n".join(lines))
    if advice:
        lines += ["", "🧭 Gemini: " + advice]
    lines += ["", "Read-only: nothing was changed. Say the word and Claude applies a change."]
    return "\n".join(lines)


def selftest():
    sample = {"content": [{"type": "text", "text": json.dumps({"output": json.dumps([
        {"accommodation_name": "Swaraj Home Stay", "top_amenities": "WiFi, Kitchen / Kitchenette", "deals": [{"price_per_night": "₹7,350"}]},
        {"accommodation_name": "Mayas", "top_amenities": "WiFi", "deals": [{"price_per_night": "₹4,282"}]},
        {"accommodation_name": "Green lawn", "top_amenities": "", "deals": [{"price_per_night": "₹4,520", "deal_url": "https://x/entire-house-apartment-y"}, {"price_per_night": "₹5,000"}]},
        {"accommodation_name": "Sobuj Potro Bungalow", "top_amenities": "Kitchen", "deals": [{"price_per_night": "₹3,411"}]},
    ])})}]}
    assert comparables(sample) == [("Swaraj Home Stay", 7350), ("Green lawn", 4520)], comparables(sample)
    assert pick_nights(date(2026, 11, 30), [{"startDate": "2026-12-22"}, {"startDate": "2026-11-01"}]) == [
        ("Weekday", "2026-12-01"), ("Weekend", "2026-12-05"), ("Peak", "2026-12-22")]
    assert pick_nights(date(2026, 12, 1), [])[0] == ("Weekday", "2026-12-08")
    assert hint(4000, 5000).startswith("20% below") and hint(6000, 5000).startswith("20% above") and hint(5100, 5000) == "in line with the market"
    assert hint(None, 5000).startswith("not available") and arrow(110, 100) == " ▲" and arrow(100, None) == ""
    assert sse_json('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n') == {"jsonrpc": "2.0", "id": 1, "result": {}}
    print("market selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
    else:
        try:
            # --fast (the /prices quick command, 30 s limit): no Gemini.
            print(report(fast="--fast" in sys.argv))
        except Exception as exc:
            print("Market check failed: %s" % type(exc).__name__)
