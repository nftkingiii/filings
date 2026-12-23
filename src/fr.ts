import { coreName, fetchJson, HttpError, normName, type Ctx } from "./core.ts";

const API = "https://recherche-entreprises.api.gouv.fr/search";

export interface FrCompany {
  siren: string;
  name: string;
  active: boolean;
  created: string | null;
  closed: string | null;
  address: string | null;
  naf: string | null;
  alternatives: string[];
}

export interface FrLookup {
  company: FrCompany | null;
  /** closest names, when none is exact */
  similar: string[];
}

const label = (r: any): string => `${r.nom_raison_sociale ?? r.nom_complet} (SIREN ${r.siren}, ${r.etat_administratif === "A" ? "active" : "ceased"})`;

/** French companies from the national register (recherche-entreprises, keyless): an exact name or a 9-digit SIREN. */
export function createFrance(ctx: Ctx) {
  return async function france(raw: string): Promise<FrLookup> {
    const input = raw.trim();
    const q = /^\d{9}$/.test(input.replace(/\s/g, "")) ? input.replace(/\s/g, "") : input;
    const url = `${API}?${new URLSearchParams({ q, per_page: "10" })}`;
    let r = await fetchJson(ctx, url, { headers: { accept: "application/json" } }).catch(() => ({ status: 0, json: null as any }));
    for (let i = 0; i < 2 && (r.status === 429 || r.status === 0 || r.status >= 500); i++) {
      await ctx.sleep(1500 * (i + 1)); // the register allows about 7 requests a second
      r = await fetchJson(ctx, url, { headers: { accept: "application/json" } }).catch(() => ({ status: 0, json: null as any }));
    }
    const { status, json } = r;
    if (status === 429) throw new HttpError(503, "fr_registry_rate_limited");
    if (status !== 200 || !Array.isArray(json?.results)) throw new HttpError(502, "fr_registry_unavailable", { upstream_status: status });
    const rows: any[] = json.results;
    const bySiren = /^\d{9}$/.test(q) ? rows.filter((r) => r.siren === q) : [];
    const full = normName(input);
    const core = coreName(input);
    const names = (r: any): string[] => [r.nom_raison_sociale, r.nom_complet, String(r.nom_complet ?? "").replace(/\s*\([^)]*\)\s*$/, "")].filter(Boolean).map(String);
    const exact = rows.filter((r) => names(r).some((n) => normName(n) === full));
    const loose = rows.filter((r) => names(r).some((n) => coreName(n) === core));
    const hits = bySiren.length ? bySiren : exact.length ? exact : loose;
    if (!hits.length) return { company: null, similar: rows.slice(0, 6).map(label) };
    // several registrations under one name: the active one, then the one created first
    const [best, ...rest] = [...hits].sort((a, b) => Number(b.etat_administratif === "A") - Number(a.etat_administratif === "A") || String(a.date_creation ?? "9").localeCompare(String(b.date_creation ?? "9")));
    return {
      company: {
        siren: best.siren,
        name: best.nom_raison_sociale ?? best.nom_complet,
        active: best.etat_administratif === "A",
        created: best.date_creation ?? null,
        closed: best.date_fermeture ?? best.siege?.date_fermeture ?? null,
        address: best.siege?.adresse ?? null,
        naf: best.activite_principale ?? null,
        alternatives: rest.map(label),
      },
      similar: [],
    };
  };
}

export type FranceFn = ReturnType<typeof createFrance>;
