import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import {
  HOST_TILE,
  HOST_TILE_R5,
  LAYOUT_SEATS,
  TILES_4,
  TILES_R5,
  type GuestLayout,
  type SeatId,
  type Tile,
} from "../coords";
import type { CardId } from "../cards";
import { R5PlayedCard, R5SamSilenced, R5SourceAura, placeCard, placeHostCard } from "../components/R5CardFx";
import { CROWN_STYLES, MVP_LEAVE_MS, MvpCrown, type CrownStyle } from "../components/MvpCrown";
import { MvpPanel } from "../components/MvpPanel";
import { ChatScreenCard, FEATURED_CHAT_MAX_W } from "./OverlayRoute";

/**
 * DEV-ONLY design preview (not in production builds; App.tsx only routes it when import.meta.env.DEV).
 * Paints the round 5 room in OBS layer order with the real overlay components on top, so card placement,
 * the MVP crown and the featured-chat width can be judged without a live show. Interactive: a control bar
 * on top, and clicking a camera picks that guest. Every setting lives in the URL, so a view can be linked.
 *
 * Room art comes from the local design repo, served over http (python -m http.server 8781 in
 * D:\GitHub\gamified-design); override with ?assets=<base url>.
 *
 *   ?view=cards  &fix=0|1 &seats=L2,R2 &card=stfu|wrapitup|micdrop   played card (fix=0: the old 6-guest guess)
 *   ?view=crown  &crown=pixel|pixel-tag|neon|badge &seat=L2
 *   ?view=chat   &chatw=<px> &msg=long|short                          featured chat at a given width cap
 *   ?view=sam    &samtile=old|new                                     Sam's SILENCED wash and his played card
 *   &layout=4|6 (default 4)  &tod=day|dusk|night (default day)  &ui=0 hides the controls (for screenshots)
 */

/** Live OBS camera rects (Gamified_new.json, 2026-12-03). Some cams are enlarged behind the plate's fixed holes. */
const CAM_RECTS: Record<GuestLayout, Partial<Record<SeatId, Tile>>> = {
  "4": {
    L1: { x: 6, y: 76, w: 416, h: 416 },
    L2: { x: 62, y: 586, w: 350, h: 350 },
    R1: { x: 1509, y: 140, w: 350, h: 350 },
    R2: { x: 1485, y: 558, w: 397, h: 397 },
  },
  "6": TILES_R5,
};
const PHOTOS = ["tony", "gnoc", "chris", "kohji", "robin", "colan"];
const GUESTS: Record<GuestLayout, string[]> = {
  "4": ["Tony", "Gnoc", "Wills", "Kohji"],
  "6": ["Tony", "Gnoc", "Chris", "Kohji", "Robin", "Colan"],
};
const JUMBO = { x: 498, y: 132, w: 924, h: 513 };
const CHAT_TEXT = {
  long: "this is the longest take of the night and i stand by every word of it, the switch 2 is going to outsell everything in its first year and nobody here is ready",
  short: "MVP has to be Gnoc after that take",
};
const CROWN_LABEL: Record<CrownStyle, string> = { pixel: "A  Pixel crown", "pixel-tag": "B  Crown + MVP tag", neon: "C  Neon crown", badge: "D  MVP badge" };
const CARD_LABEL: Record<CardId, string> = { stfu: "STFU", wrapitup: "WRAP IT UP", micdrop: "MIC DROP" };
const BAR_H = 112;

