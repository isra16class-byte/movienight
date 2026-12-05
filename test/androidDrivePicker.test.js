const test = require('node:test');
const assert = require('node:assert/strict');
const { makeAndroidDrivePicker } = require('../lib/androidDrivePicker');
const { DriveError } = require('../lib/drive');

const session = { ownerId: 17, sessionId: 'app-session' };
const isCurrent = async (sessionId, ownerId) => sessionId === session.sessionId && ownerId === session.ownerId;

function fixture(overrides = {}) {
  const imports = [];
  const picker = makeAndroidDrivePicker({
    mutate: (_owner, action) => action(),
    pickerConnection: async (owner) => `connected-${owner}`,
    picker: async () => ({ appId: '12', accessToken: 'mock-google-token' }),
    importFile: async (owner, file) => {
      imports.push({ owner, ...file });
      if (file.fileId === 'changed') throw new DriveError(409, 'Cambio', 'DRIVE_CONFIRM_REVISION');
      return { added: file.fileId !== 'existing', item: { title: 'private' } };
    },
    ...overrides,
  });
  const claim = (ticket) => picker.claim(`x-mn-picker-${ticket.match(/.{8}/g).join('-')}`);
  const result = (operation, closed = false) => picker.result({ ...session, operation, closed });
  const browser = (key, action, extra = {}) => picker.browser(key, { action, ...extra }, isCurrent);
  return { picker, claim, result, browser, imports };
}

test('Android abre Picker dos veces con el permiso vigente y verifica un resultado múltiple en su propia sesión', async () => {
  const { picker, claim, result, browser, imports } = fixture();
  for (let open = 0; open < 2; open++) {
    const { ticket, operation } = await picker.start(session);
    assert.equal(picker.claim(operation), null);
    const key = claim(ticket);
    assert.ok(key);
    assert.equal(claim(ticket), null);
    assert.throws(() => picker.result({ ...session, ownerId: 99, operation }), { status: 410 });
    assert.throws(() => picker.result({ ...session, sessionId: 'web-session', operation }), { status: 410 });
    assert.equal((await browser(key, 'options')).accessToken, 'mock-google-token');
    await browser(key, 'import', { files: [
      { fileId: 'new', resourceKey: 'key', ownerId: 99 },
      { fileId: 'new', resourceKey: 'key' },
      { fileId: 'changed', confirmRevision: 'ignored' },
      { fileId: 'existing' },
    ] });
    assert.deepEqual(imports.splice(0), [
      { owner: 17, fileId: 'new', resourceKey: 'key' },
      { owner: 17, fileId: 'changed', resourceKey: undefined },
      { owner: 17, fileId: 'existing', resourceKey: undefined },
    ]);
    assert.deepEqual(result(operation, true),
      { status: 'completed', added: 1, existing: 1, failed: 1, changed: true, reconnect: false });
    await assert.rejects(browser(key, 'import', { files: [{ fileId: 'other' }] }), { status: 410 });
  }
});

test('el cierre voluntario y la cancelación de Picker revocan sus permisos sin dejar un fallo de respaldo', async () => {
  const { picker, claim, result, browser, imports } = fixture();
  const first = await picker.start(session);
  assert.deepEqual(result(first.operation, true), { status: 'cancelled' });
  assert.equal(claim(first.ticket), null);
  const next = await picker.start(session);
  const key = claim(next.ticket);
  await browser(key, 'options');
  await browser(key, 'cancel');
  assert.deepEqual(result(next.operation), { status: 'cancelled' });
  await assert.rejects(browser(key, 'fail'), { status: 410 });
  assert.equal(imports.length, 0);
});

test('el resultado distingue un fallo de Picker, una revocación de Google y una sesión de MovieNight cerrada', async () => {
  const first = fixture();
  const open = await first.picker.start(session);
  await first.browser(first.claim(open.ticket), 'fail');
  assert.deepEqual(first.result(open.operation, true), { status: 'failed' });

  const revoked = fixture({ picker: async () => { throw new DriveError(503, 'Reconecta', 'DRIVE_RECONNECT'); } });
  const next = await revoked.picker.start(session);
  await assert.rejects(revoked.browser(revoked.claim(next.ticket), 'options'), { code: 'DRIVE_RECONNECT' });
  assert.deepEqual(revoked.result(next.operation), { status: 'reconnect' });

  const third = await first.picker.start(session);
  await assert.rejects(first.picker.browser(first.claim(third.ticket), { action: 'options' }, async () => false), { status: 410 });
  assert.deepEqual(first.result(third.operation), { status: 'failed' });
});

test('un cambio de conexión impide importar usando la selección de la cuenta anterior', async () => {
  let connection = 'original';
  const { picker, claim, result, browser, imports } = fixture({ pickerConnection: async () => connection });
  const { ticket, operation } = await picker.start(session);
  const key = claim(ticket);
  await browser(key, 'options');
  connection = 'replacement';
  await browser(key, 'import', { files: [{ fileId: 'private' }] });
  assert.equal(imports.length, 0);
  assert.deepEqual(result(operation),
    { status: 'completed', added: 0, existing: 0, failed: 1, changed: false, reconnect: true });
});

test('cerrar la pestaña durante una importación no dispara otra ni pierde su resultado', async () => {
  let resume;
  const waiting = new Promise((resolve) => { resume = resolve; });
  const { picker, claim, result, browser } = fixture({ importFile: () => waiting });
  const { ticket, operation } = await picker.start(session);
  const key = claim(ticket);
  await browser(key, 'options');
  const pending = browser(key, 'import', { files: [{ fileId: 'video' }] });
  assert.deepEqual(result(operation, true), { status: 'importing' });
  await assert.rejects(browser(key, 'cancel'), { status: 410 });
  resume({ added: true });
  await pending;
  assert.equal(result(operation, true).added, 1);
});
