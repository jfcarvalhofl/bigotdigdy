import { db, uid } from './db.js';
import { pdfjsLib } from './pdf.js';
import { R, sessionStart, sessionEnd, setTool, addPageEndMarker, drawMarkers, updatePanel, persistDoc, annotBBox, groupInk } from './reader.js';
import { APP_VERSION, HL, PENS, hlById, penById, hexToRgb01, $, h, toast, busy, fmtDate, fmtSize, slug, pad, shareFiles, posKey } from './common.js';
import { highlightAnnot, inkAnnot } from './pdfexport.js';
import { PDFDocument, StandardFonts, rgb } from '../vendor/pdf-lib.esm.min.js';


/* ===================== diálogo ===================== */
export async function openFinish() {
  const dlg = $('#dlg-finish');
  const s = sessionStart(), e = sessionEnd();
  $('#fin-sub').textContent = R.doc.name;
  const noMarker = !e;
  $('#fin-nomarker').hidden = !noMarker;
  $('#fin-content').hidden = noMarker;
  $('#fin-queue').hidden = noMarker;
  $('#fin-export').hidden = noMarker;
  let marks = [];
  if (!noMarker) {
    marks = marksInRange(e);
    $('#fin-start').textContent = 'p. ' + s.page;
    $('#fin-start-sub').textContent = s.fromMarker ? 'marco de ' + fmtDate(s.date) : 'início do documento';
    $('#fin-end').textContent = 'p. ' + e.page;
    $('#fin-end-sub').textContent = 'marco de ' + fmtDate(e.date);
    const c = k => marks.filter(k).length;
    const stats = [
      [e.page - s.page + 1 + ' p.', 'Trecho completo', '#F1F0EC', '#3D4A57'],
      [c(a => a.type !== 'ink' && a.color === 'yellow'), 'Amarelo · marcação', '#FBF6DC', '#4A4020'],
      [c(a => a.type !== 'ink' && a.color === 'orange'), 'Laranja · importante', '#FDEBD6', '#5A3410'],
      [c(a => a.type !== 'ink' && a.color === 'red'), 'Vermelho · atenção', '#FBE1DD', '#6A231B'],
      [c(a => a.type !== 'ink' && (a.color === 'blue' || a.color === 'green')), 'Azul / verde', '#E3F0FB', '#16466F'],
      [c(a => a.doubt), 'Dúvidas', '#E6EAF0', '#13263A'],
      [groupInk(marks.filter(a => a.type === 'ink')).length, 'Anotações à mão', '#E3ECFB', '#143D8F']
    ];
    $('#fin-stats').innerHTML = '';
    for (const [n, l, bg, fg] of stats) $('#fin-stats').append(h('div', { class: 'stat', style: `background:${bg};color:${fg}` }, h('b', {}, String(n)), h('span', {}, l)));
    $('#fin-stats').append(h('div', { class: 'stat', style: 'grid-column:span 1;background:#EEF5F5;color:#0B4E55;justify-content:center' },
      h('span', { style: 'font-size:12.5px;font-weight:700' }, 'Não marcado também vira nota'),
      h('span', {}, 'quando for conceito, regra, número ou definição cobrável')));
    $('#fin-size').textContent = 'Calculando tamanho…';
    estimate(s, e, marks).then(t => { $('#fin-size').innerHTML = ''; $('#fin-size').append(h('strong', {}, t), h('br'), 'Destino: Drive › PSPP2027 › _entrada · sem internet, fica na fila.'); });
  }
  dlg.returnValue = '';
  dlg.showModal();
  const v = await new Promise(res => dlg.addEventListener('close', () => res(dlg.returnValue), { once: true }));
  if (v === 'place') { setTool('end'); toast('Toque com a S Pen onde você parou.', 3000); return; }
  if (v === 'pageend') { await addPageEndMarker(); return openFinish(); }
  if (v === 'queue' || v === 'export') {
    try {
      busy(true, 'Montando o pacote…');
      const pkg = await buildPackage(s, e, marks);
      busy(false);
      if (v === 'export') await offerSend(pkg);
      else toast('Pacote salvo na fila (' + fmtSize(pkg.size) + ').');
    } catch (err) {
      busy(false); console.error(err); toast('Erro ao montar o pacote: ' + err.message, 5000);
    }
  }
}

