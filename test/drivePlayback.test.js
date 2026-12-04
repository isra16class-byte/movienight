const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { makeDrivePlayback, parseRange } = require('../lib/drivePlayback');

test('los rangos de Drive aceptan inicio, sufijo y fin abierto, y rechazan combinaciones inválidas', () => {
  assert.equal(parseRange(undefined, 25), null);
  assert.deepEqual(parseRange('bytes=0-1', 25), { start: 0, end: 1 });
  assert.deepEqual(parseRange('bytes=4-', 25), { start: 4, end: 24 });
  assert.deepEqual(parseRange('bytes=-4', 25), { start: 21, end: 24 });
  assert.deepEqual(parseRange('bytes=-45', 25), { start: 0, end: 24 });
  assert.deepEqual(parseRange('bytes=5-99', 25), { start: 5, end: 24 });
  for (const value of ['bytes=-0', 'bytes=-', 'bytes=1-0', 'bytes=25-', 'bytes=1-2,4-5', 'items=0-1']) {
    assert.equal(parseRange(value, 25), false, value);
  }
});

async function fixture(t) {
  const roomId = 'abcdef';
  let now = 5000;
  const rooms = { [roomId]: { driveVideo: { id: 'local-uuid', revision: 'rev1' }, videoVersion: 1, userNames: new Map() } };
  const file = Buffer.from('abcdefghijklmnopqrstuvwxyz');
  const entry = { size: file.length, mime_type: 'video/mp4' };
  let upstream;
  let resolveCalls = 0;
  const drive = {
    async resolveForRoom(reference) { assert.equal(reference, rooms[roomId].driveVideo); resolveCalls++; return entry; },
    async media(_entry, _ownerId, range, signal) {
      if (upstream) return upstream(range, signal);
      if (!range) return new Response(file);
      const [, first, last] = /bytes=(\d+)-(\d+)/.exec(range);
      return new Response(file.subarray(Number(first), Number(last) + 1), { status: 206,
        headers: { 'Content-Range': `bytes ${first}-${last}/${file.length}` } });
    },
  };
  const playback = makeDrivePlayback({ drive, rooms, logger: { debug() {} }, secure: true, now: () => now });
  const app = express();
  app.use(express.json());
  app.post('/room/:id/playback', playback.exchange);
  app.get('/api/room/:id/media/:playbackId', playback.media);
  const server = await new Promise((resolve) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  function socket(id, admitted = true) {
    if (admitted) rooms[roomId].userNames.set(id, 'Espectador');
    const events = [];
    return { id, connected: true, rooms: new Set([roomId]), events, emit: (...event) => events.push(event) };
  }
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
  const exchange = (body) => request(`/room/${roomId}/playback`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  async function permit(s) {
    playback.offer(s, roomId, rooms[roomId]);
    const ticket = s.events.at(-1)[1];
    const response = await exchange(ticket);
    assert.equal(response.status, 200);
    const { url } = await response.json();
    const cookie = response.headers.get('set-cookie');
    assert(cookie.includes(`Path=${url};`) && cookie.includes('HttpOnly') && cookie.includes('Secure') && cookie.includes('SameSite=Lax'));
    return { url, cookie: cookie.split(';')[0], ticket };
  }
  return { rooms, roomId, playback, permit, socket, request, exchange, resolveCalls: () => resolveCalls, advance: (ms) => { now += ms; },
    setUpstream: (fn) => { upstream = fn; } };
}

test('reproducción privada: admisión, vencimiento, canje único, pestañas separadas y revocación', async (t) => {
  const f = await fixture(t);
  const denied = f.socket('invitado-no-admitido', false);
  f.playback.offer(denied, f.roomId, f.rooms[f.roomId]);
  assert.deepEqual(denied.events, []);
  const a = f.socket('primera');
  f.playback.offer(a, f.roomId, f.rooms[f.roomId]);
  const expired = a.events.at(-1)[1];
  f.advance(30_001);
  assert.equal((await f.exchange(expired)).status, 403);
  const first = await f.permit(a);
  const second = await f.permit(f.socket('segunda'));
  assert.notEqual(first.url, second.url);
  assert.equal((await f.exchange(first.ticket)).status, 403);
  assert.equal((await f.request(first.url)).status, 403);
  assert.equal((await f.request(first.url, { headers: { Cookie: second.cookie } })).status, 403);
  assert.equal(f.resolveCalls(), 0, 'Drive no recibe peticiones sin autorización');
  f.playback.revokeSocket(a.id);
  assert.equal((await f.request(first.url, { headers: { Cookie: first.cookie } })).status, 403);
  assert.equal(await (await f.request(second.url, { headers: { Cookie: second.cookie } })).text(), 'abcdefghijklmnopqrstuvwxyz');
  f.rooms[f.roomId].videoVersion++;
  assert.equal((await f.request(second.url, { headers: { Cookie: second.cookie } })).status, 403);
});

test('reproducción privada: un tramo válido pasa con no-store y uno desalineado se rechaza', async (t) => {
  const f = await fixture(t);
  const { url, cookie } = await f.permit(f.socket('s'));
  const request = (range, method = 'GET') => f.request(url, { method, headers: { Cookie: cookie, Range: range } });
  const head = await request('bytes=2-', 'HEAD');
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), '24');
  assert.equal(await head.text(), '');
  const short = await request('bytes=-4');
  assert.equal(short.status, 206);
  assert.equal(short.headers.get('content-range'), 'bytes 22-25/26');
  assert.equal(short.headers.get('cache-control'), 'private, no-store');
  assert.equal(await short.text(), 'wxyz');
  const invalid = await request('bytes=26-');
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */26');
  f.setUpstream(() => new Response('abcd', { status: 206, headers: { 'Content-Range': 'bytes 0-3/26' } }));
  assert.equal((await request('bytes=-4')).status, 502);
});

test('invalidar una conexión retira permisos y tickets, volver a entrar emite otro acceso', async (t) => {
  const f = await fixture(t);
  const guest = f.socket('primera-conexion');
  const first = await f.permit(guest);
  const pending = f.socket('pendiente');
  f.playback.offer(pending, f.roomId, f.rooms[f.roomId]);
  f.playback.invalidate(f.roomId, 'unavailable', true);
  assert.equal(guest.events.at(-1)[0], 'drive-playback-error');
  assert.equal((await f.exchange(pending.events.at(-1)[1])).status, 403);
  assert.equal((await f.request(first.url, { headers: { Cookie: first.cookie } })).status, 403);
  const returned = await f.permit(f.socket('reconexion'));
  const fresh = await f.request(returned.url, { headers: { Cookie: returned.cookie, Range: 'bytes=0-2' } });
  assert.equal(await fresh.text(), 'abc');
  f.rooms[f.roomId].driveVideo = { id: 'otra-cinta', revision: 'rev1' };
  assert.equal((await f.request(returned.url, { headers: { Cookie: returned.cookie } })).status, 403);
});

test('revocar la sala corta una transferencia en curso y cancela el upstream', async (t) => {
  const f = await fixture(t);
  const { url, cookie } = await f.permit(f.socket('s'));
  let aborted = false;
  f.setUpstream((_range, signal) => {
    signal.addEventListener('abort', () => { aborted = true; });
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('abc')); } }));
  });
  const response = await f.request(url, { headers: { Cookie: cookie } });
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'abc');
  f.playback.revokeRoom(f.roomId);
  await assert.rejects(reader.read());
  assert.equal(aborted, true);
});
