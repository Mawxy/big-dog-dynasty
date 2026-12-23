import {
  lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode,
} from "react";
import {
  Navigate, Route, Routes, useLocation, useNavigate, useNavigationType, useParams,
} from "react-router-dom";
import type { Drafts, Team as TeamT } from "../lib/types";
import { useJson } from "../lib/useJson";
import { useLeagueCaps } from "../lib/caps";
import { rookieDraftRecorded } from "../lib/seasons";
import { ShellContext, classicToBeta, isRid, leagueSeg, useLeague } from "../lib/context";
import { IdentityContext, useIdentityState } from "../lib/identity";
import { rosterSeasonOf } from "../lib/league";
import ErrorBoundary from "../components/ErrorBoundary";
import QuickJump from "../components/QuickJump";
import { RetryScope, Sheet, SheetRow, useBetaPath } from "./ui";
import {
  LiveThemeContext, applyLiveTheme, readLiveTheme, writeLiveTheme, type LiveThemeId,
} from "./liveTheme";
import { Icon } from "./mobile/icons";
import League from "./screens/League";
import Team from "./screens/Team";
import Claim from "./screens/Claim";
import Players from "./screens/Players";
/* Eager, like Players and for the same reason: it is the same board and it
   shares that screen's stylesheet, so lazy-loading it would split one design
   across two chunks and flash an unstyled table on the first visit. */
import Teams from "./screens/Teams";
import Trade from "./screens/Trade";
import More from "./screens/More";
import RecordBook from "./screens/RecordBook";
import Movers from "./screens/Movers";
import Trends from "./screens/Trends";
import PlayerTrades from "./screens/PlayerTrades";
import TeamTransactions from "./screens/TeamTransactions";
import Transactions from "./screens/Transactions";
import TradeDetail from "./screens/TradeDetail";
import Recaps from "./screens/Recaps";
import "./beta.css";
/* the board's visual layer, after the base sheet it refines. Static, not a
   chunk of its own: it is the only interface, so the shell ships with it */
import "./mobile/mobile.css";

/* The deep destinations More points at are the classic board's views, mounted
   INSIDE this shell rather than linked out to. They are prop-compatible as they
   stand, and keeping them here is what stops a tap on "Drafts" silently
   dropping the reader out of the beta shell with no bottom bar and no way back. They are
   desktop-shaped, which is honest: they are the "everything else" bucket, not
   redesigned surfaces. */
const Player = lazy(() => import("../views/Player"));
const Draft = lazy(() => import("../views/Draft"));
const DraftDetail = lazy(() => import("../views/DraftDetail"));
const Seasons = lazy(() => import("./screens/Seasons"));
const PlayoffMachine = lazy(() => import("./screens/PlayoffMachine"));
/* the lineup builder's defense grid (Max, 2026-09-30); lazy like Seasons, so
   its stylesheet and heat math ride their own chunk */
const Defenses = lazy(() => import("./screens/Defenses"));
const History = lazy(() => import("../views/History"));
/* THE INDEX PAGES AND THE OWNER-KEYED FRANCHISE PAGE (Max, 2026-11-04): they
   lived only on the classic board, and retiring it moved them in here, mounted
   the same way Draft and History are, so DVI/CVI's derivation and a redraft
   league's franchise page are still one tap away. */
const Dvi = lazy(() => import("../views/Dvi"));
const Cvi = lazy(() => import("../views/Cvi"));
const FranchisePage = lazy(() => import("../components/FranchisePage"));
const Insights = lazy(() => import("../views/Insights"));

/**
 * The five destinations, in thumb order. Draft is a SEASONAL sixth — see
 * `draftPending` below.
 *
 * My Team leads: the reader is a manager before he is a spectator, and the
 * question a phone gets asked most is about his own roster. League holds an
 * explicit `league` segment rather than riding the index, which is what frees
 * the index to answer "who is reading" instead — see the redirect below.
 */
const TABS = [
  { id: "team", label: "My Team" },
  { id: "league", label: "League" },
  { id: "players", label: "Players" },
  { id: "trade", label: "Trade" },
  { id: "more", label: "More" },
];

