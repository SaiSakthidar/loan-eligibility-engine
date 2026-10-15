-- Locked 2026-10-15 after live research (robots.txt checked on the final URL). See plan.md §5.
INSERT INTO lenders (canonical_name, type, aliases) VALUES
  ('HDFC Bank',            'bank', ARRAY['hdfc bank', 'hdfc']),
  ('ICICI Bank',           'bank', ARRAY['icici bank', 'icici']),
  ('Axis Bank',            'bank', ARRAY['axis bank', 'axis']),
  ('IIFL Finance',         'nbfc', ARRAY['iifl finance', 'iifl']),
  ('Aditya Birla Capital', 'nbfc', ARRAY['aditya birla capital', 'aditya birla finance', 'abcl']),
  ('Poonawalla Fincorp',   'nbfc', ARRAY['poonawalla fincorp', 'poonawalla'])
ON CONFLICT (canonical_name) DO NOTHING;

INSERT INTO crawl_sources (lender_id, kind, url, authority)
SELECT l.lender_id, s.kind::source_kind, s.url, s.authority
  FROM (VALUES
    (NULL,                   'aggregator_rates',   'https://www.bankbazaar.com/personal-loan-interest-rate.html', 1),
    ('HDFC Bank',            'lender_eligibility', 'https://www.hdfc.bank.in/personal-loan/eligibility-criteria', 2),
    ('IIFL Finance',         'lender_eligibility', 'https://www.iifl.com/personal-loans/eligibility-criteria', 2),
    ('IIFL Finance',         'lender_rates',       'https://www.iifl.com/personal-loans/interest-rates-and-charges', 2),
    ('ICICI Bank',           'lender_eligibility', 'https://www.icici.bank.in/personal-banking/loans/personal-loan/eligibility', 2),
    ('Axis Bank',            'lender_eligibility', 'https://www.axis.bank.in/loans/personal-loan/eligibility-documentations', 2),
    ('Aditya Birla Capital', 'lender_eligibility', 'https://www.adityabirlacapital.com/loans/personal-finance/personal-loan/eligibility-criteria', 2),
    ('Aditya Birla Capital', 'lender_rates',       'https://www.adityabirlacapital.com/loans/personal-finance/personal-loan/interest-rates', 2),
    ('Poonawalla Fincorp',   'lender_eligibility', 'https://poonawallafincorp.com/personal-loan/eligibility-and-documents', 2),
    ('Poonawalla Fincorp',   'lender_rates',       'https://poonawallafincorp.com/personal-loan/interest-rates-and-charges', 2)
  ) AS s(lender, kind, url, authority)
  LEFT JOIN lenders l ON l.canonical_name = s.lender
ON CONFLICT (url) DO NOTHING;
