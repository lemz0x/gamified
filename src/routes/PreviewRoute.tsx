import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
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
import { R5PlayedCard, R5SamCardFx, R5SamSilenced, R5SamStfuFx, R5SourceAura, SAM_STFU_SHAKE, placeCard } from "../components/R5CardFx";
import { LemzCardsPanel } from "../components/LemzCardsPanel";
import { samVoteThreshold } from "../lib/vdoninja";
import { CROWN_STYLES, MvpCrown, useMvpCrowns, type CrownStyle } from "../components/MvpCrown";
import { MvpPanel } from "../components/MvpPanel";
import { LEMZ_SPOT, LemzCardPlay, lemzPlayTotalMs } from "../components/LemzPlay";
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
  // "live" = the current OBS scene (Gamified_new, 2026-12-16): dusk room plate + B15 banner, smoked oak bronze
  // desk at night. Lemz prefers that desk, so it's the default.
  const light = (["live", "day", "dusk", "night"] as const).find((t) => t === q.get("tod")) ?? "live";
  const tod = light === "live" ? "dusk" : light;
  const deskFile = light === "live" ? "desk_smoked_oak_bronze_ring_night" : `desk_walnut_ring_${tod}`;
  const view = (["cards", "crown", "chat", "sam", "lemz"] as const).find((v) => v === q.get("view")) ?? "cards";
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
  // Lemz's lizard (view=lemz): his card, the spot, and whether it's the STFU-on-Sam result with two guest voters.
  const lemzCard = (["wrapitup", "micdrop"] as const).find((c) => c === q.get("lcard")) ?? "micdrop";
  // Who Lemz played it on (the real producer panel under the stage): a seat, or "host" for Sam.
  const lemzTarget = q.get("ltarget") ?? "L1";
  // Sam view: what's on Sam (the STFU vote result, or a guest's WRAP IT UP / MIC DROP).
  const onSam = (["stfu", "wrapitup", "micdrop"] as const).find((c) => c === q.get("onsam")) ?? "stfu";
  const lemzScene = q.get("lscene") === "samstfu" ? "samstfu" : "play";
  // STFU on Sam: whether the slam jolts (sshake=0/1; default is what the overlay ships).
  const samShake = q.get("sshake") === null ? SAM_STFU_SHAKE : q.get("sshake") === "1";
  const num = (k: string, d: number) => (Number.isFinite(Number(q.get(k))) && q.get(k) !== null ? Number(q.get(k)) : d);
  const lemzSpot = { x: num("lx", LEMZ_SPOT.x), h: num("lh", LEMZ_SPOT.h), card: num("lc", LEMZ_SPOT.card) };
  const lemzHold = lemzScene === "samstfu" ? 10_000 : 4_500;
  const voterSeats = playSeats.slice(0, 2);
  // Sam view: a vote that just reaches the threshold with guests only (2 of 4, 3 of 6), filled from the shown seats.
  const samVoters = [...playSeats, ...seats.filter((s) => !playSeats.includes(s))].slice(0, samVoteThreshold(layout));
  // Loop the lizard so it can be watched without pressing Replay.
  const [loop, setLoop] = useState(true);
  useEffect(() => {
    if (view !== "lemz" || !loop) return;
    const id = window.setInterval(() => setNonce((n) => n + 1), lemzPlayTotalMs(lemzHold) + 1200);
    return () => window.clearInterval(id);
  }, [view, loop, lemzHold]);

  // Crown on/off, driven by the real producer MVP panel below the stage: the same crown state as the overlay,
  // so clearing or switching guests plays the old crown's exit.
  const { crowns, crown: setCrown } = useMvpCrowns();
  const crownSet = (s: SeatId | null) => {
    if (s !== null) set({ seat: s });
    setCrown(s, layout);
  };
  const crowned = crowns.find((c) => !c.leaving && c.layout === layout)?.seat ?? null;
  // Opening the crown view (or switching layout) starts with the guest named in the URL crowned.
  useEffect(() => {
    if (view === "crown") setCrown(crownSeat, layout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, layout]);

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
              {(["cards", "crown", "chat", "sam", "lemz"] as const).map((v) => (
                <Btn key={v} on={view === v} onClick={() => { set({ view: v }); replay(); }}>
                  {{ cards: "Played cards", crown: "MVP crown", chat: "Featured chat", sam: "Sam", lemz: "Lemz plays" }[v]}
                </Btn>
              ))}
            </Group>
            <Group label="Layout">
              {(["4", "6"] as const).map((l) => (
                <Btn key={l} on={layout === l} onClick={() => { set({ layout: l }); replay(); }}>{l} guests</Btn>
              ))}
            </Group>
            <Group label="Light">
              {(["live", "day", "dusk", "night"] as const).map((t) => (
                <Btn key={t} on={light === t} onClick={() => set({ tod: t })}>{t === "live" ? "live OBS scene" : t}</Btn>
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
            {view === "lemz" && (
              <>
                <Group label="Scene">
                  <Btn on={lemzScene === "play"} onClick={() => { set({ lscene: "play" }); replay(); }}>Lemz plays a card</Btn>
                  <Btn on={lemzScene === "samstfu"} onClick={() => { set({ lscene: "samstfu" }); replay(); }}>STFU on Sam lands (Lemz + 2 voters)</Btn>
                </Group>
                {lemzScene === "play" && (
                  <Group label="Card">
                    {(["micdrop", "wrapitup"] as const).map((c) => (
                      <Btn key={c} on={lemzCard === c} onClick={() => { set({ lcard: c }); replay(); }}>{CARD_LABEL[c]}</Btn>
                    ))}
                  </Group>
                )}
                <Group label={`Lizard size ${lemzSpot.h}`}>
                  <input type="range" min={140} max={320} step={5} value={lemzSpot.h} onChange={(e) => { set({ lh: e.target.value }); }} style={{ width: 110, accentColor: "#22e2ff" }} />
                </Group>
                <Group label={`Card size ${Math.round(lemzSpot.card * 100)}%`}>
                  <input type="range" min={0.5} max={1} step={0.05} value={lemzSpot.card} onChange={(e) => { set({ lc: e.target.value }); }} style={{ width: 110, accentColor: "#22e2ff" }} />
                </Group>
                <Group label={`Across ${lemzSpot.x}`}>
                  <input type="range" min={430} max={700} step={5} value={lemzSpot.x} onChange={(e) => { set({ lx: e.target.value }); }} style={{ width: 110, accentColor: "#22e2ff" }} />
                </Group>
                <Btn on={false} onClick={() => set({ lx: null, lh: null, lc: null })}>Reset spot</Btn>
                <Btn on={loop} onClick={() => setLoop((v) => !v)}>Loop</Btn>
              </>
            )}
            {view === "sam" && (
              <Group label="On Sam">
                {(["stfu", "wrapitup", "micdrop"] as const).map((c) => (
                  <Btn key={c} on={onSam === c} onClick={() => { set({ onsam: c }); replay(); }}>
                    {c === "stfu" ? `STFU vote lands (${samVoteThreshold(layout)} voters)` : `${CARD_LABEL[c]} from a guest`}
                  </Btn>
                ))}
              </Group>
            )}
            {((view === "sam" && onSam === "stfu") || (view === "lemz" && lemzScene === "samstfu")) && (
              <Group label="STFU slam on Sam">
                <Btn on={samShake} onClick={() => { set({ sshake: "1" }); replay(); }}>Shake</Btn>
                <Btn on={!samShake} onClick={() => { set({ sshake: "0" }); replay(); }}>No shake</Btn>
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
          {light === "live" && (
            <img src={`${pack}banners/banner_B15_${layout === "4" ? "four" : "six"}_dusk.png`} alt="" style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080 }} />
          )}
          {/* Sam (live position) and the desk */}
          <img src={`${A}round5/room/layers/sam_feed_${tod}.png`} alt="" style={{ position: "absolute", ...box(HOST_TILE_R5) }} />
          <img src={`${pack}${deskFile}.png`} alt="" style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080 }} />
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
            {view === "crown" &&
              crowns
                .filter((c) => c.layout === layout)
                .map((c) => <MvpCrown key={c.id} tile={tiles[c.seat]} style={crown} layout={layout} leaving={c.leaving} />)}
            {view === "chat" && (
              <div style={{ position: "absolute", inset: 0, zIndex: 54 }}>
                <ChatScreenCard sprite={{ id: "p", author: "ChatterName", message: CHAT_TEXT[msg], layout, expiresAt: Infinity }} maxWidth={chatW} />
              </div>
            )}
            {view === "lemz" && lemzScene === "samstfu" && (
              <>
                <R5SamSilenced tile={HOST_TILE_R5} />
                <R5SamStfuFx tile={HOST_TILE_R5} shake={samShake} />
                {voterSeats.map((s) => <R5PlayedCard key={s} card="stfu" at={placeCard(tiles[s])} holdMs={lemzHold} />)}
              </>
            )}
            {view === "lemz" && (
              <>
                <LemzCardPlay card={lemzScene === "samstfu" ? "stfu" : lemzCard} holdMs={lemzHold} spot={lemzSpot} />
                {lemzScene === "play" && lemzTarget === "host" && <R5SamCardFx card={lemzCard} tile={HOST_TILE_R5} />}
              </>
            )}
            {view === "sam" && onSam !== "stfu" && <R5SamCardFx card={onSam} tile={samTile} />}
            {view === "sam" && onSam === "stfu" && (
              <>
                <R5SamSilenced tile={samTile} />
                <R5SamStfuFx tile={samTile} shake={samShake} />
                {samVoters.map((s) => <R5PlayedCard key={s} card="stfu" at={placeCard(tiles[s])} holdMs={10_000} />)}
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

      {showUi && view === "lemz" && (
        <div style={{ maxWidth: 760, margin: "14px auto 24px", padding: "12px 16px", background: "#0e0e16", border: "1px solid #1f1f30", borderRadius: 8 }}>
          <div style={{ fontSize: 11, letterSpacing: ".08em", textTransform: "uppercase", color: "#ffd700", marginBottom: 8 }}>
            Producer panel · Lemz cards (the real panel section)
          </div>
          <LemzCardsPanel
            seats={seats}
            roster={Object.fromEntries(seats.map((s) => [s, nameOf(s)]))}
            hostName="Sam"
            onPlay={(c, t) => { set({ lscene: "play", lcard: c, ltarget: t.seat }); replay(); }}
          />
        </div>
      )}

      {showUi && view === "crown" && (
        <div style={{ maxWidth: 640, margin: "14px auto 24px", padding: "12px 16px", background: "#0e0e16", border: "1px solid #1f1f30", borderRadius: 8 }}>
          <div style={{ fontSize: 11, letterSpacing: ".08em", textTransform: "uppercase", color: "#ffd700", marginBottom: 8 }}>
            Producer panel · MVP (the real panel section)
          </div>
          <MvpPanel
            seats={seats}
            roster={Object.fromEntries(seats.map((s) => [s, nameOf(s)]))}
            mvpSeat={crowned}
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
