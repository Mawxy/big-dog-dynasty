import {
  Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useReducer,
  useRef, useState, type Dispatch, type ReactNode, type SetStateAction,
} from "react";
import { useNavigate } from "react-router-dom";
import { useShellBase } from "../lib/context";
import { forgetMissing } from "../lib/data";
import { fmtWar2, sgnWar2, WAR_DP_BETA } from "../lib/stats";

/* ---- WAR figures, at this shell's precision ------------------------------
   TWO DECIMALS, not the classic board's three (Max, 2026-09-02): "1.35", not
   "1.346". On a phone the third digit is noise a mono column has to pay width
   for, and nobody in the league reads WAR to a thousandth. Every beta screen
   imports these from here; the pair itself lives in lib/stats now, because the
   Draft pages (mounted in both shells) read at the same precision. */
export { WAR_DP_BETA };
/** a WAR figure, unsigned, at two places */
export const fmtWar = fmtWar2;
/** a WAR figure, signed with a true minus glyph, at two places */
export const sgnWar = sgnWar2;

/**
 * An in-app path inside the beta shell: `betaPath("/team")` -> `/big-dog/team`.
 * Every beta internal link goes through this.
 */
export function useBetaPath() {
  const base = useShellBase();
  return useCallback((p: string) => `${base}${p.startsWith("/") ? p : `/${p}`}`, [base]);
}

/**
 * ← BACK, AS A CONTROL WITH SOMEWHERE TO GO (2026-12-22).
 *
 * The player and franchise pages carry their own Back in the rail (the bar
 * shows none there, so it is the only one), and it was a `<span onClick>`: no
 * role, not in the tab order, no key handler, so a keyboard could not leave
 * either page by it. It also only ever called `nav(-1)`, which on a shared
 * deep link has nowhere to go: the router's history index is 0, so the tap
 * did nothing in an iOS web clip and left the site in a browser tab. The bar's
 * own back step already handles that case (BetaShell); this is the same rule
 * for the screens that draw their own. `fallback` is a shell path, the step
 * up the reader wanted.
 */
export function BackButton({ fallback, className = "", children = "← Back" }: {
  fallback: string; className?: string; children?: ReactNode;
}) {
  const nav = useNavigate();
  const path = useBetaPath();
  return (
    <button type="button" className={`rail-back ${className}`.trim()}
      onClick={() => { if (window.history.state?.idx === 0) nav(path(fallback)); else nav(-1); }}>
      {children}
    </button>
  );
}

/**
 * The beta shell's row and band vocabulary.
 *
 * These are deliberately NOT built on components/DataTable. That table is a
 * desktop object: it owns column groups, hidden-column collapsing, per-row
 * drawers and a ten-column budget, none of which survive contact with a 375px
 * screen. The beta shell's tables are four columns wide, have no drawers at all (rows
 * navigate — decision #11's corollary) and stack their identity cell, so
 * reusing DataTable would have meant configuring away everything it does.
 *
 * What IS shared is the design language: the tokens, the spine, the band, the
 * figure strip, tabular numerals, zero radius. Those come from style.css.
 */

/* ---- bands -------------------------------------------------------------- */

/** A section band. Same anatomy as the classic board's — label left, note
 *  right — so a screen reads as one product across the two shells. */
export function Band({ label, note, right, total }: {
  label: ReactNode;
  /** the methodology note: what the figures under this band are measured
   *  against. Say it here or the table has to say it in a column header. */
  note?: ReactNode;
  /** a control, when the band is also the section's affordance */
  right?: ReactNode;
  /** THE BAND'S OWN TOTAL, in the accent, beside the label.
   *
   *  A grouped table's total belongs on the band rather than in a footer row:
   *  a footer sits below a list whose length varies, so on a phone it is
   *  usually off-screen while the reader is looking at the group it totals.
   *  Declared as a prop rather than composed into `label` because three screens
   *  were about to write `<span style={{ color: "var(--acc)" }}>` inline, and
   *  the accent has to be spendable in one place to stay one accent. */
  total?: ReactNode;
}) {
  return (
    <div className="band">
      <span className="band-label">
        {label}
        {total != null && <span className="band-total">{total}</span>}
      </span>
      {/* a control AND a note share the right edge — note first, control
          last, so the way out of a module sits where the eye ends the line.
          `right || …`, not `??`: a caller's `cond && <button/>` is `false`
          when the control is off, and `false ?? note` is `false`, so the
          note vanished with the control (the record book's "Team seasons"). */}
      {right && note
        ? <span className="band-side"><span className="band-note">{note}</span>{right}</span>
        : right || (note ? <span className="band-note">{note}</span> : null)}
    </div>
  );
}

