const app = document.getElementById('app');
const crumbs = document.getElementById('crumbs');
const topActions = document.getElementById('topActions');
const navLinks = document.getElementById('navLinks');
const navHome = document.getElementById('navHome');

const EXPECTED = 20;
const VIEWABLE_FRAME = new Set(['.pdf', '.txt']);
const VIEWABLE_IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/* ---------- utilitaires ---------- */

// Construit un élément DOM. Tout le texte passe par textContent : rien n'est interprété comme du HTML.
function h(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
  return node;
}

async function api(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Erreur ${res.status}`);
  }
  return res.json();
}

const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;
const basename = (p) => String(p).split('/').pop().toLowerCase();

let routeToken = 0;
async function loadTree() {
  return (await api('/api/tree')).periods;
}

/* ---------- meilleurs scores (mémorisés dans le navigateur) ---------- */

const bestKey = (pid, eid) => `cnr.best.${pid}.${eid}`;
function getBest(pid, eid) {
  try {
    return JSON.parse(localStorage.getItem(bestKey(pid, eid)));
  } catch {
    return null;
  }
}
function saveBest(pid, eid, score, total) {
  try {
    const prev = getBest(pid, eid);
    if (!prev || score / total > prev.score / prev.total) {
      localStorage.setItem(bestKey(pid, eid), JSON.stringify({ score, total }));
    }
  } catch {
    /* stockage indisponible : sans importance */
  }
}

/* ---------- éléments communs ---------- */

function renderNav(periods, activePeriod) {
  navLinks.replaceChildren(
    ...periods.map((p) =>
      h('a', { href: `#/p/${p.id}`, 'aria-current': p.id === activePeriod ? 'page' : null, text: p.name })),
  );
  if (activePeriod === null) navHome.setAttribute('aria-current', 'page');
  else navHome.removeAttribute('aria-current');
}

function setCrumbs(...items) {
  crumbs.replaceChildren(...items.filter(Boolean));
}

function showError(message) {
  app.replaceChildren(h('div', { class: 'page' }, h('div', { class: 'notice error', role: 'alert', text: message })));
}

function emarTile(pid, e) {
  const best = getBest(pid, e.id);
  const pct = best ? Math.round((100 * best.score) / best.total) : 0;
  return h('a', { class: 'tile', href: `#/p/${pid}/e/${e.id}` },
    h('span', { class: 'tile-name', text: e.name }),
    h('span', { class: 'tile-meta', text: plural(e.fileCount, 'fichier') }),
    h('span', {
      class: `ring${best ? '' : ' empty'}`, style: `--pct:${pct}`, role: 'img',
      'aria-label': best ? `Meilleur score : ${best.score} sur ${best.total}` : 'Aucun QCM terminé',
    }, h('span', { text: best ? `${best.score}/${best.total}` : '—' })));
}

const emptyEmars = (pid) =>
  h('p', { class: 'empty' }, 'Aucun EMAR dans cette période. Crée un dossier nommé ', h('code', { text: 'EMAR 1' }), ' dans ', h('code', { text: `CNR/periode ${pid}` }), '.');

/* ---------- état du QCM ---------- */

const quiz = freshQuiz();
function freshQuiz() {
  return {
    open: false, status: 'idle', message: '', questions: [], answers: [], current: 0, finished: false,
    streaming: false, provider: '', providers: [], notice: '', history: [], controller: null,
  };
}
let view = null; // contexte de l'EMAR affiché

/* ---------- pages ---------- */

