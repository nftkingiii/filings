import { day, HttpError, type Ctx } from "./core.ts";
import { archiveUrl, type Edgar } from "./edgar.ts";
import { parsePeriod } from "./period.ts";

const FORM_NAMES: Record<string, string> = {
  "10-K": "Annual report",
  "10-Q": "Quarterly report",
  "8-K": "Current report",
  "20-F": "Annual report (foreign private issuer)",
  "40-F": "Annual report (Canadian issuer)",
  "6-K": "Report of foreign private issuer",
  "DEF 14A": "Definitive proxy statement",
  "S-1": "Registration statement",
  "S-3": "Shelf registration statement",
  "S-4": "Registration statement (business combination)",
  "S-8": "Employee benefit plan registration",
  "F-1": "Registration statement (foreign issuer)",
  "13F-HR": "Institutional holdings report",
  "SC 13D": "Beneficial ownership report (active)",
  "SC 13G": "Beneficial ownership report (passive)",
  "SCHEDULE 13D": "Beneficial ownership report (active)",
  "SCHEDULE 13G": "Beneficial ownership report (passive)",
  "11-K": "Employee stock plan annual report",
  "424B2": "Prospectus supplement",
  "3": "Initial statement of insider ownership",
  "4": "Statement of changes in insider ownership",
  "5": "Annual statement of insider ownership",
  "144": "Notice of proposed sale of securities",
};

const WORD_FORMS: [RegExp, string][] = [
  [/\bannual reports?\b/i, "10-K"],
  [/\bquarterly reports?\b/i, "10-Q"],
  [/\bcurrent reports?\b/i, "8-K"],
  [/\b(definitive )?proxy( statements?)?\b/i, "DEF 14A"],
  [/\binsider (trades?|transactions?|filings?)\b/i, "4"],
];

/** "10k", "Form 10-Q", "def14a", "8-K/A" -> EDGAR's own spelling. */
export function normForm(raw: string): string {
  let f = raw.trim().toUpperCase().replace(/^FORM\s+/, "");
  f = f.replace(/^(10|20|40)\s*-?\s*([KQF])(T?)(\/A)?$/, "$1-$2$3$4");
  f = f.replace(/^([86])\s*-?\s*K(\/A)?$/, "$1-K$2");
  f = f.replace(/^([SF])\s*-?\s*(\d)(\/A)?$/, "$1-$2$3");
  f = f.replace(/^DEF\s*14\s*A(\/A)?$/, "DEF 14A$1");
  f = f.replace(/^SC\s*13\s*([DG])(\/A)?$/, "SC 13$1$2");
  f = f.replace(/^13F(-HR)?$/, "13F-HR");
  f = f.replace(/^11\s*-?\s*K$/, "11-K");
  return f;
}

const FORM_IN_TEXT = /\b(?:form\s+)?((?:10|20|40)\s?-?\s?[KQF]T?(?:\/A)?|[86]\s?-?\s?K(?:\/A)?|[SF]-\d(?:\/A)?|DEF\s?14A|SC\s?13[DG]|13F(?:-HR)?|11-K)\b/i;

/** Pulls a form type out of free text such as "Apple 10-K filings"; returns the rest as the company. */
export function splitEntity(entity: string): { company: string; form: string | null } {
  const m = entity.match(FORM_IN_TEXT);
  if (m) return { company: entity.replace(m[0], " ").replace(/\s+/g, " ").trim(), form: normForm(m[1]!) };
  for (const [re, form] of WORD_FORMS) if (re.test(entity)) return { company: entity.replace(re, " ").replace(/\s+/g, " ").trim(), form };
  return { company: entity, form: null };
}

interface Row {
  form: string;
  filed: string;
  report: string;
  accn: string;
  doc: string;
  desc: string;
}

function rowsOf(block: any): Row[] {
  const n = block?.accessionNumber?.length ?? 0;
  const out: Row[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      form: block.form[i],
      filed: block.filingDate[i],
      report: block.reportDate?.[i] ?? "",
      accn: block.accessionNumber[i],
      doc: block.primaryDocument?.[i] ?? "",
      desc: block.primaryDocDescription?.[i] ?? "",
    });
  }
  return out;
}

const MAX_LISTED = 100;
const PERIODIC = /^(10-K|10-KT|10-Q|20-F|40-F)(\/A)?$/;

