import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findProfile, loadProfiles, parseProfileXmp, profileSettings } from '../src/profiles/catalog.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { withSettings } from './settings-store.js';

function profileXmp(options: { name: string; group: string; uuid: string; mono?: boolean; amount?: boolean; type?: string }): string {
  return `<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
   crs:PresetType="${options.type ?? 'Look'}"
   crs:Cluster="Adobe"
   crs:UUID="${options.uuid}"
   crs:SupportsAmount="${options.amount === false ? 'False' : 'True'}"
   crs:SupportsMonochrome="False"
   crs:SupportsOutputReferred="True"
   crs:CameraModelRestriction=""
   crs:Copyright="(c) test"
   crs:Version="10.3"
   crs:ProcessVersion="10.0"
   crs:Contrast2012="+8"
   crs:ConvertToGrayscale="${options.mono ? 'True' : 'False'}"
   crs:LookTable="AC0E24EFC658D3BD29B430044AE2FB7C"
   crs:Table_AC0E24EFC658D3BD29B430044AE2FB7C="2e000KZk$uzz"
   crs:HasSettings="True">
   <crs:Name>
    <rdf:Alt>
     <rdf:li xml:lang="x-default">${options.name.replace('&', '&amp;')}</rdf:li>
    </rdf:Alt>
   </crs:Name>
   <crs:Group>
    <rdf:Alt>
     <rdf:li xml:lang="x-default">${options.group.replace('&', '&amp;')}</rdf:li>
    </rdf:Alt>
   </crs:Group>
   <crs:ToneCurvePV2012>
    <rdf:Seq>
     <rdf:li>0, 0</rdf:li>
     <rdf:li>128, 140</rdf:li>
     <rdf:li>255, 255</rdf:li>
    </rdf:Seq>
   </crs:ToneCurvePV2012>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>`;
}

function profileFolder(): string {
  const root = mkdtempSync(join(tmpdir(), 'clb-profiles-'));
  const write = (folder: string, file: string, xml: string): void => {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, file), xml);
  };
  write('Adobe Raw', 'Adobe Color.xmp', profileXmp({ name: 'Adobe Color', group: 'Profiles', uuid: 'B952C231111CD8E0ECCF14B86BAA7077', amount: false }));
  write('Adobe Raw', 'Adobe Monochrome.xmp', profileXmp({ name: 'Adobe Monochrome', group: 'Profiles', uuid: '0CFE8F8AB5F63B2A73CE0B0077D20817', mono: true, amount: false }));
  write('B&W', 'B&W 04.xmp', profileXmp({ name: 'B&W 04', group: 'B&W', uuid: 'F5968BB76A014F87B62163E5A485C3FA', mono: true }));
  write('B&W', 'B&W 10.xmp', profileXmp({ name: 'B&W 10', group: 'B&W', uuid: 'A5968BB76A014F87B62163E5A485C3FA', mono: true }));
  write('Modern', 'Modern 06.xmp', profileXmp({ name: 'Modern 06', group: 'Modern', uuid: 'C5968BB76A014F87B62163E5A485C3FA' }));
  write('Camera', 'Camera Vivid.xmp', profileXmp({ name: 'Camera Vivid', group: 'Camera Matching', uuid: 'D5968BB76A014F87B62163E5A485C3FA' }));
  write('Adaptive', 'Adaptive Color.xmp', profileXmp({ name: 'Adaptive Color', group: 'Adaptive', uuid: 'E5968BB76A014F87B62163E5A485C3FA' }));
  write('Modern', 'A preset.xmp', profileXmp({ name: 'A preset', group: 'Modern', uuid: 'F0968BB76A014F87B62163E5A485C3FA', type: 'Normal' }));
  return root;
}

describe('profile files', () => {
  it('turns a profile file into the Look table Lightroom stores', () => {
    const def = parseProfileXmp(profileXmp({ name: 'B&W 04', group: 'B&W', uuid: 'f5968bb76a014f87b62163e5a485c3fa', mono: true }));
    expect(def).toMatchObject({ name: 'B&W 04', group: 'B&W', monochrome: true, supportsAmount: true, uuid: 'F5968BB76A014F87B62163E5A485C3FA' });
    const settings = profileSettings(def!, 80);
    expect(settings.ConvertToGrayscale).toBe(true);
    expect(settings.Look).toMatchObject({
      Name: 'B&W 04',
      Amount: 0.8,
      SupportsAmount: true,
      SupportsMonochrome: false,
      SupportsOutputReferred: true,
      Group: { 'x-default': 'B&W' }
    });
    const parameters = (settings.Look as { Parameters: Record<string, unknown> }).Parameters;
    // Versions and table hashes stay texts, sliders become numbers, the table blob and the file's own fields are left out.
    expect(parameters).toEqual({
      Version: '10.3',
      ProcessVersion: '10.0',
      Contrast2012: 8,
      ConvertToGrayscale: true,
      LookTable: 'AC0E24EFC658D3BD29B430044AE2FB7C',
      ToneCurvePV2012: [0, 0, 128, 140, 255, 255]
    });
  });

  it('ignores presets and broken files, and an amount on a profile without the slider', () => {
    expect(parseProfileXmp(profileXmp({ name: 'X', group: 'Y', uuid: 'F0968BB76A014F87B62163E5A485C3FA', type: 'Normal' }))).toBeUndefined();
    expect(parseProfileXmp('<x/>')).toBeUndefined();
    expect(parseProfileXmp(profileXmp({ name: 'X', group: 'Y', uuid: 'short' }))).toBeUndefined();
    const color = parseProfileXmp(profileXmp({ name: 'Adobe Color', group: 'Profiles', uuid: 'B952C231111CD8E0ECCF14B86BAA7077', amount: false }));
    expect(color?.group).toBe('Adobe Raw');
    expect((profileSettings(color!, 150).Look as { Amount: number; Group: Record<string, string> }).Amount).toBe(1);
    expect((profileSettings(color!).Look as { Group: Record<string, string> }).Group['x-default']).toBe('Profiles');
  });

  it('lists a folder without camera-matching and adaptive profiles, Adobe Raw first', async () => {
    const list = await loadProfiles([profileFolder(), join(tmpdir(), 'clb-no-such-folder')]);
    expect(list.map((p) => p.name)).toEqual(['Adobe Color', 'Adobe Monochrome', 'B&W 04', 'B&W 10', 'Modern 06']);
    expect(findProfile(list, 'adobe monochrome').profile?.name).toBe('Adobe Monochrome');
    expect(findProfile(list, 'modern').profile?.name).toBe('Modern 06');
    expect(findProfile(list, 'B&W').profile).toBeUndefined();
    expect(findProfile(list, 'B&W').candidates).toHaveLength(2);
  });
});

