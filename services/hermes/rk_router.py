"""Per-turn model router for the WhatsApp guest agent: Nemotron only for enquiry small talk.

Claude (Opus) answers everything by default. A chat moves to Nemotron only while EVERY
turn so far was answered by Nemotron; any doubt, risk, media, failed lookup or a
converted guest pins the chat to Claude until Hermes's own idle session reset.
Stdlib only. Patched into gateway/ by patch_router.py; see README.md ("Model routing").
"""
import hashlib
import json
import logging
import os
import re
import time
import unicodedata
import urllib.request

log = logging.getLogger("gateway.rk_router")

NEMOTRON_MODEL = "nvidia/nemotron-3-ultra-550b-a55b"
ESCALATE = "ESCALATE"
MAX_CHARS = 300

_tainted: dict = {}  # session_id -> "" while clean, else the reason it went to Claude for good
_media: set = set()  # session_keys whose pending inbound carried media
_converted: set = set()  # last-10-digit phones seen as converted (permanent, in-process)
_last_nemo: set = set()  # session_ids whose current turn went to Nemotron


SWITCH_TTL = 30  # seconds the console's answer is reused


def guest_post(path, body, env=os.environ):
    """POST JSON to the website's guest connector (bearer token, 3 s). Raises on any problem."""
    base = (env.get("RAJ_KUTHIR_GUEST_MCP_URL") or "").strip().rstrip("/")
    token = (env.get("HERMES_MCP_TOKEN") or "").strip()
    if not base or not token:
        raise RuntimeError("guest MCP not configured")
    req = urllib.request.Request(
        base + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + token},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=3) as resp:
        return json.loads(resp.read().decode())


def fetch_console(env=os.environ, post=guest_post) -> bool:
    """The owner's switch from the console, sent with whether this service has an NVIDIA key (never the key)."""
    body = post("/routing", {"nvidiaKeySet": bool(env.get("NVIDIA_API_KEY"))}, env)
    if not isinstance(body, dict) or not isinstance(body.get("nemotron"), bool):
        raise ValueError("unexpected routing response")
    return body["nemotron"]


class ConsoleSwitch:
    """The console's switch, reused for SWITCH_TTL seconds. Any error reads as OFF, at once."""

    def __init__(self, fetch=fetch_console, clock=time.monotonic):
        self.fetch, self.clock = fetch, clock
        self.value, self.at, self.first = False, None, True

    def __call__(self, env=os.environ) -> bool:
        now = self.clock()
        if self.at is None or now - self.at >= SWITCH_TTL:
            before = self.value
            try:
                self.value = self.fetch(env) is True
            except Exception:
                self.value = False
            self.at = now
            if self.value != before or self.first:
                self.first = False
                log.warning("RK_SWITCH console=%s", "on" if self.value else "off")
        return self.value


_console = ConsoleSwitch()


def enabled(env=os.environ, console=None) -> bool:
    """Env HERMES_NEMOTRON_ROUTING=off is a hard kill switch; otherwise the console decides."""
    if (env.get("HERMES_NEMOTRON_ROUTING") or "").strip().lower() == "off":
        return False
    return (console or _console)(env)


def mark_media(session_key) -> None:
    if session_key:
        _media.add(session_key)


def strip_wamid(text) -> str:
    return re.sub(r"\[WhatsApp message id:[^\]]*\]", "", str(text or ""))


def _last10(phone) -> str:
    return re.sub(r"\D", "", str(phone or ""))[-10:]


_DIGITS = re.compile(r"[0-9०-९০-৯]")
_PII = re.compile(r"@|https?://|www\.|\.(?:com|in|net|org|me|ly)\b|₹|\$", re.I)
_INJECTION = [
    re.compile(r"(ignore|disregard|forget|override).{0,40}(previous|above|prior|earlier|instruction|rule|prompt)", re.I),
    re.compile(r"system prompt", re.I), re.compile(r"you are (?:now|an? )", re.I), re.compile(r"\bact as\b", re.I),
    re.compile(r"\bpretend\b", re.I), re.compile(r"jailbreak", re.I), re.compile(r"developer mode", re.I),
    re.compile(r"^\s*(?:system|assistant|user)\s*:", re.I), re.compile(r"</?\w+[^>]*>"), re.compile(r"```"),
]


