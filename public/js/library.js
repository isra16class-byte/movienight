const cassetteIcon = `<svg class="cassette-spin cassette-spin-cyan" width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
  <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" stroke-dasharray="4 3"/>
  <circle cx="12" cy="12" r="2.5" fill="currentColor"/>
</svg>`;

const params = new URLSearchParams(location.search);
const fromRoom = /^[a-f\d]{6}$/i.test(params.get('fromRoom') || '') ? params.get('fromRoom').toLowerCase() : null;
const roomHostToken = fromRoom ? localStorage.getItem('mn_host_' + fromRoom) : null;
const useLabel = fromRoom ? 'Usar en esta sala' : 'Crear sala';

if (fromRoom) {
  document.getElementById('libTagline').textContent = 'Elige una cinta para tu sala activa.';
  const backLink = document.getElementById('backLink');
  backLink.href = `/room/${fromRoom}`;
  backLink.textContent = '◂ Volver a la sala';
  document.getElementById('uploadFromHome').hidden = true;
  document.getElementById('uploadFromRoom').hidden = false;
}

const tapeList = document.getElementById('tapeList');

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'Duración no disponible';
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const remainder = String(seconds % 60).padStart(2, '0');
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${remainder}`;
}

function catalogIcon(name) {
  return `<svg class="mn-icon" aria-hidden="true"><use href="/icons/controls.svg#${name}"></use></svg>`;
}

// --- Modal genérico: reemplaza prompt()/confirm()/alert() nativos del navegador ---
// (mismo componente que en room.html — ver nota junto a .mn-modal-overlay en style.css)
//
// Bug (V10): close() agenda `overlay.hidden = true` recién a los 150ms, para que se vea la
// animación de fade-out. Si se abre un mnDialog() nuevo ANTES de que ese timeout dispare (ej.
// mnLibraryFetch reabriendo el prompt de contraseña apenas el fetch anterior vuelve con 401), el
// timer viejo igual dispara después y oculta el modal recién abierto (overlay.hidden = true le gana
// a la clase is-visible) — queda invisible con su Promise sin resolver, y de fondo se ve lo que
// hubiera debajo del overlay (ej. "Cargando cintas..."). Pasaba siempre en localhost, donde el
// fetch a sí mismo tarda bien menos de 150ms, y casi nunca a través de Cloudflare Tunnel, donde el
// viaje de ida y vuelta ya tarda más que eso. Se guarda el id del timeout en una variable de módulo
// y se cancela al abrir un modal nuevo.
let mnModalHideTimer = null;
function mnDialog({ title, message = '', showInput = false, inputType = 'text', placeholder = '',
                     defaultValue = '', maxLength, autocomplete = 'off',
                     okLabel = 'Aceptar', cancelLabel = 'Cancelar', showCancel = true }) {
  return new Promise((resolve) => {
    const overlay = document.getElementById('mnModalOverlay');
    const titleEl = document.getElementById('mnModalTitle');
    const messageEl = document.getElementById('mnModalMessage');
    const input = document.getElementById('mnModalInput');
    const errorEl = document.getElementById('mnModalError');
    const okBtn = document.getElementById('mnModalOk');
    const cancelBtn = document.getElementById('mnModalCancel');
    const previousFocus = document.activeElement;

    titleEl.textContent = title;
    messageEl.textContent = message;
    messageEl.hidden = !message;
    input.hidden = !showInput;
    input.type = inputType;
    input.placeholder = placeholder;
    input.autocomplete = autocomplete;
    if (maxLength === undefined) input.removeAttribute('maxlength');
    else input.maxLength = maxLength;
    input.value = defaultValue;
    errorEl.hidden = true;
    okBtn.textContent = okLabel;
    cancelBtn.textContent = cancelLabel;
    cancelBtn.hidden = !showCancel;

    if (mnModalHideTimer) { clearTimeout(mnModalHideTimer); mnModalHideTimer = null; }
    overlay.hidden = false;
    requestAnimationFrame(() => overlay.classList.add('is-visible'));
    const focusTimer = setTimeout(() => (showInput ? input : okBtn).focus(), 30);

    function close(result) {
      clearTimeout(focusTimer);
      overlay.classList.remove('is-visible');
      mnModalHideTimer = setTimeout(() => { overlay.hidden = true; mnModalHideTimer = null; }, 150);
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('keydown', onKeydown);
      if (inputType === 'password') input.value = '';
      if (previousFocus && !overlay.contains(previousFocus)) previousFocus.focus();
      resolve(result);
    }
    function onOk() { close(showInput ? input.value : true); }
    function onCancel() { close(showInput ? null : false); }
    function onKeydown(e) {
      if (e.key === 'Enter' && e.target === input) { e.preventDefault(); onOk(); }
      else if (e.key === 'Escape' && showCancel) onCancel();
      else if (e.key === 'Tab') {
        const first = showInput ? input : showCancel ? cancelBtn : okBtn;
        if (e.shiftKey && e.target === first) { e.preventDefault(); okBtn.focus(); }
        if (!e.shiftKey && e.target === okBtn) { e.preventDefault(); first.focus(); }
      }
    }

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('keydown', onKeydown);
  });
}
function mnAlert(message, title = 'MovieNight') {
  return mnDialog({ title, message, showCancel: false, okLabel: 'OK' });
}
function mnConfirm(message, title = '¿Estás seguro?') {
  return mnDialog({ title, message, okLabel: 'Sí', cancelLabel: 'Cancelar' });
}
function mnPrompt({ title, message = '', placeholder = '', type = 'text', maxLength, autocomplete,
                    okLabel = 'Aceptar', cancelLabel = 'Cancelar', showCancel = true }) {
  return mnDialog({ title, message, showInput: true, inputType: type, placeholder, maxLength, autocomplete,
                    okLabel, cancelLabel, showCancel });
}

// --- Contraseña de biblioteca guardada SOLO en sessionStorage (por pestaña) ---------------------
// Antes vivía en localStorage (`mn_library_pw`, en texto plano, legible por cualquier script del
// origen y compartida entre pestañas). Ahora dura lo que la pestaña y se comparte entre index.html y
// library.html dentro de ella. Todo acceso a la clave pasa por estas tres funciones; si el storage
// lanza (algunos modos privados), no se guarda nada y la web pide la contraseña cada vez.
const MN_LIBRARY_PW_KEY = 'mn_library_pw';
function getLibraryPw() {
  try { return sessionStorage.getItem(MN_LIBRARY_PW_KEY) || ''; } catch { return ''; }
}
function setLibraryPw(pw) {
  try { sessionStorage.setItem(MN_LIBRARY_PW_KEY, pw); } catch { /* sin storage: se pedirá de nuevo */ }
}
function clearLibraryPw() {
  try { sessionStorage.removeItem(MN_LIBRARY_PW_KEY); } catch { /* sin storage: nada que borrar */ }
}
// Migración: borra la contraseña que dejó la versión anterior en localStorage.
try { localStorage.removeItem(MN_LIBRARY_PW_KEY); } catch { /* sin storage: nada que migrar */ }

// --- Contraseña de biblioteca (V9): protege listar/borrar cintas, separada de la contraseña de cada
// sala. Se guarda en sessionStorage tras la primera vez que se ingresa correctamente, así no se vuelve
// a pedir mientras la pestaña siga abierta (ver mnLibraryFetch, usado por todas las
// llamadas a /api/uploads).
async function mnLibraryFetch(url, options = {}) {
  let pw = getLibraryPw();
  let lockProbeDone = false;
  while (true) {
    const headers = Object.assign({}, options.headers, { 'x-library-password': pw });
    const res = await fetch(url, Object.assign({}, options, { headers }));
    if (res.status !== 401) {
      // 429 = IP bloqueada por demasiados intentos: la contraseña NO se llegó a comparar, así que
      // no se sabe si es correcta y no se guarda (antes se guardaba una contraseña mala).
      if (pw && res.status !== 429) setLibraryPw(pw);
      return res;
    }
    // El server manda `attemptsLeft` en el 401 (cuántos intentos quedan antes del bloqueo de 15 min). Si
    // no viene o no se puede leer, el mensaje sale sin conteo, como antes.
    let attemptsLeft = null;
    try {
      const body = await res.json();
      if (Number.isInteger(body.attemptsLeft)) attemptsLeft = body.attemptsLeft;
    } catch (err) { /* sin cuerpo JSON: mensaje sin conteo */ }
    const hadPassword = !!pw;
    clearLibraryPw(); // 401: la guardada (si había) es incorrecta
    // `attemptsLeft: 0` = este fallo fue el último permitido y el server YA bloqueó la IP (lib/rateLimiter.js:
    // el bloqueo se fija en ese mismo fallo). Pedir otra contraseña no sirve (la próxima petición ni se
    // compara, aunque sea correcta), así que no se muestra el prompt: se vuelve a pedir UNA vez, sin
    // contraseña, para que el server conteste su 429 con los minutos reales y la página lo muestre. La
    // guarda `lockProbeDone` impide que esto pueda repetirse en bucle si el server no respondiera 429.
    if (attemptsLeft === 0 && !lockProbeDone) {
      lockProbeDone = true;
      pw = '';
      continue;
    }
    pw = await mnPrompt({
      title: 'Biblioteca protegida',
      message: hadPassword
        ? 'Contraseña incorrecta.'
          + (attemptsLeft === null ? ' Probá de nuevo' : ` Te quedan ${attemptsLeft} intento${attemptsLeft === 1 ? '' : 's'}`)
          + ' (te la pasa quien armó el servidor).'
        : 'Esta biblioteca es compartida entre todas las salas. Pedile la contraseña a quien armó el servidor.',
      placeholder: 'Contraseña de la biblioteca',
      type: 'password',
      okLabel: 'Entrar',
      showCancel: false
    });
  }
}

// --- Cuenta: login/registro/logout (Fase 2bis del plan de producción) ---------------------------
// Mismo componente y misma lógica que index.html (ver ese comentario para el porqué de encadenar
// mnPrompt() en vez de un formulario nuevo) — duplicado acá porque el proyecto no tiene un sistema de
// includes entre páginas (mismo criterio que ya usa con mnDialog, cassetteIcon, etc. en cada archivo).
let currentUser = null;
const accountBar = document.getElementById('accountBar');

function renderAccountBar() {
  if (currentUser) {
    accountBar.innerHTML = `
      <span>${escapeHtml(currentUser.email)}</span>
      <span class="account-sep">·</span>
      <button id="logoutBtn">Cerrar sesión</button>
    `;
    document.getElementById('logoutBtn').onclick = doLogout;
  } else {
    accountBar.innerHTML = `
      <button id="loginBtn">Iniciar sesión</button>
      <span class="account-sep">·</span>
      <button id="registerBtn">Crear cuenta</button>
    `;
    document.getElementById('loginBtn').onclick = doLogin;
    document.getElementById('registerBtn').onclick = doRegister;
  }
}

async function refreshAuthState() {
  try {
    const res = await fetch('/auth/me');
    const data = await res.json();
    currentUser = data.loggedIn ? { id: data.id, email: data.email } : null;
  } catch (err) {
    currentUser = null;
  }
  renderAccountBar();
}

async function doLogin() {
  const email = await mnPrompt({ title: 'Iniciar sesión', placeholder: 'Email', type: 'email', okLabel: 'Siguiente' });
  if (email === null) return;
  const password = await mnPrompt({ title: 'Iniciar sesión', message: email, placeholder: 'Contraseña', type: 'password', okLabel: 'Entrar' });
  if (password === null) return;
  try {
    const res = await fetch('/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (data.error) {
      const retry = await mnConfirm(`${data.error}\n\n¿Olvidaste tu contraseña?`, 'No se pudo iniciar sesión');
      if (retry) await doForgotPassword(email);
      return;
    }
    currentUser = { id: data.id, email: data.email };
    renderAccountBar();
    loadTapes(); // con sesión, el server ahora deja pasar sin la contraseña de biblioteca (ver requireLibraryAuth)
    await mnAlert('Sesión iniciada.');
  } catch (err) {
    await mnAlert('No se pudo conectar con el servidor. Intenta de nuevo.');
  }
}

// Interruptor ALLOW_REGISTRATION (docs/PLAN-INTERRUPTORES.md, fase 4): si el server tiene el registro
// cerrado, se avisa ANTES de pedir email y contraseña (antes se enteraba recién al pulsar «Crear»). Si la
// consulta falla se asume abierto: no bloquea a nadie por un error de red, y /auth/register igual lo rechaza.
async function isRegistrationOpen() {
  try {
    const res = await fetch('/api/access-policy');
    const data = await res.json();
    return data.allowRegistration !== false;
  } catch (err) {
    return true;
  }
}

async function doRegister() {
  if (!(await isRegistrationOpen())) {
    await mnAlert('El registro de cuentas nuevas está cerrado en este servidor.', 'Registro cerrado');
    return;
  }
  const email = await mnPrompt({ title: 'Crear cuenta', placeholder: 'Email', type: 'email', okLabel: 'Siguiente' });
  if (email === null) return;
  const password = await mnPrompt({ title: 'Crear cuenta', message: `${email} — mínimo 8 caracteres`, placeholder: 'Contraseña', type: 'password', okLabel: 'Crear' });
  if (password === null) return;
  try {
    const res = await fetch('/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (data.error) { await mnAlert(data.error, 'No se pudo crear la cuenta'); return; }
    await mnAlert('Cuenta creada. Ahora iniciá sesión.');
    await doLogin();
  } catch (err) {
    await mnAlert('No se pudo conectar con el servidor. Intenta de nuevo.');
  }
}

async function doLogout() {
  try {
    if (!(await fetch('/auth/logout', { method: 'POST' })).ok) throw new Error();
  } catch {
    await mnAlert('No se pudo cerrar la sesión. Intenta de nuevo.');
    return;
  }
  currentUser = null;
  renderAccountBar();
  clearMyDrive();
  loadTapes();
}

async function doForgotPassword(prefillEmail = '') {
  const email = await mnPrompt({ title: 'Recuperar contraseña', message: 'Te mandamos un link para elegir una nueva.', placeholder: 'Email', type: 'email', defaultValue: prefillEmail, okLabel: 'Enviar' });
  if (email === null) return;
  try {
    const res = await fetch('/auth/forgot-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    const data = await res.json();
    await mnAlert(data.message || data.error || 'Si ese email tiene una cuenta, te mandamos un link.');
  } catch (err) {
    await mnAlert('No se pudo conectar con el servidor. Intenta de nuevo.');
  }
}

const sources = { all: 'Todas', drive: 'Mi Drive', r2: 'Cloudflare R2', local: 'Disco local' };
const catalogStatus = document.getElementById('catalogStatus');
const myDrive = document.getElementById('myDrive');
const driveConnectionStatus = document.getElementById('driveConnectionStatus');
const importStatus = document.getElementById('driveImportStatus');
const filters = document.getElementById('catalogFilters');
const catalogSearch = document.getElementById('catalogSearch');
const catalogSort = document.getElementById('catalogSort');
const catalogViews = document.getElementById('catalogViews');
const driveMenu = document.getElementById('driveMenu');
const retryCatalog = document.getElementById('retryCatalog');
const signInDrive = document.getElementById('signInDrive');
const connectDrive = document.getElementById('connectDrive');
const addDrive = document.getElementById('addDrive');
const disconnectDrive = document.getElementById('disconnectDrive');
const replaceDrive = document.getElementById('replaceDrive');
const driveButtons = [connectDrive, addDrive, disconnectDrive, replaceDrive];
let catalog = [];
let catalogProviders = {};
let activeSource = 'all';
let driveAccount;
let driveBusy = false;
let loadGeneration = 0;
let pickerLoader;
let catalogFailed = false;
const tapeNames = new Intl.Collator('es', { sensitivity: 'base', numeric: true });
const searchText = (text) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('es');

function changeView(view) {
  tapeList.classList.toggle('catalog-grid', view === 'grid');
  tapeList.classList.toggle('catalog-list', view === 'list');
  for (const button of catalogViews.children) button.setAttribute('aria-pressed', String(button.dataset.view === view));
}

catalogSearch.addEventListener('input', () => renderTapes());
catalogSort.addEventListener('change', () => renderTapes());
catalogViews.addEventListener('click', (event) => {
  const view = event.target.closest('[data-view]')?.dataset.view;
  if (view) {
    changeView(view);
    try { localStorage.setItem('mn_catalog_view', view); } catch { /* storage unavailable */ }
  }
});
try { if (localStorage.getItem('mn_catalog_view') === 'list') changeView('list'); } catch { /* storage unavailable */ }
for (const menu of document.querySelectorAll('.catalog-menu')) {
  menu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    menu.querySelector('summary').focus();
  });
  document.addEventListener('click', (event) => { if (!menu.contains(event.target)) menu.open = false; });
}

function emptyTapes(message) {
  const li = document.createElement('li');
  li.className = 'library-empty';
  li.textContent = message;
  tapeList.replaceChildren(li);
}

async function loadTapes(focusId) {
  const generation = ++loadGeneration;
  catalogFailed = false;
  catalogStatus.textContent = 'Cargando cintas…';
  tapeList.setAttribute('aria-busy', 'true');
  retryCatalog.disabled = true;
  try {
    const res = await mnLibraryFetch('/api/library');
    const data = await res.json();
    if (generation !== loadGeneration) return;
    if (!res.ok) throw new Error(data.error || 'No se pudo cargar la biblioteca.');
    catalog = data.items;
    catalogProviders = data.providers;
    const providers = Object.keys(sources).filter((source) => source === 'all'
      || (data.providers[source] !== 'disabled' && data.providers[source] !== 'sign-in'));
    if (!providers.includes(activeSource)) activeSource = 'all';
    filters.replaceChildren(...providers.map((source) => {
      const button = document.createElement('button');
      button.className = 'catalog-btn';
      button.textContent = sources[source];
      button.setAttribute('aria-pressed', String(activeSource === source));
      button.onclick = () => {
        activeSource = source;
        for (const item of filters.children) item.setAttribute('aria-pressed', String(item === button));
        renderTapes();
      };
      return button;
    }));
    filters.hidden = providers.length < 2;
    catalogStatus.textContent = providers.filter((source) => data.providers[source] === 'error')
      .map((source) => `${sources[source]} no responde por ahora.`).join(' ');
    retryCatalog.hidden = !catalogStatus.textContent;
    driveAccount = data.driveAccount;
    renderMyDrive();
    return renderTapes(focusId);
  } catch (err) {
    if (generation !== loadGeneration) return;
    catalogFailed = true;
    catalog = [];
    emptyTapes(err.message || 'No se pudo cargar la biblioteca.');
    catalogStatus.textContent = 'No se pudo actualizar la biblioteca.';
    retryCatalog.hidden = false;
    return false;
  } finally {
    if (generation === loadGeneration) {
      tapeList.setAttribute('aria-busy', 'false');
      retryCatalog.disabled = false;
    }
  }
}

function renderMyDrive() {
  const provider = catalogProviders.drive;
  myDrive.hidden = !provider || provider === 'disabled';
  const connected = driveAccount?.status === 'connected';
  signInDrive.hidden = provider !== 'sign-in';
  connectDrive.hidden = !driveAccount || connected;
  connectDrive.textContent = driveAccount?.email ? 'Volver a conectar' : 'Conectar Google Drive';
  addDrive.hidden = !connected;
  disconnectDrive.hidden = !driveAccount || driveAccount.status === 'disconnected';
  replaceDrive.hidden = driveAccount?.status !== 'disconnected' || !driveAccount.email;
  driveMenu.hidden = disconnectDrive.hidden && replaceDrive.hidden;
  for (const button of driveButtons) button.disabled = driveBusy;
  const detail = {
    'sign-in': 'Inicia sesión en MovieNight para conectar tu cuenta de Google.',
    reconnect: 'Google Drive necesita una nueva autorización.',
    disconnected: 'Conecta Google Drive para agregar tus MP4.',
    available: 'Conectado',
    error: 'No se completó la consulta a Google Drive.',
  };
  driveConnectionStatus.textContent = [driveAccount?.email, detail[provider]].filter(Boolean).join(' · ');
}

function clearMyDrive() {
  ++loadGeneration;
  catalog = catalog.filter((tape) => tape.source !== 'drive');
  if (activeSource === 'drive') activeSource = 'all';
  driveAccount = null;
  catalogProviders = { ...catalogProviders, drive: catalogProviders.drive === 'disabled' ? 'disabled' : 'sign-in' };
  importStatus.textContent = '';
  renderMyDrive();
  renderTapes();
}

function renderTapes(focusId) {
  if (catalogFailed) return false;
  const query = searchText(catalogSearch.value.trim());
  const sourceTapes = catalog.filter((tape) => activeSource === 'all' || tape.source === activeSource);
  const tapes = sourceTapes.filter((tape) => searchText(tape.displayName).includes(query));
  if (catalogSort.value === 'title') tapes.sort((first, second) => tapeNames.compare(first.displayName, second.displayName));
  else tapes.sort((first, second) => new Date(second.mtime) - new Date(first.mtime));
  if (!tapes.length) {
    emptyTapes(query && sourceTapes.length ? 'No hay cintas que coincidan con la búsqueda.'
      : activeSource === 'all' ? 'Todavía no hay cintas en la biblioteca.' : 'No hay cintas de este origen.');
    return false;
  }
  tapeList.replaceChildren();
  let importedRow;
  tapes.forEach(tape => {
    const li = document.createElement('li');
    li.className = `tape-item catalog-tape catalog-tape-${tape.source}`;
    li.innerHTML = `
      <div class="catalog-cover" aria-hidden="true">${catalogIcon('library')}</div>
      <div class="tape-item-info">
        <h2 class="tape-item-name">${escapeHtml(tape.displayName)}</h2>
        <div class="tape-item-meta">${sources[tape.source]} · ${formatDuration(tape.durationMs)}</div>
      </div>
      <div class="tape-item-actions">
        <button class="use-btn">${useLabel}</button>
      </div>
    `;
    if (tape.source === 'drive' && tape.hasThumbnail && tape.availability === 'available' && catalogProviders.drive === 'available') {
      const cover = li.querySelector('.catalog-cover');
      const image = new Image();
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.addEventListener('load', () => cover.classList.add('has-thumbnail'), { once: true });
      image.addEventListener('error', () => image.remove(), { once: true });
      cover.append(image);
      image.src = `/api/drive/items/${encodeURIComponent(tape.driveId)}/thumbnail`;
    }
    const use = li.querySelector('.use-btn');
    use.setAttribute('aria-label', `${useLabel}: ${tape.displayName}`);
    use.disabled = tape.availability !== 'available' || (tape.source === 'drive' && ['reconnect', 'disconnected'].includes(catalogProviders.drive));
    use.addEventListener('click', () => useTape(tape, li));
    if (tape.availability !== 'available') {
      const status = document.createElement('div');
      status.className = 'tape-item-meta';
      status.textContent = tape.availability === 'changed' ? 'Cambio pendiente de confirmación' : 'Video no disponible';
      li.querySelector('.tape-item-info').append(status);
    }
    const remove = document.createElement('button');
    remove.className = 'delete-btn';
    if (tape.source === 'drive') remove.textContent = 'Quitar';
    else remove.innerHTML = catalogIcon('trash');
    remove.setAttribute('aria-label', `${tape.source === 'drive' ? 'Quitar de Mi Drive' : 'Borrar'}: ${tape.displayName}`);
    remove.onclick = () => deleteTape(tape, remove);
    li.querySelector('.tape-item-actions').append(remove);
    tapeList.appendChild(li);
    if (focusId && tape.driveId === focusId) importedRow = li;
  });
  if (importedRow) {
    importedRow.tabIndex = -1;
    importedRow.focus();
  }
  return !!importedRow;
}

async function useTape(tape, li) {
  const btn = li.querySelector('.use-btn');
  const selection = tape.source === 'drive' ? { source: tape.source, driveId: tape.driveId }
    : { source: tape.source, filename: tape.filename };
  const sharing = tape.source === 'drive' ? 'Los invitados admitidos en la sala podrán ver esta cinta. El archivo seguirá privado en Google Drive.' : '';
  btn.disabled = true;
  btn.innerHTML = cassetteIcon;
  try {
    if (fromRoom) {
      if (!(await mnConfirm([`¿Cambiar la cinta a «${tape.displayName}»? La sala quedará en pausa al inicio.`, sharing]
        .filter(Boolean).join(' '), 'Cambiar cinta'))) return;
      const res = await fetch(`/room/${fromRoom}/change-video-from-upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...selection, hostToken: roomHostToken })
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'No se pudo cambiar la cinta.');
      window.location = `/room/${fromRoom}`;
      return;
    }
    const password = await mnPrompt({ title: 'Crear sala', message: sharing, placeholder: 'Contraseña de la sala (opcional)',
      type: 'password', maxLength: 60, autocomplete: 'new-password', okLabel: 'Crear sala' });
    if (password === null) {
      btn.disabled = false;
      btn.textContent = useLabel;
      btn.focus();
      return;
    }
    // La clave de biblioteca va en la cabecera que añade mnLibraryFetch.
    const res = await mnLibraryFetch('/create-room-from-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, password: password.trim() })
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || 'No se pudo crear la sala.');
    localStorage.setItem('mn_host_' + data.roomId, data.hostToken);
    window.location = `/room/${data.roomId}`;
  } catch (err) {
    await mnAlert(err.message || 'No se pudo completar la acción. Intenta de nuevo.');
  } finally {
    btn.disabled = false;
    btn.textContent = useLabel;
    btn.focus();
  }
}