export function PreviewRoute() {
  const [q, setQ] = useSearchParams();
  const set = (patch: Record<string, string | null>) =>
    setQ((prev) => {
      const n = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) (v === null ? n.delete(k) : n.set(k, v));
      return n;
    }, { replace: true });

  const layout: GuestLayout = q.get("layout") === "6" ? "6" : "4";
  const tod = (["day", "dusk", "night"] as const).find((t) => t === q.get("tod")) ?? "day";
  const view = (["cards", "crown", "chat", "sam"] as const).find((v) => v === q.get("view")) ?? "cards";
  const showUi = q.get("ui") !== "0";
  const A = (q.get("assets") ?? "http://127.0.0.1:8781/").replace(/\/?$/, "/");
  const pack = `${A}round5/obs-pack/`;
  const tiles = layout === "4" ? TILES_4 : TILES_R5;
  const seats = LAYOUT_SEATS[layout];
  const nameOf = (s: SeatId) => GUESTS[layout][seats.indexOf(s)] ?? s;

  const card = (["stfu", "wrapitup", "micdrop"] as const).find((c) => c === q.get("card")) ?? "stfu";
  const playSeats = (q.get("seats") ?? "L2,R2").split(",").filter((s): s is SeatId => (seats as readonly string[]).includes(s));
  const fix = q.get("fix") !== "0";
  const crown = CROWN_STYLES.find((c) => c === q.get("crown")) ?? "pixel-tag";
  const crownSeat = seats.find((s) => s === q.get("seat")) ?? "L2";
  const chatW = Number(q.get("chatw")) || FEATURED_CHAT_MAX_W[layout];
  const msg = q.get("msg") === "short" ? "short" : "long";
  // samtile=old: where the app put Sam's effects before this branch (the classic HOST_TILE)
  const samOld = q.get("samtile") === "old";
  const samTile = samOld ? HOST_TILE : HOST_TILE_R5;

  // Crown on/off, driven by the real producer MVP panel below the stage (clear plays the exit, then hides).
  const [crownCleared, setCrownCleared] = useState(false);
  const [crownLeaving, setCrownLeaving] = useState(false);
  const leaveTimer = useRef<number | null>(null);
  const crownSet = (s: SeatId | null) => {
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    if (s === null) {
      setCrownLeaving(true);
      leaveTimer.current = window.setTimeout(() => { setCrownCleared(true); setCrownLeaving(false); }, MVP_LEAVE_MS);
      return;
    }
    set({ seat: s });
    setCrownCleared(false);
    setCrownLeaving(false);
    replay();
  };

  // Replay: remounting the overlay layer restarts every animation.
  const [nonce, setNonce] = useState(0);
  const replay = () => setNonce((n) => n + 1);

  // Fit the 1920x1080 stage under the control bar.
  const [win, setWin] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    document.body.style.margin = "0";
    document.body.style.background = "#07070c";
    const on = () => setWin({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const barH = showUi ? BAR_H : 0;
  const scale = Math.min(1, win.w / 1920, Math.max(0.2, (win.h - barH) / 1080));

  const clickSeat = (s: SeatId) => {
    if (view === "crown") { crownSet(s); return; }
    if (view === "cards") {
      const next = playSeats.includes(s) ? playSeats.filter((x) => x !== s) : [...playSeats, s];
      set({ seats: next.join(",") });
    }
    replay();
  };

  return (
    <div style={{ fontFamily: "Inter, system-ui, sans-serif", color: "#f0f0f8" }}>
      {showUi && (
        <div style={bar}>
          <Row>
            <Group label="Show">
              {(["cards", "crown", "chat", "sam"] as const).map((v) => (
                <Btn key={v} on={view === v} onClick={() => { set({ view: v }); replay(); }}>
                  {{ cards: "Played cards", crown: "MVP crown", chat: "Featured chat", sam: "Sam" }[v]}
                </Btn>
              ))}
            </Group>
            <Group label="Layout">
              {(["4", "6"] as const).map((l) => (
                <Btn key={l} on={layout === l} onClick={() => { set({ layout: l }); replay(); }}>{l} guests</Btn>
              ))}
            </Group>
            <Group label="Light">
              {(["day", "dusk", "night"] as const).map((t) => (
                <Btn key={t} on={tod === t} onClick={() => set({ tod: t })}>{t}</Btn>
              ))}
            </Group>
            <Btn on={false} onClick={replay} accent>Replay animation</Btn>
          </Row>
          <Row>
            {view === "cards" && (
              <>
                <Group label="Placement">
                  <Btn on={!fix} onClick={() => { set({ fix: "0" }); replay(); }}>Before (live show)</Btn>
                  <Btn on={fix} onClick={() => { set({ fix: "1" }); replay(); }}>After (fixed)</Btn>
                </Group>
                <Group label="Card">
                  {(["stfu", "wrapitup", "micdrop"] as const).map((c) => (
                    <Btn key={c} on={card === c} onClick={() => { set({ card: c }); replay(); }}>{CARD_LABEL[c]}</Btn>
                  ))}
                </Group>
                <Group label="Who played (or click a camera)">
                  {seats.map((s) => (
                    <Btn key={s} on={playSeats.includes(s)} onClick={() => clickSeat(s)}>{nameOf(s)}</Btn>
                  ))}
                </Group>
              </>
            )}
            {view === "crown" && (
              <>
                <Group label="Style">
                  {CROWN_STYLES.map((c) => (
                    <Btn key={c} on={crown === c} onClick={() => { set({ crown: c }); replay(); }}>{CROWN_LABEL[c]}</Btn>
                  ))}
                </Group>
                <Group label="Crown a guest">
                  <span style={{ fontSize: 13, color: "#8a8aa3", whiteSpace: "nowrap" }}>
                    Use the producer panel under the picture, or click a camera
                  </span>
                </Group>
              </>
            )}
            {view === "chat" && (
              <>
                <Group label={`Max width: ${chatW} px${chatW === FEATURED_CHAT_MAX_W[layout] ? " (branch default)" : ""}`}>
                  <input type="range" min={880} max={1160} step={10} value={chatW} onChange={(e) => set({ chatw: e.target.value })} style={{ width: 220, accentColor: "#22e2ff" }} />
                  {[1100, 1040, 1000].map((w) => (
                    <Btn key={w} on={chatW === w} onClick={() => set({ chatw: String(w) })}>{w}</Btn>
                  ))}
                </Group>
                <Group label="Message">
                  <Btn on={msg === "long"} onClick={() => set({ msg: "long" })}>Longest</Btn>
                  <Btn on={msg === "short"} onClick={() => set({ msg: "short" })}>Short</Btn>
                </Group>
              </>
            )}
            {view === "sam" && (
              <Group label="Sam's effects (STFU on Sam + his played card)">
                <Btn on={samOld} onClick={() => { set({ samtile: "old" }); replay(); }}>Before (old spot)</Btn>
                <Btn on={!samOld} onClick={() => { set({ samtile: "new" }); replay(); }}>After (his live spot)</Btn>
              </Group>
            )}
          </Row>
        </div>
      )}

      <div style={{ width: 1920 * scale, height: 1080 * scale, overflow: "hidden", margin: "0 auto", background: "#000" }}>
        <div style={{ position: "relative", width: 1920, height: 1080, transform: `scale(${scale})`, transformOrigin: "0 0", overflow: "hidden" }}>
          {/* topic media on the jumbotron */}
          <img src={`${A}_kit/media/topic3.jpg`} alt="" style={{ position: "absolute", ...box(JUMBO), objectFit: "cover" }} />
          {/* guest cameras */}
          {seats.map((s, i) => {
            const r = CAM_RECTS[layout][s]!;
            return <img key={s} src={`${A}_kit/guests/${PHOTOS[i]}.jpg`} alt="" style={{ position: "absolute", ...box(r), objectFit: "cover" }} />;
          })}
          {/* underlay: gold aura on the players' cameras (cards view) */}
          <div key={`u${nonce}`}>{view === "cards" && playSeats.map((s) => <R5SourceAura key={s} tile={tiles[s]} />)}</div>
          {/* room plate with the camera holes */}
          <img src={`${pack}plate_${layout === "4" ? "four" : "six"}_${tod}.png`} alt="" style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080 }} />
          {/* Sam (live position) and the desk */}
          <img src={`${A}round5/room/layers/sam_feed_${tod}.png`} alt="" style={{ position: "absolute", ...box(HOST_TILE_R5) }} />
          <img src={`${pack}desk_walnut_ring_${tod}.png`} alt="" style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080 }} />
          {/* name plates */}
          <iframe
            title="names"
            src={`${pack}names.html?${GUESTS[layout].join(", ")}&style=glass-top&tod=${tod}&fade=0`}
            style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080, border: 0, background: "transparent", colorScheme: "normal", pointerEvents: "none" }}
          />
          {/* overlay layer (remounted by Replay) */}
          <div key={`o${nonce}`}>
            {view === "cards" &&
              playSeats.map((s) => <R5PlayedCard key={s} card={card} at={placeCard(fix ? tiles[s] : TILES_R5[s])} holdMs={600_000} />)}
            {view === "crown" && !crownCleared && (
              <MvpCrown key={crownSeat} tile={tiles[crownSeat]} style={crown} layout={layout} leaving={crownLeaving} />
            )}
            {view === "chat" && (
              <div style={{ position: "absolute", inset: 0, zIndex: 54 }}>
                <ChatScreenCard sprite={{ id: "p", author: "ChatterName", message: CHAT_TEXT[msg], layout, expiresAt: Infinity }} maxWidth={chatW} />
              </div>
            )}
            {view === "sam" && (
              <>
                <R5SamSilenced tile={samTile} />
                <R5PlayedCard card="micdrop" at={placeHostCard(samTile)} holdMs={600_000} />
              </>
            )}
          </div>
          {/* click a camera to pick that guest */}
          {showUi && (view === "cards" || view === "crown") &&
            seats.map((s) => (
              <div
                key={`hit${s}`}
                title={nameOf(s)}
                onClick={() => clickSeat(s)}
                style={{ position: "absolute", ...box(tiles[s]), cursor: "pointer", zIndex: 80 }}
              />
            ))}
        </div>
      </div>

      {showUi && view === "crown" && (
        <div style={{ maxWidth: 640, margin: "14px auto 24px", padding: "12px 16px", background: "#0e0e16", border: "1px solid #1f1f30", borderRadius: 8 }}>
          <div style={{ fontSize: 11, letterSpacing: ".08em", textTransform: "uppercase", color: "#ffd700", marginBottom: 8 }}>
            Producer panel · MVP (the real panel section)
          </div>
          <MvpPanel
            seats={seats}
            roster={Object.fromEntries(seats.map((s) => [s, nameOf(s)]))}
            mvpSeat={crownCleared || crownLeaving ? null : crownSeat}
            onCrown={crownSet}
          />
        </div>
      )}
    </div>
  );
}

