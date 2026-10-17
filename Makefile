STAGE ?= dev
PROFILE ?= clickpe
REGION ?= ap-southeast-2
VENV ?= .venv
PY := $(VENV)/bin/python
TEST_ADMIN_URL ?= postgresql://test:test@localhost:55432/postgres

.PHONY: venv test test-unit test-db-up test-db-down lint synth secrets package validate deploy migrate n8n-push ui-deploy n8n-tunnel workflows demo-csv

venv:
	python3.12 -m venv $(VENV) && $(VENV)/bin/pip install -q -r requirements-dev.txt

test-db-up:
	docker compose -f docker-compose.test.yml up -d --wait

test-db-down:
	docker compose -f docker-compose.test.yml down -v

test: test-db-up
	TEST_ADMIN_URL=$(TEST_ADMIN_URL) $(PY) -m pytest
	node --test tests/ui tests/n8n

test-unit:
	$(PY) -m pytest -m "not db"

lint:
	$(VENV)/bin/ruff check src scripts tests

synth:
	$(PY) scripts/synth.py --rows 100000 --out synthetic/users_100k.csv

SLS := npx serverless
STACK := clickpe-loan-engine-$(STAGE)
AWS := aws --profile $(PROFILE) --region $(REGION)
output = $(shell $(AWS) cloudformation describe-stacks --stack-name $(STACK) \
           --query "Stacks[0].Outputs[?OutputKey=='$(1)'].OutputValue" --output text)

secrets:
	STAGE=$(STAGE) PROFILE=$(PROFILE) REGION=$(REGION) scripts/bootstrap_secrets.sh

package:
	$(SLS) package --stage $(STAGE)

validate: package
	$(VENV)/bin/cfn-lint .serverless/cloudformation-template-update-stack.json

deploy:
	$(SLS) deploy --stage $(STAGE)

migrate:
	$(SLS) invoke --stage $(STAGE) -f migrate

n8n-push:
	$(AWS) s3 cp n8n/docker-compose.yml s3://$(call output,ArtifactsBucketName)/n8n/docker-compose.yml

ui-deploy:
	cd web && npm install --no-audit --no-fund && npm run build
	printf 'window.API_BASE = "%s";\n' "$(call output,HttpApiUrl)" > web/dist/config.js
	$(AWS) s3 sync web/dist/ s3://$(call output,UiBucketName)/ --delete
	$(AWS) cloudfront create-invalidation --distribution-id $(call output,UiDistributionId) --paths "/*" >/dev/null

n8n-tunnel:
	$(AWS) ssm start-session --target $(call output,N8nInstanceId) \
	  --document-name AWS-StartPortForwardingSession \
	  --parameters '{"portNumber":["5678"],"localPortNumber":["5678"]}'

workflows:
	node scripts/build_workflows.mjs

# A fresh CSV (new hash, so the UI uploads it instead of reporting a duplicate): make demo-csv SEED=3 ROWS=8000
demo-csv:
	$(PY) scripts/synth.py --rows $(or $(ROWS),5000) --seed $(or $(SEED),2) --out synthetic/demo_$(or $(SEED),2).csv
