import type { Question, AnswerResult, GameScore, GameConfig } from '../types/geo';
import { THEMES } from '../types/geo';
import { QuestionTimer, QUESTION_TIME_SEC } from './QuestionTimer';

interface QuestionPanelProps {
  question: Question | null;
  result: AnswerResult | null;
  score: GameScore;
  config: GameConfig;
  questionIndex: number;
  totalQuestions: number;
  /** Aviso informativo de la ronda (se muestra en la primera pregunta) */
  notice?: string | null;
  timerActive: boolean;
  onTimeout: () => void;
  onNext: () => void;
  /** Esperando al servidor para emitir la siguiente pregunta */
  nextBusy?: boolean;
  nextError?: string | null;
  onQuit: () => void;
}

export function QuestionPanel({
  question,
  result,
  score,
  config,
  questionIndex,
  totalQuestions,
  notice,
  timerActive,
  onTimeout,
  onNext,
  nextBusy = false,
  nextError = null,
  onQuit,
}: QuestionPanelProps) {
  if (!question) return null;

  const theme = THEMES[question.entity.theme];

  return (
    <div className="bg-white/95 backdrop-blur rounded-xl shadow-lg p-4 max-w-sm w-full space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex gap-3 text-sm">
          <span className="font-semibold text-green-700">✓ {score.correct}</span>
          <span className="text-slate-500">
            {score.total > 0 ? `${Math.round((score.correct / score.total) * 100)}%` : '—'}
          </span>
          <span className="text-amber-700 font-medium">🔥 {score.streak}</span>
        </div>
        <div className="text-slate-600 font-medium text-sm">{score.points} pts</div>
      </div>

      {/* Temporizador 15s */}
      <div className="flex items-center justify-between">
        <QuestionTimer
          active={timerActive && !result}
          paused={!!result}
          seconds={QUESTION_TIME_SEC}
          onTimeout={onTimeout}
        />
        <div className="text-xs text-slate-600 text-right">
          <div>
            {totalQuestions > 0
              ? `Pregunta ${questionIndex + 1} / ${totalQuestions}`
              : `Pregunta ${questionIndex + 1}`}
          </div>
          <div>{config.scoreMode === 'precise' ? 'Modo preciso' : 'Modo distancia'}</div>
        </div>
      </div>

      {notice && questionIndex === 0 && (
        <div className="text-xs text-sky-800 bg-sky-50 border border-sky-200 rounded-lg px-2 py-1.5">
          {notice}
        </div>
      )}

      {score.timedOut && (
        <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5">
          Tiempo agotado en al menos una pregunta: no podrás guardar el récord.
        </div>
      )}

      {!result && (
        <div className="py-1 space-y-2">
          <p className="text-lg font-semibold text-slate-800 leading-snug">{question.prompt}</p>
          <p className="text-xs text-slate-600">{theme?.label} · Haz clic en el mapa</p>
        </div>
      )}

      {result && (
        <div
          className={`rounded-lg p-3 ${
            result.correct
              ? 'bg-green-50 border border-green-200'
              : 'bg-red-50 border border-red-200'
          }`}
        >
          <div className="font-semibold text-lg">
            {result.timedOut
              ? '¡Tiempo agotado!'
              : result.scoreMode === 'distance'
                ? result.pointsEarned > 0
                  ? `+${result.pointsEarned} pts`
                  : '0 pts'
                : result.correct
                  ? '¡Correcto!'
                  : 'Incorrecto'}
            {result.scoreMode === 'precise' && result.correct && result.pointsEarned > 0 && (
              <span className="text-sm font-normal text-slate-600 ml-2">
                +{result.pointsEarned} pts
              </span>
            )}
          </div>
          <div className="text-sm mt-1 text-slate-700">
            <strong>{result.entity.name}</strong>
            {result.entity.parentName && (
              <span className="text-slate-500"> · {result.entity.parentName}</span>
            )}
            {result.entity.subtype && (
              <span className="text-slate-500"> · {result.entity.subtype}</span>
            )}
          </div>
          {result.distanceKm != null && (
            <div className="text-xs text-slate-600 mt-1">
              Distancia: <strong>{result.distanceKm.toFixed(1)} km</strong>
            </div>
          )}
          <button
            type="button"
            onClick={onNext}
            disabled={nextBusy}
            className="mt-3 w-full py-2 rounded-lg bg-slate-800 text-white text-sm font-medium hover:bg-slate-900 transition disabled:opacity-60"
          >
            {nextBusy ? 'Cargando…' : nextError ? 'Reintentar →' : 'Siguiente →'}
          </button>
          {nextError && <p className="mt-2 text-xs text-red-600">{nextError}</p>}
        </div>
      )}

      <button
        type="button"
        onClick={onQuit}
        className="text-xs text-slate-600 hover:text-slate-800 underline"
      >
        Terminar partida
      </button>
    </div>
  );
}