async function showHome(token) {
  leaveEmar();
  topActions.replaceChildren();
  setCrumbs(h('span', { class: 'here', text: 'Accueil' }));
  app.replaceChildren(h('div', { class: 'page' }, h('p', { text: 'Chargement…' })));
  let periods;
  try {
    periods = await loadTree();
  } catch (e) {
    if (token === routeToken) showError(e.message);
    return;
  }
  if (token !== routeToken) return;
  renderNav(periods, null);
  if (!periods.length) {
    app.replaceChildren(h('div', { class: 'page' },
      h('p', { class: 'empty' }, 'Aucune période trouvée. Crée dans le dossier ', h('code', { text: 'CNR' }), ' des dossiers nommés ', h('code', { text: 'periode 1' }), ', ', h('code', { text: 'periode 2' }), '…')));
    return;
  }
  app.replaceChildren(h('div', { class: 'page' },
    h('div', { class: 'cols' }, periods.map((p) =>
      h('section', { class: 'card', 'aria-label': p.name },
        h('a', { class: 'seeall', href: `#/p/${p.id}` }, 'Tout voir ', h('span', { 'aria-hidden': 'true', text: '↗' })),
        h('h2', { class: 'card-title', text: p.name }),
        p.emars.length ? h('div', { class: 'ring-grid' }, p.emars.map((e) => emarTile(p.id, e))) : emptyEmars(p.id))))));
}

async function showPeriod(id, token) {
  leaveEmar();
  topActions.replaceChildren();
  app.replaceChildren(h('div', { class: 'page' }, h('p', { text: 'Chargement…' })));
  let periods;
  try {
    periods = await loadTree();
  } catch (e) {
    if (token === routeToken) showError(e.message);
    return;
  }
  if (token !== routeToken) return;
  const period = periods.find((p) => p.id === id);
  renderNav(periods, period ? id : null);
  if (!period) return showError('Cette période n’existe pas.');
  setCrumbs(h('a', { href: '#/', text: 'Accueil' }), h('span', { class: 'here', text: period.name }));
  app.replaceChildren(h('div', { class: 'page' },
    h('h1', { class: 'page-title', text: period.name }),
    h('section', { class: 'card', 'aria-label': 'EMAR' },
      h('h2', { class: 'card-title', text: 'Choisis un EMAR' }),
      period.emars.length ? h('div', { class: 'ring-grid wide' }, period.emars.map((e) => emarTile(id, e))) : emptyEmars(id),
      h('p', { class: 'tile-meta', style: 'text-align:center;margin:14px 0 0', text: 'L’anneau indique ton meilleur score au QCM.' }))));
}

async function showEmar(pid, eid, token) {
  leaveEmar();
  Object.assign(quiz, freshQuiz());
  topActions.replaceChildren();
  app.replaceChildren(h('div', { class: 'page' }, h('p', { text: 'Chargement…' })));
  let data, periods;
  try {
    [data, periods] = await Promise.all([api(`/api/emar/${pid}/${eid}`), loadTree()]);
  } catch (e) {
    if (token === routeToken) showError(e.message);
    return;
  }
  if (token !== routeToken) return;

  renderNav(periods, pid);
  document.body.classList.add('emar-view');
  const siblings = periods.find((p) => p.id === pid)?.emars ?? [];
  setCrumbs(
    h('a', { href: '#/', text: 'Accueil' }),
    h('a', { href: `#/p/${pid}`, text: data.period.name }),
    h('select', { 'aria-label': 'Changer d’EMAR', onchange: (ev) => { location.hash = `#/p/${pid}/e/${ev.target.value}`; } },
      siblings.map((s) => h('option', { value: s.id, selected: s.id === eid, text: s.name }))));

  const toggle = h('button', { class: 'btn primary', type: 'button', onclick: () => (quiz.open ? closeQuiz() : startQuiz()) }, 'Lancer un QCM');
  topActions.replaceChildren(toggle);

  const reader = h('section', { class: 'pane reader', 'aria-label': 'Lecteur de fichiers' });
  const quizPane = h('aside', { class: 'pane quiz', 'aria-label': 'QCM', hidden: true });
  const workspace = h('div', { class: 'workspace' }, reader, quizPane);
  app.replaceChildren(workspace);

  view = { period: data.period, emar: data.emar, files: data.files, workspace, quizPane, toggle, showFile: () => {}, findFile: () => -1 };
  buildReader(reader, data.files);
}

function leaveEmar() {
  quiz.controller?.abort();
  document.body.classList.remove('emar-view');
  view = null;
}

/* ---------- lecteur de fichiers ---------- */

