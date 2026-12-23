// Every batchPlay descriptor the plugin plays, in one place (lint:ps refuses `_obj:` anywhere else).
// Each builder names the date it was probed in Photoshop 27.10 on a 16-bit 7008x4672 test file in
// Pictures\Claude Exports\Claude P9 tests, and what was checked (read back, measured, or looked at).
// Photoshop's quirks: green is spelled `grain` in RGB colors; reds are `radius` in Selective Color.

function px(value) {
  return { _unit: 'pixelsUnit', _value: value };
}

function percent(value) {
  return { _unit: 'percentUnit', _value: value };
}

const TARGET_LAYER = { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' };
const SELECTION = { _ref: 'channel', _property: 'selection' };

module.exports = {
  // ---- Reading (batch_get, no modal scope) -------------------------------------------------------------
  /** 2026-12-05: returns {selection: rectangle bounds} or no `selection` key when nothing is selected. */
  getSelectionBounds: function (documentID) {
    return { _obj: 'get', _target: [{ _property: 'selection' }, { _ref: 'document', _id: documentID }] };
  },
  /** 2026-12-05: the settings of an adjustment layer, as they were made (used to read back). */
  getAdjustment: function (documentID, layerID) {
    return { _obj: 'get', _target: [{ _property: 'adjustment' }, { _ref: 'layer', _id: layerID }, { _ref: 'document', _id: documentID }] };
  },

  // ---- C1 selections -----------------------------------------------------------------------------------
  /** 2026-12-05: Select > Subject, local; 4.8 s on 33 MP; selection bounds matched the two people. */
  selectSubject: function () {
    return { _obj: 'autoCutout', sampleAllLayers: false };
  },
  /** 2026-12-05, recorded (Select > Sky by hand) then played: local, 3.5 s on 33 MP; a clean mask with soft sea. */
  selectSky: function () {
    return { _obj: 'selectSky', sampleAllLayers: false };
  },
  /**
   * 2026-12-05, recorded (Select > Color Range, Highlights) then played (60 ms): a luminosity range. range
   * "highlights" (lower bound), "shadows" (upper bound) or "midtones" (both); fuzziness 0–100; bounds 0–255. The
   * shadows and midtones keys were probed by script the same day: a higher shadows bound or a wider midtones band
   * selected more. It searches only inside the active selection: deselect first for the whole photo.
   */
  luminosityRange: function (range, fuzziness, bounds) {
    const descriptor = { _obj: 'colorRange', colors: { _enum: 'colors', _value: range } };
    descriptor[range + 'Fuzziness'] = fuzziness;
    if (range !== 'shadows') descriptor[range + 'LowerLimit'] = bounds.lower;
    if (range !== 'highlights') descriptor[range + 'UpperLimit'] = bounds.upper;
    descriptor.colorModel = 0;
    return descriptor;
  },
  /** 2026-12-05 (bounds in document pixels). */
  selectRectangle: function (b) {
    return { _obj: 'set', _target: [SELECTION], to: { _obj: 'rectangle', top: px(b.top), left: px(b.left), bottom: px(b.bottom), right: px(b.right) } };
  },
  /** 2026-12-05, recorded (Lasso) then played: a free-form selection; points [[x, y], …] in document pixels. */
  selectPolygon: function (points) {
    return {
      _obj: 'set',
      _target: [SELECTION],
      to: {
        _obj: 'polygon',
        points: {
          _objList: 'paint',
          horizontal: { list: points.map(function (p) { return p[0]; }), _unit: 'pixelsUnit' },
          vertical: { list: points.map(function (p) { return p[1]; }), _unit: 'pixelsUnit' }
        }
      }
    };
  },
  /** 2026-12-05 (bounds of the ellipse's box, document pixels). */
  selectEllipse: function (b) {
    return { _obj: 'set', _target: [SELECTION], to: { _obj: 'ellipse', top: px(b.top), left: px(b.left), bottom: px(b.bottom), right: px(b.right) }, antiAlias: true };
  },
  /** 2026-12-05: 180 px on a face gave a soft falloff with no visible edge. */
  feather: function (radius) {
    return { _obj: 'feather', radius: px(radius), selectionModifyEffectAtCanvasBounds: false };
  },
  /** 2026-12-05. */
  deselect: function () {
    return { _obj: 'set', _target: [SELECTION], to: { _enum: 'ordinal', _value: 'none' } };
  },

  // ---- Layers ------------------------------------------------------------------------------------------
  /** 2026-12-05, recorded (a click in the Layers panel) and played before Remove: makes this layer the active one. */
  selectLayer: function (layerID) {
    return { _obj: 'select', _target: [{ _ref: 'layer', _id: layerID }], makeVisible: false };
  },
  /** 2026-12-05: "stamp visible": a new pixel layer of everything visible, above the active layer (84 ms). Photoshop names it "Layer N": rename it in the same step. */
  stampVisible: function () {
    return { _obj: 'mergeVisible', duplicate: true };
  },
  /** 2026-12-05: renames the active layer. */
  renameActiveLayer: function (name) {
    return { _obj: 'set', _target: [TARGET_LAYER], to: { _obj: 'layer', name: name } };
  },

  // ---- C2 / C5 content-aware fill ------------------------------------------------------------------------
  /**
   * 2026-12-05: Edit > Fill > Content-Aware on the selection of the active pixel layer, local, about 1–2 s.
   * Good on sea and sky (a 16:9 extension); poor next to people: it samples them (a removal beside two people was
   * filled with their hair): use `remove` there.
   */
  contentAwareFill: function () {
    return { _obj: 'fill', using: { _enum: 'fillContents', _value: 'contentAware' }, contentAwareColorAdaptationFill: true, opacity: percent(100), mode: { _enum: 'blendMode', _value: 'normal' } };
  },
  /**
   * 2026-12-05, recorded (Edit > Content-Aware Fill, Output To New Layer). The sampling area the user painted out is not
   * in the descriptor (it still says Auto): a script cannot keep the people out this way. By hand the result next to
   * two people was not clean either (ghosts, a repeated cliff). Not played.
   */
  contentAwareFillWorkspace: function () {
    return {
      _obj: 'cafWorkspace',
      cafSamplingRegion: { _enum: 'cafSamplingRegion', _value: 'cafSamplingRegionAuto' },
      cafSampleAllLayers: false,
      cafColorAdaptationLevel: { _enum: 'cafColorAdaptationLevel', _value: 'cafColorAdaptationDefault' },
      cafRotationAmount: { _enum: 'cafRotationAmount', _value: 'cafRotationAmountNone' },
      cafScale: false,
      cafMirror: false,
      cafOutput: { _enum: 'cafOutput', _value: 'cafOutputToNewLayer' }
    };
  },
  /**
   * 2026-12-05, recorded (Remove on the floating task bar) then played on a lasso over the Background; 12–16 s;
   * writes a new layer "Remove tool edits N" above the active layer (rename and move it in the same step). Not
   * deterministic. Follows the Remove Tool's Generative AI option: Auto gave the best results next to people (and may
   * call the cloud), Off (local) left smeared patches.
   */
  remove: function () {
    return { _obj: 'removeButton' };
  },
  /**
   * 2026-12-06, Photoshop 27.11.1: Remove Tool > Find distractions > Wires and cables > Remove. Found in Photoshop's
   * action terminology (Photoshop.exe, 2026 and 2027: "removeWireDistractors … Remove Wires and Cables … imageReference
   * <<sampleAllLayers boolean, outputToNewLayer boolean>>"), then played on a copy of a 16-bit ProPhoto PSD (4485×6727,
   * one frame) with the photo layer active: 30 s, a new layer "Remove tool edits" just above the active layer holding
   * only the fills (five power lines, a mast, a wall cable, a few small fixtures), the photo layer untouched. It reads the
   * active layer only (sampleAllLayers false), which must be a single visible, non-transparent pixel layer. Photoshop's
   * own tooltip says it "does not use generative AI". When it finds nothing its message is "Couldn't find any wire
   * distractions" (to see in a run).
   */
  removeWires: function () {
    return { _obj: 'removeWireDistractors', sampleAllLayers: false, outputToNewLayer: true };
  },
  /**
   * NOT CONFIRMED. Remove Tool > Find distractions > People > Find ("Find People in Background"), same terminology keys
   * as removeWires. Played the same way on a copy of the Nice portrait (2026-12-06, dialog option dontDisplay), it never
   * returned: Photoshop sat idle with the plugin's modal scope open, most likely waiting in the Remove Tool for a click on
   * Remove. Select > People in Background (`selectPeopleDistractors`) answered "not currently available" (a prerelease
   * feature in 27.11). Not used by any tool until a recording by hand shows what follows the Find.
   */
  findPeople: function () {
    return { _obj: 'findPeopleDistractors', sampleAllLayers: false, outputToNewLayer: true };
  },
  /** 2026-12-05: Image > Duplicate, merged (one layer); 255 ms. The copy is a new unsaved document. */
  duplicateDocument: function (documentID, name) {
    return { _obj: 'duplicate', _target: [{ _ref: 'document', _id: documentID }], name: name, merged: true };
  },
  /** 2026-12-05: Image > Canvas Size; horizontal "left" | "center" | "right", vertical "top" | "center" | "bottom". */
  canvasSize: function (width, height, horizontal, vertical) {
    return {
      _obj: 'canvasSize',
      width: px(width),
      height: px(height),
      horizontal: { _enum: 'horizontalLocation', _value: horizontal || 'center' },
      vertical: { _enum: 'verticalLocation', _value: vertical || 'center' }
    };
  },

  // ---- C3 adjustment layers (with a selection active, the selection becomes the layer mask) --------------
  /** 2026-12-05: Layer > New Adjustment Layer; `type` from one of the builders below; 8–40 ms. */
  makeAdjustmentLayer: function (name, type) {
    return { _obj: 'make', _target: [{ _ref: 'adjustmentLayer' }], using: { _obj: 'adjustmentLayer', name: name, type: type } };
  },
  /** 2026-12-05, read back exact. points: [[input, output], …] 0–255; channel "composite" | "red" | "green" | "blue". */
  curves: function (points, channel) {
    return {
      _obj: 'curves',
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      adjustment: [{
        _obj: 'curvesAdjustment',
        channel: { _ref: 'channel', _enum: 'channel', _value: channel || 'composite' },
        curve: points.map(function (p) { return { _obj: 'paint', horizontal: p[0], vertical: p[1] }; })
      }]
    };
  },
  /** 2026-12-05, read back exact (master hue / saturation / lightness). */
  hueSaturation: function (hue, saturation, lightness) {
    return {
      _obj: 'hueSaturation',
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      colorize: false,
      adjustment: [{ _obj: 'hueSatAdjustmentV2', hue: hue, saturation: saturation, lightness: lightness }]
    };
  },
  /** 2026-12-05, read back exact. */
  levels: function (inputBlack, inputWhite, gamma) {
    return {
      _obj: 'levels',
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      adjustment: [{ _obj: 'levelsAdjustment', channel: { _ref: 'channel', _enum: 'channel', _value: 'composite' }, input: [inputBlack, inputWhite], gamma: gamma }]
    };
  },
  /** 2026-12-05, read back exact; each level is [cyan–red, magenta–green, yellow–blue], −100…100. */
  colorBalance: function (shadows, midtones, highlights) {
    return { _obj: 'colorBalance', shadowLevels: shadows, midtoneLevels: midtones, highlightLevels: highlights, preserveLuminosity: true };
  },
  /** 2026-12-05, read back exact; mix of each color family (percent). */
  blackAndWhite: function (mix) {
    return {
      _obj: 'blackAndWhite',
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      red: mix.red, yellow: mix.yellow, grain: mix.green, cyan: mix.cyan, blue: mix.blue, magenta: mix.magenta,
      useTint: false
    };
  },
  /** 2026-12-05: colors "radius" (reds), "yellows", "greens", "cyans", "blues", "magentas", "whites", "neutrals", "blacks". */
  selectiveColor: function (corrections) {
    return {
      _obj: 'selectiveColor',
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      method: { _enum: 'correctionMethod', _value: 'relative' },
      colorCorrection: corrections.map(function (c) {
        return { colors: { _enum: 'colors', _value: c.colors }, cyan: percent(c.cyan || 0), magenta: percent(c.magenta || 0), yellowColor: percent(c.yellow || 0), black: percent(c.black || 0) };
      })
    };
  },
  /** 2026-12-05: stops [{r, g, b, at: 0–1}], read back with the same stops. */
  gradientMap: function (stops) {
    return {
      _obj: 'gradientMapClass',
      gradient: {
        _obj: 'gradientClassEvent',
        name: 'Claude',
        gradientForm: { _enum: 'gradientForm', _value: 'customStops' },
        interfaceIconFrameDimmed: 4096,
        colors: stops.map(function (s) {
          return { _obj: 'colorStop', color: { _obj: 'RGBColor', red: s.r, grain: s.g, blue: s.b }, type: { _enum: 'colorStopType', _value: 'userStop' }, location: Math.round(s.at * 4096), midpoint: 50 };
        }),
        transparency: [
          { _obj: 'transferSpec', opacity: percent(100), location: 0, midpoint: 50 },
          { _obj: 'transferSpec', opacity: percent(100), location: 4096, midpoint: 50 }
        ]
      }
    };
  },

  // ---- Finishing (on a stamped layer) -------------------------------------------------------------------
  /** 2026-12-05: Filter > Sharpen > Smart Sharpen, 915 ms on 33 MP. Judge the effect at 1:1 (zoom). */
  smartSharpen: function (amount, radius, noiseReduction) {
    return {
      _obj: 'smartSharpen',
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      useLegacy: false,
      amount: percent(amount),
      radius: px(radius),
      noiseReduction: percent(noiseReduction || 0),
      blur: { _enum: 'blurType', _value: 'gaussianBlur' }
    };
  },
  /** 2026-12-05: Filter > Other > High Pass, 414 ms; the layer reads mid-gray (128), to blend in Overlay / Soft Light. */
  highPass: function (radius) {
    return { _obj: 'highPass', radius: px(radius) };
  },
  /** 2026-12-05: Filter > Noise > Add Noise (grain), 156 ms. */
  addNoise: function (amount, monochromatic) {
    return { _obj: 'addNoise', distort: { _enum: 'distort', _value: 'gaussianDistribution' }, noise: percent(amount), monochromatic: monochromatic !== false };
  }
};
