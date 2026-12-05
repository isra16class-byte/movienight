const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { SNIFF_BYTES, isValidVideoBuffer } = require('./fileValidation');

const FILES_URL = 'https://www.googleapis.com/drive/v3/files/';
const ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const TEMPORARY = 'Drive no responde por ahora. Intenta de nuevo.';
const MISSING = 'Este video ya no está disponible en Drive.';
const CHANGED = 'El archivo cambió en Drive. Confirma la nueva versión desde Mi Drive.';
const FILE_ID = /^[\w-]{1,200}$/;
const CATALOG_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MAX_THUMBNAIL_BYTES = 512 * 1024;
const random = () => crypto.randomBytes(32).toString('base64url');

class DriveError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const temporaryError = () => new DriveError(503, TEMPORARY, 'DRIVE_TEMPORARY');
const fileUnavailable = () => new DriveError(409, MISSING, 'DRIVE_FILE_UNAVAILABLE');
const revisionChanged = () => new DriveError(409, CHANGED, 'DRIVE_REVISION_CHANGED');
const reconnectError = () => new DriveError(503, 'Vuelve a conectar Google Drive desde Mi Drive.', 'DRIVE_RECONNECT');

function tokenIdentity(connection) {
  // El cifrado del piloto usaba solo la identidad de Google.
  return connection.owner_user_id ? `${connection.owner_user_id}/${connection.google_account}` : connection.google_account;
}

function encryptRefreshToken(token, key, account) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(account));
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}

function decryptRefreshToken(value, key, account) {
  const [iv, tag, encrypted] = value.split('.').map((part) => Buffer.from(part, 'base64url'));
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(account));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(encrypted), cipher.final()]).toString('utf8');
}

function libraryReturnPath(roomId) {
  return typeof roomId === 'string' && /^[a-f\d]{6}$/i.test(roomId)
    ? `/library.html?fromRoom=${roomId.toLowerCase()}` : '/library.html';
}

function publicEntry(entry) {
  const durationMs = Number(entry.duration_ms);
  return { driveId: entry.id, source: 'drive', displayName: entry.title, size: Number(entry.size), mtime: entry.added_at,
    availability: entry.availability, durationMs: Number.isSafeInteger(durationMs) && durationMs > 0 ? durationMs : null,
    hasThumbnail: entry.has_thumbnail === true };
}

