-- One-off data reset (2026-10-15). The first live Workflow A run read HTTP bodies from the wrong
-- n8n field, so every page parsed as empty and saved criteria-less products (which would match
-- every user). Nothing consumes these tables yet; wipe crawl *results* and re-crawl.
-- Lenders and crawl_sources (configuration) are kept. On a fresh environment this is a no-op.
TRUNCATE loan_product_versions, criteria, source_conflicts, lender_rates, crawl_pages, loan_products RESTART IDENTITY CASCADE;  -- CASCADE: later migrations add tables that reference loan_products
