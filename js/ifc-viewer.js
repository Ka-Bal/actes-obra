// Visor de models IFC (3D) per a l'iPad: només consulta, funciona sense connexió.
// - Un dit gira, dos dits amplien i desplacen; un toc selecciona un element i en mostra les propietats.
// - Plantes i categories es poden amagar; tall horitzontal per veure l'interior; vista en planta d'una planta.
// El fitxer es llegeix en un worker (web-ifc, WebAssembly) i es dibuixa amb three.js. No surt de la tauleta.
import * as THREE from 'three';
import { OrbitControls } from '../vendor/three/OrbitControls.js';
import { h, icon, clear, toast, confirmDlg } from './ui.js';
import { resetPageZoom } from './ipad.js';

const TYPE_CA = {
  IFCWALL: 'Murs', IFCWALLSTANDARDCASE: 'Murs', IFCWALLELEMENTEDCASE: 'Murs', IFCCURTAINWALL: 'Murs cortina',
  IFCSLAB: 'Lloses i forjats', IFCSLABSTANDARDCASE: 'Lloses i forjats', IFCROOF: 'Cobertes', IFCBEAM: 'Bigues', IFCBEAMSTANDARDCASE: 'Bigues',
  IFCCOLUMN: 'Pilars', IFCCOLUMNSTANDARDCASE: 'Pilars', IFCMEMBER: 'Barres i perfils', IFCPLATE: 'Plaques', IFCFOOTING: 'Fonaments', IFCPILE: 'Pilots',
  IFCDOOR: 'Portes', IFCWINDOW: 'Finestres', IFCSTAIR: 'Escales', IFCSTAIRFLIGHT: 'Escales', IFCRAMP: 'Rampes', IFCRAMPFLIGHT: 'Rampes',
  IFCRAILING: 'Baranes', IFCCOVERING: 'Revestiments i acabats', IFCFURNISHINGELEMENT: 'Mobiliari', IFCFURNITURE: 'Mobiliari',
  IFCBUILDINGELEMENTPROXY: 'Altres elements', IFCSITE: 'Terreny', IFCREINFORCINGBAR: 'Armadures', IFCREINFORCINGMESH: 'Malles d\'armat',
  IFCPIPESEGMENT: 'Canonades', IFCPIPEFITTING: 'Accessoris de canonada', IFCDUCTSEGMENT: 'Conductes', IFCDUCTFITTING: 'Accessoris de conducte',
  IFCFLOWSEGMENT: 'Conduccions', IFCFLOWFITTING: 'Accessoris d\'instal·lacions', IFCFLOWTERMINAL: 'Terminals d\'instal·lacions',
  IFCFLOWCONTROLLER: 'Valvuleria i control', IFCFLOWMOVINGDEVICE: 'Bombes i ventiladors', IFCENERGYCONVERSIONDEVICE: 'Equips d\'energia',
  IFCCABLECARRIERSEGMENT: 'Safates de cables', IFCCABLESEGMENT: 'Cables', IFCLIGHTFIXTURE: 'Lluminàries', IFCSANITARYTERMINAL: 'Aparells sanitaris',
  IFCDISTRIBUTIONELEMENT: 'Instal·lacions', IFCGEOGRAPHICELEMENT: 'Elements geogràfics', IFCEARTHWORKSFILL: 'Terraplens', IFCEARTHWORKSCUT: 'Excavacions',
  IFCCOURSE: 'Capes de ferm', IFCPAVEMENT: 'Paviments', IFCKERB: 'Vorades', IFCSIGN: 'Senyals', IFCBEARING: 'Recolzaments',
};
const typeLabel = (t) => TYPE_CA[t] || (t || '').replace(/^IFC/, '').toLowerCase().replace(/^./, (c) => c.toUpperCase());
const LARGE = 150 * 1024 * 1024;

export async function openIfc(blob, title) {
  if (blob.size > LARGE && !(await confirmDlg(`Aquest model fa ${Math.round(blob.size / 1048576)} MB. Els models tan grans poden tardar i esgotar la memòria de l'iPad. Vols obrir-lo igualment?`, { ok: 'Obre' }))) return;
  const v = new IfcViewer(title);
  try { await v.load(blob); }
  catch (e) { v.close(); toast('No s\'ha pogut obrir el model IFC: ' + e.message, 'error'); return; }
  return v.closed;
}

