/**
 * Thin wrapper around VDO.Ninja's iframe `postMessage` API.
 *
 * The wrapper page never creates its own peer connections — it iframes
 * the existing VDO.Ninja URL each guest already publishes through, then
 * piggy-backs on the room's P2P data channels for our gameplay events.
 * That keeps guest upload bandwidth untouched (Hard Rule #1 in AGENTS.md).
 *
 * Outbound: parent → iframe → broadcast to all peer connections.
 *   { sendData: { overlayNinja: <payload> }, type: 'pcs' }
 *
 * Inbound: iframe → parent (whenever a remote peer's payload arrives).
 *   event.data.dataReceived?.overlayNinja  → typed {@link EventPayload}
 *
 * All payloads are namespaced under `overlayNinja` so we can share a
 * room with VDO.Ninja's own and other apps' data without crossing wires.
 *
 * Reference: https://docs.vdo.ninja/guides/iframe-api-documentation
 */

import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { CardId } from "../cards";
import { EMOJIS, type Emoji } from "../emojis";
import { SEAT_ORDER, type GuestLayout, type SeatId, type Tile, type TileMap, type TileSet } from "../coords";

// ── URL builders ────────────────────────────────────────────────────────

/** Base URL for the VDO.Ninja hosted client. */
const VDO_NINJA_BASE = "https://vdo.ninja/";

/**
 * Producer's stream identifier — the OBS Virtual Camera publish ID.
 * Host iframes view this so the host sees the composited feed.
 */
export const PRODUCER_VIEW_ID = "TBSqrdw";

/**
 * Constants shared by every wrapper iframe in the room. These match the
 * params the producer's existing guest URLs already carry — the wrapper
 * preserves them so the layer doesn't fight the production setup.
 *
 * Flag-style params (no `=value`) are encoded as `null` and rendered
 * without an equals sign, matching what VDO.Ninja's URL parser expects.
 */
const GUEST_ROOM_PARAMS: Array<readonly [string, string | null]> = [
  ["room", "GamifiedShow"],
  ["hash", "1f71"],
  ["password", "gaming"],
  ["q", null],
  ["tips", null],
  ["roombitrate", "0"],
];

/**
 * Overlay / producer iframe URL. Joins as a data-only codirector so
 * VDO.Ninja connects it to everyone in the room (codirector topology)
 * while keeping it media-less (dataonly). This gives us a peer that
 * can BOTH broadcast sendData AND receive events from all guests.
 *
 * Previous attempts:
 *   - `dataonly` alone: can receive but not broadcast (no peer conn)
 *   - `novideo+noaudio+push`: nobody auto-connects to random push IDs
 *   - `dir+codirector+dataonly`: codirectors are wired to everyone
 */
const OVERLAY_PARAMS: Array<readonly [string, string | null]> = [
  ["dir", "GamifiedShow"],
  ["codirector", "gamifiedadmin"],
  ["password", "gaming"],
  ["dataonly", null],
  ["hash", "1f71"],
];

/**
 * Builds a `key=value` query string, supporting flag-style params where
 * `value === null` produces just the key. Uses `encodeURIComponent` so
 * label/push values can safely contain spaces or symbols.
 */
function toQueryString(
  params: Array<readonly [string, string | null]>,
): string {
  return params
    .map(([k, v]) =>
      v === null
        ? encodeURIComponent(k)
        : `${encodeURIComponent(k)}=${encodeURIComponent(v)}`,
    )
    .join("&");
}

export interface GuestIframeParams {
  /** VDO.Ninja stream id this guest publishes under (e.g., `i2zCGkA`). */
  push: string;
  /** Display label VDO.Ninja shows in the room (e.g., `Guest1`). */
  label: string;
}

