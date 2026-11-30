// Visita de l'historial: només consulta. Les dades venen de OneDrive i l'app no hi escriu mai.
// Sense connexió es pot obrir l'acta (PDF, guardada a la tauleta), que ja inclou les fotos en petit.
import { h, icon, clear, modal, toast, busy, fmtDate, fmtDur } from './ui.js';
import { getBlob } from './db.js';
import * as store from './store.js';
import * as G from './graph.js';
import { cfg, AuthError } from './auth.js';
import { openAnnotator } from './annotator.js';
import { openPdf } from './pdfsrc.js';
import { topbar } from './app.js';
import { getHistory } from './history.js';

const IMG_RE = /\.(jpe?g|png|heic|webp)$/i;
const offlineMsg = 'Cal connexió per veure-ho. Sense connexió pots obrir l\'acta, que inclou les fotos en petit.';
const errMsg = (e) => (e instanceof AuthError && e.kind === 'offline' ? offlineMsg : e.message);

export async function renderHistoric(view, obraId, folder) {
  const obra = await store.getObra(obraId);
  if (!obra) throw new Error('Aquesta obra no és en aquesta tauleta.');
  const hist = await getHistory(obraId);
  const r = hist.visits.find((x) => x.folder === folder);
  if (!r) throw new Error('Aquesta visita ja no és a l\'historial. Torna a l\'obra i toca «Actualitza».');
  const driveId = hist.driveId || obra.remote?.driveId;
  const j = r.json || {};
  const F = cfg().folders;

  view.appendChild(topbar({
    title: `Visita ${r.num} · ${fmtDate(r.date)}`,
    sub: (obra.titol === obra.ref ? obra.ref : `${obra.ref} · ${obra.titol}`) + ' · només consulta',
    back: '#/obra/' + encodeURIComponent(obra.id),
  }));
  const page = h('div.page');
  view.appendChild(page);

  const fetchFile = async (parentId, rel) => {
    const it = await G.getItem(driveId, parentId, rel);
    if (!it) throw new Error(`No es troba «${rel}» a OneDrive.`);
    return G.download({ driveId, id: it.id, downloadUrl: it['@microsoft.graph.downloadUrl'] });
  };
  const viewPdf = async (blob, title) => {
    const pdf = await openPdf(blob);
    await openAnnotator({ kind: 'pdf', pdf, editable: false, title });
    pdf.destroy();
  };
  const withBusy = async (msg, fn) => {
    const b = busy(msg);
    try { await fn(b); } catch (e) { b.close(); toast(errMsg(e), 'error'); return; }
    b.close();
  };

  // ---- acta
  const openActa = () => withBusy('Obrint l\'acta…', async (b) => {
    let blob = r.acta ? await getBlob(r.acta) : null;
    if (!blob && j.full?.pdf && r.docsId) blob = await fetchFile(r.docsId, j.full.pdf);
    if (!blob) throw new Error('Aquesta visita no té acta en PDF a OneDrive.');
    b.close();
    await viewPdf(blob, `Acta · Visita ${r.num}`);
  });

  // ---- fotos
  const secPhotos = h('div.photos');
  const loadPhotos = async () => {
    clear(secPhotos).appendChild(h('div.empty', {}, 'Carregant les fotos…'));
    if (!r.fotosId) { clear(secPhotos).appendChild(h('div.empty', {}, 'Aquesta visita no té fotos.')); return; }
    let kids;
    try { kids = await G.listChildren(driveId, r.fotosId, '', '&$expand=thumbnails'); }
    catch (e) { clear(secPhotos).appendChild(h('div.empty', {}, errMsg(e))); return; }
    const byName = new Map(kids.filter((k) => k.file).map((k) => [k.name, k]));
    const list = j.fotos?.length ? j.fotos
      : kids.filter((k) => k.file && IMG_RE.test(k.name) && !/_anotada\.jpg$/i.test(k.name)).map((k) => ({ fitxer: k.name, anotada: byName.has(k.name.replace(/\.[^.]+$/, '') + '_anotada.jpg') ? k.name.replace(/\.[^.]+$/, '') + '_anotada.jpg' : null, descripcio: '' }));
    clear(secPhotos);
    for (const p of list) {
      const show = byName.get(p.anotada) || byName.get(p.fitxer);
      const thumb = show?.thumbnails?.[0]?.medium?.url || show?.thumbnails?.[0]?.small?.url;
      secPhotos.appendChild(h('button.photo', { onclick: () => photoModal(p, byName) },
        thumb ? h('img', { src: thumb, alt: p.fitxer, loading: 'lazy', referrerpolicy: 'no-referrer' }) : h('div.noimg', {}, icon('image')),
        p.anotada ? h('span.badge', { title: 'Amb anotacions' }, icon('pen')) : null,
        h('div.cap', {}, h('b', {}, p.fitxer.replace(/\.[^.]+$/, '')), h('span', {}, p.descripcio || 'Sense descripció'))));
    }
    if (!list.length) secPhotos.appendChild(h('div.empty', {}, 'Aquesta visita no té fotos.'));
  };
  const openImage = (item, title) => withBusy('Obrint la foto…', async (b) => {
    if (!item) throw new Error('La foto no es troba a OneDrive.');
    const blob = await G.download({ driveId, id: item.id, downloadUrl: item['@microsoft.graph.downloadUrl'] });
    const bitmap = await createImageBitmap(blob);
    b.close();
    await openAnnotator({ kind: 'image', bitmap, editable: false, title });
    bitmap.close?.();
  });
  const photoModal = (p, byName) => {
    const name = p.fitxer.replace(/\.[^.]+$/, '');
    if (!p.anotada && !p.descripcio) return openImage(byName.get(p.fitxer), name);
    const m = modal({
      title: name,
      body: h('div.form', {},
        h('p', {}, p.descripcio || h('span.muted', {}, 'Sense descripció')),
        p.anotada ? h('button.btn.primary', { onclick: () => { m.close(); openImage(byName.get(p.anotada), name + ' (anotada)'); } }, icon('pen'), 'Veure la foto anotada') : null,
        h('button.btn', { onclick: () => { m.close(); openImage(byName.get(p.fitxer), name); } }, icon('image'), 'Veure l\'original')),
      actions: [{ label: 'Tanca' }],
    });
  };

  // ---- plànols anotats
  const secPlans = h('div.list');
  for (const pl of j.plansAnotats || []) {
    secPlans.appendChild(h('button.list-item', {
      onclick: () => withBusy('Obrint el plànol anotat…', async (b) => {
        const blob = await fetchFile(r.docsId, pl.fitxer); b.close();
        await viewPdf(blob, pl.fitxer.split('/').pop());
      }),
    }, icon('pdf'), h('div.li-main', {}, h('div.li-title', {}, pl.fitxer.split('/').pop()), h('div.li-sub', {}, (pl.descripcio ? pl.descripcio + ' · ' : '') + 'original: ' + (pl.original?.path || '—'))), icon('eye')));
  }
  if (!(j.plansAnotats || []).length) secPlans.appendChild(h('div.empty', {}, 'Cap plànol anotat.'));

  // ---- àudios
  const secAudios = h('div.list');
  let playing = null;
  for (const a of j.audios || []) {
    const btn = h('button.icon-btn.play', { 'aria-label': 'Reprodueix' }, icon('play'));
    let audio = null;
    btn.onclick = async () => {
      if (audio && !audio.paused) { audio.pause(); return; }
      if (!audio) {
        try { audio = new Audio(URL.createObjectURL(await fetchFile(r.docsId, a.fitxer))); }
        catch (e) { toast(errMsg(e), 'error'); return; }
        audio.onplay = () => { if (playing && playing !== audio) playing.pause(); playing = audio; clear(btn).append(icon('pause')); };
        audio.onpause = audio.onended = () => { clear(btn).append(icon('play')); };
      }
      audio.play().catch((e) => toast('No es pot reproduir: ' + e.message, 'error'));
    };
    secAudios.appendChild(h('div.list-item.static', {}, btn,
      h('div.li-main', {}, h('div.li-title', {}, a.fitxer.split('/').pop()), h('div.li-sub', {}, `${fmtDur(a.durada || 0)}${a.descripcio ? ' · ' + a.descripcio : ''}`))));
  }
  if (!(j.audios || []).length) secAudios.appendChild(h('div.empty', {}, 'Cap enregistrament.'));

  page.append(...[
    h('div.banner.ro', {}, icon('eye'), h('div', {},
      h('b', {}, 'Visita de només consulta. '),
      `Es va fer${j.autor ? ' per ' + j.autor : ''} amb una altra tauleta (o s'ha esborrat d'aquesta) i no es pot modificar des de l'app.`,
      h('div.muted.small', {}, `OneDrive › ${obra.remote?.name || obra.ref} › ${F.documents} › ${r.folder}`))),
    r.json ? null : h('div.banner.demo', {}, icon('info'), h('div', {}, 'Aquesta carpeta no té les dades de l\'app (visita.json). Només es mostren les fotos; la resta, consulta-la directament a OneDrive.')),
    h('div.row.acta-row', {}, h('button.btn.primary', { onclick: openActa, disabled: !(r.acta || j.full?.pdf) }, icon('pdf'), 'Obre l\'acta (PDF)'),
      r.acta ? h('span.muted.small', {}, 'Disponible sense connexió') : null),
    h('section.card-sec', {}, h('h3', {}, icon('users'), 'Assistents'), h('div.assist', {},
      ...((j.assistents || []).length ? j.assistents.map((a) => h('span.pill', {}, a.nom, a.empresa ? h('small', {}, ' · ' + a.empresa) : null)) : [h('span.muted', {}, 'Cap assistent indicat')]))),
    h('section.card-sec', {}, h('h3', {}, icon('doc'), 'Observacions'),
      h('div.ro-text', {}, j.observacions || h('span.muted', {}, 'Sense observacions escrites. Les notes a mà són a l\'acta.'))),
    h('section.card-sec', {}, h('h3', {}, icon('camera'), 'Fotografies'), secPhotos),
    h('section.card-sec', {}, h('h3', {}, icon('plan'), 'Plànols anotats'), secPlans),
    h('section.card-sec', {}, h('h3', {}, icon('mic'), 'Enregistraments d\'àudio'), secAudios),
  ].filter(Boolean));
  loadPhotos();
}
