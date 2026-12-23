# Autopilot: a whole shoot, hands-off

The user names a shoot (a folder on disk, a catalog folder, a collection, a day) and asks for it to be done: "run this
shoot", "do the Lisbon folder", "edit my travel catalog". One sentence in, one go on the pilot, one review at the
end. You choose the frames, rank them, finish a pilot of six to eight and show it, then edit the
rest by tier, take the best to Photoshop, name, order and export them, and report once. Every other stop of the
normal method becomes a line of that report. Outside such a request (one photo, a question, "ask me first") the
normal rules of SKILL.md hold.

**The order is the method** (a first full run once delivered before it
had finished). Cull → copies with their as-shot snapshot → the pilot, shown, and their go → each raw copy finished in
one pass (geometry, crop, dust, removals, grade, masks, section 4a, `review_photos`) → heroes picked, Photoshop for
the pictures that need it → series check → sequence → "Final" snapshot → export.
The snapshot and the export are the last two writes on a photo. Nothing is exported with something open, and no
pass runs over the set after the delivery.

**The method is frozen during a run.** The skill as it stands at stage 0 is the method of the
whole run, for every agent. What the run teaches (a check that misfires, a better mask, a cheaper step) goes to a
"for next time" list: `run_journal` section "lessons" when it is found (the lesson and the photo that taught it),
and the report. It never goes into this run's photos once they are past the pilot. The one exception is a change
the user asks for during the run: it applies to the photos not yet finished (the journal's "decisions" says from which
photo on, and every agent's brief carries it); a finished photo is changed only when they name it.

## What Autopilot changes, and what it never does
Autopilot may, without asking:

| Normal rule | In Autopilot |
|---|---|
| Stars and labels are proposed, then confirmed | Written by the convention of stage 3, on photos that have none |
| 3–4 test photos and one reference per scene approved first | The pilot (stage 4c): six to eight photos, one per main light or scene group, finished and shown with before / after; the rest starts on their "go" or after their one correction, which applies to the whole run. No other approval: the end review replaces them |
| The creative level is never raised | An empty field takes the level of its tier; a level they set still wins |
| Photoshop only on their yes | Only for what Lightroom cannot do, a hero included: a concept that needs layers, or a fill that fails at 1:1 in Lightroom. Your call, photo by photo, once its raw copy is finished (stage 6) |
| A file beside an original only on their word | A PSD master is written beside its raw and stacked on it (stage 6). Nothing else goes into a photo folder |
| Export only when they ask | The publish set and the heroes, into the run's delivery folder (stage 8) |
| Photos are added to the catalog on request | The folder they named is added in place; a backup is requested past 50 photos |
| Distractions | Removed on every select as the retouch rule of `standards.md` says ("Where the seats meet"), and listed in the report; a wider frame (`ps_extend`) stays an "… altered" copy beside the main one |

Never, even here: edit a master (virtual copies only); set or clear a flag; delete or rename a file on disk; remove
a photo from the catalog before their yes at the review; write a map position (Generative AI is allowed
for removals, each fill checked at 1:1 and reported); touch their own collections, keywords or presets; overwrite a star, a label or a level they set.

## The brief: defaults, no question
Their first sentence overrides any of these; what they did not say takes the default, and the report says which
defaults were used.
- **Purpose**: every select edited and kept in the catalog; an album that is the **Story**, one frame per moment
  of the selects (both, from one set); a publish set of about 12 (one select in five when there are under 60),
  and as heroes the best of the shoot: the top of the selects ranked on feeling, poetry and moment, angle or idea
  (seat 09 of `references/standards.md`), about one in ten and at least 3, whether or not they reach a
  professional's level.
- **Files**: the publish set and the heroes for the web (`long_edge` 2048, quality 85, sRGB, copyright only,
  location removed), the heroes also at full size with `sharpen: "none"`, and beside each hero's full-size file its
  **uncropped 3:2** (or at least 85 % of it) for a layout. **One ratio per carousel**:
  the publish set is exported 4:5 at 1350 px from a copy named "<shoot> - 4x5" (`set_crop` `ratio: "4:5"`, the
  subject kept by thirds; the main copy keeps its crop); the report counts the ratios of the sequence.
- **Copyright**: an empty copyright field exports as nothing ("copyright only" then writes no name at all). The
  run reads it at the start and says so; the user's metadata preset is applied without asking when `list_metadata_presets` shows exactly one preset with a copyright line and the field is empty on the delivered copies; two or more such presets, or a field that already holds a name, and they are asked.
- **Their own first pass**: when the photos hold picks or stars of theirs, cull inside them and their bursts only, and
  say so.
- **People**: everybody may be published; the report lists the frames with children or strangers close up.

## Stages
Write the journal after every stage and every few photos (`run_journal`: "log" one line, "merge" the photo into
its section). When a conversation resumes or was summarized, `run_journal` "start" with the same name comes first:
it says where the run stands. Never redo a stage the journal shows as done.

**0. Start.** `lr_status`. `run_journal` "start" (the name: the shoot and its date, "Coast 31-07"; the brief as they
gave it plus the defaults). Tell them once not to touch Lightroom until the report. A folder that is not in the
catalog: `add_to_catalog` (`dry_run`, then for real). More than 50 photos: `request_catalog_backup`, and say that
Lightroom will offer it when they next quit.
- **Copyright, in that first message**: `list_metadata_presets`, then `apply_metadata_preset` with `dry_run: true`
  on a few of the photos shows the copyright and creator they hold now and writes nothing. Empty: tell them the
  files will leave without their name unless they say "apply my preset"; the run goes on either way.
- **Conventions of the shoot, written once in the brief**: what happens to far riders, buoys, boats and beach
  signs (default: they are part of the session and stay; clutter at an edge goes), which body and which days are
  in the shoot. Every agent reads them; nobody decides them per frame.

**1. Cull.** `cull_photos` with the run name and the source (up to 2000 frames a call: one folder or one day at a
time; "still measuring" means call again). It gives the beats, the moments, two finalists per moment, the frames
out at the gates, the focus doubts and the look-alikes; it never judges a picture. Then the eye, on the finalists
only: `get_contact_sheet` `fast: true`, 24 at a time, in the order given.
- One frame per moment (two when they say different things). Both finalists fail by eye (subject cut by the frame
  with no crop room, eyes closed, a merger, the weaker gesture): look at the frames "behind" before dropping the
  moment.
- A focus doubt, and every frame headed for the publish set: `get_preview` `zoom` on the critical point before it
  is kept.
- One frame per group of look-alikes, and no twins in the set (section 8a, steps 4 and 5).
- **Inside their picks too.** Their first pass says what they liked, not what is delivered. A pick that is the twin or
  the weaker duplicate of another is a runner-up, with its reason; frames of one moment that are each great all
  stay selects (the selects are all the great photos), and the Story of stage 7 shows one of
  them. A runner-up is not a select: it lives in
  "Runners-up", is listed in the report, is edited only on their word (a swap, "swap #… for #…", or "edit the runners-up too"), and is
  never exported with the selects.
- **Where the cull's ranking and their pick disagree** (they picked the frame `cull_photos` ranks second in its
  moment): both at 1:1 on the critical point (`get_preview` `zoom`), both verdicts in the journal. Their pick stays
  unless the other is plainly sharper; close is a yellow label.
