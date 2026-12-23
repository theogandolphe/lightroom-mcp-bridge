import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { loadConfig, SERVER_NAME, SERVER_VERSION } from './config.js';
import { LrClient } from './lr/client.js';
import { cleanupStalePreviews } from './lr/previews.js';
import { PsLink } from './ps/link.js';
import { createLogger } from './log.js';
import { createServer } from './server.js';

const config = loadConfig();
const log = createLogger(config.home, config.logLevel);
const client = new LrClient({ ...config, log, clientName: SERVER_NAME, clientVersion: SERVER_VERSION });
const ps = new PsLink({ ...config, log, serverVersion: SERVER_VERSION });
const server = createServer({ client, config, log, ps });

let stopping = false;
function shutdown(reason: string): void {
  if (stopping) return;
  stopping = true;
  log.info(`Server stopping (${reason})`);
  client.close();
  ps.close();
  setTimeout(() => process.exit(0), 300).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.stdin.on('close', () => shutdown('stdin closed'));
process.on('uncaughtException', (error) => {
  log.error('Unhandled exception', error);
  process.exit(1);
});
process.on('unhandledRejection', (error) => log.error('Unhandled promise rejection', error));

void cleanupStalePreviews(config.home, log);

await server.connect(new StdioServerTransport());
log.info(`MCP server ${SERVER_NAME} ${SERVER_VERSION} started — shared folder: ${config.home}`);
