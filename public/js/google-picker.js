let pickerLoader;

function loadGooglePicker() {
  if (pickerLoader) return pickerLoader;
  pickerLoader = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let expired = false;
    const timeout = setTimeout(fail, 12_000);
    function fail() {
      expired = true;
      clearTimeout(timeout);
      script.remove();
      reject(new Error('No se pudo abrir el selector de Google Drive. Intenta de nuevo.'));
    }
    const load = () => {
      if (expired) return;
      window.gapi.load('picker', { callback: () => { clearTimeout(timeout); resolve(window.google.picker); }, onerror: fail });
    };
    if (window.gapi) { load(); return; }
    script.src = 'https://apis.google.com/js/api.js';
    script.onload = load;
    script.onerror = fail;
    document.head.append(script);
  }).catch((err) => { pickerLoader = null; throw err; });
  return pickerLoader;
}

function pickVideo(picker, options) {
  return new Promise((resolve, reject) => {
    const view = new picker.DocsView(picker.ViewId.DOCS_VIDEOS).setMode(picker.DocsViewMode.LIST);
    const failure = picker.Action.ERROR || 'error';
    const builder = new picker.PickerBuilder().addView(view).setSelectableMimeTypes('video/mp4')
      .setAppId(options.appId).setDeveloperKey(options.developerKey).setOAuthToken(options.accessToken)
      .setOrigin(location.origin).setLocale('es').enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .setCallback((result) => {
        if (![picker.Action.PICKED, picker.Action.CANCEL, failure].includes(result.action)) return;
        dialog.setVisible(false);
        if (result.action === failure) reject(new Error('No se pudo abrir el selector de Google Drive.'));
        else resolve(result.action === picker.Action.PICKED ? result.docs || [] : []);
      });
    if (options.maxFiles) builder.setMaxItems(options.maxFiles);
    const dialog = builder.build();
    dialog.setVisible(true);
  });
}