async function deleteTape(tape, button) {
  const fromDrive = tape.source === 'drive';
  const message = fromDrive ? '¿Quitar esta cinta de Mi Drive? El video se conservará en Google Drive.'
    : '¿Borrar esta cinta del servidor? No se puede deshacer.';
  if (!(await mnConfirm(message))) return;
  button.disabled = true;
  try {
    const res = fromDrive
      ? await fetch(`/api/drive/items/${encodeURIComponent(tape.driveId)}`, { method: 'DELETE' })
      : await mnLibraryFetch(`/api/uploads/${encodeURIComponent(tape.filename)}?source=${tape.source}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo quitar la cinta.');
    await loadTapes();
    const target = fromDrive && !addDrive.hidden ? addDrive.closest('details').querySelector('summary') : filters.querySelector('[aria-pressed="true"]');
    target?.focus();
  } catch (err) {
    await mnAlert(err.message || 'No se pudo quitar la cinta. Intenta de nuevo.');
    button.disabled = false;
    button.focus();
  } finally {
    button.disabled = false;
  }
}

function loadGooglePicker() {
  if (pickerLoader) return pickerLoader;
  pickerLoader = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let expired = false;
    const timeout = setTimeout(fail, 12_000);
    function fail() {
      expired = true;
      clearTimeout(timeout);
      script.remove();
      reject(new Error('No se pudo abrir el selector de Google Drive. Intenta de nuevo.'));
    }
    const load = () => {
      if (expired) return;
      window.gapi.load('picker', { callback: () => { clearTimeout(timeout); resolve(window.google.picker); }, onerror: fail });
    };
    if (window.gapi) { load(); return; }
    script.src = 'https://apis.google.com/js/api.js';
    script.onload = load;
    script.onerror = fail;
    document.head.append(script);
  }).catch((err) => { pickerLoader = null; throw err; });
  return pickerLoader;
}

async function postDrive(action, body = {}) {
  const response = await fetch(`/api/drive/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'No se pudo acceder a Drive.'), { code: data.code, confirmation: data.confirmation });
  return data;
}

