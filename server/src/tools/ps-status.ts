import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { SERVER_VERSION } from '../config.js';
import { toLrError } from '../lr/errors.js';
import { photoshopFile } from '../ps/discovery.js';
import type { PsLink } from '../ps/link.js';
import { READ_ONLY, textResult, type ToolContext } from './context.js';
import { versionBefore } from './status.js';

/** Response of the Photoshop plugin `status` command (lenient: the plugin may add fields). */
export const PsStatusSchema = z.looseObject({
  pluginVersion: z.string().optional(),
  psVersion: z.string().optional(),
  activeDocumentId: z.number().nullable().optional(),
  documents: z
    .array(
      z.looseObject({
        id: z.number(),
        name: z.string().optional(),
        path: z.string().nullable().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        bitsPerChannel: z.string().nullable().optional(),
        mode: z.string().nullable().optional(),
        saved: z.boolean().optional()
      })
    )
    .optional(),
  modal: z.boolean().optional(),
  activeTool: z.looseObject({ title: z.string().optional(), isModal: z.boolean().optional() }).nullable().optional(),
  idleSeconds: z.number().nullable().optional()
});

export type PsStatus = z.infer<typeof PsStatusSchema>;

export function formatPsStatus(status: PsStatus, serverVersion: string = SERVER_VERSION): string {
  const lines = [`Photoshop ${status.psVersion ?? '?'} — Claude Bridge plugin ${status.pluginVersion ?? '?'}, server ${serverVersion}`];
  if (status.pluginVersion && status.pluginVersion !== serverVersion) {
    lines.push(
      `The Photoshop plugin (${status.pluginVersion}) and the server (${serverVersion}) come from different builds: ` +
        (versionBefore(status.pluginVersion, serverVersion)
          ? 'reload the plugin (UXP Developer Tool > Reload) or install the latest claude-photoshop-bridge.ccx (scripts\\install.ps1), then restart Photoshop.'
          : 'install the latest extension in the Claude app (Settings > Extensions).')
    );
  }
  const documents = status.documents ?? [];
  if (documents.length === 0) {
    lines.push('No document open.');
  } else {
    lines.push(`Open documents (${documents.length}):`);
    for (const doc of documents) {
      const size = doc.width && doc.height ? ` ${Math.round(doc.width)}×${Math.round(doc.height)}` : '';
      const depth = doc.bitsPerChannel ? `, ${doc.bitsPerChannel}` : '';
      const active = doc.id === status.activeDocumentId ? ' (active)' : '';
      const unsaved = doc.saved === false ? ', unsaved changes' : '';
      lines.push(`- doc ${doc.id}: ${doc.name ?? '?'}${active}${size}${depth}${unsaved}${doc.path ? ` — ${doc.path}` : ''}`);
    }
  }
  if (status.modal || status.activeTool?.isModal) {
    lines.push(
      `Photoshop is busy with the user${status.activeTool?.title ? ` (tool: ${status.activeTool.title})` : ''}: ` +
        'changes wait until the dialog is closed or the tool is committed.'
    );
  }
  return lines.join('\n');
}

export function registerPsStatusTools(server: McpServer, ctx: ToolContext & { ps: PsLink }): void {
  server.registerTool(
    'ps_status',
    {
      title: 'Photoshop status',
      description:
        'Checks that Photoshop is reachable through the Claude Bridge Photoshop plugin and returns the Photoshop and plugin ' +
        'versions, the open documents (id, name, size, bit depth, path) and whether the user is busy in a dialog or a tool. ' +
        'Call it first before any Photoshop work, or to diagnose a connection error.',
      inputSchema: z.strictObject({}),
      annotations: { title: 'Photoshop status', ...READ_ONLY }
    },
    async () => {
      const serverInfo = { version: SERVER_VERSION, attachFile: photoshopFile(ctx.config.home), port: ctx.ps.port };
      try {
        const raw = await ctx.ps.request('status');
        const parsed = PsStatusSchema.safeParse(raw);
        const status: PsStatus = parsed.success ? parsed.data : {};
        if (!parsed.success) ctx.log.warn('Unexpected Photoshop "status" response', raw);
        return textResult(formatPsStatus(status), {
          connected: true,
          server: { ...serverInfo, port: ctx.ps.port },
          plugin: ctx.ps.attached ?? null,
          photoshop: (raw ?? {}) as Record<string, unknown>
        });
      } catch (error) {
        const e = toLrError(error);
        return textResult(`Photoshop is not reachable.\n${e.message} [${e.code}]`, {
          connected: false,
          server: serverInfo,
          error: { code: e.code, message: e.message }
        });
      }
    }
  );

  // Developer tool, only with CLB_DEV_TOOLS=1 (never set in the extension): one raw plugin command, used for the
  // probes (plugin command "batch_play" runs recorded descriptors on a test document).
  if (process.env.CLB_DEV_TOOLS === '1') {
    server.registerTool(
      'ps_raw',
      {
        title: 'Raw Photoshop plugin command (developer)',
        description: 'Developer tool: sends one command to the Photoshop plugin as is and returns its JSON result.',
        inputSchema: z.strictObject({
          command: z.string().min(1).max(64),
          payload: z.record(z.string(), z.unknown()).default({}),
          timeoutMs: z.number().int().min(1000).max(600_000).default(40_000)
        })
      },
      async (args) => {
        try {
          const raw = await ctx.ps.request(args.command, args.payload, { timeoutMs: args.timeoutMs });
          return textResult(JSON.stringify(raw, null, 1));
        } catch (error) {
          const e = toLrError(error);
          return { isError: true, content: [{ type: 'text', text: `${e.message} [${e.code}]` }] };
        }
      }
    );
  }
}
