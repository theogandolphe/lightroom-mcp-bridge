/**
 * Camera Raw preset files (.xmp), in the format Lightroom Classic 15.6 writes for user presets
 * (checked on presets Lightroom saved itself): `crs:` attributes on one rdf:Description, Name / Group
 * as rdf:Alt, point curves as rdf:Seq of "x, y", the profile as a stubbed crs:Look.
 *
 * Two ways to make one:
 * - derivePresetXmp: copy of an existing preset file with some values changed (exact otherwise);
 * - buildPresetXmp: a new file from a settings table (e.g. a photo's look).
 */
import { randomUUID } from 'node:crypto';
import { LrError } from '../lr/errors.js';
import { findParam, rangeOf } from './params.js';

export const CURVE_KEYS = ['ToneCurvePV2012', 'ToneCurvePV2012Red', 'ToneCurvePV2012Green', 'ToneCurvePV2012Blue'] as const;

export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 32 uppercase hex characters, like crs:UUID. */
export function newPresetUuid(): string {
  return randomUUID().replace(/-/g, '').toUpperCase();
}

/** "Travel 26 - 1 Warm Base v3" → "Travel 26 - 1 Warm Base v3.xmp" (only characters the plugin accepts). */
export function presetFileName(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9 \-_&().,']/g, '_').replace(/\.{2,}/g, '.').trim();
  if (!/^[A-Za-z0-9]/.test(clean)) throw new LrError('INVALID_PARAMS', 'A preset name must start with a letter or a digit.');
  return `${clean}.xmp`;
}

function formatNumber(key: string, value: number): string {
  const rounded = Math.round(value * 100) / 100;
  const def = findParam(key);
  const range = def ? rangeOf(def) : undefined;
  const signed = range !== undefined && range.min < 0;
  return signed && rounded > 0 ? `+${rounded}` : String(rounded);
}

export function formatXmpValue(key: string, value: unknown): string {
  if (typeof value === 'number') return formatNumber(key, value);
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'string') return escapeXml(value);
  throw new LrError('INVALID_PARAMS', `${key}: only numbers, texts and true/false can be written as a preset attribute.`);
}

function curveSeq(key: string, points: readonly number[], indent: string): string {
  const items: string[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) items.push(`${indent}  <rdf:li>${points[i]}, ${points[i + 1]}</rdf:li>`);
  return `${indent}<crs:${key}>\n${indent} <rdf:Seq>\n${items.join('\n')}\n${indent} </rdf:Seq>\n${indent}</crs:${key}>`;
}

function isCurve(value: unknown): value is number[] {
  return Array.isArray(value) && value.length >= 4 && value.length % 2 === 0 && value.every((n) => typeof n === 'number');
}

function altText(tag: string, text: string): string {
  const inner = text === '' ? '<rdf:li xml:lang="x-default"/>' : `<rdf:li xml:lang="x-default">${escapeXml(text)}</rdf:li>`;
  return `   <crs:${tag}>\n    <rdf:Alt>\n     ${inner}\n    </rdf:Alt>\n   </crs:${tag}>`;
}

/** Stubbed profile reference, as Lightroom writes it: the profile itself is found by its UUID. */
function lookElement(look: Record<string, unknown>): string {
  const attrs: string[] = [];
  for (const key of ['Name', 'Amount', 'UUID', 'SupportsAmount', 'SupportsMonochrome', 'SupportsOutputReferred', 'Copyright']) {
    const value = look[key];
    if (value === undefined || value === null || typeof value === 'object') continue;
    attrs.push(`     crs:${key}="${typeof value === 'boolean' ? String(value) : escapeXml(String(value))}"`);
  }
  attrs.push('     crs:Stubbed="true"');
  const group = (look.Group as Record<string, unknown> | undefined)?.['x-default'];
  const groupXml =
    typeof group === 'string'
      ? `\n    <crs:Group>\n     <rdf:Alt>\n      <rdf:li xml:lang="x-default">${escapeXml(group)}</rdf:li>\n     </rdf:Alt>\n    </crs:Group>`
      : '';
  return `   <crs:Look>\n    <rdf:Description\n${attrs.join('\n')}>${groupXml}\n    </rdf:Description>\n   </crs:Look>`;
}

