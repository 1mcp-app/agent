import { reuseAdmittedToolSchemas } from './admittedToolSchemas.js';
import { schemaBoundary, SchemaBoundaryError } from './schemaBoundary.js';
import { prepareToolValidation } from './toolSchemaBoundary.js';

afterEach(() => vi.restoreAllMocks());

describe('reusable schema admission', () => {
  it('retains exact route and generation bindings for identical schemas', async () => {
    const owner = {};
    const tool = { name: 'echo', inputSchema: { type: 'object' } };
    const a = { routeKey: 'backend/a', generation: '1' };
    const b = { routeKey: 'backend/b', generation: '1' };
    const c = { routeKey: 'backend/a', generation: '2' };
    const first = await reuseAdmittedToolSchemas(tool, a, owner);
    expect(await reuseAdmittedToolSchemas(tool, a, owner)).toBe(first);
    for (const binding of [b, c]) {
      const contracts = await reuseAdmittedToolSchemas(tool, binding, owner);
      expect(contracts).not.toBe(first);
      await expect(prepareToolValidation(contracts, {}, binding)).resolves.toBeTypeOf('function');
      await expect(prepareToolValidation(first, {}, binding)).rejects.toThrow('schema_invalid');
    }
  });

  it('still validates inputs and notices a schema mutation on a cached source object', async () => {
    const owner = {};
    const tool = { name: 'echo', inputSchema: { type: 'object', required: ['first'] } };
    const binding = { routeKey: 'backend/echo', generation: '1' };
    const first = await reuseAdmittedToolSchemas(tool, binding, owner);
    await expect(prepareToolValidation(first, {}, binding)).rejects.toThrow('schema_input_invalid');
    tool.inputSchema.required = ['second'];
    const changed = await reuseAdmittedToolSchemas(tool, binding, owner);
    expect(changed).not.toBe(first);
    await expect(prepareToolValidation(changed, { second: true }, binding)).resolves.toBeTypeOf('function');
  });

  it('never memoizes an admission failure', async () => {
    const owner = {};
    const tool = { name: 'echo', inputSchema: { type: 'object' } };
    const binding = { routeKey: 'backend/echo', generation: '1' };
    const admission = vi
      .spyOn(schemaBoundary, 'admit')
      .mockRejectedValueOnce(new SchemaBoundaryError('schema_evaluation_timeout', true));
    await expect(reuseAdmittedToolSchemas(tool, binding, owner)).rejects.toThrow('schema_evaluation_timeout');
    await expect(reuseAdmittedToolSchemas(tool, binding, owner)).resolves.toBeDefined();
    expect(admission).toHaveBeenCalledTimes(2);
  });
});