/**
 * Broadcast-mode flags layered on top of {@link GUEST_ROOM_PARAMS} for
 * the GUEST iframe only. Together they make the guest see only the
 * producer's composited stream (the director) and remove all other
 * guests from the visible layout — so a 4th guest joining doesn't
 * shrink the producer's stream to make room.
 *
 *   broadcast    → guests see only the director's stream; other guests
 *                  are removed from the layout (auto-discovers the
 *                  director, no need to hardcode `view=TBSqrdw`).
 *                  Audio between guests is unaffected.
 *   showlist=0   → hides VDO.Ninja's participant sidebar.
 *   minipreview  → small self-view so guests can confirm their cam.
 *
 * `roombitrate=0` (in GUEST_ROOM_PARAMS) stays as a bandwidth safety
 * belt — it works in conjunction with `broadcast`, not as a substitute.
 *
 * Reference: https://docs.vdo.ninja/advanced-settings/video-parameters/broadcast
 */
const GUEST_BROADCAST_PARAMS: Array<readonly [string, string | null]> = [
  ["broadcast", PRODUCER_VIEW_ID],
  ["showlist", "0"],
  ["minipreview", null],
  // Required for VDO.Ninja to post mic-mute-state events back to the parent.
  // Without iframetarget, pokeIframeAPI calls parent.postMessage(data, undefined)
  // which either silently fails or throws depending on the browser.
  // Value "*" ensures all cross-origin messages reach our parent.
  ["iframetarget", "*"],
];

/**
 * Publisher-side video quality params for guest cameras only.
 * The host stays 16:9 (different framing), so these are NOT included
 * in the host URL builder.
 *
 *   aspectratio=square  → publisher crops to 1:1 (1080x1080 with &q=0).
 *                         ~44% pixel reduction vs 16:9. OBS overlay uses
 *                         square cutouts, so 16:9 publishes wasted bandwidth
 *                         on pixels that get cropped.
 *   contenthint=detail   → tell the browser to prioritize resolution over
 *                         frame rate under CPU/network stress. Camera sources
 *                         default to "motion"; this overrides to hold res.
 *   maxframerate=30      → cap at 30fps. Prevents wasted 60fps encode on
 *                         cameras/displays that support it. Falls back to
 *                         lower framerate gracefully if 30 isn't supported.
 *
 * All three are sender-side options (require &push).
 * Reference: https://docs.vdo.ninja/advanced-settings/video-parameters
 */
const GUEST_PUBLISH_PARAMS: Array<readonly [string, string | null]> = [
  ["aspectratio", "square"],
  ["contenthint", "detail"],
  ["maxframerate", "30"],
];

/**
 * Builds the iframe `src` for a guest's wrapper. Uses
 * broadcast-mode flags so the browser source shows only the producer's
 * composited stream (auto-discovered) — and other guests joining doesn't
 * shrink that view.
 *
 * Includes publisher-side video quality params ({@link GUEST_PUBLISH_PARAMS})
 * that only affect guests: square aspect ratio, detail content hint, and
 * 30fps cap. The host uses {@link buildHostIframeUrl} which omits these.
 *
 * Does **not** add an explicit `view=` — `&broadcast` auto-targets the
 * director's stream. Guests and host share the same URL shape.
 */
export function buildIframeUrl(params: GuestIframeParams): string {
  const all = [
    ...GUEST_ROOM_PARAMS,
    ...GUEST_BROADCAST_PARAMS,
    ...GUEST_PUBLISH_PARAMS,
    ["push", params.push] as const,
    ["label", params.label] as const,
  ];
  return `${VDO_NINJA_BASE}?${toQueryString(all)}`;
}

/**
 * Builds the iframe `src` for the host's wrapper. Same broadcast-mode
 * flags as {@link buildIframeUrl} but WITHOUT the guest-only publisher
 * video quality params — the host stays 16:9.
 */
export function buildHostIframeUrl(params: GuestIframeParams): string {
  const all = [
    ...GUEST_ROOM_PARAMS,
    ...GUEST_BROADCAST_PARAMS,
    ["push", params.push] as const,
    ["label", params.label] as const,
  ];
  return `${VDO_NINJA_BASE}?${toQueryString(all)}`;
}

