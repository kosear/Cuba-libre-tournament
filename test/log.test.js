// Action log on a real (temporary) SQLite database: idempotency and offline conflicts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DB_FILE = path.join(os.tmpdir(), `cubalibre-test-${process.pid}.db`);
process.env.DB_PATH = DB_FILE;
const { db, migrate } = await import('../src/db.js');
const log = await import('../src/tournament.js');
const { DomainError } = await import('../src/domain/engine.js');

migrate();
const ann = db.prepare("INSERT INTO admins (username, password_hash) VALUES ('ann', 'x')").run().lastInsertRowid;
const bob = db.prepare("INSERT INTO admins (username, password_hash) VALUES ('bob', 'x')").run().lastInsertRowid;
test.after(() => {
  db.close();
  for (const f of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) fs.rmSync(f, { force: true });
});

let n = 0;
const add = (adminId, type, payload, extra = {}) => log.addAction({ clientId: `c${++n}`, type, payload, adminId, ...extra });
const fails = (code, fn) => assert.throws(fn, (e) => e instanceof DomainError && e.code === code);

test('setup and start', () => {
  add(ann, 'group.add', { id: 'A', name: 'Group A' });
  for (const p of ['a1', 'a2', 'a3', 'a4']) add(ann, 'player.add', { id: p, name: p, groupId: 'A' });
  add(ann, 'tournament.start', { seed: 7 });
  assert.equal(log.getTournamentState().phase, 'groups');
});

test('a retried action is stored once', () => {
  const m = log.getTournamentState().queue[0];
  const a = { clientId: 'retry-1', type: 'match.result', payload: { id: m, winner: 1, balls: 2 }, adminId: ann };
  assert.deepEqual(log.addAction(a), { duplicate: false });
  assert.deepEqual(log.addAction(a), { duplicate: true });
});

test('offline conflict: the same match recorded by two admins, the first one wins', () => {
  const base = log.logHead();
  const m = log.getTournamentState().queue[0];
  add(ann, 'match.result', { id: m, winner: 1, balls: 3 }, { base });
  fails('conflict', () => add(bob, 'match.result', { id: m, winner: 2, balls: 0 }, { base }));
  assert.equal(log.getTournamentState().matches[m].winner, 1);
  // The same admin may correct their own result made on the same old view.
  add(ann, 'match.result', { id: m, winner: 1, balls: 5 }, { base });
  assert.equal(log.getTournamentState().matches[m].balls, 5);
});

test('offline actions on different things do not conflict', () => {
  const base = log.logHead();
  const [m1, m2] = log.getTournamentState().queue;
  add(ann, 'match.result', { id: m1, winner: 1, balls: 0 }, { base });
  add(bob, 'match.result', { id: m2, winner: 2, balls: 1 }, { base });
  add(bob, 'player.rename', { id: 'a1', name: 'Alice' }, { base });
  assert.equal(log.getTournamentState().players.a1.name, 'Alice');
});

test('a newer view of the change is not a conflict', () => {
  const m = log.getTournamentState().queue[0];
  add(ann, 'match.result', { id: m, winner: 1, balls: 0 }, { base: log.logHead() });
  add(bob, 'match.result', { id: m, winner: 2, balls: 0 }, { base: log.logHead() });
  assert.equal(log.getTournamentState().matches[m].winner, 2);
});

test('actions made for a cancelled tournament are rejected', () => {
  const tid = log.currentTournamentId();
  log.cancelTournament(ann);
  fails('tournament_changed', () => add(bob, 'group.add', { id: 'X', name: 'X' }, { tournamentId: tid }));
  add(bob, 'group.add', { id: 'X', name: 'X' }, { tournamentId: log.currentTournamentId() });
});

test('an old action the rules no longer allow is skipped on replay, not fatal', () => {
  log.cancelTournament(ann);
  const tid = log.currentTournamentId();
  add(ann, 'group.add', { id: 'G', name: 'G' });
  // Stored directly, as if an older engine had accepted it.
  db.prepare("INSERT INTO actions (tournament_id, client_id, admin_id, type, payload) VALUES (?, 'old-1', ?, 'player.move', ?)")
    .run(tid, ann, JSON.stringify({ id: 'nobody', groupId: 'G' }));
  add(ann, 'player.add', { id: 'p1', name: 'P1', groupId: 'G' });
  assert.equal(log.getTournamentState().players.p1.name, 'P1');
});

