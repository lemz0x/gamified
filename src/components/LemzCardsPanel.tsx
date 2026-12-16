import type { CSSProperties } from "react";
import { CARDS, type CardId } from "../cards";
import type { SeatId } from "../coords";
import type { CardTarget } from "../lib/vdoninja";

/** The cards Lemz plays from the producer panel (2026-12-16). No limits; STFU on Sam stays the vote. */
const LEMZ_CARDS: readonly CardId[] = ["micdrop", "wrapitup"];
const COLOR: Record<CardId, string> = { stfu: "#ff2e6b", wrapitup: "#ff7700", micdrop: "#00d96b" };

/**
 * The producer panel's Lemz cards: one row per card, one button per target (every guest, then Sam). One click
 * plays it, and on stream Lemz's lizard pops up at the desk front with the card. Also shown on the dev /preview.
 */
export function LemzCardsPanel({
  seats,
  roster,
  hostName,
  onPlay,
}: {
  seats: readonly SeatId[];
  roster: Partial<Record<SeatId, string>>;
  hostName: string;
  onPlay: (card: CardId, target: { seat: CardTarget; label: string }) => void;
}) {
  const targets: { seat: CardTarget; label: string }[] = [
    ...seats.map((s) => ({ seat: s as CardTarget, label: roster[s] || s })),
    { seat: "host", label: hostName || "Sam" },
  ];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {LEMZ_CARDS.map((id) => {
        const card = CARDS.find((c) => c.id === id)!;
        return (
          <div key={id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span style={{ ...label, color: COLOR[id] }}>{card.shortName ?? card.name} on…</span>
            <div style={grid}>
              {targets.map((t) => (
                <button
                  key={t.seat}
                  type="button"
                  onClick={(e) => { onPlay(id, t); e.currentTarget.blur(); }}
                  style={{ ...btn, borderColor: `${COLOR[id]}88`, boxShadow: `inset 0 0 14px ${COLOR[id]}22` }}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const label: CSSProperties = { fontSize: 11, fontWeight: 800, letterSpacing: 1.4, textTransform: "uppercase" };
const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))", gap: 6 };
const btn: CSSProperties = {
  appearance: "none", background: "#161624", color: "#f0f0f8", border: "1px solid #1f1f30", borderRadius: 6,
  padding: "8px 8px", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit",
  whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
};
