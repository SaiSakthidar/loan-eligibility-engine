"""Runtime configuration that must live in the database (n8n 2.x blocks env access in Code nodes)."""
import psycopg


def sync_webhook_secret(conn: psycopg.Connection, secret: str) -> None:
    conn.execute(
        "INSERT INTO app_config (key, value) VALUES ('webhook_secret', %s) "
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", (secret,))
