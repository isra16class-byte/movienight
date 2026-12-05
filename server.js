const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { Readable } = require('node:stream');
const { Server } = require('socket.io');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const session = require('express-session');
const helmet = require('helmet');
const cors = require('cors');
const { makeClientIpPolicy } = require('./lib/clientIp');

// --- Carga variables desde un .env en la raíz del proyecto, si existe (V10) --------------------
// No se agregó la librería `dotenv` a propósito: el proyecto ya se mantiene con solo 3 dependencias
// (express, multer, socket.io), y para el formato simple que necesitamos (KEY=valor, una por línea)
// no vale la pena sumar una dependencia nueva. No pisa variables que ya vengan del entorno real
// (ej. `LIBRARY_PASSWORD=x npm start` sigue ganándole a lo que diga el .env).
function loadDotEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1); // comillas opcionales alrededor del valor
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadDotEnv();

// Validación de variables de entorno (Fase 5 del plan de producción, último punto pendiente de la
// fase) — va ACÁ, después de loadDotEnv() (para ver también lo que venga del .env) pero ANTES de
// cualquier require de un módulo que lea process.env.* en constantes de nivel de módulo (lib/r2.js
// más abajo, lib/roomStore.js, etc.) — mismo motivo por el que lib/r2.js ya tenía que ir después de
// loadDotEnv(). Ver lib/envValidation.js para el detalle de qué detecta y por qué.
require('./lib/envValidation').validateOrExit(require('./lib/logger'));

// `require('./lib/r2')` va DESPUÉS de loadDotEnv() a propósito (V17 — fix): lib/r2.js lee
// process.env.R2_* en constantes de nivel de módulo, una sola vez, en el momento en que se hace
// `require`. Si el require pasa antes de loadDotEnv() (como estaba desde la Fase 1), esas constantes
// quedan fijadas en '' para siempre, sin importar qué haya en el .env — porque Node cachea el módulo
// y no lo vuelve a ejecutar. El bug no se notaba probando con variables de entorno reales (ej.
// `R2_ACCOUNT_ID=x npm start`), porque esas ya existen en process.env antes de que arranque node —
// recién se manifestó con un usuario real usando un archivo .env.
const r2 = require('./lib/r2');

// Persistencia externa del estado de las salas (Fase 1.1 del plan de producción) — ver
// lib/roomStore.js para el detalle de qué se persiste, por qué, y el criterio de "fallar rápido" si
// Redis está configurado pero no responde.
const roomStore = require('./lib/roomStore');

// Modelo de usuario (registro/login) — Fase 2bis del plan de producción. Ver lib/db.js para el
// detalle de qué se persiste y el criterio de "fallar rápido" si Postgres está configurado y no
// responde. A diferencia de Redis, acá NO configurar DATABASE_URL es un modo válido: el resto de la
// app (salas anónimas por hostToken) sigue funcionando igual, solo /auth/* queda deshabilitado.
const db = require('./lib/db');
const driveConfig = require('./lib/driveConfig').readDriveConfig();
const { DriveError, makeDrive } = require('./lib/drive');
const { makeAndroidDrivePicker, PICKER_PATH } = require('./lib/androidDrivePicker');
const { makeDriveRepository } = require('./lib/driveRepository');
const { makeDrivePlayback } = require('./lib/drivePlayback');

// Sesiones de usuario reales (Fase 2bis del plan de producción, "Sesiones") — ver lib/sessionStore.js
// para el detalle de por qué un store propio sobre Redis en vez de una librería como connect-redis.
const { RedisSessionStore } = require('./lib/sessionStore');

// Envío de emails para "olvidé mi contraseña" (Fase 2bis del plan de producción) — ver lib/mailer.js
// para el detalle de por qué Resend y el criterio de "feature opcional" sin RESEND_API_KEY configurada.
const mailer = require('./lib/mailer');

// Validación real de archivos subidos por magic bytes/estructura (Fase 2.5 del plan de producción) —
// ver lib/fileValidation.js para el detalle de por qué no alcanza con el Content-Type que manda el
// navegador, y cómo se valida cada tipo (video por firma binaria, subtítulos por estructura).
const fileValidation = require('./lib/fileValidation');

// Logger estructurado (Fase 4 del plan de producción, "logs estructurados") — reemplaza los
// `console.log`/`console.error` de texto libre que usaba el server hasta acá. Ver lib/logger.js para
// el detalle de por qué pino, el criterio de redacción de campos sensibles, y LOG_LEVEL/LOG_PRETTY.
const logger = require('./lib/logger');
const sentry = require('./lib/sentry');

// Métricas básicas en memoria (Fase 4 del plan de producción, "métricas básicas") — contadores que
// expone `GET /metrics` más abajo (salas activas, usuarios conectados, subidas en curso, errores de
// R2). Ver lib/metrics.js para el detalle de qué se cuenta y por qué es en memoria (una sola
// instancia, Fase 0).
const metrics = require('./lib/metrics');
const alerts = require('./lib/alerts');

// Catálogo de parámetros administrables desde el panel (docs/PLAN-PANEL-ADMIN.md) — reemplaza, uno
// por uno (ver cada call site más abajo), las constantes que hasta ahora leían `process.env` una sola
// vez al arrancar. Ver lib/settings.js para el detalle de la precedencia DB→env→default.
const settings = require('./lib/settings');
const accessPolicy = require('./lib/accessPolicy');

// Seguridad de las rutas /admin/* (paso 6 del plan, ver lib/adminAuth.js): middleware `requireAdmin`
// (rol consultado a Postgres en cada request, no en la cookie de sesión) y `requireSameOrigin` (chequeo
// de Origin/Referer para los POST del panel, sección 2.4 del plan). `db`/`logger` ya están definidos
// arriba en este punto del archivo.
const { makeRequireAdmin, requireSameOrigin } = require('./lib/adminAuth');
// Avatares de cuenta (lista fija de iconos en public/avatars/, ver lib/avatars.js).
const avatars = require('./lib/avatars');
const requireAdmin = makeRequireAdmin(db, logger);

// closeRoom() (paso 5 de docs/PLAN-PANEL-ADMIN.md) — mismo motivo que setHost() en lib/hostAuth.js:
// poder testearla aislada de Socket.io, y reusarla tanto desde el barrido por TTL (sweepExpiredRooms,
// más abajo) como desde las rutas de acciones del panel de administración (paso 7: cerrar una sala
// puntual, cerrar inactivas, cerrar todas).
const { closeRoom, selectInactiveRoomIds, isValidCloseAllConfirmation } = require('./lib/roomLifecycle');

// SENTRY_DSN se lee después de loadDotEnv() (arriba), igual que DATABASE_URL/RESEND_API_KEY. Si no
// está configurado, esto no hace nada y el resto del servidor conserva exactamente el mismo modo de
// funcionamiento local que antes.
sentry.init();

// --- Manejo de errores no capturados (Fase 1.2 del plan de producción) ---------------------------
// Sin esto, un error que se escapa de cualquier lugar del código (una excepción sincrónica que nadie
// atrapó, o una Promise rechazada sin `.catch`) tira abajo el proceso Node entero sin dejar rastro
// útil más que lo que imprima Node por defecto — y con él, todas las salas activas y sus conexiones.
//
// 'uncaughtException': después de una excepción no capturada, el estado interno del proceso queda en
// una condición desconocida (puede haber quedado a mitad de escribir un archivo, un handler a medio
// ejecutar, etc.) — seguir corriendo como si nada puede esconder problemas peores. Por eso la práctica
// recomendada de Node es loguear y salir con código de error (1), no intentar "seguir vivo".
// Esto SÍ significa que, sin la Fase 1.3 (proceso supervisado, ej. PM2) todavía implementada, el
// servidor se queda caído hasta que alguien lo reinicie a mano — es la razón por la que el plan de
// producción ordena 1.2 y 1.3 juntas dentro de la misma fase.
process.on('uncaughtException', async (err) => {
  logger.fatal({ err }, 'Excepción no capturada — el proceso va a cerrarse');
  sentry.captureException(err, { tags: { source: 'uncaughtException' } });
  await sentry.flush();
  process.exit(1);
});

// 'unhandledRejection': una Promise que rechazó sin que nadie le haya puesto `.catch` (ej. un
// `await` faltante en alguna ruta async, o un error de red de R2 no atrapado). A diferencia de una
// excepción sincrónica, el estado del proceso en general sigue siendo válido — por eso acá solo se
// loguea, sin salir, para no reiniciar el servidor (y cortar todas las salas activas) por errores que
// pueden ser puntuales de una sola operación (ej. una subida a R2 que falló para un solo usuario).
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Promesa rechazada sin manejar (revisar si falta un try/catch o un .catch)');
  sentry.captureException(reason, { tags: { source: 'unhandledRejection' } });
});

const app = express();
const server = http.createServer(app);

// --- Fase 2.4 del plan de producción: CORS explícito ---------------------------------------------
// Se calcula ACÁ (antes de crear `io`) porque Socket.io necesita el mismo valor al construirse (más
// abajo) — el middleware `cors()` de Express se monta después, junto con `helmet()`. Sin esta
// variable definida (el caso típico de este proyecto: una sola sala servida por Cloudflare
// Tunnel/hosting propio, sin frontend separado en otro dominio), ninguno de los dos permite ningún
// origen cruzado — mismo comportamiento "solo mismo origen" que ya tenía la app antes de esta fase,
// ahora explícito en vez de ser solo la ausencia de configuración. Lista separada por comas (ej.
// "https://sala.tu-dominio.uk,https://tu-dominio.uk") si alguna vez hace falta permitir alguno.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const io = new Server(server, {
  cors: ALLOWED_ORIGINS.length > 0 ? { origin: ALLOWED_ORIGINS, credentials: true } : undefined
});

const { clientIp, trustProxy } = makeClientIpPolicy({
  proxyIps: process.env.TRUSTED_PROXY_IPS,
  cloudflareProxyIps: process.env.TRUSTED_CLOUDFLARE_PROXY_IPS,
});
app.set('trust proxy', trustProxy);

// Engine.IO entrega la petición HTTP que abrió el socket, con su conexión real.
function socketClientIp(socket) {
  return clientIp(socket.request);
}

// --- Fase 2.4 del plan de producción: headers de seguridad (helmet) ------------------------------
// Hasta acá el server no mandaba NINGÚN header de seguridad más allá de lo que pone Express por
// default (básicamente nada) — sin Content-Security-Policy, sin X-Frame-Options, sin
// Strict-Transport-Security, etc. `helmet()` agrega el set estándar; lo que hace falta acá es
// override puntual sobre sus defaults para que la CSP en particular no rompa nada de lo que la app
// necesita de verdad (ver cada comentario abajo).
//
// RUNNING_WITHOUT_HTTPS reusa el mismo criterio que SESSION_COOKIE_INSECURE (arriba, sección de
// sesiones): ambos existen por la misma razón real ("estoy probando en http://localhost sin
// Cloudflare Tunnel/HTTPS por delante"), así que comparten la variable en vez de sumar un segundo
// escape hatch separado para lo mismo. HSTS y `upgrade-insecure-requests` solo tienen sentido si el
// server de verdad se sirve siempre por HTTPS (el caso de producción real, vía Tunnel) — en
// desarrollo local sobre HTTP plano, mandarlos rompe la experiencia de quien está probando (el
// navegador intentaría forzar HTTPS en el próximo request).
const RUNNING_WITHOUT_HTTPS = process.env.SESSION_COOKIE_INSECURE === '1';

// Orígenes externos que la CSP necesita permitir cuando R2 está configurado (bucket público +
// endpoint de subida prefirmada) — ver lib/r2.js::getCspOrigins() para el detalle de por qué esos
// hosts en particular. Vacío en modo disco local: ahí no hace falta nada más que 'self'.
const r2CspOrigins = r2.getCspOrigins();

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // Desde el paso 5 de la conversión (sacar todo el JS inline de las páginas a public/js/*.js),
      // ninguna página necesita 'unsafe-inline' en scriptSrc: cada <script> de public/ es un
      // <script src="..."> del propio origen (/js/*.js, o /socket.io/socket.io.js que sirve este
      // mismo servidor). scriptSrcAttr sigue en 'none' (bloquea los atributos on*=).
      // Si alguien agrega un <script> inline a una página nueva o existente, esta CSP lo va a
      // bloquear: es intencional. La forma correcta de agregar JS nuevo es como archivo en
      // public/js/ referenciado con <script src="/js/...">, no inline.
      scriptSrc: [(req) => allowDrivePicker(req) ? "'self' https://apis.google.com" : "'self'"],
      scriptSrcAttr: ["'none'"],
      // Desde los 2 pasos de conversión de style="..." (los 58 estáticos pasaron a clases en
      // public/style.css y los 4 colores dinámicos de room.js a elemento.style.setProperty('--user-color', ...)),
      // ninguna página necesita 'unsafe-inline' en styleSrc: no queda ningún style="..." ni <style> en public/.
      // Si alguien agrega un style="..." o un <style> inline, esta CSP lo va a bloquear: es intencional.
      // Lo correcto es una clase en public/style.css; y para un valor dinámico, setProperty desde JS
      // (la API del DOM está permitida; un atributo style escrito en un string de HTML, no).
      // Las siete páginas usan /fonts/fonts.css y WOFF2 del propio servidor.
      styleSrc: ["'self'"],
      // 'data:' hace falta porque style.css usa un SVG de ruido como fondo vía data URL.
      imgSrc: ["'self'", 'data:'],
      fontSrc: ["'self'"],
      // 'self' + (si hay R2) el endpoint de subida prefirmada y el bucket público — el navegador
      // hace fetch()/XHR directo contra esos hosts (ver public/index.html y public/library.html,
      // putDirectToR2()).
      connectSrc: [(req) => ["'self'", ...r2CspOrigins.connectSrc,
        ...(allowDrivePicker(req) ? ['https://apis.google.com'] : [])].join(' ')],
      frameSrc: [(req) => allowDrivePicker(req) ? "'self' https://docs.google.com https://drive.google.com" : "'self'"],
      // 'self' + (si hay R2) el bucket público — de ahí sale el <video src>/<track src> que reproduce
      // cada espectador cuando el video vive en R2 en vez de en disco local.
      mediaSrc: ["'self'", ...r2CspOrigins.mediaSrc],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      // Nadie tiene por qué embeber esta app en un <iframe> de otro sitio.
      frameAncestors: ["'self'"],
      manifestSrc: ["'self'"], // manifest.webmanifest (PWA)
      workerSrc: ["'self'"], // sw.js (service worker)
      upgradeInsecureRequests: RUNNING_WITHOUT_HTTPS ? null : []
    }
  },
  hsts: RUNNING_WITHOUT_HTTPS ? false : undefined
}));

function allowDrivePicker(req) {
  return driveConfig && ['/library.html', '/library.html/', PICKER_PATH, PICKER_PATH + '/'].includes(req.path.toLowerCase());
}

app.use((req, res, next) => {
  if (allowDrivePicker(req)) res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Middleware de Express que hace cumplir el mismo ALLOWED_ORIGINS ya definido arriba (junto a la
// creación de `io`, que necesita el mismo valor para su propia config de CORS). `origin: false` le
// dice a `cors()` que no permita ningún origen cruzado cuando la lista queda vacía.
app.use(cors({
  origin: ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS : false,
  credentials: true // para que la cookie de sesión (movienight.sid) viaje si algún día se permite un origen cruzado
}));

const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// `setHeaders` para .html/.css/.js: por defecto Cloudflare cachea estáticos por extensión (CSS/JS
// sobre todo) en su borde, INDEPENDIENTEMENTE de que reiniciemos el server o el túnel — confirmado
// en producción: un cambio de `style.css` no se veía reflejado hasta purgar el caché a mano en el
// dashboard de Cloudflare, aunque el archivo en disco ya estuviera actualizado. Como este proyecto
// se actualiza seguido a mano (git am + reiniciar), preferimos que SIEMPRE se sirva la versión más
// nueva del código de la app antes que ganar unos ms de velocidad — `no-store` en el código (no en
// los uploads/thumbnails de `public/uploads`, que si se pueden cachear normalmente) evita que
// Cloudflare vuelva a guardar una copia vieja.
// Carga el manifiesto de avatares al arrancar (y calcula el hash de cada archivo para la URL). Si el
// manifiesto es inválido NO tumba el servidor: lo registra y la lista queda vacía (lib/avatars.js).
avatars.init({ log: logger });
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.(html|css|js)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-store');
  }
}));
// --- Lectura de JSON de la API -----------------------------------------------------------------
// El callback delimita los errores del parser: no deben caer en el manejador de
// subidas ni registrar err.body (podría contener credenciales). Conserva las
// opciones por defecto de express.json(), incluido el límite de 100 KB.
const parseJsonBody = express.json();
app.use((req, res, next) => {
  parseJsonBody(req, res, (err) => {
    if (!err) return next();
    if (res.headersSent) {
      return next(new Error('No se pudo leer el cuerpo JSON de la solicitud.'));
    }
    const messages = {
      400: 'El cuerpo JSON de la solicitud no es válido.',
      413: 'El cuerpo JSON supera el tamaño permitido.',
      415: 'La codificación del cuerpo JSON no está soportada.',
    };
    const status = [400, 413, 415].includes(err.status) ? err.status : 500;
    const message = messages[status] || 'No se pudo leer el cuerpo JSON de la solicitud.';
    if (status === 500) {
      // No reenviar el error original: el parser puede adjuntarle el cuerpo.
      const safeError = new Error(message);
      logger.error({ err: safeError }, message);
      reportHttpError(safeError, req, 'json parser');
    }
    return res.status(status).json({ error: message });
  });
});

// --- Sesiones de usuario (Fase 2bis del plan de producción, "Sesiones") --------------------------
// Reemplaza, para quien tiene cuenta, la idea de "confiar en lo que mande el cliente" (el esquema de
// `hostToken` en localStorage) por una sesión real de servidor: el navegador solo recibe un `sid`
// random en una cookie `httpOnly` (JS del navegador no puede leerla ni exfiltrarla por XSS, a
// diferencia de `localStorage`) — el contenido real (`userId`, `email`) vive en Redis, ver
// lib/sessionStore.js. Importante: esto todavía NO reemplaza `hostToken` como forma de probar "soy el
// dueño de esta sala" (eso es el punto siguiente de la Fase 2bis, "migración del rol de host", ver
// docs/PLAN-PRODUCCION.md) — hoy conviven los dos esquemas: `hostToken` sigue siendo la única fuente
// de verdad para el control de sala, y la sesión solo identifica "hay una cuenta logueada" para
// /auth/*. Se monta SIEMPRE (no solo si DATABASE_URL está configurada): así el middleware existe de
// entrada y las rutas de /auth/* (deshabilitadas sin Postgres, ver requireDbEnabled) simplemente no
// llegan a tocar req.session; no hay necesidad de una rama condicional acá.
//
// SESSION_SECRET: usada por express-session para firmar la cookie (detecta si alguien la modificó a
// mano, no es para cifrar el contenido — el contenido en sí vive server-side en Redis, no en la
// cookie). Mismo patrón que LIBRARY_PASSWORD (server.js, Fase 2 vieja): si no está seteada por
// variable de entorno, se genera una al azar y se avisa por consola — PERO a diferencia de
// LIBRARY_PASSWORD, acá el efecto de que cambie en cada reinicio es distinto: no rompe nada del lado
// del servidor, pero SÍ invalida de golpe todas las sesiones activas (todo el mundo queda
// desloggeado) cada vez que el proceso reinicia. Para producción real conviene fijar SESSION_SECRET
// en el .env, igual que se recomienda con LIBRARY_PASSWORD.
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const sessionSecretWasGenerated = !process.env.SESSION_SECRET;

// Duración de la sesión: 30 días por default, configurable. `rolling: true` (más abajo) hace que cada
// request autenticada empuje el vencimiento hacia adelante — una cuenta que se usa seguido no se
// desloggea sola a mitad de camino, solo si pasan SESSION_MAX_AGE_MS sin ninguna actividad.
const SESSION_MAX_AGE_MS = parseInt(process.env.SESSION_MAX_AGE_MS, 10) || 30 * 24 * 60 * 60 * 1000;

// `secure: true` en la cookie (el navegador solo la manda sobre HTTPS) es el default correcto para
// producción (Cloudflare Tunnel siempre expone HTTPS hacia afuera, ver README) — pero cortaría las
// sesiones en desarrollo local sobre http://localhost sin túnel. Escape hatch explícito
// (SESSION_COOKIE_INSECURE=1), mismo criterio que DISABLE_REDIS: nombrado para que quede clarísimo en
// los logs que es un modo degradado, nunca para producción.
const SESSION_COOKIE_INSECURE = process.env.SESSION_COOKIE_INSECURE === '1';

// Se guarda en una variable (en vez de pasarlo anónimo a app.use()) porque, desde la Fase 2bis
// ("migración del rol de host"), Socket.io también necesita poder leer/escribir esta misma sesión —
// ver `io.engine.use(sessionMiddleware)` un poco más abajo, después de que `io` ya existe.
const sessionMiddleware = session({
  // Si Redis está deshabilitado (DISABLE_REDIS=1, solo desarrollo local sin Redis a mano — ver
  // lib/roomStore.js) no tiene sentido instanciar el store propio (que asume Redis disponible): se
  // cae al MemoryStore que trae express-session por default, con el mismo tipo de aviso por consola
  // que ya usan roomStore.js/lib/db.js para sus propios escape hatches (ver el aviso en startServer()).
  // MemoryStore pierde todas las sesiones activas en cada reinicio y no sirve con más de un proceso —
  // aceptable solo porque es exactamente el mismo modo "sin persistencia real" que ya implica
  // DISABLE_REDIS=1 para las salas.
  store: roomStore.isEnabled() ? new RedisSessionStore() : undefined,
  secret: SESSION_SECRET,
  name: 'movienight.sid', // nombre propio de cookie, no el 'connect.sid' default (no anunciar la librería usada)
  resave: false, // el store propio no necesita "refrescar" en cada request sin cambios (evita writes de más a Redis)
  saveUninitialized: false, // no crear ni persistir una sesión para visitas anónimas que nunca hacen login
  rolling: true, // cada request de alguien logueado empuja el vencimiento — ver SESSION_MAX_AGE_MS arriba
  cookie: {
    httpOnly: true, // JS del navegador no puede leer esta cookie (mitiga robo de sesión vía XSS)
    secure: !SESSION_COOKIE_INSECURE,
    sameSite: 'lax', // alcanza para este caso de uso (no hay necesidad de cross-site real) y mitiga CSRF básico
    maxAge: SESSION_MAX_AGE_MS
  }
});
app.use(sessionMiddleware);

