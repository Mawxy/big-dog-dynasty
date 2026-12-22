const cache = new Map<string, Promise<unknown>>();
// Cache-bust key: the data version (meta.updated), set once meta.json loads.
// Fetches made before then (leagues.json, meta.json itself) carry no ?v= and
// ride GitHub Pages' short max-age — at most ~10 minutes stale, fine for data
// that refreshes weekly. A per-build id was deliberately dropped: it
// invalidated every JSON URL on all ~30 daily deploys, most of which shipped
// no new site data at all.
let ver = "";
export function setVersion(v: string) { ver = v; }

/**
 * THE HARD-REFRESH NONCE.
 *
 * `?v=` busts a JSON URL when the DATA VERSION changes, which is exactly right
 * for the normal case and no help at all in the case the More screen's refresh
 * exists for: meta.json itself carries no `?v=` — it is what supplies the
 * version — so it rides GitHub Pages' short max-age, and a reader whose browser
 * is holding a ten-minute-old meta.json sees the whole board pinned to the
 * version inside it. Reloading the page does not fix that; the browser serves
 * the same cached copy to the new page.
 *
 * So the button reloads with a nonce in the page URL and this appends it to
 * EVERY fetch, meta.json included. One nonce for the life of that page load, so
 * the board is internally consistent — a second nonce mid-session would let two
 * files come from two different deploys.
 */
let bust = "";
export function setBust(b: string) { bust = b; }

/** the nonce a hard refresh puts in the URL, and where the boot reads it from */
export const BUST_PARAM = "r";

/** Reload with a fresh nonce, having dropped anything the browser is storing.
 *  `replace`, not `assign`: a refresh is not a place in the reader's history. */
export async function hardRefresh() {
  // No service worker ships today, but a stale one from an older deploy would
  // outlive every other measure here — it answers fetches before the network
  // does. Cheap to clear, and fatal to miss.
  try {
    const regs = await navigator.serviceWorker?.getRegistrations?.() ?? [];
    await Promise.all(regs.map(r => r.unregister()));
  } catch { /* unsupported, or blocked in a private window */ }
  try {
    const keys = await caches.keys();
    await Promise.all(keys.map(k => caches.delete(k)));
  } catch { /* same */ }
  const u = new URL(window.location.href);
  u.searchParams.set(BUST_PARAM, Date.now().toString(36));
  window.location.replace(u.toString());
}

/**
 * THE FILES THE SERVER SAID ARE NOT THERE, kept so the answer is asked for once.
 *
 * A failed fetch is evicted (below) so the next caller makes a real request.
 * That is right for a request that never arrived and wrong for a 404, which IS
 * the answer: the season in progress has no bracket.json for fourteen weeks,
 * and nine separate readers ask for it (usePlayoffs, useDraftOrder,
 * teamHonors, postseason, weekpoints, the Team tabs, League twice). Each one
 * arriving after the last had settled bought its own round trip and its own
 * red line in the console, on every screen, all season.
 *
 * So a NotFound stays cached and every later caller inherits it. The board is
 * already pinned to one data version per page load, so a file missing from it
 * is missing until the reload that would also change the version.
 *
 * `forgetMissing` is the way back for the one case where a 404 is NOT the
 * answer: a Pages deploy swapping the artifact mid-request can 404 a file that
 * exists. Every retry path calls it first — `retry()` below, the boot screen's
 * Try again, and `RetryScope` (beta/ui.tsx) — so "Try again" is still a real
 * second request.
 */
const missing = new Set<string>();
export function forgetMissing() {
  for (const p of missing) cache.delete(p);
  missing.clear();
}

/** fetch JSON once per path per page load (cache-busted by data version).
 *  A failed fetch is evicted so the next caller retries rather than inheriting
 *  the cached rejection for the life of the page; a file the server says does
 *  not exist is the exception, kept until `forgetMissing`. */
export function j<T>(path: string): Promise<T> {
  if (!cache.has(path)) {
    const q = new URLSearchParams();
    if (ver) q.set("v", ver);
    // the nonce goes on EVERY file, including the ones fetched before the
    // version is known — those are the stale ones a hard refresh is for
    if (bust) q.set(BUST_PARAM, bust);
    const qs = q.toString();
    const sep = path.includes("?") ? "&" : "?";
    const p = fetch(qs ? `${path}${sep}${qs}` : path).then(r => {
      // The dev server answers a missing path with index.html and a 200, so
      // an HTML body is the same "no such file" a 404 is on Pages.
      if (r.status === 404 || (r.headers.get("content-type") ?? "").includes("text/html"))
        throw new NotFound(`no such file: ${path}`);
      if (!r.ok) throw new Error(`failed to load ${path}`);
      return r.json();
    });
    p.catch(e => {
      // only if this promise is still the one on file: a forgetMissing() and a
      // fresh request in between must not be evicted by the old rejection
      if (cache.get(path) !== p) return;
      if (e instanceof NotFound) missing.add(path); else cache.delete(path);
    });
    cache.set(path, p);
  }
  return cache.get(path) as Promise<T>;
}

