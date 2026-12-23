import { McpServer } from '@modelcontextprotocol/server';
import { SERVER_NAME, SERVER_VERSION } from './config.js';
import { RenderCache } from './lr/render-cache.js';
import { EditSession } from './session.js';
import { registerAdjustTools } from './tools/adjust.js';
import { registerCatalogTools } from './tools/catalog.js';
import { registerCollectionTools } from './tools/collections.js';
import type { ToolContext } from './tools/context.js';
import { registerDevelopTools } from './tools/develop.js';
import { registerPreviewTools } from './tools/preview.js';
import { registerJudgeTools } from './tools/judge.js';
import { registerLibraryTools } from './tools/library.js';
import { registerMetadataTools } from './tools/metadata.js';
import { registerCropTools } from './tools/crop.js';
import { registerCullTools } from './tools/cull.js';
import { registerDeliveryTools } from './tools/delivery.js';
import { registerMaskCombineTools } from './tools/mask-combine.js';
import { KIND_LIST, registerMaskCreateTools } from './tools/mask-create.js';
import { registerMaskEditTools } from './tools/mask-edit.js';
import { registerMaskTools } from './tools/masks.js';
import { registerPresetTools } from './tools/presets.js';
import { registerRecipeTools } from './tools/recipe.js';
import { registerInspectTools } from './tools/inspect.js';
import { registerReviewTools } from './tools/review.js';
import { registerEnhanceTools } from './tools/enhance.js';
import { registerExportTools } from './tools/export.js';
import { registerImportTools } from './tools/import.js';
import { registerLookTools } from './tools/looks.js';
import { registerPointColorTools } from './tools/point-color.js';
import { registerProfileTools } from './tools/profile.js';
import { registerRemovalTools } from './tools/removals.js';
import { registerRetouchTools } from './tools/retouch.js';
import { registerDustMapTools } from './tools/dust-map.js';
import { registerDustTools } from './tools/dust.js';
import { registerSnapshotTools } from './tools/snapshots.js';
import { registerStatusTools } from './tools/status.js';
import { registerPsDocumentTools } from './tools/ps-documents.js';
import { registerPsDustTools } from './tools/ps-dust.js';
import { registerPsDistractionTools } from './tools/ps-distractions.js';
import { registerPsPixelTools } from './tools/ps-pixels.js';
import { registerPsStatusTools } from './tools/ps-status.js';
import { PsLink } from './ps/link.js';
import { registerUprightTools } from './tools/upright.js';
import { registerUndoTools } from './tools/undo.js';
import { UndoJournal } from './undo/journal.js';
import { UndoRecorder } from './undo/recorder.js';
import { levelsSummary } from './style/levels.js';