// --- Compartir la sesión con Socket.io (Fase 2bis del plan de producción, "migración del rol de
// host") ------------------------------------------------------------------------------------------
// Hasta acá, la sesión de express-session solo existía del lado de las rutas HTTP normales (/auth/*,
// etc.) — el handshake de Socket.io (io.on('connection', ...)) no pasaba por el middleware de Express
// (ver el comentario grande sobre el rate limiter general, más arriba: Socket.io intercepta su propio
// path ANTES de llegar a Express), así que `socket.request.session` no existía todavía. `io.engine.use`
// (soportado desde Socket.io 4.6+, acá estamos en 4.7.x) monta un middleware de Express directo sobre
// el motor de Engine.io que usa Socket.io por debajo — mismo objeto `req`/`res` que ve el
// handshake, así que reusa la MISMA cookie `movienight.sid` que ya manda el navegador con cualquier
// otro request del mismo origen (no hace falta nada especial del lado del cliente). Con esto,
// `socket.request.session` queda disponible en cualquier handler de socket para leer `userId`/`email`
// si hay una sesión válida — es lo que usa `isRoomOwner()` (ver más abajo) para decidir "soy el dueño
// de esta sala" sin depender de `hostToken` cuando la sala fue creada por una cuenta logueada.
io.engine.use(sessionMiddleware);

// --- Rate limiting general de rutas HTTP (Fase 2.2 del plan de producción) -----------------------
// Capa base sobre TODAS las rutas de la API (creación de sala, biblioteca, subtítulos, etc.), además
// de los límites específicos que ya existían (requireUploadAuth, y ahora join-room). Se define ACÁ,
// después de express.static y express.json(), a propósito:
//   - Después de express.static: los archivos estáticos (HTML/CSS/JS y los videos servidos desde
//     public/uploads) ya quedaron resueltos por ese middleware antes de llegar acá, así que nunca
//     pasan por este limitador — clave para no cortar la reproducción de video, que hace muchos
//     requests de tipo Range por segundo (eso NO es tráfico de "API").
//   - El handshake de Socket.io tampoco pasa por acá: socket.io intercepta las requests a su propio
//     path (/socket.io/) ANTES de que lleguen a Express (ver `new Server(server)` más abajo), así
//     que este limitador nunca ve tráfico de sync/chat/reacciones en tiempo real.
// Ventana y tope generosos a propósito (300 requests/5min por IP): esto es una red de contención
// contra abuso/bugs de cliente, no el límite fino de cada acción puntual (eso lo sigue haciendo
// requireUploadAuth para subir cintas, y el limitador nuevo de join-room para contraseñas de sala).
// `keyGenerator` reusa clientIp() para aplicar la misma confianza que los demás limitadores.
const generalApiLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  // v8 de express-rate-limit exige pasar cualquier IP por este helper (trunca IPv6 al prefijo, así un
  // mismo cliente no puede esquivar el límite rotando de dirección dentro del mismo bloque) — no
  // hacerlo con un keyGenerator custom es un error de validación al arrancar, no solo un warning.
  // El 64 va explícito a propósito: sin segundo argumento el default de la librería es /56 (no /64,
  // como decía el comentario anterior), y así queda igual que los limitadores de intentos de
  // contraseña (lib/ipKey.js). Cambiado de /56 a /64 el 2026-10-24.
  keyGenerator: (req) => ipKeyGenerator(clientIp(req), 64),
  // El healthcheck (Fase 1.5) y las métricas (Fase 4) pueden consultarse seguido por un
  // orquestador/hosting o un monitor externo — no tiene sentido que compitan por el mismo cupo que
  // el resto de la API ni que un chequeo automatizado termine bloqueado.
  skip: (req) => req.path === '/health' || req.path === '/healthz' || req.path === '/metrics'
    || (!!driveConfig && ['GET', 'HEAD'].includes(req.method) && /^\/api\/room\/[a-f\d]{6}\/media\/[\w-]{32}$/i.test(req.path)),
  message: { error: 'Demasiadas solicitudes desde esta IP. Esperá un momento y volvé a intentar.' }
});
app.use(generalApiLimiter);

// Reporta errores HTTP ya contenidos por los handlers de cada ruta. No adjuntamos req manualmente:
// las integraciones del SDK lo asocian cuando corresponde y beforeSend() redacta datos sensibles.
function reportHttpError(err, req, route) {
  sentry.captureException(err, { tags: { source: 'http', route } });
}

// --- Contraseña de biblioteca (V9) --------------------------------------------------------------
// Antes, /api/uploads (listar) y DELETE /api/uploads/:filename (borrar) no pedían nada: cualquiera
// que tuviera la URL base del server —por ejemplo, alguien a quien le reenviaron el link de UNA sala—
// podía navegar a /library.html y ver o borrar TODOS los videos subidos alguna vez, de cualquier sala,
// sin necesitar el hostToken de ninguna. Esto es independiente de la contraseña de sala (que protege
// una sala puntual) y de hostToken (que protege el control de una sala puntual): la biblioteca es
// compartida entre todas las salas del servidor, así que necesita su propio secreto, uno solo para
// todo el server (no por sala), ya que no hay sistema de cuentas.
//
// Se define con la variable de entorno LIBRARY_PASSWORD (ej. en un archivo .env o al arrancar:
// `LIBRARY_PASSWORD=lo-que-sea npm start`). Si no se define, se genera una al azar y se imprime en
// consola al arrancar — quien corre el server la comparte una sola vez con su grupo de amigos (por
// el chat que usen, no por el mismo link de la sala).
const LIBRARY_PASSWORD = process.env.LIBRARY_PASSWORD || crypto.randomBytes(4).toString('hex');
const libraryPasswordWasGenerated = !process.env.LIBRARY_PASSWORD;
// Se hashea con bcrypt de forma asíncrona dentro de startServer() (más abajo), ANTES de aceptar
// conexiones (server.listen) — no se persiste en ningún lado (LIBRARY_PASSWORD siempre sale de la
// variable de entorno o se genera de nuevo al arrancar), así que a diferencia de room.passwordHash
// no hace falta lógica de migración acá: siempre se calcula fresco con el esquema nuevo.
let libraryPasswordHash = null;

// --- Fase 4 del plan de producción: proteger /metrics opcionalmente -----------------------------
// A diferencia de /health (que solo dice "sano sí/no"), /metrics expone conteos operativos (salas
// activas, usuarios conectados) que preferimos no dejar 100% públicos por defecto en producción real
// — mismo criterio "opcional, con escape hatch documentado" que ya usa el resto del proyecto
// (LIBRARY_PASSWORD, SENTRY_DSN, etc.). Sin METRICS_TOKEN configurada, /metrics queda público (cómodo
// para desarrollo local o para un grupo chico que confía en su propia red); si se configura, hace
// falta mandarla en el header `x-metrics-token` para poder leerlo.
const METRICS_TOKEN = process.env.METRICS_TOKEN || null;
function requireMetricsAuth(req, res, next) {
  if (!METRICS_TOKEN) return next();
  if (req.get('x-metrics-token') === METRICS_TOKEN) return next();
  res.status(401).json({ error: 'Falta o es inválido el header x-metrics-token.' });
}

// --- Fase 2bis, "la biblioteca deja de depender de una única LIBRARY_PASSWORD" (2026-09-06) ------
// Con cuentas reales ya en pie, tener una sesión iniciada alcanza por sí solo para listar/borrar la
// biblioteca — no hace falta ADEMÁS la contraseña compartida. La LIBRARY_PASSWORD no se quita: sigue
// siendo el único camino para quien no tiene cuenta (todavía no es obligatorio registrarse, ver
// "quién puede crear salas" en docs/PLAN-PRODUCCION.md — este cambio agrega una alternativa, no
// reemplaza la existente, así el grupo actual sin cuentas no pierde acceso a nada). Sigue siendo una
// sola biblioteca compartida entre todos (decidido en Fase 0): el control de acceso ahora acepta dos
// caminos válidos, no dos bibliotecas separadas.
async function requireLibraryAuth(req, res, next) {
  try {
    if (req.session && req.session.userId) return next(); // sesión de cuenta real: alcanza sola
    // Interruptor ALLOW_LIBRARY_PASSWORD (docs/PLAN-INTERRUPTORES.md, fase 4): apagado, la contraseña
    // compartida ya no vale. Se corta antes del limitador y de comparar nada.
    const passwordBlock = accessPolicy.libraryPasswordBlock(req.session, settings.getSetting);
    if (passwordBlock) return res.status(passwordBlock.status).json({ error: passwordBlock.error, code: passwordBlock.code });
    // Mismo límite de intentos por IP que requireUploadAuth: es el mismo secreto (LIBRARY_PASSWORD).
    // Se reusa a propósito `uploadAuthLimiter` (clave: solo ip), así que agotar los intentos aquí
    // bloquea también la subida, y al revés. Decisión tomada, no efecto colateral.
    const ip = clientIp(req); // IP completa: solo para logs
    const limiterKey = rateLimitKeyFromIp(ip); // clave del limitador: IPv4 igual, IPv6 al /64
    const lockedMinutes = uploadAuthLimiter.lockedMinutes(limiterKey);
    if (lockedMinutes !== null) {
      return res.status(429).json({
        error: `Demasiados intentos. Esperá ${lockedMinutes} min.`,
        lockedMinutes
      });
    }
    const provided = req.get('x-library-password') || req.query.libraryPassword || (req.body && req.body.libraryPassword) || '';
    const { valid } = await verifyPassword(provided, libraryPasswordHash);
    if (!valid) {
      // Sin contraseña no es un intento de adivinar: se rechaza igual (401) pero NO gasta uno de los 3
      // intentos ni se loguea como fallo. Ver isPasswordAttempt en lib/accessPolicy.js.
      if (!accessPolicy.isPasswordAttempt(provided)) {
        return res.status(401).json({ error: 'Contraseña de biblioteca requerida o incorrecta.', attemptsLeft: uploadAuthLimiter.attemptsLeft(limiterKey) });
      }
      logger.warn({ ip }, 'Intento fallido de contraseña de biblioteca');
      const { attemptsLeft } = uploadAuthLimiter.recordFailure(limiterKey);
      return res.status(401).json({ error: 'Contraseña de biblioteca requerida o incorrecta.', attemptsLeft });
    }
    uploadAuthLimiter.recordSuccess(limiterKey);
    next();
  } catch (err) {
    logger.error({ err }, 'Error verificando la contraseña de biblioteca');
    reportHttpError(err, req, 'requireLibraryAuth');
    res.status(500).json({ error: 'Error interno verificando la contraseña.' });
  }
}

// --- Contraseña + límite de intentos para SUBIR una cinta nueva (V19) ----------------------------
// Motivo: con R2 conectado, cualquiera con el link llegaba a /create-room y podía subir archivos
// gigantes sin ninguna traba — cada uno se factura (almacenamiento + operaciones de R2). A diferencia
// de requireLibraryAuth (que protege leer/borrar la biblioteca y ya alcanzaba con "correcta o no"),
// acá el costo de un intento de más es mucho más alto: dejar pasar la SUBIDA REAL de un archivo
// pesado es peor que dejar pasar un GET. Por eso, además de reusar la misma LIBRARY_PASSWORD (un solo
// secreto para todo el server, no hace falta uno nuevo — ver sección de riesgos en docs/historico/MEMORIA.md), esto
// suma un límite de intentos por IP: 3 contraseñas incorrectas seguidas bloquean esa IP por 15 minutos
// antes de poder volver a intentar, para que probar contraseñas al azar no sea gratis.
//
// Se aplica ANTES de `upload.single('video')` en las rutas que suben un archivo nuevo (/create-room,
// /room/:id/change-video) — a propósito, para que una contraseña incorrecta corte la request antes de
// que Multer empiece a leer/subir el archivo. El cliente manda la contraseña por el header
// `x-library-password` (no por un campo del FormData): así queda disponible para este middleware
// antes de que arranque el parseo del multipart/form-data que trae el video.
// --- Limitador genérico de intentos fallidos (Fase 2.2 del plan de producción) -------------------
// Antes esto vivía hardcodeado dentro de requireUploadAuth (V19). Se extrae acá como fábrica
// reutilizable porque la Fase 2.2 agrega un segundo lugar que necesita exactamente el mismo criterio
// (3 intentos fallidos → bloqueo de 15 min): la contraseña de sala en 'join-room' (ver más abajo),
// que hasta ahora no tenía ningún límite. Cada instancia lleva su propio Map de intentos — una para
// subir cintas (por IP) y otra para join-room (por IP+sala, ver más abajo el porqué de esa clave).
// La fábrica en sí vive en lib/rateLimiter.js desde la Fase 5 (tests), para poder testearla aislada
// (incluyendo el paso del tiempo, sin `setTimeout`s reales de 15 minutos). Comportamiento sin cambios
// — acá se usa con los defaults del módulo (3 intentos, 15 minutos de bloqueo).
const { makeAttemptLimiter, splitLastColon, maskEmail } = require('./lib/rateLimiter');
const { rateLimitKeyFromIp } = require('./lib/ipKey'); // clave de los limitadores de intentos: IPv6 -> prefijo /64

const uploadAuthLimiter = makeAttemptLimiter(); // clave: ip (IPv6: prefijo /64, ver lib/ipKey.js)
const roomJoinAuthLimiter = makeAttemptLimiter(); // clave: ip (IPv6: /64) + roomId (ver 'join-room' más abajo)

// Interruptor ALLOW_ANONYMOUS_ROOMS (docs/PLAN-INTERRUPTORES.md, fase 2; reglas en lib/accessPolicy.js).
// Va ANTES de requireUploadAuth y del middleware de subida (multer) en las rutas que crean una sala:
// así, si hace falta cuenta, se corta sin haber guardado ningún archivo y sin gastar un intento de la
// contraseña de biblioteca. Solo bloquea CREAR salas nuevas; las anónimas ya existentes no se tocan.
function requireAccountToCreateRoom(req, res, next) {
  const block = accessPolicy.roomCreationBlock(req.session, settings.getSetting);
  if (!block) return next();
  res.status(block.status).json({ error: block.error, code: block.code });
}

async function requireUploadAuth(req, res, next) {
  try {
    // Mismo criterio que requireLibraryAuth (Fase 2bis, "la biblioteca deja de depender de una única
    // LIBRARY_PASSWORD"): una sesión de cuenta real alcanza sola, sin pedir además la contraseña
    // compartida. No reemplaza el camino existente — sigue siendo válido subir/crear sala solo con la
    // LIBRARY_PASSWORD, sin cuenta (ver "quién puede crear salas" más abajo, decisión ya cerrada).
    if (req.session && req.session.userId) return next();

    // Interruptor ALLOW_LIBRARY_PASSWORD (fase 4): apagado, la contraseña compartida ya no vale para
    // subir ni cambiar video (ni pedir una URL prefirmada: cierra el hueco de presign anotado en la fase 2).
    const passwordBlock = accessPolicy.libraryPasswordBlock(req.session, settings.getSetting);
    if (passwordBlock) return res.status(passwordBlock.status).json({ error: passwordBlock.error, code: passwordBlock.code });

    const ip = clientIp(req); // IP completa: solo para logs
    const limiterKey = rateLimitKeyFromIp(ip); // clave del limitador: IPv4 igual, IPv6 al /64
    const lockedMinutes = uploadAuthLimiter.lockedMinutes(limiterKey);
    if (lockedMinutes !== null) {
      return res.status(429).json({
        error: `Demasiados intentos fallidos. Esperá ${lockedMinutes} min y volvé a intentar.`,
        lockedMinutes
      });
    }

    const provided = req.get('x-library-password') || '';
    const { valid } = await verifyPassword(provided, libraryPasswordHash);
    if (valid) {
      uploadAuthLimiter.recordSuccess(limiterKey);
      return next();
    }

    // Sin contraseña no es un intento de adivinar (mismo criterio que requireLibraryAuth): no gasta intentos.
    if (!accessPolicy.isPasswordAttempt(provided)) {
      return res.status(401).json({ error: 'Contraseña incorrecta.', attemptsLeft: uploadAuthLimiter.attemptsLeft(limiterKey) });
    }

    logger.warn({ ip }, 'Intento fallido de contraseña de subida/cambio de video');
    const { locked, attemptsLeft } = uploadAuthLimiter.recordFailure(limiterKey);
    if (locked) {
      return res.status(401).json({
        error: 'Contraseña incorrecta. Se bloquearon los intentos de subida por 15 minutos.',
        attemptsLeft: 0
      });
    }
    return res.status(401).json({ error: 'Contraseña incorrecta.', attemptsLeft });
  } catch (err) {
    logger.error({ err }, 'Error verificando la contraseña de subida');
    reportHttpError(err, req, 'requireUploadAuth');
    res.status(500).json({ error: 'Error interno verificando la contraseña.' });
  }
}

// --- Cuentas de usuario: registro y login (Fase 2bis del plan de producción) ---------------------
// Primer paso de la Fase 2bis: modelo de usuario + registro/login. Todavía NO reemplaza el hostToken
// ni el acceso a la biblioteca (eso es el paso siguiente, sesiones — ver docs/PLAN-PRODUCCION.md) —
// por ahora /auth/login solo confirma que el email/contraseña son válidos, no deja una sesión
// iniciada en el navegador. Las dos rutas quedan deshabilitadas (404 explícito, no un 500 confuso) si
// no hay DATABASE_URL configurada, para que quede claro que es un feature opcional todavía no
// activado, no un error del server.
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

// --- Recuperación de contraseña (Fase 2bis del plan de producción) ------------------------------
// APP_BASE_URL: dominio público del servidor (ej. https://sala.tu-dominio.uk), necesario para armar
// el link completo que va DENTRO del email ("hacé click acá para elegir una contraseña nueva") — a
// diferencia del resto de las rutas HTTP, la recuperación necesita un origen público fijo.
const passwordResetOrigin = mailer.getPasswordResetOrigin(process.env.APP_BASE_URL);

// Token de reseteo: random, viaja UNA sola vez por email, en texto plano, como parte del link. Nunca
// se guarda así en la base — se guarda sha256(token) (ver createPasswordReset en lib/db.js), mismo
// principio que una contraseña (si se filtrara la tabla, el hash solo no alcanza para generar un link
// válido). No hace falta bcrypt acá: a diferencia de una contraseña elegida por una persona (espacio
// de valores chico, hay que hacerlo lento a propósito), este token sale de crypto.randomBytes (alta
// entropía) — un hash rápido ya es inviable de fuerza-brutear.
function hashResetToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hora — corto a propósito, es un link que viaja por email
const MAX_RESET_REQUESTS = 3;
const RESET_REQUEST_WINDOW_MS = 60 * 60 * 1000; // 1 hora

// Limitador propio y simple para /auth/forgot-password: no es un limitador de "intentos fallidos" como
// makeAttemptLimiter() (ahí "fallar" tiene sentido — contraseña incorrecta; acá CUALQUIER pedido, sea
// el email real de alguien o no, cuenta igual, porque la respuesta es siempre el mismo mensaje
// genérico y no hay forma de distinguir "correcto"/"incorrecto" del lado del cliente). Ventana
// deslizante simple, clave ip+email — igual que loginAuthLimiter: errar/probar con un email no gasta
// el cupo de otro email desde la misma IP, y no alcanza con cambiar de IP para reintentar con el mismo
// email sin límite.
const resetRequestTimestamps = new Map(); // key -> array de timestamps
function isResetRequestRateLimited(key) {
  const now = Date.now();
  const recent = (resetRequestTimestamps.get(key) || []).filter((t) => now - t < RESET_REQUEST_WINDOW_MS);
  if (recent.length >= MAX_RESET_REQUESTS) {
    resetRequestTimestamps.set(key, recent);
    return true;
  }
  recent.push(now);
  resetRequestTimestamps.set(key, recent);
  return false;
}

function requireDbEnabled(req, res, next) {
  if (!db.isEnabled()) {
    return res.status(404).json({ error: 'Las cuentas de usuario no están habilitadas en este servidor (falta configurar DATABASE_URL).' });
  }
  next();
}

function requirePasswordRecovery(req, res, next) {
  if (!mailer.isEnabled() || !passwordResetOrigin) {
    return res.status(503).json({ error: 'La recuperación de contraseña por correo no está disponible.' });
  }
  next();
}

// Mismo criterio de rate limiting que ya usa el proyecto (Fase 2.2: makeAttemptLimiter, 3 intentos →
// bloqueo 15 min) — clave = ip+email (no solo ip, como requireUploadAuth): así errar la contraseña de
// una cuenta no bloquea el intento de otra persona (u otra cuenta) desde la misma IP compartida, y
// tampoco alcanza con probar el mismo email desde IPs distintas para saltarse el límite.
const loginAuthLimiter = makeAttemptLimiter();
// Cambiar de avatar: 20 cambios cada 10 minutos, clave = id de la cuenta (ver lib/avatars.js).
const avatarChangeLimiter = avatars.makeAvatarChangeLimiter();

app.post('/auth/register', requireDbEnabled, async (req, res) => {
  // Interruptor ALLOW_REGISTRATION (docs/PLAN-INTERRUPTORES.md, fase 4): cerrado, no nacen cuentas nuevas.
  const registrationClosed = accessPolicy.registrationBlock(settings.getSetting);
  if (registrationClosed) return res.status(registrationClosed.status).json({ error: registrationClosed.error, code: registrationClosed.code });
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    return res.status(400).json({ error: 'Faltan email y/o contraseña.' });
  }
  const trimmedEmail = email.trim();
  if (!EMAIL_REGEX.test(trimmedEmail)) {
    return res.status(400).json({ error: 'El email no tiene un formato válido.' });
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `La contraseña necesita al menos ${MIN_PASSWORD_LENGTH} caracteres.` });
  }
  try {
    const passwordHash = await hashPassword(password); // misma hashPassword() que ya usa el proyecto (bcrypt, Fase 2.1) para passwordHash de sala y LIBRARY_PASSWORD
    const user = await db.createUser(trimmedEmail, passwordHash);
    res.status(201).json({ id: user.id, email: user.email });
  } catch (err) {
    // '23505' = unique_violation de Postgres — el índice users_email_lower_idx (lib/db.js) es quien
    // realmente garantiza que no haya dos cuentas con el mismo email (no solo este chequeo aplicativo,
    // que además tiene una condición de carrera si dos registros llegan al mismo tiempo con el mismo
    // email — el índice de la base es la fuente de verdad última).
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Ya existe una cuenta con ese email.' });
    }
    logger.error({ err }, 'Error registrando usuario');
    reportHttpError(err, req, '/auth/register');
    res.status(500).json({ error: 'No se pudo completar el registro. Intentá de nuevo en un momento.' });
  }
});