/**
 * Builds the iframe `src` for the editor's wrapper. The editor is
 * backstage crew (records the backup, doesn't participate on camera),
 * so they:
 *   - Publish AUDIO only — `videodevice=0` skips the camera prompt
 *     entirely. They still get a microphone prompt for the mic.
 *   - Use the same broadcast-mode viewing flags as guests so the
 *     producer's composited stream auto-fills the iframe and other
 *     guests don't shrink it. Audio between editor and guests stays
 *     live for off-air coordination.
 *
 * Resulting URL pattern matches buildIframeUrl (broadcast=TBSqrdw
 * + showlist=0 + minipreview + roombitrate=0) plus `videodevice=0`.
 */
export function buildEditorIframeUrl(params: GuestIframeParams): string {
  const all = [
    ...GUEST_ROOM_PARAMS,
    ["broadcast", PRODUCER_VIEW_ID] as const,
    ["showlist", "0"] as const,
    ["minipreview", null] as const,
    ["iframetarget", "*"] as const,
    ["videodevice", "0"] as const,
    ["push", params.push] as const,
    ["label", params.label] as const,
  ];
  return `${VDO_NINJA_BASE}?${toQueryString(all)}`;
}

/**
 * Builds the URL the OBS overlay browser source loads. Joins as a
 * data-only codirector so it can broadcast sendData to all guests AND
 * receive their events. This is the ONLY place codirector is needed.
 */
export function buildOverlayDataOnlyUrl(): string {
  return `${VDO_NINJA_BASE}?${toQueryString(OVERLAY_PARAMS)}`;
}

/**
 * Builds the URL for the standalone chat browser source. Simple room
 * join — no codirector, no dataonly. VDO.Ninja's built-in chat works
 * over the room's websocket, not our P2P data channel.
 */
export function buildChatOnlyUrl(params: { push: string; label: string }): string {
  const all = [
    ...GUEST_ROOM_PARAMS,
    ["videodevice", "0"] as const,
    ["audiodevice", "0"] as const,
    ["autostart", null] as const,
    ["cleanoutput", null] as const,
    ["label", params.label] as const,
  ];
  return `${VDO_NINJA_BASE}?${toQueryString(all)}`;
}

// ── Event payloads ──────────────────────────────────────────────────────

/** Source of an outgoing event — a numbered guest seat, the host, or the
 *  producer (Lemz) voting in the STFU-on-Sam mechanic. */
export type EventSender =
  | { kind: "guest"; seat: SeatId; label: string }
  | { kind: "host"; label: string }
  | { kind: "lemz" };

/** A guest tapped an emoji button. Renders a float over the sender's tile. */
export interface EmojiEvent {
  type: "emoji";
  from: EventSender;
  emoji: Emoji;
  /** Wall-clock timestamp the sender created the event (ms). */
  ts: number;
}

/** A guest played a card on another guest. */
/** Who a card is played on: a guest seat, or "host" (Sam). */
export type CardTarget = SeatId | "host";

export interface CardPlayEvent {
  type: "cardPlay";
  from: EventSender;
  cardId: CardId;
  /** Targeted guest's seat, or "host" for Sam (WRAP IT UP and MIC DROP only, since 2026-12-16; STFU on Sam
   *  stays the vote, see docs/stfu-on-sam.md). */
  targetSeat: CardTarget;
  targetLabel: string;
  /** The sender's guest layout (its `?layout=`). The one Overlay source serves both the 4- and
   *  6-guest scenes, so it places the played card by this. Absent from older senders. */
  layout?: GuestLayout;
  ts: number;
}

/** Producer broadcast new roster names to all wrappers + the overlay. */
export interface RosterUpdateEvent {
  type: "rosterUpdate";
  /** Full map keyed by seat — every seat must be present. */
  names: Record<SeatId, string>;
  /** Host's display name (for card announcements). */
  hostName?: string;
  ts: number;
}

