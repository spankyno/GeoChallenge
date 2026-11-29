-- Sesiones de partida emitidas por el servidor (Fase 1: integridad del ranking).
-- Cada puntuación del ranking debe venir de una sesión válida, de un solo uso.
CREATE TABLE IF NOT EXISTS game_sessions (
  id TEXT PRIMARY KEY,                          -- UUID aleatorio (no adivinable)
  created_at INTEGER NOT NULL,                  -- epoch en milisegundos
  clerk_user_id TEXT,                           -- NULL = invitado
  game_mode TEXT NOT NULL CHECK (game_mode IN ('precise', 'distance')),
  difficulty INTEGER NOT NULL CHECK (difficulty BETWEEN 1 AND 5),
  themes TEXT NOT NULL,                         -- JSON ordenado
  question_count INTEGER NOT NULL CHECK (question_count BETWEEN 0 AND 100), -- 0 = infinito
  used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_game_sessions_created ON game_sessions(created_at);
