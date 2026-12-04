#!/bin/sh
set -eu
mkdir -p "$HERMES_HOME"
cp /opt/rk/config.yaml "$HERMES_HOME/config.yaml"
cat /opt/rk/SOUL.md /opt/rk/house-rules.txt > "$HERMES_HOME/SOUL.md"

# Fail closed rather than boot a guest-facing agent with a broken NVIDIA primary.
if [ -z "${NVIDIA_API_KEY:-}" ]; then
  echo "NVIDIA_API_KEY is required for the configured Nemotron primary/fallback chain." >&2
  exit 1
fi

# Optional model override remains scoped to the configured NVIDIA primary provider.
case "${GUEST_MODEL:-}" in
  "") ;;
  *[!a-zA-Z0-9._:/-]*) echo "GUEST_MODEL ignored: unexpected characters" >&2 ;;
  *) sed -i "s|^  default: .*|  default: $GUEST_MODEL|" "$HERMES_HOME/config.yaml" ;;
esac

# Optional Bedrock compatibility: append it after the configured chain, or
# make it primary while preserving NVIDIA Super -> NVIDIA Ultra -> Claude Opus.
case "${BEDROCK_MODEL:-}" in
  "") ;;
  *[!A-Za-z0-9.:_-]*) echo "BEDROCK_MODEL ignored: unexpected characters" >&2 ;;
  *)
    python - "$HERMES_HOME/config.yaml" "$BEDROCK_MODEL" "${BEDROCK_PRIMARY:-false}" <<'PY'
import sys
import yaml

path, bedrock_model, bedrock_primary = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    config = yaml.safe_load(f) or {}

fallbacks = list(config.get("fallback_providers") or [])
if bedrock_primary == "true":
    primary = config["model"]
    config["model"] = {"provider": "bedrock", "default": bedrock_model}
    config["fallback_providers"] = [
        {"provider": primary["provider"], "model": primary["default"]},
        *fallbacks,
    ]
else:
    fallbacks.append({"provider": "bedrock", "model": bedrock_model})
    config["fallback_providers"] = fallbacks

with open(path, "w", encoding="utf-8") as f:
    yaml.safe_dump(config, f, sort_keys=False, allow_unicode=True)
PY
    ;;
esac

# The Anthropic advisor patch is transport-specific, not a Nemotron escalation path.
[ -n "${ADVISOR_MODEL:-}" ] && cat /opt/rk/advisor.txt >> "$HERMES_HOME/SOUL.md"
exec hermes gateway run
