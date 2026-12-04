# 🚀 Plan hacia producción — MovieNight

Este documento junta, en un solo lugar, todo lo que habría que resolver para pasar
MovieNight de "proyecto casero para un grupo de amigos" (estado actual, ver
`docs/MEMORIA.md` y, para el detalle completo, `docs/historico/MEMORIA.md`) a
una app en **producción real**: con usuarios que no controlás vos,
sin depender de que tu compu esté prendida, y sin sorpresas de costo o de caída de
servicio.

No es un roadmap de features — es específicamente el trabajo de **robustez,
seguridad, infraestructura y operación** que separa "funciona para mi grupo de
WhatsApp" de "puedo confiarle esto a gente que no conozco / cobrar por esto / que
no se caiga sin que nadie se entere".

Está ordenado por **fases**, y dentro de cada fase por prioridad. No hace falta (ni
conviene) hacerlo todo de una — la idea es que cada fase deje el proyecto en un
estado mejor y usable, sin necesitar la fase siguiente para funcionar.

---

## Fase 0 — Decisiones de arquitectura ✅ (resuelta el 2026-09-05)

Estas preguntas cambiaban *cómo* se resuelve todo lo de abajo. Ya están
respondidas — quedan documentadas acá para no perder el porqué de las fases
siguientes:

- [x] **¿Una sola instancia alcanza, o hace falta escalar horizontalmente?**
      → **Una sola instancia alcanza por ahora.** Consecuencia: la **Fase 3
      completa (Redis adapter de Socket.io, sticky sessions) queda pospuesta**
      — no hace falta planificarla ni implementarla todavía. Si el uso crece y
      hace falta escalar más adelante, se retoma esa fase, pero no bloquea nada
      de lo que sigue.
- [x] **¿Cuentas reales (login) o se mantiene el modelo actual (nombre + token)?**
      → **Se agregan cuentas reales.** Esto es el cambio de mayor impacto de
      esta ronda de decisiones: bastante de lo que estaba anotado como
      "opcional a futuro" (Fase 6) pasa a ser parte del trabajo real, y
      **cambia el enfoque de la Fase 2.3** (que hablaba de "endurecer" el
      `hostToken` actual) — con cuentas reales, tiene más sentido resolver la
      identidad del host a través de la sesión autenticada del usuario, en vez
      de parchear el esquema de token anónimo actual. Ver el detalle agregado
      en Fase 2.3 y la nueva Fase 2bis más abajo.
- [x] **¿Multi-tenant o un solo servidor con una biblioteca compartida?**
      → **Sigue siendo un solo servidor, biblioteca compartida entre todos los
      usuarios.** Aunque haya cuentas reales, no hace falta modelar
      organizaciones/espacios separados — todo el mundo con cuenta ve la misma
      biblioteca de videos. Esto simplifica bastante el modelo de datos
      respecto a lo que se había anotado como posible en Fase 6 (que ese ítem
      de multi-tenancy queda descartado, no solo pospuesto).
- [ ] **¿Dónde se hostea?** → **Todavía no decidido.** Mientras tanto, conviene
      mantener el trabajo de infraestructura (Fase 1) **agnóstico de
      proveedor**: un `Dockerfile` simple corre igual en un VPS propio que en
      Railway/Render/Fly.io, y evita atarse a configuración específica de un
      proveedor antes de tiempo. Retomar este punto antes de la Fase 1.3
      (proceso supervisado) y 1.5 (healthcheck), que sí tienen detalles que
      cambian según el hosting elegido.

---

## Fase 1 — Estabilidad básica ✅ (completa el 2026-09-05)

El objetivo de esta fase es que el servidor **no pierda todo si se cae**, y que si
se cae, **se entere alguien y se reinicie solo**. Sin esto, todo lo demás es
secundario.

### 1.1 Persistencia externa del estado de las salas ✅ (resuelta el 2026-09-05)
- [x] Reemplazar el objeto `rooms` en memoria (`server.js`) por una store externa:
  se agregó `lib/roomStore.js` sobre **Redis** (vía `ioredis`). `rooms` en
  memoria se mantiene como fuente de verdad para LECTURAS (síncronas, por la
  sensibilidad a latencia del sync de video/chat en tiempo real), pero cada
  mutación relevante escribe también a Redis, y al arrancar el server se
  repuebla `rooms` leyendo de ahí — así sobrevive a un reinicio del proceso.
- [x] Definir qué pasa si Redis no responde: **falla rápido y claro** — si
      Redis está configurado (o el default `redis://127.0.0.1:6379`) y no
      responde al arrancar, el server no llega a abrir el puerto HTTP
      (`process.exit(1)`), mismo criterio que ya usa `lib/r2.js`. Escape hatch
      explícito `DISABLE_REDIS=1` solo para desarrollo local (documentado como
      "nunca en producción").
- [x] Serializar `mutedUserIds` (Set) a JSON (array) para guardarlo en Redis.
      `userNames`/`bufferingSockets`/`recentDisconnects`/`hostSocketId` (todo lo
      indexado por `socket.id` o con un `setTimeout` en curso) se dejó
      deliberadamente fuera de lo que se persiste: no sobrevive a un reinicio
      de Socket.io de todos modos (todas las conexiones se cortan igual), así
      que se reconstruye solo a medida que la gente se reconecta — no hacía
      falta ni tenía sentido serializarlo. El host se reasigna solo al
      reconectar con el mismo `hostToken` (lógica ya existente en `join-room`).
- [x] Throttle de escritura para el evento `sync` (heartbeat cada 4s del host):
      se persiste al toque en `play`/`pause`/`seek`, pero como mucho una vez
      cada 5s para los heartbeats — evita un round-trip a Redis constante sin
      necesidad real.
- [x] Probado manualmente end-to-end: crear sala → confirmar el JSON en Redis →
      matar el proceso (`kill -9`) → proceso nuevo apuntando al mismo Redis →
      `GET /api/room/:id` responde con el estado correcto sin recrear la sala.
      También el camino de fallo (Redis inalcanzable → el server no arranca,
      código de salida 1).

### 1.2 Manejo de errores no capturados ✅ (resuelto el 2026-09-05)
- [x] Agregar handlers globales:
  ```js
  process.on('uncaughtException', (err) => { /* log + salir controlado */ });
  process.on('unhandledRejection', (reason) => { /* log */ });
  ```
  `uncaughtException` loguea y hace `process.exit(1)` (el estado del proceso queda
  en condición desconocida tras una excepción sincrónica no capturada — sin la
  Fase 1.3 todavía implementada, esto deja el server caído hasta un reinicio
  manual, es la razón por la que 1.2 y 1.3 van juntas en el orden del plan).
  `unhandledRejection` solo loguea, sin salir (el proceso en general sigue en un
  estado válido tras una Promise rechazada suelta).
- [x] Envolver cada handler de socket (`io.on('connection', ...)`) en try/catch, o
      un wrapper genérico — hoy un error en cualquier evento puede tirar abajo el
      proceso entero y con él **todas** las salas activas, no solo la que falló.
      Implementado con un wrapper genérico `safeSocketHandler(eventName, handler)`
      que envuelve los 10 `socket.on(...)` de la conexión; loguea el evento y el
      `socket.id` sin tirar el proceso. El callback de `setTimeout` dentro de
      `disconnect` (fuera del try/catch del wrapper, por correr en otro tick) tiene
      su propio try/catch aparte.

### 1.3 Proceso supervisado ✅ (resuelta el 2026-09-05)
- [x] Reemplazar "correr `npm start` en una terminal" por un supervisor real:
  se agregó `ecosystem.config.js` para **PM2**, pensado para el caso de VPS
  propio (`npm run pm2:start`, ver README sección "Proceso supervisado"). Para
  el caso de Railway/Render/Fly.io no hace falta nada de esto — esas
  plataformas ya reinician el proceso solas si crashea usando `npm start`
  como comando de arranque, y `ecosystem.config.js` no se usa en ese camino.
  Como el hosting todavía no está decidido (Fase 0), quedan documentados y
  soportados ambos caminos en vez de asumir uno.
- [x] Configurar reinicio automático con backoff (no reintentar en loop infinito
      si el problema es persistente, ej. Redis caído): `exp_backoff_restart_delay`
      en `ecosystem.config.js` (arranca en 100ms, duplica en cada caída seguida
      hasta el tope de 15s de PM2), combinado con `min_uptime: '30s'` +
      `max_restarts: 10` — si el proceso no logra 10 reinicios seguidos que se
      sostengan al menos 30s, PM2 deja de reintentar y lo marca `errored` en vez
      de loopear para siempre.

### 1.4 Graceful shutdown ✅ (resuelta el 2026-09-05)
- [x] Capturar `SIGTERM`/`SIGINT`: `server.js` avisa a todos los clientes
      conectados con `io.emit('server-restarting')` antes de cerrar nada, y
      deja de aceptar conexiones HTTP nuevas de inmediato (`server.close()`)
      — pero sin cortar los sockets ya abiertos todavía. El cliente
      (`room.html`) escucha ese evento y muestra un banner ("🔄 El servidor
      se está reiniciando...") en vez de que el video se trabe sin
      explicación.
- [x] Dar un pequeño margen (`SHUTDOWN_GRACE_MS`, default 5000ms, configurable
      por variable de entorno) para que Socket.io termine de mandar mensajes
      en vuelo antes de cerrar el proceso: recién pasado ese margen se llama
      `io.close()` (corta los sockets activos), `roomStore.closeConnection()`
      (cierra Redis con `QUIT`, no de un hachazo) y `process.exit(0)`. Un
      segundo `SIGTERM`/`SIGINT` mientras ya se está cerrando no reinicia el
      timer (flag `shuttingDown`).
      Probado end-to-end con un cliente Socket.io real: conecta, recibe
      `server-restarting`, y se desconecta (`transport close`) exactamente al
      cumplirse el margen configurado — sin margen extra ni corte prematuro.
      Al reconectar (el cliente de Socket.io reintenta solo por default), el
      `join-room` de siempre recupera el estado de la sala; no hizo falta
      lógica nueva de reconexión.

### 1.5 Healthcheck ✅ (resuelta el 2026-09-05)
- [x] Se agregó `GET /health` (alias `GET /healthz`) en `server.js`: devuelve
      200 solo si el server puede responder Y cada dependencia externa
      *habilitada* respondió al chequeo — no solo "el proceso Node
      responde". Redis se chequea con `roomStore.ping()` (reusa el cliente
      ya conectado, distinto de `testConnection()` que además conecta y solo
      tiene sentido al arrancar); R2 con `r2.testConnection()` (mismo
      `HeadBucketCommand` que ya se usaba al arrancar). Cada chequeo tiene un
      timeout corto (3s) para que un Redis/R2 colgado no deje la respuesta
      del healthcheck colgada también. Si una dependencia está deshabilitada
      (`DISABLE_REDIS=1`, o R2 no configurado — ambos modos válidos, ver
      `docs/MEMORIA.md`) no cuenta como falla, pero se reporta igual en la
      respuesta para que quede visible en qué modo está corriendo el
      proceso. Durante un graceful shutdown en curso (Fase 1.4) responde
      503 `shutting_down` de una — aunque en la práctica casi no se llega a
      ejecutar, porque `server.close()` ya dejó de aceptar conexiones nuevas
      para ese momento.
