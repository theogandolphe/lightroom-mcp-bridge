# Scenes: what held and what failed on real photos

Read with `SKILL.md`. Each scene below was edited on virtual copies of a travel series (33 MP raw files), starting from the preset "Travel 26 - 1 Warm Base v3" (v4 is the same with vignette −10 and grain 12;
today's base, v5, also fixes v4's cyan skies and milky blacks, see below), and judged on exact renders. "Base alone" is what
the preset gives without help: it is never the finished photo. Numbers are the values that held on those photos;
start there, look, and correct. Mask adjustments are the lowercase names of `create_mask`.

The base preset (v5, and v5.1 with the shadow grade at 5) in short: Contrast +15, Highlights −55, Shadows +35, Whites +15, Blacks −5, Texture +5,
Clarity +10, Dehaze +8, Vibrance +18, Saturation −4; a light S curve with true blacks
(`"Point curve": [0, 8, 40, 40, 80, 87, 128, 134, 192, 198, 255, 248]`, parametric curve at 0); greens to olive
(Green saturation −30), Blue and Aqua hue 0, Blue luminance −20; grading shadows 200 / highlights 40 at
saturation 10 (v5.1: shadows at 5; v5.1 Low Sun: shadows 5, highlights 12, calibration blue saturation +25, Yellow
saturation 0); vignette −10, grain 12; calibration blue hue 0, blue saturation +18. The preset file is the
truth: read it with `get_preset` before relying on a value here.
v4 differed in four places that the scenes below were edited with: Blacks −15, a matte curve (floor 23, ceiling
245), Blue hue −15 and Aqua hue −10, calibration blue hue −15 and saturation +35. Those turned skies and seas cyan
(193–198°) and held the blacks milky; v5 measured skies at 202–207° and seas at 196–199° on the same frames.

