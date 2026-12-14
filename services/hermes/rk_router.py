"""Per-turn model router for the WhatsApp guest agent (Nemotron for safe small talk, Claude otherwise).

Nemotron is the default for WhatsApp enquiries (with guest tools). High-risk categories
(refunds, cancellations, complaints/handoffs, collabs, payment/ID checks, injection, media)
stay on Claude. Quotes, dates, numbers and prices are Claude-only too. Once a chat moves to Claude it stays on
Claude for 24 h (CHAT_PIN_SECONDS). If Nemotron fails, it is skipped for 30 minutes for every
chat, then one resume check runs. If Claude fails on a turn in a chat that has not moved to
Claude, it fails over to Nemotron.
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
COOLDOWN_SECONDS = 30 * 60  # global Nemotron health cooldown after a provider failure
CHAT_PIN_SECONDS = 24 * 3600  # a chat that moved to Claude stays there (matches the 24 h idle session reset)

# High-risk categories that must stay Claude-only (hand off to host if Claude is down).
# Quotes and booking holds (dates, numbers, prices) are Claude-only: money-adjacent turns never go to the cheap model.
HARD_CLAUDE = frozenset({"refund", "payment", "id", "pii", "handoff", "collab", "injection", "empty", "digits", "price", "booking"})
_HANDOFF_TEXT = (
    "Sorry, I couldn't reply just now. Our host Sourja will get back to you shortly, "
    "or you can call him on +91 62903 99165."
)

_media: set = set()  # session_keys whose pending inbound carried media
_claude_until: dict = {}  # session_id -> monotonic timestamp when per-chat 30-min Claude window ends
_nemotron_down_until: float = 0.0  # global timestamp when Nemotron resumes after failure cooldown
_probe_session: str = ""  # single session_id currently probing Nemotron after cooldown
_force_route: dict = {}  # session_id -> "claude" | "nemotron" for immediate same-turn rerun
_turn_state: dict = {}  # session_id -> {"route", "hard_claude", "tried", "phone", "was_probe"}
_carry_tried: dict = {}  # session_id -> set of routes already attempted this turn
FAILOVER_PROBE = 10 * 60  # while Claude is down, let one turn per 10 minutes try Claude again
_claude_fail_since: float = 0.0  # first failure of the current unbroken run of Claude failures (0 = none)
_claude_last_fail: float = 0.0
_claude_probe_at: float = 0.0
_failover_on: bool = False  # Claude has been failing for COOLDOWN_SECONDS; owner told


SWITCH_TTL = 30  # seconds the console's answer is reused
ANSWERED_TTL = 15 * 60  # how long a chat's last model is reported on the replies it sends
_answered: dict = {}  # last 10 digits of the chat -> ("claude" | "nvidia", monotonic time)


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


def _tell_owner(state, post=None):
    """Owner alert on failover start/end. Never raises. shortcut: blocking 3 s call, fine at this volume."""
    try:
        (post or guest_post)("/failover", {"state": state})
    except Exception:
        log.warning("RK_FAILOVER alert not sent (%s)", state)


def claude_down(now, post=None) -> None:
    """Claude failed a turn. After 30 minutes of unbroken failures the failover starts."""
    global _claude_fail_since, _claude_last_fail, _failover_on
    if not _failover_on and now - _claude_last_fail > COOLDOWN_SECONDS:
        _claude_fail_since = 0.0  # stale run: Claude may have recovered unseen
    _claude_last_fail = now
    _claude_fail_since = _claude_fail_since or now
    if not _failover_on and now - _claude_fail_since >= COOLDOWN_SECONDS:
        _failover_on = True
        log.warning("RK_FAILOVER started")
        _tell_owner("started", post)


def claude_up(post=None) -> None:
    global _claude_fail_since, _failover_on
    _claude_fail_since = 0.0
    if _failover_on:
        _failover_on = False
        log.warning("RK_FAILOVER ended")
        _tell_owner("ended", post)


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
    """Category requiring Claude or special handling, or None for normal enquiries."""
    t = _STAMP.sub("", strip_wamid(text)).strip()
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


_WA_SENSITIVE = [
    (re.compile(r"https?://(?!(?:www\.)?rajkuthirhomestays\.casa(?:/|\?|#|$)|maps\.app\.goo\.gl(?:/|$))\S+", re.I), "[link]"),
    (re.compile(r"\b[a-z]{4}0[a-z0-9]{6}\b", re.I), "[ifsc]"),
    (re.compile(r"\b[a-z]{5}\d{4}[a-z]\b", re.I), "[id]"),
    (re.compile(r"\b\d{4}[ -]?\d{4}[ -]?\d{4}\b"), "[id]"),
    (re.compile(r"\b(?:\d[ -]?){13,19}\b"), "[number]"),
    (re.compile(r"\b[\w.-]{2,}@[a-z]{2,}\b", re.I), "[upi]"),
]


def redact_wa_text(text) -> str:
    """Scrub financial/ID/external-link secrets while keeping WhatsApp message ids, dates, pax and villa links."""
    out = str(text or "")
    for rx, repl in _WA_SENSITIVE:
        out = rx.sub(repl, out)
    return out


_SYSTEM_DROP = re.compile(r"^\s*\*\*(?:Source|User|User ID|Home|Chat)")
_ROUTING_NOTE = (
    "[Routing note] Handle enquiries, villa FAQs, live quotes and booking holds using your guest tools. "
    "Never promise refunds, cancellations, custom discounts or unverified payment confirmations. "
    "If the guest asks for refunds, cancellations, complaints, creator collabs, payment verification, "
    "or anything your tools cannot safely handle, reply with exactly ESCALATE and nothing else."
)


def nemotron_system(ephemeral) -> str:
    kept = "\n".join(ln for ln in str(ephemeral or "").split("\n") if not _SYSTEM_DROP.search(ln)).strip()
    return (redact_wa_text(kept) + "\n\n" if kept else "") + _ROUTING_NOTE


def nemotron_payload(message, history, tools=None):
    """(message, history) safe for NVIDIA while keeping wamid and guest tool flow intact."""
    if not isinstance(message, str):
        return None
    out = []
    for m in history or []:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant") or m.get("tool_calls"):
            continue
        content = m.get("content")
        if isinstance(content, str) and content.strip():
            out.append(dict(m, content=redact_wa_text(content)))
    return redact_wa_text(message), out


def lookup_converted(phone) -> bool:
    """Live check on the website (boolean only). Kept for callers; no longer blocks Nemotron."""
    body = guest_post("/stage", {"phone": str(phone)})
    if not isinstance(body, dict) or not isinstance(body.get("converted"), bool):
        raise ValueError("unexpected stage response")
    return body["converted"]


def shown_model(model) -> str:
    """What the admin's new-session notice says."""
    return "NVIDIA Nemotron default (%s for escalations/30m cooldown)" % model if enabled() else str(model)


