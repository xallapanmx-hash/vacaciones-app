// API de la app de Vacaciones v2 — Netlify Functions + Netlify Blobs
// v2: calendarios con dueños, tipos de calendario y catálogo de conceptos.
// Compatible con los datos de la v1: los registros sin calendario/concepto
// se leen como calendario "general" y concepto "vac" (Vacaciones).
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

const SUPER = "admin";
const ESTADOS = ["Solicitada", "Autorizada", "Rechazada"];
const CAL_DEFAULT = "general";
const CONC_DEFAULT = "vac";

const secret = () => process.env.APP_SECRET || process.env.SUPERADMIN_PASSWORD || "";
const store = () => getStore({ name: "vacaciones-app", consistency: "strong" });

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const err = (msg, status = 400, extra = {}) => json({ error: msg, ...extra }, status);

const norm = (s) => String(s ?? "").trim().toLowerCase();
const clean = (s, max = 200) => String(s ?? "").trim().slice(0, max);
const nuevoId = () => crypto.randomBytes(6).toString("hex");

// ---------- Contraseñas y sesiones ----------
function hashClave(clave, salt) {
  return crypto.pbkdf2Sync(String(clave), salt, 5000, 32, "sha256").toString("hex");
}
function safeEq(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
function firmar(payload) {
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const s = crypto.createHmac("sha256", secret()).update(b).digest("base64url");
  return `${b}.${s}`;
}
function verificar(tok) {
  if (!tok) return null;
  const [b, s] = tok.split(".");
  if (!b || !s) return null;
  const e = crypto.createHmac("sha256", secret()).update(b).digest("base64url");
  if (!safeEq(s, e)) return null;
  try {
    const p = JSON.parse(Buffer.from(b, "base64url").toString());
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

// ---------- Catálogos por defecto ----------
const CONCEPTOS_BASE = [
  { id: "vac", nombre: "Vacaciones", abrev: "VAC", color: "#2E7DD7", requiereAut: true, activo: true },
  { id: "pcg", nombre: "Permiso con goce", abrev: "PCG", color: "#8E5BD0", requiereAut: true, activo: true },
  { id: "psg", nombre: "Permiso sin goce", abrev: "PSG", color: "#C0569B", requiereAut: true, activo: true },
  { id: "ho", nombre: "Home office", abrev: "HO", color: "#0FA3A3", requiereAut: true, activo: true },
  { id: "inc", nombre: "Incapacidad", abrev: "INC", color: "#E07B39", requiereAut: false, activo: true },
  { id: "vt", nombre: "Viaje de trabajo", abrev: "VT", color: "#4B5CC4", requiereAut: true, activo: true },
  { id: "cap", nombre: "Capacitación", abrev: "CAP", color: "#8D6E63", requiereAut: true, activo: true },
];
const TIPOS_BASE = [
  { id: "general", nombre: "General" },
  { id: "navidad", nombre: "Vacaciones de Navidad" },
  { id: "ssanta", nombre: "Vacaciones de Semana Santa" },
  { id: "anual", nombre: "Vacaciones anuales (totales)" },
  { id: "equipo", nombre: "Control de equipo" },
];

// ---------- Datos ----------
async function leerUsuarios() {
  const d = await store().get("usuarios", { type: "json" });
  return d?.lista || [];
}
async function leerCatalogos() {
  const s = store();
  let d = await s.get("catalogos", { type: "json" });
  if (!d) {
    d = { conceptos: CONCEPTOS_BASE, tipos: TIPOS_BASE };
    await s.setJSON("catalogos", d);
  }
  return d;
}
async function leerCalendarios() {
  const s = store();
  let d = await s.get("calendarios", { type: "json" });
  if (!d) {
    // Migración v1 → v2: todo lo capturado antes vive en este calendario.
    d = {
      lista: [{
        id: CAL_DEFAULT, nombre: "Dirección General", tipoId: "general",
        inicio: "", fin: "", abierto: true, todos: true, duenos: [], miembros: [],
        creado: new Date().toISOString(),
      }],
    };
    await s.setJSON("calendarios", d);
  }
  return d.lista;
}
const guardarCalendarios = (lista) => store().setJSON("calendarios", { lista });

const superUser = () => ({ correo: SUPER, nombre: "Administrador general", admin: true, super: true, area: "", jefe: "" });
const publico = (u) => ({ nombre: u.nombre, correo: u.correo, admin: !!u.admin, super: !!u.super, area: u.area || "", jefe: u.jefe || "" });

async function usuarioDeToken(req) {
  const h = req.headers.get("authorization") || "";
  const p = verificar(h.replace(/^Bearer\s+/i, ""));
  if (!p) return null;
  if (p.c === SUPER) return superUser();
  const u = (await leerUsuarios()).find((x) => x.correo === p.c);
  return u ? publico(u) : null;
}

const normVac = (v) => ({ ...v, calendarioId: v.calendarioId || CAL_DEFAULT, conceptoId: v.conceptoId || CONC_DEFAULT });

async function leerVacaciones() {
  const s = store();
  const { blobs } = await s.list({ prefix: "vac/" });
  const out = [];
  for (let i = 0; i < blobs.length; i += 25) {
    const lote = await Promise.all(blobs.slice(i, i + 25).map((b) => s.get(b.key, { type: "json" })));
    out.push(...lote.filter(Boolean).map(normVac));
  }
  return out.sort((a, b) => a.inicio.localeCompare(b.inicio) || a.nombre.localeCompare(b.nombre));
}

// ---------- Permisos ----------
const esMiembro = (c, correo) => c.todos || c.miembros.includes(correo);
const esDueno = (c, correo) => c.duenos.includes(correo);
function rolDe(user, cals) {
  if (user.admin) return "general";
  return cals.some((c) => esDueno(c, user.correo)) ? "dueno" : "colaborador";
}
// ¿Puede ver / administrar un registro?
function puedeAdministrar(user, cals, v) {
  if (user.admin) return true;
  const c = cals.find((x) => x.id === v.calendarioId);
  return !!c && esDueno(c, user.correo);
}

// ---------- Fechas ----------
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const aFecha = (s) => new Date(s + "T00:00:00Z");
function diasHabiles(ini, fin) {
  let n = 0;
  for (let d = aFecha(ini); d <= aFecha(fin); d.setUTCDate(d.getUTCDate() + 1)) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}
function validarFechas(inicio, fin) {
  if (!ISO.test(inicio || "") || !ISO.test(fin || "") || isNaN(aFecha(inicio)) || isNaN(aFecha(fin)))
    return "Fechas inválidas.";
  if (fin < inicio) return "El último día no puede ser antes del primero.";
  if ((aFecha(fin) - aFecha(inicio)) / 864e5 > 180) return "El periodo no puede ser mayor a 180 días.";
  return null;
}
const seEnciman = (a, b) => a.inicio <= b.fin && b.inicio <= a.fin;
function validarPeriodoCal(c, inicio, fin) {
  if (c.inicio && inicio < c.inicio) return `El calendario "${c.nombre}" es a partir del ${c.inicio}.`;
  if (c.fin && fin > c.fin) return `El calendario "${c.nombre}" termina el ${c.fin}.`;
  return null;
}

// ---------- Rutas: sesión ----------
async function login(req) {
  const { correo, clave } = await req.json().catch(() => ({}));
  const c = norm(correo);
  if (!c || !clave) return err("Escribe tu correo y tu clave.");
  if (c === SUPER) {
    if (!safeEq(clave, process.env.SUPERADMIN_PASSWORD || "")) return err("Correo o clave incorrectos.", 401);
    return json({ token: firmar({ c: SUPER, exp: Date.now() + 12 * 3600e3 }), user: superUser() });
  }
  const u = (await leerUsuarios()).find((x) => x.correo === c);
  if (!u || !safeEq(hashClave(clave, u.salt), u.h)) return err("Correo o clave incorrectos.", 401);
  return json({ token: firmar({ c: u.correo, exp: Date.now() + 12 * 3600e3 }), user: publico(u) });
}

async function me(user) {
  const cals = await leerCalendarios();
  return json({
    ...user,
    rol: rolDe(user, cals),
    duenoDe: cals.filter((c) => esDueno(c, user.correo)).map((c) => c.id),
    miembroDe: cals.filter((c) => esMiembro(c, user.correo)).map((c) => c.id),
  });
}

// ---------- Rutas: registros ----------
async function listarVacaciones(user) {
  const [todas, cals] = await Promise.all([leerVacaciones(), leerCalendarios()]);
  if (user.admin) return json(todas);
  return json(todas.filter((v) => v.correo === user.correo || puedeAdministrar(user, cals, v)));
}

async function crearVacacion(req, user) {
  const b = await req.json().catch(() => ({}));
  const [cals, cats, usuarios] = await Promise.all([leerCalendarios(), leerCatalogos(), leerUsuarios()]);
  const cal = cals.find((c) => c.id === b.calendarioId);
  if (!cal) return err("Elige un calendario.");
  const conc = cats.conceptos.find((c) => c.id === b.conceptoId && c.activo !== false);
  if (!conc) return err("Elige un concepto válido.");

  let dueno = user;
  const administra = user.admin || esDueno(cal, user.correo);
  if (b.correo && norm(b.correo) !== user.correo) {
    if (!administra) return err("No puedes registrar a otra persona en este calendario.", 403);
    const u = usuarios.find((x) => x.correo === norm(b.correo));
    if (!u) return err("Esa persona no está en la lista de usuarios.");
    dueno = publico(u);
  }
  if (dueno.super) return err("El administrador general no registra ausencias propias; elige a una persona.");
  if (!esMiembro(cal, dueno.correo)) return err(`${dueno.nombre} no pertenece al calendario "${cal.nombre}".`);
  if (!cal.abierto && !administra) return err(`El calendario "${cal.nombre}" está cerrado para nuevas capturas.`);

  const e = validarFechas(b.inicio, b.fin) || validarPeriodoCal(cal, b.inicio, b.fin);
  if (e) return err(e);
  const choque = (await leerVacaciones()).find(
    (v) => v.correo === dueno.correo && v.estado !== "Rechazada" && seEnciman(v, b)
  );
  if (choque) return err(`Ya hay un registro que se encima (${choque.inicio} a ${choque.fin}).`);

  let estado = "Solicitada";
  if (!conc.requiereAut) estado = "Autorizada";
  if (administra && ESTADOS.includes(b.estado)) estado = b.estado;
  const ahora = new Date().toISOString();
  const v = {
    id: crypto.randomUUID(),
    correo: dueno.correo, nombre: dueno.nombre, area: dueno.area || "",
    calendarioId: cal.id, conceptoId: conc.id,
    inicio: b.inicio, fin: b.fin, dias: diasHabiles(b.inicio, b.fin),
    enviadaA: clean(b.enviadaA, 120) || dueno.jefe || "",
    comentario: clean(b.comentario, 500),
    estado, creado: ahora, actualizado: ahora, actualizadoPor: user.nombre,
  };
  await store().setJSON(`vac/${v.id}`, v);
  return json(v, 201);
}

async function editarVacacion(req, user, id) {
  const s = store();
  const raw = await s.get(`vac/${id}`, { type: "json" });
  if (!raw) return err("No se encontró el registro.", 404);
  const v = normVac(raw);
  const b = await req.json().catch(() => ({}));
  const cals = await leerCalendarios();
  const administra = puedeAdministrar(user, cals, v);
  if (!administra) {
    if (v.correo !== user.correo) return err("No tienes permiso.", 403);
    if (v.estado !== "Solicitada") return err("Solo puedes cambiar registros que aún no están autorizados.", 403);
    if (b.estado && b.estado !== v.estado) return err("Solo el dueño del calendario o un administrador cambia el estado.", 403);
    if (b.calendarioId && b.calendarioId !== v.calendarioId) return err("No puedes cambiar el calendario.", 403);
  }
  if (b.estado !== undefined) {
    if (!ESTADOS.includes(b.estado)) return err("Estado inválido.");
    v.estado = b.estado;
  }
  if (b.conceptoId !== undefined) {
    const cats = await leerCatalogos();
    if (!cats.conceptos.some((c) => c.id === b.conceptoId)) return err("Concepto inválido.");
    v.conceptoId = b.conceptoId;
  }
  if (b.calendarioId !== undefined && administra) {
    const c = cals.find((x) => x.id === b.calendarioId);
    if (!c) return err("Calendario inválido.");
    if (!user.admin && !esDueno(c, user.correo)) return err("No administras ese calendario.", 403);
    v.calendarioId = c.id;
  }
  if (b.inicio !== undefined || b.fin !== undefined) {
    const ini = b.inicio ?? v.inicio, fin = b.fin ?? v.fin;
    const e = validarFechas(ini, fin);
    if (e) return err(e);
    v.inicio = ini; v.fin = fin; v.dias = diasHabiles(ini, fin);
  }
  if (b.enviadaA !== undefined) v.enviadaA = clean(b.enviadaA, 120);
  if (b.comentario !== undefined) v.comentario = clean(b.comentario, 500);
  v.actualizado = new Date().toISOString();
  v.actualizadoPor = user.nombre;
  await s.setJSON(`vac/${id}`, v);
  return json(v);
}

async function borrarVacacion(user, id) {
  const s = store();
  const raw = await s.get(`vac/${id}`, { type: "json" });
  if (!raw) return err("No se encontró el registro.", 404);
  const v = normVac(raw);
  const cals = await leerCalendarios();
  if (!puedeAdministrar(user, cals, v) && !(v.correo === user.correo && v.estado === "Solicitada"))
    return err("Solo puedes borrar tus registros que aún no están autorizados.", 403);
  await s.delete(`vac/${id}`);
  return json({ ok: true });
}

// ---------- Rutas: calendarios ----------
async function listarCalendarios(user) {
  const cals = await leerCalendarios();
  if (user.admin) return json(cals);
  return json(
    cals
      .filter((c) => esDueno(c, user.correo) || esMiembro(c, user.correo))
      .map((c) => (esDueno(c, user.correo) ? c : { ...c, miembros: [], duenos: c.duenos })) // el colaborador no ve la lista de miembros
  );
}

function limpiarCalendario(b, base = {}) {
  const lista = (x) => [...new Set((Array.isArray(x) ? x : []).map(norm).filter(Boolean))];
  return {
    ...base,
    nombre: clean(b.nombre ?? base.nombre, 80),
    tipoId: clean(b.tipoId ?? base.tipoId, 40),
    inicio: ISO.test(b.inicio ?? "") ? b.inicio : (b.inicio === "" ? "" : base.inicio || ""),
    fin: ISO.test(b.fin ?? "") ? b.fin : (b.fin === "" ? "" : base.fin || ""),
    abierto: b.abierto !== undefined ? !!b.abierto : base.abierto !== false,
    todos: b.todos !== undefined ? !!b.todos : !!base.todos,
    duenos: b.duenos !== undefined ? lista(b.duenos) : base.duenos || [],
    miembros: b.miembros !== undefined ? lista(b.miembros) : base.miembros || [],
  };
}

async function crearCalendario(req, user) {
  if (!user.admin) return err("Solo un administrador general crea calendarios.", 403);
  const b = await req.json().catch(() => ({}));
  const cals = await leerCalendarios();
  const c = limpiarCalendario(b, { id: nuevoId(), creado: new Date().toISOString() });
  if (!c.nombre) return err("Ponle nombre al calendario.");
  if (cals.some((x) => norm(x.nombre) === norm(c.nombre))) return err("Ya existe un calendario con ese nombre.");
  if (c.inicio && c.fin && c.fin < c.inicio) return err("El periodo del calendario está al revés.");
  cals.push(c);
  await guardarCalendarios(cals);
  return json(c, 201);
}

async function editarCalendario(req, user, id) {
  const b = await req.json().catch(() => ({}));
  const cals = await leerCalendarios();
  const i = cals.findIndex((c) => c.id === id);
  if (i < 0) return err("No se encontró el calendario.", 404);
  const actual = cals[i];
  let cambios = b;
  if (!user.admin) {
    if (!esDueno(actual, user.correo)) return err("No administras este calendario.", 403);
    cambios = { miembros: b.miembros, abierto: b.abierto }; // el dueño solo maneja su equipo y si está abierto
  }
  const c = limpiarCalendario(cambios, actual);
  if (!c.nombre) return err("Ponle nombre al calendario.");
  if (cals.some((x, j) => j !== i && norm(x.nombre) === norm(c.nombre))) return err("Ya existe un calendario con ese nombre.");
  if (c.inicio && c.fin && c.fin < c.inicio) return err("El periodo del calendario está al revés.");
  cals[i] = c;
  await guardarCalendarios(cals);
  return json(c);
}

async function borrarCalendario(user, id) {
  if (!user.admin) return err("Solo un administrador general borra calendarios.", 403);
  const cals = await leerCalendarios();
  const c = cals.find((x) => x.id === id);
  if (!c) return err("No se encontró el calendario.", 404);
  const usados = (await leerVacaciones()).filter((v) => v.calendarioId === id).length;
  if (usados) return err(`Este calendario tiene ${usados} registros. Ciérralo en lugar de borrarlo, o borra primero sus registros.`);
  await guardarCalendarios(cals.filter((x) => x.id !== id));
  return json({ ok: true });
}

// ---------- Rutas: catálogos ----------
const COLOR = /^#[0-9a-fA-F]{6}$/;
async function guardarCatalogos(req, user) {
  if (!user.admin) return err("Solo un administrador general edita los catálogos.", 403);
  const b = await req.json().catch(() => ({}));
  const errores = [];
  const conceptos = (Array.isArray(b.conceptos) ? b.conceptos : []).map((c, i) => {
    const x = {
      id: clean(c.id, 40) || nuevoId(),
      nombre: clean(c.nombre, 60),
      abrev: clean(c.abrev, 4).toUpperCase(),
      color: COLOR.test(c.color || "") ? c.color : "#607D8B",
      requiereAut: c.requiereAut !== false,
      activo: c.activo !== false,
    };
    if (!x.nombre) errores.push(`Concepto ${i + 1}: falta el nombre.`);
    if (!x.abrev) errores.push(`Concepto ${i + 1}: falta la abreviatura.`);
    return x;
  });
  const tipos = (Array.isArray(b.tipos) ? b.tipos : []).map((t, i) => {
    const x = { id: clean(t.id, 40) || nuevoId(), nombre: clean(t.nombre, 60) };
    if (!x.nombre) errores.push(`Tipo ${i + 1}: falta el nombre.`);
    return x;
  });
  if (!conceptos.length) errores.push("Debe haber al menos un concepto.");
  if (!tipos.length) errores.push("Debe haber al menos un tipo de calendario.");
  if (new Set(conceptos.map((c) => norm(c.nombre))).size !== conceptos.length) errores.push("Hay conceptos con el nombre repetido.");
  if (new Set(tipos.map((t) => norm(t.nombre))).size !== tipos.length) errores.push("Hay tipos con el nombre repetido.");

  const [vacs, cals] = await Promise.all([leerVacaciones(), leerCalendarios()]);
  const idsC = new Set(conceptos.map((c) => c.id)), idsT = new Set(tipos.map((t) => t.id));
  const cats0 = await leerCatalogos();
  for (const c of cats0.conceptos) {
    if (!idsC.has(c.id)) {
      const n = vacs.filter((v) => v.conceptoId === c.id).length;
      if (n) errores.push(`No puedes quitar "${c.nombre}": tiene ${n} registros. Desactívalo en su lugar.`);
    }
  }
  for (const t of cats0.tipos) {
    if (!idsT.has(t.id)) {
      const n = cals.filter((c) => c.tipoId === t.id).length;
      if (n) errores.push(`No puedes quitar el tipo "${t.nombre}": lo usan ${n} calendarios.`);
    }
  }
  if (errores.length) return err("No se guardaron los catálogos.", 400, { errores });
  const d = { conceptos, tipos };
  await store().setJSON("catalogos", d);
  return json(d);
}

// ---------- Rutas: usuarios ----------
const SI = new Set(["si", "sí", "s", "x", "1", "true", "verdadero", "yes", "y", "admin", "administrador"]);

async function cargarUsuarios(req) {
  const b = await req.json().catch(() => ({}));
  const filas = Array.isArray(b.lista) ? b.lista : [];
  if (!filas.length) return err("El Excel no trae usuarios.");
  if (filas.length > 5000) return err("Máximo 5,000 usuarios por archivo.");
  const errores = [], vistos = new Set(), lista = [];
  const actuales = new Map((await leerUsuarios()).map((u) => [u.correo, u]));
  filas.forEach((f, i) => {
    const fila = f.fila || i + 2;
    const correo = norm(f.correo), nombre = clean(f.nombre, 120), clave = String(f.clave ?? "").trim();
    if (!nombre) errores.push(`Fila ${fila}: falta el nombre.`);
    if (!correo || !correo.includes("@")) errores.push(`Fila ${fila}: correo vacío o inválido.`);
    else if (vistos.has(correo)) errores.push(`Fila ${fila}: el correo ${correo} está repetido.`);
    const previo = actuales.get(correo);
    if (!clave && !previo) errores.push(`Fila ${fila}: falta la clave (es un usuario nuevo).`);
    vistos.add(correo);
    if (nombre && correo && (clave || previo)) {
      let salt, h;
      if (clave) { salt = crypto.randomBytes(12).toString("hex"); h = hashClave(clave, salt); }
      else { salt = previo.salt; h = previo.h; } // clave vacía = conserva la actual
      lista.push({
        nombre, correo, admin: SI.has(norm(f.admin)),
        area: clean(f.area, 120), jefe: clean(f.jefe, 120),
        salt, h,
      });
    }
  });
  if (errores.length) return err("Corrige el Excel antes de subirlo.", 400, { errores: errores.slice(0, 50) });
  await store().setJSON("usuarios", { actualizado: new Date().toISOString(), lista });
  const nuevos = lista.filter((u) => !actuales.has(u.correo)).length;
  const quitados = [...actuales.keys()].filter((c) => !vistos.has(c)).length;
  return json({ ok: true, total: lista.length, admins: lista.filter((u) => u.admin).length, nuevos, quitados });
}

// ---------- Router ----------
export default async (req) => {
  try {
    if (!secret()) return err("Falta configurar la variable SUPERADMIN_PASSWORD en Netlify.", 500);
    const parts = new URL(req.url).pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
    const m = req.method;
    const [r, id] = parts;

    if (r === "login" && m === "POST") return await login(req);

    const user = await usuarioDeToken(req);
    if (!user) return err("Tu sesión expiró. Vuelve a entrar.", 401);

    if (r === "me") return await me(user);

    if (r === "vacaciones") {
      if (!id && m === "GET") return await listarVacaciones(user);
      if (!id && m === "POST") return await crearVacacion(req, user);
      if (id && m === "PUT") return await editarVacacion(req, user, id);
      if (id && m === "DELETE") return await borrarVacacion(user, id);
    }

    if (r === "calendarios") {
      if (!id && m === "GET") return await listarCalendarios(user);
      if (!id && m === "POST") return await crearCalendario(req, user);
      if (id && m === "PUT") return await editarCalendario(req, user, id);
      if (id && m === "DELETE") return await borrarCalendario(user, id);
    }

    if (r === "catalogos") {
      if (m === "GET") return json(await leerCatalogos());
      if (m === "PUT") return await guardarCatalogos(req, user);
    }

    if (r === "usuarios") {
      const cals = await leerCalendarios();
      const rol = rolDe(user, cals);
      if (m === "GET") {
        if (rol === "colaborador") return err("Sin permiso.", 403);
        return json((await leerUsuarios()).map(publico));
      }
      if (m === "POST") {
        if (!user.admin) return err("Solo administradores generales.", 403);
        return await cargarUsuarios(req);
      }
    }

    return err("Ruta no encontrada.", 404);
  } catch (e) {
    console.error(e);
    return err("Error del servidor: " + e.message, 500);
  }
};

export const config = { path: "/api/*" };