class IfcViewer {
  constructor(title) {
    this.title = title;
    this.closed = new Promise((r) => { this.done = r; });
    this.reqs = new Map(); this.seq = 0;
    this.meshes = []; this.sel = null;
    this.build();
  }

  // ------------------------------------------------------------ interfície
  build() {
    resetPageZoom();
    this.canvas = h('canvas.ifcv-canvas');
    this.status = h('div.ifcv-status', {}, h('div.spinner'), h('div', {}, 'Llegint el model…'), h('div.ifcv-bar', {}, h('i')));
    this.stage = h('div.ifcv-stage', {}, this.canvas, this.status);
    this.panel = h('aside.ifcv-panel', { hidden: true });
    this.secBar = h('div.ifcv-sec', { hidden: true });
    const btn = (ic, label, fn, cls = '') => h('button.btn.small' + cls, { onclick: fn, title: label }, icon(ic), h('span', {}, label));
    this.btnLayers = btn('layers', 'Capes', () => this.showPanel(this.panelMode === 'layers' ? null : 'layers'));
    this.btnCut = btn('cut', 'Tall', () => this.toggleSection());
    this.root = h('div.ifcv', { role: 'dialog', 'aria-label': this.title },
      h('div.ifcv-top', {},
        h('button.btn.primary', { onclick: () => this.close() }, icon('x'), 'Tanca'),
        h('div.ifcv-title', {}, icon('cube'), h('span', {}, this.title)),
        h('div.ifcv-tools', {},
          this.btnLayers, this.btnCut,
          btn('top', 'Planta', () => this.view('top')),
          btn('cube', '3D', () => this.view('iso')),
          btn('fit', 'Ajusta', () => this.view('fit')))),
      h('div.ifcv-body', {}, this.stage, this.panel),
      this.secBar,
      h('div.ifcv-hint', {}, 'Un dit gira · dos dits amplien i desplacen · toca un element per veure\'n les propietats'));
    document.body.appendChild(this.root);
    document.body.classList.add('noscroll');
    this.onKey = (e) => { if (e.key === 'Escape') this.close(); };
    document.addEventListener('keydown', this.onKey);
  }

  setProgress(f) { const b = this.status.querySelector('.ifcv-bar i'); if (b) b.style.width = Math.round(f * 100) + '%'; }

