/**
 * Ranges of the Develop sliders, keyed by LrDevelopController parameter name.
 *
 * GENERATED FILE: `npm run gen:params` reads the real values from Lightroom (plugin command
 * dump_param_ranges) and rewrites it. `source: "provisional"` means the values below were typed by hand
 * from the Lightroom UI and have not been checked against Lightroom yet.
 */
export interface ParamRange {
  min: number;
  max: number;
  default?: number;
}

export interface RangeTable {
  source: 'provisional' | 'lightroom';
  lrVersion?: string;
  processVersion?: string;
  /** File format of the photo the ranges were read on (Temperature and Tint differ between raw and JPEG). */
  photoFormat?: string;
  generatedAt?: string;
  /** Controller names whose range Lightroom did not give (kept from the hand-typed table). */
  unverified?: string[];
  /** true when the default values were read from Lightroom too. */
  defaultsRead?: boolean;
  ranges: Record<string, ParamRange>;
}

export const RANGE_TABLE: RangeTable = {
  "source": "lightroom",
  "lrVersion": "16.0.1",
  "processVersion": "Version 6",
  "photoFormat": "RAW",
  "generatedAt": "2026-12-05",
  "ranges": {
    "Temperature": {
      "min": 1500,
      "max": 50000
    },
    "Tint": {
      "min": -150,
      "max": 150
    },
    "Exposure": {
      "min": -5,
      "max": 5,
      "default": 0
    },
    "Contrast": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Highlights": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Shadows": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Whites": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Blacks": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Texture": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Clarity": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Dehaze": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Vibrance": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "Saturation": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ParametricShadows": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ParametricDarks": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ParametricLights": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ParametricHighlights": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ParametricShadowSplit": {
      "min": 10,
      "max": 70,
      "default": 25
    },
    "ParametricMidtoneSplit": {
      "min": 20,
      "max": 80,
      "default": 50
    },
    "ParametricHighlightSplit": {
      "min": 30,
      "max": 90,
      "default": 75
    },
    "CurveRefineSaturation": {
      "min": 0,
      "max": 100,
      "default": 100
    },
    "HueAdjustmentRed": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "HueAdjustmentOrange": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "HueAdjustmentYellow": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "HueAdjustmentGreen": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "HueAdjustmentAqua": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "HueAdjustmentBlue": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "HueAdjustmentPurple": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "HueAdjustmentMagenta": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentRed": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentOrange": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentYellow": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentGreen": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentAqua": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentBlue": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentPurple": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SaturationAdjustmentMagenta": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentRed": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentOrange": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentYellow": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentGreen": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentAqua": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentBlue": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentPurple": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "LuminanceAdjustmentMagenta": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerRed": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerOrange": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerYellow": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerGreen": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerAqua": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerBlue": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerPurple": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GrayMixerMagenta": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SplitToningShadowHue": {
      "min": 0,
      "max": 360,
      "default": 0
    },
    "SplitToningShadowSaturation": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "ColorGradeShadowLum": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ColorGradeMidtoneHue": {
      "min": 0,
      "max": 360,
      "default": 0
    },
    "ColorGradeMidtoneSat": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "ColorGradeMidtoneLum": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SplitToningHighlightHue": {
      "min": 0,
      "max": 360,
      "default": 0
    },
    "SplitToningHighlightSaturation": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "ColorGradeHighlightLum": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ColorGradeGlobalHue": {
      "min": 0,
      "max": 360,
      "default": 0
    },
    "ColorGradeGlobalSat": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "ColorGradeGlobalLum": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "SplitToningBalance": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ColorGradeBlending": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "Sharpness": {
      "min": 0,
      "max": 150,
      "default": 40
    },
    "SharpenRadius": {
      "min": 0.5,
      "max": 3,
      "default": 1
    },
    "SharpenDetail": {
      "min": 0,
      "max": 100,
      "default": 25
    },
    "SharpenEdgeMasking": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "LuminanceSmoothing": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "LuminanceNoiseReductionDetail": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "LuminanceNoiseReductionContrast": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "ColorNoiseReduction": {
      "min": 0,
      "max": 100,
      "default": 25
    },
    "ColorNoiseReductionDetail": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "ColorNoiseReductionSmoothness": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "PostCropVignetteAmount": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "PostCropVignetteMidpoint": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "PostCropVignetteFeather": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "PostCropVignetteRoundness": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "PostCropVignetteStyle": {
      "min": 1,
      "max": 3,
      "default": 1
    },
    "PostCropVignetteHighlightContrast": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "GrainAmount": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "GrainSize": {
      "min": 0,
      "max": 100,
      "default": 25
    },
    "GrainFrequency": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "Glow": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "GlowStyle": {
      "min": 0,
      "max": 4,
      "default": 1
    },
    "GlowRange": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "GlowSpread": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "GlowWarmth": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GlowDirection": {
      "min": -180,
      "max": 180,
      "default": 0
    },
    "GlowDirectionalSoftness": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "LensProfileEnable": {
      "min": 0,
      "max": 1,
      "default": 0
    },
    "AutoLateralCA": {
      "min": 0,
      "max": 1,
      "default": 0
    },
    "LensProfileDistortionScale": {
      "min": 0,
      "max": 200,
      "default": 100
    },
    "LensProfileVignettingScale": {
      "min": 0,
      "max": 200,
      "default": 100
    },
    "LensManualDistortionAmount": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "DefringePurpleAmount": {
      "min": 0,
      "max": 20,
      "default": 0
    },
    "DefringePurpleHueLo": {
      "min": 0,
      "max": 60,
      "default": 30
    },
    "DefringePurpleHueHi": {
      "min": 40,
      "max": 100,
      "default": 70
    },
    "DefringeGreenAmount": {
      "min": 0,
      "max": 20,
      "default": 0
    },
    "DefringeGreenHueLo": {
      "min": 0,
      "max": 50,
      "default": 40
    },
    "DefringeGreenHueHi": {
      "min": 50,
      "max": 100,
      "default": 60
    },
    "VignetteAmount": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "VignetteMidpoint": {
      "min": 0,
      "max": 100,
      "default": 50
    },
    "PerspectiveUpright": {
      "min": 0,
      "max": 5,
      "default": 0
    },
    "PerspectiveVertical": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "PerspectiveHorizontal": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "PerspectiveRotate": {
      "min": -10,
      "max": 10,
      "default": 0
    },
    "PerspectiveScale": {
      "min": 50,
      "max": 150,
      "default": 100
    },
    "PerspectiveAspect": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "PerspectiveX": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "PerspectiveY": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "ReshapeAmount": {
      "min": 0,
      "max": 100,
      "default": 0
    },
    "ShadowTint": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "RedHue": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "RedSaturation": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GreenHue": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "GreenSaturation": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "BlueHue": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "BlueSaturation": {
      "min": -100,
      "max": 100,
      "default": 0
    },
    "CropLeft": {
      "min": 0,
      "max": 1,
      "default": 0
    },
    "CropTop": {
      "min": 0,
      "max": 1,
      "default": 0
    },
    "CropRight": {
      "min": 0,
      "max": 1,
      "default": 1
    },
    "CropBottom": {
      "min": 0,
      "max": 1,
      "default": 1
    },
    "straightenAngle": {
      "min": -45,
      "max": 45,
      "default": 0
    },
    "CropConstrainToWarp": {
      "min": -100,
      "max": 100,
      "default": 0
    }
  },
  "defaultsRead": true
};
