import os

import pytest

ADMIN_URL = os.environ.get("TEST_ADMIN_URL", "postgresql://test:test@localhost:55432/postgres")


@pytest.fixture(scope="session")
def admin_url() -> str:
    return ADMIN_URL
