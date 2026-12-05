# Plan de integración de Google Drive en MovieNight

## Decisión posterior al piloto

La conexión compartida descrita abajo corresponde al piloto original. Desde «Mi Drive por usuario», cada cuenta autenticada de MovieNight conecta su cuenta de Google y administra sus propias cintas MP4 con Google Picker y `drive.file`. Una persona puede seleccionar sus cintas en el videoclub, al crear una sala y al cambiar la cinta de una sala que controla. Los invitados admitidos pueden reproducir la cinta elegida para esa versión de la sala con las reglas de MovieNight, incluida su contraseña cuando corresponda.

La migración deja la conexión compartida sin dueño de MovieNight y conserva sus IDs. Solo las salas legadas que ya guardaban una referencia a esa conexión pueden reproducirla mientras el permiso de Google siga vigente. Mi Drive excluye esas filas. Una persona con acceso al archivo en Google puede importarlo de nuevo en su propia cuenta. R2 y disco local conservan sus flujos.

Desconectar en el videoclub borra el permiso guardado en MovieNight y revoca la reproducción en las salas de esa cuenta. Reconectar la misma cuenta conserva sus cintas. Cambiar de cuenta de Google requiere confirmación, desconexión previa y que ninguna sala use sus cintas. El piloto sigue en `http://localhost:3001` y conserva la URI OAuth registrada. Las subidas nuevas a Drive, las copias temporales a R2 y un despliegue público adicional quedan para otra etapa.

## Instancia habitual del puerto 3000

El 4 de diciembre de 2026 se actualizó `movienight-app-1` a `b8925b9` desde una exportación de Git. El túnel existente conecta `https://sala.movienight-palomitasjuntos.uk` al mismo servicio que responde en `http://localhost:3000`. El puerto se publica en `127.0.0.1` y la aplicación confía en la dirección exacta del par de Docker que usa el túnel. La sesión HTTPS usa cookies `Secure` y `HttpOnly`.

La app conservó la red y los volúmenes `movienight_uploads`, `movienight_postgres-data` y `movienight_redis-data`. PostgreSQL y Redis conservaron sus contenedores y tiempos de inicio. Había 11 cuentas y cero salas guardadas antes del reemplazo. El piloto `movienight-drive-piloto` de 3001 conserva sus contenedores, volúmenes y datos independientes.

### OAuth y pruebas en el 3000