- [x] Necesario para que el hosting/orquestador sepa cuándo reiniciar el
      proceso: probado con un Redis real levantado aparte del arranque del
      server — `/health` responde 200 con Redis arriba, y al apagar Redis
      **sin reiniciar el proceso Node**, la siguiente consulta a `/health`
      responde 503 con el detalle del error (confirma que detecta una falla
      en caliente, no solo el estado en el momento del arranque).

---

## Fase 2 — Seguridad (la mayoría ya está documentada como riesgo conocido en
`docs/historico/MEMORIA.md`, sección 9 — acá se detalla cómo resolver cada una)

### 2.1 Hashing de contraseñas ✅ (resuelta el 2026-09-05)
- [x] Migrar `passwordHash` (sala) y `libraryPasswordHash` de `sha256` sin salt a
      **bcrypt** (vía `bcryptjs`, implementación en JS puro — sin bindings nativos,
      para no sumar un paso de build/toolchain al instalar en VPS, Windows o
      PaaS; la interfaz `hash`/`compare` es la misma que el paquete `bcrypt`),
      10 rounds.
- [x] Plan de migración elegido: **sin resetear contraseñas existentes**. Se
      soporta un período de transición: `verifyPassword()` detecta si el hash
      guardado es del esquema viejo (sha256, 64 hex) o el nuevo (bcrypt,
      `$2a/b/y$...`), valida con el que corresponda, y si matchea con el
      esquema viejo devuelve `needsRehash: true` — el caller re-hashea con
      bcrypt y persiste el hash nuevo en Redis. Transparente para quien ya
      tenía una sala con contraseña creada antes de este cambio: no nota nada,
      y los hashes viejos van desapareciendo solos con el uso normal (cada
      login exitoso). `LIBRARY_PASSWORD` no necesita esta migración (no se
      persiste entre reinicios; se re-hashea fresco con bcrypt en cada
      arranque, dentro de `startServer()`, antes de aceptar conexiones).
- [x] Probado: hash viejo (sha256) con contraseña correcta → `valid: true,
      needsRehash: true`; con contraseña incorrecta → `valid: false,
      needsRehash: false`; hash nuevo (bcrypt) con contraseña correcta →
      `valid: true, needsRehash: false`. Probado también end-to-end vía
      `join-room`: crear sala → contraseña correcta al primer intento entra
      directo (sin rate limiting de por medio).

### 2.2 Rate limiting ✅ (resuelta el 2026-09-05)

- [x] Helper del prompt de sala (2026-11-25): aceptar/reenviar `message`. Omisión detectada en Edge real tras desplegar #6; el test ahora ejecuta listener y helper reales. Tres regresiones fallaban antes; suite **200/200** y lint correctos. Desplegado y repetido en Edge: cinco vacíos conservan 3, contador 2/1, bloqueo al tercero sin otro prompt, correcta bloqueada y otra sala accesible. Todas las salas cerradas, 0 conexiones y cinco interruptores por defecto. Tabla en `PRUEBAS-CONTRASENA-SALA.md`; sin espera real de 15 minutos, concurrencia ni app móvil.

- [x] Contraseña de sala (2026-11-25, autorizado tras auditoría): omitida/null/vacía no gasta ni reinicia intentos; espacios siguen contando. `room-error` añade códigos, contador y minutos conservando el texto para los clientes existentes. Doce regresiones, suite **200/200**, lint y Socket.IO real en loopback correctos. PR #6 fusionado/desplegado; el helper se completó al detectar la omisión en Edge y la aceptación real quedó registrada con resultados PASS en la tabla de pruebas. Se conservan 3 intentos/15 min, IP+sala, IPv6 /64 y prioridad de cuenta requerida.

- [x] Aviso de login del inicio (2026-11-25): agregar `mnConfirm`, que faltaba y convertía el rechazo de credenciales/bloqueo en un falso error de conexión. Cuatro regresiones de error, bloqueo, recuperación y éxito; suite **188/188** y lint correctos. PR #4 fusionado y desplegado; rechazo normal, bloqueo y login correcto comprobados en Chrome real contra el dominio. Identidad confirmada en `/auth/me` y panel final con valores por defecto y 0 salas.

- [x] Login: unificar el tercer fallo de email existente/inexistente, autorizado y corregido el 2026-11-25. Mismo estado y cuerpo (401, 401, 429, 429), sin cambiar tres intentos/15 min ni IP+email. Cuatro tests del handler y HTTP local con servicios simulados; PR #2 fusionado y desplegado. Chrome real: login correcto y bloqueo del correo ficticio al tercer fallo, con admin funcionando durante ese bloqueo. La comparación completa existente/inexistente queda cubierta automáticamente; no se bloqueó en vivo una cuenta real. Suite final con PR #4: **188/188**.

- [x] `join-room` (intentos de contraseña de sala): mismo criterio que ya
      usaba `requireUploadAuth` (3 intentos, bloqueo de 15 min), extraído a un
      helper genérico reusable (`makeAttemptLimiter()`) para no duplicar la
      lógica entre los dos. Clave = `ip:roomId` (no solo `ip`, a diferencia de
      `requireUploadAuth`): cada sala tiene su propia contraseña, así que
      errar la de una sala no debería bloquear el intento de entrar a
      cualquier otra con la misma IP (ej. varios amigos en la misma red).
      Probado end-to-end con un cliente de Socket.io real: 3 intentos
      fallidos seguidos bloquean, y el 4° intento (incluso con la contraseña
      correcta) también queda bloqueado durante la ventana de 15 min, igual
      que el comportamiento ya esperado de `requireUploadAuth`.
- [x] Chat (`chat-message`): límite de flood por socket con ventana
      deslizante — máximo 8 mensajes cada 10 segundos. Se avisa solo a quien
      manda de más (evento `chat-rate-limited`, no se ve en el chat de los
      demás ni se guarda en el historial) — no corta la conexión, solo
      descarta el mensaje de más. Probado: 12 mensajes seguidos → 8 llegan,
      4 quedan bloqueados con el aviso correspondiente.
- [x] Rutas HTTP en general: agregado `express-rate-limit` (300 req/5min por
      IP) como capa base sobre las rutas de la API, además de los límites
      específicos que ya existían. Se monta después de `express.static` y
      `express.json()` a propósito, para no afectar el streaming de video
      (requests `Range` sobre `public/uploads`, servidos por `express.static`
      antes de llegar a este middleware) ni el healthcheck (excluido
      explícitamente); el handshake de Socket.io tampoco pasa por acá, porque
      intercepta su propio path antes de que la request llegue a Express.
- [x] Contraseña de biblioteca (`requireLibraryAuth`, 2026-10-21): bloqueo por IP con el mismo `uploadAuthLimiter` que `requireUploadAuth`
      (limitador compartido a propósito: mismo secreto). La web ya no guarda la contraseña ante un 429. Confirmado por la persona en
      navegador; vencimiento real a los 15 min e IP tras Cloudflare sin probar. Detalle en `docs/MEMORIA.md`.
- [x] Contraseña de biblioteca en el navegador (2026-10-21): `mn_library_pw` pasa de `localStorage` a `sessionStorage` (por pestaña), se migra/borra
      la vieja y se borra ante un 401. Confirmado por la persona en Chrome (normal e incógnito), app Android y vencimiento del bloqueo a los 15 min;
      Firefox/Safari sin probar. Sigue legible por un script inyectado en la pestaña. Detalle en `docs/MEMORIA.md`.
- [x] Admin: IPs bloqueadas y log de intentos fallidos (2026-10-23): `GET /admin/security` (solo admin, estado en memoria) y `logger.warn` con la
      IP en cada fallo de login, biblioteca, subida y sala con contraseña. Biblioteca confirmada por la persona en Chrome en su dominio (IP real
      visible); `login` y `roomJoin` solo probados en local por Copilot. Falta mostrarlo en `admin.html`. Detalle en `docs/MEMORIA.md`.
- [x] Admin: IP separada y email enmascarado en `/admin/security` (2026-10-24): `login` devuelve `emailMasked` (nunca el email completo), `roomJoin` `roomId`,
      `library` solo `ip`; la IP se separa cortando en el último `:` (compatible con IPv6). IPv6 real confirmada en el dominio (curl -6 por Copilot +
      panel visto por la persona); `login` y `roomJoin` solo en local. Falta mostrarlo en `admin.html`. Detalle en `docs/MEMORIA.md`.
- [x] Admin: bloque «Bloqueados ahora» en `admin.html` (2026-10-24): muestra lo que devuelve `/admin/security` (origen, IP, `emailMasked`/`roomId`, minutos
      restantes) y se actualiza con el refresco de 15 s. Confirmado por la persona (panel, IPv6 larga en pantalla angosta, claro/oscuro); vencimiento a 15 min
      visto por Copilot en local. Sin botón de desbloquear. Detalle en `docs/MEMORIA.md`.
- [x] Limitadores de intentos por /64 en IPv6 (2026-10-24): login, biblioteca/subida y salas con contraseña usan el prefijo /64 como clave (`lib/ipKey.js`);
      cambiar de dirección dentro del bloque ya no esquiva el bloqueo. Rotación probada por Copilot en el dominio real con la biblioteca (resultado pasado por la
      persona). Falta probar login/sala por rotación y el limitador de recuperar contraseña (sigue con IPv6 completa). Detalle en `docs/MEMORIA.md`.
- [x] Recuperar contraseña por /64 en IPv6 (2026-10-24): `POST /auth/forgot-password` usa `rateLimitKeyFromIp` en su clave; con esto los cuatro limitadores de
      contraseña/recuperación quedan por /64. Rotación probada por Copilot en el dominio real (el 4.º pedido desde otra dirección del mismo bloque no generó link;
      resultado pasado por la persona). Detalle en `docs/MEMORIA.md`.