def shown_provider(provider) -> str:
    return "nvidia + %s" % provider if enabled() else str(provider)


_HISTORY_MEDIA = re.compile(r"image|photo|picture|document|attach|audio|voice|video|file|screenshot|sticker", re.I)


# Hermes puts "[Tue 2026-04-28 13:40:53 IST]" in front of messages it shows the model. Only this exact shape is ignored.
_STAMP = re.compile(r"^\[(?:[A-Z][a-z]{2} )?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}[^\]\n]{0,25}\]\s*", re.M)


def history_problem(history):
    """None when earlier turns are plain text; else a short reason code (never text)."""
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


def _failover_decide(session_key, session_id, phone, text, env, clock, lookup):
    """Console switch OFF: Nemotron may still answer, but only while Claude is down (failover on) and only
    for small talk and policy questions from guests with no quote/payment/booking yet. Everything else stays Claude, which
    means the host hand-off if Claude is down. Returns (route, reason, hard_claude, is_probe)."""
    global _claude_probe_at
    forced = _force_route.pop(session_id, None)  # same-turn rerun after a failed attempt
    if forced == "nemotron":
        return ("nemotron", "claude_failover", False, False)
    if forced == "claude":
        return ("claude", "force_claude", False, False)
    if (env.get("HERMES_NEMOTRON_ROUTING") or "").strip().lower() == "off" or not _failover_on:
        return ("claude", "off", True, False)
    now = clock()
    if session_key and session_key in _media:
        _media.discard(session_key)
        return ("claude", "media", True, False)
    if _claude_until.get(session_id, 0.0) > now:
        return ("claude", "failover_pinned", True, False)  # a chat pinned to Claude gets the host hand-off
    if classify(text) not in (None, "policy"):  # prices, dates and bookings stay Claude-only (HARD_CLAUDE)
        return ("claude", "failover_risky", True, False)
    try:
        if (lookup or lookup_converted)(phone):
            return ("claude", "failover_converted", True, False)
    except Exception:
        return ("claude", "failover_stage_unknown", True, False)  # fail closed
    if now >= _claude_probe_at:
        _claude_probe_at = now + FAILOVER_PROBE
        return ("claude", "claude_probe", False, False)  # if Claude fails, this turn reruns on Nemotron
    if _nemotron_down_until > now:
        return ("claude", "nemotron_cooldown", True, False)
    return ("nemotron", "claude_down_failover", False, False)