export interface NewPreset {
  name: string;
  group: string;
  settings: Record<string, unknown>;
  uuid?: string;
}

/** A new preset file from a settings table. Tables other than point curves and Look are left out. */
export function buildPresetXmp(preset: NewPreset): { xmp: string; uuid: string; written: string[]; skipped: string[] } {
  const uuid = preset.uuid ?? newPresetUuid();
  const { Look: look, ProcessVersion: processVersion, ...rest } = preset.settings;
  const header: Array<[string, string]> = [
    ['PresetType', 'Normal'],
    ['Cluster', ''],
    ['UUID', uuid],
    ['SupportsAmount2', 'True'],
    ['SupportsAmount', 'True'],
    ['SupportsColor', 'True'],
    ['SupportsMonochrome', 'True'],
    ['SupportsHighDynamicRange', 'True'],
    ['SupportsNormalDynamicRange', 'True'],
    ['SupportsSceneReferred', 'True'],
    ['SupportsOutputReferred', 'True'],
    ['RequiresRGBTables', 'False'],
    ['ShowInPresets', 'True'],
    ['ShowInQuickActions', 'False'],
    ['CameraModelRestriction', ''],
    ['Copyright', ''],
    ['ContactInfo', ''],
    ['Version', '18.7']
  ];
  if (typeof processVersion === 'string') header.push(['ProcessVersion', escapeXml(processVersion)]);

  const attrs: string[] = header.map(([k, v]) => `   crs:${k}="${v}"`);
  const curves: string[] = [];
  const written: string[] = [];
  const skipped: string[] = [];
  for (const [key, value] of Object.entries(rest)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) {
      skipped.push(key);
      continue;
    }
    if ((CURVE_KEYS as readonly string[]).includes(key) && isCurve(value)) {
      curves.push(curveSeq(key, value, '   '));
      written.push(key);
    } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
      attrs.push(`   crs:${key}="${formatXmpValue(key, value)}"`);
      written.push(key);
    } else {
      skipped.push(key);
    }
  }
  if (look && typeof look === 'object' && !Array.isArray(look) && typeof (look as Record<string, unknown>).UUID === 'string') {
    written.push('Look');
  } else if (look !== undefined) {
    skipped.push('Look');
  }
  attrs.push('   crs:HasSettings="True">');

  const body = [
    altText('Name', preset.name),
    altText('ShortName', ''),
    altText('SortName', ''),
    altText('Group', preset.group),
    altText('Description', ''),
    ...curves,
    ...(written.includes('Look') ? [lookElement(look as Record<string, unknown>)] : [])
  ];
  const xmp = [
    '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000 1.000000, 0000/00/00-00:00:00        ">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '  <rdf:Description rdf:about=""',
    '    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"',
    ...attrs,
    ...body,
    '  </rdf:Description>',
    ' </rdf:RDF>',
    '</x:xmpmeta>',
    ''
  ].join('\n');
  return { xmp, uuid, written, skipped };
}

/** Start and end of the main rdf:Description start tag (the one holding the crs: attributes). */
function mainTag(xmp: string): { start: number; end: number } {
  const start = xmp.indexOf('<rdf:Description');
  const end = start < 0 ? -1 : xmp.indexOf('>', start);
  if (start < 0 || end < 0 || !xmp.slice(start, end).includes('crs:')) {
    throw new LrError('INVALID_PARAMS', 'The base preset file is not in the expected Camera Raw format.');
  }
  return { start, end };
}

function replaceAlt(xmp: string, tag: string, text: string, before: number): string {
  const open = xmp.indexOf(`<crs:${tag}>`);
  if (open < 0 || open > before) throw new LrError('INVALID_PARAMS', `The base preset file has no crs:${tag}.`);
  const close = xmp.indexOf(`</crs:${tag}>`, open);
  const block = xmp.slice(open, close);
  const replaced = block.replace(
    /<rdf:li xml:lang="x-default"(?:\/>|>[^<]*<\/rdf:li>)/,
    `<rdf:li xml:lang="x-default">${escapeXml(text)}</rdf:li>`
  );
  return xmp.slice(0, open) + replaced + xmp.slice(close);
}

