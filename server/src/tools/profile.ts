import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { findProfile, loadProfiles, PROFILE_AMOUNT, profileSettings, type ProfileDef } from '../profiles/catalog.js';
import { EditSession } from '../session.js';
import { DEFAULT_STYLE, isStyle } from '../style/levels.js';
import { parsePluginResult, photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, READ_ONLY, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { applyRawSettings, asRecord, MAX_WRITE_PHOTOS, readSettings } from './develop.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const FoldersSchema = z.looseObject({ folders: z.array(z.string()) });

/** Profiles are read once per Lightroom connection object (the files only change with a Lightroom update). */
const caches = new WeakMap<object, Promise<ProfileDef[]>>();

export async function profiles(ctx: ToolContext): Promise<ProfileDef[]> {
  let cache = caches.get(ctx.client);
  cache ??= (async () => {
    const raw = await ctx.client.request('profile_folders', {}, { timeoutMs: 20_000 });
    const { folders } = parsePluginResult(FoldersSchema, raw, 'profile_folders');
    const list = await loadProfiles(folders);
    if (list.length === 0) {
      throw new LrError('NOT_FOUND', `No profile file found in Lightroom's profile folders (${folders.join(', ') || 'none reported'}).`);
    }
    return list;
  })();
  caches.set(ctx.client, cache);
  try {
    return await cache;
  } catch (error) {
    caches.delete(ctx.client);
    throw error;
  }
}

function lookName(settings: Record<string, unknown>): string {
  const look = asRecord(settings.Look);
  const name = typeof look.Name === 'string' && look.Name !== '' ? look.Name : 'none';
  const amount = typeof look.Amount === 'number' && Math.abs(look.Amount - 1) > 0.005 ? ` at ${Math.round(look.Amount * 100)} %` : '';
  return `${name}${amount}`;
}

export function profileListText(list: readonly ProfileDef[]): string {
  const groups = new Map<string, ProfileDef[]>();
  for (const p of list) groups.set(p.group, [...(groups.get(p.group) ?? []), p]);
  const lines: string[] = [];
  for (const [group, members] of groups) {
    const mono = members.every((p) => p.monochrome);
    lines.push(`${group}${mono ? ' (black & white)' : ''}: ${members.map((p) => p.name + (!mono && p.monochrome ? ' (black & white)' : '')).join(', ')}`);
  }
  return lines.join('\n');
}

export function registerProfileTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'list_profiles',
    {
      title: 'List the profiles',
      description:
        "Lists Lightroom's profiles (Profile Browser of the Basic panel) that set_profile can apply: the Adobe Raw set " +
        '(Adobe Color, Landscape, Portrait, Vivid, Neutral, Monochrome), Artistic, B&W, Modern and Vintage. ' +
        'A profile is the base rendering under every slider: it changes color and contrast without moving a slider. ' +
        'Camera-matching and Adaptive (AI) profiles are not offered.',
      inputSchema: z.strictObject({
        group: z.string().trim().max(40).optional().describe('Only this group, e.g. "B&W" or "Artistic".')
      }),
      annotations: { title: 'List the profiles', ...READ_ONLY }
    },
    async (args) => {
      try {
        const all = await profiles(ctx);
        const wanted = args.group?.toLowerCase();
        const list = wanted ? all.filter((p) => p.group.toLowerCase() === wanted) : all;
        if (list.length === 0) {
          throw new LrError('NOT_FOUND', `No profile group "${args.group}". Groups: ${[...new Set(all.map((p) => p.group))].join(', ')}.`);
        }
        return textResult(
          `${list.length} profile(s):\n${profileListText(list)}\n` +
            'Artistic, B&W, Modern and Vintage profiles take an amount (0–200 %, 100 = as designed); the Adobe Raw ones do not.',
          { profiles: list.map((p) => ({ name: p.name, group: p.group, blackAndWhite: p.monochrome, amount: p.supportsAmount })) }
        );
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'set_profile',
    {
      title: 'Set the profile (also black & white)',
      description:
        'Sets the profile of 1 to 50 photos (list_profiles gives the names), with an optional amount for the creative ones. ' +
        'This is also the real black & white switch: a B&W profile ("Adobe Monochrome", "B&W 01"… "B&W Red Filter") renders the photo ' +
        'in monochrome; then shape the tones with the B&W mix sliders of set_develop_settings ("B&W mix Blue": -40 darkens what was blue) ' +
        'and tone it with color grading. Going back to a color profile ("Adobe Color") brings color back; Vibrance, Saturation and the ' +
        'color mixer do not act in black & white. Tone, curves, grading, masks and crop are kept. ' +
        `A snapshot "Claude – before …" is taken before the first change to a photo in a session. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_WRITE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        profile: z.string().trim().min(1).max(80).describe('Profile name from list_profiles, e.g. "Adobe Monochrome", "B&W 04", "Modern 06".'),
        amount: z
          .number()
          .min(PROFILE_AMOUNT.min)
          .max(PROFILE_AMOUNT.max)
          .optional()
          .describe('Strength in percent for Artistic, B&W, Modern and Vintage profiles (default 100).'),
        dry_run: z.boolean().default(false).describe('Only report what would change; nothing is written.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Set the profile (also black & white)', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        const all = await profiles(ctx);
        const found = findProfile(all, args.profile);
        if (!found.profile) {
          const hint =
            found.candidates.length > 1
              ? `Several profiles match: ${found.candidates.map((p) => p.name).join(', ')}.`
              : `Profiles:\n${profileListText(all)}`;
          throw new LrError('NOT_FOUND', `No profile named "${args.profile}". ${hint}`);
        }
        const profile = found.profile;
        if (args.amount !== undefined && !profile.supportsAmount && args.amount !== PROFILE_AMOUNT.defaultValue) {
          throw new LrError('INVALID_PARAMS', `"${profile.name}" has no amount slider: leave "amount" out.`);
        }
        const amount = args.amount ?? PROFILE_AMOUNT.defaultValue;
        const settings = profileSettings(profile, amount);
        const label = `${profile.name}${profile.supportsAmount && amount !== 100 ? ` at ${amount} %` : ''}`;
        const historyName = `Claude – profile ${label}`;

        if (args.dry_run) {
          const current = await readSettings(ctx, args.ids, ['Look', 'ConvertToGrayscale']);
          const lines = [`Dry run: nothing was written. ${current.length} photo(s) would get the profile ${label}.`];
          for (const row of current) lines.push(photoLine(row), `  Profile: ${lookName(row.settings)} → ${label}`);
          return textResult(lines.join('\n'), { dryRun: true, profile: profile.name, amount, blackAndWhite: profile.monochrome });
        }

        const { data, snapshotName } = await applyRawSettings(
          ctx,
          session,
          args.ids.map((id) => ({ id, settings })),
          historyName
        );
        let failed = 0;
        const lines = [`Profile ${label} set on ${data.photos.length} photo(s) — history step "${data.historyName ?? historyName}".`];
        const cautious: string[] = [];
        for (const row of data.photos) {
          const after = asRecord(row.applied.Look);
          const ok = after.Name === profile.name && (row.applied.ConvertToGrayscale === true) === profile.monochrome;
          if (!ok) failed += 1;
          lines.push(photoLine(row), `  Profile: ${lookName(row.before)} → ${lookName(row.applied)}${ok ? '' : '  (Lightroom did not take the profile)'}`);
          const level = isStyle(row.style) ? row.style : DEFAULT_STYLE;
          if (level === 'natural' || level === 'polished') cautious.push(`#${row.id}`);
        }
        if (failed > 0) {
          lines.push(`${failed} photo(s) did not take the profile: it may not suit that kind of file (e.g. an Adobe Raw profile on a JPEG).`);
        }
        if (profile.monochrome) {
          lines.push(
            'Black & white is on: shape the tones with the "B&W mix <Color>" sliders (set_develop_settings), contrast with the tone curve, and tone it with color grading if wanted.'
          );
        }
        if (cautious.length > 0 && profile.name !== 'Adobe Color') {
          lines.push(
            `${cautious.join(', ')}: Natural / Polished level — a creative profile changes the whole rendering; keep it only if the user asked for it.`
          );
        }
        if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
        lines.push('Check the result with get_preview. Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), {
          historyName: data.historyName ?? historyName,
          profile: profile.name,
          group: profile.group,
          amount,
          blackAndWhite: profile.monochrome,
          failed,
          photos: data.photos.map((row) => ({ id: row.id, before: lookName(row.before), after: lookName(row.applied) }))
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
