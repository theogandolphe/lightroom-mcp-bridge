import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkCurve, findLocal } from '../src/masks/model.js';
import { findParam } from '../src/params/params.js';
import { LEVELS, STYLE_LABELS, STYLES } from '../src/style/levels.js';
import { LOOKS } from '../src/style/looks.js';
import { KIND_VALUES } from '../src/tools/mask-create.js';
import { connectMcp, startFake } from './helpers.js';

const read = (name: string): string => readFileSync(new URL(`../../skill/lightroom-pro-edit/${name}`, import.meta.url), 'utf8');
const REFERENCES = ['references/scenes.md', 'references/looks.md', 'references/light-and-color.md', 'references/photoshop.md', 'references/standards.md', 'references/autopilot.md', 'references/composition.md'] as const;
const skill = read('SKILL.md');
const scenes = read('references/scenes.md');
const looks = read('references/looks.md');
const recipes = read('references/light-and-color.md');
const photoshop = read('references/photoshop.md');
const standards = read('references/standards.md');
const autopilot = read('references/autopilot.md');
const composition = read('references/composition.md');
const all = [skill, scenes, looks, recipes, photoshop, standards, autopilot, composition].join('\n');

/** Words in backticks that are not Develop settings. */
const NOT_SETTINGS = new Set(['SKILL']);
/** Tool arguments written like tool names. */
const ARGUMENTS = new Set(['point_colors', 'dry_run', 'add_point_colors', 'color_space', 'clear_filter', 'max_kb', 'long_edge', 'bit_depth', 'stack_with', 'sequence_name']);
/** Mask kinds, written like tool names too. */
/** Mask kinds, and the kinds of the enhance tool. */
const KINDS = new Set<string>([...KIND_VALUES, 'raw_details', 'super_resolution']);
/** A signed number as the skill writes it: +0.3, −23 (minus sign U+2212). */
const signed = (value: number): string => `${value < 0 ? '−' : '+'}${Math.abs(value)}`;
const plain = (value: number): string => `${value < 0 ? '−' : ''}${Math.abs(value)}`;

