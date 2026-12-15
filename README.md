# ASORA Paraguay: web, API y consola privada

El servicio Node.js aloja el sitio público, una API compartida y la consola administrativa privada. Los avistamientos y reservas se guardan en SQLite; la agenda pública contiene solo actividades futuras que se publiquen desde la consola.

## Requisitos

- Node.js 24 o posterior (usa `node:sqlite`; no necesita paquetes npm externos).
- Para compartir los datos entre personas, el servicio debe estar publicado en Internet con HTTPS y almacenamiento persistente.

## Desarrollo local

Desde esta carpeta:

```powershell
node --version
npm.cmd test
npm.cmd start
```

La web queda en `http://localhost:4173/` y la consola en `http://localhost:4173/admin`. Para iniciar sesión localmente también hay que configurar `ADMIN_PASSWORD_HASH` y `SESSION_SECRET`; en producción son obligatorios.

Generá un hash interactivo de la contraseña administrativa:

```powershell
node server.js --hash-admin
```

Guardá el valor que imprime en `ADMIN_PASSWORD_HASH` como variable secreta del alojamiento. Usá una contraseña única de al menos 16 caracteres y no la publiques en el repositorio.

Variables:

| Variable | Uso |
| --- | --- |
| `PORT` | Puerto HTTP asignado por la plataforma (predeterminado: `4173`). |
| `DATA_DIR` | Carpeta persistente para `asora.sqlite` (predeterminado local: `asora-admin/data`). |
| `ADMIN_PASSWORD_HASH` | Hash generado por `node server.js --hash-admin`. |
| `SESSION_SECRET` | Secreto aleatorio de al menos 32 caracteres para firmar sesiones. |
| `ALLOWED_ORIGINS` | Orígenes web adicionales permitidos; normalmente no se necesita porque la API y la web comparten origen. |

## Publicar en Render

El archivo `../render.yaml` define un servicio Docker con HTTPS de Render, comprobación de salud y disco persistente montado en `/var/data`. El plan configurado requiere soporte de disco persistente.

1. Subí este proyecto a un repositorio privado de GitHub.
2. En la raíz del proyecto generá el hash: `node asora-admin/server.js --hash-admin`.
3. En Render, creá un Blueprint desde ese repositorio y cargá el hash solicitado como `ADMIN_PASSWORD_HASH`. Render genera `SESSION_SECRET`.
4. Esperá que `/api/health` esté disponible; abrí la URL del sitio y `/admin`.
5. Iniciá sesión y publicá las fechas reales desde **Agenda y talleres**.

La base de datos queda en el disco persistente de Render. No pongas contraseñas ni datos privados en archivos versionados. La consola requiere autenticación y las reservas solo se consultan desde ahí.

## API principal

- `GET /api/health`: estado del servicio.
- `GET /api/sightings` y `POST /api/sightings`: avistamientos aportados por usuarios.
- `GET /api/agenda`: actividades futuras publicadas.
- `POST /api/bookings`: enviar una reserva para confirmación.
- `GET /api/events`: avistamientos y agenda en vivo (SSE), sin datos de reservas.
- `GET /api/admin/stream` y `/api/admin/*`: actualizaciones y operaciones privadas disponibles tras iniciar sesión en `/admin`.

Los reportes marcados como descartados no aparecen en los mapas o en la galería pública; se conservan para administración hasta que se eliminen.
