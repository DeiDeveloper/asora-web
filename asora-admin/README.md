# ASORA Paraguay

La versión preparada para publicar en Cloudflare Workers usa D1 para conservar avistamientos, agenda y reservas, y Durable Objects para la sincronización en vivo por WebSocket. El sitio no incluye avistamientos de ejemplo: el mapa muestra solo los reportes enviados por usuarios.

## Publicar en Cloudflare (plan gratuito)

Necesitás Node.js 24 o posterior, una cuenta gratuita de Cloudflare y acceso a este repositorio. Ejecutá los comandos desde la carpeta `cloudflare` en PowerShell:

```powershell
cd .\cloudflare
npm install
npx wrangler login
```

La base D1 `asora-paraguay` ya está creada y vinculada en `wrangler.jsonc`. Si desplegás una copia en otra cuenta, ejecutá `npm run db:create` y reemplazá allí el `database_id` por el que informe Wrangler. Aplicá el esquema remoto:

```powershell
npm run db:migrate:remote
```

Configurá los secretos de administración; no los guardes en el repositorio ni los compartas por chat:

1. Ejecutá `npm run hash-admin`, escribí una contraseña única de al menos 16 caracteres y copiá el hash que imprime.
2. Ejecutá `npx wrangler secret put ADMIN_PASSWORD_HASH` y pegá ese hash en la terminal.
3. Generá y carga el secreto de sesión:

   ```powershell
   $sessionSecret = node -p "require('node:crypto').randomBytes(48).toString('base64url')"
   $sessionSecret | npx wrangler secret put SESSION_SECRET
   Remove-Variable sessionSecret
   ```

Finalmente, genera los archivos del sitio y publícalos:

```powershell
npm run deploy
```

Wrangler mostrará la dirección pública de la aplicación. Abrí esa dirección para usar el sitio y añadí `/admin` para entrar a la consola privada.

## Desarrollo local

Con las dependencias instaladas, ejecutá:

```powershell
npm run build
npm run db:migrate:local
npm run dev
```

El sitio queda en `http://localhost:8787` y la consola en `http://localhost:8787/admin`. Para probar el inicio de sesión local, crea `.dev.vars` con `ADMIN_PASSWORD_HASH` y `SESSION_SECRET`; ese archivo está excluido de Git.

## Qué hace la aplicación

- Los visitantes marcan manualmente en el mapa el punto de cada avistamiento. La geolocalización solo centra el mapa.
- Los reportes, actividades y reservas se conservan en D1 y se sincronizan en vivo.
- La consola privada permite revisar/eliminar avistamientos, publicar actividades y administrar reservas. Los datos personales de las reservas no se envían a las conexiones públicas.
- Las imágenes de hasta 1 MB se guardan como datos asociados al reporte en D1 para respetar el máximo de 2 MB por fila del plan gratuito.

El plan gratuito tiene límites de uso sujetos a cambios de Cloudflare. Si se alcanzan, algunas operaciones pueden ser rechazadas hasta que se restablezca la cuota o se cambie de plan.

## Backend Node anterior

`server.js`, `server.test.js`, el Dockerfile y `render.yaml` pertenecen al despliegue local/anterior. No se usan para publicar la versión Cloudflare.
