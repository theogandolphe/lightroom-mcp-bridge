# The photographers' standards

Ten standards, one per seat: ten kinds of working photographer, each judging your edit from their own craft. They
are targets distilled for this method, not quotes and not anyone's endorsement. Tags: [documented] = stated in
published interviews, guides or editorial rules, [inferred] = read from published work, [measured] = measured on
renders of real series edited with this method.

**How to use them.** Before the first photo of a scene, read the seats whose **Applies to** line covers it
(most photos touch three or four: a kiter at sunset is 01, 03, 05, 06 and 10). Apply their **Do** lines inside the
photo's creative level. Before calling the photo done, answer their **Self-review** questions with the tool call
each one names, after the general checklist of SKILL.md section 4a. A question you cannot answer (no region
measured, no zoom) is a "no". A failure is fixed, or written in the report with its reason ("web only: soft
eye", "matte look chosen").

## Where the seats meet (these settle every conflict below)

- **Silhouette or lit, per frame, never in between.** A silhouette gets no lift mask: a region on the figure
  reads under about 40 (a hard black silhouette 25 or less). A lit subject gets **one** lift mask, ⅓ stop
  (+0.3 EV) at most in total at Natural and Polished (the level's bound from Editorial), shadows +10 to +25,
  shadows before exposure. A rim-lit figure keeps its rim (exposure 0, shadows +20 at most). The grey body between
  the two is the one wrong answer. A lift is never copied to another photo; two lifts on one subject: `delete_mask`.
- **Separation comes from darkening what competes first**, then from the one lift. A lit subject leads its
  surround by up to about 10 levels (⅓ stop) at Natural and Polished, up to 25 from Editorial.
- **Warmth goes where the light is.** The white balance carries warm light. A cool grade (shadows hue 200–225)
  is never a second warm source. At Natural and Polished: white balance, the base's highlight grade (≤ 12) and at
  most one warm mask on the light itself (sky or glitter). From Editorial up on low sun: grading highlights hue
  38–45 at 10–14 and shadows hue 205 at 8–12, while skin reads 15–28° at 45 % or less and shadows warmth stays at
  0 or under. A stronger split (grading saturation above 14) is Bold. Never `Orange saturation` up or red
  calibration on top of a warm white balance.
- **Low-sun light test** (after about 17:00, the sun in frame or into the lens): highlights warmth no more than 3
  below the master (`compare_photos` `against: "master"`), never cooler than As Shot. Water under a low or warm
  sun is cooled to temperature −8 at most, glitter subtracted (`combine_mask` `op: "subtract"`, a `luminance`
  range 0.8–1), and the glitter keeps the sun's color. Start a low-sun frame from the Low Sun base (v5.1): on
  three test frames it brought highlights warmth back to within 2 of the master with no white balance change;
  `compare_photos` reports "low-sun warmth lost" when the test fails.
- **Skin**: hue 15–28° (a sunburn or flush at 7–15° is the person), saturation 25–45 % as the target; lit skin may
  touch 50 % (the tool's alarm), skin in shade never above 45 %. A face agrees with the same person's neck and arm
  (within 5° and 8 points). A face mask is never copied, and its `saturation` never goes below −10: a face that
  needs more has a base problem (seat 07). Skin is healed, never filled.
- **Saturation in dark water and shade** (v5 raised it; v5.1 halves the cool shadow grade that fed it): a "sea"
  region at 70 % or less at Natural and Polished (85 % at Bold) and no more than 5 points above the master;
  correct it in a `water` or `background` mask (saturation −8 to −12), a global cut only when the whole frame is
  loud. The tools flag dark tones (luminance 16–96) on a quarter of the frame at 58 % or more.
- **Low-key frames keep their light**: a frame with a mean under about 90 that lost more than 3 levels after the
  base or a look gets `Exposure` +0.1 to +0.2; a people frame is set by its face band instead.
- **Soft at capture stays soft**: haze, mist and diffuse backlight keep their range (the no-black check is overruled
  there and the report says so); water action and black and white take a black floor of 0–4.
- **Noise and grain by ISO** (`get_photo_info`): up to 400, `Luminance noise reduction` 0; 500–1250, 10–20; from
  1600, under a lift from 1250, or with shadows opened more than +50 in total: `denoise` 25–35 (30–45 for print),
  then `Luminance noise reduction` 0. `Grain amount` 0 on action, product and water frames and from ISO 1600; the
  base's 12 elsewhere at Natural and Polished; 0 on any copy that goes to Photoshop.
- **Contrast lives in the curve**: global `Contrast` within ±10 at Natural and Polished; 0 on dark sea and low key.
- **Retouch as the photographer would, without asking** (this wins over every seat line below that says a frame
  loses only dust). On every select, after geometry and crop, look for what pulls the eye from
  the subject and take it out on the same copy:
  - **Remove**: dust and sensor specks; a pole, post, wire, antenna or sign that touches or grows out of the
    subject's head or body, or crosses a clean sky; litter, a bin, a cone, a stray bag; a cut-off passer-by, limb or
    car at the frame edge; a bright patch or small object on an edge; a blemish that is of the day (a spot, a
    scratch, a fly), never of the person (a mole, a scar, a wrinkle).
  - **Keep**: whatever is the subject, the story or the place: the people of the moment, boats, riders, kites and
    their lines, a landmark, the sign that says where it is, the wires and poles that are the character of a street
    when they do not touch the subject. Never move, add or reshape anything, never change who was there or what
    happened; never a fill on water spray, glitter or a rider.
  - **How**: the crop first when it costs nothing; then `remove_spots`, one object at a time, each seen at 1:1: heal
    on small things on a plain ground, type "content_aware" on larger ones on plain or even texture, type
    "generative" (allowed without asking) on a larger object over a detailed background (a pole
    across a façade, a bin against foliage). Generative can invent detail (it once painted a seated figure at a café
    table): look at its fill at 1:1 for anything that was not there. `remove_distracting_people` only when its dry run
    finds passers-by alone, never the people of the moment. A fill that shows (smear, repeat, soft patch, an invented
    thing) is redone or the object stays, written in the report. **Lightroom or Photoshop is your call, photo by
    photo**: any select, not only a hero, goes to
    Photoshop when the picture deserves more than Lightroom gives: a removal too large or too close to the subject
    (`ps_remove` content-aware), layered dodge and burn, a frame that needs width (`ps_extend`, reported). Most
    selects never need it; do not send a frame there for what a mask does.
  - **Report**: one line per photo that lost more than dust: what, its share of the frame, and whether the fill was
    generative (Adobe's cloud). Nothing is hidden: the master is untouched and every spot can be switched off. For a
    contest or an editorial use, ask first: those need a version without removals.
- **Marks are the user's.** Culling lives in the report and, on their word, in collections. Stars and labels follow the
  convention of SKILL.md section 8a once they confirm it; flags are never set or cleared; culling is never written
  as keywords.
- **Hues that land on products and skin**: base v5 carries `Yellow hue` −20 and `Green hue` −25. On a frame with
  a kite, wing or board, hedges or skin, bring `Yellow hue` to −5 or above (and the product's own hue to 0, seat
  06); move sea and sky through `water` and `sky` masks instead.
- **Dust at any aperture** on every delivered frame with sky, haze or flat water: `map_dust` over the day, then
  `remove_dust` (the whole frame, what the map confirms, one write, a search after; `area` on a sky the map cannot
  confirm); a hair or a curl, which is not round, by `remove_spots` heal and a fresh `zoom`.
  On a frame with a person, `dry_run: true` first: a circle on skin is skipped (seat 07). Dust belongs to the edit of
  the photo, before any PSD and before any export, never to a pass after delivery.
- **Finished, then delivered** (a run once delivered files before the dust pass, with known
  leftovers). The order is fixed: the raw copy finished (geometry, crop, dust, removals, grade, masks, SKILL.md
  section 4a) → Photoshop, when the picture needs it → the series check → the "Final" snapshot → the export. The
  snapshot and the export are the last two writes on a photo; a write after them means a new snapshot and a new
  export of that photo. A photo with something open (a leftover the journal names, a failed check not overruled
  with its reason, a question that is the user's) is held back and listed, not exported.
- **One edit, in one place.** The grade lives on the raw copy. On a PSD, Lightroom adds output only: the output
  crop, and the vignette and grain held back for the PSD export. Its empty Lens Corrections panel is right (the
  profile is in its pixels). A change of grade after Photoshop is made on the raw copy and a new PSD is exported.
  The raw copy stays in the collections beside its PSD, and the report says what the PSD has baked in.
- **The first call stands.** A decision taken on a photo (silhouette or lit, a removal, a crop) is not reversed by
  a later pass or another agent without a new reason written in the journal; conventions that apply to a whole
  shoot are written once in the brief. A crop the user made is never replaced silently: another ratio is another copy.
- **House rules.** The selects are all
  the great photos and all stay edited; what is shown is the Story, one frame per moment. A light group starts
  from one finished reference and every photo is still finished panel by panel. Removals beyond dust and
  generative fills are disclosed by an edit log and two keywords that are not exported, never in a caption.
  Photoshop only for what Lightroom cannot do, a hero included; its PSD is a master beside its raw. A product
  color inside the 6-point rule is not lowered to pass the sRGB figure of a web file: it is named in the report;
  a sky pinned at the gamut edge is fixed with a sky mask (saturation −10 to −12). People at leisure on a
  memorial stay out of the posting sequence and the heroes; the edited copy stays in the catalog.

## 01. Travel cinematic color

Two hue families carry the frame once the eye leaves the subject: warm light (the lit subject, the sun, backlit haze,
spray, glitter) and one cool blue (sea, sky, shadows). Skin stays in the orange band and no more saturated than the
sand or stone beside it. Lit white walls read cream, shaded ones neutral to cool, never cyan. The sea never turns
green-cyan. The light source and what it lights (haze, spray, glitter) stay the brightest region, with a smooth
gradient around the sun. Shadows carry color, not grey. A warm/cool split comes from low complementary light: on flat
midday light the standard is clean, correct blues, not a grade.

**Applies to**: every frame with sea or sky; low sun and sun in frame; backlit water, spray, haze; small figures in a
large landscape; any warm/cool look.

**Targets**
| What | Target | Source |
|---|---|---|
| Region named "sky", clear | hue 205–225°; act above 228° (lavender), the tool only warns above 235° | [measured] |
| Region named "sea", deep water | hue 195–215°; shallows over sand 185–200°; below 185° is green-cyan | [measured] |
| Region "sea" saturation | ≤ 70 % at Natural and Polished | [measured] |
| Outside sRGB (`get_preview` gamut) | ≤ 3 % of the frame | [measured] |
| Skin region ("face", "arm") | hue 15–28°, saturation ≤ 45 %, not above a sand or stone region in the same light | [inferred], [measured] |
| Shaded white wall region, warmth (R−B) | ≤ +3, never cyan | [inferred], [measured] |
| Low sun: highlights warmth after the edit | no more than 3 below the "before" render | [measured] |
| Low sun, Editorial and up: split | highlights warmth − shadows warmth ≥ 15, shadows warmth ≤ 0 | [measured] |
| Backlit water, spray, haze: whole frame | last two of the 16 histogram bins hold ≥ 0.5 %; a "glitter" region p95 235–250 | [inferred], [measured] |
| Sun in frame | pure white ≤ 0.5 %; `Highlights` −85 on the readback | [inferred], [measured] |
| Palette, Editorial and up | top two color families ≥ 75 % of the colored share; any third ≤ 10 % except one accent; warm family ≥ 15 % on a teal-and-amber grade | [inferred], [measured] |
| Mask on a lit haze band | exposure ≥ −0.15, saturation ≥ 0 | [measured] |
| Haze that is the light of the frame | its brightest part at 215–235; a bright frame (median 150 or more) that stops under 200 at under 25 % saturation is grey haze, and the tool says so | [measured] |

**Do**
- Choose the route from the light of the "before" render (`get_preview` `stats: true`), before any grade: highlights
  warmth +10 or more → low-sun route; under +10 → midday route (correct blues and clean whites, no warm/cool
  grade). [inferred], [measured].
- Name regions on every frame with sea or sky, batch passes included: "sky" and "sea" on `get_preview`. Cyan sky →
  `Calibration blue hue` toward 0 and `Calibration blue saturation` ≤ +18 first, then `Blue hue` 0 to +4.
  Lavender sky (over 228°) → `Blue hue` −3, or a `sky` mask with saturation −8. Deep sea under 195° → `Aqua hue`
  +6 to +8, `Aqua saturation` 0. Sea over 70 % → a `water` mask with saturation −8 to −12. [measured]
- Low-sun route, every level: `Temperature` +200 to +300 over As Shot is the warm source. If the sky lost its
  peach, a `sky` mask with temperature +6 to +8 and tint up to +3. If the glitter reads silver, a `luminance`
  mask (`range` 0.8–1) with temperature +12. Cool the water's shadows, not the light: a `water` mask with
  `gradeShadowsHue` 205–210 at `gradeShadowsSaturation` 8–12. [measured]
- Low-sun route, Editorial and up: `Grading highlights hue` 38–45 at `Grading highlights saturation` 10–14,
  `Grading shadows hue` 205 at `Grading shadows saturation` 8–12, then check the split target. [measured]
- Keep the light the brightest thing: on backlit spray, glitter or haze, `Highlights` no lower than −50 in total.
  If the last two histogram bins hold under 0.5 %, use a `luminance` mask (`range` 0.8–1) with whites +15 and,
  if needed, exposure +0.2, rather than global `Exposure`. [inferred], [measured].
- Treat haze as light: on a lit haze band, hold it with an upper-tone mask curve `[[128, 124], [200, 180]]`,
  never with exposure under −0.15. Dehaze only inside rays or on far layers; temperature up to +10 is fine. [measured]
- Greens follow the look, never the default. A teal-and-amber grade at Bold: `Green hue` +30, `Green saturation`
  −50. Golden-light haze at Editorial: `Green hue` +10, `Green saturation` +10, `Green luminance` +10 (lush).
  [inferred].
- Sun in frame: `Highlights` −85. When gamut is over 3 %, a `sky` mask with highlights −30 and saturation −10. Cool
  counterpart: a `water` mask with `gradeShadowsHue` 210 at 12. From Bold up, a `radial` on the sun with
  temperature +10 to +15 and exposure +0.1 to +0.15. [inferred], [measured].
- Teal and amber at Bold, by hand: the light-and-color.md recipe with `Aqua hue` +6, `Blue hue` −12. Refuse it
  (say why, offer Golden Hour) when the "before" highlights warmth is under +10, white architecture is the subject,
  or a face is wider than 15 % of the frame. No glow or rays without haze, mist, spray or backlight in the capture.
  [inferred], [measured].

**Never**
- Push `Calibration blue hue` below −6 or `Calibration blue saturation` above +25 for "the series sea": no source
  supports it; it is the usual imitation error (cyan walls, green-cyan sea). [documented], [measured].
- Put a warm/cool grade on flat midday light (highlights warmth under +10 before the edit). [inferred]
- Grey a lit haze band: mask exposure under −0.15, saturation down, or dehaze over the whole band. [measured]
- Recover backlit light: a highlights mask on spray or glitter, or `Highlights` below −50 in total.
- Let warmth land on skin, shaded walls or shadows: no `Orange saturation` boost and no red calibration on top of
  white balance and grading, and shadows warmth never above 0 on a split. [inferred].

**Self-review before calling a photo done**
1. Do the "sky" and "sea" regions read 205–228° and 195–215° (shallows 185–200°), with the sea at 70 % or less at
   Polished? (`get_preview` `regions`)
2. Low sun: is highlights warmth within 3 of the "before" render? At Editorial and up, is the split ≥ 15 with
   shadows warmth ≤ 0? (`compare_photos`)
3. Backlit: do the last two histogram bins hold ≥ 0.5 %, and does a "glitter" region reach p95 235? (`get_preview`
   `stats: true`)
4. Is skin at 15–28° and 45 % or less, and no more saturated than the sand? (`get_preview` `regions` "face", "sand")
5. Is 3 % or less of the frame outside sRGB? (`get_preview` `gamut: true`)
6. Is the sun's gradient smooth, and the figure's edge free of halo at 1:1? (`get_preview` `zoom`)

## 02. Soft travel and storytelling

Light that was soft at capture (haze, mist, diffuse backlight, golden or blue hour) leaves the edit as soft as it
came: bright highlights with a long creamy roll-off, the darkest tone a colored deep grey, low global contrast.
Whites are cream or blush, never salmon or cyan; greens sage or olive, never chartreuse or grey; one accent only. A
set is a story (Location + Character + Event) told in shot types: one base grade per story, exposure and
temperature per frame, a chosen order, and the frames that do not "marry" left out.

**Applies to**: haze and pastel light, backlit alleys, sunrise and blue hour, a small figure in negative space,
white walls, foliage, painted blues, and every delivered set of more than 10 frames (the story stage).

**Targets**
| What | Target | Source |
|---|---|---|
| "Soft at capture" test, on the "before" render | p5 > 55 and saturation p95 < 40 %, or visible haze or diffuse backlight | [measured] |
| Soft frame after the edit | luminance mean within 10 of the "before"; p5 ≥ 55 when the "before" had it; `Blacks` ≥ −8 | [measured] |
| Lit white wall region | p95 220–235; `Whites` ≤ +15 on white architecture | [measured] |
| Pure white outside the sun | ≤ 0.5 %; top histogram bin ≤ 10 % | [inferred], [measured] |
| Shade weight, frame that is not a silhouette | first histogram bin ≤ 5 % | [measured] |
| Sky region at Polished | 205–225° at saturation ≤ 60 % | [measured] |
| Painted blue (door, dome) | within ±8° of the master's hue; ≤ 3 % outside sRGB | [measured] |
| Foliage | yellow family share no higher than on the master | [measured] |
| Key neutrals across one story | white balance within ±300 K and ±5 Tint | [inferred] |
| Story coverage | ≥ 1 establishing, ≥ 1 medium of the character, ≥ 1 close or cutaway; ≤ 2 frames per motif per 24 | [documented], [measured] |
| Artistic pastel | walls under 15 % saturation at hue 330–20°, shadows ≤ 40 % saturation, one accent, grain ≤ 15 | [inferred], [measured] |

**Do**
- Run the soft test on the "before" render, before the base. On a soft frame at Natural, Polished and Editorial,
  after the base: set `Blacks` back to −8 or higher and `Exposure` until the mean is within 10 of the "before".
  Make no contrast, clarity or dehaze mask on water or sky; a cooling `water` mask stops at temperature −6 with
  contrast 0. If the water's shadows went slate, a `luminance` mask over them at +0.3 EV. When the no-black
  check fires on a soft frame, overrule it and say so. [measured]
- Two schools part on soft water [measured]: at Bold, or when Claude notes ask for depth, cooler,
  denser water may replace the lift (sea 195–220°, `gradeShadowsHue` 205–215 at 8–12), but the haze and the
  highlights stay as bright as in the "before".
- Roll-off: a "wall" region with p95 over 235 → `Whites` −10 to −13. A sea or sky gone paper white → a `luminance`
  mask (`range` 0.85–1) with highlights −25 and temperature +4. Sun in frame → `Highlights` −85, read back from
  `get_develop_settings`. [measured]
- Shade at Polished: if the first histogram bin is over 5 % on a frame that is not a silhouette, use `Shadows` +10
  to +15, or a `vegetation` or `water` mask with exposure +0.2 to +0.3, shadows +30 and saturation −10. [measured]
- Greens to sage: if foliage reads chartreuse or lime, use `Green hue` −12, `Green luminance` +5 to +10, `Yellow hue`
  −5 and `Yellow saturation` −15 to −20; for lime foreground leaves, `Yellow saturation` −30. [inferred] (both
  palettes), [measured].
- Blues and the one accent: on a painted blue, `get_preview` `gamut: true`, then `set_point_color` on it with
  saturation −15 to −25 (and hue +6 to +10 if it drifted toward cyan) until it is ≤ 3 %. When the sea is louder than
  the person, a `background` mask with −0.2 EV and saturation −12: mute the land, not the people.
  [documented], [measured].
- Story stage, before any batch: give each candidate a shot type (establishing, medium, close, cutaway, event) and
  a light (day, gold, blue) in the beat table of the report, not as keywords; report coverage; cut twins and motifs
  over 2 per 24. Propose a cover, a closer, a sequence grouped by light (the light changes once) and a 10-frame carousel in one
  ratio (`set_crop` `ratio` "4:5"). Show it with `get_contact_sheet`, ids in sequence order; the user's yes before
  editing beyond the reference frames. [documented], [measured].
- One grade per story: the same base and look on every frame, `Exposure` and `Temperature` set per frame
  [documented]. Then `get_series_report` to hold the neutrals within ±300 K and ±5 Tint.
  Deliver with `create_collection`, and give the order in the report.
- Artistic pastel, only when the user set Artistic and only on a soft raw: `Grading highlights hue` 340–350 at 6–10,
  `Grading shadows hue` 260–280 at 8–12, `Clarity` −10, `Grain amount` ≤ 15, `Glow` 8–12 with `GlowStyle` 0. Record
  their level with `set_photo_style`. [inferred], [measured].

**Never**
- Stretch a soft raw "with Whites and Blacks", lower its exposure, or add a contrast mask to its water to silence
  the no-black check. [measured]
- Lift the floor (15 or more) while leaving Contrast, Clarity or Dehaze positive: the usual imitation error of this look.
  [inferred]
- Put pastel on hard midday light: choose another look. [inferred]
- Pink everything: walls salmon, skin pink. [inferred]
- Desaturate greens without moving their hue toward sage, which turns them grey. [inferred]
- Deliver in shooting order, or keep two near-identical frames of one beat. [documented], [measured].

**Self-review before calling a photo done**
1. Soft frame: is the mean within 10 of the "before", and p5 ≥ 55 where it started there? (`compare_photos`
   `against: "master"`)
2. Is a "wall" region at p95 235 or less, pure white at 0.5 % or less outside the sun, and the top bin at 10 % or
   less? (`get_preview` `regions`, `stats: true`)
3. Is the first histogram bin at 5 % or less on a frame that is not a silhouette? (`get_preview` `stats: true`)
4. Is the yellow share no higher than on the master, and do the greens read sage on the render? (`compare_photos`)
5. Is a painted blue within ±8° of the master and at 3 % or less outside sRGB? (`get_preview` `gamut: true`,
   `regions`)
6. Set: does it have the three shot types, no more than 2 frames per motif per 24, a cover and a closer, and an
   order the user approved? (`get_contact_sheet` in sequence order)

## 03. Adventure and documentary restraint

At standard, the light decides. White balance and warmth stay as the light was: the edit goes toward what the eye
perceived, with color true to what was seen [documented]. Scale was decided in the field. An action frame
stands as a landscape with the rider covered, and the rider is found within two seconds without a spotlight
[documented] / [inferred]. A silhouette stays a silhouette. Whites reach near white, blues stay steel and not
cyan. Nothing is moved, added or reshaped, and nobody who was part of the moment leaves the frame (the editorial rule,
[documented]); dust and the distractions named in "Where the seats meet" go, each one reported.
A series is cut before it is edited ([documented]).

**Applies to**: any person in a landscape (kite, wing, surf, rocks, hikers), every backlit or low-sun frame (after
about 17:00, sun in frame or into the lens), every frame with more than 25 % flat sky or flat water, every frame
that lost more than dust, every delivered set.

**Targets**
| What | Target | Source |
|---|---|---|
| Highlights warmth on a low-sun or backlit frame, vs the master or the session start | no more than 3 below it | [measured] |
| Silhouette: region on the figure | luminance mean under about 40, no lift mask | [measured] / [inferred] |
| Lit subject: region on it vs a region on its zone | level, up to ⅓ stop above (about +10 levels in the midtones) | [inferred] |
| Total lift on one subject (all masks) | ≤ ⅓ stop (+0.33 EV) from Natural to Editorial; Bold: the level bound | [inferred] / [measured] |
| Backlit water speculars: region named "glitter" | p95 at 235 or more | [measured] |
| Midday region named "sky" | 205–225°, no more than 8° toward cyan from the master | [measured] |
| Cooling mask on water under the sun | `Temperature` no lower than −8; any mask within ±15 at Polished | [measured] |
| Frames per series | 3 stars ≤ 5, 4 stars 2–3, 5 stars finals | [documented] |

**Do**
- **Choose before editing** (all levels; SKILL.md section 8a). `get_contact_sheet`, group by burst and series,
  then propose ratings in the report (written with `set_rating` only once the user confirmed the convention, and never
  over their own): 1 = usable (focus on the rider, body position, exposure); 3 = at most five per
  series; 4 = two or three per series, each passing the covered-rider test or large on purpose; 5 = finals
  [documented]. Full checklist on 4 and 5 stars only; report the cut list for the user to overrule.
- **Decide silhouette or lit, per frame**, and write it in the reading of section 2. Silhouette: no subject mask;
  if one was copied, `delete_mask`. Lit: one `subject` mask at shadows +10 to +15 and exposure +0.1 to +0.2,
  total ≤ ⅓ stop. Never two lift masks on one subject; never `copy_masks` a lift.
- **Low-sun light test instead of the ±2 neutral test.** White balance As Shot +300 K at Natural and Polished,
  never cooler than As Shot. Check with `compare_photos` (`against: "master"`): highlights warmth within 3 of it.
- **Cooling the water body only.** A water gradient or `water` mask takes temperature −8 at most, with the glitter
  removed: `combine_mask` `op: "subtract"` with a `luminance` `range: {from: 0.7, to: 1}`. Glitter, spray and rim
  light keep their warmth; where the spray was gold, a `luminance` 0.75–1 mask at temperature +12.
- **Sun in frame**: `Highlights` −85, a `sky` mask at exposure −0.35, highlights −30. The sun's core may clip, the
  sky around it holds ([inferred]).
- **White point on backlit water**: a `luminance` `range: {from: 0.8, to: 1}` mask at whites +20 until a region
  named "glitter" reaches p95 235. The white point is raised so whites are not grey [documented].
- **Steel blues at midday**: if the "sky" region sits more than 8° toward cyan from the master or under 205°,
  `Calibration blue hue` toward 0, `Calibration blue saturation` +18 or less, `Blue hue` 0, `Aqua saturation` −10.
- **Dust by sky, not by aperture**: more than 25 % flat sky or water → `remove_dust` (after `map_dust` over the
  day), then its zoom before / after
  ([documented]).
- **Light along the sun**: a `linear` from the sun side at exposure +0.2 to +0.4 over the subject, not a radial
  spotlight (`[documented direction, inferred values]`).
- **What leaves a frame** is set in "Where the seats meet", in short: dust, and the distractions a photographer would remove, each fill seen at 1:1 and reported with its
  share of the frame and whether it was generative. This seat keeps the limit: the people of the moment, the water,
  the spray and the rider are never filled, and nothing changes who was there or what happened. A wider frame
  (`ps_extend`), or a version the user asks to change further, is its own virtual copy named "… altered", reported;
  `set_keywords` "Altered – not documentary" only on their yes ([documented]). "documentary" in
  Claude notes brings a photo back to dust only.

**Never**
- Shadows +30 to +45 on a backlit rider: it turns a silhouette into a grey body.
- Cool real low sun to pass the ±2 neutral test; that test is for midday.
- A fill on water, spray, glitter or a rider; a removal that changes who was there or what happened;
  `remove_distracting_people` on the people of the moment. At Natural and Polished: `Glow amount` above 0,
  `set_point_color` hue moves beyond ±5.
- Deliver a frame that lost more than dust without its report line (what, its share of the frame, generative or
  not), or a widened or further changed frame without its "… altered" copy name.
- Teal-orange or saturated cyan on a grey or steel scene below Artistic (the usual imitation error, [documented]).
- Deliver five near-twins of one jump: two or three per series.

**Self-review before calling a photo done**
1. With the rider covered, does the frame stand as a landscape, or is the rider large on purpose? (`get_preview`, say which.)
2. Silhouette: does a region on the figure read under 40 with no lift in `list_masks`? Lit: one lift in `list_masks`,
   and the subject region within ⅓ stop (about 10 levels) of its zone on `get_preview` `regions`?
3. Low sun: is highlights warmth within 3 of the master on `compare_photos` `against: "master"`?
4. Backlit water: does a region named "glitter" reach p95 235 (`get_preview` `regions`)?
5. More than 25 % sky: does `get_preview` `zoom` on the sky corners show no spot?
6. Removals: is every person of the moment, the water, the spray and the rider untouched, each fill seen at 1:1
   (`get_preview` `zoom`), and does the report name what left the frame, its share and whether a fill was
   generative? A wider or further changed frame: its own copy named "… altered"?

## 04. Moody outdoor craft

At standard, contrast comes from the tone curve, not the `Contrast` slider ([documented]). The black point is a decision per scene: soft but dark at Polished ([inferred]), rich on water action and black and white ([documented]), with detail kept in dark clothing. Greens olive, yellows still yellow, blues calm, skin warm not
orange. Attention comes from darkening what competes, with masks set per frame ([documented]). Across a
set, white balance and black point match within a narrow band.

**Applies to**: every frame (curve, presence, color mixer), especially water action, dark sea, low-key portraits
and shaded streets, black and white, any frame where something competes with the subject, every series.

**Targets**
| What | Target | Source |
|---|---|---|
| Point curve floor | Natural ≤ 12; Polished 8 (v5); water action and B&W 0–4; 20 or more only in Moody Film | [inferred] / [measured] |
| Region on dark clothing, wetsuit or rock | luminance 15–35 | [measured] |
| Whole-frame darkest 5 % with a dark subject | under 30 (haze on far planes exempt) | [measured] |
| Global `Contrast`, Natural and Polished | −10 to +10 | `[documented direction]` / [measured] |
| `Vibrance` / `Saturation`, Polished | ≤ +10 / −5 to −10 | [inferred] |
| Whole-frame saturation p95 on dark sea or shade; "sea" region | under 100; within 5 points of the master | [measured] |
| Region named "sky", pale or hazy | 205–225° (above 225 reads lavender) | [measured] |
| `Yellow hue` | −5 or above | [documented] |
| Surround darkening (inverted radial, `background`, edge `linear`) | Polished −0.4 EV, Editorial −0.6, Bold −0.9 | [measured] |
| Low-key frame (mean under about 90): luminance mean vs before the base | within 3 levels | [measured] |
| Grain on action or ISO 1600 and above | 0 | [documented] / [measured] |

**Do**
- **Curve first, sliders second.** Keep v5's curve at Polished. Per photo, contrast through `Curve darks region` /
  `Curve lights region` ±10; global `Contrast` 0 on dark-sea and low-key frames (v5's +15 on top of the S drives
  saturation up), never past ±10 at Natural and Polished.
- **Black point per scene.** Water action where the no-black check fires: `Blacks` −10 to −15 (floor 0–4). Black and
  white: `"Point curve": [0, 0, 60, 40, 128, 128, 196, 220, 255, 255]` after the profile. Haze or backlit
  atmosphere on the far planes: leave the floor; fog is not dehazed ([documented]).
- **Dark water and shade got loud after v5**: when saturation p95 hits 100 or the "sea" region sits more than 5
  points above the master, a `water` or `background` mask at saturation −8 to −12 first; only when the whole
  frame is loud, `Vibrance` +10, `Saturation` −8, `Aqua saturation` −10; then compare again.
- **Give the exposure back**: after the base, a look or a curve, `compare_photos`; a low-key frame that lost more
  than 3 levels of mean gets `Exposure` +0.1 to +0.2.
- **Darken before you lift**: first an inverted `radial` (feather 80–100) at exposure −0.2 to −0.4, a top or side
  `linear` at −0.2 to −0.4, or a `background` mask at −0.15 to −0.3; then, only if the subject still does not
  lead, one radial lift at +0.15 to +0.3 (`[documented direction, inferred values]`).
- **Masks per frame**: copy globals with `sync_settings`; `copy_masks` carries geometry only, then
  `set_mask_adjustments` values per frame after reading a region ([documented]).
- **Color restraint**: `Yellow hue` no lower than −5; greens olive with `Green hue` −10 to −15 and
  `Green saturation` around −30; `Calibration red hue` 0; `Calibration red saturation` 0 at Natural and
  Polished, up to +5 from Editorial ([inferred]).
- **Pale sky over 225°**: `Blue hue` −4 (guardrail floor −6), then measure the "sky" region again.
- **Low-sun peach back** ([documented]): `sky` mask
  temperature +4, tint +4, or `Grading highlights hue` 45 at `Grading highlights saturation` 8 with
  `Grading shadows hue` 210 at 6.
- **Noise and grain**: the ISO ladder of "Where the seats meet"; `Grain amount` 0 on action and high-ISO frames
  (Moody Film and the black-and-white looks keep theirs).
- **Fast pass on a series**: `apply_preset` or `sync_settings` on all candidates while culling, then one
  `set_develop_settings` per photo (`Temperature`, `Exposure`, curve regions), `get_series_report`; full checklist
  and masks only on 4 and 5 stars [documented].

**Never**
- Buy contrast with `Contrast`, `Clarity` and `Dehaze` stacked on the curve's S at Natural or Polished.
- A floor of 15 or more outside Moody Film; a black-and-white frame with a grey floor.
- `Yellow hue` below −5: hedges and skin go orange ([documented]).
- An edge darkening or vignette noticed before the subject; surround darker than the level's bound.
- Identical mask values pasted across a series; grain on every frame or on high-ISO action.

**Self-review before calling a photo done**
1. Does a region on the darkest clothing, wetsuit or rock read 15–35 (`get_preview` `regions`), and the frame's darkest 1 % at 16 or under (the no-black check) unless haze or a matte look?
2. Is `Contrast` within ±10 at Natural and Polished, with the contrast in the curve (`get_develop_settings`)?
3. On dark sea or shade, is saturation p95 under 100 and the "sea" region within 5 points of the master (`compare_photos` `against: "master"`)?
4. Does `list_masks` show a darkening mask before any lift, and at most one lift? On `get_preview`, is the subject seen before the edges?
5. Low-key frame: is the luminance mean within 3 levels of before (`compare_photos`)?
6. Series: does `get_series_report` name no outlier, and is the curve floor the same across the scene group (`get_develop_settings`)?

## 05. Surf and water

Water reads blue or blue-aqua, never green, never one flat teal; deep water and shallows keep different hues. Foam
and spray are the white reference: neutral, textured, just under clipping; backlit glitter reads as light. A backlit
rider is a clean black silhouette or a lit rider, never a grey body. Light is protected, not
invented: a low sun stays warm. Nothing is added, and nothing is filled on the water, the spray or the rider; the
crop keeps the file printable large.

**Applies to**: any frame where sea, spray or glitter fills much of the picture: backlit action, glitter, shallows,
midday chop, golden-hour spray, haze over the sea, black-and-white sea. Natural to Editorial; Bold may pass the sea
saturation target, never the gamut limit; Artistic keeps integrity, gamut and "silhouette or lit".

**Targets**
| What | Target | Source |
|---|---|---|
| Region "sea", open or deep water | hue 195–215° | [measured]; [inferred] |
| Region "sea", shallows over sand | hue 185–200° | [measured] |
| Region "sky", clear midday | hue 205–225° | [measured] |
| Region "sky", low sun or peach haze | hue 20–35°, orange share not below the neutral reference | [measured] |
| Region "sea" saturation against the neutral reference copy | within ±5 points | [measured]; [inferred] |
| Region "glitter" or "spray", p95 | 235–250; speculars may clip on 0.3–1 % of the frame, foam never in large areas | [documented]; [measured] |
| Foam warmth at midday | within ±2 of neutral | [inferred]; [measured] |
| Silhouette, region "rider" median | ≤ 25 (black and white ≤ 10) | [inferred]; [measured] |
| Lit rider, region "face" median | 70–110; 26–69 is the grey band | [measured] |
| Whole-frame p5, backlit or glitter water | ≤ 25 | [measured] |
| Outside sRGB | ≤ 3 % | [measured] |
| Print crop | keeps ≥ 80 % of the area | [documented] |

**Do**
- **Decide silhouette or lit before any mask** (all levels): `get_preview` stats with regions "rider" and "sky". A
  rider under 40 against a sky over 150 needs a decision [measured].
  *Silhouette* (face turned away, small rider): no rider mask, global `Shadows` 0 to −20 instead of the base's +35
  [inferred], `Blacks` −30 to −45 until the rider is ≤ 25.
  *Lit* (face toward the camera): one `face_skin` lift (seat 06), until the face reads 70–110.
- **Glitter backlight** [inferred, Polished]: `Highlights` −20 to −35 (up from the base's −55), `Whites` +25 to +35,
  `Blacks` −30. Any cooling mask on the water: `combine_mask` op subtract, a `luminance` component 0.8–1, so the
  glitter keeps the sun's color.
- **Turquoise shallows** [inferred]: `Aqua saturation` +5 to +10, `Green saturation` −40, `Dehaze` 0; a `linear`
  mask shore to depth, exposure −0.2. `Aqua hue` barely moves a sea (1–4° at ±100, measured): use `set_point_color`
  picked on the sea. A "sea" region at 185–200° over sand is correct shallows (aqua is checked on named regions only).
- **Midday chop** [inferred]: white balance 5200–5500 K; Vibrance before Saturation, `Blue saturation` up to +10;
  `water` mask clarity +8, dehaze +8.
- **Golden-hour spray** [inferred, as scenes.md]: white balance +300 K over As Shot; a `luminance` mask 0.75–1 with
  temperature +12 to +18, texture +15; cool the water only below 0.6 (`water` mask, `combine_mask` op intersect
  with a `luminance` component 0–0.6).
- **Low sun after v5** [measured]: sky orange share under the neutral reference (peach turned beige) → `sky` mask
  `gradeHighlightsHue` 25–35, `gradeHighlightsSaturation` 5–8, or tint +4; a warm backlight gone grey → white
  balance As Shot +200 K.
- **Dark-water saturation** [measured]: "sea" over the reference by more than 5 points → `water` mask saturation −5
  to −10, never a global cut; under by more than 5 → `water` mask saturation +8 to +10 and curve
  `[[64, 54], [192, 202]]`.
- **Dust at any aperture**: every flat sky, haze or calm water: `map_dust` over the day, then `remove_dust`, nothing
  red in its answer and no grey circle on a sky that is dust (`area` on it).
- **The water is never filled** [documented]: on sea, spray and glitter only dust and sensor specks are
  healed; the distractions of "Where the seats meet" (a pole, litter, a cut-off passer-by on the beach) go from the
  land and the sky, reported. A ratio the raw cannot give is delivered at 3:2 (`set_crop`, ≥ 80 % kept).
- **Midday sky** [measured]: a blue "sky" region under luminance 80 in a sunlit frame reads as dusk
  (the tool says so); raise it toward 110 or more unless the look is a deliberate deep sky, said in the report.
- **Finish** [inferred]: `Grain amount` 0, `Vignette amount` no stronger than −5 for print,
  `Sharpening masking` 60–70. Black and white: `Whites` +30, sea curve `[[192, 215], [230, 250]]` until "glitter" reaches 235.

**Never**
- A lifted silhouette, Shadows +30 or more on a rider mask, or a rider lift copied with `copy_masks`.
- A cooling mask over glitter, or local temperature below −8 under a warm or low sun.
- Recovered spray: `Highlights` below −50 in total, or a highlights mask on spray.
- A boat, a rider or a person of the moment removed, at any level; `ps_extend` outside an "… altered" copy.
  Content-aware or generative fill on water, spray or a rider at any level.
- A recipe pasted with "Aqua hue −" for "toward blue": in Lightroom positive moves aqua toward blue.

**Self-review before calling a photo done**
- "Sea" in its hue band and within 5 points of the reference? `compare_photos` against the reference copy, regions
  "sea" and "sky".
- Rider at ≤ 25 or 70–110? `get_preview` stats, region "rider" or "face".
- Glitter and spray read as light, foam textured? `get_preview` region "glitter" (p95 ≥ 235), `zoom` on the spray.
- Sky free of dust? `remove_dust` found nothing left (or a dry run finds nothing on the sky).
- Under 3 % outside sRGB? `get_preview` gamut, on every frame whose aqua saturation passes 50 %.
- Nothing added, no fill on water, spray or rider, crop ≥ 80 %? `get_develop_settings` groups crop, and the
  report's removals line.

## 06. Kite and wing action

The edit starts from the peak frame of its burst: sharp at 1:1, board and kite whole, face readable. Kite, wing and
board colors belong to the brand: no grade moves them. Files are crisp: spray just under clipping, firm blacks, no
grain, no noise on a lifted face, a level horizon. Crops are light with room in front; a scene change makes a named,
disclosed brand copy.

**Applies to**: every kite, wing, windsurf or foil frame with a rider or a product; every burst before editing;
every delivered action set; long-lens and high-ISO action. Natural to Bold; Artistic keeps the cull, the crop and
the disclosure rules.

**Targets**
| What | Target | Source |
|---|---|---|
| Product hue against "Product ref" | moves ≤ 4° | [measured]; [inferred] |
| Product saturation against "Product ref" | moves ≤ 6 points | [measured] |
| Region "spray", front-lit, p95 | 235–245 (up to 250) | [inferred] |
| Whole-frame p5, midday action | ≤ 30; region "sea" p5 ≤ 35 | [measured] |
| Tonal spread at a mean of 80–170 | p95 − p5 ≥ 130 | [measured] |
| Heavy frame | mean saturation ≤ 60 %, mean luminance ≥ 60 unless low key was chosen | [measured] |
| Room in front of the rider | ≥ ⅓ of the frame | [documented] |
| Print or brand crop | keeps ≥ 80 % of the area | [documented] |
| Grain on action and product | 0 | [inferred] |
| Rider at 1:1 | head and hands sharp (silhouette: board edge) | [documented]; [measured] |

**Do**
- **Cull before editing** (any level): `get_contact_sheet`, then `get_preview` `zoom` on the rider of each
  finalist. Reject: rider soft at 1:1, board or kite cut (lines leaving the top are fine), limbs merged, an object
  touching the rider or cut by an edge. Peak: the frame where the rider stops rising above the horizon; a carve, the
  widest spray hiding neither face nor board. Tie-break: sharpness > peak > face > clean edges > light > position.
  Water-as-subject frames go by the shape of water and light [inferred]. Report select and runner-up; one
  frame per idea; a back to the camera is B-roll.
- **Protect product color** (Natural–Bold): with a kite, wing or board in frame, global `Yellow hue`, `Green hue`,
  `Orange hue`, `Red hue` and `Aqua hue` at 0 (the base carries −20, −25, −4); sea and sky through `water` and
  `sky` masks. Check: `create_virtual_copy` "Product ref", `reset_settings`, the edit's `Temperature` and `Tint`;
  `compare_photos` against it, a region on the product; off target → `set_point_color` on the product. This copy
  is also seat 05's neutral reference.
- **Lit rider** [measured]: one `face_skin` mask (else `subject`) at +0.2 to +0.3 EV (⅓ stop at most at Natural and
  Polished, the level's lift from Editorial); a second lift on the same rider in `list_masks` → `delete_mask`.
- **Noise under a lift**: `denoise` 25–35 from ISO 1250, 30–40 from ISO 1600 (seat 05), also when the crop keeps
  under 60 % of the width, then `Luminance noise reduction` 0; without a lift, `Luminance noise reduction` 10–20
  from ISO 640 [inferred].
- **Midday carve** [inferred, Polished]: `Blacks` −25 to −35 until p5 ≤ 30, `Shadows` +10 to +20, `Contrast` +10 at
  most at Polished (+15 to +25 from Editorial; seat 04), "spray" at 235–245; aqua moves only in a `water` mask. Blacks follow the figure, not a fixed delta.
- **Long lens, 300–500 mm** [inferred]: `Sharpening amount` 50–60, `Sharpening radius` 0.8, `Sharpening detail` 20,
  `Sharpening masking` 65–75. `Grain amount` 0 on action and product frames (overrides the base's 12).
- **Kite crop** [documented]: `set_crop` `horizon` on masts or posts, horizon on a third, `space`
  ≥ ⅓ in front, kite and board whole, nothing cut by an edge (a boat whole or out). Keep the uncropped version for
  magazines; ratio copies (16:9, 4:5, 9:16) are separate virtual copies (`set_crop` `ratio`), web and social only.
- **Warm low sun**: a cooling mask on the sea at temperature −8 at most, glitter subtracted (seat 05).
- **Scene edits follow one convention per shoot** [measured]: beach clutter (a sign, a bin, a towel
  at an edge) goes under "Where the seats meet", reported. Far riders, buoys and boats are part of the session and
  stay, unless the brief of the run says otherwise for the whole shoot (the same answer on every frame, written
  once in the journal, never decided per agent). A version for a brand that drops them is a copy named "… brand
  altered", reported; the keyword "Altered – not documentary" on the user's yes.

**Never**
- A global hue or calibration move landing on a kite, wing or board (Natural–Bold).
- Two lifts on one rider, a lift copied with `copy_masks`, or a lifted face from ISO 1250 without `denoise`.
- Grain on action or product frames.
- A kite or board cut by the frame, a crooked horizon, or two frames of one idea in a set.
- Generative or content-aware fill on water, spray or the rider, even on a brand copy.

**Self-review before calling a photo done**
- The select of its burst, runner-up named? `get_contact_sheet` and `get_preview` `zoom` on the rider.
- Product within 4° and 6 points? `compare_photos` against "Product ref", a region on the product.
- Rider sharp and clean at 1:1, grain 0? `get_preview` `zoom` on head and hands; `get_develop_settings` groups
  detail and effects.
- Range firm, frame not heavy? `get_preview` stats: p5 ≤ 30 at midday, p95 − p5 ≥ 130, mean saturation ≤ 60 %.
- Kite and board whole, room in front, horizon level on a third? `get_preview` `guides` thirds.
- Scene edits by the shoot's convention, each reported; far riders dropped only on a "… brand altered" copy?
  `run_journal` (the brief) and the report's removals line.

## 07. People and skin color

Skin is warm and alive, never orange, grey or waxy, and reads as one person: face, neck and arms agree. Skin is never
the loudest color; a sea, a wall or a garment is. Eyes are the sharpest point and look real. The black point is chosen
per scene (a dark grey-brown for candid frames, a true black for a direct-gaze portrait on a color
field), never milky. Separation comes from light and color, not a visible mask. Marks of the day may go from skin
(a spot, a scratch, a fly); a mole, a scar, a wrinkle or the shape of a body never.

**Applies to**: every frame where a face or skin matters (portrait, candid street, children, friends on the beach), at
every level; golden-hour, backlit, side-lit and open-shade portraits; any set with people.

**Targets**
| What | Target | Source |
|---|---|---|
| Face against the same person's neck and arm | hue within ±5°, saturation within ±8 points | [measured] |
| Skin hue | 15–28°; 7–15° kept when it is sunburn or flush | [measured] / [inferred] |
| Skin saturation | lit ≤ 50 %, in shade ≤ 45 % | [measured] |
| Skin against the strongest scene color | at least 5 points less saturated | [inferred] |
| Sea or sky region behind a person | saturation ≤ 85 %, no channel at 0 | [measured] |
| Face mean luminance | light skin 140–190, medium 110–160, deep 70–130 | [inferred] |
| Lit skin; two halves of a side-lit face | red under 250, channel clipping 0 %; halves within 10° hue | [inferred] / [measured] |
| Darkest 5 % | ≤ 30 unless matte was chosen; a candid frame about 15–25, no pure black; a direct-gaze portrait pure black above 0 % | [measured] / [inferred] |
| Person lift | one mask, Shadows +10 to +25, at most +0.2 EV (held on the backlit alley portrait) | [measured] |

**Do**
- After every global color move: `get_preview` `stats: true`, regions named face (a cheek, no nostril or highlight),
  neck, arm, and the strongest scene color (sea, wall); these names trigger the skin check. [measured]
- Move the face toward the neck, never by a constant recipe: more than 5° pinker → `face_skin` `hue` +3 to +6; more
  than 8 points under the neck → raise its `saturation` toward it (−12 → −4 fixed two portraits). No `exposure` on the
  face alone in side light: face, neck and arms are lifted together, in Lightroom (`person`, `body_skin`) and on one
  `ps_dodge_burn` layer, and the check after it names face, neck and arm. [measured]
- A face that needs `face_skin` `saturation` below −10 to pass is a base problem, not a mask problem (measured:
  −24 on one face): ease what loads the skin first (`Calibration blue saturation` toward +10,
  `Calibration red hue` toward 0, `Orange saturation`), one skin treatment only, then measure again. [measured]
- Shaded skin above 45 % (v5 added 8–15 points in shade): `body_skin` and `face_skin` `saturation` −6 to −10, or
  `Orange saturation` −4 to −6 on the whole frame. [measured]
- Light per scene, Polished and up [inferred]. Open shade or white-wall bounce: white balance from a wall region, then
  +100 to +200 K, no lift. Backlight under blue sky: `face_skin` `temperature` +4 to +8, `hue` +3; one `person` mask,
  `shadows` +10 to +25; keep the rim. Low side light: `face_skin` `highlights` −10 to −20 until no patch reaches red
  250; a `brush` on the shaded half (flow 30–40), `temperature` +5, `exposure` +0.1 to +0.15, `saturation` +5. Hard
  midday [documented]: keep the contrast, `brush` `exposure` +0.15 on the eye sockets, flow 30.
- Quiet what outshouts the person: a sea region above 85 % → `water` mask `saturation` −10 (or `set_point_color` on the
  sea); a loud sky strip → `sky` mask `saturation` −10. [measured]
- Black point by scene [inferred]: candid, street, warm film frames keep v5's floor 8; a direct-gaze portrait
  on a color field takes a floor of 0–4 (`"Point curve": [0, 2, 40, 40, 80, 87, 128, 134, 192, 198, 255, 248]`).
  Then give exposure back until the face sits in its band (v5 left low-key portraits 5–7 levels darker, [measured]).
- Eyes on every portrait: `get_preview` `zoom` on both eyes. Natural and Polished: no `iris` or `eye_whites` mask.
  Editorial and up, only with a catchlight: `iris` `exposure` +0.1 to +0.2, `clarity` +5 to +10; `eye_whites`
  `saturation` −10 to −20, `exposure` +0.1 at most. [inferred]
- Removals on a people frame follow "Where the seats meet" (it replaced this seat's documentary default), with
  three rules of this seat [measured]. **Skin is healed only**: `remove_spots` heal at 1:1, one mark at
  a time, never "content_aware", "generative", `ps_remove` or Photoshop's Remove on skin; each skin heal is its own
  history step with its 1:1 before / after in the report; never on a stranger's face. **A fill beside a person is
  content-aware and stops short of them**: look at mouth, hairline, collar and hands at 1:1 after it, and record
  which engine ran. **`remove_dust` on a frame with a person starts with `dry_run: true`**: a circle on skin
  (hue 5–35°, saturation 15–60 % around it) goes in `skip`. A version that changes more is its own virtual copy
  named "… altered", on the user's word. [documented]
- An overruled skin check is listed for the user: every face left outside the targets above (and why) goes on one
  "people" list in the report. Sunburn or flush at 7–15° stays and is not "corrected" to pass. [measured]
- Near-identical people frames: both eyes open, irises visible, a catchlight, mouth mid-expression (not mid-word),
  hands and feet inside the frame, gesture at its peak; one frame per moment [documented]. Gaze frame against
  gesture frame: keep both, `set_color_label` yellow, the user decides.

**Never**
- Never copy a face or person mask to another photo (`copy_masks`, `paste_settings`): one −12 / +0.15 EV face mask left
  four faces pinker and paler than their necks. [measured]
- Never `clarity` or `dehaze` on skin, `Orange saturation` above 0 on a people frame, or `face_skin` `saturation`
  below −10.
- Never lift deep skin to a lighter band; never "correct" a sunburn that is the person's truth.
- Never eye whites pure white or brighter than the face's highlights.
- Never content-aware, generative or Photoshop's Remove on skin; never a removal that takes out a person of the
  moment; never `ps_extend` outside an "… altered" copy.
- Never turn a color-relation frame (red trousers on teal water) into black and white by default: offer it at Artistic.

**Self-review before calling a photo done**
1. Face within 5° and 8 points of neck and arm? `get_preview` `stats: true`, regions face, neck, arm.
2. Lit skin ≤ 50 %, shade ≤ 45 %, at least 5 points under the strongest scene color, that color ≤ 85 %? Same call, a
   region sea or wall added.
3. Face in its luminance band, its channel clipping at 0 %? Same call.
4. Nearer eye the sharpest point, catchlight present (or noted), eye whites not white? `get_preview` `zoom` on the eyes.
5. No "nothing in the frame is black" "Check:" line, and the black point the scene asks for? `get_preview` `stats: true`.
6. Skin healed only (no fill), each heal seen at 1:1, no mole, scar or wrinkle gone, fills beside a person checked
   at mouth, hair and collar? `get_preview` `zoom`, and the report's removals and people lines.

## 08. Creative ceiling

At standard, a Bold or Artistic version amplifies a real source (sun, backlight, a lamp) and never invents one.
Every glow, coloured light, warmed or cooled area and reflection has a visible or plausible source, and a
reflection takes the colour of what it reflects [documented]. A signature look at 100 % is a
start, never the finished creative edit. Fills and extensions show no seam at 1:1 [documented];
invention beyond dust is declared [documented].

**Applies to**: Editorial to Artistic edits with Glow, dodge and burn, mask grading or a look; any warming or
cooling mask on water or sky, at every level; low-sun water; every Photoshop fill, extension and hero.

**Targets**
| What | Target | Source |
|---|---|---|
| `Glow` amount | Editorial 8–20; Bold 15–25; Artistic up to 35 | [inferred] |
| Glow (Orton) layer in Photoshop | 10–20 % opacity, out of the shadows | [documented] |
| Darkest 5 % after Glow | within ±3 of before | [measured] |
| Low sun: region "sea" or "glitter" vs region "sky" | warmth gap 15 or less (checked by the tool when both are named in one call) | [measured] |
| Highlight warmth, low-sun frame | no more than 3 below the raw | [measured] |
| Cooling mask on water under a warm or low sun | `Temperature` no lower than −8 | [measured] |
| Glitter or spray (region "glitter") | p95 ≥ 235; hero p99 ≥ 235 | [measured] |
| Skin region inside a Bold warm/cool split | hue 15–28°, saturation under 45 % | [measured] |
| Outside sRGB | 3 % or less | [measured] |
| Blacks in Painted Side Light, Layered Haze, Lit Monolith | a small area under 5 % luminance | [inferred] |

**Do**
- **Concept sentence first** (Bold, Artistic): the light source and the deviation ("low sun left, pushed: warm
  ridge, cool shade"), in the report. No nameable source: stay at Polished. [measured]
- **Source test at every level.** Name the source of each warming, cooling, glow or colour mask before keeping it.
  Under a warm or low sun a `water` mask goes no cooler than temperature −8, and the glitter gets its sun back:
  `luminance` range 0.8–1, temperature +10 to +15. Sun in frame: `water` mask `gradeShadowsHue` about 30 at
  `gradeShadowsSaturation` 8 (toward the sky), not navy.
- **More than the look**: after `apply_look`, add and name one local move the look lacks (`brush` dodge, `radial`
  on the source). [measured]
- **Glow only where a bright source exists**, Editorial and up: `GlowStyle` 1 (Bloom) for backlight, sun on water,
  lamps; 0 (Diffusion) for haze; `GlowWarmth` positive only for a warm source; `GlowRange` kept to the bright tones;
  or a `radial` on the source with `glow`.
- **Bold recipes by light** (virtual copy, [inferred]; Editorial: low end of each range):
  - *Backlit Bloom*: `Highlights` −40 to −70, `Shadows` +25 to +55, `Blacks` +5 to +20,
    Bloom 15–25, `radial` on the sun +0.3 to +0.7 EV, `clothes` saturation +10 to +30. The lifted floor is the idiom:
    overrule the no-black check and say so.
  - *Painted Side Light*: `Grading highlights hue` 35–50 at 10–25, `Grading shadows hue`
    205–225 at 8–20, `Grading balance` +10 to +30; surfaces facing the sun +0.2 to +0.6 EV, temperature +5 to +15;
    far side −0.2 to −0.5 EV, temperature −5 to −10 (`brush` or `radial`).
  - *Lit Monolith*: `sky` mask −0.6 to −0.9 EV, `Blue luminance` −5 to −20,
    `Temperature` −10; form +0.3 to +0.7 EV; `Blacks` −10 to −30; two hues at most; no vignette, no Glow.
  - *Layered Haze*: `linear` on far hills, dehaze −10 to −25, exposure +0.1 to +0.3, temperature +5.
- **Strong warm/cool split (grading saturation above 14), Bold only**: on an As Shot white balance, with skin in range and a white wall within
  ±6 of neutral. [measured]
- **Backlit figures keep their rim**: per frame, rim-lit (subject shadows +20 at most, exposure 0) or clean
  silhouette (no lift). Never `copy_masks` a subject lift.
- **Black and white built for the light**: on a backlit frame offer colour first; then Adobe Monochrome,
  `B&W mix Orange` −10, `"Point curve": [0, 0, 60, 40, 128, 128, 196, 220, 255, 255]`, darkest 5 % at 12 or under.
- **Practical Pastel**: Artistic only, practical lights in frame: 3800–4800 K, `Tint` +8 to +25,
  grading shadows 200–235, highlights 320–350.
- **Seam and declaration**: after any fill or `ps_extend`, a 1:1 crop of the join matches grain,
  contrast and colour (`ps_finish` grain after an extension); invention named in the report and copy name.

**Never**
- A coloured grade with no source in frame (magenta on a daylight wall).
- Water cooler than its sky: past −8 under a peach sky, glitter left silver.
- Glow on Natural or Polished.
- Light painted where no source can reach.
- A look at 100 %, or a black-and-white look on a backlit frame, delivered as the Artistic edit.
- A hero PSD with a visible seam, all Develop settings at default, or undeclared invention.

**Self-review before calling a photo done**
1. Does the concept sentence name the source of every glow and colour moved? (`get_preview` masks: true.)
2. Darkest 5 % within ±3 after Glow? (`compare_photos` against the version before.)
3. Low sun: "sea" within 15 warmth of "sky", highlights no more than 3 cooler than the raw? (`get_preview`
   regions; `compare_photos` against master.)
4. Glitter p95 at 235 (p99 on a hero)? (`get_preview` region "glitter".)
5. 3 % or less outside sRGB? (`get_preview` gamut: true.)
6. After a fill or extension: no seam at 1:1, invention named? (`get_preview` zoom, or `ps_get_preview`.)

## 09. Photo editor

At standard, frames are chosen before they are edited, one decision per pass: gates, burst, set, hero [documented]. In a burst the difference is the picture: the whole burst is seen side by side and the
finalists' critical point at 1:1. One select per beat; about a dozen frames covering place, people and event, no
twins, no runs of one subject [documented]; the hero chosen across the
set. The assistant brings evidence; meaning, flags, stars and labels are the user's.

**Applies to**: every new shoot or set over about 10 frames, before any batch edit; every burst; every delivered
set (collection, carousel, album); every hero choice, always before Photoshop.

**Targets**
| What | Target | Source |
|---|---|---|
| Publish set | about 12 per trip or story; carousel 10 or fewer | [documented]; [measured] |
| Selects | 1 per burst (2 if they say different things); 2–5 per 100 action frames, 10–20 per 100 travel frames | [inferred] |
| Per series | five 3-star frames at most, two or three 4-star | [documented] |
| Select (6 criteria × 5) | gates passed, 20/30 or more, no 1 in moment or composition | [inferred] |
| Heroes (the rule below) | the top of the selects ranked on feeling, poetry and moment, angle or idea: about 1 in 10, at least 3 per shoot; the professional bar (5, 4, no 1) reported, not required | house rule |
| One subject class (doors, cats, alley walks, open-water riders) | 1 frame in 8 of the set at most | [measured] |
| Beat boundary | new subject, place or light, or a 2-minute gap | [measured] |
| Neighbours in delivery order | luminance mean within about 40, same warmth sign | [measured] |
| Flags, stars, labels written without the user's yes | none | [measured] |

**Do** (before section 3 of the skill)
- **Ask first, one message**: the target;
  whether their flags are a first pass (then cull inside their picks and their bursts only); who may be published
  (children, strangers). Propose the marks below; write none until they say yes. Ask them to run Photo > Stacking >
  Auto-Stack by Capture Time and build Standard previews (the bridge sees no stacks).
- **Group**: `list_photos` by capture time, 200 per page. Burst = consecutive files in one minute, or a stack;
  beat per the table. Table: beat, ids, time, kind (action, travel, portrait).
- **Gates**: `get_contact_sheet` with fast: true, 24 per sheet, every frame in capture order. Out only the clearly
  bad (misfire, subject lost, board or head cut with no crop room, blown subject); the rest survives. No
  zoom, no editing.
- **Bursts**: each beat on one sheet of 9 or fewer, all in one state (never graded next to ungraded). Score moment,
  light, composition, expression, story, novelty. Two finalists: `compare_photos` (one as id, the other as against),
  `get_preview` zoom on the critical point (eyes; face, hands, board, foil). Tie-break: sharper at 1:1 → truer peak
  → eyes open → cleaner edges, no merger → room for the ratio → lower noise → take one. Travel and
  portrait: gesture first. Name the runner-up. Render finalists only (each adds an "Export" history line).
- **Story set**: selects by day; cover Location, Character, Event and the shot types: establishing wide,
  medium, detail, portrait, peak action, closer. Apply the one-in-eight cap.
- **Hero** (emotion, poetry in color and composition, rare timing or angle, not a merely stunning shot). Score every edited select 1 to 5 on three things, by eye:
  - **Feeling**: what the viewer feels. In a person or an animal: a look, a laugh, effort, solitude, tenderness
    between two beings (parent and young, person and animal); quiet counts as much as peak (stillness,
    contemplation); eyes to the lens are the strongest single carrier, never required. Wit counts: a juxtaposition
    that makes the viewer smile. With or without people: the mood and scale of a place (weather, the hour, a small
    figure in a big place) and awe at power (the size of a wave, a fall).
  - **Poetry**: light, color and composition working together: one color note that sings or a harmony, light that
    makes the mood (low sun, haze, shade, backlight), lines, shapes and empty space that rhyme; one thing to look
    at, nothing competing. Does it say more than what is in it, and reward a second look?
  - **Moment, angle or idea**: the decisive instant (the true peak, a gesture at its height, two things lining up;
    also between the action: a look back, paddling out, a shared laugh), a rare natural instant (light through a gap
    a few days a year, a breach, an alignment), a viewpoint few would have (from the water, very low, through
    something), or an idea not seen before. Could it be taken again tomorrow? A familiar frame (the postcard view of
    a place, the usual sport angle, a known formula) is a 3 at most, however sharp: in action work every finalist
    has a sharp peak, so the peak alone is a 3.
  **Heroes are the best of the shoot, always**: a shoot still has its standouts when none reaches a
  professional's level. The scores rank the selects; they are not a
  threshold to pass. Rank every select by its total (the three scores added), ties broken by its highest single
  score, then in this order: not seen before; rewards a second look; shows where it is; a rarity or stake a true
  one-line caption can tell (never more than was seen); simpler; better finished. Lower in the ranking (by a point
  on the criterion concerned, never out of it): **beautiful and empty** (a lovely vista or an icon in good light where
  nothing happens and nothing is unexpected); a peak trick at the usual angle in flat light against a generic
  background; a copied formula (a figure from behind at a viewpoint, a canoe bow, feet out of a tent, a small figure
  added only for scale); an edit the eye notices before the subject; a feeling that exists only in the caption.
  The heroes are the top of that ranking: about one select in ten (at least 3 for a shoot, 1 when it has under 10
  selects), cut where the ranking shows a gap, never two of one moment (the stronger only), and at least one from
  each kind of picture the shoot holds (people, place, action) when that kind has a frame in the top quarter.
  The professional bar (a 5 in one criterion, a 4 or more in another, no 1) is reported for each hero, as a measure
  of how far it goes, never as a condition. Craft is a gate: the point that carries the picture holds at 1:1 at the
  delivery size (blur that carries motion, or a soft foreground before a sharp face, passes; an imperfect frame with
  a moment no one else got stays a candidate). A staged frame, or one whose moment was changed, is never a hero (a
  distraction removed by the retouch rule does not count). Likes never rank a hero
  (reach explains most of them); a face or eyes to the lens, an animal, tenderness and wit may order a posting
  sequence instead. Then `compare_photos` of the top candidates side by side around the cut and the 1:1 gate;
  a hero goes to Photoshop only when its concept needs layers or a fill fails at 1:1.
- **Sequence** [inferred]: opener = strongest thumbnail at the 3:4 grid crop; a change of scale every one or two
  frames; no two of one beat adjacent; a quiet closer. `get_series_report` on the ids in that order. The order goes
  in the report; titles via `set_photo_text` only on their word.
- **Marks, proposed for the user to confirm**: stars on 0-star photos only: 1 passes the gates,
  2 kept, 3 select, 4 story set, 5 publish set; each pass promotes or demotes. Labels: yellow = the user decides
  (meaning, identity, consent, coin toss), red = needs retouching or Photoshop, purple = delivered. Flags stay theirs.
  Until they confirm, the cull lives in the report and, on their word, in collections (`create_collection`).
- **Report, then wait**: per beat, frames seen (sheet numbers, ids), pick, runner-up, reason under 12 words, sure
  or coin toss, what was not judged; a sheet of the picks; `show_in_lightroom` on yellow beats on their word. Edit
  publish frames first, re-read with `list_photos` (their changes win); run the measured checks on those only.

**Never**
- Set or clear a flag; write a star or label before their yes, or over one they set.
- Treat a reject as a deletion, or cull with `remove_from_catalog`.
- Judge a burst by its first frame or a tool's pick.
- Choose the hero before the whole-set comparison, or take another frame to Photoshop.
- Rank a frame high for being clean, sharp and pretty alone, or for its likes; deliver a shoot without heroes
  because none reaches the professional bar.
- Decide meaning, identity or consent: yellow, ask.
- Mark the cull with keywords (they travel with the files).

**Self-review before calling a set done**
1. One select per beat (two with a stated difference)? (Beat table against `list_photos` on the set.)
2. Every select's critical point seen at 1:1? (One `get_preview` zoom per finalist.)
3. At or under target, no twins, no subject class above 1 in 8? (`get_contact_sheet` of the set.)
4. Every select scored on feeling, poetry and moment, angle or idea, the heroes taken from the top of that ranking
   (about 1 in 10, at least 3), checked by `compare_photos` around the cut, each reported against the professional
   bar?
5. No neighbours more than about 40 apart in luminance mean, or of opposite warmth, unless stated? (`get_series_report`
   in delivery order.)
6. Flags, stars, labels unchanged except as the user confirmed? (`list_photos` before and after.)

## 10. Master printer and finishing retoucher

A file is done only when it passes at 1:1 and in its destination: the critical point (eye, face, lettering) resolves;
no halo, dust, mottled noise, banding or color the output cannot hold; AI masks and fills current; the delivered file
sized, sharpened and tagged for where it goes. Output sharpening comes last, after the resize; nothing is resampled
after sharpening [documented second-hand]. A file for retouching is 16-bit, full size, capture sharpening
only, no vignette or grain [inferred].

**Applies to**: every photo called done and every export or Photoshop round trip; above all frames with sky, haze or
flat water (dust), ISO 500 and up or hard-lifted shadows (noise), a color family at 85 % or more (gamut), any print.

**Targets**
| What | Target | Source |
|---|---|---|
| Dust in sky, haze, flat water at 1:1 | 0 spots deeper than about 3 levels, any aperture | [measured] |
| Halo along subject–sky edges | no line wider than about 2 px | [inferred] |
| Pure white / one channel clipped | ≤ 0.5 % / ≤ 2 % away from the sun, 0 % on lit skin | [inferred] |
| Outside sRGB | ≤ 3 %, nothing textured in the marked area | [measured] / [inferred] |
| `gamut: true` mandatory when | saturation p95 ≥ 97 % or a family ≥ 85 % | [measured] |
| Capture sharpening, ISO 100–400 | `Sharpening amount` 40–45, radius 1.0, detail 25, `Sharpening masking` 50–60 | [measured] |
| `Luminance noise reduction` by ISO | ≤ 400: 0; 500–1250: 10–20, masking 60–70; ≥ 1600 or shadows lifted over +50 in total: `denoise` 30–45 for print, else 25–35, masking 70–80 | [inferred] |
| `Grain amount` | 0 from ISO 1600 and on action; 8–12 only where a pushed gradient would band | [inferred] |
| Instagram / web / lab print | 1080 px wide / long edge 2048–2560, quality 80–85 / about 300 ppi, 8-bit, maximum-quality JPEG, profile embedded | [documented] |
| Matte-paper print copy floor | 15–20 | [inferred] |

**Do**
- Dust on every frame with sky, haze or flat water, at any aperture (the hero carried it at f/6.7): `map_dust` over
  the day, then `remove_dust` in Lightroom (the whole frame, what the map confirms, one write, a search after); in
  Photoshop, `ps_remove_dust` `dry_run: true` first. [measured]
- Noise: ISO from `get_photo_info`, the ladder above; with `denoise` on, `Luminance noise reduction` 0. Above ISO 1250 no
  `texture` or `clarity` in a subject mask (Texture +10 mottled a face at ISO 1600). [measured]
- Gamut when the trigger holds: `get_preview` `gamut: true`; over 3 % or texture marked → `set_point_color` on that
  family, `saturation` −10 to −15, `luminance` +5, until it passes. [measured]
- Clipping: a channel above 2 % away from the sun → `Highlights` or `set_point_color`; lit skin → `face_skin`
  `highlights` −10 to −20.
- Halos: `zoom` on the subject–sky edge; one lift per subject, at most +0.3 EV, by `shadows`; a stacked second lift →
  `delete_mask`. [measured]
- Before export: `list_masks`; out of date → `update_ai_masks`; every fill seen at 1:1.
- Export by destination (table in the changes): width-based `long_edge`, `sharpen: "screen"` for screens, paper type
  for print, `sharpen: "none"` on a full-size master (it is sharpened later, at its print size); leaving the
  machine, the copyright field filled (the `export_photos` answer names the photos without one: an empty field
  exports as nothing), `metadata: "copyright"` or "all_except_camera", and `remove_location: true` unless the user says
  otherwise; one exported file read back; the report says the bridge cannot strip person info. [documented]
- Photoshop comes after the raw copy is finished: `Vignette amount` 0 and `Grain amount` 0 on the copy for the PSD
  export; `ps_finish` sharpening only where the subject needs it at 1:1 (it sharpens the whole frame: not on a file
  from ISO 1600, where it sharpens the noise); after `add_to_catalog`, Lightroom adds output only on the PSD (the
  output crop, the vignette and grain held back), delivery by `export_photos`. [inferred]
- A fill is judged at its edge: after `remove_spots`, `zoom` on the border of the patch, not only on where the
  object was. A clone is stored with feather 0 and shows as a disc on a wall or a sky: heal there, or clone from
  the same tone and look again. [measured]
- Print: a virtual copy per paper; `long_edge` = cm ÷ 2.54 × 300 (under it, name the largest size at 300 ppi); matte:
  curve floor 15–20 on that copy only (scoped exception to the floor guardrail, reported); 99 % blues: `Blue saturation`
  −10, `Blue luminance` +5; the user soft-proofs.
- Delivered file: with Photoshop open, `ps_open` the export (under Pictures\Claude Exports), `ps_get_preview` `size` at
  its long edge (≤ 2560), `stats: true`. Not yet tried on a JPEG: if refused, report the file as not inspected.

**Never**
- Never sharpen then resample: no `long_edge` 2700 for Instagram, no `ps_finish` sharpening for a web size. [documented]
- Never three sharpening passes by habit: capture sharpening in the raw, `ps_finish` only for a reason seen at 1:1,
  output sharpening for the destination. [measured]
- Never a second grade on a PSD (curve, mixer, masks, a new crop that is not the output crop); never an export
  before the last write, or of a photo with a known leftover. [measured]
- Never a PSD with vignette or grain baked in (the extended hero shows the old frame edge 15.6 % in). [measured]
- Never the base's grain 12 on an ISO 1600 file; never a `texture` or `clarity` lift on a noisy subject.
- Never "done" with a trigger unchecked: gamut, sky dust, AI masks out of date.
- Never the screen file to print (floor 8, sRGB, 2048 px); never two lifts on one subject.

**Self-review before calling a photo done** (pre-delivery checklist; a failure is fixed or reported, e.g. "web only:
soft eye")
1. Critical point resolved, no edge line over about 2 px? `get_preview` `zoom` on the eye and on the subject–sky edge.
2. Four sky or water crops free of spots deeper than about 3 levels and of banding? `get_preview` `zoom`, four crops.
3. Skin and shadows even at 1:1, Detail settings on the ISO ladder? `get_photo_info`, then `zoom` on skin and shadow.
4. Outside sRGB ≤ 3 % with nothing textured marked, pure white ≤ 0.5 %, a channel ≤ 2 % off the sun? `get_preview`
   `stats: true` and `gamut: true`.
5. Masks current, fills clean at 1:1? `list_masks`, `zoom` on each fill.
6. Delivered file right: pixel size from the table, color space, a copyright line in it, no location, seen at 100 %?
   The `export_photos` answer, then `ps_get_preview` on the file.
