import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

const RETRYABLE_RENAME = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Writes `content` to a unique temporary sibling file, fsyncs it, and renames
 * it over `filePath`. Retries rename briefly (~100 ms total) when the target
 * is transiently held open (for example by another reader on Windows), and
 * always cleans up the temporary file if write, fsync, or rename fails.
 */
export function writeFileAtomic(
  filePath,
  content,
  {
    mode = 0o600,
    writeFileSync = fs.writeFileSync,
    renameSync = fs.renameSync,
    retryDelaysMs = [10, 20, 30, 40],
  } = {},
) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    let fd = null;
    try {
      fd = fs.openSync(tmp, "wx", mode);
      writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (err && RETRYABLE_RENAME.has(err.code) && attempt < retryDelaysMs.length) {
          sleepMs(retryDelaysMs[attempt]);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}
