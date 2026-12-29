import { reserveLoopbackPort } from '@test/conformance/runtime/loopbackPorts.js';
import { startDisabledStaticRemote } from '@test/e2e/fixtures/disabledStaticRemote.js';
import { CommandTestEnvironment, McpTestClient, TestProcessManager } from '@test/e2e/utils/index.js';

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, it } from 'vitest';

interface Sample {
  wrapper: number;
  inner: number;
  admissions: number;
  listings: number;
}

// After pnpm build, run CATALOG_BENCH=1 pnpm test:e2e catalog-routing.benchmark
it.runIf(process.env.CATALOG_BENCH === '1').each([1, 8])(
  'measures routing through %i HTTP backends',
  async (count) => {
    const backend = await startDisabledStaticRemote('http', 12);
    const direct = process.env.CATALOG_DIRECT === '1';
    const cold: Sample[] = [];
    const warm: Sample[] = [];
    try {
      for (let restart = 0; restart < 3; restart++) {
        const env = new CommandTestEnvironment({ name: 'catalog-routing', createConfigFile: true });
        const manager = new TestProcessManager();
        await env.setup();
        const file = join(env.getTempDir(), 'samples.jsonl');
        const port = await reserveLoopbackPort();
        const origin = 'http://127.0.0.1:' + port;
        const client = new McpTestClient({
          transport: 'streamable-http',
          streamableHttpConfig: { url: origin + '/mcp' },
        });
        try {
          const mcpServers = Object.fromEntries(
            Array.from({ length: count }, (_, i) => [
              'peer' + i,
              { type: 'streamableHttp', url: backend.url + '?peer=' + i },
            ]),
          );
          await writeFile(env.getConfigPath(), JSON.stringify({ mcpServers }));
          await manager.startProcess('gateway', {
            command: process.execPath,
            args: [
              '--import',
              './test/e2e/fixtures/catalogProbe.mjs',
              join(process.env.CATALOG_BUILD ?? 'build', 'index.js'),
              'serve',
              '--transport',
              'http',
              '--port',
              String(port),
              '--config',
              env.getConfigPath(),
              '--config-dir',
              env.getConfigDir(),
              '--no-enable-config-reload',
              ...(direct ? [] : ['--enable-lazy-loading']),
              '--log-level',
              'error',
            ],
            env: { ...env.getEnvironmentVariables(), CATALOG_SAMPLE_FILE: file },
          });
          await expect
            .poll(
              async () =>
                fetch(origin + '/health/ready')
                  .then((r) => r.ok)
                  .catch(() => false),
              { timeout: 20000 },
            )
            .toBe(true);
          await client.connect();
          for (let i = 0; i <= 10; i++) {
            const before = backend.listings();
            const result = direct
              ? await client.callTool('peer0_1mcp_identity', {})
              : await client.callTool('tool_invoke', { server: 'peer0', toolName: 'identity', args: {} });
            expect(JSON.stringify(result)).toContain('remote-alive');
            const lines = (await readFile(file, 'utf8')).trim().split('\n');
            expect(lines).toHaveLength(i + 1);
            const sample: Sample = JSON.parse(lines[i]);
            sample.listings = backend.listings() - before;
            if (!direct) expect(sample.inner).toBeTypeOf('number');
            expect(sample.wrapper).toBeTypeOf('number');
            (i === 0 ? cold : warm).push(sample);
          }
        } finally {
          await client.disconnect();
          await manager.cleanup();
          await env.cleanup();
        }
      }
      for (const samples of [cold, warm]) {
        const summary = Object.fromEntries(
          (['wrapper', 'inner', 'admissions', 'listings'] as const)
            .filter((key) => !direct || key !== 'inner')
            .map((key) => {
              const values = samples.map((s) => s[key]).sort((a, b) => a - b);
              return [key, [0.5, 0.95].map((p) => values[Math.ceil(values.length * p) - 1])];
            }),
        );
        console.info(
          'CATALOG',
          JSON.stringify({
            count,
            mode: direct ? 'direct' : 'meta',
            phase: samples === cold ? 'cold' : 'warm',
            n: samples.length,
            summary,
            totals: {
              admissions: samples.reduce((n, s) => n + s.admissions, 0),
              listings: samples.reduce((n, s) => n + s.listings, 0),
            },
          }),
        );
      }
    } finally {
      await backend.close();
    }
  },
  120000,
);
