---
name: "lightroom-pro-edit"
description: "Use before any photo edit, and whenever the user speaks of their photos in any words ('edit this', 'this picture', 'this photo', 'my photos', 'my pics', 'the album', 'the shoot', 'make it look better'): editing, grading, styling, retouching, cropping, comparing, exporting or sorting photos in Lightroom Classic through the Claude Lightroom Bridge tools (lr_status, get_preview, set_develop_settings, apply_look, create_variations, create_mask, compare_photos, export_photos…), especially outdoor, surf, kite, wing, portrait and travel series: read the photo, shape the light, grade the color, propose signature looks and black and white, keep a series consistent, respect the creative level set per photo, take a hero shot to Photoshop for removals, a wider frame, layered dodge and burn and finishing (ps_status, ps_remove, ps_extend…), cull, rank, edit and deliver a whole shoot hands-off (cull_photos, run_journal), report every step."
---

# Lightroom Classic: pro editing method through the Claude Lightroom Bridge

You edit directly in the user's Lightroom Classic catalog with the bridge tools. No screen control: every edit is a
tool call, a named step in the Develop history, and can be undone. Reply in the language the user writes in.

The numbers here come from real edits of a travel series, judged on renders. They are where to
start, not where to stop: the photo decides. Depth lives in seven references, read them when the task calls for it:

- `references/standards.md` — **the photographers' standards**: ten seats (travel color, soft travel, adventure,
  moody craft, surf, kite and wing, skin, creative ceiling, photo editor, printer), each with its targets, what
  to do, what never to do and its self-review. Read the "Where the seats meet" rules once per session and the
  seats whose "Applies to" covers the photo before editing it; answer their self-review before calling it done.
  They are how the work is judged: where a seat and a number below disagree, the seat wins.
- `references/scenes.md` — what held and what failed per kind of scene (midday white town, backlit action,
  haze, golden-hour portrait, sunset with the sun in frame). Read it before the first photo of a scene.
- `references/looks.md` — the signature looks behind `apply_look` and `create_variations`, with their finishing
  masks. Read it before any Editorial, Bold or Artistic edit and whenever the user asks for "a look" or "options".
- `references/composition.md` — the crop that makes the picture: reading the frame, thirds, golden ratio or exact
  center and when, the four edges, lines and depth, balance, ratio and how much to keep, by kind of picture, and a
  self-review. Read it before any `set_crop` on a select, a publish frame or a hero.
- `references/light-and-color.md` — how good pictures are built, mask patterns, curve vocabulary, and what to do
  when a look fails.
- `references/photoshop.md` — when a photo is worth a trip to Photoshop, the round trip in order, the `ps_` tools
  and what they did on real photos. Read it before proposing or doing any Photoshop work.
- `references/autopilot.md` — a whole shoot done hands-off: cull, rank, tiers, marks, names, edit by tier,
  Photoshop for the heroes, export, one report. Read it whenever the user names a shoot and asks for it to be done.


## Rules that never bend
- **Start with `lr_status`.** If Lightroom or the plugin does not answer, say so and stop: do not guess.
- **Edit virtual copies, not masters.** `create_virtual_copy` first (give it a `name` that says what it is: the shoot and the role, in plain ASCII, never a position in a sequence),
  unless the user says to edit a photo in place. Before its first edit, `create_snapshot` of where it starts, so that they can see a before / after (section 13): "Claude - 0 as you left it - <copy name>" when it carries their edit; when the edit starts over from the base, `reset_settings` `all: true` first and "Claude - 0 as shot - <copy name>". Artistic edits are always on a copy. The bridge never deletes a
  photo, a keyword or a preset; neither do you ask it to.
- **The user must not touch Lightroom while an edit runs** (the plugin switches module and photo). Say it once at the
  start of a batch.
- **Look before and after every stage.** Look at a photo once before you change it (`inspect_photo`: render,
  figures, every Develop panel, masks and brief in one call): that render becomes its "before". Then pass `"preview": true` to the write tools: the result
  comes back with the render and its figures in the same call. Never chain three writes without looking. Each
  exact render adds an "Export" line to the photo's history; that is expected. Do not render masters to
  compare: `compare_photos` with `against: "master"` uses Lightroom's stored preview.
- **Judge details at 100 %.** A 1600 px preview hides noise, halos, soft focus, mask edges, dust and the fills of
  removals: `get_preview` with `zoom` (up to 4 rectangles from one full-size render, about 3 s) on the eyes, an edge
  between sky and subject, a spot or a filled area, after sharpening, Denoise, masks and every removal.
- **No photo is done before section 4a** (the pre-delivery review and its seats' self-review). A failure is
  fixed, or written in the report with its reason ("web only: soft eye"). **Finish, then deliver**: dust and removals belong to the edit of the photo; the "Final" snapshot and the export are its last two writes (a write after them means a new snapshot and a new export); a photo with a known leftover is held back and listed, not exported.
- **Retouch as the photographer would, without asking.** Every select loses its dust and the distractions a pro
  would take out (a pole or wire on the subject or a clean sky, litter, a cut-off passer-by at the edge), by local
  fill or Generative AI (check its fill at 1:1); the moment, the people and the place are never changed. What and what not, and how: "Where
  the seats meet" in `references/standards.md`. The report says what each photo lost.
- **Check the gamut** with `get_preview` `gamut: true` before delivering whenever the stats show saturation p95
  at 97 % or more or a color family at 85 % (sunsets, flowers, deep sea, painted doors, neon): past 3 % outside
  sRGB, or any textured surface in the marked area (the tool says "over the 3 % limit"), the export flattens those colors; lower saturation or luminance of
  that color family (color mixer or a mask) where detail matters; for print, export in Adobe RGB (`color_space`).
- **Words, places and the catalog are the user's.** Write a map position only from coordinates they gave or a place they
  confirmed (`set_photo_text` `gps`), never from what the picture looks like, and replace an existing position only
  when they say so. Rename or move a collection or a keyword only when they name it (`update_collection`,
  `update_keyword`, `dry_run` first, tell them the old value). `clean_snapshots` only when they ask, after showing
  its dry run.
- **3–4 test photos first, one per scene type, approved by the user, before any batch** (not in an Autopilot run).
- **The creative level is the user's decision.** Read it; never raise it yourself (Autopilot: an empty field takes
  the level of its tier).
- **Measure, then trust your eyes.** Figures find problems (a cast, a grey wall, an orange face); they do not
  say a picture is good. When the figure and the render disagree, look again at full size, then say which you
  followed and why.

## 0. A whole shoot, hands-off (Autopilot)
When the user names a shoot and asks for it to be done ("run this shoot", "do the Lisbon folder"), do not ask and
stop only once, on the pilot (six to eight photos shown before the rest; the method is then frozen): follow `references/autopilot.md` from start to report. `cull_photos` measures every
frame and groups the bursts; the eye picks among its finalists; the tiers (selects, publish set, heroes) set how
much work each frame gets; `run_journal` keeps the state of the run so it survives a long or new conversation.
The stops of sections 8, 8a, 9, 10 and 11 (marks, approvals, Photoshop, export) become lines of the one report
at the end; the rules about masters, flags, files and removals from the catalog do not move (Generative AI is allowed for removals, checked at 1:1 and reported).

