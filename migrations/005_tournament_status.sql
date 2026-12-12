-- «Cancel tournament» no longer deletes the tournament: it stays in the database with its whole action log,
-- and undo reopens it at its last step (src/tournament.js).
-- status: 'active'    — the newest active tournament is the current one; older active ones were cancelled;
--         'undone'    — the cancel that started it was undone: redo cancels the previous one again and brings it back;
--         'discarded' — undone, then a new action was made (like actions.status).
ALTER TABLE tournaments ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