app.post('/auth/login', requireDbEnabled, async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    return res.status(400).json({ error: 'Faltan email y/o contraseña.' });
  }
  const trimmedEmail = email.trim();
  const limiterKey = `${rateLimitKeyFromIp(clientIp(req))}:${trimmedEmail.toLowerCase()}`;
  const lockedMinutes = loginAuthLimiter.lockedMinutes(limiterKey);
  if (lockedMinutes !== null) {
    return res.status(429).json({
      error: `Demasiados intentos fallidos. Esperá ${lockedMinutes} min y volvé a intentar.`,
      lockedMinutes
    });
  }

  try {
    const user = await db.findUserByEmail(trimmedEmail);
    // Mismo mensaje genérico tanto si el email no existe como si la contraseña es incorrecta —
    // distinguir "ese email no existe" de "esa contraseña está mal" le regala a un atacante una forma
    // barata de enumerar qué emails tienen cuenta registrada, probando uno por uno.
    // Un solo camino de fallo mantiene iguales también el estado HTTP y el cuerpo del tercer
    // intento: responder 401 si no existe y 429 si existe permitiría distinguir cuentas.
    const valid = user ? (await verifyPassword(password, user.password_hash)).valid : false;
    if (!valid) {
      logger.warn({ ip: clientIp(req) }, 'Intento fallido de login');
      const { locked } = loginAuthLimiter.recordFailure(limiterKey);
      if (locked) {
        return res.status(429).json({ error: 'Demasiados intentos fallidos. Esperá 15 min y volvé a intentar.' });
      }
      return res.status(401).json({ error: 'Email o contraseña incorrectos.' });
    }

    loginAuthLimiter.recordSuccess(limiterKey);

    // Avatar elegido, para cachearlo en la sesión (la web y la app lo piden en cada /auth/me y cada
    // socket lo lee al entrar a una sala). Si la lectura falla no se corta el login: la sesión queda
    // sin `avatarId` y se vuelve a intentar la primera vez que haga falta (getSessionAvatarId).
    let loginAvatarId;
    try {
      loginAvatarId = await db.getUserAvatarId(user.id);
    } catch (avatarErr) {
      logger.error({ err: avatarErr }, 'No se pudo leer el avatar al iniciar sesión');
    }

    // `regenerate()` en vez de escribir directo sobre req.session: crea un `sid` nuevo y descarta
    // cualquier sesión anónima previa asociada a la cookie que ya traía este navegador (si la había,
    // aunque hoy no se usa sesión para nada estando deslogueado) — mitiga session fixation (un
    // atacante que le hizo plantar a la víctima una cookie de sesión conocida de antemano no gana nada
    // con eso, porque el login siempre arranca un `sid` nuevo). Después de regenerate(), `req.session`
    // apunta a la sesión nueva (vacía) — recién ahí se le escribe el usuario logueado.
    req.session.regenerate((err) => {
      if (err) {
        logger.error({ err }, 'Error creando la sesión tras login');
        reportHttpError(err, req, '/auth/login');
        return res.status(500).json({ error: 'No se pudo iniciar sesión. Intentá de nuevo en un momento.' });
      }
      req.session.userId = user.id;
      req.session.email = user.email;
      // `avatarId` leído antes de regenerate() (ver más arriba): undefined si la lectura falló.
      if (loginAvatarId !== undefined) req.session.avatarId = loginAvatarId;
      // save() explícito (en vez de confiar en que express-session guarde solo al final de la
      // response): así, si guardar en Redis falla, se entera este handler y responde 500 en vez de
      // devolver 200 con una cookie que en la práctica no quedó respaldada en el store.
      req.session.save((saveErr) => {
        if (saveErr) {
          logger.error({ err: saveErr }, 'Error guardando la sesión tras login');
          reportHttpError(saveErr, req, '/auth/login');
          return res.status(500).json({ error: 'No se pudo iniciar sesión. Intentá de nuevo en un momento.' });
        }
        res.json({ id: user.id, email: user.email });
      });
    });
  } catch (err) {
    logger.error({ err }, 'Error en login');
    reportHttpError(err, req, '/auth/login');
    res.status(500).json({ error: 'No se pudo iniciar sesión. Intentá de nuevo en un momento.' });
  }
});

// Cierra la sesión actual (si había una) — borra la entrada en Redis (lib/sessionStore.js) y expira la
// cookie del lado del cliente. No exige estar logueado para llamarla (si no había sesión, `destroy()`
// simplemente no tiene nada que borrar); no depende de `requireDbEnabled` a propósito, para que
// siempre se pueda limpiar una cookie de sesión vieja aunque Postgres esté momentáneamente abajo.
app.post('/auth/logout', (req, res) => {
  if (!req.session) return res.json({ ok: true });
  req.session.destroy((err) => {
    if (err) {
      logger.error({ err }, 'Error cerrando la sesión');
      reportHttpError(err, req, '/auth/logout');
      return res.status(500).json({ error: 'No se pudo cerrar la sesión. Intentá de nuevo en un momento.' });
    }
    res.clearCookie('movienight.sid');
    res.json({ ok: true });
  });
});

// Política de acceso que el cliente necesita para no dejar a alguien subiendo un video de varios GB
// para recién enterarse al final de que hacía falta una cuenta. Pública (no pide sesión) y solo con
// booleanos; cada fase suma acá lo que su interruptor necesite mostrar. Nunca expone valores de
// parámetros que no sean un sí/no de acceso. Sin caché: el panel puede cambiarlo en cualquier momento.
app.get('/api/access-policy', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    allowAnonymousRooms: settings.getSetting('ALLOW_ANONYMOUS_ROOMS'),
    allowRegistration: settings.getSetting('ALLOW_REGISTRATION'),
    allowLibraryPassword: settings.getSetting('ALLOW_LIBRARY_PASSWORD'),
    requireAccountToJoin: settings.getSetting('REQUIRE_ACCOUNT_TO_JOIN'),
  });
});

// Le permite al cliente (room.html, library.html, etc.) preguntar "¿hay alguien logueado ahora?" sin
// tener que guardar ese dato por su cuenta — la cookie httpOnly no se puede leer desde JS, así que
// esta es la única forma de que el frontend sepa el estado de la sesión.
// `avatar` (aditivo): { id, name, url } o null — el resto de los campos no cambia. Sin sesión sigue
// siendo solo { loggedIn: false }.
app.get('/auth/me', async (req, res) => {
  if (!req.session || !req.session.userId) return res.json({ loggedIn: false });
  let avatarId = null;
  try {
    avatarId = await getSessionAvatarId(req);
  } catch (err) {
    // Un fallo leyendo el avatar no debe romper /auth/me (la web y la app dependen de él para saber si
    // hay sesión): se responde sin avatar y se deja el error en el log.
    logger.error({ err }, 'No se pudo leer el avatar en /auth/me');
  }
  res.json({ loggedIn: true, id: req.session.userId, email: req.session.email, avatar: avatars.resolveAvatar(avatarId) });
});

// Avatar de la sesión: el cacheado en `req.session.avatarId`, o — para sesiones anteriores a esta
// función, que no lo tienen — una consulta por clave primaria cuyo resultado se guarda en la sesión
// (express-session la persiste al terminar la respuesta). `null` = sin avatar.
async function getSessionAvatarId(req) {
  if (!req.session || !req.session.userId) return null;
  if (req.session.avatarId !== undefined) return req.session.avatarId;
  if (!db.isEnabled()) return null;
  const avatarId = await db.getUserAvatarId(req.session.userId);
  req.session.avatarId = avatarId;
  return avatarId;
}

// Lista fija de avatares, en el orden del manifiesto. Pública (no pide sesión). La URL lleva ?v=<hash
// del contenido>, así que reemplazar un archivo sin cambiar su nombre rompe cachés (también la de
// Cloudflare); la propia lista se cachea poco (60 s) porque solo cambia al reiniciar el servidor.
app.get('/api/avatars', (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ avatars: avatars.listAvatars() });
});

// Elegir (o quitar, con null) el avatar de la cuenta. requireSameOrigin deja pasar los pedidos sin
// Origin ni Referer (ver lib/adminAuth.js::isSameOrigin): la app Android (OkHttp) no los manda y
// puede llamar esta ruta; un Origin/Referer de OTRO sitio sí se rechaza con 403.
app.put('/auth/avatar', requireDbEnabled, requireSameOrigin, async (req, res) => {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: 'Inicia sesión para elegir un avatar.' });
  }
  const userId = req.session.userId;
  const lockedMinutes = avatarChangeLimiter.lockedMinutes(userId);
  if (lockedMinutes !== null) {
    return res.status(429).json({ error: `Has cambiado de avatar muchas veces. Espera ${lockedMinutes} min e inténtalo de nuevo.` });
  }
  avatarChangeLimiter.recordFailure(userId); // cada pedido cuenta como un intento

  const avatarId = req.body ? req.body.avatarId : undefined;
  if (avatarId !== null && !avatars.isValidAvatarId(avatarId)) {
    return res.status(400).json({ error: 'Ese avatar no existe.' });
  }

  try {
    const found = await db.setUserAvatarId(userId, avatarId);
    if (!found) return res.status(401).json({ error: 'Inicia sesión para elegir un avatar.' });
    req.session.avatarId = avatarId;
    req.session.save((saveErr) => {
      if (saveErr) {
        logger.error({ err: saveErr }, 'Error guardando la sesión tras cambiar el avatar');
        reportHttpError(saveErr, req, '/auth/avatar');
        return res.status(500).json({ error: 'No se pudo guardar el avatar. Inténtalo de nuevo en un momento.' });
      }
      res.json({ ok: true, avatar: avatars.resolveAvatar(avatarId) });
    });
  } catch (err) {
    logger.error({ err }, 'Error cambiando el avatar');
    reportHttpError(err, req, '/auth/avatar');
    res.status(500).json({ error: 'No se pudo guardar el avatar. Inténtalo de nuevo en un momento.' });
  }
});

// --- Recuperación de contraseña (Fase 2bis del plan de producción) ------------------------------
// Pide el reseteo: SIEMPRE responde el mismo mensaje genérico, exista o no una cuenta con ese email —
// mismo principio de no-enumeración que ya usa /auth/login (Fase 2bis, primer paso): decirle a quien
// pregunta "ese email no tiene cuenta" es regalarle una forma barata de averiguar qué emails están
// registrados, probando uno por uno.
app.post('/auth/forgot-password', requireDbEnabled, requirePasswordRecovery, async (req, res) => {
  const { email } = req.body || {};
  if (typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({ error: 'Falta el email.' });
  }
  const trimmedEmail = email.trim();
  const genericResponse = { ok: true, message: 'Si ese email tiene una cuenta registrada, te mandamos un link para elegir una contraseña nueva.' };

  const limiterKey = `${rateLimitKeyFromIp(clientIp(req))}:${trimmedEmail.toLowerCase()}`;
  if (isResetRequestRateLimited(limiterKey)) {
    // Ojo: acá SÍ conviene devolver el mismo mensaje genérico (no un 429 explícito) — un 429 en este
    // endpoint puntual delataría "este email/IP ya pidió el máximo de veces", que ya es información de
    // más comparado con /auth/login (ahí el 429 no filtra si el email existe, porque el rate limit
    // corre por IP+email de la MISMA cuenta que ya se sabe que existe en ese punto del código).
    return res.json(genericResponse);
  }

  try {
    const user = await db.findUserByEmail(trimmedEmail);
    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashResetToken(token);
      const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
      await db.createPasswordReset(user.id, tokenHash, expiresAt);
      const resetUrl = `${passwordResetOrigin}/reset-password.html?token=${token}`;
      try {
        await mailer.sendPasswordResetEmail(user.email, resetUrl);
      } catch (err) {
        // No se le devuelve el error a quien pidió el reseteo (seguiría siendo el mismo mensaje
        // genérico) — pero sí queda bien visible en los logs del server, porque acá el fallo es real
        // (Resend caído, API key mal puesta, etc.) y nadie más se va a enterar si no se loguea.
        logger.error({ err }, 'Error mandando el email de reseteo de contraseña');
        reportHttpError(err, req, '/auth/forgot-password');
      }
    }
    res.json(genericResponse);
  } catch (err) {
    logger.error({ err }, 'Error en forgot-password');
    reportHttpError(err, req, '/auth/forgot-password');
    // Mismo mensaje genérico incluso ante un error interno: no hay forma de distinguirlo desde afuera
    // de "no encontré ese email", y no tiene sentido filtrar detalle de un error de base de datos acá.
    res.json(genericResponse);
  }
});

// PostgreSQL vuelve a validar el token dentro de la transacción que cambia la contraseña.
app.post('/auth/reset-password', requireDbEnabled, requirePasswordRecovery, async (req, res) => {
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || !token.trim() || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'Falta el token y/o la contraseña nueva.' });
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `La contraseña necesita al menos ${MIN_PASSWORD_LENGTH} caracteres.` });
  }
  try {
    const tokenHash = hashResetToken(token.trim());
    // Descarta enlaces inválidos antes de calcular el hash de la contraseña con bcrypt.
    const reset = await db.findValidPasswordReset(tokenHash);
    if (reset) {
      const passwordHash = await hashPassword(password);
      if (await db.resetPasswordWithToken(reset.user_id, tokenHash, passwordHash)) return res.json({ ok: true });
    }
    return res.status(400).json({ error: 'Ese link ya no es válido — puede haber vencido (dura 1 hora) o ya haberse usado. Pedí uno nuevo.' });
  } catch (err) {
    logger.error({ err }, 'Error en reset-password');
    reportHttpError(err, req, '/auth/reset-password');
    res.status(500).json({ error: 'No se pudo cambiar la contraseña. Intentá de nuevo en un momento.' });
  }
});

// --- Panel de administración de parámetros (paso 6 de docs/PLAN-PANEL-ADMIN.md) -------------------
// Solo las dos rutas de "settings" en este paso — el dashboard/acciones sobre salas (GET /admin/stats,
// GET /admin/rooms, y las 4 rutas de cierre) son el paso 7, todavía no existen. Ver lib/adminAuth.js
// para requireAdmin/requireSameOrigin, y lib/settings.js para getSetting/setSetting/listAll.
//
// GET no necesita requireSameOrigin (es de solo lectura, no hay nada que un CSRF pueda lograr con un
// GET que el propio navegador de la víctima no pudiera ver igual con una request directa). El POST sí
// lo lleva, porque cambia estado — ver sección 2.4 del plan.
app.get('/admin/settings', requireAdmin, (req, res) => {
  res.json({ settings: settings.listAll() });
});

app.post('/admin/settings', requireSameOrigin, requireAdmin, async (req, res) => {
  const { key, value } = req.body || {};
  if (typeof key !== 'string' || !key) {
    return res.status(400).json({ error: 'Falta "key".' });
  }
  if (!settings.SETTINGS[key]) {
    return res.status(400).json({ error: `"${key}" no es un parámetro administrable.` });
  }

  const previousValue = settings.getSetting(key);
  try {
    // `value` llega como lo que sea que mande el body (string del formulario del panel, lo más común;
    // pero un cliente que arme el JSON a mano podría mandar un number) — se normaliza a string acá
    // porque lib/settings.js::setSetting() espera siempre texto crudo, mismo contrato que usaría un
    // <input> HTML. null/undefined se tratan como "campo vacío" (válido solo en settings nullable, ver
    // lib/settings.js).
    const rawInput = (value === null || value === undefined) ? '' : String(value);
    await settings.setSetting(key, rawInput, req.adminUser.id);
  } catch (err) {
    // setSetting() tira un Error con un mensaje ya pensado para mostrarle a quien está usando el panel
    // cuando la validación falla (fuera de rango, vacío en un setting no-nullable) — se devuelve tal
    // cual en el 400, no se loguea como error real del server.
    return res.status(400).json({ error: err.message });
  }
  const newValue = settings.getSetting(key);

  try {
    await db.insertAdminAction(
      req.adminUser.id,
      'setting_changed',
      { key, from: previousValue, to: newValue },
      clientIp(req),
      req.get('user-agent')
    );
  } catch (err) {
    // El cambio YA se guardó bien en app_settings — un fallo insertando la fila de auditoría no debería
    // convertirse en un 500 que le haga pensar a quien usa el panel que el cambio no se aplicó. Se
    // loguea aparte, la respuesta sigue siendo 200.
    logger.error({ err }, 'No se pudo insertar la fila de auditoría de "setting_changed" (el cambio SÍ se guardó)');
    reportHttpError(err, req, '/admin/settings (auditoría)');
  }

  res.json({ key, value: newValue, source: 'db' });
});

// DELETE /admin/settings/:key: "Restaurar default" (paso 8, sección 6 del plan — el botón por fila
// del panel). Borra la fila de app_settings para esa key; la precedencia vuelve a caer sola en
// env→default (settings.resetSetting() ya hace exactamente eso, ver lib/settings.js). Mismo criterio
// de convención de método que ya usa el proyecto para "borrar algo" (DELETE /api/uploads/:filename).
app.delete('/admin/settings/:key', requireSameOrigin, requireAdmin, async (req, res) => {
  const { key } = req.params;
  if (!settings.SETTINGS[key]) {
    return res.status(400).json({ error: `"${key}" no es un parámetro administrable.` });
  }

  const previousValue = settings.getSetting(key);
  await settings.resetSetting(key);
  const newValue = settings.getSetting(key);

  try {
    await db.insertAdminAction(
      req.adminUser.id,
      'setting_reset',
      { key, from: previousValue, to: newValue },
      clientIp(req),
      req.get('user-agent')
    );
  } catch (err) {
    // Mismo criterio que en POST /admin/settings: el reset YA se aplicó, un fallo de auditoría no
    // debería devolver un error que le haga pensar a quien usa el panel que no se aplicó.
    logger.error({ err }, 'No se pudo insertar la fila de auditoría de "setting_reset" (el reset SÍ se aplicó)');
    reportHttpError(err, req, '/admin/settings/:key (auditoría)');
  }

  res.json({ key, value: newValue });
});

// --- Panel de administración: dashboard y acciones sobre salas (paso 7 de docs/PLAN-PANEL-ADMIN.md,
// secciones 1.3 y 5.1) ------------------------------------------------------------------------------
// Todas requieren requireAdmin; las 4 que escriben (sweep-now / :id/close / close-inactive /
// close-all) además requireSameOrigin (igual criterio que POST /admin/settings, sección 2.4 del plan)
// e insertan una fila en admin_actions_audit antes de responder 200 (sección 2.3 del plan: con
// acciones que afectan gente conectada AHORA, un historial de "qué se hizo y cuándo" deja de ser
// opcional).

// GET /admin/stats: los 4 contadores de docs/PLAN-PANEL-ADMIN.md sección 5.1. Reusa lib/metrics.js
// (ya existe desde la Fase 4, alimenta GET /metrics) para uploadsInProgress/r2ErrorCount — no hace
// falta inventar contadores nuevos, solo exponerlos también acá para el dashboard del panel.
// activeRooms/connectedUsers salen de la misma fuente que ya usa GET /metrics (Object.keys(rooms) e
// io.engine.clientsCount respectivamente).
app.get('/admin/stats', requireAdmin, (req, res) => {
  const snapshot = metrics.snapshot();
  res.json({
    activeRooms: Object.keys(rooms).length,
    connectedUsers: io.engine.clientsCount,
    uploadsInProgress: snapshot.uploadsInProgress,
    r2ErrorCount: snapshot.r2ErrorCount
  });
});

// GET /admin/security: quién está bloqueado AHORA por intentos fallidos (login, biblioteca/subida, salas con
// contraseña). Vive en memoria (el Map de cada limitador): se pierde al reiniciar el proceso y no es un
// historial, solo el estado actual. Cada intento fallido queda además en los logs (logger.warn con la IP).
// Las claves internas son `ip` (biblioteca), `ip:email` (login) e `ip:roomId` (sala); no cambian. Lo que se
// DEVUELVE es: library { ip, ... }, login { ip, emailMasked, ... } (nunca el email completo) y roomJoin
// { ip, roomId, ... }, todos con lockedUntil y attemptCount. La IP se separa cortando en el ÚLTIMO ":"
// (splitLastColon), porque una IPv6 lleva ":" por dentro. Solo lectura: sin requireSameOrigin.
app.get('/admin/security', requireAdmin, (req, res) => {
  res.json({
    login: loginAuthLimiter.listLocked().map(({ key, lockedUntil, attemptCount }) => {
      const { ip, rest } = splitLastColon(key);
      return { ip, emailMasked: rest === null ? null : maskEmail(rest), lockedUntil, attemptCount };
    }),
    library: uploadAuthLimiter.listLocked().map(({ key, lockedUntil, attemptCount }) => ({ ip: key, lockedUntil, attemptCount })),
    roomJoin: roomJoinAuthLimiter.listLocked().map(({ key, lockedUntil, attemptCount }) => {
      const { ip, rest } = splitLastColon(key);
      return { ip, roomId: rest, lockedUntil, attemptCount };
    })
  });
});

// GET /admin/rooms: una fila por sala en memoria (`rooms` ya es la fuente de verdad para lecturas
// síncronas en todo el proyecto, no hace falta ir a Redis para esto). Incluye el host actual
// (sección 9, pregunta 4 del plan) — nombre desde room.userNames (socketId -> nombre) y userId desde
// el socket real de Socket.io (socket.userId se setea en join-room), ambos por room.hostSocketId.
// El dueño (owner) se resuelve a email consultando Postgres solo para los ownerUserId distintos que
// aparezcan (no hay un método de "traer varios por id" en lib/db.js, pero el número de salas activas
// nunca es grande — no vale la pena sumar un método nuevo solo para esto todavía).
app.get('/admin/rooms', requireAdmin, async (req, res) => {
  try {
    const roomIds = Object.keys(rooms);
    const ownerIds = [...new Set(roomIds.map((id) => rooms[id].ownerUserId).filter(Boolean))];
    const ownerEmailById = new Map();
    await Promise.all(ownerIds.map(async (ownerId) => {
      const user = await db.findUserById(ownerId);
      if (user) ownerEmailById.set(ownerId, user.email);
    }));

    const roomsOut = roomIds.map((roomId) => {
      const room = rooms[roomId];
      const hostSocket = room.hostSocketId ? io.sockets.sockets.get(room.hostSocketId) : null;
      return {
        roomId,
        viewerCount: room.viewers,
        owner: room.ownerUserId ? (ownerEmailById.get(room.ownerUserId) || 'cuenta borrada') : 'anónima',
        lastActivity: room.lastActivity ? new Date(room.lastActivity).toISOString() : null,
        videoRef: roomVideoTitle(room),
        host: room.hostSocketId ? {
          name: room.userNames.get(room.hostSocketId) || null,
          userId: (hostSocket && hostSocket.userId) || null
        } : null
      };
    });
    res.json({ rooms: roomsOut });
  } catch (err) {
    logger.error({ err }, 'Error en GET /admin/rooms');
    reportHttpError(err, req, '/admin/rooms');
    res.status(500).json({ error: 'No se pudo obtener la lista de salas.' });
  }
});

