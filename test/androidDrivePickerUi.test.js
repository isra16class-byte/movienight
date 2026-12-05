const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/android-drive-picker.js'), 'utf8');
const flush = () => new Promise(setImmediate);
const video = { id: 'first' };
const other = { id: 'second', resourceKey: 'share-key' };

function fixture(selections) {
  const calls = [];
  const elements = new Map();
  const picker = {};
  const location = { pathname: '/android/drive-picker' };
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      hidden: ['return', 'picker-review'].includes(id),
      href: 'com.isra16.movienight.drive-picker://return',
      focus() {},
      addEventListener(_event, callback) { this.click = callback; },
    });
    return elements.get(id);
  };
  vm.runInNewContext(source, {
    document: { getElementById: element, querySelector() { return { content: 'browser-key', remove() {} }; } },
    location,
    async loadGooglePicker() { return picker; },
    async pickVideo(currentPicker, options) {
      assert.equal(currentPicker, picker);
      calls.push(['pick', options.maxFiles]);
      return selections.shift();
    },
    async fetch(url, options) {
      assert.equal(url, location.pathname);
      assert.equal(options.credentials, 'omit');
      const { action, files, key } = JSON.parse(options.body);
      assert.equal(key, 'browser-key');
      calls.push(files ? [action, files] : [action]);
      return { ok: true, async json() { return { maxFiles: 20 }; } };
    },
  });
  return { calls, element, location, async click(id) { element(id).click(); await flush(); } };
}

test('Android acumula dos selecciones táctiles y las importa juntas al confirmar', async () => {
  const screen = fixture([[video], [video, other]]);
  await flush();
  assert.equal(screen.element('status').textContent, '1 video seleccionado.');
  assert.equal(screen.element('picker-review').hidden, false);
  assert.deepEqual(screen.calls, [['options'], ['pick', 20]]);
  await screen.click('picker-more');
  assert.equal(screen.element('status').textContent, '2 videos seleccionados.');
  assert.deepEqual(screen.calls, [['options'], ['pick', 20], ['pick', 19]]);
  await screen.click('picker-import');
  assert.deepEqual(screen.calls.at(-1), ['import', [{ fileId: 'first' }, { fileId: 'second', resourceKey: 'share-key' }]]);
  assert.equal(screen.location.href, 'com.isra16.movienight.drive-picker://return');
});

test('Android cancela la selección acumulada desde la revisión o desde Picker', async () => {
  for (const button of ['picker-cancel', 'picker-more']) {
    const screen = fixture([[video], []]);
    await flush();
    await screen.click(button);
    assert.deepEqual(screen.calls.at(-1), ['cancel']);
    assert.equal(screen.calls.some(([action]) => action === 'import' || action === 'fail'), false);
    assert.equal(screen.element('status').textContent, 'Selección cancelada.');
    assert.equal(screen.location.href, 'com.isra16.movienight.drive-picker://return');
  }
});

test('si Picker ya devuelve varios MP4, Android confirma la selección en una sola operación', async () => {
  const screen = fixture([[video, other]]);
  await flush();
  assert.deepEqual(screen.calls.at(-1), ['import', [{ fileId: 'first' }, { fileId: 'second', resourceKey: 'share-key' }]]);
  assert.equal(screen.element('picker-review').hidden, true);
});
