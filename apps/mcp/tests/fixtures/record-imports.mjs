// Preload for stdio-process.test.ts (#589): append every module URL the
// process resolves to $LOCTX_TEST_IMPORT_LOG, one per line, as it happens,
// so the log survives however the child exits.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const log = process.env.LOCTX_TEST_IMPORT_LOG;
if (log) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      appendFileSync(log, `${resolved.url}\n`);
      return resolved;
    },
  });
}
