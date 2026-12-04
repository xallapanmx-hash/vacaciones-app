// API de la app de Vacaciones — Netlify Functions + Netlify Blobs
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

const SUPER = "admin";
const ESTADOS = ["Solicitada", "Autorizada", "Rechazada"];

const secret = () => process.env.APP_SECRET || process.env.SUPERADMIN_PASSWORD || "";
const store = () => getStore({ name: "vacaciones-app", consistency: "strong" });

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const err = (msg, status = 400) => json({ error: msg }, status);

const norm = (s) => String(s ?? "").trim().toLowerCase();
const clean = (s, max = 200) => String(s ?? "").trim().slice(0, max);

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

// ---------- Datos ----------
async function leerUsuarios() {
  const d = await store().get("usuarios", { type: "json" });
  return d?.lista || [];
}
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

async function leerVacaciones() {
  const s = store();
  const { blobs } = await s.list({ prefix: "vac/" });
  const out = [];
  for (let i = 0; i < blobs.length; i += 25) {
    const lote = await Promise.all(blobs.slice(i, i + 25).map((b) => s.get(b.key, { type: "json" })));
    out.push(...lote.filter(Boolean));
  }
  return out.sort((a, b) => a.inicio.localeCompare(b.inicio) || a.nombre.localeCompare(b.nombre));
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
  if (fin < inicio) return "La fecha de regreso no puede ser antes de la de salida.";
  if ((aFecha(fin) - aFecha(inicio)) / 864e5 > 90) return "El periodo no puede ser mayor a 90 días.";
  return null;
}
const seEnciman = (a, b) => a.inicio <= b.fin && b.inicio <= a.fin;

// ---------- Rutas ----------
async function login(req) {
  const { correo, clave } = await req.json().catch(() => ({}));
  const c = norm(correo);
  if (!c || !clave) return err("Escribe tu correo y tu clave.");
  if (c === SUPER) {
    if (!safeEq(clave, process.env.SUPERADMIN_PASSWORD || "")) return err("Correo o clave incorrectos.", 401);
    const u = superUser();
    return json({ token: firmar({ c: SUPER, exp: Date.now() + 12 * 3600e3 }), user: u });
  }
  const u = (await leerUsuarios()).find((x) => x.correo === c);
  if (!u || !safeEq(hashClave(clave, u.salt), u.h)) return err("Correo o clave incorrectos.", 401);
  return json({ token: firmar({ c: u.correo, exp: Date.now() + 12 * 3600e3 }), user: publico(u) });
}

async function crearVacacion(req, user) {
  const b = await req.json().catch(() => ({}));
  let dueno = user;
  if (b.correo && norm(b.correo) !== user.correo) {
    if (!user.admin) return err("No puedes registrar vacaciones de otra persona.", 403);
    const u = (await leerUsuarios()).find((x) => x.correo === norm(b.correo));
    if (!u) return err("Esa persona no está en la lista de usuarios.");
    dueno = publico(u);
  }
  if (dueno.super) return err("El administrador general no registra vacaciones propias; elige a una persona.");
  const e = validarFechas(b.inicio, b.fin);
  if (e) return err(e);
  const mias = (await leerVacaciones()).filter((v) => v.correo === dueno.correo && v.estado !== "Rechazada");
  const choque = mias.find((v) => seEnciman(v, b));
  if (choque) return err(`Ya hay vacaciones registradas que se enciman (${choque.inicio} a ${choque.fin}).`);
  const estado = user.admin && ESTADOS.includes(b.estado) ? b.estado : "Solicitada";
  const ahora = new Date().toISOString();
  const v = {
    id: crypto.randomUUID(),
    correo: dueno.correo,
    nombre: dueno.nombre,
    area: dueno.area || "",
    inicio: b.inicio,
    fin: b.fin,
    dias: diasHabiles(b.inicio, b.fin),
    enviadaA: clean(b.enviadaA, 120) || dueno.jefe || "",
    comentario: clean(b.comentario, 500),
    estado,
    creado: ahora,
    actualizado: ahora,
    actualizadoPor: user.nombre,
  };
  await store().setJSON(`vac/${v.id}`, v);
  return json(v, 201);
}

