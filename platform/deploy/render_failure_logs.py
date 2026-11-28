"""Read-only: what Render recorded around the moment a recording part failed ("audio file is missing from storage"):
the server's recent events (restarts, memory kills) and every log line in a short window. Asks for ONE thing, hidden as you
type: a Render API key. Prints nothing secret.

    python platform/deploy/render_failure_logs.py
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
FROM, TO = "2026-11-27T04:49:40", "2026-11-27T04:53:40"  # UTC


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
    return text[:220]


def main() -> int:
    token = getpass.getpass("Render API key (hidden, paste ONCE then press Enter): ").strip()
    service = call(token, f"/services/{SERVICE}")
    print("service:", service.get("name"), "| plan:", service.get("serviceDetails", {}).get("plan"))
    print("\nrecent events:")
    for item in call(token, f"/services/{SERVICE}/events?limit=12"):
        event = item.get("event", item)
        print(" ", event.get("timestamp"), event.get("type"), scrub(json.dumps(event.get("details", {}))[:200]))
    query = urllib.parse.urlencode({"ownerId": service["ownerId"], "resource": SERVICE, "limit": 1000, "direction": "backward"})
    logs = call(token, f"/logs?{query}").get("logs", [])
    window = [x for x in logs if FROM <= x.get("timestamp", "")[:19] <= TO]
    window.sort(key=lambda x: x.get("timestamp", ""))
    print(f"\nlog lines between {FROM} and {TO} UTC: {len(window)}")
    for line in window[:70]:
        print(" ", line.get("timestamp", "")[11:19], scrub(line.get("message", "")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