- **Read what is written in the frame**: a plaque, an inscription, a sign. People at leisure on a memorial, a
  grave, a shrine or behind a no-entry sign is a question of meaning, not of craft: yellow, the first question of
  the report, and neither a hero nor a publish frame until they answer (the default: out of the posting sequence and the heroes, the edited copy kept in the catalog).
- Every frame not kept gets one reason from this list: out of focus, misfire, burnt out, subject cut, burst
  duplicate of #…, look-alike of #…, eyes closed, weaker gesture, says nothing the set needs.
Journal: section "selection", one entry per frame id (select, runner-up or reject, its reason, its moment), and
the ratio (selects per 100 frames; 10 to 20 is usual for travel, and the report says where this shoot stands).

**2. Rank.** Score every select by eye, 1 to 5 each: the moment, the light, the composition, the technique (seat
09 of `references/standards.md` has the targets). Heroes are scored apart on feeling, poetry and moment, angle or idea
(seat 09), after editing: the scores rank the selects and the heroes are the top of the ranking; a clean, pretty
frame ranks low. Tiers, best first: **heroes**, **publish set** (the heroes are
part of it; cover the shot types of section 8a, step 5), **selects** (everything kept). Sequence the publish set
(section 8a, step 7). Journal: sections "tiers" and "sequence".

