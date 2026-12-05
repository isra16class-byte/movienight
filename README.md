# 🎬 MovieNight

Watch party privado para ver películas con amigos, sincronizado en tiempo real, con chat y reacciones. Uso personal — tú subes el video desde tu computadora y tus amigos se conectan con un link.

## ¿Qué hace?

- Subes un archivo de video desde tu compu y se crea una **sala** con un código único.
- Compartes el link de la sala y tus amigos entran desde su navegador (compu o celular), sin instalar nada.
- El video se reproduce **sincronizado** para todos: cuando el host le da play, pausa o adelanta, se refleja en la pantalla de todos.
- Chat de texto en vivo + reacciones flotantes con emojis (😂 🔥 😱 ❤️ 👏).
- Sistema de **host**: solo quien crea la sala controla el video. Los demás solo miran (con su propio volumen y pantalla completa locales).

## Roles

### 👑 Host
Es quien crea la sala (sube el video). Tiene:
- Control exclusivo de play / pausa / adelantar / atrasar.
- Botón para **cambiar la película** en cualquier momento sin cerrar la sala.
- Pestaña "Espectadores" con botones para:
  - **Silenciar**: bloquea el chat de esa persona (ella recibe un aviso, tú no).
  - **Expulsar**: la saca de la sala inmediatamente.

El navegador guarda el `hostToken` (una clave secreta) en `localStorage` al crear la sala — por eso el rol de host persiste si recargas la página, pero no si entras desde otro dispositivo o borras los datos del navegador.

### 👤 Invitado
Entra con el link, pone su nombre, y ve el video sincronizado. Puede:
- Chatear y mandar reacciones (a menos que el host lo silencie).
- Ajustar su propio volumen y poner pantalla completa (esto es local, no afecta a nadie más).
- No puede pausar, adelantar ni atrasar el video — cualquier intento se revierte automáticamente.

## Instalación

