const os = require('os');
const path = require('path');

/**
 * Convert a Windows path >= 248 chars to an extended-length path (\\?\ or \\?\UNC\)
 * so Node.js fs operations work seamlessly on deep temporary / ZIP-extracted paths.
 */
function toFsPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return targetPath;
  if (process.platform !== 'win32') return targetPath;
  if (targetPath.startsWith('\\\\?\\')) return targetPath;
  const resolved = path.resolve(targetPath);
  if (resolved.length < 248) return resolved;
  if (resolved.startsWith('\\\\')) {
    return '\\\\?\\UNC\\' + resolved.slice(2);
  }
  return '\\\\?\\' + resolved;
}

/**
 * Normalize a path for safe comparisons (strips \\?\ prefix, converts backslashes, lowercases).
 */
function normalizeForCheck(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  let stripped = targetPath;
  if (stripped.startsWith('\\\\?\\UNC\\')) {
    stripped = '\\\\' + stripped.slice(8);
  } else if (stripped.startsWith('\\\\?\\')) {
    stripped = stripped.slice(4);
  }
  return path.resolve(stripped).replace(/\\/g, '/').toLowerCase();
}

/**
 * Validate that a user-supplied filesystem path is not targeting sensitive OS or credential dirs.
 * Explicitly allows the app's own root/resources directories and OS temporary directories
 * (including C:\Windows\Temp and %TEMP% where ZIP archives extract files).
 */
function isSafeFilesystemPath(targetPath, allowedRoots = []) {
  if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) return false;
  const normalized = normalizeForCheck(targetPath);
  if (!normalized) return false;

  // Explicitly allow OS temp dirs (ZIP-extracted files often live in %TEMP% or C:\Windows\Temp)
  const tempDirs = [
    os.tmpdir(),
    process.env.TEMP,
    process.env.TMP,
    'C:/Windows/Temp'
  ].filter(Boolean).map(normalizeForCheck);

  if (tempDirs.some(t => t && (normalized === t || normalized.startsWith(t + '/')))) {
    return true;
  }

  // Explicitly allow app/resources directories (even if installed under Program Files)
  const extraAllowed = (allowedRoots || []).filter(Boolean).map(normalizeForCheck);
  if (extraAllowed.some(r => r && (normalized === r || normalized.startsWith(r + '/')))) {
    return true;
  }

  const forbidden = [
    '/windows/',
    '/program files/',
    '/program files (x86)/',
    '/.ssh/',
    '/.gnupg/',
    '/.aws/'
  ];
  return !forbidden.some(prefix => normalized.includes(prefix));
}

function isReadOnlyError(err) {
  if (!err) return false;
  const code = err.code || '';
  const msg = String(err.message || err);
  return code === 'EPERM' || code === 'EACCES' || code === 'EROFS' ||
    /EPERM|EACCES|EROFS|read-only|permission denied/i.test(msg);
}

module.exports = {
  toFsPath,
  normalizeForCheck,
  isSafeFilesystemPath,
  isReadOnlyError
};