/** Which tab owns a destination that isn't itself a tab, so the bar always
 *  answers "where am I". Transactions is a More destination (Max, 2026-11-12):
 *  the ledger left the Trade tab, and More is where its row lives. */
const HUB_OF: Record<string, string> = {
  player: "players", claim: "team", drafts: "more", seasons: "more",
  history: "more", insights: "more", teams: "more", defenses: "more",
  transactions: "more",
  playoffs: "league", recaps: "league",
};

/** the desktop rail put away (Max, 2026-12-23), remembered per device */
const RAIL_KEY = "warboard.v3.rail";
function readRailOff(): boolean {
  try { return window.localStorage.getItem(RAIL_KEY) === "off"; } catch { return false; }
}
function writeRailOff(off: boolean) {
  try { window.localStorage.setItem(RAIL_KEY, off ? "off" : "on"); } catch { /* private mode */ }
}

/**
 * THE SHELL, wrapped in the one thing above it: a retry key.
 *
 * `useJson` re-fetches on a path change and at no other time, so nothing inside
 * can re-run its own failed fetch. `RetryScope` remounts this whole subtree
 * instead — `lib/data.ts` evicts rejected promises, so the remount issues real
 * second requests — and every `DataError` on every screen drives it. It has to
 * sit OUTSIDE the board because the board's own `teams.json` (identity, the
 * Team tab, More) is one of the fetches that can drop.
 */
export default function BetaShell() {
  const { league } = useLeague();
  const base = `/${leagueSeg(league)}`;
  const shell = useMemo(() => ({ base }), [base]);
  return (
    <LiveThemes>
      <ShellContext.Provider value={shell}>
        <RetryScope><BetaBoard base={base} /></RetryScope>
      </ShellContext.Provider>
    </LiveThemes>
  );
}

/**
 * THE LIVE BOARD'S APPEARANCE (beta/liveTheme.ts). The attribute is set before
 * paint and removed on the way out. Original sets nothing.
 */