- [x] `generalApiLimiter` con /64 explícito en IPv6 (2026-10-24): antes usaba el /56 por defecto de la librería (el comentario decía /64); ahora iguala a los otros cuatro
      limitadores. Arranque y uso normal comprobados por Copilot en el PC de la persona; el límite de 300 pedidos/5 min no se probó de punta a punta. Detalle en `docs/MEMORIA.md`.
- [x] CSP sin `'unsafe-inline'` en `scriptSrc` (hecho 2026-10-25, una página por patch y al final `scriptSrc: ['self']`; **queda pendiente solo la prueba en móvil de `room.html`**): `reset-password.html` ✔ (2026-10-24, JS en `public/js/reset-password.js`, probada por Copilot con una
      cuenta de prueba). El bloque del service worker, idéntico en `index.html`, `library.html`, `room.html` y `admin.html`, ya está en `public/js/sw-register.js` (2026-10-24, confirmado por la persona en el dominio real). `admin.html` ya está en `public/js/admin.js` (2026-10-24, probado por Copilot en local; `admin.html` no figuraba en el plan original). `index.html` ya está en `public/js/index.js` (2026-10-24, probado por Copilot en el dominio y en local; el camino de subida real no se comprobó con evidencia). `library.html` ya está en `public/js/library.js` (2026-10-24, probado en el dominio y en local; el cambio de cinta desde una sala lo confirmó la persona). `room.html` ya está en `public/js/room.js` (2026-10-25, probado por la persona en PC y en el dominio público; **pendiente solo la prueba en móvil**: rotación y teclado de Android). Ya no queda JS inline en ninguna página, y el paso 6 (quitar `'unsafe-inline'` de `scriptSrc` en `server.js`) está hecho y probado por la persona en el dominio público, incluido `admin.html` con sesión.
      `styleSrc` sigue con `'unsafe-inline'`: tema aparte. Detalle en `docs/MEMORIA.md`.
- [x] Auditoría de los 47 usos de `innerHTML` en `public/js/*.js` (2026-10-25, sobre `c348fa0`): sin hallazgos, sin cambios de código; lectura del asistente más dos verificaciones puntuales de la persona (comillas en `escapeHtml`,
      alfabeto de `socket.id`). Tabla completa en `docs/MEMORIA.md`.
- [x] ✅ Hecho el 2026-10-27 (decidido y resuelto): `escapeHtml` no escapa `"`: hoy no es explotable (ningún valor de otra persona va en un atributo), pero conviene escapar también `"` y `'` si se agrega texto de usuario en atributos.
      Ahora `escapeHtml` escapa también `"` y `'`: ver `public/js/escape-html.js` y `docs/CHANGELOG.md` (2026-10-27).
- [x] ✅ Hecho el 2026-10-27: Unificar las 4 copias de la función de escapado (`escapeHtml` x3 y `escapeHtmlLocal` en `index.js`) en un archivo compartido.
      Quedó una sola copia en `public/js/escape-html.js`, cargada por las 4 páginas que la usan; `test/escapeHtml.test.js` falla si reaparece una copia local o una página la usa sin cargarla.
- [x] CSP sin `'unsafe-inline'` en `styleSrc` (hecho 2026-10-25, 2 pasos más el cambio final, probado por la persona en las 7 páginas): paso 1 hecho y probado por la persona (2026-10-25): los 58 `style="..."` estáticos pasaron a clases en `public/style.css`; paso 2 hecho y probado por la persona (2026-10-25): los 4
      `style="color:${usernameColor(...)}"` de `room.js` pasaron a `style.setProperty('--user-color', ...)`, y ya no queda ningún `style="..."` en `public/`. Después se quitó `'unsafe-inline'` de `styleSrc` en `server.js` y se probaron las 7 páginas. **Con esto la CSP ya no lleva `'unsafe-inline'` en `scriptSrc` ni en `styleSrc`.** Detalle en `docs/MEMORIA.md`.
- [x] Favicon y meta móvil (2026-11-25): icono SVG explícito en las cuatro páginas e ICO de respaldo con PNG existente; reemplazar la meta obsoleta por `mobile-web-app-capable`. PR #10 integrado y desplegado; HTTP real 200, cuatro HTML correctos, ICO decodificado 192×192 en Edge y metas comprobadas en Chrome/Edge. Suite **205/205** y lint. Pendiente instalación/offline móvil.
- [ ] (Aparte, no es de la serie CSP) La CSP bloquea `https://static.cloudflareinsights.com/beacon.min.js`, el script de analíticas que inyecta Cloudflare; error de consola en las 4 páginas del dominio
      real, no rompe nada. Resolver permitiéndolo en `server.js` (`scriptSrc`/`connectSrc`) o desactivando la inyección en el panel de Cloudflare. Sin resolver.

- [x] Fuentes locales (2026-11-25): PR #14/#15 integrados y desplegados (`9d61e49`); siete HTML con Fontsource 5.3.0, WOFF2/CSS/licencias versionados y CSP de estilos/fuentes solo `'self'`. SW v2 precarga el shell y no guarda errores ni datos dinámicos. Suite final **223/223**, lint/check de artefactos, 7 HTML/CSP y 17 WOFF2 del dominio correctos. Chrome/Edge conservan diseño y fuentes; respaldo local con servidor temporal detenido correcto. Panel final 0 salas/conexiones/subidas y valores por defecto. Pendientes móvil/PWA e inspección directa del SW activo, bloqueada por política del navegador; tabla/límites en `FUENTES-LOCALES.md`.

- [x] CSP de fuentes: ajuste de `server.js` omitido inicialmente e integrado en PR #15, con guardián de Helmet real para fuentes/estilos locales, R2 e inline. Cabecera desplegada comprobada en las siete páginas del dominio.

### 2.3 Identidad del host — reemplazada por Fase 2bis (cuentas reales)
- ~~Endurecer el `hostToken` actual (expiración, JWT, cookie httpOnly)~~ — con
  la decisión de Fase 0 de agregar **cuentas reales**, no tiene sentido
  invertir en parchear el esquema de token anónimo actual: la identidad del
  host pasa a resolverse a través de la sesión autenticada del usuario. Ver
  **Fase 2bis** más abajo, que reemplaza este ítem.

### 2.4 Headers de seguridad ✅ (resuelta el 2026-09-06)
- [x] Agregado `helmet` (`app.use(helmet(...))`) para el set estándar de headers
      (X-Frame-Options, X-Content-Type-Options, Referrer-Policy, etc.), con HSTS y
      `upgrade-insecure-requests` activos salvo en desarrollo local sin HTTPS
      (reusa `SESSION_COOKIE_INSECURE=1`, ya existente desde Fase 2bis — mismo
      criterio real: "no hay HTTPS todavía", una sola variable para las dos cosas
      en vez de sumar un segundo escape hatch).
- [x] Content-Security-Policy explícita (antes no había ninguna): `default-src
      'self'` con las excepciones puntuales que la app necesita de verdad —
      `'unsafe-inline'` en `script-src`/`style-src` (todo el JS/CSS de las 4
      páginas vive inline en el HTML, sin nonces todavía — ver nota abajo),
      `data:` en `img-src` (el fondo con ruido de `style.css` es un SVG en data
      URL), y `connect-src`/`media-src` sumando los hosts de R2 (bucket público +
      endpoint de subida prefirmada) **automáticamente cuando R2 está
      configurado** — nueva `r2.getCspOrigins()` en `lib/r2.js`, para que la
      forma real de esas URLs (confirmada imprimiendo una URL firmada real: el
      SDK usa estilo "virtual-hosted", el bucket como subdominio) viva en un
      solo lugar. En modo disco local (sin R2) la CSP no necesita nada más que
      `'self'`.
- [x] CORS explícito: nueva variable `ALLOWED_ORIGINS` (lista separada por
      comas, vacía por default) usada tanto por el middleware `cors()` de
      Express como por la config de CORS de Socket.io (`new Server(server, {
      cors: ... })`) — sin definirla, ningún origen cruzado queda permitido en
      ninguno de los dos (mismo comportamiento "solo mismo origen" que ya tenía
      la app antes de este ítem, ahora explícito en vez de ser solo la ausencia
      de configuración).
- [x] Probado localmente: headers presentes en `/` y `/health`; sin
      `ALLOWED_ORIGINS`, un request con `Origin` cruzado no recibe
      `Access-Control-Allow-Origin`; con `ALLOWED_ORIGINS` definida, el origen
      listado sí lo recibe y uno no listado no; con R2 configurado (credenciales
      de prueba, sin llegar a conectar), la CSP suma los dos hosts esperados a
      `connect-src`/`media-src`; sin R2, la CSP no los suma. Sin
      `SESSION_COOKIE_INSECURE=1`, no aparecen `Strict-Transport-Security` ni
      `upgrade-insecure-requests` en la respuesta.
- [x] **Fix de Google Fonts confirmado en un segundo pase por el navegador**
      (mismo día): con el fix ya aplicado, `document.fonts.status` da
      `loaded` y las 3 tipografías (Monoton/Space Grotesk/VT323) quedan
      aplicadas de verdad en `/`, `/library.html` y `/room/:id` — confirmado
      no solo por ausencia de errores en consola, sino visualmente
      (screenshot de cada página) y por `document.fonts.check(...)`. Sin
      ningún mensaje de CSP/CORS en ninguna de las tres.
- **Nota (no bloqueante, mejora futura; ACTUALIZADO 2026-10-25: ni `script-src` ni `style-src` llevan ya `'unsafe-inline'`; lo de abajo describe la situación anterior, resuelta con la conversión a archivos y clases)**: `'unsafe-inline'` en `script-src`/
  `style-src` sigue siendo necesario porque `index.html`, `library.html`,
  `room.html` y `reset-password.html` tienen todo su JS/CSS inline, sin nonces
  — una CSP basada en nonces exigiría convertir esas páginas en plantillas
  renderizadas por request en vez de archivos estáticos servidos tal cual por
  `express.static`, un cambio de arquitectura más grande que no formaba parte
  de este ítem.

