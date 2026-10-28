import fs from 'node:fs';
import path from 'node:path';
import { fail } from './errors.js';

export function acquireWriteLock(dir, key, { now = () => new Date() } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
    fail('APPROVAL_DIR_INVALID', 'write lock directory must be absolute');
  }
  const locks = path.join(dir, 'locks');
  fs.mkdirSync(locks, { recursive: true });
  const safeKey = String(key).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'lock';
  const target = path.join(locks, `${safeKey}.lock`);
  let handle;
  try {
    handle = fs.openSync(target, 'wx');
    fs.writeFileSync(handle, `${JSON.stringify({ pid: process.pid, acquiredAt: now().toISOString() })}\n`);
  } catch (error) {
    if (handle !== undefined) fs.closeSync(handle);
    if (error?.code === 'EEXIST') fail('WRITE_BUSY', 'another write operation holds the project lock');
    fail('WRITE_LOCK_FAILED', 'could not acquire the write lock');
  }
  if (handle !== undefined) fs.closeSync(handle);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      fs.unlinkSync(target);
    } catch (error) {
      if (error?.code !== 'ENOENT') fail('WRITE_UNLOCK_FAILED', 'could not release the write lock');
    }
  };
}
