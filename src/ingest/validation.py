"""Validate and normalize one CSV row into a UserRow.

The rules mirror the users-table CHECK constraints, so a row that passes here
cannot be rejected by the database.
"""
from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

REQUIRED_COLUMNS = ("user_id", "email", "monthly_income", "credit_score", "employment_status", "age")
MAX_INCOME = Decimal(10000000)
MAX_USER_ID = 64
MAX_NAME = 200
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_EMPLOYMENT_ALIASES = {
    "salaried": "salaried",
    "salaried employee": "salaried",
    "self employed": "self_employed",
    "selfemployed": "self_employed",
    "self employed professional": "self_employed",
    "business": "business",
    "business owner": "business",
    "unemployed": "unemployed",
    "student": "student",
}


class RowError(ValueError):
    """A row that cannot be ingested; str(error) is the stored reason."""


@dataclass(frozen=True, slots=True)
class UserRow:
    user_id: str
    name: str | None
    email: str
    monthly_income: Decimal
    credit_score: int
    employment_status: str
    age: int


def missing_columns(fieldnames: Sequence[str] | None) -> list[str]:
    present = {f.strip().lower() for f in (fieldnames or []) if f}
    return [c for c in REQUIRED_COLUMNS if c not in present]


def normalize_employment(raw: str) -> str | None:
    key = re.sub(r"[\s_\-]+", " ", raw.strip().lower())
    return _EMPLOYMENT_ALIASES.get(key) or _EMPLOYMENT_ALIASES.get(key.replace(" ", ""))


def validate_row(raw: Mapping[str | None, str | None]) -> UserRow:
    row = {k.strip().lower(): (v or "").strip() for k, v in raw.items() if isinstance(k, str)}
    if any("\x00" in v for v in row.values()):
        raise RowError("value contains a NUL byte")  # Postgres text/JSONB cannot store NUL

    user_id = row.get("user_id", "")
    if not user_id:
        raise RowError("missing user_id")
    if len(user_id) > MAX_USER_ID:
        raise RowError(f"user_id longer than {MAX_USER_ID} characters")

    email = row.get("email", "").lower()
    if not _EMAIL_RE.match(email):
        raise RowError("invalid email")

    income = _parse_income(row.get("monthly_income", ""))
    credit = _parse_int(row.get("credit_score", ""), "credit_score", 300, 900)
    age = _parse_int(row.get("age", ""), "age", 18, 100)

    raw_employment = row.get("employment_status", "")
    employment = normalize_employment(raw_employment)
    if employment is None:
        raise RowError(f"unknown employment_status '{raw_employment}'")

    name = row.get("name") or None
    return UserRow(user_id, name[:MAX_NAME] if name else None, email, income, credit, employment, age)


def _parse_income(value: str) -> Decimal:
    cleaned = value.replace(",", "").replace("₹", "").strip()
    try:
        income = Decimal(cleaned)
    except InvalidOperation:
        raise RowError("monthly_income is not a number") from None
    if not income.is_finite() or income <= 0 or income > MAX_INCOME:
        raise RowError("monthly_income out of range (0, 10,000,000]")
    return income.quantize(Decimal("0.01"))


def _parse_int(value: str, field: str, lo: int, hi: int) -> int:
    try:
        n = int(value)
    except ValueError:
        raise RowError(f"{field} is not an integer") from None
    if not lo <= n <= hi:
        raise RowError(f"{field} out of range [{lo}, {hi}]")
    return n
