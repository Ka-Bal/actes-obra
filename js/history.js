// Historial de visites (només consulta)
//
// Les visites fetes amb una altra tauleta (o esborrades d'aquesta) es llegeixen de OneDrive:
//   003_Documents_obra / AAAA_MM_DD_Visita N / _dades_app / visita.json   → dades de la visita
//   003_Documents_obra / AAAA_MM_DD_Visita N / <full de visita>.pdf       → acta (es guarda a la tauleta)
//   002_Fotos          / AAAA_MM_DD_Visita N / …                          → fotos (es consulten amb connexió)
// Aquestes visites no es poden modificar: no es copien com a visites de la tauleta i l'app no hi escriu mai.
import { db, kv, putBlob, delBlob } from './db.js';
import { emit } from './ui.js';
import * as G from './graph.js';
import { cfg, AuthError } from './auth.js';
import * as store from './store.js';

export const VISIT_DIR_RE = /^(\d{4}_\d{2}_\d{2})_Visita (\d+)$/;
export const histKey = (obraId) => 'hist:' + obraId;
const actaKey = (obraId, folder) => `hist|${obraId}|${folder}|acta`;

export async function getHistory(obraId) {
  return (await kv.get(histKey(obraId), null)) || { at: 0, visits: [], maxNum: 0, driveId: null };
}

/** Llegeix de OneDrive totes les carpetes de visita de l'obra i actualitza l'historial local. */
export async function refreshHistory(od, obra) {
  const F = cfg().folders;
  const old = await getHistory(obra.id);
  const oldBy = new Map(old.visits.map((v) => [v.folder, v]));
  const dirsOf = async (name) => {
    const it = await G.getItem(od.driveId, od.id, name);
    if (!it || !it.folder) return new Map();
    const kids = await G.listChildren(od.driveId, it.id);
    return new Map(kids.filter((i) => i.folder && VISIT_DIR_RE.test(i.name)).map((i) => [i.name, i.id]));
  };
  const docsBy = await dirsOf(F.documents);
  const fotosBy = await dirsOf(F.fotos);
  const local = await store.listVisits(obra.id);
  const localFolders = new Set(local.map((v) => v.odFolder).filter(Boolean));
  const localIds = new Set(local.map((v) => v.id));

  let maxNum = 0;
  const visits = [];
  for (const name of new Set([...docsBy.keys(), ...fotosBy.keys()])) {
    const [, date, n] = VISIT_DIR_RE.exec(name);
    const num = Number(n);
    maxNum = Math.max(maxNum, num);
    if (localFolders.has(name)) continue; // és una visita d'aquesta tauleta
    const prev = oldBy.get(name) || {};
    const rec = {
      folder: name, date, num, docsId: docsBy.get(name) || null, fotosId: fotosBy.get(name) || null,
      json: prev.json || null, jsonTag: prev.jsonTag || '', acta: prev.acta || null, actaTag: prev.actaTag || '',
    };
    if (rec.docsId) {
      try {
        const it = (await G.getItem(od.driveId, rec.docsId, '_dades_app/visita.json')) || (await G.getItem(od.driveId, rec.docsId, 'visita.json'));
        if (it && it.eTag !== rec.jsonTag) {
          const blob = await G.download({ driveId: od.driveId, id: it.id, downloadUrl: it['@microsoft.graph.downloadUrl'] });
          rec.json = JSON.parse(await blob.text());
          rec.jsonTag = it.eTag;
        }
        if (rec.json && localIds.has(rec.json.id)) continue; // pujada per aquesta tauleta
        const pdfName = rec.json?.full?.pdf;
        if (pdfName) {
          const a = await G.getItem(od.driveId, rec.docsId, pdfName);
          if (a && (a.eTag !== rec.actaTag || !rec.acta)) {
            const blob = await G.download({ driveId: od.driveId, id: a.id, downloadUrl: a['@microsoft.graph.downloadUrl'] });
            rec.acta = await putBlob(new Blob([blob], { type: 'application/pdf' }), actaKey(obra.id, name));
            rec.actaTag = a.eTag;
          }
        }
      } catch (e) {
        if (e instanceof AuthError) throw e;
        console.warn('Historial', name, e);
      }
    }
    visits.push(rec);
  }
  for (const p of old.visits) if (p.acta && !visits.some((v) => v.folder === p.folder)) await delBlob(p.acta);
  visits.sort((a, b) => (b.num - a.num) || b.date.localeCompare(a.date));
  await kv.set(histKey(obra.id), { at: Date.now(), visits, maxNum, driveId: od.driveId });
  emit('hist-changed', obra.id);
}

/** Esborra de la tauleta l'historial d'una obra (no toca OneDrive). */
export async function clearHistory(obraId) {
  const h = await getHistory(obraId);
  for (const v of h.visits) if (v.acta) await delBlob(v.acta);
  await db.del('kv', histKey(obraId));
}
