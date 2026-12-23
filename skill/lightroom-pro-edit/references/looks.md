# Signature looks

Read with `SKILL.md`. These are the looks behind `list_looks`, `apply_look` and `create_variations`. Each one is
the difference between a version made by hand on a real photo and its Polished sibling, so on a photo that
already has the base preset and its corrections, a look at 100 % reproduces that hand edit.

How a look is applied:
- **Moves** are relative: added to what the photo has, scaled by the strength (`Exposure` +0.3 at 60 % is +0.18).
- **Values** are reached: each one goes from what the photo has toward the value given (at 60 %, 60 % of the
  way). A weak look therefore never undoes the base preset. Grading hues are taken as they are.
- A curve replaces the photo's curve point by point (at 100 % it is the curve given).
- The black-and-white looks set their profile first (its own history step).
- Without `strength`, the creative level of each photo decides: full strength at the look's level or above,
  60 % one level below, 35 % two below, 25 % further down. A given strength (10–150) is applied as it is and
  what passes the level is reported.
- One history step per call ("Claude – look Airy Cycladic at 60 %"). Applying a look twice doubles its moves:
  undo or `restore_snapshot` first.
- `"preview": true` returns the render with the result.

A look is global. What makes it a finished picture is its "To finish" line: do those masks.

### Golden Hour — `golden-hour` — Polished
The base look tuned for low sun: warmer, the sky held back so the gold stays in it, yellows left alone.
- Best for: golden hour, sunsets and sunrises, warm backlight. The first step on any photo of the last hour.
- Avoid: midday and white architecture (whites turn cream).
- Moves: `Temperature` +300, `Exposure` −0.1, `Highlights` −30, `Whites` −10, `Blacks` −7, `Dehaze` +2.
- Values: `Vibrance` 16, `Yellow saturation` 0.
- To finish: sky mask exposure −0.35, highlights −30, dehaze +8, saturation +4, temperature +2; a radial lift
  on the foreground subject (exposure +0.4, shadows +20, texture +12, temperature +6). With a person, measure
  a skin region: more orange than hue 15–28° at 45 % saturation → `Orange saturation` −8, `Orange luminance` +6.
- The same settings exist as the preset "Travel 26 - 1 Warm Base v3 Golden Hour", but it predates base v5: it
  still carries the cyan calibration and the matte floor. On a golden-hour series apply base v5, then this look.

### Airy Cycladic — `airy-cycladic` — Editorial
Bright, open and calm: white walls near paper white, soft contrast, greens and yellows quietened so that blue
and the accent color carry the frame.
- Best for: white villages, alleys, bougainvillea, midday light, architecture against blue sky.
- Avoid: golden hour (it removes the gold), backlit action.
- Moves: `Exposure` +0.15, `Contrast` −23, `Highlights` −15, `Shadows` +20, `Whites` +8, `Clarity` −14,
  `Texture` +5.
- Values: `Green saturation` −28, `Yellow saturation` −18, `Blue saturation` 6, `Green luminance` 8,
  `Magenta luminance` 8, `Vibrance` 14, `Vignette amount` −6.
- To finish: set the exposure by the walls (95 % of a wall region at 220–235). Measure a region named "sky"
  (205–225°); if it reads cyan, check the calibration first (`Calibration blue hue` 0, `Calibration blue
  saturation` 25 or less, as in base v5), then `Blue hue` 0 or a little above. A soft radial lift (+0.2 EV) on
  the subject.
- Seen on the town photo: luminance mean 105 → 120, a wall region 142 → 151, overall saturation unchanged
  (24 % → 23 %): the picture reads more colorful because the greens and yellows stepped back.

### Deep Blue Action — `deep-blue-action` — Bold
Graphic sea and sky in deep blue with crisp whites: the subject cuts out against saturated water.
- Best for: kitesurf, sailing, swimmers, boats, anything fast on blue water in hard light.
- Avoid: portraits (skin turns hard), haze, golden hour.
- Moves: `Exposure` +0.3, `Contrast` +10, `Highlights` +10, `Shadows` −10, `Whites` +10, `Blacks` +5,
  `Dehaze` +12, `Clarity` +8, `Texture` +10.
- Values: `Blue luminance` −30, `Aqua luminance` −15, `Blue saturation` 10, `Aqua saturation` 15,
  `Orange saturation` −5, `Saturation` 5, `Vibrance` 25, `Grading shadows hue` 220,
  `Grading shadows saturation` 15, `Grading highlights hue` 50, `Grading highlights saturation` 6.
- To finish: the highlights are the light, the spray must stay white (Highlights no lower than −50 in total).
  "subject" mask exposure +0.3, texture +15, clarity +10; sky mask exposure −0.3. Watch for halos along the
  rider: lower Clarity before lowering the mask.