test('undo and redo go back and forth one action at a time; a new action drops what was undone', () => {
  log.cancelTournament(ann);
  add(ann, 'group.add', { id: 'U', name: 'U' });
  add(ann, 'player.add', { id: 'u1', name: 'U1', groupId: 'U' });
  add(ann, 'player.add', { id: 'u2', name: 'U2', groupId: 'U' });
  log.undo();
  log.undo();
  assert.deepEqual(Object.keys(log.getTournamentState().players), []);
  assert.equal(log.journal().canRedo, true);
  log.redo();
  assert.deepEqual(Object.keys(log.getTournamentState().players), ['u1']);
  log.redo();
  assert.deepEqual(Object.keys(log.getTournamentState().players), ['u1', 'u2']);
  fails('nothing_to_redo', () => log.redo());
  log.undo();
  add(ann, 'player.add', { id: 'u3', name: 'U3', groupId: 'U' });
  fails('nothing_to_redo', () => log.redo());
  assert.deepEqual(Object.keys(log.getTournamentState().players), ['u1', 'u3']);
});

test('undo after «Cancel tournament» reopens it at its last step, redo cancels it again', () => {
  log.cancelTournament(ann);
  const old = log.currentTournamentId();
  add(ann, 'group.add', { id: 'R', name: 'R' });
  for (const p of ['r1', 'r2', 'r3', 'r4']) add(ann, 'player.add', { id: p, name: p, groupId: 'R' });
  add(ann, 'tournament.start', { seed: 3 });
  const m = log.getTournamentState().queue[0];
  add(ann, 'match.result', { id: m, winner: 1, balls: 2 });
  const before = structuredClone(log.getTournamentState());

  log.cancelTournament(bob);
  const fresh = log.currentTournamentId();
  assert.notEqual(fresh, old);
  assert.equal(log.getTournamentState().phase, 'setup');
  const j = log.journal();
  assert.equal(j.canUndo, true);
  assert.deepEqual(j.entries.map((e) => [e.type, e.status, e.admin]), [['tournament.cancel', 'active', 'bob']]);

  log.undo(); // the cancel
  assert.equal(log.currentTournamentId(), old);
  assert.deepEqual(log.getTournamentState(), before);
  const j2 = log.journal();
  assert.equal(j2.canRedo, true);
  assert.deepEqual([j2.entries[0].type, j2.entries[0].status], ['tournament.cancel', 'undone']);

  log.redo(); // cancelled again
  assert.equal(log.currentTournamentId(), fresh);
  assert.equal(log.getTournamentState().phase, 'setup');

  // actions of the new tournament are undone first, then the cancel; redo in the opposite order
  add(bob, 'group.add', { id: 'N', name: 'N' });
  log.undo();
  log.undo();
  assert.equal(log.currentTournamentId(), old);
  log.redo();
  assert.equal(log.currentTournamentId(), fresh);
  assert.equal(log.getTournamentState().phase, 'setup');
  assert.deepEqual(log.getTournamentState().groups.map((g) => g.id), []);
  log.redo();
  assert.deepEqual(log.getTournamentState().groups.map((g) => g.id), ['N']);
  log.undo();
  log.undo();

  // a new action on the reopened tournament drops the cancel for good
  add(ann, 'player.rename', { id: 'r1', name: 'Ray' });
  fails('nothing_to_redo', () => log.redo());
  assert.equal(log.currentTournamentId(), old);
  // an action sent for the dropped tournament is rejected
  fails('tournament_changed', () => add(bob, 'group.add', { id: 'Y', name: 'Y' }, { tournamentId: fresh }));
});

test('two cancels in a row are undone one after the other', () => {
  const first = log.currentTournamentId();
  log.cancelTournament(ann);
  const second = log.currentTournamentId();
  add(ann, 'group.add', { id: 'S', name: 'S' });
  log.cancelTournament(ann);
  const third = log.currentTournamentId();
  log.undo();
  assert.equal(log.currentTournamentId(), second);
  log.undo(); // group S
  log.undo();
  assert.equal(log.currentTournamentId(), first);
  log.redo();
  log.redo();
  log.redo();
  assert.equal(log.currentTournamentId(), third);
});

test('cancelling an empty tournament starts nothing new, only clears redo', () => {
  log.cancelTournament(ann);
  const tid = log.currentTournamentId();
  add(ann, 'group.add', { id: 'E', name: 'E' });
  log.undo();
  log.cancelTournament(ann);
  assert.equal(log.currentTournamentId(), tid);
  fails('nothing_to_redo', () => log.redo());
  log.undo(); // the cancel before it
  assert.notEqual(log.currentTournamentId(), tid);
});
