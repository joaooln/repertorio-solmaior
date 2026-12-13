// Carrega static/app.js com um navegador de mentira e testa as funções puras. Rode: node --test tests/frontend.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const falso = () => new Proxy(function () {}, {
  get: (_, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : falso()),
  apply: () => falso(),
  construct: () => falso(),
  set: () => true,
});
const ctx = vm.createContext({
  console: { log() {}, warn() {}, error() {} },
  document: falso(), navigator: falso(), localStorage: falso(), location: falso(), crypto: falso(),
  fetch: () => new Promise(() => {}), setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  requestAnimationFrame: () => 0, cancelAnimationFrame() {}, confirm: () => true, prompt: () => null,
  idbGet: async () => null, idbPut: async () => {}, idbGetAll: async () => [], idbDelete: async () => {},
  URL, URLSearchParams, Blob: function () {}, Promise, JSON, Math, Date, Set, Object, Array, String, RegExp, parseFloat, parseInt, isNaN,
});
ctx.window = ctx;
ctx.addEventListener = () => {};
vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/chords.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/cavaquinho.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8'), ctx);
const paraJS = v => JSON.parse(JSON.stringify(v));

test('reconhece linhas de acordes e não confunde letra', () => {
  for (const l of ['G  Em  Bm', 'Bm7(5-)  E7', 'C#º G/D', 'D7(9)', 'Am7. Bbo', '| G | % |']) assert.ok(ctx.isChordLine(l), l);
  for (const l of ['Bate, bate coração', 'Oi, tum']) assert.ok(!ctx.isChordLine(l), l);
});

test('parseCifra junta acordes com a letra de baixo e guarda seções', () => {
  const c = paraJS(ctx.parseCifra('[Intro]\nG  D\n\n[Verso]\nG   E7\nBate coração\nSó letra'));
  assert.deepStrictEqual(c, [
    { secao: 'Intro', acordes: 'G  D', letra: '' },
    { secao: 'Verso', acordes: 'G   E7', letra: 'Bate coração' },
    { secao: '', acordes: '', letra: 'Só letra' },
  ]);
});

test('parseCifra ignora caracteres invisíveis', () => {
  const c = paraJS(ctx.parseCifra('\u200bG   E7\n\u200bBate coração'));
  assert.deepStrictEqual(c, [{ secao: '', acordes: 'G   E7', letra: 'Bate coração' }]);
});

test('texto da cifra volta igual depois de ir e voltar', () => {
  const c = [{ secao: 'Verso', acordes: '  G   D', letra: 'Bate coração' }, { secao: 'Refrão', acordes: 'C', letra: '' }];
  assert.deepStrictEqual(paraJS(ctx.parseCifra(ctx.cifraParaTexto(c))), c);
});

test('grade pega a música inteira mesmo com acordes salvos como letra', () => {
  const grade = paraJS(ctx.gerarGradeDaCifra([
    { secao: 'Intro', acordes: 'G  Em  Bm  C  D', letra: '' },
    { secao: 'Verso', acordes: '', letra: '\u200bG    E7' },
    { secao: '', acordes: '', letra: '\u200bBate coração' },
    { secao: 'Refrão', acordes: '', letra: 'C    G' },
    { secao: '', acordes: '', letra: 'Oi tum' },
  ]));
  assert.deepStrictEqual(grade, [
    { nome_secao: 'Intro', grid: [['G', 'Em', 'Bm', 'C'], ['D', '%', '%', '%']] },
    { nome_secao: 'Verso', grid: [['G', 'E7', '%', '%']] },
    { nome_secao: 'Refrão', grid: [['C', 'G', '%', '%']] },
  ]);
});

test('grade não repete seção idêntica e numera as diferentes', () => {
  const v = (secao, acordes) => ({ secao, acordes, letra: 'x' });
  const nomes = paraJS(ctx.gerarGradeDaCifra([v('Verso', 'G D'), v('Refrão', 'C'), v('Verso', 'A E'), v('Refrão', 'C')]))
    .map(s => s.nome_secao);
  assert.deepStrictEqual(nomes, ['Verso', 'Refrão', 'Verso 2']);
});

test('grade: seção igual em seguida vira repetição', () => {
  const v = (secao, acordes) => ({ secao, acordes, letra: 'x' });
  const t = paraJS(ctx.gerarGradeDaCifra([v('Refrão', 'C G'), v('Refrão', 'C G'), v('Refrão', 'C G'), v('Ponte', 'D'), v('Refrão', 'C G')]));
  assert.deepStrictEqual(t.map(s => s.nome_secao), ['Refrão x3', 'Ponte']);
});

test('grade: respeita marcações da cifra', () => {
  const v = (secao, acordes) => ({ secao, acordes, letra: '' });
  const t = paraJS(ctx.gerarGradeDaCifra([v('Solo x2', 'G D (2x)'), v('Fim', 'C | % | G')]));
  assert.deepStrictEqual(t, [
    { nome_secao: 'Solo x2', grid: [['G', 'D', 'x2', '%']] },
    { nome_secao: 'Fim', grid: [['C', '%', 'G', '%']] },
  ]);
});