function marksInRange(e) {
  const endK = posKey(e.page, e.y);
  return R.annots.filter(a => !a.packaged && posKey(a.page, a.top) < endK)
    .sort((a, b) => posKey(a.page, a.top) - posKey(b.page, b.top));
}

async function estimate(s, e, marks) {
  let t = 0, img = 0;
  for (let n = s.page; n <= e.page; n++) {
    const p = R.pages[n - 1];
    if (p.hasText == null) {
      const tc = await p.page.getTextContent();
      p.hasText = tc.items.map(i => i.str || '').join('').replace(/\s+/g, '').length >= 30;
    }
    p.hasText ? t++ : img++;
  }
  const crops = groupInk(marks.filter(a => a.type === 'ink')).length + marks.filter(a => a.type === 'free').length;
  const perPage = R.doc.size && R.doc.pages ? R.doc.size / R.doc.pages : 120000;
  const bytes = (t + img) * perPage + crops * 35000 + 20000;
  return 'PDF único ≈ ' + fmtSize(bytes) + ' · ' + (t + img) + ' páginas do original (' + img + ' escaneadas) + índice com ' + crops + ' recortes';
}

/* ===================== render auxiliar ===================== */
const pageCanvasCache = new Map();
async function pageCanvas(n, scale) {
  const key = n + '@' + scale;
  if (pageCanvasCache.has(key)) return pageCanvasCache.get(key);
  const page = R.pages[n - 1].page;
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  pageCanvasCache.set(key, c);
  return c;
}

