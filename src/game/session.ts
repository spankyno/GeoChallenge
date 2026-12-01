/**
 * Sesión de partida del lado del cliente.
 *
 *  - `server`: el servidor elige las preguntas, las emite una a una y puntúa los clics.
 *    El cliente sigue evaluando en local para dar feedback instantáneo, y envía cada clic
 *    en segundo plano (cola ordenada, con reintentos). Solo cuenta lo que contó el servidor.
 *  - `local`: solo para `vite dev` sin Functions (sin ranking).
 */
import { gameCall, type FinishResponse, type NextResponse } from '../api/game';
import type { GameConfig, GeoEntity, Question } from '../types/geo';
import { buildPrompt, generateQuestions } from './engine';

export class SessionError extends Error {
  constructor(message: string, readonly network = false) {
    super(message);
  }
}

export interface GameSession {
  readonly kind: 'server' | 'local';
  readonly sessionId: string | null;
  /** Nº de preguntas de la ronda (0 = infinito) */
  readonly total: number;
  /** Pide la pregunta `index`. null = no hay más. Lanza SessionError si falla (se puede reintentar). */
  nextQuestion(index: number): Promise<Question | null>;
  reportAnswer(index: number, lng: number, lat: number): void;
  reportTimeout(index: number): void;
  /** Cierra la partida en el servidor. true = cerrada. Se puede reintentar si falla. */
  finish(): Promise<boolean>;
  /** false si alguna respuesta no pudo registrarse en el servidor */
  isVerified(): boolean;
}

const DEFAULT_RETRY_DELAYS_MS = [300, 900];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ServerSessionOptions {
  sessionId: string;
  total: number;
  entities: GeoEntity[];
  retryDelaysMs?: number[];
}

export function createServerSession({ sessionId, total, entities, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS }: ServerSessionOptions): GameSession {
  const byId = new Map(entities.map((e) => [e.id, e]));
  let verified = true;
  let chain: Promise<void> = Promise.resolve(); // las respuestas viajan en orden
  let finishing: Promise<boolean> | null = null;

  /** Reintenta fallos de red y 5xx; los 4xx (conflicto, datos) no se reintentan. */
  async function call<T>(action: 'next' | 'answer' | 'finish', extra: Record<string, unknown> = {}) {
    for (let attempt = 0; ; attempt++) {
      const r = await gameCall<T>(sessionId, action, extra);
      if (r.ok) return r;
      const retryable = r.network || r.status >= 500;
      if (!retryable || attempt >= retryDelaysMs.length) return r;
      await sleep(retryDelaysMs[attempt]);
    }
  }
  const enqueue = (extra: Record<string, unknown>) => {
    chain = chain.then(async () => {
      const r = await call('answer', extra);
      if (!r.ok) verified = false;
    });
  };

  return {
    kind: 'server',
    sessionId,
    total,
    async nextQuestion(index) {
      await chain; // la respuesta anterior debe haber llegado antes de pedir otra pregunta
      const r = await call<NextResponse>('next', { index });
      if (!r.ok) throw new SessionError(r.message, r.network);
      if (r.data.done) return null;
      const entity = r.data.entity_id ? byId.get(r.data.entity_id) : undefined;
      if (!entity) {
        throw new SessionError('Los datos del juego no coinciden con los del servidor. Recarga la página e inténtalo de nuevo.');
      }
      return { id: `q-${index}`, entity, prompt: buildPrompt(entity) };
    },
    reportAnswer: (index, lng, lat) => enqueue({ index, lng, lat }),
    reportTimeout: (index) => enqueue({ index, timed_out: true }),
    finish() {
      if (!finishing) {
        finishing = (async () => {
          await chain;
          const r = await call<FinishResponse>('finish');
          if (!r.ok) finishing = null; // permite reintentar al guardar
          return r.ok;
        })();
      }
      return finishing;
    },
    isVerified: () => verified,
  };
}

/** Sesión sin servidor (solo desarrollo): preguntas generadas en el navegador, sin ranking. */
export function createLocalSession(entities: GeoEntity[], config: GameConfig): GameSession {
  const questions: Question[] = generateQuestions(entities, config.questionCount);
  return {
    kind: 'local',
    sessionId: null,
    total: config.questionCount > 0 ? questions.length : 0,
    async nextQuestion(index) {
      if (config.questionCount > 0 && index >= questions.length) return null;
      while (index >= questions.length && entities.length > 0) {
        const used = new Set(questions.map((q) => q.entity.id));
        questions.push(...generateQuestions(entities, 5, used));
      }
      return questions[index] ?? null;
    },
    reportAnswer() {},
    reportTimeout() {},
    finish: async () => false,
    isVerified: () => false,
  };
}