function makeDrive({ config, repository, countRooms, onFileUnavailable, onConnectionUnavailable, fetchImpl = fetch, now = Date.now }) {
  const states = new Map();
  const mutations = new Map();
  const tokens = new Map();
  const renewals = new Map();
  const catalogRefresh = new Map();
  const checksInFlight = new Map();

  function mutate(ownerId, action) {
    const result = (mutations.get(ownerId) || Promise.resolve()).then(action);
    const tail = result.catch(() => {});
    mutations.set(ownerId, tail);
    void tail.then(() => {
      if (mutations.get(ownerId) === tail) mutations.delete(ownerId);
    });
    return result;
  }

  async function request(url, options = {}) {
    const { signal, ...rest } = options;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 8000);
    try {
      return await fetchImpl(url, { ...rest, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal });
    } catch {
      throw temporaryError();
    } finally {
      clearTimeout(timer);
    }
  }

  async function tokenRequest(params) {
    const response = await request(TOKEN_URL, { method: 'POST', body: new URLSearchParams({
      ...params, client_id: config.clientId, client_secret: config.clientSecret,
    }), signal: AbortSignal.timeout(8000) });
    const payload = await response.json().catch(() => ({}));
    if (payload.error === 'invalid_grant') throw reconnectError();
    if (!response.ok || !payload.access_token || !Number.isFinite(payload.expires_in)) throw temporaryError();
    return payload;
  }

  function rememberToken(connection, payload) {
    const expiry = now() + payload.expires_in * 1000;
    for (const [id, token] of tokens) {
      if (token.expiry <= now()) tokens.delete(id);
    }
    tokens.set(connection.id, { encrypted: connection.encrypted_refresh_token, value: payload.access_token, expiry });
    return payload.access_token;
  }

  async function invalidateConnection(connection) {
    if (tokens.get(connection.id)?.encrypted === connection.encrypted_refresh_token) tokens.delete(connection.id);
    const result = await repository.setStatus(connection, 'reconnect');
    if (result.rowCount) onConnectionUnavailable?.(connection.owner_user_id ?? null);
  }

  async function accessToken(connection, minLifetime = 60_000) {
    if (connection?.status !== 'connected' || !connection.encrypted_refresh_token) throw reconnectError();
    const encrypted = connection.encrypted_refresh_token;
    const cached = tokens.get(connection.id);
    if (cached?.encrypted === encrypted && cached.expiry - now() > minLifetime) return cached.value;
    if (renewals.has(encrypted)) return renewals.get(encrypted);
    const pending = (async () => {
      let payload;
      try {
        const refreshToken = decryptRefreshToken(encrypted, config.key, tokenIdentity(connection));
        payload = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
      } catch (err) {
        if (err instanceof DriveError && err.code !== 'DRIVE_RECONNECT') throw err;
        await invalidateConnection(connection);
        throw reconnectError();
      }
      const current = await repository.playbackConnection(connection.id, connection.owner_user_id ?? null);
      if (current?.encrypted_refresh_token !== encrypted) throw reconnectError();
      return rememberToken(connection, payload);
    })();
    renewals.set(encrypted, pending);
    try { return await pending; } finally { renewals.delete(encrypted); }
  }

  function forgetStates(ownerId) {
    for (const [state, value] of states) {
      if (value.expiry <= now() || value.ownerId === ownerId) {
        value.cancelled = true;
        states.delete(state);
      }
    }
  }

  async function beginAuthorization({ sessionId, ownerId, replace }, kind, extra = {}) {
    const connection = await repository.connection(ownerId);
    forgetStates(ownerId);
    if (states.size >= 256) throw temporaryError();
    if (replace && (connection?.status !== 'disconnected' || countRooms(ownerId))) {
      throw new DriveError(409, 'Desconecta Mi Drive y cambia o cierra tus salas que lo usan antes de cambiar de cuenta.');
    }
    const state = random();
    states.set(state, { sessionId, ownerId, kind, ...extra, replaceId: replace ? connection.id : null, expiry: now() + 10 * 60_000 });
    return state;
  }

  async function startOAuth({ sessionId, ownerId, roomId, replace }) {
    const verifier = random();
    const state = await beginAuthorization({ sessionId, ownerId, replace }, 'web', { destination: libraryReturnPath(roomId), verifier });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.callback, response_type: 'code',
      scope: `openid email ${SCOPE}`, state, access_type: 'offline', prompt: 'consent select_account',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    return url.href;
  }

  function consumeState(key, sessionId, ownerId, kind = 'web') {
    const state = states.get(key);
    if (!state || state.used || state.kind !== kind || state.expiry <= now() || state.sessionId !== sessionId || state.ownerId !== ownerId) return null;
    state.used = true;
    return state;
  }

  async function finishOAuth(state, code, stillSignedIn) {
    return finishAuthorization(state, { code, redirect_uri: config.callback, code_verifier: state.verifier }, stillSignedIn);
  }

  async function startAndroid(session) {
    if (session.replace) {
      const connection = await repository.connection(session.ownerId);
      if (!connection || countRooms(session.ownerId)) {
        throw new DriveError(409, 'Cambia o cierra las salas que usan Mi Drive antes de cambiar de cuenta.', 'DRIVE_IN_USE');
      }
      if (connection.status !== 'disconnected') await disconnect(session.ownerId);
    }
    return { state: await beginAuthorization(session, 'android'), serverClientId: config.clientId };
  }

  async function finishAndroid(state, code, stillSignedIn) {
    return finishAuthorization(state, { code, redirect_uri: '' }, stillSignedIn);
  }

  async function finishAuthorization(state, exchange, stillSignedIn) {
    const payload = await tokenRequest({ grant_type: 'authorization_code', ...exchange });
    if (typeof payload.scope !== 'string' || !payload.scope.split(/\s+/).includes(SCOPE)) {
      throw new DriveError(403, 'Falta el permiso de Google Drive.', 'DRIVE_OAUTH_SCOPE');
    }
    if (!payload.refresh_token && state.kind === 'web') {
      throw new DriveError(422, 'Google no concedió acceso para mantener la conexión.', 'DRIVE_OAUTH_OFFLINE');
    }
    const response = await request('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${payload.access_token}` }, signal: AbortSignal.timeout(8000),
    });
    const identity = await response.json().catch(() => ({}));
    if (!response.ok || !identity.sub || !identity.email || identity.email_verified !== true) {
      throw new DriveError(422, 'Google no confirmó la identidad y el correo de la cuenta.', 'DRIVE_OAUTH_IDENTITY');
    }
    const { ownerId } = state;
    await mutate(ownerId, async () => {
      if (state.cancelled || state.expiry <= now() || !(await stillSignedIn())) {
        throw new DriveError(403, 'La sesión para conectar Google Drive venció.', 'DRIVE_RECONNECT');
      }
      const current = await repository.connection(ownerId);
      if (current && current.google_account !== identity.sub
        && (!state.replaceId || state.replaceId !== current.id || current.status !== 'disconnected' || countRooms(ownerId))) {
        throw new DriveError(409, 'Se seleccionó una cuenta de Google distinta.', 'DRIVE_DIFFERENT_ACCOUNT');
      }
      if (!payload.refresh_token) {
        if (current?.status === 'connected' && current.google_account === identity.sub && current.encrypted_refresh_token) return;
        throw new DriveError(422, 'Google no concedió acceso para mantener la conexión.', 'DRIVE_OAUTH_OFFLINE');
      }
      const encrypted = encryptRefreshToken(payload.refresh_token, config.key, tokenIdentity({ owner_user_id: ownerId, google_account: identity.sub }));
      const connection = await repository.connect(ownerId, identity.sub, identity.email, encrypted);
      if (current) tokens.delete(current.id);
      rememberToken(connection, payload);
      catalogRefresh.delete(ownerId);
    });
  }

  function status(ownerId, connection) {
    return { status: connection?.status || 'disconnected', email: connection?.email, roomCount: countRooms(ownerId), androidPicker: true };
  }

  async function disconnect(ownerId) {
    forgetStates(ownerId);
    const connection = await repository.connection(ownerId);
    if (!connection) return;
    const result = await repository.setStatus(connection, 'disconnected');
    // Una renovación puede marcar el permiso como vencido mientras se desconecta.
    if (!result.rowCount) {
      const current = await repository.connection(ownerId);
      if (current?.id === connection.id && current.status === 'reconnect') await repository.setStatus(current, 'disconnected');
    }
    tokens.delete(connection.id);
    catalogRefresh.delete(ownerId);
    onConnectionUnavailable?.(ownerId);
  }

  async function driveRequest(connection, file, query, range, signal) {
    const url = new URL(encodeURIComponent(file.google_file_id), FILES_URL);
    url.search = new URLSearchParams({ supportsAllDrives: 'true', ...query });
    for (let attempt = 0; attempt < 2; attempt++) {
      const access = await accessToken(connection);
      const headers = { Authorization: `Bearer ${access}`, 'Accept-Encoding': 'identity' };
      if (range) headers.Range = range;
      if (file.resource_key) headers['X-Goog-Drive-Resource-Keys'] = `${file.google_file_id}/${file.resource_key}`;
      let response;
      try { response = await request(url, { headers, signal }); } catch (err) {
        if (attempt > 0 || signal?.aborted) throw err;
        await delay(250, undefined, { signal });
        continue;
      }
      if (response.ok) return response;
      if (response.status === 401) {
        await response.body?.cancel();
        if (tokens.get(connection.id)?.value === access) tokens.delete(connection.id);
        continue;
      }
      if ([403, 404].includes(response.status)) {
        const payload = await response.json().catch(() => ({}));
        const reasons = payload.error?.errors;
        if (!Array.isArray(reasons) || !reasons.some(({ reason }) => /rateLimit|quota|limitExceeded|backendError/i.test(reason))) throw fileUnavailable();
      } else {
        await response.body?.cancel();
      }
      if ((response.status === 429 || response.status >= 500) && attempt === 0 && !signal?.aborted) {
        await delay(250, undefined, { signal });
        continue;
      }
      throw temporaryError();
    }
    await invalidateConnection(connection);
    throw reconnectError();
  }

  async function metadata(connection, file, signal = AbortSignal.timeout(8000)) {
    const fields = 'name,size,mimeType,trashed,capabilities(canDownload),headRevisionId,md5Checksum,resourceKey,hasThumbnail,thumbnailLink,videoMediaMetadata(durationMillis)';
    const response = await driveRequest(connection, file, { fields }, undefined, signal);
    const data = await response.json().catch(() => { throw temporaryError(); });
    if (data.trashed || !data.capabilities?.canDownload) throw fileUnavailable();
    const size = Number(data.size);
    const revision = data.headRevisionId || data.md5Checksum;
    if (!/^video\/mp4$/i.test(data.mimeType) || !Number.isSafeInteger(size) || size <= 0 || !revision || !data.name) {
      throw new DriveError(422, 'Selecciona un archivo MP4 descargable. Para el piloto, usa H.264 y AAC.', 'DRIVE_FORMAT');
    }
    const duration = Number(data.videoMediaMetadata?.durationMillis);
    return { id: file.google_file_id, resourceKey: data.resourceKey || file.resource_key, title: data.name, size, mimeType: 'video/mp4', revision,
      durationMs: Number.isSafeInteger(duration) && duration > 0 ? duration : null,
      hasThumbnail: data.hasThumbnail === true || !!data.thumbnailLink, thumbnailLink: data.thumbnailLink };
  }

  async function mark(entry, unavailable) {
    const result = await repository.mark(entry, unavailable);
    if (unavailable !== 'available' && result.rowCount) onFileUnavailable?.(entry.id, unavailable);
  }

  async function checkEntry(connection, entry, expectedRevision = entry.revision) {
    if (expectedRevision !== entry.revision) throw revisionChanged();
    try {
      const current = await metadata(connection, entry);
      if (entry.revision !== current.revision || Number(entry.size) !== current.size) throw revisionChanged();
      if (entry.availability !== 'available' || now() - +entry.checked_at >= 60_000) await repository.refreshMetadata(entry, current);
      return entry;
    } catch (err) {
      if (err.code === 'DRIVE_REVISION_CHANGED') await mark(entry, 'changed');
      if (['DRIVE_FILE_UNAVAILABLE', 'DRIVE_FORMAT'].includes(err.code)) await mark(entry, 'unavailable');
      throw err;
    }
  }

  async function importFile(ownerId, { fileId, resourceKey, confirmRevision }) {
    if (typeof fileId !== 'string' || !FILE_ID.test(fileId) || (resourceKey != null && resourceKey !== ''
      && (typeof resourceKey !== 'string' || !FILE_ID.test(resourceKey)))) {
      throw new DriveError(400, 'Selección de Google Drive inválida.');
    }
    const connection = await repository.connection(ownerId);
    if (connection?.status !== 'connected') throw reconnectError();
    const existing = await repository.byFile(connection.id, fileId);
    const file = { google_file_id: fileId, resource_key: resourceKey || existing?.resource_key || null };
    const selected = await metadata(connection, file);
    if (existing && existing.revision === selected.revision && Number(existing.size) === selected.size) {
      await repository.refreshMetadata(existing, selected);
      return { item: publicEntry({ ...existing, title: selected.title, availability: 'available',
        duration_ms: selected.durationMs ?? existing.duration_ms, has_thumbnail: selected.hasThumbnail }), added: false };
    }
    const confirmation = crypto.createHash('sha256').update(selected.revision).digest('base64url');
    if (existing && (confirmRevision !== confirmation || countRooms(ownerId, existing.id))) {
      await mark(existing, 'changed');
      if (countRooms(ownerId, existing.id)) throw new DriveError(409, 'Cambia o cierra las salas que usan esta cinta antes de confirmar la versión nueva.', 'DRIVE_IN_USE');
      const error = new DriveError(409, CHANGED, 'DRIVE_CONFIRM_REVISION');
      error.confirmation = confirmation;
      throw error;
    }
    const end = Math.min(selected.size, SNIFF_BYTES) - 1;
    const response = await driveRequest(connection, file, { alt: 'media' }, `bytes=0-${end}`, AbortSignal.timeout(8000));
    if (response.status !== 206 || response.headers.get('content-range') !== `bytes 0-${end}/${selected.size}`) {
      await response.body?.cancel();
      throw temporaryError();
    }
    const reader = response.body.getReader();
    const buffer = Buffer.alloc(end + 1);
    let offset = 0;
    try {
      while (offset < buffer.length) {
        const { done, value } = await reader.read();
        if (done || value.length > buffer.length - offset) throw temporaryError();
        buffer.set(value, offset);
        offset += value.length;
      }
    } finally { await reader.cancel().catch(() => {}); }
    const validation = await isValidVideoBuffer(buffer).catch(() => ({ valid: false }));
    if (!validation.valid || !['mp4', 'm4v'].includes(validation.ext)) {
      throw new DriveError(422, 'El contenido del archivo no es un MP4 válido.', 'DRIVE_FORMAT');
    }
    const verified = await metadata(connection, file);
    if (verified.revision !== selected.revision || verified.size !== selected.size) throw revisionChanged();
    const current = await repository.connection(ownerId);
    if (current?.encrypted_refresh_token !== connection.encrypted_refresh_token) throw reconnectError();
    return { item: publicEntry(await repository.save(connection.id, verified)), added: !existing, updated: !!existing };
  }

  async function resolveEntry(ownerId, id, expectedRevision, forPlayback) {
    const entry = await (forPlayback ? repository.playbackEntry(id, ownerId) : repository.entry(id, ownerId));
    if (!entry) throw fileUnavailable();
    const connection = await repository.playbackConnection(entry.connection_id, ownerId);
    if (connection?.status !== 'connected') throw reconnectError();
    const checked = await checkEntry(connection, entry, expectedRevision);
    const current = await repository.playbackConnection(entry.connection_id, ownerId);
    if (current?.status !== 'connected' || current.encrypted_refresh_token !== connection.encrypted_refresh_token) throw reconnectError();
    return checked;
  }

  async function resolveScoped(ownerId, id, expectedRevision, forPlayback) {
    if (typeof id !== 'string' || !CATALOG_ID.test(id)) throw new DriveError(400, 'Referencia de biblioteca inválida.');
    const key = JSON.stringify([forPlayback, ownerId, id, expectedRevision]);
    if (checksInFlight.has(key)) return checksInFlight.get(key);
    const check = resolveEntry(ownerId, id, expectedRevision, forPlayback);
    checksInFlight.set(key, check);
    try { return await check; } finally { checksInFlight.delete(key); }
  }

  function resolve(ownerId, id) {
    return resolveScoped(ownerId, id, undefined, false);
  }

  function resolveForRoom({ ownerUserId, id, revision }) {
    return resolveScoped(ownerUserId ?? null, id, revision, true);
  }

  async function remove(ownerId, id) {
    if (typeof id !== 'string' || !CATALOG_ID.test(id) || !(await repository.entry(id, ownerId))) throw fileUnavailable();
    if (countRooms(ownerId, id)) throw new DriveError(409, 'Cambia la cinta o cierra las salas que usan este video antes de quitarlo.', 'DRIVE_IN_USE');
    await repository.remove(id, ownerId);
  }

  async function catalog(ownerId) {
    if (!ownerId) return { items: [], status: 'sign-in' };
    const [connection, items] = await Promise.all([repository.connection(ownerId), repository.list(ownerId)]);
    const connected = connection?.status === 'connected';
    const previous = catalogRefresh.get(ownerId);
    if (connected && items.length && (!previous || now() >= previous.until)) {
      for (const [id, refresh] of catalogRefresh) if (now() >= refresh.until) catalogRefresh.delete(id);
      const refresh = { until: now() + 60_000, failed: false };
      catalogRefresh.set(ownerId, refresh);
      void mutate(ownerId, async () => {
        const current = await repository.connection(ownerId);
        if (current?.status !== 'connected' || current.encrypted_refresh_token !== connection.encrypted_refresh_token) return;
        const entries = (await repository.list(ownerId)).sort((a, b) => a.checked_at - b.checked_at).slice(0, 3);
        for (const entry of entries) {
          try { await checkEntry(current, entry); } catch (err) {
            if (!['DRIVE_FILE_UNAVAILABLE', 'DRIVE_FORMAT', 'DRIVE_REVISION_CHANGED'].includes(err.code)) throw err;
          }
        }
      }).catch(() => { refresh.failed = true; });
    }
    const account = status(ownerId, connection);
    return { items: items.map(publicEntry), status: connected ? (previous?.failed && now() < previous.until ? 'error' : 'available') : account.status, account };
  }

  async function media(entry, ownerId, range, signal) {
    const connection = await repository.playbackConnection(entry.connection_id, ownerId);
    if (connection?.status !== 'connected') throw reconnectError();
    return driveRequest(connection, entry, { alt: 'media' }, range, signal);
  }

  async function thumbnail(ownerId, id) {
    if (typeof id !== 'string' || !CATALOG_ID.test(id)) return null;
    const entry = await repository.entry(id, ownerId);
    if (entry?.availability !== 'available') return null;
    const connection = await repository.playbackConnection(entry.connection_id, ownerId);
    if (connection?.status !== 'connected') throw reconnectError();
    const signal = AbortSignal.timeout(8000);
    const file = await metadata(connection, entry, signal);
    if (file.revision !== entry.revision || file.size !== Number(entry.size)) throw revisionChanged();
    const url = URL.parse(file.thumbnailLink || '');
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.port
      || !(/^(?:[a-z0-9-]+\.)*googleusercontent\.com$/.test(url.hostname) || url.hostname === 'drive.google.com')) return null;

    const access = await accessToken(connection);
    const response = await request(url, { headers: { Authorization: `Bearer ${access}` }, signal });
    const type = response.headers.get('content-type');
    if (!response.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(type)
      || Number(response.headers.get('content-length')) > MAX_THUMBNAIL_BYTES || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const buffers = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_THUMBNAIL_BYTES) return null;
      buffers.push(chunk);
    }
    const current = await repository.playbackConnection(entry.connection_id, ownerId);
    if (current?.status !== 'connected' || current.encrypted_refresh_token !== connection.encrypted_refresh_token) throw reconnectError();
    return bytes ? { type, data: Buffer.concat(buffers, bytes) } : null;
  }

  async function drivePermissionId(access) {
    const response = await request(ABOUT_URL, { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(8000) });
    if (response.status === 429 || response.status >= 500) throw temporaryError();
    const { user } = await response.json().catch(() => ({}));
    if (!response.ok || typeof user?.permissionId !== 'string' || !user.permissionId) {
      throw new DriveError(422, 'Google no pudo verificar la cuenta del selector.', 'DRIVE_OAUTH_IDENTITY');
    }
    return user.permissionId;
  }

  async function importAndroid(ownerId, { accessToken: pickerToken, fileIds }) {
    if (typeof pickerToken !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(pickerToken)
      || !Array.isArray(fileIds) || fileIds.length < 1 || fileIds.length > 5
      || fileIds.some((id) => typeof id !== 'string' || !FILE_ID.test(id))) {
      throw new DriveError(400, 'Selección de Google Drive inválida.');
    }
    const connection = await repository.connection(ownerId);
    const accountToken = await accessToken(connection);
    const [connected, selected] = await Promise.all([drivePermissionId(accountToken), drivePermissionId(pickerToken)]);
    if (connected !== selected) throw new DriveError(409, 'Selecciona la cuenta conectada en Mi Drive.', 'DRIVE_DIFFERENT_ACCOUNT');

    const items = [];
    const errors = [];
    for (const fileId of new Set(fileIds)) {
      try {
        items.push(await importFile(ownerId, { fileId }));
      } catch (err) {
        if (!(err instanceof DriveError)) throw err;
        errors.push({ message: err.message, code: err.code });
      }
    }
    return { items, errors };
  }

  async function picker(ownerId) {
    const connection = await repository.connection(ownerId);
    const token = await accessToken(connection, 5 * 60_000);
    return { accessToken: token, appId: config.projectNumber, developerKey: config.pickerKey };
  }

  async function pickerConnection(ownerId) {
    const connection = await repository.connection(ownerId);
    if (connection?.status !== 'connected' || !connection.encrypted_refresh_token) throw reconnectError();
    return connection.encrypted_refresh_token;
  }

  return { mutate, catalog, startOAuth, startAndroid, consumeState, finishOAuth, finishAndroid, disconnect, picker,
    pickerConnection, importFile, importAndroid, resolve, resolveForRoom, remove, media, thumbnail };
}

module.exports = { DriveError, makeDrive, libraryReturnPath };
