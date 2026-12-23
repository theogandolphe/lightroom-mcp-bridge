/**
 * plugin-ps/descriptors.js builds exactly the descriptors that were played in Photoshop during the probes
 *: a change here must be probed again.
 */
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugin-ps');
const d = createRequire(join(pluginDir, 'index.js'))('./descriptors.js') as Record<string, (...args: any[]) => unknown>;

const call = (name: string, ...args: unknown[]): unknown => (d[name] as (...a: unknown[]) => unknown)(...args);

describe('descriptors.js matches the probed descriptors', () => {
  it('selections', () => {
    expect(call('selectSubject')).toEqual({ _obj: 'autoCutout', sampleAllLayers: false });
    expect(call('selectEllipse', { top: 750, left: 1700, bottom: 1700, right: 2400 })).toEqual({
      _obj: 'set',
      _target: [{ _ref: 'channel', _property: 'selection' }],
      to: { _obj: 'ellipse', top: { _unit: 'pixelsUnit', _value: 750 }, left: { _unit: 'pixelsUnit', _value: 1700 }, bottom: { _unit: 'pixelsUnit', _value: 1700 }, right: { _unit: 'pixelsUnit', _value: 2400 } },
      antiAlias: true
    });
    expect(call('selectSky')).toEqual({ _obj: 'selectSky', sampleAllLayers: false });
    expect(call('luminosityRange', 'highlights', 20, { lower: 120, upper: 255 })).toEqual({
      _obj: 'colorRange', colors: { _enum: 'colors', _value: 'highlights' }, highlightsFuzziness: 20, highlightsLowerLimit: 120, colorModel: 0
    });
    expect(call('luminosityRange', 'shadows', 20, { lower: 0, upper: 60 })).toEqual({
      _obj: 'colorRange', colors: { _enum: 'colors', _value: 'shadows' }, shadowsFuzziness: 20, shadowsUpperLimit: 60, colorModel: 0
    });
    expect(call('luminosityRange', 'midtones', 20, { lower: 100, upper: 150 })).toEqual({
      _obj: 'colorRange', colors: { _enum: 'colors', _value: 'midtones' }, midtonesFuzziness: 20, midtonesLowerLimit: 100, midtonesUpperLimit: 150, colorModel: 0
    });
    expect(call('selectLayer', 26)).toEqual({ _obj: 'select', _target: [{ _ref: 'layer', _id: 26 }], makeVisible: false });
    expect(call('selectPolygon', [[3022, 1500], [3000, 2400], [3850, 2390]])).toEqual({
      _obj: 'set',
      _target: [{ _ref: 'channel', _property: 'selection' }],
      to: {
        _obj: 'polygon',
        points: {
          _objList: 'paint',
          horizontal: { list: [3022, 3000, 3850], _unit: 'pixelsUnit' },
          vertical: { list: [1500, 2400, 2390], _unit: 'pixelsUnit' }
        }
      }
    });
    expect(call('feather', 180)).toEqual({ _obj: 'feather', radius: { _unit: 'pixelsUnit', _value: 180 }, selectionModifyEffectAtCanvasBounds: false });
    expect(call('deselect')).toEqual({ _obj: 'set', _target: [{ _ref: 'channel', _property: 'selection' }], to: { _enum: 'ordinal', _value: 'none' } });
  });

  it('adjustment layers', () => {
    expect(call('makeAdjustmentLayer', 'Claude – dodge face', call('curves', [[0, 0], [110, 150], [255, 255]]))).toEqual({
      _obj: 'make',
      _target: [{ _ref: 'adjustmentLayer' }],
      using: {
        _obj: 'adjustmentLayer',
        name: 'Claude – dodge face',
        type: {
          _obj: 'curves',
          presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
          adjustment: [{
            _obj: 'curvesAdjustment',
            channel: { _ref: 'channel', _enum: 'channel', _value: 'composite' },
            curve: [{ _obj: 'paint', horizontal: 0, vertical: 0 }, { _obj: 'paint', horizontal: 110, vertical: 150 }, { _obj: 'paint', horizontal: 255, vertical: 255 }]
          }]
        }
      }
    });
    expect(call('hueSaturation', 0, -25, 0)).toEqual({
      _obj: 'hueSaturation',
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      colorize: false,
      adjustment: [{ _obj: 'hueSatAdjustmentV2', hue: 0, saturation: -25, lightness: 0 }]
    });
    expect(call('blackAndWhite', { red: 40, yellow: 60, green: 40, cyan: 60, blue: 20, magenta: 80 })).toMatchObject({ grain: 40, red: 40, magenta: 80 });
    expect(call('selectiveColor', [{ colors: 'radius', cyan: 5, yellow: -5 }])).toMatchObject({
      colorCorrection: [{ colors: { _enum: 'colors', _value: 'radius' }, cyan: { _unit: 'percentUnit', _value: 5 }, yellowColor: { _unit: 'percentUnit', _value: -5 } }]
    });
  });

  it('fill, canvas and finishing', () => {
    expect(call('contentAwareFill')).toEqual({
      _obj: 'fill',
      using: { _enum: 'fillContents', _value: 'contentAware' },
      contentAwareColorAdaptationFill: true,
      opacity: { _unit: 'percentUnit', _value: 100 },
      mode: { _enum: 'blendMode', _value: 'normal' }
    });
    expect(call('canvasSize', 8306, 4672, 'left', 'center')).toEqual({
      _obj: 'canvasSize',
      width: { _unit: 'pixelsUnit', _value: 8306 },
      height: { _unit: 'pixelsUnit', _value: 4672 },
      horizontal: { _enum: 'horizontalLocation', _value: 'left' },
      vertical: { _enum: 'verticalLocation', _value: 'center' }
    });
    expect(call('remove')).toEqual({ _obj: 'removeButton' });
    expect(call('stampVisible')).toEqual({ _obj: 'mergeVisible', duplicate: true });
    expect(call('highPass', 3)).toEqual({ _obj: 'highPass', radius: { _unit: 'pixelsUnit', _value: 3 } });
  });

  it('Find Distractions: the wire removal as played on 2026-12-06, and the people find (not confirmed)', () => {
    expect(call('removeWires')).toEqual({ _obj: 'removeWireDistractors', sampleAllLayers: false, outputToNewLayer: true });
    expect(call('findPeople')).toEqual({ _obj: 'findPeopleDistractors', sampleAllLayers: false, outputToNewLayer: true });
  });
});