### 2.5 Validación real de archivos subidos ✅ (resuelta el 2026-09-07)
- [x] Hoy solo se confía en el `Content-Type` que manda el navegador (`video/*`),
      que es trivial de falsificar. Validar por **magic bytes** del archivo real
      (ej. con la librería `file-type`), no por el header ni la extensión.
      Nuevo `lib/fileValidation.js` (`isValidVideoBuffer()`, sobre `file-type`
      v22 — ESM-only, importada con `import()` dinámico desde este módulo
      CommonJS) detecta el contenedor real (mp4/mkv/mov/webm/avi/m4v) a partir
      de los primeros `SNIFF_BYTES` (4100, la muestra mínima que recomienda la
      librería para detectar con confianza) — no hace falta el archivo entero.
      Integrado en los **tres caminos** por los que un video puede llegar a la
      biblioteca:
  - **Modo disco local** (`rejectIfInvalidVideo`, middleware tras
    `upload.single('video')`): como `multer.diskStorage` no da ningún gancho
    para mirar el contenido antes de escribirlo, se valida leyendo la cabecera
    del archivo ya escrito y se borra si no matchea.
  - **Modo R2 streaming** (`r2VideoStorage._handleFile`): el caso más
    delicado, porque el archivo se sube a R2 en streaming a medida que llega
    — se juntan los primeros `SNIFF_BYTES` ANTES de completar la subida y se
    valida ahí; si no pasa, se corta la conexión (`file.stream.destroy()`) sin
    terminar de subir un archivo que ya se sabe inválido. Encontrado y
    corregido acá un bug real: un video más chico que `SNIFF_BYTES` termina
    (`'end'`) antes de que el evento `'data'` alcance el umbral de sniff —
    sin un chequeo síncrono (`validationStarted`) la subida quedaba colgada
    para siempre, sin llamar nunca al callback de Multer.
  - **Subida directa a R2 por URL prefirmada** (Fase 2.7): el server nunca ve
    el archivo mientras sube por este camino, así que la única oportunidad
    real de validarlo es cuando el cliente confirma la sala
    (`/create-room-from-upload`, `/room/:id/change-video-from-upload`) — nueva
    `r2.getObjectHead(key, maxBytes)` (`GetObject` con header `Range`) lee solo
    el comienzo del objeto ya en el bucket, sin bajarlo entero, y
    `rejectIfInvalidExistingVideo()` lo borra de la biblioteca si no pasa la
    validación (no tiene sentido dejarlo disponible para reusar si ya se sabe
    que no es un video real).
- [x] Igual para subtítulos (`.srt`/`.vtt`): validar que el contenido tenga
      estructura de subtítulo válida antes de aceptarlo, no solo la extensión.
      `isValidSubtitleContent()` en el mismo módulo: exige un bloque de
      timestamp con el separador correcto (coma en SRT, punto en VTT) y la
      cabecera `WEBVTT` en VTT (por spec), más un chequeo de proporción de
      bytes de control para descartar binarios que por casualidad contengan
      la secuencia `-->` en algún punto. Integrado en
      `/room/:id/upload-subtitle`, antes de convertir SRT→VTT y guardar.
- [x] El manejador de errores genérico de subida distingue un error de
      validación de contenido (`err.isVideoValidationError`, 400) de un error
      real de infraestructura (R2/disco inalcanzable, 502) — antes de este
      cambio, un video rechazado durante el streaming a R2 se reportaba igual
      que una caída de R2.
- [x] **Probado end-to-end en modo disco local** (servidor real, `curl`): un
      archivo de texto renombrado a `.mp4` → `400` y se borra del disco; un
      mp4 real → `200` y se guarda; un binario renombrado a `.srt` → `400`;
      un `.srt` válido → `200`; un `.srt` sin ningún timestamp → `400`; un
      `.vtt` válido → `200`.
- [x] **Probado el camino de streaming a R2 con un harness aislado** (mock de
      `r2.uploadStream`, sin necesitar credenciales reales de R2, reproduciendo
      exactamente la lógica de `r2VideoStorage._handleFile`): los 4 casos
      (video real más chico que `SNIFF_BYTES`, falso más chico, falso más
      grande, real más grande) se comportan como se espera — en particular,
      confirma el fix del bug de "video chico" (sube bien, sin colgarse) y que
      `r2.uploadStream` se invoca exactamente en los 2 casos que corresponden
      (los reales). No se llegó a probar contra un bucket R2 real por no tener
      credenciales disponibles en esta sesión — queda como verificación
      pendiente (no bloqueante, mismo criterio que otras fases de este plan
      cuando el sandbox no tiene acceso a infraestructura real) si se quiere
      confirmar además contra R2 de verdad.
- [x] **Segundo bug real encontrado probando contra R2 real (2026-09-07)**:
      subir un video real por `/create-room` en modo streaming a R2 respondía
      `200` con un `size` correcto, pero el objeto quedaba en el bucket con
      **0 bytes reales** — se confirmó tanto con un archivo más chico que
      `SNIFF_BYTES` como con uno más grande. Causa: el `counter` que cuenta
      bytes era un `PassThrough` con un `counter.on('data', ...)` externo —
      adjuntar un listener `'data'` a un stream lo pone en modo *flowing* de
      inmediato, así que los chunks escritos ahí se drenaban consumidos por
      ese mismo listener antes de que `r2.uploadStream` llegara a engancharse
      como consumidor real (el SDK de AWS hace un round-trip de red antes de
      empezar a leer, tiempo de sobra para que ya se haya drenado todo). El
      harness de la verificación anterior (con mock, sin ese delay real) no
      lo detectó porque consumía el stream en el mismo tick, sin darle tiempo
      al bug a manifestarse. **Fix**: reemplazar el `PassThrough`+listener por
      un `Transform` propio que cuenta bytes en su método de escritura, sin
      ningún listener externo — el lado de lectura queda en pausa hasta que
      `r2.uploadStream` lo consume de verdad. Reproducido el bug en aislado,
      confirmado el fix con el mismo patrón, y re-corrido el harness de
      `_handleFile` con un delay async antes de consumir (simulando el
      round-trip real de red) — los 4 casos se comportan bien con el fix, y
      el mismo harness contra el código viejo confirma que el bug afectaba a
      los dos tamaños (chico y grande), no solo al chico.

### 2.6 Expiración de salas y limpieza de storage ✅ (resuelta el 2026-09-06, verificada en entorno real el mismo día)
- [x] **Política de expiración: 24hs sin actividad (decisión de producto tomada
      el 2026-09-06)**. "Actividad" reusa exactamente lo que ya disparaba
      `roomStore.saveRoom()` desde fases anteriores (join, play/pause/seek,
      chat, mute, traspaso de host, cambio de cinta) — `saveRoom()` ahora
      estampa `room.lastActivity = Date.now()` en cada llamada, mutando el
      objeto real en memoria.
  - [x] TTL nativo de Redis: `saveRoom()` guarda la key con `EX ROOM_TTL_SECONDS`
        (configurable con `ROOM_TTL_HOURS`, default 24) — se refresca en cada
        guardado, así que solo expira sola si de verdad pasaron 24hs sin
        ninguna actividad. Cubre el caso "el proceso está caído": la key
        desaparece de Redis sin depender de que nada la barra activamente.
  - [x] Barrido activo en memoria (`sweepExpiredRooms` en `server.js`, cada
        `ROOM_SWEEP_INTERVAL_MS` — default 30min, más una pasada inicial al
        arrancar): el TTL de Redis por sí solo no le avisa a `rooms` en
        memoria (la fuente de verdad para lecturas) que una key expiró. El
        barrido saca la sala de `rooms`, la borra de Redis, y si quedaba
        alguien conectado (caso raro tras 24hs+ sin actividad) le avisa y lo
        desconecta.
  - [x] **Decisión de producto: el video asociado NO se borra al expirar la
        sala** — queda en la biblioteca compartida para reutilizarse en otra
        sala. Solo se pierde el chat/config/participantes de esa sala
        puntual.
- [x] Job periódico:
  - [x] Limpieza automática de subidas multipart abandonadas en R2:
        `sweepAbandonedMultipartUploads` en `server.js` corre sola cada
        `MULTIPART_SWEEP_INTERVAL_MS` (default 24hs) y cancela las que
        superen `MULTIPART_ABANDON_DAYS` (default 2) sin completarse —
        mismo mecanismo que ya exponía `scripts/r2-cleanup-multipart.js`
        (que se mantiene intacto para forzarlo a mano cuando haga falta).
  - [x] Reporte (no automático a propósito) de videos "huérfanos": nuevo
        `scripts/library-orphan-report.js` (`npm run library:orphans`) lista
        videos de la biblioteca sin ninguna sala activa usándolos y con más
        de `LIBRARY_ORPHAN_DAYS` (default 30) de antigüedad, cruzando la
        biblioteca contra las salas activas recuperadas desde Redis. Solo
        borra con `--delete` explícito, y se corta sin reportar nada si
        Redis no responde (sin saber con certeza qué está en uso, no vale la
        pena arriesgar un falso positivo). Se dejó como reporte manual y no
        como borrado automático porque, a diferencia de la expiración de
        salas (una decisión ya tomada y acotada), borrar videos de la
        biblioteca sin que una persona lo confirme es un riesgo más alto
        (podría ser una cinta guardada para la próxima peliculeada).
- [x] Límite de storage: `MAX_LIBRARY_VIDEOS` y `MAX_LIBRARY_SIZE_GB`
      (`server.js`, `checkStorageLimits`), ambos opcionales e independientes
      (0 = sin límite, el default), chequeados antes de aceptar una subida
      **nueva** (`/create-room`, `/room/:id/change-video`,
      `/api/uploads/presign`) — no en las rutas que reusan una cinta ya
      subida, que no suman nada a la biblioteca. Falla "abierta" si el
      chequeo mismo falla (ej. R2 lento): es un límite de costo, no de
      seguridad, no debería bloquear una subida legítima por un error de
      este chequeo puntual.
- [x] **Verificado end-to-end en un entorno real** (Windows, Redis y R2
      reales, no solo en el sandbox donde se escribió el código): expiración
      de sala confirmada por HTTP (`404`) y por Redis (`TTL`/`EXISTS`), el
      video de la sala expirada siguió disponible en la biblioteca, el
      límite de storage rechazó una subida nueva con `413`, y el reporte de
      huérfanos listó correctamente los candidatos. En el camino se encontró
      y corrigió un bug real (`LIBRARY_ORPHAN_DAYS=0`/`MULTIPART_ABANDON_DAYS=0`
      caían al default por el patrón `parseFloat(...) || N`, que trata `0`
      como si no hubiera venido nada — reemplazado por un chequeo explícito
      con `Number.isFinite`). Detalle completo en `docs/CHANGELOG.md`. Queda
      sin confirmar en positivo (no bloqueante) la cancelación automática de
      una subida multipart real abandonada, por no haber ninguna disponible
      en el momento de probar.

### 2.7 Límite de tamaño de subida vía Cloudflare Tunnel/Proxy ✅ (resuelta el 2026-09-06, solo en modo R2)
- [x] **Encontrado probando en producción real** (dominio
      `sala.movienight-palomitasjuntos.uk`, detrás de Cloudflare): un archivo
      de prueba de 1KB sube sin problema, pero un video real (mp4 de tamaño
      normal) devuelve `413 Payload Too Large` con página de error de
      **Cloudflare**, no de Express/Multer — el request ni siquiera llega al
      server.