/* ---- figure strip ------------------------------------------------------- */

export interface Figure {
  key: string;
  label: string;
  value: ReactNode;
  /** the sub-label under the figure — a name, a qualifier, a second total */
  sub?: ReactNode;
  /** in-app path; makes the cell a link. "Each figure taps through." */
  to?: string;
  /** the screen's ONE headline figure, if it has one on this strip */
  acc?: boolean;
}

/**
 * The thin figure band. Scrolls sideways on a phone rather than wrapping —
 * see beta.css. Cells with a `to` are anchors, so they are keyboard-reachable and
 * open in a new tab on a modifier click; cells without are plain divs, because
 * a div that looks tappable and is not is worse than one that never did.
 */
export function Strip({ figures }: { figures: Figure[] }) {
  const nav = useNavigate();
  return (
    <div className="v3strip">
      {figures.map(f => {
        const body = (
          <>
            <div className="k">{f.label}</div>
            <div className={`v${f.acc ? " acc" : ""}`}>{f.value}</div>
            {f.sub != null && <div className="s">{f.sub}</div>}
          </>
        );
        return f.to
          ? <a key={f.key} className="cell" href={`#${f.to}`}
            onClick={e => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault(); nav(f.to!);
            }}>{body}</a>
          : <div key={f.key} className="cell">{body}</div>;
      })}
    </div>
  );
}

/* ---- row parts ---------------------------------------------------------- */

/** Em dash, in decorative ink. NEVER a zero: a figure that hasn't happened and
 *  a figure that came back empty are different facts. */
export const NUL = <span className="nul">—</span>;

/**
 * The rank spine cell: a 3px bar colored by position or status, the ordinal,
 * and optionally the movement since the comparison point.
 *
 * `top` marks the figure in the accent — a leader, or a team above the
 * playoff cutline.
 */
export function Spine({ color, rank, top, move }: {
  /** POSITION COLOR GOES HERE, never on the name. A colored name is a link
   *  affordance on every other row of the site, and four position hues fighting
   *  one accent is four accents. Optional: a board with no positional dimension
   *  (standings, franchises) takes the inactive rule and still gets the 3px
   *  column, so every beta table has the same left edge. */
  color?: string;
  rank: ReactNode; top?: boolean;
  /** signed rank movement; positive is upward. Rendered ▲2 / ▼1, never
   *  colored — direction is the claim, and green would make it a verdict. */
  move?: number | null;
}) {
  return (
    <td className="sp">
      <span className="spine" style={{ background: color ?? "var(--rule-2)" }} />
      <span className={`rank${top ? " top" : ""}`}>{rank}</span>
      {move != null && move !== 0 &&
        <span className="mv">{move > 0 ? "▲" : "▼"}{Math.abs(move)}</span>}
    </td>
  );
}

/**
 * The same 3px spine, OUTSIDE a table.
 *
 * The baskets on the Trade screen and the asset picker are flex rows, not table
 * rows, and both were carrying `style={{ flex: "0 0 3px", alignSelf: "stretch" }}`
 * written out by hand — three copies of a rule, none of which the design system
 * could change. The color still arrives as a value (POS_COLOR is data, not a
 * class), but the geometry is now the stylesheet's.
 */
export function PosSpine({ color }: { color?: string }) {
  return <span className="v3spine" style={{ background: color ?? "var(--rule-2)" }} />;
}

/**
 * The stacked identity cell — line 1 the name, line 2 `TEAM · POS-rank · tags`.
 *
 * Always two lines, even when the sub-line is thin, so a column of these has
 * one height and the eye tracks straight down the names.
 */
