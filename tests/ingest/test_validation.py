from decimal import Decimal

import pytest

from src.ingest.validation import RowError, missing_columns, normalize_employment, validate_row

GOOD = {
    "user_id": "b35de23e-755f-4c6a-81d8-f7dd99ce53ef",
    "name": "Dhruv Iyengar",
    "email": "Dhruv.Iyengar@Example.com",
    "monthly_income": "131000",
    "credit_score": "725",
    "employment_status": "Self-Employed",
    "age": "37",
}


def test_valid_row_from_sample_csv_is_normalized():
    row = validate_row(GOOD)
    assert row.user_id == GOOD["user_id"]
    assert row.email == "dhruv.iyengar@example.com"
    assert row.monthly_income == Decimal("131000.00")
    assert (row.credit_score, row.employment_status, row.age) == (725, "self_employed", 37)


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("Salaried", "salaried"), ("SALARIED", "salaried"), ("Self-Employed", "self_employed"),
        ("self employed", "self_employed"), ("SELF_EMPLOYED", "self_employed"),
        ("SelfEmployed", "self_employed"), ("Business", "business"), ("business owner", "business"),
        ("Unemployed", "unemployed"), ("Student", "student"), ("Retired", None), ("", None),
    ],
)
def test_employment_aliases(raw, expected):
    assert normalize_employment(raw) == expected


@pytest.mark.parametrize("income, expected", [("1,25,000", "125000.00"), ("₹85,000", "85000.00"),
                                               (" 40000.5 ", "40000.50")])
def test_indian_number_formats_are_accepted(income, expected):  # Review Focus #1
    assert validate_row({**GOOD, "monthly_income": income}).monthly_income == Decimal(expected)


def test_header_case_whitespace_and_extra_columns_are_tolerated():  # Review Focus #2
    raw = {f"  {k.upper()} ": v for k, v in GOOD.items()} | {"city": "Pune", None: ["overflow"]}
    assert validate_row(raw).user_id == GOOD["user_id"]


@pytest.mark.parametrize(
    "field, value, reason",
    [
        ("user_id", "  ", "missing user_id"),
        ("user_id", "x" * 65, "user_id longer than 64 characters"),
        ("email", "not-an-email", "invalid email"),
        ("monthly_income", "abc", "monthly_income is not a number"),
        ("monthly_income", "0", "monthly_income out of range (0, 10,000,000]"),
        ("monthly_income", "10000001", "monthly_income out of range (0, 10,000,000]"),
        ("monthly_income", "NaN", "monthly_income out of range (0, 10,000,000]"),
        ("credit_score", "1000", "credit_score out of range [300, 900]"),
        ("credit_score", "7.5", "credit_score is not an integer"),
        ("age", "17", "age out of range [18, 100]"),
        ("age", "abc", "age is not an integer"),
        ("employment_status", "Retired", "unknown employment_status 'Retired'"),
    ],
)
def test_invalid_rows_raise_with_reason(field, value, reason):
    with pytest.raises(RowError) as exc:
        validate_row({**GOOD, field: value})
    assert str(exc.value) == reason


def test_blank_name_becomes_none_and_long_name_is_truncated():
    assert validate_row({**GOOD, "name": "  "}).name is None
    assert len(validate_row({**GOOD, "name": "n" * 300}).name) == 200


def test_missing_columns_reports_required_only():
    assert missing_columns(["user_id", "name", "email"]) == [
        "monthly_income", "credit_score", "employment_status", "age"]
    assert missing_columns([" User_ID", "EMAIL", "monthly_income", "credit_score",
                            "employment_status", "age"]) == []
    assert missing_columns(None) == [
        "user_id", "email", "monthly_income", "credit_score", "employment_status", "age"]


def test_nul_byte_in_any_value_is_rejected():  # Final review #1: NUL breaks COPY → DLQ
    with pytest.raises(RowError) as exc:
        validate_row({**GOOD, "name": "As\x00ha"})
    assert str(exc.value) == "value contains a NUL byte"
