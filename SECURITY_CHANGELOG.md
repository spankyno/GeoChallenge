# GeoChallenge – cambios de seguridad

## Cambios incluidos

- La API de puntuaciones deja de aceptar `clerk_user_id` desde el navegador. Para cuentas autenticadas verifica la firma RS256, expiración y sujeto del JWT de Clerk con una clave pública configurada en el servidor.
- Validación estricta del JSON, tamaño máximo, tipos, rangos, temáticas permitidas y coherencia matemática básica entre puntuación, aciertos y preguntas.
- El ranking ya no devuelve el identificador interno de Clerk.
- Límite de 8 envíos de puntuaciones por IP/minuto y 10 solicitudes de reserva de partida por IP/minuto, guardados en D1.
- Reserva de un máximo de 5 partidas diarias de invitado por IP en D1. `localStorage` queda como contador visual, no como control de seguridad.
- Inserción y poda del top 100 mediante `D1.batch()`.
- Errores internos registrados en logs del servidor; las respuestas HTTP no exponen detalles de D1.
- Validación de origen y Fetch Metadata para solicitudes de API.
- Nuevas tablas e índices en `migrations/0003_security.sql`.
- Cabeceras de seguridad y Content Security Policy en `public/_headers`.

## Fase 1 – integridad del ranking

- **Sesiones de partida del servidor** (`migrations/0004_game_sessions.sql`). `POST /api/plays` registra la configuración (modo, dificultad, temáticas, nº de preguntas) y devuelve un `session_id` aleatorio de un solo uso. Funciona para invitados (con límite diario) y para usuarios Clerk (sin límite).
- `POST /api/scores` exige `session_id` válido, sin usar, no caducado (6 h) y perteneciente al mismo usuario. Modo, dificultad y temáticas se toman de la sesión, no del cuerpo. La sesión se consume antes de insertar, así que no se puede reenviar.
- **Tiempos por pregunta** (`question_times_ms`): cada valor debe estar entre 400 ms y 16,5 s, no puede haber preguntas con tiempo agotado (`null`) y la suma no puede superar el tiempo real transcurrido desde que el servidor abrió la partida.
- Tope de puntuación exacto según el motor, por modo y dificultad de la sesión. En modo infinito, máximo 500 preguntas.
- `verifyClerkToken` valida opcionalmente `iss` (`CLERK_ISSUER`) y `azp` (`CLERK_AUTHORIZED_PARTIES`).
- CSP: añadido `https://challenges.cloudflare.com` (Turnstile de Clerk) en `script-src` y `frame-src`.

**Nota:** esta fase quedó superada por la Fase 1b (más abajo), donde el servidor elige las preguntas y valida cada clic.

## Fase 1b – servidor autoritativo

La puntuación del ranking ya no la declara el cliente: la cuenta el servidor.

- **El servidor elige las preguntas** (`POST /api/plays`): ids distintos, en orden aleatorio criptográfico, solo de las temáticas pedidas.
- **El servidor emite cada pregunta y mide el tiempo** (`POST /api/game`, acción `next`). Un reintento devuelve la misma pregunta sin reiniciar su reloj (compare-and-set sobre `issued_count`).
- **El servidor evalúa cada clic** (`answer`) con el mismo código que el navegador (`src/game/scoring.ts` + `geometry.ts`), leyendo la geometría de esa única entidad (`public/verify/`, generado en build). Calcula puntos, racha y acumulados; el cliente solo envía `lng/lat`.
- **Tiempo agotado impuesto por el servidor**: respuesta > 15 s + 3 s de margen de red = `timed_out`. Pedir la siguiente sin responder la anterior también cuenta como tiempo agotado.
- **Respuestas sospechosamente rápidas** (< 400 ms desde que el servidor emitió la pregunta) hacen la partida no apta.
- `POST /api/scores` solo recibe `{ session_id, username }`. Exige partida terminada (todas respondidas o `finish`), sesión de un solo uso, del mismo usuario, sin tiempos agotados ni respuestas sospechosas. Guarda el recuento del servidor; cualquier `score`, `correct`, `total` o tiempo que envíe el cliente se ignora.
- Todas las acciones son **idempotentes** (reintentos y dobles clics no duplican ni cambian resultados). Migración `0005_authoritative_games.sql` (`game_answers`).

**Qué sigue sin poder impedirse:** la geometría del juego es pública (el navegador la necesita para dibujar), así que un bot puede calcular las respuestas correctas y clicar con retardos humanos. Lo que ya no puede hacer nadie es falsificar puntuaciones, tiempos, rondas o preguntas. Mitigaciones posibles si hiciera falta: límite de partidas por hora para usuarios con cuenta, Turnstile al abrir partida y umbral de tiempo mínimo mayor.

**Coste en D1 (plan gratuito: 100.000 escrituras/día):** ≈ 2–3 escrituras por pregunta (emisión + respuesta) más ≈ 6 por partida (sesión, cupo, ranking) → unas 30–40 por partida de 10 preguntas, es decir, unas 2.500–3.000 partidas al día.

**CPU de Workers:** la respuesta típica cuesta 1–3 ms. Las geometrías más grandes (Nunavut, 331 KB; Alaska, 175 KB) pueden rozar los 10 ms del plan gratuito en un worker frío; si el servidor no pudiera responder, esa partida queda "no verificada" y no entra en el ranking (el juego continúa). En el plan de pago no hay problema.

## Configuración requerida

1. Aplicar `npx wrangler d1 migrations apply geo-challenge-db --remote` (incluye `0004_game_sessions.sql` y `0005_authoritative_games.sql`). **Hazlo antes de desplegar**: sin la migración 0005 no se podrá abrir ninguna partida.
2. En Cloudflare Pages, configurar la variable `CLERK_JWT_PUBLIC_KEY` con la clave pública PEM de Clerk correspondiente a la misma instancia usada por `VITE_CLERK_PUBLISHABLE_KEY`.
3. Recomendado en producción: `CLERK_ISSUER` y `CLERK_AUTHORIZED_PARTIES` (ver `.env.example`).
4. Desplegar de nuevo el proyecto.

## Limitaciones que deben conocerse

El navegador sigue evaluando cada clic en local para dar feedback instantáneo, pero el ranking solo admite lo que contó el servidor (Fase 1b). Un cliente modificado puede seguir jugando localmente, pero esas partidas no entran en el ranking. 

El límite de invitado se aplica por IP pública, no por persona. Usuarios distintos detrás de la misma conexión comparten el cupo de cinco partidas.
