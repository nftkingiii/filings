import { coreName, fetchJson, HttpError, normName, type Ctx, sameCompany, nameSpellings } from "./core.ts";
import { createFrance, type FrCompany } from "./fr.ts";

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
  "ivory coast": "CI", france: "FR", "french republic": "FR", turkey: "TR", vietnam: "VN", taiwan: "TW",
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
    // one retry: GLEIF sometimes stalls or answers 5xx for a second under load, then recovers
    let r = await fetchJson(ctx, url, { headers: { accept: "application/vnd.api+json" } }).catch((e) => e as HttpError);
    if (r instanceof HttpError || r.status === 429 || r.status >= 500) {
      await ctx.sleep(700);
      r = await fetchJson(ctx, url, { headers: { accept: "application/vnd.api+json" } }).catch((e) => e as HttpError);
    }
    if (r instanceof HttpError) throw r;
    const { status, json } = r;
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

  async function search(name: string, where: Where, key = "filter[entity.legalName]"): Promise<{ recs: Rec[]; total: number }> {
    const recs: Rec[] = [];
    let total = 0;
    for (let page = 1; page <= 3; page++) {
      const q = new URLSearchParams({ [key]: name, "page[size]": "50", "page[number]": String(page) });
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

  const describe = (r: Rec) => `${r.name} (LEI ${r.lei}, ${r.jurisdiction || r.country}, ${r.entity_status === "ACTIVE" ? "active" : (r.entity_status || "status unknown").toLowerCase()}, LEI ${r.lei_status.toLowerCase()})`;

  const france = createFrance(ctx);
  const notFound = (input: string, where: Where, searched: string[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    found: false,
    company: input,
    legal_name: null,
    registration_id: null,
    active: null,
    jurisdiction: where.label || null,
    registered_address: null,
    incorporated: null,
    searched,
    ...extra,
    as_of: new Date(ctx.now()).toISOString().slice(0, 10),
  });

  return async function registry(companyRaw: string, jurisdictionRaw: string, opts: { france?: boolean } = {}): Promise<Record<string, unknown>> {
    let input = companyRaw.trim();
    if (!input) throw new HttpError(400, "missing_company");
    // "(Luxembourg)" after a name is a jurisdiction hint, not part of the legal name
    let hint = jurisdictionRaw;
    const paren = input.match(/^(.*\S)\s*\(([^()]+)\)\s*$/);
    if (paren && !LEI_RE.test(input.toUpperCase())) {
      input = paren[1]!.trim();
      if (!hint.trim()) hint = paren[2]!.trim();
    }
    let where: Where;
    let jurisdictionNote: string | null = null;
    try {
      where = parseJurisdiction(hint);
    } catch {
      where = { country: null, jurisdiction: null, label: "" };
      jurisdictionNote = `the jurisdiction "${jurisdictionRaw}" is not one this registry recognises, so entities in every jurisdiction were considered`;
    }

    let rec: Rec;
    let matched: string;
    let alternatives: string[] = [];
    const searched: string[] = [];
    const asLei = input.toUpperCase().replace(/^LEI[:\s]*/, "");
    if (LEI_RE.test(asLei)) {
      searched.push(`GLEIF LEI ${asLei}`);
      const j = await gleif(`${GLEIF}/${asLei}`);
      if (!j?.data) return notFound(input, where, searched, { note: `GLEIF holds no record for LEI ${asLei}.` });
      rec = toRec(j.data);
      matched = "lei";
    } else {
      searched.push(`GLEIF legal-name search${where.label ? ` in ${where.label}` : " worldwide"}`);
      // GLEIF matches the registered spelling ("Siemens Aktiengesellschaft"), so the other spellings of the legal form are tried
      // until one yields a record whose name is the same company's; a different company's name never counts.
      let { recs, total } = await search(input, where);
      const full = normName(input);
      const namesOf = (r: Rec): string[] => [r.name, ...r.other_names];
      const hasHit = (rs: Rec[]): boolean => rs.some((r) => namesOf(r).some((n) => normName(n) === full || sameCompany(n, input)) || (r.registered_as ?? "").toLowerCase() === input.toLowerCase());
      if (!hasHit(recs)) {
        for (const alt of nameSpellings(input).filter((n) => n !== input).slice(0, 3)) {
          searched.push(`GLEIF legal-name search for "${alt}"`);
          const more = await search(alt, where);
          recs = [...recs, ...more.recs.filter((m) => !recs.some((r) => r.lei === m.lei))];
          total = Math.max(total, more.total);
          if (hasHit(recs)) break;
        }
      }
      if (!hasHit(recs)) {
        // a company registered under a native-script name is found through the other names GLEIF holds (transliterations, English names)
        searched.push(`GLEIF full-text search (legal and other names) for "${input}"`);
        const ft = await search(input, where, "filter[fulltext]").catch(() => ({ recs: [] as Rec[], total: 0 }));
        recs = [...recs, ...ft.recs.filter((m) => !recs.some((r) => r.lei === m.lei))];
        total = Math.max(total, ft.total);
      }
      if (!hasHit(recs) && (where.country || where.jurisdiction)) {
        // the company may be registered elsewhere than the caller thinks: look worldwide, and say so if it is found there
        searched.push(`GLEIF legal-name search worldwide, in case it is registered outside ${where.label}`);
        const any = await search(input, { country: null, jurisdiction: null, label: "" }).catch(() => ({ recs: [] as Rec[], total: 0 }));
        recs = [...recs, ...any.recs.filter((m) => !recs.some((r) => r.lei === m.lei))];
      }
      const byRegId = recs.filter((r) => r.registered_as && r.registered_as.toLowerCase() === input.toLowerCase());
      const exact = recs.filter((r) => normName(r.name) === full || r.other_names.some((n) => normName(n) === full));
      const loose = recs.filter((r) => namesOf(r).some((n) => sameCompany(n, input)));
      const tiers: [Rec[], string][] = [[byRegId, "registration number"], [exact, "legal name"], [loose, "legal name (ignoring legal form)"]];
      const tier = tiers.find(([t]) => t.length > 0);
      if (!tier) {
        // not an LEI holder: France publishes every company in its national register
        if (opts.france !== false && (where.country === "FR" || !where.country)) {
          searched.push("French national company register (recherche-entreprises)");
          let frFailed = false;
          const fr = await france(input).catch(() => {
            frFailed = true;
            return null;
          });
          if (fr?.company) return frenchBody(ctx, input, fr.company, jurisdictionNote);
          const similar = [...recs.slice(0, 6).map(describe), ...(fr?.similar ?? [])];
          return notFound(input, where, searched, {
            note: frFailed
              ? "GLEIF holds no entity with this name and the French national register did not answer, so nothing is known about it."
              : similar.length
              ? "No registered legal name equals the query, so no record is given; the closest registered names are listed."
              : "No registry searched holds an entity with this name.",
            candidates: similar,
            total_similar: total,
            jurisdiction_note: jurisdictionNote,
          });
        }
        return notFound(input, where, searched, {
          note: recs.length ? "No registered legal name equals the query, so no record is given; the closest registered names are listed." : "GLEIF holds no entity with this name in that jurisdiction.",
          candidates: recs.slice(0, 8).map(describe),
          total_similar: total,
          jurisdiction_note: jurisdictionNote,
        });
      }
      const [hits, how] = tier;
      // several entities with one legal name: the active one with a current LEI is answered, the others are named
      const rank = (r: Rec): number => Number(r.entity_status === "ACTIVE") * 2 + Number(r.lei_status === "ISSUED");
      let ordered = [...hits].sort((a, b) => rank(b) - rank(a));
      if (ordered.length > 1 && how.startsWith("legal name (ignoring")) {
        // several entities answer to the bare name ("Atlas Copco" is a Swedish AB and a British Limited): the group parent is the company
        const top = ordered.slice(0, 6);
        const ups = await Promise.all(top.map((r) => parent(r.lei, "ultimate-parent")));
        const parents = new Set(ups.map((u) => u?.lei).filter(Boolean));
        const roots = top.filter((r) => parents.has(r.lei));
        if (roots.length >= 1) ordered = [...roots, ...ordered.filter((r) => !roots.includes(r))];
        else {
          const noParent = top.filter((r, i) => ups[i] == null);
          if (noParent.length === 1) ordered = [noParent[0]!, ...ordered.filter((r) => r !== noParent[0])];
        }
      }
      rec = ordered[0]!;
      // a duplicate or annulled LEI of the same entity is not a second company
      alternatives = ordered.slice(1, 9).filter((r) => !/DUPLICATE|ANNULLED/.test(r.lei_status)).map(describe);
      matched = how;
    }

    let jurisdictionMismatch: string | null = null;
    if ((where.country && rec.country && rec.country !== where.country) || (where.jurisdiction && rec.jurisdiction && rec.jurisdiction !== where.jurisdiction)) {
      jurisdictionMismatch = `asked for ${where.label} but the record is registered in ${rec.jurisdiction || rec.country}`;
    }

    const [direct, ultimate] = await Promise.all([parent(rec.lei, "direct-parent"), parent(rec.lei, "ultimate-parent")]);
    const active = rec.entity_status === "ACTIVE";

    return {
      found: true,
      company: input,
      legal_name: rec.name,
      registration_id: rec.lei,
      lei: rec.lei,
      active,
      entity_status: rec.entity_status || "UNKNOWN",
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
      alternatives,
      jurisdiction_note: jurisdictionMismatch ?? jurisdictionNote,
      source_url: `${GLEIF}/${rec.lei}`,
      as_of: rec.last_update ?? new Date(ctx.now()).toISOString().slice(0, 10),
    };
  };
}

function frenchBody(ctx: Ctx, input: string, c: FrCompany, jurisdictionNote: string | null): Record<string, unknown> {
  return {
    found: true,
    company: input,
    legal_name: c.name,
    registration_id: c.siren,
    lei: null,
    active: c.active,
    entity_status: c.active ? "ACTIVE" : "CEASED",
    lei_status: null,
    jurisdiction: "FR",
    registered_address: c.address,
    incorporated: c.created,
    national_registration_id: c.siren,
    registration_authority: "Registre national des entreprises (INSEE / INPI), France",
    dissolution_date: c.closed,
    dissolution_reason: c.active ? null : "ceased activity (etat administratif C)",
    main_activity_naf: c.naf,
    direct_parent_name: null,
    ultimate_parent_name: null,
    matched_by: "name in the French national register",
    alternatives: c.alternatives,
    jurisdiction_note: jurisdictionNote,
    source_url: `https://annuaire-entreprises.data.gouv.fr/entreprise/${c.siren}`,
    as_of: new Date(ctx.now()).toISOString().slice(0, 10),
  };
}
