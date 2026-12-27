"""Build-time test for scripts/guest_send.py (run by the Dockerfile). No network."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import guest_send as g  # noqa: E402

calls = []
g.tap = lambda action, code: calls.append((action, code)) or f"{action}:{code}"

# Sourja's own words on 24 Dec: "Send", then "Tell Hermes to take over and reply"
assert g.words({"text": "Send"}) == "s:latest"
assert g.words({"text": "Tell Hermes to take over and reply"}) == "h:latest"
assert g.words({"text": "send it."}) == "s:latest" and g.words({"text": "resume"}) == "h:latest"
assert g.words({"text": "cancel"}) == "c:latest"
# A reply to the draft card acts on that draft, not the newest one
assert g.words({"replyTo": "Hi\nDraft #K7M2QX · Instagram", "text": "send"}) == "s:K7M2QX"
# Anything else is not about a draft: nothing is called and the AI answers
calls.clear()
for t in ["send me the occupancy for Jan", "what did hermes say to ani?", "hi", "Sending the PDF now"]:
    assert g.words({"text": t}) is None, t
assert g.words({"replyTo": "Ref #ABCDEF alert", "text": "send"}) is None, "a Ref alert reply goes to handoff_reply.py"
assert calls == []
# Other words on a draft card are never sent as the draft
out = g.words({"replyTo": "Draft #K7M2QX", "text": "change the dates to 18th"})
assert out.startswith("Not sent") and calls == [], out
print("test_guest_send ok")
