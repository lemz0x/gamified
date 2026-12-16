import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { useSearchParams } from "react-router-dom";
import { CARDS, type Card, type CardId } from "../cards";
import { CHAT_EMOJIS, EMOJIS, type Emoji } from "../emojis";
import { LAYOUT_SEATS, SEAT_ORDER, resolveLayout, type GuestLayout, type SeatId } from "../coords";
import { BuzzPanel, useBuzzState } from "../components/BuzzPanel";
import {
  buildEditorIframeUrl,
  buildHostIframeUrl,
  buildIframeUrl,
  useVdoNinja,
  SAM_VOTE_WINDOW_MS,
  samVoteThreshold,
  type CardTarget,
  type EventPayload,
  type EventSender,
  type SamStfuEvent,
  type SamCooldownEvent,
} from "../lib/vdoninja";
import { useVdoNinjaChat, type ChatMessage } from "../lib/vdoninjaChat";
import { playCardSfx, preloadCardSfx } from "../lib/sfx";
import { findColonToken, tryAutoInsert, replaceAllColonTokens, emojiShorthand, type ColonMatch } from "../lib/emojiAliases";
import { sanitizeForOverlay } from "../lib/sanitize";
import { renderLinks } from "../lib/linkify";

// ── seat / role plumbing ─────────────────────────────────────────────────

/** Map ?seat=1..N to the seat ids used everywhere else (see AGENTS.md).
 * N is bounded by the active layout's seat count (6-guest default, 4 for
 * `?layout=4`). Out-of-range seats are rejected — a 4-guest show has no
 * seat 5, so a stale link from a 6-guest week must fail loudly, not map
 * into a phantom seat. */
function parseSeat(raw: string | null, layout: GuestLayout): SeatId | null {
  if (!raw) return null;
  const seatList = LAYOUT_SEATS[layout];
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1 || n > seatList.length) return null;
  return seatList[n - 1] ?? null;
}

const ROSTER_STORAGE_KEY = "gamified.roster.v1";
const CARD_USES_STORAGE_PREFIX = "gamified.cards.uses.";
/**
 * Wrapper-side memo of the highest reset epoch we've ever applied. If a
 * CardResetEvent (or our mount-time getResetEpoch reply) carries a higher
 * epoch, we clear card counters and bump this. That makes resets idempotent
 * AND survive a wrapper refresh — without this the wrapper would simply
 * miss any reset broadcast that fired while it was closed.
 */
const LAST_RESET_SEEN_KEY = "gamified.lastResetSeen.v1";

function loadLastResetSeen(): number {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(LAST_RESET_SEEN_KEY);
    const n = raw == null ? 0 : Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function saveLastResetSeen(epoch: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_RESET_SEEN_KEY, String(epoch));
  } catch {
    // ignore
  }
}

function defaultRoster(): Record<SeatId, string> {
  return {
    L1: "Guest 1",
    L2: "Guest 2",
    L3: "Guest 3",
    R1: "Guest 4",
    R2: "Guest 5",
    R3: "Guest 6",
  };
}

function loadRoster(): Record<SeatId, string> {
  if (typeof window === "undefined") return defaultRoster();
  try {
    const raw = window.localStorage.getItem(ROSTER_STORAGE_KEY);
    if (!raw) return defaultRoster();
    const parsed = JSON.parse(raw) as Partial<Record<SeatId, string>> | null;
    if (!parsed || typeof parsed !== "object") return defaultRoster();
    const merged = defaultRoster();
    for (const seat of SEAT_ORDER) {
      const v = parsed[seat];
      if (typeof v === "string" && v.trim()) merged[seat] = v.trim();
    }
    return merged;
  } catch {
    return defaultRoster();
  }
}

function saveRoster(roster: Record<SeatId, string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ROSTER_STORAGE_KEY, JSON.stringify(roster));
  } catch {
    // ignore quota / disabled storage
  }
}

type Identity =
  | { kind: "guest"; seat: SeatId; label: string }
  | { kind: "host"; label: string }
  | { kind: "editor"; label: string };

function cardUsesKey(identity: Identity): string {
  if (identity.kind === "host") return `${CARD_USES_STORAGE_PREFIX}host`;
  if (identity.kind === "editor") return `${CARD_USES_STORAGE_PREFIX}editor`;
  return `${CARD_USES_STORAGE_PREFIX}${identity.seat}`;
}

function loadCardUses(identity: Identity): Record<CardId, number> {
  if (typeof window === "undefined") return { stfu: 0, micdrop: 0, wrapitup: 0 };
  try {
    const raw = window.localStorage.getItem(cardUsesKey(identity));
    if (!raw) return { stfu: 0, micdrop: 0, wrapitup: 0 };
    const parsed = JSON.parse(raw) as Partial<Record<CardId, number>> | null;
    return {
      stfu: typeof parsed?.stfu === "number" ? parsed.stfu : 0,
      micdrop: typeof parsed?.micdrop === "number" ? parsed.micdrop : 0,
      wrapitup: typeof parsed?.wrapitup === "number" ? parsed.wrapitup : 0,
    };
  } catch {
    return { stfu: 0, micdrop: 0, wrapitup: 0 };
  }
}

function saveCardUses(
  identity: Identity,
  uses: Record<CardId, number>,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(cardUsesKey(identity), JSON.stringify(uses));
  } catch {
    // ignore
  }
}

// ── visual constants (gamified neon palette, dark theme) ─────────────────

/** Buzzer auto-off duration (ms). After this, a buzzer is silently turned off. */
const BUZZ_AUTO_OFF_MS = 300_000;

// ── STFU-on-Sam vote mechanic (see docs/stfu-on-sam.md) ─────────────────

/** Vote window duration lives in vdoninja.ts (SAM_VOTE_WINDOW_MS) —
 *  one source of truth shared with the producer panel, no drift. */
/** Hard-lock duration on Sam + non-voters once the vote lands. */
const SAM_STFU_MS = 10_000;
/**
 * Mechanic cooldown after a window resolves — success OR timeout, one flat
 * duration (Oct 14 show feedback: 60s/30s felt arbitrary and drifted out of
 * sync across tabs). 10s exactly matches the mute duration, so a new window
 * can only open once the host is back — no overlapping windows possible.
 */
const SAM_STFU_COOLDOWN_MS = 10_000;
/**
 * Votes needed to land the STFU — half the panel, so it tracks the show
 * format: 2 for a 4-guest show, 3 for 6. Now imported from vdoninja.ts
 * so the producer mirror uses the exact same rule (audit #11).
 */
/** Voter id for Lemz's producer-side vote. */
const LEMZ_VOTER_ID = "lemz";

const NEON = {
  bg: "#08080d",
  panelBg: "#0e0e16",
  panelEdge: "#1f1f30",
  text: "#f0f0f8",
  textDim: "#8a8aa3",
  pink: "#ff2e9f",
  purple: "#a855ff",
  cyan: "#22e2ff",
  red: "#ff2e6b",
  green: "#00d96b",
  amber: "#ffb000",
} as const;

const cardThemes: Record<CardId, { glow: string; edge: string; tint: string }> =
  {
    stfu: { glow: NEON.red, edge: "#ff5482", tint: "rgba(255, 46, 107, 0.12)" },
    wrapitup: {
      glow: "#ff7700",
      edge: "#ff9933",
      tint: "rgba(255, 119, 0, 0.12)",
    },
    micdrop: {
      glow: NEON.green,
      edge: "#22ff7a",
      tint: "rgba(0, 217, 107, 0.12)",
    },
  };

import { EMOJI_COLOURS as EMOJI_COLOURS_RAW } from "../emojis";

/** Per-emoji brand glow colours for hover effects. Derived from shared
 *  EMOJI_COLOURS in emojis.ts; kept as a local alias for brevity. */
const EMOJI_COLOURS = EMOJI_COLOURS_RAW;

// ── component ────────────────────────────────────────────────────────────

export function PlayRoute() {
  const [search] = useSearchParams();
  const role = search.get("role");
  const isHost = role === "host";
  const isEditor = role === "editor";
  // Layout from `?layout=4|6` — same resolution as underlay/producer. Guest
  // links for a 4-guest show carry `?layout=4&seat=1..4`.
  const layout = resolveLayout(search.get("layout"));
  const seats: readonly SeatId[] = LAYOUT_SEATS[layout];
  const seat = parseSeat(search.get("seat"), layout);
  const push = search.get("push") ?? "";
  const label =
    search.get("label") ??
    (isHost ? "Host" : isEditor ? "Editor" : "Guest");

  // Memoize so PlaySurface gets a stable identity reference across renders;
  // a fresh object every render would invalidate every downstream useCallback
  // and useMemo that depends on it.
  const identity = useMemo<Identity | null>(
    () =>
      isEditor
        ? { kind: "editor", label }
        : isHost
          ? { kind: "host", label }
          : seat
            ? { kind: "guest", seat, label }
            : null,
    [isEditor, isHost, seat, label],
  );

  if (!identity) {
    return <MissingParamsHelp />;
  }

  return <PlaySurface identity={identity} push={push} seats={seats} />;
}

interface PlaySurfaceProps {
  identity: Identity;
  push: string;
  /** Seats that exist in the active layout (see coords.ts LAYOUT_SEATS). */
  seats: readonly SeatId[];
}

