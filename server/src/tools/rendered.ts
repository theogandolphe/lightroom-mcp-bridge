/**
 * One edit in one place: a PSD or TIFF holds its edit in its pixels, so a
 * Develop write that grades it again is refused. On such a file Lightroom adds output only: the crop, the vignette
 * and the grain. One real run had 37 PSDs graded a second time in Lightroom, vignette and grain doubled on 12.
 *
 * Checked by set_develop_settings, apply_preset, apply_look, sync_settings, paste_settings, edit_photo and the mask
 * tools. Not checked: resets, snapshots restored, undo, deleting a mask (they take a second grade away), the crop
 * tools. `CLB_RENDERED_GUARD=0` turns it off (a scan or another TIFF that is itself the original).
 */
import { LrError, toLrError } from '../lr/errors.js';
import { findParam, groupOf, labelOf } from '../params/params.js';
import type { ToolContext } from './context.js';
import { readSettings } from './develop.js';

type PhotoId = number | string;

const RENDERED = /\.(psd|psb|tiff?)$/i;

/** "PSD" or "TIFF" for a file whose edit is in its pixels; nothing for a raw, a DNG or a camera JPEG. */
export function renderedKind(fileName: string | undefined): 'PSD' | 'TIFF' | undefined {
  const match = RENDERED.exec(fileName ?? '');
  if (!match) return undefined;
  return /^ps/i.test(match[1] as string) ? 'PSD' : 'TIFF';
}

/** The settings Lightroom may add on a rendered file: the output crop, the vignette and the grain. */
export function isOutputKey(key: string): boolean {
  return groupOf(key) === 'crop' || key.startsWith('PostCropVignette') || key.startsWith('Grain');
}

/** The settings among `keys` that would grade the picture, by their names in Lightroom. */
export function gradingLabels(keys: readonly string[]): string[] {
  return keys.filter((key) => !isOutputKey(key)).map((key) => (findParam(key) ? labelOf(key) : key));
}

/** The refusal for these rendered files, naming the kind and what would have graded them. */
export function gradeRefusal(files: ReadonlyArray<{ id: PhotoId; fileName?: string | undefined }>, what: string, graded: readonly string[]): LrError {
  const kinds = [...new Set(files.map((file) => renderedKind(file.fileName) ?? 'PSD'))];
  const kind = kinds.length === 1 ? (kinds[0] as string) : 'PSD or TIFF';
  const names = files.map((file) => `#${file.id}${file.fileName ? ` ${file.fileName}` : ''}`).join(', ');
  const shown = graded.slice(0, 6).join(', ') + (graded.length > 6 ? `, and ${graded.length - 6} more` : '');
  return new LrError(
    'INVALID_PARAMS',
    `${what}: nothing was written. ${names} ${files.length === 1 ? `is a ${kind}` : `are ${kind} files`}: the edit is in the pixels, and on a ${kind} Lightroom adds only the output crop, ` +
      `the vignette and the grain${shown ? ` (not ${shown})` : ''}. Change the raw copy, then export a new ${kinds.length === 1 && kind === 'TIFF' ? 'TIFF' : 'PSD'}.`
  );
}

/**
 * Throws when one of the photos is a PSD or TIFF and the write holds something other than output settings.
 * `graded` lists what would grade the picture (empty = output only); as a function it is only called when a rendered
 * file is among the photos. A file kind that cannot be read stops nothing.
 */
export async function refuseGradeOnRendered(
  ctx: ToolContext,
  ids: readonly PhotoId[],
  what: string,
  graded: readonly string[] | (() => Promise<readonly string[]>)
): Promise<void> {
  if (ctx.config.renderedGuard === false || ids.length === 0) return;
  if (Array.isArray(graded) && graded.length === 0) return;
  let rendered: Array<{ id: PhotoId; fileName?: string | undefined }>;
  try {
    const rows = await readSettings(ctx, ids, ['GrainAmount']);
    rendered = rows.filter((row) => renderedKind(row.fileName) !== undefined).map((row) => ({ id: row.id, fileName: row.fileName }));
  } catch (error) {
    ctx.log.warn('rendered-file check: the file kinds could not be read', toLrError(error).message);
    return;
  }
  if (rendered.length === 0) return;
  const list = typeof graded === 'function' ? await graded() : graded;
  if (list.length === 0) return;
  throw gradeRefusal(rendered, what, list);
}

/** The same check for files whose names are already at hand (mask rows). */
export function refuseMasksOnRendered(ctx: ToolContext, files: ReadonlyArray<{ id: PhotoId; fileName?: string | undefined }>, what: string): void {
  if (ctx.config.renderedGuard === false) return;
  const rendered = files.filter((file) => renderedKind(file.fileName) !== undefined);
  if (rendered.length > 0) throw gradeRefusal(rendered, what, ['a mask and its adjustments']);
}