/** The server says the file does not exist — as opposed to a request that
 *  failed to arrive. Only the first is ever a normal answer. */
export class NotFound extends Error {}

/**
 * `fallback` for a file that is LEGITIMATELY ABSENT, and only for that: the
 * season in progress has no bracket.json or winshare.json yet. Anything else
 * — a dropped connection, a deploy swapping the artifact mid-request —
 * rejects, so an index built from it fails and is rebuilt on the next ask
 * instead of standing as an empty one for the life of the page.
 */
export function orAbsent<T, F>(p: Promise<T>, fallback: F): Promise<T | F> {
  return p.catch(e => { if (e instanceof NotFound) return fallback; throw e; });
}

/** values.json refreshes daily on its own schedule — bust by date, not data version */
export function jDaily<T>(path: string): Promise<T> {
  return j<T>(`${path}?d=${new Date().toISOString().slice(0, 10)}`);
}

/**
 * Retry a fetch that had no business failing.
 *
 * Only the BOOT files use this — leagues.json, meta.json, players_min.json.
 * Those three always exist, so a failure is transient by definition: a flaky
 * connection, or a Pages deploy swapping the artifact underneath a reader
 * mid-request. One such blip used to dead-end the whole app on the boot error
 * screen with no way out but a manual reload.
 *
 * Deliberately NOT wired into `j()` itself. Everywhere else a failed fetch is
 * routine and expected — a player with no shard, a season with no odds.json or
 * absence.json — and retrying those would multiply every expected 404, which is
 * the exact cost `jl()`'s layout fallback was deleted to stop paying.
 *
 * Each attempt is a real request: `j()` evicts a rejected promise from the
 * cache, and a 404 it would otherwise keep is dropped here first, so the retry
 * doesn't inherit the same rejection.
 */
export async function retry<T>(fn: () => Promise<T>, tries = 3, delay = 400): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      // a boot file always exists, so its 404 is a deploy mid-swap, not an answer
      forgetMissing();
      if (i >= tries) throw e;
      // linear, not exponential: the whole budget is 1.2s. This runs in front
      // of a blank page, so a reader is watching it.
      await new Promise(r => setTimeout(r, delay * i));
    }
  }
}

/**
 * Where this league's data lives: `data/leagues/<key>/`. Set once at boot from
 * the resolved league, before the first league-scoped fetch.
 */
let leagueBase = "";
export function setLeagueBase(key: string) {
  leagueBase = `data/leagues/${key}/`;
}

/**
 * Fetch a LEAGUE-SCOPED file by name, e.g. `jl("meta.json")` or
 * `jl("2025/teams.json")`.
 *
 * There is no longer a fallback to the flat `data/<name>` layout. It existed to
 * make moving the files a reversible change; the migration is done (every
 * league file lives under data/leagues/<key>/) and the retry was pure cost —
 * it DOUBLED every expected 404, and expected 404s are routine here: a player
 * with no shard, a season with no odds.json or absence.json. Each one bought a
 * second round trip and a second red line in the console before the caller's
 * own `.catch` ran.
 *
 * Global files — values.json, the crawl corpora — are NOT fetched through this;
 * they use `j()` directly, because they belong to no league.
 */
export function jl<T>(name: string): Promise<T> {
  return j<T>(`${leagueBase}${name}`);
}

/** jl + the daily cache-bust, for league files on the values schedule */
export function jlDaily<T>(name: string): Promise<T> {
  return j<T>(`${leagueBase}${name}?d=${new Date().toISOString().slice(0, 10)}`);
}

/**
 * THE CACHE KEY the whole-league index loaders share — honors, career,
 * teamHonors, records, postseason, winshare, weekpoints, usage.
 *
 * Each of those builds one index per page load behind a module-level promise.
 * That promise used to be keyed on NOTHING, so the first caller's `seasons`
 * won for the life of the page: League asks `useTeamHonors(played)` and the
 * franchise page asks `useTeamHonors(meta.seasons)`, and whichever mounted
 * first decided what the other got. The same hole would have served the
 * previous league's index across a league switch that did not re-boot the app.
 *
 * So the key is the resolved data base — which is the league — plus the season
 * list. The underlying files are still fetched once each by `j()`, so a second
 * key costs a rebuild of the index and not a byte of network.
 */
export const indexKey = (seasons: readonly string[]) =>
  `${leagueBase}|${seasons.join(",")}`;
