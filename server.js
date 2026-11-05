import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLibrary } from './lib/library.js';
import { createDocumentSelector } from './lib/documents.js';
import { createQcmService } from './lib/qcm.js';
import { createClaudeProvider, createOpenAIProvider } from './lib/providers.js';
import { UserError } from './lib/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

const library = createLibrary(path.resolve(__dirname, process.env.CNR_DIR || 'CNR'));

// Fournisseurs d'IA, dans l'ordre d'essai (AI_ORDER=claude,openai par défaut).
const available = {
  claude: createClaudeProvider({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.CLAUDE_MODEL?.trim() }),
  openai: createOpenAIProvider({ apiKey: process.env.OPENAI_API_KEY, models: list(process.env.OPENAI_MODEL) }),
};
const order = list(process.env.AI_ORDER || 'claude,openai').filter((id) => available[id]);
const providers = [...new Set(order.length ? order : Object.keys(available))].map((id) => available[id]);

const qcm = createQcmService({
  providers,
  selector: createDocumentSelector({
    maxPages: Number.parseInt(process.env.MAX_PAGES || process.env.CLAUDE_MAX_PAGES, 10) || undefined,
    cacheFile: path.join(__dirname, '.cache', 'pages.json'),
  }),
});

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const toId = (v) => (/^\d{1,6}$/.test(String(v)) ? Number(v) : null);
// Identifiant d'un EMAR : « 130 » ou « 132-133 » (dossier « EMAR 132/133 »).
const toEmarId = (v) => (/^\d{1,6}(-\d{1,6})*$/.test(String(v)) ? String(v) : null);

// ---------- limitation simple du nombre de QCM par adresse IP ----------
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (recent.length >= 10) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

// ---------- navigation ----------
app.get(
  '/api/tree',
  wrap(async (_req, res) => {
    res.json({ periods: await library.scanTree() });
  }),
);

app.get(
  '/api/emar/:p/:e',
  wrap(async (req, res) => {
    const p = toId(req.params.p);
    const e = toEmarId(req.params.e);
    const emar = p !== null && e !== null ? await library.getEmar(p, e) : null;
    if (!emar) return res.status(404).json({ error: 'EMAR introuvable.' });
    res.json({
      period: { id: emar.periodId, name: emar.periodName },
      emar: { id: emar.id, name: emar.name },
      files: emar.files.map((f) => ({
        name: f.name,
        ext: f.ext,
        size: f.size,
        url: `/files/${emar.periodId}/${emar.id}/${f.name.split('/').map(encodeURIComponent).join('/')}`,
      })),
    });
  }),
);

// ---------- fichiers (lecture seule, limités au dossier de l'EMAR) ----------
app.get(
  '/files/:p/:e/*',
  wrap(async (req, res) => {
    const p = toId(req.params.p);
    const e = toEmarId(req.params.e);
    const emar = p !== null && e !== null ? await library.getEmar(p, e) : null;
    const file = emar ? await library.resolveFile(emar, req.params[0]) : null;
    if (!file) return res.status(404).send('Fichier introuvable.');
    const headers = { 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' };
    // Un PDF a besoin de son lecteur intégré ; les autres types sont isolés (pas de scripts).
    if (path.extname(file).toLowerCase() !== '.pdf') headers['Content-Security-Policy'] = 'sandbox';
    res.sendFile(file, { headers, dotfiles: 'deny' });
  }),
);

// ---------- QCM (réponse en flux : une ligne JSON par événement) ----------
app.post(
  '/api/qcm',
  wrap(async (req, res) => {
    if (!qcm.isConfigured()) {
      return res.status(400).json({
        error:
          'Aucune clé API n’est configurée. Ajoute ANTHROPIC_API_KEY et/ou OPENAI_API_KEY dans le fichier .env puis redémarre le serveur.',
      });
    }
    const p = toId(req.body?.period);
    const e = toEmarId(req.body?.emar);
    if (p === null || e === null) return res.status(400).json({ error: 'Requête invalide.' });
    if (rateLimited(req.ip)) {
      return res.status(429).json({ error: 'Trop de QCM demandés. Patiente quelques minutes.' });
    }
    const emar = await library.getEmar(p, e);
    if (!emar) return res.status(404).json({ error: 'EMAR introuvable.' });
    const avoid = Array.isArray(req.body?.avoid)
      ? req.body.avoid.filter((s) => typeof s === 'string').slice(-60).map((s) => s.slice(0, 300))
      : [];

    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const send = (obj) => {
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(obj)}\n`);
    };

    // Si l'utilisateur ferme le QCM, on arrête l'IA tout de suite pour ne pas payer pour rien.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const keepAlive = setInterval(() => send({ stage: 'ping' }), 15000);
    try {
      await qcm.generate(emar, { avoid, onEvent: send, signal: controller.signal });
    } catch (err) {
      if (!controller.signal.aborted) {
        console.error(err);
        send({
          stage: 'error',
          message:
            err instanceof UserError ? err.message : 'Erreur inattendue pendant la génération du QCM.',
        });
      }
    } finally {
      clearInterval(keepAlive);
      res.end();
    }
  }),
);

app.use(express.static(path.join(__dirname, 'public')));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error(err);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: 'Erreur interne du serveur.' });
});

app.listen(PORT, HOST, () => {
  console.log(`Site disponible sur http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  const on = providers.filter((p) => p.configured).map((p) => p.label);
  console.log(
    on.length
      ? `IA configurée (dans l’ordre d’essai) : ${on.join(', ')}`
      : 'Aucune clé API : ajoute ANTHROPIC_API_KEY et/ou OPENAI_API_KEY dans .env pour activer les QCM.',
  );
});
