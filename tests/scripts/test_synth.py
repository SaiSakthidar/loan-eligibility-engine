import csv

from scripts.synth import HEADER, generate_rows, main
from src.ingest.validation import REQUIRED_COLUMNS, RowError, validate_row


def test_header_covers_required_columns():
    assert set(REQUIRED_COLUMNS) <= set(HEADER) and "name" in HEADER


def test_clean_rows_all_validate_and_cover_wider_ranges():
    rows = list(generate_rows(5000, seed=1, messy_rate=0))
    parsed = [validate_row(r) for r in rows]
    assert min(p.credit_score for p in parsed) < 650 and max(p.credit_score for p in parsed) > 800
    assert {"unemployed", "student"} <= {p.employment_status for p in parsed}


def test_generation_is_deterministic():
    assert list(generate_rows(50, seed=3)) == list(generate_rows(50, seed=3))


def test_messy_rows_include_rejects():
    rejected = 0
    for row in generate_rows(2000, seed=2, messy_rate=0.05):
        try:
            validate_row(row)
        except RowError:
            rejected += 1
    assert 30 <= rejected <= 150


def test_cli_writes_csv(tmp_path):
    out = tmp_path / "u.csv"
    main(["--rows", "10", "--out", str(out)])
    with out.open(newline="") as f:
        assert len(list(csv.DictReader(f))) == 10
