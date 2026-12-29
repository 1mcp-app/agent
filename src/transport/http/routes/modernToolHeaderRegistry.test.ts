import { fromJsonSchema } from '@modelcontextprotocol/server';
import { createMockOutboundConnection } from '@test/unit-utils/MockFactories.js';

import * as runtimeCatalog from '@src/core/capabilities/runtimeCapabilityCatalog.js';

import { resolveModernToolHeaderRegistry, toolHeaderProjectionValidator } from './modernToolHeaderRegistry.js';

vi.mock('@src/config/configuredServerTargets.js', () => ({ getConfiguredServerTargets: () => ({}) }));
vi.mock('@src/core/capabilities/internalCapabilitiesProvider.js', () => ({
  InternalCapabilitiesProvider: { getInstance: () => ({ initialize: async () => {}, getAvailableTools: () => [] }) },
}));
vi.mock('@src/core/server/serverManager.js', () => ({
  ServerManager: {
    get current() {
      return { getTemplateServerManager: () => undefined };
    },
  },
}));

afterEach(() => vi.restoreAllMocks());

describe('modern tool header schema projection', () => {
  it('never compiles a provider schema and fails closed if asked to evaluate it', () => {
    // An invalid regular expression would make the SDK's default AJV compiler throw.
    const schema = { type: 'object', properties: { value: { type: 'string', pattern: '(' } } };
    const projected = fromJsonSchema(schema, toolHeaderProjectionValidator);
    expect(projected['~standard'].jsonSchema.input({ target: 'draft-2020-12' })).toBe(schema);
    expect(() => projected['~standard'].validate({ value: 'anything' })).toThrow(
      'Tool schema evaluation requires the gateway schema boundary',
    );
    expect(() => toolHeaderProjectionValidator.getValidator(schema)({ value: 'anything' })).toThrow(
      'Tool schema evaluation requires the gateway schema boundary',
    );
  });

  it.each(['missing', 'changed'] as const)(
    'blocks %s definitions with the correct public error classification',
    async (failure) => {
      const connection = createMockOutboundConnection({ name: 'server', capabilities: { tools: {} } });
      const manager = { getClients: () => new Map([['server', connection]]) };
      const acquire = vi.spyOn(runtimeCatalog, 'acquireRuntimeCapabilityCatalog');
      if (failure === 'changed') acquire.mockRejectedValueOnce(new runtimeCatalog.RuntimeCatalogBackendChangedError());
      else
        acquire.mockResolvedValueOnce({
          resolve: () => undefined,
          getToolDefinition: () => undefined,
        } as unknown as runtimeCatalog.RuntimeCapabilitySnapshot);
      const registry = await resolveModernToolHeaderRegistry(
        manager,
        {},
        'tools/call',
        { name: 'server_1mcp_echo' },
        new AbortController().signal,
      );
      const operation = vi.fn(async () => 'dispatched');
      expect(registry?.headerTool).toBeUndefined();
      const error =
        failure === 'changed'
          ? {
              code: -32000,
              message: 'schema_evaluation_unavailable',
              data: { 'app.1mcp/failure': { kind: 'protocol', code: 'schema_evaluation_unavailable' } },
            }
          : { code: -32602, message: 'Tool definition is unavailable' };
      await expect(registry!.run(operation)).rejects.toMatchObject(error);
      expect(operation).not.toHaveBeenCalled();
    },
  );
});
