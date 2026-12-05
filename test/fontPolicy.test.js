const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const helmet = require('helmet');
const { PICKER_PATH } = require('../lib/androidDrivePicker');

test('CSP real: estilos y fuentes solo locales, conservando R2 y la prohibición de inline', () => {
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('app.use(helmet({');
  const end = source.indexOf('\n}));', start) + 5;
  const picker = source.slice(source.indexOf('function allowDrivePicker('), source.indexOf('app.use((req, res, next)', source.indexOf('function allowDrivePicker(')));
  assert.ok(start >= 0 && end > start);
  const headers = new Map();
  function headersFor(page, driveConfig) {
    vm.runInNewContext(source.slice(start, end) + '\n' + picker, {
      app: { use: middleware => middleware({ headers: {}, secure: true, path: page }, {
      setHeader: (name, value) => headers.set(name.toLowerCase(), value),
      removeHeader: name => headers.delete(name.toLowerCase()),
    }, () => {}) },
      helmet, driveConfig, PICKER_PATH,
      RUNNING_WITHOUT_HTTPS: false,
      r2CspOrigins: { connectSrc: ['https://storage.test'], mediaSrc: ['https://video.test'] },
    });
    return headers.get('content-security-policy');
  }
  const csp = headersFor('/room/abcdef', {});
  assert.match(csp, /(?:^|;)style-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|;)font-src 'self'(?:;|$)/);
  assert.match(csp, /connect-src 'self' https:\/\/storage.test;/);
  assert.match(csp, /media-src 'self' https:\/\/video.test;/);
  assert.doesNotMatch(csp, /fonts\.(googleapis|gstatic)\.com|unsafe-inline/);
  assert.doesNotMatch(csp, /google\.com/);
  assert.doesNotMatch(headersFor('/library.html', null), /google\.com/);
  assert.match(headersFor('/library.html', {}), /frame-src [^;]+https:\/\/docs.google.com/);
  assert.match(headersFor(PICKER_PATH, {}), /frame-src [^;]+https:\/\/docs.google.com/);
  assert.doesNotMatch(headersFor(PICKER_PATH, null), /google\.com/);
});
