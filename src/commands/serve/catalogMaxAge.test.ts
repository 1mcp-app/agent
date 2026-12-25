import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadAppConfigFromTomlPath } from '@src/config/configLoader.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { applicationConfigSchema } from '@src/core/types/transport.js';

import yargs from 'yargs';

import { serverOptions } from './index.js';

function parse(args: string[], env?: string) {
  vi.stubEnv('ONE_MCP_CATALOG_MAX_AGE_MS', env);
  return yargs(args)
    .options(serverOptions)
    .env('ONE_MCP')
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parseSync()['catalog-max-age-ms'];
}

afterEach(() => vi.unstubAllEnvs());

describe('capability catalog maximum age', () => {
  it('defaults to 30 seconds and lets persisted configuration supply omitted CLI settings', () => {
    expect(AgentConfigManager.getInstance().get('catalogMaxAgeMs')).toBe(30000);
    expect(parse([])).toBeUndefined();
    expect(applicationConfigSchema.parse({}).catalogMaxAgeMs).toBeUndefined();
  });

  it('uses environment values with explicit CLI precedence', () => {
    expect(parse([], '12000')).toBe(12000);
    expect(parse(['--catalog-max-age-ms', '1000'], '12000')).toBe(1000);
  });

  it.each([0, 1, 30000, 3600000])('accepts %s milliseconds', (value) => {
    expect(applicationConfigSchema.parse({ catalogMaxAgeMs: value }).catalogMaxAgeMs).toBe(value);
  });

  it.each([-1, 0.5, 3600001, 'bad'])('rejects invalid CLI, environment and persisted value %s', (value) => {
    expect(applicationConfigSchema.safeParse({ catalogMaxAgeMs: value }).success).toBe(false);
    expect(() => parse(['--catalog-max-age-ms', String(value)])).toThrow();
    expect(() => parse([], String(value))).toThrow();
  });

  it('rejects invalid persisted values without discarding authentication configuration', () => {
    const directory = mkdtempSync(join(tmpdir(), 'catalog-max-age-'));
    const file = join(directory, 'config.toml');
    try {
      writeFileSync(file, 'catalogMaxAgeMs = -1\n[auth]\nenabled = true\n');
      expect(() => loadAppConfigFromTomlPath(file)).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