function pickVideo(picker, options) {
  return new Promise((resolve) => {
    const view = new picker.DocsView(picker.ViewId.DOCS_VIDEOS).setMode(picker.DocsViewMode.LIST);
    const dialog = new picker.PickerBuilder().addView(view).setSelectableMimeTypes('video/mp4')
      .setAppId(options.appId).setDeveloperKey(options.developerKey).setOAuthToken(options.accessToken)
      .setOrigin(location.origin).setLocale('es')
      .setCallback((result) => {
        if (![picker.Action.PICKED, picker.Action.CANCEL].includes(result.action)) return;
        dialog.setVisible(false);
        resolve(result.action === picker.Action.PICKED ? result.docs || [] : []);
      }).enableFeature(picker.Feature.MULTISELECT_ENABLED).build();
    dialog.setVisible(true);
  });
}

async function withDriveAction(trigger, action) {
  if (driveBusy) return;
  const ownerId = currentUser?.id;
  const sameAccount = () => ownerId === currentUser?.id;
  driveBusy = true;
  renderMyDrive();
  importStatus.textContent = '';
  let focused;
  try {
    focused = await action(sameAccount);
  } catch (err) {
    if (sameAccount()) {
      importStatus.textContent = err.message || 'No se pudo completar la operación de Drive.';
      if (err.code === 'DRIVE_RECONNECT') await loadTapes();
    }
  } finally {
    driveBusy = false;
    renderMyDrive();
    if (sameAccount() && !focused) {
      const target = trigger.hidden ? driveButtons.find((button) => !button.hidden) : trigger;
      (target?.closest('details:not([open])')?.querySelector('summary') || target)?.focus();
    }
  }
}

