'use strict';
/* Portriga – Sammlungen für Offline-Spiele (Server: collections.js).
 * Adressen: #  Übersicht · #<sammlung>[/<reiter>] · #<sammlung>/spiel/<id>
 * Namen von Personen/Sammlungen immer über nm() ausgeben: kein HTML, keine Übersetzung. */
(function () {
  const API = 'api/collections';
  const main = document.getElementById('main'), syncEl = document.getElementById('sync'), toastEl = document.getElementById('toast');
  const TABS = [['spiele', 'Spiele'], ['archiv', 'Archiv'], ['statistik', 'Statistik'], ['spieler', 'Spieler'], ['teilen', 'Teilen']];

  let col = null;          // geladene Sammlung
  let source = null;       // EventSource der Sammlung
  let seats = null;        // null = kein Dialog offen, sonst Spieler-IDs in Sitzordnung
  let scoreView = 'now';
  const PERIODS = [['all', 'Ewig'], ['year', 'Dieses Jahr'], ['month', 'Dieser Monat'], ['week', 'Diese Woche'], ['day', 'Heute']];
  let statPeriod = 'all';  // Zeitraum der Statistik: Schlüssel aus PERIODS oder ein früheres Jahr ('2025')
  const viewRound = {};    // Spiel-ID -> angezeigte Runde (nur dieses Gerät)
  const pending = new Map(); // "<sid>|<gid>|<runde>|<sitz>" -> noch nicht gespeicherter Wert

  // ---------------------------------------------------------------- Helfer
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    el.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
    return el;
  }
  const nm = (text, cls) => h('span', { 'data-no-i18n': true, class: cls }, text);
  const btn = (label, fn, cls, extra) => h('button', { type: 'button', class: cls, onclick: fn, ...extra }, label);
  const pointsFor = v => (v === null || v === undefined ? null : v >= 0 ? 10 + 3 * v : 3 * v);
  const sign = v => (v === null ? '' : v >= 0 ? 'pos' : 'neg');
  const date = ts => new Date(ts).toLocaleDateString(window.PortrigaI18n.lang === 'en' ? 'en-GB' : 'de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const pname = id => { const p = col.players.find(x => x.id === id); return p ? p.name : '?'; };
  let toastTimer;
  function toast(msg) {
    toastEl.textContent = msg; toastEl.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 4500);
  }
  async function api(p, body) {
    let r;
    try {
      r = await fetch(API + p, { credentials: 'same-origin', cache: 'no-store', ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    } catch (_) { throw Object.assign(new Error('Keine Verbindung zum Server.'), { offline: true }); }
    let j = {}; try { j = await r.json(); } catch (_) {}
    if (!r.ok) throw Object.assign(new Error(j.error || 'Fehler ' + r.status), { status: r.status });
    return j;
  }
  /** Aktion ausführen, danach neu laden und zeichnen; Fehler als Hinweis zeigen. */
  async function act(fn) {
    try { await fn(); await load(); return true; }
    catch (e) { if (e.status === 401) guest(); else toast(e.message); return false; }
  }

  // ---------------------------------------------------------------- Adresse, Laden, Live-Abgleich
  function route() { const [sid, tab, gid] = location.hash.slice(1).split('/'); return { sid: sid || null, tab: tab || 'spiele', gid }; }
  const go = (...p) => { location.hash = p.join('/'); };

  let loadNo = 0;
  async function load() {
    const { sid, tab, gid } = route(), no = ++loadNo;
    try {
      if (!sid) {
        listen(null); col = null;
        const l = await api('/');
        if (no === loadNo) draw(() => overview(l.collections));
        return;
      }
      const c = await api('/' + sid);
      const extra = tab === 'statistik' ? await api(`/${sid}/stats?${/^\d+$/.test(statPeriod) ? 'year' : 'period'}=${statPeriod}`)
        : tab === 'spiel' ? c.running.find(g => g.id === gid) || await api(`/${sid}/games/${gid}`) : null;
      if (no !== loadNo) return;        // inzwischen wurde etwas Neueres angefordert
      col = c; listen(sid);
      if (tab === 'spiel' && extra.status === 'running' && live && live.box.isConnected && live.key === liveKey(extra)) { live.update(extra); return status(); }
      draw(() => collection(tab, extra));
    } catch (e) {
      if (no !== loadNo) return;
      if (e.status === 401) return guest();
      if (e.status === 404) { toast(e.message); return go(...(sid && gid && col ? [sid] : [])); }
      toast(e.message);
      if (!main.firstChild) draw(() => h('div', { class: 'panel' }, h('p', {}, e.message), btn('Erneut versuchen', load)));
    }
  }
  function listen(sid) {
    if (source && source.sid === sid && source.readyState !== 2) return;
    if (source) source.close();
    source = null;
    if (!sid) return status();
    source = new EventSource(`${API}/${sid}/events`); source.sid = sid;
    source.onmessage = e => { status(); if (!col || String(col.rev) !== e.data) load(); };
    source.onerror = () => status();
    source.addEventListener('gone', () => { listen(null); toast('Du hast keinen Zugriff mehr auf diese Sammlung.'); go(); });
  }
  function status() {
    const off = source && source.readyState !== 1;
    syncEl.textContent = pending.size ? 'Speichert …' : off ? 'Keine Live-Verbindung – verbinde neu …' : '';
    syncEl.classList.toggle('bad', !!off);
  }

  /** Neu zeichnen, ohne Eingaben zu verlieren, die gerade getippt werden (Felder mit id). */
  let lastHash = null;
  function draw(make) {
    const keep = {}, act0 = document.activeElement, same = lastHash === location.hash;
    if (same) main.querySelectorAll('input[id]').forEach(i => { keep[i.id] = i.value; });
    const fid = same && act0 && main.contains(act0) ? act0.id : null;
    const next = make();
    if (next) main.replaceChildren(...[].concat(next).filter(Boolean));
    lastHash = location.hash;
    main.querySelectorAll('input[id]').forEach(i => { if (keep[i.id] !== undefined && (!i.dataset.live || i.id === fid)) i.value = keep[i.id]; });
    if (fid) { const f = document.getElementById(fid); if (f) f.focus({ preventScroll: true }); }
    if (!same) window.scrollTo(0, 0);
    status();
  }
  function field(id, placeholder, max) { return h('input', { id, placeholder, 'aria-label': placeholder, maxlength: max, autocomplete: 'off' }); }
  function form(input, label, fn) {
    return h('form', { class: 'row', onsubmit: async e => { e.preventDefault(); const v = input.value.trim(); if (v && await act(() => fn(v))) { const i = document.getElementById(input.id); if (i) { i.value = ''; i.focus(); } } } },
      input, h('button', { class: 'primary' }, label));
  }

  // ---------------------------------------------------------------- Übersicht
  function guest() {
    listen(null); col = null; lastHash = null;
    main.replaceChildren(h('div', { class: 'panel' }, h('h1', {}, 'Sammlungen'),
      h('p', {}, 'Hier schreibst du am Tisch gespielte Runden mit und sammelst sie mit Archiv und Statistik. Dafür brauchst du ein Konto.'),
      h('p', {}, 'Bitte melde dich auf der Startseite an und komm dann hierher zurück.'),
      h('a', { class: 'btn-link', href: './' }, 'Zur Anmeldung')));
  }
  function overview(list) {
    const input = field('new-col', 'Name der Sammlung, z. B. Familie', 60);
    return h('div', { class: 'panel' }, h('h1', {}, 'Meine Sammlungen'),
      h('p', { class: 'hint' }, 'Jede Sammlung hat eigene Spieler, ein eigenes Archiv und eine eigene Statistik. Sie ist privat, bis du sie teilst.'),
      list.length ? h('ul', { class: 'col-list' }, list.map(c => h('li', {},
        h('div', { class: 'grow' }, h('b', {}, nm(c.name)),
          h('span', { class: 'hint' }, `${c.running} laufend · ${c.archived} im Archiv`),
          c.role === 'member' ? h('span', { class: 'hint' }, h('span', {}, 'Geteilt von'), ' ', nm(c.owner)) : c.shared ? h('span', { class: 'hint' }, 'Von dir geteilt') : null),
        btn('Öffnen', () => go(c.id), 'primary'))))
        : h('p', {}, 'Du hast noch keine Sammlung.'),
      form(input, 'Sammlung anlegen', async name => { const r = await api('/', { name }); go(r.id); }));
  }

  // ---------------------------------------------------------------- Sammlung
  function collection(tab, extra) {
    if (tab === 'spiel') return extra.status === 'done' ? doneGame(extra) : liveGame(extra);
    if (!TABS.some(t => t[0] === tab)) tab = 'spiele';
    const body = { spiele: games, archiv: archive, statistik: stats, spieler: players, teilen: sharing }[tab](extra);
    return [
      h('div', { class: 'row spread' }, h('h1', {}, nm(col.name)), btn('Alle Sammlungen', () => go(), 'link')),
      h('nav', { class: 'col-tabs' }, TABS.map(([k, l]) => btn(l, () => go(col.id, k), '', { 'aria-pressed': String(k === tab) }))),
      h('div', { class: 'panel' }, body),
    ];
  }
  const names = ids => nm(ids.map(pname).join(', '));

  function games() {
    if (seats) return setup();
    return [h('h2', {}, 'Laufende Spiele'),
      col.running.length ? h('ul', { class: 'col-list' }, col.running.map(g => h('li', {},
        h('div', { class: 'grow' }, names(g.players), h('span', { class: 'hint' }, `Runde ${firstOpen(g) + 1} von ${g.rounds.length} · begonnen am ${date(g.createdAt)}`)),
        btn('Weiterspielen', () => go(col.id, 'spiel', g.id), 'primary'))))
        : h('p', {}, 'Gerade läuft kein Spiel.'),
      btn('Neues Spiel', () => { seats = []; draw(() => collection('spiele')); }, col.running.length ? '' : 'primary')];
  }

  function setup() {
    seats = seats.filter(id => col.players.some(p => p.id === id));
    const redraw = () => draw(() => collection('spiele'));
    const free = col.players.filter(p => !p.hidden && !seats.includes(p.id)).sort((a, b) => a.name.localeCompare(b.name));
    const last = seats[seats.length - 1];
    return [h('h2', {}, 'Spieler eingeben'),
      h('p', { class: 'hint' }, 'Tippe die Spieler in Sitzreihenfolge an. Der zuletzt eingetragene Spieler gibt in der ersten Runde.'),
      h('ul', { class: 'col-list' }, seats.map((id, i) => h('li', {}, h('span', {}, i + 1 + '.'), h('span', { class: 'grow' }, nm(pname(id)), id === last ? h('span', { class: 'badge' }, 'GEBER') : null),
        i ? btn('↑', () => { [seats[i - 1], seats[i]] = [seats[i], seats[i - 1]]; redraw(); }, '', { title: 'Nach oben', 'aria-label': 'Nach oben' }) : null,
        btn('✕', () => { seats.splice(i, 1); redraw(); }, '', { title: 'Entfernen', 'aria-label': 'Entfernen' })))),
      h('p', {}, h('span', {}, 'Geber in Runde 1:'), ' ', last ? h('b', { class: 'gold' }, nm(pname(last))) : h('b', { class: 'gold' }, 'noch kein Spieler ausgewählt')),
      free.length ? h('div', { class: 'chips' }, free.map(p => h('button', { type: 'button', onclick: () => { seats.push(p.id); redraw(); } }, '+ ', nm(p.name)))) : null,
      form(field('new-player', 'Neuer Spieler', 30), 'Anlegen', async name => { const r = await api(`/${col.id}/players`, { name }); seats.push(r.id); }),
      h('div', { class: 'row spread' }, btn('Abbrechen', () => { seats = null; redraw(); }),
        btn('Spiel starten', () => act(async () => { const r = await api(`/${col.id}/games`, { players: seats }); seats = null; go(col.id, 'spiel', r.id); }), 'primary', { disabled: seats.length < 2 }))];
  }

  // ---------------------------------------------------------------- Laufendes Spiel
  const firstOpen = g => { const i = g.dice.findIndex(r => r.some(v => v === null)); return i < 0 ? g.rounds.length - 1 : i; };
  const pkey = (g, r, s) => [col.id, g.id, r, s].join('|');
  /** Serverstand plus eigene, noch nicht bestätigte Eingaben. */
  const merged = g => g.dice.map((row, r) => row.map((v, s) => { const k = pkey(g, r, s); return pending.has(k) ? pending.get(k) : v; }));
  function totals(dice, upto) {
    const t = dice[0].map(() => 0);
    dice.slice(0, upto + 1).forEach(row => row.forEach((v, i) => { t[i] += pointsFor(v) || 0; }));
    return t;
  }

  // Gezeichnete Eingabemaske. Solange Spiel, Runde und Namen gleich bleiben, werden nur Werte
  // aktualisiert – ein Neuaufbau würde halb Getipptes (z. B. „-“) verwerfen.
  let live = null;
  const liveKey = g => [g.id, viewRound[g.id], col.name, col.role, ...g.players.map(pname)].join('\n');

  function liveGame(g) {
    const n = g.players.length, total = g.rounds.length;
    if (viewRound[g.id] === undefined) viewRound[g.id] = firstOpen({ ...g, dice: merged(g) });
    const r = viewRound[g.id], cards = g.rounds[r], dealer = (n - 1 + r) % n;
    const move = to => { viewRound[g.id] = to; draw(() => liveGame(g)); };
    const pts = [], inputs = [], scoreBox = h('div', {}), note = h('p', { class: 'hint' }), finishBox = h('div', {});

    // Teile, die sich beim Tippen ändern – Eingabefelder bleiben dabei unberührt
    const refresh = () => {
      const dice = merged(g), row = dice[r];
      row.forEach((v, i) => { const p = pointsFor(v); pts[i].textContent = p === null ? '–' : p; pts[i].className = 'pts ' + sign(p); });
      const sum = row.reduce((s, v) => s + (v > 0 ? v : 0), 0);
      note.textContent = sum > cards ? `⚠ Zu viele Stiche: ${sum} eingetragen, es gibt aber nur ${cards}.` : `Eingetragene Stiche: ${sum} von höchstens ${cards}`;
      note.className = sum > cards ? 'warn' : 'hint';
      const t = totals(dice, scoreView === 'round' ? r : total - 1);
      const order = g.players.map((_, i) => i).sort((a, b) => t[b] - t[a]);
      scoreBox.replaceChildren(h('div', { class: 'scroll' }, h('table', { class: 'ranking' },
        h('thead', {}, h('tr', {}, h('th', { class: 'nm' }, 'Spieler'), h('th', {}, 'Diese Runde'), h('th', {}, 'Gesamt'))),
        h('tbody', {}, order.map(i => { const p = pointsFor(row[i]); return h('tr', {}, h('td', { class: 'nm' }, nm(pname(g.players[i]))), h('td', { class: sign(p) }, p === null ? '–' : p), h('td', { class: sign(t[i]) }, h('b', {}, t[i]))); })))));
      const miss = dice.map((x, i) => (x.some(v => v === null) ? i + 1 : 0)).filter(Boolean);
      finishBox.replaceChildren(
        miss.length ? h('p', { class: 'hint' }, `Noch unvollständige Runden: ${miss.length}`) : h('p', {}, 'Alle Runden sind eingetragen.'),
        h('div', { class: 'row spread' },
          btn('Spiel abschließen und archivieren', async () => {
            if (pending.size) await flush();
            if (pending.size) return toast('Es sind noch nicht alle Eingaben gespeichert.');
            act(() => api(`/${col.id}/games/${g.id}/finish`, {}));
          }, 'primary', { disabled: miss.length > 0 }),
          g.finishedAt && col.role !== 'owner' ? null : btn('Spiel verwerfen', () => {
            if (confirm('Dieses Spiel mit allen Einträgen endgültig löschen?')) act(async () => { await api(`/${col.id}/games/${g.id}/delete`, {}); go(col.id); });
          }, 'danger')));
    };

    const entry = h('div', { class: 'entry' }, h('span', { class: 'hint' }, 'Spieler'), h('span', { class: 'hint' }, 'Würfel'), h('span', { class: 'hint pts' }, 'Punkte'));
    const cur = merged(g)[r];
    g.players.forEach((pid, i) => {
      const k = pkey(g, r, i);
      const inp = h('input', { type: 'number', step: 1, min: -cards, max: cards, placeholder: '–', id: `d-${g.id}-${r}-${i}`, 'data-live': 1, 'aria-label': pname(pid), value: cur[i] === null ? '' : cur[i], class: pending.has(k) ? 'pending' : '' });
      inp.addEventListener('input', () => {
        if (inp.validity.badInput) return;               // z. B. erst „-“ getippt
        let v = inp.value === '' ? null : Math.trunc(Number(inp.value));
        if (v !== null && Math.abs(v) > cards) { v = Math.sign(v) * cards; inp.value = v; }
        pending.set(k, v); inp.classList.add('pending'); refresh(); status(); later(400);
      });
      inputs[i] = inp; pts[i] = h('span', { class: 'pts' });
      entry.append(h('span', { class: 'nm' }, nm(pname(pid)), i === dealer ? h('span', { class: 'badge' }, 'GEBER') : null), inp, pts[i]);
    });
    const tabs = h('div', { class: 'col-tabs' });
    const drawTabs = () => tabs.replaceChildren(...[['now', 'Aktuell'], ['round', `Nach Runde ${r + 1}`]].map(([v, l]) => btn(l, () => { scoreView = v; drawTabs(); refresh(); }, '', { 'aria-pressed': String(scoreView === v) })));
    drawTabs(); refresh();
    live = { box: entry, key: liveKey(g), update(next) {
      g = next;
      merged(g)[r].forEach((v, i) => {
        const val = v === null ? '' : String(v);
        if (!inputs[i].validity.badInput && !inputs[i].classList.contains('pending') && inputs[i].value !== val) inputs[i].value = val;
      });
      refresh();
    } };

    return [h('div', { class: 'row spread' }, h('h1', {}, nm(col.name)), btn('Zur Sammlung', () => go(col.id), 'link')),
      h('div', { class: 'panel' },
        h('div', { class: 'gh' }, h('div', {}, h('h2', {}, `Runde ${r + 1} von ${total}`), h('span', {}, 'Geber:'), ' ', h('b', { class: 'gold' }, nm(pname(g.players[dealer])))),
          h('div', {}, h('span', { class: 'hint' }, 'Karten je Spieler'), h('br'), h('b', { class: 'big' }, cards)))),
      h('div', { class: 'panel' }, h('h2', {}, 'Würfel eintragen'),
        h('p', { class: 'hint' }, 'Ansage getroffen: Zahl der Stiche (0, 1, 2 …). Daneben: Abweichung mit Minus (−1, −2 …).'),
        entry, note,
        h('div', { class: 'row spread' }, btn('← Zurück', () => move(r - 1), '', { disabled: r === 0 }), btn('Nächste Runde →', () => move(r + 1), 'primary', { disabled: r === total - 1 }))),
      h('div', { class: 'panel' }, h('h2', {}, 'Punktestand'), tabs, scoreBox),
      h('div', { class: 'panel' }, h('h2', {}, 'Abschluss'), finishBox)];
  }

  // Eingaben nacheinander speichern; ohne Verbindung bleiben sie stehen und werden erneut versucht.
  let timer = null, flushing = null;
  function later(ms) { clearTimeout(timer); timer = setTimeout(flush, ms); }
  function flush() { clearTimeout(timer); return flushing || (flushing = doFlush().finally(() => { flushing = null; })); }
  async function doFlush() {
    while (pending.size) {
      const [k, value] = pending.entries().next().value, [sid, gid, round, seat] = k.split('|');
      let err = null;
      try { await api(`/${sid}/games/${gid}/dice`, { round: Number(round), seat: Number(seat), value }); }
      catch (e) {
        if (e.offline || e.status >= 500) { syncEl.textContent = 'Noch nicht gespeichert – neuer Versuch läuft …'; syncEl.classList.add('bad'); later(3000); return; }
        err = e;
      }
      if (err || pending.get(k) === value) {
        // Bestätigten Wert übernehmen, damit bis zum Neuladen nichts zurückspringt
        const g = !err && col && col.id === sid && col.running.find(x => x.id === gid);
        if (g) g.dice[round][seat] = value;
        pending.delete(k);
        const i = document.getElementById(`d-${gid}-${round}-${seat}`); if (i) i.classList.remove('pending');
      }
      if (err) { if (err.status === 401) { pending.clear(); return guest(); } toast(err.message); }
    }
    status(); load();
  }
  window.addEventListener('beforeunload', e => { if (pending.size) { flush(); e.preventDefault(); } });

  // ---------------------------------------------------------------- Archiv
  function placing(g) {
    const order = g.players.map((_, i) => i).sort((a, b) => g.totals[b] - g.totals[a]);
    return order.map(i => ({ i, rank: 1 + g.totals.filter(t => t > g.totals[i]).length }));   // Gleichstand = gleicher Platz
  }
  const winners = g => names(placing(g).filter(x => x.rank === 1).map(x => g.players[x.i]));
  function archive() {
    return [h('h2', {}, 'Archiv'), col.archive.length ? h('ul', { class: 'col-list' }, col.archive.map(g => h('li', {},
      h('div', { class: 'grow' }, h('b', { 'data-no-i18n': true }, date(g.finishedAt)), ' · ', h('span', {}, 'Sieger:'), ' ', winners(g), h('span', { class: 'hint' }, names(g.players))),
      btn('Ansehen', () => go(col.id, 'spiel', g.id))))) : h('p', {}, 'Noch keine abgeschlossenen Spiele.')];
  }
  function doneGame(g) {
    return [h('div', { class: 'row spread' }, h('h1', {}, nm(col.name)), btn('Zum Archiv', () => go(col.id, 'archiv'), 'link')),
      h('div', { class: 'panel' }, h('h2', {}, `Spiel vom ${date(g.finishedAt)}`),
        h('p', {}, h('span', {}, 'Sieger:'), ' ', h('b', { class: 'gold' }, winners(g))),
        h('table', { class: 'ranking' }, h('thead', {}, h('tr', {}, h('th', { class: 'rk' }, 'Platz'), h('th', { class: 'nm' }, 'Spieler'), h('th', {}, 'Punkte'))),
          h('tbody', {}, placing(g).map(x => h('tr', {}, h('td', { class: 'rk' }, x.rank + '.'), h('td', { class: 'nm' }, nm(pname(g.players[x.i]))), h('td', { class: sign(g.totals[x.i]) }, h('b', {}, g.totals[x.i]))))))),
      h('div', { class: 'panel' }, h('h2', {}, 'Rundenverlauf'), h('p', { class: 'hint' }, 'Punkte je Runde'),
        h('div', { class: 'scroll' }, h('table', { class: 'ranking' },
          h('thead', {}, h('tr', {}, h('th', { class: 'rk' }, 'Runde'), h('th', {}, 'Karten'), g.players.map(id => h('th', {}, nm(pname(id)))))),
          h('tbody', {}, g.dice.map((row, r) => h('tr', {}, h('td', { class: 'rk' }, r + 1 + '.'), h('td', {}, g.rounds[r]), row.map(v => h('td', { class: sign(pointsFor(v)) }, pointsFor(v))))))))),
      col.role === 'owner' ? h('div', { class: 'row spread' },
        btn('Zum Korrigieren wieder öffnen', () => act(() => api(`/${col.id}/games/${g.id}/reopen`, {}))),
        btn('Aus dem Archiv löschen', () => { if (confirm('Dieses Spiel endgültig löschen? Es zählt dann auch nicht mehr in der Statistik.')) act(async () => { await api(`/${col.id}/games/${g.id}/delete`, {}); go(col.id, 'archiv'); }); }, 'danger')) : null];
  }

  // ---------------------------------------------------------------- Statistik
  // Dauer in ms -> „< 1 min“, „42 min“, „1 h 05 min“ (wie in app.js)
  function fmtDuration(ms) {
    const min = Math.round(ms / 60000);
    if (min < 1) return '< 1 min';
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
  }
  function durations(list) {
    return h('div', { class: 'durations' }, h('h3', {}, '⏱ Durchschnittliche Spieldauer'),
      h('table', { class: 'ranking' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Spieleranzahl'), h('th', {}, 'Ø Dauer'), h('th', {}, 'Spiele'))),
        h('tbody', { 'data-no-i18n': true }, list.map(d => h('tr', {}, [d.players, fmtDuration(d.avgMs), d.games].map(v => h('td', {}, v)))))),
      h('p', { class: 'hint' }, 'Gemessen vom Anlegen bis zum Abschließen des Spiels, einschließlich Pausen.'));
  }
  function stats(s) {
    const pick = ([p, l]) => btn(l, () => { statPeriod = p; load(); }, '', { 'aria-pressed': String(statPeriod === p) });
    const earlier = s.years.filter(y => y !== s.thisYear).map(y => [String(y), String(y)]);
    return [h('h2', {}, 'Statistik'),
      h('div', { class: 'col-tabs' }, [...PERIODS, ...earlier].map(pick)),
      s.games ? [h('p', { class: 'hint' }, `Ausgewertete Spiele: ${s.games}`),
        h('div', { class: 'scroll' }, h('table', { class: 'ranking' },
          h('thead', {}, h('tr', {}, h('th', { class: 'rk' }, '#'), h('th', { class: 'nm' }, 'Spieler'),
            h('th', { title: 'Summe je Spiel: (Punkte − Punkte des Letzten) × Spieleranzahl / 10' }, 'Wertung'), h('th', {}, 'Siege'), h('th', {}, 'Spiele'), h('th', {}, 'Ø Punkte'), h('th', {}, 'Best'), h('th', {}, 'Schlechtestes'), h('th', { title: 'Anteil der Runden mit getroffener Ansage' }, 'Treffer'))),
          h('tbody', { 'data-no-i18n': true }, s.players.map((p, i) => h('tr', {}, h('td', { class: 'rk' }, i + 1), h('td', { class: 'nm' }, p.name), h('td', {}, h('b', {}, p.rating)), [p.wins, p.games, p.avg, p.best, p.worst, p.hitRate + ' %'].map(v => h('td', {}, v))))))),
        h('p', { class: 'hint' }, 'Wertung wie in der Online-Rangliste: je Spiel (Punkte − Punkte des Letzten) × Spieleranzahl / 10. Treffer = Runden mit getroffener Ansage.'),
        s.durations.length ? durations(s.durations) : null]
        : h('p', {}, statPeriod === 'all' ? 'Noch keine abgeschlossenen Spiele.' : 'Keine abgeschlossenen Spiele in diesem Zeitraum.')].flat();
  }

  // ---------------------------------------------------------------- Spieler, Freigaben
  function players() {
    const post = (p, path, body) => act(() => api(`/${col.id}/players/${p.id}${path}`, body));
    return [h('h2', {}, 'Spieler'),
      h('ul', { class: 'col-list' }, [...col.players].sort((a, b) => !!a.hidden - !!b.hidden || a.name.localeCompare(b.name)).map(p => h('li', {},
        h('span', { class: 'grow' }, nm(p.name), p.hidden ? h('span', { class: 'hint' }, 'ausgeblendet') : null),
        btn('Umbenennen', () => { const n = prompt(window.PortrigaI18n.t('Neuer Name:'), p.name); if (n && n.trim() && n.trim() !== p.name) post(p, '', { name: n }); }),
        p.used || p.hidden ? btn(p.hidden ? 'Einblenden' : 'Ausblenden', () => post(p, '', { hidden: !p.hidden })) : btn('Löschen', () => post(p, '/delete', {}))))),
      form(field('add-player', 'Neuer Spieler', 30), 'Anlegen', name => api(`/${col.id}/players`, { name })),
      h('p', { class: 'hint' }, 'Ausgeblendete Spieler bleiben in Archiv und Statistik, werden aber für neue Spiele nicht mehr angeboten.')];
  }
  function sharing() {
    const owner = col.role === 'owner', post = (p, b) => api(`/${col.id}${p}`, b);
    return [h('h2', {}, 'Teilen'),
      h('p', { class: 'hint' }, 'Wer Zugriff hat, sieht Archiv und Statistik, kann Spieler anlegen, Spiele starten und Ergebnisse eintragen. Umbenennen, teilen, löschen und archivierte Spiele korrigieren kann nur der Besitzer.'),
      h('ul', { class: 'col-list' }, col.members.map(m => h('li', {}, h('span', { class: 'grow' }, nm(m.username), m.owner ? h('span', { class: 'hint' }, 'Besitzer') : null),
        owner && !m.owner ? btn('Zugriff entziehen', () => act(() => post('/unshare', { userId: m.id }))) : null))),
      owner ? [form(field('share-user', 'Benutzername des Kontos', 20), 'Freigeben', username => post('/share', { username })),
        h('h2', {}, 'Verwalten'),
        h('div', { class: 'row spread' },
          btn('Sammlung umbenennen', () => { const n = prompt(window.PortrigaI18n.t('Neuer Name:'), col.name); if (n && n.trim()) act(() => post('/rename', { name: n })); }),
          btn('Sammlung löschen', () => { if (confirm('Diese Sammlung mit allen Spielern, Spielen und der Statistik endgültig löschen?')) act(async () => { const id = col.id; listen(null); await api(`/${id}/delete`, {}); go(); }); }, 'danger'))]
        : btn('Sammlung verlassen', () => { if (confirm('Diese Sammlung verlassen? Du verlierst den Zugriff.')) act(async () => { const id = col.id; listen(null); await api(`/${id}/leave`, {}); go(); }); }, 'danger')].flat();
  }

  window.addEventListener('hashchange', () => { const { tab } = route(); seats = null; if (tab !== 'statistik') statPeriod = 'all'; load(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (pending.size) flush(); else if (col) load(); } });
  load();
})();
