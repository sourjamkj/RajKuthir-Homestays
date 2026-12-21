"""Build-time test for scripts/stay_change.py (run by the Dockerfile). No network."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import stay_change  # noqa: E402

sent = []
stay_change.post = lambda body: sent.append(body) or "ok"

assert stay_change.tap("x", "abc") == "Invalid button." and sent == []
assert stay_change.tap("a", "bad id!") == "Invalid button." and sent == []
uid = "0c33eb7c-c09f-4444-bfb6-d4deca24f0f1"
assert stay_change.tap("a", uid) == "ok" and sent[-1] == {"id": uid, "action": "approve"}
assert stay_change.tap("r", uid) == "ok" and sent[-1] == {"id": uid, "action": "reject"}
n = len(sent)
ask = stay_change.tap("f", uid)
assert "@@rk-buttons" in ask and f"sc:g:{uid}" in ask and f"sc:n:{uid}" in ask and len(sent) == n
assert "Nothing was refunded" in stay_change.tap("n", uid) and len(sent) == n
assert stay_change.tap("g", uid) == "ok" and sent[-1] == {"id": uid, "action": "refund"}
print("test_stay_change ok")