export function createFilings(ctx: Ctx, edgar: Edgar, registry?: (company: string, jurisdiction: string) => Promise<Record<string, unknown>>) {
  return async function filings(entityRaw: string, periodRaw: string, formRaw: string): Promise<Record<string, unknown>> {
    const entity = entityRaw.trim();
    if (!entity) throw new HttpError(400, "missing_entity");
    const split = splitEntity(entity);
    const period = parsePeriod(periodRaw, ctx.now());
    const form = formRaw.trim() ? normForm(formRaw) : (split.form ?? (period.form ? normForm(period.form) : null));

    // Not a registrant: say so, show what else holds the name, and report zero SEC filings rather than refusing.
    const notRegistrant = async (note: string): Promise<Record<string, unknown>> => {
      const searched = ["SEC EDGAR company_tickers.json (every registrant with a ticker)"];
      let elsewhere: string | null = null;
      if (registry) {
        searched.push("GLEIF legal-name search");
        const g = await registry(split.company || entity, "").catch(() => null);
        if (g?.found) elsewhere = `${g.legal_name} exists in GLEIF (LEI ${g.lei}, ${g.jurisdiction}) but is not in EDGAR's list of registrants with a ticker${/^US\b/.test(String(g.jurisdiction)) ? "" : ", so it probably files with its home regulator instead"}`;
      }
      return {
        found: false,
        entity: split.company || entity,
        query: entity,
        form: form ?? "any",
        period: period.label,
        period_start: period.start,
        period_end: period.end,
        filing_count: 0,
        filed: false,
        filings: [],
        urls: [],
        searched,
        note: `${note}${elsewhere ? `; ${elsewhere}` : ""}`,
        latest_filing_date: null,
        latest_accession: null,
        as_of: period.end,
      };
    };

    let issuer;
    try {
      issuer = await edgar.resolve(split.company || entity, true);
    } catch (e) {
      if (e instanceof HttpError && (e.code === "unknown_company" || e.code === "unknown_ticker")) {
        return notRegistrant(e.code === "unknown_ticker" ? `no company in EDGAR's ticker list trades under ${(e.extra.ticker as string | undefined) ?? ""}` : `no company in EDGAR's ticker list is named "${split.company || entity}"`);
      }
      throw e;
    }

    const sub = await edgar.submissions(issuer.cik);
    if (!sub) return notRegistrant(`SEC EDGAR holds no submissions record for CIK ${issuer.cik}`);
    let rows = rowsOf(sub.filings?.recent);
    // the "recent" block holds about the last 1,000 filings; older ones live in extra files
    const oldest = rows.length ? rows[rows.length - 1]!.filed : "9999";
    // the newest few are already in the recent block, so "latest" does not load a whole history
    const wanted = period.latest ? 1 : (period.take ?? Infinity);
    const enough = rows.filter((r) => (!form || r.form === form) && r.filed <= period.end).length >= wanted;
    // a report is filed some months after the fiscal year it covers
    const until = period.fiscalEnd ? day(Date.parse(period.fiscalEnd) + 200 * 86_400_000) : period.end;
    if (period.start < oldest && !enough) {
      for (const f of (sub.filings?.files ?? []) as { name: string; filingFrom: string; filingTo: string }[]) {
        if (f.filingTo < period.start || f.filingFrom > until) continue;
        const more = await edgar.extraSubmissions(f.name);
        if (more) rows = rows.concat(rowsOf(more));
      }
    }
    rows.sort((a, b) => (a.filed < b.filed ? 1 : a.filed > b.filed ? -1 : 0));

    const ofForm = form ? rows.filter((r) => r.form === form) : rows;
    let hits = ofForm.filter((r) => r.filed >= period.start && r.filed <= period.end);
    // "10-K for the fiscal year ended D" asks for the report covering that year, which is filed after it ends
    const covers = period.fiscalEnd ? rows.filter((r) => PERIODIC.test(r.form) && r.report && Math.abs(Date.parse(r.report) - Date.parse(period.fiscalEnd!)) <= 7 * 86_400_000) : [];
    const byReport = !!(period.fiscalEnd && form && PERIODIC.test(form));
    if (byReport) hits = covers.filter((r) => r.form === form);
    if (period.latest) hits = hits.slice(0, 1);
    if (period.take) hits = hits.slice(0, period.take);
    const cover = covers.find((r) => !r.form.endsWith("/A")) ?? null;
    // for "latest", only amendments since the oldest filing shown are relevant
    const amendedFrom = (period.latest || period.take) && hits.length ? hits[hits.length - 1]!.filed : period.start;
    const amendments = form && !form.endsWith("/A") ? rows.filter((r) => r.form === `${form}/A` && r.filed >= amendedFrom && r.filed <= period.end).length : 0;
    const before = hits.length ? null : ofForm.find((r) => r.filed < period.start) ?? null;

    const title = (r: Row) =>
      `${r.form} ${FORM_NAMES[r.form] ?? (r.desc || "filing")} filed ${r.filed}${r.report ? ` for period ${r.report}` : ""} (accession ${r.accn})`;
    const listed = hits.slice(0, MAX_LISTED);
    const newest = hits[0] ?? null;
    const company = sub.name ?? issuer.name;

    return {
      entity: company,
      query: entity,
      cik: issuer.cik,
      tickers: (sub.tickers ?? issuer.tickers).join(", "),
      matched_by: issuer.matched_by,
      alternatives: issuer.alternatives ?? [],
      form: form ?? "any",
      period: period.label,
      period_start: period.start,
      period_end: period.end,
      found: true,
      filing_count: hits.length,
      filed: hits.length > 0,
      filings: listed.map(title),
      urls: listed.map((r) => archiveUrl(issuer.cik, r.accn, r.doc)),
      filings_listed: listed.length,
      amendments_count: amendments,
      selection: byReport ? `report covering the period ended ${period.fiscalEnd}` : period.latest ? "latest" : period.take ? `latest ${period.take}` : "filed in the period",
      ...(cover ? { period_report: title(cover), period_report_url: archiveUrl(issuer.cik, cover.accn, cover.doc) } : {}),
      latest_form: newest?.form ?? null,
      latest_filing_date: newest?.filed ?? null,
      latest_report_period: newest?.report || null,
      latest_accession: newest?.accn ?? null,
      latest_url: newest ? archiveUrl(issuer.cik, newest.accn, newest.doc) : null,
      previous_filing_date: before?.filed ?? null,
      previous_accession: before?.accn ?? null,
      previous_url: before ? archiveUrl(issuer.cik, before.accn, before.doc) : null,
      source_url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${issuer.cik}${form ? `&type=${encodeURIComponent(form)}` : ""}`,
      as_of: period.end,
    };
  };
}
