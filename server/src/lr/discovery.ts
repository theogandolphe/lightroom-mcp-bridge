import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as z from 'zod';
import { LrError, messages } from './errors.js';

const BridgeInfoSchema = z.object({
  protocol: z.number().int(),
  receivePort: z.number().int().min(1).max(65535),
  sendPort: z.number().int().min(1).max(65535),
  token: z.string().min(16),
  pluginVersion: z.string().optional(),
  lrVersion: z.string().optional(),
  startedAt: z.string().optional(),
  running: z.boolean().optional()
});

export type BridgeInfo = z.infer<typeof BridgeInfoSchema>;

export function bridgeFile(home: string): string {
  return join(home, 'bridge.json');
}

async function readJson(file: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    throw new LrError('LR_NOT_RUNNING', messages.notRunning(`file ${file} not found`));
  }
  return JSON.parse(raw.replace(/^﻿/, ''));
}

/** Reads bridge.json, written by the plugin when the bridge starts. */
export async function readBridgeInfo(home: string): Promise<BridgeInfo> {
  const file = bridgeFile(home);
  let json: unknown;
  try {
    json = await readJson(file);
  } catch (error) {
    if (error instanceof LrError) throw error;
    // The plugin may be rewriting the file: a second read is enough.
    await delay(150);
    try {
      json = await readJson(file);
    } catch (retryError) {
      if (retryError instanceof LrError) throw retryError;
      throw new LrError('PROTOCOL', `The file ${file} is unreadable (invalid JSON). Restart the bridge in Lightroom.`);
    }
  }
  // Bridge stopped: the ports may be missing, no need to validate the rest.
  if (typeof json === 'object' && json !== null && (json as { running?: unknown }).running === false) {
    throw new LrError('LR_NOT_RUNNING', messages.notRunning('bridge stopped'));
  }
  const parsed = BridgeInfoSchema.safeParse(json);
  if (!parsed.success) {
    throw new LrError('PROTOCOL', `The file ${file} is incomplete: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}.`);
  }
  return parsed.data;
}
