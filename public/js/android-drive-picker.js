(() => {
  const status = document.getElementById('status');
  const back = document.getElementById('return');
  const keyElement = document.querySelector('meta[name="drive-picker-key"]');
  const key = keyElement?.content;
  keyElement?.remove();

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

  async function select() {
    try {
      if (!key) throw new Error('El selector no está disponible.');
      const [picker, options] = await Promise.all([loadGooglePicker(), post('options')]);
      const selected = await pickVideo(picker, options);
      if (selected.length) {
        status.textContent = 'Verificando videos…';
        await post('import', selected.map(({ id, resourceKey }) => ({ fileId: id, resourceKey })));
        status.textContent = 'La selección se procesó. Consulta el resultado en MovieNight.';
      } else {
        await post('cancel').catch(() => {});
        status.textContent = 'Selección cancelada.';
      }
    } catch {
      if (key) await post('fail').catch(() => {});
      status.textContent = 'El selector de Google Drive no pudo continuar.';
    }
    back.hidden = false;
    back.focus();
    // Los navegadores que requieren una interacción directa conservan el enlace visible.
    location.href = back.href;
  }

  void select();
})();
