import { applicationConfigSchema } from '@src/core/types/transport.js';
import { withGlobalOptions } from '@src/globalOptions.js';
import { runProductCommand } from '@src/productTelemetry/commandScope.js';

import type { Argv } from 'yargs';

/**
 * Serve command group entry point.
 *
 * Starts the 1mcp server with various transport options and configurations.
 */

// Define server options that should be available for serve commands and default command
export const serverOptions = {
  status: {
    describe: 'Report the state of the Background Aggregated Runtime in the selected Runtime Scope, then exit',
    type: 'boolean' as const,
    default: false,
  },
  background: {
    describe: 'Start the HTTP Aggregated Runtime as a detached background process for the selected Runtime Scope',
    type: 'boolean' as const,
    default: false,
  },
  stop: {
    describe: 'Stop the runtime in the selected Runtime Scope, then exit',
    type: 'boolean' as const,
    default: false,
  },
  restart: {
    describe:
      'Restart the Background Aggregated Runtime in the selected Runtime Scope (stop if running, then start a fresh background runtime)',
    type: 'boolean' as const,
    default: false,
  },
  'drain-timeout': {
    describe: 'Maximum seconds to drain backend work before applying --on-drain-timeout',
    type: 'number' as const,
    default: 30,
  },
  'on-drain-timeout': {
    describe: 'Action when restart draining expires: interrupt unfinished calls and restart, or abort and resume',
    type: 'string' as const,
    choices: ['restart', 'abort'] as const,
    default: 'restart' as const,
  },
  'cooperative-bootstrap': {
    type: 'string' as const,
    choices: ['supervisor', 'worker'] as const,
    hidden: true,
  },
  // Internal hidden guard flag set on the detached child so it runs the normal
  // serve path instead of recursively spawning another background process.
  'background-bootstrap': {
    type: 'boolean' as const,
    default: false,
    hidden: true,
  },
  // Internal authorization passed by the Background Runtime Supervisor to its
  // worker. The worker verifies this claim instead of competing for ownership.
  'runtime-owner-claim-id': {
    type: 'string' as const,
    hidden: true,
  },
  // Private validated app-config snapshot used by supervised workers so a
  // replacement cannot drift when config.toml changes after supervisor start.
  'background-launch-config': {
    type: 'string' as const,
    hidden: true,
  },
  transport: {
    alias: 't',
    describe: 'Transport type to use (stdio or http, sse is deprecated)',
    type: 'string' as const,
    choices: ['stdio', 'http', 'sse'] as const,
  },
  'inbound-http-era': {
    describe: 'Inbound HTTP protocol eras (dual or legacy-only); independent of upstream protocolVersion',
    type: 'string' as const,
    choices: ['dual', 'legacy-only'] as const,
  },
  'catalog-max-age-ms': {
    describe:
      'Maximum catalog age without reliable notifications, milliseconds (0–3600000; env: ONE_MCP_CATALOG_MAX_AGE_MS)',
    type: 'number' as const,
    coerce: (value: number) => applicationConfigSchema.shape.catalogMaxAgeMs.parse(value),
  },
  'http-body-limit': {
    describe: 'Max HTTP request body size, bytes or a size string like 100kb/25mb (env: ONE_MCP_HTTP_BODY_LIMIT)',
    type: 'string' as const,
    default: undefined,
  },
  port: {
    alias: 'P',
    describe: 'HTTP port to listen on, applicable when transport is http',
    type: 'number' as const,
  },
  host: {
    alias: 'H',
    describe: 'HTTP host to listen on, applicable when transport is http',
    type: 'string' as const,
  },
  'external-url': {
    alias: 'u',
    describe: 'External URL for the server (used for OAuth callbacks and public URLs)',
    type: 'string' as const,
    default: undefined,
  },
  filter: {
    alias: 'f',
    describe: 'Filter expression for server selection (supports simple comma-separated or advanced boolean logic)',
    type: 'string' as const,
    default: undefined,
  },
  preset: {
    describe: 'Preset name for server selection',
    type: 'string' as const,
    default: undefined,
  },
  pagination: {
    alias: 'p',
    describe: 'Enable pagination',
    type: 'boolean' as const,
    default: false,
  },
  auth: {
    describe: 'Enable authentication (OAuth 2.1) - deprecated, use --enable-auth',
    type: 'boolean' as const,
  },
  'credential-store': {
    describe: 'Inbound and upstream OAuth credential storage (file or native OS store); restart required',
    type: 'string' as const,
    choices: ['file', 'native'] as const,
  },
  'enable-auth': {
    describe: 'Enable authentication (OAuth 2.1)',
    type: 'boolean' as const,
  },
  'allow-unauthenticated-network': {
    describe: 'Acknowledge unauthenticated HTTP access on a non-loopback host',
    type: 'boolean' as const,
    default: false,
  },
  'enable-scope-validation': {
    describe: 'Enable tag-based scope validation',
    type: 'boolean' as const,
  },
  'enable-enhanced-security': {
    describe: 'Enable enhanced security middleware',
    type: 'boolean' as const,
  },
  'session-ttl': {
    describe: 'Session expiry time in minutes',
    type: 'number' as const,
  },
  'session-storage-path': {
    describe: 'Custom session storage directory path',
    type: 'string' as const,
    default: undefined,
  },
  'rate-limit-window': {
    describe: 'OAuth rate limit window in minutes',
    type: 'number' as const,
  },
  'rate-limit-max': {
    describe: 'Maximum requests per OAuth rate limit window',
    type: 'number' as const,
  },
  'trust-proxy': {
    describe:
      'Trust proxy configuration for Express.js (boolean, IP address, subnet, or preset: loopback, linklocal, uniquelocal)',
    type: 'string' as const,
  },
  'template-context-trust': {
    describe: 'Template context trust policy (verified, disabled, or legacy)',
    type: 'string' as const,
    choices: ['verified', 'disabled', 'legacy'] as const,
  },
  'confirm-untrusted-template-context': {
    describe: 'Confirm legacy template context trust when listening on a non-loopback host',
    type: 'boolean' as const,
    default: false,
  },
  'health-info-level': {
    describe: 'Health endpoint information detail level (full, basic, minimal)',
    type: 'string' as const,
    choices: ['full', 'basic', 'minimal'] as const,
    default: 'minimal',
  },
  'enable-async-loading': {
    describe: 'Enable asynchronous MCP server loading with listChanged notifications',
    type: 'boolean' as const,
  },
  'async-min-servers': {
    describe: 'Deprecated compatibility no-op; the listener does not wait for a server-count threshold',
    type: 'number' as const,
  },
  'async-timeout': {
    describe: 'Deprecated compatibility no-op; async loading does not create a startup readiness timeout',
    type: 'number' as const,
  },
  'async-max-concurrent-loads': {
    describe: 'Maximum number of backend servers loaded concurrently',
    type: 'number' as const,
  },
  'async-max-retries': {
    describe: 'Maximum foreground retries per backend after the initial attempt',
    type: 'number' as const,
  },
  'async-retry-delay': {
    describe: 'Initial foreground retry delay in milliseconds (exponential backoff)',
    type: 'number' as const,
  },
  'async-background-retry': {
    describe: 'Enable periodic retry of retryable backend loading failures',
    type: 'boolean' as const,
  },
  'async-background-retry-interval': {
    describe: 'Background retry interval in milliseconds',
    type: 'number' as const,
  },
  'async-background-retry-max-servers': {
    describe: 'Maximum failed backend servers selected per background retry cycle',
    type: 'number' as const,
  },
  'async-batch-notifications': {
    describe: 'Coalesce capability-change notifications within the async batch delay window',
    type: 'boolean' as const,
  },
  'async-batch-delay': {
    describe: 'Batch delay in milliseconds for notifications (when async loading enabled)',
    type: 'number' as const,
  },
  'async-notify-on-snapshot': {
    describe: 'Notify clients when a completed loading cycle publishes a changed capability snapshot',
    type: 'boolean' as const,
  },
  'async-notify-on-ready': {
    describe: 'Deprecated alias for --async-notify-on-snapshot',
    type: 'boolean' as const,
  },
  'enable-lazy-loading': {
    describe: 'Enable lazy loading for tools (tools loaded on-demand, reduces token usage by ~95%)',
    type: 'boolean' as const,
  },
  'lazy-mode': {
    describe:
      'Deprecated and ignored. Use --enable-lazy-loading to expose meta-tools, or omit it for full direct exposure.',
    type: 'string' as const,
    choices: ['metatool', 'hybrid', 'full'] as const,
  },
  'lazy-cache-max-entries': {
    describe: 'Maximum number of tool schemas to cache in LRU cache (when lazy loading enabled)',
    type: 'number' as const,
  },
  'lazy-preload': {
    describe: 'Comma-separated list of tool patterns to preload at startup (when lazy loading enabled)',
    type: 'string' as const,
    default: undefined,
  },
  'lazy-preload-keywords': {
    describe: 'Comma-separated list of tool name keywords to preload at startup (when lazy loading enabled)',
    type: 'string' as const,
    default: undefined,
  },
  'lazy-inline-catalog': {
    describe: 'Include full tool catalog in initialize template (when lazy loading enabled)',
    type: 'boolean' as const,
  },
  'lazy-catalog-format': {
    describe: 'Format for inline tool catalog (flat, grouped, categorized)',
    type: 'string' as const,
    choices: ['flat', 'grouped', 'categorized'] as const,
    default: 'grouped',
  },
  'lazy-direct-expose': {
    describe: 'Deprecated and ignored. Lazy loading does not support direct tool exposure.',
    type: 'string' as const,
    default: undefined,
  },
  'lazy-cache-ttl': {
    describe: 'Cache TTL in milliseconds for tool schemas (optional, default: no TTL)',
    type: 'number' as const,
    default: undefined,
  },
  'lazy-fallback-on-error': {
    describe: 'Behavior when on-demand loading fails (skip or full)',
    type: 'string' as const,
    choices: ['skip', 'full'] as const,
    default: 'skip',
  },
  'lazy-fallback-timeout': {
    describe: 'Timeout in milliseconds for on-demand schema loading',
    type: 'number' as const,
    default: 5000,
  },
  'enable-config-reload': {
    describe: 'Enable automatic configuration hot-reload on file changes',
    type: 'boolean' as const,
  },
  'config-reload-debounce': {
    describe: 'Debounce delay in milliseconds for config reload',
    type: 'number' as const,
  },
  'enable-env-substitution': {
    describe: 'Enable environment variable substitution in config (${VAR_NAME} and $VAR_NAME patterns)',
    type: 'boolean' as const,
    default: true,
  },
  'enable-session-persistence': {
    describe: 'Enable session persistence to disk',
    type: 'boolean' as const,
    default: true,
  },
  'session-persist-requests': {
    describe: 'Number of requests before persisting session to disk',
    type: 'number' as const,
    default: 100,
  },
  'session-persist-interval': {
    describe: 'Time interval in minutes before persisting session to disk',
    type: 'number' as const,
    default: 5,
  },
  'session-background-flush': {
    describe: 'Background flush interval in seconds for dirty sessions',
    type: 'number' as const,
    default: 60,
  },
  'enable-client-notifications': {
    describe: 'Enable listChanged notifications to clients on capability updates',
    type: 'boolean' as const,
    default: true,
  },
  'enable-jsonrpc-error-logging': {
    describe: 'Enable logging of JSON-RPC error responses',
    type: 'boolean' as const,
    default: true,
  },
  // Internal tool control
  'enable-internal-tools': {
    describe: 'Enable internal MCP management tools (installation, configuration, etc.)',
    type: 'boolean' as const,
    default: false,
  },
  'internal-tools': {
    describe:
      'Enable specific internal MCP tools (comma-separated list: "search,list,status" or categories: "discovery,management,safe")',
    type: 'string' as const,
    default: undefined,
  },
  'instructions-template': {
    alias: 'T',
    describe:
      'Path to custom instructions template file (Handlebars format). Defaults to instructions-template.md in config directory',
    type: 'string' as const,
    default: undefined,
  },
};

