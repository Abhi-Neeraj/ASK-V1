"""Read-only: show what the Render server logged about speaker naming (how long it took to separate the speakers, and whether
the voice model could run). Asks for ONE thing, hidden as you type: a Render API key. Prints nothing secret.

    python platform/deploy/render_voice_logs.py
"""

from __future__ import annotations

import getpass
import json
import re
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.render.com/v1"
SERVICE = "srv-dbu99e0n74is73d9dk1g"
WANTED = re.compile(r"separated speakers|speakers could not|speaker|onnx|diariz|voice model|memory|killed|oom|Traceback", re.IGNORECASE)


def call(token: str, path: str):
    request = urllib.request.Request(API + path, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read().decode() or "null")
    except urllib.error.HTTPError as error:
        raise SystemExit(f"Render answered {error.code} to {path}: {error.read().decode(errors='replace')[:300]}") from None


def scrub(text: str) -> str:
    text = re.sub(r"(postgres(ql)?(\+\w+)?://)[^\s]+", r"\1<hidden>", text)
    text = re.sub(r"(key|token|secret|password)=\S+", r"\1=<hidden>", text, flags=re.IGNORECASE)
    return text[:240]


def main() -> int:
    token = getpass.getpass("Render API key (hidden): ").strip()
    service = call(token, f"/services/{SERVICE}")
    query = urllib.parse.urlencode({"ownerId": service["ownerId"], "resource": SERVICE, "limit": 1000, "direction": "backward"})
    logs = call(token, f"/logs?{query}").get("logs", [])
    print(f"log lines read: {len(logs)}")
    shown = 0
    for line in logs:
        message = line.get("message", "")
        if WANTED.search(message):
            print(" ", line.get("timestamp", "")[:19], scrub(message))
            shown += 1
            if shown >= 30:
                break
    if not shown:
        print("  no speaker-naming lines yet (no recording has been processed since the deploy)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
