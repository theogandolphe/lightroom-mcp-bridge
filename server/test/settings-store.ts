import type { FakeLightroom } from './fake-lightroom.js';

export type Store = Record<number, Record<string, unknown>>;

export const ROW = (id: number) => ({ id, fileName: `DSC0${id}.ARW`, rating: 0, virtualCopy: true, copyName: 'Copy 1' });

/** In-memory develop settings behind the two plugin commands. */
export function withSettings(fake: FakeLightroom, store: Store): { snapshots: Array<{ ids: number[]; name: string }>; history: string[] } {
  const log = { snapshots: [] as Array<{ ids: number[]; name: string }>, history: [] as string[] };
  fake.handlers.get_develop_settings = (payload) => {
    const ids = payload.ids as number[];
    const keys = payload.keys as string[] | undefined;
    for (const id of ids) {
      if (!store[id]) return { error: { code: 'NOT_FOUND', message: `Photo not found in the open catalog: ${id}.` } };
    }
    return {
      photos: ids.map((id) => {
        const all = store[id] as Record<string, unknown>;
        const settings = keys ? Object.fromEntries(keys.filter((k) => k in all).map((k) => [k, all[k]])) : { ...all };
        // Like the plugin: an empty Lua table is encoded as [].
        return { ...ROW(id), masks: 0, settings: Object.keys(settings).length === 0 ? [] : settings };
      })
    };
  };
  fake.handlers.apply_settings = (payload) => {
    const items = payload.items as Array<{ id: number; settings: Record<string, unknown> }>;
    if (payload.snapshotIds) log.snapshots.push({ ids: payload.snapshotIds as number[], name: payload.snapshotName as string });
    log.history.push(payload.historyName as string);
    return {
      historyName: payload.historyName,
      snapshots: ((payload.snapshotIds as number[] | undefined) ?? []).length,
      settled: true,
      waitedMs: 100,
      photos: items.map((item) => {
        const all = (store[item.id] ??= {});
        const before = Object.fromEntries(Object.keys(item.settings).filter((k) => k in all).map((k) => [k, all[k]]));
        Object.assign(all, item.settings);
        return { ...ROW(item.id), before, applied: { ...item.settings } };
      })
    };
  };
  return log;
}