def _prune_maps() -> None:
    if len(_claude_until) > 20000:
        _claude_until.clear()
    if len(_turn_state) > 20000:
        _turn_state.clear()


def _decide_turn(session_key, session_id, text, env=os.environ, console=None, clock=time.monotonic):
    """Returns (route, reason, hard_claude, is_probe)."""
    global _nemotron_down_until, _probe_session
    if not enabled(env, console):
        return ("claude", "off", True, False)
    _prune_maps()
    now = clock()
    forced = _force_route.pop(session_id, None)
    if forced == "claude":
        return ("claude", "force_claude", False, False)
    if forced == "nemotron":
        return ("nemotron", "claude_failover", False, False)
    if session_key and session_key in _media:
        _media.discard(session_key)
        _claude_until[session_id] = now + CHAT_PIN_SECONDS
        return ("claude", "media", True, False)
    reason = classify(text)
    if reason in HARD_CLAUDE:
        _claude_until[session_id] = now + CHAT_PIN_SECONDS
        return ("claude", reason, True, False)
    if reason == "script":
        _claude_until[session_id] = now + CHAT_PIN_SECONDS
        return ("claude", reason, False, False)
    if _nemotron_down_until > now:
        return ("claude", "nemotron_cooldown", False, False)
    if _nemotron_down_until and now >= _nemotron_down_until:
        if _probe_session and _probe_session != session_id:
            return ("claude", "nemotron_probing", False, False)
        _probe_session = session_id
        _claude_until.pop(session_id, None)
        return ("nemotron", "nemotron_resume_check", False, True)
    until = _claude_until.get(session_id)
    if until is not None and now < until:
        return ("claude", "cooldown", False, False)
    if until is not None:
        _claude_until.pop(session_id, None)
        return ("nemotron", "cooldown_expired", False, False)
    return ("nemotron", "ok", False, False)


def decide(session_key, session_id, phone, text, history_len, lookup=None, env=os.environ, console=None, history=None, clock=time.monotonic):
    """Returns (route, reason); route is "nemotron" or "claude"."""
    route, reason, _, _ = _decide_turn(session_key, session_id, text, env, console, clock)
    return (route, reason)


def _mark_answered(phone, route, clock=time.monotonic) -> None:
    """Remember which model is answering this chat, so the inbox can show who wrote each reply."""
    key = _last10(phone)
    if not key:
        return
    if len(_answered) > 20000:
        _answered.clear()
    _answered[key] = ("nvidia" if route == "nemotron" else "claude", clock())


