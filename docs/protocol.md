# Server ⇄ plugin protocol

Transport: TCP on `127.0.0.1`, two one-way `LrSocket` sockets, one JSON object per line (`\n`).

| Port (default) | Plugin side | Direction | Content |
|---|---|---|---|
| 47621 | `mode = "receive"` | server → plugin | commands |
| 47622 | `mode = "send"` | plugin → server | responses and events |

The plugin listens, the server connects (first to the command port, then to the response port).
The server ignores any data received on the command port (possible acknowledgements from `LrSocket`).

## Discovery

On startup, the plugin writes `%USERPROFILE%\.claude-lightroom-bridge\bridge.json`:

```json
{
  "protocol": 1,
  "receivePort": 47621,
  "sendPort": 47622,
  "token": "…64 hex characters…",
  "pluginVersion": "0.8.0",
  "lrVersion": "15.6",
  "startedAt": "2026-12-01T18:00:00Z",
  "running": true
}
```

When the bridge stops, `running` becomes `false` (the ports may then be missing). The server rereads this file
on every connection attempt, and a second time 150 ms later if it is unreadable (rewrite in progress).
The plugin always writes to the home folder (`LrPathUtils.getStandardFilePath('home')`);
the `CLB_HOME` environment variable only changes the folder read by the server (tests).

If the default ports are taken (3 failures), the plugin falls back to ports chosen by the system
and publishes the actual ports in `bridge.json`.

## Messages

Command (server → plugin):

```json
{"type":"cmd","id":"c-12","name":"status","token":"…","session":"s-…","payload":{}}
```

Response (plugin → server), same `id`:

```json
{"type":"res","id":"c-12","ok":true,"result":{}}
{"type":"res","id":"c-12","ok":false,"error":{"code":"NOT_FOUND","message":"…","recoverable":true}}
```

Event (plugin → server, no `id`):

```json
{"type":"evt","name":"log","payload":{}}
```

Encoding details:
- `result` is always an object. The plugin's JSON (rxi/json.lua) encodes an empty Lua table as `[]`:
  the server translates a `result` equal to `[]` into `{}`. A command with no result returns `{"done":true}`.
- `null` disappears when decoded on the plugin side (key absent).
- Numbers always use a decimal point, whatever the locale (fix in `json.lua`).
- The plugin accepts one line per `onMessage` call, several lines at once, or a line without `\n`
  (a remainder that forms complete JSON is handled as a message).

## Sequence

1. Connection to both ports. A refusal (`ECONNREFUSED`) is retried every 150 ms for
   `connectTimeoutMs` (3 s): the plugin reopens its two sockets after each disconnection.
2. `hello` (payload `{client, clientVersion}`) → response `{session, pluginVersion, lrVersion, protocol}`.
   - Wrong token → `BAD_TOKEN` error.
   - A `hello` with a valid token is always accepted and replaces the previous session: `LrSocket`
     accepts only one connection per port, so a second client never reaches the plugin and its `hello`
     times out (message "another client may already be connected"). `BUSY` remains reserved.
3. Commands. `ping` every 2 s while the connection is open; 3 unanswered `ping`s → reconnection.
   `hello`, `ping`, `bye` and `status` answer at once; the other commands run in lanes since 0.11 (`Queue.lua`): reads
   side by side (8), renders (4), write blocks (2), one command at a time for the Develop module, the selection and the
   Library source, and a few alone. Two commands that name one photo keep their arrival order when either changes it;
   responses may therefore come back in another order than the requests (they carry the request id). An empty file
   `.serial` in the plugin folder brings back one command at a time.
4. `bye` then disconnection after 10 min of inactivity (the next tool call reconnects).

On the plugin side: with no message at all for 20 s (+2 s of margin) while a client is connected,
the sockets are reopened (client gone without closing the connection).

## Commands

Photo ids are Lightroom's `photo.localIdentifier` (number). A photo UUID (string) is accepted wherever
an id is expected. The plugin keeps an index id → photo, filled by every listing and rebuilt from
`catalog:getAllPhotos()` on a miss.