describe('lightroom-pro-edit skill', () => {
  it('has the frontmatter the Claude app needs', () => {
    expect(skill.startsWith('---\nname: "lightroom-pro-edit"\ndescription: "')).toBe(true);
    const description = /description: "([^"]+)"/.exec(skill)?.[1] ?? '';
    expect(description.length).toBeGreaterThan(80);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(skill.split('\n').length).toBeLessThan(500);
    // The depth is in the references: the skill names each one.
    for (const file of REFERENCES) expect(skill, file).toContain('`' + file + '`');
  });

  it('only names tools the server has', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const tools = new Set((await client.listTools()).tools.map((t) => t.name));
    const named = new Set([...all.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1] as string));
    expect(named.size).toBeGreaterThan(30);
    const unknown = [...named].filter((name) => !tools.has(name) && !ARGUMENTS.has(name) && !KINDS.has(name));
    expect(unknown).toEqual([]);
    // The look and series tools are part of the method.
    for (const tool of ['apply_look', 'create_variations', 'list_looks', 'compare_photos', 'get_series_report', 'set_profile', 'list_profiles', 'set_point_color', 'denoise', 'export_photos']) {
      expect(all, tool).toContain('`' + tool + '`');
    }
    // Upright, retouching and removals are part of the method.
    for (const tool of ['set_upright', 'remove_spots', 'remove_distracting_people', 'remove_reflections']) {
      expect(skill, tool).toContain('`' + tool + '`');
    }
    // A finished set is delivered as a collection (section 8).
    for (const tool of ['create_collection', 'add_to_collection', 'remove_from_collection']) {
      expect(skill, tool).toContain('`' + tool + '`');
    }
    // The library writes, with their rules (position, renames, old snapshots).
    for (const tool of [
      'set_photo_text',
      'rotate_photos',
      'list_keywords',
      'update_keyword',
      'list_metadata_presets',
      'apply_metadata_preset',
      'update_collection',
      'show_in_lightroom',
      'paste_settings',
      'build_smart_previews',
      'request_catalog_backup',
      'clean_snapshots',
      // adding and removing photos
      'add_to_catalog',
      'remove_from_catalog',
      'enhance'
    ]) {
      expect(skill, tool).toContain('`' + tool + '`');
    }
    // The hands-off run names its tools and the ones that carry its rules.
    for (const tool of ['cull_photos', 'run_journal']) expect(skill, tool).toContain('`' + tool + '`');
    for (const tool of ['cull_photos', 'run_journal', 'get_contact_sheet', 'create_virtual_copy', 'create_collection', 'export_photos', 'remove_from_catalog', 'ps_remove_dust']) {
      expect(autopilot, tool).toContain('`' + tool + '`');
    }
    // Composition: the crop, its guides and the geometry before it; the Autopilot and the checklist point to it.
    for (const tool of ['set_crop', 'get_preview', 'set_upright']) expect(composition, tool).toContain('`' + tool + '`');
    for (const word of ['thirds', 'golden', 'horizonOn', 'place', 'space']) expect(composition, word).toContain(word);
    expect(autopilot).toContain('`references/composition.md`');
    expect(skill).toContain('**Geometry and composition**');
    // The Photoshop reference names every Photoshop tool but the developer one; the skill points to it.
    const psTools = [...tools].filter((name) => name.startsWith('ps_') && name !== 'ps_raw');
    expect(psTools.length).toBeGreaterThan(12);
    for (const tool of psTools) expect(photoshop, tool).toContain('`' + tool + '`');
    for (const tool of ['ps_status', 'ps_open', 'ps_save', 'export_photos', 'add_to_catalog']) expect(skill, tool).toContain('`' + tool + '`');
  });

  it('only names Develop settings the bridge accepts', () => {
    const names = new Set<string>();
    for (const m of all.matchAll(/`([A-Z][A-Za-z& ]+)`/g)) names.add(m[1] as string);
    for (const m of all.matchAll(/"([A-Z][A-Za-z& ]+)":/g)) names.add(m[1] as string);
    expect(names.size).toBeGreaterThan(40);
    const unknown = [...names].filter((name) => !NOT_SETTINGS.has(name) && findParam(name) === undefined);
    expect(unknown).toEqual([]);
  });

  it('names the Lightroom Classic 16 settings and mask adjustments as the server does', () => {
    for (const name of ['Glow', 'GlowStyle', 'GlowRange', 'GlowSpread', 'GlowWarmth', 'GlowDirection', 'Projection']) {
      expect(skill, name).toContain('`' + name + '`');
      expect(findParam(name), name).toBeDefined();
    }
    const grade = [...skill.matchAll(/`(grade[A-Za-z]+|glow)`/g)].map((m) => m[1] as string);
    expect(grade.length).toBeGreaterThan(4);
    expect(grade.filter((name) => findLocal(name) === undefined)).toEqual([]);
    expect(skill).not.toContain('Local color grading does not exist');
  });

  it('only names mask kinds the server has', () => {
    const start = skill.indexOf('## 5. Shape the light');
    const section = skill.slice(start, skill.indexOf('## 6.', start));
    const quoted = new Set([...section.matchAll(/"([a-z]+(?:_[a-z]+)*)"/g)].map((m) => m[1] as string));
    for (const kind of ['subject', 'sky', 'background', 'person', 'face_skin', 'body_skin', 'hair', 'lips', 'eyebrows', 'iris', 'eye_whites', 'clothes', 'water', 'architecture', 'vegetation', 'ground']) {
      expect(KINDS, kind).toContain(kind);
      expect(quoted, kind).toContain(kind);
    }
    // Quoted lowercase words of that section that are not kinds: values of other arguments.
    const others = new Set(['intersect', 'subtract', 'curve', 'main', 'grid']);
    expect([...quoted].filter((word) => !KINDS.has(word) && !others.has(word))).toEqual([]);
    // The patterns table names its masks in backticks.
    const table = recipes.slice(recipes.indexOf('## Light-shaping patterns'), recipes.indexOf('Local curve vocabulary'));
    const masks = [...table.matchAll(/`([a-z_]+)` (?:mask|∩|or `|`range)/g)].map((m) => m[1] as string);
    expect(masks.length).toBeGreaterThan(8);
    expect(masks.filter((kind) => !KINDS.has(kind))).toEqual([]);
  });

  it('describes the looks the server applies, value for value', () => {
    for (const look of LOOKS) {
      const head = '### ' + look.title + ' — `' + look.name + '` — ' + STYLE_LABELS[look.level];
      const start = looks.indexOf(head);
      expect(start, head).toBeGreaterThanOrEqual(0);
      const next = looks.indexOf('\n##', start + head.length);
      const section = looks.slice(start, next === -1 ? undefined : next).replace(/\s+/g, ' ');

      const moves = (/- Moves: (.*?)\. - /.exec(section)?.[1] ?? '').split(', ').filter(Boolean);
      expect(moves, `${look.name}: moves`).toEqual(Object.entries(look.adjust ?? {}).map(([name, value]) => '`' + name + '` ' + signed(value)));

      const values = (/- Values: (.*?)\. - /.exec(section)?.[1] ?? '').split(/, (?=`)/).filter(Boolean);
      expect(values, `${look.name}: values`).toEqual(
        Object.entries(look.set ?? {}).map(([name, value]) => (Array.isArray(value) ? '`"' + name + '": [' + value.join(', ') + ']`' : '`' + name + '` ' + plain(value)))
      );

      if (look.profile !== undefined) expect(section, look.name).toContain(`- Profile: "${look.profile}".`);
      else expect(section, look.name).not.toContain('- Profile:');
      expect(section, look.name).toContain('- To finish:');
      expect(skill, look.title).toContain(look.title);
    }
    expect([...looks.matchAll(/^### /gm)]).toHaveLength(LOOKS.length);
  });

  it('gives curves the tools accept', () => {
    // Global curves: flat lists with both ends. Mask curves: [[x, y], …].
    const flat = [...all.matchAll(/point curve": \[([\d, ]+)\]/gi)].map((m) => (m[1] as string).split(',').map(Number));
    expect(flat.length).toBeGreaterThan(5);
    for (const list of flat) {
      expect(list.length % 2).toBe(0);
      expect(list[0]).toBe(0);
      expect(list.at(-2)).toBe(255);
      for (let i = 2; i < list.length; i += 2) expect(list[i]).toBeGreaterThan(list[i - 2] as number);
      expect(list.every((v) => v >= 0 && v <= 255)).toBe(true);
    }
    const nested = [...all.matchAll(/(\[\[\d[\d, [\]]+\]\])/g)].map((m) => m[1] as string);
    expect(nested.length).toBeGreaterThan(5);
    for (const text of nested) {
      expect(() => checkCurve('main', JSON.parse(text) as Array<[number, number]>), text).not.toThrow();
    }
  });

  it('uses mask adjustment names the tools accept', () => {
    const table = recipes.slice(recipes.indexOf('## Light-shaping patterns'), recipes.indexOf('Local curve vocabulary'));
    const names = new Set([...table.matchAll(/(?:^|[:;,] )([a-z]+) [+−-]\d/gm)].map((m) => m[1] as string));
    expect(names.size).toBeGreaterThan(8);
    expect([...names].filter((name) => findLocal(name) === undefined)).toEqual([]);
    // The finishing masks of scenes and looks use the same names.
    for (const text of [scenes, looks]) {
      const used = new Set([...text.matchAll(/(?:mask|radial[^:.]*?|\(|,) ([a-z]+) [+−]\d/g)].map((m) => m[1] as string));
      const ignore = new Set(['hue', 'luminance', 'by', 'to', 'at', 'grain', 'vignette', 'balance']);
      expect([...used].filter((name) => !ignore.has(name) && findLocal(name) === undefined), [...used].join(' ')).toEqual([]);
    }
  });

  it('shows the same level bounds as the server', () => {
    for (const style of STYLES) {
      const level = LEVELS[style];
      const line = skill.split('\n').find((l) => l.startsWith(`| ${level.label} |`));
      expect(line, level.label).toBeDefined();
      if (level.bounds.length === 0) continue;
      const cells = (line as string).split('|').map((c) => c.trim());
      const bound = (label: string) => level.bounds.find((b) => b.label === label)!;
      expect(cells.slice(3)).toEqual([
        `±${bound('Saturation').max}`,
        `≤ +${bound('Vibrance').max}`,
        `≤ ${bound('Color grading saturation').max}`,
        `±${bound('Clarity').max}`,
        `±${bound('Dehaze').max}`,
        `±${bound('Texture').max}`,
        `≥ −${Math.abs(bound('Vignette').min as number)}`,
        `≤ +${level.subjectLift} EV`,
        `≤ +${level.localTemperature}`,
        ''
      ]);
    }
  });

  it('carries the round-three order, and no line that contradicts the retouch rule or the PSD rule', () => {
    // Seats 03, 05, 06 and 07 once said "documentary by default" against "Where the seats meet".
    for (const stale of ['Documentary by default', 'a documentary frame loses only dust', 'In a documentary frame', 'in a documentary frame', 'is better next to people', 'the final grade on the PSD', 'the final grade in Lightroom']) {
      expect(all, stale).not.toContain(stale);
    }
    // Finished, then delivered: the Final snapshot and the export are the last two writes.
    expect(standards).toContain('**Finished, then delivered**');
    expect(standards).toContain('**One edit, in one place.**');
    expect(skill).toContain('**Finish, then deliver**');
    expect(autopilot).toContain('The snapshot and the export are the last two writes on a photo');
    expect(autopilot).toContain('**8. Freeze, then export.**');
    // The as-shot snapshot, the copyright read and the options the export tool has for them.
    for (const text of [skill, autopilot]) expect(text).toContain('Claude - 0 as shot - <copy name>');
    expect(skill).toContain('`require_copyright: true`');
    expect(autopilot).toContain('`require_copyright: true`');
    // Photoshop: output only on a PSD, luminosity dodge and burn, a face never dodged alone.
    expect(photoshop).toContain('**output only**');
    expect(photoshop).toContain('luminosity blend');
    expect(photoshop).toContain('**A face is never dodged alone**');
  });

  it('carries the house rules (Story, reference per light group, disclosure, Photoshop only when needed, PSD beside the raw)', () => {
    // being a hero is not a reason for Photoshop.
    for (const stale of ['Heroes go to Photoshop', 'heroes go to Photoshop', 'The heroes go, and any select', 'no `sync_settings` from a reference as the edit']) {
      expect(all, stale).not.toContain(stale);
    }
    expect(autopilot).toContain('**only for what Lightroom cannot do, a hero');
    expect(photoshop).toContain('Being a hero is not a reason.');
    // every select stays; the album shown is the Story.
    expect(autopilot).toContain('"1b Story"');
    expect(autopilot).toContain('one frame per moment');
    // a reference is the start of a light group, never the edit.
    expect(autopilot).toContain('**A reference per light group first**');
    expect(skill).toContain('the reference of its light group, left as the edit');
    // two keywords kept out of exports, and the edit log.
    expect(autopilot).toContain('"Generative fill"');
    expect(autopilot).toContain('`include_on_export: false`');
    // the PSD is a master beside its raw, written by the one call that may write there.
    for (const text of [autopilot, photoshop, skill]) expect(text).toContain('`next_to_original: true`');
    expect(photoshop).toContain('the bridge wrote itself');
    // The four Autopilot defaults.
    expect(autopilot).toContain('**One ratio per carousel**');
    expect(autopilot).toContain('**uncropped 3:2**');
    expect(autopilot).toContain('applied without asking');
    expect(photoshop).toContain('The layers are made in luminosity blend');
    // The summary the seats are read against.
    expect(standards).toContain('**House rules.**');
  });

  // Tripwire: the photographers' standards live in the skill only. A rewrite that drops a seat,
  // one of its five parts, the hero criteria or a part of the composition method fails here before it ships.
  it('keeps the ten seats whole, the hero criteria of seat 09 and the ten parts of the composition method', () => {
    const lines = standards.split(/\r?\n/);
    const starts = lines.flatMap((line, index) => (/^## (\d\d)\. \S/.test(line) ? [{ index, number: Number(line.slice(3, 5)) }] : []));
    expect(starts.map((seat) => seat.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const seats = starts.map((seat, position) => ({ number: seat.number, text: lines.slice(seat.index, starts[position + 1]?.index ?? lines.length).join('\n') }));
    for (const seat of seats) {
      const places = ['**Applies to**', '**Targets**', '**Do**', '**Never**', '**Self-review before calling a '].map((part) => {
        const at = seat.text.indexOf(`\n${part}`);
        expect(at, `seat ${seat.number} lost ${part}`).toBeGreaterThan(0);
        return at;
      });
      // In that order, and none of them empty: at least three lines of text before the next part.
      expect([...places].sort((a, b) => a - b), `seat ${seat.number}: parts out of order`).toEqual(places);
      places.forEach((at, part) => {
        const body = seat.text.slice(at, places[part + 1] ?? seat.text.length).trim().split('\n');
        expect(body.length, `seat ${seat.number}: part ${part + 1} is nearly empty`).toBeGreaterThanOrEqual(part === 0 ? 1 : 3);
      });
      // The self-review is a list of questions, numbered or bulleted.
      const review = seat.text.slice(places[4]);
      expect((review.match(/^(\d+\.|-) /gm) ?? []).length, `seat ${seat.number}: self-review`).toBeGreaterThanOrEqual(4);
    }
    // The summary the seats are read against.
    expect(standards).toContain('## Where the seats meet');

    // Seat 09: the rule for a hero and its three criteria, and the self-review line that scores them.
    const editor = seats[8]?.text ?? '';
    expect(editor).toContain('- **Hero** (emotion, poetry in color and composition');
    for (const criterion of ['- **Feeling**:', '- **Poetry**:', '- **Moment, angle or idea**:']) expect(editor, criterion).toContain(criterion);
    expect(editor).toContain('feeling, poetry and moment, angle or idea');
    expect(editor).toMatch(/\*\*Self-review before calling a set done\*\*[\s\S]*scored on feeling, poetry and moment/);

    // composition.md: sections 1 to 10, none empty, the last one the self-review with its six questions.
    const parts = composition.split(/\r?\n(?=## \d+\. )/).slice(1);
    expect(parts.map((part) => Number(/^## (\d+)\. /.exec(part)?.[1]))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const part of parts) expect(part.trim().split(/\r?\n/).length, part.split(/\r?\n/)[0]).toBeGreaterThanOrEqual(4);
    expect(parts[8]).toMatch(/^## 9\. Never/);
    expect(parts[9]).toMatch(/^## 10\. Self-review before calling it done/);
    expect((parts[9]?.match(/^\d+\. /gm) ?? []).length).toBeGreaterThanOrEqual(6);
    // The skill still sends every crop there.
    expect(skill).toContain('references/composition.md');
    expect(skill).toContain('references/standards.md');
  });
});
