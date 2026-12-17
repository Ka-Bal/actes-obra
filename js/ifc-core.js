// Lector IFC (web-ifc, WebAssembly): llegeix el model i en treu la geometria agrupada per planta i categoria,
// i les propietats de cada element. Normalment s'executa dins d'un worker (ifc-worker.js) perquè la pantalla
// no es bloquegi; si el worker no es pot carregar (p. ex. sense connexió en alguns iPad), el visor l'executa directament.
// Tot és local: el fitxer no surt de la tauleta.
import * as WebIFC from '../vendor/web-ifc/web-ifc-api.js';

let api = null;
let model = -1;
let storeyOf = new Map(); // expressID d'element → expressID de planta
let storeyNames = new Map();

const str = (v) => decodeIfc(v && typeof v === 'object' && 'value' in v ? v.value : v);

/** Descodifica les seqüències d'escapament de text IFC (\X2\00E0\X0\ → à, \S\ …). */
function decodeIfc(s) {
  if (typeof s !== 'string') return s;
  return s
    .replace(/\\X2\\([0-9A-F]+)\\X0\\/gi, (_, hex) => hex.match(/.{4}/g).map((c) => String.fromCharCode(parseInt(c, 16))).join(''))
    .replace(/\\X\\([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\S\\(.)/g, (_, c) => String.fromCharCode(c.charCodeAt(0) + 128));
}

async function init() {
  if (api) return api;
  api = new WebIFC.IfcAPI();
  api.SetWasmPath(new URL('../vendor/web-ifc/', import.meta.url).href, true);
  await api.Init(undefined, true); // un sol fil: GitHub Pages no permet l'aïllament entre orígens
  return api;
}

// Fragments de memòria que es van omplint i al final s'ajunten (evita arrays JS gegants)
class Group {
  constructor(key, storey, type, alpha) {
    Object.assign(this, { key, storey, type, alpha, pos: [], nor: [], col: [], ids: [], idx: [], nv: 0, ni: 0 });
  }
  add(pos, nor, col, ids, idx) {
    const base = this.nv;
    if (base) for (let i = 0; i < idx.length; i++) idx[i] += base;
    this.pos.push(pos); this.nor.push(nor); this.col.push(col); this.ids.push(ids); this.idx.push(idx);
    this.nv += ids.length; this.ni += idx.length;
  }
  pack() {
    const cat = (parts, T, n) => { const out = new T(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
    return {
      storey: this.storey, type: this.type, alpha: this.alpha,
      pos: cat(this.pos, Float32Array, this.nv * 3), nor: cat(this.nor, Float32Array, this.nv * 3),
      col: cat(this.col, Float32Array, this.nv * 3), ids: cat(this.ids, Uint32Array, this.nv), idx: cat(this.idx, Uint32Array, this.ni),
    };
  }
}

export async function openModel(buffer, onProgress = () => {}) {
  await init();
  if (model >= 0) { api.CloseModel(model); model = -1; }
  const data = new Uint8Array(buffer);
  model = api.OpenModel(data, { COORDINATE_TO_ORIGIN: true, CIRCLE_SEGMENTS: 12 });
  if (model < 0) throw new Error('No s\'ha pogut llegir el fitxer IFC.');
  const schema = api.GetModelSchema(model);

  // Plantes: qualsevol element penjat (directament o via espais) d'una IfcBuildingStorey
  storeyOf = new Map(); storeyNames = new Map();
  const storeys = [];
  try {
    const root = await api.properties.getSpatialStructure(model, false);
    const walk = (node, storey) => {
      let st = storey;
      if (String(node.type).toUpperCase() === 'IFCBUILDINGSTOREY') {
        st = node.expressID;
        const l = api.GetLine(model, st);
        const name = str(l.Name) || str(l.LongName) || `Planta ${storeys.length + 1}`;
        const elev = Number(str(l.Elevation));
        storeys.push({ id: st, name, elev: Number.isFinite(elev) ? elev : null });
        storeyNames.set(st, name);
      }
      if (st) storeyOf.set(node.expressID, st);
      for (const c of node.children || []) walk(c, st);
    };
    walk(root, 0);
  } catch (e) { /* model sense estructura espacial */ }
  storeys.sort((a, b) => (a.elev ?? 0) - (b.elev ?? 0));

  const groups = new Map();
  const typeName = new Map();
  const typeCount = new Map();
  const elements = new Set();
  const m = new Float64Array(16);
  let lastProgress = 0;
  api.StreamAllMeshes(model, (mesh, index, total) => {
    const eid = mesh.expressID;
    let tname = 'IFCELEMENT';
    try { const code = api.GetLineType(model, eid); tname = typeName.get(code) || String(api.GetNameFromTypeCode(code) || tname).toUpperCase(); typeName.set(code, tname); } catch { /* */ }
    if (tname === 'IFCOPENINGELEMENT' || tname === 'IFCSPACE') return; // forats i espais: no es dibuixen
    const st = storeyOf.get(eid) || 0;
    const geoms = mesh.geometries;
    let drew = false;
    for (let g = 0; g < geoms.size(); g++) {
      const pg = geoms.get(g);
      if (pg.geomType) continue; // només triangles
      const geom = api.GetGeometry(model, pg.geometryExpressID);
      const v = api.GetVertexArray(geom.GetVertexData(), geom.GetVertexDataSize());
      const ix = api.GetIndexArray(geom.GetIndexData(), geom.GetIndexDataSize());
      const n = v.length / 6;
      if (n && ix.length) {
        m.set(pg.flatTransformation);
        const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3), ids = new Uint32Array(n);
        const c = pg.color;
        for (let i = 0; i < n; i++) {
          const x = v[i * 6], y = v[i * 6 + 1], z = v[i * 6 + 2], nx = v[i * 6 + 3], ny = v[i * 6 + 4], nz = v[i * 6 + 5];
          pos[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
          pos[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
          pos[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
          let ax = m[0] * nx + m[4] * ny + m[8] * nz, ay = m[1] * nx + m[5] * ny + m[9] * nz, az = m[2] * nx + m[6] * ny + m[10] * nz;
          const l = Math.hypot(ax, ay, az) || 1; ax /= l; ay /= l; az /= l;
          nor[i * 3] = ax; nor[i * 3 + 1] = ay; nor[i * 3 + 2] = az;
          col[i * 3] = c.x; col[i * 3 + 1] = c.y; col[i * 3 + 2] = c.z;
          ids[i] = eid;
        }
        const alpha = Math.round(Math.max(0.1, Math.min(1, c.w)) * 10) / 10;
        const key = `${st}|${tname}|${alpha}`;
        let gr = groups.get(key);
        if (!gr) { gr = new Group(key, st, tname, alpha); groups.set(key, gr); }
        gr.add(pos, nor, col, ids, Uint32Array.from(ix));
        drew = true;
      }
      geom.delete();
    }
    if (drew && !elements.has(eid)) { elements.add(eid); typeCount.set(tname, (typeCount.get(tname) || 0) + 1); }
    const now = Date.now();
    if (total && now - lastProgress > 150) { lastProgress = now; onProgress(index / total); }
  });

  const out = [], transfer = [];
  for (const g of groups.values()) {
    const p = g.pack(); out.push(p);
    transfer.push(p.pos.buffer, p.nor.buffer, p.col.buffer, p.ids.buffer, p.idx.buffer);
  }
  const usedStoreys = new Set(out.map((g) => g.storey));
  return {
    res: {
      schema, groups: out, elements: elements.size,
      storeys: storeys.filter((s) => usedStoreys.has(s.id)).concat(usedStoreys.has(0) ? [{ id: 0, name: 'Sense planta', elev: null }] : []),
      types: [...typeCount.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    },
    transfer,
  };
}

const fmt = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object' && 'value' in v) v = v.value;
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
  if (v === 'T' || v === true) return 'Sí';
  if (v === 'F' || v === false) return 'No';
  return decodeIfc(String(v));
};

export async function getProps(id) {
  const l = api.GetLine(model, id, false);
  let type = '';
  try { type = String(api.GetNameFromTypeCode(api.GetLineType(model, id)) || ''); } catch { /* */ }
  const basic = [
    ['Nom', str(l.Name)], ['Tipus IFC', type], ['Tipus', str(l.ObjectType)], ['Descripció', str(l.Description)],
    ['Etiqueta', str(l.Tag)], ['Tipus predefinit', str(l.PredefinedType)], ['Planta', storeyNames.get(storeyOf.get(id)) || ''],
    ['GlobalId', str(l.GlobalId)], ['ExpressID', String(id)],
  ].filter(([, v]) => v !== undefined && v !== null && v !== '');
  const sets = [];
  try {
    const psets = await api.properties.getPropertySets(model, id, true, true);
    for (const ps of psets || []) {
      const rows = [];
      for (const p of ps.HasProperties || []) {
        if (!p) continue;
        const val = p.NominalValue ?? p.EnumerationValues?.[0] ?? p.ListValues?.map(fmt).join(', ');
        rows.push([str(p.Name), fmt(val)]);
      }
      for (const q of ps.Quantities || []) {
        if (!q) continue;
        const val = q.LengthValue ?? q.AreaValue ?? q.VolumeValue ?? q.CountValue ?? q.WeightValue ?? q.TimeValue;
        rows.push([str(q.Name), fmt(val)]);
      }
      if (rows.length) sets.push({ name: str(ps.Name) || 'Propietats', rows });
    }
  } catch { /* sense psets */ }
  try {
    const mats = await api.properties.getMaterialsProperties(model, id, true, true);
    const names = [];
    const seen = new Set();
    const collect = (o, depth = 0) => {
      if (!o || depth > 6 || typeof o !== 'object' || seen.has(o)) return;
      seen.add(o);
      if (Array.isArray(o)) { o.forEach((x) => collect(x, depth + 1)); return; }
      let t = '';
      try { if (typeof o.type === 'number' && o.type > 10) t = String(api.GetNameFromTypeCode(o.type) || '').toUpperCase(); } catch { /* */ }
      if (t === 'IFCMATERIAL' && o.Name) names.push(str(o.Name));
      for (const v of Object.values(o)) if (v && typeof v === 'object') collect(v, depth + 1);
    };
    collect(mats);
    const uniq = [...new Set(names.filter(Boolean))];
    if (uniq.length) sets.unshift({ name: 'Materials', rows: uniq.map((n) => ['Material', n]) });
  } catch { /* */ }
  return { basic, sets };
}

export function closeModel() { if (api && model >= 0) api.CloseModel(model); model = -1; }