/**
 * Producer fired "Reset cards". Wrappers compare `resetEpoch` against
 * the highest one they've already seen (persisted) and clear their
 * per-card counters only when the incoming epoch is newer. That makes
 * resets idempotent and survives a wrapper refresh — the producer can
 * re-broadcast on demand and a stale wrapper picks it up correctly.
 */
export interface CardResetEvent {
  type: "cardReset";
  /** Monotonically increasing producer-side identifier (Date.now()). */
  resetEpoch: number;
  ts: number;
}

/**
 * Wrapper-on-mount sync request. The wrapper missed any broadcasts
 * fired before it joined the room, so it asks every other peer to
 * (re-)announce the current resetEpoch. Producer responds with a fresh
 * CardResetEvent carrying the latest epoch from its localStorage.
 */
export interface GetResetEpochEvent {
  type: "getResetEpoch";
  ts: number;
}

/** A wrapper just mounted and wants the current roster names. */
export interface GetRosterEvent {
  type: "getRoster";
  ts: number;
}

/** Producer pushed updated tile coordinates from calibration mode. */
export interface CalibrationEvent {
  type: "calibration";
  tiles: TileMap;
  ts: number;
  /** Which set's tiles these are (`?set=`). Absent = "classic" (older producers). Receivers on another set ignore the event. */
  set?: TileSet;
}

/** Host muted a specific guest or all guests (soft mute — guests can unmute). */
export interface MuteGuestEvent {
  type: "muteGuest";
  /** Seat to mute, or "all" for mute-all. */
  target: SeatId | "all";
  ts: number;
}

/** Host unmuted a specific guest or all guests. Sent when host toggles mute off. */
export interface UnmuteGuestEvent {
  type: "unmuteGuest";
  /** Seat to unmute, or "all". */
  target: SeatId | "all";
  ts: number;
}

/** Guest buzzed in to signal they want to speak. */
export interface BuzzInEvent {
  type: "buzzIn";
  seat: SeatId;
  ts: number;
}

/** Guest turned their buzzer off. */
export interface BuzzOffEvent {
  type: "buzzOff";
  seat: SeatId;
  ts: number;
}

/** Producer sent tracker answers to the host display. */
export interface TrackerUpdateEvent {
  type: "trackerUpdate";
  /** Display title for the current tracker (e.g. "Bullish or Bullshit"). */
  title: string;
  /** Answers keyed by seat — empty string means "not yet answered". */
  answers: Record<SeatId, string>;
  ts: number;
}

/** Producer or host featured a chat message to display on the overlay. */
export interface ChatToScreenEvent {
  type: "chatToScreen";
  /** Display name of the chat sender (from VDO.Ninja label). */
  author: string;
  /** The message text to display. Plain text, HTML already stripped. */
  message: string;
  /** The sender's guest layout; the overlay narrows the card for four guests. Absent from older senders. */
  layout?: GuestLayout;
  ts: number;
}

/** Producer or host cleared the featured chat message from the overlay. */
export interface ChatToScreenClearEvent {
  type: "chatToScreenClear";
  ts: number;
}

/** Guest unmuted themselves by clicking the mic icon in VDO.Ninja.
 *  This is an advisory notification so the host/producer can clear
 *  the SILENCED badge for that guest. STFU mutes are not cleared
 *  (the circuit breaker continues to re-assert those).
 *
 *  Superseded by micState for panel display — kept because the underlay's
 *  SILENCED-reason clearing still keys off this narrow event. */
export interface GuestSelfUnmutedEvent {
  type: "guestSelfUnmuted";
  /** Which guest seat self-unmuted. */
  seat: SeatId;
  ts: number;
}

/** A guest's actual mic state after they toggled it themselves in
 *  VDO.Ninja. Broadcast so the host and producer panels can display the
 *  true mic state (LIVE / SELF-MUTED) alongside host mutes. Purely
 *  advisory — display only, no mute machinery reacts to this.
 *  Guests do NOT emit this while a force mute (STFU / mute-all) is
 *  active, so a guest clicking their mic mid-force-mute can't paint a
 *  misleading "live" state on the panels. */
