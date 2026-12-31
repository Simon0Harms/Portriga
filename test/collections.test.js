'use strict';
/* Tests für Sammlungen (Offline-Spiele): Rechte, gemeinsames Eintragen, Archiv, Statistik. */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const http = require('http');
const express = require('express');
const { createCollections, computeStats } = require('../collections');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portriga-col-'));
const users = [{ id: 1, username: 'Anna' }, { id: 2, username: 'Ben' }, { id: 3, username: 'Cem' }];
const accounts = {
  userFromReq: r => users.find(u => String(u.id) === r.headers['x-user']) || null,
  userById: id => users.find(u => u.id === id) || null,
  userByName: n => users.find(u => u.username.toLowerCase() === n.toLowerCase()) || null,
};
const open = () => createCollections({ dataDir, accounts, log: () => {} });

(async () => {
  const app = express(), col = open();
  col.mount(app, express, '/portriga');
  const srv = http.createServer(app); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/portriga/api/collections`;
  const call = async (uid, p, body, headers = {}) => {
    const r = await fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...(uid ? { 'x-user': String(uid) } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { s: r.status, j: await r.json() };
  };
  const ok = async (...a) => { const r = await call(...a); assert.strictEqual(r.s, 200, JSON.stringify(r)); return r.j; };
  const no = async (st, ...a) => assert.strictEqual((await call(...a)).s, st, JSON.stringify(a));

  await no(401, null, '/');
  await no(403, 1, '/', { name: 'x' }, { Origin: 'https://evil.example' });
  await no(422, 1, '/', { name: '  ' });
  const c = '/' + (await ok(1, '/', { name: 'Familie' })).id;
  await ok(1, '/', { name: 'Verein' });
  assert.strictEqual((await ok(1, '/')).collections.length, 2);

  // privat, bis freigegeben
  assert.strictEqual((await ok(2, '/')).collections.length, 0);
  await no(404, 2, c); await no(404, 2, c + '/events'); await no(404, 2, c + '/players', { name: 'X' });
  await no(404, 1, c + '/share', { username: 'Niemand' });
  await ok(1, c + '/share', { username: 'ben' });
  await no(409, 1, c + '/share', { username: 'Ben' });
  await no(403, 2, c + '/share', { username: 'Cem' }); await no(403, 2, c + '/delete', {}); await no(403, 2, c + '/rename', { name: 'x' });

  // Spieler
  const a = (await ok(1, c + '/players', { name: 'Oma' })).id, b = (await ok(2, c + '/players', { name: 'Opa' })).id;
  await no(409, 2, c + '/players', { name: 'oma' });
  const x = (await ok(1, c + '/players', { name: 'Vertippt' })).id; await ok(1, c + `/players/${x}/delete`, {});

  // Spiel
  await no(422, 1, c + '/games', { players: [a] }); await no(422, 1, c + '/games', { players: [a, a] }); await no(404, 1, c + '/games', { players: [a, 'fremd'] });
  const g = c + '/games/' + (await ok(1, c + '/games', { players: [a, b] })).id;
  let v = await ok(2, g);
  assert.deepStrictEqual(v.rounds, [1, 2, 3, 4, 5, 6, 7, 8, 8, 7, 6, 5, 4, 3, 2, 1]);
  await no(422, 1, g + '/dice', { round: 0, seat: 0, value: 2 }); await no(422, 1, g + '/dice', { round: 0, seat: 0, value: -2 });
  await no(422, 1, g + '/dice', { round: 0, seat: 0, value: 0.5 }); await no(422, 1, g + '/dice', { round: 99, seat: 0, value: 0 });
  await no(422, 1, g + '/dice', { round: 0, seat: '__proto__', value: 0 }); await no(422, 1, g + '/dice', { round: 0, seat: 0 });
  await no(404, 3, g + '/dice', { round: 0, seat: 0, value: 0 });

  // Live-Abgleich: Ben hört mit, Anna trägt ein
  const ac = new AbortController();
  const es = await fetch(base + c + '/events', { headers: { 'x-user': '2' }, signal: ac.signal });
  const rd = es.body.getReader(), dec = new TextDecoder();
  assert.match(dec.decode((await rd.read()).value), /data: \d+/);
  await ok(1, g + '/dice', { round: 0, seat: 0, value: 1 });
  assert.match(dec.decode((await rd.read()).value), /^data: \d+/);

  // beide tragen gleichzeitig ein, nichts geht verloren
  await no(422, 1, g + '/finish', {});
  const jobs = [];
  v.rounds.forEach((_, r) => { jobs.push(ok(1, g + '/dice', { round: r, seat: 0, value: r === 0 ? 1 : 0 }), ok(2, g + '/dice', { round: r, seat: 1, value: -1 })); });
  await Promise.all(jobs);
  v = await ok(1, g);
  assert.deepStrictEqual(v.missing, []); assert.deepStrictEqual(v.totals, [163, -48]);
  assert.strictEqual((await ok(1, c + '/stats')).games, 0, 'laufende Spiele zählen nicht');
  await Promise.all([ok(1, g + '/finish', {}), ok(2, g + '/finish', {})]);
  await no(409, 1, g + '/dice', { round: 0, seat: 0, value: 0 });

  let s = await ok(2, c + '/stats');
  assert.strictEqual(s.games, 1);
  assert.deepStrictEqual(s.players.map(p => [p.name, p.games, p.wins, p.avg, p.best, p.worst, p.hitRate, p.rating]), [['Oma', 1, 1, 163, 163, 163, 100, 42.2], ['Opa', 1, 0, -48, -48, -48, 0, 0]]);
  assert.strictEqual((await ok(2, c + '/stats?year=1999')).games, 0);
  assert.strictEqual((await ok(2, c + '/stats?year=' + new Date().getFullYear())).games, 1);
  for (const p of ['all', 'year', 'month', 'week', 'day']) {
    const r = await ok(2, c + '/stats?period=' + p);
    assert.strictEqual(r.period, p); assert.strictEqual(r.games, 1, p);
  }
  assert.strictEqual((await ok(2, c + '/stats?period=quatsch')).period, 'all');
  // Zeitraumgrenzen: Do 31.12.2026, Fr 01.01.2027 (gleiche ISO-Woche), Mo 04.01.2027
  {
    const at = (...d) => ({ status: 'done', finishedAt: new Date(...d).getTime(), players: ['x', 'y'], dice: [[1, -1]] });
    const cc = { players: [], games: [at(2026, 11, 31, 23, 59), at(2027, 0, 1, 0, 0), at(2027, 0, 4, 12)] };
    const n = (p, k) => computeStats(cc, p, k).games;
    assert.deepStrictEqual([n('all'), n('year', '2026'), n('year', '2027'), n('month', '2026-12'), n('month', '2027-01'),
      n('week', '2026-W53'), n('week', '2027-W01'), n('day', '2026-12-31'), n('day', '2027-01-01'), n('day', '2027-01-02')], [3, 1, 2, 1, 2, 2, 1, 1, 1, 0]);
  }

  // Spieldauer je Spieleranzahl: Anlegen bis Abschluss, nur abgeschlossene Spiele des Zeitraums
  {
    const t0 = new Date(2026, 5, 1, 20).getTime(), min = 6e4;
    const gm = (n, dur, extra) => ({ status: 'done', createdAt: t0, finishedAt: t0 + dur * min, players: [...'abcd'].slice(0, n), dice: [Array(n).fill(0)], ...extra });
    const cc = { players: [], games: [gm(4, 90), gm(2, 20), gm(2, 40), gm(3, 0), gm(2, 999, { status: 'running' })] };
    const want = [{ players: 2, games: 2, avgMs: 30 * min }, { players: 4, games: 1, avgMs: 90 * min }];
    assert.deepStrictEqual(computeStats(cc).durations, want);
    assert.deepStrictEqual(computeStats(cc, 'day', '2026-06-01').durations, want);
    assert.deepStrictEqual(computeStats(cc, 'day', '2026-06-02').durations, []);
  }

  // Umbenennen wirkt im Archiv; benutzte Spieler nicht löschbar
  await ok(1, c + '/players/' + a, { name: 'Omi' }); await no(409, 1, c + `/players/${a}/delete`, {});
  assert.strictEqual((await ok(1, c + '/stats')).players[0].name, 'Omi');

  // Korrektur nur durch den Besitzer
  await no(403, 2, g + '/reopen', {}); await no(403, 2, g + '/delete', {});
  const fin = (await ok(1, g)).finishedAt;
  await ok(1, g + '/reopen', {}); await no(403, 2, g + '/delete', {});
  await ok(2, g + '/dice', { round: 0, seat: 0, value: -1 }); await ok(2, g + '/finish', {});
  v = await ok(1, g); assert.strictEqual(v.totals[0], 147); assert.strictEqual(v.finishedAt, fin);

  // Neustart: alles noch da
  const app2 = express(); open().mount(app2, express, '');
  const srv2 = http.createServer(app2); await new Promise(r => srv2.listen(0, '127.0.0.1', r));
  const again = await (await fetch(`http://127.0.0.1:${srv2.address().port}/api/collections${c}`, { headers: { 'x-user': '2' } })).json();
  assert.strictEqual(again.archive.length, 1); srv2.close();

  // Freigabe entziehen beendet auch den Live-Kanal
  await ok(1, c + '/unshare', { userId: 2 }); await no(404, 2, c);
  let rest = ''; for (;;) { const r = await rd.read(); if (r.done) break; rest += dec.decode(r.value); }
  assert.match(rest, /event: gone/);

  // Konto gelöscht: geteilte Sammlung geht über, private verschwindet
  await ok(1, c + '/share', { username: 'Cem' }); await no(409, 1, c + '/leave', {});
  col.removeUser(1);
  assert.strictEqual((await ok(3, c)).role, 'owner');
  assert.strictEqual(fs.readdirSync(col.dir).length, 1);
  await ok(3, c + '/delete', {}); assert.strictEqual(fs.readdirSync(col.dir).length, 0);

  srv.close(); srv.closeAllConnections();
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log('collections.test.js: OK');
})().catch(e => { console.error(e); process.exit(1); });