/* LINE 1 IS THE NAME AND NOTHING ELSE (Max, 2026-09-03).
 *
 * The honor marks were briefly rendered here beside it, sharing the line under a
 * flex that let the name shrink and never the marks. On a 390px phone that ate
 * the column: Christian McCaffrey with four tiers and three ×N counts rendered
 * as "C.". A name is the row's handle — it is how a reader finds the row they
 * came for — and nothing gets to take width from it. The marks moved to the
 * sub-line, which is short by construction and has the slack.
 *
 * The one exception is `mark`, and it is DESKTOP ONLY (Max, 2026-09-09): the
 * all-time standings put a franchise's honor marks beside its name, where a
 * 900px+ row has the width to spare. `.idc-m` is display:none under 900px, so
 * the phone rule above still holds — line 1 is the name and nothing else. */
export function IdCell({ name, sub, tags, to, mark }: {
  name: ReactNode; sub?: ReactNode;
  /** honor marks beside the name — rendered only at desktop widths */
  mark?: ReactNode;
  /** SLOT TAGS — FLX, SFLX, TAXI, IR — on the sub-line, after `sub`.
   *
   *  Passed structurally rather than joined into `sub` by the caller, because a
   *  tag is not affiliation: it takes the condensed face, uppercase and tracked,
   *  so it reads as a label rather than as part of the club name beside it, and
   *  IR takes --warn. Every caller that joined them into that string with " · "
   *  was silently rendering them as body text.
   *
   *  A tag whose text repeats the position rank beside it (QB in the QB slot)
   *  is the caller's to omit — this renders what it is given. */
  tags?: IdTag[];
  /** where the NAME goes, when that differs from where the row goes. Null is
   *  "there is no page for this subject" — the name renders as plain text. */
  to?: string | null;
}) {
  const nav = useNavigate();
  return (
    <td className="idc t">
      <div className="idc-n">
        {to
          ? <a href={`#${to}`} onClick={e => {
            e.stopPropagation();
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault(); nav(to);
          }}>{name}</a>
          : name}
        {mark != null && <span className="idc-m">{mark}</span>}
      </div>
      <div className="idc-s">{subLine(sub, tags)}</div>
    </td>
  );
}

/** a slot tag on the identity sub-line. `ir` is the one tone that is not
 *  decorative ink — injured reserve is a fact about availability, and --warn
 *  is the token that already says "caution" everywhere else on the board. */
export type IdTag = string | { label: string; tone?: "ir" };

/** the sub-line's contents, shared by the table cell and the flex-row form */
function subLine(sub: ReactNode, tags?: IdTag[]): ReactNode {
  // The non-breaking space is load-bearing: an empty sub-line still has to
  // occupy a line, or a row with no affiliation collapses to 30px and breaks
  // the column's rhythm.
  if (!tags?.length) return sub ?? " ";
  return (
    <>
      {sub}
      {tags.map((t, i) => {
        const label = typeof t === "string" ? t : t.label;
        const tone = typeof t === "string" ? undefined : t.tone;
        return (
          <span key={`${label}-${i}`}>
            {(sub != null || i > 0) ? " · " : null}
            <span className={`tg${tone ? ` ${tone}` : ""}`}>{label}</span>
          </span>
        );
      })}
    </>
  );
}

/**
 * THE SAME STACKED IDENTITY, outside a table.
 *
 * Decision #11 says "stacked identity cells, always", and "always" has to
 * survive leaving a `<table>`: the Trade baskets, the asset picker and the
 * switcher sheet are all flex rows, and each grew its own two-line block with
 * its own type ramp — `.v3-side .asset .n1` at 13px, `.v3-pick .prow .n1` at
 * 13.5px, `.v3-sheet .lrow .nm` at 15px. Three sizes for one object, and a
 * player who looked like a different kind of thing on each of three screens.
 *
 * This renders the identical `.idc-n` / `.idc-s` pair the table cell does.
 */
export function IdLines({ name, sub, tags }: {
  name: ReactNode; sub?: ReactNode; tags?: IdTag[];
}) {
  return (
    <span className="v3id">
      <span className="idc-n">{name}</span>
      <span className="idc-s">{subLine(sub, tags)}</span>
    </span>
  );
}

