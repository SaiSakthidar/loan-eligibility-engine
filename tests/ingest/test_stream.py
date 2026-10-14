import hashlib
import io

from src.ingest.stream import HashingReader, open_csv


class TrickleBody:
    """Mimics a network body that returns at most 7 bytes per read."""

    def __init__(self, data: bytes):
        self._buf = io.BytesIO(data)

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(min(n, 7) if n and n > 0 else 7)


def test_digest_covers_every_byte_and_rows_parse():
    data = "user_id,name\r\nu1,Asha\r\nu2,Ravi\r\n".encode()
    reader = HashingReader(TrickleBody(data))
    rows = list(open_csv(reader))
    assert [r["user_id"] for r in rows] == ["u1", "u2"]
    assert reader.hexdigest() == hashlib.sha256(data).hexdigest()


def test_utf8_bom_is_stripped_from_header():
    data = "﻿user_id,name\nu1,Asha\n".encode()
    assert open_csv(HashingReader(io.BytesIO(data))).fieldnames == ["user_id", "name"]


def test_quoted_fields_with_commas_and_newlines():  # Review Focus #3
    data = b'user_id,name\nu1,"Iyer, Shaurya"\nu2,"line one\nline two"\n'
    rows = list(open_csv(HashingReader(io.BytesIO(data))))
    assert rows[0]["name"] == "Iyer, Shaurya"
    assert rows[1]["name"] == "line one\nline two"