Requiere [Node.js](https://nodejs.org) (versión LTS) instalado.

```bash
npm install
npm start
```

El servidor queda escuchando en `http://localhost:3000`.

### Contraseña de la biblioteca

`/library.html` (donde se ven y se pueden borrar todos los videos ya subidos, de cualquier sala) pide
una contraseña propia, separada de la contraseña de cada sala — porque a diferencia de una sala, la
biblioteca es compartida por todo el servidor. Si no configurás nada, el servidor genera una al azar
en cada arranque y la imprime en la consola al iniciar.

Para que sea siempre la misma, la forma más simple es crear un archivo `.env` (se carga solo, no hace
falta repetir nada cada vez que arrancás el servidor):

```bash
cp .env.example .env
```

Y editá `.env` con la contraseña que quieras:

```
LIBRARY_PASSWORD=lo-que-quieras
```

`.env` nunca se sube a git (ya está en `.gitignore`) — es solo para tu compu. Compartí la contraseña
con tu grupo por otro canal (no por el mismo link de la sala).

Alternativa sin `.env`, pasando la variable directo al arrancar:

```bash
# Mac/Linux
LIBRARY_PASSWORD=lo-que-quieras npm start

# Windows (PowerShell)
$env:LIBRARY_PASSWORD="lo-que-quieras"; npm start
```

## Cómo usarla en la misma red (WiFi de casa)

1. Corre `npm start`.
2. Entra a `http://localhost:3000` desde tu navegador, sube el video y crea la sala.
3. Comparte la URL que te queda en la barra de direcciones con tus amigos — si están en la misma WiFi, puedes usar tu IP local en vez de `localhost` (ej: `http://192.168.1.5:3000`) para que ellos también puedan entrar.

## Cómo usarla con amigos fuera de tu red (por internet)

Necesitas exponer tu servidor local a internet. La forma recomendada es **Cloudflare Tunnel** (gratis, sin límite de tiempo de sesión):

1. Instala `cloudflared` ([instrucciones oficiales](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)).
2. Con el servidor corriendo (`npm start`), abre otra terminal y ejecuta:
   ```bash
   cloudflared tunnel --url http://localhost:3000
   ```
3. Copia el link público que te da (algo como `https://palabras-random.trycloudflare.com`).
4. Entra a ese link (no a `localhost`), crea tu sala, y comparte la URL completa con `/room/codigo` a tus amigos.

**Importante:** necesitas 2 procesos corriendo al mismo tiempo — el servidor (`npm start`) y el túnel (`cloudflared`). Si cierras cualquiera de las dos terminales, o tu compu se suspende, el link deja de funcionar para todos. El link también cambia cada vez que reinicias `cloudflared`, a menos que configures un túnel con nombre y dominio propio (ver siguiente sección).

## Dominio fijo (túnel con nombre)

Lo de arriba es un **Quick Tunnel**: gratis, sin configuración previa, pero te da un link random
distinto (`https://palabras-random.trycloudflare.com`) cada vez que reiniciás `cloudflared` — hay que
volver a compartirlo con tus amigos cada sesión.

Un **túnel con nombre** resuelve eso: mismo link siempre (ej. `https://movienight.tudominio.com`), a
costa de un poco de configuración única. Sigue siendo gratis, pero necesitás tener un dominio propio
ya agregado a tu cuenta de Cloudflare (podés comprar uno barato en cualquier registrador y cambiarle
los nameservers a Cloudflare — Cloudflare no vende dominios `.com`/`.net` directo, pero agregar uno
existente a tu cuenta sí es gratis).

### Cómo activarlo

1. Instalá `cloudflared` si todavía no lo hiciste (ver sección anterior).
2. Autenticá `cloudflared` con tu cuenta (una sola vez por compu, abre el navegador):
   ```bash
   cloudflared tunnel login
   ```
3. Creá el túnel con nombre (podés usar `movienight` o el nombre que quieras):
   ```bash
   cloudflared tunnel create movienight
   ```
   Esto imprime un `UUID` y guarda un archivo de credenciales en `~/.cloudflared/<UUID>.json` — es lo
   único que necesitás de este paso, no hace falta anotar nada más.
4. Conectá un subdominio de tu dominio (ya agregado a Cloudflare) a ese túnel:
   ```bash
   cloudflared tunnel route dns movienight movienight.tudominio.com
   ```
   Esto crea el registro DNS automáticamente — no hace falta tocar nada a mano en el dashboard.
5. Copiá `cloudflared-config.example.yml` a `cloudflared-config.yml` (en la raíz del proyecto) y
   completá los 3 valores marcados adentro: el nombre/UUID del túnel, la ruta completa al archivo de
   credenciales del paso 3, y el subdominio que elegiste en el paso 4.
6. Con el servidor corriendo (`npm start`), en otra terminal:
   ```bash
   npm run tunnel
   ```
   (equivale a `cloudflared tunnel --config cloudflared-config.yml run`)
7. Entrá a `https://movienight.tudominio.com` (el mismo link, siempre, en cada sesión futura) y creá
   tu sala desde ahí.

**Notas:**
- `cloudflared-config.yml` (el archivo real, con tus valores) no se sube a git — está en `.gitignore`,
  igual que `.env`. Solo se versiona la plantilla `cloudflared-config.example.yml`.
- Seguís necesitando 2 procesos corriendo (`npm start` + `npm run tunnel`), igual que con el Quick
  Tunnel — lo único que cambia es que el link ya no varía entre sesiones.
- Los pasos 2 a 5 son **de una sola vez**: una vez armado el túnel con nombre, en cada sesión futura
  alcanza con repetir el paso 6 (`npm run tunnel`).

## Cloudflare R2 (opcional — para cuando el link de Cloudflare Tunnel se traba)

Si compartís la sala por internet con **Cloudflare Tunnel** (ver sección anterior) y varios amigos
remotos ven el video trabado o con buffering constante, aunque tu conexión de subida sea buena, el
problema casi siempre es el "Quick Tunnel" gratis: todo el tráfico de video sale de tu compu por una
sola conexión, compartida entre todos los espectadores remotos a la vez. Con un video de varios GB y
más de un espectador remoto, esa conexión se satura.

**Cloudflare R2** es el storage tipo S3 de Cloudflare. Si el video vive ahí en vez de en tu disco, ya
no sale de tu compu en absoluto: lo sirve directo la red de Cloudflare a cada espectador, y el egress
(ancho de banda de salida) es **gratis siempre**, sin límite — a diferencia de la mayoría de storages
S3-compatibles. El tier gratis de R2 incluye 10 GB de storage y 1 millón de operaciones al mes,
suficiente para tener guardada una película pesada sin pagar nada.

Esto es **totalmente opcional**: si no configurás nada de esto, el server sigue funcionando en modo
local (disco), exactamente igual que siempre.

### Cómo activarlo

1. Creá una cuenta gratis en [Cloudflare](https://dash.cloudflare.com/sign-up) si no tenés una.
2. En el dashboard, andá a **R2 Object Storage** y creá un bucket (ej. `movienight`). La primera vez
   te va a pedir agregar un método de pago (tarjeta o PayPal) para habilitar R2 — no te cobra nada
   mientras te mantengas dentro del tier gratis, pero Cloudflare igual lo exige como requisito para
   activar el servicio.
3. Dentro del bucket, en su configuración, activá **acceso público** (public access) usando el
   subdominio gratis que te ofrece Cloudflare (`https://pub-xxxxxxxx.r2.dev`) — no hace falta un
   dominio propio para esto.
4. Generá credenciales de API: en R2 → **Manage R2 API Tokens** → creá un token con permisos de
   lectura y escritura sobre tu bucket. Te va a dar un `Access Key ID` y un `Secret Access Key`.
5. Tu `Account ID` de Cloudflare aparece en la URL del dashboard o en la barra lateral de la cuenta.
6. Completá estas variables en tu `.env` (ver `.env.example`):
   ```
   R2_ACCOUNT_ID=tu-account-id
   R2_ACCESS_KEY_ID=tu-access-key-id
   R2_SECRET_ACCESS_KEY=tu-secret-access-key
   R2_BUCKET_NAME=movienight
   R2_PUBLIC_URL=https://pub-xxxxxxxx.r2.dev
   ```

**Estado actual: completo.** Si completás las 4 variables obligatorias del `.env`, todo el ciclo de
vida de un video pasa por el bucket en vez de disco local:

- Subir un video (al crear una sala o al cambiar de cinta) se transmite directo a R2.
- La biblioteca (`library.html`) lista, reutiliza y borra videos directo del bucket — funciona
  exactamente igual que en modo disco, sin ningún cambio visible para quien la usa.

El servidor verifica la conexión a R2 al arrancar y te avisa por consola en qué modo quedó. Si **no**
completás esas variables, todo sigue funcionando en modo local (disco), exactamente igual que
siempre — es un modo dual, no hace falta elegir de antemano.

Si algo de la configuración de R2 está mal (credenciales, nombre de bucket, etc.), el servidor te
avisa claro por consola al arrancar, y cualquier operación contra R2 (subir, listar la biblioteca,
reutilizar un video, borrar) va a fallar con un mensaje de error legible en vez de romperse en
silencio — a propósito no hay "modo de emergencia" que caiga solo a disco si R2 falla, para no
terminar con videos mezclados entre disco y bucket sin darte cuenta.

### Subida directa a R2 (para que no corte Cloudflare al subir un video real)

Si compartís la sala por **Cloudflare Tunnel con el proxy naranja activado** ("proxied", no "DNS
only"), vas a notar que subir un video de prueba de pocos KB funciona bien, pero un video real (varios
GB) falla con `413 Payload Too Large` — una página de error de **Cloudflare**, no de MovieNight. Esto
pasa porque Cloudflare limita el tamaño máximo de request que deja pasar (100MB en planes Free/Pro,
200MB en Business), sin importar qué límite configures en el server.

Con R2 ya configurado (ver arriba), MovieNight resuelve esto subiendo el video **directo desde tu
navegador al bucket**, sin pasar por el Tunnel en absoluto: el server solo emite una URL prefirmada de
subida, el navegador sube el archivo con esa URL, y recién después le avisa al server que ya está
listo. No hace falta activar nada aparte — si R2 está configurado, este camino se usa automáticamente
(las páginas lo detectan solas); si no lo está, todo sigue funcionando igual que antes, con el mismo
límite de Cloudflare para videos reales.

**Paso extra necesario: configurar CORS en el bucket.** Como el navegador hace el PUT directo contra
`https://<tu-cuenta>.r2.cloudflarestorage.com` (o el dominio de tu bucket), que es un origen distinto
al de tu sala, el bucket necesita una regla de CORS que lo permita — si no, el navegador va a rechazar
la subida con un error de CORS (no vas a ver `413`, sino un error distinto, típicamente en la consola
del navegador). En el dashboard de Cloudflare, dentro de tu bucket → **Settings** → **CORS Policy**,
agregá una regla como esta (reemplazando el origen por el dominio real de tu sala):

```json
[
  {
    "AllowedOrigins": ["https://sala.tu-dominio.uk"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["Content-Type"],
    "MaxAgeSeconds": 3600
  }
]
```

Sin esta regla, la subida directa falla y el resto del sitio sigue andando igual (crear sala, listar
biblioteca, etc.) — es un paso de configuración de infraestructura aparte, no algo que MovieNight pueda
hacer por vos automáticamente.

**Limitación conocida**: esto firma un PUT simple contra R2, no una subida multipart — el límite de un
PUT simple es **5GB por archivo**. Para películas muy pesadas (4K, o un encoding poco eficiente) eso
puede no alcanzar; en ese caso, por ahora, conviene comprimir el video antes de subirlo. Una subida
multipart prefirmada (varias URLs firmadas, una por parte) resolvería esto, pero es trabajo bastante
mayor del lado del cliente y queda pendiente para más adelante si este límite resulta un problema real.

El tiempo que queda válida la URL de subida es configurable con `R2_PRESIGN_EXPIRES_SECONDS` en tu
`.env` (default: 6 horas — pensado para que alcance incluso con una conexión de subida lenta).

## Mi Drive

La biblioteca reúne cintas de Cloudflare R2, Mi Drive y disco local. Para activar la importación en un entorno de prueba, usa PostgreSQL y un proyecto de Google Cloud con Drive API y Google Picker API habilitadas. Cada persona conecta Google desde su cuenta de MovieNight.

1. Crea un cliente OAuth web. En el piloto `movienight-drive-piloto`, registra el origen `http://localhost:3001` y la URI exacta `http://localhost:3001/admin/drive/callback`. Para HTTP local usa `SESSION_COOKIE_INSECURE=1`. Agrega las cuentas de Google que probarán la integración como usuarias de prueba si el consentimiento está en modo Testing.
2. Crea una API key restringida a Google Picker API y a los referentes de tu sitio y `https://docs.google.com/*`. Copia las variables `GOOGLE_DRIVE_*` de `.env.example`. Genera la clave de cifrado de instalación con `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` y guárdala en `GOOGLE_DRIVE_TOKEN_KEY`.
3. Activa `GOOGLE_DRIVE_ENABLED=1` en el piloto. Inicia sesión en MovieNight, abre **Mi Drive** en la biblioteca y conecta Google. Usa **Agregar MP4** para elegir un video existente. Puedes usar la cinta en una sala con contraseña opcional o cambiar la cinta de una sala propia.

Cada catálogo pertenece a su cuenta de MovieNight. Los invitados admitidos pueden ver la cinta elegida para su sala y el archivo sigue privado en Google Drive. **Desconectar** borra la credencial guardada por MovieNight y corta el acceso de reproducción de esas salas. Volver a conectar la misma cuenta conserva el catálogo. La revocación del consentimiento desde Google se aplica a la cuenta de Google en todo el proyecto OAuth. En modo Testing, el permiso puede vencer. Conserva la clave de cifrado para poder restablecer las conexiones al reiniciar. [Configurar Google Picker](https://developers.google.com/workspace/drive/picker/guides/web-picker-sample) · [Revocación y vigencia de OAuth](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)

La migración conserva la conexión y los IDs del catálogo compartido para las salas de Drive ya guardadas. Esas salas dependen de la vigencia del permiso anterior. Para usar una cinta del piloto en una sala nueva, la persona que tenga acceso al archivo debe elegirlo desde su propia cuenta en Mi Drive.

Las pruebas de Drive usan dobles de Google. Para ejecutar también la prueba de migración en PostgreSQL, apunta `MOVIENIGHT_TEST_DB_URL` a una base desechable y ejecuta `node --test test/drive.test.js`.

Los resultados del piloto y los pasos para verificar dos conexiones reales están en el [plan de Google Drive](docs/PLAN-GOOGLE-DRIVE.md#validación-en-el-piloto-local).

La instancia habitual del puerto 3000 sirve la Biblioteca con R2, disco local y Mi Drive. Para conectar Google y abrir Picker, usa el dominio HTTPS del túnel existente. El cliente OAuth web autoriza el origen `https://sala.movienight-palomitasjuntos.uk` y el callback exacto `https://sala.movienight-palomitasjuntos.uk/admin/drive/callback`. La clave de Picker necesita el dominio en sus restricciones de sitios web. Los pasos de operación y reversión están en el [plan de Drive](docs/PLAN-GOOGLE-DRIVE.md#instancia-habitual-del-puerto-3000).

## Headers de seguridad y CORS (Fase 2.4 del plan de producción)

El server manda un set estándar de headers de seguridad HTTP (vía [`helmet`](https://www.npmjs.com/package/helmet)), sin necesitar ninguna variable de entorno para que esto ande:

- **Content-Security-Policy**: restringe de qué orígenes puede cargar scripts/estilos/medios/etc. la página. Permite `'self'` para casi todo, `'unsafe-inline'` en scripts/estilos (todo el JS/CSS de este proyecto vive inline en el HTML, sin nonces), `fonts.googleapis.com`/`fonts.gstatic.com` (las 4 páginas cargan ahí las tipografías Monoton/Space Grotesk/VT323), y agrega automáticamente los hosts de Cloudflare R2 (bucket público + endpoint de subida prefirmada) a `connect-src`/`media-src` **solo si tenés R2 configurado** (ver sección de arriba) — no hace falta tocar nada a mano.
- **Strict-Transport-Security (HSTS)** y `upgrade-insecure-requests`: activos siempre, salvo que estés en desarrollo local sin HTTPS (`SESSION_COOKIE_INSECURE=1`, ver sección de Sesiones más abajo) — con HTTPS real (Cloudflare Tunnel, o el hosting que elijas) no hace falta tocar nada.
- El resto (`X-Frame-Options`, `X-Content-Type-Options`, etc.) son los defaults de `helmet`, pensados para andar bien sin configuración adicional.

**CORS**: por default, este server **no permite ningún origen cruzado** — ni en las rutas HTTP normales ni en Socket.io. Es el caso típico de este proyecto (todo se sirve desde un solo dominio). Si alguna vez necesitás permitir que otro dominio haga requests con credenciales contra este server (ej. un frontend separado consumiendo la misma API), definí `ALLOWED_ORIGINS` en tu `.env` con la lista de orígenes permitidos, separados por coma:

```
ALLOWED_ORIGINS=https://sala.tu-dominio.uk,https://tu-dominio.uk
```

**Nota sobre la CSP y el HTML inline**: hoy `index.html`, `library.html`, `room.html` y `reset-password.html` tienen todo su JS y estilos inline (`<script>`/`style="..."`), así que la CSP necesita `'unsafe-inline'` para que esas páginas sigan funcionando — una política más estricta (basada en nonces) exigiría convertirlas en plantillas renderizadas por request en vez de archivos estáticos, un cambio de arquitectura más grande que queda anotado como posible mejora futura, no bloqueante.

## Despliegue a producción (Fase 5 del plan de producción)

Correr `npm start` en una terminal funciona para probar, pero si esa terminal se cierra
(o el proceso crashea por cualquier motivo) el servidor se queda caído hasta que alguien
lo note y lo reinicie a mano — y hasta ahora, llevar un cambio a producción era 100% manual
(traer el patch, `npm install` si hacía falta, reiniciar a mano). Esta sección junta las
tres formas soportadas de resolver ambas cosas; cuál conviene depende de dónde hospedes
(la Fase 0 del plan de producción dejó ese punto **sin decidir a propósito**, así que el
proyecto no asume ninguna en particular — elegí la que mejor te quede).

Cuando la app recibe tráfico directo, la IP sale de la conexión. Si la ponés detrás de un
proxy, `TRUSTED_PROXY_IPS` admite las IP exactas, separadas por coma, de los proxies que
conectan directamente a Node. Esos proxies deben sanear `X-Forwarded-*` y reemplazar
`X-Forwarded-For` o agregar la IP del cliente al final. Para un conector de Cloudflare que sea
el punto de entrada, usá `TRUSTED_CLOUDFLARE_PROXY_IPS` con la IP que ve Node para ese conector.
Así también se acepta `CF-Connecting-IP`. HTTP y Socket.IO usan la misma política. Detrás de
Docker, la dirección que ve Node puede ser la de la pasarela. Confirmala en tu entorno, mantené
el puerto fuera del alcance de clientes externos y verificá el inicio de sesión por HTTPS.

La recuperación por correo requiere `RESEND_API_KEY` y `APP_BASE_URL` con el origen HTTPS
público de la app. Si falta la configuración, las rutas de recuperación devuelven 503.
Cada enlace dura una hora y, al usarlo, se invalidan los enlaces pendientes de esa cuenta.

### Opción A — Railway / Render / Fly.io o similar (con `Dockerfile`)

La más simple si no querés administrar un servidor vos mismo. El repo ya trae un
`Dockerfile` de producción (imagen `node:22-alpine`, sin dependencias nativas que
compilar, corre como usuario sin privilegios, con `HEALTHCHECK` contra `GET /health`).

1. Conectá el repo (rama `main`) a la plataforma elegida — todas soportan "construir
   desde el `Dockerfile` del repo" out of the box, no hace falta configurar nada más de
   build.
2. Cargá las variables de entorno que necesites como secrets/variables de la plataforma
   (ver `.env.example` para la lista completa — todas opcionales salvo que quieras esa
   feature específica: `REDIS_URL`, `DATABASE_URL`, etc.). Si la plataforma ofrece Redis
   o Postgres administrados, son la forma más simple de completar esas dos variables.
3. Listo — **push a `main` = deploy automático**, la plataforma lo hace sola en cada
   push (no hace falta ni el `deploy.sh` ni el workflow de GitHub Actions de las otras
   dos opciones, son específicos del camino "VPS propio").

`ecosystem.config.js` (PM2, ver Opción C) no se usa en este camino — estas plataformas ya
reinician el proceso solas si crashea.

### Opción B — VPS propio, con Docker (`docker-compose.yml`)

Compose publica MovieNight en `127.0.0.1` del host. Si `cloudflared` corre en el host, configurá
ese puerto como origen. Si corre en un contenedor conectado a la misma red de Compose, puede
usar `http://app:3000` por la red privada de Docker.

Para quien prefiere no instalar Node/Redis/Postgres directo en el servidor. El
`docker-compose.yml` del repo levanta la app **más** Redis y Postgres (bundleados, pensado
para un VPS chico — si preferís un Redis/Postgres administrado aparte, correspondiente a
tu `.env`, no hace falta usar los servicios `redis`/`postgres` de este archivo).

```bash
git clone https://github.com/isra16class-byte/movienight.git && cd movienight
cp .env.example .env    # completar los valores que quieras (ver sección de arriba)
docker compose up -d --build
docker compose logs -f app
```

Para desplegar un cambio nuevo más adelante, un solo comando parado en el checkout del
servidor: `git pull && docker compose up -d --build`.

### Opción C — VPS propio, sin Docker (PM2 + `scripts/deploy.sh`)

El camino de siempre del proyecto (Node directo + PM2), con el flujo de deploy ahora
resuelto en un solo comando en vez de pasos sueltos a acordarse cada vez.

**Una sola vez**, para dejar el proceso supervisado corriendo (así sobrevive a un crash o
a que se cierre la terminal):

```bash
npm install -g pm2      # una sola vez en el servidor
npm run pm2:start       # arranca movienight supervisado por PM2, con ecosystem.config.js
pm2 save && pm2 startup # (opcional) para que PM2 levante movienight solo si se reinicia la máquina
                         # — `pm2 startup` imprime un comando a copiar y correr, distinto según el sistema
```

Si el proceso se cae, PM2 lo reinicia solo, con backoff exponencial (para no reintentar en
loop si el problema es persistente, ej. Redis caído) y un tope de reinicios seguidos antes
de rendirse y avisar — el detalle de esos números está comentado en `ecosystem.config.js`.
También trae `kill_timeout: 8000` — sin esto, PM2 mata el proceso con `SIGKILL` a los
~1.6s por default tras un `pm2 stop`/`pm2 restart`, antes de que el servidor termine su
propio cierre prolijo (`SHUTDOWN_GRACE_MS`, 5s por default — ver sección de graceful
shutdown más abajo), dejando la conexión a Redis sin cerrarse bien. Si cambiás
`SHUTDOWN_GRACE_MS` a un valor mayor a ~6-7s, subí `kill_timeout` en `ecosystem.config.js`
también (son dos configuraciones independientes, en procesos distintos).

**En cada deploy**, parado en el checkout del proyecto en el servidor:

```bash
npm run deploy    # equivale a: bash scripts/deploy.sh
```

`scripts/deploy.sh` hace, en orden, lo que antes había que acordarse a mano: frena si hay
cambios sin commitear en el servidor (para no pisar algo tocado ahí por error), trae el
último commit de la rama activa (`git fetch` + `git reset --hard origin/<rama>`), reinstala
dependencias (`npm ci`), **corre lint y tests contra el código recién traído** (mismo
criterio de "fallar rápido" que ya usa el proyecto para Redis/Postgres/R2 al arrancar — si
algo no pasa, no reinicia el proceso en vivo) y recién ahí reinicia con
`pm2 reload`/`restart`.

Además, `npm run pm2:logs` / `npm run pm2:status` para ver logs y estado, y
`npm run pm2:restart` para un reinicio manual sin pasar por `deploy.sh`.

#### Deploy automático por push a `main` (opcional)

Para que la Opción C también quede en "push a `main` = deploy automático" (como las
Opciones A y B), `.github/workflows/ci.yml` trae un job `deploy-vps` que corre
`scripts/deploy.sh` en tu servidor por SSH después de que pasen lint+tests — pero **solo
si configurás los secrets** en GitHub (Settings → Secrets and variables → Actions):
`DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY` (clave privada con acceso al servidor,
sin passphrase) y `DEPLOY_PATH` (ruta absoluta al checkout en el servidor). Sin esos
secrets configurados, el job se salta solo y CI sigue funcionando. El job de despliegue
se evalúa solo al subir cambios a `main`.

### Healthcheck (común a las tres opciones)

El servidor expone `GET /health` (alias `GET /healthz`): devuelve `200` si todo responde
bien (incluyendo Redis y R2, si están configurados) o `503` con el detalle si algo falla —
lo usa el `HEALTHCHECK` del `Dockerfile` en las Opciones A y B, y sirve igual como
healthcheck manual o de un monitor externo en la Opción C. El detalle también muestra si
Sentry está configurado; como no tiene un ping barato que no cree un evento, su ausencia
nunca degrada el healthcheck.

## Reporte de errores (Sentry)

Para recibir excepciones de producción en el proyecto de Sentry ya creado, agregá su DSN al `.env`:

```
SENTRY_DSN=https://xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx@o000000.ingest.us.sentry.io/0000000
```

Es opcional: sin `SENTRY_DSN`, MovieNight arranca y funciona igual, sin intentar contactar Sentry.
Solo se reportan errores; no se habilitan Logs, Tracing ni Profiling. Antes de enviar un evento se
eliminan cookies y headers de autenticación, y se redactan contraseñas, `hostToken`, tokens y campos
de sesión.

## Métricas básicas

`GET /metrics` da un panorama rápido de qué está pasando dentro del proceso: salas activas, usuarios
conectados (conexiones de Socket.io ahora mismo), subidas de video en curso, y cuántos errores de R2
se vieron desde que arrancó el proceso (con el mensaje y la fecha del último). Es un primer paso
simple, no un reemplazo de un sistema de métricas real (Prometheus/Grafana) si más adelante hace
falta ver tendencias en el tiempo.

Por defecto el endpoint es público. Para protegerlo, definí `METRICS_TOKEN` en el `.env` y mandá el
mismo valor en el header `x-metrics-token` al consultarlo:

```
curl -H "x-metrics-token: tu-token" https://tu-dominio.com/metrics
```

Sin la variable definida, cualquiera puede consultarlo sin autenticarse — cómodo para desarrollo
local o un grupo chico que confía en su propia red, pero conviene fijarla en un despliegue real.

## Alertas mínimas

Sin depender de que alguien mire `/health` o `/metrics` a mano, un job interno puede avisar por
email si el healthcheck lleva varios chequeos seguidos en falla, o si Cloudflare R2 empieza a
devolver errores nuevos. Es opcional: sin `ALERT_EMAIL_TO` definida, no arranca ningún chequeo
extra y el resto de la app sigue funcionando igual.

```
ALERT_EMAIL_TO=vos@tu-dominio.com
```

Reusa `RESEND_API_KEY`/`EMAIL_FROM` (misma sección de "Recuperación de contraseña" del `.env`) para
mandar el email — sin `RESEND_API_KEY` configurada, la alerta se loguea por consola en vez de
mandarse, para poder probar el flujo en desarrollo local sin una cuenta de Resend real. El job
corre cada `ALERT_CHECK_INTERVAL_MS` (default 1 minuto), espera `ALERT_HEALTH_FAILURE_THRESHOLD`
chequeos seguidos en falla antes de la primera alerta (default 3, para no disparar por un timeout
aislado de un segundo), y una vez que ya avisó, espera `ALERT_COOLDOWN_MS` (default 30 minutos)
antes de volver a avisar si el problema sigue sin resolverse — para no saturar la casilla con un
email por minuto mientras dure una caída real. Cuando el healthcheck vuelve a estar OK después de
haber alertado, manda un único email de "recuperado". Ver `.env.example` para el detalle de cada
variable.

## Validación de variables de entorno al arrancar (Fase 5 del plan de producción)

`lib/envValidation.js` corre apenas arranca el proceso (antes de conectar a Redis/Postgres/R2) y
detecta dos clases de error que hoy pasan en silencio:

- **Configuración parcial de R2**: si configurás algunas de las 5 variables de R2
  (`R2_ACCOUNT_ID`/`R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`/`R2_BUCKET_NAME`/`R2_PUBLIC_URL`) pero
  no todas, el server no arranca — antes, según cuál faltara, esto podía caer en modo disco local en
  silencio, o fallar recién después de subir un video entero de varios GB (justo al armar el link
  público).
- **Variables numéricas inválidas**: `SHUTDOWN_GRACE_MS`, `ROOM_TTL_HOURS`, `MAX_LIBRARY_SIZE_GB`,
  etc. — si el valor no es un número válido (ej. un typo), el server no arranca en vez de caer
  callado al default de siempre.

Además, avisa (sin frenar el arranque) si un flag booleano (`DISABLE_REDIS`,
`SESSION_COOKIE_INSECURE`, `LOG_PRETTY`) tiene un valor distinto de `"1"` — todos esos flags se leen
como "activado" solo con exactamente `"1"`, así que `SESSION_COOKIE_INSECURE=true` por ejemplo queda
sin efecto, y el warning te avisa antes de que te sorprenda.

Nada de esto es obligatorio: si no configurás ninguna variable, el server arranca igual que siempre
(modo disco local, sin cuentas, sin Redis persistente si usás `DISABLE_REDIS=1`).

## Tests y lint

Fase 5 del plan de producción ("Calidad de código y proceso"). Dos comandos, sin
infraestructura externa (Redis/Postgres) para correrlos:

```bash
npm test    # node --test — unitarios sobre la lógica extraída a lib/*.js
npm run lint  # eslint . — ver eslint.config.js
```

El lint cubre el código de servidor (`server.js`, `lib/`, `scripts/`, `test/`) — a
propósito no cubre `public/`, donde el JS de cliente vive inline en los `.html` sin
build step. `.github/workflows/ci.yml` corre ambos en cada push/PR.

## Estructura del proyecto

```
movienight/
  server.js              # Servidor Express + Socket.io
  package.json
  Dockerfile              # Imagen de producción (Fase 5 del plan de producción, ver "Despliegue a producción")
  docker-compose.yml      # App + Redis + Postgres bundleados, para VPS con Docker (Opción B de esa sección)
  .dockerignore
  ecosystem.config.js    # Configuración de PM2 para proceso supervisado (VPS propio sin Docker, Opción C)
  eslint.config.js        # Config de ESLint (Fase 5 del plan de producción, ver sección "Tests y lint")
  cloudflared-config.example.yml  # Plantilla para túnel con nombre / dominio fijo (opcional, ver README)
  scripts/
    deploy.sh              # Deploy en un comando para VPS sin Docker (Fase 5, ver "Despliegue a producción")
  lib/
    r2.js                 # Cloudflare R2 (opcional, ver sección arriba) — subir/listar/borrar videos en R2
    envValidation.js       # Validación de env vars al arrancar (Fase 5 del plan de producción)
    metrics.js             # Contadores en memoria para GET /metrics (Fase 4 del plan de producción)
    alerts.js              # Alertas mínimas por email (Fase 4 del plan de producción)
  public/
    index.html            # Página para crear sala
    room.html              # Página de la sala (reproductor, chat, controles)
    uploads/                # Videos subidos (se genera solo, no se sube a git)
  docs/
    MEMORIA.md              # Resumen activo para retomar el proyecto rápido (arquitectura, roles, riesgos) — leer primero
    CHANGELOG.md             # Historial de cambios activo (nuevas entradas van acá)
    PLAN-PRODUCCION.md      # Plan por fases de todo lo pendiente para llevar esto a producción real
    historico/
      MEMORIA.md            # Registro histórico detallado, versión por versión (largo, archivado)
      CHANGELOG.md           # Historial cronológico completo hasta la reorganización de docs (archivado)
```

## Cómo funciona por dentro

- **Backend (`server.js`)**: usa Express para servir archivos y Multer para recibir el video subido. Cada sala vive en memoria (`rooms`) mientras el servidor esté corriendo — si lo reinicias, se pierden las salas activas.
- **Sincronización**: Socket.io transmite eventos `play`, `pause`, `seek` del host a todos los demás en la sala. Además, el host manda un "heartbeat" cada 4 segundos con su posición exacta, para corregir cualquier desajuste por buffering o lag.
- **Bloqueo de controles**: los invitados no ven la barra de progreso nativa (`video.controls = false`), y si de alguna forma logran mover el tiempo del video (gestos táctiles, teclado), el script lo revierte automáticamente a la posición correcta.
- **Host token**: al crear la sala, el servidor genera una clave aleatoria (`hostToken`) que solo el creador recibe y guarda en su navegador. Se manda en cada conexión para que el servidor sepa quién tiene permiso de controlar la sala.

## Límites conocidos

- Las salas y su estado (chat, viewers, etc.) viven **solo en memoria** — se pierden si reinicias el servidor.
- El tamaño máximo de video está puesto en 8GB (`server.js`, variable `limits.fileSize` en la config de Multer) — se puede ajustar.
- Si el host cierra su pestaña o pierde conexión, nadie puede controlar el video hasta que vuelva a entrar (no hay "traspaso de host" automático todavía).
- Pensado para uso personal con pocos amigos a la vez, no para muchos usuarios simultáneos ni producción.

## Próximas ideas (no implementadas)

- Historial de salas / salas persistentes en disco o base de datos.
