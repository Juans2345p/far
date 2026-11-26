import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/* ==========================================================================
   FarmaScan
   SPA de una sola página para farmacia:
   1. Lee el QR de una receta con la cámara (o con el input manual).
   2. Extrae el ID de la receta desde la URL del QR.
   3. Consulta la receta y cruza los medicamentos contra el inventario.
   4. Marca en verde / rojo la disponibilidad en la sede actual y permite
      consultar el stock de las demás sedes.
   ========================================================================== */

/* --------------------------------------------------------------------------
   1. CONFIGURACIÓN
   -------------------------------------------------------------------------- */

// Cambia esta URL si tu backend vive en otro host/puerto.
// También puedes definir window.__FARMASCAN_API_BASE__ antes de cargar la app
// (útil para probar desde un celular apuntando a la IP de la LAN).
const API_BASE = (
  (typeof window !== "undefined" && window.__FARMASCAN_API_BASE__) ||
  "http://127.0.0.1:8000/api"
).replace(/\/+$/, "");

const LS_SEDE = "farmascan.sede";
const ID_ESCANER = "farmascan-reader";

// La API documentada expresa el inventario en "cajas".
const UNIDAD_STOCK = "cajas";

/**
 * SERVICIO DE INVENTARIO — AJUSTA AQUÍ SI TU BACKEND DIFIERE
 * ----------------------------------------------------------
 * La API real expone el inventario en `GET /api/almacen/` con filas tipo:
 *   {
 *     id, sede, sede_nombre,
 *     medicamento, medicamento_nombre,
 *     cajas
 *   }
 * Si tu API usa otra ruta o nombres de campo, solo modifica este objeto.
 *
 * - rutaGlobal: endpoint que devuelve el almacén de TODAS las sedes.
 * - rutaPorSede: opcional. La API documentada NO tiene endpoint por sede;
 *   déjalo en null. Si algún día agregas `/api/sedes/<id>/inventario/`,
 *   asigna aquí la función y se usará como respaldo.
 * - camposStock: se usa el primer campo numérico que exista ("cajas").
 * - campoSede / campoMedicamento: aceptan id plano u objeto anidado.
 */
const INVENTARIO = {
  rutaGlobal: () => `${API_BASE}/almacen/`,
  rutaPorSede: null,
  camposStock: [
    "cajas",
    "cantidad",
    "stock",
    "existencia",
    "cantidad_disponible",
    "disponible",
    "unidades",
  ],
  campoSede: ["sede", "sede_id", "sedeId", "id_sede"],
  campoMedicamento: [
    "medicamento",
    "medicamento_id",
    "medicamentoId",
    "id_medicamento",
  ],
  campoNombre: ["medicamento_nombre", "nombre_medicamento", "nombre"],
};

/* --------------------------------------------------------------------------
   2. UTILIDADES
   -------------------------------------------------------------------------- */

class ApiError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} en ${url}`);
    this.name = "ApiError";
    this.status = status;
    this.url = url;
  }
}

const aNumero = (valor) => {
  if (valor === null || valor === undefined || valor === "") return null;
  const numero = Number(valor);
  return Number.isFinite(numero) ? numero : null;
};

const idDe = (valor) => {
  if (valor && typeof valor === "object") {
    return aNumero(valor.id ?? valor.pk);
  }
  return aNumero(valor);
};

const primerValor = (objeto, claves) => {
  for (const clave of claves) {
    if (objeto && objeto[clave] !== undefined && objeto[clave] !== null) {
      return objeto[clave];
    }
  }
  return null;
};

const normalizarNombre = (valor) =>
  String(valor ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

// html5-qrcode es pesado (~430 kB). Se carga solo al activar la cámara para
// que la interfaz aparezca rápido y el ingreso manual funcione sin cámara.
let cargadorLibreriaQr = null;

async function cargarLibreriaQr() {
  if (!cargadorLibreriaQr) {
    cargadorLibreriaQr = import("html5-qrcode")
      .then((modulo) => modulo.Html5Qrcode)
      .catch((error) => {
        cargadorLibreriaQr = null;
        throw error;
      });
  }
  return cargadorLibreriaQr;
}

/* --------------------------------------------------------------------------
   3. SERVICIO API
   -------------------------------------------------------------------------- */

async function pedirJson(url) {
  let respuesta;
  try {
    respuesta = await fetch(url, {
      headers: { Accept: "application/json" },
    });
  } catch (causa) {
    const error = new Error(`No se pudo conectar con ${url}`);
    error.name = "NetworkError";
    error.cause = causa;
    throw error;
  }
  if (!respuesta.ok) throw new ApiError(respuesta.status, url);
  return respuesta.json();
}

const api = {
  sedes: () => pedirJson(`${API_BASE}/sedes/`),
  receta: (id) => pedirJson(`${API_BASE}/recetas/${id}/`),
  medicamentos: () => pedirJson(`${API_BASE}/medicamentos/`),
  inventarioGlobal: () => pedirJson(INVENTARIO.rutaGlobal()),
  inventarioSede: (sedeId) => {
    if (!INVENTARIO.rutaPorSede) {
      return Promise.reject(
        new Error("La API no expone un endpoint de inventario por sede.")
      );
    }
    return pedirJson(INVENTARIO.rutaPorSede(sedeId));
  },
};

/**
 * Convierte cualquier respuesta de inventario al formato interno:
 *   { sedeId, medicamentoId, nombre, stock }
 */
function normalizarFilasInventario(payload, sedePorDefecto = null) {
  const lista = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.results)
      ? payload.results
      : Array.isArray(payload?.data)
        ? payload.data
        : [];

  const filas = [];

  for (const crudo of lista) {
    if (!crudo || typeof crudo !== "object") continue;

    const sedeId =
      idDe(primerValor(crudo, INVENTARIO.campoSede)) ??
      aNumero(sedePorDefecto);
    if (sedeId === null) continue;

    const medicamentoCrudo = primerValor(crudo, INVENTARIO.campoMedicamento);
    const medicamentoId = idDe(medicamentoCrudo);

    let nombre = primerValor(crudo, INVENTARIO.campoNombre);
    if (!nombre && medicamentoCrudo && typeof medicamentoCrudo === "object") {
      nombre = medicamentoCrudo.nombre ?? null;
    }

    const stock = aNumero(primerValor(crudo, INVENTARIO.camposStock));

    filas.push({
      sedeId,
      medicamentoId,
      nombre: nombre ? String(nombre) : null,
      stock: Math.max(0, stock ?? 0),
    });
  }

  return filas;
}

/**
 * Obtiene el inventario de todas las sedes.
 * Primero intenta el endpoint global; si falla (404, red, etc.) consulta el
 * inventario sede por sede y combina los resultados. Así funciona con ambos
 * contratos de backend sin tocar la interfaz.
 */
async function obtenerInventarioCompleto(sedes) {
  try {
    return normalizarFilasInventario(await api.inventarioGlobal());
  } catch (errorGlobal) {
    if (!INVENTARIO.rutaPorSede || !sedes.length) throw errorGlobal;

    const respuestas = await Promise.allSettled(
      sedes.map((sede) => api.inventarioSede(sede.id))
    );

    const filas = respuestas.flatMap((respuesta, indice) =>
      respuesta.status === "fulfilled"
        ? normalizarFilasInventario(respuesta.value, sedes[indice].id)
        : []
    );

    if (!filas.length) throw errorGlobal;
    return filas;
  }
}

/** Índice para buscar stock por sede+medicamento (y por nombre como respaldo). */
function indexarInventario(filas) {
  const porSedeMedicamento = new Map();
  const porSedeNombre = new Map();

  const sumar = (mapa, clave, stock) => {
    mapa.set(clave, (mapa.get(clave) ?? 0) + stock);
  };

  for (const fila of filas) {
    if (fila.medicamentoId !== null) {
      sumar(
        porSedeMedicamento,
        `${fila.sedeId}|${fila.medicamentoId}`,
        fila.stock
      );
    }
    if (fila.nombre) {
      sumar(
        porSedeNombre,
        `${fila.sedeId}|${normalizarNombre(fila.nombre)}`,
        fila.stock
      );
    }
  }

  return { porSedeMedicamento, porSedeNombre };
}

function stockEnSede(medicamento, sedeId, indice) {
  if (sedeId === null || sedeId === undefined) return 0;

  const medicamentoId = idDe(
    medicamento?.medicamento ?? medicamento?.medicamento_id
  );

  if (medicamentoId !== null) {
    const stock = indice.porSedeMedicamento.get(`${sedeId}|${medicamentoId}`);
    if (stock !== undefined) return stock;
  }

  const nombre = normalizarNombre(medicamento?.nombre);
  if (nombre) {
    const stock = indice.porSedeNombre.get(`${sedeId}|${nombre}`);
    if (stock !== undefined) return stock;
  }

  return 0;
}

/* --------------------------------------------------------------------------
   4. QR: EXTRACCIÓN DEL ID DE RECETA
   -------------------------------------------------------------------------- */

/**
 * Acepta:
 *  - "15"
 *  - "http://192.168.1.50:8000/api/recetas/15/"
 *  - "http://10.0.0.5:8000/receta/15"
 *  - "https://host/api/recetas/?id=15"
 *  - "RECETA-15" / "receta: 15"
 * Devuelve el número o null si no encuentra un ID válido.
 */
function extraerIdReceta(texto) {
  if (texto === null || texto === undefined) return null;

  const crudo = String(texto).trim();
  if (!crudo) return null;

  if (/^\d{1,12}$/.test(crudo)) return Number(crudo);

  let url = null;
  try {
    url = new URL(crudo);
  } catch {
    url = null;
  }

  if (url) {
    for (const clave of ["receta", "receta_id", "recetaId", "id"]) {
      const valor = url.searchParams.get(clave);
      if (valor && /^\d{1,12}$/.test(valor)) return Number(valor);
    }

    const ruta = decodeURIComponent(url.pathname);
    const coincidencia = ruta.match(/\/recetas?\/(\d{1,12})(?:\/|$)/i);
    if (coincidencia) return Number(coincidencia[1]);

    // Último recurso: último segmento numérico de la ruta.
    const segmentos = ruta.split("/").filter(Boolean);
    for (let i = segmentos.length - 1; i >= 0; i -= 1) {
      if (/^\d{1,12}$/.test(segmentos[i])) return Number(segmentos[i]);
    }

    return null;
  }

  const patrones = [
    /recetas?[\s:#/_-]*(\d{1,12})/i,
    /\b(?:id|receta)\b\s*[:#-]?\s*(\d{1,12})/i,
    /(\d{1,12})\s*$/,
  ];

  for (const patron of patrones) {
    const coincidencia = crudo.match(patron);
    if (coincidencia) return Number(coincidencia[1]);
  }

  return null;
}

/* --------------------------------------------------------------------------
   5. FORMATO Y MENSAJES
   -------------------------------------------------------------------------- */

function formatearFecha(valor) {
  if (!valor) return "Sin fecha";

  const soloFecha = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(valor));
  const fecha = soloFecha
    ? new Date(
        Number(soloFecha[1]),
        Number(soloFecha[2]) - 1,
        Number(soloFecha[3])
      )
    : new Date(valor);

  if (Number.isNaN(fecha.getTime())) return String(valor);

  return new Intl.DateTimeFormat("es-CO", {
    day: "2-digit",
    month: "long",
    year: "numeric",
  }).format(fecha);
}

// El backend llama "gramos" al campo de concentración, pero el ejemplo
// (Acetaminofén 500.0) corresponde a miligramos. Ajusta la unidad si aplica.
function formatearConcentracion(valor) {
  const numero = Number(valor);
  if (!Number.isFinite(numero)) return String(valor ?? "");
  return `${numero.toLocaleString("es-CO", {
    maximumFractionDigits: 2,
  })} mg`;
}

function mensajeErrorReceta(error, id) {
  if (error?.name === "ApiError") {
    if (error.status === 404) {
      return `No existe una receta con el ID ${id}. Verifica el código QR o el enlace escaneado.`;
    }
    if (error.status === 401 || error.status === 403) {
      return "El servidor rechazó la consulta. Revisa los permisos del endpoint de recetas.";
    }
    if (error.status >= 500) {
      return "El servidor de la farmacia presentó un error. Intenta nuevamente en unos segundos.";
    }
    return `El servidor respondió con un error (HTTP ${error.status}) al consultar la receta #${id}.`;
  }

  return `No se pudo conectar con ${API_BASE}. Verifica que el backend esté activo, que la URL sea correcta y que CORS esté habilitado.`;
}