A photo row (`row`) is `{id, fileName, copyName?, virtualCopy?, rating, flag?: "pick"|"reject",
label?: "red"|"yellow"|"green"|"blue"|"purple", captureTime?, format?}`.

| Command | Payload | Result |
|---|---|---|
| `status` | `{}` | versions, module, catalog, selection (outside the queue) |
| `list_collections` | `{counts?}` | `{collections: [{id, name, kind, path, count?}], truncated?}`, `kind` = `set`, `collection` or `smart` |
| `list_folders` | `{counts?}` | `{folders: [{path, name, depth, count?}], truncated?}` |
| `list_photos` | `{source, collectionId?, folderPath?, recursive?, minRating?, maxRating?, flag?, label?, keyword?, capturedFrom?, capturedTo?, edited?, style?, sort?, ascending?, offset?, limit?}`, `style` = a creative level or `none` (field empty), `source` = `selection`, `collection`, `folder` or `all` | `{source, sourceTotal, total, offset, limit, photos: [row]}` |
| `get_photo_info` | `{ids}` | `{photos: [row + uuid, path, folder, camera, lens, exposure, iso, focalLength, exposureBias, title, caption, keywords, dimensions, croppedDimensions, cropped, masterId or virtualCopies, edited, lastEditTime, online, collections]}` |
| `select_photos` | `{ids}` (first = active photo) | `{selected, requested, activePhoto: row, sourceChanged}` |
| `export_previews` | `{ids (≤ 24), maxSize, quality (0–1), mode, requestId, full?, format?}`, `mode` = `render` or `cache`; `full`: no size limit (zoom crops); `format` `tiff16`: 16-bit ProPhoto RGB TIFF (gamut); both always rendered | `{dir, maxSize, full, format, mode, previews: [{id, path?, source?, warning?, error?, fileName, copyName?, virtualCopy?}], timings?: {sessionMs, firstMs, renderMs}}` |
| `export_photos` | `{ids (≤ 50), dir (absolute, must not exist) or nextToOriginal: true (JPEG, TIFF, PSD only: into the folder of each original as "<name>-Edit", Lightroom's "rename" on a name taken, then catalog:addPhoto stacked above the photo in one write block named actionName), format (JPEG, TIFF, PSD, DNG, ORIGINAL), quality (0–1), limitKb? (JPEG: target size, Lightroom picks the quality), bitDepth? (TIFF, PSD: 16 or 8), tiffCompression? (none, lzw, zip), longEdge?, sharpen? (screen, matte, glossy), colorSpace (sRGB, AdobeRGB, ProPhotoRGB), metadata (all, copyrightOnly…), removeLocation?}`; size, sharpening and bit depth only for the rendered formats | `{dir, created, format, limitKb?, bitDepth?, files: [{id, fileName, copyName?, virtualCopy?, path?, bytes?, error?, addedId?, stacked?, stackPosition?, addError?}], others?: [{path, bytes}] (what else Lightroom wrote in the folder: .xmp, .acr), seconds, nextToOriginal?, folders?, added?, actionName?}`; with `nextToOriginal` no `dir`, no `others` |
| `remove_from_catalog` | `{ids (≤ 50), dryRun? (anything but false is a dry run), masters?, waitSeconds?}` | `{dryRun?, masters (count of originals), removed, ms?, photos: [{id, fileName?, copyName?, path?, virtualCopy?, master?, copies? (ids of an original's virtual copies), fileExists, removed?, fileKept?, error?}]}` |
| `add_to_catalog` | `{root? (when given: existing folder the files must be under), files: [{path, stackWith? (photo id)}] (≤ 50), position? (above, below), actionName, dryRun?}` | `{root, files: [{path, id?, fileName?, added?, existed?, stackWith?, stacked?, stackPosition? (1 = top), stackError?, error?}], added, existed, toAdd, position, dryRun?, actionName?}` |
| `export_probe` | `{id, dir (new), settings: {LR_… = value}}` (developer command: one export with chosen settings over a plain full-size JPEG export; destination and collision handling cannot be changed) | `{renditions: [{ok, result}], files: [{path, bytes}], ms}` |
| `get_develop_settings` | `{ids (≤ 20), keys?, includeMasks?}` | `{photos: [row + masks (count), settings: {key: value}]}`; without `keys`, every setting except the masks table |
| `apply_settings` | `{items: [{id, settings}] (≤ 50), historyName, snapshotIds?, snapshotName?}` | `{photos: [row + before, applied], historyName, snapshots, settled, waitedMs}` |
| `auto_adjust` | `{ids (≤ 5), kind, snapshotIds?, snapshotName?}`, `kind` = `tone` or `whiteBalance` | `{photos: [row + before, applied, changed, waitedMs], snapshots}` (Develop module, photo by photo) |
| `reset_all` | `{ids (≤ 5), keys (settings to report), snapshotIds?, snapshotName?}` | `{photos: [row + before, applied, masks], snapshots}` (Develop module, photo by photo) |
| `create_snapshot` | `{ids (≤ 50), name}` | `{photos: [row + snapshot (name used, " (2)"… when taken) or error]}` |
| `list_snapshots` | `{ids (≤ 20)}` | `{photos: [row + snapshots: [{id, name}]]}` |
| `restore_snapshot` | `{id, snapshot (id or exact name), safetyName?, reportKeys? (≤ 600 setting keys)}` | `row + {snapshot, safetySnapshot, method, changed, before, applied, masksBefore, masksAfter, reported?}` (Develop module); with `reportKeys`, `before` and `applied` hold only the keys that differ and `reported` is `changes` |
| `create_virtual_copy` | `{ids (≤ 20), name?}` | `{copies: [row + masterId], requested, sourceChanged}` (the copies become the selection) |
| `set_metadata` | `{ids (≤ 200), rating? (0–5), flag? (pick, reject, none), label? (red…purple, none), add?, remove? (keyword names or paths "A > B"), style? (natural…artistic, none), look?, notes? ("" empties a Claude field), actionName, dryRun?}` | `{photos: [row + keywords, before], created (paths), notFound, dryRun?, actionName}` |
| `create_collection` | `{name, parent? (collection set: id, name or path "A/B"; the missing sets of a path are created), smart?: {combine (intersect, union, exclude), rules: [{criteria, operation, value, value2?, value_units?}] (≤ 10)}, ids? (≤ 500, not with smart), actionName, dryRun?}` | `{collection: {id, name, kind, path, count}, existed, createdSets (paths), added, alreadyIn, matches? (new smart collection: photos its rules match now), dryRun?, actionName? (only when something was written)}` |
| `edit_collection` | `{collection (id, name or path), ids (≤ 500), action (add, remove), actionName, dryRun?}` | `{collection: {id, name, kind, path, count}, action, countBefore, changed (photo ids), unchanged (already in it, or not in it), dryRun?, actionName? (only when something was written)}` |
| `list_presets` | `{filter?}` (text in the preset or folder name) | `{presets: [{uuid, name, folder, user?}], total, truncated?, userDir}` (`user` = file in the Camera Raw user presets folder) |
| `get_preset` | `{preset (uuid or exact name), includeFile?}` | `{uuid, name, folder, file, settings, content? (the .xmp text)}` |
| `apply_preset` | `{ids (≤ 50), preset, amount? (0–200), keys?, historyName, snapshotIds?, snapshotName?}` | `{photos: [row + before, applied], preset: {uuid, name, folder}, amount, snapshots, historyName, waitedMs}` |
| `write_preset_file` | `{fileName (*.xmp, safe characters), content, presetName}` | `{path, bytes}` — refuses an existing preset name (case ignored) or file; never overwrites |
| `crop_info` | `{ids (≤ 50)}` | `{photos: [row + dimensions (oriented), croppedDimensions, aspectRatio (cropped), isCropped, crop: {Crop*, orientation, Perspective*}]}` |
| `crop_probe` | `{id (virtual copy), steps: [{resetCrop} \| {straightenAngle} \| {aspect} \| {settings}] (≤ 10)}` (developer command) | `{results: [{step, info (as crop_info), waitedMs}]}` |
| `dump_param_ranges` | `{id?, params: [controller names], defaults?}` (developer command) | `{photo: row, processVersion, ranges: {name: {min, max, value, default?, type}}, failed, restored?}` |
| `mask_read` | `{ids (≤ 50), table?}` | `{photos: [row + masks (count), available, ai: {needsUpdate?}, dimensions, crop: {Crop*, orientation}, maskTable?]}` |
| `mask_write` | `{items: [{id, masks (full table), expect: [{id, components: [MaskID]}]}] (≤ 50, ≤ 5 with updateAI), historyName, updateAI?, snapshotIds?, snapshotName?}` | `{photos: [mask_read row + skipped?, aiUpdate?: {updated, ms, error?}], historyName, snapshots, settled, waitedMs}` |
| `mask_update_ai` | `{ids (≤ 5), historyName?, snapshotIds?, snapshotName?}` | `{photos: [mask_read row + aiUpdate?], historyName, snapshots}` (only the photos Lightroom flags are updated) |
| `mask_probe` | `{id (virtual copy), steps (≤ 12), table?}` (developer command: controller steps, table writes, `updateAISettings`) | `{results: [{step, result, waitedMs, elapsedMs, state}]}` |
| `develop_probe` | `{id (virtual copy), steps}`, one key per step: `get`, `set` + `value`, `range`, `call` + `args` (a listed `LrDevelopController` function), `apply` (settings, masks table refused), `read` (keys), `sleep` (≤ 20 s), `available`, `keys` (Lua pattern) (developer command) | `{results: [{step, result…}]}` |
| `profile_folders` | `{}` | `{folders: [paths]}`: the existing folders that hold Adobe's profile files (the server reads the files itself) |
| `enhance_state` | `{id}` | `{photo: row, enhance: {denoise, amount?, rawDetails, superResolution, needsUpdate, info?}}` (Develop module) |
| `enhance` | `{id, kind (rawDetails, superRes), remove?, snapshotIds?, snapshotName?}` | `{photo: row, kind, before, enhance, action (applied, removed, none), ms, ai?, sizeBefore?, size? ({width, height} after crop), snapshots}`; run as a job like `denoise` |
| `denoise` | `{id, amount? (1–100, default 50), remove?, snapshotIds?, snapshotName?}` | `{photo: row, before, enhance, action (applied, amount, removed, none), ms, ai?, snapshots}`; `applied` computes before it answers (minutes): the server gives it its own long timeout |
| `convert_spots` | `{id, first, count (≤ 20), generative}` | `{photo: row, spots: [{index, ok, type, fill, variations, error?}], ms, prefsRestored}`; turns spots `first`…`first + count − 1` of `RetouchAreas` into Content-Aware Remove (`generative` false) or Generative Remove (true) in the Remove tool; Lightroom computes and stores the fill |
| `remove_people` | `{id, detectOnly?, generative?, snapshotIds?, snapshotName?}` | `{photo: row, found, people: [{at: [x, y] (camera fractions)}], detectMs, applied, generative, callback?, applyMs?, filter?: {name, areas: [{left, top, right, bottom} (sensor pixels)], crop}, ai?, prefsRestored, snapshots}`; Remove panel, Generative AI only with `generative: true`, the user's Remove panel preferences put back; refused when the photo already has the filter (unless `detectOnly`) |
| `remove_reflections` | `{id, amount? (−100…100, default 100), quality? (preview, standard, best), remove?, snapshotIds?, snapshotName?}` | `{photo: row, before, state: {on, amount, quality, enabled, supported}, action (applied, amount, quality, amount and quality, removed, none), callback?, panelMs, ms, filter?: {name, areas: [{blend: "n/d"}]}, ai?, prefsRestored, snapshots}`; waits for the photo to store the new amount; `UNSUPPORTED` when the panel is greyed out |
| `set_photo_text` | `{ids (≤ 200), text?: {title, caption, headline, copyName, copyright, copyrightState (unknown, copyrighted, public domain), creator, location, city, stateProvince, country, isoCountryCode, event, altText, extendedDescription} ("" empties a field), gps?: {latitude, longitude, altitude?}, replaceGps?, clearGps?, actionName, dryRun?}` | `{photos: [row + before (the fields asked for), text (after), gpsBefore?, gps?, gpsKept?], dryRun?, actionName}`; a photo that already has a position keeps it (`gpsKept`) unless `replaceGps` |
| `rotate_photos` | `{ids (≤ 200), direction (left, right), actionName, dryRun?}` | `{direction, photos: [row + sizeBefore, size ({width, height}, as shown)], dryRun?, actionName}` |
| `list_metadata_presets` | `{}` | `{presets: [{name, id}]}` (the presets of the Metadata panel) |
| `apply_metadata_preset` | `{ids (≤ 200), preset (name or id), actionName, dryRun?}` | `{preset: {name, id}, photos: [row + before, text (the text fields that differ)], dryRun?, actionName}` |
| `list_keywords` | `{filter?, counts?, limit? (default 200)}` | `{total, keywords: [{id, name, path ("A > B"), synonyms, includeOnExport, photos?}]}`, sorted by path |
| `update_keyword` | `{keyword (id, name or path), newName?, synonyms?, includeOnExport?, actionName, dryRun?}` | `{before, keyword (both as list_keywords rows, with photos), dryRun?, actionName}`; a name another keyword of the same parent holds is refused (no merge) |
| `update_collection` | `{collection or set (id, name or path), newName?, newParent? (set: id, name or path; missing sets created), toTop?, smart? (as create_collection, smart collections only), actionName, dryRun?}` | `{collection: {id, name, kind, path, count}, before: {name, path, count, rules?}, renamed, moved, rulesChanged, createdSets, matches?, dryRun?, actionName?}` |
| `show_in_lightroom` | `{collection? or folder? (path) or source? (all_photos, previous_import, quick_collection), ids? (≤ 200, first = active), view? (grid, loupe, compare, survey, develop, before_after, before_after_vertical, before), clearFilter?}` | `{source?: {kind, name, path, id?}, selected?, requested?, view?, filter (the Library filter state), filterBefore?, filterCleared?}` |
| `paste_settings` | `{ids (≤ 50), from? + (groups (LrDevelopSettingsGroups names) or preset (all, modified, default)), replaceMasks?, updateAI?, reportKeys, actionName, snapshotIds?, snapshotName?}` | `{pasted, changed, copied?: {id, groups?, preset?}, photos: [row + before, applied (the report keys that differ), masksBefore, masksAfter, needsAI?], snapshots, actionName}`; without `from`, pastes what is on Lightroom's settings clipboard |
| `build_smart_previews` | `{ids (≤ 200), dryRun?}` | `{toBuild, ms?, photos: [row + online, outcome? (created, existed, offline, failed), smartPreview?: {bytes, path?}], dryRun?}` |
| `request_catalog_backup` | `{}` | `{requested, catalog (path)}`: Lightroom shows its backup dialog when it next closes |
| `clean_snapshots` | `{ids (≤ 50), olderThanDays (≥ 30), dryRun?}` | `{olderThanDays, automatic, kept, found, deleted, photos: [row + snapshotCount, old: [{id, name, ageDays, deleted?}]], dryRun?}` (Develop module, photo by photo, when deleting) |
| `filter_probe` | `{set?}` (developer command: reads the Library view filter, merges `set` into it) | `{filter, second (the filter's name), state}` |
| `snapshot_probe` | `{id, delete? (a snapshot named "Claude probe…"), on?}` (developer command) | the snapshot list before and after, and what `deleteDevelopSnapshot` returned |