### Golden Fire — `golden-fire` — Bold
A sunset turned up: deep orange and gold from edge to edge, dark clean silhouettes, the sun a small hot core.
- Best for: sunsets and sunrises with the sun or its glow in the frame, silhouettes, warm backlight on water.
- Avoid: portraits where skin must stay natural, midday. Do not add it on top of Golden Hour: it contains it.
- Moves: `Temperature` +700, `Exposure` −0.2, `Highlights` −30, `Whites` −10, `Blacks` −7, `Dehaze` +2.
- Values: `Vibrance` 22, `Orange saturation` 8, `Yellow saturation` 0.
- To finish: sky mask exposure −0.35, highlights −30, dehaze +8, saturation +18, temperature +12; a radial lift
  on the foreground subject (exposure +0.4, shadows +20, texture +12, temperature +6). A clipped red channel
  in the sky is normal here: judge the sun by eye.

### Moody Film — `moody-film` — Artistic
Faded film: lifted blacks, a soft shoulder, muted greens and yellows, cool shadows against warm highlights,
visible grain.
- Best for: quiet streets, overcast or shaded scenes, details, a day that felt slow.
- Avoid: action, clean architecture, any photo whose point is color.
- Moves: `Clarity` −18.
- Values: `"Point curve": [0, 22, 60, 62, 128, 134, 196, 204, 255, 244]`, `Saturation` −14, `Vibrance` 8,
  `Green saturation` −35, `Yellow saturation` −20, `Grading shadows hue` 205, `Grading shadows saturation` 14,
  `Grading highlights hue` 48, `Grading balance` −10, `Grain amount` 32, `Vignette amount` −14.
- To finish: the curve replaces the base curve, so compare the luminance mean with the version you started
  from (`compare_photos`): on the town photo it fell from 105 to 100; correct `Exposure` by 0.1–0.2 if the
  photo should not get darker. Nothing local: the look lives on evenness.

### Cool Duotone B&W — `cool-duotone-bw` — Artistic
True black and white with a dark dramatic sky and sea, bright skin and sand, a cool shadow tint and a faint
warm highlight.
- Best for: action against sky or sea, graphic compositions, hard midday light that color cannot save.
- Avoid: photos that live on a color accent, soft pastel light.
- Profile: "Adobe Monochrome".
- Moves: `Exposure` +0.2, `Contrast` +10, `Whites` +10, `Dehaze` +8, `Clarity` +8, `Texture` +10.
- Values: `B&W mix Blue` −60, `B&W mix Aqua` −40, `B&W mix Orange` 30, `B&W mix Yellow` 20,
  `Grading shadows hue` 220, `Grading shadows saturation` 15, `Grading highlights hue` 50,
  `Grading highlights saturation` 6.
- To finish: sky mask exposure −0.3 if the sky is still pale; "subject" mask exposure +0.3, clarity +10. A dark
  sky shows every sensor spot and lens flare: heal them with `remove_dust`, then look at the sky at full size.

### Red Filter Portrait B&W — `red-filter-portrait-bw` — Artistic
Classic portrait black and white as through a red filter: luminous even skin, dark sky and foliage, a quiet
split tone and gentle grain.
- Best for: portraits and people in daylight, golden-hour skin, faces against sea or sky.
- Avoid: red or pink subjects that must stay dark (flowers turn white), night.
- Profile: "B&W Red Filter".
- Moves: `Contrast` +3, `Clarity` −2.
- Values: `B&W mix Orange` 12, `B&W mix Red` 8, `B&W mix Blue` −45, `B&W mix Aqua` −35, `B&W mix Green` −15,
  `B&W mix Magenta` −10, `Grading shadows hue` 225, `Grading shadows saturation` 6,
  `Grading highlights hue` 42, `Grading highlights saturation` 7, `Grain amount` 28.
- To finish: "face_skin" mask exposure +0.15, texture −10; background mask exposure −0.25, clarity −10. Check
  that the eyes are not blocked.

## Choosing looks for variations
Offer looks that say different things, not three strengths of one idea:
- white town at midday → Airy Cycladic, Moody Film, Cool Duotone B&W;
- action on water → Deep Blue Action, Cool Duotone B&W (and Golden Hour if the sun is low);
- portrait → Golden Hour, Red Filter Portrait B&W, Moody Film;
- sunset → Golden Hour, Golden Fire, Cool Duotone B&W.

`create_variations` with `strength: 100` shows each look as designed (four looks and the sheet in about 10 s).
The copies are named after the look; the one the user keeps still needs its finishing masks.

## Making a new look
When a hand edit on one photo is worth repeating: `compare_photos` it against its Polished sibling, read both
with `get_develop_settings`, and keep only what differs. Tonal differences become moves, color character
becomes values. Try it on two other photos of the scene before calling it a look; then `save_preset` under a
new name if the user wants it in their Presets panel (white balance and exposure are left out of a preset).
