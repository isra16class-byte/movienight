const { randomBytes } = require('node:crypto');
const { DriveError } = require('./drive');

const PICKER_PATH = '/android/drive-picker';
const MAX_FILES = 20;
const TICKET_LANGUAGE = /^x-mn-picker((?:-[a-f0-9]{8}){8})$/i;
const opaque = () => randomBytes(32).toString('base64url');
const expired = () => new DriveError(410, 'La selección de Google Drive venció.');
const reconnect = () => new DriveError(409, 'Vuelve a conectar Google Drive.', 'DRIVE_RECONNECT');

function makeAndroidDrivePicker(drive, { now = Date.now } = {}) {
  const operations = new Map();
  const tickets = new Map();
  const browserKeys = new Map();

  function finish(flow, result) {
    tickets.delete(flow.ticket);
    browserKeys.delete(flow.browserKey);
    flow.result = result;
    flow.expires = now() + 5 * 60_000;
  }

  async function start({ ownerId, sessionId }) {
    const binding = await drive.mutate(ownerId, () => drive.pickerConnection(ownerId));
    for (const [id, flow] of operations) {
      if (flow.expires <= now() && flow.result.status !== 'importing') {
        finish(flow, { status: 'expired' });
        operations.delete(id);
      }
    }
    if (operations.size >= 256) throw new DriveError(503, 'El selector de Google Drive está ocupado.');
    const operation = opaque();
    const ticket = randomBytes(32).toString('hex');
    const flow = { ownerId, sessionId, binding, ticket, expires: now() + 60_000, result: { status: 'starting' } };
    operations.set(operation, flow);
    tickets.set(ticket, flow);
    return { operation, ticket };
  }

  function claim(contentLanguage) {
    const ticket = TICKET_LANGUAGE.exec(contentLanguage || '')?.[1].replaceAll('-', '').toLowerCase();
    const flow = tickets.get(ticket);
    if (!flow || flow.expires <= now()) return null;
    tickets.delete(flow.ticket);
    const browserKey = opaque();
    flow.browserKey = browserKey;
    flow.expires = now() + 15 * 60_000;
    flow.result = { status: 'open' };
    browserKeys.set(browserKey, flow);
    return browserKey;
  }

  function result({ operation, ownerId, sessionId, closed }) {
    const flow = operations.get(operation);
    if (!flow || flow.ownerId !== ownerId || flow.sessionId !== sessionId) throw expired();
    if (closed && ['starting', 'open', 'loading', 'picking'].includes(flow.result.status)) {
      finish(flow, { status: 'cancelled' });
    }
    if (flow.expires <= now() && flow.result.status !== 'importing') throw expired();
    return flow.result;
  }

  async function assertCurrent(flow, sessionIsCurrent) {
    if (flow.expires <= now() || !(await sessionIsCurrent(flow.sessionId, flow.ownerId))) throw expired();
    if (await drive.pickerConnection(flow.ownerId) !== flow.binding) throw reconnect();
  }

  async function browser(key, { action, files }, sessionIsCurrent) {
    const flow = browserKeys.get(key);
    if (!flow || flow.expires <= now()) throw expired();
    const { ownerId } = flow;
    if (action === 'cancel' || action === 'fail') {
      finish(flow, { status: action === 'cancel' ? 'cancelled' : 'failed' });
      return {};
    }
    if (action === 'options' && flow.result.status === 'open') {
      flow.result = { status: 'loading' };
      try {
        const options = await drive.mutate(ownerId, async () => {
          await assertCurrent(flow, sessionIsCurrent);
          return drive.picker(ownerId);
        });
        if (flow.result.status !== 'loading') throw expired();
        flow.result = { status: 'picking' };
        return { ...options, maxFiles: MAX_FILES };
      } catch (error) {
        if (flow.result.status === 'loading') {
          finish(flow, { status: error.code === 'DRIVE_RECONNECT' ? 'reconnect' : 'failed' });
        }
        throw error;
      }
    }
    if (action === 'import' && flow.result.status === 'picking') {
      if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES
        || files.some((file) => !file || typeof file.fileId !== 'string')) {
        throw new DriveError(400, 'Selección de Google Drive inválida.');
      }
      browserKeys.delete(key);
      flow.result = { status: 'importing' };
      const summary = { status: 'completed', added: 0, existing: 0, failed: 0, changed: false, reconnect: false };
      try {
        await drive.mutate(ownerId, async () => {
          const distinctFiles = [...new Map(files.map((file) => [file.fileId, file])).values()];
          for (const { fileId, resourceKey } of distinctFiles) {
            try {
              await assertCurrent(flow, sessionIsCurrent);
              const item = await drive.importFile(ownerId, { fileId, resourceKey });
              if (item.added) summary.added++;
              else summary.existing++;
            } catch (error) {
              summary.failed++;
              summary.changed ||= error.code === 'DRIVE_CONFIRM_REVISION';
              summary.reconnect ||= error.code === 'DRIVE_RECONNECT';
              if (summary.reconnect || error.status === 410) break;
            }
          }
        });
      } catch (error) {
        summary.failed++;
        summary.reconnect ||= error.code === 'DRIVE_RECONNECT';
      } finally {
        finish(flow, summary);
      }
      return {};
    }
    throw new DriveError(409, 'La selección de Google Drive ya está en curso.');
  }

  return { start, claim, result, browser };
}

module.exports = { makeAndroidDrivePicker, PICKER_PATH };
