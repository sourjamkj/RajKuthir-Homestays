#!/bin/sh
set -e
# The repo's config and persona win on every start; sessions on the volume stay.
mkdir -p "$HERMES_HOME"
cp /opt/rk/config.yaml "$HERMES_HOME/config.yaml"
cat /opt/rk/SOUL.md /opt/rk/house-rules.txt > "$HERMES_HOME/SOUL.md"

# The primary is Claude. Do not let legacy GUEST_MODEL settings replace it.
if [ -n "$GUEST_MODEL" ]; then
  echo "GUEST_MODEL ignored: the configured primary is Claude; edit config.yaml to change it." >&2
fi

# The legacy Bedrock-first/fallback switch is intentionally not applied here:
# it would override the configured Claude primary.
if [ -n "$BEDROCK_MODEL" ] || [ "$BEDROCK_PRIMARY" = "true" ]; then
  echo "BEDROCK_MODEL/BEDROCK_PRIMARY ignored: this deployment uses the configured Claude primary." >&2
fi

# Claude on Amazon Bedrock (the owner's AWS credits) joins the end of the fallback chain once AWS credentials
# (AWS_BEARER_TOKEN_BEDROCK, or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY), AWS_REGION and BEDROCK_FALLBACK_MODEL
# (the model or inference-profile ID from the Bedrock console) are all set. Unset, nothing changes.
if [ -n "$BEDROCK_FALLBACK_MODEL" ] && [ -n "$AWS_REGION" ] && { [ -n "$AWS_BEARER_TOKEN_BEDROCK" ] || { [ -n "$AWS_ACCESS_KEY_ID" ] && [ -n "$AWS_SECRET_ACCESS_KEY" ]; }; }; then
  python - "$HERMES_HOME/config.yaml" <<'PY'
import os, sys, yaml
path = sys.argv[1]
with open(path) as f:
    cfg = yaml.safe_load(f)
cfg.setdefault("fallback_providers", []).append({"provider": "bedrock", "model": os.environ["BEDROCK_FALLBACK_MODEL"].strip()})
cfg.setdefault("bedrock", {})["region"] = os.environ["AWS_REGION"].strip()
with open(path, "w") as f:
    yaml.safe_dump(cfg, f, sort_keys=False)
PY
  echo "Bedrock fallback on: $BEDROCK_FALLBACK_MODEL in $AWS_REGION" >&2
fi

# Advisor instructions go only with an Anthropic primary.
primary_provider=$(sed -n 's/^  provider: //p' "$HERMES_HOME/config.yaml" | head -n 1)
if [ "$primary_provider" = "anthropic" ] && [ -n "$ADVISOR_MODEL" ]; then
  cat /opt/rk/advisor.txt >> "$HERMES_HOME/SOUL.md"
fi

exec hermes gateway run
