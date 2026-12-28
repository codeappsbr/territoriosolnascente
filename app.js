/* ============================================================================
   MAPAS DE TERRITÓRIO — lógica da aplicação e sincronização
   ============================================================================
   Ordem de leitura deste arquivo:

     1. Configurações e estado
     2. Utilitários
     3. Firebase Firestore (fonte principal)
     4. Servidor Python/SQLite (segunda opção)
     5. Armazenamento local (terceira opção)
     6. Detecção da fonte de dados e selo de sincronização
     7. Mapa, territórios e desenho das quadras
     8. Painel de edição, filtros, progresso e reset
     9. Sincronização em tempo real e inicialização

   Estrutura no banco (Firestore ou SQLite):
     coleção/tabela "quadras", um documento por quadra
     ID = nome da quadra (ex.: "T01-Q1")
     campos = { nome, territorio, status, responsavel, data, obs, updatedAt }
   ============================================================================ */

'use strict';

/* ----------------------------------------------------------------------------
   1. CONFIGURAÇÕES E ESTADO
   -------------------------------------------------------------------------- */

// Cor de preenchimento de cada status no mapa.
const CORES = {
  pendente: '#2ecc71',   // 🟢 verde  — ainda não visitada
  andamento: '#f1c40f',  // 🟡 amarelo — em andamento
  visitada: '#3498db',   // 🔵 azul    — concluída
  revisitar: '#e74c3c'   // 🔴 vermelho — precisa voltar
};

const FIREBASE_SDK_VERSION = '10.14.1';
const FIREBASE_COLLECTION = 'quadras';
const LS_KEY = 'mapa-territorio-quadras-v1';
const SENHA_ADM = 'admin123';

// Mapa nome da quadra -> id do território (montado a partir de dados.js).
const QUADRA_TERRITORIO = {};
if (typeof TERRITORIOS !== 'undefined') {
  TERRITORIOS.forEach(function (t) {
    t.quadras.forEach(function (q) { QUADRA_TERRITORIO[q.nome] = t.id; });
  });
}

const state = {
  quadras: {},            // { "T01-Q1": {status, responsavel, data, obs, ...}, ... }
  backend: 'local',       // 'firestore' | 'server' | 'local'
  online: false,
  serverVersion: 0,
  eventSource: null,
  lastSnapshotHash: null
};

let firestore = null;

// Cache por território, no formato usado pelas funções de desenho do mapa.
const cacheLocal = {};     // { "T01": { "T01-Q1": {...} }, "T02": {...} }

let territorioAtual = null;   // território aberto (null = visão geral)
let quadraAtual = null;       // quadra aberta no painel
let dados = {};               // estado das quadras do território atual
const camadas = {};           // polígonos do Leaflet por nome da quadra
let visaoGeralAutorizado = false;

const $ = function (selector) { return document.querySelector(selector); };


/* ----------------------------------------------------------------------------
   2. UTILITÁRIOS
   -------------------------------------------------------------------------- */

/** Estado inicial de uma quadra ainda não visitada. */
function quadraPadrao(nome, territorio) {
  return {
    nome: nome,
    territorio: territorio || QUADRA_TERRITORIO[nome] || '',
    status: 'pendente',
    responsavel: '',
    data: '',
    obs: '',
    updatedAt: ''
  };
}

/** Garante que um registro vindos do banco tenha todos os campos esperados. */
function normalizarQuadra(info, nome) {
  const base = quadraPadrao(nome, (info && info.territorio) || QUADRA_TERRITORIO[nome]);
  const source = info && typeof info === 'object' ? info : {};
  const status = source.status;
  return {
    nome: nome,
    territorio: source.territorio || base.territorio,
    status: CORES[status] ? status : 'pendente',
    responsavel: source.responsavel == null ? '' : String(source.responsavel),
    data: source.data == null ? '' : String(source.data),
    obs: source.obs == null ? '' : String(source.obs),
    updatedAt: source.updatedAt == null ? '' : String(source.updatedAt)
  };
}

