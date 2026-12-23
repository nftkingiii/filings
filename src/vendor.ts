import { HttpError } from "./core.ts";
import type { IdentityFn } from "./identity.ts";
import { hostOf, type HeadcountFn, type WdCompany, type WdCompanyFn } from "./wikidata.ts";

type Body = Record<string, unknown>;

const compact = (s: string): string => s.toUpperCase().replace(/[\s.\-_/]/g, "");

/** What the caller wrote as a tax id, in the forms it can be compared in. */
function taxIdForms(raw: string): { all: Set<string>; ein: string | null } {
  const c = compact(raw).replace(/^(EIN|TIN|FEIN)/, "");
  const all = new Set<string>([c]);
  if (/^[A-Z]{2}/.test(c)) all.add(c.slice(2)); // country prefix of a VAT number: IE9700053D -> 9700053D
  const ein = /^(US)?(\d{9})$/.exec(c)?.[2] ?? null;
  if (ein) all.add(ein);
  return { all, ein };
}

/** VENDOR_VERIFY_GENERAL: is this vendor a live registered entity, and does the tax id it gave belong to it. */
export function createVendor(profile: IdentityFn) {
  return async function vendor(vendorRaw: string, vatRaw: string): Promise<Body> {
    const name = vendorRaw.trim();
    if (!name) throw new HttpError(400, "missing_vendor");
    const p = await profile(name);
    const e = p.edgar;
    const g = p.gleif;
    const vat = vatRaw.trim();
    if (!e && !g) {
      // no register consulted holds this vendor: it cannot be called valid, and nothing is invented about it
      return {
        found: false,
        vendor: name,
        vat_number: vat,
        valid: false,
        registered_name: null,
        registered_address: null,
        tax_id_checked: false,
        invalid_because: "no SEC EDGAR or GLEIF record exists for this name, so the registration could not be confirmed",
        searched: p.searched,
        notes: p.notes,
        as_of: new Date().toISOString().slice(0, 10),
      };
    }

    const held: { kind: string; value: string }[] = [];
    if (e?.ein) held.push({ kind: "EIN on file with the SEC", value: e.ein });
    if (g?.national_registration_id) held.push({ kind: "national registration number in GLEIF", value: String(g.national_registration_id) });
    if (g?.lei) held.push({ kind: "LEI", value: String(g.lei) });

    let taxIdChecked = false;
    let taxIdMatch: string | null = null;
    let taxIdNote: string | null = null;
    if (vat) {
      const forms = taxIdForms(vat);
      const hit = held.find((h) => forms.all.has(compact(h.value)));
      if (hit) {
        taxIdChecked = true;
        taxIdMatch = hit.kind;
      } else if (forms.ein && e?.ein) {
        // same scheme (US employer id) and the registrant's own id differs
        taxIdChecked = true;
        taxIdNote = "the number is a US employer identification number and differs from the one the SEC holds for this registrant";
      } else {
        taxIdNote = "the tax id could not be verified: SEC EDGAR holds only the US employer identification number and GLEIF only the national registration number and LEI, this number is neither, and no VAT register is consulted";
      }
    }

    const entityActive = g ? g.active === true : true;
    // valid means confirmed: a tax id nothing consulted could check is reported as not confirmed
    const matchOk = !vat || taxIdMatch != null;
    const valid = entityActive && matchOk;
    const why: string[] = [];
    if (!entityActive) why.push(`GLEIF lists the entity as ${String(g!.entity_status).toLowerCase()}${g!.dissolution_reason ? ` (${String(g!.dissolution_reason).toLowerCase()})` : ""}`);
    if (vat && !matchOk) why.push(taxIdNote ?? "the tax id does not match");

    return {
      vendor: name,
      vat_number: vat,
      valid,
      registered_name: (g?.legal_name as string | undefined) ?? e!.name,
      registered_address: (g?.registered_address as string | undefined) ?? e?.business_address ?? null,
      tax_id_checked: taxIdChecked,
      tax_id_matched_on: taxIdMatch,
      registered_with: [e ? "SEC EDGAR" : null, g ? "GLEIF" : null].filter(Boolean).join(" and "),
      lei: g?.lei ?? null,
      entity_status: g?.entity_status ?? null,
      lei_status: g?.lei_status ?? null,
      jurisdiction: (g?.jurisdiction as string | undefined) ?? e?.state_of_incorporation ?? null,
      cik: e?.cik ?? null,
      tickers: e?.tickers.join(", ") ?? null,
      invalid_because: why.length ? why.join("; ") : null,
      gleif_note: p.gleif_note,
      source_url: g?.source_url ?? (e ? `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${e.cik}` : null),
      as_of: (g?.as_of as string | undefined) ?? null,
    };
  };
}

