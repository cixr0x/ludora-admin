# Ludora ML Tracker

Extensión independiente para Chrome y Mercado Libre México.

1. Abre `chrome://extensions`, activa **Modo de desarrollador** y elige **Cargar descomprimida**.
2. Selecciona la carpeta `ludora-admin/chrome-extension/ml-list-tracker`. Recarga las pestañas de Mercado Libre que ya estaban abiertas.
3. Con tu sesión iniciada, abre **Lista de afiliados** en Mi cuenta. Mantén la pestaña abierta mientras se revisan las páginas. Repite el proceso con cada lista.
4. Busca productos en `listado.mercadolibre.com.mx`. Una ✓ verde indica que la publicación de ese vendedor ya se registró. Las pestañas abiertas se actualizan solas.

El registro incluye las tarjetas visibles y las que se agreguen después. La extensión sigue los enlaces de paginación de la misma lista, uno a la vez, hasta 50 páginas por visita. Si ves **Parcial**, abre manualmente las páginas pendientes. La extensión no sigue redirecciones ni necesita que abras las fichas de producto.

El catálogo solo consulta el registro. Se guardan únicamente identificadores de publicación `MLM…` en el almacenamiento local de la extensión, sin sincronización ni conexión a Ludora. El historial acumula publicaciones de todas tus listas y sesiones en ese perfil de Chrome. Quitar una publicación de una lista no borra la marca. Desinstalar la extensión borra el registro.

## Pruebas locales

Con las dependencias de desarrollo de `ludora-admin-ui` instaladas, ejecuta desde `ludora-admin` el comando `node --test chrome-extension/ml-list-tracker/tracker.test.mjs`. Las pruebas usan páginas simuladas y no requieren una cuenta.