/** Todas as quadras conhecidas, com o id do respectivo território. */
function listarQuadras() {
  const list = [];
  if (typeof TERRITORIOS === 'undefined') return list;
  TERRITORIOS.forEach(function (t) {
    t.quadras.forEach(function (q) { list.push({ nome: q.nome, territorio: t.id }); });
  });
  return list;
}

/** Reconstrói o cacheLocal a partir do estado unificado. */
function sincronizarCache() {
  Object.keys(cacheLocal).forEach(function (key) { delete cacheLocal[key]; });
  listarQuadras().forEach(function (item) {
    if (!cacheLocal[item.territorio]) cacheLocal[item.territorio] = {};
    cacheLocal[item.territorio][item.nome] = state.quadras[item.nome] || quadraPadrao(item.nome, item.territorio);
  });
}

/** Hash estável para detectar mudanças vindas de outro dispositivo. */
function hashQuadras(obj) {
  const ordered = {};
  Object.keys(obj || {}).sort().forEach(function (key) { ordered[key] = obj[key]; });
  return JSON.stringify(ordered);
}

function loadScript(src) {
  return new Promise(function (resolve, reject) {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = function () { reject(new Error('Falha ao carregar ' + src)); };
    document.head.appendChild(script);
  });
}

async function withTimeout(promise, ms) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise(function (_, reject) {
        timer = setTimeout(function () { reject(new Error('Tempo limite excedido')); }, ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}


/* ----------------------------------------------------------------------------
   3. FIREBASE FIRESTORE (fonte principal)
   -------------------------------------------------------------------------- */

async function seedFirestoreIfNeeded() {
  const metaRef = firestore.collection('meta').doc('mapa');
  const meta = await withTimeout(metaRef.get(), 6000);
  if (meta.exists && meta.data().seeded) return;

  const timestamp = new Date().toISOString();
  const batch = firestore.batch();
  listarQuadras().forEach(function (item) {
    batch.set(firestore.collection(FIREBASE_COLLECTION).doc(item.nome),
      Object.assign(quadraPadrao(item.nome, item.territorio), { updatedAt: timestamp }));
  });
  batch.set(metaRef, {
    seeded: true,
    total: listarQuadras().length,
    seededAt: timestamp
  });
  await withTimeout(batch.commit(), 8000);
}

async function fsGetAll() {
  const snapshot = await withTimeout(firestore.collection(FIREBASE_COLLECTION).get(), 8000);
  const result = {};
  snapshot.forEach(function (doc) {
    result[doc.id] = normalizarQuadra(doc.data(), doc.id);
  });
  return result;
}

async function fsSaveQuadra(nome, info) {
  await withTimeout(
    firestore.collection(FIREBASE_COLLECTION).doc(nome).set(info),
    8000
  );
}

async function fsResetTerritorio(id) {
  const timestamp = new Date().toISOString();
  const batch = firestore.batch();
  listarQuadras().filter(function (item) { return item.territorio === id; })
    .forEach(function (item) {
      batch.set(firestore.collection(FIREBASE_COLLECTION).doc(item.nome),
        Object.assign(quadraPadrao(item.nome, id), { updatedAt: timestamp }));
    });
  await withTimeout(batch.commit(), 8000);
}

function listenFirestore() {
  firestore.collection(FIREBASE_COLLECTION).onSnapshot(function (snapshot) {
    const remote = {};
    snapshot.forEach(function (doc) {
      remote[doc.id] = normalizarQuadra(doc.data(), doc.id);
    });
    listarQuadras().forEach(function (item) {
      if (!remote[item.nome]) remote[item.nome] = quadraPadrao(item.nome, item.territorio);
    });

    const hash = hashQuadras(remote);
    if (hash === state.lastSnapshotHash) return;
    state.lastSnapshotHash = hash;

    state.quadras = remote;
    sincronizarCache();
    redesenharPorSincronizacao();
    setSyncStatus('online', true);
  }, function (error) {
    console.error('Firestore:', error);
    setSyncStatus('offline');
  });
}

async function initFirestore() {
  const config = window.FIREBASE_CONFIG;
  if (!config || !config.apiKey || !config.projectId ||
      /COLOQUE|AQUI|SEU_/i.test(String(config.apiKey) + String(config.projectId))) {
    return false;
  }
  try {
    if (typeof firebase === 'undefined' || !firebase.initializeApp) {
      const base = 'https://www.gstatic.com/firebasejs/' + FIREBASE_SDK_VERSION + '/';
      await withTimeout(loadScript(base + 'firebase-app-compat.js'), 6000);
      await withTimeout(loadScript(base + 'firebase-firestore-compat.js'), 6000);
    }
    if (!firebase.apps.length) firebase.initializeApp(config);
    firestore = firebase.firestore();
    await withTimeout(firestore.collection(FIREBASE_COLLECTION).limit(1).get(), 6000);
    await seedFirestoreIfNeeded();
    return true;
  } catch (error) {
    console.warn('Firebase não disponível, usando outra fonte de dados:', error);
    firestore = null;
    return false;
  }
}


/* ----------------------------------------------------------------------------
   4. SERVIDOR PYTHON/SQLite (segunda opção)
   -------------------------------------------------------------------------- */

async function detectServer() {
  if (!/^https?:$/.test(location.protocol)) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(function () { controller.abort(); }, 1800);
    let response;
    try {
      response = await fetch('api/health', { cache: 'no-store', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    return response.ok;
  } catch (error) {
    return false;
  }
}

async function apiRequest(path, options) {
  const request = Object.assign({}, options || {});
  request.headers = Object.assign({ 'Content-Type': 'application/json' }, request.headers || {});
  let response;
  try {
    response = await fetch('api/' + path, request);
  } catch (error) {
    setSyncStatus('offline');
    throw new Error('Servidor indisponível');
  }
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json()).error || ''; } catch (e) { /* ignora */ }
    throw new Error(detail || ('Erro ' + response.status + ' no servidor'));
  }
  return response.json();
}

async function apiGetAll() {
  const data = await apiRequest('quadras');
  state.serverVersion = Number(data.version || 0);
  const result = {};
  Object.keys(data.quadras || {}).forEach(function (nome) {
    result[nome] = normalizarQuadra(data.quadras[nome], nome);
  });
  return result;
}

async function apiSaveQuadra(nome, info) {
  await apiRequest('quadras', { method: 'POST', body: JSON.stringify(info) });
}

async function apiResetTerritorio(id) {
  await apiRequest('quadras/reset', {
    method: 'POST',
    body: JSON.stringify({ territorio: id })
  });
}

function connectEvents() {
  if (state.eventSource) state.eventSource.close();
  if (typeof EventSource === 'undefined') return;
  const source = new EventSource('api/events');
  state.eventSource = source;

  source.addEventListener('message', async function (event) {
    let payload;
    try { payload = JSON.parse(event.data); } catch (error) { return; }
    const version = Number(payload.version || 0);
    if (payload.type !== 'change' || !version || version === state.serverVersion) return;
    state.serverVersion = version;
    try {
      await loadAll();
      state.lastSnapshotHash = hashQuadras(state.quadras);
      redesenharPorSincronizacao();
      setSyncStatus('online', true);
    } catch (error) {
      setSyncStatus('offline');
    }
  });

  source.onerror = function () {
    source.close();
    if (state.eventSource === source) state.eventSource = null;
    setSyncStatus('offline');
    setTimeout(connectEvents, 3000);
  };
}


/* ----------------------------------------------------------------------------
   5. ARMAZENAMENTO LOCAL (terceira opção — funciona offline)
   -------------------------------------------------------------------------- */

function localGetAll() {
  try {
    const obj = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
    return obj && typeof obj === 'object' ? obj : {};
  } catch (error) {
    return {};
  }
}

function localWriteAll(obj) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(obj)); }
  catch (error) { console.warn('Não foi possível salvar no navegador:', error); }
}