function box(t: Tile) {
  return { left: t.x, top: t.y, width: t.w, height: t.h };
}

// ── control bar ─────────────────────────────────────────────────────────

const bar: CSSProperties = {
  height: BAR_H, boxSizing: "border-box", padding: "10px 16px", background: "#0e0e16", borderBottom: "1px solid #1f1f30",
  display: "flex", flexDirection: "column", gap: 8, overflowX: "auto",
};

function Row({ children }: { children: ReactNode }) {
  return <div style={{ display: "flex", alignItems: "flex-end", gap: 20, flexWrap: "nowrap", minHeight: 42 }}>{children}</div>;
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ fontSize: 11, letterSpacing: ".08em", textTransform: "uppercase", color: "#8a8aa3", whiteSpace: "nowrap" }}>{label}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>{children}</div>
    </div>
  );
}

function Btn({ on, onClick, children, accent }: { on: boolean; onClick: () => void; children: ReactNode; accent?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        padding: "6px 12px", borderRadius: 6, fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", cursor: "pointer",
        border: `1px solid ${on ? "#ffd700" : accent ? "#ff2e9f" : "#2c2c44"}`,
        background: on ? "rgba(255,215,0,.16)" : accent ? "rgba(255,46,159,.14)" : "#151522",
        color: on ? "#ffd700" : "#f0f0f8",
      }}
    >
      {children}
    </button>
  );
}
