import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (process.platform === 'win32') {
  const require = createRequire(import.meta.url);
  const cjsFs = require('node:fs');
  const origSymlinkSync = cjsFs.symlinkSync;

  const patchedSymlinkSync = function symlinkSyncWithJunction(target, linkPath, type) {
    try {
      return origSymlinkSync.call(this, target, linkPath, type);
    } catch (err) {
      if (err && err.code === 'EPERM' && !type) {
        const resolved = path.isAbsolute(String(target))
          ? String(target)
          : path.resolve(path.dirname(String(linkPath)), String(target));
        try {
          if (cjsFs.existsSync(resolved) && cjsFs.statSync(resolved).isDirectory()) {
            return origSymlinkSync.call(this, resolved, linkPath, 'junction');
          }
        } catch {
          // Fall through to rethrow original EPERM if junction fallback is not applicable
        }
      }
      throw err;
    }
  };

  cjsFs.symlinkSync = patchedSymlinkSync;
  fs.symlinkSync = patchedSymlinkSync;
  syncBuiltinESMExports();
}
