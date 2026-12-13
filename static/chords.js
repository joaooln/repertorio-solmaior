// ══════════════════════════════════════════════════════════════════════
// Utilitários musicais: reconhecimento, transposição (com bemóis),
// parse e renderização de cifras e grades de acordes
// ══════════════════════════════════════════════════════════════════════

function removeAccents(str) {
  if (!str) return '';
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escAttr(s) {
  return escHtml(s).replace(/"/g, '&quot;');
}

// Texto do usuário como argumento de função dentro de onclick="..."
function jsArg(s) {
  return escAttr(JSON.stringify(String(s ?? '')));
}

const CHORD_TOKEN_RE = /^[A-G][#b]?(?:maj|min|dim|aug|sus|add|m|M|º|°|\+|(?<=[#b])o)?(?:[0-9]{1,2}|M|[#b+-][0-9]{1,2}|sus[0-9]?|add[0-9]{1,2}|dim|\([^)]*\))*(?:\/[A-G][#b]?)?\.?$/;

const REPETE_RE = /^\(?(?:x(\d+)|(\d+)x)\)?$/i;

function isChordLine(linha) {
  const tokens = linha.trim().split(/\s+/);
  return tokens[0] !== '' && tokens.every(t =>
    CHORD_TOKEN_RE.test(t) || ['|', '%', '-'].includes(t) || REPETE_RE.test(t));
}

// ── Transposição com suporte a bemóis e acordes complexos ──────────────
const JS_NOTAS       = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const JS_NOTAS_BEMOL = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const JS_ENHAR       = { 'Db': 'C#', 'Eb': 'D#', 'Fb': 'E', 'Gb': 'F#', 'Ab': 'G#', 'Bb': 'A#', 'Cb': 'B' };
const JS_TONS_BEMOL  = new Set(['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb', 'Dm', 'Gm', 'Cm', 'Fm', 'Bbm', 'Ebm']);
const JS_MAIORES_BEMOL = { 'A#': 'Bb', 'D#': 'Eb', 'G#': 'Ab' };

function jsNormaliza(n) {
  if (!n) return '';
  const clean = String(n).replace('♭', 'b').replace('♯', '#');
  return JS_ENHAR[clean] || clean;
}

function jsUsarBemol(tom) {
  if (!tom) return false;
  const clean = String(tom).trim().replace('♭', 'b').replace('♯', '#');
  return JS_TONS_BEMOL.has(clean);
}

function jsTomAposSt(tom, st) {
  if (!tom) return tom;
  const clean = String(tom).trim().replace('♭', 'b').replace('♯', '#');
  const m = clean.match(/^([A-G][b#]?)(.*)$/);
  if (!m) return tom;
  const raiz = jsNormaliza(m[1]);
  const suf = m[2];
  const idx = JS_NOTAS.indexOf(raiz);
  if (idx === -1) return tom;
  let newIdx = (idx + st) % 12;
  if (newIdx < 0) newIdx += 12;
  let nova = JS_NOTAS[newIdx];
  if (!suf && JS_MAIORES_BEMOL[nova]) nova = JS_MAIORES_BEMOL[nova];
  else if (suf === 'm' && nova === 'A#') nova = 'Bb';
  return nova + suf;
}

function jsTranspoeAcorde(acorde, st, bemol = false) {
  if (st === 0 || !acorde) return acorde;
  const escala = bemol ? JS_NOTAS_BEMOL : JS_NOTAS;
  return String(acorde).split('/').map(part => {
    const m = part.match(/^([A-G][b#]?)(.*)$/);
    if (!m) return part;
    const raiz = jsNormaliza(m[1]);
    const suf = m[2];
    const idx = JS_NOTAS.indexOf(raiz);
    if (idx === -1) return part;
    let newIdx = (idx + st) % 12;
    if (newIdx < 0) newIdx += 12;
    return escala[newIdx] + suf;
  }).join('/');
}

function transporLinhaAlinhada(linha, st, bemol = false) {
  if (!st || !linha) return linha;
  let out = '', excesso = 0;
  for (const parte of linha.match(/\s+|\S+/g) || []) {
    if (/^\s/.test(parte)) {
      const n = Math.max(1, parte.length - excesso);
      excesso -= parte.length - n;
      out += ' '.repeat(n);
    } else {
      const novo = CHORD_TOKEN_RE.test(parte) ? jsTranspoeAcorde(parte, st, bemol) : parte;
      excesso += novo.length - parte.length;
      out += novo;
    }
  }
  return out;
}

function jsTranspoeLinha(linha, st, bemol = false) {
  return transporLinhaAlinhada(linha, st, bemol);
}

function semitonesDiff(orig, atual) {
  const get = t => {
    const m = (t || '').replace('♭', 'b').replace('♯', '#').match(/^([A-G][b#]?)/);
    return m ? JS_NOTAS.indexOf(jsNormaliza(m[1])) : -1;
  };
  const o = get(orig), a = get(atual);
  if (o < 0 || a < 0) return 0;
  let d = a - o;
  if (d > 6) d -= 12;
  if (d < -6) d += 12;
  return d;
}

// ── Parse e formatação de cifra / tabela ───────────────────────────────
function cifraParaTexto(cifra) {
  return (cifra || []).map((l, i) => {
    let s = '';
    if (l.secao)   s += `${i ? '\n' : ''}[${l.secao}]\n`;
    if (l.acordes) s += l.acordes + '\n';
    if (l.letra)   s += l.letra   + '\n';
    return s;
  }).join('');
}

function tabelaParaTexto(tabela) {
  return (tabela || []).map(s =>
    `## ${s.nome_secao}\n` + (s.grid || []).map(r => r.join(' | ')).join('\n')
  ).join('\n\n');
}

function separarVezes(nome) {
  const m = (nome || '').match(/^(.*?)\s+[x×](\d+)$/i);
  return m ? { nome: m[1], vezes: Number(m[2]) || 1 } : { nome: nome || '', vezes: 1 };
}

function juntarVezes(nome, vezes) {
  return vezes > 1 ? `${nome} x${vezes}` : nome;
}

function parseCifra(text) {
  const res = [];
  let secaoAtual = '', pendente = null;
  const push = (acordes, letra) => {
    res.push({ secao: secaoAtual, acordes, letra });
    secaoAtual = '';
  };
  for (const line of text.split('\n')) {
    const t = line.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/\s+$/, '');
    if (!t.trim()) continue;
    const sm = t.trim().match(/^\[(.+)\]$/);
    if (sm) {
      if (pendente !== null) { push(pendente, ''); pendente = null; }
      secaoAtual = sm[1].trim();
      continue;
    }
    if (isChordLine(t)) {
      if (pendente !== null) push(pendente, '');
      pendente = t;
    } else if (pendente !== null) {
      push(pendente, t);
      pendente = null;
    } else {
      push('', t);
    }
  }
  if (pendente !== null) push(pendente, '');
  return res;
}

function gerarGradeDaCifra(cifra) {
  const secoes = [];
  let atual = null;
  for (const l of parseCifra(cifraParaTexto(cifra))) {
    if (l.secao || !atual) {
      atual = { nome: l.secao || 'Intro', acordes: [] };
      secoes.push(atual);
    }
    for (const tk of (l.acordes || '').split(/\s+/)) {
      const rep = tk.match(REPETE_RE);
      if (rep) atual.acordes.push(`x${rep[1] || rep[2]}`);
      else if (tk === '%') atual.acordes.push(tk);
      else if (CHORD_TOKEN_RE.test(tk) && atual.acordes[atual.acordes.length - 1] !== tk) atual.acordes.push(tk);
    }
  }
  const tabela = [], vistos = new Set(), contagem = {};
  let ultima = null;
  for (const s of secoes) {
    if (!s.acordes.length) continue;
    const grid = [];
    for (let i = 0; i < s.acordes.length; i += 4) {
      const row = s.acordes.slice(i, i + 4);
      while (row.length < 4) row.push('%');
      grid.push(row);
    }
    const { nome, vezes } = separarVezes(s.nome);
    const chave = nome + JSON.stringify(grid);
    if (ultima && ultima.chave === chave) {
      ultima.vezes += vezes;
      ultima.item.nome_secao = juntarVezes(ultima.rotulo, ultima.vezes);
      continue;
    }
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    contagem[nome] = (contagem[nome] || 0) + 1;
    const rotulo = contagem[nome] > 1 ? `${nome} ${contagem[nome]}` : nome;
    const item = { nome_secao: juntarVezes(rotulo, vezes), grid };
    tabela.push(item);
    ultima = { chave, vezes, rotulo, item };
  }
  return tabela;
}

function parseTabela(text) {
  const lines = text.split('\n');
  const secoes = [];
  let cur = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('##')) {
      if (cur) secoes.push(cur);
      cur = { nome_secao: t.replace(/^##\s*/, ''), grid: [] };
    } else {
      if (!cur) cur = { nome_secao: 'Principal', grid: [] };
      const cells = t.split('|').map(c => c.trim()).filter(Boolean);
      if (cells.length) cur.grid.push(cells);
    }
  }
  if (cur) secoes.push(cur);
  return secoes;
}

// ── Renderização da cifra (palco + prévia do editor) ───────────────────
function spanAcorde(tk) {
  return CHORD_TOKEN_RE.test(tk)
    ? `<span class="ap-ch" data-original="${escAttr(tk)}" title="Toque para ver o acorde no cavaquinho">${escHtml(tk)}</span>`
    : escHtml(tk);
}

function spansAcordes(linha) {
  return (linha.match(/\s+|\S+/g) || []).map(p => /^\s/.test(p) ? p : spanAcorde(p)).join('');
}

function renderParCifra(acordes, letra) {
  const pos = [...acordes.matchAll(/\S+/g)].map(m => ({ col: m.index, tk: m[0] }));
  const seg = (tk, txt) =>
    `<span class="ap-seg"><span class="ap-seg-ch">${tk ? spanAcorde(tk) : ''}</span><span class="ap-seg-ly">${escHtml(txt)}</span></span>`;
  let html = pos[0].col > 0 && letra.slice(0, pos[0].col) ? seg('', letra.slice(0, pos[0].col)) : '';
  pos.forEach((p, i) => {
    html += seg(p.tk, letra.slice(p.col, i + 1 < pos.length ? pos[i + 1].col : undefined));
  });
  return `<div class="ap-par">${html}</div>`;
}

function renderCifraHtml(cifra) {
  let secaoAtual = '';
  return (cifra || []).map(l => {
    let h = '';
    if (l.secao && l.secao !== secaoAtual) {
      secaoAtual = l.secao;
      h += `<div class="ap-secao-l">${escHtml(l.secao)}</div>`;
    }
    if (l.acordes && !l.acordes.trim()) l = { ...l, acordes: '' };
    if (l.acordes && l.letra) h += renderParCifra(l.acordes, l.letra);
    else if (l.acordes)       h += `<div class="ap-acorde-l">${spansAcordes(l.acordes)}</div>`;
    else if (l.letra)         h += `<div class="ap-letra-l">${escHtml(l.letra)}</div>`;
    return h;
  }).join('');
}
