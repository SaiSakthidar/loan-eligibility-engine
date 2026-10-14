"""POST a JSON payload signed with HMAC-SHA256 over "<timestamp>.<body>".

The n8n Workflow B verifier recomputes the same signature and rejects
timestamps older than 5 minutes (replay protection).
"""
import hashlib
import hmac
import json
import time
import urllib.error
import urllib.request
from collections.abc import Callable

SIGNATURE_HEADER = "X-Signature"
TIMESTAMP_HEADER = "X-Timestamp"


def sign(secret: str, timestamp: str, body: bytes) -> str:
    return hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()


def post_signed(url: str, secret: str, payload: dict, *, timeout: float = 5.0, attempts: int = 3,
                backoff: float = 1.0, sleep: Callable[[float], None] = time.sleep,
                now: Callable[[], float] = time.time) -> bool:
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
    for attempt in range(1, attempts + 1):
        timestamp = str(int(now()))
        request = urllib.request.Request(
            url, data=body, method="POST",
            headers={"Content-Type": "application/json", TIMESTAMP_HEADER: timestamp,
                     SIGNATURE_HEADER: sign(secret, timestamp, body)},
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                if 200 <= response.status < 300:
                    return True
        except urllib.error.HTTPError as exc:
            if 400 <= exc.code < 500:
                return False  # bad signature / unknown path: retrying cannot help
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        if attempt < attempts:
            sleep(backoff * 2 ** (attempt - 1))
    return False