// Inserta una fila en admin_actions_audit sin que un fallo de auditoría convierta una acción que SÍ
// se ejecutó en un 500 — mismo criterio que ya usa POST /admin/settings más arriba (el cambio real ya
// pasó; el fallo de auditoría se loguea aparte, nunca se le esconde al admin detrás de un error).
async function auditAdminAction(req, action, detail) {
  try {
    await db.insertAdminAction(req.adminUser.id, action, detail, clientIp(req), req.get('user-agent'));
  } catch (err) {
    logger.error({ err, action }, `No se pudo insertar la fila de auditoría de "${action}" (la acción SÍ se ejecutó)`);
    reportHttpError(err, req, `/admin/rooms (auditoría: ${action})`);
  }
}

// POST /admin/rooms/sweep-now: fuerza YA el barrido de salas vencidas por TTL, sin esperar el próximo
// ciclo del interval (ROOM_SWEEP_INTERVAL_MS). Reusa 100% sweepExpiredRooms() (más abajo) — mismo
// criterio de "no duplicar la lógica de cierre" que ya usa closeRoom() en sí.
app.post('/admin/rooms/sweep-now', requireSameOrigin, requireAdmin, async (req, res) => {
  try {
    const { closedCount, roomIds } = await sweepExpiredRooms();
    await auditAdminAction(req, 'sweep_forced', { count: closedCount, roomIds });
    res.json({ closed: closedCount, roomIds });
  } catch (err) {
    logger.error({ err }, 'Error en POST /admin/rooms/sweep-now');
    reportHttpError(err, req, '/admin/rooms/sweep-now');
    res.status(500).json({ error: 'No se pudo forzar el barrido de salas.' });
  }
});

// POST /admin/rooms/:id/close: cierra una sala puntual (botón individual en "Ver salas activas").
app.post('/admin/rooms/:id/close', requireSameOrigin, requireAdmin, async (req, res) => {
  const roomId = req.params.id;
  if (!rooms[roomId]) return res.status(404).json({ error: 'La sala no existe.' });
  try {
    await closeRoom(io, rooms, roomStore, roomId, 'Un administrador cerró esta sala.');
    await auditAdminAction(req, 'room_closed', { roomId });
    res.json({ closed: true });
  } catch (err) {
    logger.error({ err, roomId }, 'Error en POST /admin/rooms/:id/close');
    reportHttpError(err, req, '/admin/rooms/:id/close');
    res.status(500).json({ error: 'No se pudo cerrar la sala.' });
  }
});

// POST /admin/rooms/close-inactive: cierra las que tienen 0 viewers conectados desde hace al menos
// RECONNECT_GRACE_MS (mismo margen que ya usa el proyecto para no floodear el chat con reconexiones
// cortas, ver room.emptySince en makeRoom()/el handler de 'disconnect' más abajo), aunque todavía no
// lleguen a las 24hs de TTL. selectInactiveRoomIds() es lógica pura (lib/roomLifecycle.js) — separada
// de esta ruta para poder testearla sin Socket.io real.
app.post('/admin/rooms/close-inactive', requireSameOrigin, requireAdmin, async (req, res) => {
  try {
    const inactiveIds = selectInactiveRoomIds(rooms, Date.now(), RECONNECT_GRACE_MS);
    for (const roomId of inactiveIds) {
      await closeRoom(io, rooms, roomStore, roomId, 'Un administrador cerró esta sala por inactividad (sin espectadores).');
    }
    await auditAdminAction(req, 'rooms_closed_inactive', { count: inactiveIds.length, roomIds: inactiveIds });
    res.json({ closed: inactiveIds.length, roomIds: inactiveIds });
  } catch (err) {
    logger.error({ err }, 'Error en POST /admin/rooms/close-inactive');
    reportHttpError(err, req, '/admin/rooms/close-inactive');
    res.status(500).json({ error: 'No se pudieron cerrar las salas inactivas.' });
  }
});

// POST /admin/rooms/close-all: el botón nuclear — cierra TODAS las salas, incluidas las que tienen
// gente mirando ahora mismo. El backend vuelve a validar la palabra de confirmación (sección 1.3 del
// plan: no confiar en que el front la haya pedido) con la misma constante que usaría public/admin.html
// (paso 8) — isValidCloseAllConfirmation()/CLOSE_ALL_CONFIRMATION_PHRASE en lib/roomLifecycle.js.
app.post('/admin/rooms/close-all', requireSameOrigin, requireAdmin, async (req, res) => {
  const { confirm } = req.body || {};
  if (!isValidCloseAllConfirmation(confirm)) {
    return res.status(400).json({ error: `Escribí exactamente "CERRAR TODO" para confirmar.` });
  }
  try {
    const roomIds = Object.keys(rooms);
    for (const roomId of roomIds) {
      await closeRoom(io, rooms, roomStore, roomId, 'Un administrador cerró todas las salas (modo mantenimiento).');
    }
    await auditAdminAction(req, 'rooms_closed_all', { count: roomIds.length, roomIds });
    res.json({ closed: roomIds.length, roomIds });
  } catch (err) {
    logger.error({ err }, 'Error en POST /admin/rooms/close-all');
    reportHttpError(err, req, '/admin/rooms/close-all');
    res.status(500).json({ error: 'No se pudieron cerrar todas las salas.' });
  }
});

// Salas — objeto en memoria del proceso, igual que antes de la Fase 1.1, PERO ahora respaldado en
// Redis (lib/roomStore.js): cada mutación relevante llama a roomStore.saveRoom(roomId, room) para
// que sobreviva a un reinicio del proceso, y al arrancar el server se repuebla desde ahí (ver
// startServer() al final del archivo). Seguir usando un objeto plano en memoria como fuente de
// verdad para LEER (en vez de ir a Redis en cada acceso) es a propósito: la lógica de sync de video/
// chat es sensible a latencia y corre por Socket.io en el mismo proceso, así que cada lectura sigue
// siendo síncrona; Redis solo entra de "escritura" para que el estado no se pierda si el proceso cae.
// roomId -> { videoFile, subtitleFile, viewers, hostToken, passwordHash,
//             mutedUserIds:Set<userId>, userNames:Map(socketId->name),
//             bufferingSockets:Set<socketId>, recentDisconnects:Map(userId->{timer,username}),
//             chatHistory:Array<msg> }
const rooms = Object.create(null);

function countDriveRooms(ownerId, driveId) {
  return Object.values(rooms).filter(({ driveVideo }) => driveVideo
    && (driveVideo.ownerUserId ?? null) === ownerId && (!driveId || driveVideo.id === driveId)).length;
}

const drive = driveConfig && makeDrive({
  config: driveConfig,
  repository: makeDriveRepository(db.getPool),
  countRooms: countDriveRooms,
  onFileUnavailable(driveId, reason) {
    for (const [id, room] of Object.entries(rooms)) {
      if (room.driveVideo?.id === driveId) drivePlayback.invalidate(id, reason);
    }
  },
  onConnectionUnavailable(ownerId) {
    for (const [id, room] of Object.entries(rooms)) {
      if (room.driveVideo && (room.driveVideo.ownerUserId ?? null) === ownerId) drivePlayback.invalidate(id, 'unavailable', true);
    }
  },
});
const drivePlayback = makeDrivePlayback({ drive, rooms, secure: driveConfig?.origin.startsWith('https:') ?? !RUNNING_WITHOUT_HTTPS, logger });
const androidDrivePicker = drive && makeAndroidDrivePicker(drive);

function handleDrive(action) {
  return async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
    try { await action(req, res); } catch (err) {
      if (err instanceof DriveError) {
        return res.status(err.status).json({ error: err.message, code: err.code, confirmation: err.confirmation });
      }
      logger.warn({ route: req.route.path }, 'No se completó la operación de Drive');
      res.status(503).json({ error: 'Drive no responde por ahora. Intenta de nuevo.' });
    }
  };
}

function requireDrive(_req, res, next) {
  if (drive) next();
  else res.status(404).json({ error: 'Google Drive no está habilitado.' });
}

async function requireDriveAccount(req, res, next) {
  try {
    if (req.session?.userId && await db.findUserById(req.session.userId)) return next();
    res.status(401).json({ error: 'Inicia sesión en MovieNight para usar Mi Drive.' });
  } catch {
    res.status(503).json({ error: 'No se pudo verificar tu cuenta de MovieNight.' });
  }
}

async function driveSessionIsCurrent(req, ownerId, sessionId = req.sessionID) {
  const session = await new Promise((resolve, reject) => req.sessionStore.get(sessionId,
    (err, session) => err ? reject(err) : resolve(session)));
  return session?.userId === ownerId && !!(await db.findUserById(ownerId));
}

function requireDriveAndroid(req, res, next) {
  if (req.is('application/json') && req.get('x-requested-with') === 'MovieNight-Android') return next();
  res.status(403).json({ error: 'La solicitud de Android no es válida.' });
}

app.post('/api/drive/start', requireDrive, requireSameOrigin, requireDriveAccount, handleDrive(async (req, res) => {
  if (req.get('host') !== new URL(driveConfig.origin).host || (req.get('origin') && req.get('origin') !== driveConfig.origin)) {
    throw new DriveError(400, 'Abre MovieNight desde el origen configurado para conectar Google Drive.');
  }
  const { roomId, replace } = req.body || {};
  const ownerId = req.session.userId;
  const url = await drive.mutate(ownerId, () => drive.startOAuth({ sessionId: req.sessionID, ownerId, roomId, replace: replace === true }));
  res.json({ url });
}));

// Conserva la URI registrada en Google durante el piloto.
app.get('/admin/drive/callback', requireDrive, requireDriveAccount, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  const state = drive.consumeState(req.query.state, req.sessionID, ownerId);
  if (!state) throw new DriveError(400, 'La solicitud para conectar Drive venció o ya se usó. Vuelve a Mi Drive e inténtalo de nuevo.');
  let result = 'cancelled';
  if (!req.query.error && typeof req.query.code === 'string') {
    try {
      await drive.finishOAuth(state, req.query.code, () => driveSessionIsCurrent(req, ownerId));
      result = 'connected';
    } catch (err) {
      const outcomes = {
        DRIVE_DIFFERENT_ACCOUNT: 'account', DRIVE_OAUTH_SCOPE: 'permission', DRIVE_OAUTH_OFFLINE: 'offline',
        DRIVE_OAUTH_IDENTITY: 'identity', DRIVE_RECONNECT: 'expired',
      };
      result = err instanceof DriveError ? outcomes[err.code] || 'error' : 'error';
      logger.warn({ reason: result }, 'No se completó la conexión OAuth de Google Drive');
    }
  }
  const destination = new URL(state.destination, driveConfig.origin);
  destination.searchParams.set('drive', result);
  res.redirect(303, destination.pathname + destination.search);
}));

app.post('/api/drive/disconnect', requireDrive, requireSameOrigin, requireDriveAccount, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  await drive.mutate(ownerId, () => drive.disconnect(ownerId));
  res.json({ ok: true });
}));

app.post('/api/drive/picker', requireDrive, requireSameOrigin, requireDriveAccount, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  res.json(await drive.mutate(ownerId, () => drive.picker(ownerId)));
}));

app.post('/api/drive/import', requireDrive, requireSameOrigin, requireDriveAccount, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  res.json(await drive.mutate(ownerId, () => drive.importFile(ownerId, req.body || {})));
}));

app.post('/api/drive/android/start', requireDrive, requireSameOrigin, requireDriveAccount, requireDriveAndroid, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  const replace = req.body?.replace === true;
  res.json(await drive.mutate(ownerId, () => drive.startAndroid({ sessionId: req.sessionID, ownerId, replace })));
}));

app.post('/api/drive/android/complete', requireDrive, requireSameOrigin, requireDriveAccount, requireDriveAndroid, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  const { state: key, code } = req.body || {};
  const state = drive.consumeState(key, req.sessionID, ownerId, 'android');
  if (!state || typeof code !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(code)) {
    throw new DriveError(400, 'La solicitud para conectar Drive venció. Vuelve a intentarlo.');
  }
  await drive.finishAndroid(state, code, () => driveSessionIsCurrent(req, ownerId));
  res.json({ ok: true });
}));

app.post('/api/drive/android/import', requireDrive, requireSameOrigin, requireDriveAccount, requireDriveAndroid, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  res.json(await drive.mutate(ownerId, () => drive.importAndroid(ownerId, req.body || {})));
}));

function requirePickerOrigin(req, res, next) {
  if (req.get('host') === new URL(driveConfig.origin).host
    && req.protocol === new URL(driveConfig.origin).protocol.slice(0, -1)
    && (!req.get('origin') || req.get('origin') === driveConfig.origin)) return next();
  res.status(403).end();
}

app.post('/api/drive/android/picker/start', requireDrive, requirePickerOrigin, requireDriveAccount, requireDriveAndroid, handleDrive(async (req, res) => {
  res.json(await androidDrivePicker.start({ ownerId: req.session.userId, sessionId: req.sessionID }));
}));

app.post('/api/drive/android/picker/result', requireDrive, requirePickerOrigin, requireDriveAccount, requireDriveAndroid, handleDrive(async (req, res) => {
  res.json(androidDrivePicker.result({ ownerId: req.session.userId, sessionId: req.sessionID,
    operation: req.body?.operation, closed: req.body?.closed === true }));
}));