function mensajeErrorCamara(error) {
  if (typeof window !== "undefined" && !window.isSecureContext) {
    return "La cámara requiere HTTPS o ejecutarse en localhost.";
  }

  const nombre = error?.name ?? "";
  const detalle = String(error?.message ?? error ?? "");

  if (nombre === "NotAllowedError" || /permission/i.test(detalle)) {
    return "Permiso de cámara denegado. Habilítalo en el navegador y vuelve a intentar.";
  }
  if (nombre === "NotFoundError" || /no camera|not found/i.test(detalle)) {
    return "No se encontró una cámara disponible en este dispositivo.";
  }
  if (nombre === "NotReadableError" || /in use|not readable/i.test(detalle)) {
    return "La cámara está siendo usada por otra aplicación.";
  }

  return "No se pudo iniciar la cámara. Revisa los permisos del navegador.";
}

/* --------------------------------------------------------------------------
   6. ICONOS (SVG inline, sin dependencias extra)
   -------------------------------------------------------------------------- */

const ICONS = {
  pill: (
    <>
      <path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z" />
      <path d="m8.5 8.5 7 7" />
    </>
  ),
  camera: (
    <>
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
      <circle cx="12" cy="13" r="3" />
    </>
  ),
  "stop-circle": (
    <>
      <circle cx="12" cy="12" r="10" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </>
  ),
  "refresh-cw": (
    <>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </>
  ),
  "qr-code": (
    <>
      <rect width="5" height="5" x="3" y="3" rx="1" />
      <rect width="5" height="5" x="16" y="3" rx="1" />
      <rect width="5" height="5" x="3" y="16" rx="1" />
      <path d="M21 16h-3a2 2 0 0 0-2 2v3" />
      <path d="M21 21v.01" />
      <path d="M12 7v3a2 2 0 0 1-2 2H7" />
      <path d="M3 12h.01" />
      <path d="M12 3h.01" />
      <path d="M12 16v.01" />
      <path d="M16 12h1" />
      <path d="M21 12v.01" />
      <path d="M12 21v-1" />
    </>
  ),
  "scan-line": (
    <>
      <path d="M3 7V5a2 2 0 0 1 2-2h2" />
      <path d="M17 3h2a2 2 0 0 1 2 2v2" />
      <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
      <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
      <path d="M7 12h10" />
    </>
  ),
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </>
  ),
  "chevron-down": <path d="m6 9 6 6 6-6" />,
  "chevron-right": <path d="m9 18 6-6-6-6" />,
  building: (
    <>
      <rect width="16" height="20" x="4" y="2" rx="2" />
      <path d="M9 22v-4h6v4" />
      <path d="M8 6h.01" />
      <path d="M16 6h.01" />
      <path d="M12 6h.01" />
      <path d="M12 10h.01" />
      <path d="M12 14h.01" />
      <path d="M16 10h.01" />
      <path d="M16 14h.01" />
      <path d="M8 10h.01" />
      <path d="M8 14h.01" />
    </>
  ),
  "building-2": (
    <>
      <path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z" />
      <path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" />
      <path d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2" />
      <path d="M10 6h4" />
      <path d="M10 10h4" />
      <path d="M10 14h4" />
      <path d="M10 18h4" />
    </>
  ),
  "map-pin": (
    <>
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </>
  ),
  package: (
    <>
      <path d="m7.5 4.27 9 5.15" />
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </>
  ),
  "check-circle": (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  "x-circle": (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </>
  ),
  "alert-triangle": (
    <>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  x: (
    <>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </>
  ),
  user: (
    <>
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </>
  ),
  stethoscope: (
    <>
      <path d="M4.8 2.3A.3.3 0 1 0 5 2H4a2 2 0 0 0-2 2v5a6 6 0 0 0 6 6 6 6 0 0 0 6-6V4a2 2 0 0 0-2-2h-1a.2.2 0 1 0 .3.3" />
      <path d="M8 15v1a6 6 0 0 0 6 6 6 6 0 0 0 6-6v-4" />
      <circle cx="20" cy="10" r="2" />
    </>
  ),
  calendar: (
    <>
      <path d="M8 2v4" />
      <path d="M16 2v4" />
      <rect width="18" height="18" x="3" y="4" rx="2" />
      <path d="M3 10h18" />
    </>
  ),
  "wifi-off": (
    <>
      <path d="M12 20h.01" />
      <path d="M8.5 16.429a5 5 0 0 1 7 0" />
      <path d="M5 12.859a10 10 0 0 1 5.17-2.69" />
      <path d="M19 12.859a10 10 0 0 0-2.007-1.523" />
      <path d="M2 8.82a15 15 0 0 1 4.177-2.643" />
      <path d="M22 8.82a15 15 0 0 0-11.288-3.764" />
      <path d="m2 2 20 20" />
    </>
  ),
  clipboard: (
    <>
      <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
      <path d="M12 11h4" />
      <path d="M12 16h4" />
      <path d="M8 11h.01" />
      <path d="M8 16h.01" />
    </>
  ),
  loader: <path d="M21 12a9 9 0 1 1-6.219-8.56" />,
};

function Icon({ name, className = "size-4", strokeWidth = 2 }) {
  const contenido = ICONS[name];
  if (!contenido) return null;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {contenido}
    </svg>
  );
}

