// A plain-language answer, a confidence and the reason for it, added to every successful reply.
// filings.yaml points the node's signal mapping at these three fields (label -> answer, confidence -> confidence,
// reason -> reason). Every sentence is built only from fields already in the body; nothing here changes a value.

type Body = Record<string, unknown>;

const num = (v: unknown, max = 2): string => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: max }) : String(v);
};
const moved = (pct: unknown): string => `${Number(pct) >= 0 ? "up" : "down"} ${Math.abs(Number(pct))}%`;
const usd = (v: unknown): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (Math.abs(n) >= 1e12) return `$${(n / 1e12).toFixed(2)} trillion`;
  if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)} billion`;
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(2)} million`;
  return `$${num(n)}`;
};

const list = (v: unknown, n = 4): string => (Array.isArray(v) ? v.slice(0, n).join("; ") : "");

/** The reply when nothing could be established: what was asked, what was searched, and a low confidence. Nothing is guessed. */
export function explainNotFound(path: string, b: Body): { answer: string; confidence: number; reason: string } {
  const what: Record<string, string> = {
    "/financials": `a market capitalisation or trading volume for "${b.asset}"`,
    "/filings": `SEC filings for "${b.entity}"`,
    "/registry": `a registry record for "${b.company}"`,
    "/vendor-verify": `a registration for "${b.vendor}"`,
    "/identity": `an identity record for "${b.company}"`,
  };
  const detail = [b.note, b.invalid_because, b.not_available, Array.isArray(b.notes) ? list(b.notes, 3) : null].filter((x) => typeof x === "string" && x).join(" ");
  const cands = list(b.candidates);
  const searched = list(b.searched, 8);
  return {
    answer: `Could not establish ${what[path] ?? "an answer"}${b.reason_code ? ` (${String(b.reason_code).replace(/_/g, " ")})` : ""}.${detail ? ` ${detail}${/[.!]$/.test(detail) ? "" : "."}` : ""}${cands ? ` Closest names: ${cands}.` : ""}${path === "/filings" ? " The count of filings found on SEC EDGAR is 0." : ""}${searched ? ` Searched: ${searched}.` : ""} No figures were guessed.`,
    confidence: path === "/filings" ? 0.4 : path === "/vendor-verify" ? 0.3 : 0.1,
    reason: `Every source listed was consulted and none held a record that matches the request exactly, so the fields are left empty instead of estimated${b.candidates ? "; similar names are listed so the caller can choose" : ""}.`,
  };
}

/** The answer for a found record; when several registrants share the name the best is answered, the rest are named, and confidence falls. */
export function explain(path: string, b: Body): { answer: string; confidence: number; reason: string } {
  const out = explainBase(path, b);
  if (path === "/financials" && Array.isArray(b.alternatives) && b.alternatives.length) {
    return {
      answer: `${out.answer} Other registrants share this name: ${list(b.alternatives, 3)}.`,
      confidence: Math.max(0.3, out.confidence - 0.15),
      reason: `${out.reason} The name matches several SEC registrants, so the closest is answered and the others are named.`,
    };
  }
  return out;
}

