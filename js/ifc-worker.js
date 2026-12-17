// Worker del visor IFC: executa el lector (ifc-core.js) fora del fil principal perquè l'iPad no es bloquegi.
import { openModel, getProps, closeModel } from './ifc-core.js';

self.onmessage = async (e) => {
  const { id, cmd } = e.data;
  try {
    let res = null, transfer = [];
    if (cmd === 'ping') res = 'pong';
    else if (cmd === 'open') ({ res, transfer } = await openModel(e.data.buffer, (f) => self.postMessage({ progress: f })));
    else if (cmd === 'props') res = await getProps(e.data.expressID);
    else if (cmd === 'close') { closeModel(); res = true; }
    self.postMessage({ id, ok: true, res }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