function localSaveQuadra(nome, info) {
  const all = localGetAll();
  all[nome] = info;
  localWriteAll(all);
}

function localResetTerritorio(id) {
  const all = localGetAll();
  const timestamp = new Date().toISOString();
  listarQuadras().filter(function (item) { return item.territorio === id; })
    .forEach(function (item) {
      all[item.nome] = Object.assign(quadraPadrao(item.nome, id), { updatedAt: timestamp });
    });
  localWriteAll(all);
}


/* ----------------------------------------------------------------------------
   6. DETECÇÃO DA FONTE E SELO DE SINCRONIZAÇÃO
   -------------------------------------------------------------------------- */

const store = {
  getAll: function () {
    if (state.backend === 'firestore') return fsGetAll();
    if (state.backend === 'server') return apiGetAll();
    return Promise.resolve(localGetAll());
  },
  saveQuadra: function (nome, info) {
    if (state.backend === 'firestore') return fsSaveQuadra(nome, info);
    if (state.backend === 'server') return apiSaveQuadra(nome, info);
    return Promise.resolve(localSaveQuadra(nome, info));
  },
  resetTerritorio: function (id) {
    if (state.backend === 'firestore') return fsResetTerritorio(id);
    if (state.backend === 'server') return apiResetTerritorio(id);
    return Promise.resolve(localResetTerritorio(id));
  }
};

