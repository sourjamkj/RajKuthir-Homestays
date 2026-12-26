"""Build-time patch: routes enquiry small talk to NVIDIA Nemotron and everything else to Claude.
rk_router.py (the decision logic) is copied into gateway/; this file only wires it into run.py.
Hooks go before the __main__ guard so they run on import. Fails the build if the code moved."""
import importlib.util
import pathlib
import shutil

path = pathlib.Path(importlib.util.find_spec("gateway.run").origin)
src = path.read_text()

# rk_router.cheap_agent sets these two; a rename upstream would silently undo it.
for module, line in (("run_agent", 'getattr(self, "_fallback_chain", None)'), ("agent.conversation_loop", "max_retries = agent._api_max_retries")):
    assert line in pathlib.Path(importlib.util.find_spec(module).origin).read_text(), "hermes-agent changed: re-check " + line


def sub(old, new):
    global src
    assert src.count(old) == 1, "hermes-agent changed: re-check " + old.strip()[:60]
    src = src.replace(old, new)


# Any media (or non-text message) marks the session as Claude-only for good.
sub(
    "        audio_file_paths: list[str] = []\n",
    "        if event.media_urls or getattr(event, \"message_type\", None) != MessageType.TEXT:\n"
    "            from gateway import rk_router as _rk\n"
    "            _rk.mark_media(session_key)\n"
    "        audio_file_paths: list[str] = []\n",
)
sub("            nonlocal message\n", "            nonlocal message, enabled_toolsets\n")
# Pick the model for this turn; Nemotron and Gemini turns keep guest tools (incl. get_business_knowledge) and redact sensitive IDs.
sub(
    "            turn_route = self._resolve_turn_agent_config(message, model, runtime_kwargs)\n",
    "            turn_route = self._resolve_turn_agent_config(message, model, runtime_kwargs)\n"
    "            from gateway import rk_router as _rk\n"
    "            _rk_nemo = _rk.route_turn(session_key, session_id, source.chat_id, message, history, _resolve_runtime_agent_kwargs_for_provider)\n"
    "            _rk_full = bool(_rk_nemo.pop(\"full\", False)) if _rk_nemo else False\n"
    "            if _rk_nemo:\n"
    "                turn_route = _rk_nemo\n"
    "                if not _rk_full:\n"
    "                    combined_ephemeral = _rk.nemotron_system(combined_ephemeral)\n",
)
# The guest's case file rides this turn's user message (never the system prompt, which must stay byte-stable for
# prompt caching), and only on Claude turns: NVIDIA small talk doesn't need it and never sees the guest's records.
sub(
    "            agent._gateway_turn_context_notes = \"\\n\\n\".join(\n"
    "                self._consume_pending_turn_sidecar_notes(session_key)\n"
    "            )\n",
    "            agent._gateway_turn_context_notes = \"\\n\\n\".join(\n"
    "                self._consume_pending_turn_sidecar_notes(session_key)\n"
    "            )\n"
    "            from gateway import rk_router as _rk_cf\n"
    "            if _rk_nemo and not _rk_full:\n"
    "                _rk_cf.cheap_agent(agent, _rk_nemo.get(\"model\"))\n"
    "            _rk_case = \"\" if (_rk_nemo and not _rk_full) else _rk_cf.case_file_text(source.chat_id)\n"
    "            if _rk_case:\n"
    "                agent._gateway_turn_context_notes = (agent._gateway_turn_context_notes + \"\\n\\n\" + _rk_case).strip()\n",
)
sub(
    "                result = agent.run_conversation(_api_run_message, **_conversation_kwargs)\n",
    "                _rk_usage0 = _rk.usage_snapshot(agent)\n"
    # Full Gemini turns run like Claude turns; only a Nemotron/flash-lite turn with no safe payload is handed on (ESCALATE).
    "                _rk_safe = _rk.nemotron_payload(_api_run_message, agent_history, getattr(agent, \"tools\", None)) if (_rk_nemo and not _rk_full) else None\n"
    "                if _rk_nemo and not _rk_full and _rk_safe is None:\n"
    "                    result = {\"final_response\": _rk.ESCALATE, \"messages\": [], \"failed\": True}\n"
    "                else:\n"
    "                    if _rk_safe is not None:\n"
    "                        _api_run_message, _conversation_kwargs[\"conversation_history\"] = _rk_safe\n"
    "                    result = agent.run_conversation(_api_run_message, **_conversation_kwargs)\n"
    "                _rk.log_usage(source.chat_id, (\"gemini\" if str(_rk_nemo.get(\"model\", \"\")).startswith(\"gemini\") else \"nemotron\") if _rk_nemo else \"claude\", _rk_usage0, _rk.usage_snapshot(agent))\n",
)

# A Nemotron ESCALATE is re-answered by Claude in a second run of the same turn.
hook = '''_rk_run_agent_orig = GatewayRunner._run_agent


async def _rk_run_agent(self, *args, **kwargs):
    from gateway import rk_router
    sid = kwargs.get("session_id", args[4] if len(args) > 4 else None)
    result = await _rk_run_agent_orig(self, *args, **kwargs)
    runs = 1  # Nemotron -> Gemini -> Claude is at most three runs
    while runs < 3 and rk_router.needs_rerun(sid, result):
        result = await _rk_run_agent_orig(self, *args, **kwargs)
        runs += 1
    return rk_router.settle(result)


GatewayRunner._run_agent = _rk_run_agent


'''
guard = '\nif __name__ == "__main__":\n'
assert src.count(guard) == 1, "hermes-agent changed: re-check the __main__ guard"
src = src.replace(guard, "\n" + hook + guard[1:])
path.write_text(src)
print("patched router", path)

shutil.copy(pathlib.Path(__file__).with_name("rk_router.py"), path.with_name("rk_router.py"))
print("copied rk_router.py next to", path.name)
