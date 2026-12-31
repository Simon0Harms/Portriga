'use strict';
/* Tests für die Messung der Spielzeit. */
const assert = require('assert');
const { tick } = require('../gameclock');

const seats = [{ id: 'a', connected: true }, { id: 'b', connected: true }];
const room = { game: null, seats, vote: null };
assert.strictEqual(tick(room, 0), 0, 'Lobby zählt nicht');
room.game = { phase: 'bidding', turnIdx: 0, players: [{ id: 'a' }, { id: 'b' }] };
assert.strictEqual(tick(room, 1000), 0);
assert.strictEqual(tick(room, 6000), 5000);
// Nicht am Zug und offline: Uhr läuft weiter
seats[1].connected = false;
assert.strictEqual(tick(room, 7000), 6000);
room.game.turnIdx = 1; room.game.phase = 'playing';
assert.strictEqual(tick(room, 8000), 7000);
// Am Zug und offline: Uhr steht bis zur Rückkehr
seats[1].connected = true;
assert.strictEqual(tick(room, 9e6), 7000);
assert.strictEqual(tick(room, 9e6 + 1000), 8000);
// Rundenende: läuft, bei Nein-Stimme angehalten
room.game.phase = 'roundEnd'; room.vote = { paused: true };
assert.strictEqual(tick(room, 9e6 + 2000), 9000);
room.vote.paused = false;
assert.strictEqual(tick(room, 2e7), 9000);
// Niemand verbunden: steht
seats.forEach(s => { s.connected = false; });
tick(room, 2e7);
seats.forEach(s => { s.connected = true; });
assert.strictEqual(tick(room, 3e7), 9000);
// Spielende: letzter Abschnitt zählt, danach steht die Uhr
room.game.phase = 'gameEnd';
assert.strictEqual(tick(room, 3e7 + 1000), 10000);
assert.strictEqual(tick(room, 4e7), 10000);
// Neues Spiel im selben Raum beginnt bei 0
room.game = { phase: 'bidding', turnIdx: 0, players: [{ id: 'a' }, { id: 'b' }] };
assert.strictEqual(tick(room, 5e7), 0);
console.log('gameclock.test.js: OK');
