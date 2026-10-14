from decimal import Decimal

import pytest

from src.common import batches
from src.ingest.loader import load_users, record_errors
from src.ingest.validation import UserRow


def user(uid, email="a@example.com", income="50000", score=720, emp="salaried", age=30, name="A"):
    return UserRow(uid, name, email, Decimal(income), score, emp, age)


def make_batch(conn, sha="b" * 64):
    return batches.create_or_get(conn, filename="u.csv", size_bytes=1, file_sha256=sha)[0].batch_id


def test_load_upserts_rows_and_tags_batch(conn):
    bid = make_batch(conn)
    with conn.transaction():
        n = load_users(conn, bid, [(2, user("u1")), (3, user("u2", email="b@example.com"))])
    assert n == 2
    assert conn.execute("SELECT count(*) FROM users WHERE last_batch_id=%s", (bid,)).fetchone() == (2,)


def test_duplicate_user_id_in_file_keeps_last_row(conn):
    bid = make_batch(conn)
    with conn.transaction():
        load_users(conn, bid, [(2, user("u1", income="10000")), (3, user("u1", income="99000"))])
    assert conn.execute("SELECT monthly_income FROM users WHERE user_id='u1'").fetchone() == (Decimal("99000.00"),)


def test_reload_in_new_batch_updates_existing_user(conn):
    b1, b2 = make_batch(conn, "c" * 64), make_batch(conn, "d" * 64)
    with conn.transaction():
        load_users(conn, b1, [(2, user("u1", score=650))])
    with conn.transaction():
        load_users(conn, b2, [(2, user("u1", score=800))])
    assert conn.execute("SELECT credit_score, last_batch_id FROM users").fetchone() == (800, b2)


def test_identity_cluster_size_counts_shared_emails(conn):
    bid = make_batch(conn)
    with conn.transaction():
        load_users(conn, bid, [(2, user("u1", email="x@example.com")), (3, user("u2", email="x@example.com")),
                               (4, user("u3", email="y@example.com"))])
    sizes = dict(conn.execute("SELECT user_id, identity_cluster_size FROM users").fetchall())
    assert sizes == {"u1": 2, "u2": 2, "u3": 1}


def test_record_errors_stores_raw_and_reason(conn):
    bid = make_batch(conn)
    record_errors(conn, bid, [(5, {"user_id": "u9", "age": "abc"}, "age is not an integer")])
    assert conn.execute("SELECT row_num, raw->>'age', reason FROM ingest_errors").fetchone() == (
        5, "abc", "age is not an integer")


def test_load_outside_transaction_is_rejected(conn):
    with pytest.raises(RuntimeError, match="inside conn.transaction"):
        load_users(conn, make_batch(conn), [])


def test_cluster_size_shrinks_when_a_user_changes_email(conn):  # Final review #3
    b1, b2 = make_batch(conn, "e" * 64), make_batch(conn, "f" * 64)
    with conn.transaction():
        load_users(conn, b1, [(2, user("c1", email="same@x.com")), (3, user("c2", email="same@x.com"))])
    with conn.transaction():
        load_users(conn, b2, [(2, user("c2", email="other@x.com"))])
    sizes = dict(conn.execute("SELECT user_id, identity_cluster_size FROM users").fetchall())
    assert sizes == {"c1": 1, "c2": 1}
