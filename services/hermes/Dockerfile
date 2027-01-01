FROM python:3.12-slim

# Pinned: upgrade deliberately, then re-check the locked toolsets (README.md).
RUN pip install --no-cache-dir "hermes-agent[anthropic,bedrock,messaging,mcp]==0.19.0"
COPY patch_errors.py /opt/rk/patch_errors.py
RUN python /opt/rk/patch_errors.py
# The agent sees each WhatsApp message id, which the booking tools need (patch_message_id.py).
COPY patch_message_id.py /opt/rk/patch_message_id.py
RUN python /opt/rk/patch_message_id.py
# Mirror successful Meta sends into the Raj Kuthir admin inbox (wamid-idempotent).
COPY patch_inbox_sync.py /opt/rk/patch_inbox_sync.py
RUN python /opt/rk/patch_inbox_sync.py
# Advisor tool for the guest agent; stays off until ADVISOR_MODEL is set (README.md).
COPY patch_advisor.py /opt/rk/patch_advisor.py
RUN python /opt/rk/patch_advisor.py
# Per-turn router: enquiry small talk to Nemotron, everything else to Claude (README.md).
COPY rk_router.py test_rk_router.py patch_router.py patch_ig_router.py /opt/rk/
RUN cd /opt/rk && python -m unittest -q test_rk_router && python patch_router.py && python patch_ig_router.py

# Shared prompt gets its own cache mark; RK_LLM token and cost line per model call (patch_cache.py).
COPY rk_cache.py test_rk_cache.py patch_cache.py /opt/rk/
RUN cd /opt/rk && python -m unittest -q test_rk_cache && python patch_cache.py

ENV HERMES_HOME=/data/hermes
# Dates in the chat are India's: in UTC, "tomorrow" is a day off until 5:30 am.
ENV TZ=Asia/Kolkata
# Owner's chat as home channel, so guests never see the "No home channel" setup prompt.
ENV WHATSAPP_CLOUD_HOME_CHANNEL=916290399165
# No "⚡ Interrupting current task" reply when a guest sends two messages quickly.
ENV HERMES_GATEWAY_BUSY_ACK_ENABLED=false
COPY config.yaml SOUL.md house-rules.txt advisor.txt start.sh /opt/rk/

CMD ["sh", "/opt/rk/start.sh"]
