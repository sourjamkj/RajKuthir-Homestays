"""Build-time patch: the shared system prompt gets its own cache mark (rk_cache.split_system), and every
Claude call logs RK_CACHE {in, cache_read, cache_write, out} at WARNING so Railway shows the hit rate
(Hermes logs its usage at INFO only, to a file on the volume). Fails the build if the code moved."""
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
    '                    if (agent.provider or "") == "anthropic":\n'
    "                        from agent import rk_cache as _rk_cache\n"
    '                        logger.warning("RK_CACHE %s", _rk_cache.usage_line(agent.model, canonical_usage))\n',
)