  // ------------------------------------------------------------ worker
  call(cmd, data = {}, transfer = []) {
    if (this.local) {
      const L = this.local;
      if (cmd === 'open') return L.openModel(data.buffer, (f) => this.setProgress(f)).then((r) => r.res);
      if (cmd === 'props') return L.getProps(data.expressID);
      if (cmd === 'close') return Promise.resolve(L.closeModel());
      return Promise.resolve('pong');
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.reqs.set(id, { resolve, reject }); this.worker.postMessage({ id, cmd, ...data }, transfer); });
  }

  /** Arrenca el worker; si no es pot (cap resposta o error en carregar-lo), el lector s'executa a la pàgina. */
  async startReader() {
    try {
      this.worker = new Worker(new URL('./ifc-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e) => {
        const m = e.data;
        if (m.progress !== undefined) { this.setProgress(m.progress); return; }
        const r = this.reqs.get(m.id); if (!r) return;
        this.reqs.delete(m.id);
        m.ok ? r.resolve(m.res) : r.reject(new Error(m.error));
      };
      this.worker.onerror = (e) => { e.preventDefault?.(); for (const r of this.reqs.values()) r.reject(new Error(e.message || 'Error del lector IFC')); this.reqs.clear(); };
      await Promise.race([this.call('ping'), new Promise((_, rej) => setTimeout(() => rej(new Error('temps esgotat')), 10000))]);
    } catch (e) {
      console.warn('Worker IFC no disponible, lector a la pàgina:', e.message);
      try { this.worker?.terminate(); } catch { /* */ }
      this.worker = null; this.reqs.clear();
      this.local = await import('./ifc-core.js');
    }
  }

  async load(blob) {
    await this.startReader();
    const buffer = await blob.arrayBuffer();
    const t0 = performance.now();
    const res = await this.call('open', { buffer }, [buffer]);
    if (this.isClosed) return;
    if (!res.groups.length) throw new Error('el model no té geometria visible');
    this.info = res;
    this.initScene();
    this.addGroups(res.groups);
    this.status.remove();
    this.view('iso');
    this.statsText = `${res.elements} elements · ${res.schema} · ${Math.round(performance.now() - t0) / 1000} s`;
  }

  // ------------------------------------------------------------ escena
  initScene() {
    let renderer;
    try { renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, powerPreference: 'high-performance' }); }
    catch { throw new Error('aquest dispositiu no permet gràfics 3D (WebGL)'); }
    this.renderer = renderer;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.localClippingEnabled = true;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xe9edf3);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(0.6, 1, 0.4); this.scene.add(sun);
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.05, 10000);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = false;
    this.controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('change', () => this.render());
    this.clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
    this.clipOn = false;
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(this.stage);
    this.resize();
    // Toc curt = selecció
    let down = null;
    this.canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now(), n: (down?.n || 0) + 1 }; if (down.n > 1) down.multi = true; });
    this.canvas.addEventListener('pointerup', (e) => {
      const d = down; down = null;
      if (!d || d.multi || performance.now() - d.t > 400 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 8) return;
      this.pick(e.clientX, e.clientY);
    });
    this.canvas.addEventListener('pointercancel', () => { down = null; });
  }

  addGroups(groups) {
    const box = new THREE.Box3();
    for (const g of groups) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(g.pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(g.nor, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(g.col, 3));
      geo.setIndex(new THREE.BufferAttribute(g.idx, 1));
      geo.computeBoundingBox(); geo.computeBoundingSphere();
      const transparent = g.alpha < 1;
      const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent, opacity: g.alpha, depthWrite: !transparent, clippingPlanes: [] });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = { storey: g.storey, type: g.type, ids: g.ids };
      if (transparent) mesh.renderOrder = 1;
      this.scene.add(mesh); this.meshes.push(mesh);
      box.union(geo.boundingBox);
    }
    this.box = box;
    this.hiddenStoreys = new Set(); this.hiddenTypes = new Set();
  }

  resize() {
    if (!this.renderer) return;
    const r = this.stage.getBoundingClientRect();
    if (!r.width || !r.height) return;
    this.renderer.setSize(r.width, r.height, false);
    this.camera.aspect = r.width / r.height; this.camera.updateProjectionMatrix();
    this.render();
  }

  render() {
    if (this.raf || !this.renderer) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.renderer.render(this.scene, this.camera); });
  }

  visibleBox() {
    const b = new THREE.Box3();
    for (const m of this.meshes) if (m.visible) b.union(m.geometry.boundingBox);
    return b.isEmpty() ? this.box.clone() : b;
  }

  view(kind) {
    const b = this.visibleBox();
    const c = b.getCenter(new THREE.Vector3()), s = b.getSize(new THREE.Vector3());
    const radius = Math.max(s.length() / 2, 0.5);
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.05;
    const cam = this.camera;
    let dir;
    if (kind === 'top') dir = new THREE.Vector3(0, 1, 0.0001);
    else if (kind === 'iso') dir = new THREE.Vector3(1, 0.8, 1.2);
    else dir = cam.position.clone().sub(this.controls.target).normalize();
    if (!dir.lengthSq()) dir.set(1, 0.8, 1.2);
    dir.normalize();
    cam.position.copy(c).addScaledVector(dir, dist);
    cam.near = Math.max(dist / 1000, 0.01); cam.far = dist * 20; cam.updateProjectionMatrix();
    this.controls.target.copy(c);
    this.controls.update();
    this.render();
  }

  // ------------------------------------------------------------ selecció i propietats
  async pick(x, y) {
    const r = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster(); ray.setFromCamera(ndc, this.camera);
    const hits = ray.intersectObjects(this.meshes.filter((m) => m.visible), false)
      .filter((hh) => !this.clipOn || this.clip.distanceToPoint(hh.point) >= 0);
    if (!hits.length) { this.select(null); return; }
    const hit = hits[0];
    this.select(hit.object.userData.ids[hit.face.a]);
  }

  select(eid) {
    if (this.selMesh) { this.scene.remove(this.selMesh); this.selMesh.geometry.dispose(); this.selMesh.material.dispose(); this.selMesh = null; }
    this.sel = eid;
    if (!eid) { if (this.panelMode === 'props') this.showPanel(null); this.render(); return; }
    // Ressalta l'element: triangles amb aquest identificador
    const pos = [], idx = [];
    for (const m of this.meshes) {
      const ids = m.userData.ids, ix = m.geometry.index.array, P = m.geometry.attributes.position.array;
      const map = new Map();
      for (let t = 0; t < ix.length; t += 3) {
        if (ids[ix[t]] !== eid) continue;
        for (let k = 0; k < 3; k++) {
          const vi = ix[t + k];
          let n = map.get(vi);
          if (n === undefined) { n = pos.length / 3; map.set(vi, n); pos.push(P[vi * 3], P[vi * 3 + 1], P[vi * 3 + 2]); }
          idx.push(n);
        }
      }
    }
    if (idx.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setIndex(idx);
      const mat = new THREE.MeshBasicMaterial({ color: 0xff8a00, transparent: true, opacity: 0.75, side: THREE.DoubleSide, depthTest: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, clippingPlanes: this.clipOn ? [this.clip] : [] });
      this.selMesh = new THREE.Mesh(geo, mat); this.selMesh.renderOrder = 2; this.scene.add(this.selMesh);
    }
    this.render();
    this.showPanel('props');
    this.call('props', { expressID: eid }).then((p) => { if (this.sel === eid) this.renderProps(p); })
      .catch((e) => { if (this.sel === eid) clear(this.panelBody).append(h('div.muted', {}, 'No s\'han pogut llegir les propietats: ' + e.message)); });
  }

  renderProps(p) {
    const body = clear(this.panelBody);
    const table = (rows) => h('table.ifcv-props', {}, h('tbody', {}, rows.map(([k, v]) => h('tr', {}, h('th', {}, k), h('td', {}, v)))));
    body.append(h('div.ifcv-sec-h', {}, 'Element'), table(p.basic));
    for (const s of p.sets) {
      const d = h('details.ifcv-pset', {}, h('summary', {}, s.name, h('span.muted.small', {}, ` · ${s.rows.length}`)), table(s.rows));
      if (p.sets.length <= 3) d.open = true;
      body.append(d);
    }
    if (!p.sets.length) body.append(h('p.muted.small', {}, 'Aquest element no té conjunts de propietats.'));
  }

  // ------------------------------------------------------------ panell lateral
  showPanel(mode) {
    this.panelMode = mode;
    this.btnLayers.classList.toggle('on', mode === 'layers');
    if (!mode) { this.panel.hidden = true; this.resize(); return; }
    this.panelBody = h('div.ifcv-panel-body');
    clear(this.panel).append(
      h('div.ifcv-panel-head', {}, h('b', {}, mode === 'layers' ? 'Plantes i categories' : 'Propietats'),
        h('button.icon-btn', { 'aria-label': 'Tanca', onclick: () => { if (mode === 'props') this.select(null); else this.showPanel(null); } }, icon('x'))),
      this.panelBody);
    this.panel.hidden = false;
    if (mode === 'layers') this.renderLayers();
    else this.panelBody.append(h('div.muted', {}, 'Llegint les propietats…'));
    this.resize();
  }

  applyVisibility() {
    for (const m of this.meshes) m.visible = !this.hiddenStoreys.has(m.userData.storey) && !this.hiddenTypes.has(m.userData.type);
    this.render();
  }

  renderLayers() {
    const body = this.panelBody;
    const { storeys, types } = this.info;
    const chk = (label, sub, checked, onchange) => {
      const input = h('input', { type: 'checkbox', checked });
      input.addEventListener('change', () => onchange(input.checked));
      return h('label.ifcv-chk', {}, input, h('span', {}, label), sub ? h('span.muted.small', {}, sub) : null);
    };
    // Categories: diverses classes IFC poden compartir nom (p. ex. murs)
    const cats = new Map();
    for (const t of types) { const l = typeLabel(t.type); const c = cats.get(l) || { types: [], count: 0 }; c.types.push(t.type); c.count += t.count; cats.set(l, c); }
    body.append(
      h('div.ifcv-sec-h', {}, 'Plantes'),
      ...storeys.map((s) => h('div.ifcv-row', {},
        chk(s.name, '', !this.hiddenStoreys.has(s.id), (on) => { on ? this.hiddenStoreys.delete(s.id) : this.hiddenStoreys.add(s.id); this.applyVisibility(); }),
        h('button.btn.small', { onclick: () => this.isolateStorey(s.id), title: 'Mostra només aquesta planta, tallada i vista des de dalt' }, icon('top'), 'Veure planta'))),
      h('div.ifcv-sec-h', {}, 'Categories'),
      ...[...cats.entries()].sort((a, b) => b[1].count - a[1].count).map(([label, c]) =>
        chk(label, String(c.count), !c.types.some((t) => this.hiddenTypes.has(t)), (on) => { for (const t of c.types) on ? this.hiddenTypes.delete(t) : this.hiddenTypes.add(t); this.applyVisibility(); })),
      h('div.row', {}, h('button.btn', { onclick: () => { this.hiddenStoreys.clear(); this.hiddenTypes.clear(); this.setSection(false); this.applyVisibility(); this.renderLayersAgain(); this.view('iso'); } }, icon('eye'), 'Mostra-ho tot')),
      h('p.muted.small', {}, this.statsText || ''));
  }

  renderLayersAgain() { if (this.panelMode === 'layers') { clear(this.panelBody); this.renderLayers(); } }

  isolateStorey(id) {
    this.hiddenStoreys = new Set(this.info.storeys.map((s) => s.id).filter((x) => x !== id));
    this.applyVisibility();
    const b = this.visibleBox();
    // Tall a 1,5 m per sobre del punt més baix de la planta (com un plànol de planta)
    this.setSection(true, Math.min(b.min.y + 1.5, b.max.y));
    this.renderLayersAgain();
    this.view('top');
  }

  // ------------------------------------------------------------ tall horitzontal
  toggleSection() { this.setSection(!this.clipOn); }

  setSection(on, height) {
    this.clipOn = on;
    this.btnCut.classList.toggle('on', on);
    const b = this.box;
    if (on) {
      const hgt = height ?? (b.min.y + b.max.y) / 2;
      this.clip.constant = hgt;
      const range = h('input.ifcv-range', { type: 'range', min: b.min.y, max: b.max.y, step: Math.max((b.max.y - b.min.y) / 400, 0.005), value: hgt });
      const out = h('span.ifcv-range-v');
      const upd = () => { this.clip.constant = Number(range.value); out.textContent = `${(Number(range.value) - b.min.y).toFixed(2)} m des de la base`; this.render(); };
      range.addEventListener('input', upd);
      clear(this.secBar).append(h('span', {}, icon('cut'), ' Alçada del tall'), range, out,
        h('button.btn.small', { onclick: () => this.setSection(false) }, icon('x'), 'Treu el tall'));
      upd();
    }
    this.secBar.hidden = !on;
    for (const m of this.meshes) { m.material.clippingPlanes = on ? [this.clip] : []; m.material.needsUpdate = true; }
    if (this.selMesh) { this.selMesh.material.clippingPlanes = on ? [this.clip] : []; this.selMesh.material.needsUpdate = true; }
    this.resize();
  }

  // ------------------------------------------------------------ tancar
  close() {
    if (this.isClosed) return; this.isClosed = true;
    try { this.worker?.terminate(); } catch { /* */ }
    for (const r of this.reqs.values()) r.reject(new Error('tancat'));
    this.reqs.clear();
    this.ro?.disconnect();
    this.controls?.dispose();
    for (const m of this.meshes) { m.geometry.dispose(); m.material.dispose(); }
    if (this.selMesh) { this.selMesh.geometry.dispose(); this.selMesh.material.dispose(); }
    this.meshes = [];
    if (this.renderer) { this.renderer.dispose(); try { this.renderer.forceContextLoss(); } catch { /* */ } }
    document.removeEventListener('keydown', this.onKey);
    document.body.classList.remove('noscroll');
    this.root.remove();
    this.done();
  }
}
