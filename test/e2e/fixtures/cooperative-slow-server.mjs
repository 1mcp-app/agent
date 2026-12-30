import fs from 'node:fs';
import readline from 'node:readline';

const journal = process.argv[2];
const probe = process.argv[3] === '--probe';
const initializationGate = probe ? undefined : process.argv[3];
const record = (invocation, event) => fs.appendFileSync(journal, `${JSON.stringify({ invocation, event })}\n`);

// A lost test process must never leave a backend waiting indefinitely. Expiry is a failure, not a release.
async function waitForRelease(invocation, gate) {
  const deadline = performance.now() + 35_000;
  while (!fs.existsSync(gate)) {
    if (performance.now() >= deadline) {
      record(invocation, 'timeout');
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  void (async () => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    let result = {};
    if (request.method === 'initialize') {
      if (initializationGate) {
        record('__initialize__', 'start');
        await waitForRelease('__initialize__', initializationGate);
        record('__initialize__', 'finish');
      }
      result = {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'cooperative-slow-fixture', version: '1.0.0' },
      };
    } else if (request.method === 'tools/list') {
      result = {
        tools: [
          {
            name: probe ? 'check_admission' : 'wait',
            description: 'Audited slow lifecycle fixture',
            inputSchema: {
              type: 'object',
              properties: { invocation: { type: 'string' }, delayMs: { type: 'number' }, hold: { type: 'boolean' } },
              required: ['invocation'],
            },
          },
        ],
      };
    } else if (request.method === 'tools/call') {
      const { invocation, delayMs = 0, hold } = request.params.arguments;
      record(invocation, 'start');
      if (hold) await waitForRelease(invocation, `${journal}.${encodeURIComponent(invocation)}.release`);
      else await new Promise((resolve) => setTimeout(resolve, delayMs));
      record(invocation, 'finish');
      result = { content: [{ type: 'text', text: invocation }] };
    }
    write({ jsonrpc: '2.0', id: request.id, result });
  })().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
});
