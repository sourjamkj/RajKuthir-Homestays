"""Prompt cache and cost logging for Hermes (patched in by patch_cache.py, tested in test_rk_cache.py).

Hermes sends the system prompt as one block: the shared persona, house rules and tool guidance,
then per-session lines ("Conversation started", model) and the guest's own context. A single cache
mark at its end made every guest write the shared part separately. split_system puts the mark at the
end of the shared part, so every guest on the same day reads it from one cache entry.

record() writes one RK_LLM line per model call (token counts and cost only, never guest text) and keeps
the day's totals per model and channel in $HERMES_HOME/rk_llm_cost.json, logged as RK_LLM_DAY when the
day (IST) changes. LLM_DEBUG_LOGS=off/false/0/no drops the extra debug fields, like WHATSAPP_DEBUG_LOGS."""
import datetime
import hashlib
import json
import os
import pathlib
import threading

SPLIT = "\n\nConversation started: "
IST = datetime.timezone(datetime.timedelta(hours=5, minutes=30))

# USD per 1M tokens: input, output, cache read, cache write (1-hour, as config.yaml sets). Update with price changes.
# shortcut: Haiku 5.5's >100K-token rate is not priced; usd is null for unknown models.
PRICES = {
    "claude-sonnet-5-5": (2.00, 10.00, 0.10, 4.00),
    "claude-opus-5-5": (4.00, 20.00, 0.20, 8.00),
    "claude-haiku-5-5": (0.10, 0.50, 0.01, 0.20),
    "gemini-3.6-flash": (1.50, 7.50, 0.15, 0.0),  # price from 1 Jan 2027 ($0.75 / $3.75 until then)
    "gemini-3.5-flash-lite": (0.30, 2.50, 0.03, 0.30),
    "gemini-3.1-flash-lite": (0.25, 1.50, 0.025, 0.25),
}
CHANNELS = {"whatsapp_cloud": "whatsapp", "api_server": "instagram"}

_lock = threading.Lock()


def split_system(content, marker=None):
    """[shared part with the cache mark (if any), per-session rest] for a string system prompt, else None."""
    if not isinstance(content, str):
        return None
    i = content.find(SPLIT)
    if i <= 0:
        return None
    return [
        {"type": "text", "text": content[:i], **({"cache_control": dict(marker)} if marker else {})},
        {"type": "text", "text": content[i + 2:]},
    ]


def starts_turn(messages) -> bool:
    """True when the request ends with a guest's new message, not with a tool result inside the current turn."""
    last = messages[-1] if messages else {}
    content = last.get("content")
    return last.get("role") == "user" and not (isinstance(content, list) and any(
        isinstance(b, dict) and b.get("type") == "tool_result" for b in content))


def debug_on(env=os.environ) -> bool:
    return (env.get("LLM_DEBUG_LOGS") or "").strip().lower() not in ("off", "false", "0", "no")


def usd_inr(env=os.environ) -> float:
    try:
        return float(env.get("RK_USD_INR") or 88.0)
    except ValueError:
        return 88.0


def counts(usage) -> dict:
    def n(name):
        try:
            return int(getattr(usage, name, 0) or 0)
        except (TypeError, ValueError):
            return 0

    return {"in": n("input_tokens"), "cache_read": n("cache_read_tokens"),
            "cache_write": n("cache_write_tokens"), "out": n("output_tokens")}


def nvidia_price(env=os.environ):
    """Nemotron runs on NVIDIA's free developer endpoint (integrate.api.nvidia.com), so 0 by default.
    RK_NVIDIA_PRICE="in,out" (USD per 1M) prices it, e.g. "0.25,2" for the paid per-token rate elsewhere."""
    try:
        i, o = (float(x) for x in (env.get("RK_NVIDIA_PRICE") or "0,0").split(","))
        return (i, o, i, i)
    except ValueError:
        return (0.0, 0.0, 0.0, 0.0)


def cost_usd(model, c, env=os.environ):
    """USD for one call's counts, or None when the model has no known price."""
    name = str(model or "").split("/")[-1]
    price = nvidia_price(env) if name.startswith("nemotron") else next(
        (p for k, p in PRICES.items() if name == k or name.startswith(k + "-")), None)
    if not price:
        return None
    return (c["in"] * price[0] + c["out"] * price[1] + c["cache_read"] * price[2] + c["cache_write"] * price[3]) / 1e6


def add_to_day(state, day, key, c, usd):
    """Adds one call to the day's totals. Returns the finished day's state when the day changed, else None."""
    done = None
    if state.get("day") != day:
        done = state if state.get("rows") else None
        state = {"day": day, "rows": {}}
    row = state["rows"].setdefault(key, {"calls": 0, "in": 0, "cache_read": 0, "cache_write": 0, "out": 0, "usd": 0.0})
    row["calls"] += 1
    for k in ("in", "cache_read", "cache_write", "out"):
        row[k] += c[k]
    row["usd"] = round(row["usd"] + (usd or 0.0), 6)
    return state, done


def day_lines(state, rate) -> list:
    """RK_LLM_DAY lines: one per model and channel, then the day's total."""
    lines, total = [], 0.0
    for key, row in sorted(state.get("rows", {}).items()):
        model, channel = key.split("|", 1)
        total += row["usd"]
        lines.append(json.dumps({"day": state["day"], "model": model, "channel": channel, **row,
                                 "inr": round(row["usd"] * rate, 2)}))
    lines.append(json.dumps({"day": state.get("day"), "total_usd": round(total, 4), "total_inr": round(total * rate, 2)}))
    return lines


def record(model, provider, platform, usage, seconds, session_id=None, call_no=None, log=None, env=os.environ, now=None):
    """The RK_LLM line for one model call; also adds it to the day's totals. Never raises."""
    try:
        c = counts(usage)
        usd = cost_usd(model, c, env)
        rate = usd_inr(env)
        channel = CHANNELS.get(str(platform or ""), str(platform or "other"))
        line = {"model": str(model or ""), "channel": channel, **c, "sec": round(float(seconds or 0), 1),
                "usd": None if usd is None else round(usd, 5), "inr": None if usd is None else round(usd * rate, 3)}
        day = (now or datetime.datetime.now(IST)).astimezone(IST).date().isoformat()
        path = pathlib.Path(env.get("HERMES_HOME") or ".") / "rk_llm_cost.json"
        with _lock:
            try:
                state = json.loads(path.read_text())
            except (OSError, ValueError):
                state = {}
            state, done = add_to_day(state, day, line["model"] + "|" + channel, c, usd)
            try:
                path.write_text(json.dumps(state))
            except OSError:
                pass
        if done and log:
            for text in day_lines(done, rate):
                log("RK_LLM_DAY " + text)
        if debug_on(env):
            line.update({
                "provider": str(provider or ""),
                "session": hashlib.sha256(str(session_id or "").encode()).hexdigest()[:12] if session_id else None,
                "call": call_no,
                "day_usd": round(sum(r["usd"] for r in state["rows"].values()), 4),
            })
        return json.dumps(line)
    except Exception as exc:  # logging never breaks a reply
        return json.dumps({"model": str(model or ""), "error": type(exc).__name__})
