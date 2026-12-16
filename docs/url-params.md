# URL Parameters: Canonical Reference

Every Gamified URL parameter, which routes read it, and what happens when
it is absent or invalid. The code paths behind this table:
`src/routes/PlayRoute.tsx` (seat/role/layout/push/label),
`src/routes/UnderlayRoute.tsx` (calibrate/debug/layout/set), `src/routes/OverlayRoute.tsx` (set/layout),
`src/routes/ProducerRoute.tsx` and `src/routes/ChatRoute.tsx` (layout,
label), `src/coords.ts` (`resolveLayout`, `LAYOUT_SEATS`, `parseSeat`).

## Parameters

| Param | Values | Read by | Purpose | Absent / invalid behavior |
|-------|--------|---------|---------|---------------------------|
| `seat` | `1`..`6` (6-guest layout) or `1`..`4` (`layout=4`) | `/play` | Which guest seat this wrapper occupies. Maps to tiles `L1, L2, L3, R1, R2, R3` in order (on `layout=4`: `L1, L2, R1, R2`). | Out-of-range or missing → the "Missing URL params" help screen |
| `push` | VDO.Ninja stream ID | `/play`, `/chat` | The guest's existing VDO.Ninja stream ID; the wrapper iframes their publish URL and creates no new peer connection | Missing → the wrapper mounts but the inner iframe has no stream to publish; the help screen is NOT shown for this (it keys off identity, i.e. role/seat) |
| `label` | display name | `/play`, `/chat`, `/editorchat` | Display name in the wrapper header and VDO.Ninja chat. Producer roster updates override it live (`effectiveLabel`) | `/play` falls back to `Host` / `Editor` / `Guest` by role; `/chat` falls back to `Lemz`, `/editorchat` falls back to `Phil` |
| `role` | `host`, `editor`, or absent (guest) | `/play` | `host`: full host panel, joins as codirector, is the sole STFU-on-Sam vote evaluator. Guests can play WRAP IT UP and MIC DROP on the host (since Dec 2026); STFU on the host is only the vote. `editor`: audio-only publish (`videodevice=0`), chat-only panel, excluded from target pickers. Absent: guest | Absent = guest; requires `seat` |
| `layout` | `4`, `6`, or absent | `/play`, `/underlay`, `/overlay`, `/producer`, `/chat`, `/editorchat` | Selects the OBS scene geometry: 4-guest 2x2 (`TILES_4`, 350x350 tiles) or the default 6-guest grid (`TILES`). Gates seat count, tile positions, target pickers, buzz board, tracker, and the STFU-on-Sam vote threshold (2-of-4 vs 3-of-6) | Absent or any other value → 6-guest layout. **On a 4-guest show every wrapper URL, host link included, must carry `layout=4`** (see [`stfu-on-sam.md`](./stfu-on-sam.md)). One exception: a single `/overlay` source shared by both layouts carries no `layout`, see the route table below |
| `set` | `r5` or absent | `/underlay`, `/overlay`, `/producer` | Selects which set's six-guest tile defaults and calibration slot to use: `r5` is the Nov 2026 set refresh (`TILES_R5`, 300x300 tiles, its own OBS scene collection; key `gamified.tiles.calibrated.r5.v1`). Four-guest tiles are the same in both sets. On `/underlay` and `/overlay`, `r5` also switches on the round 5 card styles (`src/components/R5CardFx.tsx`): pixel camera effects, pink SILENCED tag, no centre announcement, and on `/overlay` the played card beside the player's camera | Absent or any other value → the classic maps (`TILES` / `TILES_4`) and classic calibration keys, unchanged |
| `calibrate` | `1` | `/underlay` only | Shows the calibration grid; tile nudges persist per layout in localStorage and broadcast live from the producer panel | Absent = normal rendering |
| `debug` | `1` | `/underlay` only | Shows the connection status chip (data-channel health, event counts) | Absent = hidden |

## Per-route defaults

| Route | Notes |
|-------|-------|
| `/play` | Guest needs `seat` + `push` (`label` has a fallback); host needs `role=host` + `push` (+ `layout=4` on 4-guest shows); editor needs `role=editor` + `push` |
| `/underlay` | No params required; `layout` should match the show; `set=r5` in the round 5 scene collection; `calibrate=1` and `debug=1` are underlay-only |
| `/overlay` | Connects as a data-only codirector on its own. `set=r5` in the round 5 scene collection draws the played card. On the overlay, `layout` is only a fallback: since December 2026 every `cardPlay`, `chatToScreen` and `mvp` event carries its sender's layout, so one `/overlay` source can serve both the 4- and 6-guest scenes (the r5 collection does this). The overlay reads its own `?layout=` (absent = 6-guest) only for senders running an older build, so keep `layout=4` on a 4-guest overlay that is not shared. A card play naming seat L3 or R3 is always placed as six-guest. **In the r5 collection both the Underlay and the Overlay URL carry `set=r5`**, or card plays go silent on stream |
| `/producer` | No required params; `layout=4` to match a 4-guest show; password-gated |
| `/chat` | `label` defaults to `Lemz`; `layout` gates the tracker grid |
| `/editorchat` | Same as `/chat` but `label` defaults to `Phil` |

The VDO.Ninja-side parameters (`room`, `hash`, `password`, `q`, `broadcast`,
`aspectratio=square`, etc.) are injected by the wrapper into the iframe src
(`GUEST_BROADCAST_PARAMS` in `src/lib/vdoninja.ts`); do not put them in the
wrapper URL yourself. VDO.Ninja parameter research lives in
[`vdo-ninja-quality-params.md`](./vdo-ninja-quality-params.md).