async function editarVacacion(req, user, id) {
  const s = store();
  const v = await s.get(`vac/${id}`, { type: "json" });
  if (!v) return err("No se encontró la solicitud.", 404);
  const b = await req.json().catch(() => ({}));
  const esDueno = v.correo === user.correo;
  if (!user.admin) {
    if (!esDueno) return err("No tienes permiso.", 403);
    if (v.estado !== "Solicitada") return err("Solo puedes cambiar solicitudes que aún no están autorizadas.", 403);
    if (b.estado && b.estado !== v.estado) return err("Solo un administrador puede cambiar el estado.", 403);
  }
  if (b.estado !== undefined) {
    if (!ESTADOS.includes(b.estado)) return err("Estado inválido.");
    v.estado = b.estado;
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
  const v = await s.get(`vac/${id}`, { type: "json" });
  if (!v) return err("No se encontró la solicitud.", 404);
  if (!user.admin && !(v.correo === user.correo && v.estado === "Solicitada"))
    return err("Solo puedes borrar tus solicitudes que aún no están autorizadas.", 403);
  await s.delete(`vac/${id}`);
  return json({ ok: true });
}

const SI = new Set(["si", "sí", "s", "x", "1", "true", "verdadero", "yes", "y", "admin", "administrador"]);

async function cargarUsuarios(req) {
  const b = await req.json().catch(() => ({}));
  const filas = Array.isArray(b.lista) ? b.lista : [];
  if (!filas.length) return err("El Excel no trae usuarios.");
  if (filas.length > 5000) return err("Máximo 5,000 usuarios por archivo.");
  const errores = [], vistos = new Set(), lista = [];
  filas.forEach((f, i) => {
    const fila = f.fila || i + 2;
    const correo = norm(f.correo), nombre = clean(f.nombre, 120), clave = String(f.clave ?? "").trim();
    if (!nombre) errores.push(`Fila ${fila}: falta el nombre.`);
    if (!correo || !correo.includes("@")) errores.push(`Fila ${fila}: correo vacío o inválido.`);
    else if (vistos.has(correo)) errores.push(`Fila ${fila}: el correo ${correo} está repetido.`);
    if (!clave) errores.push(`Fila ${fila}: falta la clave.`);
    vistos.add(correo);
    if (nombre && correo && clave) {
      const salt = crypto.randomBytes(12).toString("hex");
      lista.push({
        nombre, correo,
        admin: SI.has(norm(f.admin)),
        area: clean(f.area, 120),
        jefe: clean(f.jefe, 120),
        salt, h: hashClave(clave, salt),
      });
    }
  });
  if (errores.length) return json({ error: "Corrige el Excel antes de subirlo.", errores: errores.slice(0, 50) }, 400);
  await store().setJSON("usuarios", { actualizado: new Date().toISOString(), lista });
  return json({ ok: true, total: lista.length, admins: lista.filter((u) => u.admin).length });
}

export default async (req) => {
  try {
    if (!secret()) return err("Falta configurar la variable SUPERADMIN_PASSWORD en Netlify.", 500);
    const parts = new URL(req.url).pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
    const m = req.method;

    if (parts[0] === "login" && m === "POST") return await login(req);

    const user = await usuarioDeToken(req);
    if (!user) return err("Tu sesión expiró. Vuelve a entrar.", 401);

    if (parts[0] === "me") return json(user);

    if (parts[0] === "vacaciones") {
      const id = parts[1];
      if (!id && m === "GET") {
        const todas = await leerVacaciones();
        return json(user.admin ? todas : todas.filter((v) => v.correo === user.correo));
      }
      if (!id && m === "POST") return await crearVacacion(req, user);
      if (id && m === "PUT") return await editarVacacion(req, user, id);
      if (id && m === "DELETE") return await borrarVacacion(user, id);
    }

    if (parts[0] === "usuarios") {
      if (!user.admin) return err("Solo administradores.", 403);
      if (m === "GET") return json((await leerUsuarios()).map(publico));
      if (m === "POST") return await cargarUsuarios(req);
    }

    return err("Ruta no encontrada.", 404);
  } catch (e) {
    console.error(e);
    return err("Error del servidor: " + e.message, 500);
  }
};

export const config = { path: "/api/*" };