function buildReader(reader, files) {
  if (!files.length) {
    reader.replaceChildren(h('div', { class: 'empty' },
      h('p', {}, 'Aucun fichier dans cet EMAR. Dépose tes PDF dans le dossier ', h('code', { text: `CNR/periode ${view.period.id}/${view.emar.name}` }), ' puis recharge la page.')));
    view.toggle.disabled = true;
    return;
  }
  let index = 0;
  const select = h('select', { 'aria-label': 'Fichier à lire', onchange: (ev) => show(Number(ev.target.value)) },
    files.map((f, i) => h('option', { value: i, text: f.name })));
  const prev = h('button', { class: 'btn small', type: 'button', 'aria-label': 'Fichier précédent', onclick: () => show(index - 1) }, '‹');
  const next = h('button', { class: 'btn small', type: 'button', 'aria-label': 'Fichier suivant', onclick: () => show(index + 1) }, '›');
  const openLink = h('a', { target: '_blank', rel: 'noopener', text: 'Ouvrir dans un onglet' });
  const stage = h('div', { class: 'viewer-wrap' });
  reader.replaceChildren(h('div', { class: 'reader-bar' }, prev, select, next, openLink), stage);

  function show(i) {
    if (i < 0 || i >= files.length) return;
    index = i;
    const f = files[i];
    select.value = String(i);
    prev.disabled = i === 0;
    next.disabled = i === files.length - 1;
    openLink.href = f.url;
    if (VIEWABLE_FRAME.has(f.ext)) {
      const src = f.ext === '.pdf' ? `${f.url}#toolbar=1&navpanes=0` : f.url;
      stage.replaceChildren(h('iframe', { class: 'viewer', src, title: f.name }));
    } else if (VIEWABLE_IMAGE.has(f.ext)) {
      stage.replaceChildren(h('div', { class: 'viewer-img' }, h('img', { src: f.url, alt: f.name })));
    } else {
      stage.replaceChildren(h('div', { class: 'viewer-fallback' },
        h('p', { text: `Ce type de fichier (${f.ext || 'sans extension'}) ne peut pas s’afficher dans la page.` }),
        h('a', { class: 'btn primary', href: f.url, download: f.name.split('/').pop(), text: 'Télécharger le fichier' })));
    }
  }
  view.showFile = show;
  view.findFile = (name) => files.findIndex((f) => basename(f.name) === basename(name));
  show(0);
}

/* ---------- QCM : démarrage et réception des questions ---------- */

function syncLayout() {
  if (!view) return;
  view.workspace.classList.toggle('has-quiz', quiz.open);
  view.quizPane.hidden = !quiz.open;
  view.toggle.textContent = quiz.open ? 'Fermer le QCM' : 'Lancer un QCM';
}

function closeQuiz() {
  quiz.controller?.abort(); // le serveur arrête alors l'IA : rien n'est facturé pour la suite
  Object.assign(quiz, { open: false, status: 'idle', streaming: false, controller: null });
  syncLayout();
}

const quizTotal = () => (quiz.streaming ? EXPECTED : quiz.questions.length);
const countText = () => `Question ${quiz.current + 1} sur ${quizTotal()}`;
function subLine() {
  if (quiz.notice) return quiz.notice;
  const names = quiz.providers.length ? quiz.providers : quiz.provider ? [quiz.provider] : [];
  return names.length ? `Questions rédigées par ${names.join(' puis ')}.` : '';
}

async function startQuiz() {
  if (!view) return;
  quiz.controller?.abort();
  const controller = new AbortController();
  Object.assign(quiz, {
    open: true, status: 'loading', message: 'Préparation du QCM…', questions: [], answers: [], current: 0,
    finished: false, streaming: true, provider: '', providers: [], notice: '', controller,
  });
  syncLayout();
  renderQuiz();
  const ctx = view;
  const active = () => view === ctx && quiz.controller === controller;
  try {
    await streamQcm(ctx.period.id, ctx.emar.id, quiz.history.slice(-60), controller.signal, (ev) => {
      if (active()) handleEvent(ev);
    });
    if (!active()) return;
    if (quiz.streaming) finishStream();
    if (!quiz.questions.length) throw new Error('La connexion s’est interrompue avant la première question.');
  } catch (err) {
    if (err.name === 'AbortError' || controller.signal.aborted || !active()) return;
    if (quiz.questions.length) {
      quiz.notice = `${err.message} Le QCM continue avec les ${quiz.questions.length} questions déjà reçues.`;
      finishStream();
    } else {
      quiz.status = 'error';
      quiz.streaming = false;
      quiz.message = err.message || 'Erreur inconnue.';
      renderQuiz();
    }
  }
}