- Google aceptó el callback `https://sala.movienight-palomitasjuntos.uk/admin/drive/callback` con el mismo cliente web que usa el piloto. Google Cloud muestra `https://sala.movienight-palomitasjuntos.uk` como origen JavaScript autorizado. PostgreSQL confirmó una conexión personal después del consentimiento. La instancia habitual usa una clave propia para cifrar las conexiones de Drive.
- Localhost y el dominio HTTPS devolvieron `/health` correcto con PostgreSQL, Redis y R2. El JavaScript servido de la Biblioteca coincide con `b8925b9`. Se comprobaron seis cintas existentes en R2 y una en disco, con respuesta `206` para un rango de prueba de cada origen.
- Con Mi Drive habilitado, la subida habitual desde el equipo preparó la URL en MovieNight (`200`), pasó el preflight CORS de R2 (`204`) e hizo un PUT real del MP4 sintético (`200`). La creación de la sala con contraseña respondió `200`. Un invitado admitido por WebSocket recibió `206` y 1024 bytes iguales a los del archivo original. Luego se retiraron el objeto de R2, la sala y la cuenta desechable.
- Google Picker mostró un error de clave de desarrollador en el primer intento. La app habitual usa la misma clave de Picker que el piloto y entrega la Biblioteca con `strict-origin-when-cross-origin`. Google documenta dos restricciones de sitio web para el subdominio, `https://sala.movienight-palomitasjuntos.uk` y `https://sala.movienight-palomitasjuntos.uk/*`, además de `https://docs.google.com/*` para el iframe. Tras revisar las restricciones, la persona titular confirmó que Picker funcionó e importó un MP4 privado. PostgreSQL confirmó una cinta en el catálogo personal. [Restricciones de sitios web](https://docs.cloud.google.com/docs/authentication/api-keys#websites) · [Configurar Google Picker](https://developers.google.com/workspace/drive/picker/guides/web-picker?hl=es)
- La persona titular creó una sala temporal con la cinta de Drive. Un invitado anónimo admitido por WebSocket recibió una cookie `Secure` y `HttpOnly` para esa cinta. Dos solicitudes entregaron rangos `206`, con 2048 bytes en total y la cabecera de un MP4. La misma URL sin cookie devolvió `403`. Un navegador invitado cargó el video de 640 × 360 con duración y datos en búfer mientras el anfitrión lo mantenía en pausa.
- El lint pasó y la suite local registró 296 pruebas correctas y una omitida, que requiere un PostgreSQL desechable. Las tablas `drive_connection` y `drive_catalog` están disponibles en el PostgreSQL habitual tras aplicar las migraciones de arranque.

### Recreación y reversión de la aplicación

Los overrides locales de esta actualización están en `acceptance-evidence/drive-r2-b8925b9/`, fuera de Git. Este comando recrea únicamente la app con Drive activo desde la raíz del repo.

```powershell
$runtime = 'acceptance-evidence/drive-r2-b8925b9'
docker compose --env-file .env --env-file "$runtime/drive-key.env" -p movienight -f docker-compose.yml -f "$runtime/drive-r2-https.override.yml" up -d --no-deps --no-build --pull never --force-recreate --wait app
```

La imagen anterior está etiquetada localmente como `movienight-app:before-drive-r2-b8925b9`. Para desactivar Drive conservando `b8925b9`, usa `drive-r2-b8925b9.override.yml`. Para volver a la imagen y configuración previas al cambio, usa `before-drive-r2-b8925b9.override.yml`. En ambos casos se usa `-p movienight`, `-f docker-compose.yml` y `-f` con el override elegido, seguidos de `up -d --no-deps --no-build --pull never --force-recreate --wait app`. Conserva el archivo privado `drive-key.env` y las migraciones aditivas en PostgreSQL para recuperar las conexiones. Si hay salas con cintas de Drive, cambia su cinta o deja que cierren antes de deshabilitar Drive.

## Piloto del puerto 3001

### Validación en el piloto local

- Pasaron 293 pruebas y el lint. La prueba de migración se ejecutó por separado en PostgreSQL 16. Conservó la conexión compartida y los IDs existentes al aplicar la migración dos veces. Un invitado recibió un rango de Drive en la sala legada tras actualizar el piloto.
- Una cuenta personal completó el consentimiento real de Google e importó un MP4 con Picker. A 360 px el selector quedó dentro de la ventana y, al cancelarlo, el foco volvió a «Agregar MP4». Una importación exitosa enfocó la fila añadida.
- Una segunda cuenta real de MovieNight sin Drive conectado recibió un catálogo de Drive vacío. El servidor devolvió `409` al intentar crear una sala con el ID ajeno o quitar esa cinta.
- Un invitado sin cuenta de Google necesitó la contraseña de la sala nueva. Tras entrar recibió el MP4 completo. La URL sola y el permiso anterior tras desconectarse devolvieron `403`. Al volver a entrar, el permiso nuevo devolvió `206` al pedir un rango. En el navegador se comprobó que el MP4 avanzaba y que «Cambiar cinta» regresaba a la misma sala con la cinta pausada al inicio.

### Validación con dos cuentas distintas de Google

El 4 de diciembre de 2026 se validó el flujo en `movienight-drive-piloto` (`http://localhost:3001`) con dos cuentas de MovieNight, cada una vinculada a una cuenta distinta de Google. La segunda sesión completó el consentimiento e importó un MP4 existente con Picker. Las dos ventanas mostraron cuentas distintas en Mi Drive y PostgreSQL confirmó dos identificadores OAuth distintos para las conexiones activas.

| Comprobación | Resultado observado |
| --- | --- |
| Catálogo y propiedad | Cada sesión listó solo su cinta. En ambas, crear una sala con el ID ajeno o cambiar la cinta de su propia sala por ese ID devolvió `409`. |
| Invitados | Cada dueño creó una sala con su cinta y contraseña. La sala pidió la contraseña al invitado sin cuenta. Tras admitirlo, entregó un rango de 1024 bytes del MP4 con `206`. La URL sin el permiso devolvió `403`. |
| Desconexión en MovieNight | El permiso anterior de la segunda sala devolvió `403`. La primera siguió leyendo su MP4 con el mismo permiso y devolvió `206`. |
| Reconexión | La segunda sesión reconectó su Drive, conservó el ID de su cinta y un invitado obtuvo un permiso nuevo que devolvió `206`. Ambas conexiones quedaron activas. |

#### Cómo repetir la validación

1. En el piloto de 3001, abre dos sesiones independientes de MovieNight. En cada consentimiento, confirma la cuenta elegida en Google y comprueba la identidad que muestra Mi Drive al regresar. Si OAuth está en modo Testing, ambas cuentas de Google deben figurar como usuarias de prueba.
2. Elige un MP4 de prueba desde la segunda conexión y verifica que cada sesión lista solo sus propias cintas. Intenta usar el ID de la otra cuenta al crear y al cambiar una sala. El servidor debe rechazarlo.
3. Crea una sala con contraseña desde cada cuenta y admite a un invitado. Desconecta Mi Drive en una sesión y comprueba que se revoca el acceso de reproducción de esa sala y que la otra sigue leyendo su MP4.
4. Vuelve a conectar la misma cuenta de Google y comprueba que su catálogo se conserva y que sus invitados pueden obtener un permiso nuevo.

Las pruebas con dos dobles de Google también cubren la renovación de credenciales y la revocación del consentimiento desde Google.

## Mi Drive en Android

- «Conectar Google Drive» y «Cambiar cuenta» usan Google Play services. Android pide `drive.file` y los permisos de identidad para una autorización con acceso renovable. Envía el código de un solo uso al backend mediante la sesión de MovieNight de la app. El servidor verifica con UserInfo el identificador estable de Google y guarda cifrado el permiso renovable. El cambio requiere confirmación, desconecta la cuenta anterior y se bloquea mientras una sala use sus cintas. Si se vuelve a elegir la misma cuenta, conserva los IDs del catálogo.
- «Agregar videos» pide solo `drive.file` al Picker oficial, con filtro `video/mp4` y selección múltiple. El servidor compara el `permissionId` de Drive del selector con el de la conexión guardada y valida cada MP4 con su permiso renovable. El permiso temporal del Picker se usa solo durante la importación. La alternativa «Gestionar Mi Drive en el navegador» sigue disponible.
- `/api/library` incluye la duración y la disponibilidad de miniatura cuando Drive las proporciona. La miniatura se pide mediante la sesión que posee la cinta, con una respuesta privada sin caché. Las cintas anteriores siguen disponibles y los metadatos se completan al revalidar los archivos. La Biblioteca y «Cambiar video» comparten tarjetas, búsqueda y orden. R2 y disco siguen como orígenes separados.
- El APK de coexistencia requiere un cliente OAuth Android en el mismo proyecto que el cliente web, registrado para `com.isra16.movienight.piloto` y la huella SHA-1 pública que devuelve `:app:signingReport`. El backend sigue usando el cliente web configurado para el piloto. La autorización real se prueba en el Infinix con `adb reverse tcp:3001 tcp:3001`. [Google Picker para Android](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker#use_the_google_picker_with_android_apps) · [Acceso renovable con Google Play services](https://developer.android.com/identity/authorization#maintain-ongoing-access)

### Verificado en el Infinix

- El 4 de diciembre de 2026, el Picker oficial volvió a Biblioteca e importó dos MP4 en la misma operación. PostgreSQL registró duración y disponibilidad de miniatura en ambos. En Biblioteca se comprobó el orden por nombre y el estado de búsqueda sin coincidencias.
- Con un APK temporal de coexistencia que permitía repetir «Conectar Google Drive», se eligió la misma cuenta en Google Play services, se completó el consentimiento y MovieNight volvió a mostrar la conexión activa. PostgreSQL registró un permiso cifrado nuevo y conservó las tres cintas de esa cuenta. Después se reinstaló el APK normal de coexistencia.
- La sala cambió a un MP4 distinto y quedó pausada en cero. Un invitado sin Google recibió un rango `206` de la nueva versión y `403` para el permiso anterior. Con una cinta de unos cuatro minutos, el Infinix y un invitado automatizado permanecieron conectados durante 35 segundos. El invitado recibió seis señales del host con avance y cinco rangos de video. En una prueba adicional con el Infinix como anfitrión y Chrome como invitado, el reproductor del navegador avanzó 36 segundos y decodificó 883 fotogramas.
- Con MovieNight piloto cerrado en el Infinix y el proceso del backend recién reiniciado, un invitado sin Google recibió un rango `206`. La misma URL sin permiso devolvió `403`.

### Pruebas automáticas

- Android con JDK 21 y `http://localhost:3001` pasó 606 pruebas y generó el APK de depuración.
- El backend pasó el lint y 295 pruebas. Se comprobó por separado en una base temporal del PostgreSQL del piloto que dos aplicaciones de la migración conservan las referencias anteriores y permiten añadir los metadatos privados.

### Límites del piloto

- Se comprobó la protección de salas en las pruebas automáticas. El consentimiento real en el Infinix volvió a enlazar la misma cuenta de Google y conservó su catálogo.
- R2 estaba deshabilitado y no había cintas en disco local para probar esos orígenes con archivos reales. Se conservó la app habitual del teléfono y se trabajó sobre el piloto de 3001.

## Selector web integrado en Android

«Agregar videos → Google Drive» usa Auth Tab, una modalidad de Android Custom Tabs con retorno de navegación. Con una conexión vigente, el backend obtiene el token con el alcance `drive.file` para Google Picker. Si Google requiere reconectar, la app usa la autorización nativa existente sin solicitar un cambio de cuenta y vuelve a abrir el selector al terminar. Se mantienen las restricciones de las salas que usan Mi Drive.

La app inicia la operación con su propia sesión. La pestaña canjea un permiso de un solo uso en la cabecera `Content-Language` del origen de Drive y recibe acceso temporal para esa selección. El servidor comprueba la sesión y la conexión al obtener el token e importar. La navegación de regreso solo despierta a Android. El resultado verificado contiene un estado y recuentos, y la Biblioteca recarga «Mis videos». Las revisiones de archivos que ya existen se confirman desde la Biblioteca web.

### Validación del selector integrado

- En `movienight-drive-piloto` (3001) y el Infinix X6871, se abrió Picker varias veces con la misma conexión vigente y sin pantallas de consentimiento. Cancelar dentro de Picker y cerrar la pestaña con Atrás regresaron a Biblioteca. Un fallo de canje activó el respaldo nativo. Se seleccionaron y procesaron dos MP4 existentes y la Biblioteca mostró «Ya estaban en Mi Drive: 2».
- Pasaron `npm run lint`, 301 pruebas de backend y 606 pruebas unitarias de Android. Quedó omitida la migración que requiere un PostgreSQL desechable. El alta de un archivo nuevo y la reconexión tras una revocación se cubrieron con datos de prueba. Se conservó la conexión real del piloto durante la prueba en el teléfono.

## Plan original del piloto compartido

Google Drive será una fuente adicional de la biblioteca. La primera versión permitirá agregar un video que ya esté en Drive, crear una sala con él y usarlo en «Cambiar cinta». Una segunda versión permitirá subir desde el equipo con Drive como destino. Las dos se pueden desarrollar y probar en local mientras se decide el hosting.

## Alcance y decisiones de producto

| Decisión | Comportamiento propuesto |
| --- | --- |
| Cuenta de Google | Una conexión de Drive compartida por la instalación. Un administrador de MovieNight la conecta, agrega videos y gestiona el acceso. Los invitados se identifican con las reglas actuales de la sala. |
| Biblioteca | Los videos de Drive y R2 aparecen juntos. Disco local conserva su flujo y aparece como origen cuando ese modo está disponible. Cada video indica de dónde viene. |
| Uso de la biblioteca | Las personas con acceso a la biblioteca pueden usar los títulos que agregó el administrador. Crear una sala aplica la política de cuentas y la contraseña opcional de siempre. Cambiar la cinta de una sala exige la misma autorización de propietario que hoy. |
| Destino de subida | R2 sigue siendo el destino predeterminado cuando está configurado. En la segunda versión, un administrador con Drive conectado puede elegir Drive para una subida nueva. El destino se elige por archivo. |
| Quitar de la biblioteca | «Quitar de la biblioteca» desvincula la entrada de Drive. El archivo se conserva en Google Drive. Una entrada en uso en cualquier sala exige cambiar la cinta o cerrar la sala antes de quitarla. |

El objetivo es usar Drive sin gasto adicional. Una cuenta personal incluye hasta 15 GB compartidos con Gmail y Google Fotos. La integración usará el nivel estándar gratuito de la API, con sus cuotas. Si se agota el espacio o la cuota disponible, la interfaz mostrará el motivo y permitirá volver a elegir una cinta o un destino. Como MovieNight retransmitirá los videos privados de Drive, la capacidad del servidor se medirá por separado. [Almacenamiento de Google](https://support.google.com/accounts/answer/9312312) · [Cuotas y niveles de la API](https://developers.google.com/workspace/drive/api/guides/quotas)

El piloto de reproducción directa será local. Para usar Drive por internet, MovieNight necesitará un origen HTTPS cuyo proveedor admita ese tráfico de video. Cloudflare aplica restricciones de video a los hostnames públicos de Tunnel en Free, Pro y Business, incluso si el archivo está almacenado en otra parte. Según el hosting que se elija, se podrá servir MovieNight por un origen compatible o evaluar una acción explícita «Preparar en R2 para ver en sala» que copie temporalmente solo la película elegida. Ninguna de esas decisiones hace falta para implementar la biblioteca y probar el reproductor en local. [Política de entrega de video de Cloudflare](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/)

Si se implementa la copia temporal, usar R2 Standard y una reserva de capacidad antes de iniciar cada copia. El margen se calcula sobre el uso total de la cuenta, incluidas las cintas existentes y las copias en curso. Mostrar «Espacio insuficiente en R2» si se alcanza el margen o no se puede comprobar el uso. Eliminar la copia cuando venza, siempre que ninguna sala la esté usando. La capa gratuita de R2 Standard incluye 10 GB-mes y cupos mensuales de operaciones, por lo que el límite interno y la limpieza ayudan a controlar costos. La posibilidad de reproducir fuera de casa sin gastar queda condicionada al hosting y al uso de sus cuotas. [Precios de R2](https://developers.cloudflare.com/r2/pricing/)

## Interfaz y experiencia de uso

### Inicio, biblioteca y panel de administración

| Pantalla | Acción principal | Estados y navegación |
| --- | --- | --- |
| Inicio | «Subir desde mi equipo» y «Elegir de la biblioteca». | La biblioteca es el punto de entrada a videos ya guardados. El formulario de subida existente sigue disponible. |
| Biblioteca | «Usar» en cada cinta. Para el administrador, «Agregar desde Google Drive». | Mostrar título, tamaño y origen con texto visible. Filtros «Todos», «Cloudflare R2», «Google Drive» y «Disco local» según orígenes habilitados o presentes. Diferenciar lista vacía, filtro sin resultados, carga y error de un proveedor. Si Drive falla, las cintas de R2 y disco siguen visibles y utilizables. |
| Biblioteca desde una sala | El botón de la fila dice «Cambiar a esta cinta». | Mostrar un enlace «Volver a la sala» y conservar el contexto al abrir o cancelar el selector. El cambio se aplica al confirmar y vuelve a la sala actual. La resolución del servidor decide quién puede cambiarla. |
| Administración | Una sección «Google Drive» con «Conectar», «Volver a conectar» o «Desconectar». | Mostrar estado, cuenta conectada al administrador y acción correctiva. Antes de desconectar, indicar cuántas salas usan Drive y cómo les afectaría. En el piloto, pedir cambiar esas salas de cinta o cerrarlas antes de desconectar. |
| Sala | Reutilizar el aviso del reproductor para «Cargando video», «Reconectando» y «Reintentar video». | Mantener acceso a chat, participantes y subtítulos durante un error. Al invitado se le muestra una acción local. El administrador ve en el panel los problemas de credenciales. El propietario tiene «Cambiar cinta» cuando la fuente sigue sin estar disponible. |

En escritorio, colocar los filtros junto a «Agregar desde Google Drive» sobre la lista de cintas. En móvil, apilar el botón y los filtros por encima de las filas, con título y origen antes de la acción «Usar». Mostrar el estado de Drive junto al filtro o la acción de Drive, sin ocupar el reproductor o tapar la lista de otros orígenes.

### Agregar y usar un video

1. El administrador pulsa «Agregar desde Google Drive». Si falta la conexión, la interfaz explica el paso «Conectar Google Drive» y vuelve a la biblioteca al terminar. Si venía de una sala, conserva ese contexto y vuelve a validar su permiso.
2. Google Picker muestra archivos de video seleccionables. Al elegir uno, MovieNight muestra «Verificando video». El servidor consulta el archivo y registra la entrada solo al completar la validación. Si ya existe, muestra la entrada existente y permite usarla.
3. La biblioteca enfoca la fila nueva y anuncia «Video agregado». Un aviso previo informa que las personas con acceso a la biblioteca podrán usar ese video en una sala. Al cancelar, el foco vuelve al botón de origen y se conserva la selección previa de la sala.
4. «Usar» abre el diálogo de contraseña opcional al crear una sala. En una sala existente, se confirma el cambio y el reproductor arranca pausado desde el inicio de la nueva cinta. La cinta anterior sigue funcionando mientras se valida la selección.
5. El invitado entra con el enlace y, cuando corresponda, con la cuenta o la contraseña de MovieNight. Ve el mismo reproductor y los mismos controles de volumen, pantalla completa y recuperación de reproducción automática.

| Estado | Mensaje y acción |
| --- | --- |
| Google devuelve el control después de cancelar | «Selección cancelada». Se puede abrir el selector otra vez desde el mismo punto. |
| Archivo sin permiso de descarga o eliminado | «Este video ya no está disponible en Drive». El propietario puede cambiar de cinta. El administrador puede volver a seleccionarlo si recupera el permiso. |
| Cuenta desconectada o permiso revocado | El administrador ve «Vuelve a conectar Google Drive». El invitado ve «La fuente del video no está disponible». El chat permanece activo. |
| Error temporal o cuota agotada | «Drive no responde por ahora. Reintentar». Ofrecer un reintento y conservar la selección. Si la sala ya tenía otra cinta, mantenerla mientras se valida el cambio. |
| Formato que el navegador no puede reproducir | «Este navegador no pudo reproducir el video». Sugerir un MP4 con H.264 y AAC como formato inicial del piloto. |
| Corte de red o reproducción bloqueada | «Reconectando» o «Reanudar video», según la causa. Al recuperar la fuente, aplicar la última posición y el estado de pausa del host. |

Usar los estilos, diálogos y botones del videoclub actual. Los controles deben funcionar con teclado, tener foco visible y nombre accesible, y seguir siendo utilizables con nombres largos y en pantallas estrechas. Anunciar cambios relevantes con `aria-live`, conservar el foco al cerrar el selector o diálogo y probar el regreso desde Google en Safari, Android y modo PWA. La UI muestra destinos y acciones con texto además de iconos o color. [Inicio](../public/index.html) · [Biblioteca](../public/library.html) · [Sala](../public/room.html)

## Diseño técnico

### Conexión de Google y validación del archivo

- Agregar Drive detrás de una opción de configuración desactivada inicialmente. La configuración habilitada requiere cliente OAuth web, proyecto de Google y callback exacto de la instalación. En producción, el callback debe usar el origen HTTPS canónico. Usar credenciales y proyecto de pruebas separados cuando se configure el piloto.
- Usar autorización OAuth del lado servidor, con `state` de un solo uso, asociado a la sesión administradora y con vencimiento breve. Solicitar `access_type=offline` y el alcance `drive.file` para los archivos elegidos con Google Picker. Revalidar el rol en el callback. Permitir solo destinos de retorno internos validados. Si Google revoca el acceso, marcar la conexión para volver a conectarla. En un proyecto externo en modo Testing con `drive.file`, Google emite refresh tokens que vencen a los siete días. Prever ese vencimiento en el piloto y revisar el estado de publicación de OAuth antes de un uso sostenido. [OAuth para aplicaciones web](https://developers.google.com/identity/protocols/oauth2/web-server) · [Vigencia de credenciales](https://developers.google.com/identity/protocols/oauth2#expiration) · [Alcances de Drive](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
- Guardar el refresh token cifrado en PostgreSQL con una clave de instalación separada. Mantener el access token de reproducción en memoria del servidor y coalescer las renovaciones concurrentes de la conexión. Para Google Picker, entregar un access token de corta duración solo al administrador que abre el selector, conservado en memoria de esa página. La API key del selector se restringe a Picker y a los orígenes habilitados. Cargar el selector en la pantalla de importación y limitar allí los orígenes que necesiten `script-src`, `frame-src` y `connect-src`. Mantener las demás páginas con su CSP actual. [Google Picker para web](https://developers.google.com/workspace/drive/picker/guides/web-picker)
- Al agregar, usar el ID devuelto por Picker y obtener los metadatos desde Drive con la conexión guardada. Comprobar `capabilities.canDownload`, tamaño, estado de papelera, tipo de archivo y permiso de acceso. Leer solo los primeros bytes necesarios con el validador existente. La firma del archivo valida el contenedor. La reproducción real confirma los códecs. Iniciar el piloto con MP4 H.264/AAC. Manejar por separado un archivo bloqueado por Google, una credencial revocada y un error transitorio. [Recursos de archivo en Drive](https://developers.google.com/workspace/drive/api/reference/rest/v3/files) · [Validador existente](../lib/fileValidation.js)

### Referencias, catálogo y rutas

- Agregar migraciones aditivas para la conexión y el catálogo Drive. Cada entrada guarda un ID interno opaco, conexión, ID de archivo Drive, nombre, tamaño, tipo, revisión de contenido si está disponible, fecha y disponibilidad. Usar unicidad por conexión y archivo para hacer la importación idempotente, incluso si se repite tras perder la respuesta. La conexión queda asociada a una identidad de Google. Una reconexión de otra cuenta necesita confirmación y sus archivos se seleccionan de nuevo.
- Resolver referencias por proveedor. Las nuevas selecciones de biblioteca llevan explícitamente el origen y la referencia. Un ID de catálogo Drive se busca en PostgreSQL antes de llamar a Google. Las referencias antiguas y la opción de subida del navegador mantienen sus rutas y sus formatos. Las salas existentes en Redis se hidratan con `videoFile`; las nuevas referencias Drive guardan el ID interno y una versión de cinta, sin persistir rutas temporales de reproducción. El aviso de chat usa el título y nunca deduce el nombre de una ruta privada. [Resolución actual](../lib/uploadReference.js) · [Persistencia de salas](../lib/roomStore.js)
- Usar una respuesta nueva para la biblioteca combinada, con `items` y estados de proveedores. La ruta actual devuelve un arreglo y queda disponible para los clientes anteriores. El catálogo local de Drive permite listar las entradas durante una interrupción del proveedor. Una sincronización acotada de metadatos actualiza la disponibilidad. Antes de crear o cambiar una sala, comprobar acceso al archivo seleccionado. Un `403` o `404` es distinto de un `429`, `5xx` o timeout y se presenta de forma acorde.
- Reusar las rutas de crear y cambiar sala con un campo de referencia Drive explícito y mutuamente excluyente con `filename`. Reusar la política de creación, password de sala, autorización del propietario y anuncios actuales. Validar la cinta nueva antes de modificar la sala. Volver a comprobar sala, propietario y versión al terminar el trabajo asíncrono; si otra operación ya cambió la cinta, devolver un conflicto con opción de volver a elegir. Guardar la fuente y la posición inicial en Redis antes de confirmar el cambio y emitirlo. El camino actual de `saveRoom` absorbe errores; la operación de cambiar la fuente necesita recibir el resultado de persistencia y mantener la cinta anterior si falla. [Rutas y sincronización actuales](../server.js) · [Guardado en Redis](../lib/roomStore.js)
- Para desvincular, comprobar que ninguna sala activa referencia esa entrada. Serializar selección y desvinculación para un mismo video en la única instancia actual; validar de nuevo al confirmar tras esperas a Google o Redis. La expiración o cierre de una sala libera su uso, mientras la entrada de biblioteca permanece. Si cambia la revisión de contenido del mismo archivo, exigir confirmación del administrador antes de usar la versión nueva. Detectar el cambio al revalidar los metadatos y al observar respuestas incompatibles durante la reproducción. Un stream activo de una versión incompatible se interrumpe y la sala informa el cambio.

| Operación | Validación de MovieNight | Resultado |
| --- | --- | --- |
| Consultar biblioteca combinada | Acceso actual a la biblioteca | Entradas con origen y estado, sin tokens ni IDs de Google. |
| Conectar, importar, reconectar o desvincular Drive | Sesión de administrador y control de origen en mutaciones | Conexión o entrada confirmada, con errores de proveedor acotados. |
| Crear sala con entrada Drive | Política de creación y acceso a la biblioteca | Sala con contraseña opcional y referencia persistida. |
| Cambiar cinta a una entrada Drive | Propietario autorizado y sala aún vigente | Nueva versión de cinta, posición cero y pausa inicial. |
| Solicitar reproducción privada | Admisión previa de ese participante en esa sala y esa versión | Credencial HTTP temporal y ruta de video del propio sitio. |

### Reproducción privada y sincronización

1. **Admisión.** Socket.IO valida la sala, la contraseña y la política de cuentas. Solo al socket admitido se le envía un comprobante temporal de un solo uso cuando la cinta es Drive. Se asocia a sala, conexión y versión de cinta. El endpoint público de información de sala conserva su respuesta previa a la admisión. [Admisión actual](../server.js#L2155)
2. **Canje.** La página envía el comprobante por POST del mismo origen. El servidor vuelve a verificar la conexión admitida y emite una cookie de reproducción opaca `HttpOnly`, `Secure` en HTTPS y `SameSite=Lax`. Su alcance se limita a `/api/room/:id/media/:playbackId`, con un identificador de reproducción por pestaña que por sí solo carece de autorización. El comprobante viaja solo en el cuerpo del POST. Limitar comprobantes pendientes, fijar su vencimiento y revocar el acceso al salir, expulsar, cerrar, cambiar de cinta o perder la conexión. Una reconexión válida puede obtener otro acceso y reanudar la misma cinta. Los permisos temporales desaparecen en un reinicio y se emiten otra vez al volver a entrar.
3. **Transferencia HTTP.** La ruta de video valida el acceso antes de consultar Drive. Reenvía rangos simples a `files.get` con `alt=media`. Dar soporte a `GET`, `HEAD`, rangos abiertos y de sufijo, respuestas `200` y `206`, y `416` con el tamaño cuando el rango no se puede satisfacer. Validar que la respuesta de Drive corresponda al tramo pedido antes de transmitirla. Servir por streaming con memoria acotada, abortar la descarga de Google si se cierra el navegador y mantener un registro acotado de streams activos para poder terminarlos al revocar el permiso. Usar `Cache-Control: private, no-store` y comprobar que el navegador, el service worker y cualquier proxy del origen compatible respeten la exclusión de caché. [Descargas parciales de Drive](https://developers.google.com/workspace/drive/api/guides/manage-downloads#partial_download) · [Comportamiento de caché de Cloudflare](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)
4. **Sincronización.** Usar el reproductor HTML actual. Preparar `loadedmetadata` antes de asignar la nueva fuente, comparar por versión de cinta y descartar eventos, promesas y tickets de una selección anterior. Aplicar el último estado del host cuando el video esté listo. Si se renueva el acceso a la misma cinta, conservar su posición lógica y evitar que la recuperación local emita play, pausa o seek al resto. Mantener los subtítulos manuales de la sala según la política actual y verificar su comportamiento al cambiar entre proveedores. [Reproductor actual](../public/js/room.js#L437)

Separar los límites del streaming del contador general de peticiones JSON. Limitar streams simultáneos y ráfagas de rangos por permiso, sala y conexión, con margen para navegadores bajo la misma red. Medir antes de fijar valores. Reintentar fallos transitorios con demoras acotadas antes de enviar bytes. Tras iniciar una respuesta interrumpida, dejar que el reproductor solicite de nuevo el tramo. Registrar estado, latencia y bytes por proveedor con identificadores internos. Redactar credenciales, cookies, códigos OAuth y cabeceras sensibles en Pino y Sentry. [Límites de la API de Drive](https://developers.google.com/workspace/drive/api/guides/quotas)

### Subidas nuevas a Drive después del piloto

- En «Subir desde mi equipo», mostrar «Guardar en» cuando Drive esté listo y autorizado para ese usuario. Mantener R2 preseleccionado. Mostrar nombre, tamaño, progreso confirmado, errores de cuota, «Reanudar» y «Cancelar». Tras recargar la página, pedir seleccionar el mismo archivo antes de reanudarlo.
- Usar carga reanudable de Drive. El servidor crea la sesión y guarda su URI cifrada, asociada al administrador, archivo y plazo. El navegador manda fragmentos acotados del mismo origen y el servidor los transmite a Drive. Serializar fragmentos por subida y consultar el desplazamiento confirmado tras una interrupción. La prueba del túnel fijará un tamaño compatible con el límite de petición, usando múltiplos de 256 KiB salvo el último. La barra avanza por bytes aceptados por Drive. [Protocolo de subidas reanudables](https://developers.google.com/workspace/drive/api/guides/manage-uploads) · [Límite de petición en Cloudflare](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/)
- Aplicar límites de tamaño y concurrencia antes de abrir la sesión. Validar los primeros bytes y volver a verificar el archivo final antes de registrarlo. Crear la sala o cambiar la cinta solo al confirmar los metadatos y la existencia del archivo completo. Si se pierde la respuesta final, conciliar por el ID de subida y reutilizar la entrada obtenida. Al cancelar, abortar el stream y limpiar solo archivos huérfanos creados por MovieNight para esa subida. Conservar los videos preexistentes elegidos desde Drive.

## Fases, pruebas y criterios de aceptación

| Fase | Entregable | Criterio para pasar a la siguiente |
| --- | --- | --- |
| 1. Compatibilidad de biblioteca y salas | Referencias por proveedor, catálogo y flag desactivado. | Los listados y flujos de disco/R2 pasan las regresiones. Una sala de Redis anterior abre, sincroniza y permite cambiar la cinta. |
| 2. Conexión e importación | Panel de administrador, Picker y biblioteca combinada. | El administrador conecta, agrega, cancela, repite la importación y recupera el acceso. El archivo elegido aparece una vez y queda privado en Drive. El resto de la biblioteca funciona con Drive interrumpido. |
| 3. Reproducción privada | Autorización HTTP, streaming y UX completa de la sala. | Pruebas automáticas y sesión real con host y tres invitados. Funcionan la contraseña, pausa, seek, cambio de origen, autoplay, pantalla completa móvil, subtítulos y reconexión tras un corte de Wi‑Fi. Un enlace de video copiado por sí solo no concede acceso. |
| 4. Subidas desde el equipo | Selector de destino, subida reanudable y cancelación. | Subida real por encima del límite de petición individual del túnel, interrupción y reanudación con el mismo archivo, persistencia tras reinicio y limpieza de cancelación sin duplicados. Subidas y cancelaciones de R2 pasan sus propias regresiones. |

### Pruebas automatizadas y de navegador

- **Datos y permisos.** Migraciones en una base desechable, recuperación de salas legadas y nuevas desde Redis, retorno seguro de OAuth, estado vencido, rol admin revocado durante el flujo, cuenta distinta, renovación concurrente, permiso vencido o expulsión y revocación del stream en curso. Probar dos pestañas y dos salas para comprobar que cada una conserva su acceso propio.
- **HTTP y proveedor.** Usar un servidor de Drive simulado para validar rangos, cabeceras, memoria, aborto, reintentos, cancelación, error a mitad de stream, archivo modificado, cuota, credencial inválida y respuestas inesperadas. Cubrir carreras de importar dos veces, cambiar dos veces y desvincular mientras se crea una sala. Verificar que una selección fallida conserva la fuente anterior y que las credenciales no aparecen en logs, métricas ni cachés.
- **Interacción.** Probar Chrome/Edge y Firefox en escritorio, Safari en iOS y Chrome en Android. Incluir ancho móvil, teclado, lector de pantalla, ventana del selector cancelada, conexión externa interrumpida, doble clic y vuelta a la sala desde la biblioteca. Cubrir una cuenta administradora, un usuario de biblioteca y un invitado anónimo. La prueba del invitado usa el flujo normal de MovieNight para entrar, salir y volver a entrar.
- **Rendimiento del piloto.** Comparar la misma película MP4 con R2 y Drive, en el entorno donde se vaya a usar. Registrar tiempo hasta primer cuadro, reproducción interrumpida por carga, desfase después del seek o reconexión, Mbps y memoria del servidor. Como guía inicial, proponer primer cuadro en hasta 5 s en 9 de 10 arranques con conexión estable y desfase de hasta 1,5 s en 95 % de las muestras después de dos heartbeats. Registrar las condiciones y ajustar esos objetivos a la medición. El ancho de banda de origen para cuatro espectadores simultáneos puede acercarse a cuatro veces la tasa del video, más el costo de buffering y reintentos. Usar los resultados para decidir cuántas conexiones habilitar con Drive.

## Activación y recuperación operativa

- Empezar con fixtures, Redis/PostgreSQL desechables y una cuenta de prueba con videos seleccionados. Configurar un entorno de pruebas antes de anunciar Drive a la biblioteca. Mantener registros y límites específicos del proveedor. La caída de Drive se muestra como degradación de Drive, con salud y funcionamiento de los demás proveedores evaluados de forma independiente.
- Usar controles separados para impedir nuevas importaciones/subidas y para pausar la reproducción de Drive. Si hay un incidente, frenar nuevas selecciones, avisar en la biblioteca y permitir cambiar las salas afectadas a R2. Para volver a una versión del código que antecede al soporte Drive, cambia las cintas de las salas Drive o deja que expiren antes de revertir. Conservar las migraciones aditivas y el catálogo para recuperar la función después.
- Ejecutar `npm test`, `npm run lint` y la matriz de aceptación en el entorno de prueba. El último CI del repo reportó un fallo previo al inicio de jobs; comprobar los resultados locales y recuperar la señal remota antes de usarla como evidencia de aceptación. Documentar conexión, recuperación OAuth, cuotas y procedimiento de pausa para el administrador. [Última ejecución de CI comprobada](https://github.com/isra16class-byte/movienight/actions/runs/47277209874)
