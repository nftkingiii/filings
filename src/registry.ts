import { coreName, fetchJson, HttpError, normName, type Ctx } from "./core.ts";

const GLEIF = "https://api.gleif.org/api/v1/lei-records";
const LEI_RE = /^[A-Z0-9]{18}[0-9]{2}$/;

// ---- jurisdiction: country names, ISO codes and US states / Canadian provinces -> GLEIF filters ----
const region = new Intl.DisplayNames(["en"], { type: "region" });
const COUNTRY_BY_NAME = new Map<string, string>();
for (let a = 65; a <= 90; a++) {
  for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    const name = region.of(code);
    if (name && name !== code) COUNTRY_BY_NAME.set(normName(name), code);
  }
}
for (const [k, v] of Object.entries({
  uk: "GB", "united kingdom": "GB", england: "GB", scotland: "GB", wales: "GB", "great britain": "GB", britain: "GB",
  usa: "US", "united states of america": "US", america: "US", "u s": "US", "u s a": "US",
  uae: "AE", korea: "KR", "south korea": "KR", russia: "RU", holland: "NL", "czech republic": "CZ", "hong kong": "HK",
  "ivory coast": "CI", turkey: "TR", vietnam: "VN", taiwan: "TW",
})) COUNTRY_BY_NAME.set(k, v);

/** "Japan", "UK", "United States of America" -> ISO 3166 alpha-2, or null. */
export const countryCodeOf = (name: string): string | null => COUNTRY_BY_NAME.get(normName(name)) ?? null;

const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE",
  florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY",
  louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO",
  montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
  washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
};
export const US_STATE_CODES = new Set(Object.values(US_STATES));
const CA_PROVINCES: Record<string, string> = {
  ontario: "ON", quebec: "QC", "british columbia": "BC", alberta: "AB", manitoba: "MB", saskatchewan: "SK", "nova scotia": "NS",
  "new brunswick": "NB", "newfoundland and labrador": "NL", "prince edward island": "PE",
};

export interface Where {
  country: string | null;
  jurisdiction: string | null; // e.g. US-DE
  label: string;
}

export function parseJurisdiction(raw: string): Where {
  const s = raw.trim();
  if (!s) return { country: null, jurisdiction: null, label: "" };
  const up = s.toUpperCase();
  const sub = up.match(/^([A-Z]{2})-([A-Z0-9]{1,3})$/);
  if (sub) return { country: sub[1]!, jurisdiction: up, label: up };
  if (/^[A-Z]{2}$/.test(up) && region.of(up) !== up) return { country: up, jurisdiction: null, label: up };
  const n = normName(s).replace(/^state of /, "").replace(/\b(state|province|usa|us|canada)$/, "").trim();
  const st = US_STATES[n];
  if (st) return { country: "US", jurisdiction: `US-${st}`, label: `US-${st}` };
  const pr = CA_PROVINCES[n];
  if (pr) return { country: "CA", jurisdiction: `CA-${pr}`, label: `CA-${pr}` };
  const c = COUNTRY_BY_NAME.get(normName(s));
  if (c) return { country: c, jurisdiction: null, label: c };
  throw new HttpError(400, "unknown_jurisdiction", { jurisdiction: raw });
}

interface Rec {
  lei: string;
  name: string;
  entity_status: string;
  lei_status: string;
  jurisdiction: string;
  legal_address: string;
  hq_address: string;
  registered_as: string;
  authority: string;
  incorporated: string;
  expiration_date: string | null;
  expiration_reason: string | null;
  next_renewal: string | null;
  last_update: string | null;
  other_names: string[];
  category: string;
  successor_lei: string | null;
  successor_name: string | null;
  country: string;
}

const addr = (a: any): string =>
  [...(a?.addressLines ?? []).filter(Boolean), a?.city, a?.region ? String(a.region).replace(/^[A-Z]{2}-/, "") : null, a?.postalCode, a?.country].filter(Boolean).join(", ");

function toRec(r: any): Rec {
  const e = r.attributes.entity;
  const reg = r.attributes.registration;
  const succ = e.successorEntities?.[0] ?? e.successorEntity ?? {};
  return {
    lei: r.id,
    name: e.legalName?.name ?? "",
    entity_status: e.status ?? "",
    lei_status: reg?.status ?? "",
    jurisdiction: e.jurisdiction ?? "",
    legal_address: addr(e.legalAddress),
    hq_address: addr(e.headquartersAddress),
    registered_as: e.registeredAs ?? "",
    authority: e.registeredAt?.id ?? "",
    incorporated: e.creationDate ? String(e.creationDate).slice(0, 10) : "",
    expiration_date: e.expiration?.date ? String(e.expiration.date).slice(0, 10) : null,
    expiration_reason: e.expiration?.reason ?? null,
    next_renewal: reg?.nextRenewalDate ? String(reg.nextRenewalDate).slice(0, 10) : null,
    last_update: reg?.lastUpdateDate ? String(reg.lastUpdateDate).slice(0, 10) : null,
    other_names: (e.otherNames ?? []).map((o: any) => o.name),
    category: e.category ?? "",
    successor_lei: succ.lei ?? null,
    successor_name: succ.name ?? null,
    country: e.legalAddress?.country ?? "",
  };
}

