# Filings

A Telegraph miner that answers company questions from SEC EDGAR and GLEIF, and refuses when it cannot pin the question to one entity. No API keys. Node 24, TypeScript, no framework.

| Intent | Endpoint | Source |
|---|---|---|
| `FINANCIAL_DATA_GENERAL` | `GET /financials?asset=` | EDGAR XBRL companyfacts + `company_tickers.json`, Yahoo Finance chart quote; tokens: CoinGecko search/markets cross-checked with Coinpaprika; countries: World Bank `CM.MKT.LCAP.CD` |
| `REGULATORY_FILING_MONITOR_GENERAL` | `GET /filings?entity=&period=[&form=]` | EDGAR submissions API |
| `CORPORATE_REGISTRY_LOOKUP_GENERAL` | `GET /registry?company=&jurisdiction=` | GLEIF LEI records and parent relationships |
| `VENDOR_VERIFY_GENERAL` | `GET /vendor-verify?vendor=&vat_number=` | EDGAR submissions (EIN) + GLEIF (registration number, LEI, entity status) |
| `B2B_IDENTITY_ENRICHMENT_GENERAL` | `GET /identity?company=` | EDGAR submissions (SIC, state of incorporation, business address, tickers) + GLEIF (LEI, jurisdiction, parents) + Wikidata SPARQL (employee count, P1128) |

`GET /health`, and the registration YAML at `GET /filings.yaml` (`filings.yaml`, `signal_mapping` label `answer`, confidence `confidence`, reason `reason`). Every 200 reply carries `answer`, `confidence` and `reason`. Refusals are `{ "error": code, ... }` with 4xx/5xx.

## Reply fields (match the live intent schemas, flat scalars)

- **financials**: `asset`, `market_cap_usd` (scored), `volume_24h_usd`, `metrics` (revenue, net income, diluted EPS, fiscal year/period, form, accession, shares, price, as text), `as_of`. Also flat: `revenue_usd`, `net_income_usd`, `eps_diluted`, `shares_outstanding`, `shares_as_of`, `fiscal_year`, `fiscal_period`, `period_end`, `form`, `filed`, `accession_number`, `filing_url`, `cik`, `ticker`.
- **filings**: `entity`, `filing_count` (scored), `filings` and `urls` (lists, newest first, same order). Also `filed`, `latest_filing_date`, `latest_report_period`, `latest_accession`, `latest_url`, `previous_*` (last matching filing before the window), `amendments_count`.
- **registry**: `legal_name`, `registration_id` (the LEI), `active` (scored boolean), `jurisdiction`, `registered_address`, `incorporated`. Also `entity_status`, `lei_status`, `dissolution_*`, `successor_*`, `direct_parent_*`, `ultimate_parent_*`, `national_registration_id`.
- **vendor-verify**: `vendor`, `vat_number`, `valid` (scored boolean), `registered_name`, `registered_address`. Also `tax_id_checked`, `tax_id_matched_on`, `invalid_because`, `registered_with`, `lei`, `entity_status`, `lei_status`, `jurisdiction`, `cik`, `tickers`.
- **identity**: `company`, `domain` (only the website a filer declared to the SEC, usually null), `industry` (SIC description), `headquarters`. Also `sic`, `cik`, `tickers`, `exchanges`, `state_of_incorporation`, `entity_type`, `ein`, `lei`, `legal_name`, `active`, `jurisdiction`, `registered_address`, `incorporated`, `direct_parent_*`, `ultimate_parent_*`. `employee_count` (scored) and `employee_count_as_of` come from Wikidata property P1128. The Wikidata item is found only through the company's LEI (P1278) or SEC CIK (P5531), never by name; if the two lead to different items, or to none, the count is null. Among the item's employee statements, deprecated and future-dated ones are dropped and the newest by point-in-time wins (undated values only if nothing is dated; conflicting values on the same date give null). When the count is null, `not_available` says why (no item, no P1128 value, conflict, no identifier, Wikidata unreachable). Wikidata is community-maintained, so a count can lag the company's filings; always check `employee_count_as_of`. Results are cached 6 hours; the SPARQL endpoint is keyless and called with a generic User-Agent.

## Behaviour and limits

- **Tickers and names**: tickers resolve through `company_tickers.json`; names must match a registrant exactly or by prefix. Several matches are refused with the candidates (`409 ambiguous_company`); a ticker that is not listed is `404 unknown_ticker`.
- **Asset routing** (`/financials?asset=`, "company, token or market"):
  - `Name (SYMBOL)` (also `Name (A/B)`): the name decides. A large-asset table coin whose name and symbol agree (including renames: Polygon MATIC/POL, Toncoin) is a token. Otherwise the SEC ticker is used only when the written name resembles its title or a former name (prefix, initials or the ticker itself). If it does not, or the name carries a crypto word (Token, Coin, Network, Protocol, Chain) and no company word (Inc, Corp), a ranked CoinGecko token with that exact symbol and a fitting name is used. Failing that, a registrant found by the name itself. Nothing fitting is `404 name_ticker_mismatch`; a company with a different name is never answered (`VeChain (VET)` is the token, not Vermilion Energy).
  - A country, `US`, `world`, or "market cap of Germany" / "Japan stock market" is a market, never a company search. `market_cap_usd` is the World Bank total for listed domestic companies at the end of the latest year with data (`as_of` is that year); `answer` and `metrics` lead with the figure and year. `volume_24h_usd` is an **estimate**: that year's total value of stocks traded (`CM.MKT.TRAD.CD`) divided by 252 trading days, flagged `volume_is_estimate` and labelled in `metrics`; null if the series has no figure. Confidence is 0.9 for a one-year-old figure and lower for older ones; no market cap is `404 no_market_data`. These are national totals, not an exchange's own figure (no keyless WFE or exchange feed).
  - Anything else is a US-listed company; a bare name that is no registrant is tried as a token name last.