def answered_by(phone, clock=time.monotonic):
    """"claude" or "nvidia" for the model that last answered this chat in the past 15 minutes, else None."""
    hit = _answered.get(_last10(phone))
    if not hit or clock() - hit[1] > ANSWERED_TTL:
        return None
    return hit[0]


def _log(phone, route, reason):
    log.warning("RK_ROUTE %s", json.dumps({  # warning: Hermes prints only warnings; no guest text in it
        "chat": hashlib.sha256(str(phone).encode()).hexdigest()[:12],
        "route": route,
        "reason": reason,
    }))


def route_turn(session_key, session_id, phone, message, history, resolve_runtime, lookup=None, env=os.environ, console=None, clock=time.monotonic):
    """Runtime route for a Nemotron turn, or None to keep the normal Claude route."""
    global _nemotron_down_until, _probe_session
    if enabled(env, console):
        route, reason, hard_claude, is_probe = _decide_turn(session_key, session_id, message, env, console, clock)
    else:
        route, reason, hard_claude, is_probe = _failover_decide(session_key, session_id, phone, message, env, clock, lookup)
    tried = set(_carry_tried.pop(session_id, ()))
    tried.add(route)
    if route != "nemotron":
        _turn_state[session_id] = {"route": "claude", "hard_claude": hard_claude, "tried": tried, "phone": phone, "is_probe": False}
        _mark_answered(phone, "claude", clock)
        if reason != "off":
            _log(phone, route, reason)
        return None
    try:
        rt = resolve_runtime("nvidia")
    except Exception:
        _nemotron_down_until = clock() + COOLDOWN_SECONDS
        if _probe_session == session_id:
            _probe_session = ""
        tried.add("claude")
        _turn_state[session_id] = {"route": "claude", "hard_claude": False, "tried": tried, "phone": phone, "is_probe": False}
        _mark_answered(phone, "claude", clock)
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
    _turn_state[session_id] = {"route": "nemotron", "hard_claude": False, "tried": tried, "phone": phone, "is_probe": is_probe}
    _mark_answered(phone, "nemotron", clock)
    _log(phone, route, reason)
    return {
        "model": NEMOTRON_MODEL,
        "runtime": runtime,
        "signature": (NEMOTRON_MODEL, runtime["provider"], runtime["base_url"], runtime["api_mode"],
                      runtime["command"], tuple(runtime["args"])),
        "request_overrides": {},
    }


def _is_failure(result, allow_escalate: bool) -> tuple:
    res = result if isinstance(result, dict) else {}
    text = str(res.get("final_response") or "").strip()
    if allow_escalate and ESCALATE in text.upper():
        return (True, "escalate")
    if res.get("failed") or not text or text.startswith("⚠") or text == _HANDOFF_TEXT:
        return (True, "failed")
    return (False, "")


def needs_rerun(session_id, result, clock=time.monotonic) -> bool:
    """True when the turn should be immediately re-answered by the other provider."""
    global _nemotron_down_until, _probe_session
    turn = _turn_state.pop(session_id, None)
    if not turn:
        return False
    now = clock()
    route = turn["route"]
    failed, fail_kind = _is_failure(result, allow_escalate=(route == "nemotron"))
    if route == "nemotron":
        if _probe_session == session_id:
            _probe_session = ""
        if not failed:
            if turn["is_probe"] or _nemotron_down_until:
                _nemotron_down_until = 0.0
            return False
        if fail_kind == "escalate":
            _claude_until[session_id] = now + CHAT_PIN_SECONDS
        else:
            # Provider/runtime failure: cool down Nemotron globally for 30 minutes across all chats.
            _nemotron_down_until = now + COOLDOWN_SECONDS
        if "claude" not in turn["tried"]:
            _force_route[session_id] = "claude"
            _carry_tried[session_id] = turn["tried"]
            _log(turn["phone"], "claude", "escalate" if fail_kind == "escalate" else "nemotron_failed")
            return True
        return False
    # Claude ran this turn.
    claude_down(now) if failed else claude_up()
    if failed:
        if not turn["hard_claude"] and session_id not in _claude_until and _nemotron_down_until <= now and "nemotron" not in turn["tried"]:
            _force_route[session_id] = "nemotron"
            _carry_tried[session_id] = turn["tried"]
            _log(turn["phone"], "nemotron", "claude_failed")
            return True
        return False
    until = _claude_until.get(session_id)
    if until is None or now >= until:
        _claude_until[session_id] = now + CHAT_PIN_SECONDS
    return False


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


