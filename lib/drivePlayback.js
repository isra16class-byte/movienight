const { randomBytes, timingSafeEqual } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const COOKIE = 'mn_drive_playback';
const random = () => randomBytes(24).toString('base64url');
const NO_CACHE = 'private, no-store';

function parseRange(header, size) {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return false;
  const [start, end] = match.slice(1).map(Number);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (!match[1]) return end > 0 ? { start: Math.max(0, size - end), end: size - 1 } : false;
  if (start >= size || (match[2] && end < start)) return false;
  return { start, end: match[2] ? Math.min(end, size - 1) : size - 1 };
}

function matchesResponse(response, range, size) {
  const expectedLength = range ? range.end - range.start + 1 : size;
  const responseLength = response.headers.get('content-length');
  return response.status === (range ? 206 : 200)
    && response.headers.get('content-range') === (range ? `bytes ${range.start}-${range.end}/${size}` : null)
    && (!responseLength || responseLength === String(expectedLength))
    && [null, 'identity'].includes(response.headers.get('content-encoding'));
}

function cookieMatches(header, secret) {
  const match = /(?:^|;\s*)mn_drive_playback=([\w-]{32})(?:;|$)/.exec(header || '');
  return !!match && timingSafeEqual(Buffer.from(match[1]), Buffer.from(secret));
}

