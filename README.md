# ÁUREO · Barbería

Sistema de gestión de la barbería: reservas públicas (QR), registro de cortes y ventas, agenda, clientes, reportes y pago semanal.

- `public/index.html` — toda la app (página pública + panel), sin build.
- `api/index.js` — API Express (función de Vercel) sobre Turso/libSQL.

## Variables de entorno (Vercel)

| Variable | Uso |
|---|---|
| `SECRET` | **Obligatoria.** Firma las sesiones. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Base de datos. |
| `SHOP_WHATSAPP` | Número del negocio (ej. `573001234567`) para el botón de WhatsApp. |
| `GOOGLE_SCRIPT_URL`, `GOOGLE_SCRIPT_SECRET` | Opcional: espejo en Google Sheets. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Opcional: llaves de los avisos push. Si no están, la app las genera sola la primera vez y las guarda en la base de datos. |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD` | Opcional: cuenta de Gmail que envía a cada barbero sus citas como invitación de calendario (gratis). La contraseña es una "contraseña de aplicación" de Google, no la clave normal. También sirve `SMTP_URL` + `MAIL_FROM` con otro proveedor. |
| `EXPORT_KEY` | Opcional: exportar CSV con `?key=`. |
| `INIT_PASS` | Solo para una base nueva: clave inicial de los usuarios de ejemplo. Sin ella se generan claves aleatorias y se muestran una vez en el registro del servidor. |
| `SUPERADMIN_USER` / `SUPERADMIN_PASS` | Crean **una sola vez** la cuenta de la página central (`/plataforma`). Usuario de 3 a 30 letras o números que no use ningún negocio; clave de al menos 8 caracteres (al entrar pide cambiarla por una de 10 o más). Cuando ya existe la cuenta, estas variables no hacen nada: se pueden borrar. |
| `ALLOW_LOCAL_ICS` | Solo pruebas locales (`1`): permite calendarios personales en direcciones locales. En Vercel no tiene efecto. |

La función corre en `gru1` (São Paulo): crea la base de Turso en la región más cercana para que cada consulta sea rápida.

## Identidad de marca

Colores definidos como variables CSS en `public/index.html` (`:root`): carbón `#1d1f21`, jade `#1fa37a`, oro `#d9b25e`, marfil `#f1eee4`. Tipografía Poppins (400/600/700). El logo se genera con la constante `LOGO`; los íconos están en `public/icon.svg` y los PNG derivados.

## Local

```bash
npm install
INIT_PASS=prueba123 npm start   # http://localhost:3000 · usuario admin1 / prueba123 (pide cambiarla)
npm test                        # pruebas de seguridad y de separación entre negocios (base temporal)
```

## Página central de la plataforma (`/plataforma`)

Cuenta propia de superadmin (no es miembro de ningún negocio; con ella no se entra al panel de una barbería y con una cuenta
de barbería no se entra aquí). Sesión aparte (cookie `pt`, solo para `/api/platform`, 12 horas). Permite:

- **Crear un negocio a la medida**: nombre, enlace (`/b/<enlace>`), dueño, servicios, adicionales, productos, barberos con su
  horario, reglas y pagos; todo en una sola transacción. Devuelve las claves temporales y un mensaje de bienvenida.
- **Estados**: *en prueba* (funciona por su enlace, para ensayar), *activo* y *suspendido* (su equipo no entra y su página de
  reservas no abre; no se borra nada).
- **Soporte solo lectura**: abre el panel del negocio como lo ve su dueño, por 2 horas, sin poder cambiar nada.
- **Nueva clave temporal para el dueño**, **copia de seguridad completa** y **registro** de todo lo que se hace aquí.

El código está en `lib/platform.js` (fuera de `api/` para que Vercel no lo convierta en otra función) y `public/plataforma.html`.

## Aplicación de Android y app web para iPhone

- **Android (`mobile/`)**: Capacitor 9 empaqueta la MISMA `public/index.html` (no se duplica código; `mobile/build.js` solo
  agrega la dirección del servidor y el nombre). Es solo el panel (dueños, administradores y barberos); los clientes siguen
  reservando en la web. La app entra con un token en `Authorization: Bearer` (no usa cookies) y el servidor solo acepta
  llamadas de otro origen desde `https://localhost` y `capacitor://localhost`, sin cookies, y nunca para `/api/platform`.
- **Compilación**: `.github/workflows/android.yml` compila el APK en GitHub. En `main` lo publica en la versión
  `android-prueba` (descarga directa: `releases/download/android-prueba/plataforma-barberias.apk`). En ramas solo compila.
- **Llave de firma**: secretos del repositorio `ANDROID_KEYSTORE_B64` (archivo .keystore en base64) y `ANDROID_KEYSTORE_PASS`.
  Sin ellos se firma con una llave temporal y para actualizar hay que desinstalar la versión anterior. Guarda la llave:
  es la misma que se usará para Google Play.
- **iPhone**: app web instalada en la pantalla de inicio (Safari › Compartir › Agregar a inicio), con avisos desde iOS 16.4.
  Cada negocio se instala con su nombre (`/api/public/manifest?b=<enlace>`) y abre su propio enlace. El panel muestra
  "Usa … como app" y la guía en Cuenta › Instalar en mi celular.
- Nombre provisional: "Plataforma Barberías" (`mobile/capacitor.config.json`, `appId co.plataformabarberias.panel`).
  Cámbialo antes de subir a Google Play: el `appId` no se puede cambiar después de publicar.
- Los avisos dentro de la app de Android (Firebase) quedan para la siguiente entrega.

## Varios negocios en el mismo sistema

Cada dato (clientes, servicios, productos, cortes, ventas, citas, horarios, ausencias, pagos) pertenece a un negocio
(`business_id`). ÁUREO es el negocio 1. El servidor toma el negocio de la sesión de la persona (su acceso en `memberships`)
y **todas** las consultas filtran por él: nunca se toma del navegador. Cada barbero, servicio o producto que llega en una
petición se valida dentro del negocio. La página de reservas usa `?b=<slug>` (sin él, ÁUREO); los enlaces de una cita
llevan al negocio de esa cita. La copia completa y la hoja de Google (`GOOGLE_SCRIPT_URL`, `EXPORT_KEY`) son de ÁUREO.

Al existir un segundo negocio, el sistema cambia una sola vez los únicos de `clients`, `services`, `products` y `payouts`
para que sean por negocio; la versión anterior de cada tabla queda guardada como `_old_<tabla>`.

## Seguridad de las sesiones

- Cambiar la clave, usar "Cerrar sesión en todos mis dispositivos", poner una clave nueva a alguien o desactivarlo cierra todas sus sesiones abiertas.
- 5 intentos fallidos seguidos bloquean ese usuario 15 minutos (20 por conexión).
- Mientras alguien tenga una clave temporal, el servidor solo le permite cambiarla.

## Copia de respaldo de la base (antes de cualquier migración)

Lo más sencillo: **página central (`/plataforma`) › Copia de seguridad** (solo la cuenta de superadmin: la copia trae todos los negocios). Cada negocio descarga sus propios cortes, ventas y clientes desde Ajustes › Exportar y QR. Baja un archivo `.sql` con la estructura y todos los datos; se restaura en una base nueva con `turso db shell <base-nueva> < archivo.sql`.

También con la [CLI de Turso](https://docs.turso.tech/cli/introduction) y la sesión iniciada (`turso auth login`):

```bash
turso db list                                            # nombre de la base de producción
turso db shell <base> .dump > respaldo-$(date +%F).sql   # copia en un archivo
turso db create aureo-staging --from-db <base>           # copia para pruebas
```

