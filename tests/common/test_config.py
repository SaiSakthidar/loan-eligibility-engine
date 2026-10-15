from src.common.config import sync_webhook_secret


def test_sync_inserts_then_updates_in_place(conn):
    sync_webhook_secret(conn, "one")
    sync_webhook_secret(conn, "two")
    assert conn.execute("SELECT value FROM app_config WHERE key = 'webhook_secret'").fetchall() == [("two",)]
