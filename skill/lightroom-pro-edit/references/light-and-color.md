# Light and color: how pictures are built, and the mask patterns that build them

Read with `SKILL.md`. Tested scene recipes are in `scenes.md`, the signature looks in `looks.md`. Here: the
principles, the light-shaping patterns, the curve vocabulary, looks to build by hand, and what to do when an
edit goes wrong. Names in `code` are setting names or aliases accepted by `set_develop_settings`; mask
adjustments are the lowercase names of `create_mask` / `set_mask_adjustments`. Stay inside the photo's level
unless the user asked otherwise.

## How good pictures are built
1. **One subject.** If you cannot say what the picture is about, no edit will fix it: crop first.
2. **The eye follows contrast.** Brightest, sharpest, most saturated and warmest wins. Give that to the subject
   and take it away from everything else: that is the whole job of masks.
3. **Tonal structure before color.** Judge the photo as if it were monochrome: a clear dark, a clear light, the
   subject separated from its background by tone. Then color.
4. **A palette, not colors.** Strong images keep two or three hue families. Choose a scheme and push the other
   hues toward it or desaturate them:
   - *Complementary*: warm subject on a cool ground (skin or sail against sea and sky). The travel classic.
   - *Analogous*: neighbours on the wheel (teal → blue → violet dusk). Calm, elegant.
   - *Monochrome with an accent*: everything muted, one saturated element (a kite, a door).
5. **Subtract before you add.** To make a color sing, quiet its competitors (on the white town, Green
   saturation −28 and Yellow saturation −18 did more for the magenta flowers than any boost). To make a
   subject bright, darken what surrounds it.
6. **Saturation belongs to the midtones.** Highlights and shadows carry little color in a believable image:
   grade them lightly, and let Vibrance, not Saturation, do the lifting.
7. **Highlights can be the subject.** Backlit spray, glitter on water, a rim of light on hair: hold them, do
   not recover them.
8. **Restraint reads as quality.** If the edit is the first thing a viewer notices, it is too much for
   Natural, Polished and Editorial.

## Light-shaping patterns (masks)
| Pattern | When | Recipe |
|---|---|---|
| Backlit subject | rider or person against sun or bright water | Decide first, per frame (SKILL.md section 5). Lit: `subject` mask (`person` on people): shadows +10 to +25, exposure +0.1 to +0.2 (⅓ stop in total at Natural and Polished), whites +10; `sky` or `background`: highlights −30, darkened first. Rim-lit: exposure 0, shadows +20 at most. Silhouette: no mask, the figure under about 40. Never copied to another frame. |
| Luminous horizon | sky pale at the top, sea and sky merge | `sky` ∩ linear from top (`from` y 0, `to` y 0.45): exposure −0.15, curve `{"main": [[128, 124], [200, 180]]}`. On a lit haze band no saturation cut and temperature up to +10 under low sun; dehaze only inside rays or on far layers. The horizon keeps its glow. |
| Grounding | bottom of the frame too bright (sand, foam) | linear from bottom (`from` y 1, `to` y 0.7): exposure −0.3, highlights −20. |
| Shaped vignette | subject off-center | radial on the subject, `feather` 90, `invert: true`: exposure −0.3, saturation −5. Global vignette at 0. |
| Pool of light | flat overcast, nothing stands out | radial on the subject, `feather` 100: exposure +0.25, whites +10, temperature +4; plus the shaped vignette. Editorial and up. |
| Depth by haze | layers of hills or coast | linear over the far layers: dehaze −8, contrast −10, temperature −5; near layers: clarity +8. Far = lighter, cooler, softer. |
| Water with body | sea looks grey or flat | `water` mask (about a minute): dehaze +10, clarity +10, temperature −6, saturation +8; curve `{"main": [[64, 54], [192, 202]]}`. |
| Golden spray | backlit spray, foam, sails | `luminance` `range {from: 0.75, to: 1}`: texture +15, clarity +10, temperature +15. Highlights stay where they are. |
| Even skin | face pinker or paler than the neck, skin in shade heavy | `face_skin` mask after measuring face, neck and arm: hue +3 to +6 toward the neck, saturation toward the neck (never below −10), texture −10, no exposure in side light; `body_skin` saturation −6 to −10 when shaded skin reads above 45 %. Never dehaze or clarity on skin; never copied. |
| Eyes | a portrait where the eyes sit in shade | `iris` mask: exposure +0.1 to +0.2, clarity +5 to +10. Editorial and up, only with a catchlight; check both eyes with `zoom`. |
| Quiet frame | foliage or buildings louder than the subject | `vegetation` mask: saturation −15, exposure +0.2 (or −0.2 when it is too bright); `architecture`: whites +10, temperature −3 for clean walls. |
| Calm background | busy background behind a person | `background` mask: exposure −0.25, saturation −12, clarity −10, sharpness −20. |
| Sun flare kept | sun in frame | radial on the sun, `feather` 100: dehaze −15, temperature +10, exposure +0.2. Bold and up. |