IG_AUTO_ALIAS = "ig-hermes"


def ig_auto_route(session_key, user_message, env=os.environ, console=None, clock=time.monotonic):
    """Instagram on the WhatsApp engine: the same per-turn choice as WhatsApp (prices, dates, bookings,
    digits, links, media and hard topics go to Claude; a chat that moved to Claude stays there).
    Returns the NVIDIA route for an api_server agent, or None for the normal Claude route (with its fallback)."""
    sid = "ig:" + str(session_key or "")
    if not isinstance(user_message, str):
        _claude_until[sid] = clock() + CHAT_PIN_SECONDS
        log_ig_route("claude", "media")
        return None
    route, reason, _, _ = _decide_turn(None, sid, user_message, env, console, clock)
    log_ig_route(route, reason)
    if route != "nemotron":
        return None
    return {"model": NEMOTRON_MODEL, "provider": "nvidia"}


def ig_turn_done(session_key, route, result, clock=time.monotonic) -> None:
    """After an Instagram turn on the shared engine, keep the WhatsApp rules: a chat Claude answered stays on Claude,
    an NVIDIA ESCALATE pins it to Claude, and an NVIDIA failure also cools NVIDIA down for every chat.
    The website then asks Claude (hermes-agent) for any turn NVIDIA could not answer."""
    global _nemotron_down_until
    sid = "ig:" + str(session_key or "")
    now = clock()
    nvidia = is_nvidia_route(route)
    failed, kind = _is_failure(result, allow_escalate=nvidia)
    if nvidia:
        if not failed:
            if _nemotron_down_until and now >= _nemotron_down_until:
                _nemotron_down_until = 0.0
            return
        _claude_until[sid] = now + CHAT_PIN_SECONDS
        if kind != "escalate":
            _nemotron_down_until = now + COOLDOWN_SECONDS
        return
    if not failed:
        _claude_until[sid] = now + CHAT_PIN_SECONDS


def answered_by_route(route) -> str:
    """"nvidia" or "claude": who wrote an api_server reply, for the website's who-replied logging."""
    return "nvidia" if is_nvidia_route(route) else "claude"


CASE_FILE_MAX = 4000


def case_file_text(phone, post=None) -> str:
    """The guest's case file from the website (stay, deposit, open request threads, what happened since our last reply).
    It rides the current user message, like Hermes's own per-turn notes, so the system prompt stays byte-stable and
    prompt caching keeps working. The website answers null while its console switch is off; any problem returns ""."""
    try:
        body = (post or guest_post)("/case-file", {"phone": str(phone or "")})
    except Exception:
        return ""
    text = body.get("text") if isinstance(body, dict) else None
    return text.strip()[:CASE_FILE_MAX] if isinstance(text, str) else ""


def log_usage(phone, route, before, after) -> None:
    """Tokens one WhatsApp turn used (input, output, cache reads, cache writes), for cost checks. No guest text."""
    delta = {k: max(0, int(after.get(k, 0)) - int(before.get(k, 0))) for k in ("in", "out", "cache_read", "cache_write")}
    log.warning("RK_USAGE %s", json.dumps({"chat": hashlib.sha256(str(phone).encode()).hexdigest()[:12], "route": route, **delta}))


def usage_snapshot(agent) -> dict:
    return {
        "in": getattr(agent, "session_input_tokens", 0) or 0,
        "out": getattr(agent, "session_output_tokens", 0) or 0,
        "cache_read": getattr(agent, "session_cache_read_tokens", 0) or 0,
        "cache_write": getattr(agent, "session_cache_write_tokens", 0) or 0,
    }