function connectMyDrive(trigger, replace = false) {
  return withDriveAction(trigger, async (sameAccount) => {
    const message = replace
      ? 'Al conectar una cuenta distinta, se quitarán de Mi Drive las cintas de la cuenta anterior. Los archivos seguirán en Google Drive.'
      : 'MovieNight te llevará a Google para autorizar los archivos que elijas. Después volverás a esta biblioteca.';
    if (!(await mnDialog({ title: trigger.textContent, message, okLabel: 'Continuar a Google' })) || !sameAccount()) return;
    importStatus.textContent = 'Abriendo Google…';
    const { url } = await postDrive('start', { roomId: fromRoom, replace });
    if (sameAccount()) location.assign(url);
  });
}

function disconnectMyDrive() {
  return withDriveAction(disconnectDrive, async (sameAccount) => {
    const count = driveAccount?.roomCount;
    const impact = count ? ` La reproducción se interrumpirá en ${count === 1 ? '1 sala' : `${count} salas`} hasta que vuelvas a conectar esta cuenta o cambies de cinta.` : '';
    if (!(await mnConfirm(`¿Desconectar tu cuenta de Google Drive?${impact}`, 'Desconectar Mi Drive')) || !sameAccount()) return;
    importStatus.textContent = 'Desconectando…';
    await postDrive('disconnect');
    if (!sameAccount()) return;
    await loadTapes();
    if (sameAccount()) importStatus.textContent = 'Google Drive desconectado.';
  });
}