function handleEvent(ev) {
  if (ev.stage === 'preparing') {
    quiz.message = ev.total ? `Lecture des fichiers de l’EMAR : ${ev.done} sur ${ev.total}…` : 'Préparation du QCM…';
  } else if (ev.stage === 'generating') {
    quiz.provider = ev.provider;
    quiz.message = ev.partial
      ? `${ev.provider} rédige les questions à partir d’extraits de ${plural(ev.used, 'fichier')} sur ${ev.total}, choisis au hasard cette fois.`
      : `${ev.provider} rédige les questions…`;
  } else if (ev.stage === 'fallback') {
    quiz.notice = `${ev.from} n’a pas pu répondre (${ev.reason}) : ${ev.to} prend le relais.`;
    quiz.message = quiz.notice;
  } else if (ev.stage === 'question') {
    quiz.questions[ev.index] = ev.question;
    quiz.history.push(ev.question.question);
    if (quiz.status === 'loading') {
      quiz.status = 'ready';
      return renderQuiz();
    }
    if (quiz.current === ev.index) return renderQuiz('.q-text'); // la question attendue vient d'arriver
    return refreshProgress();
  } else if (ev.stage === 'done') {
    quiz.providers = ev.providers || [];
    if (ev.count < EXPECTED) quiz.notice = `Seulement ${ev.count} questions valides ont pu être produites.`;
    else if (!(ev.failures || []).length) quiz.notice = '';
    return finishStream();
  } else if (ev.stage === 'error') {
    throw new Error(ev.message);
  } else {
    return; // ping
  }
  if (quiz.status === 'loading') renderQuiz();
  else refreshProgress();
}

function finishStream() {
  quiz.streaming = false;
  if (quiz.status !== 'ready') return;
  if (quiz.current >= quiz.questions.length) quiz.current = quiz.questions.length - 1;
  renderQuiz();
}

async function streamQcm(period, emar, avoid, signal, onEvent) {
  const res = await fetch('/api/qcm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ period, emar, avoid }),
    signal,
  });
  if (!res.ok || !(res.headers.get('content-type') || '').includes('ndjson')) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Erreur ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = (final) => {
    let i;
    while ((i = buffer.indexOf('\n')) >= 0 || (final && buffer.trim())) {
      const line = (i >= 0 ? buffer.slice(0, i) : buffer).trim();
      buffer = i >= 0 ? buffer.slice(i + 1) : '';
      if (line) onEvent(JSON.parse(line));
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    flush(false);
  }
  flush(true);
}

/* ---------- QCM : affichage ---------- */

function renderQuiz(focusSelector) {
  if (!view) return;
  const pane = view.quizPane;
  const close = h('button', { class: 'btn', type: 'button', onclick: closeQuiz }, 'Fermer');
  let body = [];
  if (quiz.status === 'loading') {
    body = [
      h('div', { class: 'quiz-head' }, h('h2', { text: 'QCM' })),
      h('p', { class: 'quiz-sub', text: `Questions tirées au hasard dans les fichiers de ${view.emar.name}.` }),
      h('p', { class: 'status', role: 'status', text: quiz.message }),
      h('div', { class: 'bar', 'aria-hidden': 'true' }),
    ];
  } else if (quiz.status === 'error') {
    body = [
      h('div', { class: 'quiz-head' }, h('h2', { text: 'QCM' })),
      h('div', { class: 'notice error', role: 'alert', text: quiz.message }),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: startQuiz }, 'Réessayer'), close),
    ];
  } else if (quiz.status === 'ready') {
    body = quiz.finished ? resultScreen(close) : questionScreen(close);
  }
  pane.replaceChildren(h('div', { class: 'quiz-inner' }, body));
  if (focusSelector) pane.querySelector(focusSelector)?.focus();
}

