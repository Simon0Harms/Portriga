'use strict';
/* Spielzeit eines Raums messen (für die durchschnittliche Spieldauer der Rangliste).
 * tick(room) bei jeder Zustandsänderung aufrufen. Die Uhr läuft vom Spielstart bis zum Spielende und
 * steht, solange nicht gespielt werden kann: wer an der Reihe ist, ist offline, niemand ist verbunden,
 * oder die Abstimmung zur nächsten Runde ist durch eine Nein-Stimme angehalten (Pause). */
function isRunning(room) {
  const g = room.game;
  if (!g || g.phase === 'gameEnd' || g.phase === 'lobby') return false;
  if (!room.seats.some(s => !s.bot && s.connected)) return false;
  if (g.phase === 'roundEnd') return !(room.vote && room.vote.paused);
  const cur = g.players[g.turnIdx];
  const seat = cur && room.seats.find(s => s.id === cur.id);
  return !seat || !!seat.bot || !!seat.connected;
}

/** Zeit seit dem letzten Aufruf verbuchen; liefert die bisherige Spielzeit in ms. */
function tick(room, now = Date.now()) {
  if (!room.game) return 0;
  if (!room.clock || room.clock.game !== room.game) room.clock = { game: room.game, ms: 0, since: null };
  const c = room.clock;
  if (c.since !== null) c.ms += Math.max(0, now - c.since);
  c.since = isRunning(room) ? now : null;
  return c.ms;
}

module.exports = { tick, isRunning };
