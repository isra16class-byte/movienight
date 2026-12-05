(() => {
  const status = document.getElementById('status');
  const back = document.getElementById('return');
  const review = document.getElementById('picker-review');
  const importButton = document.getElementById('picker-import');
  const moreButton = document.getElementById('picker-more');
  const cancelButton = document.getElementById('picker-cancel');
  const keyElement = document.querySelector('meta[name="drive-picker-key"]');
  const key = keyElement?.content;
  keyElement?.remove();
  const files = new Map();
  let picker;
  let options;

  async function post(action, files) {
    const response = await fetch(location.pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, action, files }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) throw new Error('El selector de Google Drive no pudo continuar.');
    return response.json();
  }

  function returnToApp(message) {
    status.textContent = message;
    back.hidden = false;
    back.focus();
    // Los navegadores que requieren una interacción directa conservan el enlace visible.
    location.href = back.href;
  }

  async function run(action) {
    review.hidden = true;
    try {
      await action();
    } catch {
      if (key) await post('fail').catch(() => {});
      returnToApp('El selector de Google Drive no pudo continuar.');
    }
  }

  async function cancel() {
    await post('cancel').catch(() => {});
    returnToApp('Selección cancelada.');
  }

  async function importSelection() {
    status.textContent = 'Verificando videos…';
    await post('import', [...files.values()]);
    returnToApp('La selección se procesó. Consulta el resultado en MovieNight.');
  }

  async function choose() {
    status.textContent = 'Abriendo el selector de videos…';
    const alreadySelected = files.size;
    const selected = await pickVideo(picker, { ...options, maxFiles: options.maxFiles - alreadySelected });
    if (!selected.length) return cancel();
    for (const { id, resourceKey } of selected) {
      if (!files.has(id)) files.set(id, { fileId: id, resourceKey });
    }
    if (!alreadySelected && files.size > 1) return importSelection();

    status.textContent = files.size === 1 ? '1 video seleccionado.' : `${files.size} videos seleccionados.`;
    moreButton.hidden = files.size >= options.maxFiles;
    review.hidden = false;
    importButton.focus();
  }

  moreButton.addEventListener('click', () => void run(choose));
  importButton.addEventListener('click', () => void run(importSelection));
  cancelButton.addEventListener('click', () => void run(cancel));
  void run(async () => {
    if (!key) throw new Error('El selector no está disponible.');
    [picker, options] = await Promise.all([loadGooglePicker(), post('options')]);
    await choose();
  });
})();