test('repetição no nome da seção', () => {
  assert.deepStrictEqual(paraJS(ctx.separarVezes('Refrão x2')), { nome: 'Refrão', vezes: 2 });
  assert.deepStrictEqual(paraJS(ctx.separarVezes('Verso 2')), { nome: 'Verso 2', vezes: 1 });
  assert.strictEqual(ctx.juntarVezes('Refrão', 1), 'Refrão');
  assert.strictEqual(ctx.juntarVezes('Refrão', 3), 'Refrão x3');
});

test('transposição mantém a coluna de cada acorde', () => {
  const l = ctx.transporLinhaAlinhada('G       D7/F#   Am', 2);
  assert.deepStrictEqual(l.split(/\s+/), ['A', 'E7/G#', 'Bm']);
  assert.strictEqual(l.indexOf('E7/G#'), 8);
});

test('transposição do palco', () => {
  assert.strictEqual(ctx.jsTranspoeAcorde('Am7', 2), 'Bm7');
  assert.strictEqual(ctx.jsTranspoeAcorde('D7/F#', 2), 'E7/G#');
});

test('duplicadas: ignora acento, caixa e parênteses e põe a mais completa primeiro', () => {
  assert.strictEqual(ctx.chaveTitulo('Coração (Ao Vivo)'), ctx.chaveTitulo('CORACAO'));
  const grupos = paraJS(ctx.gruposDuplicadas([
    { id: 'a', titulo: 'Coração', cifra_json: '[]' },
    { id: 'b', titulo: 'coracao', cifra_json: '[{"letra":"x"}]' },
    { id: 'c', titulo: 'Outra', cifra_json: '[]' },
  ]));
  assert.deepStrictEqual(grupos.map(g => g.map(m => m.id)), [['b', 'a']]);
});