## 1. Read the brief
`list_photos` (the selection by default) and `get_photo_info` show three fields the user sets in the Metadata panel
(tagset "Claude Bridge"):

- **Claude style** — how far the edit may go (table below). Empty = Polished.
- **Claude look** — the preset to start from, by its name in the Presets panel.
- **Claude notes** — what they want for this photo ("keep the turquoise", "sky dramatic"). Notes beat defaults.

Record what they decide in conversation with `set_photo_style` ("these 12 are Bold"). Never use it to raise a
level they set. A virtual copy keeps the style, look and notes of the photo it was made from.

| Level | Intent | Saturation | Vibrance | Grading sat. | Clarity | Dehaze | Texture | Vignette | Subject lift | Local Temp |
|---|---|---|---|---|---|---|---|---|---|---|
| Natural | as seen, cleaned up; nothing a viewer would notice as an edit | ±5 | ≤ +10 | ≤ 5 | ±10 | ±10 | ±15 | ≥ −8 | ≤ +0.3 EV | ≤ +8 |
| Polished | the series look, as a careful professional delivers it | ±10 | ≤ +20 | ≤ 12 | ±15 | ±15 | ±20 | ≥ −12 | ≤ +0.4 EV | ≤ +15 |
| Editorial | magazine look, still believable: shaped light, deeper curve, local curves | ±12 | ≤ +25 | ≤ 18 | ±20 | ±20 | ±25 | ≥ −20 | ≤ +0.5 EV | ≤ +20 |
| Bold | punchy and graphic: strong separation, dramatic skies, saturated but clean | ±15 | ≤ +30 | ≤ 25 | ±30 | ±30 | ±35 | ≥ −30 | ≤ +0.6 EV | ≤ +25 |
| Artistic | may leave realism: color shifts, monochrome, heavy grading, unusual crops | — | — | — | — | — | — | — | — | — |

A write beyond the level is applied and reported ("Beyond the Natural level on #…"). Keep it only if the user asked
for exactly that; otherwise lower the value. The bounds are ceilings, not targets: most photos sit well inside.
The base preset is "Travel 26 - 1 Warm Base v5.1", inside Polished: blue skies and true blacks (calibration blue
hue 0 and saturation +18, Blue and Aqua hue 0; the point curve
`"Point curve": [0, 8, 40, 40, 80, 87, 128, 134, 192, 198, 255, 248]` with the parametric curve at 0; Blacks −5)
and the cool shadow grade at 5 (at 10, v5 put chroma into dark water and shade and took warmth from low sun).
Under low sun (section 2, point 7) start from "Travel 26 - 1 Warm Base v5.1 Low Sun" instead: the same with the
highlight grade at 12, calibration blue saturation +25 and `Yellow saturation` 0; on five low-sun frames it
brought highlights warmth back within 2 of the master with no white-balance change. If `list_presets` does not
show them yet (Lightroom not restarted since they were saved), apply v5 and set those values by hand.