def _words(s):
    return [w for w in s.split() if w]


# Ordered: the first category with a hit wins. Latin terms are word-bounded regexes;
# Devanagari and Bengali terms are plain substrings (no word boundaries in those scripts).
_KEYWORDS = [
    ("payment", re.compile(r"\b(?:pa(?:y|id|ying|yment|yments)|upi|g ?pay|google pay|phone ?pe|paytm|bhim|utr|transaction|txn|screenshot|ss|receipt|advance|deposit|transfer(?:red)?|neft|imps|rtgs|bank|account|a/c|ifsc|card|qr|scanner|link|invoice|bill|cashfree|razorpay|bhej(?:a|i|e| diya)|jama|bhugtan|pathiye(?:chi|chhi)|pathalam|pathano|joma)\b", re.I),
     _words("भुगतान पेमेंट जमा एडवांस भेज यूपीआई खाता बैंक रसीद পেমেন্ট পাঠিয়ে জমা অগ্রিম অ্যাডভান্স ইউপিআই ব্যাংক রসিদ")),
    ("refund", re.compile(r"\b(?:refund\w*|cancel\w*|money back|return|resched\w*|postpone\w*|prepone\w*|change (?:the |my )?dates?|modif\w*|amend\w*|extend\w*|shift|wap[ai]s|vap[ai]s|radd|fe?r[oa]t|fherot|batil|bodl\w*|badal\w*)\b", re.I),
     _words("रिफंड वापस रद्द कैंसिल बदल ফেরত রিফান্ড বাতিল ক্যান্সেল বদল")),
    ("id", re.compile(r"\b(?:ids?|aadh?aa?r|adhar|pan|passport|voter|licen[cs]e|dl|documents?|docs?|kyc|verif\w*|upload\w*|selfie|identity|proof)\b", re.I),
     _words("आधार पहचान पैन पासपोर्ट दस्तावेज वोटर আধার পরিচয় প্যান পাসপোর্ট নথি ভোটার ডকুমেন্ট")),
    ("price", re.compile(r"\b(?:price\w*|rates?|tariff\w*|costs?|costing|charges?|charged|how much|rupees?|rs|inr|budget|cheap\w*|expensive|afford\w*|discount\w*|offers?|deal\w*|coupon\w*|promo\w*|negotia\w*|quot(?:e|es|ed|ation)|per night|total|fees?|free|kitn[ae]|daam|dam|kee?mat|kimat|kiraya|bha[rd]a|koto|taka|pais[ae]|rupay[ae]|sasta|mehe?nga|kom)\b", re.I),
     _words("कीमत दाम किराया कितना कितने रुपये रुपया छूट ऑफर पैसे सस्ता महंगा দাম ভাড়া কত টাকা খরচ ছাড় অফার সস্তা")),
    ("booking", re.compile(r"\b(?:book\w*|reserv\w*|hold|confirm\w*|availab\w*|vacan\w*|dates?|check.?in|check.?out|nights?|stay\w*|rooms?|tonight|tomorrow|weekend|next week|adults?|child(?:ren)?|kids?|infants?|guests?|people|persons?|pax|family|couple|group|enquiry|inquiry|form|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|puja|holi|diwali|poush|basanta|mela|festival|christmas|new year|holiday|vacation|kamr[ae]|khali|kab|raat|ghor|tarikh|aaj|kal|pa?rshu|porshu)\b", re.I),
     _words("बुकिंग बुक कमरा खाली तारीख रात आरक्षण ठहर रुक मेहमान लोग बच्च कবে বুকিং বুক ঘর খালি তারিখ রাত থাকা থাকব অতিথি জন বাচ্চা মেলা পৌষ")),
    ("handoff", re.compile(r"\b(?:owner|host|sourja|manager|human|person|agent|call\w*|phone|number|contact|complain\w*|problem\w*|issues?|bad|worst|dirty|broken|not working|angry|upset|disappoint\w*|rude|cheat\w*|fraud|scam|police|legal|review|shikayat|pareshani|samasya|osubidha|obhijog)\b", re.I),
     _words("शिकायत समस्या परेशान मालिक फोन অভিযোগ সমস্যা মালিক ফোন অসুবিধা")),
    ("collab", re.compile(r"\b(?:collab\w*|barter|influencer\w*|creator\w*|content|reels?|followers?|insta\w*|youtube\w*|vlog\w*|blog\w*|promot\w*|sponsor\w*|shoot\w*|pr|marketing|partnership|event\w*|wedding|party|corporate)\b", re.I), []),
    ("policy", re.compile(r"\b(?:pets?|dogs?|cats?|pupp(?:y|ies)|breakfast|early|late|timings?|occupancy|extra (?:guest|person|bed|mattress)|capacity|park(?:ing)?|directions?|how to reach|reach|route|station|airport|landmark|distance|far|location|address|maps?|geyser|ac|air.?condition\w*|kitchen|cook\w*|towels?|heater|tv|wi.?fi|internet|password|food|meals?|cafe|restaurant|dinner|lunch|zomato|swiggy|rules?|polic(?:y|ies)|smok\w*|alcohol|drinks?|liquor|music|noise|visitors?|caretaker|security|cctv|safe\w*|beds?|bathrooms?|toilet|pool|garden|villa|amenit\w*|facilit\w*|photos?|pictures?|pics?|videos?|khana|nashta|kutt[ae]|billi|gaadi|rasta|pata|kukur|khabar|jolkhabar|thikana)\b", re.I),
     _words("कुत्ता कुत्ते पालतू नाश्ता खाना पार्किंग पता रास्ता नियम शराब কুকুর বিড়াল পোষা জলখাবার খাবার পার্কিং ঠিকানা রাস্তা নিয়ম মদ")),
]


