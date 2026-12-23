/**
 * Develop settings known to the bridge.
 *
 * A setting is identified by its key in Lightroom's settings table (the names returned by
 * `photo:getDevelopSettings()` and stored in presets, e.g. `Exposure2012`). `controller` is the name of
 * the same slider for LrDevelopController (`Exposure`), used to look up its range.
 */

export const GROUPS = [
  'whiteBalance',
  'exposure',
  'tone',
  'presence',
  'toneCurve',
  'colorMixer',
  'colorGrading',
  'detail',
  'lens',
  'transform',
  'effects',
  'calibration',
  'profile',
  'crop',
  'masks',
  'other'
] as const;
export type Group = (typeof GROUPS)[number];

export const GROUP_LABELS: Record<Group, string> = {
  whiteBalance: 'White balance',
  exposure: 'Exposure',
  tone: 'Tone',
  presence: 'Presence',
  toneCurve: 'Tone curve',
  colorMixer: 'Color mixer',
  colorGrading: 'Color grading',
  detail: 'Detail',
  lens: 'Lens corrections',
  transform: 'Transform',
  effects: 'Effects',
  calibration: 'Calibration',
  profile: 'Profile',
  crop: 'Crop',
  masks: 'Masks',
  other: 'Other'
};

/** What a preset of the "look" kind contains (the lightroom-pro-edit skill): no WB, exposure, crop, geometry, detail, masks. */
export const LOOK_GROUPS: readonly Group[] = [
  'tone',
  'presence',
  'toneCurve',
  'colorMixer',
  'colorGrading',
  'effects',
  'calibration',
  'profile'
];

export type ParamType = 'number' | 'string' | 'boolean' | 'curve' | 'table';

export interface ParamDef {
  /** Key in Lightroom's settings table. */
  key: string;
  /** Name for LrDevelopController (defaults to the key). */
  controller: string;
  group: Group;
  type: ParamType;
  /** Name shown to people, also accepted as an alias. */
  label: string;
  aliases: string[];
  /** Allowed values of a string setting. */
  values?: readonly string[];
  /** false: read-only for set_develop_settings (dedicated tool, or not safe to write). */
  writable: boolean;
}

interface Options {
  controller?: string;
  type?: ParamType;
  aliases?: string[];
  values?: readonly string[];
  writable?: boolean;
}

const defs: ParamDef[] = [];

function add(group: Group, key: string, label: string, options: Options = {}): void {
  defs.push({
    key,
    controller: options.controller ?? key,
    group,
    type: options.type ?? 'number',
    label,
    aliases: options.aliases ?? [],
    values: options.values,
    writable: options.writable ?? true
  });
}

export const WHITE_BALANCE_VALUES = [
  'As Shot',
  'Auto',
  'Custom',
  'Daylight',
  'Cloudy',
  'Shade',
  'Tungsten',
  'Fluorescent',
  'Flash'
] as const;

// White balance
add('whiteBalance', 'WhiteBalance', 'White balance preset', { type: 'string', values: WHITE_BALANCE_VALUES, aliases: ['WB'] });
add('whiteBalance', 'Temperature', 'Temperature', { aliases: ['Temp'] });
add('whiteBalance', 'Tint', 'Tint');

// Basic panel
add('exposure', 'Exposure2012', 'Exposure', { controller: 'Exposure' });
add('tone', 'Contrast2012', 'Contrast', { controller: 'Contrast' });
add('tone', 'Highlights2012', 'Highlights', { controller: 'Highlights' });
add('tone', 'Shadows2012', 'Shadows', { controller: 'Shadows' });
add('tone', 'Whites2012', 'Whites', { controller: 'Whites' });
add('tone', 'Blacks2012', 'Blacks', { controller: 'Blacks' });
add('presence', 'Texture', 'Texture');
add('presence', 'Clarity2012', 'Clarity', { controller: 'Clarity' });
add('presence', 'Dehaze', 'Dehaze');
add('presence', 'Vibrance', 'Vibrance');
add('presence', 'Saturation', 'Saturation');

// Tone curve
add('toneCurve', 'ParametricShadows', 'Curve shadows region');
add('toneCurve', 'ParametricDarks', 'Curve darks region');
add('toneCurve', 'ParametricLights', 'Curve lights region');
add('toneCurve', 'ParametricHighlights', 'Curve highlights region');
add('toneCurve', 'ParametricShadowSplit', 'Curve shadow split');
add('toneCurve', 'ParametricMidtoneSplit', 'Curve midtone split');
add('toneCurve', 'ParametricHighlightSplit', 'Curve highlight split');
add('toneCurve', 'ToneCurvePV2012', 'Point curve', { type: 'curve', aliases: ['Tone curve', 'RGB curve'] });
add('toneCurve', 'ToneCurvePV2012Red', 'Red point curve', { type: 'curve', aliases: ['Red curve'] });
add('toneCurve', 'ToneCurvePV2012Green', 'Green point curve', { type: 'curve', aliases: ['Green curve'] });
add('toneCurve', 'ToneCurvePV2012Blue', 'Blue point curve', { type: 'curve', aliases: ['Blue curve'] });
add('toneCurve', 'ToneCurveName2012', 'Point curve name', { type: 'string' });
add('toneCurve', 'CurveRefineSaturation', 'Curve refine saturation');