function dotState(i) {
  const given = quiz.answers[i];
  if (given === undefined) return '';
  return given === quiz.questions[i].answerIndex ? 'ok' : 'ko';
}

function dotsEl() {
  return h('div', { class: 'dots', role: 'group', 'aria-label': 'Aller à une question' },
    Array.from({ length: quizTotal() }, (_, n) => {
      const ready = Boolean(quiz.questions[n]);
      const state = ready ? dotState(n) : 'wait';
      const label = !ready ? `Question ${n + 1}, en cours de rédaction`
        : `Question ${n + 1}${state === 'ok' ? ', bonne réponse' : state === 'ko' ? ', mauvaise réponse' : ''}`;
      return h('button', {
        class: `dot ${state}`, type: 'button', 'aria-label': label, disabled: !ready,
        'aria-current': n === quiz.current ? 'step' : null,
        onclick: () => { quiz.current = n; renderQuiz('.q-text'); },
      }, String(n + 1), (state === 'ok' || state === 'ko') && h('span', { class: 'mark', 'aria-hidden': 'true', text: state === 'ok' ? '✓' : '✗' }));
    }));
}

// Met à jour le compteur, les pastilles et la ligne d'information sans recréer toute la page
// (le focus clavier et la lecture en cours ne sont pas interrompus quand une nouvelle question arrive).
function refreshProgress() {
  const pane = view?.quizPane;
  if (!pane || quiz.status !== 'ready' || quiz.finished) return;
  pane.querySelector('.dots')?.replaceWith(dotsEl());
  const count = pane.querySelector('.count');
  if (count) count.textContent = countText();
  const sub = pane.querySelector('#quizSub');
  if (sub) sub.textContent = subLine();
}

function questionScreen(close) {
  const total = quizTotal();
  const i = quiz.current;
  const q = quiz.questions[i];
  const head = h('div', { class: 'quiz-head' }, h('h2', { text: 'QCM' }), h('span', { class: 'count', text: countText() }));
  const sub = h('p', { class: 'quiz-sub', id: 'quizSub', text: subLine() });

  if (!q) {
    return [
      head, sub, dotsEl(),
      h('p', { class: 'status q-text', tabindex: '-1', role: 'status', text: 'Cette question est en cours de rédaction…' }),
      h('div', { class: 'bar', 'aria-hidden': 'true' }),
      h('div', { class: 'nav' },
        h('button', { class: 'btn', type: 'button', onclick: () => { quiz.current = i - 1; renderQuiz('.q-text'); } }, 'Question précédente')),
    ];
  }

  const given = quiz.answers[i];
  const answered = given !== undefined;
  const isLast = i === total - 1;

  const options = h('ol', { class: 'options' }, q.options.map((text, n) => {
    let cls = 'opt';
    let tick = '';
    if (answered) {
      if (n === q.answerIndex) { cls += ' is-correct'; tick = '✓'; }
      else if (n === given) { cls += ' is-wrong'; tick = '✗'; }
      else cls += ' is-dim';
    }
    return h('li', {}, h('button', {
      class: cls, type: 'button', disabled: answered,
      onclick: () => { quiz.answers[i] = n; renderQuiz('.btn-next'); },
    }, h('span', { class: 'letter', text: 'ABCD'[n] }), h('span', { text }), h('span', { class: 'tick', 'aria-hidden': 'true', text: tick })));
  }));

  let feedback = null;
  if (answered) {
    const ok = given === q.answerIndex;
    const idx = q.source ? view.findFile(q.source) : -1;
    feedback = h('div', { class: `feedback ${ok ? 'ok' : 'ko'}`, role: 'status' },
      h('strong', { text: ok ? 'Bonne réponse.' : 'Mauvaise réponse.' }),
      !ok && h('span', { text: ` La bonne réponse était ${'ABCD'[q.answerIndex]}.` }),
      q.explanation && h('p', { text: q.explanation }),
      idx >= 0 && h('button', { class: 'btn small', type: 'button', onclick: () => view.showFile(idx) }, `Ouvrir ${q.source.split('/').pop()}`));
  }

  const prev = h('button', { class: 'btn', type: 'button', disabled: i === 0, onclick: () => { quiz.current = i - 1; renderQuiz('.q-text'); } }, 'Question précédente');
  const next = isLast
    ? h('button', { class: 'btn primary btn-next', type: 'button', onclick: finishQuiz }, 'Voir le résultat')
    : h('button', { class: `btn ${answered ? 'primary' : ''} btn-next`, type: 'button', onclick: () => { quiz.current = i + 1; renderQuiz('.q-text'); } }, 'Question suivante');

  return [head, sub, dotsEl(), h('p', { class: 'q-text', tabindex: '-1', text: q.question }), options, feedback,
    h('div', { class: 'nav' }, prev, next), h('div', { class: 'actions' }, close)];
}