function setSyncStatus(mode, justUpdated) {
  const badge = $('#syncStatus');
  if (!badge) return;
  badge.className = 'sync-status sync-' + mode;
  const time = new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const labels = {
    online: justUpdated ? 'Atualizado às ' + time : 'Sincronizado',
    offline: 'Sem conexão',
    local: 'Modo local',
    connecting: 'Conectando...'
  };
  $('#syncLabel').textContent = labels[mode] || 'Conectando...';
  badge.title = mode === 'online'
    ? 'Dados sincronizados (' + (state.backend === 'firestore' ? 'Firebase Firestore' : 'servidor') + ')'
    : mode === 'local' ? 'Dados salvos apenas neste navegador'
      : 'Sem conexão — tentando reconectar';
}

function updateFooter() {
  const footer = $('#appFooter');
  if (!footer) return;
  if (state.backend === 'firestore') {
    footer.innerHTML = 'Dados sincronizados em tempo real pelo <strong>Firebase Firestore</strong>. Qualquer pessoa que abrir o site vê as atualizações automaticamente.';
  } else if (state.backend === 'server') {
    footer.innerHTML = 'Dados sincronizados em tempo real pelo servidor local. Qualquer pessoa que abrir o site na mesma rede vê as atualizações automaticamente.';
  } else {
    footer.innerHTML = 'Dados salvos neste navegador. Para sincronizar entre dispositivos, configure o <strong>Firebase</strong> ou execute <strong>server.py</strong>.';
  }
}

async function detectBackend() {
  setSyncStatus('connecting');
  if (await initFirestore()) {
    state.backend = 'firestore';
    state.online = true;
    setSyncStatus('online');
  } else if (await detectServer()) {
    state.backend = 'server';
    state.online = true;
    setSyncStatus('online');
  } else {
    state.backend = 'local';
    state.online = false;
    setSyncStatus('local');
  }
  updateFooter();
}

/** Baixa todas as quadras da fonte ativa e completa as que ainda não existem. */
async function loadAll() {
  const remote = await store.getAll();
  state.quadras = {};
  listarQuadras().forEach(function (item) {
    state.quadras[item.nome] = normalizarQuadra(remote[item.nome], item.nome);
  });
  // Preserva quadras extras eventualmente criadas no banco (auditoria).
  Object.keys(remote).forEach(function (nome) {
    if (!state.quadras[nome]) state.quadras[nome] = normalizarQuadra(remote[nome], nome);
  });
  sincronizarCache();
  return state.quadras;
}

async function carregarTerritorio(id) {
  if (!cacheLocal[id]) await loadAll();
  return cacheLocal[id] || {};
}


/* ----------------------------------------------------------------------------
   7. MAPA, TERRITÓRIOS E DESENHO DAS QUADRAS
   -------------------------------------------------------------------------- */

