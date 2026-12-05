const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/library.js'), 'utf8');
const actions = source.slice(source.indexOf('async function withDriveAction('), source.indexOf('const returnedFromDrive'));

function fixture({ selected = [], fail, confirm = true } = {}) {
  const calls = [];
  const status = { textContent: '' };
  const addDrive = { closest: () => ({ querySelector: () => ({ focus: () => calls.push('focus-add-menu') }) }) };
  const connectDrive = { closest: () => null, textContent: 'Conectar Google Drive', focus() { calls.push('focus-connect'); } };
  const disconnectDrive = { closest: () => null, focus() { calls.push('focus-disconnect'); } };
  const currentUser = { id: 'account' };
  const context = {
    currentUser, addDrive, connectDrive, disconnectDrive, fromRoom: 'abc123', importStatus: status,
    driveAccount: { roomCount: 1 }, driveBusy: false, driveButtons: [addDrive, connectDrive],
    renderMyDrive() { for (const button of context.driveButtons) button.disabled = context.driveBusy; },
    mnDialog: async ({ title }) => { calls.push(title); return confirm; },
    mnConfirm: async (message) => { calls.push(message); return confirm; },
    loadGooglePicker: async () => ({}),
    pickVideo: async () => selected,
    postDrive: async (action, data) => {
      calls.push([action, data && JSON.parse(JSON.stringify(data)), status.textContent]);
      if (action === 'import' && (fail === true || fail === data.fileId)) throw new Error('Google Drive no responde.');
      if (action === 'import') return { added: true, item: { driveId: 'fixture' } };
      if (action === 'start') return { url: 'https://accounts.google.com/' };
      return {};
    },
    loadTapes: async (id) => { calls.push(['focus-row', id]); return true; },
    location: { assign: (url) => calls.push(url) },
  };
  vm.createContext(context);
  return { calls, status, addDrive, run: (script) => vm.runInContext(actions + '\n' + script, context) };
}

test('Mi Drive conserva Cambiar cinta al volver de Google y permite cancelar antes de redirigir', async () => {
  const accepted = fixture();
  await accepted.run('connectMyDrive(connectDrive)');
  assert.deepEqual(accepted.calls, [
    'Conectar Google Drive', ['start', { roomId: 'abc123', replace: false }, 'Abriendo Google…'],
    'https://accounts.google.com/', 'focus-connect',
  ]);
  const cancelled = fixture({ confirm: false });
  await cancelled.run('connectMyDrive(connectDrive)');
  assert.deepEqual(cancelled.calls, ['Conectar Google Drive', 'focus-connect']);
});

test('Mi Drive restaura el foco al cancelar Picker y al fallar una importación', async () => {
  const cancelled = fixture();
  await cancelled.run('addFromDrive()');
  assert.deepEqual(cancelled.calls, [['picker', undefined, 'Abriendo el selector de Google Drive…'], 'focus-add-menu']);
  assert.equal(cancelled.status.textContent, 'Selección cancelada.');
  assert.equal(cancelled.addDrive.disabled, false);

  const failed = fixture({ selected: [{ id: 'fixture' }], fail: true });
  await failed.run('addFromDrive()');
  assert.deepEqual(failed.calls.at(-2), ['import', { fileId: 'fixture' }, 'Verificando videos…']);
  assert.equal(failed.calls.at(-1), 'focus-add-menu');
  assert.equal(failed.status.textContent, 'Google Drive no responde.');
});

test('Mi Drive enfoca la cinta importada y anuncia el efecto de desconectar en una sala', async () => {
  const added = fixture({ selected: [{ id: 'fixture' }] });
  await added.run('addFromDrive()');
  assert.deepEqual(added.calls.at(-1), ['focus-row', 'fixture']);
  assert.equal(added.status.textContent, 'Video agregado.');

  const disconnected = fixture({ confirm: false });
  await disconnected.run('disconnectMyDrive()');
  assert.match(disconnected.calls[0], /se interrumpirá en 1 sala/);
  assert.equal(disconnected.calls[1], 'focus-disconnect');
});

test('Mi Drive procesa la selección múltiple y conserva los resultados si falla un archivo', async () => {
  const multiple = fixture({ selected: [{ id: 'first' }, { id: 'bad' }, { id: 'last', resourceKey: 'key' }], fail: 'bad' });
  await multiple.run('addFromDrive()');
  assert.deepEqual(multiple.calls.filter((call) => call[0] === 'import').map(([, selection]) => selection), [
    { fileId: 'first' }, { fileId: 'bad' }, { fileId: 'last', resourceKey: 'key' },
  ]);
  assert.equal(multiple.status.textContent, 'Videos agregados: 2. Google Drive no responde.');
});
