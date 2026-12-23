import { coreName, fetchJson, normName, TtlCache, type Ctx } from "./core.ts";

const SPARQL = "https://query.wikidata.org/sparql";
const UA = "Filings-miner/0.1 (public data reader)";

export interface Headcount {
  employee_count: number | null;
  as_of: string | null;
  item: string | null;
  /** why there is no number, when there is none */
  why: string | null;
}

const none = (why: string, item: string | null = null): Headcount => ({ employee_count: null, as_of: null, item, why });
const RANK_PREFERRED = "http://wikiba.se/ontology#PreferredRank";
const RANK_DEPRECATED = "http://wikiba.se/ontology#DeprecatedRank";

/**
 * Employee count (P1128) from Wikidata, for an entity pinned by an identifier it already holds: the LEI (P1278)
 * or the SEC CIK (P5531). A name is never used to pick the item. If the identifiers lead to different items, or to
 * none, there is no answer.
 */
export function createWikidata(ctx: Ctx) {
  const cache = new TtlCache<Headcount>(6 * 3600_000, ctx.now, 500);

  return async function headcount(ids: { lei?: string | null; cik?: number | null }): Promise<Headcount> {
    const lei = ids.lei && /^[A-Z0-9]{20}$/.test(ids.lei) ? ids.lei : null;
    const cik = ids.cik != null ? String(ids.cik).padStart(10, "0") : null;
    if (!lei && !cik) return none("no LEI or SEC CIK to match a Wikidata item on, and a name alone is not trusted");

    const matches = [lei ? `{ ?item wdt:P1278 "${lei}" }` : null, cik ? `{ ?item wdt:P5531 "${cik}" }` : null].filter(Boolean).join(" UNION ");
    const query = `SELECT ?item ?emp ?pit ?rank WHERE { ${matches} OPTIONAL { ?item p:P1128 ?st . ?st ps:P1128 ?emp . ?st wikibase:rank ?rank . OPTIONAL { ?st pq:P585 ?pit } } }`;
    const url = `${SPARQL}?${new URLSearchParams({ query, format: "json" })}`;
    const hit = cache.get(url);
    if (hit) return hit;

    const { status, json } = await fetchJson(ctx, url, { headers: { "user-agent": UA, accept: "application/sparql-results+json" } }).catch(() => ({ status: 0, json: null }));
    if (status !== 200 || !json?.results?.bindings) return none("Wikidata did not answer, so no headcount is given"); // not cached
    const rows: { item: string; emp: number | null; pit: string | null; rank: string }[] = json.results.bindings.map((b: any) => ({
      item: String(b.item.value).split("/").pop()!,
      emp: b.emp ? Number(b.emp.value) : null,
      pit: b.pit ? String(b.pit.value).slice(0, 10) : null,
      rank: b.rank?.value ?? "",
    }));

    let out: Headcount;
    const items = [...new Set(rows.map((r) => r.item))];
    if (items.length === 0) out = none("no Wikidata item carries this company's LEI or SEC CIK");
    else if (items.length > 1) out = none(`the LEI and CIK lead to different Wikidata items (${items.join(", ")}), so none is used`);
    else {
      const item = items[0]!;
      const today = new Date(ctx.now()).toISOString().slice(0, 10);
      const vals = rows.filter((r) => r.emp != null && Number.isFinite(r.emp) && r.emp >= 0 && r.rank !== RANK_DEPRECATED && (!r.pit || r.pit <= today));
      if (vals.length === 0) out = none(`Wikidata item ${item} matches by identifier but has no employee count (P1128)`, item);
      else {
        // newest point in time wins; a value Wikidata editors flagged preferred wins ties at that date; undated values only if nothing is dated
        const dated = vals.filter((r) => r.pit);
        const pool = dated.length ? dated : vals;
        const best = [...pool].sort((a, b) => (b.pit ?? "").localeCompare(a.pit ?? "") || Number(b.rank === RANK_PREFERRED) - Number(a.rank === RANK_PREFERRED))[0]!;
        const tied = pool.filter((r) => r.pit === best.pit && r.emp !== best.emp);
        if (tied.length && !pool.some((r) => r.pit === best.pit && r.rank === RANK_PREFERRED)) {
          out = none(`Wikidata item ${item} gives conflicting employee counts for ${best.pit ?? "an undated statement"}, so none is used`, item);
        } else out = { employee_count: Math.round(best.emp!), as_of: best.pit, item, why: best.pit ? null : "the value carries no date" };
      }
    }
    cache.set(url, out);
    return out;
  };
}

export type HeadcountFn = ReturnType<typeof createWikidata>;

// ---------------------------------------------------------------------------------------------------------------
// Company lookup: a web domain, a name (exact label match only), or an identifier -> one Wikidata item with its
// official website, industry, headquarters, parent, identifiers and employee count.
// ---------------------------------------------------------------------------------------------------------------