export interface MicStateEvent {
  type: "micState";
  /** Which guest seat toggled their own mic. */
  seat: SeatId;
  /** True = guest muted themselves, false = guest went live. */
  selfMuted: boolean;
  ts: number;
}

/**
 * A voter (guest seat or Lemz) cast a vote in the STFU-on-Sam window.
 * The first vote's ts becomes the shared `windowId` — all wrappers
 * derive the vote window and the threshold tally from it.
 * Transient state, like buzz: late joiners are not backfilled. */
export const SAM_VOTE_WINDOW_MS = 60_000;

/** Layout-aware vote threshold: 2 in the 4-guest layout, 3 in 6 (half
 *  the panel). Shared by the wrappers (host evaluates it) and the
 *  producer mirror so the surfaces can never disagree. */
export function samVoteThreshold(layout: "4" | "6"): number {
  return layout === "4" ? 2 : 3;
}
export interface SamVoteEvent {
  type: "samVote";
  from: EventSender;
  /** ts of the first vote in this window (shared clock anchor). */
  windowId: number;
  ts: number;
}

/** The vote threshold was met — the STFU-on-Sam landed. Emitted by the
 *  vote counter (host wrapper, silently). Everyone area-mutes non-voters
 *  plus the host; the underlay paints SILENCED on Sam's tile and
 *  non-voter tiles.
 *
 *  `cooldownEndsAt` (epoch ms) is the host's cooldown clock — receivers
 *  sync their own countdown to it so a reloaded tab doesn't drift out
 *  of step with the rest of the panel. */
export interface SamStfuEvent {
  type: "samStfu";
  windowId: number;
  /** Seat ids (+"lemz") that voted — they are spared the area mute. */
  voters: string[];
  /** Epoch ms when the post-result cooldown ends (host's clock). */
  cooldownEndsAt?: number;
  /** The host's guest layout, so the overlay places the voters' STFU cards beside the right cameras
   *  (2026-12-16). Absent from older senders. */
  layout?: GuestLayout;
  ts: number;
}

/** A vote window expired without reaching threshold. Emitted only by the
 *  host wrapper (its clock is the canonical window anchor). Receivers
 *  clear the window and sync their cooldown to `cooldownEndsAt` — same
 *  duration as the success path, so tabs stay in step either way. */
export interface SamCooldownEvent {
  type: "samCooldown";
  /** Epoch ms when the post-timeout cooldown ends (host's clock). */
  cooldownEndsAt: number;
  ts: number;
}

/** Producer crowned a guest MVP (seat), or cleared the crown (null). The overlay draws the crown on that
 *  guest's camera until the next mvp event. Re-sent on getRoster while a crown is up, for late joiners. */
export interface MvpEvent {
  type: "mvp";
  seat: SeatId | null;
  /** The producer's guest layout, so the shared overlay finds the right camera. */
  layout?: GuestLayout;
  ts: number;
}

/** Discriminated union of every payload the app sends over the channel. */
export type EventPayload =
  | EmojiEvent
  | CardPlayEvent
  | RosterUpdateEvent
  | CardResetEvent
  | GetResetEpochEvent
  | GetRosterEvent
  | CalibrationEvent
  | MuteGuestEvent
  | UnmuteGuestEvent
  | BuzzInEvent
  | BuzzOffEvent
  | TrackerUpdateEvent
  | ChatToScreenEvent
  | ChatToScreenClearEvent
  | GuestSelfUnmutedEvent
  | MicStateEvent
  | SamVoteEvent
  | SamStfuEvent
  | SamCooldownEvent
  | MvpEvent;

// ── Inbound payload validation ───────────────────────────────────────────

const VALID_TYPES = new Set([
  "emoji", "cardPlay", "rosterUpdate", "cardReset", "getResetEpoch",
  "calibration", "muteGuest", "unmuteGuest",
  "buzzIn", "buzzOff", "trackerUpdate",
  "chatToScreen", "chatToScreenClear", "guestSelfUnmuted", "micState", "getRoster",
  "samVote", "samStfu", "samCooldown", "mvp",
] as const);

