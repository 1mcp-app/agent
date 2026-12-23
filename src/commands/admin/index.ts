import { runCliCommand } from '@src/commands/shared/commandRunner.js';
import { withGlobalOptions } from '@src/globalOptions.js';

import type { Argv } from 'yargs';

export function setupAdminCommands(yargs: Argv): Argv {
  return withGlobalOptions(yargs).command(
    'admin <subcommand>',
    'Manage CLI admin sessions for runtime targets',
    (commandYargs) => {
      commandYargs
        .command(
          'bootstrap',
          'Create the first Admin Account for the selected local Runtime Scope',
          (sub) =>
            sub
              .option('username', {
                describe: 'Admin username',
                type: 'string',
              })
              .option('password', {
                describe: 'Admin password',
                type: 'string',
              })
              .option('json', {
                describe: 'Write machine-readable JSON output',
                type: 'boolean',
                default: false,
              }),
          async (argv) => {
            const { adminBootstrapCommand } = await import('./admin.js');
            await runCliCommand(argv as Parameters<typeof adminBootstrapCommand>[0], adminBootstrapCommand);
          },
        )
        .command(
          'reset-password',
          'Recover an existing local Admin Account password while the runtime is stopped',
          (sub) =>
            sub
              .fail(() => {
                throw new Error('Invalid password recovery arguments. Use 1mcp admin reset-password --help.');
              })
              .option('username', { describe: 'Existing Admin username', type: 'string' })
              .option('context', {
                describe: 'Unsupported: recovery requires a local config directory',
                type: 'string',
              })
              .option('url', { describe: 'Unsupported: recovery is local only', type: 'string' })
              .option('password', {
                describe: 'Unsupported: enter the new password at the hidden prompts',
                type: 'string',
                hidden: true,
              })
              .option('json', { describe: 'Write machine-readable JSON output', type: 'boolean', default: false }),
          async (argv) => {
            const { adminResetPasswordCommand } = await import('./resetPassword.js');
            await runCliCommand(argv as Parameters<typeof adminResetPasswordCommand>[0], adminResetPasswordCommand);
          },
        )
        .command(
          'login',
          'Create a CLI Admin session for a Runtime Target Context',
          (sub) =>
            sub
              .option('context', {
                describe: 'Runtime Target Context name',
                type: 'string',
              })
              .option('url', {
                describe: 'Unsupported for admin credential commands; use --context',
                type: 'string',
              })
              .option('username', {
                describe: 'Admin username',
                type: 'string',
              })
              .option('password', {
                describe: 'Admin password',
                type: 'string',
              })
              .option('json', {
                describe: 'Write machine-readable JSON output',
                type: 'boolean',
                default: false,
              }),
          async (argv) => {
            const { adminLoginCommand } = await import('./admin.js');
            await runCliCommand(argv as Parameters<typeof adminLoginCommand>[0], adminLoginCommand);
          },
        )
        .command(
          'status',
          'Show CLI Admin session status for a Runtime Target Context',
          (sub) =>
            sub
              .option('context', {
                describe: 'Runtime Target Context name',
                type: 'string',
              })
              .option('url', {
                describe: 'Unsupported for admin credential commands; use --context',
                type: 'string',
              })
              .option('json', {
                describe: 'Write machine-readable JSON output',
                type: 'boolean',
                default: false,
              }),
          async (argv) => {
            const { adminStatusCommand } = await import('./admin.js');
            await runCliCommand(argv as Parameters<typeof adminStatusCommand>[0], adminStatusCommand);
          },
        )
        .command(
          'logout',
          'Revoke a CLI Admin session for a Runtime Target Context',
          (sub) =>
            sub
              .option('context', {
                describe: 'Runtime Target Context name',
                type: 'string',
              })
              .option('url', {
                describe: 'Unsupported for admin credential commands; use --context',
                type: 'string',
              })
              .option('forget', {
                describe: 'Clear only the local Admin Session reference without confirming runtime revocation',
                type: 'boolean',
                default: false,
              })
              .option('all-local', {
                describe: 'Clear every local Admin Session reference without confirming runtime revocation',
                type: 'boolean',
                default: false,
              })
              .option('json', {
                describe: 'Write machine-readable JSON output',
                type: 'boolean',
                default: false,
              }),
          async (argv) => {
            const { adminLogoutCommand } = await import('./admin.js');
            await runCliCommand(argv as Parameters<typeof adminLogoutCommand>[0], adminLogoutCommand);
          },
        )
        .demandCommand(1, 'Specify a subcommand: bootstrap, reset-password, login, status, or logout');
    },
  );
}