function LiveThemes({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<LiveThemeId>(readLiveTheme);
  useLayoutEffect(() => {
    applyLiveTheme(theme);
    return () => applyLiveTheme(null);
  }, [theme]);
  const value = useMemo(() => ({
    theme,
    setTheme: (t: LiveThemeId) => { writeLiveTheme(t); setThemeState(t); },
  }), [theme]);
  return <LiveThemeContext.Provider value={value}>{children}</LiveThemeContext.Provider>;
}

function BetaBoard({ base }: { base: string }) {
  const { meta, league, leagues } = useLeague();
  const loc = useLocation();
  const nav = useNavigate();
  const navType = useNavigationType();
  const rosterSeason = rosterSeasonOf(league);

  // The address names a DIFFERENT registered league, as Back does after the
  // league switch: every league file was fetched under the loaded one, so boot
  // again, the way the classic Shell does. It cannot loop: the reload resolves
  // to the requested league and the segment then matches.
  const urlLeague = loc.pathname.split("/")[1] ?? "";
  const otherLeague = leagues.leagues.some(
    l => l.key !== league.key && (l.key === urlLeague || l.alias === urlLeague));
  useEffect(() => {
    if (otherLeague) window.location.reload();
  }, [otherLeague]);

  // The rosters, hoisted: identity derives from them (a manager name IS a
  // Sleeper username), and both the Team screen and More want the same array.
  const teamsQ = useJson<TeamT[]>(`${rosterSeason}/teams.json`);
  const teams = teamsQ.data;
  const identity = useIdentityState(league.key, teams);

  // `base` is the shell's address: the bare league.
  // The segment after it — "" only on the index, which is a redirect. The
  // league's own segment is not always the alias: a numeric-key address opens
  // the same league, so it is stripped by position, not by matching the alias.
  const seg = loc.pathname.split("/").filter(Boolean)[1] ?? "";

  /* ---- the index is a REDIRECT, not a screen ----------------------------
     A reader who has claimed a franchise opens on his own roster; one who has
     not opens on the league, because a My Team tab with nothing to point at is
     a claim prompt wearing a screen's clothes.

     The claim derives from teams.json (lib/identity), so while a username is
     set and that file has not landed the answer is not yet KNOWN — deciding
     then sends a claimed reader to League and, because the redirect replaces,
     leaves him there with no back step to undo it. One paint of the loading
     line is the honest version. A manual claim needs no file and resolves
     immediately, which is why the wait is conditioned on the derivation.

     A FAILED FETCH IS AN ANSWER, not a longer wait. Without the error term this
     waits on a file that is never coming and the index route paints "Loading…"
     for the life of the page — a dead end with no screen, no bar affordance and
     nothing to retry. Unresolved is unresolved: the redirect runs, lands on
     League, and League states the failure with a Try again of its own. */
  const identityPending =
    identity.user != null && identity.rid == null && !teams && !teamsQ.error;
  const indexTo = `${base}/${identity.rid != null ? "team" : "league"}`;

  /* A NEW SCREEN STARTS AT THE TOP; A CHANGE ON THE SAME SCREEN STAYS PUT.
     `navType` was a dependency, so this also ran when only the navigation
     TYPE changed: arrive by Back, a reload or the root redirect (POP or
     REPLACE), then push a query on the same screen (a scope, a filter chip,
     a week span) and the type flipped to PUSH and the page jumped to the
     top, once. Read through a ref, the type decides without triggering. */
  const navRef = useRef(navType);
  navRef.current = navType;
  useEffect(() => {
    if (navRef.current === "PUSH") window.scrollTo(0, 0);
  }, [loc.pathname]);

  /* ---- the bar hides on scroll-down and returns on scroll-up ------------
     Decision #5's other half: the bar costs 54px of a 667px screen, which is a
     row and a half of a standings table. It comes back on the first upward
     flick, so it is never more than one gesture away. */
  const [barAway, setBarAway] = useState(false);
  /* BACK TO TOP (Max, 2026-11-12): a floating button once the reader is more
     than a screen or so down a long board. One listener, the bar's own. On a
     desktop it stays up while that is true; on a phone it rides the tab bar,
     gone on the way down and back on the first upward flick, so it is never
     sitting on a table's last column while the table is being read. */
  const [far, setFar] = useState(false);
  const lastY = useRef(0);
  useEffect(() => {
    const onScroll = () => {
      const y = window.scrollY;
      setFar(y > 700);
      const dy = y - lastY.current;
      // a threshold, so a jittery thumb doesn't strobe the bar
      if (Math.abs(dy) > 6) {
        setBarAway(dy > 0 && y > 80);
        lastY.current = y;
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // a tab change must never leave the bar hidden
  useEffect(() => { setBarAway(false); lastY.current = window.scrollY; }, [loc.pathname]);

  /* ---- the seasonal sixth slot ------------------------------------------
     OPEN QUESTION in the redesign: the exact trigger and window. This is the
     data-driven reading — the Draft tab appears while the roster season's
     rookie draft has not yet been recorded, and disappears the moment it has.
     That is a fact the pipeline states rather than a month boundary, and it
     ties the promotion to the countdown the Drafts row already shows. What it
     does NOT yet encode is a lead time: it promotes the day the previous
     season's data lands, not four weeks out.

     ONE BOOLEAN, AND NOT AT ANY PRICE. drafts.json is 218 KB and this shell
     downloaded it on EVERY mount, in every league, to answer whether a sixth
     tab should be on the bar. `draft_analysis.py` writes it for the default
     league only, so in Pineapple Pizza the request was 218 KB of 404 for a
     question whose answer is "no rookie draft, ever" — a redraft league has no
     rookie class. Gated on the capability, and the test itself is
     `lib/seasons.rookieDraftRecorded`, which is the same expression `More`'s
     Drafts row and `currentPickClass` read, so the tab, the row and the trade
     machine's calendar cannot disagree. (A startup draft is not a rookie
     class; the old inline test counted one.) */
  const caps = useLeagueCaps();
  const drafts = useJson<Drafts>(caps.drafts ? "drafts.json" : null).data;
  const draftPending = useMemo(
    () => caps.drafts && drafts != null && !rookieDraftRecorded(drafts, rosterSeason),
    [caps.drafts, drafts, rosterSeason]);

  const tabs = draftPending
    ? [...TABS.slice(0, 4), { id: "drafts", label: "Draft", dot: true }, TABS[4]]
    : TABS;

  /* ---- which tab is lit --------------------------------------------------
     WHILE THE SIXTH TAB IS UP, DRAFTS IS A TAB. `HUB_OF` maps drafts -> more,
     which is right for the eleven months a year the Draft tab is not there and
     wrong for the weeks it is: on /drafts the bar lit both "Draft" (the tab
     itself) and "More" (its hub), which is two answers to "where am I". So the
     tab list is consulted BEFORE the hub table, and the tab list is the one
     that grew a sixth entry. */
  const active = tabs.some(t => t.id === seg) ? seg : HUB_OF[seg] ?? "";

  /* THE RAIL COLLAPSES, DESKTOP ONLY (Max, 2026-12-23), and the page takes its
     width. The class means nothing under 900px, so a phone keeps its tab bar
     whatever a wider window on the same device last chose. */
  const [railOff, setRailOff] = useState(readRailOff);
  const toggleRail = () => { writeRailOff(!railOff); setRailOff(!railOff); };

  const [sheet, setSheet] = useState(false);
  /* The masthead has two states, and this is the second one: searching. Held
     here rather than inside MastSearch because it is the WHOLE bar that changes
     — the league name and the tag step aside for the field — and a component
     cannot restyle its own siblings. */
  const [finding, setFinding] = useState(false);
  // a screen change closes the field, for the same reason it un-hides the bar
  useEffect(() => { setFinding(false); }, [loc.pathname]);
  // Long-press the League tab opens the switcher from anywhere — the bonus path
  // the redesign names. A pointer held for 500ms, canceled by movement or
  // release, so it never fights an ordinary tap.
  const holdTimer = useRef<number | null>(null);
  // Set when the hold actually fired. A long press still ends in a `click`, so
  // without this the gesture both opened the sheet and navigated to League —
  // which reads as the sheet having a screen behind it that the reader did not
  // ask for, and is plainly wrong the moment a second league exists.
  const held = useRef(false);
  const cancelHold = () => {
    if (holdTimer.current != null) { window.clearTimeout(holdTimer.current); holdTimer.current = null; }
  };
  const holdAt = useRef({ x: 0, y: 0 });
  const startHold = (e: React.PointerEvent) => {
    held.current = false;
    holdAt.current = { x: e.clientX, y: e.clientY };
    holdTimer.current = window.setTimeout(() => { held.current = true; setSheet(true); }, 500);
  };
  // A held finger jitters, so a bare pointermove cancel would make the gesture
  // impossible; 10px is the slop every platform's own long-press allows.
  const moveHold = (e: React.PointerEvent) => {
    if (holdTimer.current == null) return;
    const { x, y } = holdAt.current;
    if (Math.abs(e.clientX - x) + Math.abs(e.clientY - y) > 10) cancelHold();
  };

  const onLeague = active === "league";
  // where ← Back goes when there is nothing behind it: this screen's hub
  const hub = `${base}${active ? `/${active}` : ""}`;
  // a screen below a tab gets an on-screen way back (the player page carries
  // its own)
  const showBack = !tabs.some(t => t.id === seg) && seg !== "" && seg !== "player";

  return (
    <IdentityContext.Provider value={identity}>
      {/* ONE INTERFACE (Max, 2026-11-17): the mobile-first UI is the board.
          The previous look and its switch are gone. `mf` stays on the root
          because every rule in mobile.css is scoped under `.v3.mf`. */}
      <div className={`v3 mf${railOff ? " norail" : ""}`}>
        <header className={`v3-mast${finding ? " finding" : ""}`}>
          {/* In the bar rather than on the rail, so the control that hides the
              rail is also the one that brings it back. */}
          <button type="button" className="mf-rail" onClick={toggleRail}
            aria-expanded={!railOff} aria-controls="v3-rail"
            aria-label={railOff ? "Show sidebar" : "Hide sidebar"}
            title={railOff ? "Show sidebar" : "Hide sidebar"}>
            <Icon id="rail" />
          </button>
          {/* THE BACK STEP lives IN the bar, where a thumb already expects
              it. Every screen below a tab needs an on-screen way back: an iOS
              web clip has no browser chrome at all. The player page is the
              exception, it carries its own ← Back in the split rail, and two
              of them on one screen is a question about which one is real.
              ON A SHARED DEEP LINK THERE IS NO BACK: the router's history
              index is 0, so nav(-1) leaves the board or does nothing. The hub
              is the step up the reader wanted. */}
          {showBack && (
            <a className="mf-back" href={`#${hub}`} aria-label="Back"
              onClick={e => {
                e.preventDefault();
                if (window.history.state?.idx === 0) nav(hub); else nav(-1);
              }}><Icon id="back" /></a>
          )}
          {/* The league name is on every screen. On the League tab it is the
              switcher (decision #6 — the sheet IS the user level, which is what
              lets the whole user-home screen be deleted); everywhere else it is
              a plain label, because a control that re-contexts the entire app
              should not be sitting under the reader's thumb on the Trade
              screen. */}
          {onLeague ? (
            <button className="lg" onClick={() => setSheet(true)}
              aria-haspopup="dialog" aria-expanded={sheet}>
              {league.name}<span className="caret">▾</span>
            </button>
          ) : (
            <span className="lg flat">{league.name}</span>
          )}
          <span className="tag">WAR Board</span>
          <MastSearch open={finding} onToggle={setFinding} />
        </header>

        <main>
          <ErrorBoundary resetKey={loc.pathname}>
            <Suspense fallback={<div className="empty">Loading…</div>}>
              <Routes>
                <Route index element={identityPending
                  ? <div className="empty">Loading…</div>
                  : <Navigate replace to={indexTo} />} />
                <Route path="league" element={<League />} />
                <Route path="team" element={<Team />} />
                <Route path="team/:rid" element={<TeamRoute />} />
                <Route path="team/:rid/transactions" element={<TeamTransactions />} />
                <Route path="claim" element={<Claim />} />
                <Route path="players" element={<Players />} />
                {/* THE SAME BOARD, ONE GRAIN UP. It sits under More rather
                    than beside Players in the tab bar: the bar holds five and
                    a franchise leaderboard is a thing a reader opens weekly,
                    not daily. HUB_OF lights More while it is open. */}
                <Route path="teams" element={<Teams />} />
                {/* the leaderboard's old address, and the lens segment it
                    carried. Players is one board with its own controls now, so
                    the scope has nowhere to land and is dropped rather than
                    translated into a filter it no longer has. */}
                <Route path="rankings" element={<Navigate replace to={`${base}/players`} />} />
                <Route path="rankings/:scope" element={<Navigate replace to={`${base}/players`} />} />
                <Route path="trade" element={<Trade />} />
                <Route path="trade/:id" element={<TradeDetail />} />
                {/* TRANSACTIONS (Max, 2026-11-12): every trade and roster move,
                    on a page of its own. The ledger was Trade's History scope;
                    its old address lands here, and so does `trade?scope=history`
                    (Trade redirects that itself, filters and all). */}
                <Route path="transactions" element={<Transactions />} />
                <Route path="ledger" element={<Navigate replace to={`${base}/transactions`} />} />
                <Route path="more" element={<More />} />
                {/* the mover hub, and the whole of one module: value | dynasty | market */}
                <Route path="trends" element={<Trends />} />
                <Route path="defenses" element={<Defenses />} />
                <Route path="movers/:kind" element={<Movers />} />
                <Route path="player/:pid" element={<PlayerRoute />} />
                {/* every trade he was in this window — the player page shows three */}
                <Route path="player/:pid/trades" element={<PlayerTrades />} />
                <Route path="drafts" element={<Draft />} />
                <Route path="drafts/:sub" element={<Draft />} />
                <Route path="drafts/history/:season" element={<DraftDetailRoute />} />
                {/* SEASONS IS A BETA SCREEN NOW (Max, 2026-09-15): the week
                    floor, rebuilt on League's own modules. /seasons alone is
                    the roster season's newest played week. */}
                <Route path="seasons" element={<Seasons />} />
                <Route path="seasons/:season" element={<Seasons />} />
                <Route path="seasons/:season/:wk" element={<Seasons />} />
                <Route path="seasons/:season/:wk/:mid" element={<Seasons />} />
                <Route path="history" element={<History />} />
                <Route path="records" element={<RecordBook />} />
                {/* the weekly recap archive; /recaps/<id> opens that one */}
                <Route path="recaps" element={<Recaps />} />
                {/* lock any remaining game, watch the odds and seeding move */}
                <Route path="playoffs" element={<PlayoffMachine />} />
                <Route path="recaps/:id" element={<Recaps />} />
                <Route path="insights" element={<Insights />} />
                <Route path="dvi" element={<Dvi />} />
                <Route path="cvi" element={<Cvi />} />
                {/* an owner-keyed (redraft) franchise; a roster id redirects
                    to the Team screen, which reads that shape */}
                <Route path="franchise/:fkey" element={<FranchiseRoute base={base} />} />
                <Route path="franchise/:fkey/:tab" element={<FranchiseRoute base={base} />} />
                {/* THE CLASSIC BOARD'S OLD BARE ADDRESSES. Every link shared
                    before 2026-09-02 named a classic view at /<league>/<view>;
                    the views this shell has no screen of that name for forward
                    to the matching one, path and query intact. */}
                {CLASSIC_ONLY.map(seg => (
                  <Route key={seg} path={`${seg}/*`} element={<ToBeta base={base} />} />
                ))}
                <Route path="*" element={<Navigate to={base} replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>

        <nav id="v3-rail" className={`v3-nav${barAway ? " away" : ""}`} aria-label="Sections">
          <div className="railtop">{meta.league}<b>WAR Board</b></div>
          {tabs.map(t => {
            const to = `${base}/${t.id}`;
            const on = active === t.id;
            return (
              <a key={t.id} href={`#${to}`} className={on ? "on" : ""}
                onClick={e => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  cancelHold();
                  // only the tab that was held can owe a swallowed click. A long
                  // press that ends off the tab, or without a click at all (a
                  // touch long-press often has none), leaves `held` set, and the
                  // next tap on any other tab was eaten by it.
                  if (t.id === "league" && held.current) { held.current = false; return; }
                  nav(to);
                }}
                onPointerDown={t.id === "league" ? startHold : undefined}
                onPointerUp={cancelHold} onPointerLeave={cancelHold}
                onPointerCancel={cancelHold} onPointerMove={moveHold}
                onContextMenu={t.id === "league" ? e => e.preventDefault() : undefined}>
                <Icon id={t.id} />
                {t.label}
                {"dot" in t && t.dot && <span className="dot" />}
              </a>
            );
          })}
          {/* On desktop the rail exposes More's contents rather than making a
              mouse open a menu. Hidden on a phone by beta.css. */}
          <div className="railgrp desk">Explore</div>
          {/* THE QUICK HITS (Max, 2026-09-08): Seasons, Drafts, Teams, Trends,
              then the Ledger. History and Insights are off the rail — History's
              contents live under League's History scope now, and Insights is
              the written outlook, which the Team page carries per franchise.
              Both keep their routes, so a bookmark still lands. */}
          {[
            { id: "seasons", label: "Seasons", to: `${base}/seasons` },
            /* A QUICK HIT GOES SOMEWHERE (2026-12-22). In a league the
               pipeline does not build these for, three of the six landed on
               "No draft data yet." / "Not published": the rail offered them
               at full strength and each was a dead end. `show` leaves out a
               destination this league has nothing in; More still lists every
               row with its "Not published" state, which is the place that
               explains what a league does and does not carry. */
            { id: "drafts", label: "Drafts", to: `${base}/drafts`, show: caps.drafts },
            { id: "teams", label: "Teams", to: `${base}/teams` },
            /* Trends lights for its hub AND for the Movers screens under it —
               they are one destination with three floors (Max, 2026-09-08). */
            { id: "trends", label: "Trends", to: `${base}/trends`, lit: ["trends", "movers"], show: caps.indices || caps.market },
            /* the lineup builder's defense grid (Max, 2026-09-30) */
            { id: "defenses", label: "Defenses", to: `${base}/defenses`, show: caps.dvp },
            /* the ledger's place in Explore, under the name of the page it
               became: every trade and roster move (Max, 2026-11-12) */
            { id: "transactions", label: "Transactions", to: `${base}/transactions` },
          ].filter(x => !("show" in x) || x.show).map(x => (
            <a key={x.id} className={`sub desk${(("lit" in x ? x.lit : [x.id]) as string[]).includes(seg ?? "") ? " on" : ""}`}
              href={`#${x.to}`}
              onClick={e => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault(); nav(x.to);
              }}>{x.label}</a>
          ))}
        </nav>

        {/* Directly after the tab bar: the phone rule that hides it with the
            bar is an adjacent-sibling one (mobile.css `.mf-top`). */}
        <button type="button" className={`mf-top${far ? " show" : ""}`}
          aria-label="Back to top" aria-hidden={!far} tabIndex={far ? 0 : -1}
          onClick={() => window.scrollTo({
            top: 0,
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          })}>
          <Icon id="up" />
        </button>

        {sheet && <LeagueSheet onClose={() => setSheet(false)} />}
      </div>
    </IdentityContext.Provider>
  );
}

/* ---- the masthead's typeahead -------------------------------------------- */

/**
 * QUICKJUMP, PHONE-SHAPED.
 *
 * The typeahead is components/QuickJump — the classic board's, mounted rather
 * than reimplemented, so a name resolves identically on both shells and there is
 * one list to fix when it is wrong.
 *
 * What it cannot be here is resident. Its field asks for 170px and this masthead
 * is 42px tall carrying a league name and a tag, so on a phone the field is
 * REVEALED: the Search button swaps the bar's contents for the field and Close
 * swaps them back (the name and tag are hidden by beta.css off the `.finding`
 * class, since a component cannot restyle its siblings). At the desktop rail's
 * width the button is hidden and the field is simply there — the same component
 * either way, so the shell never has two search boxes.
 *
 * The control is the WORD "Search", not a magnifier. The board has no icon
 * library and is not getting one for this, and the ⌕ glyph that would avoid one
 * is missing from most of the stack's faces — a tofu box is worse than a label.
 */
function MastSearch({ open, onToggle }: {
  open: boolean; onToggle: (v: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);
  // QuickJump owns its field, so the reveal focuses it through the DOM rather
  // than through an API it does not have. Revealing a field the reader then
  // has to tap is half a control.
  // AND CLOSING GIVES FOCUS BACK. On a phone the field is hidden again when
  // the search closes, and the focus it held fell to <body>: the next Tab
  // started from the top of the page. It returns to the button that opened
  // it (where that button is on screen; a desktop draws the field itself).
  useEffect(() => {
    if (open) box.current?.querySelector("input")?.focus();
    else if (wasOpen.current && btn.current?.offsetParent) btn.current.focus();
    wasOpen.current = open;
  }, [open]);
  // QuickJump builds the classic board's addresses; rebasing them here is what
  // keeps a jump inside this shell. Franchise pages live at team/:rid in it.
  const bp = useBetaPath();
  const path = useCallback((p: string) => {
    const fkey = /^\/franchise\/([^/]+)$/.exec(p)?.[1];
    /* A FRANCHISE KEY IS NOT ALWAYS A ROSTER ID: a roster_id in a dynasty
       league, the owner's Sleeper user_id in a redraft one. classicToBeta
       sends the first to /team/<rid> and keeps the second on the in-shell
       franchise page, which reads either shape. */
    return bp(fkey != null ? classicToBeta(p) : p);
  }, [bp]);
  return (
    // Escape bubbles up from the input (QuickJump closes its list and lets the
    // event through), so one press closes the list and the field together.
    <div className={`v3-find${open ? " open" : ""}`}
      onKeyDown={e => { if (e.key === "Escape") onToggle(false); }}>
      <div className="findbox" ref={box}><QuickJump path={path} /></div>
      <button type="button" className="findbtn" ref={btn}
        aria-expanded={open} aria-label={open ? "Close search" : "Search"}
        onClick={() => onToggle(!open)}>
        <Icon id={open ? "close" : "search"} size={22} />
      </button>
    </div>
  );
}

/* ---- the league switcher ------------------------------------------------- */

/**
 * The Instagram pattern: the whole user level, as a sheet.
 *
 * There is no user-home screen anywhere in the beta shell, and this is why — a screen whose
 * only job is "pick a league" is a level of navigation that a sheet deletes.
 *
 * Switching league RELOADS. Every league-scoped file was already fetched under
 * the loaded league's base (see lib/data.ts), so re-pointing the router without
 * re-booting would render one league's name over another league's figures. The
 * reload cannot loop: it resolves to the requested key, which then matches.
 */
function LeagueSheet({ onClose }: { onClose: () => void }) {
  const { league, leagues } = useLeague();
  return (
    <Sheet label="Switch league" title="Your leagues" onClose={onClose}>
      {leagues.leagues.map(l => {
        const on = l.key === league.key;
        return (
          <SheetRow key={l.key} on={on} mark={on ? "Here" : undefined}
            name={l.name}
            meta={`${l.seasons[0]}–${l.seasons[l.seasons.length - 1]} · ${l.members.length} managers`}
            onClick={() => {
              if (on) { onClose(); return; }
              window.location.hash = `/${l.alias || l.key}`;
              window.location.reload();
            }} />
        );
      })}
      {/* The future door. Cross-league screens (my week everywhere, exposure)
          are parked, and so is the walk-up path that would let a visitor load
          a league this deploy has never built. Both land on this row, so it
          is present and honestly disabled rather than absent — absent is what
          makes a reader assume the product cannot do it. */}
      <SheetRow disabled name="All leagues" meta="Cross-league views — not built yet" />
      <SheetRow disabled name="Add a league by username"
        meta="Needs the in-browser engine — parked" />
    </Sheet>
  );
}

/* ---- route wrappers ------------------------------------------------------ */

/** key={rid} so switching franchise resets the screen's lens and scroll */
function TeamRoute() {
  const rid = useParams().rid;
  return <Team key={rid} />;
}

/** key={pid} — the classic board's Player reuses its component otherwise, and a
 *  shard that 404s leaves the previous player's projection on screen */
function PlayerRoute() {
  const pid = useParams().pid!;
  return <Player key={pid} pid={pid} />;
}

function DraftDetailRoute() {
  const season = useParams().season!;
  return <DraftDetail key={season} />;
}

function FranchiseRoute({ base }: { base: string }) {
  const { players } = useLeague();
  const p = useParams();
  const fkey = p.fkey ?? "";
  if (isRid(fkey)) return <Navigate replace to={`${base}/team/${fkey}`} />;
  return <FranchisePage key={fkey} fkey={fkey} players={players} tab={p.tab} />;
}

/** classic first segments with no beta screen of that name: their old bare
 *  addresses forward to the matching screen. `teams` and `playoffs` are here
 *  AND have screens — the exact routes outrank these splats, so /teams is the
 *  leaderboard and /teams/2025 that year's season. */
const CLASSIC_ONLY = [
  "home", "stats", "value", "teams", "standings", "weekly", "draft",
  "trades", "playoffs",
];

function ToBeta({ base }: { base: string }) {
  const loc = useLocation();
  // strip the league segment by position, key or alias alike
  const rest = loc.pathname.split("/").slice(2).join("/");
  return <Navigate replace to={`${base}${classicToBeta(`/${rest}${loc.search}`)}`} />;
}
