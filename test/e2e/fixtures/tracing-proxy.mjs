import { bootstrapTracing } from '../../../build/observability/tracing/bootstrap.js';

bootstrapTracing();
const { StdioProxyTransport } = await import('../../../build/sdk/legacy/transport/stdioProxyTransport.js');
const proxy = new StdioProxyTransport({ serverUrl: process.argv[2] });
// Exercise stdin EOF without a SIGTERM fallback that could mask a missed cleanup.
await proxy.start();