function PlaySurface({ identity, push, seats }: PlaySurfaceProps) {
  const [roster, setRoster] = useState<Record<SeatId, string>>(loadRoster);
  // Sam's name for the "play on Sam" target (producer roster; cached per browser).
  const [hostName, setHostName] = useState<string>(() => {
    try { return window.localStorage.getItem("gamified.hostName.v1") || "Sam"; } catch { return "Sam"; }
  });
  const [tracker, setTracker] = useState<{
    title: string;
    answers: Record<SeatId, string>;
  }>({ title: "", answers: { L1: "", L2: "", L3: "", R1: "", R2: "", R3: "" } });
  const [cardUses, setCardUses] = useState<Record<CardId, number>>(() =>
    loadCardUses(identity),
  );
  const [activeCard, setActiveCard] = useState<Card | null>(null);
  const [emojiPulse, setEmojiPulse] = useState<Emoji | null>(null);
  // Tracked in a ref so the listener can compare without a re-render loop.
  const lastResetSeenRef = useRef<number>(loadLastResetSeen());
  // Effective label tracks the current display name for this identity.
  // Updated from rosterUpdate so local chat messages, featured chat attribution,
  // and card sender labels use the producer-set name, not the stale URL param.
  const [effectiveLabel, setEffectiveLabel] = useState(identity.label);
  const effectiveLabelRef = useRef(effectiveLabel);
  effectiveLabelRef.current = effectiveLabel;
  const [chatMessages, setChatMessages] = useState<readonly ChatMessage[]>([]);
  const chatIdRef = useRef(0);
  const nextChatId = () => `c${chatIdRef.current++}`;
  const { buzzingSeats, buzzOn, buzzOff } = useBuzzState();

  // Auto-off timer: buzzers auto-clear after 5m so nobody forgets to turn off.
  const buzzTimerRef = useRef<number | null>(null);

  // ── mute infrastructure (dual-flag reconcile, STFU area mute) ─────────

  const [isMuted, setIsMuted] = useState(false);

  // STFU cooldown: 10s lockout after any STFU is played, preventing
  // immediate retaliation. Tracked as seconds remaining; null = not on cooldown.
  const [stfuCooldown, setStfuCooldown] = useState<number | null>(null);
  const stfuCooldownIntervalRef = useRef<number | null>(null);
  // Absolute expiry time so delayed interval ticks don't extend the cooldown
  // (OBS CEF or backgrounded tabs can delay setInterval callbacks).
  const cooldownEndsAtRef = useRef<number | null>(null);

  // Shared cooldown helper used by both inbound cardPlay handler and local
  // playCard. VDO.Ninja doesn't echo P2P events back to the sender, so the
  // sender must start the cooldown locally or WRAP IT UP stays available.
  function startStfuCooldown(durationMs: number = 10_000): void {
    if (stfuCooldownIntervalRef.current !== null) {
      window.clearInterval(stfuCooldownIntervalRef.current);
    }
    cooldownEndsAtRef.current = Date.now() + durationMs;
    const remainingSec = Math.ceil(durationMs / 1000);
    setStfuCooldown(remainingSec);
    stfuCooldownIntervalRef.current = window.setInterval(() => {
      const ends = cooldownEndsAtRef.current;
      if (ends === null) {
        if (stfuCooldownIntervalRef.current !== null) {
          window.clearInterval(stfuCooldownIntervalRef.current);
          stfuCooldownIntervalRef.current = null;
        }
        setStfuCooldown(null);
        return;
      }
      const remaining = Math.ceil((ends - Date.now()) / 1000);
      if (remaining <= 0) {
        if (stfuCooldownIntervalRef.current !== null) {
          window.clearInterval(stfuCooldownIntervalRef.current);
          stfuCooldownIntervalRef.current = null;
        }
        cooldownEndsAtRef.current = null;
        setStfuCooldown(null);
      } else {
        setStfuCooldown(remaining);
      }
    }, 1000);
  }

  const hostMutedRef = useRef(false);
  const stfuMutedRef = useRef(false);
  // Mute-all is a FORCE mute (circuit breaker re-asserts mic: false).
  // Separate from hostMutedRef so individual mutes stay advisory
  // (guest can self-unmute) while mute-all locks everyone down.
  const muteAllRef = useRef(false);
  // Tracks whether the guest manually muted themselves via the VDO.Ninja
  // mic button. Prevents reconcileMic from force-unmuting a guest who
  // muted themselves (dog barking, cough) when STFU or host-mute clears.
  const selfMutedRef = useRef(false);
  // True when a self-toggle happened during a force mute (audit #12):
  // the suppressed micState broadcast needs republishing once the force
  // reason clears, or panels display a stale SELF-MUTED/LIVE state.
  const micStateDirtyRef = useRef(false);
  // Window ids where THIS guest's STFU card is reserved (charged at vote
  // time, audit #13). Cleared to "spent" on success, refunded on timeout.
  const samReservedRef = useRef<Set<number>>(new Set());
  const stfuMuteTimeoutRef = useRef<number | null>(null);

  // ── STFU-on-Sam vote state ────────────────────────────────────────────
  // All wrappers (guest/host/editor) tally votes from samVote events so
  // they can act at threshold on their OWN tally (P2P broadcast can race).
  // The host wrapper additionally emits samStfu when ITS tally reaches
  // threshold — one canonical result event, not N.
  // IMPORTANT: onMessage is a useCallback created once per identity change,
  // so all mutable reads inside helpers MUST go through refs, never state.
  const [samVotes, setSamVotes] = useState<string[]>([]);
  const samVotesRef = useRef<string[]>([]);
  const samWindowIdRef = useRef<number | null>(null);
  const [samSecondsLeft, setSamSecondsLeft] = useState<number | null>(null);
  const [samCooldown, setSamCooldown] = useState<number | null>(null);
  // Own vote in the CURRENT window (seat id or lemz) — drives button state.
  const [samMyVote, setSamMyVote] = useState<string | null>(null);
  // Flash cue when another guest casts the first vote of a window.
  const [samCueFlash, setSamCueFlash] = useState(false);
  const samWindowTimerRef = useRef<number | null>(null);
  const samCooldownIntervalRef = useRef<number | null>(null);
  // Layout captured at mount — the vote handler (useCallback, sees refs only)
  // needs the show format for the layout-aware threshold (2-of-4 / 3-of-6).
  // OBS bakes ?layout= into scene URLs, so it can't change without a reload.
  // Derived from the seat count PlaySurface already receives: LAYOUT_SEATS["4"]
  // is exactly 4 seats, everything else is the 6-guest universe.
  const layoutRef = useRef<GuestLayout>(seats.length === 4 ? "4" : "6");
  const samCooldownEndsAtRef = useRef<number | null>(null);
  // Windows this wrapper already acted on (muted / burned card / emitted).
  const samActedRef = useRef<Set<number>>(new Set());
  // Window ids whose result event this wrapper already processed.
  const samHandledResultRef = useRef<number | null>(null);
  const hostMuteIntervalRef = useRef<number | null>(null);
  const lastEmojiTsRef = useRef(0);
  // Tracks the last label we pushed to the VDO.Ninja iframe so we
  // don't re-post { label } on every rosterUpdate (idempotent but wasteful).
  const lastPushedLabelRef = useRef<string | null>(null);

  function startCircuitBreaker() {
    // Only start if not already running
    if (hostMuteIntervalRef.current !== null) return;
    hostMuteIntervalRef.current = window.setInterval(() => {
      // Re-assert mute while STFU or mute-all is active.
      // Both are force mutes — guest cannot self-unmute.
      if (stfuMutedRef.current || muteAllRef.current) {
        muteIframeRef.current?.contentWindow?.postMessage({ mic: false }, "*");
      } else {
        // All force mutes cleared — stop the breaker
        if (hostMuteIntervalRef.current !== null) {
          window.clearInterval(hostMuteIntervalRef.current);
          hostMuteIntervalRef.current = null;
        }
      }
    }, 150);
  }

  // ── STFU-on-Sam helpers ───────────────────────────────────────────────

  /** Local voter id for this wrapper (guests use their seat; host/editor
   *  never vote; "lemz" votes from the producer route, not here). */
  const samSelfVoterId = identity.kind === "guest" ? identity.seat : null;

  /** True when the local guest has exhausted their per-topic STFU card.
   *  Kept in a ref so onMessage's vote handler and the render can share it
   *  without onMessage re-subscribing on every cardUses change. */
  const samNoCardLeftRef = useRef(false);
  samNoCardLeftRef.current =
    identity.kind === "guest" &&
    cardUses.stfu >= (CARDS.find((c) => c.id === "stfu")?.usesPerTopic ?? 1);

  /** Stops the vote-window countdown and clears window state. */
  function samClearWindow(): void {
    if (samWindowTimerRef.current !== null) {
      window.clearInterval(samWindowTimerRef.current);
      samWindowTimerRef.current = null;
    }
    samVotesRef.current = [];
    setSamVotes([]);
    samWindowIdRef.current = null;
    setSamSecondsLeft(null);
    setSamMyVote(null);
    setSamCueFlash(false);
  }

  /** Starts the vote-window countdown anchored at windowId. Ticks once per
   *  second; at 0 the window expires (votes vanish, no result, cooldown).
   *  Returns false if the window was ALREADY expired at start — the caller
   *  must not append the vote in that case (audit #4: an expired first
   *  vote cleared the window, then got appended anyway, producing a
   *  second spurious timeout a second later). */
  function samStartWindowClock(windowId: number): boolean {
    if (samWindowTimerRef.current !== null) {
      window.clearInterval(samWindowTimerRef.current);
    }
    const endsAt = windowId + SAM_VOTE_WINDOW_MS;
    let expired = false;
    const tick = () => {
      const remaining = Math.ceil((endsAt - Date.now()) / 1000);
      if (remaining <= 0) {
        // Window expired — nothing happened. Timeout cooldown.
        samRefundOwnCard(windowId);
        samClearWindow();
        samStartCooldown(SAM_STFU_COOLDOWN_MS);
        // Host window clock is canonical: broadcast the timeout so every
        // tab clears its own window and syncs to the same cooldown. Guest
        // tabs run their own clocks too (P2P delivery is racey), but they
        // also handle this event, so whichever fires first wins — the
        // guard on samWindowIdRef makes the second one a no-op.
        if (identity.kind === "host") {
          send({
            type: "samCooldown",
            cooldownEndsAt: Date.now() + SAM_STFU_COOLDOWN_MS,
            ts: Date.now(),
          });
        }
        expired = true;
      } else {
        setSamSecondsLeft(remaining);
      }
    };
    tick();
    if (expired) return false;
    samWindowTimerRef.current = window.setInterval(tick, 1000);
    return true;
  }

  /** Arms the mechanic cooldown. One flat duration now (10s success OR
   *  timeout — see SAM_STFU_COOLDOWN_MS), synced across tabs via the
   *  host's cooldownEndsAt broadcast.
   *  Absolute (host-clock) values are clamped to the nominal duration
   *  around NOW — clock skew between machines can't stretch a receiver's
   *  cooldown to minutes or zero it out (audit #5). A result arriving
   *  late on the wire still leaves a sane remaining cooldown. */
  function samStartCooldown(durationMsOrEndsAt: number, absolute = false): void {
    if (samCooldownIntervalRef.current !== null) {
      window.clearInterval(samCooldownIntervalRef.current);
    }
    if (absolute) {
      const earliest = Date.now() - SAM_STFU_COOLDOWN_MS;
      const latest = Date.now() + SAM_STFU_COOLDOWN_MS;
      samCooldownEndsAtRef.current = Math.min(
        Math.max(durationMsOrEndsAt, earliest),
        latest,
      );
    } else {
      samCooldownEndsAtRef.current = Date.now() + durationMsOrEndsAt;
    }
    const remainingSec = Math.ceil((samCooldownEndsAtRef.current - Date.now()) / 1000);
    setSamCooldown(remainingSec);
    samCooldownIntervalRef.current = window.setInterval(() => {
      const ends = samCooldownEndsAtRef.current;
      if (ends === null) {
        if (samCooldownIntervalRef.current !== null) {
          window.clearInterval(samCooldownIntervalRef.current);
          samCooldownIntervalRef.current = null;
        }
        setSamCooldown(null);
        return;
      }
      const remaining = Math.ceil((ends - Date.now()) / 1000);
      if (remaining <= 0) {
        if (samCooldownIntervalRef.current !== null) {
          window.clearInterval(samCooldownIntervalRef.current);
          samCooldownIntervalRef.current = null;
        }
        samCooldownEndsAtRef.current = null;
        setSamCooldown(null);
      } else {
        setSamCooldown(remaining);
      }
    }, 1000);
  }

  /** Hard-mute the local wrapper's iframe for the STFU-on-Sam result.
   *  Used by the HOST wrapper on itself, and by guest wrappers for
   *  non-voters (area mute). Force-mute + circuit breaker, cleared
   *  after SAM_STFU_MS via the same ref-reconcile path as guest STFU. */
  function samHardMuteLocal(): void {
    stfuMutedRef.current = true;
    reconcileMicRef.current();
    startCircuitBreaker();
    if (stfuMuteTimeoutRef.current !== null) {
      window.clearTimeout(stfuMuteTimeoutRef.current);
    }
    stfuMuteTimeoutRef.current = window.setTimeout(() => {
      stfuMutedRef.current = false;
      stfuMuteTimeoutRef.current = null;
      reconcileMicRef.current();
    }, SAM_STFU_MS);
  }

  /** Burns the local guest's STFU card if they voted in this window.
   *  Guarded by samActedRef so a vote-tally path and a result-event path
   *  can't double-burn.
   *  Audit #13: the VOTE already reserved the card (samReserveOwnCard)
   *  the moment it was cast, so the success burn is a no-op when the
   *  reservation exists — but it still runs for defence-in-depth against
   *  a wrapper that somehow missed its own reservation. */
  function samBurnOwnCard(windowId: number): void {
    if (identity.kind !== "guest") return;
    if (samActedRef.current.has(windowId)) return;
    if (samReservedRef.current.has(windowId)) {
      // Reservation already charged at vote time; success just converts
      // it to a burn. Mark acted and done — no second increment.
      samActedRef.current.add(windowId);
      return;
    }
    samActedRef.current.add(windowId);
    setCardUses((prev) => {
      const burned = { ...prev, stfu: prev.stfu + 1 };
      saveCardUses(identity, burned);
      return burned;
    });
  }

  /** Reserves the local guest's STFU card at VOTE time (audit #13):
   *  previously a voter could spend their ordinary STFU mid-window while
   *  the vote was pending, and a successful vote burned the (already
   *  spent) card again — one per-topic card paying for two actions.
   *  The reserve increments uses immediately; samBurnOwnCard sees the
   *  reservation and doesn't double-charge on success; the timeout path
   *  (samRefundOwnCard) releases it. */
  function samReserveOwnCard(windowId: number): void {
    if (identity.kind !== "guest") return;
    if (samReservedRef.current.has(windowId)) return;
    samReservedRef.current.add(windowId);
    setCardUses((prev) => {
      const reserved = { ...prev, stfu: prev.stfu + 1 };
      saveCardUses(identity, reserved);
      return reserved;
    });
  }

  /** Releases the reservation when a window resolves WITHOUT a result
   *  (timeout, or the window orphaning on host reload): card refunded,
   *  matching the documented timeout=refund contract. */
  function samRefundOwnCard(windowId: number): void {
    if (identity.kind !== "guest") return;
    if (!samReservedRef.current.has(windowId)) return;
    if (samActedRef.current.has(windowId)) return; // success — keep the charge
    samReservedRef.current.delete(windowId);
    setCardUses((prev) => {
      const refunded = { ...prev, stfu: Math.max(0, prev.stfu - 1) };
      saveCardUses(identity, refunded);
      return refunded;
    });
  }

  /** Processes an inbound samVote event. Guests tally for DISPLAY ONLY —
   *  the commit (hard-mutes, card burns, samStfu emission) happens in
   *  samHandleStfu from the host's result event (audit #3: a host reload
   *  mid-window used to leave guests executing a result the refreshed
   *  host never emitted — cards burned, non-voters muted, Sam live,
   *  no wash. Now a host reload simply orphans the window: it times out
   *  everywhere with no card burn — timeout = refund, the documented
   *  contract). The HOST wrapper is the sole threshold evaluator and
   *  emits samStfu exactly once per window. */
  function samHandleVote(from: EventSender, windowId: number): void {
    const voterId =
      from.kind === "guest" ? from.seat : from.kind === "lemz" ? LEMZ_VOTER_ID : null;
    if (voterId === null) return; // host never votes
    if (samActedRef.current.has(windowId)) return; // window already resolved
    // Expired vote: the window deadline has passed but this tab's interval
    // callback hasn't run yet (timer granularity race — audit finding #4).
    // Process the expiry first; the vote is dead, not counted.
    if (windowId + SAM_VOTE_WINDOW_MS <= Date.now()) {
      if (samWindowIdRef.current === windowId) {
        samRefundOwnCard(windowId);
        samClearWindow();
        samStartCooldown(SAM_STFU_COOLDOWN_MS);
      }
      return;
    }

    // Window bookkeeping: first vote opens the window.
    if (samWindowIdRef.current === null && samVotesRef.current.length === 0) {
      samWindowIdRef.current = windowId;
      if (!samStartWindowClock(windowId)) {
        // First vote arrived already-expired (clock skew): clear the
        // bookkeeping the clock's expiry just ran and drop the vote.
        samWindowIdRef.current = null;
        return;
      }
    } else if (windowId !== samWindowIdRef.current) {
      return; // stale vote from an old window — ignore
    }
    // Dedupe: one vote per voter per window.
    if (samVotesRef.current.includes(voterId)) return;
    // First vote from SOMEONE ELSE while we haven't voted: flash cue.
    const isSelf = samSelfVoterId === voterId;
    if (!isSelf && samVotesRef.current.length === 0) {
      setSamCueFlash(true);
      window.setTimeout(() => setSamCueFlash(false), 1500);
    }
    const next = [...samVotesRef.current, voterId];
    samVotesRef.current = next;
    setSamVotes(next);
    if (isSelf) setSamMyVote(voterId);

    // Threshold reached: ONLY the host acts on the tally (silent
    // self-mute + single samStfu emission). Guest wrappers display
    // the tally but commit nothing here — they wait for samHandleStfu.
    if (next.length >= samVoteThreshold(layoutRef.current)) {
      if (identity.kind === "host") {
        samClearWindow();
        // Host always gets silenced — the mutiny is aimed at him.
        samHardMuteLocal();
        samActedRef.current.add(windowId);
        send({
          type: "samStfu",
          windowId,
          voters: next,
          // Host's clock is the cooldown authority — receivers sync to it.
          cooldownEndsAt: Date.now() + SAM_STFU_COOLDOWN_MS,
          // So the overlay puts the voters' STFU cards beside the right cameras.
          layout: layoutRef.current,
          ts: Date.now(),
        });
        samStartCooldown(SAM_STFU_COOLDOWN_MS);
      }
      // Guests: window stays open visually until the result event lands
      // (ms later on the same data channel). samClearWindow runs there.
    }
  }

  /** Result event from the host wrapper — the single commit point for
   *  guests (audit #3): non-voters hard-mute here, voters burn here, and
   *  the window closes here. Nothing commits on the local tally anymore,
   *  so a host reload mid-window can only orphan a vote (timeout = refund)
   *  — never a phantom result Sam never acknowledged. */
  function samHandleStfu(msg: SamStfuEvent): void {
    if (samHandledResultRef.current === msg.windowId) return;
    samHandledResultRef.current = msg.windowId;
    samClearWindow();
    // Host already hard-muted itself at its own tally; don't re-mute.
    if (identity.kind === "host") return;
    // Non-voter guest: hard-mute the moment the result lands.
    if (identity.kind === "guest" && !msg.voters.includes(identity.seat)) {
      samHardMuteLocal();
    }
    // Voter guest: burn card. samBurnOwnCard is guarded by samActedRef;
    // the acted-mark comes after, per the burn-before-mark ordering rule.
    if (identity.kind === "guest" && msg.voters.includes(identity.seat)) {
      samBurnOwnCard(msg.windowId);
    }
    samActedRef.current.add(msg.windowId);
    // Success cooldown everywhere (defence-in-depth vs missed final vote).
    // Sync to the host's clock when available — absolute, not relative, so
    // a reloaded/late tab still counts down with the rest of the panel.
    if (msg.cooldownEndsAt !== undefined) {
      samStartCooldown(msg.cooldownEndsAt, true);
    } else {
      samStartCooldown(SAM_STFU_COOLDOWN_MS);
    }
    // SFX on guest wrappers: the rebellion succeeded, everyone hears it.
    if (identity.kind === "guest" || identity.kind === "editor") {
      playCardSfx("stfu");
    }
  }

  /** Timeout broadcast from the host's window clock: clear the window,
   *  refund any local vote reservation (timeout = refund), and sync
   *  cooldown. Guest tabs' own clocks also fire — samClearWindow is
   *  guarded (no windowId → no-op) so double-handling is harmless. */
  function samHandleCooldown(msg: SamCooldownEvent): void {
    if (samWindowIdRef.current !== null) {
      samRefundOwnCard(samWindowIdRef.current);
    }
    samClearWindow();
    samStartCooldown(msg.cooldownEndsAt, true);
  }

  // Ref-based so onMessage can call it without deps
  const reconcileMicRef = useRef<() => void>(() => {});
  reconcileMicRef.current = () => {
    const muted = hostMutedRef.current || stfuMutedRef.current || muteAllRef.current;
    // Force-mute for STFU and mute-all (circuit breaker re-asserts).
    // Individual host mutes are advisory (guest can self-unmute).
    if (stfuMutedRef.current || muteAllRef.current) {
      muteIframeRef.current?.contentWindow?.postMessage({ mic: false }, "*");
      startCircuitBreaker();
    } else if (!hostMutedRef.current && !selfMutedRef.current) {
      // All force mutes cleared, not host-muted, not self-muted: actively unmute.
      // Without this, the VDO.Ninja mic stays muted after STFU/mute-all expires
      // because nothing else sends { mic: true }.
      // If the guest self-muted, we DON'T force-unmute them.
      muteIframeRef.current?.contentWindow?.postMessage({ mic: true }, "*");
    }
    // Force mutes just cleared (audit #12): if the guest self-toggled
    // during the force mute, the panels' micState is stale — the toggle's
    // own broadcast was suppressed, and programmatic mic:true/false below
    // doesn't fire VDO's manual-toggle event. Republish the settled state.
    if (
      !stfuMutedRef.current && !muteAllRef.current && micStateDirtyRef.current &&
      identity.kind === "guest"
    ) {
      micStateDirtyRef.current = false;
      send({ type: "micState", seat: identity.seat, selfMuted: selfMutedRef.current, ts: Date.now() });
    }
    setIsMuted(muted);
  };

  // Memoize callback so the effect inside useVdoNinja doesn't resubscribe.
  const onMessage = useCallback(
    (msg: EventPayload) => {
      switch (msg.type) {
        case "rosterUpdate":
          setRoster(msg.names);
          saveRoster(msg.names);
          // Note: the underlay persists its own hostName/roster in its own
          // localStorage (different OBS browser source). The writes here
          // only cache for this /play browser, which reads hostName from
          // roster state, not localStorage.
          if (msg.hostName !== undefined) {
            try { window.localStorage.setItem("gamified.hostName.v1", msg.hostName); } catch {}
            if (msg.hostName) setHostName(msg.hostName);
          }
          // Push the guest's or host's roster name into VDO.Ninja as their
          // label. This keeps chat labels in sync with producer-set names, so
          // featured chat shows the right name even after a refresh.
          // Guard with lastPushedLabelRef to avoid re-posting on every
          // rosterUpdate (idempotent but produces redundant VDO.Ninja peer
          // announcements if left unchecked).
          if (identity.kind === "guest") {
            const newName = msg.names[identity.seat];
            const lastPushed = lastPushedLabelRef.current ?? identity.label;
            if (newName && newName !== lastPushed) {
              muteIframeRef.current?.contentWindow?.postMessage({ label: newName }, "*");
              lastPushedLabelRef.current = newName;
            }
            // Update effective label so local chat, card sender, and header
            // use the producer-set name instead of the stale URL param.
            if (newName && newName !== effectiveLabelRef.current) {
              setEffectiveLabel(newName);
            }
          } else if (identity.kind === "host" && msg.hostName !== undefined) {
            const lastPushed = lastPushedLabelRef.current ?? identity.label;
            if (msg.hostName !== lastPushed) {
              muteIframeRef.current?.contentWindow?.postMessage({ label: msg.hostName }, "*");
              lastPushedLabelRef.current = msg.hostName;
            }
            if (msg.hostName !== effectiveLabelRef.current) {
              setEffectiveLabel(msg.hostName);
            }
          }
          break;
        case "cardReset": {
          // Idempotent: only act when the producer's epoch is strictly newer
          // than the highest one we've already applied. A re-broadcast (e.g.
          // in response to our mount-time getResetEpoch) will no-op cleanly.
          if (msg.resetEpoch <= lastResetSeenRef.current) {
            if (import.meta.env.DEV) {
              console.log(
                "[play] ignoring stale cardReset",
                msg.resetEpoch,
                "<= seen",
                lastResetSeenRef.current,
              );
            }
            break;
          }
          lastResetSeenRef.current = msg.resetEpoch;
          saveLastResetSeen(msg.resetEpoch);
          const zero = { stfu: 0, micdrop: 0, wrapitup: 0 };
          setCardUses(zero);
          saveCardUses(identity, zero);
          if (import.meta.env.DEV) {
            console.log("[play] applied cardReset epoch=", msg.resetEpoch);
          }
          break;
        }
        case "trackerUpdate":
          // Always show the tracker section. Empty title = "Waiting..." placeholder.
          setTracker({ title: msg.title, answers: msg.answers });
          break;
        // Other event types (emoji, calibration, getResetEpoch)
        // are for the overlay/producer — the wrapper itself doesn't react.
        case "cardPlay": {
          // Play SFX so everyone hears the card sound.
          // Skip if this guest sent it — playCard() already played it locally.
          const isSelf =
            identity.kind === "guest" &&
            msg.from.kind === "guest" &&
            msg.from.seat === identity.seat;
          if (!isSelf) {
            playCardSfx(msg.cardId);
          }

          // STFU area mute: all guests except player and host
          if (msg.cardId === "stfu" && identity.kind === "guest" && !isSelf) {
            stfuMutedRef.current = true;
            reconcileMicRef.current();
            startCircuitBreaker();
            // Reset timer on stacking: second STFU extends the window
            if (stfuMuteTimeoutRef.current !== null) {
              window.clearTimeout(stfuMuteTimeoutRef.current);
            }
            stfuMuteTimeoutRef.current = window.setTimeout(() => {
              stfuMutedRef.current = false;
              stfuMuteTimeoutRef.current = null;
              reconcileMicRef.current();
              // Circuit-breaker will stop on next tick if hostMutedRef is also false
            }, 10_000);
          }

          // STFU cooldown: when STFU is played, lock both STFU and
          // WRAP IT UP for 10s so the target can't counter with WRAP.
          // MIC DROP stays open. WRAP IT UP itself doesn't trigger this.
          if (msg.cardId === "stfu" && identity.kind === "guest") {
            startStfuCooldown();
          }
          break;
        }
        case "muteGuest": {
          if (identity.kind === "editor") break;
          // Mute-all targets guests only, not the host.
          // Individual mutes target specific seats (also guests only).
          const isTarget =
            (msg.target === "all" && identity.kind === "guest") ||
            (identity.kind === "guest" && identity.seat === msg.target);
          if (isTarget) {
            hostMutedRef.current = true;
            if (msg.target === "all") {
              // Mute-all is a FORCE mute — start circuit breaker so guests
              // can't self-unmute. Unlike individual host mutes (advisory),
              // only an explicit "unmute all" from the host releases it.
              muteAllRef.current = true;
              startCircuitBreaker();
            }
            muteIframeRef.current?.contentWindow?.postMessage({ mic: false }, "*");
            setIsMuted(true);
          }
          // Host/producer need the custom event for their UI indicators
          // regardless of whether they were the target.
          if (isTarget || identity.kind === "host") {
            window.dispatchEvent(
              new CustomEvent("gamified-mute-state", { detail: { seat: msg.target, muted: true } }),
            );
          }
          break;
        }
        case "unmuteGuest": {
          if (identity.kind === "editor") break;
          // Unmute-all targets guests only, not the host.
          const isTarget =
            (msg.target === "all" && identity.kind === "guest") ||
            (identity.kind === "guest" && identity.seat === msg.target);
          if (isTarget) {
            hostMutedRef.current = false;
            if (msg.target === "all") {
              // Clear mute-all force mute. reconcileMic will unmute the
              // guest (unless they self-muted). Circuit breaker stops
              // on next tick when it sees both stfuMuted and muteAll are false.
              muteAllRef.current = false;
            } else {
              // Individual unmute after a mute-all releases the mute-all
              // force for THIS seat (audit #2): the panel and underlay
              // already clear their "muteall" state for this seat — if
              // muteAllRef stayed true the 150ms circuit breaker would
              // keep killing the mic while every surface says LIVE.
              // The breaker self-stops on its next tick once both force
              // refs are false. Other seats keep their mute-all (an
              // explicit unmute-all or their own unmute releases them).
              // Timed STFU is NOT released here — it has its own expiry.
              muteAllRef.current = false;
            }
            reconcileMicRef.current();
          }
          if (isTarget || identity.kind === "host") {
            window.dispatchEvent(
              new CustomEvent("gamified-mute-state", { detail: { seat: msg.target, muted: false } }),
            );
          }
          break;
        }
        case "guestSelfUnmuted": {
          // A guest self-unmuted by clicking their mic in VDO.Ninja.
          // Host and producer: clear the SILENCED badge for that seat.
          // This doesn't affect STFU mutes (circuit breaker still re-asserts).
          if (identity.kind === "host" || identity.kind === "editor") {
            window.dispatchEvent(
              new CustomEvent("gamified-mute-state", {
                detail: { seat: msg.seat, muted: false, selfUnmuted: true },
              }),
            );
          }
          break;
        }
        case "micState": {
          // Host panel display sync: mirror the guest's true mic state.
          // Display-only — no mute machinery reacts to this.
          if (identity.kind === "host" || identity.kind === "editor") {
            window.dispatchEvent(
              new CustomEvent("gamified-mute-state", {
                detail: { seat: msg.seat, muted: msg.selfMuted, selfToggled: true },
              }),
            );
          }
          break;
        }
        case "buzzIn": {
          buzzOn(msg.seat);
          break;
        }
        case "buzzOff": {
          buzzOff(msg.seat);
          break;
        }
        case "samVote": {
          samHandleVote(msg.from, msg.windowId);
          break;
        }
        case "samStfu": {
          samHandleStfu(msg);
          break;
        }
        case "samCooldown": {
          samHandleCooldown(msg);
          break;
        }
        default:
          break;
      }
    },
    [identity, buzzOn, buzzOff],
  );

  const { iframeRef, send } = useVdoNinja({ onMessage });

  // Preload card SFX so first play is instant (no network delay).
  useEffect(() => { preloadCardSfx(); }, []);

  // Bridge ref so the onMessage handler (which closes over identity but
  // not iframeRef) can still reach the iframe for mute commands.
  const muteIframeRef = useRef<HTMLIFrameElement | null>(null);
  useEffect(() => {
    muteIframeRef.current = iframeRef.current;
  });

  // Detect when a host-muted guest self-unmutes by clicking their mic icon
  // inside the VDO.Ninja iframe.
  //
  // VDO.Ninja's iframe API posts mic-state-change events to the parent via
  // postMessage. The event is posted by pokeIframeAPI() in lib.js (line ~18454):
  //   parent.postMessage({ action: "mic-mute-state", value: session.muted }, ...)
  //
  // Key behavior confirmed from VDO.Ninja source code:
  // VDO.Ninja posts mic state changes as action: "mic-mute-state"
  // via the iframe API (requires ?iframetarget=* in the URL).
  //
  // Event fires ONLY when the guest clicks their own mic (toggleMute with !apply).
  // Does NOT fire when we programmatically mute via { mic: false } (apply=true).
  // value: true = muted, value: false = unmuted
  //
  // We track both directions in selfMutedRef so reconcileMic knows whether
  // the guest manually muted themselves — if so, we don't force-unmute
  // when STFU or host-mute clears (guest autonomy over their own mic).
  useEffect(() => {
    function onVdoMicEvent(e: MessageEvent) {
      // Origin check: only accept from VDO.Ninja domains
      if (e.origin !== "https://vdo.ninja" && e.origin !== "https://www.vdo.ninja") return;
      if (!e.data || typeof e.data !== "object") return;
      const data = e.data as Record<string, unknown>;
      if (data.action !== "mic-mute-state") return;
      if (typeof data.value !== "boolean") return;
      // Track self-mute state (both directions)
      selfMutedRef.current = data.value === true;
      // Broadcast the true mic state to host + producer panels (display
      // only). Suppressed while a force mute is active: a guest clicking
      // their mic mid-STFU/mute-all cannot change their real state (the
      // circuit breaker re-asserts), so we must not paint a false one.
      if (identity.kind === "guest" && !muteAllRef.current && !stfuMutedRef.current) {
        send({ type: "micState", seat: identity.seat, selfMuted: data.value === true, ts: Date.now() });
      } else if (identity.kind === "guest") {
        // Toggle DURING a force mute (audit #12): suppressed above, but
        // the guest's self-intent changed and the panels don't know. Mark
        // it dirty; the force-mute expiry path republishes the settled
        // state so the panel never goes stale (SELF-MUTED while live or
        // vice versa). Programmatic mic:true from reconcileMic does NOT
        // fire this VDO event, so this is the only correction point.
        micStateDirtyRef.current = true;
      }
      // value: false means the user clicked unmute
      if (data.value === false) {
        // If mute-all or STFU is active, ignore the self-unmute.
        // These are force mutes — guest cannot release them.
        if (muteAllRef.current || stfuMutedRef.current) return;
        // Only react if we're a host-muted guest (individual advisory mute)
        if (!hostMutedRef.current) return;
        if (identity.kind !== "guest") return;
        // Clear local mute state
        hostMutedRef.current = false;
        setIsMuted(false);
        // Broadcast to host + producer so they clear the SILENCED badge
        send({ type: "guestSelfUnmuted", seat: identity.seat, ts: Date.now() });
        // Dispatch local custom event for the host UI mute indicators
        window.dispatchEvent(
          new CustomEvent("gamified-mute-state", {
            detail: { seat: identity.seat, muted: false },
          }),
        );
      }
    }
    window.addEventListener("message", onVdoMicEvent);
    return () => window.removeEventListener("message", onVdoMicEvent);
  }, [identity, send]);

  // Unified cleanup: circuit-breaker interval, STFU timeout, cooldown interval, buzz auto-off.
  useEffect(() => {
    return () => {
      if (hostMuteIntervalRef.current !== null) {
        window.clearInterval(hostMuteIntervalRef.current);
      }
      if (stfuMuteTimeoutRef.current !== null) {
        window.clearTimeout(stfuMuteTimeoutRef.current);
      }
      if (stfuCooldownIntervalRef.current !== null) {
        window.clearInterval(stfuCooldownIntervalRef.current);
      }
      if (buzzTimerRef.current !== null) {
        window.clearTimeout(buzzTimerRef.current);
      }
      if (samWindowTimerRef.current !== null) {
        window.clearInterval(samWindowTimerRef.current);
      }
      if (samCooldownIntervalRef.current !== null) {
        window.clearInterval(samCooldownIntervalRef.current);
      }
    };
  }, []);

  // On mount, ask the producer to (re)announce the latest reset epoch and
  // current roster/tracker so we can catch up on anything broadcast while
  // we were closed. Small delay so the data channel is actually established.
  useEffect(() => {
    const id = window.setTimeout(() => {
      send({ type: "getResetEpoch", ts: Date.now() });
      send({ type: "getRoster", ts: Date.now() });
    }, 1500);
    return () => window.clearTimeout(id);
  }, [send]);

  // Inbound chat lives on a separate channel from `sendData` (see
  // src/lib/vdoninjaChat.ts). Append remote messages to the panel
  // (newest at bottom). Local sends are appended optimistically below
  // because the iframe doesn't reliably echo own messages.
  const onChatIncoming = useCallback(
    (msg: { msg: string; label: string; ts: number }) => {
      setChatMessages((prev) => {
        const next = [...prev, { id: nextChatId(), source: "remote" as const, ...msg }];
        return next.length > 300 ? next.slice(-300) : next;
      });
    },
    [],
  );
  const { send: sendChat } = useVdoNinjaChat(iframeRef, onChatIncoming);

  const sendChatMessage = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const ok = sendChat(trimmed);
      if (ok) {
        setChatMessages((prev) => {
          const next = [...prev, {
            id: nextChatId(),
            source: "local" as const,
            label: effectiveLabelRef.current,
            msg: trimmed,
            ts: Date.now(),
          }];
          return next.length > 300 ? next.slice(-300) : next;
        });
      }
      return ok;
    },
    [sendChat],
  );

  const iframeSrc = useMemo(() => {
    if (identity.kind === "host") {
      return buildHostIframeUrl({ push, label: identity.label });
    }
    if (identity.kind === "editor") {
      return buildEditorIframeUrl({ push, label: identity.label });
    }
    return buildIframeUrl({ push, label: identity.label });
  }, [identity, push]);

  // Editors are backstage crew — no cards, no emoji broadcasts. Their
  // panel is chat-only so they can coordinate with the room without
  // appearing in any guest-targetable surface.
  // Host gets cards + mute controls (no emojis). Guests get cards + emojis.
  const showCards = identity.kind !== "editor";
  const showEmojis = identity.kind === "guest";
  const showMuteControls = identity.kind === "host";
  const canFeature = identity.kind === "host";

  const featureMessage = useCallback(
    (msg: ChatMessage) => {
      const sanitized = sanitizeForOverlay(msg.msg);
      if (!sanitized) return;
      // Use the VDO.Ninja label as the author. The roster label sync
      // (on rosterUpdate) keeps this label in sync with producer-set names.
      // ChatMessage carries only the label — no seat/UUID to resolve through.
      send({ type: "chatToScreen", author: msg.label, message: sanitized, layout: layoutRef.current, ts: Date.now() });
    },
    [send],
  );

  const clearChatScreen = useCallback(() => {
    send({ type: "chatToScreenClear", ts: Date.now() });
  }, [send]);

  const fireEmoji = useCallback(
    (emoji: Emoji) => {
      const now = Date.now();
      if (now - lastEmojiTsRef.current < 150) return;
      lastEmojiTsRef.current = now;
      send({
        type: "emoji",
        from:
          identity.kind === "guest"
            ? { kind: "guest", seat: identity.seat, label: effectiveLabelRef.current }
            : { kind: "host", label: effectiveLabelRef.current },
        emoji,
        ts: Date.now(),
      });
      setEmojiPulse(emoji);
      // Visual feedback window — clears the pulse highlight after the animation.
      window.setTimeout(() => {
        setEmojiPulse((current) => (current === emoji ? null : current));
      }, 250);
    },
    [identity, send],
  );

  const playCard = useCallback(
    (card: Card, target: { seat: CardTarget; label: string }) => {
      send({
        type: "cardPlay",
        from:
          identity.kind === "guest"
            ? { kind: "guest", seat: identity.seat, label: effectiveLabelRef.current }
            : { kind: "host", label: effectiveLabelRef.current },
        cardId: card.id,
        targetSeat: target.seat,
        targetLabel: target.label,
        layout: layoutRef.current,
        ts: Date.now(),
      });
      // Play SFX locally so the guest who played the card hears it immediately.
      playCardSfx(card.id);
      // Start cooldown locally for STFU. VDO.Ninja doesn't echo P2P events
      // back to the sender, so without this the sender's WRAP IT UP stays
      // available while everyone else is locked.
      if (card.id === "stfu" && identity.kind === "guest") {
        startStfuCooldown();
      }
      setCardUses((prev) => {
        const next = { ...prev, [card.id]: prev[card.id] + 1 };
        saveCardUses(identity, next);
        return next;
      });
      setActiveCard(null);
    },
    [identity, send],
  );

  // Build the target list — every seat in this layout except the local
  // guest. When the local user is host or editor, no seat is theirs, so all
  // layout seats appear. Guests can also play WRAP IT UP and MIC DROP on Sam
  // (Lemz, 2026-12-16: he plays along like a panelist); STFU on Sam stays the
  // vote. The editor is never a target.
  const targets = useMemo(() => {
    return seats
      .filter((s) => identity.kind !== "guest" || s !== identity.seat)
      .map((s): { seat: CardTarget; label: string } => ({ seat: s, label: roster[s] }));
  }, [identity, roster, seats]);
  const targetsFor = useCallback(
    (card: Card) =>
      identity.kind === "guest" && card.id !== "stfu" ? [...targets, { seat: "host" as const, label: hostName }] : targets,
    [identity, targets, hostName],
  );

  // Tracker grid rows: pair left/right seats by row position
  // (L1+R1, L2+R2, [L3+R3]) — 4-guest shows get a 2-row grid.
  const trackerRows = useMemo(() => {
    const left = seats.filter((s) => s[0] === "L");
    const right = seats.filter((s) => s[0] === "R");
    return Array.from(
      { length: Math.max(left.length, right.length) },
      (_, row) => [left[row], right[row]] as const,
    ).filter(([l, r]) => !!l && !!r);
  }, [seats]);

  return (
    <div style={styles.shell}>
      <div style={styles.iframeWrap}>
        <iframe
          ref={iframeRef}
          src={iframeSrc}
          allow="camera; microphone; fullscreen; display-capture; autoplay"
          style={styles.iframe}
          title="VDO.Ninja"
        />
      </div>

      <aside style={styles.panel}>
        <header style={styles.header}>
          <span style={styles.headerLabel}>{effectiveLabel.toUpperCase()}</span>
          <span style={styles.wordmark}>GAMIFIED</span>
          <LiveIndicator />
        </header>

        {showCards && (
          <section style={styles.cardRow}>
            {CARDS.map((card) => (
              <CardButton
                key={card.id}
                card={card}
                uses={cardUses[card.id]}
                cooldown={card.id === "stfu" || card.id === "wrapitup" ? stfuCooldown : null}
                onClick={() => setActiveCard(card)}
              />
            ))}
          </section>
        )}

        {showEmojis && (
          <section style={styles.emojiGrid}>
            {EMOJIS.map((emoji) => (
              <EmojiButton
                key={emoji}
                emoji={emoji}
                pulsing={emojiPulse === emoji}
                onClick={() => fireEmoji(emoji)}
              />
            ))}
          </section>
        )}

        {identity.kind === "guest" && (
          <SamVotePanel
            votes={samVotes.length}
            threshold={samVoteThreshold(layoutRef.current)}
            secondsLeft={samSecondsLeft}
            myVote={samMyVote}
            cooldown={samCooldown}
            cueFlash={samCueFlash}
            noCardLeft={samNoCardLeftRef.current}
            onVote={() => {
              if (identity.kind !== "guest") return;
              if (samCooldown !== null) return;
              if (samMyVote !== null) return;
              // Reserving the STFU card requires one to be spare.
              const stfuCard = CARDS.find((c) => c.id === "stfu");
              if (cardUses.stfu >= (stfuCard?.usesPerTopic ?? 1)) return;
              const windowId = samWindowIdRef.current ?? Date.now();
              // Reserve the STFU card NOW (audit #13): the vote holds the
              // card until the window resolves — success converts to a burn,
              // timeout refunds it. Blocks spending the ordinary STFU on a
              // second action while the vote is live.
              samReserveOwnCard(windowId);
              send({
                type: "samVote",
                from: { kind: "guest", seat: identity.seat, label: effectiveLabelRef.current },
                windowId,
                ts: Date.now(),
              });
              // VDO.Ninja doesn't echo back to the sender — count locally too.
              samHandleVote(
                { kind: "guest", seat: identity.seat, label: effectiveLabelRef.current },
                windowId,
              );
            }}
          />
        )}

        {showMuteControls && (
          <HostMutePanel roster={roster} send={send} seats={seats} />
        )}

        {identity.kind === "host" && (
          <div style={{ marginTop: 4 }}>
            <div style={{
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: 1.5,
              color: NEON.pink,
              textShadow: `0 0 10px ${NEON.pink}88`,
              marginBottom: 4,
            }}>
              BUZZERS
            </div>
            <BuzzPanel
              roster={roster}
              buzzingSeats={buzzingSeats}
              variant="play"
              seats={seats}
            />
          </div>
        )}

        {identity.kind === "guest" && (
          <BuzzPanel
            roster={roster}
            buzzingSeats={buzzingSeats}
            isBuzzing={buzzingSeats.has(identity.seat)}
            seats={seats}
            onBuzzToggle={() => {
              const nowOn = !buzzingSeats.has(identity.seat);
              if (nowOn) {
                buzzOn(identity.seat);
                send({ type: "buzzIn", seat: identity.seat, ts: Date.now() });
                // Auto-off after 5m so nobody stays buzzing forever.
                if (buzzTimerRef.current !== null) window.clearTimeout(buzzTimerRef.current);
                buzzTimerRef.current = window.setTimeout(() => {
                  buzzOff(identity.seat);
                  send({ type: "buzzOff", seat: identity.seat, ts: Date.now() });
                  buzzTimerRef.current = null;
                }, BUZZ_AUTO_OFF_MS);
              } else {
                buzzOff(identity.seat);
                send({ type: "buzzOff", seat: identity.seat, ts: Date.now() });
                // Manual off cancels the auto-off timer.
                if (buzzTimerRef.current !== null) {
                  window.clearTimeout(buzzTimerRef.current);
                  buzzTimerRef.current = null;
                }
              }
            }}
            variant="play"
          />
        )}

        <div style={{ flex: "0 0 auto", marginTop: 4 }}>
            <div style={{
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: 1.5,
              color: "#ffd700",
              textShadow: "0 0 10px rgba(255,215,0,0.53)",
              marginBottom: 4,
            }}>
              PANELIST ANSWERS{tracker.title ? ` - ${tracker.title}` : " - WAITING"}
            </div>
            <div style={{
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}>
              {trackerRows.map(([left, right]) => (
                <div key={left} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                  {([left, right] as const).map((seat) => {
                    const answer = tracker.answers[seat] || "";
                    return (
                      <div key={seat} style={{
                        padding: "5px 8px",
                        borderRadius: 6,
                        border: "1px solid #1f1f30",
                        background: "#0e0e16",
                        minHeight: 42,
                      }}>
                        <div style={{
                          fontSize: 10,
                          fontWeight: 800,
                          textTransform: "uppercase",
                          letterSpacing: 0.5,
                          color: "#8a8aa3",
                          marginBottom: 1,
                        }}>
                          {roster[seat]}
                        </div>
                        <div style={{
                          fontFamily: '"Orbitron", system-ui, sans-serif',
                          fontWeight: 900,
                          fontSize: 13,
                          color: answer ? "#ffe866" : "#8a8aa3",
                          textShadow: answer
                            ? "0 0 8px rgba(255,232,102,0.4)"
                            : "none",
                          fontStyle: answer ? "normal" : "italic",
                          textTransform: answer ? "uppercase" : "none",
                          opacity: answer ? 1 : 0.35,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}>
                          {answer || "Waiting…"}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>

        <ChatPanel
          messages={chatMessages}
          onSend={sendChatMessage}
          onFeature={canFeature ? featureMessage : undefined}
          onClearScreen={canFeature ? clearChatScreen : undefined}
          silenced={isMuted}
        />
      </aside>

      {activeCard && (
        <TargetPickerModal
          card={activeCard}
          targets={targetsFor(activeCard)}
          onPick={(target) => playCard(activeCard, target)}
          onClose={() => setActiveCard(null)}
        />
      )}
    </div>
  );
}

// ── pieces ───────────────────────────────────────────────────────────────

function LiveIndicator() {
  return (
    <span style={styles.live}>
      <span style={styles.liveDot} />
      LIVE
    </span>
  );
}

interface CardButtonProps {
  card: Card;
  uses: number;
  /** Seconds remaining on cooldown (STFU and WRAP IT UP). null = not on cooldown. */
  cooldown: number | null;
  onClick: () => void;
}

interface SamVotePanelProps {
  /** Current vote tally in the open window. */
  votes: number;
  /** Votes needed to land the STFU. */
  threshold: number;
  /** Seconds left in the window; null when no window is open. */
  secondsLeft: number | null;
  /** Local guest's vote in this window, if cast. */
  myVote: string | null;
  /** Mechanic cooldown seconds; null when armed. */
  cooldown: number | null;
  /** True for 1.5s after the first vote from someone else lands. */
  cueFlash: boolean;
  /** True when the guest's STFU card is exhausted — panel locks with
   *  "NO CARD LEFT" so the burn state is unmissable on camera. */
  noCardLeft: boolean;
  onVote: () => void;
}

/**
 * STFU-on-Sam vote panel — the guest-side "rebellion" button.
 *
 * States:
 *  - ARMED: idle button, gold-red theme, no window open.
 *  - IN WINDOW (not voted): shows tally bar n/threshold + countdown; the
 *    button reads "ADD MY VOTE". A first vote from someone else fires
 *    the flash cue so the rebellion is visible before it lands.
 *  - IN WINDOW (voted): button dims to "VOTE CAST", bar keeps filling.
 *  - COOLDOWN: shows the countdown; disabled.
 *  - NO CARD LEFT: STFU uses exhausted for the topic — disabled.
 *
 * NEVER rendered for host/editor: Sam's wrapper tallies silently and the
 * editor has no cards. See docs/stfu-on-sam.md §Visibility.
 */
function SamVotePanel({
  votes,
  threshold,
  secondsLeft,
  myVote,
  cooldown,
  cueFlash,
  noCardLeft,
  onVote,
}: SamVotePanelProps) {
  const stfuGlow = "#ff2e6b";
  const windowOpen = secondsLeft !== null;
  const voted = myVote !== null;
  const disabled = cooldown !== null || (windowOpen && voted) || noCardLeft;
  const pct = Math.min(100, (votes / threshold) * 100);
  return (
    <section style={{
      display: "flex",
      flexDirection: "column",
      gap: 4,
      padding: "6px 8px",
      borderRadius: 8,
      border: `1px solid ${cueFlash ? stfuGlow : "#1f1f30"}`,
      background: cueFlash ? "rgba(255,46,107,0.12)" : "#0e0e16",
      transition: "border-color 300ms ease-out, background 300ms ease-out",
      boxShadow: cueFlash ? `0 0 18px ${stfuGlow}66` : "none",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{
          fontSize: 10,
          fontWeight: 800,
          letterSpacing: 1.5,
          color: stfuGlow,
          textShadow: `0 0 10px ${stfuGlow}88`,
        }}>
          SHUT THE HOST UP
        </span>
        {windowOpen && (
          <span style={{
            fontFamily: '"Orbitron", system-ui, sans-serif',
            fontSize: 11,
            fontWeight: 900,
            color: secondsLeft !== null && secondsLeft <= 10 ? stfuGlow : "#8a8aa3",
          }}>
            {secondsLeft}s
          </span>
        )}
      </div>
      {windowOpen && (
        <div style={{
          height: 6,
          borderRadius: 3,
          background: "#1a1a28",
          overflow: "hidden",
        }}>
          <div style={{
            width: `${pct}%`,
            height: "100%",
            borderRadius: 3,
            background: `linear-gradient(90deg, ${stfuGlow}, #ff7700)`,
            transition: "width 300ms ease-out",
          }} />
        </div>
      )}
      {windowOpen && (
        <div style={{ fontSize: 9, color: "#8a8aa3", letterSpacing: 0.5 }}>
          {voted ? "YOUR VOTE IS IN" : `${votes} / ${threshold} VOTES`}
        </div>
      )}
      <button
        onClick={onVote}
        disabled={disabled}
        style={{
          position: "relative",
          padding: "6px 10px",
          borderRadius: 6,
          cursor: disabled ? "not-allowed" : "pointer",
          border: `1px solid ${disabled ? "#2a2a3a" : stfuGlow}`,
          background: disabled ? "#12121c" : "rgba(255,46,107,0.14)",
          color: disabled ? "#5a5a6e" : "#ff8fae",
          fontFamily: '"Orbitron", system-ui, sans-serif',
          fontWeight: 900,
          fontSize: 11,
          letterSpacing: 1,
          textTransform: "uppercase",
          transition: "all 200ms ease-out",
        }}
      >
        {cooldown !== null
          ? `COOLDOWN ${cooldown}s`
          : noCardLeft
            ? "NO CARD LEFT"
            : windowOpen
              ? voted
                ? "VOTE CAST"
                : "ADD MY VOTE"
              : votes >= threshold
                ? "IT LANDED"
                : "PLAY STFU ON SAM"}
      </button>
    </section>
  );
}

function CardButton({ card, uses, cooldown, onClick }: CardButtonProps) {
  const remaining = card.usesPerTopic - uses;
  const used = remaining <= 0;
  const onCooldown = cooldown !== null && cooldown > 0 && !used;
  const theme = cardThemes[card.id];
  const slug = card.shortName ?? card.name;
  const [hovered, setHovered] = useState(false);
  // Cooldown visual: card stays coloured but icon/slug dimmer, counter replaced
  // by Orbitron countdown in theme colour, faint theme-colour border pulse animation.
  const dimmed = onCooldown ? 0.7 : 1;
  const iconDimmed = onCooldown ? 0.6 : 1;
  // Derive cooldown border/glow from the card's own theme colour
  const cooldownBorder = `${theme.glow}88`;
  const cooldownGlow = `${theme.glow}33`;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={used || onCooldown}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        ...styles.card,
        background: used ? "#15151f" : theme.tint,
        borderColor: used ? "#222230" : onCooldown ? cooldownBorder : theme.edge,
        color: used ? NEON.textDim : NEON.text,
        boxShadow: used
          ? "none"
          : onCooldown
            ? `0 0 8px ${cooldownGlow}`
            : hovered
              ? `0 0 28px ${theme.glow}88, inset 0 0 30px ${theme.glow}44`
              : `0 0 18px ${theme.glow}66, inset 0 0 24px ${theme.glow}33`,
        opacity: used ? 0.55 : 1,
        textAlign: "center",
        position: "relative",
        overflow: "hidden",
        ...(onCooldown ? { animation: "cooldownPulse 1.2s ease-in-out infinite" } : {}),
      }}
    >
      {/* Hover glow layer */}
      {!used && !onCooldown && (
        <div
          style={{
            position: "absolute",
            inset: -20,
            borderRadius: "inherit",
            opacity: hovered ? 0.55 : 0,
            transition: "opacity 300ms ease",
            pointerEvents: "none",
            filter: "blur(28px)",
            background: `radial-gradient(circle at center, ${theme.glow}66, transparent 70%)`,
          }}
        />
      )}
      <div style={{ ...styles.cardIconWrap, opacity: iconDimmed }}>{card.icon}</div>
      <span style={{
        ...styles.cardSlug,
        color: used ? NEON.textDim : theme.glow,
        textShadow: used ? "none" : `0 0 12px ${theme.glow}66, 0 0 28px ${theme.glow}44`,
        opacity: dimmed,
        transition: "opacity 250ms ease-out",
      }}>
        {slug}
      </span>
      <span style={{
        ...styles.cardSubtitle,
        color: used ? NEON.textDim : theme.glow,
        opacity: onCooldown ? 0.5 : 0.75,
        transition: "opacity 250ms ease-out",
      }}>
        {card.subtitle}
      </span>
      {/* Counter area: shows cooldown, "used", or remaining count */}
      {onCooldown ? (
        <span style={{
          fontFamily: '"Orbitron", system-ui, sans-serif',
          fontWeight: 900,
          fontSize: 14,
          color: theme.glow,
          textShadow: `0 0 8px ${theme.glow}66`,
          textAlign: "center",
          marginTop: 2,
        }}>
          {cooldown}s
        </span>
      ) : (
        <span style={styles.cardCounter}>
          {used
            ? "used"
            : `${remaining} of ${card.usesPerTopic} left · this topic`}
        </span>
      )}
    </button>
  );
}

interface EmojiButtonProps {
  emoji: Emoji;
  pulsing: boolean;
  onClick: () => void;
}

function EmojiButton({ emoji, pulsing, onClick }: EmojiButtonProps) {
  const [hovered, setHovered] = useState(false);
  const brand = EMOJI_COLOURS[emoji];
  // Build hover glow from per-emoji brand data for visibility on video backgrounds.
  // core = radial gradient centre opacity, spread = outer glow radius in px.
  const outerGlow = brand ? `0 0 ${brand.spread}px ${brand.hex}b3` : "";
  const innerGlow = brand ? `inset 0 0 ${Math.round(brand.spread / 2)}px ${brand.hex}33` : "";
  const coreAlpha = brand ? Math.round(brand.core * 255).toString(16).padStart(2, "0") : "00";
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        ...styles.emoji,
        transform: pulsing ? "scale(1.15)" : "scale(1)",
        boxShadow: pulsing
          ? `0 0 22px ${NEON.cyan}cc, 0 0 12px ${NEON.pink}99`
          : hovered && brand
            ? `${outerGlow}, ${innerGlow}`
            : "0 0 0 1px rgba(255,255,255,0.04)",
        background: pulsing
          ? "rgba(34, 226, 255, 0.15)"
          : hovered && brand
            ? `radial-gradient(circle at center, ${brand.hex}${coreAlpha}, #13131c 70%)`
            : "#13131c",
        border: hovered && brand ? `1px solid ${brand.hex}66` : 0,
        transition:
          "transform 120ms ease-out, box-shadow 180ms ease-out, background 180ms ease-out, border-color 180ms ease-out",
      }}
    >
      <span style={{
        ...styles.emojiGlyph,
        filter: hovered && brand ? `drop-shadow(0 0 6px ${brand.hex}99)` : "none",
        transition: "filter 180ms ease-out",
      }}>{emoji}</span>
    </button>
  );
}

// ── chat panel ───────────────────────────────────────────────────────────

interface ChatPanelProps {
  messages: readonly ChatMessage[];
  onSend: (text: string) => boolean;
  onFeature?: (msg: ChatMessage) => void;
  onClearScreen?: () => void;
  silenced?: boolean;
}

function ChatPanel({ messages, onSend, onFeature, onClearScreen, silenced }: ChatPanelProps) {
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [colonMatch, setColonMatch] = useState<ColonMatch | null>(null);
  const [colonHighlight, setColonHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Always pin to newest message. No smart scroll - producer and guests
  // need to see every new message immediately, regardless of scroll position.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const submit = () => {
    const processed = replaceAllColonTokens(draft);
    if (!processed.trim()) return;
    if (onSend(processed)) {
      setDraft("");
      setColonMatch(null);
    }
  };

  const insertEmoji = (e: string) => {
    const input = inputRef.current;
    if (!input) {
      setDraft((d) => d + e);
      return;
    }
    const start = input.selectionStart ?? draft.length;
    const end = input.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + e + draft.slice(end);
    setDraft(next);
    // Restore caret right after the inserted glyph (next tick to let the
    // controlled input re-render with the new value first).
    requestAnimationFrame(() => {
      input.focus();
      const caret = start + e.length;
      input.setSelectionRange(caret, caret);
    });
  };

  const insertColonEmoji = (emoji: string, match: ColonMatch) => {
    const input = inputRef.current;
    const before = draft.slice(0, match.start);
    const after = draft.slice(match.end);
    const next = before + emoji + after;
    setDraft(next);
    setColonMatch(null);
    setColonHighlight(0);
    if (input) {
      const caret = match.start + emoji.length;
      requestAnimationFrame(() => {
        input.focus();
        input.setSelectionRange(caret, caret);
      });
    }
  };

  const onInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const el = e.target;
    const newVal = el.value;
    const cursorPos = el.selectionStart ?? newVal.length;

    // Check for auto-insert: if the character just typed is a non-word
    // character and there's an exact-match colon token behind it, replace.
    if (cursorPos > 0 && !/[a-zA-Z0-9]/.test(newVal[cursorPos - 1])) {
      const result = tryAutoInsert(newVal, cursorPos);
      if (result) {
        setDraft(result.text);
        setColonMatch(null);
        setColonHighlight(0);
        if (inputRef.current) {
          requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.setSelectionRange(result.cursorPos, result.cursorPos);
          });
        }
        return;
      }
    }

    setDraft(newVal);

    // Check for active colon token
    const match = findColonToken(newVal, cursorPos);
    setColonMatch(match && match.suggestions.length > 0 ? match : null);
    setColonHighlight(0);
  };

  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Colon autocomplete navigation
    if (colonMatch && colonMatch.suggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setColonHighlight((h) => (h + 1) % colonMatch.suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setColonHighlight((h) => h === 0 ? colonMatch.suggestions.length - 1 : h - 1);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && colonMatch.suggestions.length > 0)) {
        e.preventDefault();
        const suggestion = colonMatch.suggestions[colonHighlight];
        insertColonEmoji(suggestion.emoji, colonMatch);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setColonMatch(null);
        return;
      }
    }

    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape" && pickerOpen) {
      setPickerOpen(false);
    }
  };

  return (
    <section style={styles.chatSection}>
      <div style={styles.chatHeader}>CHAT</div>
      <div ref={listRef} style={styles.chatList}>
        {messages.length === 0 ? (
          <div style={styles.chatEmpty}>
            Quiet so far — say something.
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} style={{ ...styles.chatRow, gap: 4 }}>
              <span
                style={{
                  ...styles.chatLabel,
                  color: m.source === "local" ? NEON.pink : NEON.cyan,
                }}
              >
                {m.source === "local" ? "you" : m.label}
              </span>
              <span style={styles.chatBody}>{renderLinks(m.msg)}</span>
              {onFeature && (
                <button
                  type="button"
                  onClick={() => onFeature(m)}
                  style={{
                    background: "transparent",
                    color: NEON.pink,
                    border: `1px solid ${NEON.pink}55`,
                    borderRadius: 4,
                    padding: "3px 8px",
                    fontSize: 11,
                    fontWeight: 800,
                    textTransform: "uppercase",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    lineHeight: 1.3,
                  }}
                >
                  Feature
                </button>
              )}
            </div>
          ))
        )}
      </div>
      <div style={styles.chatComposerWrap}>
        {colonMatch && colonMatch.suggestions.length > 0 && (
          <div style={styles.colonPicker}>
            {colonMatch.suggestions.map((s, i) => (
              <button
                key={`${s.alias}-${i}`}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  insertColonEmoji(s.emoji, colonMatch);
                }}
                style={{
                  ...styles.colonPickerBtn,
                  background: i === colonHighlight ? `${NEON.cyan}22` : "transparent",
                  borderColor: i === colonHighlight ? `${NEON.cyan}55` : "transparent",
                }}
              >
                <span style={styles.colonPickerEmoji}>{s.emoji}</span>
                <span style={styles.colonPickerAlias}>:{s.alias}</span>
              </button>
            ))}
          </div>
        )}
        {silenced && (
          <div
            style={{
              background: "rgba(255, 46, 107, 0.15)",
              border: "1px solid #ff2e6b",
              borderRadius: 8,
              padding: "6px 12px",
              color: "#ff2e6b",
              fontWeight: 800,
              fontSize: 11,
              letterSpacing: 2,
              textAlign: "center",
              textTransform: "uppercase",
              marginBottom: 4,
            }}
          >
            {"\u{1F507}"} SILENCED
          </div>
        )}
        <div style={styles.chatComposer}>
          <input
            ref={inputRef}
            type="text"
            value={draft}
            placeholder="Type a message... use : for emojis"
            onChange={onInputChange}
            onKeyDown={onInputKeyDown}
            style={styles.chatInput}
            spellCheck
          />
          <button
            type="button"
            onClick={() => setPickerOpen((v) => !v)}
            aria-label="Emoji picker"
            style={{
              ...styles.chatIconBtn,
              color: pickerOpen ? NEON.cyan : NEON.textDim,
            }}
          >
            {"\u{1F642}"}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!draft.trim()}
            style={{
              ...styles.chatSendBtn,
              opacity: draft.trim() ? 1 : 0.5,
              cursor: draft.trim() ? "pointer" : "default",
            }}
          >
            Send
          </button>
        </div>
        {pickerOpen && (
          <div style={styles.chatPicker} role="menu">
            <button
              type="button"
              onClick={() => setPickerOpen(false)}
              aria-label="Close emoji picker"
              style={{
                position: "absolute",
                top: 4,
                right: 6,
                appearance: "none",
                background: "transparent",
                border: 0,
                color: NEON.textDim,
                cursor: "pointer",
                fontSize: 14,
                fontWeight: 700,
                lineHeight: 1,
                padding: "2px 4px",
                fontFamily: "inherit",
                zIndex: 1,
              }}
            >
              {"\u2715"}
            </button>
            {CHAT_EMOJIS.map((e) => (
              <button
                key={e}
                type="button"
                onClick={() => insertEmoji(e)}
                title={emojiShorthand(e) ? `:${emojiShorthand(e)}` : undefined}
                style={styles.chatPickerBtn}
              >
                {e}
              </button>
            ))}
          </div>
        )}
      </div>
      {onClearScreen && (
        <button
          type="button"
          onClick={onClearScreen}
          style={{
            background: "transparent",
            color: "#ff5454",
            border: "1px solid #ff5454",
            borderRadius: 6,
            padding: "4px 10px",
            fontSize: 9,
            fontWeight: 800,
            textTransform: "uppercase",
            cursor: "pointer",
            width: "100%",
            marginTop: 4,
          }}
        >
          Clear from Screen
        </button>
      )}
    </section>
  );
}