export function createRegistry(ctx: Ctx) {
  async function gleif(url: string): Promise<any> {
    const { status, json } = await fetchJson(ctx, url, { headers: { accept: "application/vnd.api+json" } });
    if (status === 404) return null;
    if (status === 429) throw new HttpError(503, "gleif_rate_limited");
    if (status !== 200 || !json) throw new HttpError(502, "gleif_unavailable", { upstream_status: status });
    return json;
  }

  async function parent(lei: string, kind: "direct-parent" | "ultimate-parent"): Promise<{ lei: string; name: string } | null> {
    const j = await gleif(`${GLEIF}/${lei}/${kind}`).catch(() => null);
    if (!j?.data) return null;
    return { lei: j.data.id, name: j.data.attributes.entity.legalName.name };
  }

  async function search(name: string, where: Where): Promise<{ recs: Rec[]; total: number }> {
    const recs: Rec[] = [];
    let total = 0;
    for (let page = 1; page <= 3; page++) {
      const q = new URLSearchParams({ "filter[entity.legalName]": name, "page[size]": "50", "page[number]": String(page) });
      if (where.jurisdiction) q.set("filter[entity.jurisdiction]", where.jurisdiction);
      else if (where.country) q.set("filter[entity.legalAddress.country]", where.country);
      const j = await gleif(`${GLEIF}?${q}`);
      if (!j) break;
      total = j.meta?.pagination?.total ?? 0;
      recs.push(...(j.data as any[]).map(toRec));
      if (page >= (j.meta?.pagination?.lastPage ?? 1)) break;
    }
    return { recs, total };
  }

  const describe = (r: Rec) => `${r.name} (LEI ${r.lei}, ${r.jurisdiction || r.country}, ${r.entity_status === "ACTIVE" ? "active" : r.entity_status.toLowerCase()}, LEI ${r.lei_status.toLowerCase()})`;

  return async function registry(companyRaw: string, jurisdictionRaw: string): Promise<Record<string, unknown>> {
    const input = companyRaw.trim();
    if (!input) throw new HttpError(400, "missing_company");
    const where = parseJurisdiction(jurisdictionRaw);

    let rec: Rec;
    let matched: string;
    const asLei = input.toUpperCase().replace(/^LEI[:\s]*/, "");
    if (LEI_RE.test(asLei)) {
      const j = await gleif(`${GLEIF}/${asLei}`);
      if (!j?.data) throw new HttpError(404, "unknown_lei", { lei: asLei });
      rec = toRec(j.data);
      matched = "lei";
    } else {
      const { recs, total } = await search(input, where);
      const full = normName(input);
      const core = coreName(input);
      const byRegId = recs.filter((r) => r.registered_as && r.registered_as.toLowerCase() === input.toLowerCase());
      const exact = recs.filter((r) => normName(r.name) === full);
      const loose = recs.filter((r) => coreName(r.name) === core);
      const tiers: [Rec[], string][] = [[byRegId, "registration number"], [exact, "legal name"], [loose, "legal name (ignoring legal form)"]];
      const tier = tiers.find(([t]) => t.length > 0);
      if (!tier) {
        if (!recs.length) throw new HttpError(404, "company_not_found", { company: input, jurisdiction: where.label || null });
        throw new HttpError(404, "no_exact_match", {
          company: input,
          jurisdiction: where.label || null,
          note: "No registered legal name equals the query; closest names are listed, none is guessed.",
          candidates: recs.slice(0, 8).map(describe),
          total_similar: total,
        });
      }
      const [hits, how] = tier;
      if (hits.length > 1) {
        // an exact duplicate in one jurisdiction is still ambiguous; only a differing LEI status never decides it
        throw new HttpError(409, "ambiguous_company", {
          company: input,
          jurisdiction: where.label || null,
          note: "Several registered entities carry this name; give the jurisdiction (for example US-DE) or the LEI.",
          candidates: hits.slice(0, 10).map(describe),
          candidate_count: hits.length,
        });
      }
      rec = hits[0]!;
      matched = how;
    }

    if (where.country && rec.country && rec.country !== where.country) {
      throw new HttpError(409, "jurisdiction_mismatch", { company: rec.name, lei: rec.lei, asked: where.label, registered_in: rec.jurisdiction || rec.country });
    }
    if (where.jurisdiction && rec.jurisdiction && rec.jurisdiction !== where.jurisdiction) {
      throw new HttpError(409, "jurisdiction_mismatch", { company: rec.name, lei: rec.lei, asked: where.label, registered_in: rec.jurisdiction });
    }
    if (rec.entity_status !== "ACTIVE" && rec.entity_status !== "INACTIVE") {
      throw new HttpError(422, "entity_status_unknown", { company: rec.name, lei: rec.lei, entity_status: rec.entity_status || null });
    }

    const [direct, ultimate] = await Promise.all([parent(rec.lei, "direct-parent"), parent(rec.lei, "ultimate-parent")]);
    const active = rec.entity_status === "ACTIVE";

    return {
      company: input,
      legal_name: rec.name,
      registration_id: rec.lei,
      lei: rec.lei,
      active,
      entity_status: rec.entity_status,
      lei_status: rec.lei_status,
      jurisdiction: rec.jurisdiction || rec.country,
      registered_address: rec.legal_address,
      headquarters_address: rec.hq_address || null,
      incorporated: rec.incorporated || null,
      national_registration_id: rec.registered_as || null,
      registration_authority: rec.authority || null,
      entity_category: rec.category || null,
      dissolution_date: rec.expiration_date,
      dissolution_reason: rec.expiration_reason,
      successor_lei: rec.successor_lei,
      successor_name: rec.successor_name,
      lei_next_renewal: rec.next_renewal,
      lei_last_update: rec.last_update,
      direct_parent_lei: direct?.lei ?? null,
      direct_parent_name: direct?.name ?? null,
      ultimate_parent_lei: ultimate?.lei ?? null,
      ultimate_parent_name: ultimate?.name ?? null,
      matched_by: matched,
      source_url: `${GLEIF}/${rec.lei}`,
      as_of: rec.last_update ?? new Date(ctx.now()).toISOString().slice(0, 10),
    };
  };
}
