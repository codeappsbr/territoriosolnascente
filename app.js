/* ============================================================================
   MAPAS DE TERRITÓRIO — lógica da aplicação e sincronização
   ============================================================================
   Ordem de leitura deste arquivo:

     1. Configurações e estado
     2. Utilitários
     3. Firebase Realtime Database — fonte principal (sincroniza os aparelhos)
     4. Armazenamento local — cópia de segurança e modo offline
     5. Escolha da fonte de dados e selo de sincronização na tela
     6. Mapa, territórios e desenho das quadras
     7. Painel de edição, filtros, progresso e reset
     8. Sincronização periódica e inicialização

   Estrutura no banco (Firebase Realtime Database):
     nó /quadras/<nome da quadra>
     ex.: quadras/"T01-Q1" = { nome, territorio, status, responsavel, data, obs, updatedAt }

   Como funciona a sincronização:
     - Salvar grava no Firebase na hora (fetch PUT/POST).
     - Cada aparelho pergunta ao Firebase a cada 4 segundos se algo mudou.
     - Se mudou, a tela é redesenhada sozinha, sem apertar F5.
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

// Endereço do Firebase Realtime Database (vem de firebase-config.js).
// .replace(/\/+$/, '') remove barra duplicada caso alguém cole a URL com '/' no fim.
const FIREBASE_RTDB_URL = String(
  (window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.databaseURL) ||
  'https://mapa-territorio-6d698-default-rtdb.firebaseio.com'
).replace(/\/+$/, '');

// Intervalo de verificação de novidades vindas de outros aparelhos (4 segundos).
const SYNC_INTERVAL_MS = Number(
  (window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.syncIntervalMs) || 4000
);

const FIREBASE_COLLECTION = 'quadras'; // nó dentro do banco onde ficam as quadras
const LS_KEY = 'mapa-territorio-quadras-v1'; // chave do localStorage (cópia offline)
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
  backend: 'local',       // 'firebase' (sincronizando) ou 'local' (só neste aparelho)
  online: false,          // conseguiu falar com o Firebase?
  lastSnapshotHash: null  // "foto" dos dados na tela, para detectar mudanças
};

// Guarda quando fizemos uma gravação agora há pouco, para não sobrescrever a tela
// com uma resposta do banco que ainda não inclui o nosso salvamento.
let ultimaGravacaoLocal = 0;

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

/** Cria um tempo limite para um fetch não ficar pendurado para sempre. */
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
   3. FIREBASE REALTIME DATABASE (fonte principal — sincroniza os aparelhos)
   ----------------------------------------------------------------------------
   Usamos a API REST do Realtime Database (fetch) em vez do SDK.
   Vantagens: não precisa carregar biblioteca externa, não pede login
   e funciona direto no GitHub Pages.

   Regras do fetch no Realtime Database:
     - sempre terminar o endereço com .json
     - PUT   -> substitui o conteúdo daquele caminho
     - GET   -> lê o conteúdo
     - header 'Content-Type: application/json' é obrigatório ao gravar
   -------------------------------------------------------------------------- */

/**
 * Faz uma chamada ao Realtime Database.
 * @param {string} caminho - ex.: "quadras" ou "quadras/T01-Q1"
 * @param {string} metodo  - "GET", "PUT" ou "PATCH"
 * @param {object|null} corpo - objeto a gravar (ou null para leitura)
 */
async function rtdbFetch(caminho, metodo, corpo) {
  const url = FIREBASE_RTDB_URL + '/' + caminho + '.json';
  const opcoes = {
    method: metodo || 'GET',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }
  };
  if (corpo !== null && corpo !== undefined) {
    opcoes.body = JSON.stringify(corpo);
  }

  const resposta = await withTimeout(fetch(url, opcoes), 10000);
  if (!resposta.ok) {
    throw new Error('Firebase respondeu erro ' + resposta.status);
  }
  return resposta.json();
}

/** Lê TODAS as quadras do banco e devolve { "T01-Q1": {...}, ... }. */
async function fsGetAll() {
  const remoto = await rtdbFetch(FIREBASE_COLLECTION, 'GET');
  const resultado = {};
  if (remoto && typeof remoto === 'object') {
    Object.keys(remoto).forEach(function (nome) {
      resultado[nome] = normalizarQuadra(remoto[nome], nome);
    });
  }
  return resultado;
}

/** Grava uma quadra no Firebase (e na cópia local do navegador). */
async function fsSaveQuadra(nome, info) {
  ultimaGravacaoLocal = Date.now();
  await rtdbFetch(FIREBASE_COLLECTION + '/' + encodeURIComponent(nome), 'PUT', info);
  localSaveQuadra(nome, info);
}