- **Fundamentals**: latest full fiscal year (340-380 day period) from an annual filing (10-K, 20-F, 40-F), taking the filing that first reported it. Market cap = shares outstanding x latest quote. Shares are the cover-page figure or the balance-sheet figure, whichever is newer, and must be dated within 400 days; otherwise `422 no_current_shares_outstanding` (Berkshire is refused this way: its tagged series stops in 2011). Multi-class issuers are only answered when every class is priced within 5%. The quote is a free public feed, so market cap is only as fresh as it.
- **Filing monitor**: counts by filing date, exact form match (`10-K` does not count `10-K/A`; amendments are reported separately). The form can be in `entity` ("Tesla 8-K") or `form`. Periods: `last 12 months`, `2025`, `Q3 2025`, `2025-06`, `2025-01-01 to 2025-06-30`, `since 2024-01-01`, `latest`; anything else is `400 unknown_period`. A form not filed gives `filing_count: 0`, not an error. At most 100 filings are listed.
- **Registry**: matches the exact legal name (ignoring legal-form words), a registration number or a LEI; a name that matches several entities is `409 ambiguous_company` with candidates, names that only resemble the query are `404 no_exact_match` with the closest ones listed, and a jurisdiction that differs from the record is `409 jurisdiction_mismatch`. `active` is the entity status; whether the LEI renewal is current (`ISSUED`, `LAPSED`, `RETIRED`) is reported separately in `lei_status`, so an active company with a lapsed LEI is `active: true, lei_status: LAPSED`. No parent is reported when GLEIF has none.
- **Vendor verification**: the vendor (name, ticker or CIK) must resolve to one SEC registrant and/or one GLEIF entity, otherwise the same refusals as above. `valid` is true when the entity is active in GLEIF (an SEC-only registrant counts as registered) and any tax id given equals the SEC employer id (`94-2404110` and `942404110` both match), the GLEIF national registration number or the LEI. A 9-digit employer id that differs from the SEC's is `valid: false`. A number that is neither (an EU VAT number, say) is `422 tax_id_not_verifiable`: no VAT register (VIES) is consulted, so it is neither confirmed nor rejected. With no tax id only the registration is checked (`tax_id_checked: false`). It says nothing about sanctions or solvency.
- **Identity enrichment**: SEC registrants get SIC industry, business address and tickers from EDGAR, joined to the GLEIF record found by the SEC name (a record is attached only if its name matches the registrant). A company that is not an SEC registrant is answered from GLEIF alone (`industry` null). A web domain as input is `422 domain_not_supported`. Reads of `industry`, `headquarters` and the identifiers are SEC/GLEIF only.
- **Not served**: `STOCK_PRICE_US_EQUITY`. The only keyless live quote source that answers is Yahoo's unofficial chart endpoint (already used for market cap, and returning 429 to other miners); Cboe's delayed-quote feed sits behind a Cloudflare challenge, Stooq no longer serves CSV and Nasdaq's quote API is unofficial. With no second independent source to cross-check, a price would be a single-source guess against a scorer that allows 1%, so it is skipped.
- **Rate**: EDGAR allows 10 requests/second and requires a declared User-Agent (`Filings-miner/0.1 (public EDGAR data reader)`, no contact details). Directories and documents are cached for 12 hours / 30 minutes. The miner rate-limits clients to 240 requests a minute (`FILINGS_LIMIT_PER_MINUTE`).

## Run

```powershell
npm install
npm test            # 50 tests, offline, replay recorded live responses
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
| vendor Apple Inc. with EIN `94-2404110` / a wrong EIN / LEI as id | 200 `valid: true` / 200 `valid: false` / 200 `valid: true` |
| vendor Apple Inc. with EU VAT `IE9700053D` | 422 `tax_id_not_verifiable` |
| vendor `TESCO TREASURY SERVICES PLC` | 200 `valid: false` (GLEIF entity inactive) |
| vendor `Goldman Sachs` / unknown name | 409 `ambiguous_company` / 404 `company_not_found` |
| identity `Apple Inc.`, `MSFT`, `NVDA` | 200 with SIC industry, headquarters, CIK, LEI, employee count (Apple 167,000 as of 2026-09-26; NVDA 42,000 as of 2026-01-25) |
| identity `Apple Hospitality REIT` / `Plug Power` | 200, `employee_count: null`: no Wikidata item / item without P1128 |
| identity `Tesco PLC` (not an SEC registrant) | 200 from GLEIF only |
| identity `apple.com` / unknown name | 422 `domain_not_supported` / 404 `company_not_found` |

Not verified live: a GLEIF entity with a parent (none of the tried entities had one) and a genuinely duplicated GLEIF legal name (none found); the duplicate case is covered by a unit test with a synthetic GLEIF response, and EDGAR-side ambiguity (Goldman Sachs) is covered with a recorded live response.