**3. Marks and collections.** One meaning per mark for the whole run, written on the version that is delivered
(the PSD, not the raw copy behind it). Stars on photos that have none: 5 hero, 4 publish set, 3 select, 1
runner-up; a reject gets no star; when a tier changes later (the heroes are picked after the edit), the stars the
run wrote change with it. Labels where there is none: yellow = their call (a coin toss, or a question of meaning),
red = has a Photoshop version, purple = delivered. `create_collection` in a set named after the run: "1 Selects",
"1b Story" (stage 7), "2 Publish set", "3 Heroes" (the delivered versions, added as they are finished), "3b Hero versions", "Runners-up", "Rejects" (the
masters, so they can look before they go) and "Sources" (the raw copy behind each PSD, so the settings that made it
stay one click away). A virtual copy inherits its master's flag: the report says that their first pass is now the
flagged master photos (Library filter, Attribute, Kind).

**4. Copies, names and the as-shot state.** Lightroom lets the bridge neither rename a raw file nor set a custom
order. One naming rule, for copies, folders and files:
- **A copy name says the shoot and the role, never a position**, in plain ASCII (letters, digits, space, hyphen;
  Lightroom writes it into the exported file name): "Coast 31-07 - select", "Coast 31-07 - hero",
  "Coast 31-07 - hero - Lit Monolith" for a variation that is kept, "… - altered" for a wider frame. A role that
  changes renames the copy (`set_photo_text`, copy name).
- **The order lives in two places only**: the exported file names (`sequence_name`: Coast-01.jpg, Coast-02.jpg… in
  the order of the ids given) and the sequence table of the report. A new sequence then changes no copy name, and
  no name can contradict a file.
- **Before the first edit of a copy**: `create_virtual_copy`, `reset_settings` `all: true`, then `create_snapshot`
  "Claude - 0 as shot - <copy name>". A master that carries an edit of theirs gets `create_snapshot`
  "Claude - 0 as you left it - <copy name>" before the reset. A master shares its snapshot list with its copies, so
  every snapshot the run names ends with the copy name. This snapshot is how they see a before / after (stage 9).
- Folder names are ASCII too, dates as 2026-07-31. Captions and titles are proposed in the report and written only
  on their word.

**4b. Denoise first.** As soon as the copies exist, read their ISO (`get_photo_info`) and start `denoise` on every
copy at ISO 3200 or more, and on a lower one whose shadows will be lifted a lot (amount 30 up to ISO 3200, 40 to
6400, 45 above; then Luminance noise reduction 0, checked at 1:1). Meanwhile `map_dust` over all the raw copies of
the shoot (one call; it answers "still mapping" on a large set: call again), so every editor's `remove_dust` heals
what the dust map of its day confirms. It takes 15 seconds to 4 minutes a photo and
holds only Lightroom's Develop module: start them all at once, heroes first (they wait in line, up to 12), and edit
the other copies meanwhile; only AI masks, removals and other Denoise wait behind it. A copy that needs Denoise is edited only after
it: its masks and its sharpening are judged on the denoised image.

