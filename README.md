# ASORA Paraguay

Aplicación web para reportes comunitarios de aves, agenda y reservas. El sitio y la API se publican juntos en Cloudflare Workers: D1 conserva los datos y un Durable Object distribuye las actualizaciones en tiempo real.

## Desarrollo local

Requisitos: Node.js 24 o posterior.

Desde PowerShell, en la carpeta `cloudflare`:

```powershell
npm install
npm run build
npm run db:migrate:local
npm run dev
```

La web queda en `http://localhost:8787` y la consola privada en `http://localhost:8787/admin`.

## Publicar en Cloudflare

Necesitás una cuenta de Cloudflare. Desde `cloudflare`:

```powershell
npx wrangler login
npm run db:migrate:remote
```

La base D1 `asora-paraguay` ya está creada y vinculada en `wrangler.jsonc`. Si estás desplegando una copia en otra cuenta, ejecutá `npm run db:create` y reemplazá allí el `database_id` por el que informe Wrangler. Configurá los secretos:

```powershell
npm run hash-admin
npx wrangler secret put ADMIN_PASSWORD_HASH
```

`hash-admin` solicita una contraseña administrativa única de al menos 16 caracteres y genera el hash para cargar como secreto. No guardes la contraseña ni el hash en el repositorio.

Generá y carga también el secreto para firmar las sesiones:

```powershell
$sessionSecret = node -p "require('node:crypto').randomBytes(48).toString('base64url')"
$sessionSecret | npx wrangler secret put SESSION_SECRET
Remove-Variable sessionSecret
```

Finalmente, compila los recursos web y publica el Worker:

```powershell
npm run deploy
```

Wrangler informa la URL pública. Abrí esa dirección para el sitio y añadí `/admin` para la consola.

## Funcionamiento

- Los avistamientos provienen de reportes enviados por usuarios; no hay ubicaciones precargadas.
- La ubicación del dispositivo solo centra el mapa. El usuario marca manualmente el punto del avistamiento.
- Los reportes y las actividades se guardan en D1 y las actualizaciones públicas se transmiten en vivo.
- Las reservas y sus datos personales solo se entregan a la consola administrativa autenticada.
- La web, la API y el canal de actualizaciones comparten el mismo origen. GitHub Pages sirve archivos estáticos y no reemplaza el despliegue del Worker.

## Validación

```powershell
npm test
npm run check
```

El sitio requiere conexión a Internet para cargar los mapas y permiso del navegador para centrar la ubicación actual. Si no se concede el permiso, el punto se puede seleccionar manualmente.