function makeDrivePlayback({ drive, rooms, secure, logger, now = Date.now }) {
  const offers = new Map();
  const permits = new Map();
  const bySocket = new Map();
  let active = 0;
  const activeByRoom = new Map();
  const watchedFiles = new Map();

  function watchRevision(reference) {
    const key = JSON.stringify([reference.ownerUserId, reference.id, reference.revision]);
    let watch = watchedFiles.get(key);
    if (!watch) {
      const timer = setInterval(() => { void drive.resolveForRoom(reference).catch(() => {}); }, 30_000);
      timer.unref();
      watch = { timer, streams: 0 };
      watchedFiles.set(key, watch);
    }
    watch.streams++;
    return () => {
      if (--watch.streams === 0) {
        clearInterval(watch.timer);
        watchedFiles.delete(key);
      }
    };
  }

  function admitted(socket, roomId, version, reference) {
    const room = rooms[roomId];
    return reference && room?.driveVideo === reference && room.videoVersion === version
      && socket?.connected && room.userNames.has(socket.id) && socket.rooms.has(roomId);
  }

  function revokeSocket(socketId) {
    offers.delete(socketId);
    const permit = bySocket.get(socketId);
    if (!permit) return;
    bySocket.delete(socketId);
    permits.delete(permit.id);
    for (const controller of permit.streams) controller.abort();
  }

  function revokeRoom(roomId) {
    for (const [socketId, offer] of offers) if (offer.roomId === roomId) offers.delete(socketId);
    for (const { socket, roomId: id } of permits.values()) if (id === roomId) revokeSocket(socket.id);
  }

  function invalidate(roomId, reason, revoke = false) {
    for (const permit of permits.values()) {
      if (permit.roomId !== roomId) continue;
      for (const controller of permit.streams) controller.abort();
      permit.socket.emit('drive-playback-error', { videoVersion: permit.version, reason });
    }
    if (revoke) revokeRoom(roomId);
  }

  function offer(socket, roomId, room) {
    if (!admitted(socket, roomId, room.videoVersion, room.driveVideo)) return;
    if (!drive) {
      socket.emit('drive-playback-error', { videoVersion: room.videoVersion, reason: 'unavailable' });
      return;
    }
    const previous = offers.get(socket.id);
    if (previous && previous.expiry > now() && previous.roomId === roomId
      && previous.version === room.videoVersion && previous.reference === room.driveVideo) {
      socket.emit('drive-playback-offer', { socketId: socket.id, ticket: previous.ticket, videoVersion: previous.version });
      return;
    }
    const ticket = random();
    offers.set(socket.id, { socket, ticket, roomId, version: room.videoVersion, reference: room.driveVideo, expiry: now() + 30_000 });
    socket.emit('drive-playback-offer', { socketId: socket.id, ticket, videoVersion: room.videoVersion });
  }

  function exchange(req, res) {
    res.set('Cache-Control', NO_CACHE);
    const { socketId, ticket } = req.body || {};
    const entry = offers.get(socketId);
    if (!entry || ticket !== entry.ticket || entry.roomId !== req.params.id || entry.expiry <= now()
      || !admitted(entry.socket, entry.roomId, entry.version, entry.reference)) return res.sendStatus(403);
    revokeSocket(socketId);
    const id = random();
    const secret = random();
    const permit = { ...entry, id, secret, expiry: now() + 12 * 60 * 60_000, streams: new Set(), requestTimes: [] };
    permits.set(id, permit);
    bySocket.set(socketId, permit);
    const path = `/api/room/${entry.roomId}/media/${id}`;
    res.cookie(COOKIE, secret, { path, maxAge: permit.expiry - now(), httpOnly: true, sameSite: 'lax', secure });
    return res.json({ url: path, videoVersion: entry.version });
  }

  async function media(req, res) {
    res.set({ 'Cache-Control': NO_CACHE, 'Referrer-Policy': 'no-referrer' });
    const permit = permits.get(req.params.playbackId);
    if (!permit || permit.roomId !== req.params.id || permit.expiry <= now() || !cookieMatches(req.get('cookie'), permit.secret)
      || !admitted(permit.socket, permit.roomId, permit.version, permit.reference)) return res.sendStatus(403);
    permit.requestTimes = permit.requestTimes.filter((time) => now() - time < 60_000);
    if (active >= 24 || (activeByRoom.get(permit.roomId) || 0) >= 12 || permit.streams.size >= 4 || permit.requestTimes.length >= 180) {
      return res.set('Retry-After', '2').sendStatus(429);
    }
    permit.requestTimes.push(now());
    const controller = new AbortController();
    permit.streams.add(controller);
    active++;
    activeByRoom.set(permit.roomId, (activeByRoom.get(permit.roomId) || 0) + 1);
    const started = now();
    let bytes = 0;
    let upstream;
    let stopWatching;
    res.once('close', () => controller.abort());
    try {
      const { reference } = permit;
      const entry = await drive.resolveForRoom(reference);
      controller.signal.throwIfAborted();
      const size = Number(entry.size);
      const range = parseRange(req.get('range'), size);
      res.set('Accept-Ranges', 'bytes');
      if (range === false) return res.set('Content-Range', `bytes */${size}`).sendStatus(416);
      const length = range ? range.end - range.start + 1 : size;
      if (req.method !== 'HEAD') {
        upstream = await drive.media(entry, reference.ownerUserId ?? null, range ? `bytes=${range.start}-${range.end}` : null, controller.signal);
        // Check the current revision again after Drive opens the byte stream.
        await drive.resolveForRoom(reference);
        controller.signal.throwIfAborted();
        if (!upstream.body || !matchesResponse(upstream, range, size)) {
          permit.socket.emit('drive-playback-error', { videoVersion: permit.version, reason: 'temporary' });
          return res.sendStatus(502);
        }
      }
      res.type(entry.mime_type).set('Content-Length', String(length)).status(range ? 206 : 200);
      if (range) res.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      if (req.method === 'HEAD') return res.end();
      stopWatching = watchRevision(reference);
      const verifyLength = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > length) callback(new Error('Respuesta de Drive más larga de lo previsto.'));
          else callback(null, chunk);
        },
        flush(callback) { callback(bytes === length ? null : new Error('Respuesta de Drive incompleta.')); },
      });
      await pipeline(Readable.fromWeb(upstream.body), verifyLength, res, { signal: controller.signal });
    } catch (err) {
      const reason = err.code === 'DRIVE_REVISION_CHANGED' ? 'changed'
        : ['DRIVE_FILE_UNAVAILABLE', 'DRIVE_FORMAT', 'DRIVE_RECONNECT'].includes(err.code) ? 'unavailable' : 'temporary';
      if (!controller.signal.aborted) permit.socket.emit('drive-playback-error', { videoVersion: permit.version, reason });
      if (!res.headersSent && !res.destroyed) return res.sendStatus(err.status || 502);
    } finally {
      stopWatching?.();
      if (upstream?.body && !upstream.body.locked) void upstream.body.cancel().catch(() => {});
      permit.streams.delete(controller);
      active--;
      const left = activeByRoom.get(permit.roomId) - 1;
      if (left) activeByRoom.set(permit.roomId, left);
      else activeByRoom.delete(permit.roomId);
      logger.debug({ provider: 'drive', roomId: permit.roomId, status: res.statusCode, durationMs: now() - started, bytes }, 'Solicitud de video');
    }
  }

  return { offer, exchange, media, revokeSocket, revokeRoom, invalidate };
}

module.exports = { makeDrivePlayback, parseRange, matchesResponse };