/**
 * A tappable row.
 *
 * A `<tr>` cannot be a `<button>`, so this is the same contract the classic
 * board's clickable rows carry: role, tabIndex, and Enter/Space, so the row is
 * operable from a keyboard as well as a thumb.
 *
 * WITH NEITHER `to` NOR `onTap` IT IS A PLAIN ROW (2026-09-21), not a button
 * that does nothing. The all-time tables have rows for franchises that are no
 * longer in the league — there is no page to send a reader to, and the beta
 * shell's franchise page is keyed by the ROSTER season's slot, so linking them
 * anyway opens whoever holds that slot today. A row that announces itself to a
 * screen reader as a button and then swallows the press is worse than a row
 * that never offered.
 */
export function TapRow({ to, onTap, className = "", children }: {
  /** where the row goes. Rows navigate; there are no drawers on a phone.
   *  Null / undefined means this row has no destination. */
  to?: string | null;
  onTap?: () => void;
  className?: string; children: ReactNode;
}) {
  const nav = useNavigate();
  const fire = onTap ?? (to ? () => nav(to) : null);
  // `.v3row` is `.tap` less the affordances: the same 44px thumb rhythm, so a
  // linked row and an unlinked one in the same table are the same height, but
  // no cursor, no hover fill and no focus ring
  if (!fire) return <tr className={`v3row ${className}`.trim()}>{children}</tr>;
  return (
    <tr className={`tap ${className}`} role="button" tabIndex={0}
      onClick={fire}
      onKeyDown={e => {
        // the row's own keys only. The name inside it is a link with its own
        // destination, and its Enter bubbled here, was cancelled and fired
        // the row instead, so by keyboard the player page behind a name on
        // Players or Teams could not be opened at all.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fire(); }
      }}>
      {children}
    </tr>
  );
}

/* ---- rows of one height -------------------------------------------------- */

/**
 * EVERY ROW AS TALL AS THE TALLEST (Max, 2026-11-12).
 *
 * A table whose names WRAP rather than ellipsise has rows of whatever height
 * each name happens to need, and a board of ragged rows is harder to scan than
 * one that is uniformly a line taller. So the table is measured: the tallest
 * body row sets `--rowh` on the table, and the stylesheet gives every row that
 * height. A table with no wrapped name measures its ordinary row and nothing
 * changes.
 *
 * Measured, not computed, because where a name wraps depends on the width the
 * figures leave it, which changes with the viewport, the sort and the font
 * that actually loaded. It runs after every render of the caller (twelve rows,
 * one read), again when the table's width changes, and once more when the web
 * fonts land. Drawer rows are not measured: they are not rows of the board.
 *
 * Returns the ref to hang on the <table>; the height rule lives with the
 * table's own class (teams.css `.tmx-wrap`).
 */
export function useEvenRows() {
  const ref = useRef<HTMLTableElement>(null);
  useLayoutEffect(() => {
    const tbl = ref.current;
    if (!tbl) return;
    let live = true;
    const fit = () => {
      if (!live) return;
      tbl.style.removeProperty("--rowh");
      let h = 0;
      tbl.querySelectorAll<HTMLElement>("tbody > tr.tap, tbody > tr.v3row").forEach(tr => {
        h = Math.max(h, tr.getBoundingClientRect().height);
      });
      if (h) tbl.style.setProperty("--rowh", `${Math.ceil(h)}px`);
    };
    fit();
    let w = tbl.clientWidth;
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (tbl.clientWidth === w) return;
      w = tbl.clientWidth;
      fit();
    });
    ro?.observe(tbl);
    document.fonts?.ready.then(fit).catch(() => {});
    return () => { live = false; ro?.disconnect(); };
  });
  return ref;
}

/* ---- a fetch that didn't land -------------------------------------------- */

