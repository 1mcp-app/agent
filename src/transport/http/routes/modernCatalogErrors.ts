import { ProtocolError } from '@modelcontextprotocol/server';

/** SDK-facing projection of a first-party, retryable catalog-availability failure. */
export function modernCatalogUnavailableError(): ProtocolError {
  return new ProtocolError(-32000, 'schema_evaluation_unavailable', {
    'app.1mcp/failure': { kind: 'protocol', code: 'schema_evaluation_unavailable' },
  });
}