function scoreOf() {
  let score = 0;
  quiz.questions.forEach((q, i) => { if (quiz.answers[i] === q.answerIndex) score++; });
  return score;
}

function finishQuiz() {
  quiz.finished = true;
  if (view) saveBest(view.period.id, view.emar.id, scoreOf(), quiz.questions.length);
  renderQuiz('.result-head');
}

function resultScreen(close) {
  const total = quiz.questions.length;
  const score = scoreOf();
  const pct = Math.round((100 * score) / total);
  const wrong = quiz.questions.map((_, i) => i).filter((i) => quiz.answers[i] !== quiz.questions[i].answerIndex);
  const skipped = quiz.questions.filter((_, i) => quiz.answers[i] === undefined).length;
  const verdict = pct >= 90 ? 'Excellent !' : pct >= 70 ? 'Très bien.' : pct >= 50 ? 'Pas mal, à consolider.' : 'À retravailler : relis les passages ci-dessous.';

  const review = wrong.length
    ? h('ul', { class: 'review' }, wrong.map((i) => {
        const q = quiz.questions[i];
        const given = quiz.answers[i];
        return h('li', {},
          h('p', { class: 'q', text: `${i + 1}. ${q.question}` }),
          h('p', { text: given === undefined ? 'Sans réponse.' : `Ta réponse : ${q.options[given]}` }),
          h('p', { text: `Bonne réponse : ${q.options[q.answerIndex]}` }),
          q.explanation && h('p', { text: q.explanation }));
      }))
    : h('p', { class: 'quiz-sub', text: 'Aucune erreur : toutes les réponses sont justes.' });

  return [
    h('div', { class: 'quiz-head' }, h('h2', { text: 'Résultat' })),
    h('div', { class: 'result-head', tabindex: '-1' },
      h('div', { class: 'ring big', style: `--pct:${pct}`, role: 'img', 'aria-label': `${score} sur ${total}` }, h('span', { text: `${score}/${total}` })),
      h('p', { class: 'lead', text: verdict })),
    skipped ? h('p', { class: 'quiz-sub', text: `${plural(skipped, 'question')} sans réponse.` }) : null,
    h('p', { class: 'quiz-sub', text: subLine() }),
    review,
    h('div', { class: 'actions' },
      h('button', { class: 'btn primary', type: 'button', onclick: startQuiz }, 'Nouveau QCM'),
      h('button', { class: 'btn', type: 'button', onclick: () => { quiz.finished = false; quiz.current = 0; renderQuiz('.q-text'); } }, 'Revoir les questions'),
      close),
  ];
}

/* ---------- routage ---------- */

function route() {
  const token = ++routeToken;
  const hash = location.hash || '#/';
  let m;
  if ((m = /^#\/p\/(\d+)\/e\/(\d+(?:-\d+)*)$/.exec(hash))) showEmar(Number(m[1]), m[2], token);
  else if ((m = /^#\/p\/(\d+)$/.exec(hash))) showPeriod(Number(m[1]), token);
  else showHome(token);
}

window.addEventListener('hashchange', route);
route();
