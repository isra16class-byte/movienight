const test = require('node:test');
const assert = require('node:assert/strict');
const { makeClientIpPolicy } = require('../lib/clientIp');

function request(remoteAddress, headers = {}) {
  return { socket: { remoteAddress }, headers };
}

test('IP de cliente: toma la conexión directa por defecto', () => {
  const { clientIp, trustProxy } = makeClientIpPolicy();
  const headers = { 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': '198.51.100.2' };
  assert.equal(clientIp(request('192.0.2.9', headers)), '192.0.2.9');
  assert.equal(trustProxy('192.0.2.9', 0), false);
});

test('IP de cliente: un proxy genérico usa únicamente el último salto válido', () => {
  const { clientIp, trustProxy } = makeClientIpPolicy({ proxyIps: '192.0.2.9, 2001:db8::1' });
  const headers = { 'x-forwarded-for': '198.51.100.1, 2001:db8::42', 'cf-connecting-ip': '198.51.100.2' };
  assert.equal(clientIp(request('::ffff:192.0.2.9', headers)), '2001:db8::42');
  assert.equal(clientIp(request('2001:db8::1', { 'x-forwarded-for': 'desconocida' })), '2001:db8::1');
  assert.equal(trustProxy('192.0.2.9', 0), true);
  assert.equal(trustProxy('192.0.2.9', 1), false);
});

test('IP de cliente: solo un conector Cloudflare autorizado aporta CF-Connecting-IP', () => {
  const { clientIp, trustProxy } = makeClientIpPolicy({ cloudflareProxyIps: '192.0.2.9' });
  const headers = { 'cf-connecting-ip': '2001:db8::42', 'x-forwarded-for': '198.51.100.2' };
  assert.equal(clientIp(request('192.0.2.9', headers)), '2001:db8::42');
  assert.equal(clientIp(request('192.0.2.8', headers)), '192.0.2.8');
  assert.equal(clientIp(request('192.0.2.9', { ...headers, 'cf-connecting-ip': '198.51.100.2, 198.51.100.3' })), '198.51.100.2');
  assert.equal(trustProxy('192.0.2.9', 0), true);
});

test('IP de cliente: la configuración requiere direcciones exactas', () => {
  assert.throws(() => makeClientIpPolicy({ proxyIps: '192.0.2.0/24' }), /TRUSTED_PROXY_IPS/);
  assert.throws(() => makeClientIpPolicy({ cloudflareProxyIps: 'true' }), /TRUSTED_CLOUDFLARE_PROXY_IPS/);
});
