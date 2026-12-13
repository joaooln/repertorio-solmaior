// Utilitários musicais (CHORD_TOKEN_RE, transposição, parse/render de cifras) ficam em static/chords.js
// Diagramas de cavaquinho ficam em static/cavaquinho.js

// ══════════════════════════════════════════════════════════════════════
// OFFLINE / SYNC
// ══════════════════════════════════════════════════════════════════════
let _isOnline = navigator.onLine;

function updateOnlineUI() {
  _isOnline = navigator.onLine;
  const banner = document.getElementById('offline-banner');
  const dot    = document.getElementById('conn-dot');
  const text   = document.getElementById('conn-text');
  if (banner) banner.style.display = _isOnline ? 'none' : 'flex';
  if (dot)  dot.className  = 'conn-dot' + (_isOnline ? '' : ' off');
  if (text) text.textContent = _isOnline ? 'Online · sincronizado' : 'Offline — cache local';
  if (_isOnline) syncPendingWrites();
}

window.addEventListener('online',  updateOnlineUI);
window.addEventListener('offline', updateOnlineUI);

// Atualiza badge com contagem de escritas pendentes
async function refreshPendingBadge() {
  const items = await idbGetAll('pending');
  const badge = document.getElementById('pending-badge');
  if (!badge) return;
  if (items.length > 0) {
    badge.style.display = 'inline';
    badge.textContent = `${items.length} alteração${items.length !== 1 ? 'ões' : ''} pendente${items.length !== 1 ? 's' : ''}`;
  } else {
    badge.style.display = 'none';
  }
}

// Executa todas as escritas enfileiradas em ordem
let _isSyncing = false;
async function syncPendingWrites() {
  if (_isSyncing) return;
  _isSyncing = true;
  try {
    const items = await idbGetAll('pending');
    if (!items.length) return;

    toast(`🔄 Sincronizando ${items.length} alteração${items.length!==1?'ões':''}...`, 'warn');
    let ok = 0, fail = 0, descartadas = 0, primeiroErro = '';

  for (const item of items) {
    try {
      const opts = { 
        method: item.method, 
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Password': localStorage.getItem('adminPassword') || ''
        } 
      };
      if (item.body) opts.body = JSON.stringify(item.body);
      let r = await fetch(item.url, opts);
      if (r.status === 401) {
        localStorage.removeItem('adminPassword');
        const pw = await pedirSenhaAdmin('Senha de administrador necessária para sincronizar alterações pendentes:');
        if (pw) {
          localStorage.setItem('adminPassword', pw);
          opts.headers['X-Admin-Password'] = pw;
          r = await fetch(item.url, opts);
        }
      }
      if (r.status === 404 && item.method !== 'POST') {
        // O item foi apagado no servidor: a alteração nunca vai poder ser aplicada
        await idbDelete('pending', item.qid);
        descartadas++;
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await idbDelete('pending', item.qid);
      ok++;
    } catch (e) {
      console.warn('Sync falhou para', item.url, e);
      if (!primeiroErro) primeiroErro = `${descreverPendente(item)}: ${e.message}`;
      fail++;
    }
  }

  await refreshPendingBadge();
  const extra = descartadas ? ` · ${descartadas} ignorada${descartadas!==1?'s':''} (item já apagado)` : '';
  if (fail === 0) {
    toast(`✅ ${ok} alteração${ok!==1?'ões':''} sincronizada${ok!==1?'s':''}!${extra}`);
  } else {
    toast(`⚠️ ${ok} sincronizadas, ${fail} com erro — ${primeiroErro}. Continuam na fila.${extra}`, 'warn');
  }

  // Atualiza a página com dados frescos do servidor
  invalidarCacheMusicasMem();
  if (currentPage === 'musicas') renderMusicas(true);
  else if (currentPage === 'repertorios') renderRepertorios();
  } finally {
    _isSyncing = false;
  }
}

function descreverPendente(item) {
  const acao = { POST: 'criar', PUT: 'alterar', DELETE: 'apagar' }[item.method] || item.method;
  const alvo = item.url.includes('/repertorios') ? 'repertório' : 'música';
  const nome = item.body?.titulo || item.body?.nome;
  return `${acao} ${alvo}${nome ? ` “${nome}”` : ''}`;
}

// Enfileira uma escrita para sync posterior
async function enqueueWrite(method, url, body) {
  const all = await idbGetAll('pending');
  // Coalesce: PUT pendente para a mesma URL é somado ao novo (campos novos vencem, os outros ficam)
  if (method === 'PUT') {
    const dup = all.find(i => i.method === 'PUT' && i.url === url);
    if (dup) {
      body = { ...dup.body, ...body };
      await idbDelete('pending', dup.qid);
    }
  } else if (method === 'DELETE') {
    const idMatch = url.match(/^\/api\/(musicas|repertorios)\/([^/]+)$/);
    for (const p of all) {
      if (p.url === url && p.method === 'PUT') await idbDelete('pending', p.qid);
    }
    if (idMatch) {
      const postUrl = `/api/${idMatch[1]}`;
      const criadoOffline = all.find(i => i.method === 'POST' && i.url === postUrl && i.body?.id === idMatch[2]);
      if (criadoOffline) {
        await idbDelete('pending', criadoOffline.qid);
        await refreshPendingBadge();
        return;
      }
    }
  }
  await idbAdd('pending', { method, url, body, ts: Date.now() });
  await refreshPendingBadge();
}

// ══════════════════════════════════════════════════════════════════════
// API — offline-aware + modal de senha mascarado
// ══════════════════════════════════════════════════════════════════════
const CACHEABLE = ['/api/musicas', '/api/repertorios', '/api/stats'];

function isCacheable(url) {
  return CACHEABLE.some(p => url === p || url.startsWith(p + '?') || url.startsWith(p + '/'));
}

function normalizarMusicaLocal(m) {
  if (!m) return m;
  let tags = m.tags;
  if (typeof tags === 'string') {
    try { tags = JSON.parse(tags || '[]'); } catch { tags = []; }
  }
  return { ...m, tags: Array.isArray(tags) ? tags : [] };
}

function pedirSenhaAdmin(mensagem) {
  if (typeof document === 'undefined' || !document.body || typeof document.body.insertAdjacentHTML !== 'function') {
    return Promise.resolve(typeof prompt === 'function' ? prompt(mensagem) : null);
  }
  return new Promise(resolve => {
    document.getElementById('pw-modal-root')?.remove();
    document.body.insertAdjacentHTML('beforeend', `
      <div class="overlay pw-overlay" id="pw-modal-root">
        <div class="modal modal-sm" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h3 class="modal-title">🔒 Senha de Administrador</h3>
            <button class="close-btn" id="pw-close-btn" type="button">×</button>
          </div>
          <p style="color:var(--text-dim);font-size:14px;margin-bottom:16px">${escHtml(mensagem)}</p>
          <div class="form-group">
            <input id="admin-pw-input" type="password" autocomplete="current-password" placeholder="Digite a senha...">
          </div>
          <div class="modal-footer">
            <button class="btn btn-ghost" id="pw-cancel-btn" type="button">Cancelar</button>
            <button class="btn btn-primary" id="pw-ok-btn" type="button">Confirmar</button>
          </div>
        </div>
      </div>`);
    const root = document.getElementById('pw-modal-root');
    const inp = document.getElementById('admin-pw-input');
    const concluir = val => {
      root?.remove();
      if (typeof garantirFocoPedal === 'function' && document.getElementById('ap-root')) garantirFocoPedal();
      resolve(val || null);
    };
    document.getElementById('pw-ok-btn').onclick = () => concluir(inp.value);
    document.getElementById('pw-cancel-btn').onclick = () => concluir(null);
    document.getElementById('pw-close-btn').onclick = () => concluir(null);
    root.addEventListener('click', e => { if (e.target === root) concluir(null); });
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); concluir(inp.value); }
      else if (e.key === 'Escape') { e.stopPropagation(); concluir(null); }
    });
    inp.focus();
  });
}

async function checkOfflineAuth() {
  if (!localStorage.getItem('adminPassword')) {
    const pw = await pedirSenhaAdmin('Senha de administrador necessária para realizar alterações:');
    if (!pw) throw new Error('Senha de administrador não fornecida');
    localStorage.setItem('adminPassword', pw);
  }
}

async function fetchWithAuth(url, method, bodyObj) {
  let pw = localStorage.getItem('adminPassword');
  if (!pw) {
    pw = await pedirSenhaAdmin('Senha de administrador necessária para realizar alterações:');
    if (!pw) {
      return {
        ok: false,
        status: 401,
        json: async () => ({ erro: 'Senha de administrador não fornecida' })
      };
    }
    localStorage.setItem('adminPassword', pw);
  }

  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Password': pw
    }
  };
  if (bodyObj) opts.body = JSON.stringify(bodyObj);

  let r = await fetch(url, opts);
  if (r.status === 401) {
    localStorage.removeItem('adminPassword');
    const newPw = await pedirSenhaAdmin('Senha de administrador incorreta. Digite novamente:');
    if (newPw) {
      localStorage.setItem('adminPassword', newPw);
      opts.headers['X-Admin-Password'] = newPw;
      r = await fetch(url, opts);
    } else {
      return {
        ok: false,
        status: 401,
        json: async () => ({ erro: 'Senha de administrador incorreta' })
      };
    }
  }
  return r;
}

async function _postOffline(url, d) {
  await checkOfflineAuth();
  if (url.includes('/importar')) throw new Error('Importação requer conexão com a internet');

  if (url === '/api/musicas' || url === '/api/repertorios') {
    const clientId = d.id || crypto.randomUUID().slice(0, 8);
    d.id = clientId;

    if (url === '/api/musicas') {
      const tagsArr = Array.isArray(d.tags) ? d.tags : [];
      const newSong = {
        id: clientId,
        titulo: d.titulo,
        artista: d.artista,
        tom: d.tom || 'C',
        tom_original: d.tom_original || d.tom || 'C',
        cifra_json: JSON.stringify(d.cifra_tradicional || []),
        tabela_json: JSON.stringify(d.tabela || []),
        tags: tagsArr,
        cifra_tradicional: d.cifra_tradicional || [],
        tabela: d.tabela || [],
        bpm: d.bpm ?? null,
        duracao_min: d.duracao_min ?? null,
        notas: d.notas || '',
        favorito: !!d.favorito,
        criado_em: new Date().toISOString(),
        atualizado_em: new Date().toISOString()
      };

      let listCache = await idbGet('api_cache', '/api/musicas');
      if (!listCache) listCache = { data: [], ts: Date.now() };
      listCache.data.push(newSong);
      await idbPut('api_cache', '/api/musicas', listCache);
      await idbPut('api_cache', `/api/musicas/${clientId}`, { data: newSong, ts: Date.now() });
    } else {
      const newRep = {
        id: clientId,
        nome: d.nome,
        musicas: [],
        criado_em: new Date().toISOString(),
        atualizado_em: new Date().toISOString()
      };
      let listCache = await idbGet('api_cache', '/api/repertorios');
      if (!listCache) listCache = { data: [], ts: Date.now() };
      listCache.data.push(newRep);
      await idbPut('api_cache', '/api/repertorios', listCache);
      await idbPut('api_cache', `/api/repertorios/${clientId}`, { data: newRep, ts: Date.now() });
    }

    await enqueueWrite('POST', url, d);
    invalidarCacheMusicasMem();
    return { ok: true, id: clientId, offline: true };
  }

  const dupMatch = url.match(/^\/api\/repertorios\/([^/]+)\/duplicar$/);
  if (dupMatch) {
    const clientId = d?.id || crypto.randomUUID().slice(0, 8);
    const body = { ...(d || {}), id: clientId };
    let rListCache = await idbGet('api_cache', '/api/repertorios');
    if (rListCache && rListCache.data) {
      const orig = rListCache.data.find(r => r.id === dupMatch[1]);
      if (orig) {
        const novoNome = body.nome || `${orig.nome} (cópia)`;
        body.nome = novoNome;
        const clone = { ...orig, id: clientId, nome: novoNome, musicas: [...(orig.musicas || [])], criado_em: new Date().toISOString(), atualizado_em: new Date().toISOString() };
        rListCache.data.push(clone);
        await idbPut('api_cache', '/api/repertorios', rListCache);
      }
    }
    await enqueueWrite('POST', url, body);
    return { ok: true, id: clientId, offline: true };
  }

  await enqueueWrite('POST', url, d);
  return { ok: true, offline: true };
}

async function _putOffline(url, d) {
  await checkOfflineAuth();
  const mListCache = await idbGet('api_cache', '/api/musicas');
  if (mListCache) {
    const idMatch = url.match(/\/api\/musicas\/([^/]+)$/);
    if (idMatch) {
      const patch = { ...d };
      if (d.cifra_tradicional) patch.cifra_json = JSON.stringify(d.cifra_tradicional);
      if (d.tabela) patch.tabela_json = JSON.stringify(d.tabela);
      mListCache.data = mListCache.data.map(m => m.id === idMatch[1] ? normalizarMusicaLocal({ ...m, ...patch }) : m);
      await idbPut('api_cache', '/api/musicas', mListCache);

      const detailCache = await idbGet('api_cache', url);
      if (detailCache) {
        detailCache.data = normalizarMusicaLocal({ ...detailCache.data, ...patch });
        await idbPut('api_cache', url, detailCache);
      }
    }
  }

  const rListCache = await idbGet('api_cache', '/api/repertorios');
  if (rListCache) {
    const idMatch = url.match(/\/api\/repertorios\/([^/]+)$/);
    if (idMatch) {
      let resolvedSongs = [];
      if (d.musicas && mListCache && mListCache.data) {
        resolvedSongs = d.musicas.map(id => mListCache.data.find(m => m.id === id)).filter(Boolean);
      }
      rListCache.data = rListCache.data.map(r => {
        if (r.id === idMatch[1]) {
          const updated = { ...r };
          if (d.nome !== undefined) updated.nome = d.nome;
          if (d.musicas !== undefined) updated.musicas = resolvedSongs;
          return updated;
        }
        return r;
      });
      await idbPut('api_cache', '/api/repertorios', rListCache);
    }
  }

  await enqueueWrite('PUT', url, d);
  invalidarCacheMusicasMem();
  return { ok: true, offline: true };
}

async function _delOffline(url) {
  await checkOfflineAuth();
  const mListCache = await idbGet('api_cache', '/api/musicas');
  if (mListCache) {
    const idMatch = url.match(/\/api\/musicas\/([^/]+)$/);
    if (idMatch) {
      mListCache.data = mListCache.data.filter(m => m.id !== idMatch[1]);
      await idbPut('api_cache', '/api/musicas', mListCache);
      await idbDelete('api_cache', url);
    }
  }

  const rListCache = await idbGet('api_cache', '/api/repertorios');
  if (rListCache) {
    const idMatch = url.match(/\/api\/repertorios\/([^/]+)$/);
    if (idMatch) {
      rListCache.data = rListCache.data.filter(r => r.id !== idMatch[1]);
      await idbPut('api_cache', '/api/repertorios', rListCache);
      await idbDelete('api_cache', url);
    }
  }

  await enqueueWrite('DELETE', url, null);
  invalidarCacheMusicasMem();
  return { ok: true, offline: true };
}

const api = {
  async get(url) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      let data = await r.json();
      if (url === '/api/musicas' && Array.isArray(data)) data = data.map(normalizarMusicaLocal);
      if (isCacheable(url)) await idbPut('api_cache', url, { data, ts: Date.now() });
      return data;
    } catch (e) {
      const cached = await idbGet('api_cache', url);
      if (cached) {
        if (url === '/api/musicas' && Array.isArray(cached.data)) return cached.data.map(normalizarMusicaLocal);
        return cached.data;
      }

      if (url.startsWith('/api/musicas')) {
        const idMatch = url.match(/^\/api\/musicas\/([^/?]+)$/);
        if (idMatch) {
          const list = await idbGet('api_cache', '/api/musicas');
          if (list) {
            const found = list.data.find(m => m.id === idMatch[1]);
            if (found) {
              const norm = normalizarMusicaLocal(found);
              norm.cifra_tradicional = norm.cifra_tradicional || JSON.parse(norm.cifra_json || '[]');
              norm.tabela = norm.tabela || JSON.parse(norm.tabela_json || '[]');
              return norm;
            }
          }
        } else {
          const listCache = await idbGet('api_cache', '/api/musicas');
          if (listCache && listCache.data) {
            let list = listCache.data.map(normalizarMusicaLocal);
            const urlObj = new URL(url, window.location.origin);
            const q = urlObj.searchParams.get('q');
            const favorito = urlObj.searchParams.get('favorito');
            const tom = urlObj.searchParams.get('tom');
            const tag = urlObj.searchParams.get('tag');

            if (q) {
              const query = removeAccents(q).toLowerCase();
              list = list.filter(m =>
                removeAccents(m.titulo || '').toLowerCase().includes(query) ||
                removeAccents(m.artista || '').toLowerCase().includes(query) ||
                removeAccents(m.tom || '').toLowerCase().includes(query)
              );
            }
            if (favorito === '1') list = list.filter(m => m.favorito);
            if (tom) list = list.filter(m => m.tom === tom);
            if (tag) list = list.filter(m => (m.tags || []).includes(tag));

            list.sort((a, b) => (a.titulo || '').localeCompare(b.titulo || '', 'pt-BR'));
            return list;
          }
        }
      }
      throw e;
    }
  },

  async post(url, d) {
    if (!navigator.onLine) return _postOffline(url, d);
    try {
      const r = await fetchWithAuth(url, 'POST', d);
      if (!r.ok) {
        const errData = await r.json().catch(() => ({}));
        return { erro: errData.erro || `Erro HTTP ${r.status}` };
      }
      invalidarCacheMusicasMem();
      return r.json();
    } catch (e) {
      // Rede instável (navigator.onLine true, mas fetch falhou): cai no fluxo offline
      if (!url.includes('/importar') && !url.includes('/limpar') && !url.includes('/restaurar') && !url.includes('/juntar')) {
        return _postOffline(url, d);
      }
      throw e;
    }
  },

  async put(url, d) {
    if (!navigator.onLine) return _putOffline(url, d);
    try {
      const r = await fetchWithAuth(url, 'PUT', d);
      if (!r.ok) {
        const errData = await r.json().catch(() => ({}));
        return { erro: errData.erro || `Erro HTTP ${r.status}` };
      }
      invalidarCacheMusicasMem();
      return r.json();
    } catch (e) {
      return _putOffline(url, d);
    }
  },

  async del(url) {
    if (!navigator.onLine) return _delOffline(url);
    try {
      const r = await fetchWithAuth(url, 'DELETE', null);
      if (!r.ok) {
        const errData = await r.json().catch(() => ({}));
        return { erro: errData.erro || `Erro HTTP ${r.status}` };
      }
      invalidarCacheMusicasMem();
      return r.json();
    } catch (e) {
      return _delOffline(url);
    }
  },
};

// ══════════════════════════════════════════════════════════════════════
// UTILS
// ══════════════════════════════════════════════════════════════════════
function toast(msg, type='ok') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast show' + (type === 'err' ? ' toast-err' : type === 'warn' ? ' toast-warn' : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 3500);
}

function loading(msg='Carregando...') {
  document.body.insertAdjacentHTML('beforeend',
    `<div class="loading-overlay" id="loading">
       <div class="spin"></div>
       <div class="loading-msg">${msg}</div>
     </div>`);
}
function unload() { document.getElementById('loading')?.remove(); }

let _modalGuard = null;

function requestCloseModal() {
  if (_modalGuard && !_modalGuard()) return;
  closeModal();
}

function closeModal() {
  _modalGuard = null;
  const modal = document.getElementById('modal-root');
  if (modal) {
    modal.removeAttribute('id');
    modal.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    modal.style.opacity = '0';
    setTimeout(() => modal.remove(), 300);
  }
}

function modal(html, size='modal-md') {
  closeModal();
  document.body.insertAdjacentHTML('beforeend',
    `<div class="overlay" id="modal-root" onclick="if(event.target===this)requestCloseModal()">
       <div class="modal ${size}">${html}</div>
     </div>`);
}

