function readDriveConfig(env = process.env) {
  if (env.GOOGLE_DRIVE_ENABLED !== '1') return null;
  const required = [
    'DATABASE_URL', 'GOOGLE_DRIVE_CLIENT_ID', 'GOOGLE_DRIVE_CLIENT_SECRET',
    'GOOGLE_DRIVE_PROJECT_NUMBER', 'GOOGLE_DRIVE_PICKER_KEY',
    'GOOGLE_DRIVE_REDIRECT_URI', 'GOOGLE_DRIVE_TOKEN_KEY',
  ];
  const missing = required.filter((key) => !env[key]?.trim());
  if (missing.length) throw new Error(`Google Drive requiere ${missing.join(', ')}.`);
  let callback;
  try { callback = new URL(env.GOOGLE_DRIVE_REDIRECT_URI); } catch { /* formato incorrecto */ }
  const localHttp = env.NODE_ENV !== 'production' && env.SESSION_COOKIE_INSECURE === '1'
    && callback?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname);
  if (!callback || (!localHttp && callback.protocol !== 'https:') || callback.username || callback.password
    || callback.pathname !== '/admin/drive/callback' || callback.search || callback.hash) {
    throw new Error('GOOGLE_DRIVE_REDIRECT_URI debe apuntar a /admin/drive/callback en el origen HTTPS o en localhost de desarrollo.');
  }
  if (!/^\d+$/.test(env.GOOGLE_DRIVE_PROJECT_NUMBER)) throw new Error('GOOGLE_DRIVE_PROJECT_NUMBER debe ser el número del proyecto.');
  if (!/^[a-f\d]{64}$/i.test(env.GOOGLE_DRIVE_TOKEN_KEY)) throw new Error('GOOGLE_DRIVE_TOKEN_KEY debe tener 32 bytes en hexadecimal.');
  return {
    callback: env.GOOGLE_DRIVE_REDIRECT_URI, origin: callback.origin,
    clientId: env.GOOGLE_DRIVE_CLIENT_ID, clientSecret: env.GOOGLE_DRIVE_CLIENT_SECRET,
    projectNumber: env.GOOGLE_DRIVE_PROJECT_NUMBER, pickerKey: env.GOOGLE_DRIVE_PICKER_KEY,
    key: Buffer.from(env.GOOGLE_DRIVE_TOKEN_KEY, 'hex'),
  };
}

module.exports = { readDriveConfig };