describe('profile tools', () => {
  it('list_profiles and set_profile write the Look table and the black & white switch', async () => {
    const fake = await startFake();
    fake.handlers.profile_folders = () => ({ folders: [profileFolder()] });
    const store = { 7: { Look: { Name: 'Adobe Color', Amount: 1 }, ConvertToGrayscale: false } };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);

    const list = await callTool(client, 'list_profiles');
    expect(list.text).toContain('5 profile(s)');
    expect(list.text).toContain('Adobe Raw: Adobe Color, Adobe Monochrome (black & white)');
    expect(list.text).toContain('B&W (black & white): B&W 04, B&W 10');
    const group = await callTool(client, 'list_profiles', { group: 'nope' });
    expect(group.isError).toBe(true);
    expect(group.text).toContain('Groups: Adobe Raw, B&W, Modern');

    const dry = await callTool(client, 'set_profile', { ids: [7], profile: 'B&W 04', amount: 60, dry_run: true });
    expect(dry.text).toContain('Profile: Adobe Color → B&W 04 at 60 %');
    expect(log.history).toHaveLength(0);

    const out = await callTool(client, 'set_profile', { ids: [7], profile: 'b&w 04', amount: 60 });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – profile B&W 04 at 60 %']);
    expect(store[7]).toMatchObject({ ConvertToGrayscale: true, Look: { Name: 'B&W 04', Amount: 0.6, UUID: 'F5968BB76A014F87B62163E5A485C3FA' } });
    expect(out.text).toContain('Profile: Adobe Color → B&W 04 at 60 %');
    expect(out.text).toContain('Black & white is on');
    expect(out.text).toContain('Snapshot "Claude – before');
    // Polished by default: a creative profile is reported, not refused.
    expect(out.text).toContain('Natural / Polished level');

    const back = await callTool(client, 'set_profile', { ids: [7], profile: 'Adobe Color' });
    expect(store[7]).toMatchObject({ ConvertToGrayscale: false, Look: { Name: 'Adobe Color', Amount: 1 } });
    expect(back.text).not.toContain('Natural / Polished level');
  });

  it('set_profile refuses an unknown name, an ambiguous one, an amount without slider and unknown arguments', async () => {
    const fake = await startFake();
    fake.handlers.profile_folders = () => ({ folders: [profileFolder()] });
    withSettings(fake, { 7: {} });
    const client = await connectMcp(fake.home);
    const unknown = await callTool(client, 'set_profile', { ids: [7], profile: 'Kodachrome' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('No profile named "Kodachrome"');
    expect(unknown.text).toContain('Modern: Modern 06');
    const several = await callTool(client, 'set_profile', { ids: [7], profile: 'B&W' });
    expect(several.text).toContain('Several profiles match: B&W 04, B&W 10');
    const amount = await callTool(client, 'set_profile', { ids: [7], profile: 'Adobe Monochrome', amount: 50 });
    expect(amount.text).toContain('has no amount slider');
    const typo = await callTool(client, 'set_profile', { ids: [7], profile: 'B&W 04', strength: 50 });
    expect(typo.isError).toBe(true);
    expect(fake.received.some((m) => m.name === 'apply_settings')).toBe(false);
  });

  it('says so when Lightroom keeps the old profile', async () => {
    const fake = await startFake();
    fake.handlers.profile_folders = () => ({ folders: [profileFolder()] });
    fake.handlers.apply_settings = (payload) => ({
      historyName: payload.historyName,
      settled: true,
      photos: [{ id: 7, fileName: 'IMG.JPG', rating: 0, before: { Look: { Name: 'Color' } }, applied: { Look: { Name: 'Color' }, ConvertToGrayscale: false } }]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_profile', { ids: [7], profile: 'Modern 06' });
    expect(out.text).toContain('(Lightroom did not take the profile)');
    expect(out.structured?.failed).toBe(1);
  });
});