// Fecha modal com a tecla Escape
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('modal-root') && !document.getElementById('ap-root')) {
    requestCloseModal();
  }
});

let pendingConfirmCallback = null;

function confirm_del(msg, cb) {
  pendingConfirmCallback = cb;
  modal(`
    <div class="modal-header"><h3 class="modal-title">Confirmar</h3></div>
    <p style="color:var(--text-dim);font-size:15px;margin-bottom:32px">${msg}</p>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-danger" onclick="closeModal(); if(pendingConfirmCallback) pendingConfirmCallback();">Excluir Definitivamente</button>
    </div>`, 'modal-sm');
}

// ══════════════════════════════════════════════════════════════════════
// NAVEGAÇÃO
// ══════════════════════════════════════════════════════════════════════
let currentPage = '';
function page(p) {
  currentPage = p;
  
  // Atualiza sidebar desktop
  document.querySelectorAll('.nav-item').forEach(e=>e.classList.remove('active'));
  const navEl = document.getElementById('nav-'+p);
  if (navEl) navEl.classList.add('active');
  
  // Atualiza bottom nav mobile
  document.querySelectorAll('.bottom-nav-item').forEach(e=>e.classList.remove('active'));
  const mNavEl = document.getElementById('m-nav-'+p);
  if (mNavEl) mNavEl.classList.add('active');

  if(p==='musicas') renderMusicas();
  else if(p==='repertorios') renderRepertorios();
  else renderStats();
}

// ══════════════════════════════════════════════════════════════════════
// MÚSICAS
// ══════════════════════════════════════════════════════════════════════
let mFilter = '';
let mFavOnly = false;
let mTagFilter = '';
let mTomFilter = '';
let mSort = localStorage.getItem('sm-sort') || 'titulo';
let allMusicas = [];
let _musicasMem = null;
let _searchTimer = null;

function invalidarCacheMusicasMem() {
  _musicasMem = null;
}

async function carregarMusicasMem(forcar = false) {
  if (!forcar && Array.isArray(_musicasMem)) return _musicasMem;
  const lista = await api.get('/api/musicas');
  _musicasMem = Array.isArray(lista) ? lista.map(normalizarMusicaLocal) : [];
  return _musicasMem;
}

function filtrarEOrdenarMusicas(lista, { q = '', favOnly = false, tom = '', tag = '', sort = 'titulo' } = {}) {
  let res = lista.slice();
  if (q) {
    const qNorm = removeAccents(q).toLowerCase();
    res = res.filter(m =>
      removeAccents(m.titulo || '').toLowerCase().includes(qNorm) ||
      removeAccents(m.artista || '').toLowerCase().includes(qNorm) ||
      removeAccents(m.tom || '').toLowerCase().includes(qNorm)
    );
  }
  if (favOnly) res = res.filter(m => m.favorito);
  if (tom) res = res.filter(m => m.tom === tom);
  if (tag) res = res.filter(m => (m.tags || []).includes(tag));

  if (sort === 'artista') {
    res.sort((a, b) => (a.artista || '').localeCompare(b.artista || '', 'pt-BR') || (a.titulo || '').localeCompare(b.titulo || '', 'pt-BR'));
  } else if (sort === 'tom') {
    res.sort((a, b) => (a.tom || '').localeCompare(b.tom || '', 'pt-BR') || (a.titulo || '').localeCompare(b.titulo || '', 'pt-BR'));
  } else if (sort === 'recentes') {
    res.sort((a, b) => (b.atualizado_em || '').localeCompare(a.atualizado_em || ''));
  } else {
    res.sort((a, b) => (a.titulo || '').localeCompare(b.titulo || '', 'pt-BR'));
  }
  return res;
}

function onSearchInput(val) {
  mFilter = val;
  clearTimeout(_searchTimer);
  _searchTimer = setTimeout(() => renderMusicas(false), 60);
}

function setMusicasSort(val) {
  mSort = val;
  localStorage.setItem('sm-sort', val);
  renderMusicas(false);
}

async function renderMusicas(forcarReload = false) {
  const counts = await carregarMusicasMem(forcarReload);
  allMusicas = filtrarEOrdenarMusicas(counts, {
    q: mFilter, favOnly: mFavOnly, tom: mTomFilter, tag: mTagFilter, sort: mSort
  });

  const allTags = [...new Set(counts.flatMap(m => m.tags || []))].sort();
  const favCount = counts.filter(m => m.favorito).length;
  const noFilter = !mFavOnly && !mTagFilter;

  // Update sidebar count
  const nc = document.getElementById('nav-count-musicas');
  if (nc) nc.textContent = counts.length;

  const inputEl = document.getElementById('search-input');

  // Se o input de busca já está no DOM, fazemos uma atualização parcial
  // para evitar recriar o elemento de busca e perder o foco/seleção.
  if (inputEl) {
    const pageSubEl = document.querySelector('.page-title-block .page-sub');
    if (pageSubEl) {
      pageSubEl.textContent = `${counts.length} cifras na biblioteca · ${favCount} favoritas`;
    }

    if (inputEl.value !== mFilter) {
      inputEl.value = mFilter;
    }

    const selectEl = document.getElementById('filter-tom');
    if (selectEl && selectEl.value !== mTomFilter) {
      selectEl.value = mTomFilter;
    }

    const sortEl = document.getElementById('filter-sort');
    if (sortEl && sortEl.value !== mSort) {
      sortEl.value = mSort;
    }

    const chiprowEl = document.querySelector('.chiprow');
    if (chiprowEl) {
      chiprowEl.innerHTML = `
        <button class="chip ${noFilter?'on':''}" onclick="mFavOnly=false;mTagFilter='';renderMusicas(false)">Todas <span class="chip-count">${counts.length}</span></button>
        <button class="chip ${mFavOnly?'on':''}" onclick="mFavOnly=!mFavOnly;mTagFilter='';renderMusicas(false)">★ Favoritas <span class="chip-count">${favCount}</span></button>
        ${allTags.length ? `<span style="width:1px;height:16px;background:var(--line);margin:0 4px;display:inline-block"></span>` : ''}
        ${allTags.map(t => {
          const n = counts.filter(m=>(m.tags||[]).includes(t)).length;
          return `<button class="chip ${mTagFilter===t?'on':''}" onclick="mTagFilter=mTagFilter===${jsArg(t)}?'':${jsArg(t)};mFavOnly=false;renderMusicas(false)">${escHtml(t)} <span class="chip-count">${n}</span></button>`;
        }).join('')}
      `;
    }

    const songlistEl = document.querySelector('.songlist');
    if (songlistEl) {
      songlistEl.innerHTML = _renderSonglistInner(allMusicas);
    }
    atualizarAvisoDuplicadas(counts);
    return;
  }

  // Renderização inicial completa
  document.getElementById('app-main').innerHTML = `
    <div class="page-bar">
      <div class="page-title-block">
        <div class="page-title">Banco de <em>músicas</em></div>
        <div class="page-sub">${counts.length} cifras na biblioteca · ${favCount} favoritas</div>
      </div>
      <div class="page-actions">
        <button class="btn btn-ghost btn-sm" onclick="openImport()">✦ Importar via link</button>
        <button class="btn btn-ghost btn-sm" onclick="openImportPDF()">📄 Importar PDF (Moises)</button>
        <button class="btn btn-ghost btn-sm" onclick="openImportLote()">Importar em lote</button>
        <button class="btn btn-ghost btn-sm" onclick="openBackup()">Backup</button>
        <button class="btn btn-primary" onclick="openAddManual()">+ Nova música</button>
      </div>
    </div>

    <div class="page-body">
      <div class="searchrow">
        <div class="search">
          <span class="search-ico">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          </span>
          <input placeholder="Buscar por título, artista ou tom…" value="${escAttr(mFilter)}" oninput="onSearchInput(this.value)" id="search-input"/>
        </div>
        <select id="filter-tom" onchange="mTomFilter=this.value;renderMusicas(false)" style="width: 124px; flex: 0 0 auto; margin: 0; height: 44px; padding: 0 28px 0 12px; border-radius: 10px;">
          <option value="">Tom: Todos</option>
          ${['C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B',
             'Cm', 'C#m', 'Dm', 'D#m', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'A#m', 'Bbm', 'Bm']
             .map(t => `<option value="${t}" ${mTomFilter===t?'selected':''}>${t}</option>`).join('')}
        </select>
        <select id="filter-sort" onchange="setMusicasSort(this.value)" style="width: 144px; flex: 0 0 auto; margin: 0; height: 44px; padding: 0 28px 0 12px; border-radius: 10px;" title="Ordenar músicas">
          <option value="titulo" ${mSort==='titulo'?'selected':''}>Ordem: Título</option>
          <option value="artista" ${mSort==='artista'?'selected':''}>Ordem: Artista</option>
          <option value="tom" ${mSort==='tom'?'selected':''}>Ordem: Tom</option>
          <option value="recentes" ${mSort==='recentes'?'selected':''}>Ordem: Recentes</option>
        </select>
      </div>

      <div id="dup-aviso"></div>

      <div class="chiprow">
        <button class="chip ${noFilter?'on':''}" onclick="mFavOnly=false;mTagFilter='';renderMusicas(false)">Todas <span class="chip-count">${counts.length}</span></button>
        <button class="chip ${mFavOnly?'on':''}" onclick="mFavOnly=!mFavOnly;mTagFilter='';renderMusicas(false)">★ Favoritas <span class="chip-count">${favCount}</span></button>
        ${allTags.length ? `<span style="width:1px;height:16px;background:var(--line);margin:0 4px;display:inline-block"></span>` : ''}
        ${allTags.map(t => {
          const n = counts.filter(m=>(m.tags||[]).includes(t)).length;
          return `<button class="chip ${mTagFilter===t?'on':''}" onclick="mTagFilter=mTagFilter===${jsArg(t)}?'':${jsArg(t)};mFavOnly=false;renderMusicas(false)">${escHtml(t)} <span class="chip-count">${n}</span></button>`;
        }).join('')}
      </div>

      <div class="songlist">
        ${_renderSonglistInner(allMusicas)}
      </div>
    </div>`;
  atualizarAvisoDuplicadas(counts);
}

function _renderSonglistInner(lista) {
  const temFiltro = mFilter || mFavOnly || mTagFilter || mTomFilter;
  return `
    <div class="songlist-head">
      <div></div>
      <div>Título · Artista</div>
      <div>Estilos</div>
      <div>Tom</div>
      <div>BPM · Duração</div>
      <div></div>
    </div>
    ${lista.map(m => `
      <div class="songrow" onclick="openEdit('${m.id}')">
        <button class="song-fav ${m.favorito?'on':''}" onclick="event.stopPropagation();toggleFav('${m.id}',${!!m.favorito})">
          ${m.favorito ? '★' : '☆'}
        </button>
        <div>
          <div class="song-title">${escHtml(m.titulo)}</div>
          <div class="song-artist">${escHtml(m.artista)}</div>
        </div>
        <div class="song-tags">
          ${(m.tags||[]).map(t=>`<span class="song-tag">${escHtml(t)}</span>`).join('')}
        </div>
        <div class="song-tom">${escHtml(m.tom)}</div>
        <div class="song-meta">
          ${m.bpm ? `<span class="bpm">${m.bpm} bpm</span>` : ''}
          ${m.duracao_min ? `<span class="dur">${m.duracao_min}min</span>` : ''}
        </div>
        <div class="song-action">
          <button class="song-play" onclick="event.stopPropagation();openApresentacao('${m.id}')">▶</button>
        </div>
      </div>
    `).join('')}
    ${lista.length===0 ? `
      <div class="empty">
        <h3>${temFiltro ? 'Nenhuma música encontrada' : 'Biblioteca vazia'}</h3>
        <p>${temFiltro ? 'Tente outros termos ou limpe os filtros.' : 'Adicione cifras via link ou comece do zero.'}</p>
        ${!temFiltro ? `<button class="btn btn-primary" onclick="openImport()">✦ Importar via link</button>` : ''}
      </div>
    ` : ''}`;
}

// ── Duplicadas ─────────────────────────────────────────────────────────
function chaveTitulo(t) {
  return removeAccents(t || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function gruposDuplicadas(lista) {
  const grupos = {};
  for (const m of lista) (grupos[chaveTitulo(m.titulo)] ||= []).push(m);
  // A cópia mais completa (mais cifra, editada por último) vem primeiro e fica pré-selecionada
  return Object.values(grupos).filter(g => g.length > 1).map(g => g.sort((a, b) =>
    linhasCifra(b) - linhasCifra(a) || (b.atualizado_em || '').localeCompare(a.atualizado_em || '')));
}

function atualizarAvisoDuplicadas(lista) {
  const el = document.getElementById('dup-aviso');
  if (!el) return;
  const n = gruposDuplicadas(lista).length;
  el.innerHTML = n ? `
    <div class="warn-box dup-aviso">
      <span>⚠ ${n} música${n > 1 ? 's aparecem' : ' aparece'} mais de uma vez na biblioteca</span>
      <button class="tb-btn" onclick="openDuplicadas()">Revisar</button>
    </div>` : '';
}

function linhasCifra(m) {
  try { return (m.cifra_tradicional || JSON.parse(m.cifra_json || '[]')).length; } catch { return 0; }
}

async function openDuplicadas() {
  const grupos = gruposDuplicadas(await api.get('/api/musicas'));
  if (!grupos.length) { toast('✅ Nenhuma duplicada'); return; }
  const fmt = d => d ? new Date(d + 'Z').toLocaleDateString('pt-BR') : '—';
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">Músicas duplicadas</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="info-box">Escolha a cópia que fica. As outras são juntadas nela: ela assume o lugar delas nos repertórios e recebe a cifra ou grade que estiver faltando. Depois as cópias são apagadas. Um backup é feito antes.</div>
    <div class="dup-grupos">
      ${grupos.map((g, gi) => `
        <div class="dup-grupo" data-grupo="${gi}">
          ${g.map((m, i) => `
            <label class="dup-item">
              <input type="radio" name="dup-${gi}" value="${m.id}" ${i === 0 ? 'checked' : ''}>
              <div class="dup-info">
                <div class="song-title">${escHtml(m.titulo)}</div>
                <div class="backups-hint">${escHtml(m.artista)} · tom ${escHtml(m.tom)} · ${linhasCifra(m)} linhas de cifra · editada em ${fmt(m.atualizado_em)}</div>
              </div>
              <button class="tb-btn" onclick="event.preventDefault();closeModal();setTimeout(()=>openEdit('${m.id}'),320)">Abrir</button>
            </label>`).join('')}
          <div class="dup-acoes">
            <button class="btn btn-ghost btn-sm" onclick="this.closest('.dup-grupo').remove()">Não são iguais</button>
            <button class="btn btn-primary btn-sm" onclick="juntarDuplicadas(${gi}, this)">Manter a marcada e juntar</button>
          </div>
        </div>`).join('')}
    </div>`, 'modal-lg');
  window._gruposDup = grupos;
}

async function juntarDuplicadas(gi, btn) {
  const grupoEl = btn.closest('.dup-grupo');
  const manter = grupoEl.querySelector('input:checked').value;
  const ids = _gruposDup[gi].map(m => m.id).filter(id => id !== manter);
  btn.disabled = true;
  try {
    const r = await api.post(`/api/musicas/${manter}/juntar`, { ids });
    if (r.erro) throw new Error(r.erro);
    grupoEl.remove();
    toast(`✅ ${ids.length} cópia${ids.length > 1 ? 's juntadas' : ' juntada'}`);
    if (!document.querySelector('.dup-grupo')) closeModal();
    renderMusicas();
  } catch (e) { btn.disabled = false; toast('❌ ' + e.message, 'err'); }
}

async function toggleFav(id, current) {
  try {
    await api.put(`/api/musicas/${id}`, { favorito: !current });
    await renderMusicas();
  } catch(e) { toast('Erro ao alterar favorito', 'err'); }
}

// ── Importar via link ──────────────────────────────────────────────────
function openImport() {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">🔗 Importar via Link</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="info-box">
      Cole um link do <strong>Cifra Club</strong>, <strong>Cifras.com.br</strong> ou <strong>YouTube</strong>.<br>
      A inteligência artificial fará a extração/detecção dos acordes automaticamente.
    </div>
    <div class="form-group">
      <label>URL da Cifra ou Vídeo</label>
      <input id="imp-url" type="url" placeholder="https://www.cifraclub.com.br/... ou https://youtu.be/..." onkeydown="if(event.key==='Enter')doImport()">
    </div>
    <div id="imp-msg" style="font-size:13px;color:var(--text-dim);min-height:20px;margin-bottom:10px;"></div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-primary" id="btn-imp" onclick="doImport()">Importar</button>
    </div>`, 'modal-md');
  document.getElementById('imp-url').focus();
}

async function doImport(substituir = false) {
  const url = document.getElementById('imp-url').value.trim();
  if(!url) { toast('Cole uma URL', 'err'); return; }
  const btn = document.getElementById('btn-imp');
  const msg = document.getElementById('imp-msg');
  const isYt = /youtube\.com|youtu\.be/i.test(url);
  btn.disabled = true;
  btn.innerHTML = '<span class="spin spin-sm"></span> Importando...';
  if (isYt) {
    msg.innerHTML = '<span style="color:var(--accent)">🎬 Analisando áudio do YouTube e detectando acordes com IA... Isso pode levar alguns segundos.</span>';
  } else {
    msg.innerHTML = '<span style="color:var(--accent)">Consultando Inteligência Artificial... Isso pode levar alguns segundos.</span>';
  }
  try {
    const r = await api.post('/api/musicas/importar', {url, substituir});
    if(r.erro) throw new Error(r.erro);
    if(r.duplicada) {
      btn.disabled = false;
      btn.innerHTML = 'Importar';
      msg.innerHTML = `
        <div style="background:rgba(212,168,83,.1);border:1px solid rgba(212,168,83,.3);border-radius:8px;padding:10px 14px;font-size:13px;">
          <strong style="color:var(--accent)">⚠️ Música já existe na biblioteca:</strong><br>
          <span style="color:var(--text)">"${escHtml(r.titulo)}" — ${escHtml(r.artista)}</span><br>
          <div style="margin-top:8px;display:flex;gap:8px;">
            <button class="btn btn-ghost btn-sm" onclick="closeModal()">Cancelar</button>
            <button class="btn btn-primary btn-sm" onclick="doImport(true)">Substituir</button>
          </div>
        </div>`;
      return;
    }
    closeModal();
    toast(`✅ "${r.titulo}" importada com sucesso!`);
    mFilter = '';
    await renderMusicas();
    setTimeout(() => openEdit(r.id), 300);
  } catch(e) {
    msg.innerHTML = '<span style="color:var(--red)">❌ ' + e.message + '</span>';
    btn.disabled = false;
    btn.innerHTML = 'Tentar Novamente';
  }
}

// ── Importar em lote ───────────────────────────────────────────────────
function openImportLote() {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">📋 Importar em Lote</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="info-box">
      Cole um link por linha do <strong>Cifra Club</strong>, <strong>Cifras.com.br</strong> ou <strong>YouTube</strong>.<br>
      Cada cifra será importada automaticamente pela IA.
    </div>
    <div class="form-group">
      <label>URLs (uma por linha)</label>
      <textarea id="lote-urls" rows="6" placeholder="https://www.cifraclub.com.br/artista/musica-1/&#10;https://www.cifraclub.com.br/artista/musica-2/&#10;..." style="width:100%;resize:vertical;"></textarea>
    </div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:14px;cursor:pointer;font-size:13px;color:var(--text-dim);text-transform:none;letter-spacing:0;">
      <input type="checkbox" id="lote-substituir" style="width:16px;height:16px;cursor:pointer;">
      Substituir músicas já importadas
    </label>
    <div id="lote-progress" style="display:none;max-height:220px;overflow-y:auto;margin-bottom:10px;border:1px solid var(--line);border-radius:8px;padding:4px 8px;"></div>
    <div class="modal-footer">
      <button class="btn btn-ghost" id="btn-lote-cancel" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-primary" id="btn-lote-imp" onclick="doImportLote()">Importar Todas</button>
    </div>`, 'modal-md');
  document.getElementById('lote-urls').focus();
}

async function doImportLote() {
  const raw = document.getElementById('lote-urls').value;
  const urls = raw.split('\n').map(u => u.trim()).filter(u => u);
  if (!urls.length) { toast('Cole pelo menos uma URL', 'err'); return; }

  const substituir = document.getElementById('lote-substituir').checked;
  const btn = document.getElementById('btn-lote-imp');
  const cancelBtn = document.getElementById('btn-lote-cancel');
  const progress = document.getElementById('lote-progress');
  const textarea = document.getElementById('lote-urls');

  btn.disabled = true;
  cancelBtn.disabled = true;
  textarea.disabled = true;
  document.getElementById('lote-substituir').disabled = true;
  progress.style.display = 'block';
  progress.innerHTML = urls.map((url, i) => `
    <div style="display:flex;align-items:center;gap:8px;padding:7px 4px;border-bottom:1px solid var(--line);font-size:13px;">
      <span id="lote-icon-${i}" style="width:18px;text-align:center;flex-shrink:0;">⏳</span>
      <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-dim)" title="${escAttr(url)}">${escHtml(url)}</span>
      <span id="lote-status-${i}" style="color:var(--text-dim);white-space:nowrap;max-width:160px;overflow:hidden;text-overflow:ellipsis;flex-shrink:0;" title="">Aguardando...</span>
    </div>
  `).join('');

  let ok = 0, skip = 0, fail = 0;
  for (let i = 0; i < urls.length; i++) {
    const icon = document.getElementById(`lote-icon-${i}`);
    const status = document.getElementById(`lote-status-${i}`);
    icon.innerHTML = '<span class="spin spin-sm"></span>';
    status.style.color = 'var(--accent)';
    status.textContent = 'Importando...';
    try {
      const r = await api.post('/api/musicas/importar', {url: urls[i], substituir});
      if (r.erro) throw new Error(r.erro);
      if (r.duplicada) {
        icon.textContent = '⏭️';
        status.style.color = 'var(--text-dim)';
        status.title = `Já existe: ${r.titulo}`;
        status.textContent = `Já existe: ${r.titulo}`;
        skip++;
      } else {
        icon.textContent = '✅';
        status.style.color = 'var(--green)';
        status.title = r.titulo;
        status.textContent = r.titulo;
        ok++;
      }
    } catch(e) {
      icon.textContent = '❌';
      status.style.color = 'var(--red)';
      status.title = e.message;
      status.textContent = e.message.slice(0, 50);
      fail++;
    }
  }

  btn.textContent = 'Concluído';
  btn.disabled = false;
  btn.onclick = closeModal;
  cancelBtn.disabled = false;
  cancelBtn.textContent = 'Fechar';
  await renderMusicas();
  const partes = [];
  if (ok) partes.push(`${ok} importada${ok!==1?'s':''}`);
  if (skip) partes.push(`${skip} já existia${skip!==1?'m':''}`);
  if (fail) partes.push(`${fail} com erro`);
  toast(partes.join(', '), ok > 0 ? 'ok' : (skip > 0 ? 'ok' : 'err'));
}

// ── Importar PDF (Moises) ──────────────────────────────────────────────
let _filaImport = [];
let _filaTotal = 0;
let _biblioteca = [];

function normTxt(s) {
  return removeAccents(s || '').toLowerCase().trim();
}

function openImportPDF() {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">📄 Importar PDF do Moises</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="info-box">
      Use o PDF de <strong>acordes</strong> exportado pelo <strong>Moises</strong>.<br>
      Pode escolher vários de uma vez — cada música abre no editor para você revisar <strong>antes de salvar</strong>.
    </div>
    <div class="dropzone" id="pdf-drop" onclick="document.getElementById('pdf-input').click()"
         ondragover="event.preventDefault();this.classList.add('over')"
         ondragleave="this.classList.remove('over')"
         ondrop="event.preventDefault();this.classList.remove('over');lerPDFs(event.dataTransfer.files)">
      <input type="file" id="pdf-input" accept="application/pdf,.pdf" multiple hidden onchange="lerPDFs(this.files)">
      <div class="dropzone-ico">⬆</div>
      <div class="dropzone-t">Arraste os PDFs aqui ou <span>escolha os arquivos</span></div>
      <div class="dropzone-s">Arquivos “… chords.pdf” gerados pelo Moises.ai</div>
    </div>
    <div id="pdf-progress" class="import-progress" style="display:none"></div>
    <div class="modal-footer" id="pdf-footer">
      <button class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
    </div>`, 'modal-md');
}

function lerArquivoBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(file);
  });
}

async function lerPDFs(fileList) {
  const files = [...fileList].filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if (!files.length) { toast('Selecione arquivos PDF', 'err'); return; }
  const prog = document.getElementById('pdf-progress');
  document.getElementById('pdf-drop').style.display = 'none';
  prog.style.display = 'block';
  prog.innerHTML = files.map((f, i) => `
    <div class="import-row">
      <span class="import-ico" id="pdf-ico-${i}"><span class="spin spin-sm"></span></span>
      <span class="import-name" title="${escAttr(f.name)}">${escHtml(f.name)}</span>
      <span class="import-status" id="pdf-st-${i}">Lendo…</span>
    </div>`).join('');

  try { _biblioteca = await api.get('/api/musicas'); } catch(e) { _biblioteca = []; }

  const lidas = [];
  for (let i = 0; i < files.length; i++) {
    const ico = document.getElementById(`pdf-ico-${i}`);
    const st  = document.getElementById(`pdf-st-${i}`);
    try {
      const conteudo = await lerArquivoBase64(files[i]);
      const r = await api.post('/api/musicas/importar-pdf', { conteudo });
      if (r.erro) throw new Error(r.erro);
      r._arquivo = files[i].name;
      lidas.push(r);
      ico.textContent = '✅';
      st.style.color = 'var(--green)';
      st.textContent = `${r.titulo} · ${r.tom}`;
    } catch(e) {
      ico.textContent = '❌';
      st.style.color = 'var(--red)';
      st.title = e.message;
      st.textContent = e.message;
    }
  }
  if (!lidas.length) return;
  _filaImport = lidas;
  _filaTotal = lidas.length;
  if (lidas.length === files.length) { setTimeout(abrirProximaRevisao, 500); return; }
  document.getElementById('pdf-footer').innerHTML = `
    <button class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
    <button class="btn btn-primary" onclick="abrirProximaRevisao()">Revisar ${lidas.length} música${lidas.length>1?'s':''} →</button>`;
}

function abrirProximaRevisao() {
  const d = _filaImport.shift();
  if (!d) { _filaTotal = 0; renderMusicas(); return; }
  let { titulo, artista } = d;
  const artistas = new Set(_biblioteca.map(m => normTxt(m.artista)));
  if (artistas.has(normTxt(titulo)) && !artistas.has(normTxt(artista))) [titulo, artista] = [artista, titulo];
  editM = {
    id: null, _novoId: crypto.randomUUID().slice(0, 8),
    titulo, artista, tom: d.tom, tom_original: d.tom,
    cifra_tradicional: d.cifra_tradicional,
    tabela: gerarGradeDaCifra(d.cifra_tradicional),
    tags: [], notas: '', favorito: false, bpm: null, duracao_min: null,
    _fonte: d._arquivo || d.titulo_pdf,
  };
  editTab = 'cifra';
  _editDirty = true;
  renderEditModal();
}

function trocarTituloArtista() {
  collectEdits();
  [editM.titulo, editM.artista] = [editM.artista, editM.titulo];
  renderEditModal();
}

// ── Adicionar manual ───────────────────────────────────────────────────
function openAddManual() {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">+ Nova Música</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="form-row">
      <div class="form-group"><label>Título</label><input id="nm-titulo" placeholder="Nome da música" onkeydown="if(event.key==='Enter')doAddManual()"></div>
      <div class="form-group"><label>Artista</label><input id="nm-artista" placeholder="Nome do artista" onkeydown="if(event.key==='Enter')doAddManual()"></div>
    </div>
    <div class="form-group"><label>Tom</label><input id="nm-tom" placeholder="Ex: Am, D, G" onkeydown="if(event.key==='Enter')doAddManual()"></div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-primary" onclick="doAddManual()">Criar Obra →</button>
    </div>`, 'modal-sm');
  document.getElementById('nm-titulo').focus();
}

async function doAddManual() {
  const titulo  = document.getElementById('nm-titulo').value.trim();
  const artista = document.getElementById('nm-artista').value.trim();
  const tom     = document.getElementById('nm-tom').value.trim() || 'C';
  if(!titulo||!artista) { toast('Preencha título e artista','err'); return; }
  try {
    const r = await api.post('/api/musicas', {titulo, artista, tom});
    if(r.erro) throw new Error(r.erro);
    closeModal();
    await renderMusicas();
    setTimeout(() => openEdit(r.id, 'cifra'), 200);
  } catch(e) {
    toast('❌ ' + e.message, 'err');
  }
}

// ── Editar música ──────────────────────────────────────────────────────
let editM = null;
let editTab = 'info';
let _editDirty = false;
let _editPreview = false;
let _previewTimer = null;
let _gradeTexto = false;

const SECOES_CIFRA = ['Intro', 'Verso', 'Pré-Refrão', 'Refrão', 'Ponte', 'Solo', 'Final'];

async function openEdit(id, tab='info') {
  editTab = tab;
  const m = await api.get(`/api/musicas/${id}`);
  editM = m;
  _editDirty = false;
  renderEditModal();
}

function renderEditModal() {
  const m = editM;
  const novo = !m.id;
  const diffSt = semitonesDiff(m.tom_original, m.tom);
  const dup = novo ? _biblioteca.find(b => normTxt(b.titulo) === normTxt(m.titulo)) : null;
  const posFila = _filaTotal > 1 ? `<span class="fila-badge">${_filaTotal - _filaImport.length} de ${_filaTotal}</span>` : '';
  const transpRow = `
    <span class="tom-badge" id="tom-disp">${escHtml(m.tom)}</span>
    <button class="btn btn-ghost btn-sm" onclick="doTransp(-1)">♭ −1</button>
    <button class="btn btn-ghost btn-sm" onclick="doTransp(+1)">♯ +1</button>
    ${diffSt!==0 ? `<button class="btn btn-ghost btn-sm" onclick="doTransp(0,true)">↺ Voltar p/ ${escHtml(m.tom_original)}</button>` : ''}`;

  modal(`
    <span data-edit hidden></span>
    <div class="modal-header">
      <h3 class="modal-title">${novo ? '📄 Revisar importação' : '✏️ ' + escHtml(m.titulo)} ${novo ? posFila : ''}</h3>
      <button class="close-btn" onclick="requestCloseModal()">×</button>
    </div>

    ${novo ? `
      <div class="info-box">
        <strong>Nada foi salvo ainda.</strong> Confira título, artista e cifra, ajuste o que precisar e clique em <strong>Salvar na biblioteca</strong>.
        ${m._fonte ? `<div class="import-fonte">Arquivo: ${escHtml(m._fonte)}</div>` : ''}
      </div>
      ${dup ? `<div class="warn-box">⚠️ Já existe <strong>“${escHtml(dup.titulo)}”</strong> — ${escHtml(dup.artista)} na biblioteca. Se for a mesma, clique em Descartar.</div>` : ''}
      <div class="quick-info">
        <div class="form-group"><label>Título</label><input id="e-titulo" value="${escAttr(m.titulo)}" placeholder="Nome da música"></div>
        <button class="btn btn-ghost btn-sm quick-swap" onclick="trocarTituloArtista()" title="Inverter título e artista">⇄</button>
        <div class="form-group"><label>Artista</label><input id="e-artista" value="${escAttr(m.artista)}" placeholder="Nome do artista"></div>
        <div class="form-group quick-tom"><label>Tom</label><input id="e-tom" value="${escAttr(m.tom)}"></div>
      </div>
    ` : ''}

    <div class="tabs">
      <button class="tab ${editTab==='info'?'active':''}"   onclick="switchTab('info')">Informações</button>
      <button class="tab ${editTab==='cifra'?'active':''}"  onclick="switchTab('cifra')">Cifra Completa</button>
      <button class="tab ${editTab==='tabela'?'active':''}" onclick="switchTab('tabela')">Grade Acordes</button>
    </div>

    ${editTab==='info' ? `
      ${novo ? '' : `
        <div class="form-row">
          <div class="form-group"><label>Título</label><input id="e-titulo" value="${escAttr(m.titulo)}"></div>
          <div class="form-group"><label>Artista</label><input id="e-artista" value="${escAttr(m.artista)}"></div>
        </div>`}
      <div class="form-row">
        ${novo ? '' : `
          <div class="form-group">
            <label>Tom Original</label>
            <input id="e-tom-orig" value="${escAttr(m.tom_original)}">
          </div>`}
        <div class="form-group">
          <label>BPM</label>
          <input id="e-bpm" type="number" min="40" max="300" placeholder="Ex: 120" value="${m.bpm||''}">
        </div>
        <div class="form-group">
          <label>Duração (min)</label>
          <input id="e-duracao" type="number" min="0" step="0.5" placeholder="Ex: 3.5" value="${m.duracao_min||''}">
        </div>
      </div>
      <div class="form-group">
        <label>Transposição (Tom Atual)</label>
        <div class="transp-row">${transpRow}</div>
        ${diffSt!==0 ? `<div style="font-size:12px;color:var(--text-dim);margin-top:4px;">Transposto ${diffSt>0?'+':''}${diffSt} semitons do original (${escHtml(m.tom_original)})</div>` : ''}
      </div>
      <div class="form-group">
        <label>Estilos / Tags</label>
        <div class="tags-editor" id="tags-editor">
          ${(m.tags||[]).map(t=>`<span class="tag-chip">${escHtml(t)}<button onclick="removeTag(${jsArg(t)})">×</button></span>`).join('')}
          <input id="tag-input" placeholder="Adicionar estilo..." onkeydown="if(event.key==='Enter'||event.key===','){event.preventDefault();addTag()}" style="border:none;background:transparent;outline:none;flex:1;min-width:100px;color:var(--text);font-size:13px;">
        </div>
        <div class="tag-suggestions" id="tag-suggestions">
          ${['Samba','Forró','Bossa Nova','Choro','Pagode','Axé','Sertanejo','MPB','Gospel','Internacional','Rock','Pop'].map(t=>`<span class="tag-sug" onclick="addTagDirect('${t}')">${t}</span>`).join('')}
        </div>
      </div>
      <div class="form-group">
        <label>Notas / Observações</label>
        <textarea id="e-notas" rows="2" placeholder="Ex: Entrar depois do intro, repetir refrão no final...">${escHtml(m.notas||'')}</textarea>
      </div>
      <div class="form-group" style="display:flex;align-items:center;gap:10px;">
        <label style="margin:0;cursor:pointer;display:flex;align-items:center;gap:8px;">
          <input type="checkbox" id="e-favorito" ${m.favorito?'checked':''} style="width:16px;height:16px;">
          <span>Marcar como favorita ⭐</span>
        </label>
      </div>
      ${m.url_origem ? `
        <div class="form-group">
          <label>URL de origem</label>
          <input value="${escAttr(m.url_origem)}" readonly style="opacity:0.6;">
        </div>` : ''}
    ` : ''}

    ${editTab==='cifra' ? `
      <div class="cifra-toolbar">
        <div class="tb-group">
          <span class="tb-label">Inserir seção</span>
          ${SECOES_CIFRA.map(s=>`<button class="tb-btn" onclick="inserirSecao('${s}')">${s}</button>`).join('')}
        </div>
        <div class="tb-group">
          <span class="tb-label">Tom <b>${escHtml(m.tom)}</b></span>
          <button class="tb-btn" onclick="doTransp(-1)" title="Descer meio tom">♭ −1</button>
          <button class="tb-btn" onclick="doTransp(+1)" title="Subir meio tom">♯ +1</button>
          <button class="tb-btn tb-preview-toggle ${_editPreview?'on':''}" onclick="togglePreviewCifra()">${_editPreview ? '✎ Editar' : '👁 Visualizar'}</button>
        </div>
      </div>
      <div class="cifra-editor ${_editPreview ? 'show-preview' : ''}">
        <textarea id="e-cifra" class="cifra-textarea" wrap="off" spellcheck="false"
          oninput="agendarPreviewCifra()" onkeydown="teclaEditorCifra(event)">${escHtml(cifraParaTexto(m.cifra_tradicional))}</textarea>
        <div class="cifra-preview" id="cifra-preview">${renderCifraHtml(m.cifra_tradicional)}</div>
      </div>
      <div class="editor-hint">
        <b>[Seção]</b> abre uma parte · a linha de <b>acordes</b> fica logo acima da <b>letra</b> — alinhe com espaços e confira na prévia.
        <span class="editor-keys"><kbd>Tab</kbd> insere espaços · <kbd>Ctrl/⌘ S</kbd> salva</span>
      </div>
    ` : ''}

    ${editTab==='tabela' ? `
      <div class="tb-row grade-barra">
        <label>${_gradeTexto ? 'Grade em texto' : 'Grade de acordes'}</label>
        <div class="tb-group">
          <button class="tb-btn" onclick="gerarGradeEditor()">↻ Gerar a partir da cifra</button>
          <button class="tb-btn" onclick="alternarGradeTexto()">${_gradeTexto ? '▦ Editor visual' : '✎ Editar como texto'}</button>
        </div>
      </div>
      ${_gradeTexto ? `
        <div class="info-box">
          <strong>## Nome da Seção</strong> cria um novo bloco na tabela geral.<br>
          Acordes separados por <strong>|</strong>, sendo 4 por linha sempre. Utilize <strong>%</strong> para repetir compasso e <strong>## Refrão x2</strong> para repetir a seção.
        </div>
        <div class="form-group">
          <textarea id="e-tabela" class="cifra-textarea" spellcheck="false" style="min-height:400px;">${escHtml(tabelaParaTexto(m.tabela))}</textarea>
        </div>
      ` : `
        <div class="editor-hint"><span>Toque em um compasso para editar. Arraste para trocar de lugar (no celular, segure antes de arrastar). <b>%</b> repete o compasso anterior.</span></div>
        <div id="grade-visual"></div>
      `}
    ` : ''}

    <div class="modal-footer">
      ${novo ? `
        <button class="btn btn-danger btn-sm" onclick="descartarImportacao()">Descartar</button>
        <span style="flex:1"></span>
        <button class="btn btn-primary" onclick="doSave()">💾 ${_filaImport.length ? 'Salvar e próxima →' : 'Salvar na biblioteca'}</button>
      ` : `
        <button class="btn btn-danger btn-sm" onclick="delMusica('${m.id}',${jsArg(m.titulo)},true)">🗑️ Excluir</button>
        <button class="btn btn-ghost btn-sm" onclick="openPDFMusica('${m.id}',${jsArg(m.titulo)})">📄 PDF</button>
        <button class="btn btn-ghost" onclick="requestCloseModal()">Fechar</button>
        <button class="btn btn-primary" onclick="doSave()">💾 Salvar</button>
      `}
    </div>
  `, 'modal-lg modal-editor');

  document.querySelector('#modal-root .modal').addEventListener('input', () => { _editDirty = true; });
  document.getElementById('cifra-preview')?.addEventListener('click', e => {
    const ch = e.target.closest?.('.ap-ch');
    if (ch && typeof abrirDiagramaCavaco === 'function') abrirDiagramaCavaco(ch.textContent.trim());
  });
  ligarGradeVisual();
  _modalGuard = () => {
    if (!_editDirty) return true;
    const ok = confirm(novo ? 'Descartar esta importação? A música não será salva.' : 'Descartar as alterações não salvas?');
    if (ok && novo) setTimeout(abrirProximaRevisao, 320);
    return ok;
  };
}

function descartarImportacao() {
  requestCloseModal();
}

function switchTab(tab) {
  collectEdits();
  editTab = tab;
  renderEditModal();
}

function collectEdits() {
  if(!editM) return;
  fecharCelulaGrade();
  const val = id => document.getElementById(id)?.value;
  if(val('e-titulo')   !== undefined) editM.titulo   = val('e-titulo').trim();
  if(val('e-artista')  !== undefined) editM.artista  = val('e-artista').trim();
  if(val('e-tom-orig') !== undefined) editM.tom_original = val('e-tom-orig').trim();
  if(val('e-tom')      !== undefined) {
    const t = val('e-tom').trim() || 'C';
    if (editM.tom === editM.tom_original) editM.tom_original = t;
    editM.tom = t;
  }
  if(val('e-bpm')      !== undefined) editM.bpm = parseInt(val('e-bpm'))||null;
  if(val('e-duracao')  !== undefined) editM.duracao_min = parseFloat(val('e-duracao'))||null;
  if(val('e-notas')    !== undefined) editM.notas = val('e-notas');
  if(document.getElementById('e-favorito')) editM.favorito = document.getElementById('e-favorito').checked;
  if(val('e-cifra')    !== undefined) editM.cifra_tradicional = parseCifra(val('e-cifra'));
  if(val('e-tabela')   !== undefined) editM.tabela   = parseTabela(val('e-tabela'));
}

function inserirSecao(nome) {
  const ta = document.getElementById('e-cifra');
  if (!ta) return;
  const ini = ta.value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
  const antes = ta.value.slice(0, ini);
  const prefixo = antes.trim() && !antes.endsWith('\n\n') ? '\n' : '';
  ta.setRangeText(`${prefixo}[${nome}]\n`, ini, ini, 'end');
  ta.focus();
  _editDirty = true;
  atualizarPreviewCifra();
}

function teclaEditorCifra(e) {
  if (e.key !== 'Tab') return;
  e.preventDefault();
  const ta = e.target;
  ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
  _editDirty = true;
  agendarPreviewCifra();
}

function agendarPreviewCifra() {
  clearTimeout(_previewTimer);
  _previewTimer = setTimeout(atualizarPreviewCifra, 150);
}

function atualizarPreviewCifra() {
  const ta = document.getElementById('e-cifra');
  const pv = document.getElementById('cifra-preview');
  if (ta && pv) pv.innerHTML = renderCifraHtml(parseCifra(ta.value)) || '<div class="cifra-preview-vazio">A prévia aparece aqui</div>';
}

function togglePreviewCifra() {
  _editPreview = !_editPreview;
  document.querySelector('.cifra-editor')?.classList.toggle('show-preview', _editPreview);
  const btn = document.querySelector('.tb-preview-toggle');
  if (btn) { btn.classList.toggle('on', _editPreview); btn.textContent = _editPreview ? '✎ Editar' : '👁 Visualizar'; }
  atualizarPreviewCifra();
}

// ── Editor visual da grade ─────────────────────────────────────────────
function alternarGradeTexto() {
  collectEdits();
  _gradeTexto = !_gradeTexto;
  renderEditModal();
}

function classeCelula(c) {
  if (c === '%') return 'gr-repete';
  if (REPETE_RE.test(c)) return 'gr-vezes';
  return c === '' || CHORD_TOKEN_RE.test(c) ? '' : 'gr-invalida';
}

function renderGradeVisual() {
  const el = document.getElementById('grade-visual');
  if (!el) return;
  editM.tabela = editM.tabela || [];
  for (const s of editM.tabela) for (const row of s.grid = s.grid || []) while (row.length < 4) row.push('%');
  el.innerHTML = editM.tabela.map((s, si) => {
    const { nome, vezes } = separarVezes(s.nome_secao);
    const opcoes = [...new Set([1, 2, 3, 4, 5, 6, 7, 8, vezes])].sort((a, b) => a - b);
    return `
      <div class="gr-secao">
        <div class="gr-cab">
          <input class="gr-nome" value="${escAttr(nome)}" placeholder="Nome da seção" aria-label="Nome da seção" oninput="gradeNome(${si}, this.value)">
          <select class="gr-vezes-sel" aria-label="Repetições da seção" onchange="gradeVezes(${si}, this.value)">
            ${opcoes.map(v => `<option value="${v}" ${v === vezes ? 'selected' : ''}>${v === 1 ? 'Sem repetir' : `Repetir ${v}×`}</option>`).join('')}
          </select>
          <button class="tb-btn" title="Subir seção" aria-label="Subir seção" ${si ? '' : 'disabled'} onclick="gradeMoverSecao(${si}, -1)">↑</button>
          <button class="tb-btn" title="Descer seção" aria-label="Descer seção" ${si < editM.tabela.length - 1 ? '' : 'disabled'} onclick="gradeMoverSecao(${si}, 1)">↓</button>
          <button class="tb-btn" title="Remover seção" aria-label="Remover seção" onclick="gradeRemoverSecao(${si})">🗑️</button>
        </div>
        ${s.grid.map((row, ri) => `
          <div class="gr-linha">
            <div class="gr-compassos">
              ${row.map((c, ci) => `<div class="gr-cel ${classeCelula(c)}" tabindex="0" role="button" aria-label="Compasso ${ci + 1}: ${escAttr(c || 'vazio')}" data-s="${si}" data-r="${ri}" data-c="${ci}">${escHtml(c)}</div>`).join('')}
            </div>
            <button class="gr-tirar" title="Remover linha" aria-label="Remover linha" onclick="gradeRemoverLinha(${si}, ${ri})">×</button>
          </div>`).join('')}
        <button class="tb-btn gr-mais" onclick="gradeAdicionarLinha(${si})">+ Linha</button>
      </div>`;
  }).join('') + `<button class="tb-btn gr-mais" onclick="gradeAdicionarSecao()">+ Seção</button>`;
}

function gradeMudou() {
  _editDirty = true;
  renderGradeVisual();
}

function gradeNome(si, valor) {
  editM.tabela[si].nome_secao = juntarVezes(valor, separarVezes(editM.tabela[si].nome_secao).vezes);
}

function gradeVezes(si, valor) {
  editM.tabela[si].nome_secao = juntarVezes(separarVezes(editM.tabela[si].nome_secao).nome, Number(valor));
  _editDirty = true;
}

function gradeMoverSecao(si, dir) {
  fecharCelulaGrade();
  const t = editM.tabela;
  [t[si], t[si + dir]] = [t[si + dir], t[si]];
  gradeMudou();
}

function gradeRemoverSecao(si) {
  fecharCelulaGrade();
  editM.tabela.splice(si, 1);
  gradeMudou();
}

function gradeRemoverLinha(si, ri) {
  fecharCelulaGrade();
  editM.tabela[si].grid.splice(ri, 1);
  gradeMudou();
}

function gradeAdicionarLinha(si) {
  fecharCelulaGrade();
  editM.tabela[si].grid.push(['%', '%', '%', '%']);
  gradeMudou();
}

function gradeAdicionarSecao() {
  fecharCelulaGrade();
  editM.tabela.push({ nome_secao: 'Nova seção', grid: [['%', '%', '%', '%']] });
  gradeMudou();
  document.querySelector('#grade-visual .gr-secao:last-of-type .gr-nome')?.select();
}

let _celulaAberta = null;

function fecharCelulaGrade(salvar = true) {
  const a = _celulaAberta;
  if (!a) return;
  _celulaAberta = null;
  if (salvar) {
    let v = a.input.value.trim() || '%';
    const rep = v.match(REPETE_RE);
    if (rep) v = `x${rep[1] || rep[2]}`;
    if (editM.tabela[a.s].grid[a.r][a.c] !== v) {
      editM.tabela[a.s].grid[a.r][a.c] = v;
      _editDirty = true;
    }
  }
  renderGradeVisual();
}

function celulaGrade(s, r, c) {
  return document.querySelector(`#grade-visual .gr-cel[data-s="${s}"][data-r="${r}"][data-c="${c}"]`);
}

