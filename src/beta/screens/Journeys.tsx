import { useState } from "react";
import { useLeagueCaps } from "../../lib/caps";
import { Band } from "../ui";
import "./recaps.css";
import "./journeys.css";

/**
 * THE PLAYOFF JOURNEYS VIDEO (Max, 2026-12-15).
 *
 * One animated video per season, made once the playoff field is set: each
 * playoff team's road there, counted down from the last seed to the first,
 * ending on the bracket. The file is a plain MP4 under public/video/, served by
 * Pages like any other asset; nothing is hosted elsewhere.
 *
 * It borrows the weekly recap's grammar on purpose: a headline row, and a tap
 * opens the player under it in the same flow, never a modal. NOTHING IS FETCHED
 * UNTIL THE ROW IS OPENED. The <video> element does not exist before then, so a
 * 30 MB file costs a reader who never taps it nothing at all.
 *
 * Where League draws it follows the recap (see League.tsx): at the very top,
 * above the recap, on the days the recap leads the screen; under the Playoff
 * race band once the recap drops back down.
 *
 * Like the recap, it exists for the default league only, which is the set
 * `odds` already names. A season with no entry below simply draws nothing.
 * Commit the MP4 ONCE, when it is final: every re-commit of a binary stays in
 * the repo's history at full size.
 */
interface Journey {
  /** relative to the page, like every data URL on the board (HashRouter) */
  src: string;
  poster: string;
  /** running time, as the reader will see it */
  length: string;
  title: string;
  dek: string;
}

const JOURNEYS: Record<string, Journey> = {
  "2026": {
    src: "video/playoff-journeys-2026.mp4",
    poster: "video/playoff-journeys-2026.jpg",
    length: "2:19",
    title: "The road to the playoffs",
    dek: "Six teams, six season journeys, counted down from the 6 seed to the 1 and ending on the bracket.",
  },
};

/** the season's video, where one was made for this league */
export function useJourney(season: string | number): Journey | null {
  const caps = useLeagueCaps();
  return caps.odds ? JOURNEYS[String(season)] ?? null : null;
}

/** League's row. `banded` draws its own section band (the top-of-screen
 *  placement); without it the row sits under a band the caller already drew. */
export function JourneyBand({ season, banded }: { season: string | number; banded: boolean }) {
  const j = useJourney(season);
  const [open, setOpen] = useState(false);
  if (!j) return null;
  return (
    <>
      {banded && <Band label={`Playoff journeys · ${season}`} />}
      <div className={`rcp-item${open ? " open" : ""}`}>
        <button type="button" className="rcp-head" aria-expanded={open} onClick={() => setOpen(o => !o)}>
          <span className="rcp-kick">Playoff video</span>
          <span className="rcp-title">{j.title}</span>
          {!open && <span className="rcp-dek">{j.dek}</span>}
          <span className="rcp-more">
            {/* non-breaking spaces: the label is a flex row, which drops ordinary ones */}
            {open ? "Close ▴" : <>{"Watch\u00a0"}<span className="jrn-len">{j.length}</span>{"\u00a0▾"}</>}
          </span>
        </button>
        {open && (
          <div className="rcp-body jrn-body">
            {/* no audio track, so autoplay is allowed everywhere; playsInline
                keeps iOS from taking the whole screen until the reader asks */}
            <video className="jrn-video" src={j.src} poster={j.poster} aria-label={j.title}
              controls autoPlay playsInline preload="metadata" />
          </div>
        )}
      </div>
    </>
  );
}