const VALID_SEAT_IDS = new Set<SeatId>(SEAT_ORDER);
const VALID_CARD_IDS = new Set<CardId>(["stfu", "micdrop", "wrapitup"]);
const VALID_EMOJIS = new Set<string>(EMOJIS);
/** Max length for chat-to-screen author display name. */
const MAX_AUTHOR_LEN = 64;
/** Max length for chat-to-screen message text. */
const MAX_MESSAGE_LEN = 500;
/** Max length for roster names / host name (display strings). */
const MAX_NAME_LEN = 48;
/** Max length for tracker titles and answers. */
const MAX_TRACKER_TEXT_LEN = 120;
/** Tile geometry bounds on the 1920x1080 canvas (calibration values). */
const TILE_MAX = 4000;

function isValidSeatId(v: unknown): v is SeatId {
  return typeof v === "string" && VALID_SEAT_IDS.has(v as SeatId);
}

/** A display string: string, non-empty, bounded. Prevents both React
 *  "Objects are not valid as a React child" crashes from malformed roster
 *  payloads and absurd lengths breaking overlay layout. */
function isValidDisplayString(v: unknown, maxLen: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= maxLen;
}

/** Every seat must map to a bounded string (empty = cleared name, falls
 *  back to seat id at display time — legit). Rejects partial maps,
 *  arrays, and object-valued "names" that would crash the announcer. */
function isValidRosterMap(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const m = v as Record<string, unknown>;
  return SEAT_ORDER.every((s) => typeof m[s] === "string" && m[s].length <= MAX_NAME_LEN);
}

/** Tile geometry: finite numbers, sane canvas-space bounds, positive
 *  size. A malformed tile would crash every sprite/effect that reads
 *  tile.w/tile.h. */
function isValidTile(v: unknown): v is Tile {
  if (!v || typeof v !== "object") return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.x === "number" && Number.isFinite(t.x) && t.x >= -TILE_MAX && t.x <= TILE_MAX &&
    typeof t.y === "number" && Number.isFinite(t.y) && t.y >= -TILE_MAX && t.y <= TILE_MAX &&
    typeof t.w === "number" && Number.isFinite(t.w) && t.w > 0 && t.w <= TILE_MAX &&
    typeof t.h === "number" && Number.isFinite(t.h) && t.h > 0 && t.h <= TILE_MAX
  );
}

/** Complete known-seat tile map. Rejects {} and partial maps before
 *  they can replace a full working layout with a crashing one. */
function isValidTileMap(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const m = v as Record<string, unknown>;
  return SEAT_ORDER.every((s) => isValidTile(m[s]));
}

/** Optional `layout` field: absent, or exactly "4" / "6". */
function isValidOptionalLayout(v: unknown): boolean {
  return v === undefined || v === "4" || v === "6";
}

/** Validate the `from` sender field on emoji and cardPlay events. */
function isValidSender(v: unknown): v is EventSender {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  if (s.kind === "lemz") return true;
  if (s.kind === "host") return typeof s.label === "string";
  if (s.kind === "guest") return isValidSeatId(s.seat) && typeof s.label === "string";
  return false;
}

/** Narrow an unknown value to a valid EventPayload. Rejects malformed or
 *  unexpected payloads so downstream switch statements never crash on
 *  undefined access. Logs a warn in DEV mode so bugs surface fast. */
