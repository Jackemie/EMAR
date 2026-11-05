import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, ParseSpeeds } from 'pdf-lib';
import { UserError } from './errors.js';

const MAX_BYTES = 20 * 1024 * 1024; // les API acceptent environ 32 Mo par requête, le base64 ajoute 33 %
const MIN_WINDOW = 8; // taille minimale d'un extrait de PDF quand le dossier dépasse le budget
const CHARS_PER_PAGE = 3000; // pour compter les fichiers texte dans le même budget que les PDF
const MAX_TEXT_CHARS = 200_000;
const READ_CONCURRENCY = 3;
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.html']);

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function mapPool(list, size, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await fn(list[i], i);
      }
    }),
  );
  return out;
}

/**
 * Prépare les documents d'un EMAR pour l'IA.
 * - Si tout tient dans le budget de pages, tout est envoyé dans un ordre fixe
 *   (la mise en cache du fournisseur réduit alors le coût des QCM suivants).
 * - Sinon, des fichiers ou des extraits de PDF sont tirés au hasard à chaque QCM.
 * Le nombre de pages de chaque PDF est mémorisé sur disque : la lecture n'est lente qu'une fois.
 */
export function createDocumentSelector({ maxPages = 60, cacheFile }) {
  const budget = Number.isInteger(maxPages) && maxPages >= MIN_WINDOW ? maxPages : 60;
  let pageCache = null;
  let dirty = false;

  async function loadCache() {
    if (pageCache) return;
    try {
      pageCache = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    } catch {
      pageCache = {};
    }
  }
  async function saveCache() {
    if (!dirty) return;
    dirty = false;
    try {
      await fs.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.writeFile(`${cacheFile}.tmp`, JSON.stringify(pageCache));
      await fs.rename(`${cacheFile}.tmp`, cacheFile);
    } catch {
      /* le cache est facultatif */
    }
  }

  async function pdfPages(f) {
    const key = `${f.abs}|${f.size}|${f.mtimeMs}`;
    if (!pageCache[key]) {
      const doc = await PDFDocument.load(await fs.readFile(f.abs), {
        ignoreEncryption: true,
        updateMetadata: false,
        parseSpeed: ParseSpeeds.Fastest,
      });
      pageCache[key] = doc.getPageCount();
      dirty = true;
    }
    return pageCache[key];
  }

  async function toItem({ info, window }) {
    const { f } = info;
    if (!info.pdf) {
      const text = (await fs.readFile(f.abs, 'utf8')).slice(0, MAX_TEXT_CHARS);
      return { name: f.name, pdf: false, text };
    }
    let bytes = await fs.readFile(f.abs);
    if (window) {
      const src = await PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
        parseSpeed: ParseSpeeds.Fastest,
      });
      const out = await PDFDocument.create();
      const indexes = Array.from({ length: window.count }, (_, i) => window.start + i);
      for (const page of await out.copyPages(src, indexes)) out.addPage(page);
      bytes = await out.save();
    }
    return { name: f.name, pdf: true, base64: Buffer.from(bytes).toString('base64') };
  }

  async function select(files, onProgress = () => {}) {
    await loadCache();
    const candidates = files.filter((f) => f.ext === '.pdf' || TEXT_EXT.has(f.ext));
    let done = 0;
    const described = (
      await mapPool(candidates, READ_CONCURRENCY, async (f) => {
        let info = null;
        try {
          info =
            f.ext === '.pdf'
              ? { f, pdf: true, pages: await pdfPages(f) }
              : { f, pdf: false, pages: Math.max(1, Math.ceil(f.size / CHARS_PER_PAGE)) };
        } catch {
          /* PDF illisible : ignoré */
        }
        onProgress({ done: ++done, total: candidates.length });
        return info;
      })
    ).filter(Boolean);
    await saveCache();

    if (!described.length) {
      throw new UserError(
        'Cet EMAR ne contient aucun fichier lisible. L’IA lit les PDF et les fichiers texte (.txt, .md, .csv, .json, .html) : convertis les documents Word ou PowerPoint en PDF.',
      );
    }

    const totalPages = described.reduce((n, d) => n + d.pages, 0);
    const totalBytes = described.reduce((n, d) => n + d.f.size, 0);
    const partial = totalPages > budget || totalBytes > MAX_BYTES;

    let plan;
    if (!partial) {
      plan = [...described].sort((a, b) => a.f.name.localeCompare(b.f.name)).map((info) => ({ info }));
    } else {
      plan = [];
      let pages = budget;
      let bytes = MAX_BYTES;
      for (const info of shuffle(described)) {
        if (pages < 1) break;
        if (info.pages <= pages && info.f.size <= bytes) {
          plan.push({ info });
          pages -= info.pages;
          bytes -= info.f.size;
        } else if (info.pdf && info.pages > pages && pages >= MIN_WINDOW) {
          const start = Math.floor(Math.random() * (info.pages - pages + 1));
          plan.push({ info, window: { start, count: pages } });
          bytes -= Math.ceil((info.f.size * pages) / info.pages);
          pages = 0;
        }
      }
    }

    const items = await mapPool(plan, READ_CONCURRENCY, toItem);
    if (!items.length) throw new UserError('Aucun fichier de cet EMAR n’a pu être préparé pour l’IA.');
    return {
      items,
      used: new Set(items.map((i) => i.name)).size,
      total: described.length,
      partial,
    };
  }

  return { select };
}
