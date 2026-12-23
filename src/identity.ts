import { coreName, formOf, HttpError, normName, type Ctx, sameCompany, nameSpellings } from "./core.ts";
import type { Edgar } from "./edgar.ts";
import { US_STATE_CODES, type createRegistry } from "./registry.ts";
import { hostOf, type WdCompany, type WdCompanyFn } from "./wikidata.ts";

type Registry = ReturnType<typeof createRegistry>;
type Body = Record<string, unknown>;

export interface EdgarSide {
  cik: number;
  name: string;
  tickers: string[];
  exchanges: string[];
  ein: string | null;
  sic: string | null;
  sic_description: string | null;
  state_of_incorporation: string | null;
  business_address: string | null;
  website: string | null;
  entity_type: string | null;
  matched_by: string;
}

export interface Profile {
  edgar: EdgarSide | null;
  gleif: Body | null;
  /** why GLEIF is absent, when it is */
  gleif_note: string | null;
  /** the Wikidata item found from a web domain or a name, when the registries did not pin the company */
  wd: WdCompany | null;
  /** the web domain asked about, normalised */
  domain: string | null;
  /** every source consulted, in order */
  searched: string[];
  /** other entities the same words could mean */
  alternatives: string[];
  /** what was and was not established, in plain words */
  notes: string[];
}

const tidy = (s: unknown): string | null => {
  const t = typeof s === "string" ? s.trim() : "";
  return t ? t : null;
};

/** SEC EDGAR's own codes for places outside the US states (EDGAR state/country code table); an unknown code is left out, never shown raw. */
const SEC_PLACES: Record<string, string> = {
  Z4: "Canada", A0: "Alberta, Canada", A1: "British Columbia, Canada", A2: "Manitoba, Canada", A3: "New Brunswick, Canada",
  A4: "Newfoundland, Canada", A5: "Nova Scotia, Canada", A6: "Ontario, Canada", A7: "Prince Edward Island, Canada",
  A8: "Quebec, Canada", A9: "Saskatchewan, Canada", B0: "Yukon, Canada", X1: "United States", M0: "Japan", G7: "Denmark", Q8: "Norway",
};
export function secPlace(code: string | null): string | null {
  if (!code) return null;
  if (US_STATE_CODES.has(code)) return code;
  return SEC_PLACES[code] ?? null;
}

function edgarAddress(a: any): string | null {
  if (!a) return null;
  const st = tidy(a.stateOrCountry);
  const us = st != null && US_STATE_CODES.has(st);
  const place = st != null && !us ? secPlace(st) : null;
  const zip = tidy(a.zipCode);
  const parts = [a.street1, a.street2, a.city, us ? st : place, zip && !/^0+$/.test(zip) ? zip : null, us ? "US" : null].map(tidy).filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

/** "ticker AAPL", "AAPL", "Apple" -> one SEC registrant joined to its GLEIF record; each side is only used when it pins to one entity. */
/** The brand a web host stands for: "www.toyota.co.jp" -> "toyota". */
export function brandOf(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, "").split(".");
  if (parts.length > 1) parts.pop();
  if (parts.length > 1 && ["co", "com", "org", "net", "gov", "ac", "ne", "or", "edu"].includes(parts[parts.length - 1]!)) parts.pop();
  return parts[parts.length - 1] ?? host;
}
const squash = (s: string): string => normName(s).replace(/[^a-z0-9]/g, "");
/** An entity's name and a domain's brand refer to the same thing when one contains the other ("Stripe" / "stripe", "Atlas Copco" / "atlascopcogroup"). */
export function plausible(label: string, brand: string): boolean {
  const l = squash(label);
  const b = squash(brand);
  return l.length >= 3 && b.length >= 3 && (l.includes(b) || b.includes(l));
}

