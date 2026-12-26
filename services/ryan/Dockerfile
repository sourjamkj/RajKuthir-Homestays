FROM python:3.12-slim

# git + gh to open PRs; Node 22 + pnpm to run the repo's typecheck and tests.
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates gnupg \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends gh nodejs \
 && corepack enable \
 && rm -rf /var/lib/apt/lists/*

# Pinned: upgrade deliberately, then re-check toolsets and approvals (README.md).
RUN pip install --no-cache-dir "hermes-agent[anthropic,messaging]==0.19.0"
# Sonnet does the work; Opus advises on planning and hard calls (Anthropic advisor tool).
COPY patch_advisor.py /opt/ryan/patch_advisor.py
RUN python /opt/ryan/patch_advisor.py
# `gh pr merge` waits for the owner's Approve tap on Telegram; scheduled runs refuse it.
COPY patch_merge.py /opt/ryan/patch_merge.py
RUN python /opt/ryan/patch_merge.py
# The owner's reply to a guest-handoff alert goes to the guest on WhatsApp (no AI).
COPY patch_handoff.py /opt/ryan/patch_handoff.py
RUN python /opt/ryan/patch_handoff.py
# The owner's typed /phone <booking ID> <mobile> adds a guest's number to that one stay (no AI).
COPY patch_phone.py /opt/ryan/patch_phone.py
RUN python /opt/ryan/patch_phone.py
# The owner's typed /depositpaid <booking ID> <pay_ id or UPI ref> records a deposit paid outside the deposit page (no AI).
COPY patch_depositpaid.py /opt/ryan/patch_depositpaid.py
RUN python /opt/ryan/patch_depositpaid.py
# The owner's typed /deduct <RK ref> <₹ to keep> <reason> shows a part-refund card with a Confirm button (no AI).
COPY patch_deduct.py /opt/ryan/patch_deduct.py
RUN python /opt/ryan/patch_deduct.py
# The owner's typed /paylink <booking ID> <₹> <what for> returns a Razorpay payment link to forward (no AI).
COPY patch_paylink.py /opt/ryan/patch_paylink.py
RUN python /opt/ryan/patch_paylink.py
# The owner's /booking with a channel PDF, photo, screenshot or typed change shows the before and after; Save changes the stay (no AI).
COPY patch_bookingupdate.py /opt/ryan/patch_bookingupdate.py
RUN python /opt/ryan/patch_bookingupdate.py
# Owner approvals (deposit refunds) arrive as Telegram tap buttons; the tests run at build time.
COPY patch_buttons.py /opt/ryan/patch_buttons.py
COPY tests/ /opt/ryan/tests/
COPY scripts/ /opt/ryan/scripts/
RUN python /opt/ryan/patch_buttons.py \
 && python /opt/ryan/tests/test_patch_buttons.py \
 && python /opt/ryan/tests/test_deposit.py \
 && python /opt/ryan/tests/test_guestphone.py \
 && python /opt/ryan/tests/test_depositpaid.py \
 && python /opt/ryan/tests/test_paylink.py \
 && python /opt/ryan/tests/test_stay_change.py \
 && python /opt/ryan/tests/test_booking_update.py \
 && python /opt/ryan/tests/test_guest_send.py

ENV HERMES_HOME=/data/hermes \
    GH_CONFIG_DIR=/data/gh \
    ADVISOR_MODEL=claude-opus-5-5 \
    TZ=Asia/Kolkata
COPY config.yaml SOUL.md start.sh /opt/ryan/
COPY scripts/ /opt/ryan/scripts/

CMD ["sh", "/opt/ryan/start.sh"]
