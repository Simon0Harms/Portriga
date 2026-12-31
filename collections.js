'use strict';
/* ---------------------------------------------------------------------------
 * Portriga – Sammlungen für Offline-Spiele (am Tisch gespielt, hier mitgeschrieben)
 *
 * Eine Sammlung gehört einem Konto und ist privat. Der Besitzer kann sie für weitere
 * Konten freigeben; diese dürfen Spieler anlegen, Spiele starten, Ergebnisse eintragen
 * und Spiele ins Archiv legen. Nur der Besitzer darf umbenennen, freigeben, löschen
 * sowie archivierte Spiele wieder öffnen oder entfernen.
 *
 * Spieler sind Einträge der Sammlung (keine Konten). Spiele verweisen auf Spieler-IDs,
 * Umbenennen wirkt daher auch im Archiv. Die Statistik wird aus dem Archiv berechnet und
 * nicht getrennt gespeichert – sie kann nicht vom Archiv abweichen.
 *
 * Würfelwert je Spieler und Runde: v >= 0 -> Ansage mit v Stichen getroffen (10 + 3v Punkte),
 * v < 0 -> um |v| Stiche daneben (3v Punkte), null -> noch nicht eingetragen.
 *
 * Gleichzeitiges Eintragen: jede Änderung betrifft genau ein Feld (letzte gewinnt), die
 * übrigen Browser erfahren per Server-Sent Events, dass sie neu laden sollen.
 *
 * Dateien: <dataDir>/collections/<id>.json (atomar per tmp + rename geschrieben).
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildRoundPlan, maxCardsFor, MIN_PLAYERS, MAX_PLAYERS_LIMIT } = require('./game');
const { gameRating, periodKey, PERIODS } = require('./ranking');

const LIMITS = { collections: 50, players: 200, running: 20, games: 5000, members: 50 };

const pointsFor = v => (v === null || v === undefined ? null : v >= 0 ? 10 + 3 * v : 3 * v);
const round1 = x => Math.round(x * 10) / 10;
const newId = () => crypto.randomBytes(9).toString('base64url');
const lc = s => String(s).toLowerCase();

class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new ApiError(status, msg); };

/** Punktestand je Sitz über alle Runden. */
function totals(g) {
  const t = g.players.map(() => 0);
  for (const row of g.dice) row.forEach((v, i) => { t[i] += pointsFor(v) || 0; });
  return t;
}
/** 1-basierte Nummern der Runden, in denen noch Werte fehlen. */
function missingRounds(g) {
  const out = [];
  g.dice.forEach((row, r) => { if (row.some(v => v === null)) out.push(r + 1); });
  return out;
}

/** Statistik je Spieler aus den archivierten Spielen.
 * period/key wie in der Rangliste (siehe ranking.js); ohne key der laufende Zeitraum. Es zählt der Abschluss des Spiels. */