Local curve vocabulary (`curve: {"main": [[x, y], …]}`, 0–255):
- gentle S, more presence: `[[64, 58], [192, 200]]`
- lift the shadows only (open a face without flattening): `[[32, 42], [96, 104], [160, 160]]`
- deepen the upper tones only (sky drama, keeps the horizon): `[[128, 124], [200, 180]]`
- matte floor inside the mask: `[[0, 12], [64, 62]]`
- local warm highlight: `{"blue": [[192, 180]]}`; local cool shadow: `{"blue": [[64, 74]]}`.

Global curves (`"Point curve"`, a flat list x1, y1, …) replace the whole curve of the photo, the base preset's
included. Complete curves to start from:
- the base preset's curve (v5), a light S with true blacks:
  `"Point curve": [0, 8, 40, 40, 80, 87, 128, 134, 192, 198, 255, 248]`;
- the old base's matte line (v4; floor 23, the blacks read milky): `"Point curve": [0, 23, 255, 245]` (stored by
  Lightroom as 4, 23, 251, 245);
- gentle S without matte: `"Point curve": [0, 0, 64, 58, 128, 128, 192, 198, 255, 255]`;
- matte S: `"Point curve": [0, 8, 64, 58, 128, 128, 192, 198, 255, 255]`;
- faded film (Moody Film): `"Point curve": [0, 22, 60, 62, 128, 134, 196, 204, 255, 244]`;
- deep S for monochrome: `"Point curve": [0, 0, 60, 40, 128, 128, 196, 220, 255, 255]`.
After a new curve, compare the luminance mean with the version before and give back the exposure it took.

## Black and white by hand
`set_profile` with "Adobe Monochrome" (neutral), "B&W Red Filter" (bright skin, dark sky), or one of "B&W 01"
to "B&W 17" (`list_profiles` with `group: "B&W"`); "Adobe Color" brings color back. Then:
- Tones through the B&W mix: `B&W mix Blue` −40 to −60 and `B&W mix Aqua` −25 to −40 for a dark sea and sky;
  `B&W mix Orange` +10 to +30 and `B&W mix Yellow` +10 to +20 for skin and sand; `B&W mix Green` −15 to deepen
  foliage. Vibrance, Saturation and the color mixer do nothing in black and white.
- A duotone through Color Grading: shadows hue 220, saturation 10–15; highlights hue 45–50, saturation 6–8.
- Structure: `Clarity` +8 to +20 on landscapes and action, negative on faces; grain 25–32.
- Masks as in color: a pool of light, a shaped vignette at −0.4 to −0.6.

## Looks to build by hand (starting points, not yet tested on this series)
For the Artistic level and for requests the signature looks do not cover. Apply on a virtual copy, look, tune.

### Teal and Amber — Editorial
- Color Mixer: `Aqua hue` +6 (positive moves aqua toward blue; −12 here earlier had the sign wrong, and the
  slider moves little anyway), `Blue hue` −12, `Blue saturation` −10, `Blue luminance` −15, `Green hue` −40,
  `Green saturation` −40, `Yellow hue` −12, `Orange saturation` −4.
- `Blue hue` −12 turns the sky teal on purpose: the sky check will call it cyan; in this look that is the intent,
  say so in the report. Bold in practice: refused on midday light (highlights warmth under +10), on white
  architecture, and on a face wider than 15 % of the frame.
- Grading: shadows hue 200, saturation 16; highlights hue 45, saturation 10; `Grading blending` 60,
  `Grading balance` +15.
- `Vibrance` +10, `Saturation` −4; `Vignette amount` −15. Masks: luminous horizon, shaped vignette.

### High-Key Summer — Bold
- `Exposure` +0.4 to +0.7, `Contrast` −10, `Highlights` −30, `Shadows` +50, `Whites` +30, `Blacks` +15.
- `"Point curve": [0, 18, 128, 140, 255, 255]`; `Vibrance` +20, `Saturation` −10; `Dehaze` −5; `Clarity` −8.
- Grading: highlights hue 50, saturation 8; shadows hue 190, saturation 10. Keep "pure white" under 1 %.

### Dusk Analogous — Editorial / Bold
- White balance cooler by 300–600 K, `Tint` +6; `Highlights` −40, `Shadows` +20, `Blacks` −10; `Contrast` +15.
- Color Mixer: `Blue hue` +8, `Purple saturation` +10, `Orange saturation` +10 (the accent; not on portraits),
  `Yellow saturation` −20.
- Grading: shadows hue 235, saturation 18; highlights hue 30, saturation 8; `Grading balance` −10.
- Mask: radial on the warm accent (a lamp, a window), exposure +0.2, temperature +10.