function Spinner({ className = "size-4" }) {
  return <Icon name="loader" className={`animate-spin ${className}`} />;
}

/* --------------------------------------------------------------------------
   7. COMPONENTES DE UI
   -------------------------------------------------------------------------- */

function StockPill({ stock, requerido, desconocido = false }) {
  if (desconocido || stock === null || stock === undefined) {
    return (
      <span className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[11px] font-semibold text-amber-300 ring-1 ring-inset ring-amber-400/30">
        <Icon name="alert-triangle" className="size-3.5" />
        Sin verificar
      </span>
    );
  }

  if (stock > 0 && stock >= requerido) {
    return (
      <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-1 text-[11px] font-semibold text-emerald-300 ring-1 ring-inset ring-emerald-400/30">
        <Icon name="check-circle" className="size-3.5" />
        Disponible · {stock}
      </span>
    );
  }

  if (stock > 0) {
    return (
      <span className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[11px] font-semibold text-amber-300 ring-1 ring-inset ring-amber-400/30">
        <Icon name="alert-triangle" className="size-3.5" />
        Parcial · {stock}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 rounded-lg bg-rose-500/15 px-2 py-1 text-[11px] font-semibold text-rose-300 ring-1 ring-inset ring-rose-400/30">
      <Icon name="x-circle" className="size-3.5" />
      Sin stock
    </span>
  );
}

function PanelSede({
  sedes,
  sedeActual,
  sedeActualObj,
  onCambiarSede,
  cargandoSedes,
  errorSedes,
  unidades,
  estadoInventario,
  onRefrescar,
  refrescando,
}) {
  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-white/[0.03] p-3.5 sm:flex-row sm:items-center sm:gap-5 sm:p-4">
      <div className="flex min-w-0 items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-emerald-500/10 text-emerald-300 ring-1 ring-inset ring-emerald-500/20">
          <Icon name="building" className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-400">
            Sede actual
          </p>

          {errorSedes ? (
            <p className="mt-0.5 text-sm font-medium text-rose-300">
              No se pudieron cargar las sedes
            </p>
          ) : (
            <div className="relative mt-0.5">
              <select
                aria-label="Sede actual"
                value={sedeActual ?? ""}
                onChange={(evento) =>
                  onCambiarSede(Number(evento.target.value))
                }
                disabled={cargandoSedes || !sedes.length}
                className="w-full cursor-pointer appearance-none rounded-lg bg-transparent py-0.5 pr-7 text-[15px] font-semibold text-white outline-none transition focus-visible:ring-2 focus-visible:ring-emerald-400/60 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {!sedes.length && (
                  <option value="" className="bg-[#0b1424]">
                    {cargandoSedes ? "Cargando sedes…" : "Sin sedes registradas"}
                  </option>
                )}
                {sedes.map((sede) => (
                  <option
                    key={sede.id}
                    value={sede.id}
                    className="bg-[#0b1424] text-slate-100"
                  >
                    {sede.nombre}
                  </option>
                ))}
              </select>
              <Icon
                name="chevron-down"
                className="pointer-events-none absolute right-0 top-1/2 size-4 -translate-y-1/2 text-slate-400"
              />
            </div>
          )}
        </div>
      </div>

      <div className="h-px w-full bg-white/10 sm:h-10 sm:w-px" />

      <div className="flex flex-1 flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-400">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Icon name="map-pin" className="size-3.5 shrink-0 text-slate-500" />
          <span className="truncate">
            {sedeActualObj?.direccion || "Selecciona una sede para operar"}
          </span>
        </span>

        <span className="inline-flex items-center gap-1.5">
          <Icon name="package" className="size-3.5 shrink-0 text-slate-500" />
          {estadoInventario === "loading" ? (
            <span className="inline-flex items-center gap-1.5">
              <Spinner className="size-3.5 text-emerald-400" />
              Sincronizando inventario…
            </span>
          ) : estadoInventario === "error" ? (
            <span className="inline-flex items-center gap-1.5 text-amber-300">
              <Icon name="alert-triangle" className="size-3.5" />
              Inventario no disponible
            </span>
          ) : (
            <span>
              <span className="font-semibold text-slate-200">
                {unidades.toLocaleString("es-CO")}
              </span>{" "}
              {UNIDAD_STOCK} en esta sede
            </span>
          )}
        </span>
      </div>

      <button
        type="button"
        onClick={onRefrescar}
        disabled={refrescando}
        className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 text-xs font-medium text-slate-300 transition hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
      >
        <Icon
          name="refresh-cw"
          className={`size-3.5 ${refrescando ? "animate-spin" : ""}`}
        />
        Actualizar
      </button>
    </section>
  );
}

const ESTADOS_CAMARA = {
  emerald: {
    punto: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]",
    texto: "text-emerald-300",
  },
  rose: { punto: "bg-rose-400", texto: "text-rose-300" },
  amber: { punto: "bg-amber-400", texto: "text-amber-300" },
  sky: { punto: "bg-sky-400", texto: "text-sky-300" },
  slate: { punto: "bg-slate-500", texto: "text-slate-400" },
};

