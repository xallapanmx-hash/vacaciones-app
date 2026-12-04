# App de Vacaciones — cómo subirla a Netlify

## Qué hace
- **Colaboradores**: entran con su correo y clave, registran sus vacaciones (primer y último día, a quién la enviaron para autorizar, comentario) y ven sus solicitudes con color.
- **Administradores**: ven un **calendario mensual** con quién sale y cuándo, un **informe** con filtros (estado, área, año, búsqueda) y descarga a Excel, cambian el estado de cada solicitud y cargan la lista de usuarios desde Excel.
- **Colores**: 🟡 Solicitada (falta autorización) · 🟢 Autorizada · 🔴 Rechazada.

## Estructura
```
vacaciones-app/
├── netlify.toml
├── package.json
├── public/index.html              ← la página
└── netlify/functions/api.mjs      ← el servidor (guarda los datos en Netlify Blobs)
```

## Pasos para publicar (una sola vez)
> Importante: **no sirve arrastrar la carpeta a Netlify Drop**, porque así Netlify no instala el servidor ni la base de datos. Usa GitHub.

1. **Sube la carpeta a un repositorio nuevo de GitHub** (p. ej. `vacaciones-app`). Los archivos deben quedar en la raíz del repositorio (`netlify.toml`, `package.json`, `public/`, `netlify/`).
2. En Netlify: **Add new site → Import an existing project → GitHub** → elige el repositorio. Deja vacíos *Build command*; *Publish directory* ya se toma de `netlify.toml`. Clic en **Deploy**.
3. En el sitio de Netlify ve a **Site configuration → Environment variables → Add a variable**:
   - `SUPERADMIN_PASSWORD` = una clave larga que solo tú conozcas (es tu llave maestra).
4. Ve a **Deploys → Trigger deploy → Deploy site** para que tome la variable.

## Primer uso
1. Abre tu sitio y entra con **correo:** `admin` y **clave:** la de `SUPERADMIN_PASSWORD`.
2. Pestaña **Usuarios → Descargar plantilla**, llénala y súbela.
   - Columnas obligatorias: `Nombre`, `Correo`, `Clave`.
   - `Administrador`: escribe **Sí** para administradores, **No** para los demás.
   - Opcionales: `Área` (para filtrar) y `Jefe` (se precarga como "a quién se la enviaste").
3. Comparte el enlace con tu equipo. Cada persona entra con su correo y la clave del Excel.

## Cosas a saber
- Cada vez que subes un Excel de usuarios **se reemplaza la lista completa** (no se mezcla). Las vacaciones ya capturadas se conservan.
- Si el Excel tiene errores (correo repetido, falta clave, etc.) no se carga nada y la app te dice en qué fila está el problema.
- Un colaborador solo puede borrar o modificar sus solicitudes mientras estén en **Solicitada**. Solo los administradores cambian el estado.
- La app no deja registrar dos periodos que se encimen para la misma persona.
- Los días hábiles se cuentan de lunes a viernes (no descuenta días festivos).
- Las claves se guardan cifradas; ni el administrador puede verlas en la app. Para cambiar una clave, corrígela en el Excel y vuelve a subirlo.
- La sesión dura 12 horas.
- Si cambias `SUPERADMIN_PASSWORD`, todos tienen que volver a entrar (las claves de los usuarios siguen funcionando).
