"use strict";

// Size-based log rotation.
//
// Nothing rotated. `meeting-audio-capture.log` had reached 93.7 MB, the
// provider's own event log 10 MB and counting since 17 June, and the whole
// `~/.openclaw/logs` directory 115 MB. Every one of those files is opened with
// "a" and appended to forever.
//
// That is not only disk. A 94 MB log is a log nobody greps, which quietly turns
// the most useful diagnostic in the system into one nobody reads — and the
// diagnosis of every bug in this project so far has come from reading a log.
//
// Deliberately size-based rather than time-based: a quiet week should not
// produce seven near-empty files, and a busy hour should not produce one
// unreadable one. Deliberately synchronous: the callers are already
// appendFileSync, and a rename racing an append is worse than a blocked
// microsecond.

const fs = require("fs");
const path = require("path");

const DEFAULT_MAX_BYTES = Number(process.env.EVEN_LOG_MAX_BYTES || 8 * 1024 * 1024);
const DEFAULT_KEEP = Number(process.env.EVEN_LOG_KEEP || 3);

/**
 * Rotate `file` when it is at or over `maxBytes`.
 *
 * foo.log -> foo.log.1 -> foo.log.2 -> ... -> dropped past `keep`.
 * Returns true when a rotation happened.
 *
 * Never throws: a logger that crashes the process it is instrumenting is worse
 * than a log that grows.
 */
function rotateIfNeeded(file, options = {}) {
  const maxBytes = Number(options.maxBytes ?? DEFAULT_MAX_BYTES);
  const keep = Math.max(1, Number(options.keep ?? DEFAULT_KEEP));
  try {
    if (maxBytes <= 0) return false;
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat || stat.size < maxBytes) return false;

    // Oldest first, so nothing is overwritten while it is still needed.
    for (let index = keep - 1; index >= 1; index -= 1) {
      const from = `${file}.${index}`;
      const to = `${file}.${index + 1}`;
      if (fs.existsSync(from)) {
        if (index + 1 > keep) fs.rmSync(from, { force: true });
        else fs.renameSync(from, to);
      }
    }
    const oldest = `${file}.${keep + 1}`;
    if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true });
    fs.renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Append one line, rotating first when the file has grown past the limit.
 */
function appendLine(file, line, options = {}) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateIfNeeded(file, options);
    fs.appendFileSync(file, line.endsWith("\n") ? line : `${line}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * A file descriptor for a child process's stdout, rotated before it is opened.
 *
 * A long-lived child holds its descriptor for the whole run, so rotating
 * underneath it would leave it writing to an unlinked inode. Rotating at open
 * time is the only point where that is safe, which is exactly when a capture
 * subprocess is (re)spawned.
 */
function openAppendFd(file, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  rotateIfNeeded(file, options);
  return fs.openSync(file, "a");
}

/**
 * What the logs currently cost, for the status screen.
 */
function logDirectorySize(dir) {
  try {
    const files = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const stat = fs.statSync(path.join(dir, entry.name), { throwIfNoEntry: false });
        return { name: entry.name, bytes: stat ? stat.size : 0 };
      });
    const bytes = files.reduce((total, item) => total + item.bytes, 0);
    return {
      bytes,
      megabytes: Math.round((bytes / (1024 * 1024)) * 10) / 10,
      files: files.length,
      largest: files.sort((a, b) => b.bytes - a.bytes).slice(0, 3),
    };
  } catch {
    return { bytes: 0, megabytes: 0, files: 0, largest: [] };
  }
}

module.exports = { rotateIfNeeded, appendLine, openAppendFd, logDirectorySize, DEFAULT_MAX_BYTES, DEFAULT_KEEP };
