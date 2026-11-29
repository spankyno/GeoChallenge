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

**Límite conocido:** el servidor no conoce las preguntas ni verifica los clics, así que un cliente modificado puede declarar aciertos y tiempos plausibles. La fase 1 eleva el coste del fraude (hay que esperar tiempo real por partida y no se pueden reenviar ni inventar partidas), pero no lo elimina. Una verificación total exigiría que el servidor elija las preguntas y valide cada clic.

## Configuración requerida

1. Aplicar `npx wrangler d1 migrations apply geo-challenge-db --remote` (incluye `0004_game_sessions.sql`).
2. En Cloudflare Pages, configurar la variable `CLERK_JWT_PUBLIC_KEY` con la clave pública PEM de Clerk correspondiente a la misma instancia usada por `VITE_CLERK_PUBLISHABLE_KEY`.
3. Recomendado en producción: `CLERK_ISSUER` y `CLERK_AUTHORIZED_PARTIES` (ver `.env.example`).
4. Desplegar de nuevo el proyecto.

## Limitaciones que deben conocerse

El motor de juego y la evaluación geográfica permanecen en el navegador. Las validaciones del servidor reducen puntuaciones manifiestamente imposibles, pero no pueden demostrar que las respuestas se hayan jugado realmente. El límite de partidas se aplica al flujo normal de la aplicación mediante reserva D1, pero un cliente modificado puede saltarse la interfaz y seguir jugando localmente. La Fase 1 añade la sesión de partida de un solo uso; para un ranking realmente anti-trampas falta mover al servidor la generación de preguntas, la recepción de respuestas y el cálculo de puntos.

El límite de invitado se aplica por IP pública, no por persona. Usuarios distintos detrás de la misma conexión comparten el cupo de cinco partidas.