// Color mixer (HSL), point color, B&W mix
export const MIXER_COLORS = ['Red', 'Orange', 'Yellow', 'Green', 'Aqua', 'Blue', 'Purple', 'Magenta'] as const;
for (const [prefix, word] of [
  ['HueAdjustment', 'hue'],
  ['SaturationAdjustment', 'saturation'],
  ['LuminanceAdjustment', 'luminance']
] as const) {
  for (const color of MIXER_COLORS) {
    add('colorMixer', `${prefix}${color}`, `${color} ${word}`, {
      aliases: [`HSL ${color} ${word}`, `${word} ${color}`, ...(word === 'saturation' ? [`${color} sat`] : []), ...(word === 'luminance' ? [`${color} lum`] : [])]
    });
  }
}
for (const color of MIXER_COLORS) {
  add('colorMixer', `GrayMixer${color}`, `B&W mix ${color}`);
}
add('colorMixer', 'PointColors', 'Point color', { type: 'table', writable: false });
add('colorMixer', 'ConvertToGrayscale', 'Black & white', { type: 'boolean', writable: false });

// Color grading (shadows and highlights keep their Split Toning names)
add('colorGrading', 'SplitToningShadowHue', 'Grading shadows hue', { aliases: ['Shadow hue', 'ColorGradeShadowHue'] });
add('colorGrading', 'SplitToningShadowSaturation', 'Grading shadows saturation', { aliases: ['Shadow saturation', 'ColorGradeShadowSat'] });
add('colorGrading', 'ColorGradeShadowLum', 'Grading shadows luminance');
add('colorGrading', 'ColorGradeMidtoneHue', 'Grading midtones hue');
add('colorGrading', 'ColorGradeMidtoneSat', 'Grading midtones saturation');
add('colorGrading', 'ColorGradeMidtoneLum', 'Grading midtones luminance');
add('colorGrading', 'SplitToningHighlightHue', 'Grading highlights hue', { aliases: ['Highlight hue', 'ColorGradeHighlightHue'] });
add('colorGrading', 'SplitToningHighlightSaturation', 'Grading highlights saturation', { aliases: ['Highlight saturation', 'ColorGradeHighlightSat'] });
add('colorGrading', 'ColorGradeHighlightLum', 'Grading highlights luminance');
add('colorGrading', 'ColorGradeGlobalHue', 'Grading global hue');
add('colorGrading', 'ColorGradeGlobalSat', 'Grading global saturation');
add('colorGrading', 'ColorGradeGlobalLum', 'Grading global luminance');
add('colorGrading', 'SplitToningBalance', 'Grading balance', { aliases: ['Balance', 'ColorGradeBalance'] });
add('colorGrading', 'ColorGradeBlending', 'Grading blending', { aliases: ['Blending'] });

// Detail
add('detail', 'Sharpness', 'Sharpening amount', { aliases: ['Sharpening'] });
add('detail', 'SharpenRadius', 'Sharpening radius');
add('detail', 'SharpenDetail', 'Sharpening detail');
add('detail', 'SharpenEdgeMasking', 'Sharpening masking');
add('detail', 'LuminanceSmoothing', 'Luminance noise reduction', { aliases: ['Noise reduction'] });
add('detail', 'LuminanceNoiseReductionDetail', 'Luminance noise reduction detail');
add('detail', 'LuminanceNoiseReductionContrast', 'Luminance noise reduction contrast');
add('detail', 'ColorNoiseReduction', 'Color noise reduction');
add('detail', 'ColorNoiseReductionDetail', 'Color noise reduction detail');
add('detail', 'ColorNoiseReductionSmoothness', 'Color noise reduction smoothness');