`export_previews` writes JPEG files into the `previews\<requestId>\` subfolder of the shared folder
(`requestId`: letters, digits and dashes, chosen by the server). `render` exports through `LrExportSession`
(current Develop settings); `cache` uses `photo:requestJpegThumbnail` and is also the fallback when the
original file is offline (with a `warning`). The server reads the files, refuses any path outside that
folder, then deletes the folder; on startup it removes request folders older than one hour.

Automatic snapshots (`snapshotIds` + `snapshotName`): on a virtual copy the plugin names it
`<snapshotName> · copy #id (copy name)`, because a master and its virtual copies share one snapshot list; `"` in a
snapshot name becomes `'` (Lightroom fails on it).

`apply_settings` takes the optional snapshots first (their own write block), then applies every item in one
write block named `historyName` (one entry in Edit > Undo, one step in each photo's Develop history). The
readback (`applied`) comes after the block: the plugin polls for up to 2 s until Lightroom reports the
requested numbers (`settled`). `MaskGroupBasedCorrections` is refused. Values are not clamped by the plugin:
the server does it. `dump_param_ranges` with `defaults` resets the photo, reads the defaults and restores
the settings; it is refused on anything but a virtual copy.

Masks go through the settings table only. The server reads the full table (`mask_read`), builds the new one
(model and positions in `server/src/masks/`), and `mask_write` writes it back:
- before writing, the plugin compares the photo's mask and component ids with `expect` (what the server read) and
  refuses with `CATALOG_BUSY` if they differ; it compares again inside the write block and skips (`skipped`) a
  photo that changed in between;
- one write block named `historyName` for all photos; the readback waits up to 3 s for the written structure;
- with `updateAI`, a second write block (`historyName (AI)`) calls `photo:updateAISettings()` on the photos
  Lightroom flags (AI components written without their bitmap), which computes before it returns. An object
  component (`Mask/Image`, sub type 0, its `Gesture` strokes) is computed the same way.
Every develop write (`apply_settings`, `apply_preset`, `restore_snapshot`, `mask_write`, `mask_update_ai`) is
refused with `CATALOG_BUSY` while `photo:isAvailableForEditing()` is false (an AI edit is being computed).

**Remove panel** (`commands/retouch.lua`). Heal and clone spots are plain settings: the server appends them to
`RetouchAreas` and writes the whole list through `apply_settings` (format in `server/src/retouch/spots.ts`).
`convert_spots`, `remove_people` and `remove_reflections` drive the panel itself: the plugin saves the Remove panel
preferences (Lightroom-wide), sets `useGenerativeAI` to what the call asked (false by default), opens Remove with the user's spot type, acts, and always puts the
preferences back and leaves the Remove tool, even after an error (`prefsRestored` says whether Lightroom reports them
as they were). When Lightroom then marks the photo for an AI update (reflection removal does), the plugin runs
`photo:updateAISettings()` in its own write block (`ai: {ms, updated, error?}`), as `denoise` does: without it,
`export_previews` and `export_photos` refuse the photo.

**Removing photos from the catalog** (`commands/remove.lua`, `remove_from_catalog`). The SDK only removes "the
selection" (`LrSelection.removeFromCatalog()`, SDK 14.3; in Develop only the active photo), so the plugin opens Library > Grid, selects exactly the photos asked for
(`Photos.select`), compares `catalog:getTargetPhotos()` with them (one photo more or less: `CATALOG_BUSY`, nothing
removed), removes, waits until `catalog:findPhotoByUuid` no longer finds them, and checks with `LrFileUtils.exists`
that every file is still on disk. An original is refused unless `masters` is true. The server always asks for a dry
run first and decides from it.

**Adding files to the catalog** (`commands/export.lua`, `add_to_catalog`). The server resolves each path (links,
`..`), keeps photos only (no videos) and sends them in groups of 50; the plugin refuses
a file listed twice, and looks each file up with `catalog:findPhotoByPath` (`existed`: never added twice). One write
block calls `catalog:addPhoto(path, stackWithPhoto, position)` per new file ("Add" without moving); when Lightroom
refuses the stacking, the file is added without it and `stackError` keeps the message. The new photos are read back
after the block (`stackInFolderMembers`, `stackPositionInFolder`). Paths are given to `addPhoto` with backslashes.
Nothing removes a photo from the catalog.

**Collections** (`commands/collections.lua`). A collection or a set is named by its id, its name, or its path in the
Collections panel (`Set/Collection`, as `list_collections` gives it); a name that several collections share is
refused with their paths. `create_collection` reuses a collection that already exists at that path (photos are added
to a regular one; a smart one keeps its rules) and refuses a name taken by another kind. The server builds the search
descriptor (`smart`); the plugin runs it through `catalog:findPhotos` first (`matches`), so rules Lightroom cannot
evaluate fail before anything is created. One write block per command; no write block at all when nothing changes.
`edit_collection` refuses sets and smart collections. Nothing deletes a collection, and `remove` only
calls `collection:removePhotos`: the photos stay in the catalog. `update_collection` renames (`setName`), moves
(`setParent`) and, on a smart collection, replaces the rules (`setSearchDescription`); it answers the old name, path,
count and rules (`before`), refuses a name or a place another collection holds, a set moved into itself, and
published collections. The new rules are run through `catalog:findPhotos` first, as for a new smart collection.
`show_in_lightroom` only changes what Lightroom shows (`catalog:setActiveSources`, the selection,
`LrApplicationView`): it writes nothing in the catalog.

**Library filter bar** (`commands/_photos.lua`). `catalog:getCurrentViewFilter()` returns the filter table and its
name; `filterState` reduces it to `{active, attribute, metadata, text, searchString?, minRating?, ratingOp?, labels?,
flags?, name?}`. A photo the filter hides cannot be selected: with `clearFilter`, `select_photos` and
`show_in_lightroom` turn the filter bar off (`filtersEnabled = false`, the criteria are kept) and report the state it
had (`filterCleared`). Without it they fail with the filter named in the message.

**Library writes** (`commands/library.lua`). One write block per command, named `actionName`; a dry run writes
nothing. Text fields go through `photo:setRawMetadata` (the IPTC names of the table above); the position is the
`gps` raw field (`{latitude, longitude}`) plus `gpsAltitude`, and `clearGps` empties both and the direction.
`paste_settings` is Lightroom's own Copy / Paste Settings: `photo:copySettings` on the source, then
`catalog:pasteSettings(photos, updateAI, replaceMasks)`; the "effects" group holds grain and the post-crop vignette
only (Glow travels with the `all` and `modified` presets), "masking" carries the masks. `build_smart_previews` calls
`catalog:buildSmartPreviews(photos)` on the photos that have none and whose original is online; a virtual copy shares its
master's. `clean_snapshots` only looks at snapshots named `Claude – before <date>` (the automatic ones), dedupes them
across a master and its copies, and deletes those older than `olderThanDays` with `photo:deleteDevelopSnapshot`,
which only works on the photo open in Develop and outside a write block; it reads the list back to mark what went.

**Claude fields** (`MetadataDefinition.lua`, plugin metadata, catalog only): `style` (enum natural, polished, editorial,
bold, artistic; empty = polished), `look` (preset name), `notes` (free text). Every photo row carries the fields that are
set; `get_photo_info` adds `styleFields: false` when Lightroom has not loaded them yet. They are read with
`catalog:batchGetPropertyForPlugin` and written by `set_metadata` with `photo:setPropertyForPlugin` (nil empties a field).

## Error codes

| Code | Meaning |
|---|---|
| `BAD_TOKEN` | token missing or wrong |
| `BUSY` | another client is connected |
| `UNKNOWN_COMMAND` | command unknown to the plugin |
| `INVALID_PARAMS` | invalid parameters |
| `NOT_FOUND` | photo, collection, preset, mask… not found |
| `NOT_DEVELOP` | unable to activate the Develop module on the photo |
| `FILE_MISSING` | original not found (disk unplugged) |
| `CATALOG_BUSY` | `withWriteAccessDo` timed out |
| `RELOAD_NEEDED` | the Claude metadata fields are not loaded in Lightroom yet (plugin not reloaded since they were added) |
| `TIMEOUT` | Lightroom operation took too long |
| `LR_ERROR` | Lightroom refused or did not do what was asked (the message says what) |
| `UNSUPPORTED` | this Lightroom version cannot do it through the SDK |
| `INTERNAL` | unexpected Lua error (message = stack trace) |

`LR_ERROR` and `UNSUPPORTED` are recent additions to `Errors.lua`. A plugin that has not been reloaded since sends
them as `INTERNAL` with the message `CLB:<CODE>:<text>`; the server reads the code back from that message, so both
forms give the same error to the tool.

Codes produced by the server only: `LR_NOT_RUNNING`, `PLUGIN_TIMEOUT`, `DISCONNECTED`, and `STILL_RUNNING` (a long
plugin command, such as an AI landscape mask, has not answered after `CLB_LONG_WAIT_MS`, 50 s by default: the tool
says Lightroom is still computing and how to read the result later; the command itself goes on).

Long commands: `denoise` (about 3 minutes per photo) and `export_photos` run as jobs on the server: the tool answers
"still running" after a wait and a second call with the same photo or folder follows the same job instead of starting
another. `mask_write` with AI parts (a landscape part takes about a minute) and `mask_update_ai` use `STILL_RUNNING`.

Developer tool: with `CLB_DEV_TOOLS=1` the server also registers `lr_raw {command, payload}`, which sends one plugin
command as it is (used by `npm run session` for probes). It is not in the extension.

## Photoshop

Transport: **one WebSocket** on `127.0.0.1`, one JSON object per text frame. A UXP plugin can only open WebSocket
clients, so here the **server listens** and the plugin connects (the reverse of Lightroom).

| Port (default) | Side | Content |
|---|---|---|
| 47623 (`CLB_PS_PORT`) | server listens, plugin `plugin-ps/` connects | everything, both directions |

Discovery: the server listens on the first `ps_` call and writes `%USERPROFILE%\.claude-lightroom-bridge\photoshop.json`:

```json
{ "protocol": 1, "port": 47623, "token": "…64 hex characters…", "serverPid": 1234, "serverVersion": "0.1.0", "startedAt": "…", "running": true }
```

The plugin reads this file every second while it is not connected. After 10 minutes without a Photoshop call
(`CLB_IDLE_RELEASE_MS`) the server sends `{"type":"bye"}`, stops listening and rewrites the file with
`"running": false` (only if it still holds its token). Only one server holds the port: a second one answers
`PS_NOT_ATTACHED` with the process that holds it.

Frames:

```json
{"type":"hello","token":"…","protocol":1,"pluginVersion":"0.1.0","psVersion":"27.10.0"}   plugin → server, first frame, within 5 s
{"type":"welcome","session":"ps-…","serverVersion":"0.1.0"}                                  server → plugin
{"type":"cmd","id":"p-3","name":"status","session":"ps-…","payload":{}}                      server → plugin
{"type":"res","id":"p-3","ok":true,"result":{}}                                              plugin → server
{"type":"evt","name":"log","payload":{"level":"warn","message":"…"}}                         plugin → server
```

A connection whose first frame is not a hello with the right token is closed (code 4001; 4002 without a hello in
time). A new authenticated connection replaces the old one (4000).

Plugin commands: `status`, `preview {documentID?, layerID?, size?, before?}` (sRGB JPEG in base64; `before` hides the
"Claude" group in a history step that is rolled back), `doc_info {documentID?}` (document + layer tree, each layer with
`claude`), `open {path}`, `adopt {documentID}`, `close {documentID}` (without saving), `save {documentID, path?, format?}`
(in place, or as a new psd/psb, never overwriting), `set_layer {documentID, layerID, opacity?, blendMode?, visible?, name?}`,
`delete_layer {documentID, layerID}`, `add_layer {documentID, name, opacity?, blendMode?, fillNeutral?}`. The plugin does
what it is asked; the server checks the rules first (bridge folder, Claude's documents and layers) and answers
`NOT_ALLOWED` otherwise. For the probes: `batch_play {descriptors, documentID?, historyName?, dialogOptions?}`, `batch_get {descriptors}`
(only `get` descriptors), `busy_check`. The plugin runs commands one at a time; every change goes through one
`executeAsModal` scope and, with a document, one history step "Claude – <action>".

Photoshop error codes: `PS_NOT_RUNNING` (no plugin connected within `CLB_PS_ATTACH_TIMEOUT_MS`, 5 s), `PS_NOT_ATTACHED`
(port held by another server), `PS_TIMEOUT`, `PS_BUSY` (the user is in a modal tool or a dialog), `CANCELLED` (Esc during
a command), `NOT_ALLOWED` (server side: a file outside the bridge folder, a document or layer that is not Claude's, a save over an
existing file, a close that would lose unsaved changes), plus `DISCONNECTED`, `NOT_FOUND`, `FILE_MISSING`,
`INVALID_PARAMS`, `UNKNOWN_COMMAND`, `INTERNAL` as above.

Developer tool: with `CLB_DEV_TOOLS=1` the server also registers `ps_raw {command, payload, timeoutMs}`.
