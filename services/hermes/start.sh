#!/bin/sh
set -e
# The repo's config and persona win on every start; sessions on the volume stay.
mkdir -p "$HERMES_HOME"
cp /opt/rk/config.yaml "$HERMES_HOME/config.yaml"
cat /opt/rk/SOUL.md /opt/rk/house-rules.txt > "$HERMES_HOME/SOUL.md"

# The primary is NVIDIA. Do not let legacy Claude-only GUEST_MODEL settings
# replace the NVIDIA model while leaving provider=nvidia.
if [ -n "$GUEST_MODEL" ]; then
  echo "GUEST_MODEL ignored: the configured primary is NVIDIA; edit config.yaml to change it." >&2
fi

# The legacy Bedrock-first/fallback switch is intentionally not applied here:
# it would override or corrupt the approved NVIDIA -> NVIDIA -> Opus chain.
if [ -n "$BEDROCK_MODEL" ] || [ "$BEDROCK_PRIMARY" = "true" ]; then
  echo "BEDROCK_MODEL/BEDROCK_PRIMARY ignored: this deployment uses the configured NVIDIA/Opus chain." >&2
fi

# The Anthropic advisor patch is not part of the NVIDIA request path. Do not
# append advisor instructions unless the active primary is Anthropic.
primary_provider=$(sed -n 's/^  provider: //p' "$HERMES_HOME/config.yaml" | head -n 1)
if [ "$primary_provider" = "anthropic" ] && [ -n "$ADVISOR_MODEL" ]; then
  cat /opt/rk/advisor.txt >> "$HERMES_HOME/SOUL.md"
fi

exec hermes gateway run
