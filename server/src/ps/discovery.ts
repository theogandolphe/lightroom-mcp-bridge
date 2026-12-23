import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';

/**
 * photoshop.json, in the shared folder: written by the server that listens for the Photoshop plugin (the reverse of
 * bridge.json, which the Lightroom plugin writes). The plugin reads it every few seconds while it is not connected.
 */
const AttachInfoSchema = z.looseObject({
  protocol: z.number().int().optional(),
  port: z.number().int().optional(),
  token: z.string().optional(),
  serverPid: z.number().int().optional(),
  serverVersion: z.string().optional(),
  startedAt: z.string().optional(),
  stoppedAt: z.string().optional(),
  running: z.boolean().optional()
});

export type AttachInfo = z.infer<typeof AttachInfoSchema>;

export function photoshopFile(home: string): string {
  return join(home, 'photoshop.json');
}

/** Writes the file through a temporary name, so the plugin never reads half of it. */
export function writeAttachInfo(home: string, info: AttachInfo): void {
  mkdirSync(home, { recursive: true });
  const file = photoshopFile(home);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

export function readAttachInfo(home: string): AttachInfo | undefined {
  try {
    const parsed = AttachInfoSchema.safeParse(JSON.parse(readFileSync(photoshopFile(home), 'utf8').replace(/^﻿/, '')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Marks the file stopped, only if it still holds this server's token (another server may have taken over since). */
export function markStopped(home: string, token: string): void {
  const current = readAttachInfo(home);
  if (!current || current.token !== token) return;
  writeAttachInfo(home, { protocol: current.protocol, serverPid: current.serverPid, running: false, stoppedAt: new Date().toISOString() });
}
