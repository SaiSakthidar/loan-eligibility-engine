import hashlib
import hmac
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from src.common.webhook import post_signed, sign

SECRET = "s3cret"


@pytest.fixture
def server():
    """Local HTTP server; `responses` is a list of status codes to return in order."""
    state = {"responses": [200], "received": []}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            state["received"].append((dict(self.headers), body))
            code = state["responses"].pop(0) if len(state["responses"]) > 1 else state["responses"][0]
            self.send_response(code)
            self.end_headers()

        def log_message(self, *args):
            pass

    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    state["url"] = f"http://127.0.0.1:{httpd.server_port}/webhook/match"
    yield state
    httpd.shutdown()


def test_sign_matches_documented_format():
    expected = hmac.new(b"k", b"1700000000.{}", hashlib.sha256).hexdigest()
    assert sign("k", "1700000000", b"{}") == expected


def test_success_sends_verifiable_signature(server):
    assert post_signed(server["url"], SECRET, {"batch_id": "b1"}, now=lambda: 1700000000)
    headers, body = server["received"][0]
    assert json.loads(body) == {"batch_id": "b1"}
    assert headers["X-Timestamp"] == "1700000000"
    assert headers["X-Signature"] == sign(SECRET, "1700000000", body)


def test_server_error_is_retried_then_succeeds(server):
    server["responses"] = [500, 200]
    sleeps = []
    assert post_signed(server["url"], SECRET, {"batch_id": "b1"}, sleep=sleeps.append)
    assert len(server["received"]) == 2 and sleeps == [1.0]


def test_client_error_is_not_retried(server):
    server["responses"] = [401]
    assert post_signed(server["url"], SECRET, {"batch_id": "b1"}, sleep=lambda s: None) is False
    assert len(server["received"]) == 1


def test_unreachable_host_gives_up_after_attempts():
    sleeps = []
    assert post_signed("http://127.0.0.1:9/none", SECRET, {}, timeout=0.5, sleep=sleeps.append) is False
    assert sleeps == [1.0, 2.0]
