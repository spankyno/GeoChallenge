import { lazy, Suspense, useState, useCallback, useMemo } from 'react';
import { useAuth, useUser } from '@clerk/react';
import { SetupPanel } from './components/SetupPanel';
import { QuestionPanel } from './components/QuestionPanel';
import { SummaryPanel } from './components/SummaryPanel';
import { AuthBar, AuthBarDisabled } from './components/AuthBar';
import { Confetti } from './components/Confetti';
import { LeaderboardModal } from './components/LeaderboardModal';
import { Footer } from './components/Footer';

// maplibre-gl es el grueso del bundle: se descarga en un chunk aparte mientras se pinta la interfaz
const MapView = lazy(() => import('./components/MapView').then((m) => ({ default: m.MapView })));
import { AboutPage } from './components/AboutPage';
import { PrivacyPage } from './components/PrivacyPage';
import type { GameConfig, Question, AnswerResult, GameScore, GeoEntity } from './types/geo';
import {
  createInitialScore,
  loadEntitiesForThemes,
  processAnswer,
} from './game/engine';
import { getEntityCenter } from './game/geometry';
import { ANON_DAILY_LIMIT, getAnonymousPlaysRemaining, recordAnonymousPlay } from './lib/playLimit';
import { startGameSession } from './api/scores';
import { SessionError, createLocalSession, createServerSession, type GameSession } from './game/session';

type Phase = 'setup' | 'loading' | 'playing' | 'feedback' | 'summary';
type Page = 'game' | 'about' | 'privacy';

const HAS_CLERK = Boolean(import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);

const DEFAULT_CONFIG: GameConfig = {
  themes: ['countries'],
  difficulty: 2,
  questionCount: 5,
  scoreMode: 'precise',
};

export default function App() {
  if (HAS_CLERK) return <AppWithClerk />;
  return <AppCore isSignedIn={false} displayName={null} />;
}

function AppWithClerk() {
  const { isSignedIn, user } = useUser();
  const { getToken } = useAuth();
  const displayName =
    user?.fullName ||
    user?.username ||
    user?.primaryEmailAddress?.emailAddress?.split('@')[0] ||
    null;
  return (
    <AppCore
      isSignedIn={!!isSignedIn}
      displayName={displayName}
      getAuthToken={getToken}
    />
  );
}

interface AppCoreProps {
  isSignedIn: boolean;
  displayName: string | null;
  getAuthToken?: () => Promise<string | null>;
}