function paintAnnots(ctx, list, scale) {
  ctx.save();
  ctx.scale(scale, scale);
  for (const a of list) {
    if (a.type === 'text') {
      ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = hlById(a.color).hex;
      for (const r of a.rects) ctx.fillRect(r[0], r[1], r[2] - r[0], r[3] - r[1]);
    } else {
      ctx.globalCompositeOperation = a.type === 'free' ? 'multiply' : 'source-over';
      ctx.globalAlpha = 1;
      ctx.strokeStyle = a.type === 'free' ? hlById(a.color).hex : penById(a.color).hex;
      ctx.lineWidth = a.width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath();
      a.points.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}

function toJpeg(canvas, q) {
  return new Promise(res => canvas.toBlob(b => b.arrayBuffer().then(ab => res(new Uint8Array(ab))), 'image/jpeg', q));
}

async function cropOf(n, bbox, pageAnnots, pad = 24) {
  const scale = 2;
  const src = await pageCanvas(n, scale);
  const p = R.pages[n - 1];
  const x0 = Math.max(0, bbox[0] - pad), y0 = Math.max(0, bbox[1] - pad);
  const x1 = Math.min(p.w1, bbox[2] + pad), y1 = Math.min(p.h1, bbox[3] + pad);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round((x1 - x0) * scale)); c.height = Math.max(1, Math.round((y1 - y0) * scale));
  const ctx = c.getContext('2d');
  ctx.drawImage(src, x0 * scale, y0 * scale, c.width, c.height, 0, 0, c.width, c.height);
  ctx.translate(-x0 * scale, -y0 * scale);
  paintAnnots(ctx, pageAnnots, scale);
  // limita tamanho
  const maxW = 1100;
  if (c.width > maxW) {
    const d = document.createElement('canvas');
    d.width = maxW; d.height = Math.round(c.height * maxW / c.width);
    d.getContext('2d').drawImage(c, 0, 0, d.width, d.height);
    return toJpeg(d, 0.72);
  }
  return toJpeg(c, 0.72);
}

async function pageImage(n, yMin, yMax) {
  const p = R.pages[n - 1];
  const scale = Math.min(2.2, 1400 / p.w1);
  const src = await pageCanvas(n, scale);
  const c = document.createElement('canvas');
  const y0 = Math.floor(yMin * scale), y1 = Math.ceil(yMax * scale);
  c.width = src.width; c.height = Math.max(1, y1 - y0);
  const ctx = c.getContext('2d');
  ctx.filter = 'grayscale(1) contrast(1.15)';
  ctx.drawImage(src, 0, y0, src.width, c.height, 0, 0, c.width, c.height);
  return toJpeg(c, 0.6);
}

// Itens de texto com posição (unidades da página, origem no topo)
async function textItems(n) {
  const page = R.pages[n - 1].page;
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  return tc.items.filter(i => 'str' in i).map(i => {
    const t = pdfjsLib.Util.transform(vp.transform, i.transform);
    const fh = Math.hypot(t[2], t[3]) || 10;
    return { str: i.str, eol: i.hasEOL, x: t[4], y: t[5], top: t[5] - fh, h: fh, w: Math.abs(i.width) };
  });
}
function joinItems(items) {
  let out = '', lastY = null;
  for (const it of items) {
    if (lastY != null && Math.abs(it.y - lastY) > it.h * 0.6 && !out.endsWith('\n')) out += '\n';
    out += it.str;
    if (it.eol) out += '\n';
    lastY = it.y;
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/* ===================== pacote ===================== */
// v1.6: o pacote é UM PDF legível, sem zip escondido:
//   1. capa (documento, trecho, legenda, contagens)
//   2. índice das marcações (trecho exato / texto sob o marca-texto / recorte)
//   3. as páginas ORIGINAIS do trecho, com texto selecionável e as marcações gravadas
//      como anotações padrão; faixa cinza fora do trecho e linhas de início/fim
//   + sessao.json anexado (dados para o processamento)

// Palavras que ficam sob um traço livre (marca-texto) em página com texto
function wordsUnder(items, b) {
  const lines = [];
  for (const it of items) {
    if (!it.str || !it.w) continue;
    const cy = it.top + it.h / 2;
    if (cy < b[1] - 2 || cy > b[3] + 2) continue;
    const x0 = Math.max(b[0], it.x), x1 = Math.min(b[2], it.x + it.w);
    if (x1 - x0 < 2) continue;
    const L = it.str.length;
    let i0 = Math.floor(((x0 - it.x) / it.w) * L), i1 = Math.ceil(((x1 - it.x) / it.w) * L);
    while (i0 > 0 && /\S/.test(it.str[i0 - 1])) i0--;
    while (i1 < L && /\S/.test(it.str[i1])) i1++;
    const s = it.str.slice(i0, i1).trim();
    if (s) lines.push({ y: it.y, x: it.x, s });
  }
  lines.sort((p, q) => (Math.abs(p.y - q.y) > 3 ? p.y - q.y : p.x - q.x));
  return lines.map(l => l.s).join(' ').replace(/\s+/g, ' ').trim();
}

async function buildPackage(s, e, marks) {
  pageCanvasCache.clear();
  const doc = R.doc;
  const textCache = new Map();
  const getItems = async n => { if (!textCache.has(n)) textCache.set(n, await textItems(n)); return textCache.get(n); };
  const pageAnnots = n => R.annots.filter(a => a.page === n);

  const paginas = [];
  for (let n = s.page; n <= e.page; n++) {
    const items = await getItems(n);
    const hasText = items.map(i => i.str).join('').replace(/\s+/g, '').length >= 30;
    paginas.push({ pagina: n, tipo: hasText ? 'texto' : 'escaneada' });
  }
  const isText = n => paginas.find(p => p.pagina === n)?.tipo === 'texto';

  // marcações (crops em JPEG para o índice)
  const out = [];
  for (const a of marks.filter(m => m.type !== 'ink')) {
    const c = hlById(a.color);
    const b = annotBBox(a);
    const m = { id: a.id, tipo: a.type === 'text' ? 'grifo' : 'marca-texto', cor: c.nome, significado: c.significado, duvida: !!a.doubt, pagina: a.page, y: Math.round(a.top), area: b.map(Math.round), criado_em: new Date(a.createdAt).toISOString() };
    if (a.type === 'text' && a.text) m.texto = a.text;
    else if (isText(a.page)) { const t = wordsUnder(await getItems(a.page), b); if (t) m.texto_sob_marca = t; }
    if (!m.texto) m._img = await cropOf(a.page, b, pageAnnots(a.page), 20);
    out.push(m);
  }
  for (const g of groupInk(marks.filter(a => a.type === 'ink'))) {
    const bs = g.map(annotBBox);
    const bb = [Math.min(...bs.map(b => b[0])), Math.min(...bs.map(b => b[1])), Math.max(...bs.map(b => b[2])), Math.max(...bs.map(b => b[3]))];
    out.push({ id: g[0].id, ids: g.map(a => a.id), tipo: 'caneta', cores: [...new Set(g.map(a => penById(a.color).nome))], pagina: g[0].page, y: Math.round(bb[1]), area: bb.map(Math.round), classificar: 'referência | dúvida | reforço | reflexão', criado_em: new Date(Math.min(...g.map(a => a.createdAt))).toISOString(), _img: await cropOf(g[0].page, bb, pageAnnots(g[0].page), 34) });
  }
  out.sort((a, b) => posKey(a.pagina, a.y) - posKey(b.pagina, b.y));
  out.forEach((m, i) => (m.n = i + 1));

  const d = new Date(e.date);
  const fileName = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}_${slug(doc.name).slice(0, 48)}_p${s.page}-${e.page}.pdf`;
  const manifest = {
    app: 'pspp-leitor', versao_app: APP_VERSION, arquivo: fileName,
    documento: { nome: doc.name, grupo: doc.group || '', paginas: R.pages.length, id: doc.id },
    sessao: {
      inicio: { pagina: s.page, y: Math.round(s.y), marco: s.fromMarker ? new Date(s.date).toISOString() : null },
      fim: { pagina: e.page, y: Math.round(e.y), marco: new Date(e.date).toISOString() },
      gerado_em: new Date().toISOString()
    },
    legenda: {
      grifo_amarelo: 'marcação', grifo_laranja: 'mais importante', grifo_vermelho: 'extrema atenção', grifo_azul: 'significado a definir', grifo_verde: 'significado a definir',
      duvida: 'marcador ? — explicar', caneta: 'anotação à mão: referência a outro documento, dúvida, reforço ou reflexão',
      unidades: 'pontos PDF da página original, origem no canto superior esquerdo'
    },
    paginas,
    marcacoes: out.map(({ _img, ...m }) => m),
    marcadores_de_pagina: (doc.bookmarks || []).filter(n => n >= s.page && n <= e.page)
  };

  const pdfBytes = await sessionPdf(s, e, manifest, out);
  const pkg = {
    id: uid(), docId: doc.id, docName: doc.name, createdAt: Date.now(), fileName,
    start: s.page, end: e.page, pagesCount: e.page - s.page + 1,
    imgPages: paginas.filter(p => p.tipo === 'escaneada').length,
    marksCount: out.length, size: pdfBytes.byteLength, blob: new Blob([pdfBytes], { type: 'application/pdf' }), status: 'fila', format: 2
  };
  await db.put('packages', pkg);
  for (const a of marks) { a.packaged = true; a.packageId = pkg.id; await db.put('annots', a); }
  e.done = true; e.packageId = pkg.id;
  await persistDoc();
  drawMarkers(); updatePanel();
  pageCanvasCache.clear();
  return pkg;
}

const latin = t => String(t).replace(/[→]/g, '->').replace(/[≈]/g, '~').replace(/[^\x20-\x7E\xA0-\xFF–—‘’“”•…€›‹]/g, '?');
const NAVY = rgb(0.08, 0.15, 0.23), GRAY = rgb(0.38, 0.42, 0.46), TEAL = rgb(0.04, 0.43, 0.47);

async function sessionPdf(s, e, m, marks) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(latin(`Sessão ${m.documento.nome} p. ${s.page}-${e.page}`));
  pdf.setSubject('Pacote de sessão do Leitor PSPP 2027');
  pdf.setProducer('Leitor PSPP 2027 v' + APP_VERSION);
  const f = await pdf.embedFont(StandardFonts.Helvetica), fb = await pdf.embedFont(StandardFonts.HelveticaBold);

  // ---------- layout simples com quebra de página ----------
  const W = 595, H = 842, M = 48, CW = W - 2 * M;
  let page, y;
  const newPage = () => { page = pdf.addPage([W, H]); y = H - M; };
  const ensure = need => { if (y - need < M) newPage(); };
  const wrap = (t, font, size, maxW) => {
    const out = [];
    for (const para of latin(t).split('\n')) {
      let cur = '';
      for (let w of para.split(/\s+/)) {
        while (font.widthOfTextAtSize(w, size) > maxW) { // palavra maior que a linha
          let k = w.length; while (k > 1 && font.widthOfTextAtSize(w.slice(0, k), size) > maxW) k--;
          if (cur) { out.push(cur); cur = ''; } out.push(w.slice(0, k)); w = w.slice(k);
        }
        const tryS = cur ? cur + ' ' + w : w;
        if (font.widthOfTextAtSize(tryS, size) > maxW && cur) { out.push(cur); cur = w; } else cur = tryS;
      }
      out.push(cur);
    }
    return out;
  };
  const text = (t, { size = 10.5, font = f, color = NAVY, x = M, maxW = CW, gap = 4 } = {}) => {
    for (const ln of wrap(t, font, size, maxW)) {
      ensure(size + gap);
      page.drawText(ln, { x, y: y - size, size, font, color });
      y -= size + gap;
    }
  };

  // ---------- 1. capa ----------
  newPage();
  text('PACOTE DE SESSÃO · LEITOR PSPP 2027', { size: 9, font: fb, color: TEAL });
  y -= 6;
  text(m.documento.nome, { size: 20, font: fb, gap: 6 });
  if (m.documento.grupo) text(m.documento.grupo, { size: 11, color: GRAY });
  y -= 8;
  const c = k => marks.filter(k).length;
  const rows = [
    ['Trecho estudado', `p. ${s.page} até p. ${e.page} (${e.page - s.page + 1} páginas, todas incluídas neste PDF)`],
    ['Início', m.sessao.inicio.marco ? 'marco de ' + fmtDate(Date.parse(m.sessao.inicio.marco), true) : 'início do documento'],
    ['Fim', 'marco de ' + fmtDate(Date.parse(m.sessao.fim.marco), true)],
    ['Páginas', `${m.paginas.filter(p => p.tipo === 'texto').length} com texto · ${m.paginas.filter(p => p.tipo === 'escaneada').length} escaneadas`],
    ['Marcações', `${marks.length} no total · ${c(x => x.duvida)} dúvidas · ${c(x => x.tipo === 'caneta')} anotações à mão`],
    ['Arquivo', m.arquivo]
  ];
  for (const [k, v] of rows) {
    ensure(16);
    page.drawText(latin(k), { x: M, y: y - 10.5, size: 10.5, font: fb, color: GRAY });
    const yy = y; text(v, { x: M + 110, maxW: CW - 110 }); if (y > yy - 15) y = yy - 15;
  }
  y -= 10;
  text('Legenda de cores', { size: 12, font: fb, gap: 8 });
  for (const col of HL) {
    const n = c(x => x.cor === col.nome && x.tipo !== 'caneta');
    ensure(18);
    page.drawRectangle({ x: M, y: y - 12, width: 26, height: 12, color: rgb(...hexToRgb01(col.hex)) });
    page.drawText(latin(`${col.nome} — ${col.significado.replace(col.nome + ' ', '')}: ${n}`), { x: M + 36, y: y - 10.5, size: 10.5, font: f, color: NAVY });
    y -= 18;
  }
  y -= 10;
  text('Como este PDF está organizado', { size: 12, font: fb, gap: 8 });
  text('1. Esta capa.  2. Índice das marcações, na ordem de leitura, com o trecho exato (grifo), o texto sob o marca-texto ou o recorte da página.  3. As páginas originais do trecho, com o texto do documento e as marcações gravadas no lugar. O que fica fora da sessão aparece em cinza, com linhas de início e fim.', { color: GRAY });
  y -= 6;
  text('Processar TODO o trecho, não só o marcado; as cores definem prioridade e ênfase. Os dados estruturados estão anexados (sessao.json).', { color: GRAY });
  y -= 10;
  text('Salvar em Drive › PSPP2027 › _entrada e dizer "processa" no Projeto PSPP 2027.', { font: fb, color: TEAL });

  // ---------- 2. índice ----------
  newPage();
  text('Índice das marcações', { size: 16, font: fb, gap: 10 });
  if (!marks.length) text('Nenhuma marcação neste trecho. O conteúdo completo está nas páginas a seguir.', { color: GRAY });
  for (const mk of marks) {
    const img = mk._img ? await pdf.embedJpg(mk._img) : null;
    let iw = 0, ih = 0;
    if (img) { const k = Math.min((CW - 20) / img.width, 150 / img.height, 0.5); iw = img.width * k; ih = img.height * k; }
    ensure(40 + Math.min(ih, 150));
    y -= 6;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.5, color: rgb(0.85, 0.84, 0.8) });
    y -= 8;
    const sw = mk.tipo === 'caneta' ? penById(PENS.find(p => p.nome === mk.cores[0])?.id).hex : HL.find(h => h.nome === mk.cor)?.hex || '#FFEF2E';
    page.drawRectangle({ x: M, y: y - 11, width: 8, height: 11, color: rgb(...hexToRgb01(sw)) });
    const head = `#${mk.n} · p. ${mk.pagina} · ` + (mk.tipo === 'caneta' ? `Caneta (${mk.cores.join(', ')}) — anotação à mão` : `${mk.tipo === 'grifo' ? 'Grifo' : 'Marca-texto'} ${mk.cor} — ${mk.significado}`) + (mk.duvida ? '   [?] DÚVIDA' : '');
    text(head, { x: M + 14, maxW: CW - 14, font: fb, size: 10 });
    if (mk.texto) text('“' + mk.texto + '”', { x: M + 14, maxW: CW - 14 });
    if (mk.texto_sob_marca) text('Texto sob o marca-texto (aproximado): “' + mk.texto_sob_marca + '”', { x: M + 14, maxW: CW - 14 });
    if (img) {
      y -= 4;
      ensure(ih + 4);
      page.drawImage(img, { x: M + 14, y: y - ih, width: iw, height: ih });
      page.drawRectangle({ x: M + 14, y: y - ih, width: iw, height: ih, borderColor: rgb(0.8, 0.8, 0.8), borderWidth: 0.5 });
      y -= ih + 4;
    }
  }

  // ---------- 3. páginas originais ----------
  const pdfIdx = new Map();
  const nums = []; for (let n = s.page; n <= e.page; n++) nums.push(n);
  let copied = null;
  try {
    const file = await db.get('files', R.doc.id);
    const src = await PDFDocument.load(new Uint8Array(await file.blob.arrayBuffer()), { ignoreEncryption: true, updateMetadata: false });
    copied = await pdf.copyPages(src, nums.map(n => n - 1));
  } catch (err) { console.warn('cópia das páginas falhou, usando imagens', err); }

  const all = R.annots.filter(a => a.page >= s.page && a.page <= e.page);
  for (let i = 0; i < nums.length; i++) {
    const n = nums[i];
    const vp = R.pages[n - 1].page.getViewport({ scale: 1 });
    const { w1, h1 } = R.pages[n - 1];
    let pg;
    if (copied) {
      pg = pdf.addPage(copied[i]);
      const P = (x, yy) => vp.convertToPdfPoint(x, yy);
      for (const a of all.filter(a => a.page === n)) {
        try { pg.node.addAnnot(a.type === 'text' ? highlightAnnot(pdf.context, a, P) : inkAnnot(pdf.context, a, P)); } catch (err) { console.warn(err); }
      }
      // faixa fora da sessão + linhas de início/fim (coordenadas da tela → PDF)
      const box = (x0, y0, x1, y1) => { const q = [P(x0, y0), P(x1, y0), P(x0, y1), P(x1, y1)]; const xs = q.map(p => p[0]), ys = q.map(p => p[1]); return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }; };
      const shade = (y0, y1) => y1 - y0 > 1 && pg.drawRectangle({ ...box(0, y0, w1, y1), color: rgb(0.5, 0.5, 0.5), opacity: 0.35 });
      const mark = (yy, label) => { pg.drawRectangle({ ...box(0, yy - 1, w1, yy + 1), color: TEAL }); const t = latin(label), tw = fb.widthOfTextAtSize(t, 8); pg.drawRectangle({ ...box(w1 - tw - 14, yy + 1, w1, yy + 13), color: TEAL }); const p = P(w1 - tw - 9, yy + 10); pg.drawText(t, { x: p[0], y: p[1], size: 8, font: fb, color: rgb(1, 1, 1) }); };
      if (n === s.page && s.y > 1) { shade(0, s.y); mark(s.y, 'INÍCIO DA SESSÃO'); }
      if (n === e.page) { shade(e.y, h1); mark(e.y, 'FIM DA SESSÃO · ' + fmtDate(e.date, true)); }
    } else {
      // reserva: página renderizada com as marcações (sem texto selecionável)
      const scale = Math.min(2, 1400 / w1);
      const cv = document.createElement('canvas');
      const src = await pageCanvas(n, scale);
      cv.width = src.width; cv.height = src.height;
      const cx = cv.getContext('2d'); cx.drawImage(src, 0, 0);
      paintAnnots(cx, all.filter(a => a.page === n), scale);
      const img = await pdf.embedJpg(await toJpeg(cv, 0.7));
      pg = pdf.addPage([w1, h1]);
      pg.drawImage(img, { x: 0, y: 0, width: w1, height: h1 });
    }
    // rodapé com a página original
    pg.drawText(latin(`p. ${n} do original`), { x: 8, y: 6, size: 7, font: f, color: GRAY });
    pdfIdx.set(n, pdf.getPageCount());
  }
  m.paginas.forEach(p => (p.pagina_neste_pdf = pdfIdx.get(p.pagina)));
  m.paginas_copiadas_do_original = !!copied;

  const json = new TextEncoder().encode(JSON.stringify(m, null, 2));
  await pdf.attach(json, 'sessao.json', { mimeType: 'application/json', description: 'Dados da sessão (marcações, páginas, legenda)', creationDate: new Date(), modificationDate: new Date() });
  return pdf.save({ useObjectStreams: false });
}

