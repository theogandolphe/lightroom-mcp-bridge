/**
 * Copying masks from one photo to others. Each copy gets fresh ids. Gradients and pins keep their place in the
 * PREVIEW (so they follow each photo's crop and orientation, as create_mask does); AI components lose their
 * bitmap and Lightroom detects the subject, sky… again on each photo. Brush strokes stay where they are on the
 * uncropped photo. People, objects and unknown AI kinds are refused: they belong to the photo they were made on.
 */
import { LrError } from '../lr/errors.js';
import { ellipseToRadial, linearFromTable, linearToTable, type MaskFrame, maskToPreview, previewToMask, radialToEllipse } from './geometry.js';
import { AI_KINDS, kindOf, type MaskInfo, type Raw, renewIds, withoutBitmap } from './model.js';

export interface CopyNotes {
  ai: boolean;
  brush: boolean;
}

function pinText(p: readonly [number, number]): string {
  return `${p[0].toFixed(6)} ${p[1].toFixed(6)}`;
}

function movePin(component: Raw, from: MaskFrame, to: MaskFrame): void {
  if (typeof component.ReferencePoint !== 'string') return;
  const [x, y] = component.ReferencePoint.trim().split(/\s+/).map(Number);
  if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const p = previewToMask(to, maskToPreview(from, [x, y]));
  component.ReferencePoint = pinText([Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))]);
}

export function copyComponent(component: Raw, from: MaskFrame, to: MaskFrame, notes: CopyNotes): Raw {
  const { kind } = kindOf(component);
  switch (kind) {
    case 'linear': {
      const t = linearToTable(to, linearFromTable(from, component));
      return renewIds({ ...component, FullX: t.full[0], FullY: t.full[1], ZeroX: t.zero[0], ZeroY: t.zero[1] });
    }
    case 'radial':
      return renewIds({ ...component, ...ellipseToRadial(to, radialToEllipse(from, component)) });
    case 'brush':
      notes.brush = true;
      return renewIds(component);
    case 'luminance':
    case 'color':
    case 'depth':
    case 'range':
      return renewIds(component);
    default:
      if (kind === 'landscape' || kind === 'people' || (AI_KINDS as readonly string[]).includes(kind)) {
        notes.ai = true;
        const copy = renewIds(withoutBitmap(component));
        movePin(copy, from, to);
        return copy;
      }
      throw new LrError(
        'INVALID_PARAMS',
        `A component of kind "${kind}" (objects or an AI kind not known to the bridge) belongs to the photo it was made on and cannot be copied.`
      );
  }
}

/** A copy of one mask for another photo. */
export function copyMask(mask: MaskInfo, from: MaskFrame, to: MaskFrame, notes: CopyNotes): Raw {
  const components = mask.components.map((c) => copyComponent(c.raw, from, to, notes));
  const copy: Raw = renewIds<Raw>({ ...mask.raw, CorrectionMasks: [] });
  copy.CorrectionMasks = components;
  const rx = mask.raw.CorrectionReferenceX;
  const ry = mask.raw.CorrectionReferenceY;
  if (typeof rx === 'number' && typeof ry === 'number') {
    const p = previewToMask(to, maskToPreview(from, [rx, ry]));
    copy.CorrectionReferenceX = Math.min(1, Math.max(0, p[0]));
    copy.CorrectionReferenceY = Math.min(1, Math.max(0, p[1]));
  }
  return copy;
}
