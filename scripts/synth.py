"""Generate a synthetic users CSV for scale tests.

    python scripts/synth.py --rows 100000 --out synthetic/users_100k.csv

Wider ranges than the sample (CIBIL 550-850, unemployed/student users) so the
eligibility filters visibly bite; `--messy-rate` injects rows that must be rejected.
"""
import argparse
import csv
import random
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path

HEADER = ["user_id", "name", "email", "monthly_income", "credit_score", "employment_status", "age"]
_FIRST = ["Aarav", "Ananya", "Dhruv", "Diya", "Ishaan", "Kavya", "Rohan", "Saanvi", "Tara", "Vihaan"]
_LAST = ["Iyer", "Khan", "Pandey", "Sharma", "Reddy", "Nair", "Gupta", "Das", "Mehta", "Rao"]
_EMPLOYMENT = [("Salaried", 35), ("Self-Employed", 30), ("Business", 28), ("Unemployed", 4), ("Student", 3)]
_MESS = ["blank_email", "credit_out_of_range", "age_not_number", "unknown_employment", "negative_income"]


def _clean_row(rng: random.Random) -> dict[str, str]:
    first, last = rng.choice(_FIRST), rng.choice(_LAST)
    employment = rng.choices([e for e, _ in _EMPLOYMENT], weights=[w for _, w in _EMPLOYMENT])[0]
    income = int(min(500_000, max(8_000, rng.lognormvariate(11.1, 0.55))) // 1000 * 1000)
    credit = int(min(850, max(550, rng.gauss(720, 60))) // 5 * 5)
    income_text = f"{income:,}" if rng.random() < 0.1 else str(income)  # some comma-grouped values
    return {
        "user_id": str(uuid.UUID(int=rng.getrandbits(128), version=4)),
        "name": f"{first} {last}",
        "email": f"{first}.{last}{rng.randint(1, 999)}@example.com".lower(),
        "monthly_income": income_text,
        "credit_score": str(credit),
        "employment_status": employment,
        "age": str(rng.randint(21, 65)),
    }


def _make_messy(row: dict[str, str], kind: str) -> dict[str, str]:
    return row | {
        "blank_email": {"email": ""},
        "credit_out_of_range": {"credit_score": "1000"},
        "age_not_number": {"age": "abc"},
        "unknown_employment": {"employment_status": "Retired"},
        "negative_income": {"monthly_income": "-5000"},
    }[kind]


def generate_rows(n: int, seed: int = 7, messy_rate: float = 0.01) -> Iterator[dict[str, str]]:
    rng = random.Random(seed)
    for _ in range(n):
        row = _clean_row(rng)
        if rng.random() < messy_rate:
            row = _make_messy(row, rng.choice(_MESS))
        yield row


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rows", type=int, required=True)
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--messy-rate", type=float, default=0.01)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=HEADER)
        writer.writeheader()
        writer.writerows(generate_rows(args.rows, args.seed, args.messy_rate))


if __name__ == "__main__":
    main(sys.argv[1:])
