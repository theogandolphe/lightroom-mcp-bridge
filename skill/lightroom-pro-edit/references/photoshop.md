# Taking a photo to Photoshop

The bridge also drives Photoshop through its own plugin (tools `ps_…`), for the pixel work Lightroom cannot do. Same
rules as in Lightroom: nothing on screen is clicked, the user's files and layers are never painted on, every change is a
named history step that Ctrl+Z undoes. Numbers below come from the first real runs (Photoshop 27.10, 33 MP
raws).

## When a photo is worth the trip
Only for what Lightroom cannot do, a hero included: a concept that needs layers
(luminosity dodge and burn, a glow layer, a selection made of several), a wider frame, or a fill that failed at
1:1 in Lightroom. Being a hero is not a reason. Most photos stay in Lightroom, where every edit stays a setting of
the catalog photo. Propose the trip, say what Photoshop will do that Lightroom cannot, and wait for the user's yes
(in an Autopilot run it is your call): the result is a new, large file in the catalog. Never for what a mask, a
heal or `remove_dust` does: on the first full run 23 of 37 PSDs were made for one removal, and each one froze its
picture's grade in pixels.

**One edit, in one place.** The grade lives on the raw copy and is finished
there, to SKILL.md section 4a, before the export. Photoshop adds layers. Back in Lightroom the PSD gets output
only. A PSD shows empty Develop panels, Lens Corrections included, and that is right: the profile, the geometry
and the grade are in its pixels, and a second profile would correct twice. The report says what is baked in.