/**
 * THE RETRY HANDLE, and why it is a context rather than a prop.
 *
 * `useJson` re-fetches when its PATH changes and at no other time, so a screen
 * cannot re-run its own failed fetch from inside itself. What it can do is ask
 * to be born again: `lib/data.ts` evicts a rejected promise from its cache,
 * and `forgetMissing()` drops the 404s it keeps, so a remount of the subtree
 * issues a real second request rather than inheriting the same rejection.
 *
 * `RetryScope` owns that key and hands the bump down. It wraps the WHOLE beta
 * shell — the shell's own `teams.json` is one of the fetches that can fail, and
 * a scope inside the router could not reach it. The default is a page reload,
 * so a `DataError` rendered outside a scope still has a working button.
 */
const RetryContext = createContext<() => void>(() => window.location.reload());

export function useRetry() { return useContext(RetryContext); }

export function RetryScope({ children }: { children: ReactNode }) {
  const [attempt, bump] = useReducer((n: number) => n + 1, 0);
  // a 404 is kept by lib/data.ts as the file's answer; "Try again" is the
  // reader saying it was not, so the remount below asks the server afresh
  const again = useCallback(() => { forgetMissing(); bump(); }, []);
  return (
    <RetryContext.Provider value={again}>
      <Fragment key={attempt}>{children}</Fragment>
    </RetryContext.Provider>
  );
}

/**
 * A FETCH THAT FAILED, said out loud, with a way out.
 *
 * ONE component, used at every site. Five bespoke versions is how the classic
 * board ended up with three different spellings of "couldn't load"; this is the
 * boot screen's panel (App.tsx / `.errbox`) at the beta shell's scale, so the
 * two shells say the same thing in the same voice.
 *
 * It stands in for the band's table, not for the screen: a screen whose market
 * bands failed still has power rankings worth reading, and blanking the whole
 * page to report one dropped file loses more than it explains.
 *
 * --warn, not --acc. Gold is the headline figure everywhere else on this board
 * and a dropped fetch is not a headline.
 */
export function DataError({ what = "Didn't load", note }: {
  /** what failed, in the band's own vocabulary — "Market didn't load" */
  what?: ReactNode;
  /** anything the reader needs beyond the default reassurance */
  note?: ReactNode;
}) {
  const again = useRetry();
  return (
    <div className="v3-err">
      <div className="k">{what}</div>
      <div className="body">
        {note ?? "The data didn't come back. That's usually a deploy still landing or a "
          + "dropped connection, not a broken board."}
      </div>
      <button type="button" className="retry" onClick={again}>Try again</button>
    </div>
  );
}

/* ---- controls ------------------------------------------------------------ */

/**
 * The full-width lens strip.
 *
 * ONE control, not a chip row. A lens is an exclusive choice over the same
 * population — Rankings prices the same twelve franchises four ways — so it
 * reads edge to edge as a single object with one segment lit. The chip row that
 * `POS_CHIPS` uses is the opposite shape on purpose: those FILTER, they can
 * combine in the reader's head, and they sit in a scrolling row.
 *
 * This is the one place in the beta shell that fills a control with the accent, which is
 * legal because a lens strip is inside a view and there is exactly one per
 * screen. The projection-model picker deliberately does NOT get this treatment
 * (see More): it sits above every view, where an accent competes with each
 * screen's headline figure.
 *
 * Lived in screens/Rankings as a local; Team hand-rolled the same markup with
 * its own two buttons. Promoted so the DVI/CVI toggle and the Rankings lenses
 * are provably the same control.
 */
export function LensStrip<T extends string>({ options, value, onChange, label = "Lens" }: {
  options: readonly { id: T; label: ReactNode }[];
  value: T; onChange: (v: T) => void;
  /** the group's accessible name — "Lens", "Index", "Scope" */
  label?: string;
}) {
  return (
    <div className="v3-lens" role="group" aria-label={label}>
      {options.map(o => (
        <button key={o.id} type="button" className={value === o.id ? "on" : ""}
          aria-pressed={value === o.id} onClick={() => onChange(o.id)}>{o.label}</button>
      ))}
    </div>
  );
}