/* ===================== exportar ===================== */
// O Android só abre o menu Compartilhar logo após um toque. Montar o pacote leva
// alguns segundos e o toque "expira" — por isso o app baixava o arquivo.
// Agora o pacote pronto pede um segundo toque, que abre o Compartilhar na hora.
async function offerSend(pkg) {
  const dlg = $('#dlg-send');
  $('#send-name').textContent = pkg.fileName;
  $('#send-meta').textContent = `${pkg.pagesCount} páginas · ${pkg.marksCount} marcações · ${fmtSize(pkg.size)}`;
  dlg.returnValue = '';
  dlg.showModal();
  const v = await new Promise(res => dlg.addEventListener('close', () => res(dlg.returnValue), { once: true }));
  if (v === 'send') await exportPackages([pkg]);
  else { toast('Pacote na fila. Envie depois pela biblioteca.'); document.dispatchEvent(new CustomEvent('packages-changed')); }
}

export async function exportPackages(pkgs) {
  if (!pkgs.length) { toast('Nenhum pacote pendente.'); return; }
  const files = pkgs.map(p => new File([p.blob], p.fileName, { type: p.fileName.endsWith('.zip') ? 'application/zip' : 'application/pdf' }));
  const r = await shareFiles(files, 'Pacotes PSPP 2027');
  if (r === 'aborted') { toast('Exportação cancelada. Os pacotes continuam na fila.'); return; }
  for (const p of pkgs) { p.status = 'enviado'; p.sentAt = Date.now(); await db.put('packages', p); }
  toast(r === 'shared' ? 'Enviado. No Drive, confira a pasta PSPP2027 › _entrada.' : 'Não abriu o Compartilhar: arquivo baixado como ' + pkgs.map(p => p.fileName).join(', '), 6000);
  document.dispatchEvent(new CustomEvent('packages-changed'));
}
