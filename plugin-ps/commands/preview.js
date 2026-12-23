// preview: the composite (or one layer) of a document as an sRGB JPEG, base64, long edge `size` px (default 1600).
// - before: true renders without the "Claude" group; hideLayerIDs renders without those layers (the "before" of one
//   change). They are hidden inside a history step that is then rolled back, so the document and its history are
//   left as they were.
// - bounds {left, top, right, bottom} (document pixels) renders only that region, scaled to `size` at most: a zoom to
//   check a removal seam or sharpening at 1:1.
const photoshop = require('photoshop');
const modal = require('../modal.js');
const docs = require('../documents.js');

const imaging = photoshop.imaging;

/**
 * The size to ask getPixels for. A size that is exactly one of Photoshop's cached reductions of the region (a half, a
 * quarter…) can come back with parts blank (white) from that cache (probed on a 8306 × 4672 document, 2026-12-05);
 * one pixel less makes Photoshop resample, which was right every time.
 */
function safeTarget(size, regionEdge) {
  const target = Math.min(size, regionEdge);
  for (let level = 1; level <= 8; level++) {
    const reduced = regionEdge / Math.pow(2, level);
    if (target === Math.ceil(reduced) || target === Math.floor(reduced)) return Math.max(1, target - 1);
  }
  return target;
}

function clampBounds(b, doc) {
  const left = Math.max(0, Math.min(doc.width - 1, Math.round(b.left)));
  const top = Math.max(0, Math.min(doc.height - 1, Math.round(b.top)));
  const right = Math.max(left + 1, Math.min(doc.width, Math.round(b.right)));
  const bottom = Math.max(top + 1, Math.min(doc.height, Math.round(b.bottom)));
  return { left: left, top: top, right: right, bottom: bottom };
}

module.exports = {
  preview: async function (payload) {
    const doc = docs.get(payload.documentID);
    const size = typeof payload.size === 'number' ? Math.max(64, Math.min(4096, Math.round(payload.size))) : 1600;
    const bounds = payload.bounds && typeof payload.bounds === 'object' ? clampBounds(payload.bounds, doc) : null;
    const regionWidth = bounds ? bounds.right - bounds.left : doc.width;
    const regionHeight = bounds ? bounds.bottom - bounds.top : doc.height;
    const landscape = regionWidth >= regionHeight;
    const group = payload.before === true ? docs.claudeGroup(doc) : null;
    const hide = Array.isArray(payload.hideLayerIDs) ? payload.hideLayerIDs.filter(function (id) { return typeof id === 'number'; }) : [];
    const started = Date.now();
    const render = async function () {
      if (group) group.visible = false;
      hide.forEach(function (id) {
        docs.findLayer(doc, id).visible = false;
      });
      const options = {
        documentID: doc.id,
        targetSize: landscape ? { width: safeTarget(size, regionWidth) } : { height: safeTarget(size, regionHeight) },
        colorSpace: 'RGB',
        colorProfile: 'sRGB IEC61966-2.1',
        componentSize: 8,
        applyAlpha: true
      };
      if (bounds) options.sourceBounds = bounds;
      if (typeof payload.layerID === 'number') options.layerID = payload.layerID;
      const pixels = await imaging.getPixels(options);
      try {
        const jpeg = await imaging.encodeImageData({ imageData: pixels.imageData, base64: true });
        return {
          documentID: doc.id,
          width: pixels.imageData.width,
          height: pixels.imageData.height,
          level: pixels.level,
          before: group !== null,
          hidden: hide,
          bounds: bounds,
          jpegBase64: jpeg,
          ms: Date.now() - started
        };
      } finally {
        pixels.imageData.dispose();
      }
    };
    if (group || hide.length > 0) return modal.run(render, { documentID: doc.id, historyName: 'before preview', rollback: true });
    return modal.run(render, { commandName: 'preview' });
  }
};
