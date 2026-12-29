import { type SchemaBinding, SchemaBoundaryError } from './schemaBoundary.js';
import { captureJson } from './schemaPolicy.js';
import { admitToolSchemas, type ToolSchemaContracts } from './toolSchemaBoundary.js';

// Admission is independent of a caller's authorization and input value. Keep only
// successful immutable contracts; validation and route fencing still run per call.
const admittedTools = new Map<string, { contracts: ToolSchemaContracts; bytes: number }>();
let admittedBytes = 0;
const admissionOwners = new WeakMap<object, number>();
let nextAdmissionOwner = 1;
const MAX_ADMITTED_TOOLS = 2048;
const MAX_ADMITTED_BYTES = 32 * 1024 * 1024;

export async function reuseAdmittedToolSchemas(
  tool: Record<string, unknown>,
  binding: SchemaBinding & { sourceRevision?: string },
  owner?: object,
): Promise<ToolSchemaContracts> {
  if (binding.signal?.aborted) throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) throw new SchemaBoundaryError('schema_invalid');
  // Capture applies the same structural budgets before any cache-key work.
  const input = captureJson(tool.inputSchema, true);
  const output = tool.outputSchema === undefined ? undefined : captureJson(tool.outputSchema, true);
  const cacheOwner = owner ?? (tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : tool);
  let ownerId = admissionOwners.get(cacheOwner);
  if (!ownerId) {
    ownerId = nextAdmissionOwner++;
    admissionOwners.set(cacheOwner, ownerId);
  }
  const key = JSON.stringify([
    ownerId,
    binding.routeKey,
    binding.generation,
    binding.sourceRevision,
    input.json,
    output?.json,
  ]);
  const cached = admittedTools.get(key);
  if (cached) {
    admittedTools.delete(key);
    admittedTools.set(key, cached);
    return cached.contracts;
  }
  const contracts = await admitToolSchemas(tool, binding);
  if (binding.signal?.aborted) throw new SchemaBoundaryError('schema_evaluation_unavailable', true);
  const bytes = Buffer.byteLength(key);
  if (bytes <= MAX_ADMITTED_BYTES) {
    while (admittedTools.size >= MAX_ADMITTED_TOOLS || admittedBytes + bytes > MAX_ADMITTED_BYTES) {
      const oldest = admittedTools.entries().next().value!;
      admittedBytes -= oldest[1].bytes;
      admittedTools.delete(oldest[0]);
    }
    // Another admission may have completed while this one awaited the validator.
    const previous = admittedTools.get(key);
    if (previous) admittedBytes -= previous.bytes;
    admittedTools.set(key, { contracts, bytes });
    admittedBytes += bytes;
  }
  return contracts;
}