function addFromDrive() {
  return withDriveAction(addDrive, async (sameAccount) => {
    importStatus.textContent = 'Abriendo el selector de Google Drive…';
    const picker = await loadGooglePicker();
    if (!sameAccount()) return;
    const options = await postDrive('picker');
    if (!sameAccount()) return;
    const selected = await pickVideo(picker, options);
    if (!sameAccount()) return;
    if (!selected.length) { importStatus.textContent = 'Selección cancelada.'; return; }
    importStatus.textContent = 'Verificando videos…';
    const results = [];
    const errors = [];
    let refresh = false;
    for (const file of selected) {
      if (!sameAccount()) return;
      try {
        const selection = { fileId: file.id, resourceKey: file.resourceKey || undefined };
        let result;
        try { result = await postDrive('import', selection); } catch (err) {
          if (!sameAccount()) return;
          if (err.code !== 'DRIVE_CONFIRM_REVISION') throw err;
          refresh = true;
          const confirm = await mnConfirm(`El archivo «${file.name || 'de Drive'}» cambió. ¿Actualizar la cinta con la versión nueva?`, 'Confirmar versión');
          if (!sameAccount()) return;
          if (!confirm) continue;
          result = await postDrive('import', { ...selection, confirmRevision: err.confirmation });
        }
        results.push(result);
      } catch (err) {
        if (!sameAccount()) return;
        errors.push(err.message);
        if (err.code === 'DRIVE_RECONNECT') {
          refresh = true;
          break;
        }
      }
    }
    if (!sameAccount()) return;
    if (results.length) activeSource = 'drive';
    const focused = (results.length || refresh) && await loadTapes(results[0]?.item.driveId);
    const added = results.filter((result) => result.added).length;
    const updated = results.filter((result) => result.updated).length;
    const alreadyInDrive = results.length - added - updated;
    if (sameAccount()) importStatus.textContent = [
      added === 1 ? 'Video agregado.' : added ? `Videos agregados: ${added}.` : '',
      updated ? `Videos actualizados: ${updated}.` : '',
      alreadyInDrive ? `Ya estaban en Mi Drive: ${alreadyInDrive}.` : '',
      ...new Set(errors),
    ].filter(Boolean).join(' ') || 'Actualización cancelada.';
    return focused;
  });
}