function abrirCelulaGrade(s, r, c) {
  fecharCelulaGrade();
  const cel = celulaGrade(s, r, c);
  if (!cel) return;
  const valor = editM.tabela[s].grid[r][c];
  cel.innerHTML = '<input class="gr-input" autocapitalize="off" autocomplete="off" spellcheck="false" aria-label="Acorde">';
  const input = cel.firstChild;
  input.value = valor === '%' ? '' : valor;
  input.placeholder = '%';
  _celulaAberta = { input, s, r, c };
  input.focus();
  input.select();
  input.addEventListener('blur', () => { if (_celulaAberta?.input === input) fecharCelulaGrade(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); fecharCelulaGrade(false); celulaGrade(s, r, c)?.focus(); }
    else if (e.key === 'Enter') { e.preventDefault(); fecharCelulaGrade(); celulaGrade(s, r, c)?.focus(); }
    else if (e.key === 'Tab') {
      e.preventDefault();
      const celulas = [...document.querySelectorAll('#grade-visual .gr-cel')];
      const prox = celulas[celulas.indexOf(input.closest('.gr-cel')) + (e.shiftKey ? -1 : 1)];
      const d = prox && { ...prox.dataset };
      fecharCelulaGrade();
      if (d) abrirCelulaGrade(+d.s, +d.r, +d.c);
    }
  });
}

let _grPonteiro = null;

function limparArrasteGrade() {
  const p = _grPonteiro;
  _grPonteiro = null;
  if (!p) return;
  clearTimeout(p.timer);
  p.fantasma?.remove();
  document.querySelector('#grade-visual .gr-arrastando')?.classList.remove('gr-arrastando');
  document.querySelector('#grade-visual .gr-alvo')?.classList.remove('gr-alvo');
}

function iniciarArrasteGrade(p) {
  const cel = celulaGrade(p.s, p.r, p.c);
  if (!cel) return;
  const f = document.createElement('div');
  f.className = 'gr-fantasma';
  f.textContent = cel.textContent;
  document.body.appendChild(f);
  f.style.left = `${p.x}px`;
  f.style.top = `${p.y}px`;
  p.fantasma = f;
  cel.classList.add('gr-arrastando');
}

function alvoArrasteGrade(x, y) {
  return document.elementFromPoint(x, y)?.closest?.('#grade-visual .gr-cel') || null;
}

function ligarGradeVisual() {
  const el = document.getElementById('grade-visual');
  if (!el) return;
  renderGradeVisual();
  el.addEventListener('pointerdown', e => {
    const cel = e.target.closest('.gr-cel');
    if (!cel || e.target.tagName === 'INPUT' || e.button) return;
    fecharCelulaGrade();
    const p = _grPonteiro = { s: +cel.dataset.s, r: +cel.dataset.r, c: +cel.dataset.c, x: e.clientX, y: e.clientY, id: e.pointerId, toque: e.pointerType !== 'mouse' };
    if (p.toque) p.timer = setTimeout(() => { if (_grPonteiro === p) iniciarArrasteGrade(p); }, 250);
  });
  el.addEventListener('touchmove', e => { if (_grPonteiro?.fantasma) e.preventDefault(); }, { passive: false });
  el.addEventListener('contextmenu', e => { if (e.target.closest('.gr-cel')) e.preventDefault(); });
  el.addEventListener('keydown', e => {
    const cel = e.target.closest('.gr-cel');
    if (cel && e.target === cel && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      abrirCelulaGrade(+cel.dataset.s, +cel.dataset.r, +cel.dataset.c);
    }
  });
}

document.addEventListener('pointermove', e => {
  const p = _grPonteiro;
  if (!p || e.pointerId !== p.id) return;
  const longe = Math.hypot(e.clientX - p.x, e.clientY - p.y) > 8;
  if (!p.fantasma) {
    if (!longe) return;
    p.moveu = true;
    // No toque, mexer antes de segurar é rolagem da tela
    if (p.toque) { limparArrasteGrade(); return; }
    iniciarArrasteGrade(p);
  }
  if (!p.fantasma) return;
  e.preventDefault();
  p.fantasma.style.left = `${e.clientX}px`;
  p.fantasma.style.top = `${e.clientY}px`;
  const alvo = alvoArrasteGrade(e.clientX, e.clientY);
  document.querySelector('#grade-visual .gr-alvo')?.classList.remove('gr-alvo');
  alvo?.classList.add('gr-alvo');
});

document.addEventListener('pointerup', e => {
  const p = _grPonteiro;
  if (!p || e.pointerId !== p.id) return;
  const arrastando = !!p.fantasma;
  const alvo = arrastando ? alvoArrasteGrade(e.clientX, e.clientY) : null;
  limparArrasteGrade();
  if (arrastando) {
    if (!alvo) return;
    const { s, r, c } = alvo.dataset;
    const g = editM.tabela;
    if (+s === p.s && +r === p.r && +c === p.c) return;
    [g[s].grid[r][c], g[p.s].grid[p.r][p.c]] = [g[p.s].grid[p.r][p.c], g[s].grid[r][c]];
    gradeMudou();
  } else if (!p.moveu) {
    abrirCelulaGrade(p.s, p.r, p.c);
  }
});

document.addEventListener('pointercancel', limparArrasteGrade);

function gerarGradeEditor() {
  collectEdits();
  if ((editM.tabela||[]).length && !confirm('Substituir a grade atual pela gerada a partir da cifra?')) return;
  editM.tabela = gerarGradeDaCifra(editM.cifra_tradicional);
  _editDirty = true;
  renderEditModal();
}

window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && document.querySelector('#modal-root [data-edit]')) {
    e.preventDefault();
    doSave();
  }
});

function addTag() {
  const input = document.getElementById('tag-input');
  const val = input.value.trim().replace(/,$/,'');
  if(!val) return;
  if(!editM.tags) editM.tags = [];
  if(!editM.tags.includes(val)) editM.tags.push(val);
  input.value = '';
  _editDirty = true;
  renderTagsEditor();
}
function addTagDirect(t) {
  if(!editM.tags) editM.tags = [];
  if(!editM.tags.includes(t)) { editM.tags.push(t); _editDirty = true; renderTagsEditor(); }
}
function removeTag(t) {
  editM.tags = (editM.tags||[]).filter(x=>x!==t);
  _editDirty = true;
  renderTagsEditor();
}
function renderTagsEditor() {
  const ed = document.getElementById('tags-editor');
  if(!ed) return;
  const chips = (editM.tags||[]).map(t=>`<span class="tag-chip">${escHtml(t)}<button onclick="removeTag(${jsArg(t)})">×</button></span>`).join('');
  const input = `<input id="tag-input" placeholder="Adicionar estilo..." onkeydown="if(event.key==='Enter'||event.key===','){event.preventDefault();addTag()}" style="border:none;background:transparent;outline:none;flex:1;min-width:100px;color:var(--text);font-size:13px;">`;
  ed.innerHTML = chips + input;
}

let _salvando = false;

async function doSave() {
  if (_salvando) return;
  collectEdits();
  if (!editM.titulo) { toast('Informe o título da música', 'err'); return; }
  const novo = !editM.id;
  const tabelaSecoesCount = (editM.tabela||[]).length;
  const { _fonte, _novoId, ...dados } = editM;
  const btn = document.querySelector('#modal-root .modal-footer .btn-primary');
  const btnHtml = btn?.innerHTML;
  _salvando = true;
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spin spin-sm"></span> Salvando…'; }
  try {
    const r = novo
      ? await api.post('/api/musicas', { ...dados, id: _novoId, artista: dados.artista || 'Desconhecido' })
      : await api.put(`/api/musicas/${editM.id}`, dados);
    if (r.erro) throw new Error(r.erro);
    if (novo) editM.id = r.id;
    _editDirty = false;
    closeModal();
    let msg = r.offline ? '💾 Salvo localmente — será sincronizado quando conectar' : `✅ ${novo ? `“${dados.titulo}” adicionada à biblioteca` : 'Salvo!'}`;
    if (editTab === 'tabela' && tabelaSecoesCount > 0) msg += ` Grade: ${tabelaSecoesCount} seção(ões)`;
    toast(msg);
    if (novo) {
      _biblioteca.push({ titulo: dados.titulo, artista: dados.artista });
      if (_filaImport.length) { setTimeout(abrirProximaRevisao, 320); return; }
      _filaTotal = 0;
      mFilter = '';
    }
    renderMusicas();
  } catch(e) {
    toast('❌ Erro ao salvar: ' + e.message, 'err');
    if (btn) { btn.disabled = false; btn.innerHTML = btnHtml; }
  } finally {
    _salvando = false;
  }
}

function doTransp(st, reset=false) {
  collectEdits();
  if (reset) st = -semitonesDiff(editM.tom_original, editM.tom);
  if (!st) return;
  const novoTom = reset ? editM.tom_original : jsTomAposSt(editM.tom, st);
  const bemol = jsUsarBemol(novoTom);
  editM.cifra_tradicional = (editM.cifra_tradicional||[]).map(l => ({...l, acordes: transporLinhaAlinhada(l.acordes||'', st, bemol)}));
  editM.tabela = (editM.tabela||[]).map(s => ({
    ...s, grid: (s.grid||[]).map(row => row.map(c => (c === '%' || !CHORD_TOKEN_RE.test(c)) ? c : jsTranspoeAcorde(c, st, bemol)))
  }));
  editM.tom = novoTom;
  _editDirty = true;
  renderEditModal();
  toast(`Tom: ${editM.tom} — clique em Salvar para gravar`);
}

async function delMusica(id, titulo, fromModal=false) {
  confirm_del(`Deseja excluir permanentemente a música "<strong>${escHtml(titulo)}</strong>"?<br><br>Ela também será removida de qualquer Repertório onde esteja contida.`, async()=>{
    await api.del(`/api/musicas/${id}`);
    toast('🗑️ Música removida da biblioteca');
    if(fromModal) closeModal();
    renderMusicas();
  });
}

// ── PDF individual ─────────────────────────────────────────────────────
function openPDFMusica(id, titulo) {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">📄 PDF — ${escHtml(titulo)}</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div style="display:flex;flex-direction:column;gap:10px;padding:8px 0 16px">
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_downloadMusicaPDF('${id}',${jsArg(titulo)},'completo')">
        <span style="font-size:18px">📚</span>
        <div style="text-align:left"><div style="font-weight:600">Cifra + Grade de Acordes</div><div style="font-size:12px;color:var(--text-dim)">Letra com acordes e mapa de compassos</div></div>
      </button>
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_downloadMusicaPDF('${id}',${jsArg(titulo)},'cifra')">
        <span style="font-size:18px">🎵</span>
        <div style="text-align:left"><div style="font-weight:600">Só Cifra com Letra</div><div style="font-size:12px;color:var(--text-dim)">Acordes acima da letra, sem grade</div></div>
      </button>
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_downloadMusicaPDF('${id}',${jsArg(titulo)},'tabela')">
        <span style="font-size:18px">🗂️</span>
        <div style="text-align:left"><div style="font-weight:600">Só Mapa de Acordes</div><div style="font-size:12px;color:var(--text-dim)">Grade de compassos por seção</div></div>
      </button>
    </div>`, 'modal-sm');
}

async function _downloadMusicaPDF(id, titulo, modo) {
  loading('Gerando PDF...');
  try {
    const resp = await fetch(`/api/musicas/${id}/pdf?modo=${modo}`);
    if(!resp.ok) { const e=await resp.json(); throw new Error(e.erro||'Erro'); }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = titulo.replace(/[^a-z0-9]/gi,'_')+`_${modo}.pdf`; a.click();
    URL.revokeObjectURL(url);
    toast('✅ PDF baixado!');
  } catch(e) { toast('❌ '+e.message,'err'); }
  finally { unload(); }
}

// ── Backup ─────────────────────────────────────────────────────────────
function openBackup() {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">💾 Backup da Biblioteca</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="info-box">Exporte todas as músicas e repertórios em um arquivo JSON. Para restaurar, importe o mesmo arquivo.</div>
    <div style="display:flex;flex-direction:column;gap:12px;padding:8px 0 16px">
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_exportBackup()">
        <span style="font-size:18px">⬇️</span>
        <div style="text-align:left"><div style="font-weight:600">Exportar Backup</div><div style="font-size:12px;color:var(--text-dim)">Baixar backup_solmaior.json com todos os dados</div></div>
      </button>
      <div class="pdf-opt-btn" style="display:flex;align-items:center;gap:16px;cursor:pointer;" onclick="document.getElementById('import-file').click()">
        <span style="font-size:18px">⬆️</span>
        <div style="text-align:left;flex:1"><div style="font-weight:600">Importar Backup</div><div style="font-size:12px;color:var(--text-dim)">Restaurar músicas de um arquivo JSON exportado anteriormente</div></div>
        <input type="file" id="import-file" accept=".json" style="display:none" onchange="doImportBackup(this)">
      </div>
      <button class="btn btn-ghost pdf-opt-btn" onclick="limparBiblioteca()">
        <span style="font-size:18px">🧹</span>
        <div style="text-align:left"><div style="font-weight:600">Limpar cifras</div><div style="font-size:12px;color:var(--text-dim)">Corrige acentos, caracteres invisíveis e acordes salvos como letra</div></div>
      </button>
    </div>
    <div class="backups-auto">
      <div class="tb-row">
        <label>Cópias automáticas</label>
        <button class="tb-btn" onclick="criarBackupAgora()">+ Fazer cópia agora</button>
      </div>
      <div class="backups-hint">Uma cópia por dia fica guardada no servidor (últimas 15). “Recuperar” traz de volta músicas e repertórios apagados sem desfazer suas edições.</div>
      <div id="backups-lista"><div class="backups-hint">Carregando…</div></div>
    </div>`, 'modal-sm');
  carregarBackups();
}