// Effects
add('effects', 'PostCropVignetteAmount', 'Vignette amount', { aliases: ['Vignette'] });
add('effects', 'PostCropVignetteMidpoint', 'Vignette midpoint');
add('effects', 'PostCropVignetteFeather', 'Vignette feather');
add('effects', 'PostCropVignetteRoundness', 'Vignette roundness');
add('effects', 'PostCropVignetteStyle', 'Vignette style');
add('effects', 'PostCropVignetteHighlightContrast', 'Vignette highlights');
add('effects', 'GrainAmount', 'Grain amount', { aliases: ['Grain'] });
add('effects', 'GrainSize', 'Grain size');
add('effects', 'GrainFrequency', 'Grain roughness');
// Glow (Lightroom Classic 16): a soft light around the bright areas. The style is a number: 0 Diffusion,
// 1 Bloom (Lightroom's default), 2 Halation, 3 Motion, 4 Streak; direction and directional softness only shape
// the Motion and Streak styles.
add('effects', 'Glow', 'Glow amount', { aliases: ['Glow'] });
add('effects', 'GlowStyle', 'Glow style');
add('effects', 'GlowRange', 'Glow range');
add('effects', 'GlowSpread', 'Glow spread');
add('effects', 'GlowWarmth', 'Glow warmth');
add('effects', 'GlowDirection', 'Glow direction');
add('effects', 'GlowDirectionalSoftness', 'Glow directional softness');

// Lens corrections
add('lens', 'LensProfileEnable', 'Lens profile corrections');
add('lens', 'AutoLateralCA', 'Remove chromatic aberration');
// The profile Lightroom matched (empty when it found none): read to know the corrections do something.
add('lens', 'LensProfileName', 'Lens profile', { type: 'string', writable: false });
add('lens', 'LensProfileDistortionScale', 'Lens profile distortion');
add('lens', 'LensProfileVignettingScale', 'Lens profile vignetting');
add('lens', 'LensManualDistortionAmount', 'Manual distortion');
add('lens', 'DefringePurpleAmount', 'Defringe purple amount');
add('lens', 'DefringePurpleHueLo', 'Defringe purple hue low');
add('lens', 'DefringePurpleHueHi', 'Defringe purple hue high');
add('lens', 'DefringeGreenAmount', 'Defringe green amount');
add('lens', 'DefringeGreenHueLo', 'Defringe green hue low');
add('lens', 'DefringeGreenHueHi', 'Defringe green hue high');
add('lens', 'VignetteAmount', 'Lens vignetting amount');
add('lens', 'VignetteMidpoint', 'Lens vignetting midpoint');

// Transform
add('transform', 'PerspectiveUpright', 'Upright mode');
add('transform', 'PerspectiveVertical', 'Vertical perspective');
add('transform', 'PerspectiveHorizontal', 'Horizontal perspective');
add('transform', 'PerspectiveRotate', 'Transform rotate');
add('transform', 'PerspectiveScale', 'Transform scale');
add('transform', 'PerspectiveAspect', 'Transform aspect');
add('transform', 'PerspectiveX', 'Transform X offset');
add('transform', 'PerspectiveY', 'Transform Y offset');
// Lightroom Classic 16: how much of the Upright correction is a reshaping of the frame (the Projection slider).
add('transform', 'ReshapeAmount', 'Upright projection', { aliases: ['Projection'] });

// Calibration
add('calibration', 'ShadowTint', 'Calibration shadow tint');
add('calibration', 'RedHue', 'Calibration red hue', { aliases: ['Red primary hue'] });
add('calibration', 'RedSaturation', 'Calibration red saturation', { aliases: ['Red primary saturation'] });
add('calibration', 'GreenHue', 'Calibration green hue', { aliases: ['Green primary hue'] });
add('calibration', 'GreenSaturation', 'Calibration green saturation', { aliases: ['Green primary saturation'] });
add('calibration', 'BlueHue', 'Calibration blue hue', { aliases: ['Blue primary hue'] });
add('calibration', 'BlueSaturation', 'Calibration blue saturation', { aliases: ['Blue primary saturation'] });

// Profile
add('profile', 'CameraProfile', 'Camera profile', { type: 'string', writable: false });
add('profile', 'ProcessVersion', 'Process version', { type: 'string', writable: false });
add('profile', 'Look', 'Profile (look)', { type: 'table', writable: false });

// Crop: written by set_crop only
add('crop', 'CropLeft', 'Crop left', { writable: false });
add('crop', 'CropTop', 'Crop top', { writable: false });
add('crop', 'CropRight', 'Crop right', { writable: false });
add('crop', 'CropBottom', 'Crop bottom', { writable: false });
add('crop', 'CropAngle', 'Crop angle', { controller: 'straightenAngle', writable: false });
add('crop', 'CropConstrainToWarp', 'Crop constrained to warp', { writable: false });
add('crop', 'HasCrop', 'Has crop', { type: 'boolean', writable: false });

// Masks
add('masks', 'MaskGroupBasedCorrections', 'Masks', { type: 'table', writable: false });
add('masks', 'EnableMaskGroupBasedCorrections', 'Masks enabled', { type: 'boolean', writable: false });

export const PARAMS: readonly ParamDef[] = defs;

/** Controller parameter names whose range is read from Lightroom (developer command dump_param_ranges). */
export function controllerNames(): string[] {
  return PARAMS.filter((p) => p.type === 'number').map((p) => p.controller);
}
