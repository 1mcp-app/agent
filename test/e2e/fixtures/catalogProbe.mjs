// Only loaded by the opt-in routing benchmark. Observe the built gateway without changing its files.
import { appendFileSync } from 'node:fs';

import { registerHooks } from 'node:module';

let admissions = 0;
let sample;
globalThis.catalogProbe = {
  admit() {
    admissions++;
  },
  begin() {
    sample = { admissions, start: performance.now() };
  },
  route() {
    sample.wrapper = performance.now() - sample.start;
  },
  nested() {
    sample.innerStart = performance.now();
  },
  routed() {
    sample.inner = performance.now() - sample.innerStart;
  },
  end() {
    appendFileSync(
      process.env.CATALOG_SAMPLE_FILE,
      JSON.stringify({
        wrapper: sample.wrapper,
        inner: sample.inner,
        admissions: admissions - sample.admissions,
      }) + '\n',
    );
  },
};

const probes = {
  '/validation/toolSchemaBoundary.js': [['async function admitToolSchemas(tool, binding) {', 'admit']],
  '/protocol/toolRequestHandlers.js': [
    ["writeLocalDiagnostic('info', 'tool.requested'", 'begin'],
    ["writeLocalDiagnostic('info', 'tool.routed'", 'route'],
    ["writeLocalDiagnostic('info', 'tool.completed'", 'end'],
  ],
  '/capabilities/capabilityCatalog.js': [
    ["writeLocalDiagnostic('info', 'tool.requested'", 'nested'],
    ["writeLocalDiagnostic('info', 'tool.routed'", 'routed'],
  ],
};
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    for (const [suffix, hooks] of Object.entries(probes)) {
      if (!url.endsWith(suffix)) continue;
      let source = loaded.source.toString();
      for (const [needle, action] of hooks) {
        if (source.split(needle).length !== 2) throw new Error('Update catalog benchmark probe: ' + needle);
        const call = 'globalThis.catalogProbe.' + action + '();';
        source = source.replace(needle, action === 'admit' ? needle + call : call + needle);
      }
      return { ...loaded, source };
    }
    return loaded;
  },
});