async function carregarBackups() {
  const el = document.getElementById('backups-lista');
  if (!el) return;
  if (!navigator.onLine) { el.innerHTML = '<div class="backups-hint">Disponível só com internet.</div>'; return; }
  try {
    const lista = await fetch('/api/backups').then(r => r.json());
    if (lista.erro) throw new Error(lista.erro);
    el.innerHTML = lista.length ? lista.map(b => `
      <div class="backup-row">
        <div class="backup-info">
          <div>${new Date(b.criado_em + 'Z').toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</div>
          <div class="backups-hint">${escHtml(b.motivo)} · ${b.musicas} músicas</div>
        </div>
        <a class="tb-btn" href="/api/backups/${b.id}" download title="Baixar arquivo">⬇️</a>
        <button class="tb-btn" onclick="recuperarBackup('${b.id}')">↺ Recuperar</button>
      </div>`).join('') : '<div class="backups-hint">Nenhuma cópia ainda. A primeira é feita automaticamente hoje.</div>';
  } catch (e) {
    el.innerHTML = `<div class="backups-hint">Não foi possível carregar: ${escHtml(e.message)}</div>`;
  }
}

async function criarBackupAgora() {
  loading('Fazendo cópia...');
  try {
    const r = await api.post('/api/backups', {});
    if (r.erro) throw new Error(r.erro);
    toast('✅ Cópia guardada no servidor');
    carregarBackups();
  } catch (e) { toast('❌ ' + e.message, 'err'); }
  finally { unload(); }
}

async function recuperarBackup(id) {
  if (!confirm('Trazer de volta as músicas e repertórios que existiam nesta cópia e foram apagados?\n\nMúsicas que você editou depois não são alteradas.')) return;
  loading('Recuperando...');
  try {
    const r = await api.post(`/api/backups/${id}/restaurar`, {});
    if (r.erro) throw new Error(r.erro);
    closeModal();
    const partes = [`${r.importadas} música${r.importadas !== 1 ? 's' : ''} recuperada${r.importadas !== 1 ? 's' : ''}`];
    if (r.restauradas) partes.push(`${r.restauradas} com cifra preenchida`);
    if (r.repertorios_restaurados) partes.push(`${r.repertorios_restaurados} repertório${r.repertorios_restaurados !== 1 ? 's' : ''} preenchido${r.repertorios_restaurados !== 1 ? 's' : ''}`);
    toast('✅ ' + partes.join(' · '));
    renderMusicas();
  } catch (e) { toast('❌ ' + e.message, 'err'); }
  finally { unload(); }
}

async function limparBiblioteca() {
  if (!navigator.onLine) { toast('Conecte-se à internet para limpar as cifras', 'err'); return; }
  loading('Verificando cifras...');
  try {
    const sim = await api.post('/api/biblioteca/limpar', { simular: true });
    if (sim.erro) throw new Error(sim.erro);
    unload();
    if (!sim.alteradas) { toast(`✅ Todas as ${sim.total} músicas já estão limpas`); return; }
    const lista = sim.titulos.slice(0, 15).join('\n• ') + (sim.alteradas > 15 ? `\n… e mais ${sim.alteradas - 15}` : '');
    if (!confirm(`${sim.alteradas} de ${sim.total} músicas serão ajustadas:\n\n• ${lista}\n\nFaça um backup antes se quiser. Continuar?`)) return;
    loading('Limpando cifras...');
    const r = await api.post('/api/biblioteca/limpar', {});
    if (r.erro) throw new Error(r.erro);
    closeModal();
    toast(`✅ ${r.alteradas} música${r.alteradas !== 1 ? 's' : ''} ajustada${r.alteradas !== 1 ? 's' : ''}`);
    renderMusicas();
  } catch (e) { toast('❌ ' + e.message, 'err'); }
  finally { unload(); }
}

async function _exportBackup() {
  loading('Exportando...');
  try {
    if (!navigator.onLine) {
      const mList = await idbGet('api_cache', '/api/musicas');
      const rList = await idbGet('api_cache', '/api/repertorios');
      const data = {
        musicas: (mList && mList.data) ? mList.data : [],
        repertorios: (rList && rList.data) ? rList.data : [],
        exportado_em: new Date().toISOString(),
        offline: true
      };
      const jsonStr = JSON.stringify(data, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = 'backup_solmaior.json'; a.click();
      URL.revokeObjectURL(url);
      toast('✅ Backup exportado (cache local)!');
      return;
    }
    const resp = await fetch('/api/biblioteca/export');
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href=url; a.download='backup_solmaior.json'; a.click();
    URL.revokeObjectURL(url);
    toast('✅ Backup exportado!');
  } catch(e) { toast('❌ '+e.message,'err'); }
  finally { unload(); }
}

async function doImportBackup(input) {
  const file = input.files[0];
  if(!file) return;
  loading('Importando...');
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data.musicas && !data.repertorios) throw new Error('Formato de arquivo de backup inválido');

    if (!navigator.onLine) {
      checkOfflineAuth();
      let mList = await idbGet('api_cache', '/api/musicas');
      if (!mList) mList = { data: [], ts: Date.now() };
      let rList = await idbGet('api_cache', '/api/repertorios');
      if (!rList) rList = { data: [], ts: Date.now() };

      let imported = 0, skipped = 0;
      for (const m of (data.musicas || [])) {
        const exists = mList.data.find(x => x.id === m.id);
        if (exists) { skipped++; continue; }
        mList.data.push(m);
        await idbPut('api_cache', `/api/musicas/${m.id}`, { data: m, ts: Date.now() });
        await enqueueWrite('POST', '/api/musicas', m);
        imported++;
      }
      for (const r of (data.repertorios || [])) {
        const exists = rList.data.find(x => x.id === r.id);
        if (exists) continue;
        rList.data.push(r);
        await idbPut('api_cache', `/api/repertorios/${r.id}`, { data: r, ts: Date.now() });
        await enqueueWrite('POST', '/api/repertorios', r);
      }
      await idbPut('api_cache', '/api/musicas', mList);
      await idbPut('api_cache', '/api/repertorios', rList);
      closeModal();
      toast(`✅ ${imported} música${imported!==1?'s':''} importada${imported!==1?'s':''} offline${skipped?' ('+skipped+' já existiam)':''}`);
      renderMusicas();
      return;
    }

    const r = await api.post('/api/biblioteca/import', data);
    if(r.erro) throw new Error(r.erro);
    closeModal();
    const partes = [`${r.importadas} música${r.importadas!==1?'s':''} importada${r.importadas!==1?'s':''}`];
    if (r.restauradas) partes.push(`${r.restauradas} com cifra restaurada`);
    if (r.repertorios_restaurados) partes.push(`${r.repertorios_restaurados} repertório${r.repertorios_restaurados!==1?'s':''} preenchido${r.repertorios_restaurados!==1?'s':''}`);
    if (r.puladas) partes.push(`${r.puladas} já completa${r.puladas!==1?'s':''}`);
    toast('✅ ' + partes.join(' · '));
    renderMusicas();
  } catch(e) { toast('❌ '+e.message,'err'); }
  finally { unload(); }
}

// ── Transposição no Palco (com bemóis, sessão e salvar tom) ────────────
let _apTransposeDiff = 0;
let _apTranspSessao  = {};
let _apMusicaAtual   = null;
let _apCacheMusicas  = {};

function aplicarTransposicaoNoPalco(diff, avisar = false) {
  _apTransposeDiff = diff;
  if (_apMusicaId) {
    if (diff === 0) delete _apTranspSessao[_apMusicaId];
    else _apTranspSessao[_apMusicaId] = diff;
  }

  const tomBadge = document.getElementById('ap-tom-stage');
  let novoTom = '';
  if (tomBadge) {
    const origTom = tomBadge.dataset.original || '';
    novoTom = diff === 0 ? origTom : jsTomAposSt(origTom, diff);
    tomBadge.textContent = novoTom;
  }
  const bemol = jsUsarBemol(novoTom);

  document.querySelectorAll('#ap-root .ap-ch').forEach(el => {
    el.textContent = diff === 0 ? el.dataset.original : jsTranspoeAcorde(el.dataset.original, diff, bemol);
  });

  document.querySelectorAll('#ap-root .ap-grid-cell').forEach(el => {
    const orig = el.dataset.original;
    if (!orig) return;
    if (diff === 0 || orig === '%' || !CHORD_TOKEN_RE.test(orig)) el.textContent = orig;
    else el.textContent = jsTranspoeAcorde(orig, diff, bemol);
  });

  const saveBtn = document.getElementById('ap-save-transp');
  if (saveBtn) saveBtn.style.display = diff !== 0 ? 'inline-flex' : 'none';

  if (avisar) {
    toast(diff === 0 ? `Tom original (${novoTom})` : `Tom: ${novoTom} (${diff > 0 ? '+' : ''}${diff} st)`);
  }
}

function transposeStage(st) {
  aplicarTransposicaoNoPalco(_apTransposeDiff + st, true);
}

async function salvarTransposicaoPalco() {
  if (!_apMusicaAtual || !_apTransposeDiff) return;
  const diff = _apTransposeDiff;
  const origTom = _apMusicaAtual.tom || 'C';
  const novoTom = jsTomAposSt(origTom, diff);
  const bemol = jsUsarBemol(novoTom);
  const novaCifra = (_apMusicaAtual.cifra_tradicional || []).map(l => ({
    ...l, acordes: transporLinhaAlinhada(l.acordes || '', diff, bemol)
  }));
  const novaTabela = (_apMusicaAtual.tabela || []).map(s => ({
    ...s,
    grid: (s.grid || []).map(row => row.map(c => (c === '%' || !CHORD_TOKEN_RE.test(c)) ? c : jsTranspoeAcorde(c, diff, bemol)))
  }));
  try {
    const r = await api.put(`/api/musicas/${_apMusicaAtual.id}`, {
      tom: novoTom, cifra_tradicional: novaCifra, tabela: novaTabela
    });
    if (r.erro) throw new Error(r.erro);
    _apMusicaAtual = { ..._apMusicaAtual, tom: novoTom, cifra_tradicional: novaCifra, tabela: novaTabela };
    _apCacheMusicas[_apMusicaAtual.id] = _apMusicaAtual;
    if (_apRepList[_apRepIdx]?.id === _apMusicaAtual.id) _apRepList[_apRepIdx].tom = novoTom;
    delete _apTranspSessao[_apMusicaAtual.id];
    _apTransposeDiff = 0;
    _preencherConteudoPalco(_apMusicaAtual);
    _atualizarRepNav();
    toast(r.offline ? `💾 Tom ${novoTom} salvo localmente` : `✅ Tom salvo em ${novoTom}!`);
  } catch (e) {
    toast('❌ ' + e.message, 'err');
  }
}

function _normalizarMusicaPalco(raw) {
  if (!raw) return null;
  const m = normalizarMusicaLocal(raw);
  const cifra = Array.isArray(m.cifra_tradicional)
    ? m.cifra_tradicional
    : (() => { try { return JSON.parse(m.cifra_json || '[]'); } catch { return []; } })();
  const tabela = Array.isArray(m.tabela)
    ? m.tabela
    : (() => { try { return JSON.parse(m.tabela_json || '[]'); } catch { return []; } })();
  return { ...m, cifra_tradicional: cifra, tabela };
}

function _resolverMusicaPalcoSync(id) {
  if (_apCacheMusicas[id]) return _apCacheMusicas[id];
  if (Array.isArray(_musicasMem)) {
    const found = _musicasMem.find(x => x.id === id);
    if (found && (found.cifra_tradicional !== undefined || found.cifra_json !== undefined)) {
      const norm = _normalizarMusicaPalco(found);
      _apCacheMusicas[id] = norm;
      return norm;
    }
  }
  return null;
}

function _renderGridPalcoHtml(tabela) {
  const gridSections = tabela || [];
  return gridSections.length ? gridSections.map(s => {
    const secaoNome = s.nome_secao || '';
    const rowsHtml = (s.grid || []).map(row => {
      const cellsHtml = row.map(cell => {
        const ehAcorde = cell && cell !== '%' && CHORD_TOKEN_RE.test(cell);
        return `<div class="ap-grid-cell ${ehAcorde ? 'ap-ch-click' : ''}" data-original="${escAttr(cell)}">${escHtml(cell)}</div>`;
      }).join('');
      return `<div class="ap-grid-row">${cellsHtml}</div>`;
    }).join('');
    return `
      <div class="ap-grid-secao">
        <div class="ap-secao-l">${escHtml(secaoNome)}</div>
        <div class="ap-grid-container">${rowsHtml}</div>
      </div>`;
  }).join('') : '<div style="color:var(--text-faint);padding:60px;text-align:center;font-family:var(--font-m)">Nenhuma grade de acordes cadastrada</div>';
}

function _preencherConteudoPalco(m) {
  const id = m.id;
  const cifra = m.cifra_tradicional || [];
  const bpm = m.bpm || 80;
  const pref = apPrefs()[id] || {};
  const scrollSpeed = pref.speed || Math.max(0.3, Math.min(3, bpm / 80));

  _apMusicaId = id;
  _apMusicaAtual = m;
  _apScrollSpeed = scrollSpeed;
  _apZoom = pref.zoom || parseFloat(localStorage.getItem('apZoom')) || 1.0;
  _apBpm = bpm;

  // Para o auto-scroll ao trocar de música
  if (_apScrollActive) toggleAutoScroll();

  const root = document.getElementById('ap-root');
  if (root) root.style.setProperty('--ap-zoom', _apZoom);

  const titleEl = document.getElementById('ap-title');
  if (titleEl) titleEl.textContent = m.titulo || '';
  const artistEl = document.getElementById('ap-artist');
  if (artistEl) artistEl.textContent = m.artista || '';
  const zoomLbl = document.getElementById('ap-zoom-val');
  if (zoomLbl) zoomLbl.textContent = `${Math.round(_apZoom * 100)}%`;

  const tomBadge = document.getElementById('ap-tom-stage');
  if (tomBadge) {
    tomBadge.dataset.original = m.tom || 'C';
    tomBadge.textContent = m.tom || 'C';
  }

  const speedEl = document.getElementById('ap-speed');
  if (speedEl) speedEl.value = scrollSpeed.toFixed(1);
  const speedValEl = document.getElementById('ap-speed-val');
  if (speedValEl) speedValEl.textContent = `${scrollSpeed.toFixed(1)}×`;

  const metroInfo = document.getElementById('ap-metro-info');
  if (metroInfo) metroInfo.textContent = bpm;

  const notasEl = document.getElementById('ap-notas');
  const notasTxt = (m.notas || '').trim();
  if (notasEl) {
    if (notasTxt) {
      notasEl.style.display = 'flex';
      notasEl.innerHTML = `<span class="ap-notas-ico">📝</span><div class="ap-notas-txt">${escHtml(notasTxt)}</div>`;
    } else {
      notasEl.style.display = 'none';
      notasEl.innerHTML = '';
    }
  }

  const html = renderCifraHtml(parseCifra(cifraParaTexto(cifra)));
  const viewCifra = document.getElementById('ap-view-cifra');
  if (viewCifra) {
    viewCifra.innerHTML = html || '<div style="color:var(--text-faint);padding:60px;text-align:center;font-family:var(--font-m)">Nenhuma cifra cadastrada</div>';
  }
  const viewGrid = document.getElementById('ap-view-grid');
  if (viewGrid) viewGrid.innerHTML = _renderGridPalcoHtml(m.tabela);

  const body = document.getElementById('ap-body');
  if (body) body.scrollTop = 0;

  // Restaura transposição feita nessa música na sessão atual (se houver)
  aplicarTransposicaoNoPalco(_apTranspSessao[id] || 0, false);
}

function toggleTemaSolPalco() {
  const atual = localStorage.getItem('sm-bg') || 'midnight';
  let proximo;
  if (atual === 'sunlight') {
    proximo = localStorage.getItem('sm-bg-dark') || 'midnight';
  } else {
    localStorage.setItem('sm-bg-dark', atual);
    proximo = 'sunlight';
  }
  saveAppearanceKey('sm-bg', proximo);
  const btn = document.getElementById('ap-sun-btn');
  if (btn) {
    btn.classList.toggle('on', proximo === 'sunlight');
    btn.textContent = proximo === 'sunlight' ? '🌙' : '☀️';
  }
  toast(proximo === 'sunlight' ? '☀️ Tema claro (Palco ao Sol)' : '🌙 Tema escuro');
}