function computeStats(c, period = 'all', key = periodKey(period)) {
  const m = new Map();
  const byCount = new Map();   // Spieleranzahl -> { games, ms }; Dauer = Anlegen bis (erster) Abschluss des Spiels
  let games = 0;
  for (const g of c.games) {
    if (g.status !== 'done') continue;
    if (period !== 'all' && periodKey(period, g.finishedAt) !== key) continue;
    games++;
    const ms = g.finishedAt - g.createdAt;
    if (ms > 0) {
      const d = byCount.get(g.players.length) || { games: 0, ms: 0 };
      d.games++; d.ms += ms; byCount.set(g.players.length, d);
    }
    const t = totals(g), top = Math.max(...t), last = Math.min(...t);
    g.players.forEach((pid, i) => {
      let s = m.get(pid);
      if (!s) m.set(pid, s = { id: pid, games: 0, wins: 0, points: 0, best: null, worst: null, rating: 0, hits: 0, rounds: 0 });
      s.games++; s.points += t[i];
      if (t[i] === top) s.wins++;            // Gleichstand an der Spitze: alle gelten als Sieger
      s.best = s.best === null ? t[i] : Math.max(s.best, t[i]);
      s.worst = s.worst === null ? t[i] : Math.min(s.worst, t[i]);
      s.rating = round1(s.rating + gameRating(t[i], last, t.length));
      for (const row of g.dice) { s.rounds++; if (row[i] >= 0) s.hits++; }
    });
  }
  const players = [...m.values()].map(s => {
    const p = c.players.find(x => x.id === s.id);
    return { id: s.id, name: p ? p.name : '?', games: s.games, wins: s.wins, rating: s.rating, best: s.best, worst: s.worst,
      avg: round1(s.points / s.games), hitRate: Math.round(100 * s.hits / s.rounds) };
  }).sort((a, b) => b.rating - a.rating || b.wins - a.wins || b.avg - a.avg || a.name.localeCompare(b.name));
  const durations = [...byCount].map(([n, d]) => ({ players: n, games: d.games, avgMs: Math.round(d.ms / d.games) }))
    .sort((a, b) => a.players - b.players);
  return { games, players, durations };
}