/**
 * Register serve command
 */
export function setupServeCommand(yargs: Argv): Argv {
  return withGlobalOptions(yargs).command(
    'serve',
    'Start the 1MCP server',
    (yargs) => {
      return yargs
        .options(serverOptions)
        .group(['status', 'background', 'stop', 'restart', 'drain-timeout', 'on-drain-timeout'], 'Runtime:')
        .group(['transport', 'inbound-http-era', 'http-body-limit', 'port', 'host', 'external-url'], 'Transport:')
        .group(['filter', 'preset', 'pagination', 'enable-internal-tools', 'internal-tools'], 'Filtering:')
        .group(
          [
            'credential-store',
            'enable-auth',
            'allow-unauthenticated-network',
            'enable-scope-validation',
            'enable-enhanced-security',
            'rate-limit-window',
            'rate-limit-max',
            'trust-proxy',
            'template-context-trust',
            'confirm-untrusted-template-context',
            'health-info-level',
          ],
          'Security:',
        )
        .group(
          [
            'enable-async-loading',
            'async-max-concurrent-loads',
            'async-max-retries',
            'async-retry-delay',
            'async-background-retry',
            'async-background-retry-interval',
            'async-background-retry-max-servers',
            'async-batch-notifications',
            'async-batch-delay',
            'async-notify-on-snapshot',
            'catalog-max-age-ms',
            'enable-lazy-loading',
            'lazy-cache-max-entries',
            'lazy-preload',
            'lazy-preload-keywords',
            'lazy-inline-catalog',
            'lazy-catalog-format',
            'lazy-cache-ttl',
            'lazy-fallback-on-error',
            'lazy-fallback-timeout',
            'enable-client-notifications',
          ],
          'Loading:',
        )
        .group(
          [
            'session-ttl',
            'session-storage-path',
            'enable-session-persistence',
            'session-persist-requests',
            'session-persist-interval',
            'session-background-flush',
          ],
          'Sessions:',
        )
        .group(
          [
            'enable-config-reload',
            'config-reload-debounce',
            'enable-env-substitution',
            'enable-jsonrpc-error-logging',
            'instructions-template',
          ],
          'Configuration:',
        )
        .group(
          ['auth', 'async-min-servers', 'async-timeout', 'async-notify-on-ready', 'lazy-mode', 'lazy-direct-expose'],
          'Deprecated options:',
        )
        .check((argv) => {
          // The lifecycle flags select mutually exclusive actions; combining
          // them would let handler order silently pick one and mask a typo.
          const selected = (['status', 'background', 'stop', 'restart'] as const).filter((flag) => argv[flag]);
          if (selected.length > 1) {
            throw new Error(
              `Options ${selected.map((flag) => `--${flag}`).join(', ')} are mutually exclusive; specify only one.`,
            );
          }
          return true;
        })
        .example([
          ['$0 serve', 'Start server with HTTP transport (default)'],
          ['$0 serve --transport=stdio', 'Start server with stdio transport'],
          ['$0 serve --port=3000', 'Start HTTP server on port 3000'],
          ['$0 serve --background', 'Start the runtime as a detached background process'],
          ['$0 serve --restart', 'Stop the background runtime (if running) and start a fresh one'],
          ['$0 serve --stop', 'Stop the background runtime in the current Runtime Scope'],
          ['$0 serve --filter="web,api"', 'Start server with filtered MCP servers'],
          ['$0 serve --enable-auth', 'Start server with OAuth authentication enabled'],
          ['$0 serve --enable-internal-tools', 'Enable all internal MCP management tools'],
          ['$0 serve --internal-tools="search,list,status"', 'Enable specific internal tools'],
          ['$0 serve --internal-tools="discovery,management"', 'Enable tools by category'],
          ['$0 serve --instructions-template=./custom-template.md', 'Use custom instructions template'],
        ])
        .epilogue(
          'HTTP is the default transport; use --transport stdio for stdin/stdout clients.\nFilters accept comma-separated tags (OR) or boolean expressions such as "(web OR api) AND database".\nTools are exposed directly by default. --enable-lazy-loading opts into meta-tools for progressive discovery; legacy --lazy-mode and --lazy-direct-expose are accepted but ignored with a warning.\nCustom instruction templates use Handlebars.\nMore: https://docs.1mcp.app/commands/serve',
        );
    },
    async (argv) => {
      const { configureGlobalLogger } = await import('@src/logger/configureGlobalLogger.js');
      const { serveCommand } = await import('./serve.js');

      // Configure logger with global options and transport awareness
      const globalOptions = {
        config: argv.config,
        'config-dir': argv['config-dir'],
        'log-level': argv['log-level'],
        'log-file': argv['log-file'],
      };
      configureGlobalLogger(globalOptions, argv.transport);

      // Execute serve command
      if (argv.status || argv.stop) {
        await runProductCommand('serve', () => serveCommand(argv));
        return;
      }
      await serveCommand(argv);
    },
  );
}
