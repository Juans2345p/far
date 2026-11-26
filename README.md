# FarmaScan

SPA de farmacia para leer el QR de una receta, consultar sus medicamentos y
comparar el stock contra la sede actual y las demás sedes.

Todo el frontend vive en **`src/App.jsx`**. El proyecto ya viene configurado con
Vite, React 19 y Tailwind CSS 4.

## 1. Instalación

```bash
npm install
npm run dev
```

Abre `http://localhost:5173`.

Dependencias que usa el componente:

```bash
npm install html5-qrcode
```

(`react`, `react-dom`, `tailwindcss` y Vite ya están en `package.json`.)

## 2. Configuración de la API

La URL base está al inicio de `src/App.jsx`:

```js
const API_BASE = "http://127.0.0.1:8000/api";
```

También puedes sobreescribirla sin tocar el código, antes de cargar la app
(por ejemplo desde `index.html`):

```html
<script>
  window.__FARMASCAN_API_BASE__ = "http://192.168.1.50:8000/api";
</script>
```

Endpoints consumidos:

| Método | Ruta                 | Uso                                |
| ------ | -------------------- | ---------------------------------- |
| GET    | `/api/sedes/`        | Selector de sede                   |
| GET    | `/api/recetas/<id>/` | Detalle de la receta               |
| GET    | `/api/almacen/`      | Inventario (`cajas`) de las sedes  |

El backend debe permitir CORS (`*`).

### Ajustar el inventario

La API real expone el almacén en `/api/almacen/` y el stock en el campo
`cajas`. Si tu API usa otra ruta o nombres de campo, modifica únicamente el
objeto `INVENTARIO` en `src/App.jsx`:

```js
const INVENTARIO = {
  rutaGlobal: () => `${API_BASE}/almacen/`,
  rutaPorSede: null, // La API documentada no tiene endpoint por sede
  camposStock: ["cajas", "cantidad", "stock", "existencia", "disponible"],
  campoSede: ["sede", "sede_id"],
  campoMedicamento: ["medicamento", "medicamento_id"],
  campoNombre: ["medicamento_nombre", "nombre"],
};
```

Se aceptan ids planos (`"sede": 1`) u objetos anidados (`"sede": { "id": 1 }`).
Si algún día agregas un endpoint de inventario por sede, asigna la función a
`rutaPorSede` y se usará como respaldo cuando falle el endpoint global.

## 3. QR aceptados

El escáner extrae el ID de receta de, por ejemplo:

- `15`
- `http://192.168.1.50:8000/api/recetas/15/`
- `http://10.0.0.5:8000/receta/15`
- `https://host/api/recetas/?id=15`
- `RECETA-15`

Siempre se consulta el ID contra `API_BASE`, así el QR puede contener la IP de
otro equipo sin problemas de CORS.

## 4. Cámara

`getUserMedia` exige un contexto seguro: **HTTPS o `localhost`**. En escritorio,
`npm run dev` sobre `localhost` funciona. Si pruebas desde un celular usando la
IP de la LAN (`http://192.168.x.x:5173`), el navegador bloqueará la cámara;
usa un túnel HTTPS (por ejemplo `ngrok`) o el ingreso manual.

El escáner se carga de forma diferida al pulsar «Activar cámara», por lo que la
interfaz y el ingreso manual funcionan incluso sin cámara.

## 5. Producción

```bash
npm run build
npm run preview
```

## 6. Estructura

```
src/
  App.jsx      # toda la aplicación (servicios, UI, escáner, modal)
  main.jsx
  index.css    # Tailwind + estilos del visor y animaciones
```