### Bold looks by light (seat 08 of `references/standards.md`; virtual copy; Editorial: the low end of each range)
Each one starts with its concept sentence, which names the light source (SKILL.md section 9).
- *Backlit Bloom* (sun 15° or less behind the subject): `Highlights` −40 to −70, `Shadows` +25 to +55, `Blacks`
  +5 to +20, `GlowStyle` 1 (Bloom) at `Glow amount` 15–25, a radial on the sun: exposure +0.3 to +0.7; a
  `clothes` mask: saturation +10 to +30. The lifted floor is the idiom: overrule the no-black check and say so.
- *Painted Side Light* (low side sun): `Grading highlights hue` 35–50 at 10–25, `Grading shadows hue` 205–225 at
  8–20, `Grading balance` +10 to +30; surfaces facing the sun (a `brush` or a radial): exposure +0.2 to +0.6,
  temperature +5 to +15; the far side: exposure −0.2 to −0.5, temperature −5 to −10. A small area stays under 5 %.
- *Lit Monolith* (one white form against open sky): a `sky` mask at exposure −0.6 to −0.9, `Blue luminance` −5
  to −20, `Temperature` −10; the form: exposure +0.3 to +0.7; `Blacks` −10 to −30; two hues at most; no
  vignette, no Glow.
- *Layered Haze* (hills or coast in layers): a linear on the far layers: dehaze −10 to −25, exposure +0.1 to +0.3,
  temperature +5; near layers keep their blacks.
- *Practical Pastel* (Artistic only, practical lights in the frame: lamps, windows, neon): white balance 3800–4800
  K, `Tint` +8 to +25, grading shadows hue 200–235, highlights hue 320–350.

### Cross-processed — Artistic
- `"Red point curve": [0, 0, 64, 54, 192, 204, 255, 255]`, `"Green point curve": [0, 0, 128, 132, 255, 255]`,
  `"Blue point curve": [0, 24, 128, 124, 255, 228]` (teal shadows, yellow highlights).
- `Contrast` +20, `Vibrance` +15; `Grain amount` 25; `Vignette amount` −25.

### Infrared dream — Artistic
- Color Mixer: `Green hue` +60, `Green saturation` −60, `Green luminance` +50, `Yellow hue` +40,
  `Yellow saturation` −50, `Yellow luminance` +40, `Blue luminance` −50, `Blue saturation` +20.
- `Dehaze` +25, `Contrast` +20, `Whites` +20; grading highlights hue 320, saturation 10 for a faint pink bloom.

## When an edit fails
- **Everything orange** → one source of warmth; grading highlights saturation down first, then Orange. On a
  face: measure a region, then `Orange saturation` −8 and `Orange luminance` +6, or `set_point_color` on the
  skin when the sky must keep its orange.
- **Grey whites** → exposure set by the frame instead of the walls: raise `Exposure` until a wall region's
  95 % point is at 220–235, then `Whites`.
- **Cyan sky or sea** (a region named "sky" under 200°, "sea" under 185°) → the
  calibration first: `Calibration blue hue` 0 and `Calibration blue saturation` 25 or less (v5: 0 and +18), then
  `Blue hue` 0 or a little above. `Aqua hue` barely moves them (±100 moved these skies and seas 1–4°). Lowering
  the calibration blue saturation alone also drains the sky: give it back with contrast, not with Blue saturation.
- **Milky blacks** (the check "nothing in the frame is black": the darkest 1 % above 16 in a frame with a real
  range; not on haze or a soft frame) → a curve floor under 15 (`"Point curve": [0, 8, 40, 40, 80, 87, 128, 134, 192, 198, 255, 248]`,
  v5's), then `Blacks` −5 to −20. A matte floor is a look (Moody Film), not the base.
- **Neon sky after dehaze** → remove the saturation from the sky mask, dehaze under 20 in total.
- **Dead spray or water glitter** → `Highlights` back to −45 at most, `Whites` up; texture, not recovery.
- **Darker than before** → a new curve, Dehaze, Contrast or a darker blue took it. Always measure with
  `compare_photos` after the base or a look: a frame with a mean under about 90 that lost more than 3 levels gets
  `Exposure` +0.1 to +0.2 (v5 took 5–7 levels from the low-key frames); a people frame is set by its face band.
- **Loud dark water or shade** → v5's curve gives chroma back to dark tones: a "sea" region above 70 % at
  Natural and Polished, or more than 5 points over the master → `water` mask saturation −8 to −12; shaded skin
  above 45 % → `body_skin` or `face_skin` saturation −6 to −10.
- **Muddy** → Shadows too high with Blacks too high: bring Blacks down, add a curve S, lower Dehaze.
- **Crunchy, HDR** → Clarity, Texture and Dehaze stacked: keep one; move the rest into a mask on what needs it.
- **Neon sea or grass** → Vibrance stays, Saturation back to 0, then that hue's saturation down in the Color Mixer.
- **Halo along a mask** → less exposure difference (use shadows), or a local curve instead of exposure.
- **Flat after a matte curve** → midtone contrast with the parametric regions: `Curve darks region` −8,
  `Curve lights region` +8.
- **Series drifts** → `get_series_report`; white balance and exposure per photo first; the look is not the
  place to fix a photo.
