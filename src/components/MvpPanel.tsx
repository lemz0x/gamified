import type { CSSProperties } from "react";
import type { SeatId } from "../coords";

/**
 * The producer panel's MVP controls (2026-12-03), also shown on the dev /preview page so the flow can be tried
 * without a live room. One button per guest: click to crown them (the crown drops onto their camera), click the
 * crowned guest again or "Clear MVP" to take it off screen. One MVP at a time.
 */
export function MvpPanel({
  seats,
  roster,
  mvpSeat,
  onCrown,
}: {
  seats: readonly SeatId[];
  roster: Partial<Record<SeatId, string>>;
  mvpSeat: SeatId | null;
  /** A seat to crown, or null to clear. */
  onCrown: (seat: SeatId | null) => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={grid}>
        {seats.map((seat) => {
          const on = mvpSeat === seat;
          return (
            <button
              key={seat}
              type="button"
              onClick={(e) => { onCrown(on ? null : seat); e.currentTarget.blur(); }}
              style={{ ...seatBtn, ...(on ? seatOn : {}) }}
            >
              <span style={name}>{roster[seat] || seat}</span>
              <span style={{ ...status, ...(on ? { color: GOLD } : {}) }}>{on ? "MVP · on screen" : "Crown"}</span>
            </button>
          );
        })}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        {/* Always clickable: after a producer reload this panel doesn't know a crown is still on screen. */}
        <button
          type="button"
          onClick={(e) => { onCrown(null); e.currentTarget.blur(); }}
          style={clearBtn}
        >
          Clear MVP
        </button>
        <span style={hint}>
          {mvpSeat
            ? `${roster[mvpSeat] || mvpSeat} has the crown. Clear it to take it off screen.`
            : "Crown a guest to put the MVP crown on their camera. It stays until you clear it. Clear MVP always takes it off screen."}
        </span>
      </div>
    </div>
  );
}

// Same look as the producer panel's seat buttons (NEON palette); gold = highlight.
const GOLD = "#ffd700";
const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))", gap: 8 };
const seatBtn: CSSProperties = {
  appearance: "none", background: "#161624", color: "#f0f0f8", border: "1px solid #1f1f30", borderRadius: 6,
  padding: "8px 10px", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 2, cursor: "pointer",
  fontFamily: "inherit",
};
const seatOn: CSSProperties = { borderColor: GOLD, background: "rgba(255, 215, 0, 0.12)" };
const name: CSSProperties = { fontSize: 13, fontWeight: 800, letterSpacing: 0.5 };
const status: CSSProperties = { fontSize: 10, fontWeight: 700, letterSpacing: 1.5, color: "#8a8aa3", textTransform: "uppercase" };
const clearBtn: CSSProperties = {
  appearance: "none", background: "transparent", color: "#f0f0f8", border: "1px solid #2c2c44", borderRadius: 6,
  padding: "8px 14px", fontSize: 13, fontWeight: 700, fontFamily: "inherit", cursor: "pointer",
};
const hint: CSSProperties = { fontSize: 12, color: "#8a8aa3" };