- [x] **Causa**: Cloudflare (proxied, no solo como túnel "gris") limita el
      tamaño máximo de request que deja pasar según el plan de la cuenta —
      100MB en Free/Pro, 200MB en Business, configurable hasta más en
      Enterprise. Esto es independiente de cualquier límite que se configure
      en Multer o en Express — el corte pasa *antes* de que el tráfico
      llegue al proceso Node.
- [x] **Resuelto (en modo R2): subida directa a R2 desde el navegador vía URL
      prefirmada.** Nueva función `r2.getPresignedUploadUrl(key, contentType,
      expiresInSeconds)` en `lib/r2.js` (`PutObjectCommand` +
      `getSignedUrl` de `@aws-sdk/s3-request-presigner`, nueva dependencia) y
      nueva ruta `POST /api/uploads/presign` (protegida con el mismo
      `requireUploadAuth` de siempre) que devuelve `{ key, uploadUrl,
      expiresIn }`. El flujo completo, implementado en `public/index.html`
      (crear sala) y `public/library.html` (cambiar cinta desde una sala
      activa): 1) el cliente pide la URL prefirmada, 2) sube el archivo
      DIRECTO a R2 con esa URL (el binario nunca atraviesa el Cloudflare
      Tunnel/proxy — solo viajan por ahí las rutas HTTP livianas), 3) confirma
      al server que terminó, reusando **las rutas que ya existían**
      (`POST /create-room-from-upload` y
      `POST /room/:id/change-video-from-upload`) sin tocarlas: esas rutas ya
      sabían recibir la key de un archivo ya presente en el bucket, solo que
      hasta ahora esa key siempre venía de una subida hecha por el propio
      server — no necesitan saber la diferencia. `/create-room` y
      `/room/:id/change-video` (las rutas viejas de multipart) se mantienen
      intactas como fallback.
- [x] **Modo disco local sigue exactamente igual que antes** (limitación
      conocida, no resuelta por este cambio): `POST /api/uploads/presign`
      responde `404` si `r2.isR2Enabled()` es `false` (no hay a dónde apuntar
      una URL prefirmada de S3 sin un bucket configurado), y el cliente cae
      automáticamente al flujo clásico de multipart directo a `/create-room`
      / `/room/:id/change-video` — mismo límite de Cloudflare que antes si se
      comparte por Tunnel proxied. Quien quiera subir videos reales sin
      límite de tamaño necesita configurar R2 (ver README).
- [x] **Paso de infraestructura que queda a cargo de quien despliega, no
      automatizable desde el código**: el bucket de R2 necesita una regla de
      **CORS** que permita `PUT` desde el origen de la sala (el navegador
      hace el request directo contra el endpoint de R2, un origen distinto al
      de la sala) — documentado paso a paso en el README, sección "Subida
      directa a R2", con el JSON de ejemplo para pegar en el dashboard de
      Cloudflare. Sin esta regla, la subida directa falla con un error de
      CORS (no un `413`) — el resto del sitio sigue funcionando igual.
- [x] **Limitación conocida y documentada, no resuelta**: la URL prefirmada
      firma un `PutObjectCommand` (PUT simple), no una subida multipart — el
      límite de un PUT simple contra S3/R2 es **5GB por objeto**. Para
      películas muy pesadas (4K, o encoding poco eficiente) puede no
      alcanzar. El camino multipart prefirmado (`CreateMultipartUpload` +
      `UploadPart` firmado por parte + `CompleteMultipartUpload`) resolvería
      esto pero implica bastante más trabajo del lado del cliente (armar los
      chunks, reintentar partes sueltas) — queda anotado como posible mejora
      futura si este límite resulta un problema real en la práctica, no
      bloquea el caso de uso típico.
- [ ] Alternativa más simple pero menos flexible, sigue sin evaluarse: si el
      dominio se sirve como túnel "gris" (DNS only, sin el proxy naranja de
      Cloudflare) en vez de proxied, el límite de payload no aplica — a
      evaluar el trade-off (se pierden protecciones de Cloudflare como
      DDoS/WAF delante del server). Sigue siendo relevante solo para el modo
      disco local, ya que el modo R2 no depende de esto.
- [x] **Bug bloqueante encontrado y resuelto (2026-09-06), antes de la prueba
      contra R2 real**: `@aws-sdk/client-s3` (desde v3.729.0) calcula por
      default un checksum CRC32 y lo agrega a cualquier `PutObject` —
      incluida una URL prefirmada, donde ese checksum queda calculado sobre
      un body vacío (el archivo real no existe todavía al momento de firmar)
      y R2 lo rechaza con `501 NotImplemented` apenas se usa la URL. Habría
      roto la subida directa con cualquier archivo real. Confirmado
      localmente (comparando la URL firmada con y sin el fix, sin necesitar
      un bucket real — la firma se arma enteramente en el proceso Node) y
      resuelto agregando `requestChecksumCalculation: 'WHEN_REQUIRED'` +
      `responseChecksumValidation: 'WHEN_REQUIRED'` al `S3Client` en
      `lib/r2.js` (recomendación oficial de Cloudflare para este SDK contra
      R2). Detalle completo en `docs/CHANGELOG.md`, entrada del mismo día.
- [x] **Probado end-to-end contra un R2 real (2026-09-06)**: con el fix del
      checksum ya aplicado y la regla de CORS del bucket configurada
      correctamente (`PUT` + header `Content-Type` permitido, para el origen
      real de la sala), se confirmaron los cuatro pasos que importan: pedir
      la URL prefirmada, subir un archivo de video real con ella (no uno de
      prueba de pocos KB), confirmar la sala vía `/create-room-from-upload`,
      y verificar en el dashboard de R2 que el objeto quedó en el bucket con
      el nombre esperado (`<hex>__<nombre-original>`). La sala creada
      reproduce el video sin problemas, sirviéndolo directo desde R2. Con
      esto, la Fase 2.7 queda **completa del todo** — no quedan ítems
      pendientes en esta fase (el límite de 5GB por archivo sigue siendo una
      limitación conocida y documentada, no algo a resolver acá).

---

## Fase 2bis — Cuentas de usuario reales ✅ (completa el 2026-09-06)

Esto reemplaza lo que antes estaba anotado como "posible, a futuro" en la
Fase 6 — al confirmarse en Fase 0 que sí va a haber login, este es trabajo
real, no opcional. Es un cambio de arquitectura más grande que el resto de la
Fase 2, conviene tratarlo como su propio bloque:

- [x] **Modelo de usuario** ✅ (resuelto el 2026-09-05): tabla `users` en
      **PostgreSQL** (motor separado de Redis — Redis sigue siendo solo para
      el estado efímero de las salas, ver `docs/MEMORIA.md`). Nuevo
      `lib/db.js`: pool de conexiones (`pg`), migraciones idempotentes
      (`CREATE TABLE IF NOT EXISTS`, corridas al arrancar antes de aceptar
      tráfico), `id` UUID (vía `pgcrypto`, para no exponer cantidad/orden de
      registro a través de un id autoincremental), índice único
      case-insensitive sobre `email` (`LOWER(email)` — dos emails que solo
      difieren en mayúsculas son la misma cuenta). Mismo criterio de "fallar
      rápido" que ya usan Redis/R2: si `DATABASE_URL` está configurada y
      Postgres no responde al arrancar, el server no arranca; sin
      `DATABASE_URL`, las cuentas de usuario quedan deshabilitadas pero el
      resto de la app (salas anónimas por `hostToken`) sigue funcionando
      igual que antes — no es un escape hatch de producción como
      `DISABLE_REDIS`, es simplemente un feature opcional todavía no
      activado. Integrado también en el healthcheck (`checks.postgres`) y en
      el graceful shutdown (cierra el pool con `pool.end()`).
- [x] **Registro y login** ✅ (resuelto el 2026-09-05, sin login social todavía):
      `POST /auth/register` y `POST /auth/login` en `server.js`. Contraseña
      hasheada con **bcrypt** (reusa `hashPassword()`/`verifyPassword()`, la
      misma función de la Fase 2.1 — no hizo falta duplicar lógica de
      hashing). Validación de formato de email y mínimo 8 caracteres de
      contraseña en registro; mensaje de error **genérico** en login
      ("Email o contraseña incorrectos") tanto si el email no existe como si
      la contraseña está mal, para no dejar enumerar qué emails tienen
      cuenta registrada. Rate limiting con el mismo `makeAttemptLimiter()` de
      la Fase 2.2 (3 intentos fallidos → bloqueo 15 min), pero con clave
      `ip:email` — distinto de `join-room` (`ip:roomId`) y de
      `requireUploadAuth` (`ip` solo): así errar la contraseña de una cuenta
      no bloquea el intento de otra cuenta desde la misma IP, y probar el
      mismo email desde IPs distintas no permite saltarse el límite.
      Probado end-to-end: registro con email duplicado (incluso con
      may/min distinta, ej. `Ana@Test.com` vs `ana@test.com`) → 409; email
      inválido → 400; contraseña corta → 400; login con email en mayúsculas
      → funciona igual (case-insensitive); 3 contraseñas incorrectas
      seguidas → bloqueo, y la contraseña CORRECTA inmediatamente después
      del bloqueo también queda bloqueada durante la ventana de 15 min
      (mismo comportamiento ya esperado de `join-room`, Fase 2.2).
      **Todavía no implementado** (ver puntos siguientes, sin tocar por
      ahora): esto NO deja una sesión iniciada en el navegador — `/auth/login`
      solo confirma que las credenciales son válidas y devuelve `id`/`email`,
      nada más. Login social queda evaluado pero no encarado.
