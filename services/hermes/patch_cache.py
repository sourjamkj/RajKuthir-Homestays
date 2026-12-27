"""Build-time patch: the shared system prompt gets its own cache mark (rk_cache.split_system), and every
model call (Claude, NVIDIA, Gemini) logs RK_LLM with tokens, cache reads/writes, seconds and cost at WARNING,
so Railway shows them (Hermes logs its usage at INFO only, to a file on the volume). Fails the build if the code moved."""
import importlib.util
import pathlib
import shutil


def patch(module, old, new):
    path = pathlib.Path(importlib.util.find_spec(module).origin)
    src = path.read_text()
    assert src.count(old) == 1, "hermes-agent changed: re-check " + module + ": " + old.strip()[:60]
    path.write_text(src.replace(old, new))
    print("patched", path)
    return path


pc = patch(
    "agent.prompt_caching",
    '    if messages[0].get("role") == "system":\n'
    "        _apply_cache_marker(messages[0], marker, native_anthropic=native_anthropic)\n"
    "        breakpoints_used += 1\n",
    '    if messages[0].get("role") == "system":\n'
    "        from agent import rk_cache as _rk_cache\n"
    '        _rk_shared = _rk_cache.split_system(messages[0].get("content"), marker) if native_anthropic else None\n'
    "        if _rk_shared:\n"
    '            messages[0]["content"] = _rk_shared\n'
    "        else:\n"
    "            _apply_cache_marker(messages[0], marker, native_anthropic=native_anthropic)\n"
    "        breakpoints_used += 1\n",
)
shutil.copy(pathlib.Path(__file__).with_name("rk_cache.py"), pc.with_name("rk_cache.py"))

# The first Claude call after a mid-turn switch has no cache mark, so it went out as one block and the next call as two.
# Claude ties its thinking to the exact system prompt and refused the second call (HTTP 400 "bound to a different
# conversation"), so every Claude call now sends the same two blocks.
patch(
    "agent.anthropic_adapter",
    "            else:\n"
    "                system = content\n"
    "            continue\n",
    "            else:\n"
    "                from agent import rk_cache as _rk_cache\n"
    "                system = content if _is_third_party_anthropic_endpoint(base_url) else (_rk_cache.split_system(content) or content)\n"
    "            continue\n",
)

# The guest's own context in the system prompt changes between messages, so Claude also refused the thinking kept from
# its previous reply; that cost a failed call and a retry (27 Dec). Thinking is now kept only inside one turn.
patch(
    "agent.anthropic_adapter",
    "            last_assistant_idx = i\n"
    "            break\n"
    "\n"
    "    for idx, m in enumerate(result):\n",
    "            last_assistant_idx = i\n"
    "            break\n"
    "    from agent import rk_cache as _rk_cache\n"
    "    if _rk_cache.starts_turn(result):\n"
    "        last_assistant_idx = None\n"
    "\n"
    "    for idx, m in enumerate(result):\n",
)

# Hermes's own recovery from that 400 left the thinking in when it came with a tool call, so the retry failed the same way.
patch(
    "agent.conversation_loop",
    '                            _m.pop("reasoning_details", None)\n'
    "                            _api_stripped += 1\n",
    '                            _m.pop("reasoning_details", None)\n'
    '                            _m.pop("anthropic_content_blocks", None)\n'
    "                            _api_stripped += 1\n",
)

patch(
    "agent.conversation_loop",
    "                        api_duration, _cache_pct,\n"
    "                    )\n",
    "                        api_duration, _cache_pct,\n"
    "                    )\n"
    "                    from agent import rk_cache as _rk_cache\n"
    '                    logger.warning("RK_LLM %s", _rk_cache.record(agent.model, agent.provider, agent.platform, canonical_usage,\n'
    '                                   api_duration, agent.session_id, agent.session_api_calls, log=logger.warning))\n',
)
