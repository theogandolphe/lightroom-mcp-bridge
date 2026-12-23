/**
 * Guardrails of the lightroom-pro-edit skill. Warmth ("the v2 mistake: everything turned orange"): warmth comes
 * from one place at a time. Blues and black point: see checkBluesAndBlacks. These are warnings, never refusals.
 */
export interface GuardrailWarning {
  key: string;
  value: number;
  rule: string;
}

function num(settings: Record<string, unknown>, key: string): number | undefined {
  const value = settings[key];
  return typeof value === 'number' ? value : undefined;
}

export function checkWarmth(settings: Record<string, unknown>): GuardrailWarning[] {
  const out: GuardrailWarning[] = [];
  const add = (key: string, rule: string, test: (v: number) => boolean): void => {
    const value = num(settings, key);
    if (value !== undefined && test(value)) out.push({ key, value, rule });
  };
  add('SplitToningHighlightSaturation', 'color grading highlights saturation should stay at 12 or less', (v) => v > 12);
  add('RedSaturation', 'calibration red primary saturation should be 0', (v) => v !== 0);
  add('RedHue', 'calibration red primary hue should stay at +5 or less', (v) => v > 5);
  add('SaturationAdjustmentOrange', 'HSL Orange saturation should not be boosted (0 or less, below 0 on portraits)', (v) => v > 0);

  // Several warm sources stacked at once.
  const sources: string[] = [];
  if ((num(settings, 'SplitToningHighlightSaturation') ?? 0) > 0 && hueIsWarm(num(settings, 'SplitToningHighlightHue'))) sources.push('highlight grading');
  if ((num(settings, 'ColorGradeMidtoneSat') ?? 0) > 0 && hueIsWarm(num(settings, 'ColorGradeMidtoneHue'))) sources.push('midtone grading');
  if ((num(settings, 'SaturationAdjustmentOrange') ?? 0) > 0 || (num(settings, 'SaturationAdjustmentRed') ?? 0) > 0) sources.push('Orange/Red HSL boost');
  if ((num(settings, 'RedSaturation') ?? 0) > 0 || (num(settings, 'RedHue') ?? 0) > 5) sources.push('red calibration');
  if (sources.length >= 3) {
    out.push({ key: 'warmth', value: sources.length, rule: `warmth comes from ${sources.length} places at once (${sources.join(', ')}): keep one` });
  }
  return out;
}

function hueIsWarm(hue: number | undefined): boolean {
  return hue !== undefined && (hue <= 70 || hue >= 330);
}

/**
 * Blues and black point (base v5): the v4 base pushed skies and seas to cyan
 * (calibration blue +35 / −15, Blue hue −15) and held the blacks at 23 with its curve floor (milky).
 */
export function checkBluesAndBlacks(settings: Record<string, unknown>): GuardrailWarning[] {
  const out: GuardrailWarning[] = [];
  const add = (key: string, rule: string, test: (v: number) => boolean): void => {
    const value = num(settings, key);
    if (value !== undefined && test(value)) out.push({ key, value, rule });
  };
  add('BlueSaturation', 'calibration blue saturation above +25 pushes skies and seas to saturated cyan (v5 base: +18)', (v) => v > 25);
  add('BlueHue', 'calibration blue hue below −6 turns blue skies cyan (v5 base: 0)', (v) => v < -6);
  add('HueAdjustmentBlue', 'HSL Blue hue below −6 turns blue skies cyan (v5 base: 0)', (v) => v < -6);
  const floor = curveFloor(settings.ToneCurvePV2012);
  if (floor !== undefined && floor >= 15) {
    out.push({
      key: 'ToneCurvePV2012',
      value: floor,
      rule: `the point curve floor holds the blacks at ${floor} or above (a matte fade): keep it only for a chosen matte look (v5 base: 8)`
    });
  }
  return out;
}

/** Output level of the darkest point of a point curve given as [x1, y1, x2, y2, …]. */
function curveFloor(curve: unknown): number | undefined {
  if (!Array.isArray(curve) || curve.length < 4) return undefined;
  const values = curve.map(Number);
  if (values.some((v) => !Number.isFinite(v))) return undefined;
  let floor: number | undefined;
  let lowestX = Infinity;
  for (let i = 0; i + 1 < values.length; i += 2) {
    if ((values[i] as number) < lowestX) {
      lowestX = values[i] as number;
      floor = values[i + 1];
    }
  }
  return floor;
}

/** Every guardrail of the skill: warmth, blues, black point. */
export function checkGuardrails(settings: Record<string, unknown>): GuardrailWarning[] {
  return [...checkWarmth(settings), ...checkBluesAndBlacks(settings)];
}

export function warningText(warnings: GuardrailWarning[]): string {
  if (warnings.length === 0) return '';
  const line = (w: GuardrailWarning): string =>
    w.key === 'warmth' ? w.rule : w.key === 'ToneCurvePV2012' ? `Point curve: ${w.rule}` : `${w.key} ${w.value > 0 ? '+' : ''}${w.value} — ${w.rule}`;
  return `Guardrails (lightroom-pro-edit): ${warnings.map(line).join('; ')}.`;
}
