"""Build-time patch for Hermes api_server (Instagram):
1. When a model_routes entry targets provider 'nvidia' (e.g. ig-nemotron):
   - ignore any session /model override
   - fail immediately if NVIDIA credentials fail (never fall back to Anthropic creds)
   - keep configured platform tools (raj-kuthir-guest) enabled, but set fallback_model = None
     so Claude is NEVER called unless the owner failover toggle calls hermes-agent explicitly
   - strip sensitive IDs (cards, Aadhaar, PAN, IFSC, UPI, external links) via rk_router.redact_ig_chat
Fails the Docker build if any upstream anchor in gateway.platforms.api_server moves.
"""
import importlib.util
import pathlib

path = pathlib.Path(importlib.util.find_spec("gateway.platforms.api_server").origin)
src = path.read_text()


def sub(old: str, new: str) -> None:
    global src
    assert src.count(old) == 1, "hermes-agent changed: re-check " + old.strip()[:70]
    src = src.replace(old, new)


sub(
    "        session_override = self._session_model_override_for(\n"
    "            gateway_session_key or session_id\n"
    "        )\n",
    "        session_override = self._session_model_override_for(\n"
    "            gateway_session_key or session_id\n"
    "        )\n"
    "        from gateway import rk_router as _rk\n"
    "        _rk_ig_nvidia = _rk.is_nvidia_route(route)\n"
    "        if _rk_ig_nvidia:\n"
    "            session_override = None\n",
)

sub(
    "                except Exception:\n"
    "                    # Fall back to just switching the provider name; explicit\n"
    "                    # per-route api_key/base_url below can still complete auth.\n"
    "                    runtime_kwargs[\"provider\"] = route[\"provider\"]\n",
    "                except Exception as exc:\n"
    "                    if _rk_ig_nvidia:\n"
    "                        raise RuntimeError(\"NVIDIA provider unavailable for route\") from exc\n"
    "                    # Fall back to just switching the provider name; explicit\n"
    "                    # per-route api_key/base_url below can still complete auth.\n"
    "                    runtime_kwargs[\"provider\"] = route[\"provider\"]\n",
)

sub(
    "        fallback_model = GatewayRunner._load_fallback_model()\n",
    "        fallback_model = GatewayRunner._load_fallback_model()\n"
    "        if _rk_ig_nvidia:\n"
    "            fallback_model = None\n"
    "            _rk.log_ig_route(\"nemotron\")\n",
)

sub(
    "                    result = agent.run_conversation(\n"
    "                        user_message=user_message,\n"
    "                        conversation_history=conversation_history,\n",
    "                    from gateway import rk_router as _rk\n"
    "                    _rk_msg, _rk_hist = (\n"
    "                        _rk.redact_ig_chat(user_message, conversation_history)\n"
    "                        if _rk.is_nvidia_route(route)\n"
    "                        else (user_message, conversation_history)\n"
    "                    )\n"
    "                    result = agent.run_conversation(\n"
    "                        user_message=_rk_msg,\n"
    "                        conversation_history=_rk_hist,\n",
)

path.write_text(src)
print("patched ig router", path)