export interface DerivedPreset {
  name: string;
  group: string;
  /** Changed values: numbers, texts, booleans, or point curves for the ToneCurvePV2012* keys. */
  changes: Record<string, unknown>;
  uuid?: string;
}

/**
 * Copy of an existing preset file with a new name, group and UUID and some values changed. Everything
 * else (profile, curves, header) stays byte for byte. A value missing from the base is added.
 */
export function derivePresetXmp(base: string, preset: DerivedPreset): { xmp: string; uuid: string; changed: Record<string, { from?: string; to: string }> } {
  const uuid = preset.uuid ?? newPresetUuid();
  let xmp = base.replace(/\r\n/g, '\n');
  const changed: Record<string, { from?: string; to: string }> = {};

  let tag = mainTag(xmp);
  let head = xmp.slice(tag.start, tag.end);
  const setAttr = (key: string, value: string): void => {
    const pattern = new RegExp(`(\\scrs:${key}=")([^"]*)(")`);
    const match = pattern.exec(head);
    if (match) {
      changed[key] = { from: match[2], to: value };
      head = head.replace(pattern, `$1${value.replace(/\$/g, '$$$$')}$3`);
    } else {
      changed[key] = { to: value };
      const at = head.lastIndexOf('crs:HasSettings=');
      const insert = `crs:${key}="${value}"\n   `;
      head = at >= 0 ? head.slice(0, at) + insert + head.slice(at) : `${head}\n   ${insert.trimEnd()}`;
    }
  };

  setAttr('UUID', uuid);
  delete changed.UUID;
  const curveChanges: Array<[string, number[]]> = [];
  for (const [key, value] of Object.entries(preset.changes)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) throw new LrError('INVALID_PARAMS', `"${key}" is not a setting name.`);
    if ((CURVE_KEYS as readonly string[]).includes(key)) {
      if (!isCurve(value)) throw new LrError('INVALID_PARAMS', `${key} must be a list of points [x1, y1, x2, y2, …].`);
      curveChanges.push([key, value]);
      continue;
    }
    setAttr(key, formatXmpValue(key, value));
  }
  xmp = xmp.slice(0, tag.start) + head + xmp.slice(tag.end);

  tag = mainTag(xmp);
  const lookAt = xmp.indexOf('<crs:Look>');
  const limit = lookAt >= 0 ? lookAt : xmp.length;
  xmp = replaceAlt(xmp, 'Name', preset.name, limit);
  xmp = replaceAlt(xmp, 'Group', preset.group, xmp.indexOf('<crs:Look>') >= 0 ? xmp.indexOf('<crs:Look>') : xmp.length);

  for (const [key, points] of curveChanges) {
    const look = xmp.indexOf('<crs:Look>');
    const open = xmp.indexOf(`<crs:${key}>`);
    const seq = curveSeq(key, points, '   ');
    if (open >= 0 && (look < 0 || open < look)) {
      const close = xmp.indexOf(`</crs:${key}>`, open) + `</crs:${key}>`.length;
      const lineStart = xmp.lastIndexOf('\n', open) + 1;
      xmp = xmp.slice(0, lineStart) + seq + xmp.slice(close);
    } else {
      const at = look >= 0 ? xmp.lastIndexOf('\n', look) + 1 : xmp.indexOf('  </rdf:Description>\n </rdf:RDF>');
      xmp = `${xmp.slice(0, at)}${seq}\n${xmp.slice(at)}`;
    }
    changed[key] = { to: `curve (${points.length / 2} points)` };
  }
  return { xmp, uuid, changed };
}

/** Reads back the main crs: attributes of a preset file (tests and checks). */
export function readXmpAttributes(xmp: string): Record<string, string> {
  const { start, end } = mainTag(xmp);
  const out: Record<string, string> = {};
  for (const m of xmp.slice(start, end).matchAll(/\scrs:([A-Za-z0-9]+)="([^"]*)"/g)) out[m[1] as string] = m[2] as string;
  return out;
}

/** Name in the crs:Name alt text. */
export function readXmpName(xmp: string): string | undefined {
  return /<crs:Name>\s*<rdf:Alt>\s*<rdf:li xml:lang="x-default">([^<]*)<\/rdf:li>/.exec(xmp)?.[1];
}