/**
 * Reseta todas as quadras de um território no Firebase.
 * Usa PATCH: atualiza só as chaves enviadas, sem apagar outros territórios.
 */
async function fsResetTerritorio(id) {
  const timestamp = new Date().toISOString();
  const alteracoes = {};
  listarQuadras().filter(function (item) { return item.territorio === id; })
    .forEach(function (item) {
      alteracoes[item.nome] = Object.assign(quadraPadrao(item.nome, id), { updatedAt: timestamp });
    });

  ultimaGravacaoLocal = Date.now();
  await rtdbFetch(FIREBASE_COLLECTION, 'PATCH', alteracoes);
  localResetTerritorio(id);
}

/** Preenche o banco na primeira vez (se ainda estiver vazio). */
async function seedIfNeeded() {
  const atual = await rtdbFetch(FIREBASE_COLLECTION, 'GET');
  if (atual && typeof atual === 'object' && Object.keys(atual).length) return;

  const timestamp = new Date().toISOString();
  const inicial = {};
  listarQuadras().forEach(function (item) {
    inicial[item.nome] = Object.assign(quadraPadrao(item.nome, item.territorio), { updatedAt: timestamp });
  });
  await rtdbFetch(FIREBASE_COLLECTION, 'PATCH', inicial);
}

/**
 * Testa a ligação com o Firebase (lê o nó e preenche na primeira vez).
 * Devolve true se o banco estiver acessível e gravável.
 */
async function initFirebase() {
  if (!FIREBASE_RTDB_URL) return false;
  try {
    await seedIfNeeded();
    return true;
  } catch (error) {
    console.warn('Não consegui falar com o Firebase:', error);
    return false;
  }
}


/* ----------------------------------------------------------------------------
   4. ARMAZENAMENTO LOCAL (cópia de segurança — funciona sem internet)
   ----------------------------------------------------------------------------
   Guarda no navegador (localStorage) a última informação conhecida.
   Serve para abrir o mapa offline e para evitar tela vazia em quedas de rede.
   NÃO substitui o Firebase: só o Firebase é compartilhado entre aparelhos.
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
   5. FONTE ATIVA E SELO DE SINCRONIZAÇÃO (canto superior do cabeçalho)
   -------------------------------------------------------------------------- */

/** Escolhe por onde ler e gravar, conforme o backend ativo no momento. */
const store = {
  getAll: function () {
    if (state.backend === 'firebase') return fsGetAll();
    return Promise.resolve(localGetAll());
  },
  saveQuadra: function (nome, info) {
    if (state.backend === 'firebase') return fsSaveQuadra(nome, info);
    return Promise.resolve(localSaveQuadra(nome, info));
  },
  resetTerritorio: function (id) {
    if (state.backend === 'firebase') return fsResetTerritorio(id);
    return Promise.resolve(localResetTerritorio(id));
  }
};

/**
 * Pinta o selinho de status no topo da página.
 * online = sincronizado com o Firebase | offline = sem internet | local = só neste navegador
 */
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
    ? 'Dados sincronizados pelo Firebase Realtime Database (atualiza sozinho a cada ' + (SYNC_INTERVAL_MS / 1000) + 's)'
    : mode === 'local' ? 'Sem ligação com o Firebase: os dados ficam salvos apenas neste navegador'
      : 'Sem conexão com a internet — tentando reconectar';
}

/** Atualiza o texto do rodapé explicando de onde vêm os dados. */
function updateFooter() {
  const footer = $('#appFooter');
  if (!footer) return;
  if (state.backend === 'firebase') {
    footer.innerHTML = 'Dados sincronizados pelo <strong>Firebase Realtime Database</strong> — qualquer aparelho que abrir este site vê as atualizações automaticamente. Última verificação: ' +
      new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } else {
    footer.innerHTML = '<strong>Sem sincronização com o banco</strong> — os dados estão salvos só neste navegador. Verifique a internet; o app tenta reconectar sozinho.';
  }
}

/**
 * Descobre a melhor fonte disponível no momento.
 * Pode ser chamada de novo mais tarde para tentar sair do "Modo local" e voltar
 * a sincronizar quando a internet melhorar.
 */
