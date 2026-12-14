"""Prompt-cache helpers for Hermes (patched in by patch_cache.py, tested in test_rk_cache.py).

Hermes sends the system prompt as one block: the shared persona, house rules and tool guidance,
then per-session lines ("Conversation started", model) and the guest's own context. A single cache
mark at its end made every guest write the shared part separately. split_system puts the mark at the
end of the shared part, so every guest on the same day reads it from one cache entry."""
import json

SPLIT = "\n\nConversation started: "


def split_system(content, marker):
    """[shared part with the cache mark, per-session rest] for a string system prompt, else None."""
    if not isinstance(content, str):
        return None
    i = content.find(SPLIT)
    if i <= 0:
        return None
    return [
        {"type": "text", "text": content[:i], "cache_control": dict(marker)},
        {"type": "text", "text": content[i + 2:]},
    ]


def usage_line(model, usage) -> str:
    """One RK_CACHE log line per Claude call: token counts only, never guest text."""
    def n(name):
        try:
            return int(getattr(usage, name, 0) or 0)
        except (TypeError, ValueError):
            return 0

    return json.dumps({
        "model": str(model or ""),
        "in": n("input_tokens"),
        "cache_read": n("cache_read_tokens"),
        "cache_write": n("cache_write_tokens"),
        "out": n("output_tokens"),
    })
