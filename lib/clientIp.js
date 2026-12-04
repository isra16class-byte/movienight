const { BlockList, isIP } = require('node:net');

function compileProxyIps(value, variable) {
  const addresses = new BlockList();
  for (const address of value.split(',').map((entry) => entry.trim()).filter(Boolean)) {
    const family = isIP(address);
    if (!family) throw new Error(`${variable} debe contener direcciones IP individuales separadas por coma.`);
    addresses.addAddress(address, family === 6 ? 'ipv6' : 'ipv4');
  }
  return (address) => {
    const family = isIP(address);
    return family !== 0 && addresses.check(address, family === 6 ? 'ipv6' : 'ipv4');
  };
}

function makeClientIpPolicy({ proxyIps = '', cloudflareProxyIps = '' } = {}) {
  const isProxy = compileProxyIps(proxyIps, 'TRUSTED_PROXY_IPS');
  const isCloudflareProxy = compileProxyIps(cloudflareProxyIps, 'TRUSTED_CLOUDFLARE_PROXY_IPS');
  // Solo se confía en el intermediario que se conecta directamente a la app.
  const trustProxy = (address, hop) => hop === 0 && (isProxy(address) || isCloudflareProxy(address));

  function clientIp(req) {
    const peer = req.socket.remoteAddress;
    if (!trustProxy(peer, 0)) return peer || 'unknown';

    const cloudflareIp = req.headers['cf-connecting-ip'];
    if (isCloudflareProxy(peer) && isIP(cloudflareIp)) return cloudflareIp;

    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded !== 'string') return peer;
    // El proxy de confianza reemplaza la cadena o escribe el salto más reciente al final.
    const nearest = forwarded.slice(forwarded.lastIndexOf(',') + 1).trim();
    return isIP(nearest) ? nearest : peer;
  }

  return { clientIp, trustProxy };
}

module.exports = { makeClientIpPolicy };