- [x] **Sesiones** ✅ (resuelto el 2026-09-05): reemplazado el "no dejar nada
      iniciado en el navegador" por una sesión de servidor real. Se optó por
      cookie `httpOnly` + `express-session`, respaldada en Redis (no JWT):
      encaja mejor con lo que ya tiene el proyecto (Redis ya es una
      dependencia obligatoria para las salas, ver Fase 1.1) y permite
      revocar una sesión al toque (borrar la key), algo que un JWT de larga
      vida no da gratis sin sumar una lista de revocación aparte. En vez de
      sumar `connect-redis` (su versión moderna tiene como peer dependency
      el cliente `redis` oficial, no `ioredis`, el que ya usa todo el
      proyecto) se implementó un store propio y chico, `lib/sessionStore.js`,
      sobre la misma conexión de Redis que ya expone `lib/roomStore.js`
      (`roomStore.getClient()`) — mismo criterio minimalista que ya usa el
      proyecto en otros lugares (ej. `loadDotEnv()` en vez de la librería
      `dotenv`). Cookie `movienight.sid`: `httpOnly`, `sameSite: lax`,
      `secure` por defecto (escape hatch `SESSION_COOKIE_INSECURE=1` solo
      para desarrollo local sin HTTPS, mismo criterio que `DISABLE_REDIS`),
      30 días con renovación automática en cada request de alguien logueado
      (`rolling: true`). `SESSION_SECRET`: se genera al azar si no está en
      el `.env` (mismo patrón que `LIBRARY_PASSWORD`), con la salvedad de
      que acá el efecto de que cambie en cada reinicio es desloguear a todo
      el mundo, no solo un detalle cosmético. `POST /auth/login` exitoso
      llama a `req.session.regenerate()` (mitiga session fixation: un
      `sid` que el navegador ya traía de antes del login no sobrevive) y
      recién ahí guarda `userId`/`email`, con `req.session.save()` explícito
      para responder 500 en vez de un 200 engañoso si el guardado en Redis
      falla. Nuevas rutas: `POST /auth/logout` (`req.session.destroy()`,
      borra la key en Redis y expira la cookie) y `GET /auth/me` (para que
      el frontend pueda preguntar el estado de sesión sin poder leer la
      cookie, que es `httpOnly` a propósito). Si `DISABLE_REDIS=1`
      (desarrollo local sin Redis) el middleware cae al `MemoryStore` que
      trae `express-session` por default, con el mismo tipo de aviso por
      consola que ya usan `roomStore.js`/`lib/db.js` para sus propios escape
      hatches.
      Probado end-to-end con Redis y Postgres reales: registro → login (el
      `Set-Cookie` de la respuesta trae los flags esperados; confirmado
      además que **sin** `SESSION_COOKIE_INSECURE=1` la cookie efectivamente
      no se manda sobre HTTP plano — comportamiento correcto y esperado del
      flag `secure`, no un bug) → sesión visible en Redis con prefijo
      `movienight:sess:` → `GET /auth/me` la reconoce → `POST /auth/logout`
      la borra de Redis y expira la cookie → `GET /auth/me` vuelve a
      `loggedIn: false`.
      **Todavía no reemplaza `hostToken`** como forma de probar la identidad
      del host — eso es exactamente el punto siguiente de esta fase, ver
      abajo.
- [x] **Quién puede crear salas** ✅ (decidido y resuelto el 2026-09-06):
      se mantiene el mismo criterio que ya usaba el proyecto — conocer la
      `LIBRARY_PASSWORD` compartida (vía `requireUploadAuth`), **no** hace
      falta cuenta registrada ni verificación de email. Motivo: todavía no
      hay UI de login (ver Fase 0), así que exigir cuenta dejaría sin poder
      crear salas a todo el grupo actual; y verificar email sería
      sobre-ingeniería para un grupo que ya comparte una contraseña de por
      sí. Revisar esta decisión si/cuando haya UI de login real y se quiera
      cerrar del todo el modo anónimo.
      **Se encontró de paso un gap real** al revisar esto: `/create-room`
      exigía `LIBRARY_PASSWORD` (`requireUploadAuth`), pero
      `/create-room-from-upload` (crear sala reusando una cinta ya subida a
      la biblioteca) **no pedía ninguna contraseña** — cualquiera que
      supiera o adivinara un filename podía crear salas sin límite, sin
      pasar por ningún control. Corregido: se agregó `requireUploadAuth`
      también a esa ruta, y `library.html` ahora usa `mnLibraryFetch` (ya
      maneja el prompt/reintento ante un 401) en vez de `fetch` directo
      para esa llamada. Probado end-to-end: sin contraseña → 401 con
      `attemptsLeft`; con la contraseña correcta → 200 y crea la sala; 3
      contraseñas incorrectas seguidas → bloqueo 429 por 15 min, mismo
      comportamiento que el resto de las rutas con `requireUploadAuth`.
      **Actualización 2026-10-27:** el criterio de arriba sigue siendo el
      comportamiento por defecto, pero ya no está fijo: cinco interruptores
      del panel de admin (`ALLOW_ANONYMOUS_ROOMS`, `ALLOW_LIBRARY_PASSWORD`,
      `ALLOW_REGISTRATION`, `REQUIRE_ACCOUNT_TO_JOIN` y
      `HOST_AUTO_TRANSFER`) permiten cerrar el modo anónimo, la contraseña
      compartida, el registro o la entrada sin cuenta, sin tocar código.
      Detalle y límites en `docs/PLAN-INTERRUPTORES.md`. Pendiente antes de
      salir a producción: elegir los valores definitivos de los cinco.
- [x] **Migración del rol de host** ✅ (resuelta el 2026-09-05 para salas
      creadas con sesión iniciada): `room.hostSocketId` sigue siendo, sin
      cambios, la fuente de verdad de "quién controla la sala ahora" (ver
      `docs/MEMORIA.md`, sección de roles) — lo que cambió es cómo se
      prueba "soy el dueño de esta sala". Nuevo campo `room.ownerUserId`
      (persistido en Redis igual que `hostToken`/`passwordHash`), seteado
      desde `req.session.userId` al crear la sala si hay sesión iniciada
      (si no, queda `null` y la sala sigue el esquema anónimo de siempre —
      no hay UI de login todavía, sigue siendo el caso normal). Nuevo
      helper `isRoomOwner(room, { hostToken, sessionUserId })` en
      `server.js`, punto único que reemplaza las comparaciones sueltas de
      `hostToken` de antes: sala con dueño → solo la sesión autenticada
      alcanza (`hostToken` ya no sirve, aunque coincida); sala sin dueño →
      sin cambios. Actualizado en `join-room` (Socket.io) y en las tres
      rutas HTTP que dependían de `hostToken` (`change-video`,
      `change-video-from-upload`, `upload-subtitle`). Para que Socket.io
      pueda leer `req.session`, se agregó `io.engine.use(sessionMiddleware)`
      (soportado desde Socket.io 4.6+) — sin cambios necesarios del lado
      del cliente, la misma cookie `movienight.sid` alcanza también para
      el handshake de Socket.io.
      Probado de punta a punta el flujo anónimo con un server real
      (`DISABLE_REDIS=1`): crear sala sin sesión → `join-room` con el
      `hostToken` correcto da host, con uno inválido no; `upload-subtitle`
      con `hostToken` inválido → 403, con el correcto → 200 — confirma que
      el esquema sin cuentas sigue exactamente igual que antes de este
      cambio.
      **Camino "con dueño" probado end-to-end (2026-09-06)**, con Redis y
      Postgres reales arriba (no había Postgres disponible cuando se hizo
      el cambio original): registro → login → `create-room` con la cookie
      de sesión puesta → confirmado `ownerUserId` guardado en Redis con el
      `userId` de la cuenta. Sobre esa sala, los 4 casos que importan dan
      el resultado esperado, tanto por HTTP (`upload-subtitle`) como por
      Socket.io (`join-room`, con un cliente `socket.io-client` real
      mandando la cookie `movienight.sid` en el handshake):
      hostToken solo sin sesión → no autoriza; cookie del dueño sin
      hostToken → sí autoriza; hostToken correcto + cookie de **otra**
      cuenta registrada → no autoriza; y una sala creada sin sesión
      (anónima) con hostToken correcto → sigue autorizando igual que
      siempre. Confirma que `io.engine.use(sessionMiddleware)` efectivamente
      deja `socket.request.session` disponible en el handshake de
      Socket.io tal como se esperaba por lectura de código. Este punto
      queda cerrado del todo.
- [x] **La biblioteca deja de depender de una única `LIBRARY_PASSWORD`
      compartida** ✅ **(resuelto 2026-09-06)**: `requireLibraryAuth` y
      `requireUploadAuth` aceptan ahora una sesión de cuenta real como
      alternativa a la contraseña compartida — los dos caminos conviven,
      ninguno reemplaza al otro (el grupo sin cuenta no pierde acceso a
      nada). Se sumó la UI mínima de login/registro/logout que faltaba
      (`index.html`, `library.html`, encadenando `mnPrompt`). Sigue siendo
      una sola biblioteca compartida entre todos (decidido en Fase 0):
      cambió el control de acceso, no la biblioteca en sí. Probado
      end-to-end con Redis y Postgres reales (ver `docs/CHANGELOG.md`,
      entrada del mismo día).
- [x] **Recuperación de contraseña** ✅ **(resuelto 2026-09-06)**: flujo
      completo de "olvidé mi contraseña" vía **Resend** (`lib/mailer.js`,
      HTTP directo, sin SMTP propio). Tokens de un solo uso con
      vencimiento de 1 hora, mensaje siempre genérico para no permitir
      enumerar cuentas, limitador propio de 3 pedidos/hora. Desde el
      2026-12-04 requiere `RESEND_API_KEY` y `APP_BASE_URL` HTTPS, con
      canje atómico en Postgres y enlaces excluidos de los logs. La
      prueba original end-to-end con Postgres real cubrió el reseteo
      exitoso, token invalidado tras usarse, login viejo falla / nuevo
      funciona, rate limiting confirmado. Detalle completo en
      `docs/CHANGELOG.md`.

Con esto, la **Fase 2bis queda completa** — no quedan ítems pendientes en
esta fase.

---

## Fase 3 — Escalado horizontal (pospuesta — ver decisión de Fase 0: una sola
instancia alcanza por ahora. Queda documentada para cuando haga falta retomarla)

- [ ] Adoptar `@socket.io/redis-adapter` para que los eventos de Socket.io
      (sync, chat, reacciones) se propaguen entre instancias — sin esto, dos
      usuarios de la misma sala conectados a instancias distintas no se ven entre
      sí.
- [ ] Configurar *sticky sessions* en el load balancer (necesario para que un
      mismo cliente de Socket.io siga hablando con la misma instancia durante el
      handshake, salvo que se use transporte solo-websocket).
- [ ] Mover cualquier estado que quede en memoria de proceso (además de `rooms`,
      ya cubierto en 1.1) a Redis, para que no importe a qué instancia responde
      cada request.

---

## Fase 4 — Observabilidad ✅ (completa el 2026-09-07)

- [x] Logs por operación R2 (2026-11-25): evento seguro con operación/código/hora, metadatos permitidos y protección del mismo error reenviado; aviso de arranque neutral. PR #9 integrado y desplegado; cinco regresiones también pasan en la imagen real con SDK simulado y Pino real, suite **205/205** y lint. Se mantienen contador, reintentos y errores originales. No se provocó un fallo del bucket real.

