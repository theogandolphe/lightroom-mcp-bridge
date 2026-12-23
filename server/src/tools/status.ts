import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SERVER_VERSION } from '../config.js';
import { bridgeFile } from '../lr/discovery.js';
import { toLrError } from '../lr/errors.js';
import { READ_ONLY, textResult, type ToolContext } from './context.js';

/** Response of the plugin `status` command (lenient fields: the plugin may add more). */
export const PluginStatusSchema = z.looseObject({
  pluginVersion: z.string().optional(),
  lrVersion: z.string().optional(),
  module: z.string().nullable().optional(),
  catalog: z
    .looseObject({
      name: z.string().nullable().optional(),
      path: z.string().nullable().optional()
    })
    .nullable()
    .optional(),
  selection: z
    .looseObject({
      count: z.number().optional(),
      activePhoto: z
        .looseObject({
          id: z.number().optional(),
          fileName: z.string().optional()
        })
        .nullable()
        .optional()
    })
    .optional(),
  devMode: z.boolean().optional(),
  queueLength: z.number().optional(),
  /** Since 0.11: the plugin runs commands side by side in lanes (absent on an older plugin: one at a time). */
  lanes: z
    .looseObject({
      waiting: z.number().optional(),
      running: z.array(z.string()).optional(),
      serial: z.boolean().optional()
    })
    .optional(),
  uptimeSeconds: z.number().optional()
});

export type PluginStatus = z.infer<typeof PluginStatusSchema>;

export function formatStatus(status: PluginStatus, serverVersion: string = SERVER_VERSION): string {
  const lines: string[] = [];
  lines.push(
    `Lightroom Classic ${status.lrVersion ?? '?'} — Claude Bridge plugin ${status.pluginVersion ?? '?'}` +
      (status.devMode ? ' (dev mode)' : '') +
      `, server ${serverVersion}`
  );
  if (status.pluginVersion && status.pluginVersion !== serverVersion) {
    lines.push(
      `The plugin (${status.pluginVersion}) and the server (${serverVersion}) come from different builds: ` +
        (versionBefore(status.pluginVersion, serverVersion)
          ? 'reload the plugin in Lightroom (File > Plug-in Manager > Plug-in Author Tools > Reload Plug-in, or restart Lightroom).'
          : 'install the latest extension in the Claude app (Settings > Extensions).')
    );
  }
  if (status.catalog?.name || status.catalog?.path) {
    lines.push(`Catalog: ${status.catalog?.name ?? '?'}${status.catalog?.path ? ` (${status.catalog.path})` : ''}`);
  }
  if (status.module) lines.push(`Active module: ${status.module}`);
  if (status.selection) {
    const active = status.selection.activePhoto;
    lines.push(
      `Selection: ${status.selection.count ?? 0} photo(s)` +
        (active ? ` — active photo: ${active.fileName ?? '?'} (id ${active.id ?? '?'})` : '')
    );
  }
  if (status.lanes) {
    const running = status.lanes.running ?? [];
    if (status.lanes.serial) {
      lines.push('Commands run one at a time: a file named ".serial" is in the plugin folder (remove it to run them side by side).');
    }
    if (running.length > 0 || status.lanes.waiting) {
      lines.push(
        `Plugin commands running: ${running.length > 0 ? running.join(', ') : 'none'}` +
          (status.lanes.waiting ? `; waiting: ${status.lanes.waiting}` : '')
      );
    }
  } else {
    if (status.pluginVersion && !versionBefore(status.pluginVersion, '0.11.0')) {
      lines.push(
        'The plugin still runs commands one at a time: its lanes start after Reload Plug-in ' +
          '(File > Plug-in Manager > Plug-in Author Tools) or a Lightroom restart.'
      );
    }
    if (status.queueLength) lines.push(`Commands waiting in the plugin: ${status.queueLength}`);
  }
  return lines.join('\n');
}

/** Whether version a ("0.1.0") is older than b. */
export function versionBefore(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

export function registerStatusTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'lr_status',
    {
      title: 'Lightroom status',
      description:
        'Checks that Lightroom Classic is reachable and returns the Lightroom and plugin versions, the active module, ' +
        'the open catalog, the selection size and the active photo. Call it first, or to diagnose a connection error.',
      inputSchema: z.strictObject({}),
      annotations: { title: 'Lightroom status', ...READ_ONLY }
    },
    async () => {
      const serverInfo = { version: SERVER_VERSION, bridgeFile: bridgeFile(ctx.config.home) };
      try {
        const raw = await ctx.client.request('status');
        const parsed = PluginStatusSchema.safeParse(raw);
        const status: PluginStatus = parsed.success ? parsed.data : {};
        if (!parsed.success) ctx.log.warn('Unexpected "status" response', raw);
        return textResult(formatStatus(status), {
          connected: true,
          server: serverInfo,
          session: ctx.client.session,
          lightroom: (raw ?? {}) as Record<string, unknown>
        });
      } catch (error) {
        const e = toLrError(error);
        return textResult(`Lightroom is not reachable.\n${e.message} [${e.code}]`, {
          connected: false,
          server: serverInfo,
          error: { code: e.code, message: e.message }
        });
      }
    }
  );

  // Developer tool, only with CLB_DEV_TOOLS=1 (never set in the extension): sends one raw plugin command.
  if (process.env.CLB_DEV_TOOLS === '1') {
    server.registerTool(
      'lr_raw',
      {
        title: 'Raw plugin command (developer)',
        description: 'Developer tool: sends one command to the Lightroom plugin as is and returns its JSON result.',
        inputSchema: z.strictObject({
          command: z.string().min(1).max(64),
          payload: z.record(z.string(), z.unknown()).default({}),
          timeoutMs: z.number().int().min(1000).max(120_000).default(40_000)
        })
      },
      async (args) => {
        try {
          const raw = await ctx.client.request(args.command, args.payload, { timeoutMs: args.timeoutMs });
          return textResult(JSON.stringify(raw, null, 1));
        } catch (error) {
          const e = toLrError(error);
          return { isError: true, content: [{ type: 'text', text: `${e.message} [${e.code}]` }] };
        }
      }
    );
  }
}