function PanelEscaner({
  cameraState,
  cameraError,
  scanHint,
  recetaLoading,
  onActivar,
  onDetener,
  onReiniciar,
  manual,
  onManualChange,
  onManualSubmit,
  manualError,
}) {
  const activa = cameraState === "running";
  const iniciando = cameraState === "starting";

  let estado = { color: "slate", label: "Cámara apagada" };
  if (cameraState === "error") {
    estado = { color: "rose", label: "Error de cámara" };
  } else if (iniciando) {
    estado = { color: "amber", label: "Iniciando cámara…" };
  } else if (recetaLoading) {
    estado = { color: "sky", label: "Cargando receta…" };
  } else if (activa) {
    estado = { color: "emerald", label: "Esperando QR…" };
  }

  const colores = ESTADOS_CAMARA[estado.color];

  return (
    <section className="rounded-3xl border border-white/10 bg-white/[0.025] p-4 sm:p-5">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-emerald-500/10 text-emerald-300 ring-1 ring-inset ring-emerald-500/20">
            <Icon name="camera" className="size-4" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-white">Escáner QR</h2>
            <p className="text-[11px] text-slate-500">Lectura de recetas</p>
          </div>
        </div>

        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          <span
            className={`size-1.5 rounded-full ${
              activa ? "animate-pulse bg-emerald-400" : "bg-slate-500"
            }`}
          />
          {activa ? "En vivo" : "Pausado"}
        </span>
      </div>

      {/* Visor: html5-qrcode inyecta el <video> dentro de este div. */}
      <div className="relative aspect-[4/3] overflow-hidden rounded-2xl border border-white/10 bg-[#03070e]">
        <div id={ID_ESCANER} className="absolute inset-0 z-0" />
        <div className="farmascan-vignette pointer-events-none absolute inset-0 z-10" />

        {activa && (
          <>
            <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center p-8">
              <div className="relative aspect-square w-full max-w-[260px]">
                <span className="absolute left-0 top-0 size-8 rounded-tl-xl border-l-2 border-t-2 border-emerald-400/90" />
                <span className="absolute right-0 top-0 size-8 rounded-tr-xl border-r-2 border-t-2 border-emerald-400/90" />
                <span className="absolute bottom-0 left-0 size-8 rounded-bl-xl border-b-2 border-l-2 border-emerald-400/90" />
                <span className="absolute bottom-0 right-0 size-8 rounded-br-xl border-b-2 border-r-2 border-emerald-400/90" />
                <span className="farmascan-scanline absolute inset-x-2 h-px bg-gradient-to-r from-transparent via-emerald-300 to-transparent shadow-[0_0_12px_2px_rgba(52,211,153,0.55)]" />
              </div>
            </div>

            <div className="absolute left-3 top-3 z-30 inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-300 ring-1 ring-inset ring-emerald-400/30 backdrop-blur">
              <span className="relative flex size-1.5">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex size-1.5 rounded-full bg-emerald-400" />
              </span>
              En vivo
            </div>
          </>
        )}

        {iniciando && (
          <div className="absolute inset-0 z-20 grid place-items-center bg-[#03070e]/70">
            <div className="text-center">
              <Spinner className="mx-auto size-7 text-emerald-400" />
              <p className="mt-3 text-xs text-slate-400">
                Solicitando permiso de cámara…
              </p>
            </div>
          </div>
        )}

        {recetaLoading && !iniciando && (
          <div className="absolute inset-0 z-20 grid place-items-center bg-[#03070e]/75 backdrop-blur-[2px]">
            <div className="text-center">
              <Spinner className="mx-auto size-7 text-emerald-400" />
              <p className="mt-3 text-sm font-medium text-slate-200">
                Consultando receta…
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Cruzando datos con el inventario
              </p>
            </div>
          </div>
        )}

        {!activa && !iniciando && !recetaLoading && (
          <div className="absolute inset-0 z-20 grid place-items-center p-6 text-center">
            <div>
              <div className="mx-auto grid size-16 place-items-center rounded-2xl border border-white/10 bg-white/[0.04] text-slate-400">
                <Icon
                  name={cameraState === "error" ? "alert-triangle" : "qr-code"}
                  className="size-8"
                />
              </div>
              <p className="mt-4 text-sm font-medium text-slate-300">
                {cameraState === "error"
                  ? "No se pudo abrir la cámara"
                  : "Escáner en pausa"}
              </p>
              <p className="mx-auto mt-1 max-w-[250px] text-xs leading-relaxed text-slate-500">
                {cameraState === "error"
                  ? cameraError
                  : "Activa la cámara y apunta al código QR de la receta."}
              </p>
            </div>
          </div>
        )}
      </div>

      <div className="mt-3 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`size-2 shrink-0 rounded-full ${colores.punto} ${
              activa ? "animate-pulse" : ""
            }`}
          />
          <p
            className={`truncate text-xs font-medium ${colores.texto}`}
            role="status"
            aria-live="polite"
          >
            {estado.label}
          </p>
        </div>

        {scanHint && (
          <p
            className={`inline-flex min-w-0 items-center gap-1.5 truncate text-[11px] ${
              scanHint.tipo === "error" ? "text-rose-300" : "text-emerald-300"
            }`}
          >
            <Icon
              name={scanHint.tipo === "error" ? "alert-triangle" : "check-circle"}
              className="size-3.5 shrink-0"
            />
            <span className="truncate">{scanHint.texto}</span>
          </p>
        )}
      </div>

      <div className="mt-3 grid grid-cols-[1fr_auto] gap-2">
        <button
          type="button"
          onClick={activa || iniciando ? onDetener : onActivar}
          className={`inline-flex h-11 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition active:scale-[0.99] ${
            activa
              ? "border border-white/10 bg-white/10 text-white hover:bg-white/15"
              : "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-400"
          }`}
        >
          <Icon name={activa ? "stop-circle" : "camera"} className="size-4" />
          {activa
            ? "Detener cámara"
            : cameraState === "error"
              ? "Reintentar cámara"
              : "Activar cámara"}
        </button>

        <button
          type="button"
          onClick={onReiniciar}
          disabled={iniciando}
          title="Reiniciar escáner"
          aria-label="Reiniciar escáner"
          className="inline-flex size-11 items-center justify-center rounded-xl border border-white/10 bg-white/[0.03] text-slate-300 transition hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Icon name="refresh-cw" className="size-4" />
        </button>
      </div>

      <div className="mt-5 border-t border-white/10 pt-5">
        <label
          htmlFor="receta-manual"
          className="text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-400"
        >
          Ingreso manual
        </label>
        <p className="mt-1 text-xs text-slate-500">
          Pega la URL del QR o escribe el ID de la receta.
        </p>

        <form onSubmit={onManualSubmit} className="mt-2.5 flex gap-2">
          <div className="relative min-w-0 flex-1">
            <Icon
              name="link"
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-500"
            />
            <input
              id="receta-manual"
              type="text"
              value={manual}
              onChange={(evento) => onManualChange(evento.target.value)}
              placeholder="http://…/api/recetas/15/  ó  15"
              autoComplete="off"
              spellCheck="false"
              className="h-11 w-full rounded-xl border border-white/10 bg-[#070d18] pl-9 pr-3 text-sm text-slate-100 outline-none transition placeholder:text-slate-600 focus:border-emerald-400/50 focus:ring-2 focus:ring-emerald-400/20"
            />
          </div>
          <button
            type="submit"
            disabled={recetaLoading}
            className="h-11 shrink-0 rounded-xl bg-white/10 px-4 text-sm font-semibold text-white transition hover:bg-white/15 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
          >
            Consultar
          </button>
        </form>

        {manualError && (
          <p className="mt-2 flex items-start gap-1.5 text-xs text-rose-300">
            <Icon name="alert-triangle" className="mt-0.5 size-3.5 shrink-0" />
            {manualError}
          </p>
        )}
      </div>
    </section>
  );
}

function FilaMedicamento({ evaluacion, onVerOtras }) {
  const { med, requerido, stock, tipo } = evaluacion;

  const config = {
    ok: {
      tarjeta: "border-emerald-500/30 bg-emerald-500/[0.06]",
      barra: "bg-emerald-400",
      icono: "bg-emerald-500/15 text-emerald-300",
      badge:
        "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30",
      iconoBadge: "check-circle",
      etiqueta: `Disponible · Stock: ${stock}`,
    },
    falta: {
      tarjeta: "border-rose-500/30 bg-rose-500/[0.06]",
      barra: "bg-rose-400",
      icono: "bg-rose-500/15 text-rose-300",
      badge: "bg-rose-500/15 text-rose-300 ring-rose-400/30",
      iconoBadge: "x-circle",
      etiqueta: `Sin stock suficiente · Disponible: ${stock} / Requerido: ${requerido}`,
    },
    desconocido: {
      tarjeta: "border-amber-500/25 bg-amber-500/[0.05]",
      barra: "bg-amber-400",
      icono: "bg-amber-500/15 text-amber-300",
      badge: "bg-amber-500/15 text-amber-300 ring-amber-400/30",
      iconoBadge: "alert-triangle",
      etiqueta: "Stock sin verificar",
    },
  }[tipo];

  return (
    <article
      className={`group relative overflow-hidden rounded-2xl border ${config.tarjeta} p-4 pl-5 transition-colors`}
    >
      <span className={`absolute inset-y-0 left-0 w-1 ${config.barra}`} />

      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div
          className={`grid size-10 shrink-0 place-items-center rounded-xl ${config.icono}`}
        >
          <Icon name="pill" className="size-5" />
        </div>

        <div className="min-w-0 flex-1">
          <h4 className="truncate text-sm font-semibold text-white">
            {med.nombre ?? `Medicamento #${med.medicamento ?? "?"}`}
          </h4>
          <p className="mt-0.5 text-xs text-slate-400">
            {[med.tipo, med.gramos != null ? formatearConcentracion(med.gramos) : null]
              .filter(Boolean)
              .join(" · ")}
            <span className="text-slate-500">
              {" "}
              · Recetado:{" "}
              <span className="font-medium text-slate-300">{requerido}</span>
            </span>
          </p>
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          <span
            className={`inline-flex max-w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold leading-snug ring-1 ring-inset ${config.badge}`}
          >
            <Icon name={config.iconoBadge} className="size-3.5 shrink-0" />
            <span>{config.etiqueta}</span>
          </span>

          <button
            type="button"
            onClick={() => onVerOtras(med)}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 ring-1 ring-inset ring-white/10 transition hover:bg-white/5 hover:text-white"
          >
            Ver en otras sedes
            <Icon name="chevron-right" className="size-3.5" />
          </button>
        </div>
      </div>
    </article>
  );
}