// ── Modo Apresentação ──────────────────────────────────────────────────
async function openApresentacao(id, { reusarOverlay = false } = {}) {
  let m = _resolverMusicaPalcoSync(id);
  if (!m) {
    m = _normalizarMusicaPalco(await api.get(`/api/musicas/${id}`));
    if (m) _apCacheMusicas[id] = m;
  }
  if (!m) return;

  // Reutilizar o overlay já montado preserva #ap-pedal-sink focado no iOS Safari e evita piscar a tela!
  if (reusarOverlay && document.getElementById('ap-root')) {
    _preencherConteudoPalco(m);
    _atualizarRepNav();
    return;
  }

  if (document.getElementById('ap-root')) closeApresentacao(false);

  const isSun = (localStorage.getItem('sm-bg') || 'midnight') === 'sunlight';

  document.body.insertAdjacentHTML('beforeend', `
    <div class="ap-overlay" id="ap-root" style="--ap-zoom: ${_apZoom};">
      <input type="text" id="ap-pedal-sink" inputmode="none" autocomplete="off" autocapitalize="off" spellcheck="false"
             style="position:fixed;top:0;left:0;width:1px;height:1px;opacity:0.01;caret-color:transparent;outline:none;border:none;padding:0;margin:0;z-index:-1;"
             tabindex="-1" aria-hidden="true">
      <div class="ap-bar">
        <button class="ap-back" onclick="closeApresentacao()">✕</button>
        <div class="ap-titles">
          <div class="ap-title" id="ap-title"></div>
          <div class="ap-artist" id="ap-artist"></div>
        </div>
        <div class="ap-zoom-container" style="display:flex;align-items:center;gap:4px;margin-right:8px;">
          <button class="ap-btn" onclick="changeApZoom(-0.1)" title="Diminuir fonte ([)" style="width:28px;height:28px;font-size:11px;padding:0;">A-</button>
          <span id="ap-zoom-val" style="font-size:11px;color:var(--text-dim);min-width:32px;text-align:center;font-family:var(--font-m);">100%</span>
          <button class="ap-btn" onclick="changeApZoom(0.1)" title="Aumentar fonte (])" style="width:28px;height:28px;font-size:11px;padding:0;">A+</button>
        </div>
        <div class="ap-transpose-container" style="display:flex;align-items:center;gap:6px;margin-right:12px;">
          <button class="ap-btn" onclick="transposeStage(-1)" title="Transpor -1 semitom" style="width:32px;height:32px;font-size:12px;padding:0;">♭</button>
          <div class="ap-tom-large" id="ap-tom-stage" data-original=""></div>
          <button class="ap-btn" onclick="transposeStage(1)" title="Transpor +1 semitom" style="width:32px;height:32px;font-size:12px;padding:0;">♯</button>
          <button class="ap-btn ap-save-transp" id="ap-save-transp" onclick="salvarTransposicaoPalco()" title="Salvar este tom na biblioteca" style="display:none;width:auto;padding:0 8px;height:30px;font-size:11px;">💾</button>
        </div>
        <div class="ap-controls">
          <div class="ap-speed">
            <span>vel.</span>
            <input type="range" min="0.3" max="3.5" step="0.1" value="1.0" id="ap-speed" oninput="setScrollSpeed(this.value)">
            <span id="ap-speed-val">1.0×</span>
          </div>
          <button class="ap-btn ${isSun ? 'on' : ''}" id="ap-sun-btn" onclick="toggleTemaSolPalco()" title="Alternar tema claro (Palco ao Sol) / escuro">${isSun ? '🌙' : '☀️'}</button>
          <button class="ap-btn ${_apSoloAcordes ? 'on' : ''}" id="ap-view-mode-btn" onclick="toggleApViewMode()" title="Alternar Letra/Grade de Acordes (G)">▤</button>
          <button class="ap-btn ${_apPedal ? 'on' : ''}" id="ap-pedal-btn" onclick="togglePedal()" title="Modo pedal: qualquer tecla do pedal avança ou volta (D)">🦶</button>
          <button class="ap-btn" id="ap-metro-btn" onclick="toggleMetronomo()" title="Metrônomo (M)">🥁</button>
          <button class="ap-btn" id="ap-scroll-btn" onclick="toggleAutoScroll()" title="Auto-scroll (espaço)">▶</button>
        </div>
      </div>
      <div class="ap-stage" id="ap-body">
        <div class="ap-notas" id="ap-notas" style="display:none"></div>
        <div class="ap-content" id="ap-view-cifra" style="${_apSoloAcordes ? 'display:none' : ''}"></div>
        <div class="ap-content" id="ap-view-grid" style="${_apSoloAcordes ? '' : 'display:none'}"></div>
        <div id="ap-proxima"></div>
      </div>
      <div class="metro" id="ap-metro" style="display:none">
        <div class="metro-beats" id="ap-metro-beats"></div>
        <div class="metro-bpm-ctrl">
          <button class="metro-mini-btn" onclick="ajustarMetroBpm(-2)" title="Diminuir BPM">−</button>
          <div>
            <div class="metro-bpm" id="ap-metro-info">80</div>
            <div class="metro-bpm-sub">bpm</div>
          </div>
          <button class="metro-mini-btn" onclick="ajustarMetroBpm(2)" title="Aumentar BPM">+</button>
        </div>
        <div class="metro-extra">
          <button class="metro-mini-btn" id="ap-metro-comp" onclick="alternarCompassoMetro()" title="Mudar compasso (2/4, 3/4, 4/4)">${_apCompasso}/4</button>
          <button class="metro-mini-btn" onclick="tapTempoMetro()" title="Marcar andamento no toque">Tap</button>
        </div>
        <button class="metro-toggle off" id="ap-metro-toggle" onclick="toggleMetronomo()">▶</button>
      </div>
    </div>`);

  _preencherConteudoPalco(m);
  _renderMetroDots();

  document.addEventListener('keydown', apKeyHandler);
  requestWakeLock();
  document.addEventListener('visibilitychange', handleVisibilityChange);
  const bodyEl = document.getElementById('ap-body');
  ligarSwipePalco(bodyEl);

  // Toque/clique em qualquer acorde mostra o diagrama no cavaquinho (D-G-B-D)
  bodyEl?.addEventListener('click', e => {
    const ch = e.target.closest?.('.ap-ch, .ap-grid-cell.ap-ch-click');
    if (ch && typeof abrirDiagramaCavaco === 'function') {
      e.stopPropagation();
      abrirDiagramaCavaco(ch.textContent.trim());
    }
  });

  const apRootEl = document.getElementById('ap-root');
  if (apRootEl) {
    const manterFoco = (e) => {
      if (!e.target || (e.target.id !== 'ap-speed' && e.target.tagName !== 'SELECT' && e.target.tagName !== 'TEXTAREA' && e.target.id !== 'admin-pw-input')) {
        garantirFocoPedal();
      }
    };
    apRootEl.addEventListener('touchstart', manterFoco, { passive: true });
    apRootEl.addEventListener('click', manterFoco);
  }
  const sinkEl = document.getElementById('ap-pedal-sink');
  if (sinkEl) {
    sinkEl.addEventListener('input', () => { sinkEl.value = ''; });
    sinkEl.addEventListener('blur', () => {
      if (document.getElementById('ap-root') && !document.getElementById('pw-modal-root') && document.activeElement?.id !== 'ap-speed') {
        setTimeout(garantirFocoPedal, 50);
      }
    });
  }
  garantirFocoPedal();
}

// Preferências por música (fonte e velocidade) guardadas no aparelho
function apPrefs() {
  try { return JSON.parse(localStorage.getItem('apPrefs')) || {}; } catch { return {}; }
}

function salvarApPref(campo, valor) {
  if (!_apMusicaId) return;
  const prefs = apPrefs();
  prefs[_apMusicaId] = { ...prefs[_apMusicaId], [campo]: valor };
  try { localStorage.setItem('apPrefs', JSON.stringify(prefs)); } catch {}
}

function ligarSwipePalco(el) {
  if (!el) return;
  let x0 = null, y0 = 0;
  el.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) { x0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
  }, { passive: true });
  el.addEventListener('touchend', e => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    if (document.getElementById('pedal-teste')) {
      const tipo = Math.abs(dx) < 10 && Math.abs(dy) < 10 ? 'toque na tela'
        : Math.abs(dx) > Math.abs(dy) ? `deslize para a ${dx < 0 ? 'esquerda' : 'direita'}` : `deslize para ${dy < 0 ? 'cima' : 'baixo'}`;
      registrarTestePedal(`• ${tipo} — o pedal (ou o dedo) está simulando toque, não tecla`, false);
      x0 = null;
      return;
    }
    if (!_apRepList.length) { x0 = null; return; }
    x0 = null;
    if (Math.abs(dx) > 90 && Math.abs(dx) > Math.abs(dy) * 2) apRepNav(dx < 0 ? 1 : -1);
  }, { passive: true });
}

function noFimDoPalco() {
  const b = document.getElementById('ap-body');
  return !b || b.scrollTop + b.clientHeight >= b.scrollHeight - 4;
}

let _apWakeLock = null;

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    _apWakeLock = await navigator.wakeLock.request('screen');
  } catch (err) {
    console.warn(`Screen Wake Lock error: ${err.name}, ${err.message}`);
  }
}

async function releaseWakeLock() {
  if (!_apWakeLock) return;
  try {
    await _apWakeLock.release();
    _apWakeLock = null;
  } catch (err) {
    console.error(err);
  }
}

async function handleVisibilityChange() {
  if (_apWakeLock !== null && document.visibilityState === 'visible') {
    await requestWakeLock();
  }
}

let _apScrollInterval = null;
let _apScrollActive   = false;
let _apScrollSpeed    = 1;
let _apMetroInterval  = null;
let _apMetroActive    = false;
let _apAudioCtx       = null;
let _apBpm            = 80;
let _apBeat           = 0;
let _apNextNoteTime   = 0;
let _apCompasso       = parseInt(localStorage.getItem('apCompasso')) || 2; // 2/4 padrão para samba/choro/forró
let _apTapTimes       = [];
let _apRepList        = [];
let _apRepIdx         = -1;
let _apSoloAcordes    = localStorage.getItem('apSoloAcordes') === 'true';
let _apZoom           = parseFloat(localStorage.getItem('apZoom')) || 1.0;
let _apMusicaId       = null;

function changeApZoom(delta) {
  _apZoom = Math.max(0.7, Math.min(1.8, Math.round((_apZoom + delta) * 10) / 10));
  localStorage.setItem('apZoom', _apZoom.toString());
  salvarApPref('zoom', _apZoom);
  const root = document.getElementById('ap-root');
  if (root) root.style.setProperty('--ap-zoom', _apZoom);
  const zoomLbl = document.getElementById('ap-zoom-val');
  if (zoomLbl) zoomLbl.textContent = `${Math.round(_apZoom * 100)}%`;
  toast(`Tamanho da fonte: ${Math.round(_apZoom * 100)}%`);
}

function toggleApViewMode() {
  _apSoloAcordes = !_apSoloAcordes;
  localStorage.setItem('apSoloAcordes', _apSoloAcordes);
  const viewCifra = document.getElementById('ap-view-cifra');
  const viewGrid = document.getElementById('ap-view-grid');
  const btn = document.getElementById('ap-view-mode-btn');
  if (viewCifra && viewGrid) {
    viewCifra.style.display = _apSoloAcordes ? 'none' : 'block';
    viewGrid.style.display  = _apSoloAcordes ? 'block' : 'none';
    if (btn) btn.classList.toggle('on', _apSoloAcordes);
  }
}

async function openPalcoRep(id) {
  const reps = await api.get('/api/repertorios');
  const rep = reps.find(r => r.id === id);
  if (!rep || !rep.musicas || rep.musicas.length === 0) {
    toast('Repertório sem músicas', 'warn'); return;
  }
  _apRepList = rep.musicas;
  _apRepIdx  = 0;

  // Pré-popula cache de músicas em memória para troca instantânea (síncrona no pedal do iPhone)
  try {
    const todas = await carregarMusicasMem(false);
    for (const s of rep.musicas) {
      const m = todas.find(x => x.id === s.id);
      if (m) _apCacheMusicas[s.id] = _normalizarMusicaPalco(m);
    }
  } catch (e) {}

  await openApresentacao(_apRepList[0].id);
  _renderRepNav();
}

function _renderRepNav() {
  if (_apRepList.length === 0) return;
  const bar = document.querySelector('.ap-bar');
  if (!bar) return;
  if (!document.getElementById('ap-rep-nav')) {
    const nav = document.createElement('div');
    nav.id = 'ap-rep-nav';
    nav.style.cssText = 'display:flex;align-items:center;gap:8px;margin-left:auto;margin-right:8px';
    nav.innerHTML = `
      <button class="ap-btn" onclick="apRepNav(-1)" title="Música anterior">◀</button>
      <button class="ap-btn" onclick="toggleSetlistDrawer()" id="ap-rep-pos-btn" style="font-size:12px;font-family:var(--font-m);min-width:64px;text-align:center;padding:0 8px;" title="Ver setlist do show"></button>
      <button class="ap-btn" onclick="apRepNav(1)" title="Próxima música">▶</button>`;
    bar.querySelector('.ap-controls').before(nav);
  }
  _atualizarRepNav();
}

function _atualizarRepNav() {
  if (!_apRepList.length) return;
  const posBtn = document.getElementById('ap-rep-pos-btn');
  if (posBtn) posBtn.textContent = `${_apRepIdx + 1}/${_apRepList.length} 📋`;
  const prox = _apRepList[_apRepIdx + 1];
  const pe = document.getElementById('ap-proxima');
  if (pe) pe.innerHTML = prox
    ? `<button class="ap-proxima" onclick="apRepNav(1)"><span>Próxima</span><b>${escHtml(prox.titulo)}</b><em>${escHtml(prox.tom || '')}</em> ▶</button>`
    : '<div class="ap-proxima fim">Fim do repertório</div>';

  // Atualiza item ativo no drawer se já existir
  const drawer = document.getElementById('ap-setlist-drawer');
  if (drawer) {
    drawer.querySelectorAll('.ap-drawer-item').forEach((btn, i) => {
      btn.classList.toggle('active', i === _apRepIdx);
      const tm = btn.querySelector('.tm');
      if (tm) {
        tm.textContent = _apRepList[i]?.tom || '';
        tm.style.color = i === _apRepIdx ? 'var(--accent)' : 'var(--text-dim)';
      }
    });
  }
}

function apRepNav(dir) {
  const next = _apRepIdx + dir;
  if (next < 0 || next >= _apRepList.length) return;
  _apRepIdx = next;
  return openApresentacao(_apRepList[_apRepIdx].id, { reusarOverlay: true });
}

function toggleSetlistDrawer() {
  let drawer = document.getElementById('ap-setlist-drawer');
  if (!drawer) {
    const itemsHtml = _apRepList.map((m, i) => `
      <button class="ap-drawer-item ${i === _apRepIdx ? 'active' : ''}" onclick="apRepNavTo(${i})">
        <span class="num">${String(i + 1).padStart(2, '0')}</span>
        <span class="nm">${escHtml(m.titulo)}</span>
        <span class="tm" style="color: ${i === _apRepIdx ? 'var(--accent)' : 'var(--text-dim)'}">${escHtml(m.tom || '')}</span>
      </button>
    `).join('');

    document.getElementById('ap-root').insertAdjacentHTML('beforeend', `
      <div class="ap-drawer" id="ap-setlist-drawer">
        <div class="ap-drawer-h">
          <span>Setlist do Show</span>
          <button class="ap-btn btn-xs btn-icon-only" onclick="toggleSetlistDrawer()">✕</button>
        </div>
        <div class="ap-drawer-list">
          ${itemsHtml}
        </div>
      </div>
    `);
    drawer = document.getElementById('ap-setlist-drawer');
    drawer.offsetHeight; // force reflow
  }
  drawer.classList.toggle('open');
}

function apRepNavTo(idx) {
  if (idx < 0 || idx >= _apRepList.length) return;
  _apRepIdx = idx;
  document.getElementById('ap-setlist-drawer')?.classList.remove('open');
  return openApresentacao(_apRepList[_apRepIdx].id, { reusarOverlay: true });
}

function toggleAutoScroll() {
  _apScrollActive = !_apScrollActive;
  const btn = document.getElementById('ap-scroll-btn');
  cancelAnimationFrame(_apScrollInterval);
  if (_apScrollActive) {
    if (btn) { btn.textContent = '⏸'; btn.classList.add('on'); }
    // Acumula frações de pixel: scrollTop arredonda e velocidades < 1× ficariam paradas
    let ultimo = null, resto = 0;
    const passo = t => {
      const body = document.getElementById('ap-body');
      if (!body || !_apScrollActive) return;
      if (ultimo !== null) {
        resto += _apScrollSpeed * 33 * (t - ultimo) / 1000;
        const px = Math.floor(resto);
        if (px) { body.scrollTop += px; resto -= px; }
        if (noFimDoPalco()) { toggleAutoScroll(); return; }
      }
      ultimo = t;
      _apScrollInterval = requestAnimationFrame(passo);
    };
    _apScrollInterval = requestAnimationFrame(passo);
  } else {
    if (btn) { btn.textContent = '▶'; btn.classList.remove('on'); }
  }
}

function setScrollSpeed(v) {
  _apScrollSpeed = parseFloat(v);
  salvarApPref('speed', _apScrollSpeed);
  const lbl = document.getElementById('ap-speed-val');
  if (lbl) lbl.textContent = parseFloat(v).toFixed(1) + '×';
}

// ── Metrônomo de precisão (Web Audio lookahead + 2/4, 3/4, 4/4 + Tap) ──
function _renderMetroDots() {
  const el = document.getElementById('ap-metro-beats');
  if (!el) return;
  el.innerHTML = Array.from({ length: _apCompasso }, (_, i) =>
    `<div class="metro-dot ${i === 0 ? 'first' : ''}" id="mb-${i}"></div>`
  ).join('');
  const compBtn = document.getElementById('ap-metro-comp');
  if (compBtn) compBtn.textContent = `${_apCompasso}/4`;
}

function alternarCompassoMetro() {
  _apCompasso = _apCompasso === 2 ? 3 : (_apCompasso === 3 ? 4 : 2);
  localStorage.setItem('apCompasso', String(_apCompasso));
  _apBeat = 0;
  _renderMetroDots();
  toast(`Compasso ${_apCompasso}/4`);
}

function ajustarMetroBpm(delta) {
  _apBpm = Math.max(40, Math.min(260, (_apBpm || 80) + delta));
  const info = document.getElementById('ap-metro-info');
  if (info) info.textContent = _apBpm;
}

function tapTempoMetro() {
  const agora = performance.now();
  if (_apTapTimes.length && agora - _apTapTimes[_apTapTimes.length - 1] > 2000) _apTapTimes = [];
  _apTapTimes.push(agora);
  if (_apTapTimes.length > 5) _apTapTimes.shift();
  if (_apTapTimes.length >= 2) {
    let soma = 0;
    for (let i = 1; i < _apTapTimes.length; i++) soma += _apTapTimes[i] - _apTapTimes[i - 1];
    const mediaMs = soma / (_apTapTimes.length - 1);
    const novoBpm = Math.max(40, Math.min(260, Math.round(60000 / mediaMs)));
    _apBpm = novoBpm;
    const info = document.getElementById('ap-metro-info');
    if (info) info.textContent = _apBpm;
  }
}

function toggleMetronomo() {
  _apMetroActive = !_apMetroActive;
  const btn    = document.getElementById('ap-metro-btn');
  const toggle = document.getElementById('ap-metro-toggle');
  const panel  = document.getElementById('ap-metro');
  if (_apMetroActive) {
    if (btn) btn.classList.add('on');
    if (panel) panel.style.display = 'flex';
    if (toggle) { toggle.textContent = '⏸'; toggle.className = 'metro-toggle'; }
    _renderMetroDots();

    // Inicializa AudioContext no fluxo do clique para contornar restrições do iOS
    if (!_apAudioCtx) {
      _apAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (_apAudioCtx.state === 'suspended') {
      _apAudioCtx.resume();
    }
    _startMetronomo();
  } else {
    if (btn) btn.classList.remove('on');
    if (panel) panel.style.display = 'none';
    if (toggle) { toggle.textContent = '▶'; toggle.className = 'metro-toggle off'; }
    clearInterval(_apMetroInterval);
  }
}

function _agendarCliqueMetro(beatNum, tempo) {
  try {
    if (_apAudioCtx) {
      const osc = _apAudioCtx.createOscillator();
      const gain = _apAudioCtx.createGain();
      osc.connect(gain);
      gain.connect(_apAudioCtx.destination);
      osc.frequency.setValueAtTime(beatNum === 0 ? 1100 : 800, tempo);
      gain.gain.setValueAtTime(beatNum === 0 ? 0.22 : 0.14, tempo);
      gain.gain.exponentialRampToValueAtTime(0.001, tempo + 0.04);
      osc.start(tempo);
      osc.stop(tempo + 0.045);
    }
  } catch (e) {}

  const atrasoMs = _apAudioCtx ? Math.max(0, (tempo - _apAudioCtx.currentTime) * 1000) : 0;
  setTimeout(() => {
    if (!_apMetroActive) return;
    for (let i = 0; i < _apCompasso; i++) {
      document.getElementById('mb-' + i)?.classList.remove('on');
    }
    document.getElementById('mb-' + beatNum)?.classList.add('on');
  }, atrasoMs);
}

function _startMetronomo() {
  clearInterval(_apMetroInterval);
  _apBeat = 0;
  _apNextNoteTime = _apAudioCtx ? _apAudioCtx.currentTime + 0.03 : 0;
  const scheduleAhead = 0.1; // segundos
  _apMetroInterval = setInterval(() => {
    if (!_apMetroActive || !_apAudioCtx) return;
    while (_apNextNoteTime < _apAudioCtx.currentTime + scheduleAhead) {
      _agendarCliqueMetro(_apBeat, _apNextNoteTime);
      _apNextNoteTime += 60 / Math.max(40, _apBpm);
      _apBeat = (_apBeat + 1) % _apCompasso;
    }
  }, 25);
}

// ── Pedal Bluetooth (passador de páginas) ──────────────────────────────
// Esses pedais são teclados de duas teclas; o par enviado depende do modo escolhido no pedal
const PEDAL_AVANCA = ['PageDown', 'ArrowDown', 'ArrowRight', 'Enter', ' '];
const PEDAL_VOLTA  = ['PageUp', 'ArrowUp', 'ArrowLeft'];
const TECLA_POR_CODIGO = { 13: 'Enter', 32: ' ', 33: 'PageUp', 34: 'PageDown', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown' };

// iPhone/iPad antigos informam "UIKeyInputDownArrow" em vez de "ArrowDown"; outros só trazem code ou keyCode
function teclaPedal(e) {
  let k = e.key || '';
  const ios = k.match(/^UIKeyInput(Up|Down|Left|Right)Arrow$/) || k.match(/^UIKeyInput(PageUp|PageDown)$/);
  if (ios) k = ios[1].startsWith('Page') ? ios[1] : 'Arrow' + ios[1];
  if (k === 'Spacebar') k = ' ';
  if (k && k !== 'Unidentified') return k;
  if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.code)) return e.code;
  if (e.code === 'Space') return ' ';
  return TECLA_POR_CODIGO[e.keyCode] || k;
}
let _apPedal = localStorage.getItem('apPedal') === 'true';
let _apPedalTroca = 0;

