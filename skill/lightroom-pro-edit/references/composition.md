# Composition: the crop that makes the picture

The crop is the last creative decision taken on the raw: it says what the picture is about. It chooses, it never
invents (a wider frame is `ps_extend`, an altered version). Read this before any `set_crop` on a select, a publish
frame or a hero, and answer section 10 before calling the photo done (SKILL.md section 4a, question 9).

Order on every frame: geometry first (level and verticals, `set_upright`, `references/autopilot.md` "Geometry
before color"), then the crop, then the light and color. Masks, gradients and spots are placed after the crop.

## 1. Read the frame before cropping
`get_preview` with `guides: ["thirds", "golden"]`, then `guides: ["grid"]` to read positions. Write one line:

- **Subject**: the one thing the picture is about (a face, a rider, a bell, a door). Its point in fractions.
- **Entry**: where the eye lands first. The eye goes to faces and eyes, then text, then the brightest area, the
  strongest contrast, the warmest and most saturated color, the sharpest detail. The subject must win at least two
  of these; if a bright wall or a red sign wins instead, the crop or a mask takes it out.
- **Lines**: horizon, shoreline, walls, alley, rope, railing, stairs. Where they start and where they lead.
- **Exits**: bright or saturated patches at an edge, lines running out through a corner, a gaze toward the
  nearest edge. Each one is cropped, burned (edge gradient, `ps_dodge_burn` −20 to −40) or accepted with a reason.

## 2. Placement: which grid, when
| Subject | Place | Tool |
|---|---|---|
| A subject with a direction (a person looking, a rider moving, a boat sailing) | Thirds power point, on the side it comes from: room of a third or more in front of the gaze or motion | `set_crop` `subject`, `guide` "thirds", `space` toward the gaze or motion |
| One quiet point in a calm frame (a chapel on a hill, a swimmer in open water, a single tree) | Golden point (0.382 / 0.618): nearer the middle than thirds, calmer | `guide` "golden" |
| A symmetric subject: arch, door, window, dome, façade face-on, a road or alley vanishing straight ahead, a mirror reflection | Exact center, axis within 2 % of the middle. Almost centered (3–10 % off) reads as a mistake | `place` `{"x": 0.5, "y": …}` |
| A large mass (cliff, wall, dark shade) and a small subject | Mass on one third, subject on the opposite power point: they balance | `subject` + `guide` "thirds" |
| Two subjects in dialogue (two riders, a person and a boat) | One on each vertical third, or on the diagonal power points | `place` |

**Horizon.** On a third: the lower third when the sky carries the picture (clouds, gradient, sunset, a kite), the
upper third when the foreground does (spray, sea texture, rocks, sand, a path). On the middle only for a mirror
reflection. Never just above or below a third line by a few percent. `set_crop` `horizon` (two points on it) levels
it, `horizonOn` "lower-third", "upper-third", "lower-golden", "upper-golden" or "center" places it.

**Eyes.** On a portrait from the waist up, the nearer eye near the upper third line (0.30–0.38 from the top). A
face turned away (a back to the camera, a gaze to the sea) still has a gaze: room goes where it looks.

The grids are where to start, not rules: a strong centered portrait beats a weak one on a power point, and a subject
on a power point with a foot cut at the ankle still fails. When two placements compete, try them one after the
other on the same copy (`set_crop` `dry_run: true` reports where the subject lands) and keep the one whose four
edges are cleanest. Never make extra virtual copies to compare crops: they clutter the catalog.

## 3. The four edges (where most crops fail)
Look at each edge of the preview in turn and name what touches it.
- **Nothing important touches an edge.** A hand, a foot, a board tip, a kite, the top of a head, a cross, a bell
  rope's end: either clear space (3 % of the side or more) or a decisive cut, never a graze.
- **People are cut between joints**: mid-thigh, mid-shin, mid-upper-arm, mid-forearm. Never at the ankle, knee, hip,
  wrist, elbow, neck or chin, and never through the fingers or toes.
- **No tangents**: an object just kissing the edge or another object (a pole growing out of a head, the horizon
  through a neck, a roofline running along the frame edge, two outlines touching). Move the crop until they
  overlap clearly or separate clearly.
- **Half objects out or whole**: half a car, half a passer-by, the corner of a sign, a sliver of a building at the
  side. A crop that removes them is better than a fill.
- **Bright patches at an edge** pull the eye out of the frame: crop them, or darken them (a linear mask from that
  edge, exposure −0.2 to −0.4; in Photoshop `ps_dodge_burn` −20 to −40).
- **Lines that leave through a corner** take the eye with them; lines that enter from the bottom edge or a lower
  corner lead it in. Keep the start of a leading line inside the crop.

## 4. Lines, depth and space
- **Leading lines** (an alley, a shoreline, stairs, a railing, a rope, a wake) start near the bottom or a lower corner
  and end at the subject or point to it. A crop that cuts their start loses the lead.
- **Diagonals** give energy (action, wind, a rider carving); horizontals and verticals give calm (architecture,
  minimal seascapes). Keep a calm frame's lines truly level and vertical; tilt only by intent, 10° or more, and
  only at Bold or Artistic.
- **Layers**: a foreground (flowers, rocks, a doorway, spray), a middle (the subject), a background (sea, hills,
  sky) give depth. Keep the foreground in the bottom third of the crop rather than cropping it away.
- **A frame within the frame** (an arch, a door, a window, branches) is kept whole or cut symmetrically; the
  subject sits inside it, not against its edge.
- **Negative space**: a small subject in a large calm area (open sea, sky, a white wall) works when the space is
  clean (no specks, no half objects) and lies in front of the gaze or motion. The subject sits on a power point or a
  golden point, never in the middle of the empty area.

## 5. Balance and weight
Visual weight grows with size, brightness, warmth, saturation, sharpness, contrast, faces and isolation. A heavy
side is balanced by something on the other side (a small bright or warm element can balance a large dark mass), or
the imbalance is the point and is pushed further, not left halfway. Odd numbers group better than even ones (three
boats, not two). Repetition (doors, chairs, windows, waves) makes rhythm; the one element that breaks the pattern
is the subject and goes on a power point.

## 6. Ratio and how much to keep
- Keep the native 3:2 unless the picture asks for another. 4:5 for portraits and the Instagram feed, 1:1 for
  symmetric and graphic subjects, 16:9 for a wide scene with an empty band (sky or sea) to lose, a panorama only for
  a truly horizontal subject. A ratio for one use (4:5, 9:16 for social) is a separate copy only when the user asks for
  it (standards seat 06).
- Keep 80 % of the area or more on a print candidate (standards, print crop); 60 % or more for the web. The cropped
  long edge never falls under the export size (`long_edge` 2048 on the web; print size in cm ÷ 2.54 × 300).
- A tighter crop (`scale` under 1) tells emotion, a wider one tells place: choose by what the set needs, and change
  scale between neighbours of a sequence (wide, medium, detail).

## 7. By kind of picture
- **Action on water** (kite, wing, surf): rider and kite whole, room of a third or more in front of the motion,
  horizon level on a third; rider low when the kite is high (standards seat 06, kite crop).
- **Portrait**: eyes on the upper third, room in front of the face, cuts between joints, the background's brightest
  area not behind the head; a seated or reclining figure sits on the lower third with its line (a leg, an arm)
  leading across the frame.
- **Architecture and the white towns**: either dead center and symmetric, or a strong diagonal from a corner;
  verticals straight first. A person in it is scale: small, on a power point, walking into the frame.
- **Alley and street**: the alley's vanishing point on a vertical third or on the exact center; walkers enter the
  frame, they do not leave it; bougainvillea or a doorway as the foreground layer.
- **Sea and landscape**: horizon on a third, one point of interest (a rock, a boat, a chapel) on a power point, a
  foreground layer when there is one.
- **Sunset**: the sun on a power point, never in the middle unless its reflection is the picture; horizon on the
  lower third; silhouettes clear of the edges and of each other.
- **Detail**: fill the frame with the detail, simple background, center or a third; nothing half in at the edges.

## 8. With the tools, in order
1. Geometry done (`set_upright`, level and verticals).
2. `get_preview` `guides: ["thirds", "golden"]`; read the subject's point and the horizon on `guides: ["grid"]`.
3. Choose the placement in section 2 and the ratio in section 6.
4. `set_crop` with `dry_run: true` (`subject`, `guide`, `space`, `ratio`, `horizon`, `horizonOn`, or `place`): read
   where the subject lands and how much of the frame is kept. Points are objects, `{"x": 0.42, "y": 0.66}`, read
   on the current preview (after a crop, on the cropped one: `ratio: "none"` first to start again from the raw).
   `scale` shrinks the largest crop that still fits the targets (1 = largest; a side shrinks by the scale, the area
   by its square: 0.95 keeps 90 %). With `subject` and `place` both given, the picture's edges already fix that
   crop, so scale 1 is usually right: work the edges out first (left, right, top, bottom as fractions), then the
   `place` that puts the subject there. Compare the pixel size the dry run reports.
   Read a horizon on two far points of a 1600 px preview, not by eye on the grid: the rocks of one frame looked level at
   900 px and were 0.54° off.
5. The same call without `dry_run`, with `preview: true`; look at the guides, then at the four edges one by one.
6. In an Autopilot run, write one line per frame in the journal: "composition: rider on the lower-right third,
   space left, edges clear, 86 % kept", or what was left and why.

## 9. Never
- Crop to hide what the edit should fix (a blown sky, a bad white balance).
- Center a subject that has a direction, or put the horizon a few percent off a third or the middle.
- Leave a crop "nearly" symmetric, "nearly" level or "nearly" on a power point: be exact, or clearly elsewhere.
- Cut a person at a joint, or let anything important graze an edge.
- Crop under the export size, or under 80 % of the area on a print candidate.

## 10. Self-review before calling it done
1. What is the picture about, in five words, and does the eye land there first?
2. Is the subject on a chosen place: a power point, a golden point, or the exact center?
3. Four edges: nothing cut at a joint, nothing grazing, no tangent, no bright patch, no half object?
4. Horizon level and verticals straight (or a tilt of 10° or more by intent)?
5. Do the lines lead in, does the space lie in front of the gaze or motion, does the frame balance?
6. Does the ratio suit the use, and is enough kept (80 % for print, the export size reached)?
