import base64
import json

import boto3
import pytest

from src.common.http import BadRequest, parse_json_body
from src.handlers.presign import create_upload

SHA = "ab" * 32


@pytest.fixture
def s3():
    # Presigned POSTs are signed locally; no network call happens.
    return boto3.client("s3", region_name="ap-southeast-2", aws_access_key_id="AKIDEXAMPLE",
                        aws_secret_access_key="secret")


def body(**over):
    return {"filename": "users.csv", "size": 993191, "sha256": SHA} | over


def test_new_upload_returns_presigned_post_with_size_limit(conn, s3):
    status, resp = create_upload(conn, s3, "uploads-bkt", body())
    assert status == 201 and resp["duplicate"] is False
    fields = resp["upload"]["fields"]
    assert fields["key"] == f"uploads/{resp['batch_id']}.csv"
    assert fields["Content-Type"] == "text/csv"
    policy = json.loads(base64.b64decode(fields["policy"]))
    assert ["content-length-range", 1, 100 * 1024 * 1024] in policy["conditions"]


def test_same_file_is_reported_as_duplicate(conn, s3):
    _, first = create_upload(conn, s3, "uploads-bkt", body())
    status, again = create_upload(conn, s3, "uploads-bkt", body())
    assert status == 200 and again == {"batch_id": first["batch_id"], "duplicate": True, "status": "pending"}


@pytest.mark.parametrize("over, message", [
    ({"filename": "users.xlsx"}, "filename must end with .csv"),
    ({"size": 0}, "size must be between 1 and 104857600 bytes"),
    ({"size": 104857601}, "size must be between 1 and 104857600 bytes"),
    ({"sha256": "XYZ"}, "sha256 must be 64 lowercase hex characters"),
])
def test_invalid_requests_are_rejected(conn, s3, over, message):
    assert create_upload(conn, s3, "uploads-bkt", body(**over)) == (400, {"error": message})


def test_parse_json_body_handles_base64_and_rejects_garbage():
    raw = base64.b64encode(b'{"a": 1}').decode()
    assert parse_json_body({"body": raw, "isBase64Encoded": True}) == {"a": 1}
    with pytest.raises(BadRequest):
        parse_json_body({"body": "not json"})
