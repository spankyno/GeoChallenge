/**
 * Cliente de POST /api/game (servidor autoritativo, Fase 1b).
 * El cliente solo envía el clic; el servidor mide el tiempo, evalúa y puntúa.
 */

export type GameAction = 'next' | 'answer' | 'finish';

export type GameCallResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; message: string; /** fallo de red (sin respuesta) */ network: boolean };

export interface NextResponse {
  done: boolean;
  index?: number;
  entity_id?: string;
  total?: number;
}

export interface FinishResponse {
  finished: boolean;
  total: number;
  correct: number;
  score: number;
  eligible: boolean;
  reason: string | null;
}

export async function gameCall<T = unknown>(
  sessionId: string,
  action: GameAction,
  extra: Record<string, unknown> = {},
): Promise<GameCallResult<T>> {
  try {
    const res = await fetch('/api/game', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, action, ...extra }),
    });
    let data: any = null;
    try { data = await res.json(); } catch { /* respuesta no JSON */ }
    if (!res.ok) return { ok: false, status: res.status, message: data?.error || `HTTP ${res.status}`, network: false };
    if (data === null) return { ok: false, status: res.status, message: 'Respuesta inválida del servidor', network: false };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, message: 'Sin conexión con el servidor', network: true };
  }
}