async function detectBackend() {
  if (state.backend !== 'firebase') setSyncStatus('connecting');

  if (await initFirebase()) {
    state.backend = 'firebase';
    state.online = true;
    setSyncStatus('online');
  } else if (state.backend !== 'firebase') {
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
   6. MAPA, TERRITÓRIOS E DESENHO DAS QUADRAS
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

/**
 * Desenha as quadras de um território no mapa.
 * @param {object} t - o território (vem de dados.js)
 * @param {boolean} manterEnquadramento - true quando é redesenho por sincronização
 *        (não mexe no zoom nem recentraliza o mapa que você ajustou com a mão).
 */
function desenharTerritorio(t, manterEnquadramento) {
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
  if (!manterEnquadramento && bounds.length) mapa.fitBounds(bounds);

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
   7. PAINEL DE EDIÇÃO, FILTROS, PROGRESSO E RESET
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
  // Se você está digitando num campo do painel, NÃO sobrescreve o que está escrevendo.
  const focado = document.activeElement;
  if (focado && $('#painel').contains(focado) &&
      /^(INPUT|TEXTAREA|SELECT)$/.test(focado.tagName)) return;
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
   8. SINCRONIZAÇÃO PERIÓDICA COM O FIREBASE E INICIALIZAÇÃO
   -------------------------------------------------------------------------- */

/** Redesenha a tela depois que uma mudança chegou de outro dispositivo.
 *  Sempre sem reposicionar o mapa (para não "pular" enquanto você usa). */
function redesenharPorSincronizacao() {
  if (territorioAtual) {
    desenharTerritorio(territorioAtual, true);
  } else if (selTerritorio.value === '__geral') {
    visaoGeral(true);
  }
  atualizarPainelSeAberto();
}

/** Evita duas sincronizações ao mesmo tempo (ex.: clique + intervalo juntos). */
let sincronizandoAgora = false;

/**
 * Faz a "ronda" no Firebase:
 *  - pergunta quais quadras mudaram
 *  - se o resultado for diferente do que está na tela, atualiza sozinho
 *  - se ainda estiver em "Modo local", tenta voltar a conectar no banco
 */
async function sincronizarAgora() {
  if (sincronizandoAgora) return;
  sincronizandoAgora = true;

  try {
    // Se estávamos sem conexão com o banco, tenta reconectar.
    if (state.backend !== 'firebase') {
      await detectBackend();
      if (state.backend === 'firebase') {
        await loadAll();
        state.lastSnapshotHash = hashQuadras(state.quadras);
        redesenharPorSincronizacao();
        setSyncStatus('online');
        return;
      }
      updateFooter();
      return;
    }

    const remoto = await store.getAll();
    state.online = true;

    // Completa com os dados padrão o que ainda não existe no banco.
    const completo = {};
    listarQuadras().forEach(function (item) {
      completo[item.nome] = normalizarQuadra(remoto[item.nome], item.nome);
    });
    Object.keys(remoto).forEach(function (nome) {
      if (!completo[nome]) completo[nome] = normalizarQuadra(remoto[nome], nome);
    });

    // Só redesenha se mudou de verdade (evita piscar a cada 4 segundos).
    const hash = hashQuadras(completo);
    const acabouDeGravar = (Date.now() - ultimaGravacaoLocal) < 3000;
    if (hash !== state.lastSnapshotHash && !acabouDeGravar) {
      state.lastSnapshotHash = hash;
      state.quadras = completo;
      sincronizarCache();
      redesenharPorSincronizacao();
      setSyncStatus('online', true);
    } else {
      setSyncStatus('online', false);
    }
    updateFooter();
  } catch (error) {
    state.online = false;
    setSyncStatus('offline');
    updateFooter();
  } finally {
    sincronizandoAgora = false;
  }
}

/** Inicia a sincronização automática com o Firebase. */
function startRealtime() {
  // Verifica a cada 4 segundos (ou o valor de syncIntervalMs no firebase-config.js).
  setInterval(function () {
    if (document.hidden) return; // aba em segundo plano: espera para não gastar bateria
    sincronizarAgora();
  }, SYNC_INTERVAL_MS);

  // Quando você volta para a aba do mapa, confere na hora se mudou algo.
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) sincronizarAgora();
  });

  // Quando a internet volta no aparelho, confere na hora.
  window.addEventListener('online', function () { sincronizarAgora(); });
}

// Expõe as funções chamadas pelos botões onclick do HTML.
window.salvarQuadra = salvarQuadra;
window.fecharPainel = fecharPainel;

(async function init() {
  await detectBackend();
  try {
    await loadAll();
  } catch (error) {
    console.warn('Não foi possível carregar os dados remotos, usando cópia local:', error);
    const local = localGetAll();
    state.quadras = {};
    listarQuadras().forEach(function (item) {
      state.quadras[item.nome] = normalizarQuadra(local[item.nome], item.nome);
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
