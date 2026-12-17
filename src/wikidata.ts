import { fetchJson, TtlCache, type Ctx } from "./core.ts";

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