const mapa = L.map('mapa');
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap'
}).addTo(mapa);
mapa.on('click', fecharPainel);

const selTerritorio = $('#selTerritorio');
const optGeral = document.createElement('option');
optGeral.value = '__geral';
optGeral.textContent = '🌐 Visão geral (todos)';
selTerritorio.appendChild(optGeral);

TERRITORIOS.forEach(function (t) {
  const opt = document.createElement('option');
  opt.value = t.id;
  opt.textContent = t.nome;
  selTerritorio.appendChild(opt);
});

selTerritorio.addEventListener('change', function () {
  selecionarTerritorio(selTerritorio.value);
});

function limparCamadas() {
  Object.values(camadas).forEach(function (p) { mapa.removeLayer(p); });
  Object.keys(camadas).forEach(function (k) { delete camadas[k]; });
}

function desenharTerritorio(t) {
  limparCamadas();
  const bounds = [];
  dados = cacheLocal[t.id] || {};

  t.quadras.forEach(function (q) {
    if (!dados[q.nome]) dados[q.nome] = quadraPadrao(q.nome, t.id);
    const info = dados[q.nome];

    const pol = L.polygon(q.pontos, {
      color: '#333',
      weight: 2,
      fillColor: CORES[info.status] || CORES.pendente,
      fillOpacity: 0.5
    }).addTo(mapa);

    pol.bindTooltip(
      q.nome + ' — ' + info.status +
      (info.responsavel ? '<br>👤 ' + info.responsavel : '') +
      (info.data ? '<br>📅 ' + info.data : '')
    );

    pol.on('click', function (e) {
      L.DomEvent.stopPropagation(e);
      abrirPainel(q.nome);
    });

    camadas[q.nome] = pol;
    bounds.push.apply(bounds, q.pontos);
  });

  mapa.invalidateSize();
  if (bounds.length) mapa.fitBounds(bounds);

  setTimeout(function () {
    document.querySelectorAll('.leaflet-interactive').forEach(function (p) {
      p.setAttribute('tabindex', '-1');
    });
  }, 500);

  atualizarProgresso();
  aplicarFiltros();
}

async function selecionarTerritorio(id) {
  if (id === '__geral') {
    if (!visaoGeralAutorizado) {
      const senha = prompt('🔒 Visão geral restrita. Digite a senha do responsável:');
      if (senha !== SENHA_ADM) {
        alert('Senha incorreta. Acesso negado.');
        selTerritorio.value = territorioAtual ? territorioAtual.id : TERRITORIOS[0].id;
        return;
      }
      visaoGeralAutorizado = true;
    }
    await visaoGeral();
    return;
  }

  $('#resumo').classList.add('oculto');
  territorioAtual = TERRITORIOS.find(function (t) { return t.id === id; });
  await carregarTerritorio(id);
  if (territorioAtual) desenharTerritorio(territorioAtual);
}