interface TargetPickerModalProps {
  card: Card;
  targets: ReadonlyArray<{ seat: CardTarget; label: string }>;
  onPick: (target: { seat: CardTarget; label: string }) => void;
  onClose: () => void;
}

function TargetPickerModal({
  card,
  targets,
  onPick,
  onClose,
}: TargetPickerModalProps) {
  const theme = cardThemes[card.id];
  return (
    <div
      role="dialog"
      aria-modal="true"
      style={styles.modalScrim}
      onClick={onClose}
    >
      <div style={styles.modalPanel} onClick={(e) => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={{ ...styles.modalKicker, color: theme.glow }}>
            Play card on…
          </span>
          <span
            style={{
              ...styles.modalTitle,
              color: theme.glow,
              textShadow: `0 0 18px ${theme.glow}aa`,
            }}
          >
            {card.name}
          </span>
        </div>

        <div style={styles.targetGrid}>
          {targets.map((t) => (
            <button
              key={t.seat}
              type="button"
              onClick={() => onPick(t)}
              style={{
                ...styles.targetButton,
                borderColor: theme.edge,
                boxShadow: `0 0 14px ${theme.glow}55, inset 0 0 28px ${theme.glow}22`,
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        <button type="button" onClick={onClose} style={styles.modalCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function MissingParamsHelp() {
  return (
    <div style={styles.shell}>
      <div style={{ ...styles.iframeWrap, ...styles.helpBox }}>
        <h1 style={{ color: NEON.pink, marginBottom: 8 }}>Missing URL params</h1>
        <p style={{ color: NEON.textDim, maxWidth: 520, lineHeight: 1.5 }}>
          The /play wrapper needs <code>?seat=1..6&amp;push=&lt;id&gt;&amp;label=&lt;name&gt;</code>{" "}
          for guests (<code>?layout=4&amp;seat=1..4</code> on a 4-guest show),{" "}
          <code>?role=host&amp;push=&lt;id&gt;&amp;label=&lt;name&gt;</code> for the
          host, or <code>?role=editor&amp;push=&lt;id&gt;&amp;label=&lt;name&gt;</code> for
          the editor (chat-only, audio publish). A seat number outside the
          active layout's range also lands here — check the URL against
          the show's link sheet (URL recipes: docs/stfu-on-sam.md).
        </p>
      </div>
    </div>
  );
}

// ── host mute controls ──────────────────────────────────────────────────

interface HostMutePanelProps {
  roster: Record<SeatId, string>;
  send: (payload: EventPayload) => void;
  /** Seats in the active layout — the panel only lists/control these. */
  seats: readonly SeatId[];
}

function HostMutePanel({ roster, send, seats }: HostMutePanelProps) {
  const [mutedSeats, setMutedSeats] = useState<Set<SeatId>>(new Set());
  // Guests who self-muted via their own VDO.Ninja mic. Amber display,
  // distinct from host mutes; host-mute wins when both apply.
  const [selfMutedSeats, setSelfMutedSeats] = useState<Set<SeatId>>(new Set());

  // Listen for mute state changes from the data channel handler so
  // the host's UI stays in sync if a guest self-unmutes or if mute-all fires.
  useEffect(() => {
    const handler = (e: Event) => {
      const { seat, muted, selfToggled } = (e as CustomEvent<{
        seat: SeatId | "all";
        muted: boolean;
        selfToggled?: boolean;
      }>).detail;
      // micState mirror: guest self-toggled their own mic. Display-only
      // update; never touches the host-mute set.
      if (selfToggled) {
        if (seat === "all") return;
        setSelfMutedSeats((prev) => {
          const next = new Set(prev);
          if (muted) next.add(seat);
          else next.delete(seat);
          return next;
        });
        return;
      }
      setMutedSeats((prev) => {
        const next = new Set(prev);
        if (seat === "all") {
          if (muted) seats.forEach((s) => next.add(s));
          else next.clear();
        } else {
          if (muted) next.add(seat);
          else next.delete(seat);
        }
        return next;
      });
    };
    window.addEventListener("gamified-mute-state", handler);
    return () => window.removeEventListener("gamified-mute-state", handler);
  }, [seats]);

  const muteSeat = useCallback(
    (seat: SeatId) => {
      const currently = mutedSeats.has(seat);
      if (currently) {
        send({ type: "unmuteGuest", target: seat, ts: Date.now() });
        setMutedSeats((prev) => {
          const next = new Set(prev);
          next.delete(seat);
          return next;
        });
      } else {
        send({ type: "muteGuest", target: seat, ts: Date.now() });
        setMutedSeats((prev) => {
          const next = new Set(prev);
          next.add(seat);
          return next;
        });
      }
    },
    [mutedSeats, send],
  );
  const muteAll = useCallback(() => {
    send({ type: "muteGuest", target: "all", ts: Date.now() });
    setMutedSeats(new Set(seats));
  }, [send, seats]);
  const unmuteAll = useCallback(() => {
    send({ type: "unmuteGuest", target: "all", ts: Date.now() });
    setMutedSeats(new Set());
  }, [send]);

  return (
    <section style={styles.mutePanel}>
      <div style={styles.mutePanelHeader}>
        <span style={styles.mutePanelTitle}>GUEST MUTE</span>
        <button type="button" onClick={(e) => { unmuteAll(); e.currentTarget.blur(); }} style={styles.unmuteAllBtn}>
          UNMUTE ALL
        </button>
        <button type="button" onClick={(e) => { muteAll(); e.currentTarget.blur(); }} style={styles.muteAllBtn}>
          MUTE ALL
        </button>
      </div>
      <div style={styles.muteList}>
        {seats.map((seat) => {
          const muted = mutedSeats.has(seat);
          // Host-mute wins the display when both apply.
          const selfMuted = !muted && selfMutedSeats.has(seat);
          return (
            <button
              key={seat}
              type="button"
              onClick={(e) => { muteSeat(seat); e.currentTarget.blur(); }}
              style={{
                ...styles.muteRow,
                ...(muted ? styles.muteRowMuted : {}),
                ...(selfMuted ? styles.muteRowSelfMuted : {}),
              }}
            >
              <span style={muted ? styles.muteIconMuted : selfMuted ? styles.muteIconSelfMuted : styles.muteIcon}>
                {muted || selfMuted ? "🔇" : "🎤"}
              </span>
              <span style={{
                ...styles.muteName,
                ...(muted ? styles.muteNameMuted : {}),
                ...(selfMuted ? styles.muteNameSelfMuted : {}),
              }}>
                {roster[seat] || seat}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

// ── styles ───────────────────────────────────────────────────────────────

const styles: Record<string, CSSProperties> = {
  shell: {
    display: "flex",
    width: "100vw",
    height: "100vh",
    background: NEON.bg,
    color: NEON.text,
    fontFamily:
      '"Inter", system-ui, -apple-system, "Segoe UI", sans-serif',
  },
  iframeWrap: {
    flex: "0 0 80%",
    height: "100%",
    background: "#000",
    position: "relative",
  },
  iframe: {
    width: "100%",
    height: "100%",
    border: 0,
    display: "block",
  },
  panel: {
    flex: "0 0 20%",
    minWidth: 260,
    height: "100%",
    background: NEON.panelBg,
    borderLeft: `1px solid ${NEON.panelEdge}`,
    boxShadow: `inset 8px 0 32px ${NEON.purple}22`,
    display: "flex",
    flexDirection: "column",
    padding: "16px 14px",
    gap: 14,
    boxSizing: "border-box",
    overflowY: "auto",
  },
  header: {
    // Three-cell grid keeps the wordmark perfectly centered regardless
    // of how wide the guest label or LIVE indicator render.
    display: "grid",
    gridTemplateColumns: "1fr auto 1fr",
    alignItems: "center",
    gap: 8,
    paddingBottom: 10,
    borderBottom: `1px solid ${NEON.panelEdge}`,
  },
  headerLabel: {
    fontSize: 16,
    fontWeight: 800,
    letterSpacing: 1.5,
    color: NEON.cyan,
    textShadow: `0 0 14px ${NEON.cyan}aa`,
    justifySelf: "start",
  },
  live: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    fontSize: 11,
    letterSpacing: 1.5,
    color: NEON.pink,
    textShadow: `0 0 8px ${NEON.pink}cc`,
    justifySelf: "end",
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: "50%",
    background: NEON.pink,
    boxShadow: `0 0 10px ${NEON.pink}`,
    animation: "pulseDot 1.4s ease-in-out infinite",
  },
  cardRow: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr 1fr",
    gap: 10,
  },
  card: {
    appearance: "none",
    border: "1px solid",
    borderRadius: 10,
    padding: "8px 6px",
    cursor: "pointer",
    display: "flex",
    flexDirection: "column",
    gap: 2,
    alignItems: "center",
    transition:
      "transform 80ms ease-out, box-shadow 120ms ease-out, opacity 120ms ease-out",
    fontFamily: "inherit",
  },
  cardIconWrap: {
    width: 34,
    height: 34,
    borderRadius: 8,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 11,
    margin: "0 auto 4px",
    border: "1px solid rgba(255,255,255,0.08)",
    background: "rgba(255,255,255,0.03)",
  },
  cardSlug: {
    fontFamily: '"Orbitron", system-ui, sans-serif',
    fontWeight: 900,
    fontSize: 12,
    letterSpacing: "0.04em",
    lineHeight: 1.15,
    textAlign: "center" as const,
  },
  cardSubtitle: {
    fontSize: 9,
    fontWeight: 600,
    letterSpacing: "0.18em",
    textTransform: "uppercase" as const,
    marginTop: 2,
    opacity: 0.75,
  },
  cardCounter: {
    fontSize: 9,
    letterSpacing: 0.5,
    color: NEON.textDim,
    textAlign: "center",
  },
  emojiGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(6, 1fr)",
    gap: 5,
  },
  emoji: {
    appearance: "none",
    border: 0,
    background: "#13131c",
    borderRadius: 8,
    height: 34,
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "inherit",
  },
  emojiGlyph: {
    fontSize: 20,
    lineHeight: 1,
  },
  // ── chat panel ────────────────────────────────────────────────────────
  chatSection: {
    // Take all remaining vertical space below cards + emojis. The panel
    // itself is `display:flex; flex-direction:column`, so flex:1 here
    // makes the chat list expand instead of overflowing the viewport.
    flex: "1 1 auto",
    minHeight: 200,
    display: "flex",
    flexDirection: "column",
    gap: 6,
    paddingTop: 8,
    borderTop: `1px solid ${NEON.panelEdge}`,
  },
  chatHeader: {
    fontSize: 10,
    letterSpacing: 2,
    fontWeight: 800,
    color: NEON.textDim,
    textTransform: "uppercase",
  },
  chatList: {
    flex: "1 1 auto",
    minHeight: 80,
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: 4,
    padding: "4px 2px 4px 0",
  },
  chatRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: 6,
    fontSize: 15,
    lineHeight: 1.35,
  },
  chatLabel: {
    fontWeight: 800,
    letterSpacing: 0.5,
    flex: "0 0 auto",
  },
  chatBody: {
    color: NEON.text,
    overflowWrap: "anywhere",
    flex: "1 1 auto",
  },
  chatEmpty: {
    fontSize: 11,
    color: NEON.textDim,
    fontStyle: "italic",
  },
  chatComposerWrap: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    gap: 6,
  },
  chatComposer: {
    display: "flex",
    alignItems: "stretch",
    gap: 4,
  },
  chatInput: {
    appearance: "none",
    flex: "1 1 auto",
    minWidth: 0,
    background: "#13131c",
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 8,
    padding: "7px 10px",
    color: NEON.text,
    fontSize: 13,
    fontFamily: "inherit",
    outline: "none",
  },
  chatIconBtn: {
    appearance: "none",
    background: "#13131c",
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 8,
    cursor: "pointer",
    fontSize: 16,
    width: 32,
    fontFamily: "inherit",
  },
  chatSendBtn: {
    appearance: "none",
    background: NEON.cyan,
    color: NEON.bg,
    border: 0,
    borderRadius: 8,
    padding: "0 12px",
    fontSize: 11,
    fontWeight: 800,
    letterSpacing: 1.2,
    fontFamily: "inherit",
    textTransform: "uppercase",
  },
  chatPicker: {
    position: "absolute",
    bottom: "calc(100% + 6px)",
    right: 0,
    background: NEON.panelBg,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 10,
    padding: 6,
    paddingTop: 20,
    boxShadow: `0 8px 22px rgba(0,0,0,0.55), 0 0 18px ${NEON.purple}33`,
    display: "grid",
    gridTemplateColumns: "repeat(6, 1fr)",
    gap: 4,
    zIndex: 20,
  },
  chatPickerBtn: {
    appearance: "none",
    background: "transparent",
    border: 0,
    borderRadius: 6,
    cursor: "pointer",
    fontSize: 18,
    width: 32,
    height: 32,
    fontFamily: "inherit",
  },
  colonPicker: {
    position: "absolute",
    bottom: "calc(100% + 4px)",
    left: 0,
    right: 0,
    background: NEON.panelBg,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 8,
    padding: 4,
    boxShadow: `0 8px 22px rgba(0,0,0,0.55), 0 0 12px ${NEON.cyan}22`,
    display: "flex",
    flexDirection: "column",
    gap: 2,
    zIndex: 20,
    maxHeight: 200,
    overflowY: "auto",
  },
  colonPickerBtn: {
    appearance: "none",
    background: "transparent",
    border: "1px solid transparent",
    borderRadius: 6,
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "4px 8px",
    fontFamily: "inherit",
    textAlign: "left" as const,
  },
  colonPickerEmoji: {
    fontSize: 18,
    lineHeight: 1,
    flexShrink: 0,
  },
  colonPickerAlias: {
    fontSize: 11,
    color: NEON.textDim,
    fontWeight: 600,
  },
  wordmark: {
    fontSize: 13,
    letterSpacing: 3,
    fontWeight: 800,
    background: `linear-gradient(90deg, ${NEON.pink}, ${NEON.purple} 50%, ${NEON.cyan})`,
    WebkitBackgroundClip: "text",
    backgroundClip: "text",
    color: "transparent",
    justifySelf: "center",
    whiteSpace: "nowrap",
  },
  modalScrim: {
    position: "fixed",
    inset: 0,
    background: "rgba(4, 4, 12, 0.86)",
    backdropFilter: "blur(6px)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 50,
    padding: 24,
  },
  modalPanel: {
    width: "min(640px, 100%)",
    background: NEON.panelBg,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 18,
    padding: "28px 24px",
    display: "flex",
    flexDirection: "column",
    gap: 22,
  },
  modalHeader: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    alignItems: "center",
    textAlign: "center",
  },
  modalKicker: {
    fontSize: 12,
    letterSpacing: 3,
    fontWeight: 700,
    textTransform: "uppercase",
  },
  modalTitle: {
    fontSize: 28,
    letterSpacing: 1,
    fontWeight: 900,
  },
  targetGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
    gap: 12,
  },
  targetButton: {
    appearance: "none",
    background: "rgba(255,255,255,0.02)",
    border: "1px solid",
    borderRadius: 12,
    padding: "16px 12px",
    fontSize: 18,
    fontWeight: 800,
    letterSpacing: 0.6,
    color: NEON.text,
    cursor: "pointer",
    fontFamily: "inherit",
  },
  modalCancel: {
    appearance: "none",
    background: "transparent",
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 10,
    padding: "10px 16px",
    color: NEON.textDim,
    fontSize: 13,
    letterSpacing: 1.5,
    cursor: "pointer",
    alignSelf: "center",
    fontFamily: "inherit",
  },
  helpBox: {
    flex: "1 1 auto",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    padding: 32,
    textAlign: "center",
    gap: 10,
  },
  mutePanel: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
  },
  mutePanelHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "6px 0",
  },
  mutePanelTitle: {
    fontFamily: '"Inter", system-ui, sans-serif',
    fontWeight: 800,
    fontSize: 11,
    letterSpacing: 1.5,
    color: NEON.textDim,
  },
  muteAllBtn: {
    appearance: "none",
    background: "#cc2244",
    color: "#fff",
    border: 0,
    borderRadius: 6,
    padding: "4px 12px",
    fontSize: 10,
    fontWeight: 800,
    letterSpacing: 1,
    fontFamily: '"Inter", system-ui, sans-serif',
    cursor: "pointer",
  },
  muteList: {
    display: "grid",
    gridTemplateColumns: "repeat(3, 1fr)",
    gap: 4,
  },
  muteRow: {
    appearance: "none",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    background: "#14141e",
    border: "1px solid #5a5a72",
    borderRadius: 8,
    padding: "5px 6px",
    cursor: "pointer",
    textAlign: "center",
    fontFamily: '"Inter", system-ui, sans-serif',
    fontSize: 12,
    fontWeight: 700,
    color: NEON.text,
    letterSpacing: 0.5,
    transition: "background 120ms ease-out, border-color 120ms ease-out",
    textOverflow: "ellipsis",
    overflow: "hidden",
    whiteSpace: "nowrap",
    outline: "none",
  },
  // Host mute: darker red so it reads apart from the amber self-mute at a glance
  // (Sam's request; Lemz pick R1, 2026-11-18).
  muteRowMuted: {
    background: "#2a0c12",
    borderColor: "#b0182f",
    boxShadow: "0 0 12px #b0182f44, inset 0 0 12px #b0182f22",
  },
  // Self-muted (guest's own mic click): amber, distinct from host-mute red.
  muteRowSelfMuted: {
    background: "#2a2410",
    borderColor: "#c89a1a",
    boxShadow: "0 0 12px #c89a1a44, inset 0 0 12px #c89a1a22",
  },
  muteName: {
    fontSize: 11,
    fontWeight: 700,
    color: NEON.text,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  muteNameMuted: {
    color: "#ff3a4f",
  },
  muteNameSelfMuted: {
    color: "#e8b429",
  },
  muteIcon: {
    fontSize: 14,
    opacity: 0.6,
  },
  muteIconMuted: {
    fontSize: 14,
    opacity: 1,
  },
  muteIconSelfMuted: {
    fontSize: 14,
    opacity: 1,
  },
};
