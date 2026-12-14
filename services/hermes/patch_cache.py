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