app.get(PICKER_PATH, requireDrive, requirePickerOrigin, (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const browserKey = androidDrivePicker.claim(req.get('content-language'));
  // La clave se genera en base64url y nunca se incluye en la URL.
  res.type('html').send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${browserKey ? `<meta name="drive-picker-key" content="${browserKey}">` : ''}<title>Google Drive · MovieNight</title>
<link rel="stylesheet" href="/android-drive-picker.css">
<script src="/js/google-picker.js" defer></script><script src="/js/android-drive-picker.js" defer></script></head>
<body><main><h1>Google Drive</h1><p id="status" role="status">Abriendo el selector de videos…</p>
<div id="picker-review" hidden>
  <button type="button" id="picker-import">Importar a Mi Drive</button>
  <button type="button" id="picker-more">Elegir otro MP4</button>
  <button type="button" id="picker-cancel">Cancelar</button>
</div>
<a id="return" hidden href="com.isra16.movienight.drive-picker://return">Volver a MovieNight</a>
</main></body></html>`);
});

app.post(PICKER_PATH, requireDrive, requirePickerOrigin, handleDrive(async (req, res) => {
  if (req.get('origin') !== driveConfig.origin || !req.is('application/json')) return res.status(403).end();
  res.json(await androidDrivePicker.browser(req.body?.key, req.body || {},
    (sessionId, ownerId) => driveSessionIsCurrent(req, ownerId, sessionId)));
}));

app.get('/api/drive/items/:id/thumbnail', requireDrive, requireDriveAccount, handleDrive(async (req, res) => {
  const thumbnail = await drive.thumbnail(req.session.userId, req.params.id);
  if (!thumbnail) return res.status(404).end();
  res.type(thumbnail.type).send(thumbnail.data);
}));

app.delete('/api/drive/items/:id', requireDrive, requireSameOrigin, requireDriveAccount, handleDrive(async (req, res) => {
  const ownerId = req.session.userId;
  await drive.mutate(ownerId, () => drive.remove(ownerId, req.params.id));
  res.json({ ok: true });
}));

app.post('/api/room/:id/playback', requireDrive, requireSameOrigin, drivePlayback.exchange);
app.get('/api/room/:id/media/:playbackId', requireDrive, drivePlayback.media);

const CHAT_HISTORY_LIMIT = 50;

// Guarda un mensaje de chat (system o de usuario) en el historial de la sala, con tope de
// CHAT_HISTORY_LIMIT mensajes (se descarta el más viejo). Se llama junto a cada emit('chat-message',
// ...) para que el historial refleje exactamente lo que la gente ya vio en su pantalla. No reemplaza
// los emits en vivo — solo permite reconstruir el chat para quien se (re)conecta, ver 'chat-history'
// en join-room.
function pushChatHistory(room, msg) {
  room.chatHistory.push(msg);
  if (room.chatHistory.length > CHAT_HISTORY_LIMIT) room.chatHistory.shift();
}

// Rate limiting de flood en el chat (Fase 2.2 del plan de producción) — ventana deslizante simple:
// como mucho CHAT_RATE_LIMIT_MAX mensajes por cada CHAT_RATE_LIMIT_WINDOW_MS, por socket. Los valores
// dejan pasar cómodo un ida-y-vuelta normal de chat entre amigos (varios mensajes cortos seguidos)
// pero cortan un flood sostenido. Se guarda en el propio objeto `socket` (no en `room`) porque es un
// límite por conexión, no por sala — no tiene sentido persistirlo en Redis (se reinicia solo en cada
// reconexión, que es exactamente el comportamiento que queremos).
const CHAT_RATE_LIMIT_MAX = 8;
const CHAT_RATE_LIMIT_WINDOW_MS = 10 * 1000;

function isChatRateLimited(socket) {
  const now = Date.now();
  const recent = (socket._chatTimestamps || []).filter((t) => now - t < CHAT_RATE_LIMIT_WINDOW_MS);
  if (recent.length >= CHAT_RATE_LIMIT_MAX) {
    socket._chatTimestamps = recent; // no cuenta este intento bloqueado como uno más
    return true;
  }
  recent.push(now);
  socket._chatTimestamps = recent;
  return false;
}

function makeRoomId() { return crypto.randomBytes(3).toString('hex'); }

// --- Hashing de contraseñas (Fase 2.1 del plan de producción) -----------------------------------
// Antes (hasta la Fase 1) las contraseñas de sala y de biblioteca se guardaban con sha256 sin salt:
// rápido de calcular a propósito (es un hash de uso general, no pensado para contraseñas), lo que lo
// hace barato de atacar por fuerza bruta/diccionario si alguna vez se filtrara el hash. bcrypt es
// deliberadamente lento (controlable con BCRYPT_ROUNDS) y con salt integrado en el propio hash de
// salida, que es el estándar razonable hoy para esto.
//
// Se usa `bcryptjs` (implementación en JS puro) en vez del paquete `bcrypt` (con bindings nativos) a
// propósito: este proyecto se instala en VPS propios, Windows (ver Fase 1.3, probado ahí) y
// PaaS (Railway/Render/Fly.io) sin un paso de build propio — bindings nativos suman una dependencia
// de toolchain (Python/gcc) que puede fallar según la plataforma, mientras que bcryptjs es <10% más
// lento y no tiene ese riesgo. La interfaz (`hash`/`compareSync`) es la misma.
//
// La lógica en sí vive en lib/passwordAuth.js desde la Fase 5 (tests) — se movió ahí para poder
// testearla aislada, sin depender de Redis/Postgres/Express. Comportamiento sin cambios.
const {
  hashPassword,
  verifyPassword
} = require('./lib/passwordAuth');

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const base = path.basename(file.originalname, ext);
    const safeBase = base.replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 80) || 'video';
    cb(null, crypto.randomBytes(4).toString('hex') + '__' + safeBase + ext);
  }
});
// El motor R2 valida la cabecera y después entrega el archivo por streaming.
const r2VideoStorage = {
  _handleFile(req, file, cb) {
    const key = r2.makeObjectKey(file.originalname);
    const source = file.stream;
    const cancellation = new AbortController();
    const { signal } = cancellation;
    let body;

    function cancel(err) {
      if (signal.aborted) return;
      cancellation.abort(err);
      body?.destroy(err);
      source.destroy();
    }

    const onDisconnect = () => cancel(new Error('Subida cancelada por el cliente'));
    const onLimit = () => cancel(new multer.MulterError('LIMIT_FILE_SIZE', file.fieldname));
    req.once('aborted', onDisconnect);
    req.res.once('close', onDisconnect);
    source.once('error', cancel);
    source.once('limit', onLimit);

    function releaseListeners() {
      req.removeListener('aborted', onDisconnect);
      req.res.removeListener('close', onDisconnect);
      source.removeListener('error', cancel);
      source.removeListener('limit', onLimit);
    }

    async function storeVideo() {
      if (req.aborted || req.res.destroyed) onDisconnect();
      signal.throwIfAborted();
      const iterator = source[Symbol.asyncIterator]();
      const headerChunks = [];
      let size = 0;
      while (size < fileValidation.SNIFF_BYTES) {
        const { done, value } = await iterator.next();
        if (done) break;
        headerChunks.push(value);
        size += value.length;
      }
      signal.throwIfAborted();
      const result = await fileValidation.isValidVideoBuffer(Buffer.concat(headerChunks, size));
      signal.throwIfAborted();
      if (!result.valid) {
        const err = new Error('El video no pasó la validación de contenido: ' + result.reason);
        err.isVideoValidationError = true;
        throw err;
      }

      async function* videoBytes() {
        yield* headerChunks;
        for (;;) {
          const { done, value } = await iterator.next();
          if (done) return;
          size += value.length;
          yield value;
        }
      }

      body = Readable.from(videoBytes(), { objectMode: false });
      // Conserva el resultado del SDK para poder borrar una escritura que
      // termine después de que el cliente se vaya.
      await r2.uploadStream(key, body, file.mimetype, signal);
      if (signal.aborted) {
        await r2.deleteObject(key);
        signal.throwIfAborted();
      }
      return { key, size };
    }

    storeVideo().then(info => {
      releaseListeners();
      cb(null, info);
    }, err => {
      releaseListeners();
      body?.destroy();
      source.destroy();
      // El iterador puede emitir cierre prematuro al destruir el stream de entrada.
      cb(!body && signal.aborted ? signal.reason : err);
    });
  },

  // Multer limpia un objeto ya completado cuando falla el resto del formulario.
  _removeFile(req, file, cb) {
    if (!file.key) return cb(null);
    r2.deleteObject(file.key).then(() => cb(null)).catch(cb);
  }
};

// Se decide una sola vez al arrancar el server (según las variables de entorno ya cargadas por
// loadDotEnv arriba): si R2 está configurado, TODAS las subidas de video van a R2, no hay mezcla por
// request. Ver sección "Cloudflare R2 — Fase 2" en docs/historico/MEMORIA.md para el porqué de este modo dual.
const videoStorage = r2.isR2Enabled() ? r2VideoStorage : storage;
const flatMultipartFields = { fieldNestingDepth: 0, fieldArrayIndexLimit: 0 };
const upload = multer({ storage: videoStorage, limits: { ...flatMultipartFields, fileSize: 8 * 1024 * 1024 * 1024 } });

// --- Fase 4 del plan de producción: contar subidas de video en curso para /metrics --------------
// Envuelve `upload.single('video')` para que `metrics.uploadsInProgress` refleje los dos modos que
// pasan por este proceso (disco local y streaming a R2 vía `r2VideoStorage._handleFile`) — la subida
// directa a R2 por URL prefirmada (Fase 2.7) no pasa por acá porque el server nunca ve esos bytes, ver
// lib/metrics.js. `metrics.uploadFinished()` se llama tanto si Multer termina bien como si termina en
// error (archivo inválido, límite de tamaño, etc.) — lo que importa contar es "en curso", no "con éxito".
function trackVideoUpload(multerMiddleware) {
  return (req, res, next) => {
    metrics.uploadStarted();
    // Una desconexión y un callback tardío del storage pueden coincidir.
    // Decrementa una vez aunque el storage aún esté limpiando la subida.
    let finished = false;
    const finishOnce = () => {
      if (finished) return;
      finished = true;
      req.removeListener('aborted', finishOnce);
      res.removeListener('close', finishOnce);
      metrics.uploadFinished();
    };
    req.on('aborted', finishOnce);
    res.on('close', finishOnce);
    multerMiddleware(req, res, (err) => {
      finishOnce();
      if (!req.aborted && !res.destroyed) next(err);
    });
  };
}
const uploadVideoTracked = trackVideoUpload(upload.single('video'));

// A partir del `req.file` que deja Multer (con cualquiera de los dos motores de arriba), arma la URL
// que se guarda en `room.videoFile` y se manda tal cual al cliente (`room.html` hace
// `player.src = videoFile` directo, ver 'room-data'/'video-changed') — por eso puede ser tanto una
// ruta local ('/uploads/archivo.mp4') como una URL absoluta de R2, sin que el cliente necesite saber
// cuál de las dos es.
function videoUrlForUploadedFile(file) {
  return r2.isR2Enabled() ? r2.getPublicUrl(file.key) : '/uploads/' + file.filename;
}

// Subtítulos: se leen en memoria para poder convertir .srt -> .vtt antes de guardar
const subtitleUpload = multer({ storage: multer.memoryStorage(), limits: { ...flatMultipartFields, fileSize: 5 * 1024 * 1024 } });

// --- Fase 2.5 del plan de producción: validación de video en modo disco local --------------------
// A diferencia del modo R2 (ver `r2VideoStorage._handleFile` arriba, que valida DURANTE el streaming,
// antes de terminar de subir a R2), `multer.diskStorage` no da ningún gancho para inspeccionar el
// archivo antes de que ya esté escrito entero en disco — así que acá la única opción es validar
// DESPUÉS: se lee la cabecera del archivo que Multer ya terminó de escribir y, si no pasa la
// validación por magic bytes, se borra y se corta la request con 400 antes de crear la sala o
// aceptar el cambio de cinta. Middleware de Express (no el handler final de la ruta), para poder
// encadenarse después de `upload.single('video')` en las rutas que lo necesitan.
async function rejectIfInvalidVideo(req, res, next) {
  if (r2.isR2Enabled() || !req.file) return next(); // en modo R2 esto ya se validó en r2VideoStorage._handleFile
  const filePath = path.join(UPLOAD_DIR, req.file.filename);
  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(fileValidation.SNIFF_BYTES);
    let bytesRead;
    try {
      bytesRead = fs.readSync(fd, buffer, 0, fileValidation.SNIFF_BYTES, 0);
    } finally {
      fs.closeSync(fd);
    }
    const result = await fileValidation.isValidVideoBuffer(buffer.slice(0, bytesRead));
    if (!result.valid) {
      fs.unlink(filePath, () => {}); // best-effort: no bloquea la respuesta de error por un fallo al borrar
      return res.status(400).json({ error: `El video no pasó la validación de contenido: ${result.reason}` });
    }
    next();
  } catch (err) {
    logger.error({ err }, 'Error validando video subido (modo disco)');
    reportHttpError(err, req, 'rejectIfInvalidVideo');
    res.status(500).json({ error: 'No se pudo validar el video subido.' });
  }
}

const VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.mov', '.webm', '.avi', '.m4v'];

// Convierte "abc123__Mi Pelicula.mp4" -> "Mi Pelicula.mp4" para mostrar en la biblioteca.
// Los archivos subidos antes de este cambio no tienen el separador "__", se muestran con su nombre tal cual (el hash).
// displayNameFor/videoDisplayName/isValidUploadReference/videoUrlForExistingFile viven en
// lib/uploadReference.js desde la Fase 5 (tests), para poder testear el modo dual disco/R2 aislado
// (con un `r2` y un `fs` de mentira, sin bucket ni disco reales). Comportamiento sin cambios — acá se
// dejan con la misma firma de siempre (sin el segundo argumento `{ r2, uploadDir }`), pasándoles el
// `r2` y el `UPLOAD_DIR` reales de este módulo por clausura.
//
// Antes (`isValidUploadFilename`, hasta V16) esto era síncrono y solo miraba disco local
// (`fs.existsSync`). Ahora, en modo R2, el "filename" que manda `library.html` es en realidad la key
// del objeto en el bucket (ver `r2.makeObjectKey`), así que hace falta una versión async que
// pregunte a R2 en vez de al filesystem — de ahí el `await` en las rutas que la usan.
const uploadReference = require('./lib/uploadReference');
const { displayNameFor, roomVideoTitle } = uploadReference;
const defaultVideoSource = uploadReference.legacySource(r2);
function isValidUploadReference(filename, source) {
  return uploadReference.isValidUploadReference(filename, { r2, uploadDir: UPLOAD_DIR, source });
}
function videoUrlForExistingFile(filename, source) {
  return uploadReference.videoUrlForExistingFile(filename, { r2, source });
}

// --- Fase 2.5 del plan de producción: validar un video YA existente en la biblioteca -------------
// Por qué existe esto, además de la validación en la subida (r2VideoStorage._handleFile /
// rejectIfInvalidVideo, arriba): el camino de subida directa a R2 por URL prefirmada (Fase 2.7) sube
// el archivo del navegador DIRECTO al bucket, sin pasar por este server en absoluto — el server nunca
// ve esos bytes mientras suben, así que nunca los pudo validar en ese momento. La primera oportunidad
// real de inspeccionar el contenido es acá, cuando el cliente confirma la sala con la key ya en el
// bucket (`/create-room-from-upload`, `/room/:id/change-video-from-upload`) — por eso se valida en
// estas dos rutas, aunque también se reusen para "elegir un video ya validado antes" (el costo extra
// es leer unos pocos KB, no el archivo entero, así que no vale la pena distinguir los dos casos).
// Si no pasa la validación, se borra de la biblioteca (disco o R2) — no tiene sentido dejarlo
// disponible para reusar en otra sala si ya se sabe que no es un video real.
async function readExistingVideoHead(filename, source) {
  if (source === 'r2') return r2.getObjectHead(filename, fileValidation.SNIFF_BYTES);
  const fd = fs.openSync(path.join(UPLOAD_DIR, filename), 'r');
  try {
    const buffer = Buffer.alloc(fileValidation.SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, fileValidation.SNIFF_BYTES, 0);
    return buffer.slice(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

async function deleteExistingVideo(filename, source) {
  if (source === 'r2') return r2.deleteObject(filename);
  return fs.promises.unlink(path.join(UPLOAD_DIR, filename));
}

// Devuelve `{ valid: true }` o `{ valid: false, reason }`. Los errores de infraestructura (R2/disco
// inalcanzable) se propagan (throw) en vez de devolverse como "inválido" — eso lo maneja cada caller
// como el error 502 que ya usan para el resto de los fallos de R2, no como un 400 de contenido.
async function rejectIfInvalidExistingVideo(filename, source) {
  const head = await readExistingVideoHead(filename, source);
  const result = await fileValidation.isValidVideoBuffer(head);
  if (!result.valid) {
    try {
      await deleteExistingVideo(filename, source);
    } catch (err) {
      logger.error({ err, filename }, 'Error borrando de la biblioteca un archivo que no pasó la validación');
    }
  }
  return result;
}

// Conversión mínima SRT -> WebVTT: agrega cabecera y cambia el separador decimal de coma a punto en los timestamps.
function srtToVtt(content) {
  const body = content.replace(/\r+/g, '').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return 'WEBVTT\n\n' + body.trim() + '\n';
}

// `ownerUserId`: id de la cuenta (tabla `users`, lib/db.js) que creó la sala, o `null` si se creó sin
// sesión iniciada (sigue siendo el caso más común hoy, ya que todavía no hay UI de login — ver
// docs/PLAN-PRODUCCION.md). Es el campo nuevo de la "migración del rol de host": cuando está seteado,
// `isRoomOwner()` (más abajo) deja de confiar en `hostToken` para esta sala y exige que la sesión
// autenticada coincida — `hostToken` se sigue generando y devolviendo igual para toda sala (no rompe
// al cliente actual, que siempre lo guarda en localStorage), pero para una sala con dueño ya no
// alcanza por sí solo para probar "soy el host".
async function makeRoom(videoFile, password, ownerUserId = null) {
  return {
    videoFile,
    driveVideo: null,
    videoVersion: 0,
    subtitleFile: null,
    viewers: 0,
    // emptySince (paso 7 del panel de administración): timestamp desde el que la sala tiene 0
    // viewers conectados — null cuando hay al menos uno. Nunca se persiste en Redis (mismo criterio
    // que hostSocketId/userNames: no sobrevive ni tiene sentido que sobreviva a un reinicio del
    // proceso, ver lib/roomStore.js::hydrateRoom). Lo usa "cerrar salas inactivas"
    // (POST /admin/rooms/close-inactive) para no cerrar de sorpresa una sala que se quedó sin gente
    // hace un segundo — reusa el mismo margen (RECONNECT_GRACE_MS) que ya existe para no floodear el
    // chat con reconexiones cortas. Se inicializa "ahora" porque toda sala nueva arranca sin nadie
    // adentro (el creador recién se une después, vía join-room).
    emptySince: Date.now(),
    hostToken: crypto.randomBytes(16).toString('hex'),
    hostSocketId: null, // socket.id del host actual (única fuente de verdad; ver setHost más abajo)
    ownerUserId: ownerUserId || null,
    passwordHash: password ? await hashPassword(password) : null,
    mutedUserIds: new Set(),
    userNames: new Map(),
    bufferingSockets: new Set(),
    recentDisconnects: new Map(),
    initialVideoAnnounced: false, // ver join-room: anuncia la cinta con la que se creó la sala una sola vez
    chatHistory: [], // últimos CHAT_HISTORY_LIMIT mensajes de chat (system y de usuario), ver pushChatHistory
    // lastActivity (Fase 2.6 del plan de producción): timestamp de la última vez que hubo actividad
    // real en la sala — lo mantiene al día roomStore.saveRoom() en cada guardado (ver ese archivo). Se
    // inicializa acá por prolijidad (el primer saveRoom(), inmediato después de crear la sala en los
    // dos call sites de más abajo, lo va a pisar de todos modos con el mismo valor).
    lastActivity: Date.now(),
    // Última posición conocida del video (V18 — fix: sin esto, cualquiera que se conectaba o
    // reconectaba arrancaba SIEMPRE en el segundo 0, porque 'room-data' solo mandaba el archivo,
    // nunca el minuto. A un espectador normal lo corregía el próximo heartbeat del host (parpadeo de
    // ~4s), pero si quien se reconectaba recuperaba el host (por el hostToken guardado en su
    // localStorage), nadie lo corregía a él — se quedaba en 0 en serio, y al tocar play eso se
    // propagaba a toda la sala vía 'sync'. Se actualiza en cada 'sync' que manda el host (play/
    // pause/seek/heartbeat) y se manda de vuelta en 'room-data' a quien se conecta.
    videoPosition: { time: 0, paused: true }
  };
}

// --- Cloudflare R2 — Fase 2.7: subida directa desde el navegador (URL prefirmada) ---------------
// Motivo: subir un video real vía /create-room (multipart, pasa por el server) falla en producción
// real con `413 Payload Too Large` de Cloudflare — el proxy corta el request antes de que llegue a
// Node, independiente de cualquier límite de Multer/Express (hallazgo bloqueante documentado en
// docs/PLAN-PRODUCCION.md, Fase 2.7). Esta ruta resuelve el paso 1 del camino elegido: el cliente pide
// acá una URL prefirmada, sube el archivo DIRECTO a R2 con esa URL (sin pasar por este server en
// absoluto, así que el límite de Cloudflare deja de aplicar), y recién después confirma la sala con
// `POST /create-room-from-upload` o `POST /room/:id/change-video-from-upload` (ninguna de las dos
// rutas es nueva — ya sabían recibir la key de un archivo ya presente en el bucket, solo que hasta
// ahora esa key siempre venía de una subida hecha por ESTE server).
// Solo tiene sentido en modo R2 — en modo disco local (sin R2 configurado) no hay a dónde apuntar una
// URL prefirmada de S3, así que esta ruta devuelve 404 explícito y el cliente sigue con el flujo viejo
// (multipart directo a /create-room), que en modo disco sigue funcionando igual que siempre (con el
// mismo límite de Cloudflare si se comparte por Tunnel — ver Fase 2.7 en el plan, "modo disco local
// queda limitado a videos chicos" es una limitación conocida, no algo que esta ruta resuelva).
// Reusa exactamente el mismo gate que ya protegía la subida (`requireUploadAuth`): sesión de cuenta
// real, o la LIBRARY_PASSWORD compartida con el mismo límite de intentos — pedir una URL prefirmada
// tiene el mismo costo potencial (alguien podría generar URLs y llenar el bucket) que subir un archivo
// directo, así que amerita el mismo control.
// (default 6h: la subida real puede tardar bastante más que el default típico de una URL prefirmada
// si la conexión de quien sube es lenta — es un video de varios GB; ver lib/settings.js para el
// catálogo completo). Se lee en cada request (no más una constante de módulo, ver paso 4 del plan de
// panel de administración) para que cambiarlo desde el panel aplique sin reiniciar el proceso.

// --- Límite de storage de la biblioteca (Fase 2.6 del plan de producción) ------------------------
// Sin esto, con cuentas reales ya en pie (Fase 2bis) cualquiera con cuenta puede seguir subiendo
// videos sin límite y el costo de R2 (o el disco del VPS) crece sin control. Los dos límites son
// opcionales e independientes (0 = sin límite, el default): cantidad de videos y tamaño total en GB.
// Se chequean ANTES de aceptar una subida nueva (no en /create-room-from-upload ni
// /room/:id/change-video-from-upload, que reusan un archivo YA en la biblioteca — no suman nada
// nuevo, así que no tiene sentido bloquearlos acá).
async function checkStorageLimits(req, res, next) {
  const maxVideos = settings.getSetting('MAX_LIBRARY_VIDEOS');
  const maxSizeGB = settings.getSetting('MAX_LIBRARY_SIZE_GB');
  if (!maxVideos && !maxSizeGB) return next(); // sin límites configurados: no hace falta listar nada
  try {
    let videos;
    if (r2.isR2Enabled()) {
      videos = (await r2.listObjects()).filter(o => VIDEO_EXTENSIONS.includes(path.extname(o.filename).toLowerCase()));
    } else {
      const files = fs.readdirSync(UPLOAD_DIR).filter(f => VIDEO_EXTENSIONS.includes(path.extname(f).toLowerCase()));
      videos = files.map(f => ({ size: fs.statSync(path.join(UPLOAD_DIR, f)).size }));
    }
    if (maxVideos && videos.length >= maxVideos) {
      return res.status(413).json({ error: `La biblioteca llegó al límite de ${maxVideos} video(s). Borrá alguno desde /library.html antes de subir uno nuevo.` });
    }
    if (maxSizeGB) {
      const totalGB = videos.reduce((sum, o) => sum + o.size, 0) / (1024 ** 3);
      if (totalGB >= maxSizeGB) {
        return res.status(413).json({ error: `La biblioteca llegó al límite de almacenamiento (${maxSizeGB}GB). Borrá algún video desde /library.html antes de subir uno nuevo.` });
      }
    }
    next();
  } catch (err) {
    // Falla "abierta" a propósito: esto es un límite de costo, no de seguridad — un error listando la
    // biblioteca (ej. R2 momentáneamente lento) no debería bloquear una subida legítima.
    logger.error({ err }, 'Error chequeando límites de storage de la biblioteca (se deja pasar la subida)');
    reportHttpError(err, req, 'checkStorageLimits');
    next();
  }
}
app.post('/api/uploads/presign', requireUploadAuth, checkStorageLimits, async (req, res) => {
  if (!r2.isR2Enabled()) {
    return res.status(404).json({ error: 'La subida directa no está disponible: este servidor no tiene Cloudflare R2 configurado. Subí el video de la forma habitual.' });
  }
  const { filename, contentType } = req.body || {};
  if (!filename || typeof filename !== 'string') {
    return res.status(400).json({ error: 'Falta el nombre del archivo.' });
  }
  try {
    const key = r2.makeObjectKey(filename);
    const presignExpiresSeconds = settings.getSetting('R2_PRESIGN_EXPIRES_SECONDS');
    const uploadUrl = await r2.getPresignedUploadUrl(key, contentType, presignExpiresSeconds);
    res.json({ key, uploadUrl, expiresIn: presignExpiresSeconds });
  } catch (err) {
    logger.error({ err }, 'Error generando URL prefirmada de R2');
    reportHttpError(err, req, '/api/uploads/presign');
    res.status(502).json({ error: 'No se pudo preparar la subida directa a Cloudflare R2 (revisá credenciales/conexión).' });
  }
});

app.post('/create-room', requireAccountToCreateRoom, requireUploadAuth, checkStorageLimits, uploadVideoTracked, rejectIfInvalidVideo, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No llegó ningún video' });
  const roomId = makeRoomId();
  // Si quien crea la sala tiene una sesión iniciada (Fase 2bis), la sala queda "con dueño" desde el
  // arranque — ver isRoomOwner() más arriba. Si no hay sesión (todavía no hay UI de login, o la
  // persona no inició sesión), ownerUserId queda null y la sala sigue el esquema anónimo de siempre.
  const ownerUserId = (req.session && req.session.userId) || null;
  const room = await makeRoom(videoUrlForUploadedFile(req.file), (req.body.password || '').trim(), ownerUserId);
  rooms[roomId] = room;
  // Se espera a que la sala quede guardada en Redis antes de responder con el roomId/hostToken: si
  // el proceso se cayera justo entre responder y persistir, la sala existiría para el creador (que
  // ya tiene el link) pero no sobreviviría a un reinicio — mejor la request tarda un poco más.
  await roomStore.saveRoom(roomId, room);
  res.json({ roomId, hostToken: room.hostToken });
});

// --- Fase 2bis, "quién puede crear salas" (2026-09-06) -------------------------------------------
// Decisión: por ahora sigue siendo la MISMA regla que ya usaba /create-room — conocer la
// LIBRARY_PASSWORD compartida, no hace falta cuenta registrada ni verificación de email. Con
// cuentas reales ya en pie (Fase 2bis) se evaluó exigir sesión iniciada para crear salas, pero
// todavía no hay UI de login (ver docs/PLAN-PRODUCCION.md, Fase 0) — exigir cuenta hoy dejaría a
// todo el grupo de amigos actual sin poder crear salas. La contraseña compartida sigue alcanzando
// para el caso de uso actual (grupo controlado); revisar esta decisión si/cuando haya UI de login y
// se quiera cerrar del todo el modo anónimo. Verificación de email adicional se descarta por ahora:
// sería sobre-ingeniería para un grupo que ya comparte una contraseña de por sí.
// Se encontró de paso (2026-09-06) que ESTA ruta específica no tenía ningún gate — a diferencia de
// /create-room, que sí exige requireUploadAuth. Reusar una cinta ya subida no evita el mismo costo
// de que cualquiera con el link cree salas sin límite (aunque no suba nada nuevo, cada sala ocupa
// memoria/Redis) — se corrige acá para que las dos formas de crear una sala pidan la misma
// contraseña. El cliente (library.html) ya la maneja vía mnLibraryFetch, que reintenta con el
// prompt correspondiente ante un 401.
async function withLibraryVideo(body, ownerId, useVideo) {
  const { filename, driveId, source = driveId === undefined ? defaultVideoSource : 'drive' } = body;
  if (source === 'drive' && filename === undefined && driveId !== undefined) {
    if (!drive) throw new DriveError(404, 'Drive no está disponible.');
    if (!ownerId) throw new DriveError(403, 'Inicia sesión en MovieNight para usar Mi Drive.');
    return drive.mutate(ownerId, async () => {
      const entry = await drive.resolve(ownerId, driveId);
      return useVideo({ videoFile: null, driveVideo: { id: entry.id, title: entry.title, revision: entry.revision, ownerUserId: ownerId } });
    });
  }
  if (driveId !== undefined || !['r2', 'local'].includes(source)) {
    throw new DriveError(400, 'Elegí una sola cinta y su origen.');
  }
  if (!(await isValidUploadReference(filename, source))) throw new DriveError(400, 'Ese archivo no existe');
  const validation = await rejectIfInvalidExistingVideo(filename, source);
  if (!validation.valid) throw new DriveError(400, `El video no pasó la validación de contenido: ${validation.reason}`);
  return useVideo({ videoFile: videoUrlForExistingFile(filename, source), driveVideo: null });
}

function libraryVideoError(err, req, res) {
  if (err instanceof DriveError) return res.status(err.status).json({ error: err.message, code: err.code });
  reportHttpError(err, req, req.route.path);
  logger.error({ err }, 'Error procesando una cinta de la biblioteca');
  return res.status(502).json({ error: 'No se pudo consultar el origen de la cinta. Intenta de nuevo.' });
}

async function saveVideoSelection(roomId, room, strict) {
  try { await roomStore.saveRoom(roomId, room, { strict }); } catch {
    throw new DriveError(503, 'No se pudo guardar la sala. Intenta de nuevo.');
  }
}

app.post('/create-room-from-upload', requireSameOrigin, requireAccountToCreateRoom, requireUploadAuth, async (req, res) => {
  try {
    const body = req.body || {};
    await withLibraryVideo(body, req.session?.userId, async (selection) => {
      const roomId = makeRoomId();
      const room = await makeRoom(selection.videoFile, (body.password || '').trim(), req.session?.userId);
      room.driveVideo = selection.driveVideo;
      await saveVideoSelection(roomId, room, !!room.driveVideo);
      rooms[roomId] = room;
      res.json({ roomId, hostToken: room.hostToken });
    });
  } catch (err) {
    libraryVideoError(err, req, res);
  }
});

function roomVideoPayload(room) {
  return { videoFile: room.videoFile, source: room.driveVideo ? 'drive' : undefined, videoVersion: room.videoVersion,
    videoTitle: roomVideoTitle(room) };
}

function emitRoomData(socket, roomId, room) {
  socket.emit('room-data', { ...roomVideoPayload(room), subtitleFile: room.subtitleFile, position: room.videoPosition });
  if (room.driveVideo) drivePlayback.offer(socket, roomId, room);
}

async function commitVideoChange(req, room, expectedVersion, selection, auth) {
  const roomId = req.params.id;
  if (rooms[roomId] !== room) throw new DriveError(404, 'Sala no existe');
  if (!isRoomOwner(room, auth)) throw new DriveError(403, 'No autorizado');
  if (room.videoChangePending || room.videoVersion !== expectedVersion) {
    throw new DriveError(409, 'La cinta ya cambió o hay un cambio en curso. Volvé a elegir.');
  }
  const next = { ...selection, videoVersion: expectedVersion + 1, videoPosition: { time: 0, paused: true } };
  const changedMsg = { system: true, avatarId: null, text: `📼 Cambiaron la cinta: ${roomVideoTitle(next)}` };
  const snapshot = { ...room, ...next, chatHistory: [...room.chatHistory] };
  pushChatHistory(snapshot, changedMsg);
  room.videoChangePending = true;
  try {
    await saveVideoSelection(roomId, snapshot, true);
    if (rooms[roomId] !== room) throw new DriveError(404, 'Sala no existe');
    Object.assign(room, next, { lastActivity: snapshot.lastActivity });
    pushChatHistory(room, changedMsg);
    drivePlayback.revokeRoom(roomId);
    io.to(roomId).emit('chat-message', changedMsg);
    io.to(roomId).emit('video-changed', roomVideoPayload(room));
    if (room.driveVideo) {
      for (const socketId of room.userNames.keys()) drivePlayback.offer(io.sockets.sockets.get(socketId), roomId, room);
    }
  } finally {
    room.videoChangePending = false;
    if (room.saveAfterVideoChange && rooms[roomId] === room) {
      room.saveAfterVideoChange = false;
      void roomStore.saveRoom(roomId, room);
    }
  }
}

function captureVideoChange(req, res, next) {
  req.videoRoom = rooms[req.params.id];
  req.videoVersion = req.videoRoom?.videoVersion;
  next();
}

app.post('/room/:id/change-video', requireUploadAuth, captureVideoChange, checkStorageLimits, uploadVideoTracked, rejectIfInvalidVideo, async (req, res) => {
  const room = rooms[req.params.id];
  if (!room) return res.status(404).json({ error: 'Sala no existe' });
  // Fase 2bis, "migración del rol de host": si la sala tiene dueño (room.ownerUserId), solo la sesión
  // de esa cuenta autoriza esto — un hostToken de localStorage ya no alcanza (ver isRoomOwner()).
  const auth = { hostToken: req.body.hostToken, sessionUserId: req.session?.userId };
  if (!isRoomOwner(room, auth)) {
    return res.status(403).json({ error: 'No autorizado' });
  }
  if (!req.file) return res.status(400).json({ error: 'No llegó ningún video' });
  try {
    await commitVideoChange(req, req.videoRoom, req.videoVersion, { videoFile: videoUrlForUploadedFile(req.file), driveVideo: null }, auth);
    res.json({ ok: true });
  } catch (err) {
    libraryVideoError(err, req, res);
  }
});

// Cambiar la cinta de una sala ya existente reutilizando un video de la biblioteca (sin resubir nada)
app.post('/room/:id/change-video-from-upload', requireSameOrigin, async (req, res) => {
  const room = rooms[req.params.id];
  if (!room) return res.status(404).json({ error: 'Sala no existe' });
  const { hostToken } = req.body || {};
  const auth = { hostToken, sessionUserId: req.session?.userId };
  // Fase 2bis, "migración del rol de host": mismo criterio que change-video (ver isRoomOwner()).
  if (!isRoomOwner(room, auth)) {
    return res.status(403).json({ error: 'No autorizado' });
  }
  const expectedVersion = room.videoVersion;
  try {
    await withLibraryVideo(req.body || {}, auth.sessionUserId,
      (selection) => commitVideoChange(req, room, expectedVersion, selection, auth));
    res.json({ ok: true });
  } catch (err) {
    libraryVideoError(err, req, res);
  }
});

// Subir subtítulos (.srt o .vtt) para la sala activa
app.post('/room/:id/upload-subtitle', subtitleUpload.single('subtitle'), (req, res) => {
  const room = rooms[req.params.id];
  if (!room) return res.status(404).json({ error: 'Sala no existe' });
  // Fase 2bis, "migración del rol de host": mismo criterio que change-video (ver isRoomOwner()).
  if (!isRoomOwner(room, { hostToken: req.body.hostToken, sessionUserId: req.session && req.session.userId })) {
    return res.status(403).json({ error: 'No autorizado' });
  }
  if (!req.file) return res.status(400).json({ error: 'No llegó ningún archivo' });

  const ext = path.extname(req.file.originalname).toLowerCase();
  if (!['.srt', '.vtt'].includes(ext)) return res.status(400).json({ error: 'Solo se aceptan archivos .srt o .vtt' });

  let text = req.file.buffer.toString('utf8');

  // Fase 2.5 del plan de producción: hasta acá solo se validaba la extensión del nombre de archivo —
  // cualquier binario (o un video real) renombrado a ".srt"/".vtt" se aceptaba igual. Los subtítulos
  // no tienen una firma binaria (son texto plano), así que la validación acá es de ESTRUCTURA: que
  // tenga al menos un bloque de timestamp con la forma esperada, y que no tenga pinta de binario (ver
  // lib/fileValidation.js para el detalle del criterio).
  const validation = fileValidation.isValidSubtitleContent(text, ext);
  if (!validation.valid) {
    return res.status(400).json({ error: `El archivo no tiene una estructura de subtítulo válida: ${validation.reason}` });
  }

  text = ext === '.srt' ? srtToVtt(text) : (text.trim().startsWith('WEBVTT') ? text : 'WEBVTT\n\n' + text);

  const filename = crypto.randomBytes(4).toString('hex') + '.vtt';
  fs.writeFileSync(path.join(UPLOAD_DIR, filename), text, 'utf8');

  if (room.subtitleFile) {
    const oldPath = path.join(UPLOAD_DIR, path.basename(room.subtitleFile));
    fs.unlink(oldPath, () => {}); // borra el subtítulo anterior de esta sala (best-effort)
  }

  room.subtitleFile = '/uploads/' + filename;
  io.to(req.params.id).emit('subtitle-changed', { subtitleFile: room.subtitleFile });
  roomStore.saveRoom(req.params.id, room); // fire-and-forget: no bloquea la respuesta por un round-trip a Redis
  res.json({ ok: true, subtitleFile: room.subtitleFile });
});

app.get('/room/:id', (req, res) => {
  if (!rooms[req.params.id]) return res.status(404).send('Esa sala no existe (o ya se cerró).');
  res.sendFile(path.join(__dirname, 'public', 'room.html'));
});

// --- Healthcheck (Fase 1.5 del plan de producción) ------------------------------------------------
// Pensado para que el hosting/orquestador (PM2, Railway/Render/Fly.io, un load balancer, lo que sea)
// sepa cuándo reiniciar el proceso — no alcanza con "el proceso Node responde": el server puede estar
// arriba y aceptando conexiones y aun así ser inútil si Redis (persistencia de salas, Fase 1.1) o R2
// (donde viven los videos, si está configurado) dejaron de responder. Se registra ANTES que
// `gracefulShutdown` (ver el final del archivo) porque `shuttingDown` se declara ahí abajo con
// `let` — la referencia de la clausura se resuelve recién cuando llega una request real, momento en
// el que el módulo entero ya terminó de cargar, así que el orden de declaración no importa acá.
//
// Cada dependencia habilitada se chequea con un timeout corto (no queremos que un Redis/R2 colgado
// deje la respuesta del healthcheck colgada también — un healthcheck que nunca responde es en la
// práctica indistinguible de uno que devuelve "no estoy sano", pero peor: bloquea al orquestador).
const HEALTH_CHECK_TIMEOUT_MS = 3000;
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout de ${ms}ms esperando a ${label}`)), ms))
  ]);
}