const INSTRUCTIONS = [
  "This server drives Adobe Lightroom Classic on the user's machine through the Claude Bridge plugin.",
  'Start with lr_status to check the connection.',
  'Before any photo edit, read the lightroom-pro-edit skill and follow its standards: the method, the ten photographers and the composition rules are there, not in the tool descriptions.',
  'Photos are identified by the #number given by list_photos; find them through list_collections, list_folders or the current selection.',
  'Look at photos with get_preview (one photo; stats: true for exposure and color figures, regions for a face, a sky or a wall, zoom for 1:1 crops of details, gamut for colors an sRGB export clips) or get_contact_sheet (up to 24 thumbnails). ' +
    'A whole shoot starts with cull_photos: it measures every frame on its stored preview, groups them into beats and moments (bursts), ' +
    'ranks the frames of each moment by sharpness and puts the sharpest forward, and names the frames that are nearly black, burnt out or out of focus ' +
    'and the look-alikes; the eye then picks among the finalists. run_journal keeps the state of a long run (brief, cull, tiers, edits, delivery) on disk: ' +
    'write to it after each stage and read it first when a conversation resumes. ' +
    'Judge an edit with compare_photos (before / after of one photo, or two versions side by side, with what changed in figures) and a series with get_series_report (who is brighter, warmer or more saturated than the others).',
  'Read the Develop settings with get_develop_settings and change them with set_develop_settings (absolute values or relative changes, on 1 to 50 photos); get_param_range gives the name and limits of each slider. ' +
    'Lightroom Classic 16 adds Glow (a soft light around the bright areas: Glow amount, style, range, spread, warmth) and the Upright projection slider.',
  'The tools that change how a photo looks take "preview": true to return the render and its figures in the same call: use it instead of a separate get_preview. ' +
    'edit_photo applies the base edit of one photo in one call (preset, upright, crop, Develop settings, masks, in that order, each its own history step) and returns one render with its checks.',
  'auto_tone and auto_white_balance give a starting point; reset_settings puts groups of settings (or everything) back to default.',
  'To try a look safely, work on a virtual copy (create_virtual_copy) or save a snapshot first (create_snapshot, restore_snapshot).',
  'Presets: list_presets, get_preset, apply_preset; sync_settings copies the look of one photo to others; save_preset creates a new preset (never replaces one).',
  'Signature looks: list_looks describes them, apply_look applies one on top of the base look at the strength the creative level of each photo allows, ' +
    'create_variations makes several versions of one photo (a virtual copy per look) with a contact sheet to choose from.',
  'Profiles and black and white: list_profiles, set_profile (a monochrome profile is the real black-and-white switch; then shape the tones with the "B&W mix" settings). ' +
    'set_point_color shifts one color of the photo (picked on the preview) without touching the others. denoise applies AI Denoise to a high-ISO raw (minutes; follow it by calling again). ' +
    'enhance turns Raw Details or Super Resolution (twice the width and height) on or off, on request only, best on a virtual copy.',
  'Crop with set_crop: put the subject on a rule-of-thirds or golden-ratio point, level the horizon (read positions on get_preview with guides ["grid"], check with guides ["thirds"] or ["golden"]). ' +
    'set_upright straightens perspective (level, vertical, full, auto): converging verticals of buildings, a tilted horizon; check the corners after it.',
  'Sensor dust: remove_dust searches the whole frame at full size and heals every speck in one write, aimed exactly even under Upright and a lens profile, then searches again and says what is left (dry_run: true circles and numbers what it finds; skip leaves a circle alone). ' +
    'Retouching: remove_spots heals or clones small distractions (dust, a blemish, a bird, litter; the source is chosen on the preview when not given), ' +
    'or lets Lightroom fill them (type content_aware or generative); ' +
    'remove_distracting_people removes the passers-by Lightroom detects (dry_run first: it only says where they are; generative: true for a Firefly fill); ' +
    'remove_reflections removes reflections on glass. Generative AI (Adobe Firefly, online) is used only when a call asks for it: check its fills closely, it can invent detail.',
  'Masks: list_masks shows the masks of a photo, their components, adjustments and positions (fractions of the current preview); ' +
    `create_mask adds a mask with its adjustments: ${KIND_LIST} (people parts and landscape parts are detected by Lightroom; landscape parts take about a minute; an object is found by Lightroom under strokes or a click given on the preview; check gradients with get_preview masks: true); ` +
    'set_mask_adjustments changes one mask (by number or name): sliders, local tone curves, color grading and glow inside the mask (grade…, glow), and point color samples that act inside the mask (added with add_point_colors, or shifted); ' +
    'invert_mask and combine_mask (add / subtract / intersect) reshape it, ' +
    'copy_masks repeats masks on a series (AI masks detected again per photo), delete_mask removes one, update_ai_masks recomputes out-of-date AI masks.',
  'Creative levels: each photo has a "Claude style" the user sets in the Metadata panel (or you record with set_photo_style, on their word): ' +
    `${levelsSummary()}. An empty field means Polished. Read it (list_photos, get_photo_info) before editing, with the "look" (preset to start from) and "notes" fields; ` +
    'a write that goes beyond the level is applied and reported: keep it only if the user asked for it.',
  'Sort photos with set_rating, set_flag, set_color_label and set_keywords (up to 200 photos per call). ' +
    'set_photo_text writes title, caption, copyright, place fields and alt text, and the map position ("gps") only from coordinates the user gave or a place they confirmed; ' +
    'list_keywords shows the keyword list and update_keyword renames a keyword or sets its synonyms; list_metadata_presets and apply_metadata_preset use the presets of the Metadata panel; ' +
    'rotate_photos turns photos a quarter turn.',
  'Collections: create_collection makes a collection in the Collections panel (regular, with photos put in at once, or smart, from rules such as a keyword), ' +
    'add_to_collection and remove_from_collection change which photos a regular collection holds (up to 500 per call; removing only takes photos out of the collection). ' +
    'Deliver a finished set (an album, the selects) as a collection, where the user looks for it, not as a keyword alone. ' +
    'update_collection renames or moves a collection or a set, or gives a smart collection new rules, only when the user asks for that collection by name (dry_run first, tell them the old values). No tool deletes a collection. ' +
    'show_in_lightroom puts a collection, a folder, chosen photos or a view (grid, loupe, compare, survey, before / after) on the screen when the user asks to see them; ' +
    'a photo hidden by the Library filter bar cannot be selected: select_photos and show_in_lightroom take clear_filter.',
  "paste_settings is Lightroom's own Copy / Paste Settings (chosen groups of one photo, or what the user copied): unlike sync_settings it carries masks, crop and spot removals. " +
    'build_smart_previews lets photos be edited while their drive is unplugged. request_catalog_backup makes Lightroom offer a backup when it closes: propose it before a batch of more than 50 photos. ' +
    'clean_snapshots deletes old automatic "Claude – before" snapshots, on request only, after showing its dry run.',
  'export_photos writes finished files into a new folder (never into an existing one), only when the user asks for files: JPEG (max_kb for an upload limit), TIFF or PSD for print and retouching, ' +
    'DNG or the original with its settings for an archive. next_to_original: true (on request only) puts a JPEG, TIFF or PSD beside its original instead, adds it and stacks it with the photo. ' +
    'add_to_catalog adds photos to the catalog where they are on disk (files by full path, or a whole folder), stacked with their source when asked and in the same folder: on request only. ' +
    'remove_from_catalog takes photos out of the catalog (never off the disk): only when the user asks to remove those photos; it is a dry run unless dry_run is false, and an original needs masters: true.',
  'review_photos is the review the server measures itself on one render of each photo (the whole-frame checks, the colors outside sRGB when the saturation calls for it, how far the long level and upright lines are off): ' +
    'with "run" it is written in the record of the photo, and a Final (create_snapshot with "run") and a gated export need it on the photo as it stands; without "run" it reviews any photo. ' +
    'A PSD or TIFF holds its edit in its pixels: a Develop write on one is refused unless it only touches the crop, the vignette or the grain. Change the raw copy, then export a new PSD.',
  'After an edit, look at the result before going further.',
  'While an edit is running, the user must not touch Lightroom.',
  "Every write is a named step in Lightroom's history and can be undone; a snapshot is taken before the first change to a photo. Prefer working on virtual copies. " +
    'undo_last_write takes back the last write(s) made through this server on one photo (sliders, curves, crop, spots, masks), per photo, so it is safe while other photos are edited: ' +
    'a misplaced spot, a wrong mask or a slider gone too far is undone with it (dry run first), not covered with more edits; restore_snapshot stays the coarse way back.',
  'Photoshop (tools named ps_…): ps_status checks that Photoshop and its Claude Bridge plugin are reachable and lists the open documents.'
].join(' ');