const returnedFromDrive = params.get('drive');
if (returnedFromDrive) {
  const messages = { connected: 'Drive conectado. Ya puedes agregar un video.', cancelled: 'Conexión cancelada.',
    permission: 'Falta el permiso de Google Drive. Vuelve a conectar y marca en Google el acceso a los archivos que elijas con MovieNight.',
    offline: 'Google no concedió acceso para mantener la conexión. Vuelve a conectar y completa el consentimiento.',
    identity: 'Google no confirmó el correo de la cuenta. Verifica tu cuenta y vuelve a conectar.',
    expired: 'La autorización de Google venció. Vuelve a conectar para iniciar una nueva.',
    account: 'Selecciona la misma cuenta. Para usar otra, desconecta Mi Drive y elige «Cambiar cuenta de Google».',
    error: 'No se pudo conectar Google Drive.' };
  importStatus.textContent = messages[returnedFromDrive] || '';
  params.delete('drive');
  history.replaceState(history.state, '', `${location.pathname}${params.size ? '?' + params : ''}`);
}
retryCatalog.onclick = () => loadTapes();
signInDrive.onclick = doLogin;
connectDrive.onclick = () => connectMyDrive(connectDrive);
disconnectDrive.onclick = disconnectMyDrive;
replaceDrive.onclick = () => connectMyDrive(replaceDrive, true);
addDrive.onclick = () => {
  addDrive.closest('details').open = false;
  addFromDrive();
};
refreshAuthState().then(async () => {
  await loadTapes();
  if (returnedFromDrive) {
    const target = [signInDrive, ...driveButtons].find((button) => !button.hidden);
    (target?.closest('details:not([open])')?.querySelector('summary') || target)?.focus();
  }
});
window.addEventListener('pageshow', async (event) => {
  if (!event.persisted) return;
  clearMyDrive();
  await refreshAuthState();
  await loadTapes();
});