async function computeHealthStatus() {
  const checks = {};
  let healthy = true;

  if (roomStore.isEnabled()) {
    try {
      const result = await withTimeout(roomStore.ping(), HEALTH_CHECK_TIMEOUT_MS, 'Redis');
      checks.redis = result;
      if (!result.ok) healthy = false;
    } catch (err) {
      checks.redis = { enabled: true, ok: false, error: err.message };
      healthy = false;
    }
  } else {
    // DISABLE_REDIS=1: escape hatch solo de desarrollo local (ver lib/roomStore.js) — no cuenta
    // como una falla del healthcheck, pero se reporta igual para que quede visible en qué modo
    // está corriendo el proceso.
    checks.redis = { enabled: false, ok: true };
  }

  if (r2.isR2Enabled()) {
    try {
      await withTimeout(r2.testConnection(), HEALTH_CHECK_TIMEOUT_MS, 'R2');
      checks.r2 = { enabled: true, ok: true };
    } catch (err) {
      checks.r2 = { enabled: true, ok: false, error: err.message };
      healthy = false;
    }
  } else {
    // R2 no configurado es un modo válido (se sube a disco local, ver README) — no es una falla.
    checks.r2 = { enabled: false, ok: true };
  }

  if (db.isEnabled()) {
    try {
      const result = await withTimeout(db.ping(), HEALTH_CHECK_TIMEOUT_MS, 'Postgres');
      checks.postgres = result;
      if (!result.ok) healthy = false;
    } catch (err) {
      checks.postgres = { enabled: true, ok: false, error: err.message };
      healthy = false;
    }
  } else {
    // DATABASE_URL no configurada: modo válido (cuentas de usuario deshabilitadas, ver requireDbEnabled) — no es una falla.
    checks.postgres = { enabled: false, ok: true };
  }

  // Resend no tiene un chequeo de "está vivo" barato sin mandar un email de prueba de verdad (no vale
  // la pena hacerlo en cada consulta al healthcheck) — acá solo se reporta si está configurado o no,
  // igual que se hace con R2/Postgres cuando no aplican; nunca cuenta como una falla del healthcheck.
  checks.email = { enabled: mailer.isEnabled(), ok: true };
  checks.sentry = sentry.health();

  return { healthy, checks };
}

app.get(['/health', '/healthz'], async (req, res) => {
  // Durante un graceful shutdown en curso (Fase 1.4) ya se dejaron de aceptar conexiones nuevas
  // (`server.close()`), así que en la práctica esta rama casi no se llega a ejecutar — queda como
  // red de seguridad para alguna request que ya estaba en camino cuando arrancó el shutdown.
  if (shuttingDown) {
    return res.status(503).json({ status: 'shutting_down', uptime: process.uptime() });
  }

  const { healthy, checks } = await computeHealthStatus();

  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'error',
    uptime: process.uptime(),
    checks
  });
});

// --- Métricas básicas (Fase 4 del plan de producción, "métricas básicas") ------------------------
// A diferencia de /health (¿está sano el proceso?), esto da un panorama operativo simple de qué está
// pasando adentro: cuántas salas hay activas, cuánta gente conectada, si hay subidas de video en
// curso, y si R2 viene fallando. Pensado como primer paso ("aunque sea un endpoint simple para
// empezar"), no como reemplazo de un sistema de métricas real (Prometheus/Grafana) si más adelante
// hace falta ver tendencias en el tiempo — para eso, `checks.sentry` (arriba) y este endpoint no
// alcanzan, haría falta un backend de series de tiempo de verdad.
app.get('/metrics', requireMetricsAuth, (req, res) => {
  const snapshot = metrics.snapshot();
  res.json({
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    rooms: {
      active: Object.keys(rooms).length
    },
    // `io.engine.clientsCount` cuenta conexiones de Socket.io activas ahora mismo — no es lo mismo
    // que "personas distintas" (alguien con dos pestañas cuenta dos veces), pero es el número que
    // mejor refleja carga real del server en este momento, y es lo mismo que ya usa `sweepExpiredRooms`
    // indirectamente al mirar `io.sockets.adapter.rooms`.
    usersConnected: io.engine.clientsCount,
    uploads: {
      inProgress: snapshot.uploadsInProgress
    },
    r2: {
      enabled: r2.isR2Enabled(),
      errorCount: snapshot.r2ErrorCount,
      lastError: snapshot.r2LastError
    }
  });
});

// Solo confirma existencia y si pide contraseña. videoFile/subtitleFile viajan por socket tras un join válido,
// para no exponer la ubicación real del archivo antes de validar la contraseña.
app.get('/api/room/:id', (req, res) => {
  const room = rooms[req.params.id];
  if (!room) return res.status(404).json({ error: 'not found' });
  // accountRequired (fase 5): el cliente se entera ANTES de pedir nombre y contraseña, y manda a iniciar
  // sesión sin conectar el socket. Depende de la sesión de quien pregunta, así que no se cachea.
  res.set('Cache-Control', 'no-store');
  res.json({
    passwordProtected: !!room.passwordHash,
    accountRequired: !!accessPolicy.joinBlock(req.session, settings.getSetting),
  });
});

// --- Biblioteca de cintas: videos ya subidos en public/uploads ---

// --- Cloudflare R2 — Fase 3: la biblioteca lista/borra del bucket cuando R2 está activo ---------
// Mismo shape de respuesta en los dos modos (filename, displayName, size, mtime) — ver el comentario
// de listObjects() en lib/r2.js — por eso no hace falta tocar nada de public/library.html: para el
// cliente es indistinguible si el `filename` que recibe es un nombre de archivo en disco o una key
// de R2, lo trata como un identificador opaco que después reenvía tal cual a las otras rutas.
const isVideoFilename = (filename) => VIDEO_EXTENSIONS.includes(path.extname(filename).toLowerCase());

async function listUploadedVideos(source) {
  let files;
  if (source === 'r2') {
    files = (await r2.listObjects()).filter(({ filename }) => isVideoFilename(filename));
  } else {
    const entries = await fs.promises.readdir(UPLOAD_DIR, { withFileTypes: true });
    files = await Promise.all(entries.filter((entry) => entry.isFile() && isVideoFilename(entry.name)).map(async ({ name }) => {
      const stat = await fs.promises.stat(path.join(UPLOAD_DIR, name)).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
      });
      return stat && { filename: name, size: stat.size, mtime: stat.mtimeMs };
    }));
  }
  return files.filter(Boolean).map(({ filename, size, mtime }) => ({ filename, displayName: displayNameFor(filename), size, mtime }))
    .sort((a, b) => b.mtime - a.mtime);
}

app.get('/api/uploads', requireLibraryAuth, async (req, res) => {
  try {
    res.json(await listUploadedVideos(defaultVideoSource));
  } catch (err) {
    logger.error({ err }, 'Error listando la biblioteca');
    reportHttpError(err, req, '/api/uploads');
    if (defaultVideoSource === 'local') return res.status(500).json({ error: 'No se pudo leer la carpeta de uploads' });
    res.status(502).json({ error: 'No se pudo listar la biblioteca de Cloudflare R2 (revisa credenciales/conexión).' });
  }
});

app.get('/api/library', requireLibraryAuth, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const uploadCatalog = async (source) => {
    const items = (await listUploadedVideos(source)).map((item) => ({ ...item, source, availability: 'available' }));
    return { items, status: defaultVideoSource === source || items.length ? 'available' : 'disabled' };
  };
  const sources = { local: () => uploadCatalog('local'), r2: () => r2.isR2Enabled() ? uploadCatalog('r2') : null,
    drive: () => drive?.catalog(req.session?.userId) };
  const providers = {};
  const items = [];
  let driveAccount;
  await Promise.all(Object.entries(sources).map(async ([source, load]) => {
    try {
      const result = await load();
      providers[source] = result?.status || 'disabled';
      if (source === 'drive') driveAccount = result?.account;
      if (result) items.push(...result.items);
    } catch {
      providers[source] = 'error';
    }
  }));
  res.json({ items: items.sort((a, b) => new Date(b.mtime) - new Date(a.mtime)), providers, driveAccount });
});

app.delete('/api/uploads/:filename', requireSameOrigin, requireLibraryAuth, async (req, res) => {
  const { filename } = req.params;
  const source = req.query.source ?? defaultVideoSource;
  try {
    if (!(await isValidUploadReference(filename, source))) return res.status(400).json({ error: 'Ese archivo no existe' });
    await deleteExistingVideo(filename, source);
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, filename }, 'Error borrando cinta');
    reportHttpError(err, req, '/api/uploads/:filename');
    res.status(source === 'r2' ? 502 : 500).json({ error: 'No se pudo borrar el archivo.' });
  }
});

// --- Cloudflare R2 — Fase 2: errores de subida como JSON, no como página HTML de Express --------
// Sin esto, un archivo que supera el límite de Multer, o un fallo de R2 a mitad de subida (credenciales
// mal puestas, bucket inexistente, conexión caída), tira un error sin manejar que Express devuelve
// como su página de error HTML por defecto — rompe el `xhr.onload`/`JSON.parse` del cliente (ver
// index.html/library.html), que espera siempre JSON de estas rutas. Tiene que ir después de todas las
// rutas que usan `upload.single('video')` para poder atrapar sus errores (así funciona Express).
app.use((err, req, res, next) => {
  if (!err) return next();
  if (req.aborted || res.destroyed) return;
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      const limit = err.field === 'subtitle' ? '5 MB' : '8GB';
      return res.status(400).json({ error: 'El archivo supera el límite permitido (' + limit + ').' });
    }
    const message = err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Unexpected field' : err.message;
    return res.status(400).json({ error: message });
  }
  // Fase 2.5 del plan de producción: un archivo que no pasó la validación por magic bytes durante el
  // streaming a R2 (ver r2VideoStorage._handleFile) llega acá como cualquier otro error de subida —
  // sin este chequeo, se reportaba como si fuera un fallo de R2/infraestructura (502), en vez de "el
  // archivo que mandaste no es un video válido" (400, el mismo código que ya usan las otras dos rutas
  // de esta fase, rejectIfInvalidVideo y rejectIfInvalidExistingVideo).
  if (err.isVideoValidationError) {
    return res.status(400).json({ error: err.message });
  }
  logger.error({ err }, 'Error subiendo video');
  reportHttpError(err, req, 'upload middleware');
  const msg = r2.isR2Enabled()
    ? 'No se pudo subir el video a Cloudflare R2 (revisa credenciales/conexión en el .env).'
    : 'No se pudo guardar el video.';
  res.status(502).json({ error: msg });
});

// Avatar de la persona de este socket, para join-room. Sale de `socket.request.session` (compartida con
// Socket.io, ver io.engine.use(sessionMiddleware)): el handshake de un socket NUEVO carga la sesión
// desde Redis, así que un cambio hecho por PUT /auth/avatar llega a todo socket que se conecte después.
// (Un socket que ya estaba conectado conserva la copia que cargó al conectarse: el avatar nuevo se ve la
// próxima vez que se conecta.) Una sesión anterior a los avatares no tiene `avatarId`: se lee de la base
// SIN escribir la sesión desde acá (la guardan /auth/me y /auth/avatar). Nunca viene del cliente. Si el
// id ya no está en el manifiesto, queda null.
async function getSocketAvatarId(socket) {
  const sess = socket.request.session;
  if (!sess || !sess.userId) return null;
  let avatarId = sess.avatarId;
  if (avatarId === undefined) {
    try {
      avatarId = db.isEnabled() ? await db.getUserAvatarId(sess.userId) : null;
    } catch (err) {
      logger.error({ err }, 'No se pudo leer el avatar al entrar a una sala');
      avatarId = null;
    }
  }
  return avatars.resolveAvatar(avatarId) ? avatarId : null;
}

function broadcastViewerList(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  const sockets = io.sockets.adapter.rooms.get(roomId);
  if (!sockets) return;
  const list = [...sockets].map(id => {
    const s = io.sockets.sockets.get(id);
    return {
      id,
      username: room.userNames.get(id) || 'Anónimo',
      isHost: !!s.isHost,
      muted: room.mutedUserIds.has(s.userId),
      buffering: room.bufferingSockets.has(id),
      // id del avatar de la cuenta (lib/avatars.js), puesto por el SERVIDOR en join-room; null para
      // quien no tiene cuenta o no eligió. Es el id, no la URL: los clientes lo resuelven con GET /api/avatars.
      avatarId: s.avatarId || null
    };
  });
  io.to(roomId).emit('viewer-list', list);
}

// --- "Migración del rol de host" (Fase 2bis del plan de producción) ------------------------------
// Punto único que decide "¿esta persona puede probar que es la dueña de esta sala?", usado tanto
// desde rutas HTTP (change-video, upload-subtitle, etc.) como desde 'join-room' (Socket.io) — antes
// cada lugar comparaba `hostToken` directo contra `room.hostToken` por su cuenta.
//   - Sala con dueño (`room.ownerUserId` seteado, porque se creó con una sesión iniciada): el ÚNICO
//     criterio válido es que la sesión actual tenga ese mismo `userId` — un `hostToken` de
//     `localStorage`, aunque coincida, ya NO alcanza. Esto es justo lo que cierra el riesgo anotado en
//     docs/MEMORIA.md ("`hostToken` sin expiración, viaja en texto plano"): la sesión vive en una
//     cookie `httpOnly` (no accesible desde JS/XSS) y es revocable al toque (`POST /auth/logout`),
//     algo que un `hostToken` en `localStorage` nunca ofreció.
//   - Sala sin dueño (`room.ownerUserId` es `null` — sigue siendo el caso normal hoy, no hay UI de
//     login todavía): se mantiene el esquema de siempre, `hostToken` contra `room.hostToken`, sin
//     ningún cambio de comportamiento para quien no usa cuentas.
// Nunca se combinan los dos criterios para una misma sala: si tiene dueño, un `hostToken` que hubiera
// quedado dando vueltas (ej. compartido sin querer) no sirve para nada.
// isRoomOwner()/setHost() viven en lib/hostAuth.js desde la Fase 5 (tests), para poder testear el
// sistema de roles aislado de Socket.io (con un `io` de mentira). Comportamiento sin cambios — acá se
// deja `setHost` con la misma firma de siempre (sin el parámetro `io`) para no tocar los call sites,
// pasándole el `io` real de este módulo por clausura.
const { isRoomOwner, setHost: setHostWithIo, assignHostOnJoin } = require('./lib/hostAuth');
function setHost(room, roomId, socket) {
  return setHostWithIo(io, room, roomId, socket);
}

const RECONNECT_GRACE_MS = 15000;

function roomHasConnectedUser(roomId, userId) {
  const members = io.sockets.adapter.rooms.get(roomId);
  if (!members) return false;
  for (const id of members) {
    const member = io.sockets.sockets.get(id);
    if (member && !member.disconnected && member.userId === userId) return true;
  }
  return false;
}

// Envuelve un handler de evento de socket en try/catch (Fase 1.2 del plan de producción). Antes de
// esto, un error dentro de cualquier handler (ej. un mensaje malformado que rompe alguna asunción del
// código) se propagaba como excepción no capturada y tiraba abajo el proceso entero — con él, TODAS
// las salas activas, no solo la conexión que disparó el error. Con el wrapper, el error queda
// contenido a esa única invocación: se loguea (con el nombre del evento y el roomId, para poder
// rastrearlo) y el resto del servidor sigue funcionando con normalidad.
function safeSocketHandler(eventName, handler) {
  return function (...args) {
    const logError = (err) => {
      // `this` es el socket que disparó el evento (así es como Socket.io invoca los listeners) —
      // socket.id siempre está disponible; username puede no estarlo todavía si el error pasa antes
      // del join-room exitoso.
      logger.error({ err, event: eventName, socketId: this.id, username: this.username || null }, 'Error en handler de socket');
      sentry.captureException(err, { tags: { source: 'socket', event: eventName } });
    };
    try {
      // Fase 2.1 del plan de producción: 'join-room' ahora verifica la contraseña con bcrypt
      // (async), así que el handler puede devolver una Promise — si esa Promise rechaza (ej. un
      // error de bcrypt), sin este .catch se perdía como una unhandledRejection silenciosa en vez
      // de loguearse con el mismo detalle (eventName, socket.id) que un error síncrono.
      const result = handler.apply(this, args);
      if (result && typeof result.catch === 'function') result.catch(logError);
    } catch (err) {
      logError(err);
    }
  };
}