function garantirFocoPedal() {
  const sink = document.getElementById('ap-pedal-sink');
  if (sink && document.activeElement !== sink) {
    try { sink.focus({ preventScroll: true }); } catch (err) {}
  }
}

function togglePedal() {
  _apPedal = !_apPedal;
  localStorage.setItem('apPedal', _apPedal);
  document.getElementById('ap-pedal-btn')?.classList.toggle('on', _apPedal);
  garantirFocoPedal();
  if (_apPedal) abrirTestePedal();
  else { fecharTestePedal(); toast('Modo pedal desligado'); }
}

// Mostra na tela o que cada pisada envia, para conferir o modo do pedal
function abrirTestePedal() {
  fecharTestePedal();
  garantirFocoPedal();
  document.getElementById('ap-root')?.insertAdjacentHTML('beforeend', `
    <div class="pedal-teste" id="pedal-teste">
      <div class="pedal-teste-t">🦶 Teste do pedal</div>
      <div class="pedal-teste-s">Pise em cada lado do pedal. Aqui aparece o que o app recebeu.</div>
      <div class="pedal-teste-log" id="pedal-teste-log"><div class="pedal-nada">Nada recebido ainda…</div></div>
      <div class="pedal-teste-s">Se nada aparecer: no iPhone dê um toque na tela para ativar o foco, confira o seletor de modo do pedal e certifique-se de que "Acesso Total ao Teclado" está desligado no iOS.</div>
      <button class="btn btn-primary btn-sm" onclick="fecharTestePedal()">Pronto, usar o pedal</button>
    </div>`);
}

function fecharTestePedal() {
  document.getElementById('pedal-teste')?.remove();
  garantirFocoPedal();
}

function registrarTestePedal(texto, ok) {
  const log = document.getElementById('pedal-teste-log');
  if (!log) return false;
  log.querySelector('.pedal-nada')?.remove();
  const linha = document.createElement('div');
  linha.className = ok ? 'pedal-ok' : 'pedal-ruim';
  linha.textContent = texto;
  log.prepend(linha);
  while (log.children.length > 5) log.lastChild.remove();
  return true;
}

function pedalPasso(dir) {
  const b = document.getElementById('ap-body');
  // Logo depois de trocar de música o pedal é ignorado: pisada dupla não pula nem rola a música nova
  if (!b || Date.now() - _apPedalTroca < 700) return;
  const noLimite = dir > 0 ? noFimDoPalco() : b.scrollTop <= 4;
  if (!noLimite) {
    b.scrollBy({ top: dir * Math.max(120, b.clientHeight * 0.8), behavior: 'smooth' });
    return;
  }
  const alvo = _apRepIdx + dir;
  if (!_apRepList.length || alvo < 0 || alvo >= _apRepList.length) {
    if (dir > 0) toast(_apRepList.length ? 'Fim do repertório' : 'Fim da música');
    return;
  }
  _apPedalTroca = Date.now();
  apRepNav(dir);
}

function apKeyHandler(e) {
  if (document.getElementById('pw-modal-root')) return;
  if (e.key === 'Escape') {
    if (document.getElementById('cavaco-pop')) { fecharDiagramaCavaco(); return; }
    closeApresentacao();
    return;
  }
  const ehSink = e.target?.id === 'ap-pedal-sink';
  if (ehSink && e.target) e.target.value = '';
  if (document.getElementById('pedal-teste')) {
    e.preventDefault();
    const k = teclaPedal(e);
    const nome = k === ' ' ? 'Espaço' : k || '(sem nome)';
    if (PEDAL_AVANCA.includes(k)) registrarTestePedal(`✓ ${nome} — vai avançar`, true);
    else if (PEDAL_VOLTA.includes(k)) registrarTestePedal(`✓ ${nome} — vai voltar`, true);
    else registrarTestePedal(`✗ ${nome} (código ${e.keyCode || '?'}) — tecla que o app não usa para o pedal`, false);
    return;
  }
  const tecla = teclaPedal(e);
  if (_apPedal && (PEDAL_AVANCA.includes(tecla) || PEDAL_VOLTA.includes(tecla)) && (ehSink || (e.target?.tagName !== 'INPUT' && e.target?.tagName !== 'TEXTAREA'))) {
    e.preventDefault();
    if (!e.repeat) pedalPasso(PEDAL_AVANCA.includes(tecla) ? 1 : -1);
    return;
  }
  if (e.key === 'd' || e.key === 'D') { e.preventDefault(); togglePedal(); return; }
  if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); toggleAutoScroll(); return; }
  if (e.key === 'PageDown' || e.key === 'ArrowDown') {
    e.preventDefault();
    if (e.key === 'PageDown' && _apRepList.length && noFimDoPalco()) { apRepNav(1); return; }
    const b = document.getElementById('ap-body');
    if (b) b.scrollTop += (e.key === 'PageDown' ? 350 : 80);
    return;
  }
  if (e.key === 'PageUp' || e.key === 'ArrowUp') {
    e.preventDefault();
    const b = document.getElementById('ap-body');
    if (b) b.scrollTop -= (e.key === 'PageUp' ? 350 : 80);
    return;
  }
  if (e.key === 'ArrowRight' || e.key === 'n' || e.key === 'N') {
    if (_apRepList && _apRepList.length > 0) {
      e.preventDefault();
      apRepNav(1);
      return;
    }
  }
  if (e.key === 'ArrowLeft' || e.key === 'p' || e.key === 'P') {
    if (_apRepList && _apRepList.length > 0) {
      e.preventDefault();
      apRepNav(-1);
      return;
    }
  }
  if (e.key === '+' || e.key === '=' || e.key === '♯') {
    e.preventDefault(); transposeStage(1); return;
  }
  if (e.key === '-' || e.key === '_' || e.key === '♭') {
    e.preventDefault(); transposeStage(-1); return;
  }
  if (e.key === 'm' || e.key === 'M') {
    e.preventDefault(); toggleMetronomo(); return;
  }
  if (e.key === 'g' || e.key === 'G') {
    e.preventDefault(); toggleApViewMode(); return;
  }
  if (e.key === '[' || e.key === '{') {
    e.preventDefault(); changeApZoom(-0.1); return;
  }
  if (e.key === ']' || e.key === '}') {
    e.preventDefault(); changeApZoom(0.1); return;
  }
}

function closeApresentacao(resetRep = true) {
  cancelAnimationFrame(_apScrollInterval);
  clearInterval(_apMetroInterval);
  _apScrollActive = false;
  _apMetroActive = false;
  _apTransposeDiff = 0;

  // Reseta UI do metrônomo se estava ativo
  const metroBtn = document.getElementById('ap-metro-btn');
  const metroPanel = document.getElementById('ap-metro');
  if (metroBtn) metroBtn.classList.remove('on');
  if (metroPanel) metroPanel.style.display = 'none';

  // Reseta UI do auto-scroll
  const scrollBtn = document.getElementById('ap-scroll-btn');
  if (scrollBtn) { scrollBtn.textContent = '▶'; scrollBtn.classList.remove('on'); }

  releaseWakeLock();
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  document.removeEventListener('keydown', apKeyHandler);
  document.getElementById('cavaco-pop')?.remove();
  document.getElementById('ap-root')?.remove();
  _apMusicaAtual = null;

  if (resetRep) {
    _apRepList = [];
    _apRepIdx = -1;
    _apTranspSessao = {};
  }
}

// ── Stats ──────────────────────────────────────────────────────────────
async function renderStats() {
  const stats = await api.get('/api/stats');
  const horas = Math.floor(stats.duracao_total_min/60);
  const mins  = Math.round(stats.duracao_total_min % 60);
  const durStr = stats.duracao_total_min > 0 ? (horas > 0 ? `${horas}h ${mins}min` : `${mins}min`) : '—';
  const favPct = stats.total_musicas > 0 ? Math.round(stats.total_favoritas/stats.total_musicas*100) : 0;
  const maxArt = stats.top_artistas[0]?.n || 1;
  const maxTom = stats.por_tom[0]?.n || 1;

  document.getElementById('app-main').innerHTML = `
    <div class="page-bar">
      <div class="page-title-block">
        <div class="page-title">Estatísticas <em>da biblioteca</em></div>
        <div class="page-sub">Visão geral do acervo, artistas, tons e estilos</div>
      </div>
    </div>

    <div class="page-body">
      <div class="stats-grid">
        <div class="card stat-tile">
          <div class="stat-tile-label">Músicas</div>
          <div class="stat-tile-num">${stats.total_musicas}</div>
          <div class="stat-tile-sub">cifras catalogadas</div>
        </div>
        <div class="card stat-tile">
          <div class="stat-tile-label">Favoritas</div>
          <div class="stat-tile-num" style="color:var(--accent)">${stats.total_favoritas}</div>
          <div class="stat-tile-sub">${favPct}% do acervo</div>
        </div>
        <div class="card stat-tile">
          <div class="stat-tile-label">Repertórios</div>
          <div class="stat-tile-num">${stats.total_repertorios}</div>
          <div class="stat-tile-sub">prontos para o palco</div>
        </div>
        <div class="card stat-tile">
          <div class="stat-tile-label">Duração total</div>
          <div class="stat-tile-num">${durStr}</div>
          <div class="stat-tile-sub">somando todo o acervo</div>
        </div>
      </div>

      <div class="stats-cols">
        <div class="card">
          <div class="card-h"><div class="card-title">Artistas mais cadastrados</div></div>
          ${stats.top_artistas.map(a=>`
            <div class="bar-row">
              <div class="bar-label">${escHtml(a.artista)}</div>
              <div class="bar-track"><div class="bar-fill" style="width:${Math.round(a.n/maxArt*100)}%"></div></div>
              <div class="bar-val">${a.n}</div>
            </div>`).join('') || '<div style="color:var(--text-dim);font-size:13px">Nenhum dado ainda</div>'}
        </div>
        <div class="card">
          <div class="card-h"><div class="card-title">Distribuição por tom</div></div>
          <div class="tons-grid">
            ${stats.por_tom.map(t=>`
              <div class="tom-cell" style="background:color-mix(in oklab, var(--accent) ${Math.round(t.n/maxTom*15)}%, transparent)">
                <div class="t">${escHtml(t.tom)}</div>
                <div class="n">${t.n}</div>
              </div>`).join('') || '<div style="color:var(--text-dim);font-size:13px">Nenhum dado ainda</div>'}
          </div>
        </div>
      </div>

      ${stats.top_tags.length ? `
        <div class="card">
          <div class="card-h"><div class="card-title">Nuvem de estilos</div></div>
          <div class="tagcloud">
            ${stats.top_tags.map(t=>`
              <span class="tag-cloud-item" style="font-size:${12 + t.n * 1.4}px">
                ${escHtml(t.tag)}<span class="n">${t.n}</span>
              </span>`).join('')}
          </div>
        </div>
      ` : ''}
    </div>`;
}

// ══════════════════════════════════════════════════════════════════════
// REPERTÓRIOS
// ══════════════════════════════════════════════════════════════════════
let allReps = [];

async function renderRepertorios() {
  allReps = await api.get('/api/repertorios');

  // Update sidebar count
  const nc = document.getElementById('nav-count-reps');
  if (nc) nc.textContent = allReps.length;

  document.getElementById('app-main').innerHTML = `
    <div class="page-bar">
      <div class="page-title-block">
        <div class="page-title">Repertórios <em>do palco</em></div>
        <div class="page-sub">${allReps.length} repertório${allReps.length!==1?'s':''} · QR & PDF integrados</div>
      </div>
      <div class="page-actions">
        <button class="btn btn-ghost btn-sm" onclick="openBackup()">Backup</button>
        <button class="btn btn-primary" onclick="openNovoRep()">+ Novo repertório</button>
      </div>
    </div>

    <div class="page-body">
      ${allReps.length===0 ? `
        <div class="empty">
          <h3>Nenhuma lista criada</h3>
          <p>Crie um repertório e organize as músicas para o próximo show.</p>
          <button class="btn btn-primary" onclick="openNovoRep()">+ Criar repertório</button>
        </div>
      ` : `
        <div class="repgrid">
          ${allReps.map(r => {
            const songs = r.musicas||[];
            const durTotal = songs.reduce((acc,s)=>acc+(s.duracao_min||0),0);
            const min = Math.floor(durTotal);
            const durStr = durTotal > 0 ? (min >= 60 ? `${Math.floor(min/60)}h ${min%60}min` : `${min}min`) : '';
            const nomeEsc = jsArg(r.nome);
            return `
              <div class="rep-card" onclick="openEditRep('${r.id}')">
                <div class="rep-card-bar"></div>
                <div>
                  <div class="rep-name">${escHtml(r.nome)}</div>
                  <div class="rep-desc">${songs.length} música${songs.length!==1?'s':''}${durStr?' · '+durStr:''}</div>
                </div>
                <div class="rep-songs-mini">
                  ${songs.slice(0,5).map((s,i)=>`
                    <div class="rep-song-mini">
                      <span class="num">${String(i+1).padStart(2,'0')}</span>
                      <span class="nm">${escHtml(s.titulo)}</span>
                      <span class="tm">${s.tom||''}</span>
                    </div>
                  `).join('')}
                  ${songs.length>5 ? `<div class="rep-song-mini"><span class="num">···</span><span class="nm" style="color:var(--text-faint)">+ ${songs.length-5} músicas</span></div>` : ''}
                  ${songs.length===0 ? `<div style="color:var(--text-faint);font-size:12px;padding:8px 10px">Setlist vazio — adicione músicas</div>` : ''}
                </div>
                <div class="rep-foot">
                  <div class="rep-stats">
                    <span><b>${songs.length}</b> músicas</span>
                    ${durStr ? `<span><b>${durStr}</b></span>` : ''}
                  </div>
                  <div style="display:flex;gap:6px" onclick="event.stopPropagation()">
                    <button class="btn btn-quiet btn-sm" onclick="duplicarRep('${r.id}',${nomeEsc})" title="Duplicar repertório">⧉</button>
                    <button class="btn btn-quiet btn-sm" onclick="openQRCode('${r.id}',${nomeEsc})">QR</button>
                    <button class="btn btn-quiet btn-sm" onclick="gerarPDF('${r.id}',${nomeEsc})">PDF</button>
                    <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();openPalcoRep('${r.id}')">▶ Palco</button>
                  </div>
                </div>
              </div>`;
          }).join('')}
        </div>
      `}
    </div>`;
}

