-- Fase 1b: partidas con servidor autoritativo.
-- El servidor elige las preguntas, emite cada una con su propia hora, evalúa los clics
-- y lleva la cuenta. El cliente deja de enviar puntuación y tiempos.

ALTER TABLE game_sessions ADD COLUMN question_order TEXT NOT NULL DEFAULT '[]'; -- JSON: ids de entidad, en orden
ALTER TABLE game_sessions ADD COLUMN issued_count INTEGER NOT NULL DEFAULT 0;   -- preguntas emitidas hasta ahora
ALTER TABLE game_sessions ADD COLUMN issued_at INTEGER;                          -- epoch ms de la última emitida
ALTER TABLE game_sessions ADD COLUMN finished INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0, 1));

CREATE TABLE IF NOT EXISTS game_answers (
  session_id TEXT NOT NULL,
  idx INTEGER NOT NULL,                 -- posición de la pregunta (0-based)
  entity_id TEXT NOT NULL,
  issued_at INTEGER NOT NULL,           -- cuándo la emitió el servidor
  answered_at INTEGER NOT NULL,         -- cuándo llegó la respuesta (hora del servidor)
  lng REAL,
  lat REAL,
  correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
  distance_km REAL,
  points INTEGER NOT NULL,
  timed_out INTEGER NOT NULL DEFAULT 0 CHECK (timed_out IN (0, 1)),
  suspicious INTEGER NOT NULL DEFAULT 0 CHECK (suspicious IN (0, 1)),
  -- acumulados tras esta respuesta (el servidor no depende de nada que envíe el cliente)
  score_total INTEGER NOT NULL,
  correct_total INTEGER NOT NULL,
  streak INTEGER NOT NULL,
  max_streak INTEGER NOT NULL,
  PRIMARY KEY (session_id, idx)
) WITHOUT ROWID;