## 2. Read the photo before touching it
`inspect_photo` (a scene's frames: `inspect_photos`), then write down, in two or three lines, for the report too:

1. **What is this picture about?** One subject, one sentence. Everything after serves it.
2. **Where does the light come from, and what is its quality?** Backlit, side, flat overcast, hard midday, golden.
3. **What is in the way?** Blown sky, subject in shadow, tilted horizon, color cast, distracting bright edge, haze.
4. **Scene type** → the recipe in `references/scenes.md`, the look preset, and the seats of
   `references/standards.md` that apply.
5. **Silhouette or lit?** For any figure against bright sky, haze, glitter or spray: decide now (section 5).
6. **Soft at capture?** The "before" shows p5 above 55 and saturation p95 under 40 %, or haze, mist or diffuse
   backlight: it keeps its range (Blacks −8 or higher, mean within 10 of the "before", no contrast mask on water or
   sky), and the no-black check is overruled there; say so.
7. **Low sun?** After about 17:00, the sun in frame or into the lens, or highlights warmth +10 or more on the
   "before": the light test replaces the neutral test (section 6).

Read the figures like a histogram:
- "5 %–95 % between" is the tonal spread. A daylight photo that only spans 60–180 is flat. On white
  architecture in sun the 95 % point belongs at 220–235; under 205 the walls are grey.
- "pure white" on a sky or a sail means highlights to recover. "color channel clipped (mostly red)" in a sunset
  or on warm light is not blown highlights: judge the sun by eye.
- "warmth" on near-neutral areas is the cast test at midday (neutral under ±2). **It says nothing about skin,
  and nothing at golden hour**, where warm is the truth: there, measure a region.
- **Regions** (`regions`: up to 4 rectangles on `get_preview`, 3 on `compare_photos`): a face, the sky, a white
  wall, the subject against what is behind it. Healthy skin reads hue 15–28° (a sunburn or flush at 7–15° is the
  person), saturation 25–45 % as the target (lit skin may touch 50 %, the tool's alarm; skin in shade never above
  45 %), and a face within 5° and 8 points of the same person's neck and arm: name regions face, neck and arm on
  every people frame. A lit subject leads its surround by up to about 10 levels (⅓ stop) at Natural and Polished,
  up to 25 from Editorial; a silhouette reads darker on purpose and is never lifted toward it.
- **Name regions by what they are**: a name with sky, sea or water, face or skin, glitter or spray, wall or
  white is checked against its target and gets a "Check:" line when it misses: clear sky 205–225° (under 200°
  it reads cyan), deep sea 195–215° and shallows 185–200°, skin 15–28° and saturation up to 50 % (the alarm; aim at 45), backlit
  glitter and spray reaching 235, a sunlit white wall within ±6 of neutral; also a sky above 228° (lavender) or at
  90 % saturation, a sea above 85 %, skin in shade above 45 %, a clipped channel on skin, and a face against a
  neck, arm, hand or shoulder named in the same call (5° and 8 points). The whole-image stats check four things:
  - **No black**: the darkest 1 % above 16 in a frame with a real range that is not high key. It is right on haze,
    mist, soft backlight and a scene without deep shade: overrule it there and say so; otherwise `Blacks` or the
    curve floor until the darkest 1 % sit near 10.
  - **Channel clipping** above 3 %: away from the sun it is lost detail (`Highlights`, or `set_point_color` on
    that color; on lit skin, 0 %); above 10 % a sunset sky lost its gradient (`Highlights` −85, a `sky` mask at
    −0.35 EV).
  - **Saturated dark tones** (dark water, shade, a deep sky): section 6.
  - **A warm plateau that stops short of white** (backlit haze or water that reads beige): a `luminance` mask
    (`range` 0.8–1) with whites +15 to +20 until the glints reach 235.
  Aqua is judged on named regions only: shallows over sand at 185–200° are correct. `compare_photos` against the
  master or the session start adds "Change" checks: low-sun warmth lost (more than 3), a low-key frame darker
  (more than 3 levels), a soft frame made hard, saturation up in the dark tones or on a named sea or skin region,
  clipping that grew. A check is a figure to act on or to overrule knowingly (a matte look, a turquoise lagoon),
  never to ignore. Still read yourself:
  - **Sea at Natural and Polished**: 70 % or less (the check speaks at 85 %).
  - **Shade weight**: on a frame that is not a silhouette, more than 5 % in the first histogram bin is too heavy:
    `Shadows` +10 to +15, or a `vegetation` or `water` mask at +0.2 to +0.3 EV.

## 3. Three layers, in this order
1. **Technical correction, per photo**: lens corrections, crop and level, white balance, exposure, noise.
2. **Series look**: the base preset, then (Editorial and up, or on request) a signature look. Tone curve, Color
   Mixer, Color Grading, calibration, grain, vignette. A look never holds white balance, exposure, crop,
   transform, lens corrections, masks or Detail (`sync_settings` and `save_preset` leave them out by default).
3. **Finishing, per photo**: masks (light shaping), crop for the output, sharpening.

Exposure is set twice: roughly in layer 1, and again after the look, because Dehaze, Contrast and a darker blue
all pull the frame down (a Bold water look costs about 0.3 EV: give it back). Always measure it with
`compare_photos`: a frame with a mean under about 90 that lost more than 3 levels gets `Exposure` +0.1 to +0.2
(v5 took 5–7 levels from the low-key portraits); a people frame is set by its face band instead (light skin
140–190, medium 110–160, deep 70–130; deep skin is never lifted to a lighter band).

## 4. Per-photo checklist (go through every point, even to leave it at zero)
| # | Point | Tool and values |
|---|---|---|
| 1 | Scene type and look | `apply_preset` with the photo's "Claude look", else "Travel 26 - 1 Warm Base v5.1" (low sun: "Travel 26 - 1 Warm Base v5.1 Low Sun", then the Golden Hour look if the sun is in the frame; the preset "Travel 26 - 1 Warm Base v3 Golden Hour" predates v5 and keeps the cyan blues and the matte floor). The scene presets 2, 3 and 4 break the guardrails (`get_preset` prints them): use the base and add the scene moves by hand. `amount` 60–80 on Natural. |
| 2 | Lens corrections | `set_develop_settings` `{"Lens profile corrections": 1, "Remove chromatic aberration": 1}`. |
| 3 | Transform | Buildings, doors and walls that lean: `set_upright` with `mode` "vertical" (verticals parallel, horizon level), "level" (horizon only), "full" (a façade shot at an angle; may distort) or "auto"; "off" takes it away. The crop is kept: check the corners with `guides: ["grid"]` and reframe with `set_crop`. Do it before masks, gradients and spots (their positions do not follow the warp). When Upright stretches people or objects near the edges of a wide-angle frame, `Projection` 20–60 eases it (Lightroom Classic 16; 0 = off): compare the edges before and after. Guided Upright: ask the user (Transform panel). A photo lying on its side: `rotate_photos`. Composition is placed by the crop (row 4); Transform makes the geometry true so the crop can place it: a symmetric subject shot a little off its axis (a dome, a door, an arch, a mirror) gets `set_develop_settings` `"Horizontal perspective"` until its two sides match on `guides: ["grid"]`, then its axis on the center with `set_crop` `place`; when the crop has no room left to bring the axis or a power point where it belongs, `"Transform X offset"` / `"Transform Y offset"` (a few points) moves the picture inside the frame, `"Transform scale"` 90–97 keeps a roof or a cross off the edge, `"Transform aspect"` undoes the stretch Vertical gives a building. Every frame states its transform: the mode or sliders used, or "none: no lines" (a sea or a long-lens frame is levelled by the crop angle). |
| 4 | Crop and level | `references/composition.md`: read the frame (subject, where the eye enters, lines, exits) on `get_preview` `guides: ["thirds", "golden"]`, positions on `guides: ["grid"]`; choose thirds (a subject with a direction), golden (one quiet point) or the exact center (a symmetric subject, axis within 2 %); then `set_crop`: `horizon` (two points) levels it, `horizonOn` a third, `subject` on a power point, `space` in front of the gaze or motion, `place` for the center, `ratio`; `dry_run: true` first. Then the four edges one by one: nothing cut at a joint, nothing grazing, no tangent, no bright patch. |
| 5 | White balance | Midday stays neutral, about 5200–5400 K. Golden hour +300 K over As Shot (Bold: up to +700 K). Haze often carries a green cast: Tint +4 to +8. `auto_white_balance` is only a starting point. Low sun: never cooler than As Shot, and highlights warmth no more than 3 below the master after the base (`compare_photos` `against: "master"`); v5 thinned that warmth (orange share 7.6 → 4.3 % on the kite hero): give it back with `Temperature`, a `sky` mask at temperature +6 to +8, a glitter `luminance` mask at temperature +12. |
| 6 | Basic tones | Subject correctly exposed first (`Exposure`); then Highlights −45 to −60 (to −85 with the sun in frame; no lower than −50 when spray or glitter is the light), Shadows +30 to +45 on frames without people (+10 to +25 on people; 0 to −20 on a backlit silhouette), Whites +15 to +35, and Blacks by target, not by a fixed amount: p5 under 30 on a frame with shadows, 25 or less on backlit or glitter water, 0–4 floor on water action and black and white; a soft frame keeps Blacks −8 or higher (section 2). `auto_tone` to get a starting point on a difficult file. |
| 7 | Presence | Contrast lives in the curve: global `Contrast` within ±10 at Natural and Polished, 0 on dark sea and low key (v5's +15 on top of its S raises saturation in the dark tones). Clarity and Texture 0 on faces; Dehaze +4 to +12 on sea (better in a `water` or `sky` mask; never on fog or haze kept as mood), and never more than about 20 in total (global plus mask) on a hazy sky; prefer Vibrance over Saturation. |
| 8 | Tone curve | The base preset has its curve (floor at 8, ceiling at 248: true blacks, the lower mids kept open for shade). A matte floor (15 or more) is a look such as Moody Film, not a base: the guardrails flag it. A new `"Point curve"` replaces it whole: read the current one first (`get_develop_settings` `groups: ["toneCurve"]`), write a complete curve, and compare the luminance mean before and after. Gentle S on a photo without a preset: `"Point curve": [0, 8, 64, 58, 128, 128, 192, 198, 255, 255]`. |
| 9 | Color Mixer | Calm what competes with the subject rather than boosting the subject: greens to olive or sage (Green saturation −28 to −35, and move their hue: `Green hue` −10 to −15 so they do not go grey), yellows down (−10 to −20) so a magenta or a blue can carry the frame; the yellow share must not grow over the master's (chartreuse ivy). `Yellow hue` no lower than −5 where hedges, skin or a yellow product are in frame (v5 carries −20). With a kite, wing or board in frame, the global hues that land on it stay at 0 and sea and sky move through `water` and `sky` masks; the product passes against the master (4° hue, 6 points saturation) or `set_point_color` brings it back. Skin through Orange (saturation −8, luminance +6 when a face reads orange). Sea through Aqua and Blue. One precise color (a neon kite, a sign, one orange): `set_point_color`, picked on the preview. |
| 10 | Color Grading | Shadows hue 200–205, saturation 8–12; highlights hue 40–45, saturation 8–10; balance about +10. Warmth goes where the light is (section 6): the low-sun split from Editorial, the strong split at Bold. |
| 11 | Calibration | v5: Blue hue 0, Blue saturation +18 (a richer blue without the cyan). Below hue −6 or above saturation +25 skies and seas turn cyan, the v4 mistake: a "sky" region under 200° says so; bring Calibration blue hue and HSL `Blue hue` back toward 0. `Aqua hue` positive moves aqua toward blue, but it barely touches these skies and seas (±100 moved them 1–4°). Red saturation 0, Red hue ≤ +5. |
| 12 | Masks | Section 5. Darken what competes first (inverted radial, `background`, edge gradient); then silhouette or lit: a silhouette is not lifted, a lit subject gets one lift, ⅓ stop at most at Natural and Polished. Hold the sky back. |
| 13 | Detail | Sharpening amount about 40–45, radius 1.0, detail 25, masking 50–60 (smooth water and skies 60–70); long lens (300–500 mm) amount 50–60, radius 0.8, detail 20, masking 65–75. Noise by ISO (`get_photo_info`): up to 400, Luminance noise reduction 0; 500–1250, 10–20; from 1600, under a subject lift from 1250, or with shadows opened more than +50 in total (global plus masks): `denoise` 25–35 (30–45 for print), then Luminance noise reduction 0, and no Texture or Clarity in the subject mask. `denoise` takes 1–4 minutes per photo: on the selects that need it, never as a default. `enhance` only on the user's word: `raw_details` for fine texture, `super_resolution` (twice the width and height) for a large print or a tight crop, on a virtual copy, never for the web. |
| 14 | Lens Blur | Not available through the bridge; rarely needed. A `background` mask with Clarity −10 and Sharpness −20 calms a busy background honestly. |
| 15 | Effects | Vignette −8 to −12 and grain 10–15 on Natural and Polished, except: grain 0 on action, product and water frames and from ISO 1600 (grain on a noisy file is more noise); vignette no stronger than −5 on water frames for print; vignette and grain 0 on any copy that goes to Photoshop. A shaped radial vignette follows the composition better than the global one. Glow (Lightroom Classic 16) is a soft light around the bright areas: `Glow` is the amount, `GlowStyle` the kind (0 Diffusion: an overall soft veil; 1 Bloom: light spilling from highlights; 2 Halation: the warm red fringe of film; 3 Motion and 4 Streak: directional, turned with `GlowDirection`), `GlowRange` how far down the tones it reaches, `GlowSpread` how wide, `GlowWarmth` its color. It is a look, not a correction: leave it at 0 on Natural and Polished; Editorial 8–20, Bold 15–25, Artistic up to 35, only where a bright source exists (backlight, lamps at dusk, sun on water): Bloom for a source, Diffusion for haze, `GlowWarmth` positive only for a warm source. It must leave the darkest 5 % within ±3 (`compare_photos`); judge edges at 100 % (`zoom`): it lowers contrast and softens edges. No level bound exists for it yet, so say when you used it. |
| 16 | Clean-up | Sensor dust on every frame with sky, haze or flat water, at any aperture (the kite hero carried dust at f/6.7). Dust comes back at the same place on the sensor on every frame of the day; a mark of plaster, pavement, fabric or skin does not. So `map_dust` first, over the day's raw virtual copies (one call, up to 200, the surveys stay on disk; a warped master is skipped), then `remove_dust` on each frame heals in one write only the specks the map confirms (two other frames of the same body that day, at f/5.6 or smaller, show a speck within 18 px on the sensor, five minutes or more from the frame or from each other), aims them exactly under Upright and the lens profile, and searches again; what the map cannot confirm stays grey and is listed. Real dust the map cannot speak for (the other frames had sea or hills where this one has sky, a day shot wide open): `area` on that sky; `heal: "all"` only after a `dry_run: true` whose circles all sit on dust; `skip` for a circle that is not dust or that sits on skin (on a frame with a person `dry_run: true` first: a mole is the person; a mark of the day on skin is healed by hand, one at a time, never filled). A frame with Lightroom's own Dust Removal on (Remove panel) shows only the dust it left: the answer says so. A PSD has no map: `area` or `ps_remove_dust`. Look at its two images: a red circle (still there) gets a second call or `remove_spots` with `verify: true`. A hair, a scratch or a thin curl is not round: `remove_spots` on it. Done when no spot is deeper than about 3 levels. Litter, a stray sign, a pole or wire on the subject or a clean sky, a cut-off passer-by at an edge: removed as the retouch rule says (rules that never bend); never the moment, the people of the scene or the place. Spots: `remove_spots` with each spot's center and `size` read on `get_preview` (`guides: ["grid"]`, then `regions` at full size). A spot must cover the whole object, or its outline stays; `verify: true` has the server say where each spot landed and what is left, with 1:1 crops of the doubtful fills only. `type` "heal" (default) blends into texture and skies; "clone" keeps a hard edge (it is stored with feather 0: look at the border of its patch on a wall or a sky); "content_aware" lets Lightroom fill from the photo (sand, foliage, cobbles); "generative" (Adobe Firefly, online) for a larger object over a detailed background, when content-aware smears. Without `from`, the source is chosen where the surroundings match: check every spot on the render and give `from` when a source copied something in. In an altered copy, people in the background: `remove_distracting_people` with `dry_run: true` first (it says where they are), then without; it takes everybody Lightroom detects; content-aware by default, `generative: true` when the fill smears a detailed background. Generative fills can invent detail (a new person, a sign): check each one on `get_preview` with `regions`, and say that Generative AI was used. Reflections on a window: `remove_reflections` (raw files). Say what you removed; a dark sky in black and white shows every spot. |
| 17 | Compare | `compare_photos` (default: against the start of the session; `against: "master"` for a copy against its original) for the before/after with the change in figures; `get_series_report` for the photo among its neighbours. |

Setting names: `get_develop_settings` returns them, `get_param_range` gives limits and aliases
("Orange saturation", "Grading shadows hue", "Calibration blue hue", "B&W mix Blue"). Values are clamped and
what Lightroom really stored is read back: trust the readback, not the request. A tool refuses an argument it
does not know: read the error, it names the argument.

## 4a. Before calling a photo done
Answer each question with the tool call it names; then the self-review of each seat of
`references/standards.md` whose "Applies to" covers the photo. A "no" is fixed, or written in the report with its
reason. Judge the selects and the delivered frames this way; a batch pass on the rest stops at question 4.

1. **Light**: silhouette or lit as decided, one lift at most (`list_masks`); low sun: highlights warmth within 3 of
   the master (`compare_photos` `against: "master"`).
2. **Color**: regions sky, sea, face (with neck and arm on people), wall, glitter measured and passing, or
   overruled with a reason (`get_preview` `regions`); sea saturation within 5 points of the master.
3. **Range**: no milky blacks unless soft or matte by choice; no frame darker than its light (low key within 3
   levels); glints reach the top bins on backlit water (`get_preview` `stats: true`).
4. **Gamut and clipping**: when saturation p95 reaches 97 % or a family 85 %, `gamut: true` at 3 % or less;
   pure white 0.5 % or less and one channel 2 % or less away from the sun.
5. **Detail at 1:1** (`get_preview` `zoom`): the critical point (nearer eye, rider's head and hands, board edge), named in the verdict,
   is sharp; no halo wider than about 2 px along the subject–sky edge; skin and shadows even at the photo's ISO.
6. **Dust**: `map_dust` over the day's frames, then `remove_dust` on any sky, haze or flat water (`area` on a sky the map cannot confirm), nothing red in its answer, no grey circle on a sky that is dust and no circle healed on skin; hairs and curls healed by hand.
7. **Masks and fills**: `list_masks` says current (else `update_ai_masks`); every fill seen at 1:1, the border of its patch included; the
   distractions a pro would remove are gone or named with why they stayed; nothing of the moment removed.
8. **Removals and marks**: what was removed stated; stars, labels and flags unchanged except as the user confirmed.
9. **Geometry and composition**: horizon level and verticals straight on `guides: ["grid"]`; the subject on a
   chosen place (power point, golden point or exact center) on `guides: ["thirds", "golden"]`; the four edges
   clean; the self-review of `references/composition.md` section 10 answered.
10. **Every panel, for this picture** (`inspect_photo` with `preset`: the preset it started from): lens profile and chromatic aberration
   with a matched profile; transform decided (mode, sliders, or "none: no lines"), the horizon and verticals measured on `guides: ["grid"]` and levelled (Upright or the crop angle) or said level; crop decided; curve, mixer, grading and calibration
   each changed for this photo or why the starting values fit; masks made or why none. A preset, or the reference of its light group, left as the edit is a
   "no". In a run, every panel left at rest or as the starting preset set it gets its one line in the record's `panels`, saying why it fits (the preset in `preset`, "none" for none; a PSD: `source` = its raw copy). Last, after the last Develop write: `review_photos` (with `run` in a run, on any photo without): the whole-frame checks, the gamut when triggered, the tilt (a horizon 0.5° off, uprights 1°: straighten and review again, or `panels.transform` names the line and its figure). The server takes no Final without the reasons and a measured review of the present settings. A Photoshop file shows empty panels, Lens Corrections included (its edit is in its pixels; Lightroom adds output only to it): judge its raw copy, keep that copy beside it in a collection, and say in the report what is baked in.

## 5. Shape the light (what separates a pro edit from a preset)
The eye goes to the brightest, sharpest, most saturated, warmest area. Decide where it should go, then make that
true with masks; darken or calm whatever competes. Small moves, several masks, each with one job.

- **Silhouette or lit, decided per frame, never in between** (a figure against bright sky, haze, glitter or
  spray; measure a region on the figure against the sky). **Silhouette** (face turned away, small figure, the
  shape tells the story): no lift mask; `Shadows` 0 to −20 and `Blacks` down until the figure reads 25–40; check
  its edge at 1:1. **Lit** (face toward the camera, or the person is the picture): one mask, "person" or
  "subject" (a rider's face: "face_skin"), shadows +10 to +25, exposure +0.2 to +0.3, ⅓ stop at most in total at
  Natural and Polished (the level's lift from Editorial); shadows before exposure, which alone draws a halo.
  **Rim-lit**: exposure 0, shadows +20 at most: the rim is the light. A grey body between the two is the one
  wrong answer; a second lift on one subject: `delete_mask`. Before any lift, darken what competes.
- **Subject** (`create_mask` `kind: "subject"`): a touch of warmth or Clarity +5 to +10 on a rider, never on a face. For separation, a local curve instead of more exposure:
  `"curve": {"main": [[64, 58], [128, 134], [192, 204]]}`.
- **People parts** (`kind`: "person", "face_skin", "body_skin", "hair", "lips", "eyebrows", "iris",
  "eye_whites", "clothes"; a few seconds each): what a retoucher reaches for. Skin: measure first (regions face,
  neck and arm), then move the face toward the neck, never by a constant recipe: "face_skin" hue +3 to +6 when
  the face is more than 5° pinker than the neck, saturation only when it sits more than 8 points from the neck
  (never below −10), Texture −10; no exposure on the face alone in side light; never Dehaze or Clarity on skin.
  Shaded skin above 45 %: "body_skin" and "face_skin" saturation −6 to −10. A face mask is never copied to
  another photo (one copied mask left four faces pinker than their necks). Eyes: on every portrait a `zoom` on
  both eyes (the nearer eye is the sharpest point; a missing catchlight is noted). Nothing on the eyes at
  Natural and Polished. Editorial and up, only with a catchlight: "iris" +0.1 to +0.2 EV, Clarity +5 to +10;
  "eye_whites" saturation −10 to −20, exposure +0.1 at most, never brighter than the face's highlights (on small
  faces the eye parts are only a few pixels). "clothes" to calm a loud shirt. All the people of
  the frame are taken together; to treat one person among several, ask the user for the mask. An empty mask means
  Lightroom found no such part: remove it with `delete_mask`.
- **Sky** (`kind: "sky"`): Highlights −20 to −40, Dehaze +5 to +10, or a curve that deepens only the upper
  tones. Never add saturation to a sky you also dehaze (neon cyan). Intersect with a linear gradient
  (`combine_mask` `op: "intersect"`) so only the top darkens and the horizon stays luminous.
- **Background** (`kind: "background"`): −0.2 to −0.4 EV, Saturation −5 to −12, Clarity −5 to −10 to quiet it.
- **Landscape parts** (`kind`: "water", "architecture", "vegetation", "ground"; about a minute each, one photo
  per call; if the answer says it is still computing, wait and read `list_masks`, do not create it again):
  "vegetation" at Saturation −15 and +0.2 EV makes foliage a calm frame; "architecture" at Whites +10 and
  Temperature −3 cleans white walls without touching the sky; "water" takes Dehaze, Clarity and a cooler
  temperature for turquoise at midday. Under a low or warm sun a sea reflects its sky: temperature −8 at most,
  the glitter subtracted (`combine_mask` `op: "subtract"` with a `luminance` range 0.8–1) and warmed back
  (temperature +10 to +15); with the sun in frame grade the water's shadows toward the sky's hue, not navy. A sea
  that got louder than the person or than the master: "water" saturation −8 to −12.
- **Linear gradients** (`from` full effect → `to` none): ground the bottom (−0.3 EV), calm a bright side.
- **Radial dodge and burn**: a large soft ellipse (`feather` 80–100) on the subject at +0.15 to +0.4 EV; an
  inverted one (`invert: true`) at −0.2 to −0.4 EV as a shaped vignette.
- **Luminance range** (`range: {from, to}`): treat only the highlights. On backlit spray: Texture +15, Clarity
  +10 and Temperature +12 to +18 (gold against blue), not Highlights −30, which kills the light.
- **Local curves** (`curve` on `create_mask` and `set_mask_adjustments`, channels main, red, green, blue,
  points `[[x, y], …]`): contrast where you want it without touching the rest. A color channel gives a local
  tint.
- **Color grading inside a mask** (Lightroom Classic 16; mask adjustments `gradeShadowsHue`,
  `gradeShadowsSaturation`, `gradeShadowsLuminance`, the same for `gradeMidtones…`, `gradeHighlights…` and
  `gradeGlobal…`, plus `gradeBlending` and `gradeBalance`): tint one area without touching the rest. Cool the
  shadows of a sea or a street in shade (hue 210–225, saturation 8–15) while the subject keeps its warmth; warm
  only the highlights of a sky (hue 40–50, saturation 6–12). A warm grade counts as a source of warmth (section
  6); a cool one does not.
- **Glow inside a mask** (`glow`, an amount): light that spreads from a lamp, a window or backlit spray only. Its
  style and width are the photo's Glow settings (`GlowStyle`, `GlowSpread`), shared by every mask.
- **Brush dodge and burn** (`kind: "brush"`, `strokes`: points on the preview, `size`, `hardness`, `flow`, `erase`):
  paint light where it should fall, at +0.1 to +0.3 EV with `flow` 30–60, and a second brush at −0.1 to −0.3 EV
  where it should fade (a bright edge, a hot spot on a wall). Follow the forms: along a face, a doorway, a
  rider's arm. Check with `masks: true`: the overlay draws each stroke at its width.
- **One color everywhere** → `set_point_color`. **One color in one area** → a mask with Saturation or Hue, or
  `add_point_colors` on that mask (`set_mask_adjustments`): one precise color moved inside the mask only.

- **One object** (a boat, a chair, a sign, a dress: `kind: "object"`, `strokes`): one point on the object is a
  click, a path over it is a brush stroke. Lightroom finds the edges; it may take a neighbour along, so check with
  `get_preview` before adjusting, and try another point or a stroke over the whole object if it caught too much.

Place gradients from a `get_preview` with `guides: ["grid"]`; check with `masks: true`. Color-range and
depth masks, mountains, and one person among several need the user's hand in Lightroom: say exactly
what to click, then continue with `list_masks` and `set_mask_adjustments`. If `list_masks` says AI masks are out
of date, run `update_ai_masks` before any preview or export.

## 6. Guardrails (the v2 mistake: everything turned orange; the v4 mistake: skies cyan, blacks milky)
- **Warmth goes where the light is**, judged by where it lands, not by counting sources. The white balance
  carries warm light; a cool grade (shadows hue 200–225) is never a second warm source. Natural and Polished:
  white balance, the base's highlight grade (≤ 12) and at most one warm mask on the light itself (sky or
  glitter). From Editorial on low sun: grading highlights hue 38–45 at 10–14 and shadows hue 205 at 8–12, while
  skin reads 15–28° at 45 % or less and the stats' shadows warmth stays at 0 or under. A stronger split (grading
  saturation above 14) is Bold. Never `Orange saturation` up or red calibration on top of a warm white balance.
  The preset tools print "Guardrails (lightroom-pro-edit)" when a preset or a result breaks one: act on it.
- **Low-sun light test** instead of the neutral test: highlights warmth no more than 3 below the master, never
  cooler than As Shot; water cooled to temperature −8 at most, glitter subtracted.
- **Saturation in dark water and shade**: a sea region at 70 % or less at Natural and Polished (85 % at Bold)
  and within 5 points of the master; fix it in a `water` or `background` mask (saturation −8 to −12), shaded skin
  in "body_skin" and "face_skin" (saturation −6 to −10); a global cut only when the whole frame is loud. Measured:
  a `background` mask at saturation −12 took the dark tones from 60–65 % to 49–53 % on two frames; the base's
  shadow grade (5 in v5.1) is the only global lever, the other sliders move them 1–3 points.
- Blues: calibration blue saturation ≤ +25, calibration blue hue and HSL Blue hue no lower than −6. A clear sky
  reads 205–225°, a deep sea 195–215°: measure them with regions named "sky" and "sea".
- Black point: the point curve floor stays under 15 unless a matte look was chosen on purpose; on a frame with
  a real dark subject the darkest 1 % sit near 10. Black-and-white frames take the base's curve too (parametric
  regions at 0), then the exposure it took back (+0.2 to +0.3).
- Color Grading highlights saturation ≤ 12 (Natural, Polished); Orange saturation ≤ 0 on portraits; calibration
  red saturation 0.
- Low sun: the Low Sun base first, then measure against the master; add white balance (+150 to +300 K) only if
  highlights warmth is still more than 3 short (on haze +250 K overshot the master). With the sun in the frame,
  `Highlights` −85 is what brings the sky's color back (highlights warmth +14 → +29 on the test sunset). Check a
  skin region, not the whole-image warmth.
- Grid test: on a contact sheet, a midday white wall must look white next to a sunset. `get_series_report`
  names the photos that sit warmer or more saturated than their scene: fix those, per photo.
- Never apply a relative white-balance shift to a whole set.

## 7. Signature looks and variations
`list_looks` names them: Golden Hour (Polished), Airy Cycladic (Editorial), Deep Blue Action and Golden Fire
(Bold), Moody Film, Cool Duotone B&W and Red Filter Portrait B&W (Artistic). A look is a set of global moves on
top of the base preset; it keeps the white balance and exposure work of the photo.

- `apply_look` after the base preset and the per-photo corrections, once. Without `strength` the level of each
  photo decides (a Bold look lands at 35 % on a Polished photo, 60 % on Editorial); a look applied twice adds
  its tonal moves twice, so undo or restore first.
- Each look names the masks that finish it ("To finish"). A look without its finishing masks is half done.
- Read the result: a look is tuned on a few photos, yours is another one. Typical corrections are in
  `references/looks.md`.
- **Options for the user**: `create_variations` with 2–4 looks makes one named virtual copy per look and one contact
  sheet, in about 3 s per look. Give `strength: 100` to show the looks as designed. Let them pick, then finish
  the chosen copy; tell them which copies can go (they remove them in Lightroom).
- **Black and white** is a profile, not Saturation −100: `set_profile` "Adobe Monochrome" or a "B&W …" profile
  (`list_profiles`), then the `B&W mix Blue`, `B&W mix Orange`… settings shape the tones and Color Grading
  tints them. The two black-and-white looks do this in one call. Applied as they are to a backlit frame they turn
  the rim light mid-grey: there, offer color first, and build the black and white for the light (`B&W mix Orange`
  −10 to keep a backlit figure dark against bright sea, `"Point curve": [0, 0, 60, 40, 128, 128, 196, 220, 255, 255]`,
  the darkest 5 % at 12 or under). A color-relation frame (red on teal) is not turned black and white by default.
- A look worth keeping on a series: `save_preset` under a new name (it never replaces a preset; visible after
  Lightroom restarts).

## 8. Series
Before a batch of more than 50 photos, propose a catalog backup to the user first; on their yes,
`request_catalog_backup` (Lightroom then offers the backup when they next quit it: nothing is backed up until then,
so for a risky batch ask them to quit and reopen Lightroom first). Photos on a drive they will unplug:
`build_smart_previews` on the set, so they stay editable.

1. Choose the frames first (section 8a; on a large set start with `cull_photos`). Then `get_contact_sheet` of the selects (24 per sheet; `fast: true` to
   browse) and group them by scene type and light for the edit.
2. Edit one reference photo per group fully (sections 2–5), on a copy; show `compare_photos`; get approval.
3. Spread the look: `sync_settings` from the reference (look groups only), or `apply_preset` then `apply_look`
   on the ids; then `copy_masks` for the sky gradient or a sky or water mask only (AI masks are detected again on
   each photo, 5 photos per call), and set each mask's values per frame with `set_mask_adjustments` after reading
   a region. A subject, person or face mask is made and measured on each photo, never copied: a copied lift greyed
   the silhouettes and a copied face mask turned four faces pink. `paste_settings` is Lightroom's own Copy / Paste Settings: use it when the frames are
   near-identical (a burst, a bracket) and crop, spot removals or every mask must travel too (`from` the reference,
   `groups` chosen, or `preset: "all"`); its "effects" group is grain and vignette only, Glow goes with the preset.
4. Per photo: white balance, exposure, crop. Use `set_develop_settings` `adjust` for a relative nudge on a few
   photos, never on white balance for a whole set.
5. `get_series_report` per scene: bring the photos it names toward the median (exposure first, then white
   balance), unless the difference is the point. Then once more on the delivered set in its order (section 8a,
   step 7), and a contact sheet for the eye.
6. `create_snapshot` "Claude - Final - <copy name>" on the approved photos, after their last write and before any export (a master shares its snapshot list with its copies: the copy name tells them apart). Marks follow the convention the user confirmed (section 8a):
   `set_rating`, `set_color_label`; `set_flag` and `set_keywords` only when they ask (never a reject flag as a way
   to delete).
7. Deliver the set where the user looks for it, the Collections panel: `create_collection` with the name they gave
   and the ids of the final versions (the virtual copies you edited, not their masters). A keyword alone does
   not show there. Later changes: `add_to_collection`, `remove_from_collection` (it only takes a photo out of
   the collection). Say the collection name and its count in the report; never touch their own collections
   unless they ask. On their word, `show_in_lightroom` puts the collection on their screen (or two versions in Compare,
   a photo in before / after).
8. Words: propose captions in the report, and say before any export when the copyright line is empty (the file would carry no name). Written when they ask: `set_photo_text` for titles, captions, the copyright line, the place fields and alt text
   (up to 200 photos, `dry_run` to show the current values); `apply_metadata_preset` for their own preset
   (`list_metadata_presets`); `list_keywords` before adding keywords, so you reuse their spelling.

A photo that cannot be selected is usually hidden by the Library filter bar: the tool names the filter; pass
`clear_filter: true` only when hiding it is not what the user wants, and tell them it was turned off.

## 8a. Choosing frames (before any edit of a set)
Frames are chosen before they are edited, one decision per pass (seat 09 of `references/standards.md` has the
scores and targets). You bring evidence; meaning, flags, stars and labels are the user's.

1. **Ask once**: what the set is for (carousel of 10 or fewer, a publish set of about 12, an album, a print, one
   hero); whether their flags are a first pass (then cull inside their picks and their bursts only); who may be
   published (children, strangers). Ask them to run Photo > Stacking > Auto-Stack by Capture Time if the bursts are
   not stacked (the bridge sees no stacks).
2. **Group**: `list_photos` by capture time; a burst is consecutive frames within a minute, a beat changes with
   subject, place or light, or after a 2-minute gap. Keep a beat table (beat, ids, time, kind) for the report.
3. **Gates**: `get_contact_sheet` `fast: true`, every frame in capture order. Out only the clearly bad: misfire,
   subject lost, board, kite or head cut with no crop room, blown subject. No zoom, no editing yet.
4. **Bursts**: each beat on one sheet, all in the same state (never graded next to ungraded). Two finalists:
   `compare_photos` (one as `id`, the other as `against`) and `get_preview` `zoom` on the critical point (eyes;
   rider's face, hands, board). Tie-break: sharper at 1:1, truer peak (the rider stops rising above the horizon;
   the widest spray hiding neither face nor board), eyes open with a catchlight, mouth mid-expression, cleaner
   edges and no merger, room for the ratio, lower noise. Name the runner-up. People: one frame per moment; a gaze
   frame against a gesture frame is the user's call.
5. **Set**: one select per beat (two if they say different things); cover place, people and event in shot types
   (establishing, medium, close or detail, portrait, peak action, closer); one subject class (doors, cats, alley
   walks, open-water riders) at most one frame in eight; no twins. Read what is written in a frame (a plaque, a sign): people at leisure on a memorial, a grave or a shrine is the user's call, yellow, with the fact stated.
6. **Hero**: the best of the shoot, always. Score each edited select 1 to 5 on **feeling**, **poetry** and
   **moment, angle or idea**; the heroes are the top of that ranking (about one in ten, at least 3), whether or
   not they reach a professional's level (reported, never required). Definitions, anti-patterns and ties: seat 09
   of `references/standards.md`. Craft is a gate at 1:1; likes never decide. A hero goes to Photoshop only for what Lightroom cannot do (section 11).
7. **Sequence**: the strongest thumbnail opens, the scale changes every one or two frames, no two frames of one
   beat side by side, a quiet closer; `get_series_report` on the ids in that order (neighbours within about 40
   in luminance mean and of the same warmth sign, or the jump is stated).
8. **Report, then wait**: per beat the pick, the runner-up, a reason under 12 words, sure or coin toss; a contact
   sheet of the picks. Propose marks and write none until the user confirms them: stars on unrated photos only
   (1 passes the gates, 2 kept, 3 select, 4 story set, 5 publish set), labels yellow = the user decides, red = has a
   Photoshop version, purple = delivered (one meaning each, on the delivered version). Never set or clear a flag, never cull with keywords or `remove_from_catalog`.
   Until they confirm, the cull lives in the report and, on their word, in collections.

Then edit the publish frames first, and run section 4a on those.

## 9. Bold and Artistic: propose, do not impose
Never on a master. `create_variations` with looks that say different things (one color, one faded, one black
and white), or separate copies edited by hand from `references/light-and-color.md`. Before each one, write its
concept in one sentence that names the light source ("the low sun behind the rider, blooming through the spray").
Three tests before showing it (seat 08 of `references/standards.md`): the light comes from a source in the frame,
no seam or halo at 1:1, and the report says what was pushed. A look at 100 % is never the finished Artistic edit.
Show them with the photo they know, one line each, and let the user pick before refining.

## 10. Export
Only when the user asks for files, and only the versions they chose. `export_photos` writes into a **new** folder
(an existing one is refused; nothing on disk is replaced), by default in Pictures\Claude Exports.
Every file that leaves the machine: sRGB, `metadata: "copyright"` (or "all_except_camera", which keeps the caption and the keywords), `remove_location: true`, unless the user says
otherwise; the copyright field filled first (the answer names the photos without one: an empty field exports as nothing; `require_copyright: true` refuses instead). Run section 4a question 4 (gamut) on the version first, export after its last write, and give one delivery one folder (`parent`), with plain ASCII names.
- Instagram (shown 1080 px wide): crop 4:5 first (`set_crop` `ratio: "4:5"`), then `long_edge: 1350` (3:4: 1440;
  square and landscape: 1080; story: 1920), `quality: 85`. Never 2700: the app resamples it.
- Friends and web: `long_edge` 2048 to 2560, `quality` 80 to 85.
- A set meant to be seen in order: the ids in that order and `sequence_name` ("Coast" gives Coast-01.jpg…).
- Lab print: `long_edge` = print size in cm ÷ 2.54 × 300, `quality: 100` (or `format: "tiff"`), `sharpen: "matte"`
  or `"glossy"`; a matte copy keeps its darkest tones at 15–20. Never sharpen and then resample.
- Further retouching, and every full-size master: `format: "tiff"` (or `quality: 100`), full size, `sharpen: "none"` (it is sharpened later, at its print size).
- A site or a form with an upload limit: `max_kb` with a `long_edge` (Lightroom chooses the quality; a full-size
  file cannot go under about 1 MB). Read the answer: it names a file that stayed over the limit.
- Retouching in Photoshop: `format: "psd"` (or `"tiff"`), full size, `sharpen: "none"`, `color_space:
  "ProPhotoRGB"` or `"AdobeRGB"`.
- An archive or another raw editor: `format: "dng"` (raw data kept, settings inside) or `"original"` (the raw as
  it is, with its settings in files beside it). Neither is a picture to share: nobody sees the edit without
  Lightroom or Camera Raw.
Virtual copies carry their copy name in the file name. Run `update_ai_masks` first if masks are out of date.

When the user wants the edit stacked with the raw in Lightroom ("put it next to the raw", "stack it"):
`export_photos` with `next_to_original: true` (JPEG, TIFF or PSD; no `folder`). The file goes into the raw's folder
as `<name>-Edit` (a virtual copy: `<name> - <copy name>`), never over a file, and is added to the catalog in the
raw's stack. Only on their word, or for a PSD master going to Photoshop in an Autopilot run: it is the one call that writes into a photo folder, and the bridge never deletes
the file again. Report the new #number and its place in the stack.

When the user wants photos in Lightroom (a new shoot's folder, an exported or retouched file): `add_to_catalog` with
`files` (full paths) or `folder` (`recursive: true` for its subfolders), `dry_run` first. It adds each file where it
is and never moves, copies or renames it. A file is not stacked with its raw when they are in different folders
(Lightroom's rule): put the new photo and its source in a collection instead (`create_collection`,
`add_to_collection`). Do not add files they did not ask for.

When the user asks to remove photos from the catalog ("remove #…", "take the test copies out"): `remove_from_catalog`.
It is a dry run by default: read them the list (each virtual copy; each original with the copies that go with it),
then call again with `dry_run: false`. An original needs `masters: true`, and only when they said so for that
photo: its virtual copies and every edit that lives only in the catalog go with it. The files stay on disk; the
bridge never deletes a file. Never remove a photo to tidy up on your own: variations, test copies and rejects stay
until they say which go.

## 11. Taking a photo to Photoshop
Only for what Lightroom cannot do, a hero included, and on the user's yes outside Autopilot: propose it for a removal Lightroom's tools smear, a
ratio the crop would get by cutting the subject, layered dodge and burn or a glow layer a concept needs. The order is fixed: the whole
edit finished on the raw copy, to section 4a (`Vignette amount` and `Grain amount` 0 on that copy for the export), `export_photos` as a 16-bit PSD (a master beside its raw with `next_to_original: true`, on their word or in Autopilot; else a new folder, `add_to_catalog` and a collection with its source), `ps_open`, the pixel work as "Claude – …" layers
(removals, selections, adjustments, dodge and burn, extension, finishing last), `ps_save`,
and output only on the PSD in Lightroom (vignette, grain, the output crop; never a second grade: a change goes on the raw copy and a new PSD; the server refuses any other Develop write on a PSD or TIFF). Start with `ps_status`; Photoshop opens and saves only
files under Pictures\Claude Exports, the masters the bridge wrote beside a raw, and a document the user names. `references/photoshop.md` has the details, the
timings and what to check on each tool's before / after.

## 12. What the bridge cannot do: ask the user, precisely
Guided Upright; painted Remove strokes and choosing another generative variation; the AI blemish removal of the
Remove tool; Lens Blur; color-range and depth masks, mountains, one person among several; camera-matching
and Adaptive profiles; deleting a file from disk, a collection, a keyword or one of their own snapshots.
Give the panel and the click, wait, then read the result back with the tools.

## 13. Report after each photo or batch
- What the picture is about and what you did for it, in a few lines, by layer; what was removed (and
  its share of the frame, and whether Generative AI filled it); silhouette or lit.
- Section 4a, question by question: passed, fixed, or left with its reason. For Bold and Artistic, the concept
  sentence. For a set, the sequence as a table (frame, beat, why it is there).
- The level you worked at, the look and its strength, and anything beyond the level (and why).
- The figures that moved (`compare_photos`): luminance, range, saturation, a skin or wall region.
- The history step names ("Claude – …") and the snapshot taken before the first change
  ("Claude – before <date time>"), so they can find them; and how to see a before / after on a copy: Develop > Snapshots, right-click its "Claude - 0 …" snapshot, Copy Snapshot Settings to Before, then the `\` key (the bridge cannot set Lightroom's Before).
- How to go back: `undo_last_write` (your own last writes on that photo), Edit > Undo, the History panel, or `restore_snapshot`.
- The copies you made and which ones are only options; what is left for them (section 12); what is open: every known leftover and every question that is theirs, none left out.
