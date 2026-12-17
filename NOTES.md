# Handover (work in progress)

Done: src/ (core, edgar, financials, filings, period, registry, explain, app, server, log), scripts/live.ts, intent schemas read.
Live run (npx tsx scripts/live.ts) worked for all three routes against real EDGAR, GLEIF, Yahoo chart and CoinGecko/Coinpaprika.

Not done:
- filings.yaml (copy Plumb/plumb.yaml shape: endpoints /financials, /filings, /registry; signal_mapping answer/confidence/reason;
  intent_mapping outputs: FINANCIAL_DATA_GENERAL -> asset, market_cap_usd, volume_24h_usd, metrics, as_of;
  REGULATORY_FILING_MONITOR_GENERAL -> entity, filing_count, filings, urls; inputs entity, period;
  CORPORATE_REGISTRY_LOOKUP_GENERAL -> legal_name, registration_id, active, jurisdiction, registered_address, incorporated; inputs company, jurisdiction)
- tests (npm run live -- --record writes test/fixtures/recorded.json; then replay tests like Plumb/test/app.test.ts) covering ambiguous names ("Goldman Sachs"), lapsed LEI (APPLE QUEST, INC. US-MI), retired entity (TESCO TREASURY SERVICES PLC), unknown ticker (ZZZQX), 20-F not filed for AAPL
- README (sources, limits, intents, live results). Re-run live after the shares fix: Alphabet should now answer via balance-sheet shares, Berkshire should be refused as stale.
- GLEIF ambiguity: need a real duplicate-name example; none found yet. No parent example found yet either (Apple has none).