export function validatePayload(raw: unknown): EventPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.type !== "string" || !VALID_TYPES.has(p.type as never)) {
    if (import.meta.env.DEV) console.warn("[vdoninja] dropped payload with bad type:", p.type);
    return null;
  }

  // Cross-check per-type invariants that downstream code assumes.
  // We're defensive, not exhaustive — just enough to prevent crashes.
  switch (p.type) {
    case "emoji":
      if (typeof p.emoji !== "string" || !VALID_EMOJIS.has(p.emoji)) return null;
      if (!isValidSender(p.from)) return null;
      break;
    case "cardPlay":
      if (!VALID_CARD_IDS.has(p.cardId as CardId)) return null;
      // Sam can take WRAP IT UP and MIC DROP; STFU on Sam is only ever the vote.
      if (p.targetSeat === "host" ? p.cardId === "stfu" : !isValidSeatId(p.targetSeat)) return null;
      if (!isValidSender(p.from)) return null;
      if (!isValidOptionalLayout(p.layout)) return null;
      break;
    case "muteGuest":
    case "unmuteGuest":
      if (p.target !== "all" && !isValidSeatId(p.target)) return null;
      break;
    case "buzzIn":
    case "buzzOff":
      if (!isValidSeatId(p.seat)) return null;
      break;
    case "guestSelfUnmuted":
      if (!isValidSeatId(p.seat)) return null;
      break;
    case "micState":
      if (!isValidSeatId(p.seat)) return null;
      if (typeof p.selfMuted !== "boolean") return null;
      break;
    case "samVote":
      if (!isValidSender(p.from)) return null;
      if (typeof p.windowId !== "number") return null;
      break;
    case "samStfu":
      if (typeof p.windowId !== "number") return null;
      if (!Array.isArray(p.voters)) return null;
      // Bounded list of known voter ids (seats + "lemz") — the announce
      // renders these as display strings, so garbage must not pass.
      if (p.voters.length > SEAT_ORDER.length + 1) return null;
      if (p.voters.some((v) => typeof v !== "string" || v.length > MAX_NAME_LEN)) return null;
      if (p.cooldownEndsAt !== undefined && typeof p.cooldownEndsAt !== "number") return null;
      if (!isValidOptionalLayout(p.layout)) return null;
      break;
    case "samCooldown":
      if (typeof p.cooldownEndsAt !== "number") return null;
      break;
    case "mvp":
      if (p.seat !== null && !isValidSeatId(p.seat)) return null;
      if (!isValidOptionalLayout(p.layout)) return null;
      break;
    case "calibration":
      if (!isValidTileMap(p.tiles)) return null;
      if (p.set !== undefined && p.set !== "classic" && p.set !== "r5") return null;
      break;
    case "trackerUpdate":
      if (typeof p.title !== "string") return null;
      if (!p.answers || typeof p.answers !== "object" || Array.isArray(p.answers)) return null;
      {
        // Every answer must be a bounded string (empty = unanswered).
        const answers = p.answers as Record<string, unknown>;
        if (!SEAT_ORDER.every((s) => typeof answers[s] === "string" && answers[s].length <= MAX_TRACKER_TEXT_LEN)) return null;
      }
      break;
    case "chatToScreen":
      if (!isValidDisplayString(p.author, MAX_AUTHOR_LEN)) return null;
      if (!isValidDisplayString(p.message, MAX_MESSAGE_LEN)) return null;
      if (!isValidOptionalLayout(p.layout)) return null;
      break;
    case "chatToScreenClear":
      // No fields beyond type + ts
      break;
    case "rosterUpdate":
      if (!isValidRosterMap(p.names)) return null;
      if (p.hostName !== undefined && !isValidDisplayString(p.hostName, MAX_NAME_LEN)) return null;
      break;
    case "cardReset":
      if (typeof p.resetEpoch !== "number") return null;
      break;
    // getResetEpoch, getRoster: no fields beyond type + ts
  }
  return p as unknown as EventPayload;
}

// ── Iframe data channel ─────────────────────────────────────────────────

/** Namespace key our payloads sit under so we don't collide with other apps. */
const NAMESPACE = "overlayNinja" as const;

interface OutboundMessage {
  sendData: { [NAMESPACE]: EventPayload };
  /** `pcs` = broadcast to all peer connections in the room. */
  type: "pcs";
}

/**
 * Sends a typed event payload through the VDO.Ninja iframe so it reaches
 * every other peer in the room over P2P data channels. No-op (with a
 * console warn) if the iframe isn't mounted yet.
 *
 * @example
 * sendData(iframeRef, { type: 'emoji', from: { ... }, emoji: '🔥', ts: Date.now() });
 */