function AppCore({ isSignedIn, displayName, getAuthToken }: AppCoreProps) {
  const [phase, setPhase] = useState<Phase>('setup');
  const [config, setConfig] = useState<GameConfig>(DEFAULT_CONFIG);
  const [entities, setEntities] = useState<GeoEntity[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [score, setScore] = useState<GameScore>(createInitialScore());
  const [result, setResult] = useState<AnswerResult | null>(null);
  const [clickedLngLat, setClickedLngLat] = useState<[number, number] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mapResetToken, setMapResetToken] = useState(0);
  const [showConfetti, setShowConfetti] = useState(false);
  const [showLeaderboard, setShowLeaderboard] = useState(false);
  const [page, setPage] = useState<Page>('game');
  const [countryOutlines, setCountryOutlines] = useState<GeoEntity[]>([]);
  const [limitMsg, setLimitMsg] = useState<string | null>(null);
  const [roundNotice, setRoundNotice] = useState<string | null>(null);
  // Sesión de partida: el servidor elige las preguntas, mide el tiempo y puntúa los clics
  const [session, setSession] = useState<GameSession | null>(null);
  const [advancing, setAdvancing] = useState(false);
  const [nextError, setNextError] = useState<string | null>(null);

  const currentQuestion = questions[currentIndex] ?? null;

  const startGame = useCallback(async () => {
    setLoadError(null);
    setLimitMsg(null);


    setPhase('loading');

    try {
      const loaded = await loadEntitiesForThemes(config.themes);
      if (loaded.length === 0) {
        setLoadError('No se encontraron entidades para las temáticas seleccionadas.');
        setPhase('setup');
        return;
      }
      // Capa auxiliar de países en modo ríos
      if (config.themes.includes('rivers')) {
        try {
          const countries = await loadEntitiesForThemes(['countries']);
          setCountryOutlines(countries);
        } catch {
          setCountryOutlines([]);
        }
      } else {
        setCountryOutlines([]);
      }
      // El servidor abre la partida: aplica el límite de invitado (D1), elige las preguntas y emite el session_id
      let authToken: string | undefined;
      if (isSignedIn) {
        authToken = (await getAuthToken?.()) ?? undefined;
        if (!authToken) {
          setLoadError('No se pudo verificar tu sesión. Cierra sesión y vuelve a entrar.');
          setPhase('setup');
          return;
        }
      }
      const started = await startGameSession(config, authToken);
      if (!started.allowed) {
        setLimitMsg(
          started.message ||
            `Has alcanzado el límite de ${ANON_DAILY_LIMIT} partidas diarias como invitado. Regístrate para jugar sin límite.`
        );
        setPhase('setup');
        return;
      }
      // Solo para reflejar el contador visual local; el límite real ya se ha aplicado en D1.
      if (!isSignedIn) recordAnonymousPlay();

      let sess: GameSession;
      if (started.sessionId) {
        sess = createServerSession({ sessionId: started.sessionId, total: started.total ?? 0, entities: loaded });
      } else if (import.meta.env.DEV) {
        sess = createLocalSession(loaded, config); // `vite dev` sin Functions: se juega sin ranking
      } else {
        setLoadError('El servidor no abrió la partida. Inténtalo de nuevo.');
        setPhase('setup');
        return;
      }
      const first = await sess.nextQuestion(0);
      if (!first) {
        setLoadError('No hay preguntas para las temáticas seleccionadas.');
        setPhase('setup');
        return;
      }
      // Si hay menos elementos que preguntas pedidas, la ronda se acorta (y se avisa)
      setRoundNotice(
        config.questionCount > 0 && sess.total > 0 && sess.total < config.questionCount
          ? `Solo hay ${sess.total} elementos para esta selección: la ronda tendrá ${sess.total} preguntas en lugar de ${config.questionCount}.`
          : null
      );
      setSession(sess);
      setEntities(loaded);
      setQuestions([first]);
      setCurrentIndex(0);
      setScore(createInitialScore());
      setResult(null);
      setClickedLngLat(null);
      setNextError(null);
      setMapResetToken((n) => n + 1);

      setPhase('playing');
    } catch (err) {
      console.error(err);
      setLoadError(err instanceof SessionError ? err.message : 'Error al cargar los datos geográficos.');
      setPhase('setup');
    }
  }, [config, isSignedIn, getAuthToken]);

  const handleMapClick = useCallback(
    (lng: number, lat: number) => {
      if (phase !== 'playing' || !currentQuestion) return;
      // Feedback instantáneo en local; el servidor re-evalúa el mismo clic y es quien cuenta
      session?.reportAnswer(currentIndex, lng, lat);

      const { result: res, newScore } = processAnswer(
        currentQuestion,
        lng,
        lat,
        config,
        score
      );
      setResult(res);
      setScore(newScore);
      setClickedLngLat([lng, lat]);
      setShowConfetti(!!res.correct);
      setPhase('feedback');
    },
[phase, currentQuestion, config, score, session, currentIndex]
  );


  const handleTimeout = useCallback(() => {
    if (phase !== 'playing' || !currentQuestion) return;
    session?.reportTimeout(currentIndex);
    const center = getEntityCenter(currentQuestion.entity.geometry);
    const newScore = {
      ...score,
      total: score.total + 1,
      streak: 0,
      timedOut: true,
    };
    setScore(newScore);
    setResult({
      correct: false,
      pointsEarned: 0,
      clickedLngLat: center,
      entity: currentQuestion.entity,
      scoreMode: config.scoreMode,
      timedOut: true,
    });
    // Sin clic del jugador: el mapa resalta la respuesta y no pinta marcador de clic
    setClickedLngLat(null);
    setShowConfetti(false);
    setPhase('feedback');
  }, [phase, currentQuestion, score, config.scoreMode, session, currentIndex]);

  const handleNext = useCallback(async () => {
    if (!session || advancing) return;
    const next = currentIndex + 1;
    const goToSummary = () => {
      void session.finish(); // cierra la partida en el servidor (se reintenta al guardar si falla)
      setPhase('summary');
    };
    if (session.total > 0 && next >= session.total) {
      goToSummary();
      return;
    }
    setAdvancing(true);
    setNextError(null);
    try {
      // El servidor emite la pregunta y arranca su propio reloj
      const q = await session.nextQuestion(next);
      if (!q) {
        goToSummary();
        return;
      }
      setQuestions((prev) => {
        const copy = prev.slice(0, next);
        copy[next] = q;
        return copy;
      });
      setCurrentIndex(next);
      setResult(null);
      setClickedLngLat(null);
      setShowConfetti(false);
      setMapResetToken((n) => n + 1);
      setPhase('playing');
    } catch (err) {
      setNextError(err instanceof Error ? err.message : 'No se pudo cargar la siguiente pregunta.');
    } finally {
      setAdvancing(false);
    }
  }, [session, advancing, currentIndex]);

  const handleQuit = useCallback(() => {
    setShowConfetti(false);
    void session?.finish();
    setPhase('summary');
  }, [session]);

  const handleRestart = useCallback(() => {
    startGame();
  }, [startGame]);

  const handleNewConfig = useCallback(() => {
    setPhase('setup');
    setResult(null);
    setClickedLngLat(null);
    setLoadError(null);
    setLimitMsg(null);
  }, []);

  const mapEntities = useMemo(() => {
    if (!currentQuestion) return [];
    return entities.filter((e) => e.theme === currentQuestion.entity.theme);
  }, [entities, currentQuestion]);

  const isGamePanel = phase === 'playing' || phase === 'feedback';

  if (page === 'about') {
    return (
      <main className="h-full w-full relative">
        <AboutPage onBack={() => setPage('game')} onPrivacy={() => setPage('privacy')} />
      </main>
    );
  }
  if (page === 'privacy') {
    return (
      <main className="h-full w-full relative">
        <PrivacyPage onBack={() => setPage('about')} />
      </main>
    );
  }

  return (
    <div className="h-full w-full relative bg-slate-100 pb-12">
      <div className="absolute inset-0">
        <Suspense fallback={<div className="w-full h-full bg-slate-200" aria-hidden="true" />}>
        <MapView
          entities={mapEntities}
          highlightedEntity={result?.entity ?? null}
          clickedLngLat={clickedLngLat}
          wasCorrect={result ? result.correct : null}
          timedOut={!!result?.timedOut}
          countryOutlines={
            currentQuestion?.entity.theme === 'rivers' ? countryOutlines : []
          }
          onMapClick={handleMapClick}
          interactive={phase === 'playing'}
          viewResetKey={mapResetToken}
        />
        </Suspense>
      </div>

      {HAS_CLERK ? <AuthBar /> : <AuthBarDisabled />}
      <Confetti active={showConfetti} />
      <LeaderboardModal open={showLeaderboard} onClose={() => setShowLeaderboard(false)} />
      <Footer onNavigate={(p) => setPage(p)} />

      <main
        className={`absolute inset-0 pointer-events-none flex p-4 md:p-6 ${
          isGamePanel ? 'items-end justify-start' : 'items-start justify-center'
        }`}
      >
        <div className="pointer-events-auto">
          {phase === 'setup' && (
            <div className="space-y-3">
              <SetupPanel config={config} onChange={setConfig} onStart={startGame} />
              <button
                type="button"
                onClick={() => setShowLeaderboard(true)}
                className="w-full max-w-md py-2 rounded-lg border border-slate-300 bg-white/90 text-slate-700 text-sm font-medium hover:bg-white shadow"
              >
                Ver ranking top 100
              </button>
              {!isSignedIn && (
                <p className="text-xs text-slate-700 text-center max-w-md bg-white/90 rounded-lg px-2 py-1">
                  Invitado: {getAnonymousPlaysRemaining()}/{ANON_DAILY_LIMIT} partidas
                  restantes hoy. Regístrate para jugar sin límite.
                </p>
              )}
              {limitMsg && (
                <div className="bg-amber-50 border border-amber-200 text-amber-900 text-sm rounded-lg p-3 max-w-md">
                  {limitMsg}
                </div>
              )}
              {loadError && (
                <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg p-3 max-w-md">
                  {loadError}
                </div>
              )}
            </div>
          )}

          {phase === 'loading' && (
            <div className="bg-white/95 backdrop-blur rounded-xl shadow-lg p-6 max-w-sm text-center">
              <div className="animate-pulse text-slate-600 font-medium">
                Cargando datos geográficos…
              </div>
            </div>
          )}

          {isGamePanel && (
            <QuestionPanel
              question={currentQuestion}
              result={result}
              score={score}
              config={config}
              questionIndex={currentIndex}
              totalQuestions={session?.total ?? 0}
              nextBusy={advancing}
              nextError={nextError}
              notice={roundNotice}
              timerActive={phase === 'playing'}
              onTimeout={handleTimeout}
              onNext={handleNext}
              onQuit={handleQuit}
            />
          )}

          {phase === 'summary' && (
            <SummaryPanel
              score={score}
              config={config}
              isSignedIn={isSignedIn}
              getAuthToken={getAuthToken}
              session={session}
              defaultDisplayName={displayName}
              onRestart={handleRestart}
              onNewConfig={handleNewConfig}
            />
          )}
        </div>
      </main>
    </div>
  );
}