def classify(text):
    """Why a message must go to Claude, or None if it is plain small talk."""
    t = strip_wamid(text).strip()
    if not t:
        return "empty"
    if len(t) > MAX_CHARS or t.count("\n") > 3:
        return "long"
    if _DIGITS.search(t):
        return "digits"
    if _PII.search(t):
        return "pii"
    for ch in t:
        if ch.isascii() or "ऀ" <= ch <= "৿":
            continue
        if unicodedata.category(ch).startswith("L"):
            return "script"
    if any(p.search(t) for p in _INJECTION):
        return "injection"
    for name, latin, scripts in _KEYWORDS:
        if latin.search(t) or any(s in t for s in scripts):
            return name
    return None


_REDACT = [
    (re.compile(r"\[WhatsApp message id:[^\]]*\]"), ""),
    (re.compile(r"https?://\S+|www\.\S+", re.I), "[link]"),
    (re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+"), "[email]"),
    (re.compile(r"\b[\w.-]{2,}@[a-z]{2,}\b", re.I), "[upi]"),
    (re.compile(r"\b[a-z]{4}0[a-z0-9]{6}\b", re.I), "[ifsc]"),
    (re.compile(r"\b[a-z]{5}\d{4}[a-z]\b", re.I), "[id]"),
    (re.compile(r"\bRK-[\w-]+", re.I), "[ref]"),
    (re.compile(r"\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{6,}\b", re.I), "[ref]"),
    (re.compile(r"\b\d{4}[ -]?\d{4}[ -]?\d{4}\b"), "[id]"),
    (re.compile(r"\b(?:\d[ -]?){13,19}\b"), "[number]"),
    (re.compile(r"\+?\d[\d -]{8,}\d"), "[phone]"),
    (re.compile(r"[0-9०-९০-৯]{4,}"), "[number]"),
    (re.compile(r"\b([Mm]rs?|[Mm]s|[Mm]iss|[Dd]r|[Ss]hri|[Ss]mt)\.?\s+[A-Z][a-z]+"), "[name]"),
    (re.compile(r"\b[A-Z][a-z]+\s+(?:ji|da|di|babu)\b"), "[name]"),
    (re.compile(r"(?i)(my name is|this is|mera naam|amar naam|मेरा नाम|আমার নাম)\s+[^\s,.!?]+"), r"\1 [name]"),
]


def redact(text) -> str:
    out = str(text or "")
    for rx, repl in _REDACT:
        out = rx.sub(repl, out)
    return out


_SYSTEM_DROP = re.compile(r"^\s*\*\*(?:Source|User|User ID|Home|Chat)")
_ROUTING_NOTE = (
    "[Routing note] In this chat you have NO tools and no booking data. Reply only to greetings, "
    "thanks and general chat about Santiniketan. If the message needs prices, availability, dates, "
    "a booking, payment, refunds, ID, house policies or villa facts, or a hand-off to the host, "
    "reply with exactly ESCALATE and nothing else."
)


def nemotron_system(ephemeral) -> str:
    kept = "\n".join(ln for ln in str(ephemeral or "").split("\n") if not _SYSTEM_DROP.search(ln)).strip()
    return (redact(kept) + "\n\n" if kept else "") + _ROUTING_NOTE


def nemotron_payload(message, history, tools):
    """(message, history) safe for NVIDIA, or None when the turn must not go to Nemotron."""
    if tools or not isinstance(message, str):
        return None
    out = []
    for m in history or []:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant") or m.get("tool_calls"):
            return None
        if not isinstance(m.get("content"), str):
            return None
        out.append(dict(m, content=redact(m["content"])))
    return redact(message), out


def _taint(sid, reason):
    _last_nemo.discard(sid)
    _tainted[sid] = reason
    return ("claude", reason)


def lookup_converted(phone) -> bool:
    """Live check on the website (boolean only). Raises on any problem; the caller then uses Claude."""
    body = guest_post("/stage", {"phone": str(phone)})
    if not isinstance(body, dict) or not isinstance(body.get("converted"), bool):
        raise ValueError("unexpected stage response")
    return body["converted"]


def shown_model(model) -> str:
    """What the admin's new-session notice says. Honest about the router: small talk may be Nemotron."""
    return "NVIDIA Nemotron for plain small talk, %s for everything else" % model if enabled() else str(model)


def shown_provider(provider) -> str:
    return "nvidia + %s" % provider if enabled() else str(provider)


_HISTORY_MEDIA = re.compile(r"image|photo|picture|document|attach|audio|voice|video|file|screenshot|sticker", re.I)


# Hermes puts "[Tue 2026-04-28 13:40:53 IST]" in front of messages it shows the model. Only this exact shape is ignored.
_STAMP = re.compile(r"^\[(?:[A-Z][a-z]{2} )?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}[^\]\n]{0,25}\]\s*", re.M)


def history_problem(history):
    """None when an unseen chat's earlier turns are all plain text; else a short reason code (never text).
    Every user turn starts with the WhatsApp message-id line, which holds digits: strip it first."""
    for m in history or []:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant"):
            return "role"
        if m.get("tool_calls"):
            return "tool"
        c = m.get("content")
        if not isinstance(c, str):
            return "content"
        c = _STAMP.sub("", strip_wamid(c))
        if re.search(r"[0-9०-९০-৯]|₹", c):
            return "digits_" + m["role"]
        if m["role"] == "user":
            if _HISTORY_MEDIA.search(c):
                return "media"
            why = classify(c)
            if why:
                return why
    return None


def decide(session_key, session_id, phone, text, history_len, lookup, env=os.environ, console=None, history=None):
    """Returns (route, reason); route is "nemotron" or "claude"."""
    if not enabled(env, console):
        return ("claude", "off")
    if session_key and session_key in _media:
        _media.discard(session_key)
        return _taint(session_id, "media")
    if session_id not in _tainted:
        if len(_tainted) > 20000:
            _tainted.clear()
        problem = None if history_len == 0 else (history_problem(history) if history is not None else "no_history")
        _tainted[session_id] = "" if problem is None else "unknown_history:" + problem
    if _tainted[session_id]:
        return _taint(session_id, _tainted[session_id])
    reason = classify(text)
    if reason:
        return _taint(session_id, reason)
    if _last10(phone) in _converted:
        return _taint(session_id, "converted")
    try:
        converted = lookup(phone)
    except Exception:
        return _taint(session_id, "lookup_failed")
    if converted:
        _converted.add(_last10(phone))
        return _taint(session_id, "converted")
    _last_nemo.add(session_id)
    return ("nemotron", "ok")


def _log(phone, route, reason):
    log.warning("RK_ROUTE %s", json.dumps({  # warning: Hermes prints only warnings; no guest text in it
        "chat": hashlib.sha256(str(phone).encode()).hexdigest()[:12],
        "route": route,
        "reason": reason,
    }))


def route_turn(session_key, session_id, phone, message, history, resolve_runtime, lookup=None, env=os.environ, console=None):
    """Runtime route for a Nemotron turn, or None to keep the normal Claude route."""
    if not enabled(env, console):
        return None
    route, reason = decide(session_key, session_id, phone, message, len(history or []), lookup or lookup_converted, env, console, history or [])
    if route != "nemotron":
        _log(phone, route, reason)
        return None
    try:
        rt = resolve_runtime("nvidia")
    except Exception:
        _taint(session_id, "nemotron_unavailable")
        _log(phone, "claude", "nemotron_unavailable")
        return None
    runtime = {
        "api_key": rt.get("api_key"),
        "base_url": rt.get("base_url"),
        "provider": rt.get("provider"),
        "api_mode": rt.get("api_mode"),
        "command": rt.get("command"),
        "args": list(rt.get("args") or []),
        "credential_pool": rt.get("credential_pool"),
        "max_tokens": None,
    }
    _log(phone, route, reason)
    return {
        "model": NEMOTRON_MODEL,
        "runtime": runtime,
        "signature": (NEMOTRON_MODEL, runtime["provider"], runtime["base_url"], runtime["api_mode"],
                      runtime["command"], tuple(runtime["args"])),
        "request_overrides": {},
    }


def needs_rerun(session_id, result) -> bool:
    """True when a Nemotron answer must be re-answered by Claude (the chat is then pinned to Claude)."""
    if session_id not in _last_nemo:
        return False
    _last_nemo.discard(session_id)
    res = result if isinstance(result, dict) else {}
    text = str(res.get("final_response") or "").strip()
    if ESCALATE in text.upper():
        reason = "escalate"
    elif res.get("failed") or not text or text.startswith("⚠"):
        reason = "nemotron_failed"
    else:
        return False
    _tainted[session_id] = reason
    _log(session_id, "claude", reason)
    return True


_IG_SENSITIVE = [
    (re.compile(r"\[WhatsApp message id:[^\]]*\]"), ""),
    (re.compile(r"https?://(?!(?:www\.)?rajkuthirhomestays\.casa(?:/|\?|#|$))\S+", re.I), "[link]"),
    (re.compile(r"\b[a-z]{4}0[a-z0-9]{6}\b", re.I), "[ifsc]"),
    (re.compile(r"\b[a-z]{5}\d{4}[a-z]\b", re.I), "[id]"),
    (re.compile(r"\b\d{4}[ -]?\d{4}[ -]?\d{4}\b"), "[id]"),
    (re.compile(r"\b(?:\d[ -]?){13,19}\b"), "[number]"),
    (re.compile(r"\b[\w.-]{2,}@[a-z]{2,}\b", re.I), "[upi]"),
]


def redact_ig_text(text) -> str:
    """Scrub cards, Aadhaar, PAN, IFSC, UPI IDs, and external links while keeping booking dates and phone numbers."""
    out = str(text or "")
    for rx, repl in _IG_SENSITIVE:
        out = rx.sub(repl, out)
    return out


def is_nvidia_route(route) -> bool:
    """True when an api_server model_routes entry points at NVIDIA (no Claude fallback allowed)."""
    return isinstance(route, dict) and str(route.get("provider") or "").strip().lower() == "nvidia"


def redact_ig_chat(user_message, history):
    """Prepare Instagram history/message for tool-enabled Nemotron without breaking quote dates or booking mobiles."""
    safe_msg = redact_ig_text(user_message) if isinstance(user_message, str) else ""
    safe_hist = []
    for m in history or []:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant") or m.get("tool_calls"):
            continue
        content = m.get("content")
        if isinstance(content, str) and content.strip():
            safe_hist.append({"role": m["role"], "content": redact_ig_text(content)})
    return (safe_msg, safe_hist)


def log_ig_route(route_name: str, reason: str = "ok") -> None:
    log.warning("RK_IG_ROUTE %s", json.dumps({"route": route_name, "reason": reason}))
