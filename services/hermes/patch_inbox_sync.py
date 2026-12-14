"""Build-time patch: mirror successful WhatsApp Cloud text sends into the
Raj Kuthir admin inbox. Pinned to hermes-agent 0.19.0; every source anchor is
asserted so an upstream upgrade cannot silently remove the integration.
"""
import importlib.util
import pathlib

spec = importlib.util.find_spec("gateway.platforms.whatsapp_cloud")
assert spec and spec.origin, "hermes-agent changed: whatsapp_cloud module not found"
path = pathlib.Path(spec.origin)
src = path.read_text()

anchor = """                data = resp.json()
                ids = data.get("messages") or []
                if ids:
                    last_message_id = ids[0].get("id")
"""
assert src.count(anchor) == 1, "hermes-agent changed: re-check successful WhatsApp Cloud send response"

mirror = """                data = resp.json()
                ids = data.get("messages") or []
                if ids:
                    last_message_id = ids[0].get("id")
                    if last_message_id:
                        _rk_schedule_outbound_mirror(
                            self, chat_id, last_message_id, chunk
                        )
"""
src = src.replace(anchor, mirror)

# Place helpers at module scope. The API callback is best-effort and cannot
# turn a successfully delivered guest message into a failed send.
helper_anchor = 'logger = logging.getLogger(__name__)\n'
assert src.count(helper_anchor) == 1, "hermes-agent changed: logger module anchor"
helper = '''

# Raj Kuthir outbound inbox mirroring. The API endpoint is idempotent on wamid;
# retries therefore cannot create duplicate bubbles in the admin inbox.
_RK_MIRROR_TASKS = set()


async def _rk_mirror_outbound(adapter, chat_id, wamid, text):
    import time

    endpoint = (os.environ.get("RAJ_KUTHIR_INBOX_SYNC_URL") or "").strip()
    token = (os.environ.get("HERMES_INBOX_SYNC_TOKEN") or "").strip()
    if not endpoint or not token:
        logger.warning("RK_INBOX_MIRROR_NOT_CONFIGURED")
        return

    payload = {
        "waId": str(wamid),
        "phone": str(chat_id),
        "text": str(text),
        "timestamp": time.time(),
    }
    # Which model wrote this reply (claude or nvidia), so the inbox and logs show it.
    try:
        from gateway import rk_router as _rk_r
        _model = _rk_r.answered_by(chat_id)
    except Exception:
        _model = None
    if _model:
        payload["model"] = _model
    for attempt in range(4):
        try:
            client = adapter._http_client
            if client is None:
                raise RuntimeError("WhatsApp Cloud HTTP client is closed")
            response = await client.post(
                endpoint,
                headers={"Authorization": "Bearer " + token},
                json=payload,
            )
            if 200 <= response.status_code < 300:
                return
            if 400 <= response.status_code < 500 and response.status_code not in (408, 425, 429):
                logger.error(
                    "RK_INBOX_MIRROR_REJECTED status=%s wamid=%s",
                    response.status_code, wamid,
                )
                return
            logger.warning(
                "RK_INBOX_MIRROR_RETRY status=%s attempt=%s wamid=%s",
                response.status_code, attempt + 1, wamid,
            )
        except Exception as exc:
            logger.warning(
                "RK_INBOX_MIRROR_RETRY attempt=%s wamid=%s error=%s",
                attempt + 1, wamid, exc,
            )
        if attempt < 3:
            await asyncio.sleep(0.5 * (2 ** attempt))
    logger.error("RK_INBOX_MIRROR_EXHAUSTED wamid=%s", wamid)


def _rk_schedule_outbound_mirror(adapter, chat_id, wamid, text):
    try:
        task = asyncio.create_task(
            _rk_mirror_outbound(adapter, chat_id, wamid, text)
        )
    except RuntimeError:
        logger.exception("RK_INBOX_MIRROR_NO_EVENT_LOOP wamid=%s", wamid)
        return
    _RK_MIRROR_TASKS.add(task)
    task.add_done_callback(_RK_MIRROR_TASKS.discard)


'''
src = src.replace(helper_anchor, helper_anchor + helper)
path.write_text(src)
print("patched successful WhatsApp Cloud text sends:", path)
