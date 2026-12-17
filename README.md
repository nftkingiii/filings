# Filings

A Telegraph miner that answers company questions from SEC EDGAR and GLEIF, and refuses when it cannot pin the question to one entity. No API keys. Node 24, TypeScript, no framework.

| Intent | Endpoint | Source |
|---|---|---|
| `FINANCIAL_DATA_GENERAL` | `GET /financials?asset=` | EDGAR XBRL companyfacts + `company_tickers.json`, Yahoo Finance chart quote; major crypto: CoinGecko cross-checked with Coinpaprika |
| `REGULATORY_FILING_MONITOR_GENERAL` | `GET /filings?entity=&period=[&form=]` | EDGAR submissions API |
| `CORPORATE_REGISTRY_LOOKUP_GENERAL` | `GET /registry?company=&jurisdiction=` | GLEIF LEI records and parent relationships |

`GET /health`, and the registration YAML at `GET /filings.yaml` (`filings.yaml`, `signal_mapping` label `answer`, confidence `confidence`, reason `reason`). Every 200 reply carries `answer`, `confidence` and `reason`. Refusals are `{ "error": code, ... }` with 4xx/5xx.

## Reply fields (match the live intent schemas, flat scalars)

- **financials**: `asset`, `market_cap_usd` (scored), `volume_24h_usd`, `metrics` (revenue, net income, diluted EPS, fiscal year/period, form, accession, shares, price, as text), `as_of`. Also flat: `revenue_usd`, `net_income_usd`, `eps_diluted`, `shares_outstanding`, `shares_as_of`, `fiscal_year`, `fiscal_period`, `period_end`, `form`, `filed`, `accession_number`, `filing_url`, `cik`, `ticker`.
- **filings**: `entity`, `filing_count` (scored), `filings` and `urls` (lists, newest first, same order). Also `filed`, `latest_filing_date`, `latest_report_period`, `latest_accession`, `latest_url`, `previous_*` (last matching filing before the window), `amendments_count`.
- **registry**: `legal_name`, `registration_id` (the LEI), `active` (scored boolean), `jurisdiction`, `registered_address`, `incorporated`. Also `entity_status`, `lei_status`, `dissolution_*`, `successor_*`, `direct_parent_*`, `ultimate_parent_*`, `national_registration_id`.

## Behaviour and limits

- **Tickers and names**: tickers resolve through `company_tickers.json`; names must match a registrant exactly or by prefix. Several matches are refused with the candidates (`409 ambiguous_company`); a ticker that is not listed is `404 unknown_ticker`.
- **Fundamentals**: latest full fiscal year (340-380 day period) from an annual filing (10-K, 20-F, 40-F), taking the filing that first reported it. Market cap = shares outstanding x latest quote. Shares are the cover-page figure or the balance-sheet figure, whichever is newer, and must be dated within 400 days; otherwise `422 no_current_shares_outstanding` (Berkshire is refused this way: its tagged series stops in 2011). Multi-class issuers are only answered when every class is priced within 5%. The quote is a free public feed, so market cap is only as fresh as it.
- **Filing monitor**: counts by filing date, exact form match (`10-K` does not count `10-K/A`; amendments are reported separately). The form can be in `entity` ("Tesla 8-K") or `form`. Periods: `last 12 months`, `2025`, `Q3 2025`, `2025-06`, `2025-01-01 to 2025-06-30`, `since 2024-01-01`, `latest`; anything else is `400 unknown_period`. A form not filed gives `filing_count: 0`, not an error. At most 100 filings are listed.
- **Registry**: matches the exact legal name (ignoring legal-form words), a registration number or a LEI; a name that matches several entities is `409 ambiguous_company` with candidates, names that only resemble the query are `404 no_exact_match` with the closest ones listed, and a jurisdiction that differs from the record is `409 jurisdiction_mismatch`. `active` is the entity status; whether the LEI renewal is current (`ISSUED`, `LAPSED`, `RETIRED`) is reported separately in `lei_status`, so an active company with a lapsed LEI is `active: true, lei_status: LAPSED`. No parent is reported when GLEIF has none.
- **Rate**: EDGAR allows 10 requests/second and requires a declared User-Agent (`Filings-miner/0.1 (public EDGAR data reader)`, no contact details). Directories and documents are cached for 12 hours / 30 minutes. The miner rate-limits clients to 240 requests a minute (`FILINGS_LIMIT_PER_MINUTE`).

## Run

```powershell
npm install
npm test            # 27 tests, offline, replay recorded live responses
npm run typecheck
$env:PORT=8093; npm start
npm run live        # hits the real APIs; add -- --record to refresh test/fixtures/recorded.json
```

## Live results (2026-12-17, real EDGAR / GLEIF / Yahoo / CoinGecko, from this machine)

| Request | Result |
|---|---|
| financials `AAPL` | 200, market cap $4.78T, FY2026 revenue $478.83B, net income $132.18B, EPS $8.98, accession 0000320193-26-000026 |
| financials `Microsoft` | 200 via name, MSFT, FY2026 10-K |
| financials `Alphabet Inc.` | 200, shares from balance sheet (no cover-page tag), $3.44T |
| financials `Berkshire Hathaway` | 422 `no_current_shares_outstanding` (refused, stale series) |
| financials `Goldman Sachs` | 409 ambiguous: Group, BDC, Physical Gold ETF |
| financials `ZZZQX` / unknown name | 404 `unknown_ticker` / `unknown_company` |
| financials `Bitcoin` | 200, $921.88B market cap, second source cross-check |
| filings Apple 10-K, last 12 months | 1 filing, 2026-11-03, accession 0000320193-26-000026 |
| filings `Tesla 8-K`, last 90 days | 5 filings |
| filings Apple 20-F, last 12 months | 0 (never filed) |
| filings Apple 10-K, 2019 | 1 filing, 2019-10-31 |
| registry `Apple Inc.` US / California / by LEI | 200, LEI HWUPKR0MPOU8FGXBT394, active, US-CA, no parent |
| registry `APPLE QUEST, INC.` US-MI | 200, `active: true`, `lei_status: LAPSED` |
| registry `TESCO TREASURY SERVICES PLC` | 200, `active: false`, `lei_status: RETIRED` |
| registry unknown company / wrong jurisdiction | 404 `company_not_found` / 409 `jurisdiction_mismatch` |

Not verified live: a GLEIF entity with a parent (none of the tried entities had one) and a genuinely duplicated GLEIF legal name (none found); the duplicate case is covered by a unit test with a synthetic GLEIF response, and EDGAR-side ambiguity (Goldman Sachs) is covered with a recorded live response.
