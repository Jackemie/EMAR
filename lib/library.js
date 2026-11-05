import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// « periode 1 », « Période 2 »…
const PERIOD_RE = /^p[ée]riode\s*(\d+)$/i;
// « EMAR 130 », mais aussi « EMAR 132/133 », « EMAR 132:133 » (Finder affiche « / » pour « : »),
// « EMAR 132-133 », « EMAR 132 et 133 »…
const SEP = '\\s*(?:[/:,;&+\\-–—]|et)\\s*';
const EMAR_RE = new RegExp(`^emar\\s*(\\d+(?:${SEP}\\d+)*)$`, 'i');
const IGNORED = new Set(['thumbs.db', 'desktop.ini']);
const MAX_DEPTH = 4;

const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

async function subdirs(dir, re) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const m = re.exec(e.name.normalize('NFC').trim());
    if (!m) continue;
    const nums = m[1].match(/\d+/g).map(Number);
    const id = nums.join('-');
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, nums, label: nums.join('/'), dir: path.join(dir, e.name) });
  }
  return out.sort((a, b) => {
    for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) {
      const d = (a.nums[i] ?? -1) - (b.nums[i] ?? -1);
      if (d) return d;
    }
    return 0;
  });
}

async function listFiles(dir, base = dir, depth = 0) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => collator.compare(a.name, b.name));
  const files = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || IGNORED.has(e.name.toLowerCase())) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < MAX_DEPTH) files.push(...(await listFiles(abs, base, depth + 1)));
    } else if (e.isFile()) {
      const st = await fs.stat(abs);
      files.push({
        name: path.relative(base, abs).split(path.sep).join('/'),
        ext: path.extname(e.name).toLowerCase(),
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        abs,
      });
    }
  }
  return files;
}

export function fingerprint(files) {
  const h = crypto.createHash('sha1');
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    h.update(`${f.name}|${f.size}|${f.mtimeMs}\n`);
  }
  return h.digest('hex');
}

export function createLibrary(root) {
  async function scanTree() {
    const periods = await subdirs(root, PERIOD_RE);
    return Promise.all(
      periods.map(async (p) => {
        const emars = await subdirs(p.dir, EMAR_RE);
        return {
          id: Number(p.id),
          name: `Période ${p.label}`,
          emars: await Promise.all(
            emars.map(async (e) => ({
              id: e.id,
              name: `EMAR ${e.label}`,
              fileCount: (await listFiles(e.dir)).length,
            })),
          ),
        };
      }),
    );
  }

  async function getEmar(periodId, emarId) {
    const p = (await subdirs(root, PERIOD_RE)).find((x) => x.id === String(periodId));
    if (!p) return null;
    const e = (await subdirs(p.dir, EMAR_RE)).find((x) => x.id === String(emarId));
    if (!e) return null;
    return {
      periodId: Number(p.id),
      periodName: `Période ${p.label}`,
      id: e.id,
      name: `EMAR ${e.label}`,
      dir: e.dir,
      files: await listFiles(e.dir),
    };
  }

  // Retourne le chemin réel du fichier, uniquement s'il est bien à l'intérieur du dossier de l'EMAR.
  async function resolveFile(emar, rel) {
    if (!rel || rel.split('/').some((s) => s.startsWith('.'))) return null;
    const abs = path.resolve(emar.dir, rel);
    const [realDir, realFile] = await Promise.all([
      fs.realpath(emar.dir),
      fs.realpath(abs).catch(() => null),
    ]);
    if (!realFile || !realFile.startsWith(realDir + path.sep)) return null;
    const st = await fs.stat(realFile).catch(() => null);
    return st?.isFile() ? realFile : null;
  }

  return { scanTree, getEmar, resolveFile };
}