## Midday white town (white walls, blue sky, bougainvillea)
**Base alone:** walls grey (95 % of the luminance at 203); on v4 the sky was pulled to cyan by Blue hue −15 plus
the calibration (v5 keeps it blue: the blue dome's sky measured 202°).

What held (Polished):
- `Exposure` +0.4 over the original, set by the walls: measure a wall region, its 95 % point belongs at 220–235.
- `Whites` +30, `Highlights` −60, `Shadows` +45.
- Sky: on v5 measure a region named "sky" (target 205–225°). Below 205°, try `Blue hue` +4 to +8 (positive moves
  blue away from aqua; not yet measured on this scene, check the region again) and `Blue luminance` −12. On v4 the
  sky came back with `Blue hue` −4, `Aqua hue` 0, `Calibration blue hue` −8.
- Vignette −10, grain 12 (the level).

Editorial on top (the Airy Cycladic look): exposure a little higher, `Contrast` to −8, `Clarity` to −4, shadows
open, and above all **the competing colors calmed**: `Green saturation` −28, `Yellow saturation` −18,
`Green luminance` +8. The magenta flowers sing because the foliage stopped shouting; nothing was added to the
magenta.

Finish: "vegetation" mask (saturation −15, exposure +0.2) when the foliage still frames too heavily; a soft
radial on the subject of the street (+0.2 EV). Check: a wall region stays neutral (saturation under about
8 %), and the sky reads blue, not turquoise, next to a neighbour of the series.

Do not: lift exposure by the histogram of the whole frame (deep shade drags it down), or add Vibrance to
"help" the flowers (the blue sky goes first).

## Backlit action on water (kite, wing, surf against the sun)
**Base alone:** flat and grey; the spray, which is the light of the picture, is dulled by Highlights −55.

What held (Polished): `Blacks` −30, `Whites` +25, white balance +300 K when the sun is low. The golden spray
comes back. On v5.1, start a low sun from the Low Sun base instead: on the golden spray and the pink haze it gave
highlights warmth 18.5 and 20.8 against 19.7 and 22.7 in the masters with no white balance change; +250 K on top
overshot on the haze. Decide silhouette or lit first: a silhouette rider gets no mask and reads 25 or less; a lit rider
gets one mask on the face or body.

Water by light (seat 05 of `references/standards.md`, targets measured on a region named "sea"):
- Glitter backlight: `Highlights` −20 to −35, the glitter kept (last two histogram bins 0.5 % or more), whole-frame
  darkest 5 % at 25 or less; the glitter is subtracted from any cooling mask.
- Turquoise shallows over sand: hue 185–200° is the water, not a fault (overrule the aqua check and say so);
  saturation 70 % or less at Polished.
- Midday deep-blue chop: hue 205–220°, `Contrast` 0, a `water` mask for any saturation change (never global).
- Golden-hour spray: the luminance mask below, water cooled to temperature −8 at most, highlights warmth within 3
  of the master.

Bold (the Deep Blue Action look): `Exposure` +0.3 (the look's Dehaze, Contrast and darker blues cost that
much), `Contrast` +25, `Highlights` −45 and no lower, `Whites` +35, `Dehaze` +20, `Clarity` +18, `Texture` +15;
`Blue luminance` −30, `Aqua luminance` −15, `Blue saturation` +10, `Aqua saturation` +15, `Orange saturation`
−5 so skin stays human; grading shadows hue 220 at 15, highlights hue 50 at 6.

Finish: "subject" mask exposure +0.3, texture +15, clarity +10; sky mask exposure −0.3; a luminance mask on the
brightest tones (`range` from 0.75 to 1) with texture +15, clarity +10, temperature +12 to +18: gold spray
against blue water is the picture.

The mistake to avoid (made and undone): Highlights −70 with a highlights −30 mask on the spray. The luminance
mean fell from 100 to 82 and the spray turned to grey paste. **Backlit highlights are the light: hold them, do
not recover them.**

Black and white (the Cool Duotone look): the same tonal moves, profile "Adobe Monochrome", `B&W mix Blue` −60,
`B&W mix Aqua` −40, `B&W mix Orange` +30, `B&W mix Yellow` +20, the grading kept as a duotone.

## Haze and flat light over the sea
**Base alone:** a pale frame with a green cast; the rider is a grey shape.

First attempt, wrong: global Dehaze +18, a sky mask with dehaze +25, saturation +25 and temperature −18, the
subject lifted +0.6 EV. Result: a neon cyan sky and an orange halo around the rider.

What held: `Exposure` +0.6, `Tint` +6 (the haze was green), `Whites` +35, `Blacks` −25, `Dehaze` +8 only. Sky
mask: dehaze +10, temperature −8, tint +4, **no saturation**. The rider then had a subject mask at exposure +0.2,
shadows +45: it read as a grey body. Today: a black silhouette (no mask) or a lit rider (one `subject`
mask, shadows +10 to +15, exposure +0.2 at most), never in between.

Rules that came out of it:
- Dehaze in total (global plus mask) stays under about 20 on a hazy sky. Past that the sky bands and turns cyan.
- Never add saturation to a sky you dehaze.
- A lit subject is opened with shadows before exposure: exposure draws a halo along the mask edge. A silhouette
  is not lifted.
- Below the haze the glitter keeps the sun's color: subtract a `luminance` range 0.8–1 from any cooling mask.
- Stretch the range with Whites and Blacks before reaching for Dehaze, only on haze the photo does not want: a
  pastel haze stays soft (SKILL.md section 2, soft at capture).

## Portrait at golden hour
**As found** (an older "People" look on the photo): grading highlights saturation 20, calibration red +12/+8,
Orange saturation +4: orange skin. The whole-image warmth figure said "neutral" before and after: on a face it
is blind. Measure a region on the cheek or the arm.

What held (Polished): the base preset, `Exposure` +0.55, `Whites` +20, `Blacks` −18; `Orange saturation` −8,
`Orange luminance` +6. Subject mask: exposure +0.3, shadows +15. Background mask: exposure −0.25, saturation
−12, clarity −10. Skin reads natural (hue about 20°, saturation under 45 %), the person separates from the sea.

Finer, with the people parts, after measuring face, neck and arm: "face_skin" hue and saturation toward the neck,
texture −10, no exposure on the face alone; "hair" exposure −0.2 when blown strands
compete with the face; "iris" exposure +0.2, clarity +10 at Editorial and up. Look at the eyes at full size
after any eye mask.

One orange only: if the sunset behind is the right orange and the skin is not, `set_point_color` picked on the
skin (hue −6 to −10, saturation −15 to −25) leaves the sky alone. On the test portrait, a pick on the sea
(hue −8, saturation +25, luminance −20) took the sea from 56 % to 74 % saturation with the face unchanged.

Black and white (the Red Filter Portrait look): profile "B&W Red Filter", `Contrast` +3, `Clarity` −2, grain
28, `B&W mix Orange` +12 and `B&W mix Red` +8 for luminous skin, `B&W mix Blue` −45 and `B&W mix Aqua` −35 for
a dark sea, a quiet split tone (shadows hue 225 at 6, highlights hue 42 at 7).

## Sunset with the sun in the frame
**Base alone:** the sky washes to pale peach and the sun is a white blob. Yellow saturation −10 in the preset
removes the gold (the v5.1 Low Sun base has it at 0, with a highlight grade of 12 and calibration blue
saturation +25: start there, then `Highlights` −85 and +300 K, which took the test sunset from highlights warmth
14 to 28.7 against 26.9 in the master; its red clipping near 30 % is in the master too).

What held (Polished; saved as the preset "Travel 26 - 1 Warm Base v3 Golden Hour" and as the Golden Hour look):
white balance +300 K (5300 → 5600), `Exposure` −0.1, `Highlights` −85, `Whites` +5, `Blacks` −22, `Dehaze`
+10, `Vibrance` +16, `Yellow saturation` 0; vignette −10, grain 12.

Finish: sky mask exposure −0.35, highlights −30, dehaze +8, saturation +4, temperature +2; a radial on the
foreground subject: exposure +0.4, shadows +20, texture +12.

Bold (the Golden Fire look): white balance to 6000 K, `Exposure` −0.2, `Vibrance` +22, `Orange saturation` +8;
sky mask saturation +18, temperature +12. A poster: not for skin that must stay natural.

Reading the figures: red clipped on more than 10 % of the frame means the sky lost its gradient (the Album's
sunset read 26–29 %): `Highlights` −85, a `sky` mask at exposure −0.35, white balance +300 K, highlights warmth
within 3 of the master. The sun's core may clip (pure white under about 0.5 %); the sky around it holds a smooth
gradient.

## High ISO and deep shadows
Noise by ISO (`get_photo_info`): up to 400, `Luminance noise reduction` 0; 500–1250, 10–20; from 1600, under a
lift from 1250, or with shadows opened more than +50 in total (global plus masks), `denoise` (AI Denoise), amount
25–35 (30–45 for print): it keeps skin and foliage alive; above 65 they turn waxy. The first run takes about three
minutes on a 33 MP raw and Lightroom is busy meanwhile: call again with the same id to follow it. Changing the
amount afterwards, and removing it, are immediate. Judge at 100 % in Lightroom: a 1600 px preview hides noise.
With Denoise on, leave Luminance noise reduction at 0.