io.on('connection', (socket) => {
  let currentRoom = null;

  socket.on('join-room', safeSocketHandler('join-room', async ({ roomId, username, hostToken, userId, password }) => {
    const room = rooms[roomId];
    if (!room) { socket.emit('room-error', 'La sala no existe.'); return; }

    // Interruptor REQUIRE_ACCOUNT_TO_JOIN (docs/PLAN-INTERRUPTORES.md, fase 5). Va ANTES de la contraseña
    // de sala y de cualquier cambio de estado: no gasta intentos del limitador, no cuenta un viewer, no
    // anuncia nada en el chat ni asigna host. El `code` (2.º argumento) es lo que lee room.js para mandar
    // a iniciar sesión; el texto no puede contener «Contraseña» (ver joinBlock en lib/accessPolicy.js).
    const accountBlock = accessPolicy.joinBlock(socket.request.session, settings.getSetting);
    if (accountBlock) { socket.emit('room-error', accountBlock.error, { code: accountBlock.code }); return; }

    // Rate limiting de intentos de contraseña (Fase 2.2 del plan de producción) — antes 'join-room'
    // no tenía ningún límite, a diferencia de requireUploadAuth (V19). Clave = ip + roomId (no solo
    // ip, como en requireUploadAuth): ahí tiene sentido una sola clave global porque hay una única
    // LIBRARY_PASSWORD para todo el server, pero acá cada sala tiene su propia contraseña — bloquear
    // por ip sola dejaría que errar la contraseña de UNA sala te saque también de intentar entrar a
    // CUALQUIER otra sala con esa misma IP (ej. varios amigos en la misma red/NAT).
    const attemptKey = `${rateLimitKeyFromIp(socketClientIp(socket))}:${roomId}`;
    if (room.passwordHash) {
      const lockedMinutes = roomJoinAuthLimiter.lockedMinutes(attemptKey);
      if (lockedMinutes !== null) {
        socket.emit('room-error', `Demasiados intentos fallidos. Esperá ${lockedMinutes} min y volvé a intentar.`, {
          code: 'ROOM_PASSWORD_LOCKED', attemptsLeft: 0, lockedMinutes,
        });
        return;
      }

      // verifyPassword (Fase 2.1) reconoce tanto hashes nuevos (bcrypt) como viejos (sha256, de
      // salas creadas antes de esta migración) — needsRehash indica que matcheó con el esquema
      // viejo, así que se re-hashea con bcrypt y se persiste, sin que quien se conecta note nada.
      const { valid, needsRehash } = await verifyPassword(password || '', room.passwordHash);
      if (!valid) {
        // Igual que en biblioteca: omitir la contraseña no adivina nada. Se rechaza sin gastar ni
        // reiniciar intentos y sin loguearlo como fallo; el bloqueo vigente se comprueba antes.
        if (!accessPolicy.isPasswordAttempt(password)) {
          const attemptsLeft = roomJoinAuthLimiter.attemptsLeft(attemptKey);
          socket.emit('room-error', `Contraseña de sala requerida. Te quedan ${attemptsLeft} intento(s).`, {
            code: 'ROOM_PASSWORD_REQUIRED', attemptsLeft,
          });
          return;
        }
        logger.warn({ ip: socketClientIp(socket) }, 'Intento fallido de contraseña de sala');
        const { locked, attemptsLeft } = roomJoinAuthLimiter.recordFailure(attemptKey);
        const waitMinutes = locked ? roomJoinAuthLimiter.lockedMinutes(attemptKey) : null;
        socket.emit('room-error', locked
          ? `Contraseña incorrecta. Se bloquearon los intentos por ${waitMinutes} minutos.`
          : `Contraseña incorrecta. Te quedan ${attemptsLeft} intento(s).`, {
          code: locked ? 'ROOM_PASSWORD_LOCKED' : 'ROOM_PASSWORD_INCORRECT', attemptsLeft,
          ...(locked ? { lockedMinutes: waitMinutes } : {}),
        });
        return;
      }
      roomJoinAuthLimiter.recordSuccess(attemptKey);
      if (needsRehash) {
        room.passwordHash = await hashPassword(password || '');
        roomStore.saveRoom(roomId, room); // fire-and-forget, igual que el resto de los saves de esta sala
      }
    }

    // Avatar de la cuenta (null si no hay sesión o no eligió). Se lee ANTES de tocar el estado de la sala
    // para que el resto de este handler siga siendo síncrono, como siempre.
    const avatarId = await getSocketAvatarId(socket);

    // Contraseña/avatar pueden esperar: el socket o la sala pueden haber desaparecido entretanto.
    // Desde acá hasta terminar la admisión no hay awaits, así que dos entradas concurrentes no
    // pueden registrar dos veces el mismo socket ni dejarlo asociado a dos salas.
    if (socket.disconnected) return;
    if (rooms[roomId] !== room) { socket.emit('room-error', 'La sala no existe.'); return; }
    if (currentRoom !== null) {
      if (currentRoom !== roomId) {
        socket.emit('room-error', 'Salí de la sala actual antes de entrar en otra.');
      } else {
        emitRoomData(socket, roomId, room);
      }
      return;
    }
    const joiningUserId = userId || socket.id;
    const alreadyPresent = roomHasConnectedUser(roomId, joiningUserId);
    currentRoom = roomId;
    socket.username = (username || 'Anónimo').slice(0, 40);
    socket.userId = joiningUserId;
    socket.avatarId = avatarId;
    socket.join(roomId);

    room.userNames.set(socket.id, socket.username);
    room.viewers = room.userNames.size;
    // Deja de estar "vacía" en cuanto se une el primer viewer (paso 7 del panel de administración,
    // ver el comentario en makeRoom() sobre emptySince) — a partir de acá room.viewers pasa a ser >0.
    if (room.viewers === 1) room.emptySince = null;

    const wasMuted = room.mutedUserIds.has(socket.userId);

    // Le manda el historial de chat guardado hasta ahora (antes de agregarle los mensajes propios de
    // este join, que van a llegarle en vivo más abajo igual que a todos, ya que recién se unió a la
    // sala vía socket.join). Así el chat sobrevive a recargas de página (ej. el host al volver de
    // "cambiar cinta", que navega a library.html y de vuelta — antes se le vaciaba el chat entero).
    socket.emit('chat-history', room.chatHistory);

    // Anuncia la cinta con la que se creó la sala, una sola vez (al primer join, normalmente el host
    // recién llegado de crear la sala). Los cambios posteriores de cinta ya avisan por su cuenta desde
    // change-video/change-video-from-upload.
    if (!room.initialVideoAnnounced) {
      room.initialVideoAnnounced = true;
      const loadedMsg = { system: true, avatarId: null, text: `🎬 Cinta cargada: ${roomVideoTitle(room)}` };
      pushChatHistory(room, loadedMsg);
      io.to(roomId).emit('chat-message', loadedMsg);
      roomStore.saveRoom(roomId, room); // fire-and-forget: no vale la pena bloquear el join por esto
    }

    // Reconexión rápida (ej. wifi que se cae un segundo): no repetir "se unió a la sala"
    const recent = room.recentDisconnects.get(socket.userId);
    if (recent) {
      clearTimeout(recent.timer);
      room.recentDisconnects.delete(socket.userId);
    }
    if (!recent && !alreadyPresent) {
      const joinedMsg = { system: true, avatarId: null, text: `${socket.username} se unió a la sala 🎬` };
      pushChatHistory(room, joinedMsg);
      socket.to(roomId).emit('chat-message', joinedMsg);
    }

    // Fase 2bis, "migración del rol de host": `socket.request.session` viene del middleware de
    // express-session compartido con Socket.io más arriba (`io.engine.use(sessionMiddleware)`) — si
    // la sala tiene dueño, esto reemplaza al hostToken como forma de probar "soy el host" (ver
    // isRoomOwner()); si no tiene dueño, el comportamiento es exactamente el de siempre.
    const sessionUserId = socket.request.session && socket.request.session.userId;
    // Fase 3 de los interruptores (docs/PLAN-INTERRUPTORES.md, 3.2): dueño → control temporal (sala sin
    // host: la dejó el dueño siendo el último, o volvió de un reinicio, que no guarda hostSocketId) →
    // invitado. Emite el 'host-status' que corresponda; ver assignHostOnJoin() en lib/hostAuth.js.
    assignHostOnJoin(io, room, roomId, socket, {
      hostToken,
      sessionUserId,
      autoTransfer: settings.getSetting('HOST_AUTO_TRANSFER'),
      allowAnonymous: settings.getSetting('ALLOW_ANONYMOUS_ROOMS'),
    });
    emitRoomData(socket, roomId, room);
    if (wasMuted) socket.emit('mute-status', { muted: true });

    io.to(roomId).emit('viewer-count', room.viewers);
    broadcastViewerList(roomId);
  }));

  // Solo el host puede mover el video
  socket.on('sync', safeSocketHandler('sync', (data) => {
    if (!socket.isHost || !currentRoom) return;
    const room = rooms[currentRoom];
    if (!room || (room.driveVideo && data?.videoVersion !== room.videoVersion)
      || (data?.videoVersion !== undefined && data.videoVersion !== room.videoVersion)) return;
    // Guarda la última posición conocida (V18) para poder mandársela a quien se conecte después —
    // ver nota en makeRoom(). 'seek' no toca `paused` (solo cambia el minuto); 'play'/'pause' sí;
    // 'heartbeat' manda ambos datos juntos cada 4s como respaldo por si se perdió algún evento.
    if (room && typeof data.time === 'number') {
      room.videoPosition.time = data.time;
      if (data.type === 'play') room.videoPosition.paused = false;
      else if (data.type === 'pause') room.videoPosition.paused = true;
      else if (data.type === 'heartbeat' && typeof data.paused === 'boolean') room.videoPosition.paused = data.paused;
      // Throttle de escritura a Redis: 'heartbeat' llega cada 4s por sala mientras dura la sala
      // entera (ver comentario de room.html), escribir la posición en cada uno sería un round-trip
      // a Redis constante sin necesidad real — un reinicio del proceso que pierda unos pocos segundos
      // de posición exacta no es un problema práctico. 'play'/'pause'/'seek' sí son cambios de estado
      // puntuales (no se repiten solos) y se persisten al toque. `_lastPositionSaveAt` es un campo
      // fuera del shape que persiste roomStore.serializeRoom (solo lee los campos que le interesan),
      // así que agregarlo directo sobre el objeto `room` en memoria no ensucia lo que se guarda.
      const now = Date.now();
      const isHeartbeat = data.type === 'heartbeat';
      if (!isHeartbeat || !room._lastPositionSaveAt || now - room._lastPositionSaveAt > 5000) {
        room._lastPositionSaveAt = now;
        roomStore.saveRoom(currentRoom, room); // fire-and-forget
      }
    }
    socket.to(currentRoom).emit('sync', { ...data, videoVersion: room.videoVersion });
  }));

  socket.on('drive-playback-retry', () => {
    const room = rooms[currentRoom];
    if (room?.driveVideo) drivePlayback.offer(socket, currentRoom, room);
  });

  socket.on('chat-message', safeSocketHandler('chat-message', (payload) => {
    const room = rooms[currentRoom];
    if (!room) return;
    if (room.mutedUserIds.has(socket.userId)) { socket.emit('mute-status', { muted: true }); return; }
    // Rate limiting de flood en el chat (Fase 2.2 del plan de producción) — antes no había ningún
    // límite: un cliente (o un script apuntando directo al socket, sin pasar por room.html) podía
    // mandar mensajes sin parar, y cada uno se persiste en Redis (roomStore.saveRoom) y se retransmite
    // a toda la sala. Se avisa solo a quien está mandando de más (no se ve en el chat de los demás,
    // ni se guarda en el historial) — no es un error de protocolo, así que no corta la conexión.
    if (isChatRateLimited(socket)) {
      socket.emit('chat-rate-limited', { message: 'Estás mandando mensajes muy rápido, esperá un toque.' });
      return;
    }
    // El cliente manda { text, replyTo } desde V14; se acepta también un string plano por si
    // queda algún cliente viejo en caché sin recargar (o algún otro cliente que hable el protocolo
    // anterior).
    const text = payload && typeof payload === 'object' ? payload.text : payload;
    if (typeof text !== 'string' || !text.trim()) return;
    let replyTo = null;
    const rawReply = payload && typeof payload === 'object' ? payload.replyTo : null;
    if (rawReply && typeof rawReply === 'object' && typeof rawReply.user === 'string' && typeof rawReply.text === 'string' && rawReply.user.trim() && rawReply.text.trim()) {
      // isHost viaja también en la cita (no solo en el mensaje raíz) para que el nombre citado se
      // pinte del color correcto del lado del cliente — ver nota en room.html sobre por qué esto
      // se guarda "congelado" en el momento de responder y no se recalcula contra el host actual.
      replyTo = { user: rawReply.user.slice(0, 40), text: rawReply.text.slice(0, 200), isHost: !!rawReply.isHost };
    }
    // isHost va pegado al mensaje (no solo al socket) para que el color del nombre en el chat (V15,
    // ver room.html) refleje si esa persona ERA el host en el momento de escribirlo — el control
    // remoto puede pasar de mano en mano durante la sala, y un mensaje viejo no debería cambiar de
    // color retroactivamente solo porque el host actual es otro ahora.
    // userId (no solo el nombre) viaja en el mensaje para que cada cliente pueda distinguir "mis
    // mensajes" de los de otros sin ambigüedad — dos personas pueden elegir el mismo nombre al unirse
    // (no hay validación de unicidad), así que comparar por `user` en el cliente daría falsos
    // positivos. userId sí es estable por navegador (ver getPersistentUserId() en room.html).
    // avatarId: igual que en viewer-list, lo pone el servidor (socket.avatarId, fijado en join-room) y nunca
    // se toma del payload del cliente. Queda guardado en chatHistory: un mensaje viejo conserva el avatar
    // que la persona tenía al escribirlo.
    const msg = { system: false, user: socket.username, text: text.slice(0, 500), replyTo, isHost: !!socket.isHost, userId: socket.userId, avatarId: socket.avatarId || null };
    pushChatHistory(room, msg);
    io.to(currentRoom).emit('chat-message', msg);
    roomStore.saveRoom(currentRoom, room); // fire-and-forget: guarda el chatHistory actualizado
  }));

  socket.on('typing', safeSocketHandler('typing', () => {
    if (currentRoom) socket.to(currentRoom).emit('typing', { username: socket.username });
  }));

  socket.on('reaction', safeSocketHandler('reaction', (emoji) => {
    if (currentRoom) io.to(currentRoom).emit('reaction', emoji);
  }));

  // Buffering compartido: se muestra un indicador junto al nombre de quien está cargando
  socket.on('buffering-status', safeSocketHandler('buffering-status', (isBuffering) => {
    const room = rooms[currentRoom];
    if (!room) return;
    if (isBuffering) room.bufferingSockets.add(socket.id);
    else room.bufferingSockets.delete(socket.id);
    broadcastViewerList(currentRoom);
  }));

  // --- Controles exclusivos del host ---
  socket.on('kick-user', safeSocketHandler('kick-user', (targetId) => {
    if (!socket.isHost || !currentRoom) return;
    const target = io.sockets.sockets.get(targetId);
    if (target) {
      target.emit('kicked');
      target.leave(currentRoom);
      target.disconnect(true);
    }
  }));

  socket.on('toggle-mute', safeSocketHandler('toggle-mute', (targetId) => {
    const room = rooms[currentRoom];
    if (!socket.isHost || !room) return;
    const target = io.sockets.sockets.get(targetId);
    if (!target) return;
    if (room.mutedUserIds.has(target.userId)) room.mutedUserIds.delete(target.userId);
    else room.mutedUserIds.add(target.userId);
    target.emit('mute-status', { muted: room.mutedUserIds.has(target.userId) });
    broadcastViewerList(currentRoom);
    roomStore.saveRoom(currentRoom, room); // fire-and-forget: persiste el nuevo mutedUserIds
  }));

  // Traspaso manual del control remoto a otro espectador
  socket.on('make-host', safeSocketHandler('make-host', (targetId) => {
    const room = rooms[currentRoom];
    if (!socket.isHost || !room) return;
    const target = io.sockets.sockets.get(targetId);
    if (!target || target.id === socket.id) return;
    const fromName = socket.username;
    const toName = target.username;
    setHost(room, currentRoom, target); // degrada a `socket` (host actual) y promueve a `target`
    const transferMsg = { system: true, avatarId: null, text: `🎛 ${fromName} le pasó el control remoto a ${toName}` };
    pushChatHistory(room, transferMsg);
    io.to(currentRoom).emit('chat-message', transferMsg);
    broadcastViewerList(currentRoom);
    roomStore.saveRoom(currentRoom, room); // fire-and-forget: guarda el mensaje del traspaso en el chatHistory
  }));

  socket.on('disconnect', safeSocketHandler('disconnect', () => {
    drivePlayback.revokeSocket(socket.id);
    const roomId = currentRoom;
    currentRoom = null;
    const room = rooms[roomId];
    if (!room || !room.userNames.has(socket.id)) return;

    room.userNames.delete(socket.id);
    room.viewers = room.userNames.size;
    // Estampa desde cuándo quedó vacía (paso 7 del panel de administración, ver makeRoom()) — el
    // guard `=== null` evita que un segundo 'disconnect' con la sala ya en 0 (no debería pasar en la
    // práctica, cada socket se desconecta una sola vez, pero por las dudas) le pise el timestamp real.
    if (room.viewers === 0 && room.emptySince === null) room.emptySince = Date.now();
    room.bufferingSockets.delete(socket.id);
    io.to(roomId).emit('viewer-count', room.viewers);
    broadcastViewerList(roomId);

    // Da un margen antes de anunciar la salida, para no floodear el chat con reconexiones cortas (wifi inestable)
    const userId = socket.userId;
    const username = socket.username || 'Alguien';
    const previous = room.recentDisconnects.get(userId);
    if (previous) clearTimeout(previous.timer);
    room.recentDisconnects.delete(userId);
    // Varias pestañas/reconexiones pueden compartir userId: salir de una no significa irse de la sala.
    if (!roomHasConnectedUser(roomId, userId)) {
      const pending = { timer: null, username };
      pending.timer = setTimeout(() => {
        // Corre fuera de safeSocketHandler: su propio try/catch contiene errores del callback.
        try {
          if (rooms[roomId] !== room || room.recentDisconnects.get(userId) !== pending) return;
          room.recentDisconnects.delete(userId);
          if (roomHasConnectedUser(roomId, userId)) return;
          room.mutedUserIds.delete(userId); // ya pasó el margen de gracia, se limpia el estado de silencio
          const leftMsg = { system: true, avatarId: null, text: `${username} salió de la sala` };
          pushChatHistory(room, leftMsg);
          io.to(roomId).emit('chat-message', leftMsg);
          roomStore.saveRoom(roomId, room); // fire-and-forget: refleja el mutedUserIds actualizado
        } catch (err) {
          logger.error({ err, roomId }, 'Error en el timer de "salió de la sala"');
        }
      }, RECONNECT_GRACE_MS);
      room.recentDisconnects.set(userId, pending);
    }

    // Traspaso automático: si el que se fue era el host actual de la sala (por hostSocketId, no por
    // su flag isHost local — que puede haber quedado desactualizado), el siguiente en la sala toma el control
    // Interruptor HOST_AUTO_TRANSFER (docs/PLAN-INTERRUPTORES.md, 3.1): apagado, el control NO pasa solo —
    // hostSocketId queda en null y la sala queda sin control remoto hasta que vuelva el host. El traspaso
    // manual (make-host) no depende de este interruptor.
    if (room.hostSocketId === socket.id) {
      room.hostSocketId = null;
      const stillConnected = io.sockets.adapter.rooms.get(roomId);
      if (!settings.getSetting('HOST_AUTO_TRANSFER')) {
        if (stillConnected && stillConnected.size > 0) {
          const noTransferMsg = { system: true, avatarId: null, text: `🎛 ${username} se desconectó: la sala queda sin control remoto hasta que vuelva el host` };
          pushChatHistory(room, noTransferMsg);
          io.to(roomId).emit('chat-message', noTransferMsg);
          roomStore.saveRoom(roomId, room); // fire-and-forget: guarda el aviso en el chatHistory
        }
      } else if (stillConnected && stillConnected.size > 0) {
        const next = io.sockets.sockets.get([...stillConnected][0]);
        if (next) {
          setHost(room, roomId, next);
          const autoTransferMsg = { system: true, avatarId: null, text: `🎛 ${next.username || 'Alguien'} ahora tiene el control remoto (el host anterior se desconectó)` };
          pushChatHistory(room, autoTransferMsg);
          io.to(roomId).emit('chat-message', autoTransferMsg);
          broadcastViewerList(roomId);
          roomStore.saveRoom(roomId, room); // fire-and-forget: guarda el mensaje del traspaso automático
        }
      }
    }
  }));
});

const PORT = process.env.PORT || 3000;

// --- Expiración de salas por inactividad (Fase 2.6 del plan de producción) -----------------------
// El TTL nativo de Redis (ver lib/roomStore.js, ROOM_TTL_SECONDS) resuelve la mitad del problema: si
// el proceso está caído, la key igual desaparece sola. Pero mientras el proceso SÍ está corriendo,
// `rooms` en memoria (la fuente de verdad para lecturas, ver la nota grande más arriba) no se entera
// solo de que una key de Redis expiró — necesita este barrido activo para: (1) avisarle a cualquiera
// que siguiera conectado en una sala tan vieja (caso raro, pero posible: alguien dejó una pestaña
// abierta sin actividad real durante 24hs+), (2) sacarla de `rooms`, y (3) borrarla de Redis (más por
// prolijidad del índice `movienight:rooms` que por necesidad — la key en sí ya iba a expirar sola).
// No borra el video asociado (R2/disco) — decisión de producto de esta fase, ver docs/PLAN-PRODUCCION.md:
// el video queda en la biblioteca compartida para reutilizarse en otra sala.
const ROOM_SWEEP_INTERVAL_MS = parseInt(process.env.ROOM_SWEEP_INTERVAL_MS, 10) || 30 * 60 * 1000; // cada 30 min