function openNovoRep() {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">Novo Repertório</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="form-group">
      <label>Nome do Evento / Lista</label>
      <input id="rep-nome" placeholder="Ex: Casamento Especial João e Maria" onkeydown="if(event.key==='Enter')doNovoRep()">
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-primary" onclick="doNovoRep()">Gerar Lista →</button>
    </div>`, 'modal-sm');
  document.getElementById('rep-nome').focus();
}

async function doNovoRep() {
  const nome = document.getElementById('rep-nome').value.trim();
  if(!nome) { toast('Digite um nome válido','err'); return; }
  try {
    const r = await api.post('/api/repertorios', {nome});
    if(r.erro) throw new Error(r.erro);
    closeModal();
    await renderRepertorios();
    setTimeout(()=>openEditRep(r.id), 200);
  } catch(e) {
    toast('❌ ' + e.message, 'err');
  }
}

// ── Editar repertório ──────────────────────────────────────────────────
let editRep = null;
let dragSrc = null;
let _repTodasMusicas = [];
let _repDispTom = '';
let _repDispTag = '';

async function duplicarRep(id, nome) {
  try {
    const r = await api.post(`/api/repertorios/${id}/duplicar`, {});
    if (r.erro) throw new Error(r.erro);
    toast(r.offline ? '💾 Repertório duplicado localmente' : `✅ Repertório “${r.nome || nome + ' (cópia)'}” criado!`);
    await renderRepertorios();
  } catch (e) {
    toast('❌ ' + e.message, 'err');
  }
}

function _renderRepSelectedItems(musicas) {
  return (musicas || []).map(m => `
    <div class="drag-item" draggable="true" data-id="${m.id}"
      ondragstart="dragSrc=this;this.classList.add('dragging')"
      ondragend="this.classList.remove('dragging')">
      <span class="drag-handle" title="Arrastar para reordenar">⠿</span>
      <div class="drag-arrows" style="display:flex;flex-direction:column;gap:1px;margin-right:2px;flex-shrink:0;">
        <button class="btn btn-quiet btn-xs btn-icon-only" onclick="event.stopPropagation();moveSongInRep('${m.id}', -1)" title="Mover para cima" style="padding:0;width:18px;height:14px;line-height:1;font-size:8px;display:flex;align-items:center;justify-content:center;">▲</button>
        <button class="btn btn-quiet btn-xs btn-icon-only" onclick="event.stopPropagation();moveSongInRep('${m.id}', 1)" title="Mover para baixo" style="padding:0;width:18px;height:14px;line-height:1;font-size:8px;display:flex;align-items:center;justify-content:center;">▼</button>
      </div>
      <div class="di-info">
        <div class="di-title">${escHtml(m.titulo)}</div>
        <div class="di-artist">${escHtml(m.artista)} · <span>${escHtml(m.tom)}</span></div>
      </div>
      <button class="btn btn-quiet btn-xs btn-icon-only" onclick="removerDaLista('${m.id}')" title="Remover da lista">✕</button>
    </div>
  `).join('') || '<div style="color:var(--text-faint);font-size:13px;text-align:center;padding:40px 0;border:1px dashed var(--line);border-radius:var(--radius-xs)">Setlist vazio. Adicione músicas →</div>';
}

async function openEditRep(id) {
  const reps = await api.get('/api/repertorios');
  editRep = reps.find(r => r.id === id);
  if (!editRep) return;
  _repTodasMusicas = await carregarMusicasMem(false);
  _repDispTom = '';
  _repDispTag = '';
  const selecionadasIds = (editRep.musicas || []).map(m => m.id);
  const disponiveis = _repTodasMusicas.filter(m => !selecionadasIds.includes(m.id));
  const tonsDisp = [...new Set(_repTodasMusicas.map(m => m.tom).filter(Boolean))].sort();
  const tagsDisp = [...new Set(_repTodasMusicas.flatMap(m => m.tags || []))].sort();

  modal(`
    <div class="modal-header">
      <h3 class="modal-title">📋 ${escHtml(editRep.nome)}</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>

    <div class="form-group" style="margin-bottom:24px">
      <label>Modificar Nome</label>
      <div style="display:flex;gap:12px">
        <input id="rep-edit-nome" value="${escAttr(editRep.nome)}" style="flex:1" onkeydown="if(event.key==='Enter')saveRepNome('${id}')">
        <button class="btn btn-ghost" onclick="saveRepNome('${id}')">Salvar</button>
      </div>
    </div>

    <div class="two-col">
      <!-- Músicas selecionadas -->
      <div style="background:rgba(255,255,255,0.02);border:1px solid var(--line);border-radius:var(--radius-sm);padding:16px">
        <div class="col-title">
          <span id="rep-selected-count">Setlist Atual (${(editRep.musicas||[]).length})</span>
        </div>
        <div class="drag-list" id="drag-selected" ondragover="event.preventDefault()" ondrop="onDrop(event,'selected')">
          ${_renderRepSelectedItems(editRep.musicas)}
        </div>
      </div>

      <!-- Disponíveis -->
      <div style="background:rgba(255,255,255,0.02);border:1px solid var(--line);border-radius:var(--radius-sm);padding:16px">
        <div class="col-title" id="rep-avail-count">Adicionar Novas (${disponiveis.length})</div>
        <input placeholder="Buscar na biblioteca..." id="rep-avail-search" style="margin-bottom:8px;" oninput="filtrarDisp()">
        <div class="rep-disp-filters">
          <select id="rep-avail-tom" onchange="_repDispTom=this.value;filtrarDisp()">
            <option value="">Tom: Todos</option>
            ${tonsDisp.map(t => `<option value="${escAttr(t)}">${escHtml(t)}</option>`).join('')}
          </select>
          <select id="rep-avail-tag" onchange="_repDispTag=this.value;filtrarDisp()">
            <option value="">Estilo: Todos</option>
            ${tagsDisp.map(t => `<option value="${escAttr(t)}">${escHtml(t)}</option>`).join('')}
          </select>
        </div>
        <div class="avail-scroll" id="avail-list">
          ${renderDisponiveis(disponiveis)}
        </div>
      </div>
    </div>

    <div class="modal-footer">
      <button class="btn btn-danger btn-sm" onclick="delRep('${id}',${jsArg(editRep.nome)},true)">🗑️ Excluir Geral</button>
      <button class="btn btn-ghost btn-sm" onclick="closeModal();duplicarRep('${id}',${jsArg(editRep.nome)})">⧉ Duplicar</button>
      <button class="btn btn-ghost" onclick="closeModal()">Sair</button>
      <button class="btn btn-green" onclick="closeModal();gerarPDF('${id}',${jsArg(editRep.nome)})">📄 Baixar Livro em PDF</button>
    </div>`, 'modal-lg');
  ligarArrasteRep();
}

function renderDisponiveis(lista) {
  if(!lista.length) return '<div style="color:var(--text-dim);font-size:13px;text-align:center;padding:40px 0; border:1px dashed var(--line); border-radius:12px;">Busca não encontrada</div>';
  return lista.map(m=>`
    <div class="avail-item" onclick="adicionarNaLista('${m.id}')">
      <div class="di-info" style="flex:1">
        <div class="di-title">${escHtml(m.titulo)}</div>
        <div class="di-artist">${escHtml(m.artista)} · <span>${escHtml(m.tom)}</span></div>
      </div>
      <button class="btn btn-primary btn-xs btn-icon-only">+</button>
    </div>`).join('');
}

async function filtrarDisp(qArg) {
  const inputEl = document.getElementById('rep-avail-search');
  const q = qArg !== undefined ? qArg : (inputEl ? inputEl.value : '');
  const todas = _repTodasMusicas.length ? _repTodasMusicas : await carregarMusicasMem(false);
  const qNorm = removeAccents(q).toLowerCase();
  const selIds = getSelectedIds();
  const disp = todas.filter(m => {
    if (selIds.includes(m.id)) return false;
    if (_repDispTom && m.tom !== _repDispTom) return false;
    if (_repDispTag && !(m.tags || []).includes(_repDispTag)) return false;
    if (!qNorm) return true;
    const titNorm = removeAccents(m.titulo || '').toLowerCase();
    const artNorm = removeAccents(m.artista || '').toLowerCase();
    const tomNorm = removeAccents(m.tom || '').toLowerCase();
    return titNorm.includes(qNorm) || artNorm.includes(qNorm) || tomNorm.includes(qNorm);
  });
  const el = document.getElementById('avail-list');
  if (el) el.innerHTML = renderDisponiveis(disp);
  const countEl = document.getElementById('rep-avail-count');
  if (countEl) countEl.textContent = `Adicionar Novas (${disp.length})`;
}

// Reordenação por arraste com Pointer Events (funciona no toque do iPhone/Android e no mouse)
let _repDrag = null;

function _limparArrasteRep() {
  if (!_repDrag) return;
  _repDrag.fantasma?.remove();
  _repDrag.item?.classList.remove('dragging');
  document.querySelector('#drag-selected .drag-alvo')?.classList.remove('drag-alvo');
  _repDrag = null;
}

function ligarArrasteRep() {
  const list = document.getElementById('drag-selected');
  if (!list || list.dataset.touchDragBound) return;
  list.dataset.touchDragBound = '1';
  list.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return; // mouse usa drag nativo ou alça
    const handle = e.target.closest('.drag-handle');
    const item = handle?.closest('.drag-item');
    if (!item) return;
    e.preventDefault();
    const f = document.createElement('div');
    f.className = 'gr-fantasma';
    f.textContent = item.querySelector('.di-title')?.textContent || 'Música';
    document.body.appendChild(f);
    f.style.left = `${e.clientX}px`;
    f.style.top = `${e.clientY}px`;
    item.classList.add('dragging');
    _repDrag = { id: item.dataset.id, item, fantasma: f, pointerId: e.pointerId };
  });
  list.addEventListener('touchmove', e => { if (_repDrag) e.preventDefault(); }, { passive: false });
}

document.addEventListener('pointermove', e => {
  if (!_repDrag || e.pointerId !== _repDrag.pointerId) return;
  e.preventDefault();
  _repDrag.fantasma.style.left = `${e.clientX}px`;
  _repDrag.fantasma.style.top = `${e.clientY}px`;
  const alvo = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#drag-selected .drag-item');
  document.querySelector('#drag-selected .drag-alvo')?.classList.remove('drag-alvo');
  if (alvo && alvo !== _repDrag.item) alvo.classList.add('drag-alvo');
});

document.addEventListener('pointerup', e => {
  if (!_repDrag || e.pointerId !== _repDrag.pointerId) return;
  const origemId = _repDrag.id;
  const alvo = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#drag-selected .drag-item');
  const alvoId = alvo?.dataset?.id;
  _limparArrasteRep();
  if (!alvoId || alvoId === origemId) return;
  const ids = getSelectedIds();
  const de = ids.indexOf(origemId), para = ids.indexOf(alvoId);
  if (de === -1 || para === -1) return;
  ids.splice(para, 0, ids.splice(de, 1)[0]);
  salvarMusicasRep(ids);
});

document.addEventListener('pointercancel', _limparArrasteRep);

// A lista vem da memória, nunca da tela: uma janela fechando perde os ids e gravaria o repertório vazio
function getSelectedIds() {
  return (editRep?.musicas || []).map(m => m.id);
}

async function salvarMusicasRep(ids) {
  const rep = editRep;
  if (!rep) return;
  const r = await api.put(`/api/repertorios/${rep.id}`, {musicas: ids});
  if (r && r.erro) { toast('❌ ' + r.erro, 'err'); return; }
  const reps = await api.get('/api/repertorios');
  const novo = reps.find(x => x.id === rep.id);
  if (novo && editRep && editRep.id === rep.id) editRep = novo;
  await refreshEditRepLists();
}

async function refreshEditRepLists() {
  if (!editRep) return;
  const selectedContainer = document.getElementById('drag-selected');
  const countEl = document.getElementById('rep-selected-count');
  if (countEl) countEl.textContent = `Setlist Atual (${(editRep.musicas||[]).length})`;

  if (selectedContainer) {
    selectedContainer.innerHTML = _renderRepSelectedItems(editRep.musicas);
  }

  await filtrarDisp();
  renderRepertorios();
}

async function adicionarNaLista(musicaId) {
  const selIds = getSelectedIds();
  if (!editRep || selIds.includes(musicaId)) return;
  await salvarMusicasRep([...selIds, musicaId]);
}

async function removerDaLista(musicaId) {
  const selIds = getSelectedIds();
  if (!selIds.includes(musicaId)) return;
  await salvarMusicasRep(selIds.filter(id => id !== musicaId));
}

async function moveSongInRep(musicaId, direction) {
  const selIds = getSelectedIds();
  const idx = selIds.indexOf(musicaId);
  const targetIdx = idx + direction;
  if (idx === -1 || targetIdx < 0 || targetIdx >= selIds.length) return;
  [selIds[idx], selIds[targetIdx]] = [selIds[targetIdx], selIds[idx]];
  await salvarMusicasRep(selIds);
}

async function saveRepNome(id) {
  const nome = document.getElementById('rep-edit-nome').value.trim();
  if(!nome) return;
  await api.put(`/api/repertorios/${id}`, {nome});
  toast('✅ Nome alterado!');
  editRep.nome = nome;
  document.querySelector('.modal-title').textContent = '📋 ' + nome;
  renderRepertorios();
}

function onDrop(event, zone) {
  event.preventDefault();
  const src = dragSrc;
  dragSrc = null;
  const target = event.target.closest('.drag-item');
  if (!src || !target || target === src) return;
  const ids = getSelectedIds();
  const de = ids.indexOf(src.dataset.id), para = ids.indexOf(target.dataset.id);
  if (de === -1 || para === -1) return;
  ids.splice(para, 0, ids.splice(de, 1)[0]);
  salvarMusicasRep(ids);
}

async function delRep(id, nome, fromModal=false) {
  confirm_del(`Excluir repertório "<strong>${escHtml(nome)}</strong>"?`, async()=>{
    await api.del(`/api/repertorios/${id}`);
    if(fromModal) closeModal();
    toast('🗑️ Repertório apagado');
    renderRepertorios();
  });
}

// ══════════════════════════════════════════════════════════════════════
// GERAR PDF
// ══════════════════════════════════════════════════════════════════════
function gerarPDF(id, nome) {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">📄 Gerar PDF — ${escHtml(nome)}</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div style="display:flex;flex-direction:column;gap:10px;padding:8px 0 16px">
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_downloadPDF('${id}',${jsArg(nome)},'completo')">
        <span style="font-size:18px">📚</span>
        <div style="text-align:left">
          <div style="font-weight:600;margin-bottom:2px">PDF Completo</div>
          <div style="font-size:12px;color:var(--text-dim)">Cifra com letra + mapa de acordes para cada música</div>
        </div>
      </button>
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_downloadPDF('${id}',${jsArg(nome)},'cifra')">
        <span style="font-size:18px">🎵</span>
        <div style="text-align:left">
          <div style="font-weight:600;margin-bottom:2px">Só Cifras e Letras</div>
          <div style="font-size:12px;color:var(--text-dim)">Acordes acima da letra, sem mapa de grade</div>
        </div>
      </button>
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_downloadPDF('${id}',${jsArg(nome)},'tabela')">
        <span style="font-size:18px">🗂️</span>
        <div style="text-align:left">
          <div style="font-weight:600;margin-bottom:2px">Só Mapa de Acordes</div>
          <div style="font-size:12px;color:var(--text-dim)">Grade de compassos por seção, sem letra</div>
        </div>
      </button>
      <button class="btn btn-ghost pdf-opt-btn" onclick="closeModal();_downloadPDF('${id}',${jsArg(nome)},'setlist')">
        <span style="font-size:18px">🎤</span>
        <div style="text-align:left">
          <div style="font-weight:600;margin-bottom:2px">Lista de Palco</div>
          <div style="font-size:12px;color:var(--text-dim)">Título, artista e tom em letra grande — para ver a sequência no show</div>
        </div>
      </button>
    </div>`, 'modal-sm');
}

async function _downloadPDF(id, nome, modo) {
  loading(`Gerando PDF...`);
  try {
    const resp = await fetch(`/api/repertorios/${id}/pdf?modo=${modo}`);
    if(!resp.ok) {
      const err = await resp.json();
      throw new Error(err.erro||'Erro desconhecido');
    }
    const blob = await resp.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = nome.replace(/[^a-z0-9]/gi,'_') + `_${modo}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
    toast('✅ PDF baixado com sucesso!');
  } catch(e) {
    toast('❌ ' + e.message, 'err');
  } finally {
    unload();
  }
}

// ── QR Code ────────────────────────────────────────────────────────────
function openQRCode(rid, nome) {
  modal(`
    <div class="modal-header">
      <h3 class="modal-title">QR Code — ${escHtml(nome)}</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div style="text-align:center;padding:20px">
      <div style="font-size:13px;color:var(--text-dim);margin-bottom:16px">Escaneie para ver a lista de músicas</div>
      <img src="/api/repertorios/${rid}/qrcode" alt="QR Code" style="width:220px;height:220px;border-radius:12px;border:4px solid var(--line)">
      <div style="margin-top:16px">
        <a href="/api/repertorios/${rid}/qrcode" download="${nome.replace(/\s+/g,'_')}_qr.png" class="btn btn-ghost btn-sm">⬇️ Baixar PNG</a>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="closeModal()">Fechar</button>
    </div>`, 'modal-sm');
}

// ── Aparência / Personalização ─────────────────────────────────────────
const ACCENT_PRESETS = {
  gold:    { hex: '#d4a853', hex2: '#e5b966' },
  copper:  { hex: '#d18a5d', hex2: '#e6a075' },
  emerald: { hex: '#67c39a', hex2: '#8ad8b6' },
  indigo:  { hex: '#9b8fe8', hex2: '#b4a8ff' },
  bone:    { hex: '#e8ddc8', hex2: '#f5ecd8' },
};

const FONT_PRESETS = {
  fraunces: { display: "'Fraunces', 'Playfair Display', serif" },
  sansonly: { display: "'DM Sans', system-ui, sans-serif" },
};

function applyAppearance() {
  const bg = localStorage.getItem('sm-bg') || 'midnight';
  const density = localStorage.getItem('sm-density') || 'cozy';
  const cards = localStorage.getItem('sm-cards') || 'glass';
  const layout = localStorage.getItem('sm-layout') || 'sidebar';
  const accent = localStorage.getItem('sm-accent') || 'gold';
  const font = localStorage.getItem('sm-font') || 'fraunces';

  const root = document.documentElement;
  root.setAttribute('data-bg', bg);
  root.setAttribute('data-density', density);
  root.setAttribute('data-cards', cards);
  root.setAttribute('data-layout', layout);
  
  const a = ACCENT_PRESETS[accent] || ACCENT_PRESETS.gold;
  root.style.setProperty('--accent', a.hex);
  root.style.setProperty('--accent-2', a.hex2);
  
  const f = FONT_PRESETS[font] || FONT_PRESETS.fraunces;
  root.style.setProperty('--font-d', f.display);
}

function saveAppearanceKey(key, value) {
  localStorage.setItem(key, value);
  applyAppearance();
}
const saveApperanceKey = saveAppearanceKey;

function limparSenhaAdmin() {
  localStorage.removeItem('adminPassword');
  toast('🔒 Senha removida deste dispositivo');
  openAparencia();
}

function openAparencia() {
  const bg = localStorage.getItem('sm-bg') || 'midnight';
  const density = localStorage.getItem('sm-density') || 'cozy';
  const cards = localStorage.getItem('sm-cards') || 'glass';
  const accent = localStorage.getItem('sm-accent') || 'gold';
  const font = localStorage.getItem('sm-font') || 'fraunces';
  const temSenha = !!localStorage.getItem('adminPassword');

  modal(`
    <div class="modal-header">
      <h3 class="modal-title">✨ Ajustes de Aparência</h3>
      <button class="close-btn" onclick="closeModal()">×</button>
    </div>
    <div class="form-group" style="margin-bottom: 14px;">
      <label>Cor de Destaque (Acento)</label>
      <select id="ap-accent-sel" onchange="saveAppearanceKey('sm-accent', this.value)">
        <option value="gold" ${accent==='gold'?'selected':''}>Dourado (Original)</option>
        <option value="copper" ${accent==='copper'?'selected':''}>Cobre Quente</option>
        <option value="emerald" ${accent==='emerald'?'selected':''}>Verde Esmeralda</option>
        <option value="indigo" ${accent==='indigo'?'selected':''}>Índigo Noturno</option>
        <option value="bone" ${accent==='bone'?'selected':''}>Marfim</option>
      </select>
    </div>
    <div class="form-group" style="margin-bottom: 14px;">
      <label>Tema de Fundo</label>
      <select id="ap-bg-sel" onchange="saveAppearanceKey('sm-bg', this.value)">
        <option value="midnight" ${bg==='midnight'?'selected':''}>Meia-noite (Escuro Azul)</option>
        <option value="warm" ${bg==='warm'?'selected':''}>Quente (Escuro Marrom)</option>
        <option value="cool" ${bg==='cool'?'selected':''}>Frio (Escuro Cinza)</option>
        <option value="sunlight" ${bg==='sunlight'?'selected':''}>Claro — Palco ao Sol (Alto Contraste)</option>
      </select>
    </div>
    <div class="form-group" style="margin-bottom: 14px;">
      <label>Estilo dos Cartões</label>
      <select id="ap-cards-sel" onchange="saveAppearanceKey('sm-cards', this.value)">
        <option value="glass" ${cards==='glass'?'selected':''}>Vidro Translúcido (Glassmorphism)</option>
        <option value="flat" ${cards==='flat'?'selected':''}>Plano Sólido (Flat)</option>
        <option value="outlined" ${cards==='outlined'?'selected':''}>Apenas Linha (Outlined)</option>
      </select>
    </div>
    <div class="form-group" style="margin-bottom: 14px;">
      <label>Densidade do Espaçamento</label>
      <select id="ap-density-sel" onchange="saveAppearanceKey('sm-density', this.value)">
        <option value="compact" ${density==='compact'?'selected':''}>Compacto</option>
        <option value="cozy" ${density==='cozy'?'selected':''}>Aconchegante (Cozy)</option>
        <option value="comfy" ${density==='comfy'?'selected':''}>Espaçoso (Comfy)</option>
      </select>
    </div>
    <div class="form-group" style="margin-bottom: 14px;">
      <label>Tipografia de Destaque</label>
      <select id="ap-font-sel" onchange="saveAppearanceKey('sm-font', this.value)">
        <option value="fraunces" ${font==='fraunces'?'selected':''}>Fraunces (Serifada Elegante)</option>
        <option value="sansonly" ${font==='sansonly'?'selected':''}>DM Sans (Moderna Sem Serifas)</option>
      </select>
    </div>
    ${temSenha ? `
      <div class="form-group" style="margin-bottom: 14px; padding-top: 10px; border-top: 1px solid var(--line);">
        <label>Acesso de Administrador</label>
        <button class="btn btn-ghost btn-sm" onclick="limparSenhaAdmin()">🔒 Esquecer senha salva neste aparelho</button>
      </div>
    ` : ''}
    <div class="modal-footer">
      <button class="btn btn-primary" onclick="closeModal()">Concluído</button>
    </div>
  `, 'modal-sm');
}
const openAparência = openAparencia;

// ── Pre-cache para uso offline ─────────────────────────────────────────
async function preCacheCriticalData() {
  try {
    await Promise.all([
      api.get('/api/musicas'),
      api.get('/api/repertorios'),
      api.get('/api/stats')
    ]);
    
    // Atualiza contadores do sidebar imediatamente caso estejam carregados
    const mList = await idbGet('api_cache', '/api/musicas');
    const rList = await idbGet('api_cache', '/api/repertorios');
    if (mList && mList.data) {
      const ncMusicas = document.getElementById('nav-count-musicas');
      if (ncMusicas) ncMusicas.textContent = mList.data.length;
    }
    if (rList && rList.data) {
      const ncReps = document.getElementById('nav-count-reps');
      if (ncReps) ncReps.textContent = rList.data.length;
    }
  } catch (e) {
    console.warn('Pre-cache falhou (dispositivo offline):', e);
  }
}

// ══════════════════════════════════════════════════════════════════════
// INIT
// ══════════════════════════════════════════════════════════════════════
applyAppearance();
updateOnlineUI();
refreshPendingBadge();
preCacheCriticalData();
page('musicas');