async function visaoGeral(jaCarregado = false) {
  territorioAtual = null;
  limparCamadas();
  dados = {};
  if (!jaCarregado) await loadAll();

  const todosBounds = [];
  const resumo = $('#resumo');
  resumo.innerHTML = '<h3>🌐 Visão geral dos territórios</h3>';
  resumo.classList.remove('oculto');

  let totalGeral = 0;
  let visitadasGeral = 0;

  TERRITORIOS.forEach(function (t) {
    const d = cacheLocal[t.id] || {};
    let visitadas = 0;

    t.quadras.forEach(function (q) {
      const info = d[q.nome] || quadraPadrao(q.nome, t.id);
      if (info.status === 'visitada') visitadas += 1;

      const pol = L.polygon(q.pontos, {
        color: '#333', weight: 1.5,
        fillColor: CORES[info.status] || CORES.pendente, fillOpacity: 0.55
      }).addTo(mapa);

      pol.bindTooltip(
        q.nome + ' — ' + info.status +
        (info.responsavel ? '<br>👤 ' + info.responsavel : '') +
        (info.data ? '<br>📅 ' + info.data : '')
      );
      pol.on('click', function (e) { L.DomEvent.stopPropagation(e); });

      camadas[q.nome] = pol;
      todosBounds.push.apply(todosBounds, q.pontos);
    });

    const total = t.quadras.length;
    const pct = total ? Math.round((visitadas / total) * 100) : 0;
    totalGeral += total;
    visitadasGeral += visitadas;

    const item = document.createElement('div');
    item.className = 'item';
    item.innerHTML =
      '<div class="linha"><strong>' + t.nome + '</strong><span>' +
      visitadas + '/' + total + ' — ' + pct + '%</span></div>' +
      '<div class="mini"><span style="width:' + pct + '%"></span></div>';

    item.querySelector('.linha').onclick = function () {
      selTerritorio.value = t.id;
      selecionarTerritorio(t.id);
    };
    resumo.appendChild(item);
  });

  const pctGeral = totalGeral ? Math.round((visitadasGeral / totalGeral) * 100) : 0;
  $('#textoProgresso').textContent =
    '🌐 Todos os territórios — ' + visitadasGeral + ' de ' + totalGeral +
    ' quadras visitadas — ' + pctGeral + '% de cobertura';
  $('#barraFill').style.width = pctGeral + '%';

  if (!jaCarregado && todosBounds.length) {
    mapa.invalidateSize();
    mapa.fitBounds(todosBounds);
  } else {
    mapa.invalidateSize();
  }

  setTimeout(function () {
    document.querySelectorAll('.leaflet-interactive').forEach(function (p) {
      p.setAttribute('tabindex', '-1');
    });
  }, 500);
}


/* ----------------------------------------------------------------------------
   8. PAINEL DE EDIÇÃO, FILTROS, PROGRESSO E RESET
   -------------------------------------------------------------------------- */

function abrirPainel(nome) {
  quadraAtual = nome;
  const d = dados[nome] || quadraPadrao(nome, territorioAtual && territorioAtual.id);
  $('#painelTitulo').textContent =
    (territorioAtual ? territorioAtual.nome + ' — ' : '') + nome;
  $('#status').value = d.status;
  $('#responsavel').value = d.responsavel;
  $('#data').value = d.data;
  $('#obs').value = d.obs;
  $('#painel').classList.remove('oculto');
}

function fecharPainel() {
  $('#painel').classList.add('oculto');
  quadraAtual = null;
}

function atualizarPainelSeAberto() {
  if (!quadraAtual || $('#painel').classList.contains('oculto')) return;
  const d = dados[quadraAtual];
  if (!d) return;
  $('#status').value = d.status;
  $('#responsavel').value = d.responsavel;
  $('#data').value = d.data;
  $('#obs').value = d.obs;
}

function salvarQuadra() {
  if (!quadraAtual || !territorioAtual) return;
  const nome = quadraAtual;
  const info = normalizarQuadra({
    nome: nome,
    territorio: territorioAtual.id,
    status: $('#status').value,
    responsavel: $('#responsavel').value,
    data: $('#data').value,
    obs: $('#obs').value,
    updatedAt: new Date().toISOString()
  }, nome);

  state.quadras[nome] = info;
  dados[nome] = info;
  sincronizarCache();
  // Evita que o eco do próprio listener (ou do SSE) redesenhe a tela à toa.
  state.lastSnapshotHash = hashQuadras(state.quadras);

  if (camadas[nome]) camadas[nome].setStyle({ fillColor: CORES[info.status] });
  if (camadas[nome]) {
    camadas[nome].bindTooltip(
      nome + ' — ' + info.status +
      (info.responsavel ? '<br>👤 ' + info.responsavel : '') +
      (info.data ? '<br>📅 ' + info.data : '')
    );
  }
  atualizarProgresso();
  aplicarFiltros();
  fecharPainel();

  store.saveQuadra(nome, info).then(function () {
    setSyncStatus(state.backend === 'local' ? 'local' : 'online', true);
  }).catch(function (error) {
    console.warn('Falha ao salvar:', error);
    setSyncStatus('offline');
  });
}

