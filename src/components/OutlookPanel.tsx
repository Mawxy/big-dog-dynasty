import { useState } from "react";
import type { InsightTeam, Insights, InsightsHistory } from "../lib/types";
import { useJson } from "../lib/useJson";

/**
 * THE WRITTEN OUTLOOK, FOLDED (Max, 2026-11-17).
 *
 * The verdict panel on a team page used to print the whole outlook, a
 * thousand characters of prose above the roster. It now leads with a
 * HEADLINE and opens into the text under it, the weekly recap's grammar:
 * kicker, headline, a "Read" line, and a tap opens the body in place.
 *
 * `headline` is written with the outlook (insights.json, one per team).
 *
 * VERSIONED (Max, 2026-12-15). Every insight update is kept
 * (scripts/add_insights.py packs insights/*.md into insights_history.json),
 * and insights.json is only the newest of them. The newest is what this panel
 * presents; "Past outlooks" under it opens this team's older ones, newest
 * first, each a headline that opens its own text in place. The history file
 * is fetched the first time that row is opened and not before, so a team page
 * that nobody digs into never pays for it.
 *
 * An outlook's text is PARAGRAPHS, split on blank lines. An older one written
 * as a single block is one paragraph and draws exactly as it always did.
 */

function Paras({ text }: { text: string }) {
  return <>{text.split(/\n\s*\n/).map((p, i) => <p key={i}>{p}</p>)}</>;
}

export default function OutlookPanel({ insight, season, generated, rid, versions }: {
  insight: InsightTeam;
  season?: number;
  generated?: string;
  /** this team's roster_id, the key past versions are filed under; without
   *  it the panel has no history to offer and draws none */
  rid?: string;
  /** how many versions exist in all (insights.json meta.versions), so the
   *  row can say how many are behind it before anything is fetched */
  versions?: Insights["meta"]["versions"];
}) {
  const [open, setOpen] = useState(false);
  const [past, setPast] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const older = Math.max(0, (versions ?? 1) - 1);
  const hist = useJson<InsightsHistory>(past && rid != null ? "insights_history.json" : null);
  const rows = rid == null ? [] : (hist.data?.versions ?? [])
    .filter(v => v.generated !== generated && v.teams[rid])
    .map(v => ({ v, t: v.teams[rid] }));
  return (
    <div className={`verdict vfold${open ? " open" : ""}`}>
      <button type="button" className="vfold-head" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className="k">{season} outlook</span>
        <span className="hl">{insight.headline}</span>
        <span className="meta">{insight.head} · written {generated}</span>
        <span className="more">{open ? "Close ▴" : "Read the outlook ▾"}</span>
      </button>
      {open && <div className="body"><Paras text={insight.text} /></div>}
      {rid != null && older > 0 && (
        <div className={`vpast${past ? " open" : ""}`}>
          <button type="button" className="vpast-tog" aria-expanded={past} onClick={() => setPast(p => !p)}>
            <span>Past outlooks</span>
            <span className="vpast-n">{older}</span>
            <span className="vpast-car">{past ? "▴" : "▾"}</span>
          </button>
          {past && (hist.error
            ? <div className="empty">Past outlooks are unavailable</div>
            : !hist.data
              ? <div className="empty">Loading…</div>
              : rows.map(({ v, t }) => {
                const on = openId === v.id;
                /* a team that has since renamed itself: say who it was then */
                const was = t.name && insight.name && t.name !== insight.name ? ` · as ${t.name}` : "";
                return (
                  <div className={`vpast-item${on ? " open" : ""}`} key={v.id}>
                    <button type="button" className="vpast-head" aria-expanded={on}
                      onClick={() => setOpenId(on ? null : v.id)}>
                      <span className="vpast-k">{v.generated} · {v.label}{was}</span>
                      <span className="vpast-hl">{t.headline || `Outlook, ${v.label}`}</span>
                      <span className="meta">{t.head}</span>
                    </button>
                    {on && <div className="body"><Paras text={t.text} /></div>}
                  </div>
                );
              }))}
        </div>
      )}
    </div>
  );
}