| Need | Lightroom first | Photoshop when |
|---|---|---|
| Remove something | `remove_dust`, `remove_spots`, `remove_distracting_people` (in the catalog, undoable) | The fill smears, many objects, a big object on a wall, sea or sky |
| Change the ratio | `set_crop` | The crop would cut the subject: `ps_extend` invents the missing strips (an altered version, on the user's word; never on a water frame: crop inside the raw or deliver 3:2) |
| Light one area | Masks, brush, local curves | Layered dodge and burn on a hero, a selection made of several (sky minus a building) |
| Color one area | Mask Saturation / Hue, `add_point_colors` | Selective color, a gradient map, a luminosity-blend curve |
| Grain, sharpening | Effects, Detail | A grain or sharpening layer the user can tune by opacity |

By level: Natural and Polished only for a removal or an extension; Editorial, Bold and Artistic for the light and
color work too. Photoshop cannot raise a level the user set: the bounds of the level table still apply to what you add.

## The round trip, in order
1. **Lightroom**: the whole edit first, on a virtual copy, until it passes SKILL.md section 4a: white balance,
   exposure, lens corrections, Upright, `denoise`, crop, curve, color, masks, and every removal Lightroom does
   cleanly. Once the PSD exists all of it is baked in: a change of grade afterwards is made on this copy and a new
   PSD exported, never laid on the PSD. Heal the sensor dust here (`remove_dust`, which searches again after its
   write): a PSD carries it, and `ps_extend` copies it into the new strip. Marks of the day on skin are healed here
   too (`remove_spots` heal): skin is never filled in Photoshop. Before the PSD export, set `Vignette amount` and
   `Grain amount` to 0 on the copy, whether or not the frame will be extended, and put them back on the PSD in
   Lightroom; write both values in the report, so nobody adds them twice.
2. **Export, beside the raw** (a PSD is a master and lives with its raw, as
   Lightroom's own Edit In does): `export_photos` with `format: "psd"`, `next_to_original: true`, full size,
   `bit_depth: 16`, `color_space: "ProPhotoRGB"`, `sharpen: "none"`. The file lands in the raw's folder as
   "<name>-Edit.psd" (from a virtual copy: "<name> - <copy name>.psd"), never over a file, already in the catalog
   and stacked on its raw. Photoshop opens and saves by path only under Pictures\Claude Exports and these masters
   the bridge wrote itself. Outside an Autopilot run, a file beside an original still needs their word; without it,
   export into a new folder named after the photo's file ("DSC02005 hero"), never after its catalog number.
3. **Photoshop**: `ps_status` (Photoshop open, plugin connected, the user not in a dialog), `ps_open` with the path, then
   the work below, `ps_save` (in place), `ps_close`.
4. **Back to Lightroom**: a master beside its raw is already in the catalog and in the raw's stack; `get_preview`
   `fresh: true` on it must show the Photoshop work (if Lightroom still shows the file as exported, say so). A
   PSD exported to a folder instead: `add_to_catalog` with the path (`dry_run` first); Lightroom stacks photos of
   one folder only, so put it and its source in a collection. In an Autopilot run the PSD takes its copy's place
   in the collections and the raw copy goes to "Sources". Then **output only** on the PSD: the vignette and grain held back, and the output crop. No curve, mixer,
   mask or second grade on it (on one real run, 37 PSDs were graded a second time, vignette and grain
   doubled on 12). `compare_photos` against the source; a 1:1 crop of every fill and extension shows the same
   grain, contrast and color. What was invented beyond dust is named in the report and in the copy name
   ("… altered"). Deliver from the PSD's photo with `export_photos` (SKILL.md section 10): Lightroom resizes, then
   output-sharpens.

A document the user opened themselves is worked on only when they name it (`ps_open` with `doc`). Their file is never saved
over: they save it themselves, or `ps_save` with a path writes a new file under Pictures\Claude Exports. A PSD of
theirs that sits in a photo folder is not a master the bridge wrote: it is never opened by path.

## Order of the work in Photoshop
Each tool puts its layers in the "Claude" group at the top, in three bands: removals at the bottom, adjustments in the
middle, finishing on top. Work in this order:

1. **Look**: `ps_get_preview` with `stats: true` and `regions` (faces, sky, the subject).
2. **Removals**: `ps_remove` on each object. `method: "content_aware"` (default, about 1 s) is clean on walls, sea, sky
   and sand. Beside a person keep the area off them and look at the mouth, the hairline, the collar and the hands at
   1:1 afterwards: it has copied hair and a collar into a fill. `method: "remove"` (Photoshop's Remove, about 15 s)
   follows the Remove Tool's Generative AI option: on Auto or On it may send the area to Adobe's cloud, use credits
   and invent detail (it changed a mouth on one portrait). Allowed without asking away from people; never on or against skin; report it with the engine that ran. With
   Generative AI Off its fill was rough. **Skin is never filled**, by either method.
   **Dust**: `ps_remove_dust` with `dry_run: true` first (about 5 s on 33 MP), then look at both images: the circles
   should sit on sky, haze or flat water. A circle on a face, fabric or a bird means stop and give `area` (the sky).
   Then the same call without `dry_run`: every spot goes in one fill. Run it again on a document made by `ps_extend`,
   which copies the dust into the new strip. Then one more `dry_run`: spots left out as a crowd next to the removed
   ones show now; one more pass if some are 3 levels deep or more, stop when the rest are about 2 (haze mottling).
   `sensitivity: "high"` also circles noise-level spots: only on request.
   **Wires and cables**: `ps_find_distractions` (about 30 s) lets Photoshop find and remove them by itself, without
   Generative AI, on its own layer "Claude – remove distractions (wires)". It returns each place it changed, boxed
   and at 1:1 before and after: judge every place (it also takes antennas and small fixtures on walls), and delete
   the layer with `ps_delete_layer` if a fill is wrong or it took something that belongs to the place. Run it
   before the hand removals, which then take only what it left. `kind: "people"` is not available yet.
3. **Selections**: `ps_select` saves named selections for the next tools: `kind` "subject" (5 to 28 s), "sky" (about
   4 s), "rectangle", "ellipse", "polygon", "luminosity" (highlights above
   `lower`, shadows below `upper`). `mode` "subtract" or "intersect" combines with the one saved under that name (sky
   minus a building). Read the coverage it reports and the red overlay before using it. After removals, "subject"
   and "sky" look at the photo with Claude's patches, so a removed object leaves no hole in the selection.
4. **Adjustments**: `ps_add_adjustment`, one layer per job, named for its job, limited to a selection, with `feather`
   for a soft edge. A sky deepened with curves `[[0, 0], [128, 108], [255, 245]]` in luminosity blend kept its color
   and left the faces untouched.
5. **Dodge and burn**: `ps_dodge_burn`, up to 8 areas in one call, amount +30 to +50 on a face in shade, −20 to −40 on
   a bright edge or the bottom of the frame. The default feather (a fifth of the area) gives a falloff nobody sees.
   The layers are made in luminosity blend (the default; `blend: "normal"` or `ps_set_layer` changes it): in normal blend a curve
   also moves saturation, and a dodged face goes pale or a burned sky goes loud. **A face is never dodged alone**:
   one area (or one saved selection) holds the face, the neck and the arms of the person, at one amount, and the
   `ps_get_preview` after it names face, neck and arm regions. A face washed out of its body (cheek 19 % against
   an arm at 41 %) is the failure this rule exists for.
6. **Extend** (only if a ratio is asked): `ps_extend` makes a new, flattened document; the source stays as it is. Do it
   after the rest, then finish the new document, and save it with `ps_save` and a path in the same folder.
7. **Finish last**, and only for a reason seen at 1:1: `ps_finish` with `sharpen` sharpens the whole frame (it takes
   no selection yet), on top of the raw's capture sharpening and before Lightroom's output sharpening. Use it when
   the subject needs it, at a low amount, never for a web size and not on a file from ISO 1600 (it sharpens the
   noise in skin and sea). `grain` only after `ps_extend`, to match the new strip; the frame's grain stays in Lightroom. Sharpening bakes everything below it: run it again
   after any later change. Give `zoom` on the subject (the eyes): the default, the middle of the frame, may fall on a
   blurred background.

Change a layer's strength afterwards with `ps_set_layer` (opacity, blend, visibility); `ps_delete_layer` takes one
away; `ps_list_layers` shows them all; `ps_delete_selection` removes a saved selection.

## Judging
- Every tool returns before / after. Next to a darker sky the faces **look** darker even when they did not change:
  measure with `ps_get_preview` `regions` (or `before: true`) before calling it a leak.
- Check every removal on its zoom: an area that misses part of the object leaves a piece of it; an area that touches
  the subject takes some of it (a strand of hair). Keep areas off the subject, and include shadows and reflections.
- Removals vary from run to run: if one fails, `ps_delete_layer` and try again with a larger area or the other method.
  A large object at the frame edge (a boat cut by the frame) needs a look at a 2560 px render of the area: the fill
  can leave a patch of the wrong texture (sky inside a hill) or a remnant on the horizon; one small fill each fixes them.
- Dust is faint (2 to 14 levels) and hides in the corners the vignette darkens: judge the sky at 100 % or with local
  contrast, not on the preview (the second image of `ps_remove_dust` is that view). Remove many spots in **one**
  selection and one fill, as `ps_remove_dust` does, or a fill can copy one spot into another. It leaves dark areas
  (below about a quarter of white), texture and crowds of spots alone: dust there does not show.
- "Claude – sharpen" is an opaque copy of everything below it: hiding a layer under it shows no change. To compare a
  removal or an adjustment, hide the sharpen layer first; run `ps_finish` again after any change below it.

## Files
A 33 MP photo at 16 bits is about 200 MB per full pixel layer before compression. Sharpening and grain are full
layers; removals keep only their patch; adjustment layers weigh almost nothing. Past 2 GB, `ps_save` writes a PSB.
The first hero round trip (33 MP, ProPhoto, 16 bit) gave a 512 MB source PSD with 8 layers and a 795 MB 16:9 PSD.
Name the folder after the photo's file and the step ("DSC02006 hero"; a catalog number means nothing to a reader),
in plain ASCII, never over an existing file.

## Report
The document and its path, each layer by name ("Claude – remove walkers left", "Claude – deepen sky") with what it
does, the history steps ("Claude – …"), what used Adobe's cloud (or that nothing did), the file size, and in
Lightroom the new photo's #number and the collection it is in. Say what the PSD has baked in (the copy it came from,
its base preset, the lens profile, Upright, the vignette and grain held back), so that its empty Develop panels
explain themselves, and where its raw copy is. The user removes a layer with Ctrl+Z, in the Layers panel, or by asking
you (`ps_delete_layer`).