function atualizarProgresso() {
  const total = Object.keys(dados).length;
  const visitadas = Object.values(dados).filter(function (d) { return d.status === 'visitada'; }).length;
  const pct = total ? Math.round((visitadas / total) * 100) : 0;
  $('#textoProgresso').textContent =
    (territorioAtual ? territorioAtual.nome + ' — ' : '') +
    visitadas + ' de ' + total + ' quadras visitadas — ' + pct + '% de cobertura';
  $('#barraFill').style.width = pct + '%';
}

function aplicarFiltros() {
  const b = $('#busca').value.toLowerCase();
  const f = $('#filtroStatus').value;
  Object.keys(camadas).forEach(function (nome) {
    const d = dados[nome] || state.quadras[nome] || {};
    const ok = nome.toLowerCase().includes(b) && (f === 'todos' || d.status === f);
    camadas[nome].setStyle({ opacity: ok ? 1 : 0, fillOpacity: ok ? 0.5 : 0 });
    if (!ok) camadas[nome].closeTooltip();
  });
}

$('#busca').addEventListener('input', aplicarFiltros);
$('#filtroStatus').addEventListener('change', aplicarFiltros);

$('#btnResetar').addEventListener('click', function () {
  if (!territorioAtual) {
    alert('Selecione um território específico para resetar.');
    return;
  }
  const senha = prompt('🔒 Digite a senha de administrador:');
  if (senha !== SENHA_ADM) {
    alert('Senha incorreta. Acesso negado.');
    return;
  }
  if (!confirm('Resetar "' + territorioAtual.nome + '"? Todas as quadras voltarão para PENDENTE.')) return;

  const id = territorioAtual.id;
  const timestamp = new Date().toISOString();
  territorioAtual.quadras.forEach(function (q) {
    const info = Object.assign(quadraPadrao(q.nome, id), { updatedAt: timestamp });
    state.quadras[q.nome] = info;
    dados[q.nome] = info;
    if (camadas[q.nome]) {
      camadas[q.nome].setStyle({ fillColor: CORES.pendente });
      camadas[q.nome].bindTooltip(q.nome + ' — pendente');
    }
  });
  sincronizarCache();
  state.lastSnapshotHash = hashQuadras(state.quadras);
  atualizarProgresso();
  aplicarFiltros();
  atualizarPainelSeAberto();

  store.resetTerritorio(id).then(function () {
    setSyncStatus(state.backend === 'local' ? 'local' : 'online', true);
  }).catch(function (error) {
    console.warn('Falha ao resetar:', error);
    setSyncStatus('offline');
  });
});


/* ----------------------------------------------------------------------------
   9. SINCRONIZAÇÃO EM TEMPO REAL E INICIALIZAÇÃO
   -------------------------------------------------------------------------- */

/** Redesenha a tela depois que uma mudança chegou de outro dispositivo. */
function redesenharPorSincronizacao() {
  if (territorioAtual) {
    desenharTerritorio(territorioAtual);
  } else if (selTerritorio.value === '__geral') {
    visaoGeral(true);
  }
  atualizarPainelSeAberto();
}

function startRealtime() {
  if (state.backend === 'firestore') {
    listenFirestore();
  } else if (state.backend === 'server') {
    connectEvents();
  }
}

// Expoõe as funções chamadas pelos botões onclick do HTML.
window.salvarQuadra = salvarQuadra;
window.fecharPainel = fecharPainel;

(async function init() {
  await detectBackend();
  try {
    await loadAll();
  } catch (error) {
    console.warn('Não foi possível carregar os dados remotos:', error);
    state.quadras = {};
    listarQuadras().forEach(function (item) {
      state.quadras[item.nome] = quadraPadrao(item.nome, item.territorio);
    });
    sincronizarCache();
  }

  if (TERRITORIOS.length) {
    selTerritorio.value = TERRITORIOS[0].id;
    await selecionarTerritorio(TERRITORIOS[0].id);
  }

  state.lastSnapshotHash = hashQuadras(state.quadras);
  startRealtime();
})();
