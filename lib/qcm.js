import { UserError } from './errors.js';

export const QUESTION_COUNT = 20;
const ROUNDS_PER_PROVIDER = 2;

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const clean = (v, max = 600) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

// Valide les questions renvoyées par le modèle et mélange les propositions.
export function normalizeQuestions(data) {
  const list = Array.isArray(data) ? data : data?.questions;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const q of list) {
    const question = clean(q?.question);
    const options = Array.isArray(q?.options)
      ? q.options.map((o) => clean(o, 300).replace(/^[A-Da-d][).:]\s+/, ''))
      : [];
    const answer = Number(q?.answerIndex);
    if (!question || options.length !== 4 || options.some((o) => !o)) continue;
    if (new Set(options.map((o) => o.toLowerCase())).size !== 4) continue;
    if (!Number.isInteger(answer) || answer < 0 || answer > 3) continue;
    const order = shuffle([0, 1, 2, 3]);
    out.push({
      question,
      options: order.map((i) => options[i]),
      answerIndex: order.indexOf(answer),
      explanation: clean(q?.explanation),
      source: clean(q?.source, 200),
    });
  }
  return out;
}

export const SYSTEM = `Tu es un enseignant qui rédige des QCM de révision fidèles aux documents fournis.
N’utilise aucune connaissance extérieure : chaque question et chaque bonne réponse doit pouvoir être vérifiée dans les documents.`;

export function buildPrompt(label, count, avoid) {
  const seed = Math.random().toString(36).slice(2, 10);
  return `Rédige un QCM de révision de ${count} questions à choix multiples sur « ${label} », uniquement à partir des documents ci-dessus.

Choisis les passages au hasard et répartis les questions sur l’ensemble des documents, sans te limiter au début de chacun. Graine aléatoire pour varier les questions : ${seed}.

Règles :
- 4 propositions par question, une seule correcte ; les 3 autres sont plausibles mais fausses d’après les documents.
- Varie les formes (définition, cas pratique, mécanisme, valeur à retenir, piège fréquent) et la difficulté.
- Chaque question doit se comprendre seule, sans parler « du document » ni « de l’extrait ».
- L’explication tient en une ou deux phrases et justifie la bonne réponse.
- Rédige dans la langue des documents.${
    avoid.length
      ? `\n- Ne reprends pas ces questions déjà posées :\n${avoid.map((q) => `  * ${q}`).join('\n')}`
      : ''
  }

Format de la réponse : exactement ${count} lignes, une par question, sans aucun autre texte, sans balises de code et sans ligne vide. Chaque ligne est un objet JSON valide écrit sur une seule ligne :
{"question":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"...","source":"nom exact du fichier d’origine"}
« answerIndex » est l’indice (0 à 3) de la bonne proposition.`;
}

function extractJson(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(t);
  } catch {
    const start = t.search(/[[{]/);
    const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
    if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
    throw new Error('JSON introuvable');
  }
}

// Lit le texte en flux : chaque ligne complète est une question, transmise dès qu'elle est prête.
export function createLineParser(onQuestion) {
  let buffer = '';
  let full = '';
  let found = 0;
  const handle = (raw) => {
    const line = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim().replace(/,$/, '');
    if (!line.startsWith('{')) return;
    try {
      for (const q of normalizeQuestions([JSON.parse(line)])) {
        found++;
        onQuestion(q);
      }
    } catch {
      /* ligne invalide : ignorée */
    }
  };
  return {
    push(text) {
      full += text;
      buffer += text;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
      }
    },
    end() {
      if (buffer.trim()) handle(buffer);
      buffer = '';
      if (found === 0) {
        // Le modèle a répondu dans un autre format (tableau, JSON indenté…) : on essaie de tout relire.
        try {
          for (const q of normalizeQuestions(extractJson(full))) onQuestion(q);
        } catch {
          /* rien d'exploitable */
        }
      }
    },
  };
}

/**
 * providers : [{ label, configured, stream({docs, system, prompt, onText, signal}), diagnose(e) }]
 * Les fournisseurs sont essayés dans l'ordre : si l'un échoue (crédit épuisé, clé refusée, panne…),
 * le suivant prend le relais et complète les questions manquantes.
 */
export function createQcmService({ providers, selector }) {
  const configured = () => providers.filter((p) => p.configured);

  async function generate(emar, { avoid = [], onEvent = () => {}, signal } = {}) {
    const usable = configured();
    if (!usable.length) {
      throw new UserError(
        'Aucune clé API n’est configurée. Ajoute ANTHROPIC_API_KEY et/ou OPENAI_API_KEY dans le fichier .env puis redémarre le serveur.',
      );
    }
    onEvent({ stage: 'preparing' });
    const docs = await selector.select(emar.files, (p) => onEvent({ stage: 'preparing', ...p }));

    const questions = [];
    const seen = new Set();
    const contributors = [];
    const failures = [];
    let current = null;
    const accept = (q) => {
      const key = q.question.toLowerCase();
      if (questions.length >= QUESTION_COUNT || seen.has(key)) return;
      seen.add(key);
      questions.push(q);
      if (!contributors.includes(current.label)) contributors.push(current.label);
      onEvent({ stage: 'question', index: questions.length - 1, question: q });
    };

    for (let i = 0; i < usable.length && questions.length < QUESTION_COUNT; i++) {
      current = usable[i];
      onEvent({
        stage: 'generating',
        provider: current.label,
        used: docs.used,
        total: docs.total,
        partial: docs.partial,
      });
      try {
        for (let round = 0; round < ROUNDS_PER_PROVIDER && questions.length < QUESTION_COUNT; round++) {
          const parser = createLineParser(accept);
          await current.stream({
            docs,
            system: SYSTEM,
            prompt: buildPrompt(emar.name, QUESTION_COUNT - questions.length, [
              ...avoid,
              ...questions.map((q) => q.question),
            ]),
            onText: parser.push,
            signal,
          });
          parser.end();
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        const d = current.diagnose(e);
        failures.push(`${current.label} : ${d.message}`);
        const next = usable[i + 1];
        if (next) onEvent({ stage: 'fallback', from: current.label, to: next.label, reason: d.short });
      }
    }

    if (!questions.length) {
      throw new UserError(failures.join('\n') || 'L’IA n’a produit aucune question valide. Relance le QCM.');
    }
    onEvent({
      stage: 'done',
      count: questions.length,
      providers: contributors,
      failures: contributors.length && failures.length ? failures : [],
    });
  }

  return { generate, isConfigured: () => configured().length > 0 };
}
