import { HttpError } from "./core.ts";
import type { IdentityFn } from "./identity.ts";
import type { HeadcountFn } from "./wikidata.ts";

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
    if (!e && !g) throw new HttpError(404, "vendor_not_found", { vendor: name });

    const vat = vatRaw.trim();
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
        throw new HttpError(422, "tax_id_not_verifiable", {
          vendor: name,
          vat_number: vat,
          matched_entity: g?.legal_name ?? e?.name ?? null,
          note: "SEC EDGAR holds only the US employer identification number and GLEIF only the national registration number and LEI; this number is neither, and no VAT register is consulted, so it is neither confirmed nor rejected.",
          identifiers_checked: held.map((h) => h.kind),
        });
      }
    }

    const entityActive = g ? g.active === true : true;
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

/** B2B_IDENTITY_ENRICHMENT_GENERAL: identity from SEC EDGAR and GLEIF, plus the headcount Wikidata holds for the same LEI or CIK. */
export function createEnrich(profile: IdentityFn, headcount: HeadcountFn) {
  return async function enrich(companyRaw: string): Promise<Body> {
    const p = await profile(companyRaw);
    const e = p.edgar;
    const g = p.gleif;
    const h = await headcount({ lei: g?.lei as string | undefined, cik: e?.cik });
    const hq = e?.business_address ?? ((g?.headquarters_address as string | null | undefined) || null);
    return {
      company: (g?.legal_name as string | undefined) ?? e!.name,
      domain: e?.website ?? null,
      industry: e?.sic_description ?? null,
      headquarters: hq,
      sic: e?.sic ?? null,
      cik: e?.cik ?? null,
      tickers: e?.tickers.join(", ") || null,
      exchanges: e?.exchanges.join(", ") || null,
      state_of_incorporation: e?.state_of_incorporation ?? null,
      entity_type: e?.entity_type ?? null,
      ein: e?.ein ?? null,
      lei: g?.lei ?? null,
      legal_name: (g?.legal_name as string | undefined) ?? e?.name ?? null,
      active: g ? g.active === true : null,
      jurisdiction: (g?.jurisdiction as string | undefined) ?? null,
      registered_address: (g?.registered_address as string | undefined) ?? null,
      incorporated: (g?.incorporated as string | undefined) ?? null,
      direct_parent_name: (g?.direct_parent_name as string | undefined) ?? null,
      direct_parent_lei: (g?.direct_parent_lei as string | undefined) ?? null,
      ultimate_parent_name: (g?.ultimate_parent_name as string | undefined) ?? null,
      ultimate_parent_lei: (g?.ultimate_parent_lei as string | undefined) ?? null,
      sources: [e ? "SEC EDGAR" : null, g ? "GLEIF" : null, h.employee_count != null ? "Wikidata" : null].filter(Boolean).join(" and "),
      gleif_note: p.gleif_note,
      employee_count: h.employee_count,
      employee_count_as_of: h.as_of,
      employee_count_source: h.item ? `Wikidata ${h.item} (P1128)` : null,
      not_available: h.employee_count == null ? `employee_count: ${h.why}` : null,
      employee_count_note: h.employee_count != null ? h.why : null,
      source_url: e ? `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${e.cik}` : (g?.source_url as string),
      as_of: (g?.as_of as string | undefined) ?? new Date().toISOString().slice(0, 10),
    };
  };
}