export function createServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS }
  );
  // The undo record follows every plugin command; one tool call is one undo step.
  const undo = ctx.undo ?? new UndoRecorder(ctx.client, new UndoJournal(), ctx.log, { enabled: ctx.config.undo });
  undo.attach();
  const register = server.registerTool.bind(server) as (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (name, config, handler) =>
    register(name, config, (...args: unknown[]) => undo.inToolCall(name, () => handler(...args)));
  registerStatusTools(server, ctx);
  const ps = ctx.ps ?? new PsLink({ ...ctx.config, log: ctx.log, serverVersion: SERVER_VERSION });
  registerPsStatusTools(server, { ...ctx, ps });
  registerPsDocumentTools(server, { ...ctx, ps });
  registerPsPixelTools(server, { ...ctx, ps });
  registerPsDustTools(server, { ...ctx, ps });
  registerPsDistractionTools(server, { ...ctx, ps });
  registerCatalogTools(server, ctx);
  // Kept renders follow every plugin command: a write drops the renders of the photos it changes.
  const renders = ctx.renders ?? new RenderCache();
  ctx.client.onEvent((event) => renders.observe(event));
  const editing = { ...ctx, session: ctx.session ?? new EditSession(), renders, undo };
  registerPreviewTools(server, editing);
  registerJudgeTools(server, editing);
  registerCullTools(server, editing);
  registerDevelopTools(server, editing);
  registerAdjustTools(server, editing);
  registerSnapshotTools(server, editing);
  registerMetadataTools(server, editing);
  registerCollectionTools(server, editing);
  registerLibraryTools(server, editing);
  registerPresetTools(server, editing);
  registerProfileTools(server, editing);
  registerPointColorTools(server, editing);
  registerEnhanceTools(server, editing);
  registerLookTools(server, editing);
  registerExportTools(server, editing);
  registerDeliveryTools(server, editing);
  registerImportTools(server, editing);
  registerCropTools(server, editing);
  registerUprightTools(server, editing);
  registerRetouchTools(server, editing);
  registerDustTools(server, editing);
  registerDustMapTools(server, editing);
  registerRemovalTools(server, editing);
  registerMaskTools(server, editing);
  registerMaskEditTools(server, editing);
  registerMaskCreateTools(server, editing);
  registerMaskCombineTools(server, editing);
  registerRecipeTools(server, editing);
  registerInspectTools(server, editing);
  registerReviewTools(server, editing);
  registerUndoTools(server, editing);
  return server;
}