/* ---- the ledger ----------------------------------------------------------

   REMOVED 2026-09-21. `Ledger`, `LedgerRow` and `LEDGER_GUARDRAIL` were a
   generic label-and-N-figure-columns table with a built-in guardrail caption,
   written for the Trade screen and never imported by it or by anything else —
   `.v3-ledger` had no renderer anywhere in src/. That screen states the same
   claim as the favor board (`.trx-favor`) instead. Decision #14 — a trade is
   never reduced to one verdict figure — is enforced where the figures are
   actually rendered, in screens/Trade.tsx and lib/tradeModel.ts; it did not
   need an unused component here to hold the line. beta.css's `.v3-ledger*`
   block went with it. */

/* ---- the bottom sheet ---------------------------------------------------- */

/**
 * A bottom sheet — the phone's answer to a menu, and the mechanism the league
 * switcher rides on (decision #6: the sheet IS the user level, which is what
 * lets a whole user-home screen be deleted).
 *
 * Extracted from BetaShell's LeagueSheet so a second sheet — the projection-model
 * picker on More is the obvious next one — is the same object rather than a
 * lookalike. What it owns beyond the markup is the three behaviors a sheet
 * gets wrong when it is hand-rolled: Escape closes it, the page behind it does
 * not scroll while it is up, and the scrim is a real button so a screen reader
 * is told there is a way out.
 */
export function Sheet({ label, title, onClose, children }: {
  /** the dialog's accessible name */
  label: string;
  /** the band across the top */
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    // A sheet over a scrolling board: without this the page behind it scrolls
    // under a thumb aiming at the sheet, and closing it leaves the reader
    // somewhere they never navigated to.
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);
  /* FOCUS FOLLOWS THE SHEET. It claims `aria-modal` and used to leave focus on
     the button behind the scrim, so a keyboard or a screen reader had to walk
     the whole covered board to reach the sheet it had just opened. On mount
     focus moves in (unless a child's own `autoFocus` already took it), Tab
     wraps inside, and on close it returns to whatever opened the sheet. Its
     own effect, mount-only: the one above re-runs whenever a caller passes an
     inline `onClose`, which is every render.
     THE OPENER IS READ DURING THE FIRST RENDER, not in the effect: a sheet
     whose search field has `autoFocus` is focused by React at commit, before
     any effect runs, so an effect saw the field INSIDE the sheet as "what
     opened it" and on close had nothing left to hand focus back to. */
  const box = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const el = box.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !el) return;
      const stops = [...el.querySelectorAll<HTMLElement>(
        "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      )].filter(n => n.offsetParent !== null);
      if (!stops.length) { e.preventDefault(); return; }
      const first = stops[0], last = stops[stops.length - 1];
      const at = document.activeElement;
      if (e.shiftKey ? at === first || at === el : at === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!el.contains(at)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onTab);
    return () => {
      window.removeEventListener("keydown", onTab);
      // only if it is still there to take it: a sheet that navigated away
      // has no opener to go back to
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);
  return (
    <>
      <button className="v3-scrim" aria-label="Close" tabIndex={-1} onClick={onClose} />
      <div className="v3-sheet" role="dialog" aria-modal="true" aria-label={label}
        ref={box} tabIndex={-1}>
        <div className="sheet-band">
          <span className="k">{title}</span>
          <button className="x" type="button" onClick={onClose}>Close</button>
        </div>
        {children}
      </div>
    </>
  );
}

/** A row inside a sheet: name over metadata, with a mark on the current one. */
export function SheetRow({ name, meta, mark, on, disabled, onClick }: {
  name: ReactNode; meta?: ReactNode;
  /** the accent word on the row that is already in force — "Here", "In use" */
  mark?: ReactNode;
  on?: boolean; disabled?: boolean; onClick?: () => void;
}) {
  return (
    <button type="button" className={`lrow${on ? " on" : ""}`}
      disabled={disabled} onClick={onClick}>
      <span>
        <span className="nm">{name}</span>
        {meta != null && <span className="mt">{meta}</span>}
      </span>
      {mark != null && <span className="mark">{mark}</span>}
    </button>
  );
}

/* ---- state that survives leaving the screen ----------------------------- */

/**
 * THE BOARD REMEMBERS WHERE YOU WERE (Max, 2026-09-22). A reader sorts the
 * Players board by WAR, opens a player, taps Back — and got the board's
 * defaults, unsorted, at the top. Every control that is not in the URL was a
 * `useState`, and the screen unmounts the moment a player page mounts.
 *
 * sessionStorage, not the URL: the scope and the filters are in the URL
 * because a shared link should show the board that was shared; a sort order
 * or a search string is how ONE reader was looking at it, for this sitting,
 * and pushing every header tap into history would give Back a dozen steps to
 * walk through. The tab's own storage is exactly "this sitting": it dies with
 * the tab and is never shared. Every read and write is guarded — a private
 * window can throw on access — and a `null` key is an ordinary useState.
 */
export function readSticky<T>(key: string): T | undefined {
  try {
    const raw = sessionStorage.getItem(key);
    return raw == null ? undefined : JSON.parse(raw) as T;
  } catch { return undefined; }
}
export function writeSticky(key: string, value: unknown) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* full, or private */ }
}
export function useSticky<T>(key: string | null, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [v, setV] = useState<T>(() => {
    const got = key ? readSticky<T>(key) : undefined;
    return got === undefined ? initial : got;
  });
  useEffect(() => { if (key) writeSticky(key, v); }, [key, v]);
  return [v, setV];
}

