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

La función corre en `gru1` (São Paulo): crea la base de Turso en la región más cercana para que cada consulta sea rápida.

## Identidad de marca

Colores definidos como variables CSS en `public/index.html` (`:root`): carbón `#1d1f21`, jade `#1fa37a`, oro `#d9b25e`, marfil `#f1eee4`. Tipografía Poppins (400/600/700). El logo se genera con la constante `LOGO`; los íconos están en `public/icon.svg` y los PNG derivados.

## Local

```bash
npm install && npm start   # http://localhost:3000 · usuario admin1 / cambiar123
```
