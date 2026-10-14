import json
from types import SimpleNamespace

from src.handlers import ingest

CTX = SimpleNamespace(function_name="ingest", memory_limit_in_mb=1024, aws_request_id="req-1",
                      invoked_function_arn="arn:aws:lambda:ap-southeast-2:000000000000:function:ingest")


def sqs_event(*bodies):
    return {"Records": [{"messageId": f"m{i}", "body": json.dumps(b)} for i, b in enumerate(bodies)]}


S3_BODY = {"Records": [{"eventName": "ObjectCreated:Post",
                        "s3": {"bucket": {"name": "bkt"},
                               "object": {"key": "uploads/my+file%2C1.csv"}}}]}


def test_s3_test_event_is_ignored():
    assert ingest.s3_objects({"Event": "s3:TestEvent"}) == []


def test_keys_are_url_decoded():
    assert ingest.s3_objects(S3_BODY) == [("bkt", "uploads/my file,1.csv")]


def test_failures_are_reported_per_message(monkeypatch):
    def fake_ingest(conn, s3, bucket, key, settings):
        raise RuntimeError("db down")

    monkeypatch.setattr(ingest, "get_conn", lambda: object())
    monkeypatch.setattr(ingest, "_s3", lambda: object())
    monkeypatch.setattr(ingest, "ingest_object", fake_ingest)
    result = ingest.handler(sqs_event({"Event": "s3:TestEvent"}, S3_BODY), CTX)
    assert result == {"batchItemFailures": [{"itemIdentifier": "m1"}]}