export interface WdCompany {
  item: string;
  label: string;
  description: string | null;
  domain: string | null;
  employee_count: number | null;
  employee_as_of: string | null;
  industry: string | null;
  headquarters: string | null;
  parent: string | null;
  lei: string | null;
  /** every LEI the item carries (a group item can list its subsidiaries' too) */
  leis: string[];
  cik: number | null;
  matched_by: string;
  alternatives: string[];
}

export interface WdLookup {
  company: WdCompany | null;
  /** plain-language account of what was tried and why there is no item, when there is none */
  note: string | null;
}

const GENERIC_TAIL = /\s(group|holdings?|international|global|worldwide|company|corporation|inc|plc|ltd|ag|sa|se|nv)$/;
const loose = (s: string): string => {
  let k = coreName(s);
  for (let i = 0; i < 3; i++) k = k.replace(GENERIC_TAIL, "");
  return k;
};

/** "https://www.NVIDIA.com/en-us/" -> "nvidia.com"; null when the text is not a bare host or URL. */
export function hostOf(raw: string): string | null {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return null;
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,})(?::\d+)?(?:[\/?#].*)?$/i);
  return m ? m[1]!.toLowerCase() : null;
}

const qids = (ids: string[]): string => ids.map((i) => `wd:${i}`).join(" ");

export function createWikidataCompany(ctx: Ctx) {
  const cache = new TtlCache<WdLookup>(6 * 3600_000, ctx.now, 500);

  async function sparql(query: string): Promise<any[] | null> {
    const url = `${SPARQL}?${new URLSearchParams({ query, format: "json" })}`;
    const { status, json } = await fetchJson(ctx, url, { headers: { "user-agent": UA, accept: "application/sparql-results+json" } }).catch(() => ({ status: 0, json: null }));
    return status === 200 && json?.results?.bindings ? json.results.bindings : null;
  }

  async function details(ids: string[], matched_by: string): Promise<WdCompany[] | null> {
    const rows = await sparql(`SELECT ?item ?itemLabel ?itemDescription ?emp ?pit ?rank ?indLabel ?hqLabel ?hqcLabel ?site ?parentLabel ?lei ?cik WHERE {
      VALUES ?item { ${qids(ids)} }
      OPTIONAL { ?item p:P1128 ?st . ?st ps:P1128 ?emp . ?st wikibase:rank ?rank . OPTIONAL { ?st pq:P585 ?pit } }
      OPTIONAL { ?item wdt:P452 ?ind } OPTIONAL { ?item wdt:P159 ?hq . OPTIONAL { ?hq wdt:P17 ?hqc } }
      OPTIONAL { ?item wdt:P856 ?site } OPTIONAL { ?item wdt:P749 ?parent } OPTIONAL { ?item wdt:P1278 ?lei } OPTIONAL { ?item wdt:P5531 ?cik }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en,mul". } } LIMIT 800`);
    if (!rows) return null;
    const today = new Date(ctx.now()).toISOString().slice(0, 10);
    const out: WdCompany[] = [];
    for (const id of ids) {
      const mine = rows.filter((r) => String(r.item.value).endsWith(`/${id}`));
      if (!mine.length) continue;
      const first = (k: string): string | null => mine.find((r) => r[k])?.[k].value ?? null;
      const all = (k: string): string[] => [...new Set(mine.filter((r) => r[k]).map((r) => String(r[k].value)))];
      const emps = mine
        .filter((r) => r.emp && r.rank?.value !== RANK_DEPRECATED)
        .map((r) => ({ emp: Number(r.emp.value), pit: r.pit ? String(r.pit.value).slice(0, 10) : null, rank: r.rank?.value ?? "" }))
        .filter((r) => Number.isFinite(r.emp) && r.emp >= 0 && (!r.pit || r.pit <= today));
      const dated = emps.filter((e) => e.pit);
      const pool = dated.length ? dated : emps;
      const best = [...pool].sort((a, b) => (b.pit ?? "").localeCompare(a.pit ?? "") || Number(b.rank === RANK_PREFERRED) - Number(a.rank === RANK_PREFERRED))[0];
      const conflict = best != null && pool.some((e) => e.pit === best.pit && e.emp !== best.emp) && !pool.some((e) => e.pit === best.pit && e.rank === RANK_PREFERRED);
      const hq = first("hqLabel");
      const sites = all("site").map((s) => hostOf(s)).filter(Boolean) as string[];
      out.push({
        item: id,
        label: first("itemLabel") ?? id,
        description: first("itemDescription"),
        domain: sites[0] ?? null,
        employee_count: best && !conflict ? Math.round(best.emp) : null,
        employee_as_of: best && !conflict ? best.pit : null,
        industry: all("indLabel").sort().slice(0, 2).join(", ") || null,
        headquarters: hq ? [hq, first("hqcLabel")].filter(Boolean).join(", ") : null,
        parent: all("parentLabel").slice(0, 2).join(", ") || null,
        lei: all("lei").length === 1 ? all("lei")[0]! : null,
        leis: all("lei"),
        cik: first("cik") ? Number(first("cik")) : null,
        matched_by,
        alternatives: [],
      });
    }
    return out;
  }

  const richness = (c: WdCompany): number => [c.domain, c.employee_count, c.industry, c.headquarters, c.parent, c.lei, c.cik].filter((v) => v != null).length;

  async function byDomain(host: string): Promise<WdLookup> {
    const forms = ["https://", "http://"].flatMap((p) => ["", "www."].flatMap((w) => ["", "/"].map((t) => `<${p}${w}${host}${t}>`)));
    const rows = await sparql(`SELECT DISTINCT ?item WHERE { VALUES ?site { ${forms.join(" ")} } ?item wdt:P856 ?site } LIMIT 5`);
    if (!rows) return { company: null, note: "Wikidata did not answer" };
    const ids = [...new Set(rows.map((r) => String(r.item.value).split("/").pop()!))];
    if (!ids.length) return { company: null, note: `no Wikidata item lists ${host} as its official website` };
    const cs = await details(ids, `official website ${host} (Wikidata P856)`);
    if (!cs?.length) return { company: null, note: "Wikidata did not answer" };
    const [best, ...rest] = [...cs].sort((a, b) => richness(b) - richness(a));
    best!.alternatives = rest.filter((c) => c.employee_count != null || c.leis.length || c.cik != null).map((c) => `${c.label} (${c.item})`); // software projects sharing a site are not other companies
    return { company: best!, note: null };
  }

  async function byName(name: string, strict: boolean): Promise<WdLookup> {
    const search = async (): Promise<any | null> => {
      const u = `https://www.wikidata.org/w/api.php?${new URLSearchParams({ action: "wbsearchentities", search: name, language: "en", type: "item", limit: "8", format: "json" })}`;
      const r = await fetchJson(ctx, u, { headers: { "user-agent": UA } }).catch(() => ({ status: 0, json: null }));
      return r.status === 200 && Array.isArray(r.json?.search) ? r.json : null;
    };
    let res = await search();
    if (!res) {
      await ctx.sleep(900);
      res = await search();
    }
    if (!res) return { company: null, note: "Wikidata search did not answer" };
    const want = strict ? coreName(name) : loose(name);
    const key = strict ? coreName : loose;
    const hits: any[] = res.search.filter((s: any) => key(String(s.label ?? "")) === want || (s.match?.type === "alias" && key(String(s.match.text ?? "")) === want));
    if (!hits.length) return { company: null, note: `no Wikidata item is labelled "${name}"` };
    const cs = await details(hits.map((h) => h.id), "exact name (Wikidata label)");
    if (!cs) return { company: null, note: "Wikidata did not answer" };
    // only items that look like an organisation (they hold at least one company property) can be a company
    const orgs = cs.filter((c) => richness(c) > 0);
    if (!orgs.length) return { company: null, note: `the Wikidata items labelled "${name}" are not companies` };
    const [best, ...rest] = [...orgs].sort((a, b) => richness(b) - richness(a));
    best!.alternatives = rest.map((c) => `${c.label}${c.description ? ` (${c.description})` : ""} [${c.item}]`);
    return { company: best!, note: null };
  }

  async function byIds(ids: { lei?: string | null; cik?: number | null }): Promise<WdLookup> {
    const lei = ids.lei && /^[A-Z0-9]{20}$/.test(ids.lei) ? ids.lei : null;
    const cik = ids.cik != null ? String(ids.cik).padStart(10, "0") : null;
    if (!lei && !cik) return { company: null, note: "no identifier to match on" };
    const m = [lei ? `{ ?item wdt:P1278 "${lei}" }` : null, cik ? `{ ?item wdt:P5531 "${cik}" }` : null].filter(Boolean).join(" UNION ");
    const rows = await sparql(`SELECT DISTINCT ?item WHERE { ${m} } LIMIT 5`);
    if (!rows) return { company: null, note: "Wikidata did not answer" };
    const found = [...new Set(rows.map((r) => String(r.item.value).split("/").pop()!))];
    if (!found.length) return { company: null, note: "no Wikidata item carries this LEI or SEC CIK" };
    if (found.length > 1) return { company: null, note: `the LEI and CIK lead to different Wikidata items (${found.join(", ")}), so none is used` };
    const cs = await details(found, "LEI or SEC CIK (Wikidata P1278 / P5531)");
    return cs?.[0] ? { company: cs[0], note: null } : { company: null, note: "Wikidata did not answer" };
  }

  return {
    domain: (host: string) => memo(`d:${host}`, () => byDomain(host)),
    name: (name: string, strict = true) => memo(`n:${strict}:${name}`, () => byName(name, strict)),
    ids: (ids: { lei?: string | null; cik?: number | null }) => memo(`i:${ids.lei}:${ids.cik}`, () => byIds(ids)),
  };

  async function memo(key: string, f: () => Promise<WdLookup>): Promise<WdLookup> {
    const hit = cache.get(key);
    if (hit) return hit;
    const r = await f();
    if (r.company || !/did not answer/.test(r.note ?? "")) cache.set(key, r);
    return r;
  }
}

export type WdCompanyFn = ReturnType<typeof createWikidataCompany>;
