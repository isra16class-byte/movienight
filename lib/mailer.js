// --- Envío de emails vía Resend (Fase 2bis del plan de producción — "Recuperación de contraseña") -
//
// Por qué existe este archivo: el flujo de "olvidé mi contraseña" necesita poder mandar un email con
// el link de reseteo, algo que el proyecto no necesitaba hasta ahora. Se eligió Resend (sobre
// Postmark/SES) por tener la API HTTP más simple de las tres (un solo POST con JSON, sin SMTP, sin
// SDK propio) — encaja con el criterio minimalista que ya usa el proyecto en otros lados (ver
// loadDotEnv() en server.js, o sessionStore.js en vez de connect-redis): alcanza con `fetch` (global
// en Node LTS, no hace falta sumar una dependencia nueva al package.json).
//
// La recuperación necesita Resend y el origen HTTPS fijo de APP_BASE_URL. Los enlaces con tokens
// salen por email y se excluyen de los logs, incluido cuando falla el proveedor.

const logger = require('./logger');

const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim();
// Remitente del email — Resend exige un dominio verificado en la cuenta para usar algo distinto del
// dominio de pruebas `onboarding@resend.dev` (que solo manda a la casilla con la que te registraste).
const EMAIL_FROM = process.env.EMAIL_FROM || 'MovieNight <onboarding@resend.dev>';

function isEnabled() {
  return !!RESEND_API_KEY;
}

function getPasswordResetOrigin(baseUrl) {
  const url = URL.parse(baseUrl || '');
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return null;
  }
  return url.origin;
}

// Helper interno compartido por sendPasswordResetEmail y sendAlertEmail (Fase 4, "alertas mínimas")
// — un solo lugar para el POST a la API HTTP de Resend, en vez de duplicar el fetch/manejo de error
// en cada función que necesite mandar un email.
async function sendViaResend({ to, subject, html }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html })
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Resend respondió ${res.status}.`);
  }
  return { sent: true };
}

// La ruta maneja los errores del envío con la misma respuesta genérica para todas las cuentas.
async function sendPasswordResetEmail(to, resetUrl) {
  if (!isEnabled()) {
    throw new Error('Recuperación de contraseña sin Resend configurado.');
  }

  return sendViaResend({
    to,
    subject: 'Recuperá tu contraseña de MovieNight',
    html: `
      <p>Pediste recuperar tu contraseña de MovieNight.</p>
      <p><a href="${resetUrl}">Hacé click acá para elegir una contraseña nueva</a> (el link vence en 1 hora).</p>
      <p>Si no fuiste vos, podés ignorar este email — tu contraseña sigue siendo la misma.</p>
    `
  });
}

// Envía un email de alerta operativa (Fase 4 del plan de producción, "alertas mínimas") — ej. el
// healthcheck lleva varias fallas seguidas, o R2 empezó a devolver errores. Distinto criterio que
// sendPasswordResetEmail a propósito: acá NO hay usuario final esperando nada, así que sin
// RESEND_API_KEY configurada no tiene sentido "loguear el link" (no hay link) — directamente se
// loguea el contenido completo de la alerta como warning, para que quien mire la consola/los logs
// se entere igual, sin necesitar Resend para poder probar o operar en desarrollo local.
async function sendAlertEmail(to, subject, message) {
  if (!isEnabled()) {
    logger.warn({ to, subject, message }, 'RESEND_API_KEY no configurada — alerta no enviada por email, solo logueada acá.');
    return { sent: false, devMode: true };
  }

  return sendViaResend({
    to,
    subject: `[MovieNight] ${subject}`,
    html: `<p>${message.replace(/\n/g, '<br>')}</p>`
  });
}

module.exports = { isEnabled, getPasswordResetOrigin, sendPasswordResetEmail, sendAlertEmail };
