// ══════════════════════════════════════════════════════════════════════
// Diagramas de Acordes para Cavaquinho (Afinação Padrão: D - G - B - D)
// Cordas da esquerda para a direita: 4ª (D), 3ª (G), 2ª (B), 1ª (D)
// ══════════════════════════════════════════════════════════════════════

const CAVACO_AFINACAO = [2, 7, 11, 2]; // D, G, B, D em semitons a partir de C=0

// Fórmulas intervalares (em semitons a partir da tônica) e notas obrigatórias
const CAVACO_QUALIDADES = {
  '':        { intervalos: [0, 4, 7],        obrigatorias: [0, 4, 7] },
  'm':       { intervalos: [0, 3, 7],        obrigatorias: [0, 3, 7] },
  '7':       { intervalos: [0, 4, 7, 10],    obrigatorias: [0, 4, 10] },
  '7M':      { intervalos: [0, 4, 7, 11],    obrigatorias: [0, 4, 11] },
  'm7':      { intervalos: [0, 3, 7, 10],    obrigatorias: [0, 3, 10] },
  'm7(5-)':  { intervalos: [0, 3, 6, 10],    obrigatorias: [0, 3, 6, 10] },
  'dim':     { intervalos: [0, 3, 6, 9],     obrigatorias: [0, 3, 6, 9] },
  '6':       { intervalos: [0, 4, 7, 9],     obrigatorias: [0, 4, 9] },
  'm6':      { intervalos: [0, 3, 7, 9],     obrigatorias: [0, 3, 9] },
  'sus4':    { intervalos: [0, 5, 7],        obrigatorias: [0, 5, 7] },
  'aug':     { intervalos: [0, 4, 8],        obrigatorias: [0, 4, 8] },
  '9':       { intervalos: [0, 4, 7, 10, 2], obrigatorias: [4, 10, 2] },
  'add9':    { intervalos: [0, 4, 7, 2],     obrigatorias: [0, 4, 2] },
  'm9':      { intervalos: [0, 3, 7, 10, 2], obrigatorias: [3, 10, 2] },
};

// Posições idiomáticas mais usadas no cavaquinho (evita pestanas desnecessárias)
const CAVACO_SHAPES_CANONICOS = {
  'C':       [2, 0, 1, 2],
  'Cm':      [1, 0, 1, 1],
  'C7':      [2, 3, 1, 2],
  'C7M':     [2, 4, 1, 2],
  'Cm7':     [1, 3, 1, 1],
  'C6':      [2, 2, 1, 2],
  'Cm6':     [1, 2, 1, 1],
  'D':       [0, 2, 3, 4],
  'Dm':      [0, 2, 3, 3],
  'D7':      [0, 2, 1, 4],
  'D7M':     [0, 2, 2, 4],
  'Dm7':     [0, 2, 1, 3],
  'D6':      [0, 2, 0, 4],
  'E':       [2, 1, 0, 2],
  'Em':      [2, 0, 0, 2],
  'E7':      [2, 1, 0, 0],
  'E7M':     [2, 1, 0, 1],
  'Em7':     [2, 0, 0, 0],
  'F':       [3, 2, 1, 3],
  'Fm':      [3, 1, 1, 3],
  'F7':      [3, 2, 1, 1],
  'F7M':     [3, 2, 1, 2],
  'Fm7':     [3, 1, 1, 1],
  'F#m':     [4, 2, 2, 4],
  'F#7':     [4, 3, 2, 2],
  'G':       [0, 0, 0, 0],
  'Gm':      [5, 3, 3, 5],
  'G7':      [0, 0, 0, 3],
  'G7M':     [0, 0, 0, 4],
  'Gm7':     [5, 3, 3, 3],
  'G6':      [0, 0, 0, 2],
  'A':       [2, 2, 2, 2],
  'Am':      [2, 2, 1, 2],
  'A7':      [5, 2, 2, 2],
  'A7M':     [6, 2, 2, 2],
  'Am7':     [5, 2, 1, 2],
  'B':       [4, 4, 4, 4],
  'Bm':      [4, 4, 3, 4],
  'B7':      [1, 2, 0, 1],
  'Bm7':     [7, 4, 3, 4],
  'Bm7(5-)': [7, 4, 3, 3],
  'Bb':      [3, 3, 3, 3],
  'Bbm':     [3, 3, 2, 3],
  'Bb7':     [6, 3, 3, 3],
};

