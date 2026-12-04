const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadLib(name, context) {
  const file = path.join(__dirname, '..', 'lib', `${name}.js`);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, ...context }, { filename: file });
  return module.exports;
}

function mailerFixture({ key, fetch } = {}) {
  const warnings = [];
  const mailer = loadLib('mailer', {
    URL, fetch,
    process: { env: { RESEND_API_KEY: key } },
    require: () => ({ warn: (...args) => warnings.push(args) }),
  });
  return { mailer, warnings };
}

test('recuperación: el enlace usa un origen HTTPS fijo', () => {
  const { mailer } = mailerFixture();
  assert.equal(mailer.getPasswordResetOrigin('https://movie.example/'), 'https://movie.example');
  for (const origin of [undefined, 'http://movie.example', 'https://movie.example/path', 'https://user@movie.example', 'https://movie.example/?a=b']) {
    assert.equal(mailer.getPasswordResetOrigin(origin), null);
  }
});

test('recuperación: sin Resend el mailer rechaza el envío y no registra el enlace', async () => {
  const { mailer, warnings } = mailerFixture();
  await assert.rejects(mailer.sendPasswordResetEmail('user@example.test', 'https://movie.example/reset-password.html?token=fixture'), /sin Resend/);
  assert.deepEqual(warnings, []);
});

test('recuperación: un error del proveedor excluye cualquier cuerpo de respuesta', async () => {
  const url = 'https://movie.example/reset-password.html?token=fixture';
  let sentHtml;
  const { mailer } = mailerFixture({
    key: 'key-for-test',
    fetch: async (_url, { body }) => {
      sentHtml = JSON.parse(body).html;
      return new Response(url, { status: 422 });
    },
  });
  await assert.rejects(mailer.sendPasswordResetEmail('user@example.test', url), { message: 'Resend respondió 422.' });
  assert.ok(sentHtml.includes(url));
});

test('recuperación: las dos rutas paran antes del handler si el correo o el origen faltan', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n');
  const guard = source.slice(source.indexOf('function requirePasswordRecovery('), source.indexOf('// Mismo criterio de rate limiting'));
  const routes = source.slice(source.indexOf("app.post('/auth/forgot-password'"), source.indexOf('// --- Panel de administración de parámetros'));
  const names = [];
  for (const [emailEnabled, passwordResetOrigin] of [[false, 'https://movie.example'], [true, null]]) {
    vm.runInNewContext(guard + routes, {
      mailer: { isEnabled: () => emailEnabled }, passwordResetOrigin, requireDbEnabled() {},
      app: { post(name, _requireDb, requireRecovery) {
        names.push(name);
        const res = {
          status(code) { assert.equal(code, 503); return this; },
          json(payload) { assert.match(payload.error, /no está disponible/); },
        };
        requireRecovery({}, res, () => assert.fail('el handler quedó habilitado'));
      } },
    });
  }
  assert.deepEqual(names, ['/auth/forgot-password', '/auth/reset-password', '/auth/forgot-password', '/auth/reset-password']);
});

function dbFixture({ updated = 1, failDelete = false, failRollback = false } = {}) {
  const calls = [];
  const client = {
    async query(sql, args) {
      const statement = sql.trim().replace(/\s+/g, ' ');
      calls.push([statement, args && [...args]]);
      if (statement.startsWith('UPDATE')) return { rowCount: updated };
      if (failDelete && statement.startsWith('DELETE')) throw new Error('no se pudo borrar');
      if (failRollback && statement === 'ROLLBACK') throw new Error('conexión perdida');
    },
    release(discard) { calls.push(['RELEASE', discard]); },
  };
  class Pool {
    on() {}
    async connect() { return client; }
  }
  const db = loadLib('db', { process: { env: {} }, require: (name) => name === 'pg' ? { Pool } : {} });
  return { db, calls };
}

test('recuperación: verifica el token después del bloqueo y confirma cambio y borrado juntos', async () => {
  const { db, calls } = dbFixture();
  assert.equal(await db.resetPasswordWithToken('cuenta', 'token-hash', 'clave-hash'), true);
  assert.deepEqual(calls, [
    ['BEGIN ISOLATION LEVEL READ COMMITTED', undefined],
    ['SELECT id FROM users WHERE id = $1 FOR UPDATE', ['cuenta']],
    ['UPDATE users SET password_hash = $3 WHERE id = $1 AND EXISTS ( SELECT 1 FROM password_resets WHERE user_id = $1 AND token_hash = $2 AND expires_at > clock_timestamp() )', ['cuenta', 'token-hash', 'clave-hash']],
    ['DELETE FROM password_resets WHERE user_id = $1', ['cuenta']],
    ['COMMIT', undefined],
    ['RELEASE', false],
  ]);
});

test('recuperación: un token inválido no borra los otros enlaces', async () => {
  const { db, calls } = dbFixture({ updated: 0 });
  assert.equal(await db.resetPasswordWithToken('cuenta', 'token-hash', 'clave-hash'), false);
  assert.ok(!calls.some(([sql]) => sql.startsWith('DELETE')));
  assert.deepEqual(calls.slice(-2), [['COMMIT', undefined], ['RELEASE', false]]);
});

test('recuperación: un fallo revierte el cambio e invalida solo una conexión dañada', async () => {
  for (const failRollback of [false, true]) {
    const { db, calls } = dbFixture({ failDelete: true, failRollback });
    await assert.rejects(db.resetPasswordWithToken('cuenta', 'token-hash', 'clave-hash'), /no se pudo borrar/);
    assert.deepEqual(calls.slice(-2), [['ROLLBACK', undefined], ['RELEASE', failRollback]]);
    assert.ok(!calls.some(([sql]) => sql === 'COMMIT'));
  }
});