export function sendData(
  iframeRef: RefObject<HTMLIFrameElement>,
  payload: EventPayload,
): void {
  const win = iframeRef.current?.contentWindow;
  if (!win) {
    console.warn("[vdoninja] sendData called before iframe mounted");
    return;
  }
  const msg: OutboundMessage = {
    sendData: { [NAMESPACE]: payload },
    type: "pcs",
  };
  if (import.meta.env.DEV) {
    console.log("[vdoninja] →", payload.type, payload);
  }
  win.postMessage(msg, "*");
}

/**
 * Subscribes to inbound `EventPayload`s arriving over the data channel
 * from other peers in the room. Returns an unsubscribe function the
 * caller must invoke on cleanup.
 *
 * Filters by namespace so unrelated VDO.Ninja iframe messages (chat,
 * volume changes, hand-raises, etc.) don't reach the callback.
 */
export function onData(
  iframeRef: RefObject<HTMLIFrameElement>,
  callback: (payload: EventPayload) => void,
): () => void {
  const handler = (event: MessageEvent) => {
    // Origin allow-list: only accept messages from VDO.Ninja. When the
    // iframe is mounted, also accept events from its contentWindow (which
    // may differ during iframe navigation). This closes the unmounted-iframe
    // gap where any origin could reach the callback.
    const win = iframeRef.current?.contentWindow;
    const fromNinja =
      event.origin === "https://vdo.ninja" ||
      event.origin === "https://www.vdo.ninja";
    if (!fromNinja && (!win || event.source !== win)) {
      return;
    }

    const data = event.data as
      | { dataReceived?: { [NAMESPACE]?: EventPayload } }
      | undefined;
    const payload = data?.dataReceived?.[NAMESPACE];
    if (!payload || typeof payload !== "object") return;
    const validated = validatePayload(payload);
    if (!validated) return;
    if (import.meta.env.DEV) {
      console.log("[vdoninja] ←", validated.type, validated);
    }
    callback(validated);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}

// ── React hook ──────────────────────────────────────────────────────────

export interface UseVdoNinjaOptions {
  /** Optional listener for inbound events. Called for every namespaced payload. */
  onMessage?: (payload: EventPayload) => void;
}

export interface UseVdoNinjaResult {
  /** Attach to the iframe element rendered by the consuming component. */
  iframeRef: RefObject<HTMLIFrameElement>;
  /** Send a typed event over the room's data channel. */
  send: (payload: EventPayload) => void;
}

/**
 * React hook that wires up the inbound listener with auto-cleanup and
 * exposes a `send` helper bound to the iframe ref. The consuming
 * component renders the actual `<iframe ref={iframeRef} src={...} />`.
 *
 * Pin the callback in a ref so the window listener is registered exactly
 * ONCE for the component's lifetime. The previous shape resubscribed on
 * every callback identity change — and since callers commonly depend on
 * objects that get rebuilt each render (e.g. a derived `identity`), the
 * listener was effectively flapping on/off on every render. Inbound
 * broadcasts that arrived during the gap (or during React 18 StrictMode's
 * dev-only double-invoke) were silently dropped — manifesting as the
 * wrapper appearing to ignore producer cardReset events. The ref pattern
 * mirrors what `useVdoNinjaChat` already does for chat reception.
 */
export function useVdoNinja(opts: UseVdoNinjaOptions = {}): UseVdoNinjaResult {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const { onMessage } = opts;
  const cbRef = useRef(onMessage);
  useEffect(() => {
    cbRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    return onData(iframeRef, (payload) => cbRef.current?.(payload));
  }, []);

  // Memoized so consuming components can list `send` in useEffect deps
  // without triggering churn on every render. iframeRef is stable.
  const send = useCallback(
    (payload: EventPayload) => sendData(iframeRef, payload),
    [],
  );

  return { iframeRef, send };
}
