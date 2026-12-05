const test = require('node:test');
const assert = require('node:assert/strict');
const { createCipheriv, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { Pool } = require('pg');
const { requireSameOrigin } = require('../lib/adminAuth');
const { isRoomOwner } = require('../lib/hostAuth');
const { runMigrations } = require('../lib/db');
const { makeDriveRepository } = require('../lib/driveRepository');
const { makeDrive, libraryReturnPath } = require('../lib/drive');
const { PICKER_PATH } = require('../lib/androidDrivePicker');
const { readDriveConfig } = require('../lib/driveConfig');
const { hydrateRoom, serializeRoom } = require('../lib/roomStore');
const uploads = require('../lib/uploadReference');

const ALICE = '00000000-0000-0000-0000-000000000001';
const BOB = '00000000-0000-0000-0000-000000000002';
const DRIVE_ID = 'a0000000-0000-0000-0000-000000000001';
const config = { callback: 'http://localhost:3000/admin/drive/callback', key: Buffer.alloc(32, 42), clientId: 'client',
  clientSecret: 'secret', projectNumber: '123', pickerKey: 'key' };

function fixture({ scope = 'openid email https://www.googleapis.com/auth/drive.file', refreshToken = 'private-refresh', emailVerified = true } = {}) {
  let now = 1_000_000;
  const connections = new Map();
  const entries = new Map();
  const revoked = new Set();
  const rooms = new Map();
  const renewals = new Map();
  const changes = [];
  const unavailable = [];
  const providerChecks = [];
  let account = 'alice';
  let revision = 'rev1';
  let fileError;
  const clip = Buffer.alloc(5000);
  clip.writeUInt32BE(24);
  clip.write('ftypisom', 4);

  const entryOwner = (entry) => [...connections.values()].find(({ id }) => id === entry.connection_id)?.owner_user_id;
  const repository = {
    connection: async (ownerId) => ownerId && connections.get(ownerId),
    async playbackConnection(id, ownerId) {
      const connection = connections.get(ownerId);
      return connection?.id === id ? connection : undefined;
    },
    async connect(ownerId, google_account, email, encrypted_refresh_token) {
      const old = connections.get(ownerId);
      if (old && old.google_account !== google_account) {
        for (const [id, entry] of entries) if (entry.connection_id === old.id) entries.delete(id);
      }
      const id = old?.google_account === google_account ? old.id : randomUUID();
      const connection = { id, owner_user_id: ownerId, google_account, email, encrypted_refresh_token, status: 'connected' };
      connections.set(ownerId, connection);
      return connection;
    },
    async setStatus(current, status) {
      if (connections.get(current.owner_user_id)?.encrypted_refresh_token !== current.encrypted_refresh_token) return { rowCount: 0 };
      connections.set(current.owner_user_id, { ...current, status, encrypted_refresh_token: null });
      return { rowCount: 1 };
    },
    async save(connection_id, file) {
      const old = await this.byFile(connection_id, file.id);
      const entry = { id: old?.id || randomUUID(), connection_id, google_file_id: file.id, title: file.title, size: file.size,
        mime_type: file.mimeType, revision: file.revision, availability: 'available', added_at: new Date(now), checked_at: new Date(now),
        duration_ms: file.durationMs, has_thumbnail: file.hasThumbnail };
      entries.set(entry.id, entry);
      return entry;
    },
    async refreshMetadata(entry, file) {
      entries.set(entry.id, { ...entry, title: file.title, duration_ms: file.durationMs, has_thumbnail: file.hasThumbnail,
        availability: 'available', checked_at: new Date(now) });
    },
    async mark(entry, availability) {
      entries.set(entry.id, { ...entry, availability, checked_at: new Date(now) });
      return { rowCount: 1 };
    },
    entry: async (id, ownerId) => entries.get(id) && ownerId && (entryOwner(entries.get(id)) === ownerId) ? entries.get(id) : undefined,
    playbackEntry: async (id, ownerId) => entries.get(id) && (entryOwner(entries.get(id)) === ownerId) ? entries.get(id) : undefined,
    byFile: async (connectionId, fileId) => [...entries.values()].find((entry) => entry.connection_id === connectionId && fileId === entry.google_file_id),
    list: async (ownerId) => [...entries.values()].filter((entry) => ownerId && entryOwner(entry) === ownerId),
    async remove(id, ownerId) { if (await this.entry(id, ownerId)) entries.delete(id); },
  };
  const drive = makeDrive({ config, repository, now: () => now, countRooms: (owner) => rooms.get(owner) || 0,
    onFileUnavailable: (id, reason) => changes.push([id, reason]),
    onConnectionUnavailable: (owner) => unavailable.push(owner),
    async fetchImpl(value, options) {
      const url = new URL(value);
      if (url.hostname === 'oauth2.googleapis.com') {
        const refreshing = options.body.get('grant_type') === 'refresh_token';
        const googleUser = refreshing ? options.body.get('refresh_token').split(':')[1] : options.body.get('code');
        if (refreshing) {
          renewals.set(googleUser, (renewals.get(googleUser) || 0) + 1);
          if (revoked.has(googleUser)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return Response.json({ access_token: 'fixture-access:' + googleUser,
          refresh_token: refreshToken && refreshToken + ':' + googleUser, expires_in: 3600, scope });
      }
      const googleUser = options.headers.Authorization.split(':')[1];
      if (url.hostname === 'openidconnect.googleapis.com') {
        return Response.json({ sub: googleUser, email: googleUser + '@example.test', email_verified: emailVerified });
      }
      if (url.pathname === '/drive/v3/about') return Response.json({ user: { permissionId: `permission-${googleUser}` } });
      if (url.hostname === 'lh3.googleusercontent.com') {
        assert.equal(options.redirect, 'error');
        return new Response('private-thumbnail', { headers: { 'Content-Type': 'image/jpeg' } });
      }
      providerChecks.push([googleUser, url.pathname]);
      if (fileError) return Response.json({ error: { errors: [{ reason: fileError.reason }] } }, { status: fileError.status });
      if (url.searchParams.has('fields')) return Response.json({ name: 'Película de ' + googleUser, size: String(clip.length),
        mimeType: 'video/mp4', capabilities: { canDownload: true }, headRevisionId: revision,
        thumbnailLink: 'https://lh3.googleusercontent.com/private-test', videoMediaMetadata: { durationMillis: '168000' } });
      return new Response(clip.subarray(0, 4100), { status: 206, headers: { 'Content-Range': 'bytes 0-4099/5000' } });
    },
  });
  const stateFor = async (replace = false, ownerId = ALICE) => new URL(await drive.startOAuth({ sessionId: 'session', ownerId,
    roomId: 'abcdef', replace })).searchParams.get('state');
  return { drive, stateFor, async connect(replace, ownerId = ALICE, googleUser = account) {
    await drive.finishOAuth(drive.consumeState(await stateFor(replace, ownerId), 'session', ownerId), googleUser, async () => true);
  }, async seedPilot() {
    const iv = Buffer.alloc(12, 7);
    const cipher = createCipheriv('aes-256-gcm', config.key, iv);
    cipher.setAAD(Buffer.from('pilot'));
    const ciphertext = Buffer.concat([cipher.update(refreshToken + ':pilot'), cipher.final()]);
    const encrypted_refresh_token = [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64url')).join('.');
    connections.set(null, { id: 'pilot-connection', owner_user_id: null, google_account: 'pilot', encrypted_refresh_token, status: 'connected' });
    const entry = await repository.save('pilot-connection', { id: 'pilot-file', title: 'Película del piloto', size: clip.length,
      mimeType: 'video/mp4', revision });
    return { id: entry.id, revision };
  },
    connection: (owner = ALICE) => connections.get(owner), renewals: (googleUser = 'alice') => renewals.get(googleUser) || 0,
    advance: (ms) => { now += ms; }, changes, unavailable, providerChecks,
    setRooms: (value, owner = ALICE) => { rooms.set(owner, value); }, setRevision: (value) => { revision = value; },
    setAccount: (value) => { account = value; }, setError: (value) => { fileError = value; },
    revoke: (googleUser = 'alice') => { revoked.add(googleUser); },
    restore: (googleUser = 'alice') => { revoked.delete(googleUser); } };
}

test('Android liga la autorización renovable a su sesión y conserva las cintas al elegir la misma cuenta', async () => {
  const { drive, connect, advance, connection, setRooms, renewals } = fixture();
  await connect();
  const original = await drive.importFile(ALICE, { fileId: 'existing' });
  const { state, serverClientId } = await drive.startAndroid({ sessionId: 'app', ownerId: ALICE });
  assert.equal(serverClientId, config.clientId);
  assert.equal(drive.consumeState(state, 'other', ALICE, 'android'), null);
  assert.equal(drive.consumeState(state, 'app', ALICE), null);
  const accepted = drive.consumeState(state, 'app', ALICE, 'android');
  assert.equal(drive.consumeState(state, 'app', ALICE, 'android'), null);
  await drive.finishAndroid(accepted, 'alice', async () => true);
  assert.equal((await drive.catalog(ALICE)).items[0].driveId, original.item.driveId);
  advance(3_700_000);
  assert.equal((await drive.resolve(ALICE, original.item.driveId)).id, original.item.driveId);
  assert.equal(renewals(), 1);
  setRooms(1);
  await assert.rejects(drive.startAndroid({ sessionId: 'app', ownerId: ALICE, replace: true }), { code: 'DRIVE_IN_USE' });
  assert.equal(connection().status, 'connected');
});

test('Android importa varios MP4 del Picker de la cuenta enlazada y sirve la miniatura solo a su dueño', async () => {
  const { drive, connect } = fixture();
  await connect();
  await connect(false, BOB, 'bob');
  await assert.rejects(drive.importAndroid(ALICE, { accessToken: 'fixture-access:bob', fileIds: ['other'] }),
    { code: 'DRIVE_DIFFERENT_ACCOUNT' });
  const result = await drive.importAndroid(ALICE, { accessToken: 'fixture-access:alice', fileIds: ['first', 'second', 'first'] });
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.errors, []);
  const [{ item }] = result.items;
  assert.ok(item.hasThumbnail);
  assert.equal(item.durationMs, 168000);
  assert.ok(!JSON.stringify(item).includes('googleusercontent'));
  assert.equal(await drive.thumbnail(BOB, item.driveId), null);
  assert.equal((await drive.thumbnail(ALICE, item.driveId)).data.toString(), 'private-thumbnail');
  await drive.disconnect(ALICE);
  await assert.rejects(drive.thumbnail(ALICE, item.driveId), { code: 'DRIVE_RECONNECT' });
});

test('Drive queda apagado por defecto y valida la configuración y el retorno interno', () => {
  assert.equal(readDriveConfig({}), null);
  assert.throws(() => readDriveConfig({ GOOGLE_DRIVE_ENABLED: '1' }), /DATABASE_URL/);
  assert.equal(libraryReturnPath('//externo.test'), '/library.html');
  assert.equal(libraryReturnPath('ABC123'), '/library.html?fromRoom=abc123');
});

test('OAuth consume state una vez, lo liga a la sesión y coalesce renovaciones', async () => {
  const f = fixture();
  const expired = await f.stateFor();
  f.advance(10 * 60_000);
  assert.equal(f.drive.consumeState(expired, 'session', ALICE), null);
  const state = await f.stateFor();
  assert.equal(f.drive.consumeState(state, 'different', ALICE), null);
  assert.equal(f.drive.consumeState(state, 'session', BOB), null);
  const pending = f.drive.consumeState(state, 'session', ALICE);
  assert.equal(f.drive.consumeState(state, 'session', ALICE), null);
  await f.drive.finishOAuth(pending, 'alice', async () => true);
  assert.doesNotMatch(f.connection().encrypted_refresh_token, /private-refresh/);
  f.advance(3600_000);
  const tokens = await Promise.all([f.drive.picker(ALICE), f.drive.picker(ALICE), f.drive.picker(ALICE)]);
  assert.equal(f.renewals(), 1);
  assert.equal(tokens[0].accessToken, 'fixture-access:alice');
  f.advance(3600_000);
  f.revoke();
  await assert.rejects(f.drive.picker(ALICE), { code: 'DRIVE_RECONNECT' });
  assert.equal((await f.drive.catalog(ALICE)).status, 'reconnect');
});

test('OAuth vuelve a comprobar la sesión antes de guardar la conexión', async () => {
  const f = fixture();
  const state = f.drive.consumeState(await f.stateFor(), 'session', ALICE);
  await assert.rejects(f.drive.finishOAuth(state, 'alice', async () => false), { status: 403 });
  assert.equal((await f.drive.catalog(ALICE)).status, 'disconnected');
});

test('OAuth distingue permiso de Drive, acceso duradero y correo sin verificar', async () => {
  for (const [options, code] of [
    [{ scope: 'openid email' }, 'DRIVE_OAUTH_SCOPE'],
    [{ refreshToken: null }, 'DRIVE_OAUTH_OFFLINE'],
    [{ emailVerified: false }, 'DRIVE_OAUTH_IDENTITY'],
  ]) {
    const f = fixture(options);
    await assert.rejects(() => f.connect(), { code });
    assert.equal((await f.drive.catalog(ALICE)).status, 'disconnected');
  }
});

test('importar es idempotente, el catálogo no expone identificadores de Google y una revisión requiere confirmación', async () => {
  const f = fixture();
  await f.connect();
  const payload = { fileId: 'externo-google', resourceKey: '' };
  const [first, second] = await Promise.all([f.drive.mutate(ALICE, () => f.drive.importFile(ALICE, payload)), f.drive.mutate(ALICE, () => f.drive.importFile(ALICE, payload))]);
  assert.equal(first.added, true);
  assert.equal(second.added, false);
  assert.equal(second.item.driveId, first.item.driveId);
  assert.doesNotMatch(JSON.stringify(await f.drive.catalog(ALICE)), /externo-google|rev1|private-refresh/);
  const driveId = first.item.driveId;
  f.setRevision('rev2');
  await assert.rejects(f.drive.resolveForRoom({ ownerUserId: ALICE, id: driveId, revision: 'rev1' }), { code: 'DRIVE_REVISION_CHANGED' });
  assert.deepEqual(f.changes.at(-1), [driveId, 'changed']);
  let confirmation;
  await assert.rejects(f.drive.importFile(ALICE, payload), (err) => {
    confirmation = err.confirmation;
    return err.code === 'DRIVE_CONFIRM_REVISION' && typeof confirmation === 'string';
  });
  f.setRooms(1);
  await assert.rejects(f.drive.importFile(ALICE, { ...payload, confirmRevision: confirmation }), { code: 'DRIVE_IN_USE' });
  await assert.rejects(f.drive.remove(ALICE, driveId), { code: 'DRIVE_IN_USE' });
  f.setRooms(0);
  assert.equal((await f.drive.importFile(ALICE, { ...payload, confirmRevision: confirmation })).updated, true);
  f.setError({ status: 403, reason: 'userRateLimitExceeded' });
  await assert.rejects(f.drive.resolve(ALICE, driveId), { code: 'DRIVE_TEMPORARY' });
  assert.equal((await f.drive.catalog(ALICE)).items[0].availability, 'available');
  f.setError({ status: 404 });
  await assert.rejects(f.drive.resolve(ALICE, driveId), { code: 'DRIVE_FILE_UNAVAILABLE' });
});

test('la reconexión conserva la cuenta y el cambio explícito de cuenta exige desconectar', async () => {
  const f = fixture();
  await f.connect();
  f.setAccount('account-2');
  await assert.rejects(f.connect(), { code: 'DRIVE_DIFFERENT_ACCOUNT' });
  await assert.rejects(f.connect(true), { status: 409 });
  await f.drive.disconnect(ALICE);
  await f.connect(true);
  assert.equal(f.connection().google_account, 'account-2');
});

test('dos cuentas aíslan el catálogo, los permisos, la renovación y la desconexión', async () => {
  const f = fixture();
  const { drive } = f;
  const pilot = await f.seedPilot();
  await Promise.all([f.connect(false, ALICE, 'alice'), f.connect(false, BOB, 'bob')]);
  const payload = { fileId: 'same-google-id' };
  const [a, b] = await Promise.all([drive.importFile(ALICE, payload), drive.importFile(BOB, payload)]);
  assert.notEqual(a.item.driveId, b.item.driveId);
  assert.equal((await drive.catalog(ALICE)).items[0].driveId, a.item.driveId);
  assert.equal((await drive.catalog(BOB)).items[0].driveId, b.item.driveId);
  assert.deepEqual(await drive.catalog(), { items: [], status: 'sign-in' });
  await Promise.all([drive.mutate(ALICE, async () => {}), drive.mutate(BOB, async () => {})]);
  const before = f.providerChecks.length;
  await assert.rejects(drive.resolve(BOB, a.item.driveId), { code: 'DRIVE_FILE_UNAVAILABLE' });
  await assert.rejects(drive.resolve(ALICE, pilot.id), { code: 'DRIVE_FILE_UNAVAILABLE' });
  await assert.rejects(drive.remove(BOB, a.item.driveId), { code: 'DRIVE_FILE_UNAVAILABLE' });
  await assert.rejects(drive.resolveForRoom({ ownerUserId: ALICE, id: b.item.driveId, revision: 'rev1' }), { code: 'DRIVE_FILE_UNAVAILABLE' });
  await assert.rejects(drive.resolveForRoom({ id: a.item.driveId, revision: 'rev1' }), { code: 'DRIVE_FILE_UNAVAILABLE' });
  assert.equal(f.providerChecks.length, before);
  assert.equal((await drive.resolveForRoom(pilot)).id, pilot.id, 'una sala del piloto conserva su referencia y su cifrado');

  f.advance(3600_000);
  const [alice, bob] = await Promise.all([drive.picker(ALICE), drive.picker(BOB), drive.picker(ALICE), drive.picker(BOB)]);
  assert.equal(alice.accessToken, 'fixture-access:alice');
  assert.equal(bob.accessToken, 'fixture-access:bob');
  assert.equal(f.renewals('alice'), 1);
  assert.equal(f.renewals('bob'), 1);
  f.advance(3600_000);
  f.revoke('alice');
  await assert.rejects(drive.picker(ALICE), { code: 'DRIVE_RECONNECT' });
  assert.deepEqual(f.unavailable, [ALICE]);
  assert.equal((await drive.catalog(ALICE)).status, 'reconnect');
  assert.equal((await drive.picker(BOB)).accessToken, 'fixture-access:bob');

  f.restore();
  await f.connect();
  const referenceA = { ownerUserId: ALICE, id: a.item.driveId, revision: 'rev1' };
  const referenceB = { ownerUserId: BOB, id: b.item.driveId, revision: 'rev1' };
  assert.equal((await drive.resolveForRoom(referenceA)).id, a.item.driveId);
  f.setRooms(1, ALICE);
  await drive.disconnect(ALICE);
  assert.deepEqual(f.unavailable, [ALICE, ALICE]);
  await assert.rejects(drive.resolveForRoom(referenceA), { code: 'DRIVE_RECONNECT' });
  assert.equal((await drive.resolveForRoom(referenceB)).id, b.item.driveId);
  assert.equal((await drive.resolveForRoom(pilot)).id, pilot.id);
  await assert.rejects(f.connect(true), { status: 409 });
  assert.equal((await drive.catalog(ALICE)).items[0].driveId, a.item.driveId, 'desconectar conserva las entradas');
  await f.connect();
  assert.equal((await drive.resolveForRoom(referenceA)).id, a.item.driveId);
});

test('la desconexión descarta un consentimiento pendiente de esa cuenta', async () => {
  const f = fixture();
  const pending = f.drive.consumeState(await f.stateFor(), 'session', ALICE);
  const otherState = await f.stateFor(false, BOB);
  await f.drive.disconnect(ALICE);
  await assert.rejects(f.drive.finishOAuth(pending, 'alice', async () => true), { code: 'DRIVE_RECONNECT' });
  assert.ok(f.drive.consumeState(otherState, 'session', BOB));
});

test('rutas de biblioteca: IDs ajenos y del piloto no sirven para crear, cambiar ni quitar cintas', async (t) => {
  const f = fixture();
  const { drive } = f;
  const pilot = await f.seedPilot();
  await Promise.all([f.connect(false, ALICE, 'alice'), f.connect(false, BOB, 'bob')]);
  const alice = (await drive.importFile(ALICE, { fileId: 'alice' })).item;
  const bob = (await drive.importFile(BOB, { fileId: 'bob' })).item;
  const app = express();
  const rooms = Object.create(null);
  const serverCode = readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const section = (from, to) => serverCode.slice(serverCode.indexOf(from), serverCode.indexOf(to, serverCode.indexOf(from)));
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { userId: req.get('test-user') };
    next();
  });
  vm.runInNewContext([
    section('function handleDrive(', "app.post('/api/room/:id/playback'"),
    section('async function withLibraryVideo(', "app.post('/room/:id/change-video',"),
    section("app.post('/room/:id/change-video-from-upload'", "app.post('/room/:id/upload-subtitle'"),
    section("app.get('/api/library'", "app.delete('/api/uploads/:filename'"),
  ].join('\n'), {
    app, rooms, drive, PICKER_PATH, DriveError: require('../lib/drive').DriveError, defaultVideoSource: 'local',
    requireAccountToCreateRoom: (_req, _res, next) => next(),
    requireUploadAuth: (_req, _res, next) => next(), requireLibraryAuth: (_req, _res, next) => next(),
    requireSameOrigin, isRoomOwner,
    db: { findUserById: async (id) => [ALICE, BOB].includes(id) ? { id } : null },
    r2: { isR2Enabled: () => true },
    listUploadedVideos: async (source) => [{ filename: source + '.mp4', mtime: 0 }],
    isValidUploadReference: async (filename, source) => filename === source + '.mp4',
    rejectIfInvalidExistingVideo: async () => ({ valid: true }),
    videoUrlForExistingFile: (filename, source) => source === 'local' ? '/uploads/' + filename : 'https://r2.example.test/' + filename,
    makeRoomId: () => 'abcdef',
    makeRoom: async (videoFile, password, ownerUserId) => ({ videoFile, password, ownerUserId, hostToken: 'fixture-host',
      videoVersion: 0, subtitleFile: '/uploads/fixture.vtt', chatHistory: [], userNames: new Map() }),
    roomStore: { async saveRoom() {} }, pushChatHistory: (room, message) => room.chatHistory.push(message),
    roomVideoTitle: (room) => room.driveVideo?.title || room.videoFile,
    drivePlayback: { revokeRoom() {} }, io: { to: () => ({ emit() {} }), sockets: { sockets: new Map() } },
    reportHttpError: assert.fail, logger: { error: assert.fail, warn: assert.fail },
  });
  const server = await new Promise((resolve) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (route, userId, method = 'GET', body) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(userId && { 'test-user': userId }) },
  });
  for (const [owner, mine] of [[ALICE, alice], [BOB, bob], [undefined, null]]) {
    const response = await request('/api/library', owner);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const catalog = await response.json();
    assert.deepEqual(catalog.items.filter(({ source }) => source === 'drive').map(({ driveId }) => driveId), mine ? [mine.driveId] : []);
    assert.deepEqual(catalog.items.filter(({ source }) => source !== 'drive').map(({ source }) => source).sort(), ['local', 'r2']);
  }
  const create = '/create-room-from-upload';
  const change = '/room/abcdef/change-video-from-upload';
  assert.equal((await request(create, undefined, 'POST', alice)).status, 403);
  for (const driveId of [bob.driveId, pilot.id]) assert.equal((await request(create, ALICE, 'POST', { driveId })).status, 409);
  assert.equal((await request(create, ALICE, 'POST', { ...alice, password: 'fixture-password' })).status, 200);
  assert.equal(rooms.abcdef.ownerUserId, ALICE);
  assert.equal(rooms.abcdef.driveVideo.ownerUserId, ALICE);
  assert.equal(rooms.abcdef.password, 'fixture-password');
  assert.equal((await request(change, BOB, 'POST', { driveId: bob.driveId, hostToken: 'fixture-host' })).status, 403);
  assert.equal((await request(change, ALICE, 'POST', { driveId: bob.driveId })).status, 409);
  assert.equal((await request(change, ALICE, 'POST', { driveId: pilot.id })).status, 409);
  assert.equal(rooms.abcdef.videoVersion, 0);
  assert.equal((await request(change, ALICE, 'POST', { driveId: alice.driveId })).status, 200);
  assert.equal(rooms.abcdef.videoVersion, 1);
  assert.equal(rooms.abcdef.subtitleFile, '/uploads/fixture.vtt');
  for (const [source, url] of [['r2', 'https://r2.example.test/r2.mp4'], ['local', '/uploads/local.mp4']]) {
    assert.equal((await request(change, ALICE, 'POST', { source, filename: source + '.mp4' })).status, 200);
    assert.equal(rooms.abcdef.videoFile, url);
    assert.equal(rooms.abcdef.driveVideo, null);
    assert.equal(rooms.abcdef.subtitleFile, '/uploads/fixture.vtt');
  }
  assert.equal((await request(change, ALICE, 'POST', { driveId: alice.driveId })).status, 200);
  assert.equal(rooms.abcdef.videoVersion, 4);
  assert.equal(rooms.abcdef.subtitleFile, '/uploads/fixture.vtt');
  assert.equal((await request(`/api/drive/items/${alice.driveId}`, BOB, 'DELETE')).status, 409);
  assert.equal((await request(`/api/drive/items/${alice.driveId}`, undefined, 'DELETE')).status, 401);
  assert.equal((await request(`/api/drive/items/${bob.driveId}`, BOB, 'DELETE')).status, 200);
});