function normalizarQualidadeCavaco(suf) {
  const s = (suf || '').replace(/\.$/, '').trim();
  if (!s) return '';
  if (/^(?:dim|º|°|o)7?$/i.test(s)) return 'dim';
  if (/^(?:m7\((?:5-|b5)\)|m7b5|m7-5|ø)$/i.test(s)) return 'm7(5-)';
  if (/^m(?:7M|maj7)/i.test(s)) return 'm7';
  if (/^m7/.test(s)) return 'm7';
  if (/^m9/.test(s)) return 'm9';
  if (/^m6/.test(s)) return 'm6';
  if (/^(?:7M|maj7|M7|7\+)/.test(s)) return '7M';
  if (/^m(?:\(|$|add)/.test(s)) return 'm';
  if (/^7\(9\)|^9/.test(s)) return '9';
  if (/^add9/i.test(s)) return 'add9';
  if (/^sus4|^4/i.test(s)) return 'sus4';
  if (/^aug|^\+/i.test(s)) return 'aug';
  if (/^6/.test(s)) return '6';
  if (/^7/.test(s)) return '7';
  return s.startsWith('m') ? 'm' : '';
}

function parseAcordeCavaco(acorde) {
  if (!acorde) return null;
  const limpo = String(acorde).trim().replace(/\.$/, '').replace('♭', 'b').replace('♯', '#');
  const [principal, baixoRaw] = limpo.split('/');
  const m = principal.match(/^([A-G][b#]?)(.*)$/);
  if (!m) return null;
  const raizNorm = jsNormaliza(m[1]);
  const rootIdx = JS_NOTAS.indexOf(raizNorm);
  if (rootIdx === -1) return null;
  const qual = normalizarQualidadeCavaco(m[2]);
  const baixoMatch = baixoRaw && baixoRaw.match(/^([A-G][b#]?)$/);
  const baixoIdx = baixoMatch ? JS_NOTAS.indexOf(jsNormaliza(baixoMatch[1])) : null;
  return { nome: limpo, raiz: m[1], raizNorm, rootIdx, qual, baixoIdx };
}

function notasDoShapeCavaco(frets) {
  return frets.map((f, i) => (CAVACO_AFINACAO[i] + f) % 12);
}

const _cavacoCache = {};

function buscarShapeCavaquinho(acorde) {
  const info = parseAcordeCavaco(acorde);
  if (!info) return null;
  const cacheKey = `${info.raizNorm}:${info.qual}:${info.baixoIdx ?? ''}`;
  if (_cavacoCache[cacheKey]) return { ..._cavacoCache[cacheKey], nome: info.nome };

  // Verifica shape canônico direto quando não há baixo invertido diferente
  if (info.baixoIdx === null) {
    const chave1 = info.raiz + info.qual;
    const chave2 = info.raizNorm + info.qual;
    const canon = CAVACO_SHAPES_CANONICOS[chave1] || CAVACO_SHAPES_CANONICOS[chave2];
    if (canon) {
      const res = { frets: canon.slice(), rootIdx: info.rootIdx, qual: info.qual };
      _cavacoCache[cacheKey] = res;
      return { ...res, nome: info.nome };
    }
  }

  const formula = CAVACO_QUALIDADES[info.qual] || CAVACO_QUALIDADES[''];
  const permitidas = new Set(formula.intervalos.map(iv => (info.rootIdx + iv) % 12));
  const obrigatorias = formula.obrigatorias.map(iv => (info.rootIdx + iv) % 12);
  if (info.baixoIdx !== null) permitidas.add(info.baixoIdx);

  function procurar(maxCasa, maxAbertura) {
    const opcoes = CAVACO_AFINACAO.map(aberta => {
      const arr = [];
      for (let f = 0; f <= maxCasa; f++) {
        if (permitidas.has((aberta + f) % 12)) arr.push(f);
      }
      return arr;
    });
    let best = null, bestScore = Infinity;
    for (const f0 of opcoes[0]) {
      if (info.baixoIdx !== null && (CAVACO_AFINACAO[0] + f0) % 12 !== info.baixoIdx) continue;
      for (const f1 of opcoes[1]) {
        for (const f2 of opcoes[2]) {
          for (const f3 of opcoes[3]) {
            const frets = [f0, f1, f2, f3];
            const presas = frets.filter(f => f > 0);
            const minP = presas.length ? Math.min(...presas) : 0;
            const maxP = presas.length ? Math.max(...presas) : 0;
            if (maxP - minP > maxAbertura) continue;
            const notas = new Set(notasDoShapeCavaco(frets));
            let ok = true;
            for (const ob of obrigatorias) {
              if (!notas.has(ob)) { ok = false; break; }
            }
            if (!ok) continue;
            const distintas = notas.size;
            const abertura = presas.length ? (maxP - minP) : 0;
            const media = frets.reduce((a, b) => a + b, 0) / 4;
            const temTonica = notas.has(info.rootIdx) ? 0 : 4;
            const score = minP * 2.2 + maxP * 0.8 + abertura * 1.8 + media * 0.5 - distintas * 1.5 + temTonica;
            if (score < bestScore) { bestScore = score; best = frets; }
          }
        }
      }
    }
    return best;
  }

  const melhor = procurar(9, 3) || procurar(11, 4);

  // Fallback relaxado (sem forçar baixo na 4ª corda se não encontrou)
  if (!melhor && info.baixoIdx !== null) {
    return buscarShapeCavaquinho(info.raiz + info.qual);
  }
  if (!melhor) return null;

  const res = { frets: melhor, rootIdx: info.rootIdx, qual: info.qual };
  _cavacoCache[cacheKey] = res;
  return { ...res, nome: info.nome };
}

function renderDiagramaCavacoSvg(acorde) {
  const shape = buscarShapeCavaquinho(acorde);
  if (!shape) return '';
  const { frets } = shape;
  const presas = frets.filter(f => f > 0);
  const maxF = presas.length ? Math.max(...presas) : 4;
  const minF = presas.length ? Math.min(...presas) : 1;
  const baseFret = maxF <= 4 ? 1 : minF;
  const numFrets = 4;

  const w = 136, h = 148;
  const x0 = 32, y0 = 28, dx = 26, dy = 24;
  const cordas = ['D', 'G', 'B', 'D'];

  let svg = `<svg class="cavaco-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Diagrama de ${escAttr(shape.nome)} no cavaquinho">`;

  // Pestana (nut) ou indicação da casa inicial
  if (baseFret === 1) {
    svg += `<line x1="${x0 - 1}" y1="${y0}" x2="${x0 + dx * 3 + 1}" y2="${y0}" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>`;
  } else {
    svg += `<line x1="${x0}" y1="${y0}" x2="${x0 + dx * 3}" y2="${y0}" stroke="currentColor" stroke-opacity="0.35" stroke-width="1.5"/>`;
    svg += `<text x="${x0 - 11}" y="${y0 + dy * 0.68}" text-anchor="end" font-size="11" font-family="var(--font-m)" fill="var(--accent)" font-weight="700">${baseFret}ª</text>`;
  }

  // Trastes horizontais
  for (let r = 1; r <= numFrets; r++) {
    const y = y0 + r * dy;
    svg += `<line x1="${x0}" y1="${y}" x2="${x0 + dx * 3}" y2="${y}" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.2"/>`;
  }

  // Cordas verticais + rótulos D G B D
  for (let c = 0; c < 4; c++) {
    const x = x0 + c * dx;
    svg += `<line x1="${x}" y1="${y0}" x2="${x}" y2="${y0 + numFrets * dy}" stroke="currentColor" stroke-opacity="0.45" stroke-width="${1.8 - c * 0.2}"/>`;
    svg += `<text x="${x}" y="${y0 + numFrets * dy + 17}" text-anchor="middle" font-size="10" font-family="var(--font-m)" fill="var(--text-dim)">${cordas[c]}</text>`;
  }

  // Detecta pestana (todas as 4 cordas na mesma casa mínima > 0)
  const pestanaCasa = (presas.length === 4 && frets.every(f => f === minF)) ? minF : null;
  if (pestanaCasa !== null) {
    const rel = pestanaCasa - baseFret + 1;
    const y = y0 + (rel - 0.5) * dy;
    svg += `<rect x="${x0 - 7}" y="${y - 6}" width="${dx * 3 + 14}" height="12" rx="6" fill="var(--accent)"/>`;
  }

  // Bolinhas dos dedos e cordas soltas
  for (let c = 0; c < 4; c++) {
    const f = frets[c];
    const x = x0 + c * dx;
    if (f === 0) {
      svg += `<circle cx="${x}" cy="${y0 - 12}" r="4.5" fill="none" stroke="var(--accent)" stroke-width="1.8"/>`;
    } else if (pestanaCasa === null) {
      const rel = f - baseFret + 1;
      const y = y0 + (rel - 0.5) * dy;
      svg += `<circle cx="${x}" cy="${y}" r="7.5" fill="var(--accent)"/>`;
    }
  }

  svg += '</svg>';
  return svg;
}

function abrirDiagramaCavaco(acorde) {
  fecharDiagramaCavaco();
  const shape = buscarShapeCavaquinho(acorde);
  if (!shape) return;
  const svg = renderDiagramaCavacoSvg(acorde);
  const notasStr = shape.frets.map((f, i) => `${['D', 'G', 'B', 'D'][i]}:${f}`).join(' · ');
  const host = document.getElementById('ap-root') || document.body;
  host.insertAdjacentHTML('beforeend', `
    <div class="cavaco-pop-bg" id="cavaco-pop" onclick="if(event.target===this)fecharDiagramaCavaco()">
      <div class="cavaco-pop">
        <div class="cavaco-pop-h">
          <div>
            <div class="cavaco-pop-title">${escHtml(shape.nome)}</div>
            <div class="cavaco-pop-sub">Cavaquinho · D G B D</div>
          </div>
          <button class="close-btn" onclick="fecharDiagramaCavaco()" aria-label="Fechar">×</button>
        </div>
        ${svg}
        <div class="cavaco-pop-frets">${escHtml(notasStr)}</div>
      </div>
    </div>`);
}

function fecharDiagramaCavaco() {
  document.getElementById('cavaco-pop')?.remove();
  if (typeof garantirFocoPedal === 'function' && document.getElementById('ap-root')) {
    garantirFocoPedal();
  }
}