export function createIdentity(ctx: Ctx, edgar: Edgar, registryRaw: Registry, wikidata?: WdCompanyFn) {
  /** The registry, except that an unreachable source is reported in the result instead of ending the whole answer. */
  const registry = async (...a: Parameters<Registry>): Promise<Body> => {
    try {
      return await registryRaw(...a);
    } catch (e) {
      if (e instanceof HttpError && e.status >= 500) return { found: false, upstream_failed: true };
      throw e;
    }
  };
  async function edgarSide(input: string): Promise<(EdgarSide & { alternatives: string[] }) | null> {
    let issuer;
    try {
      issuer = await edgar.resolve(input, true);
    } catch (e) {
      // not an SEC registrant (or a bare name that is no ticker): the caller may still find it in GLEIF
      if (e instanceof HttpError && (e.code === "unknown_company" || e.code === "unknown_ticker")) return null;
      throw e;
    }
    const sub = await edgar.submissions(issuer.cik);
    if (!sub) return null;
    const ein = tidy(sub.ein);
    return {
      cik: issuer.cik,
      name: tidy(sub.name) ?? issuer.name,
      tickers: (sub.tickers?.length ? sub.tickers : issuer.tickers) as string[],
      exchanges: (sub.exchanges ?? []) as string[],
      ein: ein && /^\d{9}$/.test(ein) ? ein : null,
      sic: tidy(sub.sic),
      sic_description: tidy(sub.sicDescription),
      state_of_incorporation: secPlace(tidy(sub.stateOfIncorporation)),
      business_address: edgarAddress(sub.addresses?.business),
      website: tidy(sub.website),
      entity_type: tidy(sub.entityType),
      matched_by: issuer.matched_by,
      alternatives: issuer.alternatives ?? [],
    };
  }

  async function gleifSide(name: string, jurisdiction: string): Promise<{ rec: Body | null; note: string | null; failed?: boolean }> {
    // SEC names are short forms ("MICROSOFT CORP"); GLEIF matches on the registered spelling ("MICROSOFT CORPORATION"),
    // so the bare name is tried too. The registry accepts only an entity whose name equals the query ignoring legal form.
    // The SEC state of incorporation is a hint only: a record registered elsewhere is still found by name alone.
    // A name that carries a legal form is never retried without it: "Atlas Copco AB" must not become any "Atlas Copco" (a British Limited).
    const core = formOf(name) ? "" : coreName(name);
    const tries: [string, string][] = [[name, jurisdiction], [name, ""], [core, jurisdiction], [core, ""]];
    const seen = new Set<string>();
    for (const [n, j] of tries) {
      if (!n || seen.has(`${n}|${j}`)) continue;
      seen.add(`${n}|${j}`);
      const body = await registry(n, j, { france: false });
      if (body.upstream_failed) return { rec: null, note: "GLEIF was not reached (it did not answer after a retry), so no LEI, parent or registered address is given", failed: true };
      if (body.found === true) {
        const alts = (body.alternatives as string[] | undefined) ?? [];
        return { rec: body, note: alts.length ? `GLEIF lists ${alts.length + 1} entities with this legal name; the active one is used` : null };
      }
    }
    return { rec: null, note: "GLEIF holds no entity with this exact legal name" };
  }

  /** The page title and og:site_name of a company's own site: the name it uses for itself. */
  async function siteNames(host: string): Promise<string[]> {
    for (const url of [`https://www.${host}/`, `https://${host}/`]) {
      try {
        const res = await ctx.fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; Filings-miner/0.1)", accept: "text/html" }, signal: AbortSignal.timeout(8000), redirect: "follow" });
        if (res.status !== 200) continue;
        const html = (await res.text()).slice(0, 300_000);
        const names: string[] = [];
        const og = html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i) ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:site_name["']/i);
        if (og) names.push(og[1]!);
        const title = html.match(/<title[^>]*>([^<]{1,200})<\/title>/i)?.[1];
        if (title) {
          const parts = title.replace(/&amp;/g, "&").split(/\s[|\u2013\u2014\-:\u00b7]\s|\s*\|\s*/).map((x) => x.trim()).filter(Boolean);
          if (parts.length) names.push(parts[0]!, parts[parts.length - 1]!);
        }
        return [...new Set(names.map((n) => n.replace(/\s+/g, " ").trim()).filter((n) => n.length >= 2 && n.length <= 80))];
      } catch {
        /* unreachable site: try the next form */
      }
    }
    return [];
  }

  return async function profile(raw: string): Promise<Profile> {
    const input = raw.trim();
    if (!input) throw new HttpError(400, "missing_company");
    const searched: string[] = [];
    const notes: string[] = [];
    const host = hostOf(input);
    let gleifFailed = false;
    const out: Profile = { edgar: null, gleif: null, gleif_note: null, wd: null, domain: host, searched, alternatives: [], notes };

    // Join the registries to whatever Wikidata found: by its CIK and LEI when it holds them, else by its exact label.
    const joinFromWikidata = async (w: WdCompany): Promise<void> => {
      if (w.cik != null) {
        searched.push(`SEC EDGAR CIK ${w.cik} (from Wikidata)`);
        out.edgar = await edgarSide(String(w.cik));
      }
      // an item can list several LEIs: the one whose registered name is the item's own name is the company's
      const pick: Body[] = [];
      for (const lei of w.leis.slice(0, 4)) {
        searched.push(`GLEIF LEI ${lei} (from Wikidata)`);
        const g = await registry(lei, "", { france: false });
        if (g.upstream_failed) gleifFailed = true;
        if (g.found === true) pick.push(g);
      }
      const same = pick.filter((g) => coreName(String(g.legal_name)) === coreName(w.label) || normName(String(g.legal_name)).startsWith(normName(w.label)));
      const chosen = pick.length === 1 ? pick[0] : same.length === 1 ? same[0] : null;
      if (chosen) out.gleif = chosen;
      else if (pick.length > 1) notes.push(`Wikidata lists ${w.leis.length} LEIs on this item and none is unambiguously the company's own, so none is used`);
    };

    if (host && wikidata) {
      searched.push(`Wikidata items whose official website (P856) is ${host}`);
      const brand = brandOf(host);
      let w = await wikidata.domain(host);
      if (w.company && !plausible(w.company.label, brand)) {
        // a subsidiary or product page can carry the parent's site as its own: its name must resemble the domain's
        notes.push(`the Wikidata item that lists ${host} as its website, "${w.company.label}", does not resemble the domain's name, so it is not used`);
        w = { company: null, note: null };
      }
      if (w.company) {
        out.wd = w.company;
        out.alternatives = w.company.alternatives;
      } else {
        notes.push(w.note ?? "Wikidata has no item for this domain");
        searched.push(`the name ${host} uses for itself (its home page title)`);
        // "Atlas Copco Group Homepage": the full title, then the title with trailing words dropped (never below two words)
        const variants: string[] = [];
        for (const n of await siteNames(host)) {
          const words = n.split(" ");
          variants.push(n);
          for (let k = words.length - 1; k >= Math.min(2, words.length); k--) variants.push(words.slice(0, k).join(" "));
        }
        const deadline = performance.now() + 20_000; // a slow Wikidata must not hold the answer past the caller's patience
        variants.push(brand.charAt(0).toUpperCase() + brand.slice(1)); // last resort: the brand in the domain
        for (const n of [...new Set(variants)]) {
          if (performance.now() > deadline) {
            notes.push("the search of Wikidata by the site's own name was stopped after 20 seconds");
            break;
          }
          searched.push(`Wikidata item labelled "${n}"`);
          const byName = await wikidata.name(n, false);
          if (byName.company && plausible(byName.company.label, brand)) {
            out.wd = { ...byName.company, matched_by: `the site's own name "${n}", then the exact Wikidata label` };
            out.alternatives = byName.company.alternatives;
            if (byName.company.domain && byName.company.domain !== host) notes.push(`its Wikidata official website is ${byName.company.domain}, not ${host}`);
            break;
          }
        }
      }
      if (out.wd) await joinFromWikidata(out.wd);
      if (!out.wd) {
        // the registries by the bare brand in the domain, only when it equals a registered name exactly
        searched.push(`SEC EDGAR and GLEIF for the name "${brand}"`);
        const e = await edgarSide(brand);
        if (e && coreName(e.name) === coreName(brand)) out.edgar = e;
      }
    } else if (host && !wikidata) {
      notes.push("web domains are not searched without Wikidata");
    } else {
      searched.push("SEC EDGAR company_tickers.json");
      const e = await edgarSide(input);
      out.edgar = e;
      if (e) out.alternatives = e.alternatives;
      searched.push("GLEIF legal-name search");
      if (e) {
        const st = e.state_of_incorporation;
        const g = await gleifSide(e.name, st && US_STATE_CODES.has(st) ? `US-${st}` : "");
        out.gleif = g.rec;
        out.gleif_note = g.rec ? g.note : g.note;
        if (g.failed) gleifFailed = true;
      } else {
        const g = await gleifSide(input, "");
        out.gleif = g.rec;
        out.gleif_note = g.note;
        if (g.failed) gleifFailed = true;
        if (!g.rec) {
          if (wikidata) {
            searched.push(`Wikidata item labelled "${input}" (private companies and subsidiaries)`);
            const w = await wikidata.name(input, true);
            if (w.company) {
              out.wd = w.company;
              out.alternatives = w.company.alternatives;
              await joinFromWikidata(w.company);
            } else notes.push(w.note ?? "Wikidata has no matching item");
          }
          if (!out.wd) {
            searched.push("French national company register (recherche-entreprises)");
            const g2 = await registry(input, "");
            if (g2.upstream_failed) gleifFailed = true;
            if (g2.found === true) out.gleif = g2;
          }
        } else if (g.note) out.alternatives = (g.rec.alternatives as string[] | undefined) ?? [];
      }
    }
    if (out.gleif && out.edgar && normName(String(out.gleif.legal_name)) !== normName(out.edgar.name) && coreName(String(out.gleif.legal_name)) !== coreName(out.edgar.name)) {
      // two different names: never merge two possibly different companies
      out.gleif_note = "the GLEIF record's name does not match the SEC registrant";
      out.gleif = null;
    }
    if (gleifFailed) notes.push("GLEIF was not reached, so what follows comes from the other sources only");
    // 502 only when every source failed: GLEIF was unreachable and nothing else identified the company
    if (gleifFailed && !out.edgar && !out.gleif && !out.wd) throw new HttpError(502, "source_unreachable", { source: "api.gleif.org" });
    return out;
  };
}

export type IdentityFn = ReturnType<typeof createIdentity>;