function SkeletonReceta() {
  return (
    <section
      className="rounded-3xl border border-white/10 bg-white/[0.025] p-6"
      aria-label="Cargando receta"
    >
      <div className="flex items-center gap-2">
        <div className="h-6 w-24 animate-pulse rounded-md bg-white/10" />
        <div className="h-6 w-20 animate-pulse rounded-md bg-white/5" />
      </div>
      <div className="mt-5 h-8 w-2/3 animate-pulse rounded-lg bg-white/10" />
      <div className="mt-2 h-4 w-1/2 animate-pulse rounded bg-white/5" />
      <div className="mt-6 h-16 animate-pulse rounded-2xl bg-white/5" />
      <div className="mt-6 space-y-3">
        {[0, 1, 2].map((indice) => (
          <div
            key={indice}
            className="h-20 animate-pulse rounded-2xl bg-white/[0.04]"
          />
        ))}
      </div>
    </section>
  );
}

function EstadoVacio() {
  const pasos = [
    {
      icono: "building",
      titulo: "Confirma tu sede",
      detalle: "El stock se compara contra la sede seleccionada.",
    },
    {
      icono: "scan-line",
      titulo: "Escanea el QR",
      detalle: "Apunta al código de la receta o usa el ingreso manual.",
    },
    {
      icono: "check-circle",
      titulo: "Verifica el stock",
      detalle:
        "Las filas verdes están listas para surtir; las rojas requieren otra sede.",
    },
  ];

  return (
    <section className="relative overflow-hidden rounded-3xl border border-white/10 bg-white/[0.025] p-7 sm:p-10">
      <div className="pointer-events-none absolute -right-16 -top-16 size-56 rounded-full bg-emerald-500/[0.06] blur-3xl" />

      <div className="relative mx-auto max-w-md text-center">
        <div className="mx-auto grid size-20 place-items-center rounded-3xl border border-white/10 bg-white/[0.03]">
          <Icon name="scan-line" className="size-9 text-emerald-400" />
        </div>

        <h2 className="mt-6 text-xl font-semibold tracking-tight text-white sm:text-2xl">
          Escanea una receta para comenzar
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          Apunta la cámara al código QR de la receta o ingresa el ID manualmente.
          Verificaremos el stock en la sede seleccionada.
        </p>

        <ol className="mt-8 space-y-2.5 text-left">
          {pasos.map((paso, indice) => (
            <li
              key={paso.titulo}
              className="flex items-start gap-3 rounded-xl border border-white/5 bg-white/[0.02] p-3"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-white/[0.04] text-xs font-bold text-slate-300 ring-1 ring-inset ring-white/10">
                {indice + 1}
              </span>
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Icon
                    name={paso.icono}
                    className="size-3.5 text-emerald-400/80"
                  />
                  {paso.titulo}
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                  {paso.detalle}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function PanelReceta({
  receta,
  recetaId,
  cargando,
  error,
  evaluaciones,
  resumen,
  sedeActualObj,
  estadoInventario,
  onVerOtras,
  onReintentar,
  onNueva,
}) {
  if (cargando) return <SkeletonReceta />;

  if (error) {
    return (
      <section className="rounded-3xl border border-rose-500/25 bg-rose-500/[0.06] p-7 text-center sm:p-9">
        <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-rose-500/15 text-rose-300">
          <Icon name="alert-triangle" className="size-7" />
        </div>
        <h2 className="mt-4 text-lg font-semibold text-white">
          No se pudo cargar la receta
        </h2>
        <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-rose-200/80">
          {error}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            type="button"
            onClick={onReintentar}
            className="inline-flex h-10 items-center gap-2 rounded-xl bg-white/10 px-4 text-sm font-semibold text-white transition hover:bg-white/15"
          >
            <Icon name="refresh-cw" className="size-4" />
            Reintentar
          </button>
          <button
            type="button"
            onClick={onNueva}
            className="inline-flex h-10 items-center gap-2 rounded-xl border border-white/10 px-4 text-sm font-medium text-slate-300 transition hover:bg-white/5 hover:text-white"
          >
            Escanear otra
          </button>
        </div>
      </section>
    );
  }

  if (!receta) return <EstadoVacio />;

  const paciente =
    receta.paciente_nombre ??
    receta.paciente?.nombre ??
    "Paciente sin nombre";
  const medico =
    receta.medico_nombre ?? receta.medico?.nombre ?? "Médico no registrado";
  const fecha = receta.fecha ?? receta.fecha_emision;
  const idMostrado = receta.id ?? recetaId;
  const inventarioListo =
    estadoInventario === "ready" && sedeActualObj !== null;
  const porcentaje = resumen.total
    ? Math.round((resumen.ok / resumen.total) * 100)
    : 0;

  return (
    <div className="space-y-4">
      <section className="overflow-hidden rounded-3xl border border-white/10 bg-white/[0.025]">
        <div className="border-b border-white/10 p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-300 ring-1 ring-inset ring-emerald-500/25">
                  Receta #{idMostrado}
                </span>
                <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                  <Icon name="calendar" className="size-3.5" />
                  {formatearFecha(fecha)}
                </span>
              </div>

              <h2 className="mt-2.5 truncate text-2xl font-semibold tracking-tight text-white sm:text-[28px]">
                {paciente}
              </h2>
              <p className="mt-1 flex items-center gap-1.5 text-sm text-slate-400">
                <Icon
                  name="stethoscope"
                  className="size-4 shrink-0 text-emerald-400/70"
                />
                <span className="truncate">{medico}</span>
              </p>
            </div>

            <button
              type="button"
              onClick={onNueva}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 text-xs font-medium text-slate-300 transition hover:bg-white/[0.07] hover:text-white"
            >
              <Icon name="refresh-cw" className="size-3.5" />
              Nueva consulta
            </button>
          </div>

          <div className="mt-5 rounded-2xl border border-white/10 bg-[#070d18]/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-slate-300">
                {inventarioListo ? (
                  <>
                    <span
                      className={`font-semibold ${
                        resumen.faltan === 0
                          ? "text-emerald-300"
                          : "text-rose-300"
                      }`}
                    >
                      {resumen.ok} de {resumen.total}
                    </span>{" "}
                    medicamentos disponibles
                  </>
                ) : (
                  <span className="text-amber-300">
                    Verifica el inventario para evaluar el stock
                  </span>
                )}
              </p>
              <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                <Icon name="building" className="size-3.5" />
                {sedeActualObj?.nombre ?? "Sin sede seleccionada"}
              </span>
            </div>

            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/10">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  !inventarioListo
                    ? "w-full bg-amber-400/50"
                    : resumen.faltan === 0
                      ? "bg-emerald-400"
                      : "bg-gradient-to-r from-emerald-400 to-rose-400"
                }`}
                style={
                  inventarioListo ? { width: `${porcentaje}%` } : undefined
                }
              />
            </div>
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between px-1">
            <h3 className="text-sm font-semibold text-white">
              Medicamentos recetados
            </h3>
            <span className="text-xs text-slate-500">
              {resumen.total} {resumen.total === 1 ? "ítem" : "ítems"}
            </span>
          </div>

          {evaluaciones.length === 0 ? (
            <p className="rounded-xl border border-white/10 bg-white/[0.02] p-4 text-center text-sm text-slate-400">
              Esta receta no tiene medicamentos registrados.
            </p>
          ) : (
            <div className="space-y-2.5">
              {evaluaciones.map((evaluacion, indice) => (
                <FilaMedicamento
                  key={
                    evaluacion.med?.id ??
                    `${evaluacion.med?.medicamento ?? "med"}-${indice}`
                  }
                  evaluacion={evaluacion}
                  onVerOtras={onVerOtras}
                />
              ))}
            </div>
          )}

          <p className="mt-4 px-1 text-[11px] leading-relaxed text-slate-500">
            Stock comparado contra{" "}
            <span className="text-slate-400">
              {sedeActualObj?.nombre ?? "la sede seleccionada"}
            </span>
            . Usa «Ver en otras sedes» para buscar alternativas.
          </p>
        </div>
      </section>
    </div>
  );
}

function ModalOtrasSedes({ datos, onCerrar }) {
  const cerrarRef = useRef(null);

  useEffect(() => {
    cerrarRef.current?.focus();

    const alPresionar = (evento) => {
      if (evento.key === "Escape") onCerrar();
    };

    const overflowPrevio = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", alPresionar);

    return () => {
      document.body.style.overflow = overflowPrevio;
      document.removeEventListener("keydown", alPresionar);
    };
  }, [onCerrar]);

  const {
    med,
    requerido,
    sedes,
    sedeActualObj,
    stockActual,
    estadoInventario,
    suficientes,
  } = datos;

  const nombre = med.nombre ?? `Medicamento #${med.medicamento ?? ""}`;
  const inventarioListo = estadoInventario === "ready";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <button
        type="button"
        aria-label="Cerrar"
        onClick={onCerrar}
        className="animate-fade-in absolute inset-0 cursor-default bg-slate-950/80 backdrop-blur-sm"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="titulo-modal-sedes"
        className="animate-pop-in relative flex max-h-[90vh] w-full flex-col overflow-hidden rounded-t-3xl border border-white/10 bg-[#0a1220] shadow-2xl shadow-black/50 sm:max-w-lg sm:rounded-3xl"
      >
        <header className="flex items-start gap-3 border-b border-white/10 p-5">
          <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-emerald-500/10 text-emerald-300 ring-1 ring-inset ring-emerald-500/20">
            <Icon name="building-2" className="size-5" />
          </span>

          <div className="min-w-0 flex-1">
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-400">
              Disponibilidad en otras sedes
            </p>
            <h2
              id="titulo-modal-sedes"
              className="mt-0.5 truncate text-lg font-semibold text-white"
            >
              {nombre}
            </h2>
            <p className="text-xs text-slate-400">
              Requiere {requerido}
            </p>
          </div>

          <button
            ref={cerrarRef}
            type="button"
            onClick={onCerrar}
            aria-label="Cerrar"
            className="grid size-8 shrink-0 place-items-center rounded-lg text-slate-400 transition hover:bg-white/10 hover:text-white"
          >
            <Icon name="x" className="size-4" />
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-sky-300">
                  Actual
                </span>
                <p className="truncate text-sm font-semibold text-white">
                  {sedeActualObj?.nombre ?? "Sin sede seleccionada"}
                </p>
              </div>
              <StockPill
                stock={stockActual}
                requerido={requerido}
                desconocido={!inventarioListo}
              />
            </div>
            <p className="mt-1 flex items-start gap-1 text-xs text-slate-500">
              <Icon
                name="map-pin"
                className="mt-0.5 size-3 shrink-0"
              />
              {sedeActualObj?.direccion || "Sin dirección registrada"}
            </p>
          </div>

          <div className="flex items-center justify-between gap-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Otras sedes
            </h3>
            {inventarioListo && (
              <span className="text-[11px] text-emerald-300">
                {suficientes} con stock suficiente
              </span>
            )}
          </div>

          {!inventarioListo ? (
            <p className="flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-200">
              <Icon
                name="alert-triangle"
                className="mt-0.5 size-4 shrink-0"
              />
              No se pudo cargar el inventario. Actualiza los datos para consultar
              la disponibilidad en otras sedes.
            </p>
          ) : sedes.length === 0 ? (
            <p className="rounded-xl border border-white/10 bg-white/[0.02] p-4 text-center text-xs text-slate-400">
              No hay otras sedes registradas.
            </p>
          ) : (
            <ul className="space-y-2">
              {sedes.map(({ sede, stock, suficiente }) => (
                <li
                  key={sede.id}
                  className={`rounded-xl border p-3.5 transition-colors ${
                    suficiente
                      ? "border-emerald-500/30 bg-emerald-500/[0.07]"
                      : "border-white/10 bg-white/[0.02]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="flex items-center gap-1.5 truncate text-sm font-semibold text-white">
                        {sede.nombre}
                        {suficiente && (
                          <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-emerald-300">
                            Recomendada
                          </span>
                        )}
                      </p>
                      <p className="mt-0.5 flex items-start gap-1 text-xs text-slate-400">
                        <Icon
                          name="map-pin"
                          className="mt-0.5 size-3 shrink-0"
                        />
                        <span className="line-clamp-2">
                          {sede.direccion || "Sin dirección registrada"}
                        </span>
                      </p>
                    </div>

                    <StockPill stock={stock} requerido={requerido} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <footer className="border-t border-white/10 p-4">
          <button
            type="button"
            onClick={onCerrar}
            className="h-11 w-full rounded-xl bg-white/10 text-sm font-semibold text-white transition hover:bg-white/15"
          >
            Entendido
          </button>
        </footer>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------------------
   8. APLICACIÓN
   -------------------------------------------------------------------------- */

export default function App() {
  /* Catálogos */
  const [sedes, setSedes] = useState([]);
  const [sedesLoading, setSedesLoading] = useState(true);
  const [sedesError, setSedesError] = useState(null);
  const [sedeActual, setSedeActual] = useState(null);

  const [inventario, setInventario] = useState([]);
  const [invLoading, setInvLoading] = useState(true);
  const [invError, setInvError] = useState(null);
  const [versionDatos, setVersionDatos] = useState(0);

  /* Receta */
  const [receta, setReceta] = useState(null);
  const [recetaId, setRecetaId] = useState(null);
  const [recetaLoading, setRecetaLoading] = useState(false);
  const [recetaError, setRecetaError] = useState(null);

  /* Escáner */
  const [cameraState, setCameraState] = useState("idle");
  const [cameraError, setCameraError] = useState(null);
  const [scanHint, setScanHint] = useState(null);
  const [manual, setManual] = useState("");
  const [manualError, setManualError] = useState(null);

  /* Modal */
  const [medModal, setMedModal] = useState(null);

  /* Refs del escáner */
  const scannerRef = useRef(null);
  const startingRef = useRef(false);
  const camGenRef = useRef(0);
  const mountedRef = useRef(true);
  const procesandoRef = useRef(false);
  const ultimaLecturaRef = useRef(null);
  const onDecodedRef = useRef(null);
  const recetaReqRef = useRef(0);

  /* ------------------------------------------------------------------------
     Carga de sedes + inventario
     ------------------------------------------------------------------------ */
  useEffect(() => {
    let activo = true;

    (async () => {
      setSedesLoading(true);
      setSedesError(null);

      try {
        const respuesta = await api.sedes();
        const lista = Array.isArray(respuesta)
          ? respuesta
          : Array.isArray(respuesta?.results)
            ? respuesta.results
            : [];

        if (!activo) return;

        setSedes(lista);
        setSedeActual((previa) => {
          if (
            previa !== null &&
            lista.some((sede) => String(sede.id) === String(previa))
          ) {
            return previa;
          }
          const guardada = Number(localStorage.getItem(LS_SEDE));
          const encontrada = lista.find(
            (sede) => Number(sede.id) === guardada
          );
          return encontrada ? encontrada.id : (lista[0]?.id ?? null);
        });

        setInvLoading(true);
        setInvError(null);

        try {
          const filas = await obtenerInventarioCompleto(lista);
          if (activo) setInventario(filas);
        } catch {
          if (activo) {
            setInventario([]);
            setInvError(
              "No se pudo cargar el inventario de las sedes."
            );
          }
        } finally {
          if (activo) setInvLoading(false);
        }
      } catch {
        if (!activo) return;
        setSedes([]);
        setSedesError("No se pudieron cargar las sedes.");
        setInventario([]);
        setInvError("No se pudo cargar el inventario de las sedes.");
        setInvLoading(false);
      } finally {
        if (activo) setSedesLoading(false);
      }
    })();

    return () => {
      activo = false;
    };
  }, [versionDatos]);

  useEffect(() => {
    if (sedeActual === null) return;
    try {
      localStorage.setItem(LS_SEDE, String(sedeActual));
    } catch {
      /* localStorage puede estar bloqueado; no es crítico. */
    }
  }, [sedeActual]);

  /* ------------------------------------------------------------------------
     Cámara
     ------------------------------------------------------------------------ */
  const detenerCamara = useCallback(async () => {
    camGenRef.current += 1;

    const instancia = scannerRef.current;
    scannerRef.current = null;

    if (instancia) {
      try {
        if (instancia.isScanning) await instancia.stop();
      } catch {
        /* La cámara pudo haberse detenido ya. */
      }
      try {
        instancia.clear();
      } catch {
        /* Sin UI pendiente por limpiar. */
      }
    }

    if (mountedRef.current) setCameraState("idle");
  }, []);

  const iniciarCamara = useCallback(async () => {
    if (startingRef.current || scannerRef.current?.isScanning) return;

    if (typeof window !== "undefined" && !window.isSecureContext) {
      setCameraError(
        "La cámara requiere HTTPS o ejecutarse en localhost. También puedes usar el ingreso manual."
      );
      setCameraState("error");
      return;
    }

    startingRef.current = true;
    camGenRef.current += 1;
    const generacion = camGenRef.current;

    setCameraError(null);
    setScanHint(null);
    setCameraState("starting");

    try {
      let Html5Qrcode;
      try {
        Html5Qrcode = await cargarLibreriaQr();
      } catch {
        if (mountedRef.current) {
          setCameraError(
            "No se pudo cargar el módulo del escáner. Verifica que html5-qrcode esté instalado (npm install)."
          );
          setCameraState("error");
        }
        return;
      }

      if (generacion !== camGenRef.current) return;

      if (!scannerRef.current) {
        scannerRef.current = new Html5Qrcode(ID_ESCANER, {
          verbose: false,
          useBarCodeDetectorIfSupported: true,
        });
      }

      const instancia = scannerRef.current;

      await instancia.start(
        { facingMode: "environment" },
        {
          fps: 12,
          aspectRatio: 1.3333,
          disableFlip: false,
        },
        (texto) => onDecodedRef.current?.(texto)
      );

      // Si se detuvo la cámara mientras se iniciaba, cerramos la instancia.
      if (generacion !== camGenRef.current) {
        try {
          if (instancia.isScanning) await instancia.stop();
        } catch {
          /* Ignorar. */
        }
        try {
          instancia.clear();
        } catch {
          /* Ignorar. */
        }
        if (scannerRef.current === instancia) scannerRef.current = null;
        return;
      }

      if (mountedRef.current) setCameraState("running");
    } catch (error) {
      if (generacion !== camGenRef.current) return;

      const instancia = scannerRef.current;
      scannerRef.current = null;
      try {
        instancia?.clear();
      } catch {
        /* Ignorar. */
      }

      if (mountedRef.current) {
        setCameraError(mensajeErrorCamara(error));
        setCameraState("error");
      }
    } finally {
      startingRef.current = false;
    }
  }, []);

  const reiniciarCamara = useCallback(async () => {
    await detenerCamara();
    await new Promise((resolver) => setTimeout(resolver, 150));
    await iniciarCamara();
  }, [detenerCamara, iniciarCamara]);

  /* Limpieza al desmontar */
  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      camGenRef.current += 1;

      const instancia = scannerRef.current;
      scannerRef.current = null;

      if (instancia?.isScanning) {
        instancia.stop().catch(() => {});
      }
    };
  }, []);

  /* ------------------------------------------------------------------------
     Receta
     ------------------------------------------------------------------------ */
  const cargarReceta = useCallback(async (id) => {
    const solicitud = recetaReqRef.current + 1;
    recetaReqRef.current = solicitud;

    setRecetaId(id);
    setReceta(null);
    setRecetaError(null);
    setRecetaLoading(true);

    try {
      const datos = await api.receta(id);

      if (solicitud !== recetaReqRef.current) return;

      if (!datos || typeof datos !== "object" || Array.isArray(datos)) {
        throw new Error("Formato de receta inesperado.");
      }

      setReceta(datos);
    } catch (error) {
      if (solicitud !== recetaReqRef.current) return;
      setRecetaError(mensajeErrorReceta(error, id));
    } finally {
      if (solicitud === recetaReqRef.current) setRecetaLoading(false);
    }
  }, []);

  const manejarEscaneo = useCallback(
    async (texto) => {
      if (procesandoRef.current) return;

      const ahora = Date.now();
      const previa = ultimaLecturaRef.current;
      if (previa && previa.texto === texto && ahora - previa.at < 3500) {
        return;
      }
      ultimaLecturaRef.current = { texto, at: ahora };

      const id = extraerIdReceta(texto);
      if (id === null) {
        setScanHint({
          tipo: "error",
          texto: "El QR no contiene un ID de receta válido.",
        });
        return;
      }

      procesandoRef.current = true;
      try {
        setScanHint({ tipo: "ok", texto: `QR leído · Receta #${id}` });
        await detenerCamara();
        await cargarReceta(id);
      } finally {
        procesandoRef.current = false;
      }
    },
    [cargarReceta, detenerCamara]
  );

  useEffect(() => {
    onDecodedRef.current = manejarEscaneo;
  }, [manejarEscaneo]);

  const consultarManual = useCallback(
    async (evento) => {
      evento?.preventDefault?.();

      const id = extraerIdReceta(manual);
      if (id === null) {
        setManualError(
          "No se encontró un ID. Escribe un número o pega una URL como …/api/recetas/15/."
        );
        return;
      }

      setManualError(null);
      setScanHint(null);

      if (scannerRef.current?.isScanning || cameraState === "starting") {
        detenerCamara();
      }

      await cargarReceta(id);
    },
    [manual, cameraState, detenerCamara, cargarReceta]
  );

  const nuevaConsulta = useCallback(() => {
    recetaReqRef.current += 1;
    setReceta(null);
    setRecetaId(null);
    setRecetaError(null);
    setRecetaLoading(false);
    setManual("");
    setManualError(null);
    setScanHint(null);
    iniciarCamara();
  }, [iniciarCamara]);

  /* ------------------------------------------------------------------------
     Derivados
     ------------------------------------------------------------------------ */
  const indiceInventario = useMemo(
    () => indexarInventario(inventario),
    [inventario]
  );

  const estadoInventario = useMemo(() => {
    if (invLoading) return "loading";
    if (invError || sedesError) return "error";
    return "ready";
  }, [invLoading, invError, sedesError]);

  const sedeActualObj = useMemo(
    () =>
      sedes.find((sede) => String(sede.id) === String(sedeActual)) ?? null,
    [sedes, sedeActual]
  );

  const unidadesSede = useMemo(
    () =>
      inventario
        .filter((fila) => String(fila.sedeId) === String(sedeActual))
        .reduce((total, fila) => total + fila.stock, 0),
    [inventario, sedeActual]
  );

  const medicamentosReceta = useMemo(() => {
    if (!receta) return [];
    const lista =
      receta.medicamentos ?? receta.detalles ?? receta.items ?? [];
    return Array.isArray(lista) ? lista : [];
  }, [receta]);

  const evaluaciones = useMemo(() => {
    return medicamentosReceta.map((med) => {
      const requerido = Math.max(0, Number(med?.cantidad) || 0);

      if (estadoInventario !== "ready" || sedeActual === null) {
        return {
          med,
          requerido,
          stock: null,
          suficiente: false,
          tipo: "desconocido",
        };
      }

      const stock = stockEnSede(med, sedeActual, indiceInventario);
      const suficiente = stock > 0 && stock >= requerido;

      return {
        med,
        requerido,
        stock,
        suficiente,
        tipo: suficiente ? "ok" : "falta",
      };
    });
  }, [
    medicamentosReceta,
    estadoInventario,
    sedeActual,
    indiceInventario,
  ]);

  const resumen = useMemo(() => {
    const total = evaluaciones.length;
    const ok = evaluaciones.filter((evaluacion) => evaluacion.suficiente).length;
    return { total, ok, faltan: total - ok };
  }, [evaluaciones]);

  const datosModal = useMemo(() => {
    if (!medModal) return null;

    const requerido = Math.max(0, Number(medModal.cantidad) || 0);
    const listo = estadoInventario === "ready";

    const sedesEvaluadas = sedes
      .filter((sede) => String(sede.id) !== String(sedeActual))
      .map((sede) => {
        const stock = listo
          ? stockEnSede(medModal, sede.id, indiceInventario)
          : null;
        return {
          sede,
          stock,
          suficiente: stock !== null && stock > 0 && stock >= requerido,
          requerido,
        };
      })
      .sort((a, b) => {
        if (a.suficiente !== b.suficiente) return a.suficiente ? -1 : 1;
        return (b.stock ?? -1) - (a.stock ?? -1);
      });

    return {
      med: medModal,
      requerido,
      sedes: sedesEvaluadas,
      sedeActualObj,
      stockActual:
        listo && sedeActual !== null
          ? stockEnSede(medModal, sedeActual, indiceInventario)
          : null,
      estadoInventario,
      suficientes: sedesEvaluadas.filter((sede) => sede.suficiente).length,
    };
  }, [
    medModal,
    sedes,
    sedeActual,
    sedeActualObj,
    indiceInventario,
    estadoInventario,
  ]);

  /* ------------------------------------------------------------------------
     Handlers de UI
     ------------------------------------------------------------------------ */
  const refrescar = useCallback(() => setVersionDatos((v) => v + 1), []);

  const cambiarSede = useCallback((id) => {
    setSedeActual(id);
    setMedModal(null);
  }, []);

  const abrirOtrasSedes = useCallback((med) => setMedModal(med), []);
  const cerrarModal = useCallback(() => setMedModal(null), []);

  const reintentarReceta = useCallback(() => {
    if (recetaId !== null) cargarReceta(recetaId);
  }, [recetaId, cargarReceta]);

  const refrescando = sedesLoading || invLoading;

  const estadoApi = sedesError
    ? "error"
    : sedesLoading
      ? "cargando"
      : "ok";

  const textoApi = {
    ok: "API conectada",
    cargando: "Conectando…",
    error: "API sin conexión",
  }[estadoApi];

  const colorApi = {
    ok: "bg-emerald-400",
    cargando: "bg-amber-400",
    error: "bg-rose-400",
  }[estadoApi];

  /* ------------------------------------------------------------------------
     Render
     ------------------------------------------------------------------------ */
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-30 border-b border-white/10 bg-[#050a12]/80 backdrop-blur-xl">
        <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-emerald-400 to-teal-600 text-slate-950 shadow-lg shadow-emerald-500/20">
              <Icon name="pill" className="size-6" strokeWidth={2.2} />
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold tracking-tight text-white">
                FarmaScan
              </h1>
              <p className="truncate text-xs text-slate-400">
                Verificación de recetas y stock en tiempo real
              </p>
            </div>
          </div>

          <div
            className="hidden items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-3 py-1.5 text-[11px] font-medium text-slate-400 sm:flex"
            title={API_BASE}
          >
            <span
              className={`size-1.5 rounded-full ${colorApi} ${
                estadoApi === "cargando" ? "animate-pulse" : ""
              }`}
            />
            {textoApi}
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl px-4 pb-16 pt-5 sm:px-6 lg:pt-8">
        <PanelSede
          sedes={sedes}
          sedeActual={sedeActual}
          sedeActualObj={sedeActualObj}
          onCambiarSede={cambiarSede}
          cargandoSedes={sedesLoading}
          errorSedes={sedesError}
          unidades={unidadesSede}
          estadoInventario={estadoInventario}
          onRefrescar={refrescar}
          refrescando={refrescando}
        />

        {sedesError && (
          <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-rose-500/25 bg-rose-500/[0.07] px-4 py-3 text-sm text-rose-200">
            <Icon name="wifi-off" className="size-4 shrink-0" />
            <p className="min-w-0 flex-1 text-xs leading-relaxed sm:text-sm">
              No se pudo conectar con la API en{" "}
              <code className="rounded bg-black/30 px-1.5 py-0.5 text-[11px]">
                {API_BASE}
              </code>
              . Verifica que el backend esté activo y que CORS esté habilitado.
            </p>
            <button
              type="button"
              onClick={refrescar}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-white/10 px-3 text-xs font-semibold text-white transition hover:bg-white/15"
            >
              <Icon name="refresh-cw" className="size-3.5" />
              Reintentar
            </button>
          </div>
        )}

        {!sedesError && invError && (
          <div className="mt-4 flex flex-wrap items-start gap-3 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] px-4 py-3 text-amber-200">
            <Icon
              name="alert-triangle"
              className="mt-0.5 size-4 shrink-0"
            />
            <p className="min-w-0 flex-1 text-xs leading-relaxed">
              No se pudo cargar el inventario. El semáforo de stock se mostrará
              como «sin verificar». Revisa la ruta{" "}
              <code className="rounded bg-black/30 px-1.5 py-0.5 text-[11px]">
                /api/almacen/
              </code>{" "}
              en la configuración del componente.
            </p>
            <button
              type="button"
              onClick={refrescar}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-white/10 px-3 text-xs font-semibold text-white transition hover:bg-white/15"
            >
              <Icon name="refresh-cw" className="size-3.5" />
              Reintentar
            </button>
          </div>
        )}

        <div className="mt-5 grid items-start gap-5 lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)] xl:grid-cols-[minmax(0,430px)_minmax(0,1fr)]">
          <PanelEscaner
            cameraState={cameraState}
            cameraError={cameraError}
            scanHint={scanHint}
            recetaLoading={recetaLoading}
            onActivar={iniciarCamara}
            onDetener={detenerCamara}
            onReiniciar={reiniciarCamara}
            manual={manual}
            onManualChange={setManual}
            onManualSubmit={consultarManual}
            manualError={manualError}
          />

          <PanelReceta
            receta={receta}
            recetaId={recetaId}
            cargando={recetaLoading}
            error={recetaError}
            evaluaciones={evaluaciones}
            resumen={resumen}
            sedeActualObj={sedeActualObj}
            estadoInventario={estadoInventario}
            onVerOtras={abrirOtrasSedes}
            onReintentar={reintentarReceta}
            onNueva={nuevaConsulta}
          />
        </div>

        <footer className="mt-10 flex flex-col items-center justify-between gap-2 border-t border-white/5 pt-5 text-[11px] text-slate-500 sm:flex-row">
          <p>
            FarmaScan · La información de stock es orientativa y está sujeta al
            conteo físico de cada sede.
          </p>
          <p className="inline-flex items-center gap-1.5">
            <Icon name="clipboard" className="size-3.5" />
            Recetas verificadas contra inventario
          </p>
        </footer>
      </main>

      {datosModal && (
        <ModalOtrasSedes datos={datosModal} onCerrar={cerrarModal} />
      )}
    </div>
  );
}
