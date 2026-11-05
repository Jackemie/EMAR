import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

export const PLACEHOLDER_KEY = '1234567890987654321';
const isRealKey = (k) => Boolean(k) && k !== PLACEHOLDER_KEY;
const hide = (text, key) => (key ? String(text).split(key).join('***') : String(text));
const isNetworkError = (raw) => /Connection error|fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(raw);

/* ------------------------------------------------------------------ Claude */

export function createClaudeProvider({ apiKey, model }) {
  const modelName = model || 'claude-haiku-5-5';
  const client = new Anthropic({ apiKey: apiKey || PLACEHOLDER_KEY });

  return {
    id: 'claude',
    label: 'Claude',
    configured: isRealKey(apiKey),
    client,
    model: modelName,

    async stream({ docs, system, prompt, onText, signal }) {
      const blocks = docs.items.map((it) => ({
        type: 'document',
        title: it.name,
        source: it.pdf
          ? { type: 'base64', media_type: 'application/pdf', data: it.base64 }
          : { type: 'text', media_type: 'text/plain', data: it.text },
      }));
      // Mise en cache : seulement quand les documents sont identiques d'un QCM à l'autre.
      if (!docs.partial && blocks.length) blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
      const stream = client.messages.stream(
        {
          model: modelName,
          max_tokens: 8000,
          system,
          messages: [{ role: 'user', content: [...blocks, { type: 'text', text: prompt }] }],
        },
        { signal },
      );
      stream.on('text', onText);
      await stream.finalMessage();
    },

    diagnose(e) {
      const raw = hide(e?.message || e, apiKey);
      const status = e?.status;
      if (status === 401)
        return { short: 'clé refusée', message: 'Anthropic refuse la clé API (vérifie ANTHROPIC_API_KEY dans .env).' };
      if (/credit balance/i.test(raw))
        return { short: 'crédit épuisé', message: 'le crédit du compte Anthropic est épuisé (Plans & Billing dans la console Anthropic).' };
      if (status === 403)
        return { short: 'accès refusé', message: 'cette clé API n’a pas le droit d’utiliser ce modèle.' };
      if (status === 413 || /too large|request_too_large|prompt is too long|too many tokens/i.test(raw))
        return { short: 'documents trop volumineux', message: 'les documents sont trop volumineux (réduis MAX_PAGES dans .env).' };
      if (status === 429)
        return { short: 'limite atteinte', message: 'la limite de requêtes est atteinte, réessaie dans une minute.' };
      if (status === 529 || /overloaded/i.test(raw))
        return { short: 'surchargé', message: 'Claude est surchargé en ce moment.' };
      if (status === 404 && /model/i.test(raw))
        return { short: 'modèle introuvable', message: `le modèle « ${modelName} » n’existe pas pour cette clé (voir CLAUDE_MODEL).` };
      if (isNetworkError(raw))
        return { short: 'connexion impossible', message: 'impossible de joindre l’API (connexion internet du serveur ?).' };
      return { short: 'erreur', message: raw.slice(0, 200) };
    },
  };
}

/* ----------------------------------------------------------------- ChatGPT */

const REASONING_MODEL = /^(gpt-5|o\d)/;

export function createOpenAIProvider({ apiKey, models = [] }) {
  const modelList = models.length ? models : ['gpt-4.1-mini', 'gpt-5-mini'];
  const client = new OpenAI({ apiKey: apiKey || PLACEHOLDER_KEY });
  let activeModel = null;

  const isModelUnavailable = (e) =>
    e?.status === 404 || e?.code === 'model_not_found' || /does not exist|model.*not found/i.test(String(e?.message));

  async function open(model, body, signal) {
    const base = { model, ...body };
    if (!REASONING_MODEL.test(model)) return client.responses.create(base, { signal });
    // Les modèles à raisonnement sont lents : on demande le raisonnement minimal, sans insister si refusé.
    try {
      return await client.responses.create({ ...base, reasoning: { effort: 'minimal' } }, { signal });
    } catch (e) {
      if (e?.status === 400 && /reasoning|effort/i.test(String(e?.message))) {
        return client.responses.create(base, { signal });
      }
      throw e;
    }
  }

  return {
    id: 'openai',
    label: 'ChatGPT',
    configured: isRealKey(apiKey),
    client,
    models: modelList,

    async stream({ docs, system, prompt, onText, signal }) {
      const content = docs.items.map((it) =>
        it.pdf
          ? {
              type: 'input_file',
              filename: it.name.split('/').pop(),
              file_data: `data:application/pdf;base64,${it.base64}`,
            }
          : { type: 'input_text', text: `Document « ${it.name} » :\n${it.text}` },
      );
      content.push({ type: 'input_text', text: prompt });
      const body = {
        instructions: system,
        input: [{ role: 'user', content }],
        stream: true,
        max_output_tokens: 8000,
      };

      const candidates = activeModel ? [activeModel, ...modelList.filter((m) => m !== activeModel)] : modelList;
      let lastError;
      for (const model of candidates) {
        let events;
        try {
          events = await open(model, body, signal);
        } catch (e) {
          lastError = e;
          if (isModelUnavailable(e)) continue;
          throw e;
        }
        activeModel = model;
        for await (const ev of events) {
          if (ev.type === 'response.output_text.delta') onText(ev.delta);
          else if (ev.type === 'response.failed') throw new Error(ev.response?.error?.message || 'réponse en échec');
          else if (ev.type === 'error') throw new Error(ev.message || 'erreur');
        }
        return;
      }
      throw lastError;
    },

    diagnose(e) {
      const raw = hide(e?.message || e, apiKey);
      const status = e?.status;
      if (e?.code === 'insufficient_quota' || /exceeded your current quota|billing/i.test(raw))
        return { short: 'crédit épuisé', message: 'le crédit du compte OpenAI est épuisé (Billing sur platform.openai.com).' };
      if (status === 401 || e?.code === 'invalid_api_key')
        return { short: 'clé refusée', message: 'OpenAI refuse la clé API (vérifie OPENAI_API_KEY dans .env).' };
      if (status === 403)
        return { short: 'accès refusé', message: 'cette clé API n’a pas accès à ce modèle ou à cette fonction.' };
      if (status === 413 || e?.code === 'context_length_exceeded' || /too large|context length/i.test(raw))
        return { short: 'documents trop volumineux', message: 'les documents sont trop volumineux (réduis MAX_PAGES dans .env).' };
      if (status === 429)
        return { short: 'limite atteinte', message: 'la limite de requêtes est atteinte, réessaie dans une minute.' };
      if (status >= 500)
        return { short: 'indisponible', message: 'le service OpenAI est indisponible pour le moment.' };
      if (isModelUnavailable(e))
        return { short: 'modèle introuvable', message: `aucun des modèles ${modelList.join(', ')} n’est disponible (voir OPENAI_MODEL).` };
      if (isNetworkError(raw))
        return { short: 'connexion impossible', message: 'impossible de joindre l’API (connexion internet du serveur ?).' };
      return { short: 'erreur', message: raw.slice(0, 200) };
    },
  };
}