function explainBase(path: string, b: Body): { answer: string; confidence: number; reason: string } {
  switch (path) {
    case "/financials": {
      if (b.asset_type === "market") {
        const age = Number(b.data_age_years);
        return {
          answer: `${b.asset === "World" ? "The world's stock markets have" : `${b.asset}'s stock market has`} a total market capitalisation of about ${usd(b.market_cap_usd)}${b.volume_24h_usd != null ? `, with about ${usd(b.volume_24h_usd)} traded on an average day in ${b.annual_value_traded_year}` : ""}. This is the value of all listed domestic companies at the end of ${b.data_year}, the latest figure the World Bank publishes.`,
          confidence: age <= 1 ? 0.9 : age === 2 ? 0.8 : age <= 4 ? 0.65 : 0.5,
          reason: `World Bank indicator CM.MKT.LCAP.CD, the most recent year with a figure for ${b.asset} (${b.data_year}, ${age} year${age === 1 ? "" : "s"} old); it is an annual end-of-year total, so it lags the live market, and confidence falls with the age of the figure.`,
        };
      }
      if (b.asset_type === "crypto") {
        const agree = b.cross_check_difference_pct != null && Number(b.cross_check_difference_pct) <= 2;
        return {
          answer: `${b.asset} has a market cap of about ${usd(b.market_cap_usd)} and traded about ${usd(b.volume_24h_usd)} in the last 24 hours. It trades at $${b.price_usd}${b.change_24h_pct != null ? ` (${moved(b.change_24h_pct)} over 24 hours)` : ""}${b.market_cap_rank != null ? `, ranked ${b.market_cap_rank} by market cap` : ""}. Read ${b.as_of} from ${b.source === "coingecko" ? "CoinGecko" : "CoinPaprika"}${b.cross_check_market_cap_usd != null ? `; CoinPaprika puts the market cap at ${usd(b.cross_check_market_cap_usd)}` : ""}.`,
          confidence: b.cross_check_market_cap_usd == null ? 0.85 : agree ? 0.95 : 0.88,
          reason: `Market cap from ${b.source}${b.cross_check_market_cap_usd != null ? `, cross-checked against a second aggregator ${num(b.cross_check_difference_pct)}% apart` : "; the second aggregator did not answer"}. Aggregators differ on which supply they count.`,
        };
      }
      const parts = [
        b.revenue_usd != null ? `revenue ${usd(b.revenue_usd)}` : null,
        b.net_income_usd != null ? `net income ${usd(b.net_income_usd)}` : null,
        b.eps_diluted != null ? `diluted EPS $${b.eps_diluted}` : null,
      ].filter(Boolean);
      return {
        answer: `${b.asset} has a market cap of about ${usd(b.market_cap_usd)}${b.volume_24h_usd != null ? ` and traded about ${usd(b.volume_24h_usd)} in the latest session` : ""}. The share price is $${b.price_usd}${b.change_24h_pct != null ? ` (${moved(b.change_24h_pct)} on the day)` : ""} as of ${String(b.price_as_of).slice(0, 10)}, with ${num(b.shares_outstanding, 0)} shares outstanding.${parts.length ? ` Latest annual results${b.fiscal_year != null ? ` (fiscal ${b.fiscal_year} ${b.form})` : ""}: ${parts.join(", ")}.` : ""}`,
        confidence: b.revenue_usd != null && b.net_income_usd != null && b.eps_diluted != null ? 0.93 : 0.85,
        reason: `Fundamentals are the latest full fiscal year from SEC EDGAR XBRL company facts, taken from the filing that first reported it; shares outstanding are the cover-page figure dated ${b.shares_as_of}; market cap is those shares times the latest trading price (${b.price_as_of}). The price source is a public quote feed, so market cap is only as fresh as that quote.`,
      };
    }
    case "/filings": {
      const n = Number(b.filing_count);
      const form = b.form === "any" ? "filing" : `${b.form} filing`;
      const latest = b.latest_filing_date
        ? ` The most recent is dated ${b.latest_filing_date} (accession ${b.latest_accession}${b.latest_report_period ? `, period ${b.latest_report_period}` : ""}): ${b.latest_url}.`
        : "";
      const none =
        n === 0
          ? ` Nothing was filed ${String(b.selection ?? "").startsWith("report covering") ? "for it" : "in this window"}${b.previous_filing_date ? `; the last one before it is dated ${b.previous_filing_date} (accession ${b.previous_accession})` : ""}.`
          : "";
      const sel = String(b.selection ?? "");
      const lead =
        n > 0 && sel === "latest"
          ? `${b.entity}'s latest ${form} is dated ${b.latest_filing_date} (accession ${b.latest_accession}${b.latest_report_period ? `, period ${b.latest_report_period}` : ""}): ${b.latest_url}.`
          : n > 0 && sel.startsWith("latest ")
            ? `${b.entity}'s ${sel} ${form}s, newest first: ${list(b.filings, 5)}. Newest: ${b.latest_url}.`
            : sel.startsWith("report covering")
              ? `${b.entity} filed ${n} ${form}${n === 1 ? "" : "s"} as the ${sel}.${latest}`
              : `${b.entity} has ${n} ${form}${n === 1 ? "" : "s"} between ${b.period_start} and ${b.period_end}.${latest}`;
      const cover = b.period_report && !sel.startsWith("report covering") ? ` The report covering that period: ${b.period_report}: ${b.period_report_url}.` : "";
      return {
        answer: `${lead}${none}${cover}${Array.isArray(b.alternatives) && b.alternatives.length ? ` Other registrants share this name: ${list(b.alternatives, 3)}.` : ""}`,
        confidence: 0.99,
        reason: `Counted from SEC EDGAR's submissions record for CIK ${b.cik} by filing date, matching the form type exactly${Number(b.amendments_count) > 0 ? ` (${b.amendments_count} amendments in the window are reported separately)` : ""}; accession numbers and links are EDGAR's own.`,
      };
    }
    case "/registry": {
      const alts = Array.isArray(b.alternatives) && b.alternatives.length ? ` Other registrations carry the same name: ${list(b.alternatives, 4)}.` : "";
      const jn = b.jurisdiction_note ? ` Note: ${b.jurisdiction_note}.` : "";
      if (b.lei == null) {
        return {
          answer: `${b.legal_name} (SIREN ${b.registration_id}) is ${b.active ? "active" : `inactive, ceased${b.dissolution_date ? ` on ${b.dissolution_date}` : ""}`}, registered in France at ${b.registered_address ?? "an address the register does not publish"}${b.incorporated ? `, created ${b.incorporated}` : ""}. It holds no LEI, so it is not in GLEIF.${alts}${jn}`,
          confidence: alts ? 0.8 : 0.93,
          reason: `Record from the French national company register (recherche-entreprises, INSEE/INPI) matched on the exact registered name; active is its administrative state (A = active, C = ceased).`,
        };
      }
      const parent = b.direct_parent_name ? ` Its direct parent is ${b.direct_parent_name} (${b.direct_parent_lei}).` : " GLEIF reports no parent for it.";
      return {
        answer: `${b.legal_name} (LEI ${b.lei}) is ${b.active ? "active" : `inactive${b.dissolution_reason ? ` (${String(b.dissolution_reason).toLowerCase()})` : ""}`}, registered in ${b.jurisdiction} at ${b.registered_address}${b.incorporated ? `, incorporated ${b.incorporated}` : ""}. The LEI itself is ${String(b.lei_status).toLowerCase()}.${parent}${alts}${jn}`,
        confidence: (b.matched_by === "lei" || b.matched_by === "legal name" ? 0.97 : 0.9) - (alts ? 0.2 : 0) - (b.jurisdiction_note ? 0.1 : 0),
        reason: `GLEIF golden-copy record matched on ${b.matched_by}; active reflects the entity status in the registry, which is separate from whether the LEI renewal is current (${b.lei_status}).${alts ? " Several entities share the name, so the active one with a current LEI is answered and the rest are named." : " No other entity shares the matched name in that jurisdiction."}`,
      };
    }
    case "/vendor-verify": {
      const where = String(b.registered_with);
      const addr = `${b.jurisdiction ? ` (${b.jurisdiction})` : ""}${b.registered_address ? ` at ${b.registered_address}` : ""}`;
      const via = b.tax_id_matched_on === "EU VIES VAT register";
      const id = b.tax_id_checked
        ? b.tax_id_matched_on
          ? via
            ? ` The VAT number ${b.vat_number} is active in the European Commission's VIES register${b.vies_registered_name ? `, held under the name ${b.vies_registered_name}` : ", which does not publish the holder's name, so the link to this entity rests on the number being active and in the entity's country"}.`
            : ` The tax id ${b.vat_number} matches the ${b.tax_id_matched_on}.`
          : ` The tax id ${b.vat_number} does not match the registrant's.`
        : b.tax_id_unchecked_because
          ? ` The tax id ${b.vat_number} could not be checked: ${b.tax_id_unchecked_because}.`
          : b.vat_number
            ? ` The tax id ${b.vat_number} could not be checked against any register consulted.`
            : " No tax id was given, so only the registration was checked.";
      if (b.valid === null) {
        return {
          answer: `Undetermined, not invalid: ${b.registered_name} is a live registration with ${where}${addr}, but the tax id could not be checked.${id}`,
          confidence: 0.45,
          reason: `The entity resolved to one record in ${where} and is live. Validity is only given when the tax id can be confirmed or refuted in a register consulted (SEC EIN, GLEIF registration number or LEI, EU VIES); here none could, so the answer is left unknown instead of valid or invalid.`,
        };
      }
      return {
        answer: `${b.valid ? "Valid" : "Not valid"}: ${b.registered_name} is registered with ${where}${addr}.${id}${b.invalid_because ? ` Reason: ${b.invalid_because}.` : ""}`,
        confidence: b.tax_id_checked && b.tax_id_matched_on ? (via && !b.vies_registered_name ? 0.85 : 0.96) : b.tax_id_checked ? 0.9 : 0.8,
        reason: `The vendor resolved to one entity in ${where}; validity is the entity status plus a comparison of the given tax id with the identifiers those registers hold (SEC EIN, GLEIF registration number, LEI) or, for an EU VAT number, a lookup in the Commission's VIES register. It is not a sanctions check or a solvency check, and UK VAT numbers are not checked.`,
      };
    }
    case "/identity": {
      const bits = [
        b.industry ? `industry ${b.industry}${b.sic ? ` (SIC ${b.sic})` : ""}` : null,
        b.headquarters ? `headquarters ${b.headquarters}` : null,
        b.domain ? `website ${b.domain}` : null,
        b.state_of_incorporation ? `incorporated in ${b.state_of_incorporation}` : null,
        b.tickers ? `ticker ${b.tickers}` : null,
        b.cik != null ? `CIK ${b.cik}` : null,
        b.lei ? `LEI ${b.lei}` : null,
      ].filter(Boolean);
      const alts = Array.isArray(b.alternatives) && b.alternatives.length ? ` Other entities share this name: ${list(b.alternatives, 3)}.` : "";
      const regs = b.cik != null && b.lei ? 0.93 : b.cik != null || b.lei ? 0.85 : 0.7;
      const nameOnly = String(b.employee_count_source ?? "").includes("exact company name only");
      return {
        answer: `${b.company}: ${bits.join("; ") || "no further attributes are published"}.${b.direct_parent_name ? ` Parent: ${b.direct_parent_name}.` : ""} ${b.employee_count != null ? `Employees: ${num(b.employee_count, 0)}${b.employee_count_as_of ? ` as of ${b.employee_count_as_of}` : ""} (Wikidata).` : "No headcount is published for it."}${alts}`,
        confidence: Math.max(0.3, regs - (b.employee_count != null ? 0.05 : 0) - (nameOnly ? 0.1 : 0) - (alts ? 0.1 : 0)),
        reason: `Identity read from ${b.sources || "the sources searched"}${b.matched_by ? `, matched on ${b.matched_by}` : ""}; an entity is used only when its name or domain pins to one record. ${b.employee_count != null ? `The headcount is the newest dated Wikidata employee statement (P1128) on ${b.employee_count_source}, so it is community-maintained and can lag the company's own filings.` : `Employee count is left out rather than estimated (${b.not_available}).`} Fields no source holds are null.`,
      };
    }
    default:
      return { answer: "Answered.", confidence: 0.9, reason: "Read from public sources." };
  }
}