/** B2B_IDENTITY_ENRICHMENT_GENERAL: identity from SEC EDGAR, GLEIF and Wikidata, found by company name or web domain. */
export function createEnrich(profile: IdentityFn, headcount: HeadcountFn, wikidata?: WdCompanyFn) {
  return async function enrich(companyRaw: string): Promise<Body> {
    const input = companyRaw.trim();
    const p = await profile(input);
    const e = p.edgar;
    const g = p.gleif;
    let w: WdCompany | null = p.wd;
    const searched = [...p.searched];
    const notes = [...p.notes];

    if (!e && !g && !w) {
      return {
        found: false,
        company: input,
        domain: p.domain,
        employee_count: null,
        industry: null,
        headquarters: null,
        searched,
        not_available: "employee_count, industry and headquarters: no source consulted holds this company",
        notes,
        as_of: new Date().toISOString().slice(0, 10),
      };
    }

    // headcount: the Wikidata item already found, else the item that carries the company's LEI or SEC CIK, else an exact label
    let count: number | null = w?.employee_count ?? null;
    let countAsOf: string | null = w?.employee_as_of ?? null;
    let countSource: string | null = w && count != null ? `Wikidata ${w.item} (P1128), matched on ${w.matched_by}` : null;
    let countWhy: string | null = w && count == null ? `Wikidata item ${w.item} has no employee count` : null;
    if (count == null) {
      const h = await headcount({ lei: (g?.lei as string | undefined) ?? w?.lei, cik: e?.cik ?? w?.cik });
      searched.push("Wikidata item carrying the company's LEI or SEC CIK");
      if (h.employee_count != null) {
        count = h.employee_count;
        countAsOf = h.as_of;
        countSource = `Wikidata ${h.item} (P1128), matched on LEI or SEC CIK`;
        countWhy = h.why;
      } else countWhy = countWhy ?? h.why;
    }
    if (count == null && wikidata) {
      const nm = String(g?.legal_name ?? e?.name ?? "");
      if (nm) {
        searched.push(`Wikidata item labelled "${nm}"`);
        const byName = await wikidata.name(nm, true);
        if (byName.company) {
          w = w ?? byName.company;
          if (byName.company.employee_count != null) {
            count = byName.company.employee_count;
            countAsOf = byName.company.employee_as_of;
            countSource = `Wikidata ${byName.company.item} (P1128), matched on the exact company name only`;
          }
        }
      }
    }

    const hq = e?.business_address ?? ((g?.headquarters_address as string | null | undefined) || null) ?? w?.headquarters ?? null;
    const website = e?.website ? (hostOf(e.website) ?? e.website) : null;
    const domain = website ?? w?.domain ?? p.domain ?? null;
    return {
      found: true,
      company: (g?.legal_name as string | undefined) ?? e?.name ?? w?.label ?? input,
      domain,
      industry: e?.sic_description ?? w?.industry ?? null,
      headquarters: hq ?? w?.headquarters ?? null,
      sic: e?.sic ?? null,
      cik: e?.cik ?? w?.cik ?? null,
      tickers: e?.tickers.join(", ") || null,
      exchanges: e?.exchanges.join(", ") || null,
      state_of_incorporation: e?.state_of_incorporation ?? null,
      entity_type: e?.entity_type ?? null,
      ein: e?.ein ?? null,
      lei: g?.lei ?? w?.lei ?? null,
      legal_name: (g?.legal_name as string | undefined) ?? e?.name ?? w?.label ?? null,
      active: g ? g.active === true : null,
      jurisdiction: (g?.jurisdiction as string | undefined) ?? null,
      registered_address: (g?.registered_address as string | undefined) ?? null,
      incorporated: (g?.incorporated as string | undefined) ?? null,
      direct_parent_name: (g?.direct_parent_name as string | undefined) ?? w?.parent ?? null,
      direct_parent_lei: (g?.direct_parent_lei as string | undefined) ?? null,
      ultimate_parent_name: (g?.ultimate_parent_name as string | undefined) ?? null,
      ultimate_parent_lei: (g?.ultimate_parent_lei as string | undefined) ?? null,
      wikidata_item: w?.item ?? null,
      sources: [e ? "SEC EDGAR" : null, g ? ((g.lei as string | null) ? "GLEIF" : "the French national register") : null, w || count != null ? "Wikidata" : null].filter(Boolean).join(" and "),
      matched_by: w?.matched_by ?? e?.matched_by ?? (g?.matched_by as string | undefined) ?? null,
      alternatives: p.alternatives,
      searched,
      notes,
      gleif_note: p.gleif_note,
      employee_count: count,
      employee_count_as_of: countAsOf,
      employee_count_source: countSource,
      not_available: count == null ? `employee_count: ${countWhy ?? "no source holds a headcount for it"}` : null,
      employee_count_note: count != null ? countWhy : null,
      source_url: e ? `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${e.cik}` : g ? (g.source_url as string) : w ? `https://www.wikidata.org/wiki/${w.item}` : null,
      as_of: (g?.as_of as string | undefined) ?? new Date().toISOString().slice(0, 10),
    };
  };
}