// Devuelve { closedCount, roomIds } (antes no devolvía nada, era fire-and-forget desde el interval) —
// paso 7 del panel de administración: el botón "Limpiar salas" (POST /admin/rooms/sweep-now) dispara
// esto mismo a demanda y necesita poder informar cuántas/cuáles salas cerró, para la respuesta HTTP y
// la fila de auditoría. Sin cambio de comportamiento para los dos call sites que ya existían (el
// barrido inicial y el periódico, más abajo) — simplemente ahora también usan el valor devuelto en el
// log, en vez de recalcular `expiredIds.length` aparte.
async function sweepExpiredRooms() {
  const ttlSeconds = roomStore.getRoomTtlSeconds();
  if (ttlSeconds === null) return { closedCount: 0, roomIds: [] }; // "nunca expira": no hay nada que barrer
  const ttlMs = ttlSeconds * 1000;
  const now = Date.now();
  const expiredIds = Object.keys(rooms).filter((id) => now - (rooms[id].lastActivity || 0) > ttlMs);
  if (expiredIds.length === 0) return { closedCount: 0, roomIds: [] };

  const closedIds = [];
  for (const roomId of expiredIds) {
    try {
      // Avisa y desconecta a quien siga adentro (raro tras 24hs+ sin actividad, pero por las dudas —
      // no tendría sentido dejar a alguien "viendo" una sala que ya se borró de `rooms`).
      await closeRoom(io, rooms, roomStore, roomId, `Esta sala expiró por inactividad (sin uso durante ${ttlSeconds / 3600}hs) y se cerró.`);
      closedIds.push(roomId);
    } catch (err) {
      logger.error({ err, roomId }, 'Error expirando sala (Fase 2.6)');
    }
  }
  logger.info({ count: closedIds.length, roomIds: closedIds }, 'Barrido de salas inactivas (Fase 2.6): cerradas por 24hs+ sin actividad. El video de cada una sigue disponible en la biblioteca.');
  return { closedCount: closedIds.length, roomIds: closedIds };
}

// --- Limpieza automática de subidas multipart abandonadas en R2 (Fase 2.6 del plan de producción) -
// `scripts/r2-cleanup-multipart.js` ya hacía esto mismo, pero a mano (`npm run r2:cleanup -- --abort`).
// Esto lo automatiza: corre solo, periódicamente, mientras el server esté levantado. Más agresivo que
// la regla de lifecycle por default de R2 (aborta a los 7 días) a propósito — configurable con
// MULTIPART_ABANDON_DAYS por si 2 días resulta muy agresivo para conexiones de subida muy lentas.
const MULTIPART_SWEEP_INTERVAL_MS = parseInt(process.env.MULTIPART_SWEEP_INTERVAL_MS, 10) || 24 * 60 * 60 * 1000; // cada 24hs
// Antigüedad configurable vía lib/settings.js (default 2 días, ver el catálogo) — leída en cada
// corrida de sweepAbandonedMultipartUploads(), no una sola vez al arrancar (paso 4 del plan de panel
// de administración), para que cambiarla desde el panel aplique sin reiniciar el proceso.

async function sweepAbandonedMultipartUploads() {
  if (!r2.isR2Enabled()) return;
  try {
    const uploads = await r2.listMultipartUploads();
    const abandonDays = settings.getSetting('MULTIPART_ABANDON_DAYS');
    const cutoff = Date.now() - abandonDays * 24 * 60 * 60 * 1000;
    const stale = uploads.filter((u) => u.initiated < cutoff);
    for (const u of stale) {
      try {
        await r2.abortMultipartUpload(u.key, u.uploadId);
        logger.info({ key: u.key }, 'Subida multipart abandonada cancelada en R2 (Fase 2.6)');
      } catch (err) {
        logger.error({ err, key: u.key }, 'No se pudo cancelar la subida multipart abandonada');
      }
    }
  } catch (err) {
    logger.error({ err }, 'Error revisando subidas multipart abandonadas en R2 (Fase 2.6)');
  }
}

let roomSweepIntervalHandle = null;
let multipartSweepIntervalHandle = null;
let alertCheckIntervalHandle = null;

// --- Alertas mínimas (Fase 4 del plan de producción, último punto pendiente de la fase) -----------
// Corre `computeHealthStatus()` (la misma función que usa /health) y revisa `metrics.snapshot()`
// cada ALERT_CHECK_INTERVAL_MS, delegando la decisión de "¿esto amerita un email?" a lib/alerts.js
// (umbral de fallas seguidas + cooldown, ver ese archivo para el detalle). Si `ALERT_EMAIL_TO` no
// está configurada, ni siquiera arranca el intervalo — no tiene sentido correr chequeos extra cada
// un rato si no hay a quién avisarle (ver alerts.isEnabled()).
const ALERT_CHECK_INTERVAL_MS = parseInt(process.env.ALERT_CHECK_INTERVAL_MS, 10) || 60 * 1000; // cada 1 min

async function runAlertChecks() {
  try {
    const { healthy, checks } = await computeHealthStatus();
    await alerts.checkHealthAndAlert(healthy, checks);
  } catch (err) {
    logger.error({ err }, 'Error corriendo el chequeo de salud para alertas (Fase 4)');
  }

  try {
    const snapshot = metrics.snapshot();
    await alerts.checkR2ErrorsAndAlert({
      enabled: r2.isR2Enabled(),
      errorCount: snapshot.r2ErrorCount,
      lastError: snapshot.r2LastError
    });
  } catch (err) {
    logger.error({ err }, 'Error revisando errores de R2 para alertas (Fase 4)');
  }
}

// --- Arranque del server (Fase 1.1 del plan de producción) ---------------------------------------
// Se envuelve en una función async (en vez de llamar a server.listen directo) porque ahora hay un
// paso previo que sí puede fallar de verdad y debe frenar el arranque: la conexión a Redis. Mismo
// criterio que ya se aplicaba a R2 (ver más abajo), pero más estricto: R2 solo afecta subir/cambiar
// cintas si falla, así que el server igual arranca y avisa por consola. Redis en cambio es la fuente
// de verdad de que las salas sobrevivan a un reinicio — si está configurado y no responde, arrancar
// igual en modo "memoria nomás" sería exactamente el problema que esta fase busca resolver, sin que
// nadie se entere hasta el próximo crash. Por eso acá SÍ se corta el arranque con process.exit(1).
async function startServer() {
  // Fase 2.1 del plan de producción: se hashea acá (async, con bcrypt) y no en el momento de definir
  // la constante LIBRARY_PASSWORD más arriba, porque bcrypt.hash es async y esto tiene que terminar
  // ANTES de aceptar cualquier request — server.listen() todavía no se llamó a esta altura, así que
  // no hay forma de que una request llegue a requireLibraryAuth/requireUploadAuth mientras esto corre.
  libraryPasswordHash = await hashPassword(LIBRARY_PASSWORD);

  if (roomStore.isEnabled()) {
    try {
      await roomStore.testConnection();
      logger.info('Redis: conectado. El estado de las salas persiste entre reinicios.');
    } catch (err) {
      logger.fatal(
        { err },
        'No se pudo conectar a Redis — el server NO va a arrancar. Revisá REDIS_URL (o que haya un ' +
        'Redis corriendo en redis://127.0.0.1:6379, el valor por defecto si no se define REDIS_URL). ' +
        'Si es desarrollo local y no tenés Redis instalado, corré con DISABLE_REDIS=1 — pero OJO: en ' +
        'ese modo las salas vuelven a vivir solo en memoria, sin persistencia real, exactamente el ' +
        'problema que esta fase resuelve. No usar en producción.'
      );
      process.exit(1);
    }

    try {
      const recovered = await roomStore.loadAllRooms();
      Object.assign(rooms, recovered); // repuebla el objeto `rooms` ya declarado (const, no se reasigna)
      const count = Object.keys(recovered).length;
      if (count > 0) logger.info({ count }, 'Sala(s) recuperada(s) desde Redis (sobrevivieron al reinicio)');
    } catch (err) {
      // Redis respondió al ping (testConnection ya pasó) pero algo falló leyendo las salas — se
      // arranca igual (en 0 salas) en vez de bloquear el server entero por esto, pero bien visible.
      logger.error({ err }, 'Redis conectó pero no se pudieron recuperar las salas guardadas (se arranca sin ellas)');
    }

    // Fase 2.6: un barrido inicial (antes de aceptar tráfico), además del setInterval, por si el
    // proceso estuvo caído más de ROOM_SWEEP_INTERVAL_MS y se recuperaron desde Redis salas que en
    // realidad ya deberían haber expirado (su key en Redis podría no haber llegado a expirar sola si
    // el TTL se refrescó justo antes de la caída — este barrido las limpia igual, en memoria).
    //
    // Bug real (paso 6 del plan de panel de admin, 2026-09-08): esto vivía ACÁ hasta ahora, pero
    // sweepExpiredRooms() → roomStore.getRoomTtlSeconds() → settings.getSetting() (desde el refactor
    // "constante → función" del paso 4) — y settings.init() todavía no se había llamado en este punto
    // del arranque (corre más abajo, después de Postgres/migraciones). El resultado: cada arranque con
    // Redis real tiraba "lib/settings.js: init() no se llamó todavía" en el barrido inicial (atrapado
    // por el .catch() de abajo, así que no bajaba el server, pero tampoco corría el barrido). No se
    // detectó en el sandbox porque las pruebas ahí corren con DISABLE_REDIS=1 (este bloque entero no se
    // ejecuta en ese modo) — recién se vio con Docker Compose real (Redis + Postgres de verdad). El
    // llamado se movió más abajo, después de `await settings.init()` — ver esa sección.
  } else {
    logger.warn(
      'DISABLE_REDIS=1: las salas viven SOLO en memoria, sin persistencia entre reinicios. Pensado ' +
      'solo para desarrollo local sin Redis a mano — no usar en producción. Las sesiones de usuario ' +
      '(Fase 2bis) también corren en memoria en este modo: nadie queda logueado tras un reinicio, y ' +
      'no sirve con más de un proceso.'
    );
  }

  if (sessionSecretWasGenerated) {
    logger.warn(
      'SESSION_SECRET no está configurada — se generó una al azar para esta corrida. Esto NO rompe ' +
      'nada del servidor, pero SÍ desloguea a todo el mundo en cada reinicio del proceso (la cookie ' +
      'de sesión de nadie va a validar contra un secreto nuevo). Para que las sesiones sobrevivan a ' +
      'un reinicio, definí SESSION_SECRET en el .env (cualquier string largo y random sirve, ej. el ' +
      'que devuelve `openssl rand -hex 32`).'
    );
  }
  if (SESSION_COOKIE_INSECURE) {
    logger.warn(
      'SESSION_COOKIE_INSECURE=1: la cookie de sesión viaja sin el flag `secure`, o sea que el ' +
      'navegador la manda también por HTTP plano. Pensado solo para desarrollo local sin HTTPS ' +
      '(ej. http://localhost sin túnel) — nunca en producción.'
    );
  }

  // Postgres (cuentas de usuario, Fase 2bis) — a diferencia de Redis, no configurar DATABASE_URL es
  // un modo válido (el resto de la app sigue funcionando igual, solo /auth/* queda deshabilitado, ver
  // requireDbEnabled más arriba). Pero SI está configurada, aplica el mismo criterio de "fallar
  // rápido" que Redis: un login/registro roto en silencio es peor que frenar el arranque.
  if (db.isEnabled()) {
    try {
      await db.testConnection();
      await db.runMigrations();
      logger.info('Postgres: conectado y migraciones al día. Registro/login habilitados.');
    } catch (err) {
      logger.fatal(
        { err },
        'No se pudo conectar a Postgres (o correr las migraciones) — el server NO va a arrancar. ' +
        'Revisá DATABASE_URL, o quitala del .env si todavía no querés habilitar cuentas de usuario.'
      );
      process.exit(1);
    }
  } else {
    logger.info('DATABASE_URL no configurada — las cuentas de usuario (registro/login) están deshabilitadas. El resto de la app sigue funcionando igual (salas anónimas por hostToken, como hasta ahora).');
  }

  if (db.isEnabled()) {
    if (mailer.isEnabled() && passwordResetOrigin) {
      logger.info('Recuperación de contraseña habilitada con Resend.');
    } else {
      logger.info('Recuperación de contraseña deshabilitada — requiere RESEND_API_KEY y un origen HTTPS en APP_BASE_URL.');
    }
  }

  // lib/settings.js (docs/PLAN-PANEL-ADMIN.md): se inicializa siempre, haya o no Postgres configurado
  // — sin Postgres simplemente queda con la cache vacía y todo cae a env→default (comportamiento
  // idéntico al que tenía el server antes de este módulo). Tiene que llamarse ANTES de aceptar tráfico
  // (mismo criterio que runMigrations() arriba): cualquier getSetting() antes de este punto tiraría
  // "init() no se llamó todavía".
  await settings.init();

  // Plan de interruptores 3.4: un interruptor que exige cuenta no se puede cumplir sin Postgres, así
  // que el server no arranca (mismo criterio de "fallar rápido" que Redis/R2/Postgres). Va justo
  // después de settings.init() porque necesita el valor EFECTIVO (panel → .env → default); sin Postgres
  // la cache queda vacía, así que acá el choque solo puede venir de un valor fijado en el .env.
  const accessCheck = accessPolicy.validateAccessPolicy({ getSetting: settings.getSetting, dbEnabled: db.isEnabled() });
  if (!accessCheck.ok) {
    logger.fatal(
      { errors: accessCheck.errors },
      'Configuración de acceso imposible de cumplir — el server NO va a arrancar:\n   - ' + accessCheck.errors.join('\n   - ')
    );
    process.exit(1);
  }

  logger.info(db.isEnabled() ? 'Parámetros administrables: cargados desde Postgres (donde haya, si no, env/default).' : 'Parámetros administrables: sin Postgres, usando env/default como siempre.');

  // Fase 2.6, barrido de salas expiradas: se dispara ACÁ (no en el bloque de Redis de más arriba) a
  // propósito, recién después de settings.init() — sweepExpiredRooms() → roomStore.getRoomTtlSeconds()
  // → settings.getSetting() necesita que la cache de settings ya esté cargada (ver el bugfix
  // documentado en el bloque de Redis de más arriba). roomStore.isEnabled() es la misma condición que
  // ya decidía si este barrido corre o no antes del bugfix — sin cambio de comportamiento observable
  // más allá de arreglar el error espurio en el log.
  if (roomStore.isEnabled()) {
    sweepExpiredRooms().catch((err) => logger.error({ err }, 'Error en el barrido inicial de salas expiradas'));
    roomSweepIntervalHandle = setInterval(() => {
      sweepExpiredRooms().catch((err) => logger.error({ err }, 'Error en el barrido periódico de salas expiradas'));
    }, ROOM_SWEEP_INTERVAL_MS);
  }

  // Fase 2.6: independiente del bloque de Redis de arriba — corre siempre que R2 esté configurado
  // (la función misma no hace nada si no lo está). No hace falta un barrido inicial acá como el de
  // salas: el lifecycle por default de R2 (7 días) ya cubre el caso "el proceso estuvo caído mucho
  // tiempo", así que alcanza con que el intervalo arranque a contar desde este arranque.
  multipartSweepIntervalHandle = setInterval(() => {
    sweepAbandonedMultipartUploads();
  }, MULTIPART_SWEEP_INTERVAL_MS);

  // Fase 4 (alertas mínimas): feature opcional, igual criterio que Sentry/Resend — sin ALERT_EMAIL_TO
  // configurada, no arranca ningún intervalo nuevo ni corre chequeos de más.
  if (alerts.isEnabled()) {
    logger.info({ intervalMs: ALERT_CHECK_INTERVAL_MS }, 'Alertas mínimas habilitadas (ALERT_EMAIL_TO configurada) — chequeando salud/errores de R2 periódicamente.');
    alertCheckIntervalHandle = setInterval(() => {
      runAlertChecks();
    }, ALERT_CHECK_INTERVAL_MS);
  } else {
    logger.info('ALERT_EMAIL_TO no configurada — alertas mínimas deshabilitadas (el resto de la app sigue funcionando igual).');
  }

  server.listen(PORT, () => {
    logger.info({ port: PORT }, `MovieNight corriendo en http://localhost:${PORT}`);

    // Cloudflare R2 — Fase 2: si está configurado, se valida la conexión ACÁ (una sola vez, al
    // arrancar) en vez de dejar que el primer error confuso aparezca recién cuando alguien intente
    // crear una sala o cambiar de cinta. A propósito NO hay modo de emergencia a disco si esto falla:
    // mezclar "a veces disco, a veces R2" según si R2 respondió en ese momento sería más confuso que un
    // error claro al subir. Ver sección "Cloudflare R2 — Fase 2" en docs/historico/MEMORIA.md.
    if (r2.isR2Enabled()) {
      r2.testConnection()
        .then(() => {
          logger.info('Cloudflare R2: conectado. Las cintas nuevas se suben directo al bucket (no a disco local).');
        })
        .catch((err) => {
          logger.warn(
            { err },
            'No se pudo comprobar la conexión con Cloudflare R2 al arrancar. Consultá el evento ' +
            'r2_operation_failed para distinguir fallos de red, permisos o configuración.'
          );
        });
    } else {
      logger.info('Cloudflare R2 no está configurado — los videos se siguen guardando en disco local (public/uploads).');
    }

    if (libraryPasswordWasGenerated) {
      // La contraseña generada va directo en el mensaje (no como campo estructurado aparte, ej.
      // { password: ... }) a propósito: los campos llamados "password" se redactan automáticamente
      // (ver lib/logger.js, REDACT_PATHS) para que ningún error de por vida se filtre esa clave a los
      // logs — pero acá el propósito explícito de esta línea es justo mostrársela a quien opera el
      // server, así que redactarla sería contraproducente.
      logger.warn(
        `Contraseña de biblioteca (protege /library.html — listar y borrar cintas): ${LIBRARY_PASSWORD}. ` +
        'Se generó al azar porque no definiste LIBRARY_PASSWORD como variable de entorno. Compártela ' +
        'con tu grupo por otro canal (no por el link de la sala) y va a cambiar cada vez que reinicies ' +
        'el servidor. Para que sea fija, copiá ".env.example" a ".env" y completá LIBRARY_PASSWORD ahí ' +
        '(se carga solo, no hace falta escribirla cada vez).'
      );
    }
  });
}

startServer();

// --- Graceful shutdown (Fase 1.4 del plan de producción) -----------------------------------------
// Sin esto, un SIGTERM/SIGINT (ej. `pm2 stop`/`pm2 restart`, un deploy que mata el proceso, Ctrl+C
// en desarrollo) corta todas las conexiones de Socket.io de golpe — a quien esté viendo algo en ese
// momento el video se le traba sin ninguna explicación, y del lado del servidor no queda margen para
// que nada en vuelo (ej. un `chat-message` recién emitido) termine de salir.
//
// Con esto: (1) se avisa a todos los clientes conectados con un evento dedicado, para que la UI
// pueda mostrar algo mejor que un corte mudo; (2) se deja de aceptar conexiones HTTP nuevas de
// inmediato (no tiene sentido sumar gente a mitad de un shutdown); (3) recién después de un margen
// (`SHUTDOWN_GRACE_MS`, default 5s) se cierran los sockets de verdad y termina el proceso — tiempo
// de sobra para que el aviso llegue y para que Socket.io despache cualquier mensaje que ya estaba en
// camino.
const SHUTDOWN_GRACE_MS = parseInt(process.env.SHUTDOWN_GRACE_MS, 10) || 5000;
let shuttingDown = false; // evita que un segundo SIGTERM/SIGINT mientras ya estamos cerrando reinicie el timer o duplique el cierre

function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal, graceMs: SHUTDOWN_GRACE_MS }, `${signal} recibido — cerrando MovieNight (margen de ${SHUTDOWN_GRACE_MS / 1000}s para avisar a los clientes conectados)`);

  // Fase 2.6: no tiene efecto funcional dejarlos correr (el proceso está por terminar de todos
  // modos), pero cortarlos prolijamente evita que un barrido dispare a mitad del shutdown.
  if (roomSweepIntervalHandle) clearInterval(roomSweepIntervalHandle);
  if (multipartSweepIntervalHandle) clearInterval(multipartSweepIntervalHandle);
  if (alertCheckIntervalHandle) clearInterval(alertCheckIntervalHandle);

  // Evento dedicado (no reutilizamos 'room-error' ni similares: esto no es un error de la sala, es
  // el servidor entero bajando) — el cliente (room.html) lo escucha para mostrar un banner en vez de
  // dejar que el video se trabe sin explicación cuando el socket se corte en unos segundos.
  io.emit('server-restarting');

  // Deja de aceptar conexiones HTTP nuevas ya mismo. Esto NO corta las conexiones de Socket.io ya
  // abiertas (quedan vivas hasta el io.close() de abajo) — el callback recién dispara cuando ya no
  // quede ninguna conexión abierta, así que no bloquea el timeout de más abajo.
  server.close((err) => {
    if (err) logger.error({ err }, 'Error cerrando el servidor HTTP');
  });

  setTimeout(async () => {
    io.close(); // corta todas las conexiones de Socket.io activas
    await roomStore.closeConnection(); // cierra la conexión a Redis prolijamente (QUIT en vez de matar el socket)
    await db.closeConnection(); // cierra el pool de Postgres prolijamente (Fase 2bis)
    logger.info('MovieNight cerrado.');
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM')); // lo que manda `pm2 stop`/`pm2 restart`, y la mayoría de los hostings al redeployar
process.on('SIGINT', () => gracefulShutdown('SIGINT'));   // Ctrl+C en una terminal (desarrollo local)

// Windows no entrega señales POSIX reales: Node y PM2 documentan que ahí SIGTERM/SIGINT pueden
// terminar el proceso incondicionalmente en vez de disparar los handlers de arriba (PM2 termina
// forzando el cierre con `taskkill /T /F`) — confirmado en este proyecto: probando en Windows,
// `pm2 stop`/`pm2 restart` cortaban el proceso sin loguear nada del shutdown, mientras que un
// SIGTERM directo en Linux sí disparaba `gracefulShutdown` normalmente. La solución oficial de PM2
// para este caso es IPC en vez de señales: `shutdown_with_message: true` en ecosystem.config.js hace
// que, en vez de (o adicionalmente a) la señal, PM2 mande un mensaje de proceso con
// `{ data: {}, action: 'shutdown' }`, que si el proceso corre bajo PM2 (`process.send` existe) sí le
// llega de forma confiable en cualquier plataforma. Sin este listener, activar
// `shutdown_with_message` en la config no alcanza por sí solo (PM2 mandaría el mensaje al vacío).
process.on('message', (msg) => {
  if (msg === 'shutdown' || (msg && msg.action === 'shutdown')) gracefulShutdown('mensaje IPC de PM2 (shutdown_with_message)');
});