- [x] Diagnóstico de los 6 errores R2 (2026-11-25): timeout de arranque y último fallo DNS confirmados; contador estable más de 30 min, salud 200 y comprobaciones actuales de R2/DNS/TLS correctas por IPv4. IPv6 sin ruta. Inferencia de incidente transitorio, sin atribución individual de los seis eventos ni cambios/reinicios; detalles y límites en `DIAGNOSTICO-R2.md`.

- [x] Logs estructurados (JSON) en vez de `console.log` ✅ (casilla marcada el 2026-11-22 tras verificar el código: `lib/logger.js` usa `pino`, y en `server.js` ya no queda ninguna llamada a `console.log`, solo un comentario) — más fácil de indexar en
      cualquier servicio de logs (Datadog, Better Stack, CloudWatch, etc. según
      el hosting elegido).
- [x] Reporte de errores (**Sentry**) para enterarse de excepciones en
      producción sin depender de que alguien mire la consola del server a mano. Opcional vía
      `SENTRY_DSN`: sin configurarlo, el server sigue funcionando igual. Captura errores HTTP, de
      Socket.io y globales sin duplicarlos, con redacción de secretos antes de enviar.
- [x] Métricas básicas ✅ (completa el 2026-09-07): `GET /metrics` — salas
      activas, usuarios conectados, uploads en curso, errores de R2 vistos
      hasta ahora. `lib/metrics.js` (contadores en memoria, una sola
      instancia según Fase 0) y `withR2ErrorTracking` en `lib/r2.js`. Se
      empezó con un endpoint simple, tal como decía este ítem — no hace
      falta Prometheus/Grafana todavía. Protegido opcionalmente con
      `METRICS_TOKEN`, excluido del rate limiter general (mismo criterio
      que `/health`). Detalle completo en `docs/MEMORIA.md` y
      `docs/CHANGELOG.md`.
- [x] Alertas mínimas ✅ (completa el 2026-09-07): nuevo `lib/alerts.js`, un job
      interno (`server.js`, `runAlertChecks`) que corre cada `ALERT_CHECK_INTERVAL_MS`
      (default 1 min) reusando `computeHealthStatus()` (la misma función que ya usa
      `/health`, sin duplicar lógica) y `metrics.snapshot()`. Manda un email vía
      `lib/mailer.js` (reusa Resend, ya integrado desde la Fase 2bis) si el healthcheck
      lleva `ALERT_HEALTH_FAILURE_THRESHOLD` chequeos seguidos en falla (default 3, para
      no disparar por un timeout aislado), o si `r2ErrorCount` sube desde el último
      chequeo. Un `ALERT_COOLDOWN_MS` (default 30 min) evita reenviar en cada chequeo
      mientras el problema siga sin resolverse, y un único email de "recuperado" avisa
      cuando vuelve a estar sano. Todo opcional: sin `ALERT_EMAIL_TO` configurada, no
      arranca ningún chequeo de más (mismo criterio que Sentry/Resend/R2/Postgres —
      feature no activada, no un escape hatch). Sin `RESEND_API_KEY`, la alerta se
      loguea por consola en vez de mandarse (mismo fallback que ya usaba
      `sendPasswordResetEmail`). Probado en sandbox: reproducido el ciclo completo
      (bajo el umbral → sin alerta, cruza el umbral → alerta, sigue fallando en
      cooldown → sin alerta nueva, se recupera → email de "recuperado", vuelve a
      fallar → nuevo ciclo de alerta) con un harness aislado, y contra un servidor
      real con credenciales de R2 inválidas (el healthcheck y el contador de errores
      de R2 dispararon ambas alertas como se esperaba). Detalle completo en
      `docs/CHANGELOG.md`.

---

## Fase 5 — Calidad de código y proceso