/* ---- sorting ------------------------------------------------------------ */

/**
 * Header-click sorting, phone-sized: one sort column, one direction.
 *
 * ONE STATE OBJECT, and it has to be one. The column and its direction move
 * together on every tap, and the previous shape dispatched `setDir` from inside
 * the `setSort` updater — which React.StrictMode double-invokes in development,
 * so tapping the sorted header flipped the direction twice and the table never
 * moved. An updater must be pure; the toggle is computed here and both fields
 * are written in a single transition.
 */
export function useSort<K extends string>(initial: K, initialDir: 1 | -1 = -1,
  /** remember the order across a leave-and-return, under this key */
  key: string | null = null) {
  const [st, setSt] = useSticky<{ sort: K; dir: 1 | -1 }>(key,
    { sort: initial, dir: initialDir });
  const onSort = useCallback((id: K, asc = false) => {
    setSt(p => p.sort === id
      // the same column again: flip
      ? { sort: p.sort, dir: p.dir === 1 ? -1 : 1 }
      // a new column: its own natural direction, biggest-first unless it asked
      : { sort: id, dir: asc ? 1 : -1 });
  }, []);
  return { sort: st.sort, dir: st.dir, onSort };
}

/** A sortable header cell. */
export function Th<K extends string>(
  { id, label, sort, dir, onSort, align = "n", asc, width, className }: {
    id: K; label: ReactNode; sort: K; onSort: (id: K, asc?: boolean) => void;
    /** the direction in force, so the sorted column can say which way */
    dir?: 1 | -1;
    align?: "t" | "n" | "c"; asc?: boolean; width?: string;
    /** extra classes — a group edge (`plx-edge`) on a board whose column set
     *  moves, where an nth-child rule cannot keep up */
    className?: string;
  },
) {
  return (
    <th className={`${align} sortable${sort === id ? " sorted" : ""}${className ? ` ${className}` : ""}`}
      style={width ? { width } : undefined}
      /* STILL A COLUMN HEADER. `role="button"` replaced the header role, so a
         screen reader heard a row of toggle buttons, announced no cell
         against its column and never said which way the board was sorted.
         `aria-sort` is the header's own way to say all of it. */
      tabIndex={0} scope="col"
      aria-sort={sort !== id ? undefined : dir === 1 ? "ascending" : dir === -1 ? "descending" : "other"}
      onClick={() => onSort(id, asc)}
      onKeyDown={e => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSort(id, asc); }
      }}>
      {label}
    </th>
  );
}

/** Sort a list by a nullable accessor, nulls always last regardless of
 *  direction — a missing figure is not a small one. */
export function sortBy<T>(rows: T[], key: (r: T) => number | string | null, dir: 1 | -1): T[] {
  return rows.slice().sort((a, b) => {
    const x = key(a), y = key(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    if (typeof x === "string" || typeof y === "string")
      return String(x).localeCompare(String(y)) * dir;
    return (x - y) * dir;
  });
}
