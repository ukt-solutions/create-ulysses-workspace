// Path arithmetic for the plugin's hooks module (register.tsx). The module's
// sandbox has no node:path, so paths are plain strings compared in one
// spelling on every platform: forward slashes, `.` and `..` folded, no
// trailing slash, and a Windows drive letter upper-cased. No imports, so the
// module and Node's own tests load the same file.

const DRIVE = /^[A-Za-z]:/;

/** True for a POSIX absolute path or a Windows drive-letter path. */
export function isAbsolutePath(p) {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p);
}

/** Forward slashes, `.` and `..` folded, no trailing slash, the drive letter upper-cased. */
export function fold(p) {
  const out = [];
  for (const part of p.replace(/\\/g, '/').split('/')) {
    if (part === '.' || (part === '' && out.length > 0)) continue;
    if (part === '..') {
      if (out.length > 1) out.pop();
      continue;
    }
    out.push(part);
  }
  if (out.length > 0 && DRIVE.test(out[0]) && out[0].length === 2) out[0] = out[0].toUpperCase();
  return out.join('/') || '/';
}

/** `p` resolved against `base`, folded; an absolute `p` stands alone. */
export function joinPath(base, p) {
  return fold(isAbsolutePath(p) ? p : `${base}/${p}`);
}

/**
 * The path of `file` under `root`, '' for the root itself, null outside it.
 * A drive-letter root is compared without regard to case, as Windows does;
 * a POSIX root exactly.
 */
export function inside(root, file) {
  const r = fold(root);
  const f = fold(file);
  const caseless = DRIVE.test(r);
  const a = caseless ? r.toLowerCase() : r;
  const b = caseless ? f.toLowerCase() : f;
  if (b === a) return '';
  const prefix = a === '/' ? '/' : `${a}/`;
  return b.startsWith(prefix) ? f.slice(prefix.length) : null;
}