- [x] Auditoría de dependencias (2026-11-25): cinco paquetes de producción y nueve con desarrollo, versiones contrastadas con runtime y fuentes oficiales; segunda revisión limitada de Copilot. Propuesta de lockfile dentro de rangos directos existentes, auditorías en 0 y copia aislada con instalación limpia/tests **223/223**/lint/check de fuentes correctos. Informe en `AUDITORIA-DEPENDENCIAS.md`.
- [x] Dependencias desplegadas y aceptadas (2026-11-25, PR #17): HTTP/Socket.IO local correcto y dominio comprobado con Chrome/Edge; una recreación solo de app desde `1270353`, Redis/Postgres conservados y 29 archivos contrastados. Panel final con 0 salas/conexiones/subidas y cinco interruptores por defecto. Informe y cierre en el mismo PR; límites de autoplay/archivos/móvil en `AUDITORIA-DEPENDENCIAS.md`.
- [x] Separar errores del parser JSON/gzip del middleware de subidas (2026-11-25): callback del parser con 400/413/415 y 500 interno genérico, sin registrar/reflejar el cuerpo recibido. Conserva opciones/límite y respuestas de Multer/validación/storage; delegación saneada si ya se enviaron headers. Ocho regresiones HTTP locales: cinco de las siete iniciales fallaban antes y todas pasan después, sin servicios reales.
- [x] Errores JSON desplegados y aceptados (2026-11-25, PR #18): una recreación solo de app desde `58bffce`, Redis/Postgres conservados y tres archivos contrastados. HTTP interno/dominio con 400/413/415 correctos, API/salud 200; Chrome admin/biblioteca y Edge login ficticio/anónimo correctos. Panel final 0 salas/conexiones/subidas y cinco valores por defecto. Cierre en el mismo PR; tabla/límites en `ERRORES-JSON.md`. No equivale a una subida real ni a fallos internos provocados en el dominio.
- [x] Recuperación de autoplay comprobada en Edge (2026-11-25): recarga reproduciendo bloqueada; pulsar «Sala» y sincronizaciones posteriores reanudan. Pausa/reproducción desde Chrome host correctas; sala cerrada, 0 salas/conexiones/subidas y cinco valores por defecto. PASS con dos rechazos de autoplay previos a interactuar; tabla/límites en `ACEPTACION-AUTOPLAY.md`. Solo documentación, sin despliegue.
- [x] Aviso y botón «Reanudar video» preparados en el mismo PR #19 (2026-11-25): captura de `play()` en todos los caminos, espera de interacción y limpieza/protección con pausa, nueva cinta, fin y promesas/callbacks de metadatos tardíos. Trece regresiones; suite 244/244, lint/fuentes/sintaxis y Chrome/Edge con fixture local correctos, 0 sync del invitado. Sin relajar políticas ni conceder controles de host.
- [x] Autoplay desplegado y aceptado en el mismo PR #19 (2026-11-26), código final `2bceabc`: dos recreaciones solo de app, Redis/Postgres conservados durante actualización final tras recuperar el entorno detenido. Quince regresiones/suite 246/246 y lint/sintaxis correctos; dominio con aviso/reintento/pausa correctos y muestras de desfase de 0,2–0,7 s tras corregir los ~3 s iniciales. Sala `e1e3f1` cerrada, panel 0 salas/conexiones/subidas y defaults. Móvil/fullscreen/archivos pendientes; tablas/límites en `ACEPTACION-AUTOPLAY.md`.
- [x] Migrar Multer a 2.5.0 (2026-11-26, PR #20): disco, subtítulos en memoria y R2 por streaming con límites multipart explícitos y limpieza al cancelar. Nueve regresiones con bytes sintéticos, suite **255/255**, lint/fuentes y auditoría correctos. `879ad2d` desplegado solo en app, Redis/Postgres conservados, salud local y HTTPS 200. La persona confirmó la subida y visualización de un `.srt`. Las pruebas manuales de video y tercer participante siguen reservadas para la persona.

- [x] Presencia y reconexión (2026-11-25): diagnóstico histórico anterior a interruptores y arreglo de admisión única/avisos solapados. PR #12 integrado y desplegado solo en app (`f473dd9`); diez regresiones, suite **215/215**, lint y Socket.IO real local correctos. Chrome/Edge: tres recargas sin avisos duplicados, solapamiento de B sin falsa salida tras 29 s, dueño recupera control al recargar y salida explícita limpia lista/contador con aviso tras 15 s. Panel final 0 salas/conexiones/subidas y cinco valores por defecto. Pendientes móvil, tercer participante independiente, archivos y fallos de red provocados; carreras internas verificadas automáticamente. Tabla y límites en `AUDITORIA-PRESENCIA.md`.

- [x] Compatibilidad LF/CRLF de `test/clientGuards.test.js` (2026-11-25): normalizar solo las lecturas de los tests. Reproducidos cuatro fallos previos; suite Windows 180/180 y lint pasan en la rama independiente. Guardianes comprobados con ambas variantes en memoria; combinado con el PR #2: **184/184**. No equivale a ejecución de navegador.

- [x] Tests, al menos para lo más crítico y menos obvio a simple vista ✅ (casilla marcada el 2026-11-22 tras verificar `test/`: `hostAuth.test.js` cubre `setHost`, `rateLimiter.test.js` y `passwordAuth.test.js` cubren contraseñas y limitador, `uploadReference.test.js` cubre el modo disco/R2; hoy son 180 tests):
  - `setHost()` (traspaso de host — ya tuvo un bug serio de hosts duplicados,
    ver `docs/historico/MEMORIA.md` 5bis, justo el tipo de lógica que se rompe fácil sin red
    de seguridad).
  - Autenticación de sala/biblioteca (contraseñas, rate limiting).
  - El modo dual disco/R2 (`isValidUploadReference`, `displayNameFor`).
- [x] CI básico (GitHub Actions) ✅ (completo el 2026-09-07): `.github/workflows/ci.yml`
      corre tests desde la entrada anterior; ahora suma `npm run lint` antes de
      `npm test`. Nuevo `eslint.config.js` (flat config), acotado al código de
      servidor (`server.js`, `lib/`, `scripts/`, `test/` — a propósito no cubre
      `public/`, JS de cliente inline sin build step). Encontró y corrigió 8
      errores reales de código (dead code, un escape de regex innecesario
      repetido en dos archivos, un catch y un mock sin el prefijo `_` que ya
      usaba el proyecto). Detalle en `docs/MEMORIA.md` y `docs/CHANGELOG.md`.
- [x] Documentar y automatizar el despliegue ✅ (completo el 2026-09-08): tres caminos
      soportados, documentados en el README ("Despliegue a producción"), ninguno asumido
      como el único porque el hosting sigue sin decidirse (Fase 0). **(A) Railway / Render
      / Fly.io**: nuevo `Dockerfile` de producción (`node:22-alpine`, sin dependencias
      nativas que compilar, usuario sin privilegios, `HEALTHCHECK` contra `GET /health`) —
      con eso, push a `main` ya es deploy automático porque esas plataformas construyen y
      redespliegan solas desde el `Dockerfile` del repo. **(B) VPS con Docker**: nuevo
      `docker-compose.yml` que bundlea la app + Redis + Postgres para un VPS chico (o solo
      la app si se prefiere Redis/Postgres administrados aparte); un comando
      (`docker compose up -d --build`) para levantar y para redesplegar. **(C) VPS sin
      Docker**: nuevo `scripts/deploy.sh` (`npm run deploy`) que junta en un solo comando
      lo que antes eran pasos sueltos a mano — frena si hay cambios sin commitear en el
      servidor, trae el último commit, `npm ci`, corre lint+tests contra el código recién
      traído (mismo criterio de "fallar rápido" que ya usa el proyecto para
      Redis/Postgres/R2 al arrancar, acá aplicado al propio despliegue) y recién ahí
      reinicia con PM2 (`pm2 reload`, sin downtime). Además, nuevo job opcional
      `deploy-vps` en `.github/workflows/ci.yml`: corre `scripts/deploy.sh` por SSH en el
      servidor después de que pasen lint+tests, pero solo si están configurados los
      secrets de GitHub (`DEPLOY_HOST`/`DEPLOY_USER`/`DEPLOY_SSH_KEY`/`DEPLOY_PATH`) — sin
      esos secrets el job se salta solo, CI sigue igual que antes. Con esto, las tres
      opciones llegan a "push a `main` = deploy automático" (o, como mínimo, un solo
      comando). **Verificado en entorno real (Windows, Docker Desktop, 2026-09-08)**:
      `docker build` de punta a punta encontró y corrigió dos bugs reales del
      `Dockerfile` — devDependencies coladas en la imagen final por el orden de los
      `COPY` (confirmado con `eslint`/163 paquetes adentro de la imagen antes del fix), y
      un `chown -R /app` de ~110s por los miles de archivos chiquitos que trae
      `@aws-sdk/client-s3` (resuelto con `--chown` en los `COPY` en vez de un `chown -R`
      aparte) — ver el detalle completo en `docs/CHANGELOG.md`. **`docker compose up`
      (Opción B) también verificado de punta a punta en entorno real (2026-09-08)**: los
      tres contenedores levantan `healthy`, el estado sobrevive a un
      `docker compose restart app`, y el flujo completo de cuenta + sala + video con R2
      funciona. En el camino se descartó una falsa alarma (las carpetas
      `@eslint`/`@eslint-community` que seguían apareciendo en `ls node_modules` son
      directorios de scope vacíos, residuo cosmético de `npm ci --omit=dev` — `eslint`
      en sí no está instalado) y se encontró un bug real pero de configuración del
      usuario, no del proyecto: un `.env` con `R2_PUBLIC_URL` mal cortado (comentario
      pegado sin salto de línea) rompía la URL del `<video src>`. Detalle completo en
      `docs/CHANGELOG.md`. Con esto no queda ningún ítem pendiente de verificación en
      la Fase 5.
- [x] Variables de entorno ✅ (completo el 2026-09-07): nuevo `lib/envValidation.js`, que corre al
      arrancar (antes de conectar a Redis/Postgres/R2) y falla rápido con un mensaje claro si detecta
      una configuración de R2 a medias (algunas de las 5 variables sí, otras no — el caso real que
      motivó este ítem, ver detalle en `docs/MEMORIA.md`) o una variable numérica con un valor
      inválido (hoy cae callada al default sin avisar). Avisa (sin frenar el arranque) si un flag
      booleano tiene un valor distinto de `"1"` (typo común y silencioso). No exige que ninguna
      variable esté seteada — todo sigue siendo opcional, mismo criterio que el resto del proyecto.

---

## Fase 6 — Producto (actualizada tras la decisión de Fase 0)

- ~~Sistema de cuentas real (login)~~ → **decidido en Fase 0: sí.** Movido a
  la **Fase 2bis**, ya no es un "posible a futuro".
- ~~Multi-tenancy~~ → **decidido en Fase 0: no hace falta.** Sigue siendo un
  solo servidor con una biblioteca compartida entre todos los usuarios,
  incluso con cuentas reales. Descartado de este plan (no solo pospuesto).
- [ ] **Términos de uso / política de privacidad** — **BORRADOR escrito
      (2026-09-10)**: `public/terms.html` y `public/privacy.html`, con
      enfoque de copyright "disclaimer fuerte" (el usuario que sube declara
      tener derechos, notificación y baja para reclamos) — elegido porque el
      registro está abierto a cualquiera, no a un grupo cerrado. **Todavía sin
      publicar ni linkear** desde ninguna página: falta completar el email de
      contacto y decidir la ley aplicable/jurisdicción (marcados como
      placeholder en ambos documentos), y decidir cuándo pasa esto a
      producción. Detalle en `docs/CHANGELOG.md` y `docs/MEMORIA.md`.

---

## Resumen — por dónde empezar

Con las decisiones de Fase 0 ya tomadas, el orden recomendado queda así:

1. **Fase 1 completa** (persistencia + manejo de errores + supervisión + healthcheck)
   — sin esto, cualquier otra mejora es sobre una base que se puede caer sin aviso
   y perder todo. La base de datos que se elija acá (Fase 1.1) conviene pensarla
   ya teniendo en cuenta que también va a alojar el modelo de usuarios de la
   Fase 2bis.
2. **Fase 2.1 y 2.2 ✅ (resueltas el 2026-09-05)** — hashing con bcrypt +
   rate limiting, cambios acotados que cierran los riesgos de seguridad más
   baratos de explotar; el hashing con bcrypt se reutiliza directo para las
   contraseñas de cuentas de usuario.
3. **Fase 2bis ✅ completa (2026-09-06)** (cuentas reales) — fue el cambio de
   mayor superficie de esta ronda: modelo de usuario, registro/login,
   sesiones reales, migración del rol de host, biblioteca por sesión y
   recuperación de contraseña. Ver `docs/MEMORIA.md` y `docs/CHANGELOG.md`
   para el detalle de cada paso.
4. **Fase 2.7 ✅ completa (2026-09-06, en modo R2)** — subida directa a R2 vía
   URL prefirmada, resuelve el hallazgo bloqueante del `413` de Cloudflare.
   Se encontró y resolvió un segundo bug bloqueante (checksum CRC32 del SDK
   de AWS, ver detalle en la sección de la fase) antes de la prueba real, y
   se confirmó todo el flujo de punta a punta contra un bucket de R2 real
   (CORS configurado, subida real, objeto verificado en el bucket, sala
   reproduciendo el video). No quedan ítems pendientes en esta fase.
5. **Fase 2.6 ✅ completa (2026-09-06)** (expiración de salas/storage) — salas
   con TTL de 24hs sin actividad (video NUNCA se borra al expirar, decisión de
   producto), límites opcionales de storage de la biblioteca, y limpieza
   automática de subidas multipart abandonadas en R2. Ver `docs/MEMORIA.md` y
   `docs/CHANGELOG.md` para el detalle.
6. **Fase 2.4 ✅ completa (2026-09-06)** (headers de seguridad) — `helmet` con
   una Content-Security-Policy explícita (antes no había ninguna), HSTS, y CORS
   explícito (`ALLOWED_ORIGINS`) compartido entre Express y Socket.io. Ver
   `docs/CHANGELOG.md` para el detalle de las pruebas.
7. **Fase 2.5 ✅ completa (2026-09-07)** (validación real de archivos subidos)
   — video validado por magic bytes (`file-type`) en los tres caminos de
   subida (disco local, streaming a R2, y confirmación de subida directa por
   URL prefirmada), subtítulos validados por estructura real (no solo
   extensión). Se encontraron y corrigieron **dos** bugs reales en el camino
   de streaming a R2: uno de "video más chico que el umbral de sniff" que
   colgaba la subida (detectado en sandbox), y otro más serio de "0 bytes
   reales subidos pese a responder 200" (detectado recién probando contra un
   bucket R2 real) — ver el detalle de la causa y el fix en la sección 2.5.
   Probado end-to-end en modo disco local contra un servidor real, y el
   camino de streaming a R2 con harnesses aislados (mock de
   `r2.uploadStream`, con y sin delay async realista); la subida directa por
   URL prefirmada se confirmó de punta a punta contra R2 real (navegador
   real, presign → PUT directo → confirmación de sala), incluyendo el caso
   de un archivo inválido subido por ese camino (se rechaza y se borra del
   bucket correctamente).
8. **Fase 4 ✅ completa** (observabilidad): logs estructurados ✅, Sentry ✅,
   métricas básicas ✅ y alertas mínimas ✅ (completa el 2026-09-07, ver
   `docs/MEMORIA.md`). No quedan ítems pendientes en esta fase.
9. **Fase 5 ✅ completa (2026-09-08)**: tests ✅, CI con lint ✅, validar env vars ✅,
   documentar/automatizar el deploy ✅ (Dockerfile + docker-compose.yml + scripts/deploy.sh
   + job opcional de GitHub Actions, ver detalle arriba). No quedan ítems pendientes en
   esta fase — **verificado en entorno real (2026-09-08)**: `docker build` (Opción A) de
   punta a punta en Windows/Docker Desktop encontró y corrigió dos bugs reales del
   `Dockerfile` (devDependencies coladas en la imagen, `chown -R` innecesariamente lento),
   y `docker compose up` (Opción B) confirmado también de punta a punta en el mismo
   entorno (los tres contenedores sanos, estado persistente tras un restart de la app,
   flujo completo de cuenta + sala + video con R2 funcionando) — ver `docs/CHANGELOG.md`
   para el detalle completo de ambas verificaciones, incluyendo la falsa alarma de
   `eslint` descartada y el bug de `.env` (`R2_PUBLIC_URL` mal cortado) encontrado en el
   camino.
10. **Fase 3 queda pospuesta** (una instancia alcanza por ahora, según Fase 0) y
    **Fase 6 de multi-tenancy queda descartada** — no vuelven a este orden salvo
    que cambie la necesidad real de escala. Lo único que queda pendiente en todo
    el plan es, dentro de Fase 6, términos de uso/privacidad.

---

*Este documento es un plan, no un estado — a medida que se vaya resolviendo cada
punto, tacharlo acá y reflejar el cambio en `docs/MEMORIA.md` (que describe el
estado *actual* del proyecto, pensado para lectura rápida) y en
`docs/CHANGELOG.md` (donde van las nuevas entradas de ahora en adelante), siguiendo el
mismo criterio que ya usa el proyecto para el resto de los cambios.*