// --- Subir una cinta nueva directo a la sala activa (solo cuando venimos de una sala) ---
if (fromRoom) {
  const newTapeFile = document.getElementById('newTapeFile');
  document.getElementById('uploadFromRoom').onclick = (event) => {
    const menu = event.currentTarget.closest('details');
    menu.open = false;
    menu.querySelector('summary').focus();
    newTapeFile.click();
  };
  const newTapeFileName = document.getElementById('newTapeFileName');
  const newTapeProgressWrap = document.getElementById('newTapeProgressWrap');
  const newTapeProgressBar = document.getElementById('newTapeProgressBar');
  const newTapeStatus = document.getElementById('newTapeStatus');

  // --- Contraseña de subida (V19) ---------------------------------------------------------------
  // Mismo motivo y misma contraseña que en index.html (ver ese comentario): el server exige
  // `x-library-password` en /room/:id/change-video y corta a los 3 intentos incorrectos (bloqueo de
  // 15 min por IP, ver requireUploadAuth en server.js). Reusa el mismo sessionStorage `mn_library_pw`
  // que ya usa mnLibraryFetch acá mismo — si ya se desbloqueó la biblioteca en esta pestaña, no
  // vuelve a pedir nada.
  async function getUploadPassword(message = '') {
    return await mnPrompt({
      title: 'Subida protegida',
      message: message || 'Subir una cinta nueva necesita la contraseña de la biblioteca. Pedísela a quien armó el servidor.',
      placeholder: 'Contraseña',
      type: 'password',
      okLabel: 'Entrar'
    });
  }

  newTapeFile.addEventListener('change', async () => {
    const file = newTapeFile.files[0];
    if (!file) return;
    document.getElementById('newUploadWrap').hidden = false;
    if (!roomHostToken) { newTapeStatus.textContent = 'No tienes permisos de host en esta sala desde este navegador.'; return; }

    // Fase 2bis, "la biblioteca deja de depender de una única LIBRARY_PASSWORD": con sesión iniciada
    // no hace falta pedir la contraseña compartida (ver requireUploadAuth en server.js).
    let pw = getLibraryPw();
    if (!currentUser && !pw) {
      pw = await getUploadPassword();
      if (pw === null) return; // canceló el prompt
    }

    newTapeFileName.textContent = file.name;
    newTapeProgressWrap.classList.add('active');

    function resetUi(msg) {
      newTapeStatus.textContent = msg;
      newTapeProgressWrap.classList.remove('active');
    }

    // --- Fase 2.7 del plan de producción: subida directa a Cloudflare R2 ---------------------------
    // Mismo motivo y mismo camino que en index.html (ver ese archivo para el comentario completo): si
    // el server tiene R2 configurado, el archivo sube DIRECTO al bucket con una URL prefirmada, sin
    // pasar por este server ni por el Cloudflare Tunnel — así se evita el `413 Payload Too Large` de
    // Cloudflare con videos reales. Si /api/uploads/presign responde 404 (sin R2 configurado), se sigue
    // con el flujo clásico de multipart directo a /room/:id/change-video.

    async function requestPresign(pw) {
      const res = await fetch('/api/uploads/presign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-library-password': pw },
        body: JSON.stringify({ filename: file.name, contentType: file.type || 'application/octet-stream' })
      });
      let data;
      try { data = await res.json(); } catch { data = {}; }
      return { httpStatus: res.status, data };
    }

    function putDirectToR2(uploadUrl) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', uploadUrl);
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 100);
            newTapeProgressBar.style.width = pct + '%';
            newTapeStatus.innerHTML = `${cassetteIcon} Subiendo cinta... ${pct}%`;
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new Error(`Cloudflare R2 rechazó la subida (código ${xhr.status}). Si esto persiste, revisá la configuración de CORS del bucket (ver README).`));
        };
        xhr.onerror = () => reject(new Error('No se pudo subir el archivo directo a Cloudflare R2. Revisá tu conexión o la configuración de CORS del bucket (ver README).'));
        xhr.send(file);
      });
    }

    // Reusa /room/:id/change-video-from-upload tal cual — hasta ahora solo servía para reutilizar una
    // cinta ya presente en la biblioteca, pero no necesita saber si la key llegó de ahí o de recién
    // subirla directo a R2.
    async function confirmChangeVideoFromKey(key) {
      const res = await fetch(`/room/${fromRoom}/change-video-from-upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: key, hostToken: roomHostToken })
      });
      let data;
      try { data = await res.json(); } catch { data = { error: 'Respuesta inválida del servidor' }; }
      return { httpStatus: res.status, data };
    }

    async function confirmChangeVideo(key) {
      newTapeStatus.textContent = 'Preparando la sala...';
      const { httpStatus, data } = await confirmChangeVideoFromKey(key);
      if (httpStatus < 200 || httpStatus >= 300 || data.error) {
        resetUi('Error: ' + (data.error || 'no se pudo cambiar la cinta'));
        return;
      }
      newTapeProgressBar.style.width = '100%';
      newTapeStatus.textContent = 'Listo, volviendo a la sala...';
      window.location = `/room/${fromRoom}`;
    }

    async function uploadDirectToR2(pw) {
      newTapeStatus.innerHTML = `${cassetteIcon} Preparando subida...`;
      const { httpStatus, data } = await requestPresign(pw);

      if (httpStatus === 404) return legacyUploadViaServer(pw); // sin R2 configurado

      if (httpStatus === 401 || httpStatus === 429) {

        if (httpStatus === 401) clearLibraryPw(); // la guardada (si había) es incorrecta
        if (httpStatus === 401 && data.attemptsLeft > 0) {
          const nextPw = await getUploadPassword(`Contraseña incorrecta. Te quedan ${data.attemptsLeft} intento${data.attemptsLeft === 1 ? '' : 's'}.`);
          if (nextPw === null) { resetUi('Subida cancelada.'); return; }
          return uploadDirectToR2(nextPw);
        }
        resetUi('Error: ' + (data.error || 'no se pudo preparar la subida'));
        return;
      }
      if (httpStatus < 200 || httpStatus >= 300 || data.error) {
        resetUi('Error: ' + (data.error || 'no se pudo preparar la subida'));
        return;
      }

      try {
        newTapeStatus.innerHTML = `${cassetteIcon} Subiendo cinta... 0%`;
        newTapeProgressBar.style.width = '0%';
        await putDirectToR2(data.uploadUrl);
        newTapeProgressBar.style.width = '100%';
      } catch (err) {
        resetUi(err.message || 'No se pudo subir el archivo. Intenta de nuevo.');
        return;
      }

      setLibraryPw(pw); // correcta: no se vuelve a pedir en esta pestaña
      await confirmChangeVideo(data.key);
    }

    // --- Flujo clásico (modo disco local, sin R2 configurado): multipart directo a change-video, igual
    // que siempre — sigue sujeto al límite de Cloudflare si se comparte por Tunnel (ver Fase 2.7 en
    // docs/PLAN-PRODUCCION.md), limitación conocida de este modo.
    function legacyUploadViaServer(pw) {
      newTapeStatus.innerHTML = `${cassetteIcon} Subiendo cinta... 0%`;
      newTapeProgressBar.style.width = '0%';

      const form = new FormData();
      form.append('video', file);
      form.append('hostToken', roomHostToken);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/room/${fromRoom}/change-video`);
      xhr.setRequestHeader('x-library-password', pw);

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 100);
          newTapeProgressBar.style.width = pct + '%';
          newTapeStatus.innerHTML = `${cassetteIcon} Subiendo cinta... ${pct}%`;
        }
      };
      xhr.onload = async () => {
        let data;
        try { data = JSON.parse(xhr.responseText); } catch { data = { error: 'Respuesta inválida del servidor' }; }

        if (xhr.status === 401 || xhr.status === 429) {

          if (xhr.status === 401) clearLibraryPw(); // la guardada (si había) es incorrecta
          if (xhr.status === 401 && data.attemptsLeft > 0) {
            const nextPw = await getUploadPassword(`Contraseña incorrecta. Te quedan ${data.attemptsLeft} intento${data.attemptsLeft === 1 ? '' : 's'}.`);
            if (nextPw === null) { resetUi('Subida cancelada.'); return; }
            legacyUploadViaServer(nextPw);
            return;
          }
          resetUi('Error: ' + (data.error || 'no se pudo cambiar la cinta'));
          return;
        }

        if (xhr.status < 200 || xhr.status >= 300 || data.error) {
          resetUi('Error: ' + (data.error || 'no se pudo cambiar la cinta'));
          return;
        }
        setLibraryPw(pw); // correcta: no se vuelve a pedir en esta pestaña
        newTapeProgressBar.style.width = '100%';
        newTapeStatus.textContent = 'Listo, volviendo a la sala...';
        window.location = `/room/${fromRoom}`;
      };
      xhr.onerror = () => {
        resetUi('No se pudo subir el archivo. Intenta de nuevo.');
      };
      xhr.send(form);
    }

    uploadDirectToR2(pw);
  });
}

// --- Contador REC decorativo ---
let recSeconds = 0;
const recTimeEl = document.getElementById('recTime');
setInterval(() => {
  recSeconds++;
  const m = String(Math.floor(recSeconds / 60)).padStart(2, '0');
  const s = String(recSeconds % 60).padStart(2, '0');
  recTimeEl.textContent = `${m}:${s}`;
}, 1000);