**4c. The pilot: six to eight photos, then their go.** Before the rest of the album, six to eight
selects, one per main light or scene group (the beats of the cull, then the eye: midday water, low sun, open shade,
an interior, a portrait), are finished and shown. They are the references of stage 5 when possible: a group's pilot
photo is its reference. Fewer than six groups: add publish-set frames of the largest groups (one with a person, one
with a removal, when the shoot has them); more than eight: the eight largest groups, and the others get their
reference after the go. Each is finished as stage 5 says (Denoise first where it needs it), every panel, section
4a, its record written and `review_photos` with `run` last. Then one message to them, and the run waits: per photo a
`compare_photos` image against its master (`against: "master"`) and one line (what the picture is about, what the
edit did, what is open), then the defaults that shape the look (base preset, level, ratio). The rest of the album
starts only on their "go", or after their one correction: it is applied to the pilot photos (`review_photos` again),
written in the journal's "decisions" and in every agent's brief, and holds for the whole run; the run goes on
without a second stop. Silence is not a go; while they look, only Denoise and `map_dust` go on. Journal: section
"pilot" (the ids, their groups, their answer). The pilot photos take their Final and their export with the others
(stage 8).

**5. Edit by tier, each raw copy finished.** The publish set first: it is what they will look at. **One pass per
photo**: whoever edits a frame also retouches it before leaving it, in this order: geometry, crop, dust
(`remove_dust`; with a person in the frame `dry_run: true` first, and a circle on skin goes in its skip list),
the distractions of the retouch rule of `standards.md`, tone and color, masks, the 1:1 check, section 4a. No
second pass over the set, and no dust pass after it. The 1:1 verdict names the critical point it looked at (the
rider's face, the nearer eye, the lettering) and what it saw there: "sharp" without a point is not a verdict, and
a frame soft on its critical point is mood or B-roll, never a hero, an opener or a closer. Nothing is left "for Photoshop" unless the
photo goes to Photoshop in this run; what cannot be fixed is written as open.

**A reference per light group first** (a reference is where a group starts; "every
select, every panel" is how each photo ends). Group the selects by scene and light (the beats of the cull, then
the eye: midday water, low sun, open shade, an interior). In each group finish one frame fully, to section 4a:
the reference. `sync_settings` its look groups to the other frames of the group as their start, in place of the
bare preset; then every photo is finished on its own, every panel decided for that picture. A setting left as the
reference set it needs its reason in the journal, as one left as the preset does; a reference synced and left is
not an edit. The pilot's photos are the first references (stage 4c); any other reference is finished before the
agents start on the rest of its group. Journal:
"references" (the group, its reference, its members).

| Tier | Level when the field is empty | Work |
|---|---|---|
| Selects | Polished | The full method on each photo, every panel decided for that picture (SKILL.md section 4, rows 1–15: lens profile and chromatic aberration with a matched profile, transform, crop, white balance, tone, tone curve, color mixer, color grading, calibration, masks, detail, effects), section 4a in full, zoom checks. The base preset is where a photo starts, never where it ends: a curve, grade or calibration left as the preset set it is a skipped step unless the journal says why it fits this picture. A group of one scene and light shares its reference as the starting point (above), never as the edit |
| Publish set | Polished | The full method on each photo (sections 2–5, masks made and measured per photo), section 4a in full, zoom checks |
| Heroes | Editorial (`set_photo_style` on the copy, never on the master) | Publish-set work, then one sentence in the journal on what the picture is about and what the edit does for it; one hero per subject per light; where the light allows it, one light recipe of seat 08 of `standards.md` (Backlit Bloom, Painted Side Light, Lit Monolith, Layered Haze), so that a hero is taken further than a select, and the report gives it against its select in figures (`compare_photos`). `create_variations` with two or three looks that say different things (a black and white when the frame carries one): a variation shown to them is finished to the same checks as the main version and goes in "3b Hero versions", or it is not kept as a proposal. Then Photoshop only when the concept needs layers or a fill fails at 1:1 (stage 6) |

**Geometry before color, on every publish and hero frame** (a bell tower once went out 1–2° off because the
step was skipped). `get_preview` `guides: ["grid"]`, then read the lines: walls, posts, door and arch edges, the
horizon or the far waterline. A rotation (all verticals lean the same way) takes `set_upright` `level`; walls that
converge (shot from below) take `vertical`, then check the top edge: vertical stretches the frame and can push a
cross or a roof against it, and level alone is kept if it does. A symmetric subject (an arch, a door, a dome) gets
its axis on the middle of the frame within 2 % (`set_crop` `place`). A subject cut by the frame edge at capture
stays cut: widening it is `ps_extend`, an altered version. Then the composition, by `references/composition.md`
(placement, the four edges, lines, balance, ratio; its section 10 answered). Write both per frame in the journal
("level: rotation 1.5° fixed", "composition: rider on the lower-right third, space left, edges clear, 86 % kept");
a frame not measured is not done. Selects get the geometry and the edges; publish frames and heroes get it all.

After each photo: `run_journal` "photo" (the copy's id, and in "value" the fields), one record per photo: the
master id, "copy" (its name), the tier, the preset it started from in **"preset"** ("none" for none; `apply_preset`
and `edit_photo` are noted by the server), each Develop panel with what was changed and why or why it was left
(**"panels"**: one line per panel left at rest or as the starting preset set it, the line saying why its values fit
this picture, keyed lens, transform, crop, toneCurve, colorMixer, colorGrading, calibration, effects; the transform
line says how the horizon or verticals were measured; a PSD names its raw copy in **"source"**: `create_snapshot`
with `run` takes no Final while a line is missing),
"removed" (a list of {what, share, method, generative}: what it lost beyond dust), "concept" for a hero (its
sentence), and the four fields the gate reads: "dust" (the result of the search), "verdict" (the critical point and
what was seen there at 1:1), "review" (section 4a) and **"open"**: what failed section 4a or a fill and was left,
with the reason, and what waits for them. An empty open list is written as `[]`: a list never written is not
"nothing open". The answer says whether the photo is held back and why. That record is the delivery gate of stage 8.
The last step on a photo, after its last Develop write: `review_photos` with `run` (up to 8 photos in one render
pass). The server measures the whole-frame checks, the gamut when its trigger holds and the tilt, and writes them in
the record as "measured", the review of those exact settings; the 1:1 verdict and the reasons stay yours. A horizon
0.5° or more off level (in a frame without uprights), or uprights leaning 1° or more, is straightened and reviewed
again, or "panels.transform"
names the line and its figure ("flag pole leaning 4.3° by itself; sea horizon at 0.1°"). Any Develop write after
it needs a new `review_photos`.

**6. Heroes, and Photoshop after the raw copy is finished.** Pick the heroes on the edited selects (stage 2).
Photoshop (section 11, `references/photoshop.md`), without asking, **only for what Lightroom cannot do, a hero
included**, and only on a raw copy that passed section 4a: a removal whose fill failed
at 1:1 in Lightroom (on a person's outline, on texture), layered dodge and burn in luminosity, a glow layer, a
selection made of several (dust found on a PSD goes with `ps_remove_dust`). Never for a burn or a sharpening Lightroom does, and never for one removal a heal or
a fill does: that photo stays a raw copy (23 of the 37 PSDs of the first run were made for one removal). Beside a person the fill is content-aware and stops short of them (mouth, hairline, collar and
hands seen at 1:1 after it); Photoshop's Remove (`method: "remove"`) follows their Remove tool's Generative AI
setting and may invent: never on or against skin, and reported with the engine that ran. Only a wider frame with
`ps_extend` goes on a second document saved as "… altered", and the report says what it added and its share of
the frame. **The PSD is a master beside its raw**: `export_photos` with
`format: "psd"`, `next_to_original: true`, `bit_depth: 16`, `color_space: "ProPhotoRGB"`, `sharpen: "none"`
writes it into the raw's folder ("<name>-Edit.psd"; from a copy "<name> - <copy name>.psd"), adds it to the
catalog and stacks it on its raw in the same step; `ps_open` takes that path and `ps_save` saves it in place (no
`add_to_catalog`). After the save, `get_preview` `fresh: true` of the PSD's photo must show the Photoshop work;
if Lightroom still shows the file as exported, say so in the report. An "… altered" second document goes in
"_work" of the delivery folder. Each finished PSD, then: **output only** in Lightroom (the output crop,
the vignette and grain held back for the PSD export): no curve, mixer, mask or new grade on a PSD (the server
refuses a Develop write on a PSD or TIFF that touches more than the crop, the vignette and the grain). It takes its
copy's place in the run's collections ("3 Heroes" for a hero), its raw copy goes to "Sources", and the journal
says what the PSD has baked in (the copy it came from, the base, the lens profile, Upright). Its record names the
raw copy in "source" and, after its output write, gets its own `review_photos` with `run`. A grade that must
change after Photoshop is changed on the raw copy and the PSD is made again.

**7. Series, then the sequence.** After the last Develop write of the set: `get_series_report` per day and on the
publish set; an outlier is fixed on its raw copy or named in the report. Then cut the sequence again, now that the
heroes are known (section 8a, steps 5 and 7): a carousel holds 20 frames at most and the brief says about 12; one
subject class (open-water riders, doors, alley walks) at most one frame in eight unless the shoot is about it; no
two frames of one beat or of one person side by side; the opener and the closer sharp at 1:1 on their critical
point. Journal: "sequence", replaced whole. Then the **Story**: from the selects, one frame per moment (the
best-ranked; two when they say different things), in the order of the days; collection "1b Story", journal
"story". "1 Selects" keeps every select.

**8. Freeze, then export.** The gate, per photo, from its journal record: nothing open, a dust result, a 1:1
verdict, section 4a recorded, every panel set or its reason in "panels" (at rest or as the preset alike), AI masks
current (`list_masks`), and a measured review of its present settings (`review_photos` with `run`, its tilt
straightened or answered). A photo that fails is held back and listed; it is
not exported "for now". The server holds the gate: the Final is `create_snapshot` with `run` (it records the
settings of that moment, and takes none without the reasons and the measured review), and every delivery is
`export_photos` with the same `run`, which exports nothing while one photo has something open, a field missing, no
measured review of its present settings or a Develop write made after its Final, and names each one with its
reason and the ids that are ready. An outlier fixed at stage 7 is reviewed again before its Final. Export the ready ones alone only after writing the others as held back; a
working or test export goes without `run`. **Disclosure, before the Final**: `set_keywords` "Retouched –
objects removed" on every delivered photo that lost more than dust and "Generative fill" on every one that
carries a generative fill; when the run creates these two keywords it turns their export off
(`update_keyword`, `include_on_export: false`), so nothing travels in the files and no caption says it. The edit
log (file, copy, what was removed, its share of the frame, the method, generative or not) is written by
`build_delivery` from the "removed" of each record. Then, as the last two writes: `create_snapshot` "Claude - Final <run> - <copy name>" and
`export_photos`. A write on a photo after its Final means a new Final and a new export of that photo: say so, never
leave files that differ from the catalog. Purple label on what is delivered.
- **One delivery folder per run**: every export of the run takes the same `parent`, the full path of a new folder
  "<run> - delivery <date>" under Pictures\Claude Exports, and a `folder` inside it: "1 Story" (the album: the
  Story, in its order; "1b All selects" only when they ask for every select as a file), "2 Publish" (ids in
  sequence, `sequence_name`), "3 Heroes" (full size, `sharpen: "none"`), "_work" for an "… altered" document.
  The PSD masters are beside their raws, not here. Test and probe exports never go under it.
- **Read the answer**: `export_photos` names the photos whose copyright field is empty; `require_copyright: true`
  refuses a delivery that has one, once they have said which preset to apply. Check sizes and counts against the
  sequence.
- A new delivery of the same shoot is a new dated folder; the report lists the older ones as superseded. The bridge
  never moves or deletes them: the user does.
`show_in_lightroom` on "2 Publish set".

**9. Report, and the one question.** First `build_delivery` (the run, the delivery folder): it writes README.txt,
contact-sheet.jpg and EDIT-LOG.csv there from the journal (the photo records, and the sections "sequence",
"counts" and "decisions": write them before), and never replaces a file. Then one message, written so that they can read it cold a month later:
- **what is final and where**: the delivery folder and its subfolders, the collections, the label and star legend;
- **how to see a before / after**: on a virtual copy, Develop > Snapshots, right-click "Claude - 0 as shot - …",
  Copy Snapshot Settings to Before, then `\` shows as shot against final (the bridge cannot set Lightroom's Before
  state). A PSD's Before is the file as imported and its Lens Corrections panel is empty, which is right: its raw
  copy is in "Sources" (`show_in_lightroom` with `view: "compare"` puts the two side by side), and the report says
  what each PSD has baked in. Send a `compare_photos` image for every hero and every frame that lost more than dust;
- **what is open**: the user's decisions first (meaning, coin tosses), then every photo held back with its reason, then
  what was left and why. Nothing known is left out of this list;
- the sequence as a table (frame, file name, beat, why it is there), then the heroes with their sentence, their variations and what is altered;
- a color kept outside sRGB on purpose (a product color inside the 6-point rule), named with its share;
- counts: frames, moments, selects, rejects by reason; the coin tosses (yellow) with their runner-up, so a swap is
  one sentence from them ("swap #… for #…": edit the runner-up at the same tier);
- what each photo lost beyond dust (how many, and how many fills were generative), the people list (faces left
  outside the skin targets, and why), captions proposed for the publish set;
- **for next time**: the journal's "lessons", each with the photo that taught it (none was applied to this run's
  photos past the pilot), and their correction on the pilot if they gave one;
- the defaults used, and how to undo (the copies and the collection set are all the run added;
  `remove_from_catalog` takes them out on their word);
- then the only question of the run: "Remove the N rejects from the catalog? The files stay on disk." On their yes:
  `remove_from_catalog` (`dry_run`, read the list, then for real, with `masters: true` for the frames they just
  approved). A reject that has virtual copies or edits of theirs is never on that list. The copies the run no longer
  needs (duplicates from a retry, variations not kept, copies of an earlier base) are listed beside it, as a
  second line of the same question: they leave the catalog only on the user's yes.

## Speed, at the same quality
Measured on a first full run (149 selects took a night): Lightroom was busy a third of
the time: the time goes into calls and looks, so make fewer of them, never fewer checks.
- **One pass per photo** (stage 5) and **Denoise first** (stage 4b).
- **One Photoshop trip per photo, after its raw copy is finished**: its removals and, for a hero, its finishing go
  in the same export. Before it, try Lightroom once; an object on a person's outline or on texture goes straight to
  Photoshop (under Upright `remove_dust` aims exactly, and `remove_spots` with `verify: true` says where a spot
  landed). A photo is never sent for what a mask or a heal does.
- **Size the look to the question**: `get_preview` `size` 1000 for tone and color, `zoom` only for eyes, edges and
  fills. The last write of a stage carries `"preview": true`; a photo that did not change is not rendered again: the
  server gives back the render it kept (the answer says so), and `fresh: true` renders again after a change made by
  hand in Lightroom.
- **One call for the base edit**: `edit_photo` takes the preset, Upright, crop (ratio, angle and scale only with
  Upright), settings and up to four masks in that order, each its own history step, and returns one render with its
  figures and regions. Landscape masks (a minute each) stay separate `create_mask` calls.
- **Dust by the map**: `map_dust` once over the shoot's raw copies (stage 4b), then `remove_dust` on each frame
  heals in one write the specks the dust map confirms (aimed exactly even under Upright and the lens profile) and
  searches again: no corner zooms, no test spots. The finder alone takes plaster, pavement, fabric and skin for dust
  (on one real run it healed 73 plaster marks on one wall and one spot on a thigh); the map leaves them grey,
  because real dust comes back at the same place on the sensor on other frames of the day and a wall does not. Grey
  circles on a clean sky are real dust the map could not confirm (the other frames had sea or hills there): call
  again with `area` on that sky. Only what it reports red or orange, and hairs or curls, go to `remove_spots`.
- **Spots checked by the server**: `remove_spots` with `verify: true` says where each spot landed against where it
  was aimed and how much of the object is left, and shows 1:1 crops of the doubtful fills only. A spot reported off
  or left is moved or sent to Photoshop; the others need no zoom of their own.
- **Never fewer panels**: speed comes from fewer calls and cheaper
  looks, never from skipped panels or a preset left as the edit. Every select gets its own curve, grade, calibration
  check, transform decision and masks; when time is short, say so and ask instead of thinning the edit.
- **One call to read a photo**: `inspect_photo` returns the render, its figures and checks, every Develop panel
  with what is set in it or "nothing set" (lens profile matched or not, chromatic aberration, Upright, crop), with
  `preset` what is the photo's own against the preset it started from, its masks and its brief. Start a photo with
  it and end with it: a verdict panel that reads "nothing set" or "as the preset" is decided now, or the report
  says why it stays. `inspect_photos` does the same for up to 8 photos in one render pass (about 1.1 s a photo at
  1000 px, three times cheaper than one by one): read a scene before editing it, review a batch after it.
- **Work in parallel by ownership** when sub-agents are available: each owns its photos from edit to journal
  entry, with a written brief and ids that do not overlap. Lightroom runs their commands side by side (plugin 0.11:
  reads at once, four renders, two write blocks; `lr_status` shows what runs and what waits): reads never wait,
  so many agents hold on tone, color, crop, curve, grade and gradient or luminance masks (measured: six agents
  each did a full read, edit, mask and review pass on their own photo in about 14 s, against 33–39 s one command
  at a time; renders run four at a time, so past about twelve agents they mostly wait for renders). One thing
  stays single: the Develop module. AI masks, Denoise, removals, restored snapshots and new virtual copies take
  turns, so make the virtual copies and start Denoise before the agents begin, and give AI masks and removals to
  the photos that need them, not to every frame. `denoise` no longer refuses a second photo: start them all (up to
  12 wait in line, heroes first) and edit other frames meanwhile. Three to four agents on Photoshop. If `lr_status`
  says the plugin still runs commands one at a time (not reloaded since the update), stay at seven.
- **A wrong write is undone, not covered**: a misplaced spot, a mask that leaks or a slider gone too far goes back
  with `undo_last_write` on that photo (dry run first; one step is one tool call, up to five). It is per photo, so
  it is safe while the other agents write, and it refuses when the photo was changed since. `reset_settings` cannot
  remove spots, and `restore_snapshot` loses every edit since the session's first change: use them only when the
  undo says it cannot (Denoise, a people or reflection removal, a write older than its record). Never add spots
  over a bad spot.
- **Wires**: a heal chain along a wire leaves a ghost; clone from the sky beside it at the same height, or send it
  to Photoshop. A fill under a luminance or color range mask shows as a paler patch (`list_masks` first).

## Size
A shoot of several hundred frames outlasts one conversation: the journal is the memory. Cull one folder or day at a
time; finish the publish set and the heroes of the whole shoot before the selects; after every stage the journal
must be enough for another session to continue. A run that will not finish in its time delivers fewer photos,
finished, and lists the rest as not done: it never delivers the whole set half checked.