function createCollections(opts) {
  // accounts: { userFromReq(req), userById(id), userByName(name) }
  const o = { dataDir: path.join(__dirname, 'data'), accounts: null, log: (...a) => console.log('[collections]', ...a), ...opts };
  const DIR = path.join(o.dataDir, 'collections');
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });

  const cols = new Map();
  for (const n of fs.readdirSync(DIR)) {
    if (!n.endsWith('.json')) continue;
    try {
      const c = JSON.parse(fs.readFileSync(path.join(DIR, n), 'utf8'));
      if (c && c.id + '.json' === n) cols.set(c.id, c);
    } catch (e) { o.log(`${n} unlesbar (${e.message}) – übersprungen.`); }
  }

  const fileOf = c => path.join(DIR, c.id + '.json');
  function save(c) {
    c.rev = (c.rev || 0) + 1; c.updatedAt = Date.now();
    const tmp = fileOf(c) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
    fs.renameSync(tmp, fileOf(c));
    notify(c);
  }
  function destroy(c) {
    cols.delete(c.id);
    try { fs.unlinkSync(fileOf(c)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    dropStreams(c, () => true);
  }

  // ---- Rechte ----
  const roleOf = (c, uid) => (c.ownerId === uid ? 'owner' : c.members.includes(uid) ? 'member' : null);
  function get(id, uid, ownerOnly) {
    const c = cols.get(String(id));
    const role = c && roleOf(c, uid);
    if (!role) fail(404, 'Sammlung nicht gefunden.');   // fremde Sammlungen nicht von fehlenden unterscheidbar
    if (ownerOnly && role !== 'owner') fail(403, 'Das darf nur der Besitzer der Sammlung.');
    return c;
  }
  const gameOf = (c, gid) => c.games.find(g => g.id === gid) || fail(404, 'Spiel nicht gefunden.');
  const playerOf = (c, pid) => c.players.find(p => p.id === pid) || fail(404, 'Spieler nicht gefunden.');
  function cleanName(v, max) {
    // Steuer- und Richtungszeichen entfernen, Leerraum zusammenfassen
    const s = typeof v === 'string' ? v.replace(/[\p{Cc}\u200b-\u200f\u2028-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim() : '';
    if (!s) fail(422, 'Bitte einen Namen eingeben.');
    if (s.length > max) fail(422, `Der Name ist zu lang (max. ${max} Zeichen).`);
    return s;
  }
  function checkPlayerName(c, name, exceptId) {
    if (c.players.some(p => p.id !== exceptId && lc(p.name) === lc(name))) fail(409, `Den Spieler „${name}“ gibt es in dieser Sammlung schon.`);
  }

  // ---- Sichten ----
  const uname = id => { const u = o.accounts.userById(id); return u ? u.username : '?'; };
  function gameSummary(g) {
    return { id: g.id, status: g.status, createdAt: g.createdAt, finishedAt: g.finishedAt || null, players: g.players, totals: totals(g) };
  }
  function gameFull(g) {
    return { ...gameSummary(g), rounds: g.rounds, dice: g.dice, missing: missingRounds(g) };
  }
  function view(c, uid) {
    const used = new Set(c.games.flatMap(g => g.players));
    return {
      id: c.id, name: c.name, rev: c.rev, role: roleOf(c, uid),
      members: [c.ownerId, ...c.members].map(id => ({ id, username: uname(id), owner: id === c.ownerId, you: id === uid })),
      players: c.players.map(p => ({ id: p.id, name: p.name, hidden: !!p.hidden, used: used.has(p.id) })),
      running: c.games.filter(g => g.status === 'running').map(gameFull),
      archive: c.games.filter(g => g.status === 'done').sort((a, b) => b.finishedAt - a.finishedAt).map(gameSummary),
    };
  }
  function list(uid) {
    return [...cols.values()].filter(c => roleOf(c, uid)).map(c => ({
      id: c.id, name: c.name, role: roleOf(c, uid), owner: uname(c.ownerId), shared: c.members.length > 0,
      running: c.games.filter(g => g.status === 'running').length,
      archived: c.games.filter(g => g.status === 'done').length, updatedAt: c.updatedAt,
    })).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  // ---- Live-Abgleich (SSE) ----
  const streams = new Set(); // {res, cid, uid}
  function notify(c) { for (const s of streams) if (s.cid === c.id) s.res.write(`data: ${c.rev}\n\n`); }
  function dropStreams(c, pred) {
    for (const s of [...streams]) if (s.cid === c.id && pred(s.uid)) { streams.delete(s); s.res.write('event: gone\ndata: 1\n\n'); s.res.end(); }
  }
  const beat = setInterval(() => { for (const s of streams) s.res.write(': ping\n\n'); }, 25000);
  beat.unref();

  // ---- Konto gelöscht: Freigaben entfernen; eigene Sammlungen gehen an das erste Mitglied über ----
  function removeUser(uid) {
    for (const c of [...cols.values()]) {
      const role = roleOf(c, uid);
      if (!role) continue;
      if (role === 'member') c.members = c.members.filter(id => id !== uid);
      else if (c.members.length) c.ownerId = c.members.shift();
      else { destroy(c); continue; }
      save(c); dropStreams(c, id => id === uid);
    }
  }

  // ---- HTTP ----
  function mount(app, express, BASE) {
    const r = express.Router();
    r.use(express.json({ limit: '16kb' }));
    r.use((req, res, next) => {
      res.set('Cache-Control', 'no-store');
      // CSRF-Schutz wie in accounts.js: Origin muss zum Host passen (falls gesetzt).
      const origin = req.method !== 'GET' && req.headers.origin;
      if (origin) {
        const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        let ok = false; try { ok = new URL(origin).host === host; } catch (_) {}
        if (!ok) return res.status(403).json({ error: 'bad origin' });
      }
      const u = o.accounts.userFromReq(req);
      if (!u) return res.status(401).json({ error: 'Nicht angemeldet.' });
      req.uid = u.id; req.body = req.body || {};
      next();
    });
    const route = (method, p, fn) => r[method](p, (req, res) => {
      try { res.json(fn(req) || { ok: true }); }
      catch (e) {
        if (!(e instanceof ApiError)) o.log('Fehler:', e.stack || e.message);
        res.status(e.status || 500).json({ error: e.status ? e.message : 'Speichern fehlgeschlagen.' });
      }
    });

    route('get', '/', req => ({ collections: list(req.uid) }));
    route('post', '/', req => {
      const name = cleanName(req.body.name, 60);
      if ([...cols.values()].filter(c => c.ownerId === req.uid).length >= LIMITS.collections) fail(409, 'Du hast die maximale Anzahl an Sammlungen erreicht.');
      const c = { id: newId(), name, ownerId: req.uid, members: [], createdAt: Date.now(), players: [], games: [] };
      cols.set(c.id, c); save(c);
      return { id: c.id };
    });
    route('get', '/:id', req => view(get(req.params.id, req.uid), req.uid));
    route('get', '/:id/stats', req => {
      const c = get(req.params.id, req.uid);
      const years = [...new Set(c.games.filter(g => g.status === 'done').map(g => new Date(g.finishedAt).getFullYear()))].sort((a, b) => b - a);
      // ?period=all|year|month|week|day (laufender Zeitraum) oder ?year=JJJJ für ein bestimmtes Jahr
      const year = /^\d{4}$/.test(req.query.year) ? String(req.query.year) : null;
      const period = year ? 'year' : PERIODS.includes(req.query.period) ? req.query.period : 'all';
      const key = year || periodKey(period);
      return { years, thisYear: Number(periodKey('year')), period, key, ...computeStats(c, period, key) };
    });
    r.get('/:id/events', (req, res) => {
      let c; try { c = get(req.params.id, req.uid); } catch (e) { return res.status(e.status).json({ error: e.message }); }
      res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 3000\ndata: ${c.rev}\n\n`);
      const s = { res, cid: c.id, uid: req.uid };
      streams.add(s);
      req.on('close', () => streams.delete(s));
    });

    // Verwaltung (nur Besitzer)
    route('post', '/:id/rename', req => { const c = get(req.params.id, req.uid, true); c.name = cleanName(req.body.name, 60); save(c); });
    route('post', '/:id/delete', req => destroy(get(req.params.id, req.uid, true)));
    route('post', '/:id/share', req => {
      const c = get(req.params.id, req.uid, true);
      const u = o.accounts.userByName(cleanName(req.body.username, 60)) || fail(404, 'Es gibt kein Konto mit diesem Benutzernamen.');
      if (roleOf(c, u.id)) fail(409, 'Dieser Benutzer hat bereits Zugriff.');
      if (c.members.length >= LIMITS.members) fail(409, 'Maximale Anzahl an Freigaben erreicht.');
      c.members.push(u.id); save(c);
    });
    route('post', '/:id/unshare', req => {
      const c = get(req.params.id, req.uid, true);
      if (!c.members.includes(req.body.userId)) fail(404, 'Dieser Benutzer hat keinen Zugriff.');
      c.members = c.members.filter(id => id !== req.body.userId); save(c); dropStreams(c, id => id === req.body.userId);
    });
    route('post', '/:id/leave', req => {
      const c = get(req.params.id, req.uid);
      if (c.ownerId === req.uid) fail(409, 'Der Besitzer kann die Sammlung nicht verlassen, nur löschen.');
      c.members = c.members.filter(id => id !== req.uid); save(c); dropStreams(c, id => id === req.uid);
    });

    // Spieler
    route('post', '/:id/players', req => {
      const c = get(req.params.id, req.uid), name = cleanName(req.body.name, 30);
      checkPlayerName(c, name);
      if (c.players.length >= LIMITS.players) fail(409, 'Maximale Anzahl an Spielern erreicht.');
      const p = { id: newId(), name }; c.players.push(p); save(c);
      return { id: p.id };
    });
    route('post', '/:id/players/:pid', req => {
      const c = get(req.params.id, req.uid), p = playerOf(c, req.params.pid);
      if (req.body.name !== undefined) { const n = cleanName(req.body.name, 30); checkPlayerName(c, n, p.id); p.name = n; }
      if (typeof req.body.hidden === 'boolean') p.hidden = req.body.hidden;
      save(c);
    });
    route('post', '/:id/players/:pid/delete', req => {
      const c = get(req.params.id, req.uid), p = playerOf(c, req.params.pid);
      if (c.games.some(g => g.players.includes(p.id))) fail(409, 'Der Spieler kommt in Spielen vor und kann nur ausgeblendet werden.');
      c.players = c.players.filter(x => x !== p); save(c);
    });

    // Spiele
    route('post', '/:id/games', req => {
      const c = get(req.params.id, req.uid), ids = req.body.players;
      if (!Array.isArray(ids) || ids.length < MIN_PLAYERS || ids.length > MAX_PLAYERS_LIMIT) fail(422, `Spieleranzahl muss ${MIN_PLAYERS}–${MAX_PLAYERS_LIMIT} betragen.`);
      if (new Set(ids).size !== ids.length) fail(422, 'Jeder Spieler darf nur einmal vorkommen.');
      ids.forEach(id => playerOf(c, id));
      if (c.games.filter(g => g.status === 'running').length >= LIMITS.running) fail(409, 'Zu viele laufende Spiele – bitte erst eines abschließen.');
      if (c.games.length >= LIMITS.games) fail(409, 'Das Archiv dieser Sammlung ist voll.');
      const rounds = buildRoundPlan(ids.length);
      const g = { id: newId(), status: 'running', createdAt: Date.now(), players: ids, rounds, dice: rounds.map(() => ids.map(() => null)) };
      c.games.push(g); save(c);
      return { id: g.id };
    });
    route('get', '/:id/games/:gid', req => gameFull(gameOf(get(req.params.id, req.uid), req.params.gid)));
    route('post', '/:id/games/:gid/dice', req => {
      const c = get(req.params.id, req.uid), g = gameOf(c, req.params.gid);
      const { round, seat, value } = req.body;
      if (g.status !== 'running') fail(409, 'Dieses Spiel ist bereits abgeschlossen.');
      if (!Number.isInteger(round) || !g.rounds[round] || !Number.isInteger(seat) || seat < 0 || seat >= g.players.length) fail(422, 'Ungültige Runde oder ungültiger Spieler.');
      const cards = g.rounds[round];
      if (value !== null && (!Number.isInteger(value) || Math.abs(value) > cards)) fail(422, `Der Würfelwert muss zwischen −${cards} und ${cards} liegen.`);
      if (g.dice[round][seat] !== value) { g.dice[round][seat] = value; save(c); }
    });
    route('post', '/:id/games/:gid/finish', req => {
      const c = get(req.params.id, req.uid), g = gameOf(c, req.params.gid);
      if (g.status !== 'running') return;       // zwei Geräte gleichzeitig: nur einmal archivieren
      const miss = missingRounds(g);
      if (miss.length) fail(422, `Es fehlen noch Werte in Runde ${miss.slice(0, 5).join(', ')}${miss.length > 5 ? ' …' : ''}.`);
      g.status = 'done'; g.finishedAt = g.finishedAt || Date.now(); save(c);
    });
    route('post', '/:id/games/:gid/reopen', req => {
      const c = get(req.params.id, req.uid, true), g = gameOf(c, req.params.gid);
      if (g.status !== 'done') return;
      g.status = 'running'; save(c);            // finishedAt bleibt: Korrektur verschiebt das Spieldatum nicht
    });
    route('post', '/:id/games/:gid/delete', req => {
      const c = get(req.params.id, req.uid), g = gameOf(c, req.params.gid);
      // finishedAt gesetzt = war schon einmal im Archiv -> auch nach dem Wiederöffnen nur durch den Besitzer
      if (g.finishedAt && c.ownerId !== req.uid) fail(403, 'Das darf nur der Besitzer der Sammlung.');
      c.games = c.games.filter(x => x !== g); save(c);
    });

    if (BASE) app.use(BASE + '/api/collections', r);
    app.use('/api/collections', r);
  }

  return { mount, removeUser, dir: DIR };
}

module.exports = { createCollections, computeStats, pointsFor };