test('la sala antigua conserva videoFile y la sala Drive se restaura con clave interna y versión', async () => {
  const old = { videoFile: '/uploads/legacy.mp4', subtitleFile: '/uploads/legacy.vtt', videoPosition: { time: 23, paused: false } };
  const hydrated = hydrateRoom(old);
  assert.equal(hydrated.videoFile, old.videoFile);
  assert.equal(hydrated.videoVersion, 0);
  const room = { ...hydrated, videoFile: null, driveVideo: { id: DRIVE_ID, ownerUserId: ALICE, title: 'Película', revision: 'rev1' }, videoVersion: 2 };
  const restored = hydrateRoom(JSON.parse(serializeRoom(room)));
  assert.deepEqual(restored.driveVideo, room.driveVideo);
  assert.equal(restored.videoVersion, 2);
  assert.equal(restored.subtitleFile, old.subtitleFile);
  assert.deepEqual(restored.videoPosition, old.videoPosition);
  const r2 = { isR2Enabled: () => true, objectExists: () => assert.fail('No se consulta R2 por una cinta local') };
  assert.equal(await uploads.isValidUploadReference('local.mp4', { source: 'local', r2, uploadDir: '.', fs: { existsSync: () => true } }), true);
});

const postgresUrl = process.env.MOVIENIGHT_TEST_DB_URL;
test('PostgreSQL real migra la conexión compartida y conserva las referencias del piloto', {
  skip: !postgresUrl && 'Requiere MOVIENIGHT_TEST_DB_URL de una base desechable.',
}, async () => {
  const schema = 'drive_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: postgresUrl });
  const pool = new Pool({ connectionString: postgresUrl, options: `-c search_path=${schema},public` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    // Esquema del piloto con una fila existente y referencias de salas guardadas.
    await pool.query(`CREATE TABLE drive_connection (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), singleton BOOLEAN NOT NULL UNIQUE DEFAULT TRUE CHECK (singleton),
      google_account TEXT NOT NULL, email TEXT NOT NULL, encrypted_refresh_token TEXT, status TEXT NOT NULL
    )`);
    await pool.query(`CREATE TABLE drive_catalog (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), connection_id UUID NOT NULL REFERENCES drive_connection(id) ON DELETE CASCADE,
      google_file_id TEXT NOT NULL, resource_key TEXT, title TEXT NOT NULL, size BIGINT NOT NULL, mime_type TEXT NOT NULL,
      revision TEXT NOT NULL, availability TEXT NOT NULL DEFAULT 'available', checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      added_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (connection_id, google_file_id)
    )`);
    const { rows: [pilot] } = await pool.query(`INSERT INTO drive_connection (google_account, email, encrypted_refresh_token, status)
      VALUES ('pilot', 'pilot@example.test', 'fixture-ciphertext', 'connected') RETURNING id`);
    await pool.query(`INSERT INTO drive_catalog (id, connection_id, google_file_id, title, size, mime_type, revision)
      VALUES ($1, $2, 'pilot-file', 'Piloto', 5000, 'video/mp4', 'rev1')`, [DRIVE_ID, pilot.id]);
    await runMigrations(pool);
    await runMigrations(pool);
    await pool.query(`INSERT INTO users (id, email, password_hash)
      VALUES ($1, 'alice@example.test', 'fixture-hash'), ($2, 'bob@example.test', 'fixture-hash')`, [ALICE, BOB]);
    const repository = makeDriveRepository(() => pool);
    const [alice, bob] = await Promise.all([
      repository.connect(ALICE, 'alice', 'alice@example.test', 'fixture-a'),
      repository.connect(BOB, 'bob', 'bob@example.test', 'fixture-b'),
    ]);
    assert.equal((await repository.playbackConnection(pilot.id, null)).encrypted_refresh_token, 'fixture-ciphertext');
    assert.equal((await repository.playbackEntry(DRIVE_ID, null)).connection_id, pilot.id);
    assert.equal(await repository.entry(DRIVE_ID, ALICE), undefined);
    assert.deepEqual(await repository.list(ALICE), []);
    assert.deepEqual(await repository.list(BOB), []);
    const fixtureFile = { id: 'common-id', resourceKey: null, title: 'Privado', size: 5000, mimeType: 'video/mp4', revision: 'rev1' };
    const a = await repository.save(alice.id, fixtureFile);
    const b = await repository.save(bob.id, fixtureFile);
    assert.notEqual(a.id, b.id);
    assert.equal(await repository.entry(a.id, BOB), undefined);
    assert.equal(await repository.playbackEntry(a.id, null), undefined);
    assert.equal((await repository.remove(a.id, BOB)).rowCount, 0);
    assert.equal((await repository.list(ALICE))[0].id, a.id);

    await repository.setStatus(alice, 'disconnected');
    const reconnected = await repository.connect(ALICE, 'alice', 'alice@example.test', 'fixture-reconnected');
    assert.equal(reconnected.id, alice.id);
    assert.equal((await repository.list(ALICE))[0].id, a.id);
    assert.equal((await repository.setStatus(alice, 'reconnect')).rowCount, 0);
    await repository.connect(ALICE, 'alice-new', 'alice-new@example.test', 'fixture-new');
    assert.deepEqual(await repository.list(ALICE), []);
    assert.equal((await repository.list(BOB))[0].id, b.id);
    assert.equal((await repository.playbackEntry(DRIVE_ID, null)).id, DRIVE_ID);
  } finally {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  }
});
