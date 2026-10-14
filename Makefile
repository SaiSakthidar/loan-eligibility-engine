STAGE ?= dev
PROFILE ?= clickpe
REGION ?= ap-southeast-2
VENV ?= .venv
PY := $(VENV)/bin/python
TEST_ADMIN_URL ?= postgresql://test:test@localhost:55432/postgres

.PHONY: venv test test-unit test-db-up test-db-down lint synth

venv:
	python3.12 -m venv $(VENV) && $(VENV)/bin/pip install -q -r requirements-dev.txt

test-db-up:
	docker compose -f docker-compose.test.yml up -d --wait

test-db-down:
	docker compose -f docker-compose.test.yml down -v

test: test-db-up
	TEST_ADMIN_URL=$(TEST_ADMIN_URL) $(PY) -m pytest

test-unit:
	$(PY) -m pytest -m "not db"

lint:
	$(VENV)/bin/ruff check src scripts tests

synth:
	$(PY) scripts/synth.py --rows 100000 --out synthetic/users_100k.csv