test('texto do usuário não quebra HTML nem onclick', () => {
  const ruim = `D'Água <b> & "aspas"`;
  assert.strictEqual(ctx.escHtml('<b>&'), '&lt;b&gt;&amp;');
  const arg = ctx.jsArg(ruim);
  assert.ok(!/["<>]/.test(arg), arg);
  // O navegador desfaz as entidades do atributo antes de rodar o JS
  const js = arg.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.strictEqual(JSON.parse(js), ruim);
});

test('editor de repertório lê a lista da memória, não da tela', () => {
  vm.runInContext("editRep = { id: 'r1', musicas: [{ id: 'a' }, { id: 'b' }] }", ctx);
  assert.deepStrictEqual(paraJS(ctx.getSelectedIds()), ['a', 'b']);
  vm.runInContext('editRep = null', ctx);
  assert.deepStrictEqual(paraJS(ctx.getSelectedIds()), []);
});

test('remover do repertório nunca grava lista vazia por engano', async () => {
  const puts = [];
  vm.runInContext("editRep = { id: 'r1', musicas: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }", ctx);
  ctx.__puts = puts;
  vm.runInContext(`api.put = async (url, d) => { __puts.push(JSON.parse(JSON.stringify(d))); return { ok: true }; };
    api.get = async () => [{ id: 'r1', musicas: [{ id: 'a' }, { id: 'c' }] }];
    refreshEditRepLists = async () => {};`, ctx);
  await ctx.removerDaLista('b');
  await ctx.removerDaLista('nao-esta-na-lista');
  assert.deepStrictEqual(puts, [{ musicas: ['a', 'c'] }]);
  assert.deepStrictEqual(paraJS(ctx.getSelectedIds()), ['a', 'c']);
});

test('fila offline soma alterações do mesmo item em vez de trocar', async () => {
  const fila = [];
  ctx.idbGetAll = async () => fila.slice();
  ctx.idbDelete = async (_, qid) => { fila.splice(fila.findIndex(i => i.qid === qid), 1); };
  ctx.idbAdd = async (_, item) => { fila.push({ ...item, qid: fila.length + 1 }); };
  await ctx.enqueueWrite('PUT', '/api/repertorios/r1', { musicas: ['a', 'b'] });
  await ctx.enqueueWrite('PUT', '/api/repertorios/r1', { nome: 'Show' });
  await ctx.enqueueWrite('PUT', '/api/repertorios/r2', { nome: 'Outro' });
  assert.deepStrictEqual(paraJS(fila.map(i => i.body)), [{ musicas: ['a', 'b'], nome: 'Show' }, { nome: 'Outro' }]);
});

test('fila offline cancela POST+DELETE da mesma música criada offline', async () => {
  const fila = [];
  ctx.idbGetAll = async () => fila.slice();
  ctx.idbDelete = async (_, qid) => {
    const idx = fila.findIndex(i => i.qid === qid);
    if (idx !== -1) fila.splice(idx, 1);
  };
  ctx.idbAdd = async (_, item) => { fila.push({ ...item, qid: fila.length + 1 }); };
  await ctx.enqueueWrite('POST', '/api/musicas', { id: 'm1', titulo: 'Teste' });
  await ctx.enqueueWrite('PUT', '/api/musicas/m1', { tom: 'A' });
  await ctx.enqueueWrite('DELETE', '/api/musicas/m1', null);
  assert.deepStrictEqual(paraJS(fila), []);
});

test('criar música offline mantém tags como array no cache local', async () => {
  const cache = {};
  const fila = [];
  ctx.idbGet = async (_, k) => cache[k];
  ctx.idbPut = async (_, k, v) => { cache[k] = v; };
  ctx.idbGetAll = async () => fila.slice();
  ctx.idbAdd = async (_, item) => { fila.push({ ...item, qid: fila.length + 1 }); };
  ctx.localStorage = { getItem: () => 'senha', setItem() {}, removeItem() {} };
  ctx.crypto = { randomUUID: () => '12345678-0000-0000-0000-000000000000' };
  const r = await ctx._postOffline('/api/musicas', { titulo: 'Aquarela', artista: 'Toquinho', tom: 'G', tags: ['MPB', 'Samba'] });
  assert.strictEqual(r.offline, true);
  assert.deepStrictEqual(paraJS(cache['/api/musicas'].data[0].tags), ['MPB', 'Samba']);
});

test('transposição respeita bemóis e transpõe acordes complexos com baixo', () => {
  assert.strictEqual(ctx.jsUsarBemol('F'), true);
  assert.strictEqual(ctx.jsUsarBemol('Dm'), true);
  assert.strictEqual(ctx.jsUsarBemol('G'), false);
  assert.strictEqual(ctx.jsTomAposSt('G', 3), 'Bb');
  assert.strictEqual(ctx.jsTranspoeAcorde('A', 1, true), 'Bb');
  assert.strictEqual(ctx.jsTranspoeLinha('Bm7(5-)/F   D7(9)/A', 2, false), 'C#m7(5-)/G  E7(9)/B');
});

test('teclaPedal normaliza teclas de iPhone, Spacebar, code e keyCode', () => {
  assert.strictEqual(ctx.teclaPedal({ key: 'UIKeyInputDownArrow' }), 'ArrowDown');
  assert.strictEqual(ctx.teclaPedal({ key: 'UIKeyInputPageUp' }), 'PageUp');
  assert.strictEqual(ctx.teclaPedal({ key: 'Spacebar' }), ' ');
  assert.strictEqual(ctx.teclaPedal({ key: 'Unidentified', code: 'PageDown' }), 'PageDown');
  assert.strictEqual(ctx.teclaPedal({ key: '', keyCode: 39 }), 'ArrowRight');
});

test('diagramas de cavaquinho (D-G-B-D) são matematicamente válidos para todas as 12 tonalidades', () => {
  const quals = vm.runInContext('CAVACO_QUALIDADES', ctx);
  const notas = vm.runInContext('JS_NOTAS', ctx);
  for (const raiz of notas) {
    for (const [q, formula] of Object.entries(quals)) {
      const shape = ctx.buscarShapeCavaquinho(raiz + q);
      assert.ok(shape, `shape faltando para ${raiz + q}`);
      const perm = new Set(formula.intervalos.map(iv => (shape.rootIdx + iv) % 12));
      const produzidas = paraJS(ctx.notasDoShapeCavaco(shape.frets));
      for (const n of produzidas) assert.ok(perm.has(n), `nota inválida em ${raiz + q}: ${shape.frets}`);
      for (const ob of formula.obrigatorias) {
        assert.ok(produzidas.includes((shape.rootIdx + ob) % 12), `nota obrigatória faltando em ${raiz + q}`);
      }
    }
  }
  const svg = ctx.renderDiagramaCavacoSvg('G7');
  assert.ok(svg.includes('<svg') && svg.includes('G7'));
});

test('busca e ordenação local em memória', () => {
  const lista = [
    { id: '1', titulo: 'Zamba', artista: 'Beta', tom: 'Dm', favorito: false, tags: ['Samba'], atualizado_em: '2026-01-01' },
    { id: '2', titulo: 'Água', artista: 'Alfa', tom: 'C', favorito: true, tags: ['Choro'], atualizado_em: '2026-02-01' },
  ];
  assert.deepStrictEqual(paraJS(ctx.filtrarEOrdenarMusicas(lista, { q: 'agua' })).map(m => m.id), ['2']);
  assert.deepStrictEqual(paraJS(ctx.filtrarEOrdenarMusicas(lista, { favOnly: true })).map(m => m.id), ['2']);
  assert.deepStrictEqual(paraJS(ctx.filtrarEOrdenarMusicas(lista, { tom: 'Dm' })).map(m => m.id), ['1']);
  assert.deepStrictEqual(paraJS(ctx.filtrarEOrdenarMusicas(lista, { sort: 'recentes' })).map(m => m.id), ['2', '1']);
  assert.deepStrictEqual(paraJS(ctx.filtrarEOrdenarMusicas(lista, { sort: 'artista' })).map(m => m.id), ['2', '1']);
});
