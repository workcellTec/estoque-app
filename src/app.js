import { initializeApp } from "https://www.gstatic.com/firebasejs/11.9.1/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.9.1/firebase-auth.js";
import { getDatabase, ref, push, update, remove, onValue, off, get, set, runTransaction, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.9.1/firebase-database.js";

// ============================================================
// 🩹 FIX SCROLL DEFINITIVO (celular fraco não rolava a tela)
// Causa raiz encontrada e eliminada: os containers principais
// (#mainMenu, #stockContainer, etc.) usavam uma animação de entrada
// (fadeInSlide) com "forwards", que aplicava um transform via keyframe
// e nunca soltava o elemento da camada de composição própria de verdade.
// Em WebView Android mais antigo/fraco isso deixava um transform residual
// (matriz de escala fracionária) que quebra a detecção nativa de
// touch-scroll — bug conhecido do Chromium. A animação foi removida por
// completo desses containers (ver style.css); não há mais nada para
// "consertar" via JS depois que ela roda, porque ela não roda mais.
// ============================================================

const firebaseConfig = {
    apiKey: "AIzaSyANdJzvmHr8JVqrjveXbP_ZV6ZRR6fcVQk",
    authDomain: "ctwbybrendon.firebaseapp.com",
    databaseURL: "https://ctwbybrendon-default-rtdb.firebaseio.com",
    projectId: "ctwbybrendon",
    storageBucket: "ctwbybrendon.firebasestorage.app",
    messagingSenderId: "37459949616",
    appId: "1:37459949616:web:bf2e722a491f45880a55f5"
};
// ============================================================
// ⚡ LAZY LOADER — carrega scripts pesados só quando precisar
// html2pdf (~1.8MB) e html2canvas (~1.4MB) só são baixados
// quando o usuário tentar gerar um PDF pela primeira vez
// ============================================================
const _loadedScripts = new Set();
async function lazyLoadScript(url) {
    if (_loadedScripts.has(url)) return;
    if (document.querySelector(`script[src="${url}"]`)) {
        _loadedScripts.add(url);
        return;
    }
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = url;
        s.onload = () => { _loadedScripts.add(url); resolve(); };
        s.onerror = reject;
        document.head.appendChild(s);
    });
}

// Contrato: só jsPDF (texto vetorial, leve). Garantia/recibo: também html2canvas + html2pdf.
async function garantirPdfLibs({ soContrato = false } = {}) {
    const libs = [
        lazyLoadScript('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'),
    ];
    if (!soContrato) {
        libs.push(lazyLoadScript('https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js'));
        libs.push(lazyLoadScript('https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js'));
    }
    await Promise.all(libs);
}



// ============================================================
// 👥 SISTEMA DE PERFIS EM NUVEM (FIREBASE)
// ============================================================

// O perfil ATUAL (quem sou eu) continua salvo só no meu celular
let currentUserProfile = localStorage.getItem('ctwUserProfile') || '';
// A lista de perfis agora é uma variável que vem do banco
let teamProfilesList = {}; 
window.teamProfilesList = teamProfilesList; // expõe desde o início

// ── Perfil "Dev" + Módulo dev (trava por aparelho) ──
// "Perfil dev" é a marca em Perfis e Usuários. Só isso NÃO basta: o aparelho também precisa estar com o Módulo dev ligado
// (liga sozinho ao entrar no perfil com senha; ou pela porta secreta na Administração). ctwEhDev() é a checagem única que o app inteiro usa: com o módulo desligado,
// o perfil dev se comporta como um perfil comum. O módulo vale por 24h e se renova a cada conferência online;
// cada aparelho ligado fica registrado em settings/devAparelhos/{id} e pode ser desligado de outro celular.
const DEV_LS = 'ctwDevModulo';                    // { id, perfil, em, ate }
const DEV_VALIDADE_MS = 24 * 3600 * 1000;
const DEV_CONFERE_MS = 30 * 60 * 1000;
const DEV_CORTE_H = 19, DEV_CORTE_M = 30;          // todo dia, neste horário, o módulo desliga sozinho em todos os aparelhos
const DEV_SENHA = '220390';
// Primeiro 19:30 depois de "desde" (a ativação): o módulo nunca passa dele, nem renovando
function devCorte(desde) {
    const d = new Date(desde || Date.now());
    d.setHours(DEV_CORTE_H, DEV_CORTE_M, 0, 0);
    if (d.getTime() <= (desde || Date.now())) d.setDate(d.getDate() + 1);
    return d.getTime();
}
const devNomePerfil = () => (localStorage.getItem('ctwUserProfile') || '').trim().toLowerCase();
window.ctwPerfilDev = function() {
    const nome = devNomePerfil();
    if (!nome) return false;
    return Object.values(window.teamProfilesList || {}).some(p => p && p.dev === true && String(p.name || '').trim().toLowerCase() === nome);
};
function devLerLS() { try { return JSON.parse(localStorage.getItem(DEV_LS) || 'null'); } catch (e) { return null; } }
function devEstado() {                             // módulo ligado e válido NESTE aparelho para o perfil atual
    const e = devLerLS();
    return e && e.id && e.ate > Date.now() && Date.now() < devCorte(e.em) && e.perfil === devNomePerfil() ? e : null;
}
// Perfil com a tag "gestor" (so o perfil dev concede, na edicao do perfil). Recebe a fila do CreditoScan e ve a nota de todas as analises.
window.ctwPerfilGestor = function() {
    const nome = devNomePerfil();
    if (!nome) return false;
    return Object.values(window.teamProfilesList || {}).some(p => p && p.gestor === true && String(p.name || '').trim().toLowerCase() === nome);
};
window.ctwEhDev = function() { return window.ctwPerfilDev() && !!devEstado(); };
window.ctwDevId = () => { const e = devEstado(); return e ? e.id : ''; };

let _devCancel = [], _devTimer = null, _devExp = null;
function devParar() {
    _devCancel.forEach(f => { try { f(); } catch (e) { /* já parado */ } });
    _devCancel = []; clearInterval(_devTimer); clearTimeout(_devExp); _devTimer = _devExp = null;
}
// Apaga a marca local e o registro deste aparelho (o registro some se houver conexão)
function devLimparLocal() {
    const e = devLerLS();
    try { localStorage.removeItem(DEV_LS); } catch (x) { /* sem storage */ }
    devParar();
    if (e && e.id && db && isAuthReady) remove(ref(db, `settings/devAparelhos/${e.id}`)).catch(() => {});
}
function devDesligarLocal() {
    devLimparLocal();
    ['ctwDevOv', 'ctwBiaOv', 'ctwDonoOv'].forEach(id => document.getElementById(id)?.remove());
    window.ctwAplicarDev();
}
window.ctwDevDesligarAqui = devDesligarLocal;

// Confere com o banco se este aparelho continua autorizado e renova a validade; sem conexão, vale até o fim do prazo
async function devConferir() {
    const e = devEstado();
    if (!e || !isAuthReady || !db) return;
    try {
        const [no, todos] = await Promise.all([get(ref(db, `settings/devAparelhos/${e.id}`)), get(ref(db, 'settings/devDesligarTodosEm'))]);
        const v = no.val();
        if (!v || v.desligar || (Number(todos.val()) || 0) > (e.em || 0)) return devDesligarLocal();
        const agora = Date.now();
        await update(ref(db, `settings/devAparelhos/${e.id}`), { vistoEm: agora });
        localStorage.setItem(DEV_LS, JSON.stringify({ ...e, ate: Math.min(agora + DEV_VALIDADE_MS, devCorte(e.em)) }));
        devAgendarFim();
    } catch (err) { /* sem conexão: segue até vencer */ }
}
function devAgendarFim() {
    clearTimeout(_devExp);
    const e = devEstado();
    if (e) _devExp = setTimeout(() => window.ctwAplicarDev(), Math.min(2147483000, Math.max(1000, Math.min(e.ate, devCorte(e.em)) - Date.now() + 500)));
}
function devVigiar() {
    if (!devEstado()) return;
    devAgendarFim();
    if (_devCancel.length || !isAuthReady || !db) return;
    const e = devEstado();
    _devCancel.push(onValue(ref(db, `settings/devAparelhos/${e.id}`), snap => { const v = snap.val(); if (!v || v.desligar) devDesligarLocal(); }, () => {}));
    _devCancel.push(onValue(ref(db, 'settings/devDesligarTodosEm'), snap => { if ((Number(snap.val()) || 0) > (e.em || 0)) devDesligarLocal(); }, () => {}));
    devConferir();
    _devTimer = setInterval(devConferir, DEV_CONFERE_MS);
}
window.ctwDevVigiar = devVigiar;
// App em segundo plano pode não disparar o timer: ao voltar, confere se já passou das 19:30
document.addEventListener('visibilitychange', () => { if (!document.hidden && devLerLS()) window.ctwAplicarDev(); });

async function devModeloAparelho() {
    let modelo = '';
    try {
        const alta = await Promise.race([navigator.userAgentData.getHighEntropyValues(['model']), new Promise(r => setTimeout(r, 1000))]);
        modelo = (alta && alta.model) || '';
    } catch (e) { /* navegador sem essa informação */ }
    return (modelo ? modelo + ' · ' : '') + 'tela ' + screen.width + '×' + screen.height;
}
// Liga o módulo neste aparelho. Só liga se o registro no banco for gravado: todo aparelho ligado pode ser desligado de longe.
window.ctwDevLigar = async function() {
    if (!window.ctwPerfilDev()) throw new Error('Este perfil não é dev.');
    if (devEstado()) return;
    if (!isAuthReady || !db) throw new Error('Sem conexão com o banco. Tente de novo.');
    const perfil = devNomePerfil();
    const id = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => b.toString(16).padStart(2, '0')).join('');
    const agora = Date.now(), no = ref(db, `settings/devAparelhos/${id}`);
    try {
        await Promise.race([
            update(no, { perfil: localStorage.getItem('ctwUserProfile') || '', modelo: await devModeloAparelho(), ativadoEm: agora, vistoEm: agora }),
            new Promise((_, no2) => setTimeout(() => no2(new Error('Sem conexão com o banco. Tente de novo.')), 15000))
        ]);
    } catch (e) { remove(no).catch(() => {}); throw e; }     // se a gravação ainda chegar depois, o remove que vem na fila apaga
    if (devNomePerfil() !== perfil) { remove(no).catch(() => {}); return; }   // saiu ou trocou de perfil enquanto gravava
    localStorage.setItem(DEV_LS, JSON.stringify({ id, perfil, em: agora, ate: Math.min(agora + DEV_VALIDADE_MS, devCorte(agora)) }));
    window.ctwAplicarDev();
};
// Porta secreta (Administração → 7 toques no título das etiquetas). Para quem não é dev: silêncio total.
window.ctwDevPorta = function() {
    if (!window.ctwPerfilDev()) return;
    const painel = () => window.ctwCarregarModulo('modulodev').then(m => m.abrir()).catch(() => showCustomModal({ message: 'Não consegui abrir agora. Tente de novo.' }));
    if (window.ctwEhDev()) { painel(); return; }
    showCustomModal({
        message: 'Senha:', showPassword: true, confirmText: 'Entrar',
        onConfirm: async (senha) => {
            if (senha !== DEV_SENHA) { showCustomModal({ message: 'Senha incorreta.' }); return; }
            try { await window.ctwDevLigar(); painel(); }
            catch (e) { showCustomModal({ message: (e && e.message) || 'Não consegui agora. Tente de novo.' }); }
        },
        onCancel: () => {}
    });
};
// Perfil renomeado pelo próprio dev: o módulo acompanha o novo nome
window.ctwDevRenomear = function() { const e = devLerLS(); if (e) { e.perfil = devNomePerfil(); try { localStorage.setItem(DEV_LS, JSON.stringify(e)); } catch (x) { /* sem storage */ } } };

window.ctwAplicarDev = function() {
    if (devLerLS() && !devEstado()) devLimparLocal();          // vencido ou de outro perfil
    const dev = window.ctwEhDev();
    const mudou = document.documentElement.classList.contains('ctw-dev') !== dev;
    document.documentElement.classList.toggle('ctw-dev', dev);
    // Entrou ou saiu do modo dev com a tela aberta: refaz o carrinho e a tabela no layout certo
    if (mudou) {
        try { if (carrinhoDeAparelhos.length && document.getElementById('carrinhoAparelhosContainer')) { renderCarrinho(); calculateAparelho(); } }
        catch (err) { /* tela ainda não montada */ }
    }
    if (dev) {
        devVigiar();
        if (typeof window.ctwZapOuvir === 'function') window.ctwZapOuvir();
        if (typeof window.ctwSemEstoqueOuvir === 'function') window.ctwSemEstoqueOuvir();
    } else devParar();
};
// Pede a senha de administrador; o perfil Dev entra direto (a função recebe a senha certa)
window.ctwComSenha = function(cfg) {
    if (window.ctwEhDev() && typeof cfg.onConfirm === 'function') return cfg.onConfirm('220390');
    return showCustomModal(cfg);
};

// ── Lista "Alterar no WhatsApp": cada mudança de preço no CTW vira uma pendência no catálogo ──
// Guarda o preço do CTW de antes (o catálogo estava em de + extra) e o novo; mudou de novo = só atualiza o novo;
// voltou ao de antes = a pendência some. Dev vê e dá "Já corrigi".
const ZAP_PATH = 'settings/precosync/zap';
const ZAP_MAX = 200;
// fixos: preços do catálogo mantidos de propósito ({preco, ctw, extra}). Se o valor do CTW muda, a exceção cai e a pendência volta a aparecer,
// comparando com o preço que o catálogo realmente tem (o fixo), não com "CTW + extra".
window.ctwZapCalcular = function(atual, lista, usuario, caminho, fixos) {
    const base = caminho || ZAP_PATH, fixBase = base.replace(/\/zap$/, '/fixos');
    const up = {}; let total = Object.keys(atual || {}).length;
    (lista || []).forEach(m => {
        let de0 = Number(m.de); const para = Number(m.para);
        if (!m.id || !(de0 > 0) || !(para > 0)) return;
        const fx = fixos && fixos[m.id];
        if (fx && Math.abs(de0 - para) >= 0.005) {
            up[`${fixBase}/${m.id}`] = null;
            if (!(atual && atual[m.id]) && Math.abs(Number(fx.ctw) - de0) < 0.005) de0 = Number(fx.preco) - Number(fx.extra || 0);
        }
        const ex = atual && atual[m.id], de = ex ? Number(ex.de) : de0;
        if (Math.abs(de - para) < 0.005) { if (ex) { up[`${base}/${m.id}`] = null; total--; } return; }
        if (!ex) { if (total >= ZAP_MAX) return; total++; }
        up[`${base}/${m.id}`] = { nome: m.nome || '', de, para, quando: Date.now(), usuario: usuario || '' };
    });
    return up;
};
// Cada conta de WhatsApp tem a própria lista: "loja" fica no caminho original, as demais em settings/precosync/contas/{id}
window.ctwZapRegistrar = async function(lista) {
    try {
        const nomes = (await get(ref(db, 'settings/precosync/contasNomes'))).val() || {};
        const caminhos = [ZAP_PATH].concat(Object.keys(nomes).map(id => `settings/precosync/contas/${id}/zap`));
        const up = {}, quem = localStorage.getItem('ctwUserProfile') || '';
        for (const c of caminhos) {
            const atual = (await get(ref(db, c))).val() || {};
            const fixos = (await get(ref(db, c.replace(/\/zap$/, '/fixos')))).val() || {};
            Object.assign(up, window.ctwZapCalcular(atual, lista, quem, c, fixos));
        }
        if (Object.keys(up).length) await update(ref(db), up);
    } catch (e) { console.warn('[Alterar no WhatsApp] não registrou:', e && e.message); }
};
let _zapOuvindo = false;
window.ctwZapOuvir = function() {
    if (_zapOuvindo || !isAuthReady) return;
    _zapOuvindo = true;
    const conta = d => Object.keys((d && d.zap) || {}).filter(k => !(d.esg && d.esg[k] && d.esg[k].estado === 'reativar')).length + Object.values((d && d.esg) || {}).filter(e => e && (e.estado === 'desativar' || e.estado === 'reativar' || e.estado === 'adicionar')).length;
    onValue(ref(db, 'settings/precosync'), snap => {
        const v = snap.val() || {};
        window.ctwZapDados = v.zap || {};
        const n = conta(v) + Object.values(v.contas || {}).reduce((t, c) => t + conta(c), 0);
        window.ctwZapNumero = n;
        document.querySelectorAll('[data-zap-n]').forEach(el => { el.textContent = n ? String(n) : ''; el.hidden = !n; });
    }, () => { _zapOuvindo = false; });
};

// ── Dev: produto que não veio no último PDF do estoque (settings/semEstoque) fica com o nome em vermelho ──
// Só o perfil dev escuta a lista; para os outros o conjunto fica vazio e nada muda. A lista é trocada inteira a cada PDF.
window.ctwSemEstoque = new Set();
const ctwSemPid = id => `data-sem-pid="${escapeHtml(String(id))}"`;
const ctwSemCls = id => window.ctwSemEstoque.has(id) ? ' ctw-sem-estoque' : '';
let _semEstOuvindo = false;
window.ctwSemEstoqueOuvir = function() {
    if (_semEstOuvindo || !isAuthReady || !window.ctwEhDev()) return;
    _semEstOuvindo = true;
    onValue(ref(db, 'settings/semEstoque/ids'), snap => {
        window.ctwSemEstoque = new Set(Object.keys(snap.val() || {}));
        document.querySelectorAll('[data-sem-pid]').forEach(el => {     // buscas e carrinho já na tela acompanham a lista nova
            const sem = window.ctwSemEstoque.has(el.dataset.semPid);
            el.classList.toggle('ctw-sem-estoque', sem);
            if (sem) el.title = 'Sem estoque no último PDF'; else el.removeAttribute('title');
        });
    }, () => { _semEstOuvindo = false; });
};

// Adicione junto com suas variáveis globais
let isSystemSwitching = false; // 🔒 Trava de segurança para o toggle


// ============================================================

// ============================================================
// 🚀 SISTEMA DE EQUIPE (CACHE + VISUAL GRID + ORDENAÇÃO)
// ============================================================

// 1. Salva no celular
function salvarCacheEquipe(dados) {
    if(!dados) return;
    localStorage.setItem('cache_equipe_local', JSON.stringify(dados));
}

// 2. Carrega do celular (Instantâneo)
function carregarCacheEquipe() {
    const cache = localStorage.getItem('cache_equipe_local');
    if (cache) {
        try {
            const dados = JSON.parse(cache);
            // Popula teamProfilesList imediatamente (antes do Firebase responder)
            teamProfilesList = dados;
            window.teamProfilesList = dados; // expõe para módulos externos
            if (typeof window.ctwAplicarDev === 'function') window.ctwAplicarDev();
            if (typeof renderizarEquipeNaTela === 'function') {
                renderizarEquipeNaTela(dados);
                console.log("⚡ Equipe carregada do Cache!");
            }
        } catch (e) { console.error("Erro cache", e); }
    }
}

// 3. O Desenhista (Cria o HTML bonito)
function renderizarEquipeNaTela(listaPerfis) {
    // Mostra o modal de perfil agora que os dados carregaram do Firebase
    if (window._pendingProfileModal) {
        window._pendingProfileModal = false;
        setTimeout(() => {
            const modal = document.getElementById('profileSelectorModal');
            if (modal) modal.classList.add('active');
        }, 300);
    }
    const container = document.getElementById('profilesList');
    if(!container) return;
    
    container.innerHTML = ''; 

    // A. Converte Objeto em Array
    let arrayPerfis = Object.entries(listaPerfis).map(([key, value]) => {
        return { id: key, ...value };
    });

    // B. ORDENAÇÃO (Admin -> Ordem de Chegada)
    arrayPerfis.sort((a, b) => {
        // Regra 1: Admin/Dono CONTINUA no topo (Opcional, se não quiser avisa)
        const aAdmin = (a.role === 'admin' || a.role === 'dono') ? 1 : 0;
        const bAdmin = (b.role === 'admin' || b.role === 'dono') ? 1 : 0;
        
        if (aAdmin > bAdmin) return -1;
        if (aAdmin < bAdmin) return 1;

        // Regra 2: Ordem de CRIAÇÃO (Quem foi criado antes aparece antes)
        // Se não tiver data (perfis antigos), usa o ID do Firebase que também é cronológico
        const dataA = a.createdAt || a.id;
        const dataB = b.createdAt || b.id;
        
        // Compara as datas (Texto simples funciona para data ISO)
        return dataA.localeCompare(dataB);
    });

    // C. Desenha os cartões
    arrayPerfis.forEach(perfil => {
        const nome = perfil.name;
        
        const cores = ['#EF5350', '#2979FF', '#00E676', '#FFD600', '#AB47BC', '#FF7043'];
        const cor = cores[nome.length % cores.length];
        const inicial = nome.charAt(0).toUpperCase();

        const card = document.createElement('div');
        card.className = 'team-card'; 

        // Foto: Firebase (sincronizado) → localStorage (cache) → inicial
        const _avFirebase = perfil.avatarUrl || null;
        const _avLsKey    = 'ctwAvatar_' + nome.toLowerCase().replace(/\s+/g, '_');
        const _avUrl      = _avFirebase || localStorage.getItem(_avLsKey) || null;
        const _avHtml     = _avUrl
            ? `<img src="${_avUrl}" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" alt="${nome}">`
            : inicial;

        card.innerHTML = `
            <div onclick="setProfile('${nome}')" style="width:100%; height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; cursor: pointer;">
                <div class="team-avatar" style="background: ${cor}; overflow:hidden; padding:0;">${_avHtml}</div>
                <div class="text-truncate w-100 fw-bold" style="color: var(--text-color); font-size: 0.9rem;">${nome}</div>
                <div class="mt-1 d-flex gap-1 justify-content-center flex-wrap">
                    ${nome === currentUserProfile ? '<span class="badge bg-success" style="font-size: 0.6rem">VOCÊ</span>' : ''}
                    ${perfil.role === 'admin' || perfil.role === 'dono' ? '<span class="badge bg-primary" style="font-size: 0.6rem">ADMIN</span>' : ''}
                </div>
            </div>
        `;
        container.appendChild(card);
    });
}


// 4. Conexão Principal (Listener)
function setupTeamProfilesListener() {
    const db = getDatabase();
    const profilesRef = ref(db, 'team_profiles');

    carregarCacheEquipe(); // Carrega rápido

    onValue(profilesRef, (snapshot) => { // Ouve o banco
        const data = snapshot.val();
        if (data) {
            teamProfilesList = data;
            window.teamProfilesList = data; // expõe para módulos externos (syncSheetProfile, etc.)
            window.ctwAplicarDev();
            ctwTextosIniciar();   // textos do perfil atual (etiquetas e à vista) acompanham o banco
            salvarCacheEquipe(data);
            renderizarEquipeNaTela(data);
            // Recarrega avatar quando Firebase confirmar os dados (inclui avatarUrl)
            if (typeof window._loadAvatar === 'function') setTimeout(window._loadAvatar, 100);
            // Se o sheet estiver aberto, atualiza o avatar lá também
            setTimeout(function() {
                if (typeof syncSheetProfile === 'function') syncSheetProfile();
            }, 150);
            // Re-popula o select de atribuição se o modal de edição de cliente estiver aberto
            setTimeout(function() {
                var atribEl = document.getElementById('editClientAtribuido');
                var overlay = document.getElementById('editClientModalOverlay');
                if (!atribEl || !overlay || !overlay.classList.contains('active')) return;
                var valorAtual = atribEl.value;
                var nomes = Object.values(data).map(function(p){ return p.name; }).filter(Boolean).sort();
                atribEl.innerHTML = '<option value="">— Nenhum (notifica todos) —</option>'
                    + nomes.map(function(n){ return '<option value="' + n + '"' + (n === valorAtual ? ' selected' : '') + '>' + n + '</option>'; }).join('');
                if (valorAtual && !nomes.includes(valorAtual)) {
                    atribEl.innerHTML += '<option value="' + valorAtual + '" selected>' + valorAtual + ' ⚠️</option>';
                }
            }, 150);
        } else {
            const container = document.getElementById('profilesList');
            if(container) container.innerHTML = '<div class="text-center text-muted py-4">Nenhum perfil encontrado.</div>';
        }
    });
}

// SUBSTITUA A FUNÇÃO window.setProfile POR ESTA:

// setProfileConfirmed: chamado após senha validada (ou perfil sem senha)
window.setProfileConfirmed = function(name) {
    currentUserProfile = name;
    localStorage.setItem('ctwUserProfile', name);
    localStorage.setItem(CTW_LOGIN_LS, String(Date.now()));
    window.ctwConferirSaidaDia();
    window.ctwAplicarDev();
    // Perfil dev que entrou com senha: o módulo dev liga sozinho (sem senha de perfil, continua valendo a porta secreta)
    if (Object.values(teamProfilesList || {}).some(p => p && p.name === name && p.dev === true && p.senha)) {
        window.ctwDevLigar().catch(() => setTimeout(() => showCustomModal({ message: 'O modo dev não ligou. Confira a internet, saia e entre de novo.' }), 1500));
    }
    ctwTextosIniciar();
    if (window.ctwCSWidget) window.ctwCSWidget.publicar();   // widget do CreditoScan acompanha o perfil
    
    const displayMenu = document.getElementById('displayProfileName');
    if(displayMenu) displayMenu.innerText = name;
    
    const tituloPrincipal = document.querySelector('#mainMenu h2');
    if(tituloPrincipal) {
        tituloPrincipal.innerHTML = `Bem-vindo(a), <span class="text-primary">${name}</span><br/>O que você quer fazer?`;
    }

    // Mostra o X do modal (bloqueado para primeiro acesso)
    var closeBtn = document.getElementById('profileModalCloseBtn');
    if(closeBtn) closeBtn.style.display = '';

    // Fecha o modal e confirma
    setTimeout(() => {
        const modal = document.getElementById('profileSelectorModal');
        if(modal) modal.classList.remove('active');
        if(typeof showCustomModal === 'function') showCustomModal({ message: `Perfil definido: ${name} 🚀` });
        // Sincroniza sheet v2 (nome + avatar)
        if(typeof window.syncSheetProfile === 'function') window.syncSheetProfile();
        // Carrega avatar para o perfil selecionado
        if(typeof window._loadAvatar === 'function') window._loadAvatar();
        if(typeof setupTeamProfilesListener === 'function') setupTeamProfilesListener();
    }, 200);
};

// ============================================================
// 🚪 SAIR DO PERFIL — bloqueia app e exige novo login
// ============================================================
// Tira o perfil deste aparelho e abre o seletor obrigatório (pede a senha de novo para entrar)
window.ctwSairDoPerfilAgora = function() {
    // 1. Limpa o perfil salvo
    currentUserProfile = '';
    localStorage.removeItem('ctwUserProfile');
    localStorage.removeItem(CTW_LOGIN_LS);
    ctwTextosIniciar();
    window.ctwAplicarDev();
    if (window.ctwCSWidget) window.ctwCSWidget.publicar();   // widget do CreditoScan acompanha o perfil

    // 2. Atualiza display
    var displayMenu = document.getElementById('displayProfileName');
    if (displayMenu) displayMenu.innerText = 'Visitante';
    var sheetName = document.getElementById('ctwSheetProfileName');
    if (sheetName) sheetName.innerText = 'Visitante';
    var headName = document.getElementById('ctwTopHeaderName');
    if (headName) headName.innerText = 'visitante';

    // 3. Limpa avatar da tela
    if (typeof window.ctwPintarAvatar === 'function') window.ctwPintarAvatar(null, 'Visitante');

    // 4. Esconde o X do modal para forçar seleção e abre o seletor de perfil
    setTimeout(function() {
        var closeBtn = document.getElementById('profileModalCloseBtn');
        if (closeBtn) closeBtn.style.display = 'none';
        var modal = document.getElementById('profileSelectorModal');
        if (modal) modal.classList.add('active');
    }, 200);
};

window.sairDoPerfil = function() {
    if (typeof showCustomModal === 'function') {
        showCustomModal({
            message: 'Deseja sair do perfil atual?',
            confirmText: 'Sair',
            cancelText: 'Cancelar',
            onConfirm: window.ctwSairDoPerfilAgora,
            onCancel: function() {}
        });
    }
};

// ── Saída automática no fim do dia: todo dia às 19:30 o perfil sai sozinho e a senha é pedida de novo ──
// CTW_LOGIN_LS guarda quando o perfil entrou neste aparelho; se o último 19:30 que passou é depois disso, sai.
const CTW_SAIR_H = 19, CTW_SAIR_M = 30;
const CTW_LOGIN_LS = 'ctwPerfilDesde';
let _sairTimer = null;
const ctwCorteDia = (ref = Date.now()) => {
    const d = new Date(ref); d.setHours(CTW_SAIR_H, CTW_SAIR_M, 0, 0);
    if (d.getTime() > ref) d.setDate(d.getDate() - 1);   // o último corte que já passou
    return d.getTime();
};
window.ctwConferirSaidaDia = function() {
    clearTimeout(_sairTimer);
    if (!localStorage.getItem('ctwUserProfile')) return;
    const agora = Date.now(), desde = Number(localStorage.getItem(CTW_LOGIN_LS)) || 0;
    if (!desde) { localStorage.setItem(CTW_LOGIN_LS, String(agora)); }   // perfil que já estava salvo antes desta regra: conta a partir de agora
    else if (desde < ctwCorteDia(agora)) { window.ctwSairDoPerfilAgora(); return; }
    const prox = ctwCorteDia(agora) + 86400000;
    _sairTimer = setTimeout(window.ctwConferirSaidaDia, Math.min(prox - agora + 1000, 2147000000));
};
document.addEventListener('visibilitychange', () => { if (!document.hidden) window.ctwConferirSaidaDia(); });
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', () => window.ctwConferirSaidaDia());
else setTimeout(() => window.ctwConferirSaidaDia(), 500);   // depois do resto do módulo carregar


// setProfile: verifica se perfil tem senha antes de confirmar
window.setProfile = function(name) {
    // Busca o perfil no cache
    var perfil = null;
    if(teamProfilesList) {
        Object.values(teamProfilesList).forEach(function(p) {
            if(p.name === name) perfil = p;
        });
    }

    if(perfil && perfil.senha) {
        // Pede a senha via modal inline
        window._showPasswordModal(name, function(senhaDigitada) {
            if(senhaDigitada === perfil.senha) {
                window.setProfileConfirmed(name);
            } else {
                if(typeof showCustomModal === 'function')
                    showCustomModal({ message: '❌ Senha incorreta. Tente novamente.' });
            }
        });
    } else {
        window.setProfileConfirmed(name);
    }
};

// Modal inline de senha para seleção de perfil
window._showPasswordModal = function(userName, onConfirm) {
    var existing = document.getElementById('_profilePwdOverlay');
    if(existing) existing.remove();

    var ov = document.createElement('div');
    ov.id = '_profilePwdOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:25000;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;padding:20px;';
    ov.innerHTML = '<div style="background:var(--bg-color,#0b1325);border:1px solid var(--glass-border);border-radius:20px;padding:24px;width:100%;max-width:340px;display:flex;flex-direction:column;gap:14px;">'
        + '<div style="font-weight:700;font-size:1rem;color:var(--text-color);">&#x1F510; Senha de ' + userName + '</div>'
        + '<input id="_profilePwdInput" type="password" class="form-control" placeholder="Digite sua senha" autocomplete="current-password" style="text-align:center;letter-spacing:4px;font-size:1.1rem;">'
        + '<div style="display:flex;gap:10px;">'
        + '<button id="_profilePwdCancel" class="btn btn-outline-secondary flex-fill">Cancelar</button>'
        + '<button id="_profilePwdConfirm" class="btn btn-primary flex-fill">Entrar</button>'
        + '</div></div>';
    document.body.appendChild(ov);

    var input = document.getElementById('_profilePwdInput');
    setTimeout(function() { if(input) input.focus(); }, 80);

    function doConfirm() {
        var val = (input ? input.value : '');
        ov.remove();
        onConfirm(val);
    }
    var _pwdConfBtn = document.getElementById('_profilePwdConfirm');
    var _pwdCancBtn = document.getElementById('_profilePwdCancel');
    if (_pwdConfBtn) _pwdConfBtn?.addEventListener('click', doConfirm);
    if (_pwdCancBtn) _pwdCancBtn?.addEventListener('click', function() { ov.remove(); });
    if(input) input?.addEventListener('keydown', function(e) { if(e.key === 'Enter') doConfirm(); });
};


// SUBSTITUA A FUNÇÃO window.criarNovoPerfil POR ESTA:

window.criarNovoPerfil = function() {
    if(typeof showCustomModal === 'function') {
        // Truque para o modal de senha/input ficar ACIMA do modal de perfil
        const modalInput = document.getElementById('customModalOverlay');
        if(modalInput) modalInput.style.zIndex = "20005"; // Mais alto que o perfil (20000)

        showCustomModal({
            message: "Nome do novo membro da equipe:",
            showPassword: true, 
            confirmText: "Salvar e Entrar",
            onConfirm: (novoNome) => {
                if(novoNome && novoNome.trim() !== "") {
                    const nomeLimpo = novoNome.trim();
                    
                    // 1. Salva no Firebase
                    push(ref(db, 'team_profiles'), {
                        name: nomeLimpo,
                        createdAt: new Date().toISOString()
                    }).then(() => {
                        // 2. A MÁGICA: Já seleciona e fecha a janela na hora!
                        setProfile(nomeLimpo);
                        
                        // Restaura o z-index original do modal
                        if(modalInput) modalInput.style.zIndex = ""; 
                    }).catch(err => alert("Erro ao criar: " + err.message));
                }
            },
            onCancel: () => {
                // Restaura o z-index se cancelar
                if(modalInput) modalInput.style.zIndex = ""; 
            }
        });
        
        // Ajuste visual do input
        setTimeout(() => {
            const input = document.getElementById('customModalPasswordInput');
            if(input) { input.type = "text"; input.placeholder = "Ex: Vendedor Tarde"; input.focus(); }
        }, 50);
    }
}

// 4. Apagar (Remove do Firebase para todos)
window.apagarPerfil = function(key, nome) {
    if(confirm(`Tem certeza que deseja remover "${nome}" da equipe? Isso sumirá para todos.`)) {
        const profileRef = ref(db, `team_profiles/${key}`);
        remove(profileRef).catch(err => alert("Erro ao apagar: " + err.message));
    }
}

// 5. Inicialização
document.addEventListener('DOMContentLoaded', () => {
    
    if (!currentUserProfile) {
        // Sem perfil: bloqueia acesso — aguarda Firebase carregar perfis
        window._pendingProfileModal = true;
        // Esconde o botão X para forçar seleção de perfil
        setTimeout(function() {
            var closeBtn = document.getElementById('profileModalCloseBtn');
            if(closeBtn) closeBtn.style.display = 'none';
        }, 100);
    } else {
        // Já tem perfil — garante que X do modal fica visível
        setTimeout(function() {
            var closeBtn = document.getElementById('profileModalCloseBtn');
            if(closeBtn) closeBtn.style.display = '';
        }, 100);
        // --- SE JÁ TEM USUÁRIO, MOSTRA O NOME NOS LUGARES CERTOS ---
        
        // 1. Texto pequeno "Usuário: Brendon" (Mantém o original)
        const topoTitulo = document.querySelector('.d-flex.flex-column small');
        if(topoTitulo) topoTitulo.innerText = "Usuário: " + currentUserProfile;

        // 2. No Menu do Avatar (Cartão de Visita) - NOVO
        const displayMenu = document.getElementById('displayProfileName');
        if(displayMenu) displayMenu.innerText = currentUserProfile;

        // 3. Título Principal "Bem-vindo(a), Brendon" - NOVO
        const tituloPrincipal = document.querySelector('#mainMenu h2');
        if(tituloPrincipal) {
            tituloPrincipal.innerHTML = `Bem-vindo(a), <span class="text-primary">${currentUserProfile}</span><br/>O que você quer fazer?`;
        }
    }
});



// Adicione junto com as outras variáveis globais (perto de userId, products, etc.)
let currentEditingBookipId = null; // Guarda o ID se estiver editando




// === FUNÇÃO MÁGICA DE CARREGAMENTO (Cria a tela sozinha) ===
function toggleLoader(show, text = 'Aguarde...') {
    let loader = document.getElementById('loaderMagico');
    
    // Se a tela não existir, cria ela agora mesmo!
    if (!loader) {
        loader = document.createElement('div');
        loader.id = 'loaderMagico';
        // Estilo forçado para garantir que apareça em cima de tudo (Z-Index alto)
        loader.style.cssText = "position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.9); z-index: 2147483647; display: none; flex-direction: column; align-items: center; justify-content: center;";
        loader.innerHTML = '<div class="spinner-border text-primary" style="width: 4rem; height: 4rem;" role="status"></div><h4 class="mt-4 text-white" id="loaderTexto" style="font-weight: 300;">Processando...</h4>';
        document.body.appendChild(loader);
    }
    
    const txt = document.getElementById('loaderTexto');
    if (txt) txt.innerText = text;

    if (show) {
        loader.style.display = 'flex';
    } else {
        loader.style.display = 'none';
    }
}


let app, db, auth, userId = null, isAuthReady = false, areRatesLoaded = false;
let products = [], fuse, selectedAparelhoValue = 0, fecharVendaPrecoBase = 0;
let activeTagFilter = null; // Guarda a etiqueta selecionada (ex: 'Xiaomi')
// --- CORREÇÃO: ADICIONE ESTA LINHA ---
let bookipCartList = []; 
// --- CORREÇÃO: ADICIONE ESTA LINHA ---
let bookipListener = null; 

// onValue() devolve a função que cancela o listener (off(ref,'value',fn) não cancela com ela).
// Trocar de modo sem cancelar deixaria o listener da outra coleção redesenhando o histórico errado.
function ctwDesligarListenerHistorico() {
    if (typeof bookipListener === 'function') { try { bookipListener(); } catch (e) {} }
    bookipListener = null;
}

// Garantia detalhada (dev): a aba "Histórico" dela usa a MESMA lista da Garantia. Filtros, busca e lista (os blocos reais) mudam de lugar enquanto a aba
// está aberta e voltam ao sair; nada é copiado, então cartões, botões, busca e filtros são exatamente os de lá. host = elemento da aba; null = devolve tudo.
// Só aqui o cartão mostra o valor líquido; na aba Garantia normal ele não aparece.
const CTW_HIST_IDS = ['filterBarProfiles', 'bookipSearchContainer', 'historyBookipContent'];
let _gdHist = null;                                    // { marcas: { id: comentário que guarda o lugar de origem }, nos: { id: elemento } } enquanto montado
window.ctwGdHistAtivo = () => !!_gdHist;
let _gdFiltroEscolhido = null;                       // filtro de perfil que a pessoa deixou na aba Histórico; vale enquanto a Detalhada continua aberta (fim = true: ela fechou)
window.ctwHistoricoNoGd = function(host, fim) {
    const no = id => document.getElementById(id);
    if (!host) {                                       // devolve para a Garantia
        if (!_gdHist) { if (fim) _gdFiltroEscolhido = null; return; }
        const { marcas, nos, filtroAntes } = _gdHist; _gdHist = null;
        _gdFiltroEscolhido = fim ? null : (window.activeProfileFilter || 'todos');
        const busca = nos.bookipSearchContainer, lista = nos.historyBookipContent, barra = nos.filterBarProfiles || no('filterBarProfiles');
        [busca, lista, barra].forEach(el => { const m = el && marcas[el.id]; if (m && m.parentNode) { m.parentNode.insertBefore(el, m); m.remove(); } });
        if (barra && !marcas.filterBarProfiles && busca && busca.parentNode) busca.parentNode.insertBefore(barra, busca);   // a barra nasceu aqui: fica antes da busca, como sempre
        Object.values(marcas).forEach(m => m.remove());
        const emHistorico = !!document.getElementById('bookipModeToggle')?.checked;      // a Garantia estava em Histórico ou em Novo?
        [busca, lista, barra].forEach(el => el && el.classList.toggle('hidden', !emHistorico));
        ctwPintarFiltroPerfil(filtroAntes);                // o filtro volta a ser o que a Garantia tinha antes (a Detalhada abre em "Todas")
        if (emHistorico) window.ctwCarregarHistorico?.(); else ctwDesligarListenerHistorico();       // redesenha sem o líquido / para de ouvir o que ninguém vê
        return;
    }
    if (_gdHist) {                                     // a tela da Detalhada foi redesenhada: só muda de lugar
        if (!_gdHist.nos.filterBarProfiles) _gdHist.nos.filterBarProfiles = no('filterBarProfiles');   // a barra pode ter nascido depois da montagem
        CTW_HIST_IDS.forEach(id => { const el = _gdHist.nos[id]; if (el) host.appendChild(el); });
        return;
    }
    if (!no('historyBookipContent') || !no('bookipSearchContainer')) return;
    if (ctwEhOrcamento()) ctwTrocarModoDoc('garantia');                              // a Detalhada é sempre Garantia
    _gdHist = { marcas: {}, nos: {}, filtroAntes: window.activeProfileFilter || 'todos' };
    CTW_HIST_IDS.forEach(id => { const el = no(id); if (!el || !el.parentNode) return; const m = document.createComment('gd-' + id); el.parentNode.insertBefore(m, el); _gdHist.marcas[id] = m; _gdHist.nos[id] = el; host.appendChild(el); el.classList.remove('hidden'); });
    ctwPintarFiltroPerfil(_gdFiltroEscolhido || currentUserProfile || 'todos');   // abre em "Só as minhas"; se a pessoa já trocou para Todas nesta abertura, mantém
    window.ctwCarregarHistorico?.();                   // se a barra de filtros ainda não existe, nasce aqui, antes da busca
    _gdHist.nos.filterBarProfiles = no('filterBarProfiles');
};
// Põe o filtro de perfil da lista do histórico em "Todos" ou nos arquivos de um perfil (valor de window.activeProfileFilter) e repinta os botões da barra.
function ctwPintarFiltroPerfil(filtro) {
    window.activeProfileFilter = filtro || 'todos';
    const [todos, meus] = document.querySelectorAll('#filterBarProfiles .filter-profile-btn'), meusAtivo = window.activeProfileFilter !== 'todos';
    [[todos, !meusAtivo], [meus, meusAtivo]].forEach(([b, on]) => { if (b) b.classList.toggle('on', on); });
}

// ============================================================
// MODO DO DOCUMENTO — a tela "Garantia (Bookip)" também atende o Orçamento.
// O modo troca: coleção no Firebase, lixeira, rascunho, numeração (ORC-001),
// títulos, campo de validade (no lugar da garantia) e o layout do PDF.
// Garantia é o padrão; deep links (banner VIP, busca) sempre abrem em Garantia.
// ============================================================
window.ctwDocModo = 'garantia';
const ctwEhOrcamento = () => window.ctwDocModo === 'orcamento';
const ctwDocCol = () => ctwEhOrcamento() ? 'orcamentos' : 'bookips';
// Lixeira única (trash_bookips): as regras do Firebase só liberam esse caminho. Orçamentos entram nela
// com type:'orcamento' e cada tela mostra só os seus (ctwDocDaTelaAtual).
const ctwDocLixeira = () => 'trash_bookips';
const ctwDocDaTelaAtual = (d) => ctwEhOrcamento() ? (d && d.type === 'orcamento') : !(d && d.type === 'orcamento');
const ctwDocRascunhoKey = () => ctwEhOrcamento() ? 'ctwOrcamentoDraft_v1' : 'ctwBookipDraft_Smart_v2';
// Coleção de um documento já salvo (não depende de qual tela está aberta agora).
const ctwColDoDoc = (d) => (d && d.type === 'orcamento') ? 'orcamentos' : 'bookips';
// "ORC-001" para orçamento; garantia/recibo continuam "001".
const ctwNumDocFmt = (d) => (d && d.type === 'orcamento' && d.docNumber) ? 'ORC-' + d.docNumber : ((d && d.docNumber) || '---');

// Hoje como YYYY-MM-DD no fuso do aparelho (toISOString usa UTC e vira "amanhã" à noite no Brasil).
function ctwHojeISO() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// Data base (dataVenda ou criadoEm) como Date local à meia-noite.
function ctwDataBaseDoc(d) {
    let base;
    if (d && d.dataVenda && /^\d{4}-\d{2}-\d{2}$/.test(d.dataVenda)) {
        const p = d.dataVenda.split('-');
        base = new Date(+p[0], +p[1] - 1, +p[2]);
    } else {
        base = d && d.criadoEm ? new Date(d.criadoEm) : new Date();
        if (isNaN(base)) base = new Date();
        base = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    }
    return base;
}

// Validade do orçamento: { dias, ate:Date, restantes } (restantes < 0 = expirado).
function ctwValidadeOrcamento(d) {
    const dias = parseInt(d && d.validadeDias, 10) || 7;
    const ate = ctwDataBaseDoc(d);
    ate.setDate(ate.getDate() + dias);
    const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
    return { dias, ate, restantes: Math.round((ate - hoje) / 86400000) };
}

// Entra no modo pedido. Se for outro modo, o formulário (compartilhado) é esvaziado — o que estava
// sendo digitado vai antes para o rascunho do modo antigo, então nada se perde nem vaza de um para o outro.
function ctwTrocarModoDoc(novo) {
    const alvo = novo === 'orcamento' ? 'orcamento' : 'garantia';
    if (alvo === window.ctwDocModo) { ctwAplicarModoDoc(alvo); return; }
    ctwDesligarListenerHistorico();
    // grava já o que estava sendo digitado (no rascunho do modo antigo) e cancela o salvamento pendente
    try { if (typeof window.ctwSalvarRascunhoAgora === 'function') window.ctwSalvarRascunhoAgora(); } catch (e) { console.warn('rascunho ao trocar de modo:', e); }
    ctwAplicarModoDoc(alvo);
    window.isSimpleReceiptMode = false;
    if (typeof window.resetFormulariosBookip === 'function') window.resetFormulariosBookip({ manterRascunho: true });
    // volta para a aba "Novo" sem disparar o reset do toggle (ele apagaria o rascunho do modo novo)
    const t = document.getElementById('bookipModeToggle');
    if (t) t.checked = false;
    document.getElementById('newBookipContent')?.classList.remove('hidden');
    ['historyBookipContent', 'bookipSearchContainer', 'filterBarProfiles'].forEach(id => document.getElementById(id)?.classList.add('hidden'));
}
window.ctwTrocarModoDoc = ctwTrocarModoDoc;

// Lê a validade (em dias) escolhida no formulário do orçamento; 7 se vazio/inválido.
function ctwLerValidadeOrcamentoDoForm() {
    const sel = document.getElementById('orcValidadeSelect')?.value;
    const dias = sel === 'custom'
        ? parseInt(document.getElementById('orcValidadeCustomInput')?.value, 10)
        : parseInt(sel, 10);
    return dias >= 1 && dias <= 365 ? dias : 7;
}

// Coloca uma validade (dias) no formulário: padrão se for 3/7/15/30, senão "Manual".
function ctwSetValidadeOrcamentoNoForm(dias) {
    const sel = document.getElementById('orcValidadeSelect');
    const inp = document.getElementById('orcValidadeCustomInput');
    if (!sel) return;
    const d = parseInt(dias, 10) || 7;
    if ([3, 7, 15, 30].includes(d)) { sel.value = String(d); if (inp) { inp.value = ''; inp.classList.add('hidden'); } }
    else { sel.value = 'custom'; if (inp) { inp.value = d; inp.classList.remove('hidden'); } }
}

// Ajusta títulos/campos da tela compartilhada para o modo ('garantia' | 'orcamento').
function ctwAplicarModoDoc(modo) {
    window.ctwDocModo = modo === 'orcamento' ? 'orcamento' : 'garantia';
    const orc = ctwEhOrcamento();
    const setTxt = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
    setTxt('txtToggleNovo', orc ? '<i class="bi bi-plus-lg"></i> Novo Orçamento' : '<i class="bi bi-plus-lg"></i> Nova Garantia');
    setTxt('txtNovoCiclo', orc ? 'Começar um Novo Orçamento' : 'Começar um Novo Recibo');
    setTxt('bookipDataManualLabel', orc ? 'Data do Orçamento (vazio = hoje)' : 'Data da Venda (Para Garantias anteriores)');
    setTxt('bookipItensLabel', orc ? 'Itens do Orçamento:' : 'Itens no Recibo:');
    setTxt('bookipPagamentoLabel', orc ? 'Formas de Pagamento aceitas (opcional)' : 'Forma(s) de Pagamento');
    document.getElementById('blocoGarantia')?.classList.toggle('hidden', orc);
    document.getElementById('blocoValidadeOrc')?.classList.toggle('hidden', !orc);
    const busca = document.getElementById('bookipHistorySearch');
    if (busca) busca.placeholder = orc ? 'Nome, CPF ou ORC...' : 'Nome, CPF ou Doc...';
}

// ADICIONE ESTA LINHA NOVA:
let editingItemIndex = null; // Controla qual item está sendo editado (null = nenhum)



// Adicione esta variável global
let receiptSettings = {
    header: "WORKCELL TECNOLOGIA\nCNPJ: 00.000.000/0001-00", 
    terms: "Garantia legal de 90 dias." 
};

let currentCalculatorSectionId = 'calcularPorAparelho', productsListener = null, rates = {};
let boletosListener = null;
let _boletosHistoryCache = []; // guarda o último array de contratos carregado, para a busca filtrar sem nova leitura no Firebase
let _boletosHistoryLimiteExibicao = 40; // quantos itens mostrar quando não há busca ativa (ver renderBoletosHistoryFiltrado)
let generalNotificationsListener = null;
let currentMainSectionId = 'main';
let currentEditingBoletoId = null;
let emprestimoLucroPercentual = 15;
let onlyShowIgnored = false;
let checkedItems = {};
let modificationTracker = {};
let tagTexts = {};
let tags = [];
let tagsListener = null;
let currentlySelectedProductForCalc = null;
let aparelhoQuantity = 1;
let carrinhoDeAparelhos = [];

// Função para trocar visualmente entre Produto e Situação
window.alternarModoInput = function() {
    const tipo = document.querySelector('input[name="tipoInput"]:checked').value;
    const divProd = document.getElementById('camposProduto');
    const divSit = document.getElementById('camposSituacao');
    
    if (tipo === 'situacao') {
        divProd.style.display = 'none';
        divSit.style.display = 'block';
    } else {
        divProd.style.display = 'block';
        divSit.style.display = 'none';
    }
};



// → Movido para bookip.js: abrirReciboSimples

// O botão de garantia agora é controlado pelo código novo que adicionamos anteriormente.






const APARELHO_FAVORITES_KEY = 'ctwAparelhoFavoritos';
const CHECKED_ITEMS_KEY = 'ctwCheckedItems';
const MAX_FAVORITES = 5;
const TAG_TEXTS_KEY = 'ctwTagTexts';

const safeStorage = {
    getItem(key) { try { return localStorage.getItem(key); } catch (e) { console.warn("Acesso ao localStorage negado.", e); return null; } },
    setItem(key, value) { try { localStorage.setItem(key, value); } catch (e) { console.warn("Acesso ao localStorage negado.", e); } },
    removeItem(key) { try { localStorage.removeItem(key); } catch (e) { console.warn("Acesso ao localStorage negado.", e); } }
};

const themeToggleCheckbox = document.getElementById('theme-toggle-checkbox');

window.applyTheme = function(theme) {
    document.body.dataset.theme = theme;
    // O <html> também precisa do tema: o fundo dele aparece onde o body não cobre (ex.: telas com conteúdo fixo)
    document.documentElement.dataset.theme = theme;
    if (typeof safeStorage !== 'undefined') {
        safeStorage.setItem('ctwTheme', theme);
    }

    // --- AJUSTE DA BARRA DE STATUS ---
    const metaTheme = document.getElementById('status-bar-color');
    if (metaTheme) {
        // Barra de status na cor do fundo do tema (mesmos valores de --tertiary-color)
        const corStatus = (theme === 'light') ? '#F3F7F5' : '#0E0E0F';
        metaTheme.setAttribute('content', corStatus);
    }
};


function toggleTheme() {
    const isLight = themeToggleCheckbox.checked;
    applyTheme(isLight ? 'light' : 'dark');
}

const mainMenu = document.getElementById('mainMenu');
const calculatorContainer = document.getElementById('calculatorContainer');
const contractContainer = document.getElementById('contractContainer');
const stockContainer = document.getElementById('stockContainer');
const adminContainer = document.getElementById('administracao');


// Transição de entrada estilo Android nativo: só transform+opacity (barato na GPU).
// Desligada no Modo leve (html.ctw-leve) e com "reduzir movimento".
const CTW_TELA_POR_SECAO = { main: 'mainMenu', mais: 'maisContainer', calculator: 'calculatorContainer', contract: 'contractContainer', stock: 'stockContainer', administracao: 'adminContainer', repairs: 'repairsContainer', clients: 'clientsContainer', reposicao: 'reposicaoContainer' };
function ctwEntrar(el, tipo) {
    if (!el || document.documentElement.classList.contains('ctw-leve')) return;
    try { if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return; } catch (e) {}
    el.classList.remove('ctw-ent-d', 'ctw-ent-e', 'ctw-ent-c');
    void el.offsetWidth;
    const cls = 'ctw-ent-' + tipo;
    el.classList.add(cls);
    // Remove a classe ao terminar (animationend) ou, por garantia, após 450 ms.
    const limpar = () => { el.classList.remove(cls); el.removeEventListener('animationend', fim); clearTimeout(t); };
    const fim = ev => { if (ev.target === el) limpar(); };
    const t = setTimeout(limpar, 350);
    el.addEventListener('animationend', fim);
    window._ctwUltimaTroca = Date.now();
}
// Ordem das telas para decidir o sentido: Início → Taxas → Documentos → Mais → telas internas.
const CTW_ORDEM_SECAO = { main: 0, calculator: 1, contract: 2, mais: 3 };
function ctwOrdemSecao(id) { return id in CTW_ORDEM_SECAO ? CTW_ORDEM_SECAO[id] : 4; }
// Sub-abas (pílulas): anima o conteúdo no sentido da aba, sem repetir logo após troca de seção.
function ctwEntrarSubAba(el, ordem, chave) {
    const antes = window._ctwSubAbaAnterior || (window._ctwSubAbaAnterior = {});
    const prev = antes[chave];
    antes[chave] = ordem;
    if (prev === undefined || prev === ordem) return;
    if (Date.now() - (window._ctwUltimaTroca || 0) < 450) return;
    ctwEntrar(el, ordem > prev ? 'd' : 'e');
}

function showMainSection(sectionId) {
    if (!isAuthReady) return;
    const _secaoAnterior = currentMainSectionId;
    // (A saudação #ctwTopBar vive dentro do #mainMenu: aparece e some junto com a tela inicial,
    //  sem nenhum controle de display por JS.)

    // Desliga ouvintes antigos
    if (productsListener) { off(getProductsRef(), 'value', productsListener); productsListener = null; }
    if (boletosListener) { off(ref(db, 'boletos'), 'value', boletosListener); boletosListener = null; }

    // 1. Identifica os elementos
    const clientsContainer = document.getElementById('clientsContainer');
    const maisContainer = document.getElementById('maisContainer');
    
    // SUB-TELAS DA CALCULADORA
    const subMenusCalculadora = [
        'fecharVenda', 
        'repassarValores', 
        'emprestarValores', 
        'calcularEmprestimo', 
        'calcularPorAparelho'
    ];

    // 2. Esconde os Containers Principais
    mainMenu.classList.add('hidden');
    calculatorContainer.classList.add('hidden');
    contractContainer.classList.add('hidden');
    stockContainer.classList.add('hidden');
    adminContainer.classList.add('hidden');
    
    if (clientsContainer) clientsContainer.classList.add('hidden');
    if (maisContainer) { maisContainer.classList.add('hidden'); maisContainer.style.display = 'none'; }
    const repairsContainer = document.getElementById('repairsContainer');
    if (repairsContainer) { repairsContainer.classList.add('hidden'); repairsContainer.style.display = 'none'; }
    const reposicaoContainer = document.getElementById('reposicaoContainer');
    if (reposicaoContainer) { reposicaoContainer.classList.add('hidden'); reposicaoContainer.style.display = 'none'; }

    mainMenu.style.display = 'none';
    calculatorContainer.style.display = 'none';
    contractContainer.style.display = 'none';
    stockContainer.style.display = 'none';
    adminContainer.style.display = 'none';
    if (clientsContainer) clientsContainer.style.display = 'none';

    // 3. LIMPEZA DOS FANTASMAS
    subMenusCalculadora.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });

    // 4. Mostra a seção escolhida (COM OTIMIZAÇÃO DE PERFORMANCE)
    if (sectionId === 'main') {
        mainMenu.classList.remove('hidden');
        mainMenu.style.display = 'flex';
    } 
    else if (sectionId === 'mais') {
        if (maisContainer) { maisContainer.classList.remove('hidden'); maisContainer.style.display = 'flex'; }
    }
    else if (sectionId === 'calculator') {
        calculatorContainer.classList.remove('hidden');
        calculatorContainer.style.display = 'block'; 
        
        // Joga o processamento para depois da renderização visual
        requestAnimationFrame(() => {
            openCalculatorSection('calcularPorAparelho');
        });
    } 
    else if (sectionId === 'contract') {
        contractContainer.classList.remove('hidden');
        contractContainer.style.display = 'block';
        // Sempre abre na Garantia; quem quer outra aba troca nas pílulas (ou chama ctwAbrirDoc)
        window.openDocumentsSection('bookip');
    } 
    else if (sectionId === 'stock') {
        stockContainer.classList.remove('hidden');
        stockContainer.style.display = 'flex';
        
        // OTIMIZAÇÃO: Carrega os dados pesados apenas após a tela aparecer
        requestAnimationFrame(() => {
            loadCheckedItems();
            filterStockProducts();
        });
    } 
    else if (sectionId === 'administracao') {
        adminContainer.classList.remove('hidden');
        adminContainer.style.display = 'flex';
        
        // OTIMIZAÇÃO: Renderiza a lista administrativa no próximo quadro
        requestAnimationFrame(() => {
            filterAdminProducts();
        });
    }
    else if (sectionId === 'repairs') {
        const _rc = document.getElementById('repairsContainer');
        if (_rc) { _rc.classList.remove('hidden'); _rc.style.display = 'flex'; }
        // Init module — carrega na hora se ainda não veio em segundo plano
        window.ctwCarregarModulo('repairs').then(function(m) {
            if (window._repairsInited) return;
            window._repairsInited = true;
            m.initRepairs();
        });
    }
    else if (sectionId === 'clients') {
        if (clientsContainer) {
            clientsContainer.classList.remove('hidden');
            clientsContainer.style.display = 'flex';
            
            // Ranking clientes estrelas — baixa as garantias na 1ª vez; a lista se redesenha quando chegam
            window.ctwIniciarCacheBookips?.();
            setTimeout(() => {
                window._renderRankingEstrelas();
                // Re-tenta após 2s caso o cache ainda estivesse vazio
                setTimeout(window._renderRankingEstrelas, 2000);
            }, 300);
            // OTIMIZAÇÃO: Renderiza a tabela de clientes no próximo quadro
            if (typeof renderClientsTable === 'function') {
                requestAnimationFrame(() => {
                    renderClientsTable();
                });
            }
        }
    }

    else if (sectionId === 'reposicao') {
        const _rc = document.getElementById('reposicaoContainer');
        if (_rc) { _rc.classList.remove('hidden'); _rc.style.display = 'flex'; }
        // Reinicia o listener (igual ao repairs) — garante que dados aparecem sempre
        window.ctwCarregarModulo('reposicao').then(function(m) { m.startListener(); });
    }

    currentMainSectionId = sectionId;
    if (_secaoAnterior !== sectionId) {
        const _o1 = ctwOrdemSecao(_secaoAnterior), _o2 = ctwOrdemSecao(sectionId);
        const _tp = _o2 > _o1 ? 'd' : (_o2 < _o1 ? 'e' : 'c');   // d = avança (nova vem da direita), e = volta
        ctwEntrar(document.getElementById(CTW_TELA_POR_SECAO[sectionId]), _tp);
    }
    if (typeof window.ctwAoMudarSecao === 'function') window.ctwAoMudarSecao(sectionId);
}

function renderRatesEditor() {
    const accordionContainer = document.getElementById('ratesAccordion');
    if (!areRatesLoaded || Object.keys(rates).length === 0) { 
        accordionContainer.innerHTML = '<p class="text-center text-secondary">Aguardando carregamento das taxas...</p>'; 
        return; 
    }
    
    // 1. Renderiza as taxas (Código original mantido)
    accordionContainer.innerHTML = '';
    Object.keys(rates).forEach((machine, index) => {
        const machineData = rates[machine], isPagBank = machine === 'pagbank';
        let machineContent = '';
        if (isPagBank) {
            let creditInputs = (machineData.credito || []).map((rate, i) => `<div class="col-md-4 col-6"><label class="form-label small">${i + 1}x</label><div class="input-group mb-2"><input type="number" step="0.01" class="form-control form-control-sm" value="${rate}" data-machine="${machine}" data-type="credito" data-installments="${i + 1}"><span class="input-group-text">%</span></div></div>`).join('');
            machineContent = `<div class="row"><div class="col-md-4 col-6"><label class="form-label fw-bold">Débito</label><div class="input-group mb-3"><input type="number" step="0.01" class="form-control" value="${machineData.debito || 0}" data-machine="${machine}" data-type="debito"><span class="input-group-text">%</span></div></div></div><h5>Crédito</h5><div class="row">${creditInputs}</div>`;
        } else {
            const brands = Object.keys(machineData);
            const navTabs = brands.map((brand, i) => `<li class="nav-item"><a class="nav-link ${i === 0 ? 'active' : ''}" id="tab-${machine}-${brand}" data-bs-toggle="tab" href="#content-${machine}-${brand}" role="tab">${brand.charAt(0).toUpperCase() + brand.slice(1)}</a></li>`).join('');
            const tabContent = brands.map((brand, i) => {
                const brandData = machineData[brand];
                const creditInputs = (brandData.credito || []).map((rate, idx) => `<div class="col-md-4 col-6"><label class="form-label small">${idx + 1}x</label><div class="input-group mb-2"><input type="number" step="0.01" class="form-control form-control-sm" value="${rate}" data-machine="${machine}" data-brand="${brand}" data-type="credito" data-installments="${idx + 1}"><span class="input-group-text">%</span></div></div>`).join('');
                return `<div class="tab-pane fade ${i === 0 ? 'show active' : ''}" id="content-${machine}-${brand}" role="tabpanel"><div class="row mt-3"><div class="col-md-4 col-6"><label class="form-label fw-bold">Débito</label><div class="input-group mb-3"><input type="number" step="0.01" class="form-control" value="${brandData.debito || 0}" data-machine="${machine}" data-brand="${brand}" data-type="debito"><span class="input-group-text">%</span></div></div></div><h5>Crédito</h5><div class="row">${creditInputs}</div></div>`;
            }).join('');
            machineContent = `<ul class="nav nav-tabs" role="tablist">${navTabs}</ul><div class="tab-content">${tabContent}</div>`;
        }
        accordionContainer.insertAdjacentHTML('beforeend', `<div class="accordion-item"><h2 class="accordion-header"><button class="accordion-button ${index > 0 ? 'collapsed' : ''}" type="button" data-bs-toggle="collapse" data-bs-target="#collapse-${machine}">${machine.charAt(0).toUpperCase() + machine.slice(1)}</button></h2><div id="collapse-${machine}" class="accordion-collapse collapse ${index === 0 ? 'show' : ''}" data-bs-parent="#ratesAccordion"><div class="accordion-body">${machineContent}</div></div></div>`);
    });
    
    accordionContainer.querySelectorAll('[data-bs-toggle="tab"]').forEach(triggerEl => { if (!bootstrap.Tab.getInstance(triggerEl)) new bootstrap.Tab(triggerEl); });

    // 2. INSERIR PAINEL DE PADRÕES (NOVO CÓDIGO)
    renderDefaultSettingsPanel(accordionContainer);
}










// --- FUNÇÃO NOVA: PAINEL DE PADRÕES DE MÁQUINA E BANDEIRA ---
function renderDefaultSettingsPanel(container) {
    const savedMachine = safeStorage.getItem('ctwDefaultMachine') || 'pagbank';
    const savedBrand = safeStorage.getItem('ctwDefaultBrand') || '';

    // renderRatesEditor roda a cada atualização das taxas: sem isto o painel era inserido de novo toda vez
    document.getElementById('defaultSettingsPanel')?.remove();

    // HTML do Painel
    const panelHtml = `
    <div id="defaultSettingsPanel" class="admin-section mt-4" style="border: 1px solid var(--primary-color);">
        <h4 class="text-start mb-3"><i class="bi bi-bookmark-star-fill text-warning"></i> Definir Padrões de Cálculo</h4>
        <p class="text-secondary small">Escolha qual máquina e bandeira devem vir selecionadas automaticamente ao abrir a calculadora.</p>
        
        <div class="mb-3">
            <label class="form-label">Maquininha Padrão</label>
            <select id="defaultMachineSelect" class="form-select">
                <option value="pagbank">PagBank</option>
                <option value="infinity">InfinityPay</option>
                <option value="valorante">Valorante</option>
            </select>
        </div>

        <div class="mb-3 hidden" id="defaultBrandContainer">
            <label class="form-label">Bandeira Padrão</label>
            <select id="defaultBrandSelect" class="form-select">
                </select>
        </div>

        <button id="saveDefaultsBtn" class="btn btn-warning w-100 fw-bold" style="color: #000;"><i class="bi bi-check-circle-fill"></i> Salvar Padrão</button>
    </div>
    `;
    
    container.insertAdjacentHTML('afterend', panelHtml);

    // Lógica dos Selects
    const machineSelect = document.getElementById('defaultMachineSelect');
    const brandSelect = document.getElementById('defaultBrandSelect');
    const brandContainer = document.getElementById('defaultBrandContainer');
    const saveBtn = document.getElementById('saveDefaultsBtn');

    // 1. Carrega Máquina Salva
    machineSelect.value = savedMachine;

    // 2. Função para atualizar as bandeiras baseada na máquina
    const updateBrands = () => {
        const machine = machineSelect.value;
        brandSelect.innerHTML = '';
        
        if (machine === 'pagbank') {
            brandContainer.classList.add('hidden');
        } else {
            brandContainer.classList.remove('hidden');
            // Pega as bandeiras disponíveis nessa máquina direto do objeto 'rates'
            if (rates[machine]) {
                const availableBrands = Object.keys(rates[machine]);
                availableBrands.forEach(brand => {
                    const option = document.createElement('option');
                    option.value = brand;
                    option.textContent = brand.charAt(0).toUpperCase() + brand.slice(1);
                    if (brand === savedBrand) option.selected = true;
                    brandSelect.appendChild(option);
                });
            }
        }
    };

    machineSelect?.addEventListener('change', updateBrands);
    updateBrands(); // Roda ao abrir

    // 3. Botão Salvar
    saveBtn?.addEventListener('click', () => {
        const machine = machineSelect.value;
        const brand = (machine !== 'pagbank') ? brandSelect.value : '';
        
        safeStorage.setItem('ctwDefaultMachine', machine);
        safeStorage.setItem('ctwDefaultBrand', brand);
        
        showCustomModal({ message: `Padrão salvo! Agora a calculadora abrirá com ${machine.charAt(0).toUpperCase() + machine.slice(1)} ${brand ? '- ' + brand.toUpperCase() : ''}.` });
    });
}




function openFlagModal(machineSelectElement) {
    const flagModalOverlay = document.getElementById('flagSelectorModalOverlay');
    const flagModalButtons = document.getElementById('flagSelectorButtons');
    const machineValue = machineSelectElement.value;
    const sectionNumber = machineSelectElement.id.replace('machine', '');
    
    // CORREÇÃO AQUI: Adicionei 'const' para declarar a variável. Antes estava sem nada e travava.
    const activeBrandSelect = document.getElementById(`brand${sectionNumber}`);
    
    if (machineValue === 'pagbank' || !activeBrandSelect) { 
        if (flagModalOverlay.classList.contains('active')) closeFlagModal(); 
        return; 
    }
    
    flagModalButtons.innerHTML = '';
    Array.from(activeBrandSelect.options).forEach(option => {
        const brand = option.value;
        // Proteção extra caso flagData não tenha a bandeira
        const data = (typeof flagData !== 'undefined' && flagData[brand]) ? flagData[brand] : { name: brand, icon: 'bi-question-circle' };
        
        const button = document.createElement('button');
        button.className = 'btn-flag'; 
        button.dataset.value = brand; 
        button.innerHTML = `<i class="bi ${data.icon}"></i> ${data.name}`;
        
        button.onclick = () => { 
            activeBrandSelect.value = brand; 
            activeBrandSelect.dispatchEvent(new Event('change', { bubbles: true })); 
            closeFlagModal(); 
        };
        flagModalButtons.appendChild(button);
    });
    flagModalOverlay.classList.add('active');
}


function closeFlagModal() { document.getElementById('flagSelectorModalOverlay').classList.remove('active'); }

function updateFlagDisplay(sectionNumber) {
    const brandSelect = document.getElementById(`brand${sectionNumber}`), displayButton = document.getElementById(`flagDisplayButton${sectionNumber}`);
    if (!brandSelect || !displayButton) return;
    const selectedBrand = brandSelect.value, data = flagData[selectedBrand] || { name: 'Select', icon: 'bi-question-circle'};
    displayButton.innerHTML = `<i class="bi ${data.icon}"></i> ${data.name}`;
}

function escapeHtml(text) { const map = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'}; return text ? text.toString().replace(/[&<>"']/g, m => map[m]) : ''; }
function parseBrazilianCurrencyToFloat(valueString) { let cleaned = String(valueString).replace(/R\$?\s?|💰|\$\s?/g, '').trim(); if (cleaned.includes(',')) { cleaned = cleaned.replace(/\./g, '').replace(',', '.'); } return parseFloat(cleaned); }

const SUBTELAS_CALCULADORA = ['fecharVenda', 'repassarValores', 'calcularEmprestimo', 'calcularPorAparelho', 'emprestarValores'];

// Taxas é uma tela só: o cabeçalho com as pílulas fica sempre à vista e só a sub-tela troca.
function openCalculatorSection(sectionId) {
    if (!SUBTELAS_CALCULADORA.includes(sectionId) || !document.getElementById(sectionId)) sectionId = 'calcularPorAparelho';

    SUBTELAS_CALCULADORA.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });

    const calcContainerEl = document.getElementById('calculatorContainer');
    if (calcContainerEl) {
        calcContainerEl.classList.remove('hidden');
        calcContainerEl.style.display = 'block';
    }

    // Pílula da sub-tela atual + botão de histórico (só no "Por aparelho")
    document.querySelectorAll('#calcPills .ui-pill').forEach(p => {
        const ativa = p.id === 'open' + sectionId.charAt(0).toUpperCase() + sectionId.slice(1);
        p.classList.toggle('on', ativa);
        p.setAttribute('aria-pressed', ativa ? 'true' : 'false');
        if (ativa) p.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    const histBtn = document.getElementById('calcHistBtn');
    if (histBtn) histBtn.hidden = sectionId !== 'calcularPorAparelho';
    const cliBtnTop = document.getElementById('ctwCliBtn');
    if (cliBtnTop) cliBtnTop.hidden = sectionId !== 'calcularPorAparelho';
    if (sectionId === 'calcularPorAparelho') ctwCliAplicar();   // o modo cliente já vale na primeira pintura da tela

    if (sectionId !== 'calcularPorAparelho') {
        currentlySelectedProductForCalc = null;
    }

    // 2. Limpeza ao entrar na aba
    if (sectionId === 'calcularPorAparelho') {
        carrinhoDeAparelhos = [];
        ctwApModo = 'juntos';
        renderCarrinho();
        const inputEntrada = document.getElementById('entradaAparelho');
        const inputExtra = document.getElementById('valorExtraAparelho');
        if(inputEntrada) inputEntrada.value = '';
        if(inputExtra) inputExtra.value = '';
        _semExtra = false; _manual = false;
        if (ctwDevOn()) { try { ctwRegraAplicar(parseInt(safeStorage.getItem(CTW_RGSEL_KEY), 10) || 0, true); } catch (err) { /* sem regra ainda */ } }   // todo cálculo novo começa na última regra escolhida

        // Busca vinda do Início (campo do card ou atalho de aparelho recente)
        if (window.ctwBuscaPendente) {
            const busca = document.getElementById('aparelhoSearch');
            if (busca) {
                busca.value = window.ctwBuscaPendente;
                busca.dispatchEvent(new Event('input', { bubbles: true }));
            }
            window.ctwBuscaPendente = '';
        }
    }

    // 3. Mostra a seção
    const telaAtual = document.getElementById(sectionId);
    telaAtual.style.display = 'flex';
    telaAtual.scrollTop = 0;
    currentCalculatorSectionId = sectionId;
    ctwEntrarSubAba(telaAtual, ['repassarValores', 'calcularEmprestimo', 'calcularPorAparelho', 'fecharVenda', 'emprestarValores'].indexOf(sectionId), 'calc');
    
    // --- LÓGICA DE PADRÕES ---
    const defaultMachine = safeStorage.getItem('ctwDefaultMachine');
    const defaultBrand = safeStorage.getItem('ctwDefaultBrand');

    // Mapeamento de qual select pertence a qual seção
    const sectionMap = {
        'fecharVenda':        { init: () => { if (typeof window._initFecharVenda === 'function') window._initFecharVenda(); } },
        'repassarValores':    { m: 'machine2', b: 'brand2', init: () => updateRepassarValoresUI() },
        'calcularEmprestimo': { m: 'machine4', b: 'brand4', init: () => updateCalcularEmprestimoUI() },
        'calcularPorAparelho':{ m: 'machine3', b: 'brand3', init: () => updateCalcularPorAparelhoUI() },
        'emprestarValores':   { m: 'machine5', b: 'brand5', init: () => calculateEmprestarValores() },
    };

    const config = sectionMap[sectionId];

    // Se a seção tem configuração de máquina/bandeira
    if (config) {
        const mSelect = document.getElementById(config.m);
        const bSelect = document.getElementById(config.b);

        // A. Aplica os valores nos selects (mesmo que ainda invisíveis)
        if (defaultMachine && mSelect) {
            mSelect.value = defaultMachine;
        }
        if (defaultMachine !== 'pagbank' && defaultBrand && bSelect) {
            bSelect.value = defaultBrand;
        }
        if (sectionId === 'calcularPorAparelho') ctwMaqAplicarPadrao();   // dev: as maquininhas voltam ao padrão (principal + segunda)

        // B. Roda a inicialização da tela (Isso vai ler os selects e desenhar os botões)
        config.init();

        // C. Correção Final: Se não for PagBank, garante que o botão da bandeira mostre o ícone certo
        if (config.m && defaultMachine && defaultMachine !== 'pagbank' && defaultBrand) {
            const sectionNum = config.m.replace('machine', '');
            // Pequeno delay para garantir que o DOM atualizou
            setTimeout(() => {
                updateFlagDisplay(sectionNum);
            }, 50);
        }
    }
    
    safeStorage.setItem('ctwLastCalcSub', sectionId);
}


function renderQuickInstallmentButtons() {
    const container = document.getElementById('quickInstallmentsContainer');
    const installmentsSlider = document.getElementById("installments1");
    if (!container || !installmentsSlider) return;
    const maxInstallments = parseInt(installmentsSlider.max);
    const quickValues = [8, 10, 12, 18];
    container.innerHTML = '';
    quickValues.forEach(value => {
        if (value <= maxInstallments) {
            const btn = document.createElement('button');
            btn.className = 'quick-installment-btn';
            btn.textContent = `${value}x`;
            btn.dataset.value = value;
            btn?.addEventListener('click', () => {
                installmentsSlider.value = value;
                installmentsSlider.dispatchEvent(new Event('input', { bubbles: true }));
            });
            container.appendChild(btn);
        }
    });
}

function updateQuickButtonsActiveState() {
    const installmentsSlider = document.getElementById("installments1");
    if (!installmentsSlider) return;
    const currentValue = installmentsSlider.value;
    document.querySelectorAll('.quick-installment-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.value === currentValue);
    });
}

function updateInstallmentsOptions() {
    const installmentsSlider = document.getElementById("installments1");
    const machine1El = document.getElementById("machine1");
    if (!installmentsSlider || !machine1El) return;
    const machine = machine1El.value;
    
    // Verifica se as taxas já carregaram
    if (!areRatesLoaded) {
        installmentsSlider.disabled = true;
        return;
    }
    
    installmentsSlider.disabled = false;
    let max = 0;
    
    // Define o limite de parcelas para cada máquina
    if (rates[machine]) {
        switch(machine) {
            case "pagbank": max = 18; break;
            case "infinity": max = 12; break;
            case "valorante": max = 21; break;
            case "nubank": max = 12; break; // <--- ADICIONADO AQUI
        }
    }
    
    installmentsSlider.max = max;
    
    // Se a parcela selecionada anteriormente for maior que o novo máximo, volta para 0
    if (parseInt(installmentsSlider.value) > max) {
        installmentsSlider.value = 0;
    }
    
    renderQuickInstallmentButtons();
    installmentsSlider.dispatchEvent(new Event('input'));
}


function toggleEntradaAVistaUI() {
    if (!document.getElementById('vendaModeToggle')) return;
    const isProdutoMode = document.getElementById('vendaModeToggle').checked, isEntradaChecked = document.getElementById('entradaAVistaCheckbox').checked;
    const entradaContainer = document.getElementById('entradaAVistaContainer'), finalValueContainer = document.getElementById('fecharVendaInputs'), entradaToggleContainer = document.getElementById('entradaAVistaToggleContainer');
    entradaToggleContainer.classList.toggle('hidden', !isProdutoMode || fecharVendaPrecoBase <= 0);
    if (isProdutoMode && isEntradaChecked) { entradaContainer.classList.remove('hidden'); finalValueContainer.classList.add('hidden'); document.getElementById('fecharVendaValue').value = ''; }
    else { entradaContainer.classList.add('hidden'); finalValueContainer.classList.remove('hidden'); document.getElementById('valorEntradaAVista').value = ''; document.getElementById('valorPassadoNoCartao').value = ''; }
    calculateFecharVenda();
}

function updateFecharVendaUI() {
    if (!document.getElementById('machine1')) return;
    const produtoContainer = document.getElementById('vendaPorProdutoContainer'), manualContainer = document.getElementById('manualModeContainer'), flagDisplayContainer = document.getElementById("flagDisplayContainer1");
    const valueLabel = document.getElementById('fecharVendaValueLabel'), valueInput = document.getElementById('fecharVendaValue');
    const isProdutoMode = document.getElementById('vendaModeToggle').checked, installments = parseInt(document.getElementById("installments1").value, 10), manualMode = document.querySelector('input[name="manualMode"]:checked').value, machine = document.getElementById("machine1").value;
    
    if (isProdutoMode) {
        manualContainer.classList.add('hidden');
        produtoContainer.classList.remove('hidden');
    } else {
        manualContainer.classList.remove('hidden');
        produtoContainer.classList.add('hidden');
        document.getElementById('vendaProdutoSearch').value = '';
        document.getElementById('vendaSearchResultsContainer').innerHTML = '';
        document.getElementById('fecharVendaPrecoBase').value = '';
        fecharVendaPrecoBase = 0;
        document.getElementById('entradaAVistaCheckbox').checked = false;
    }
    toggleEntradaAVistaUI();
    if (!isProdutoMode) { valueLabel.innerHTML = (installments > 0 && manualMode === 'parcela') ? '<i class="bi bi-currency-dollar"></i> Valor da Parcela (R$)' : '<i class="bi bi-currency-dollar"></i> Valor Total da Venda (R$)'; valueInput.placeholder = (installments > 0 && manualMode === 'parcela') ? "Digite o valor da parcela" : "Digite o valor total"; }
    flagDisplayContainer.style.display = (machine !== "pagbank") ? 'block' : 'none';
    updateFlagDisplay('1'); calculateFecharVenda();
    updateQuickButtonsActiveState();
}

function updateRepassarValoresUI() { const machine = document.getElementById("machine2").value; document.getElementById("flagDisplayContainer2").style.display = (machine !== "pagbank") ? 'block' : 'none'; updateFlagDisplay('2'); calculateRepassarValores(); }
function updateCalcularEmprestimoUI() { const machine = document.getElementById("machine4").value; document.getElementById("flagDisplayContainer4").style.display = (machine !== "pagbank") ? 'block' : 'none'; updateFlagDisplay('4'); calculateEmprestimo(); }
function updateCalcularPorAparelhoUI() {
    const machineSelect = document.getElementById("machine3");
    
    // Configura a visualização das bandeiras
    document.getElementById("flagDisplayContainer3").style.display = (machineSelect.value !== "pagbank") ? 'block' : 'none';
    updateFlagDisplay('3');
    
    // Mostra os favoritos
    renderAparelhoFavorites();
    
    // Apenas recalcula o que já está na tela (sem apagar nada)
    calculateAparelho();
}



function getRate(machine, brand, installments) { 
    if (!areRatesLoaded || !rates[machine]) return undefined; 
    if (machine === 'pagbank') return installments === 0 ? rates.pagbank.debito : rates.pagbank.credito[installments - 1]; 
    const rateSet = (machine === 'infinity' && brand === 'hiper') ? rates.infinity.hiper : rates[machine][brand === 'hiper' ? 'hipercard' : brand]; 
    return rateSet ? (installments === 0 ? rateSet.debito : rateSet.credito[installments - 1]) : undefined; 
}

function calculateFecharVenda() {
    if (!areRatesLoaded) return;
    if (!document.getElementById('machine1')) return;
    const resultDiv = document.getElementById("resultFecharVenda"), isProdutoMode = document.getElementById('vendaModeToggle').checked, isEntradaAVista = document.getElementById('entradaAVistaCheckbox').checked;
    const installments = parseInt(document.getElementById("installments1").value, 10), tax = getRate(document.getElementById("machine1").value, document.getElementById("brand1").value, installments);
    const foneDescontado = document.getElementById('descontarFoneCheckbox')?.checked || false, valorDesconto = 15;
    let checkboxHtml = '';
    
    if (tax === undefined || tax === null) { resultDiv.innerHTML = `<div class="alert alert-warning d-flex align-items-center"><i class="bi bi-exclamation-triangle-fill me-3"></i>Taxa não disponível.</div>`; return; }
    if (isProdutoMode && fecharVendaPrecoBase > 0) checkboxHtml = `<div class="form-check form-check-inline mt-3 w-100" style="max-width: 400px; margin-left: auto; margin-right: auto; text-align: left; padding-left: 2.5em;"><input class="form-check-input" type="checkbox" id="descontarFoneCheckbox" ${foneDescontado ? 'checked' : ''}><label class="form-check-label" for="descontarFoneCheckbox">Descontar fone Bluetooth (${valorDesconto.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })})</label></div>`;
    
    if (isProdutoMode && isEntradaAVista) {
        const valorEntrada = parseFloat(document.getElementById('valorEntradaAVista').value) || 0, valorCartao = parseFloat(document.getElementById('valorPassadoNoCartao').value) || 0;
        if (fecharVendaPrecoBase <= 0) { resultDiv.innerHTML = `<div class="alert alert-info d-flex align-items-center"><i class="bi bi-info-circle-fill me-3"></i>Selecione um produto.</div>`; return; }
        if (valorCartao <= 0) { resultDiv.innerHTML = checkboxHtml || ""; return; }
        const liquidCartao = valorCartao * (1 - tax / 100);
        let totalRecebido = valorEntrada + liquidCartao;
        if (foneDescontado) totalRecebido -= valorDesconto;
        const lucroExtra = totalRecebido - fecharVendaPrecoBase;
        resultDiv.innerHTML = `<div class="alert alert-success fs-5 w-100 text-start" style="max-width: 400px; margin: 0 auto;"><div class="d-flex align-items-start"><i class="bi bi-check-circle-fill me-3 fs-4"></i><div><strong>Valor Total Recebido: ${totalRecebido.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</strong><br/><small class="text-secondary">sendo ${valorEntrada.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} à vista + ${valorCartao.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} (tax. ${tax.toFixed(2)}%)</small><br/><strong class="mt-2 d-block">Lucro Extra: <span class="lucro-extra-valor">${lucroExtra.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</span></strong></div></div></div>` + checkboxHtml;
        return;
    }
    
    const inputValue = parseBrazilianCurrencyToFloat(document.getElementById("fecharVendaValue").value);

    if (isNaN(inputValue) || inputValue <= 0) { resultDiv.innerHTML = checkboxHtml || ""; return; }
    
    const manualMode = document.querySelector('input[name="manualMode"]:checked').value;
    let totalValue = (!isProdutoMode && manualMode === 'parcela' && installments > 0) ? inputValue * installments : inputValue;
    const liquid = totalValue * (1 - tax / 100);
    let liquidExibido = liquid, lucroExtraHtml = '';
    
    if (isProdutoMode && fecharVendaPrecoBase > 0) {
        if (foneDescontado) liquidExibido -= valorDesconto;
        const lucroExtra = liquidExibido - fecharVendaPrecoBase;
        lucroExtraHtml = `<hr class="my-2" style="border-color: rgba(255,255,255,0.2);"><strong>Lucro Extra: <span class="${lucroExtra >= 0 ? 'text-success' : 'text-danger'}">${lucroExtra.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</span></strong>`;
    }
    
    resultDiv.innerHTML = `<div class="alert alert-success fs-5 w-100 text-start d-flex align-items-start" style="max-width: 400px; margin: 0 auto;"><i class="bi bi-check-circle-fill me-3 fs-4"></i><div><strong>Valor Líquido: ${liquidExibido.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</strong><br/><small class="text-secondary">Taxa: ${tax.toFixed(2)}% (${installments === 0 ? "Débito" : `${installments}x`})</small>${lucroExtraHtml}</div></div>` + checkboxHtml;
}

function calculateRepassarValores() {
    const resultDiv = document.getElementById("resultRepassarValores");
    const exportContainer = document.getElementById('exportRepassarContainer');
    
    // Verificação de segurança para variáveis globais
    if (typeof areRatesLoaded !== 'undefined' && !areRatesLoaded) return;
    
    // 1. PEGA O VALOR DIGITADO (PRINCIPAL)
    const valorInput = parseFloat(document.getElementById("repassarValue").value);

    // Validação: Se não digitou nada ou valor inválido, limpa e sai
    if (isNaN(valorInput) || valorInput <= 0) {
        resultDiv.innerHTML = "";
        if(exportContainer) exportContainer.style.display = 'none';
        return;
    }

    // 2. PEGA O LUCRO EXTRA (OCULTO)
    // Se o campo existir, pega o valor. Se não, assume 0.
    const elExtra = document.getElementById("repassarExtra");
    let valorExtra = 0;
    if (elExtra) {
        valorExtra = parseFloat(elExtra.value);
        if (isNaN(valorExtra)) valorExtra = 0; // Proteção contra valor vazio
    }

    // 3. SOMA TUDO (Esse é o valor real que será calculado)
    const valorDesejado = valorInput + valorExtra;
    
    const machine = document.getElementById("machine2").value; 
    const brand = document.getElementById("brand2").value;
    
    let maxInstallments = 0;
    if (typeof rates !== 'undefined' && rates[machine]) {
        switch(machine) {
            case "pagbank": maxInstallments = 18; break;
            case "infinity": maxInstallments = 12; break;
            case "valorante": maxInstallments = 21; break;
            case "nubank": maxInstallments = 12; break; // <--- ADICIONE ESSA LINHA
        }
    }
    
    let tableRows = "";
    
    // Cálculo Débito
    const debitTax = getRate(machine, brand, 0);
    if(debitTax !== null && debitTax !== undefined) {
        const valorBrutoDebito = valorDesejado / (1 - debitTax / 100);
        tableRows += `<tr class="debit-row"><td>Débito</td><td>-</td><td>${valorBrutoDebito.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td></tr>`;
    }
    
    // Cálculo Crédito (Com sua lógica original de arredondamento)
    const arredondarAtivo = safeStorage.getItem('ctwArredondarEnabled') === 'true';
    for (let i = 1; i <= maxInstallments; i++) {
        const creditTax = getRate(machine, brand, i);
        if (creditTax !== undefined) {
            const valorBrutoBase = valorDesejado / (1 - creditTax / 100);
            let valorParcela = valorBrutoBase / i;
            let valorTotalFinal = valorBrutoBase;

            if (arredondarAtivo) {
                valorParcela = Math.floor(valorParcela) + 0.90;
                valorTotalFinal = valorParcela * i;
            }
            
            tableRows += `<tr class="copyable-row" data-installments="${i}" data-parcela="${valorParcela.toFixed(2)}" data-total="${valorTotalFinal.toFixed(2)}"><td>${i}x</td><td>${valorParcela.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td><td>${valorTotalFinal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td></tr>`;
        }
    }
    
    if (tableRows) {
        resultDiv.innerHTML = `<div class="table-responsive"><table class="table results-table"><thead><tr><th>Parcelas</th><th>Valor da Parcela</th><th>Total a Passar</th></tr></thead><tbody>${tableRows}</tbody></table></div>`;
        if(exportContainer) exportContainer.style.display = 'block';
    } else {
        resultDiv.innerHTML = "";
        if(exportContainer) exportContainer.style.display = 'none';
    }
}


function calculateEmprestimo() {
    const resultDiv = document.getElementById("resultCalcularEmprestimo");
    const exportContainer = document.getElementById('exportEmprestimoContainer');
    if (!areRatesLoaded) return;

    const valorBase = parseFloat(document.getElementById("emprestimoValue").value) || 0;
    const lucro = valorBase * (emprestimoLucroPercentual / 100);
    const valorDesejado = valorBase + lucro;
    const lucroDisplay = document.getElementById("emprestimoLucroDisplay");
    const valorLiquidoDisplay = document.getElementById("valorLiquidoDisplay");

    lucroDisplay.innerHTML = `🟢 Lucro ${emprestimoLucroPercentual}% = <span>${lucro.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</span>`;
    
    if (valorBase <= 0) {
        valorLiquidoDisplay.innerHTML = "";
        resultDiv.innerHTML = "";
        exportContainer.style.display = 'none';
        return;
    }
    
    valorLiquidoDisplay.innerHTML = `<div class="alert alert-info d-flex align-items-center w-100" style="max-width: 400px; margin: 0 auto;"><i class="bi bi-info-circle-fill me-3"></i><div>Valor líquido a receber: <strong>${valorDesejado.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</strong></div></div>`;
    
    const machine = document.getElementById("machine4").value;
    const brand = document.getElementById("brand4").value;
    let maxInstallments = 0;

    if (rates[machine]) { switch (machine) {
case "pagbank": maxInstallments = 18; break;
case "infinity": maxInstallments = 12; break;
case "valorante": maxInstallments = 21; break; 
case "nubank": maxInstallments = 12; break; // <--- ADICIONE ESSA LINHA
    } }
    
    let tableRows = "";
    const debitTax = getRate(machine, brand, 0);
    if (debitTax !== null && debitTax !== undefined) {
        const valorBrutoDebito = valorDesejado / (1 - debitTax / 100);
        tableRows += `<tr class="debit-row"><td>Débito</td><td>-</td><td>${valorBrutoDebito.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td></tr>`;
    }
    
    const arredondarAtivo = safeStorage.getItem('ctwArredondarEnabled') === 'true';
    for (let i = 1; i <= maxInstallments; i++) {
        const creditTax = getRate(machine, brand, i);
        if (creditTax !== undefined) {
            const valorBrutoBase = valorDesejado / (1 - creditTax / 100);
            let valorParcela = valorBrutoBase / i;
            let valorTotalFinal = valorBrutoBase;

            if (arredondarAtivo) {
                valorParcela = Math.floor(valorParcela) + 0.90;
                valorTotalFinal = valorParcela * i;
            }

            tableRows += `<tr class="copyable-row" data-installments="${i}" data-parcela="${valorParcela.toFixed(2)}" data-total="${valorTotalFinal.toFixed(2)}"><td>${i}x</td><td>${valorParcela.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td><td>${valorTotalFinal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td></tr>`;
        }
    }
    
    if (tableRows) {
        resultDiv.innerHTML = `<div class="table-responsive"><table class="table results-table"><thead><tr><th>Parcelas</th><th>Valor da Parcela</th><th>Total a Passar</th></tr></thead><tbody>${tableRows}</tbody></table></div>`;
    } else {
        resultDiv.innerHTML = "";
    }
    exportContainer.style.display = tableRows.trim() !== "" ? 'block' : 'none';
}

// Só o perfil dev mexe no cadastro oficial (nome, valor e cores gravam no banco). Os demais ajustam só o valor deste cálculo.
const ctwPodeEditarSistema = () => !!(window.ctwPerfilDev && window.ctwPerfilDev());

function renderCarrinho() {
    const container = document.getElementById('carrinhoAparelhosContainer');
    if (!container) return;

    container.innerHTML = '';

    // Se estiver vazio, esconde e sai
    if (carrinhoDeAparelhos.length === 0) {
        return;
    }

    // Cria um card bonito para cada produto na lista (dev: unidades iguais ficam num card só, com a quantidade)
    const dev = ctwDevOn(), vistos = new Set();
    carrinhoDeAparelhos.forEach((product, index) => {
        let qtd = 1;
        if (dev) {
            const k = ctwChaveItem(product);
            if (vistos.has(k)) return;
            vistos.add(k);
            qtd = ctwGrupoIdx(index).length;
        }

        // Lógica da data
        let dateInfo = "Verificado hoje";
        if (product.lastCheckedTimestamp) {
            dateInfo = "Verificado em " + new Date(product.lastCheckedTimestamp).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
        }

        // Lógica das Cores
        let colorsHtml = '';
        if (product.cores && product.cores.length > 0) {
            colorsHtml = product.cores.map(c => 
                `<div class="color-pill" title="${c.nome}">
                    <div class="color-swatch-sm" style="background-color:${c.hex};"></div>
                    <span>${c.nome}</span>
                </div>`
            ).join('');
        } else {
            colorsHtml = '<span class="text-secondary small ms-1">Sem cores definidas</span>';
        }

        const cardHtml = dev ? ctwCardDev(product, index, qtd) : `
        <div class="product-action-card" data-index="${index}">
            
            <div class="product-action-header">
                <div class="product-action-info" style="flex: 1;">
                    <h5 ${ctwSemPid(product.id)} class="mb-1 text-start${ctwSemCls(product.id)}"${ctwSemCls(product.id) ? ' title="Sem estoque no último PDF"' : ''}>${escapeHtml(product.nome)}</h5>
                    <div class="product-action-date text-start"><i class="bi bi-clock-history"></i> ${dateInfo}</div>
                    ${product.valorOriginal !== undefined ? `<div class="product-adj-badge text-start"><i class="bi bi-pencil-square"></i> Valor ajustado neste cálculo (original ${ctwBRL(product.valorOriginal)})</div>` : ''}
                </div>
                
                <button class="btn-settings-toggle" title="${ctwPodeEditarSistema() ? 'Ajustar valor / editar cadastro' : 'Ajustar o valor neste cálculo'}">
                    <i class="bi bi-gear-fill"></i>
                </button>

                <button class="btn-remove-card" onclick="removerDoCarrinho(${index})" title="Remover item">
                    <i class="bi bi-x-lg"></i>
                </button>
            </div>
            
            <div class="product-action-colors">
                ${colorsHtml}
            </div>

            <div class="product-adjust-panel">
                <span class="adjust-label"><i class="bi bi-sliders"></i> Ajustar neste cálculo</span>
                <div class="product-action-buttons">
                    <button class="btn-action-sm adj-price-btn" data-index="${index}"><i class="bi bi-cash-coin"></i> Valor</button>
                    ${product.valorOriginal !== undefined ? `<button class="btn-action-sm adj-reset-btn" data-index="${index}"><i class="bi bi-arrow-counterclockwise"></i> Voltar ao original</button>` : ''}
                </div>
                <small class="adjust-hint">Vale só para esta conta. O cadastro do sistema não muda.</small>
            </div>

            ${ctwPodeEditarSistema() ? `<div class="product-admin-panel">
                <span class="admin-warning-label"><i class="bi bi-exclamation-triangle"></i> Editar Cadastro no Sistema</span>
                
                <div class="product-action-buttons">
                    <button class="btn-action-sm edit-name-btn" data-index="${index}" data-id="${product.id}">
                        <i class="bi bi-pencil"></i> Nome
                    </button>
                    <button class="btn-action-sm edit-price-btn" data-index="${index}">
                        <i class="bi bi-cash-coin"></i> Valor
                    </button>
                    <button class="btn-action-sm edit-colors-btn" data-id="${product.id}">
                        <i class="bi bi-palette"></i> Cores
                    </button>
                </div>
            </div>` : ''}
        </div>
        `;

        container.insertAdjacentHTML('beforeend', cardHtml);
    });
}

// Card do aparelho no modo dev: nome, cores (tocar na cor edita a cor), engrenagem do cadastro, quantidade e o chip do valor deste cálculo
function ctwCardDev(product, index, qtd) {
    const id = escapeHtml(String(product.id));
    const ajustado = product.valorOriginal !== undefined;
    const cores = product.cores && product.cores.length
        ? product.cores.map(c => `<button type="button" class="ctw-cor" data-id="${id}" aria-label="Editar a cor ${escapeHtml(c.nome)}"><span class="color-swatch-sm" style="background-color:${escapeHtml(c.hex)};"></span>${escapeHtml(c.nome)}</button>`).join('')
        : `<button type="button" class="ctw-cor" data-id="${id}">Sem cores. Adicionar</button>`;
    return `
        <div class="product-action-card ctw-card" data-index="${index}">
            <div class="product-action-header">
                <h5 ${ctwSemPid(product.id)} class="mb-1 text-start${ctwSemCls(product.id)}"${ctwSemCls(product.id) ? ' title="Sem estoque no último PDF"' : ''}>${escapeHtml(product.nome)}</h5>
                <button class="btn-remove-card" onclick="removerDoCarrinho(${index})" title="Remover item" aria-label="Remover item"><i class="bi bi-x-lg"></i></button>
            </div>
            <div class="ctw-cores">${cores}<button type="button" class="ctw-gear" data-index="${index}" data-id="${id}" aria-label="Editar nome, valor e cores no sistema"><i class="bi bi-gear"></i></button></div>
            <div class="ctw-qtd-row">
                <div class="ctw-qtd" role="group" aria-label="Quantidade"><button type="button" data-qtd="-1" data-index="${index}" aria-label="Diminuir quantidade"${qtd <= 1 ? ' disabled' : ''}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg></button><span class="ctw-qtd-n" aria-live="polite">${qtd}</span><button type="button" data-qtd="1" data-index="${index}" aria-label="Aumentar quantidade"${qtd >= CTW_QTD_MAX ? ' disabled' : ''}><i class="bi bi-plus-lg"></i></button></div>
                <button type="button" class="ctw-valor${ajustado ? ' adj' : ''}" data-index="${index}" aria-label="Alterar o valor deste aparelho neste cálculo"><span class="ctw-valor-t"><b>${ctwBRL(parseFloat(product.valor) || 0)}</b>${ajustado ? `<small>original ${ctwBRL(product.valorOriginal)}</small>` : ''}</span><i class="bi bi-pencil"></i></button>
            </div>
        </div>`;
}

// Abre o modal de valor: 'calculo' (só esta conta, mostra o original e "Voltar ao original") ou 'sistema' (grava no banco)
function ctwAbrirPreco(modo, index) {
    const item = carrinhoDeAparelhos[index];
    if (!item) return;
    const sis = modo === 'sistema', ajustado = !sis && item.valorOriginal !== undefined;
    document.getElementById('editPriceModo').value = modo;
    document.getElementById('editPriceTitulo').textContent = sis ? 'Editar Valor do Produto' : 'Ajustar valor neste cálculo';
    document.getElementById('editPriceAviso').innerHTML = sis
        ? '<i class="bi bi-exclamation-triangle"></i> Atenção: Isso altera o preço oficial do produto no sistema.'
        : '<i class="bi bi-info-circle"></i> Vale só para esta conta. O preço do sistema não muda.';
    document.getElementById('editPriceInput').value = ctwBRL(sis ? (item.valorOriginal !== undefined ? item.valorOriginal : item.valor) : (parseFloat(item.valor) || 0));
    document.getElementById('editPriceProductIndex').value = index;
    const orig = document.getElementById('editPriceOrig');
    if (orig) {
        orig.hidden = !ajustado;
        if (ajustado) document.getElementById('editPriceOrigT').textContent = `Original: ${ctwBRL(item.valorOriginal)}`;
    }
    document.getElementById('editPriceModalOverlay').classList.add('active');
    setTimeout(() => document.getElementById('editPriceInput').focus(), 100);
}
function ctwAbrirNome(index, id) {
    const item = carrinhoDeAparelhos[index];
    if (!item) return;
    document.getElementById('editNameInput').value = item.nome;
    document.getElementById('editNameProductId').value = id;
    document.getElementById('editNameProductIndex').value = index;
    document.getElementById('editNameModalOverlay').classList.add('active');
    setTimeout(() => { const el = document.getElementById('editNameInput'); el.focus(); el.select(); }, 100);
}
// Volta o valor do card (todas as unidades iguais) ao original do cadastro
function ctwVoltarOriginal(index) {
    const grupo = ctwGrupoIdx(index);   // dev: todas as unidades do card
    if (!grupo.length || carrinhoDeAparelhos[grupo[0]].valorOriginal === undefined) return false;
    grupo.forEach(i => { const it = carrinhoDeAparelhos[i]; it.valor = it.valorOriginal; delete it.valorOriginal; });
    renderCarrinho(); calculateAparelho();
    return true;
}




// Dev: o carrinho continua com um item por unidade (o resto do app não muda); o card junta os iguais e mostra a quantidade
const ctwChaveItem = p => [p.id, p.nome, parseFloat(p.valor) || 0, p.valorOriginal === undefined ? '' : p.valorOriginal].join('|');
function ctwGrupoIdx(index) {
    const it = carrinhoDeAparelhos[index];
    if (!it) return [];
    if (!ctwDevOn()) return [Number(index)];
    const k = ctwChaveItem(it);
    return carrinhoDeAparelhos.reduce((a, p, i) => (ctwChaveItem(p) === k && a.push(i), a), []);
}
const CTW_QTD_MAX = 20;
function ctwMudarQtd(index, delta) {
    const g = ctwGrupoIdx(index);
    if (!g.length || !ctwDevOn()) return;
    if (delta > 0) {
        if (g.length >= CTW_QTD_MAX) return;
        carrinhoDeAparelhos.splice(g[g.length - 1] + 1, 0, { ...carrinhoDeAparelhos[g[0]] });
        if (carrinhoDeAparelhos.length === 2) showCustomModal({ message: "Múltiplos produtos: Textos de etiqueta desativados." });
    } else if (g.length > 1) {
        carrinhoDeAparelhos.splice(g[g.length - 1], 1);
    }
    renderCarrinho();
    calculateAparelho();
}
function removerDoCarrinho(index) {
    ctwGrupoIdx(index).reverse().forEach(i => carrinhoDeAparelhos.splice(i, 1));   // dev: tira o card inteiro (todas as unidades)
    renderCarrinho();
    calculateAparelho();
}
// LINHA MÁGICA: Torna a função visível para o botão do HTML
window.removerDoCarrinho = removerDoCarrinho;



// Extra embutido no parcelado quando o primeiro aparelho entra no cálculo
const CTW_EXTRA_PARCELADO = 40;
// Máximo de parcelas no crédito de cada maquininha
function ctwMaxParcelas(machine) {
    return rates[machine] ? ({ pagbank: 18, infinity: 12, valorante: 21, nubank: 12 })[machine] || 0 : 0;
}
// Parcela e total no crédito (taxa da maquininha + "arredondar .90"): é a mesma conta da tabela do Por aparelho e da busca por IA
function ctwParcelaCredito(base, n, machine, brand) {
    const taxa = getRate(machine, brand, n);
    if (taxa === undefined) return null;
    const bruto = base / (1 - taxa / 100);
    let parcela = bruto / n, total = bruto;
    if (safeStorage.getItem('ctwArredondarEnabled') === 'true') { parcela = Math.floor(parcela) + 0.90; total = parcela * n; }
    return { parcela, total, taxa };
}
// ── Por aparelho (dev): valor a mais por faixa de parcelas, mesclar maquininhas e modo cliente ──
// Tudo isto só vale com o modo dev ligado. Sem ele a conta é a de sempre: um extra só e uma maquininha só.
const CTW_FX_KEY = 'ctwExtraFaixas', CTW_MIX_KEY = 'ctwMesclarCfg', CTW_CLI_KEY = 'ctwModoCliente';
const CTW_FX_MAX = 4;        // faixas além do "Valor adicional" (que vale de 1x e no débito)
const CTW_EMENDA_MIN = 30;   // R$ mínimos entre o total de uma parcela e o da anterior, depois da troca de maquininha
const ctwDevOn = () => !!(window.ctwEhDev && window.ctwEhDev());
// Faixas como foram digitadas (a tela mostra isto, mesmo com campo em branco)
function ctwFaixasRaw() {
    let l = []; try { l = JSON.parse(safeStorage.getItem(CTW_FX_KEY) || '[]'); } catch (e) { l = []; }
    return (Array.isArray(l) ? l : []).slice(0, CTW_FX_MAX).map(f => ({ de: String((f && f.de) ?? ''), v: String((f && f.v) ?? '') }));
}
const ctwFaixasSalvar = l => safeStorage.setItem(CTW_FX_KEY, JSON.stringify(l.slice(0, CTW_FX_MAX)));
// Faixas válidas para a conta: parcela inicial de 2 a 99, sem repetir, valor preenchido
function ctwFaixasAnalisa() {
    const vistos = new Set();
    return ctwFaixasRaw().map((f, i) => {
        const de = parseInt(f.de, 10), v = f.v.trim() === '' ? null : Math.round((parseFloat(f.v.replace(',', '.')) || 0) * 100) / 100;
        const bom = de >= 2 && de <= 99 && v !== null && v >= 0 && v <= 99999 && !vistos.has(de);
        if (bom) vistos.add(de);
        return { i, de, v, bom };
    });
}
const ctwFaixas = () => ctwFaixasAnalisa().filter(f => f.bom).sort((a, b) => a.de - b.de);
// Valor a mais na parcela n: o "Valor adicional" (1x e débito) até a primeira faixa; depois, o valor da última faixa que já começou
// "Sem valor a mais": desliga o extra em TODAS as parcelas (1x a 21x) sem apagar o que está salvo (valor de 1x, faixas e pílulas)
let _semExtra = false, _manual = false, _xrAberto = false;   // _manual: valor digitado à mão (1x até o fim) no lugar de uma regra
const ctwSemExtra = () => _semExtra && ctwDevOn();
function ctwExtraPara(n, base) {
    if (ctwSemExtra()) return 0;
    if (!ctwDevOn() || n < 2) return base;
    let v = base;
    ctwFaixas().forEach(f => { if (f.de <= n) v = f.v; });
    return v;
}
function ctwMixCfg() {
    let c = {}; try { c = JSON.parse(safeStorage.getItem(CTW_MIX_KEY) || '{}') || {}; } catch (e) { c = {}; }
    return { on: c.on === true, machine: typeof c.machine === 'string' ? c.machine : '' };
}
const ctwMixSalvar = c => safeStorage.setItem(CTW_MIX_KEY, JSON.stringify(c));
// Segunda maquininha que completa as parcelas da principal (só se for outra e for mais longe); senão, null
function ctwMixMaquina(machine) {
    if (!ctwDevOn()) return null;
    const c = ctwMixCfg();
    if (!c.on || !c.machine || c.machine === machine || !rates[c.machine]) return null;
    return ctwMaxParcelas(c.machine) > ctwMaxParcelas(machine) ? c.machine : null;
}
const ctwMaxParcelasMix = machine => ctwMaxParcelas(ctwMixMaquina(machine) || machine);
// Todas as parcelas de crédito, em ordem. baseDe(n) é o valor a parcelar na parcela n (<= 0 pula a linha).
// Da primeira parcela da segunda maquininha em diante o total nunca fica menor que o da anterior + CTW_EMENDA_MIN:
// se a taxa menor derrubar o total, sobe o valor embutido (e assim em cadeia). Com "arredondar .90", a parcela continua terminando em ,90.
function ctwSerieCredito(machine, brand, baseDe) {
    const m2 = ctwMixMaquina(machine), lim = ctwMaxParcelas(machine), max = m2 ? ctwMaxParcelas(m2) : lim;
    const arred = safeStorage.getItem('ctwArredondarEnabled') === 'true';
    const out = []; let ant = 0, viuMix = false;
    for (let n = 1; n <= max; n++) {
        const base = baseDe(n);
        if (!(base > 0)) continue;
        const misto = n > lim, c = ctwParcelaCredito(base, n, misto ? m2 : machine, brand);
        if (!c) continue;
        let parcela = c.parcela, total = c.total, aj = 0;
        const piso = ant + CTW_EMENDA_MIN;
        if (misto && ant > 0 && total < piso - 0.005) {
            if (arred) { parcela = Math.max(0, Math.ceil(piso / n - 0.90 - 1e-9)) + 0.90; total = parcela * n; }
            else { total = piso; parcela = total / n; }
            aj = total - c.total;
        }
        out.push({ n, parcela, total, aj, ini: misto && !viuMix });
        if (misto) viuMix = true;
        ant = total;
    }
    return out;
}
// Modo cliente: esconde tudo que denuncia o valor a mais (CSS "html.ctw-cli"); o valor continua entrando na conta.
// 1 toque no olho liga; para desligar é preciso SEGURAR o olho por 1 s (toque curto não faz nada), assim o cliente não desfaz sem querer.
const CTW_CLI_HOLD_MS = 1000;   // tempo segurando o olho para mostrar de novo
const ctwCliOn = () => ctwDevOn() && safeStorage.getItem(CTW_CLI_KEY) === '1';
function ctwCliAplicar() {
    const on = ctwCliOn(), b = document.getElementById('ctwCliBtn');
    document.documentElement.classList.toggle('ctw-cli', on);
    if (b) {
        b.setAttribute('aria-pressed', String(on));
        b.setAttribute('aria-label', on ? 'Valor a mais oculto. Segure 1 segundo para mostrar' : 'Ocultar as informações do valor a mais');
    }
}
// Maquininhas (dev): uma "gaveta" que guarda a principal e a que completa as parcelas. Fechada é uma linha só; abre para trocar.
// O padrão (principal + segunda) é do usuário, fica neste aparelho e volta toda vez que a tela abre. De fábrica: PagBank + Valorante.
const CTW_MAQ_PAD_KEY = 'ctwMaqPadrao', CTW_MAQ_PAD_FAB = { m1: 'pagbank', on: true, machine: 'valorante' };
function ctwMaqPadrao() {
    let c = {}; try { c = JSON.parse(safeStorage.getItem(CTW_MAQ_PAD_KEY) || '{}') || {}; } catch (e) { c = {}; }
    const F = CTW_MAQ_PAD_FAB;
    return { m1: typeof c.m1 === 'string' && c.m1 ? c.m1 : F.m1, on: typeof c.on === 'boolean' ? c.on : F.on, machine: typeof c.machine === 'string' && c.machine ? c.machine : F.machine };
}
// Põe a principal e a segunda no padrão (só dev). Devolve true se a principal mudou (a tela precisa recalcular)
function ctwMaqAplicarPadrao() {
    if (!ctwDevOn()) return false;
    const sel = document.getElementById('machine3'), pad = ctwMaqPadrao();
    let mudou = false;
    if (sel && sel.value !== pad.m1 && [...sel.options].some(o => o.value === pad.m1 && !o.hidden)) { sel.value = pad.m1; mudou = true; }
    ctwMixSalvar({ on: pad.on, machine: pad.machine }); _mixSig = ''; _maqAberta = false;
    return mudou;
}
let _mixSig = '', _maqAberta = false;
function ctwMixRender() {
    const box = document.getElementById('ctwMaq'), sel = document.getElementById('machine3');
    if (!box || !sel) return;
    box.hidden = !ctwDevOn();
    if (box.hidden) return;
    const machine = sel.value, lim = ctwMaxParcelas(machine), opcoes = [...sel.options].filter(o => !o.hidden && rates[o.value]);
    const cand = opcoes.filter(o => o.value !== machine && ctwMaxParcelas(o.value) > lim);
    const cfg = ctwMixCfg();
    if (cfg.on && cand.length && !cand.some(o => o.value === cfg.machine)) { cfg.machine = cand[0].value; ctwMixSalvar(cfg); }
    const m2 = ctwMixMaquina(machine), pad = ctwMaqPadrao(), duas = !!m2;
    const igual = machine === pad.m1 && duas === pad.on && (!duas || m2 === pad.machine);
    const sig = [machine, cfg.on, cfg.machine, cand.map(o => o.value).join(), pad.m1, pad.on, pad.machine, _maqAberta].join('|');
    if (sig === _mixSig) return;
    _mixSig = sig;
    const nome = v => (opcoes.find(o => o.value === v) || sel.querySelector(`option[value="${v}"]`) || { textContent: v }).textContent;
    document.getElementById('ctwMaqT').textContent = duas ? `${nome(machine)} + ${nome(m2)}` : nome(machine);
    document.getElementById('ctwMaqS').textContent = (igual ? 'Padrão · ' : 'Fora do padrão · ') + (duas ? `${nome(m2)} de ${lim + 1}x a ${ctwMaxParcelas(m2)}x` : 'só uma maquininha');
    const h = document.getElementById('ctwMaqH'), corpo = document.getElementById('ctwMaqB');
    h.setAttribute('aria-expanded', String(_maqAberta)); corpo.hidden = !_maqAberta; box.classList.toggle('aberta', _maqAberta);
    const uma = document.getElementById('ctwMaqUma'), dua = document.getElementById('ctwMaqDuas');
    uma.classList.toggle('on', !duas); uma.setAttribute('aria-pressed', String(!duas));
    dua.classList.toggle('on', duas); dua.setAttribute('aria-pressed', String(duas)); dua.disabled = !cand.length;
    document.getElementById('ctwMaqM1').innerHTML = opcoes.map(o => `<option value="${escapeHtml(o.value)}"${o.value === machine ? ' selected' : ''}>${escapeHtml(o.textContent)}</option>`).join('');
    document.getElementById('ctwMaqL2').hidden = !duas;
    document.getElementById('ctwMixSel').innerHTML = cand.map(o => `<option value="${escapeHtml(o.value)}"${o.value === cfg.machine ? ' selected' : ''}>${escapeHtml(o.textContent)}</option>`).join('');
    document.getElementById('ctwMixHint').textContent = duas
        ? `A segunda entra de ${lim + 1}x a ${ctwMaxParcelas(m2)}x. Se o total cair, o sistema sobe o valor embutido (mínimo de ${ctwBRL(CTW_EMENDA_MIN)} de diferença).`
        : (cand.length ? '' : 'Nenhuma outra maquininha vai mais longe que esta.');
    document.getElementById('ctwMaqPad').hidden = !igual;
    document.getElementById('ctwMaqAcoes').hidden = igual;
}
// Faixas de valor a mais (dev): linhas "A partir de Nx → R$"; o que está incompleto fica de fora da conta e a tela avisa
function ctwFxRender() {
    const lista = document.getElementById('ctwFxLista'); if (!lista) return;
    const l = ctwFaixasRaw();
    lista.innerHTML = l.map((f, i) => `<div class="ctw-fx-r"><label>A partir de<input type="number" inputmode="numeric" min="2" max="99" step="1" value="${escapeHtml(f.de)}" data-fx-de="${i}" aria-label="Parcela inicial da faixa ${i + 1}"><span>x</span></label><label>R$<input type="number" inputmode="decimal" min="0" step="0.01" value="${escapeHtml(f.v)}" data-fx-v="${i}" aria-label="Valor a mais da faixa ${i + 1}"></label><button type="button" data-fx-del="${i}" aria-label="Remover faixa ${i + 1}"><i class="bi bi-x-lg"></i></button></div>`).join('');
    document.getElementById('ctwFxAdd').disabled = l.length >= CTW_FX_MAX;
    ctwFxAviso();
}
function ctwFxAviso() {
    const el = document.getElementById('ctwFxAviso'); if (!el) return;
    const fora = ctwFaixasAnalisa().filter(f => !f.bom);
    el.textContent = fora.length ? `Faixa ${fora.map(f => f.i + 1).join(', ')} ainda não vale: informe a parcela (de 2 a 99, sem repetir) e o valor.` : '';
}
// ── Por aparelho: texto de WhatsApp (um só lugar: clique simples, "Selecionar Vários" e "Separados") ──
let ctwApModo = 'juntos';   // só no modo dev, com 2+ produtos: 'juntos' (soma do carrinho) ou 'sep' (cada produto como se fosse vendido sozinho)
const ctwBRL = v => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const ctwModoSep = () => ctwApModo === 'sep' && carrinhoDeAparelhos.length >= 2 && !!(window.ctwEhDev && window.ctwEhDev());
// Parcela e total de uma opção ('Débito' ou o número de parcelas) sobre uma base
function ctwOpcao(base, par, machine, brand) {
    if (par === 'Débito') {
        const taxa = getRate(machine, brand, 0);
        if (taxa === null || taxa === undefined) return null;
        const v = base / (1 - taxa / 100);
        return { parcela: v, total: v };
    }
    return ctwParcelaCredito(base, parseInt(par, 10), machine, brand);
}
// Uma opção em texto: "12x R$ 258,90" + "_(Total: R$ 3.106,80)_". Sem total informado, vale parcela x vezes
function ctwOpcaoTexto(par, parcela, total) {
    if (par === 'Débito') return `Débito: ${ctwBRL(parcela)}\n_(Total: ${ctwBRL(total ?? parcela)})_`;
    return `${par}x ${ctwBRL(parcela)}\n_(Total: ${ctwBRL(total ?? parcela * parseInt(par, 10))})_`;
}
// Texto final: opções + entrada + nome, na ordem do perfil (ctwInvertCopyOrder). Com mais de uma opção a entrada vale para todas:
// vai no topo, separada por "+", em vez de colada no fim da última opção (parecia só dela)
function ctwTextoAparelho(opcoes, nome, entrada, custom, classico) {
    const bloco = opcoes.map((t, i) => i ? `\nOu ${t}` : t).join('\n');
    const ent = entrada > 0 ? `*_+${ctwBRL(entrada)} no dinheiro ou pix_*` : '';
    const sims = ent && opcoes.length > 1 ? `${ent}\n\n+\n${bloco}` : bloco + (ent ? '\n' + ent : '');
    if (safeStorage.getItem('ctwInvertCopyOrder') === 'true') return `${nome}\n${sims}${custom}`;
    return `${sims}${classico ? '\n ' : '\n\n'}${nome}${custom}`;
}
function ctwNomeCarrinho() {
    const cont = carrinhoDeAparelhos.reduce((acc, p) => { acc[p.nome] = (acc[p.nome] || 0) + 1; return acc; }, {});
    return Object.entries(cont).map(([nome, qtd]) => qtd > 1 ? `${qtd}x ${nome}` : nome).join(' e ');
}
// Texto da etiqueta: só vale com um produto no carrinho
function ctwTextoEtiqueta() {
    const p = carrinhoDeAparelhos.length === 1 ? carrinhoDeAparelhos[0] : null;
    return p && p.tag && p.tag !== 'Nenhuma' && tagTexts[p.tag] ? `\n\n${tagTexts[p.tag]}` : '';
}
// "Separados": um item por produto (iguais viram um só, "cada"). Cada um leva o extra inteiro e a entrada inteira (a entrada vale para cada produto)
function ctwSepProdutos(machine, brand, entrada) {
    entrada = entrada > 0 ? entrada : 0;
    const extra = ctwSemExtra() ? 0 : parseFloat(document.getElementById('valorExtraAparelho').value) || 0, avExtra = ctwAvistaCfg().extra, g = new Map();
    carrinhoDeAparelhos.forEach(p => {
        const k = p.nome + '|' + (parseFloat(p.valor) || 0);   // mesmo nome com valor ajustado diferente nao se funde
        if (!g.has(k)) g.set(k, { nome: p.nome, qtd: 0, valor: parseFloat(p.valor) || 0 });
        g.get(k).qtd++;
    });
    // Cada produto como se fosse vendido sozinho: o débito leva o "Valor adicional" e o crédito, o extra da faixa de cada parcela
    return [...g.values()].map(p => {
        const quitado = entrada >= p.valor;   // a entrada cobre o produto: não sobra nada a parcelar
        return {
            ...p, quitado, avista: p.valor + avExtra, rotulo: p.qtd > 1 ? `${p.qtd}x ${p.nome} (cada)` : p.nome,
            deb: quitado ? null : ctwOpcao(p.valor + extra - entrada, 'Débito', machine, brand),
            serie: new Map(quitado ? [] : ctwSerieCredito(machine, brand, n => p.valor + ctwExtraPara(n, extra) - entrada).map(r => [r.n, r]))
        };
    });
}
const ctwOpcaoProd = (p, par) => par === 'Débito' ? p.deb : p.serie.get(parseInt(par, 10));
function ctwHtmlSeparados(entrada) {
    const machine = document.getElementById('machine3').value, brand = document.getElementById('brand3').value, prods = ctwSepProdutos(machine, brand, entrada);
    const mixIni = ctwMixMaquina(machine) ? ctwMaxParcelas(machine) + 1 : 0;   // primeira parcela da segunda maquininha
    const linha = (par, rot) => {
        const ops = prods.map(p => ctwOpcaoProd(p, par));
        return ops.some((o, i) => !o && !prods[i].quitado) ? '' : `<tr class="copyable-row${par === 'Débito' ? ' debit-row' : ''}${parseInt(par, 10) === mixIni ? ' ctw-mix-ini' : ''}" data-installments="${par}"><td>${rot}</td>${ops.map(o => o ? `<td${o.aj > 0.004 ? ` data-aj="${ctwBRL(o.aj)}"` : ''}>${ctwBRL(o.parcela)}</td>` : '<td>Quitado</td>').join('')}</tr>`;
    };
    let rows = `<tr class="avista-row"><td>À vista</td>${prods.map(p => `<td>${ctwBRL(p.avista)}</td>`).join('')}</tr>` + linha('Débito', 'Débito');
    for (let i = 1; i <= ctwMaxParcelasMix(machine); i++) rows += linha(String(i), i + 'x');
    const aviso = entrada > 0 ? `<div class="alert alert-info w-100 small" style="max-width: 400px;">Entrada de ${ctwBRL(entrada)} aplicada em cada produto: cada um é calculado sozinho.</div>` : '';
    return `${aviso}${ctwCabecalhoTabela()}`
        + `<div class="table-responsive"><table class="table results-table ctw-sep"><thead><tr><th>Parcelas</th>${prods.map(p => `<th>${escapeHtml(p.rotulo)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
// Juntos | Separados: só no modo dev e com 2+ produtos
// ── Valor a mais (modo dev): faixas de parcelas + pílulas de atalho ──
// Cada faixa mostra o valor que entra naquele grupo de parcelas; tocar numa faixa e depois numa pílula soma o atalho nela.
// Os valores das pílulas são do próprio usuário (nascem vazios), guardados neste aparelho. Quem esconde tudo é o olho do topo (modo cliente).
// Regras do valor a mais: cada regra cobre da parcela 1 até a última (valor de 1x + faixas) e pode ter R$ 0 onde não se quer valor.
// Sempre existe ao menos uma; só a escolhida vale (fica verde) e as outras ficam opacas. A conta continua lendo o campo do valor de 1x e as faixas:
// escolher uma regra copia os valores dela para lá, e editar a regra escolhida grava de volta.
const CTW_RG_KEY = 'ctwExtraRegras', CTW_RGSEL_KEY = 'ctwExtraRegraSel', CTW_RG_MAX = 6;
const ctwRegraAtual = () => ({ base: parseFloat(document.getElementById('valorExtraAparelho').value) || 0, faixas: ctwFaixas().map(f => ({ de: f.de, v: f.v })) });
function ctwRegras() {
    let l = []; try { l = JSON.parse(safeStorage.getItem(CTW_RG_KEY) || '[]'); } catch (e) { l = []; }
    l = (Array.isArray(l) ? l : []).slice(0, CTW_RG_MAX).filter(r => r && Number.isFinite(+r.base) && Array.isArray(r.faixas))
        .map((r, i) => ({ nome: String(r.nome || '').trim().slice(0, 24) || 'Regra ' + (i + 1), base: +r.base, faixas: r.faixas.filter(f => f && +f.de >= 2 && Number.isFinite(+f.v)).map(f => ({ de: +f.de, v: +f.v })).sort((a, b) => a.de - b.de) }));
    if (!l.length) { l = [{ nome: 'Regra 1', ...ctwRegraAtual() }]; ctwRegrasSalvar(l); }   // a primeira regra nasce do que já está em uso
    return l;
}
function ctwRegrasSalvar(l) { safeStorage.setItem(CTW_RG_KEY, JSON.stringify(l.slice(0, CTW_RG_MAX))); }
const ctwRegraIgual = (a, b) => a.base === b.base && JSON.stringify(a.faixas) === JSON.stringify(b.faixas);
const ctwRegraMax = () => { try { return ctwMaxParcelasMix(document.getElementById('machine3').value) || 21; } catch (e) { return 21; } };
function ctwRegraSegs(r) {   // [{de, ate, v}] cobrindo 1 até a última parcela
    const max = ctwRegraMax(), seg = [{ de: 1, v: r.base }, ...r.faixas.filter(f => f.de <= max)];
    return seg.map((c, i) => ({ de: c.de, ate: seg[i + 1] ? seg[i + 1].de - 1 : max, v: c.v }));
}
const ctwSegRot = c => c.de === c.ate ? `${c.de}x` : `${c.de}x a ${c.ate}x`;
const ctwRegraRot = r => ctwRegraSegs(r).map(c => `${ctwSegRot(c)} ${ctwBRL0(c.v)}`).join(' · ');
// Índice da regra que está valendo agora (a escolhida, se os valores ainda batem), ou -1
function ctwRegraAtiva() {
    const l = ctwRegras(), atual = ctwRegraAtual(), sel = parseInt(safeStorage.getItem(CTW_RGSEL_KEY), 10);
    if (l[sel] && ctwRegraIgual(l[sel], atual)) return sel;
    return l.findIndex(r => ctwRegraIgual(r, atual));
}
function ctwRegraAplicar(i, semCalculo) {
    const r = ctwRegras()[i]; if (!r) return;
    safeStorage.setItem(CTW_RGSEL_KEY, String(i));
    document.getElementById('valorExtraAparelho').value = r.base > 0 ? String(r.base) : '';
    ctwFaixasSalvar(r.faixas.map(f => ({ de: String(f.de), v: String(f.v) })));
    _semExtra = false; _manual = false; ctwFxRender(); if (!semCalculo) calculateAparelho();
}
// Grava na regra escolhida o que está nos campos agora (valor de 1x + faixas) e, se vier, o novo nome
function ctwRegraSync(i, nome) {
    const l = ctwRegras(); if (!l[i]) return;
    l[i] = { nome: (nome !== undefined ? String(nome).trim().slice(0, 24) : '') || l[i].nome, ...ctwRegraAtual() };
    ctwRegrasSalvar(l);
}
function ctwRegraNova() {
    const l = ctwRegras(); if (l.length >= CTW_RG_MAX) { showCustomModal({ message: 'Máximo de ' + CTW_RG_MAX + ' regras.' }); return -1; }
    l.push({ nome: 'Regra ' + (l.length + 1), base: 0, faixas: [] }); ctwRegrasSalvar(l);
    return l.length - 1;
}
function ctwRegraExcluir(i) {
    const l = ctwRegras(); if (l.length <= 1) { showCustomModal({ message: 'É preciso ter pelo menos uma regra.' }); return false; }
    l.splice(i, 1); ctwRegrasSalvar(l); ctwRegraAplicar(0); return true;
}
// Entrada (R$): aceita "1000", "1000,50", "1.000,50" e "1000.50"
const ctwFmtEntrada = v => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function ctwNumBR(txt) {
    let t = String(txt || '').replace(/[^\d.,]/g, '');
    if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
    else if (!/^\d+\.\d{1,2}$/.test(t)) t = t.replace(/\./g, '');
    const n = parseFloat(t);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
const ctwEntradaVal = () => ctwNumBR(document.getElementById('entradaAparelho')?.value);
const ctwBRL0 = v => 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
// As faixas da tela: a primeira é o "Valor adicional" (de 1x até a parcela anterior à primeira faixa); depois, uma por faixa válida
function ctwXrRender() {
    const xr = document.getElementById('extraRapido'); if (!xr) return;
    const ativo = carrinhoDeAparelhos.length > 0 && !!(window.ctwEhDev && window.ctwEhDev());
    xr.hidden = !ativo;
    if (xr.hidden) return;
    if (!xr.querySelector('.ctw-vm-h')) {   // casca criada uma vez só, para o campo digitado não perder o foco a cada cálculo
        xr.innerHTML = '<button type="button" class="ctw-vm-h" data-xr-act="abrir" aria-expanded="false"><span class="ctw-vm-t">Valor a mais</span><span class="ctw-vm-r" id="xrResumo"></span><i class="bi bi-chevron-down"></i></button>'
            + '<div class="ctw-vm-b" id="xrCorpo" hidden><div class="ctw-vm-rg" id="xrRegras"></div>'
            + '<input class="form-control ctw-vm-in" id="xrManual" type="text" inputmode="decimal" autocomplete="off" placeholder="Digitar valor a mais (R$)" aria-label="Valor a mais digitado, de 1x até o fim"/>'
            + '<div class="ctw-vm-dica">Digitar um valor vale de 1x até a última parcela e desliga a regra.</div></div>';
    }
    const sem = _semExtra, regras = ctwRegras(), ativa = (sem || _manual) ? -1 : ctwRegraAtiva();
    const man = document.getElementById('xrManual'), manV = ctwNumBR(man.value);
    xr.classList.toggle('sem', sem || _manual);
    xr.querySelector('.ctw-vm-h').setAttribute('aria-expanded', String(_xrAberto));
    xr.classList.toggle('aberto', _xrAberto);
    document.getElementById('xrCorpo').hidden = !_xrAberto;
    document.getElementById('xrResumo').textContent = sem ? 'Sem valor' : _manual ? ctwBRL0(parseFloat(document.getElementById('valorExtraAparelho').value) || 0) + ' em tudo' : ativa >= 0 ? regras[ativa].nome : 'Fora das regras';
    if (document.activeElement !== man && !_manual) man.value = '';
    document.getElementById('xrRegras').innerHTML = regras.map((r, i) => `<div class="ctw-rg${i === ativa ? ' on' : ''}"><button type="button" class="ctw-rg-b" data-xr-rg="${i}" aria-pressed="${i === ativa}"><b>${escapeHtml(r.nome)}</b><small>${escapeHtml(ctwRegraRot(r))}</small></button>${i === ativa ? '<button type="button" class="ctw-rg-e" data-xr-act="cfg" aria-label="Editar regra"><i class="bi bi-pencil"></i></button>' : ''}</div>`).join('')
        + `<div class="ctw-rs${sem ? ' on' : ''}"><button type="button" class="ctw-rg-b" data-xr-act="sem" aria-pressed="${sem}"><b>Sem valor a mais</b><small>Nenhuma parcela leva valor a mais</small></button></div>`
        + (regras.length < CTW_RG_MAX ? '<button type="button" class="ctw-rg-n" data-xr-act="nova"><i class="bi bi-plus-lg"></i> Nova regra</button>' : '');
}
function ctwXrAbrirRegra() {
    const i = ctwRegraAtiva(); if (i < 0) return;
    const r = ctwRegras()[i];
    document.getElementById('xrNomeInput').value = r.nome;
    document.getElementById('xrCfgModalOverlay').dataset.regra = String(i);
    document.getElementById('xrBaseInput').value = document.getElementById('valorExtraAparelho').value;
    ctwFxRender();
    document.getElementById('xrCfgModalOverlay').classList.add('active');
}

// Faixa acima da tabela: [Juntos | Separados] (dev, 2+ produtos) e a linha "Selecionar vários"
function ctwCabecalhoTabela() {
    if (ctwDevOn()) {   // dev: [Juntos | Separados] (ou "Simulação") e "Selecionar" na mesma linha
        return `<div class="ctw-tb-head ctw-tb-dev">${ctwSeletorModo() || '<span class="ctw-sim">Simulação</span>'}<label class="ctw-mvbtn" for="multiSelectToggle"><input type="checkbox" id="multiSelectToggle">Selecionar</label></div>`;
    }
    return `<div class="ctw-tb-head">${ctwSeletorModo()}<label class="ctw-selrow" for="multiSelectToggle"><span><i class="bi bi-check2-square"></i> Selecionar vários</span><span class="form-check form-switch"><input class="form-check-input" type="checkbox" id="multiSelectToggle"></span></label></div>`;
}
function ctwSeletorModo() {
    if (carrinhoDeAparelhos.length < 2 || !(window.ctwEhDev && window.ctwEhDev())) return '';
    const b = (m, t) => `<button type="button" data-apmodo="${m}" class="${ctwApModo === m ? 'on' : ''}" aria-pressed="${ctwApModo === m}">${t}</button>`;
    return `<div class="ctw-seg" role="group" aria-label="Como calcular os produtos">${b('juntos', 'Juntos')}${b('sep', 'Separados')}</div>`;
}
// Copia as linhas tocadas (uma = clique simples, várias = "Selecionar Vários"). Separados: um bloco por produto, no mesmo texto de uma venda só
async function ctwCopiarLinhas(rows, classico) {
    if (!rows.length || !carrinhoDeAparelhos.length) return;
    const machine = document.getElementById('machine3').value, brand = document.getElementById('brand3').value;
    const entrada = ctwEntradaVal(), pares = rows.map(r => r.dataset.installments);
    const rot = par => par === 'Débito' ? par : par + 'x';
    let texto, titulo;
    if (ctwModoSep()) {
        const prods = ctwSepProdutos(machine, brand, entrada);
        const blocos = prods.map(p => {
            if (p.quitado) return `${p.rotulo}\n_Quitado com a entrada de ${ctwBRL(entrada)}_`;
            const ops = pares.map(par => ctwOpcaoProd(p, par));
            return ops.some(o => !o) ? null : ctwTextoAparelho(pares.map((par, i) => ctwOpcaoTexto(par, ops[i].parcela, ops[i].total)), p.rotulo, entrada, '', classico);
        });
        if (blocos.some(b => !b)) { showCustomModal({ message: 'Erro ao copiar.' }); return; }
        texto = blocos.join('\n\n');
        titulo = `Separados • ${pares.map(rot).join(' / ')} • ${prods.map(p => p.nome).join(' e ')}`;
    } else {
        const nome = ctwNomeCarrinho();
        texto = ctwTextoAparelho(rows.map(r => ctwOpcaoTexto(r.dataset.installments, parseFloat(r.dataset.parcela), classico ? parseFloat(r.dataset.total) : undefined)), nome, entrada, ctwTextoEtiqueta(), classico);
        titulo = classico ? `${rot(pares[0])} ${ctwBRL(parseFloat(rows[0].dataset.parcela))} • ${nome}` : `Vários (${rows.length} opções) - ${nome}`;
    }
    if (!(await ctwCopiarTexto(texto))) { showCustomModal({ message: 'Erro ao copiar.' }); return; }
    if (window.salvarHistoricoAparelho) window.salvarHistoricoAparelho(texto, titulo);
    showCustomModal({ message: classico ? 'Simulação copiada!' : 'Copiado e salvo! 💾' });
    if (!classico) { rows.forEach(r => r.classList.remove('is-selected')); ctwAtualizaFab(); }
}
// Botão flutuante "Copiar (N)": acompanha as linhas marcadas
function ctwAtualizaFab() {
    const fab = document.getElementById('fabCopyMulti'); if (!fab) return;
    const n = document.querySelectorAll('#resultCalcularPorAparelho .copyable-row.is-selected').length;
    fab.style.display = n ? 'block' : 'none';
    if (n) fab.innerHTML = `<i class="bi bi-clipboard-check"></i> Copiar (${n})`;
}

// Ponte para a busca por IA (módulo carregado só para dev)
window.ctwBuscaIaApp = {
    maxParcelas: ctwMaxParcelas,
    parcela: ctwParcelaCredito,
    extraAvista: () => ctwAvistaCfg().extra,
    extraParcelado: () => CTW_EXTRA_PARCELADO,
    maquina: () => ({ machine: document.getElementById('machine3')?.value || '', brand: document.getElementById('brand3')?.value || '' }),
    selecionar: p => handleProductSelectionForAparelho(p)
};

function calculateAparelho() {
    if (!areRatesLoaded) return;
    const resultDiv = document.getElementById('resultCalcularPorAparelho');
    const exportContainer = document.getElementById('exportAparelhoContainer');
    const entradaValue = ctwEntradaVal();
    const extraValue = ctwSemExtra() ? 0 : parseFloat(document.getElementById('valorExtraAparelho').value) || 0;
    ctwAtualizaFab();   // a tabela vai ser refeita: as linhas marcadas somem junto
    ctwXrRender();   // atalhos de "valor a mais" (dev)
    ctwCliAplicar();   // modo cliente (dev)
    ctwMixRender();    // segunda maquininha (dev)

    if (carrinhoDeAparelhos.length === 0) {
        resultDiv.innerHTML = '<div class="alert alert-warning d-flex align-items-center mt-3 w-100" style="max-width: 400px; margin: 1rem auto;"><i class="bi bi-exclamation-triangle-fill me-3"></i>Adicione um aparelho para calcular.</div>';
        exportContainer.style.display = 'none';
        return;
    }
    
    const valorTotalProdutos = carrinhoDeAparelhos.reduce((total, p) => total + parseFloat(p.valor), 0);
    const valorTotalAparelho = valorTotalProdutos + extraValue;
    const valorBaseParaCalculo = valorTotalAparelho - entradaValue;

    const precoTotalDisplay = document.getElementById('aparelhoPrecoTotalDisplay');
    if(precoTotalDisplay) {
        precoTotalDisplay.innerHTML = `Preço Total (com extra): ${valorTotalAparelho.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`;
    }

    if (ctwModoSep()) {   // cada produto sozinho, com a entrada inteira em cada um: as checagens de entrada x total não valem aqui
        resultDiv.innerHTML = ctwHtmlSeparados(entradaValue);
        exportContainer.style.display = 'block';
        return;
    }
    
    let headerHtml = ``;
    if (entradaValue > 0) {
        headerHtml += `<div class="alert alert-info d-flex align-items-center w-100" style="max-width: 400px; margin-top: 1rem;"><i class="bi bi-info-circle-fill me-3"></i><div><strong>Entrada de ${entradaValue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} aplicada.</strong><br><small>O valor das parcelas abaixo já considera este abatimento.</small></div></div>`;
    }

    if (valorBaseParaCalculo < 0) {
        resultDiv.innerHTML = headerHtml + '<div class="alert alert-danger d-flex align-items-center mt-3 w-100" style="max-width: 400px; margin: 1rem auto;"><i class="bi bi-x-circle-fill me-3"></i>O valor da entrada não pode ser maior que o valor total.</div>';
        exportContainer.style.display = 'none';
        return;
    }

    if (valorBaseParaCalculo <= 0) {
        resultDiv.innerHTML = headerHtml + '<div class="alert alert-success d-flex align-items-center mt-3 w-100" style="max-width: 400px; margin: 1rem auto;"><i class="bi bi-check-circle-fill me-3"></i>Valor quitado com a entrada.</div>';
        exportContainer.style.display = 'none';
        return;
    }

    const machine = document.getElementById("machine3").value;
    const brand = document.getElementById("brand3").value;
    let tableRows = "";
    // À vista (Pix/dinheiro): não é "copyable-row" de propósito, pois fica fora da seleção múltipla
    const totalAvista = ctwAvistaLinhas().reduce((t, l) => t + l.valor, 0);
    tableRows += `<tr class="avista-row"><td>À vista</td><td>Pix ou dinheiro</td><td>${totalAvista.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td></tr>`;
    const debitTax = getRate(machine, brand, 0);
    if (debitTax !== null && debitTax !== undefined) {
        const valorBrutoDebito = valorBaseParaCalculo / (1 - debitTax / 100);
        tableRows += `<tr class="debit-row copyable-row" data-installments="Débito" data-parcela="${valorBrutoDebito.toFixed(2)}" data-total="${valorBrutoDebito.toFixed(2)}"><td>Débito</td><td>-</td><td>${valorBrutoDebito.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td></tr>`;
    }

    // Crédito: o valor a parcelar leva o extra da faixa de cada parcela; o "ajustado +R$" e a linha tracejada da troca de maquininha
    // saem por CSS (data-aj / ctw-mix-ini), fora do texto das células, para nunca irem na imagem exportada nem no texto copiado
    ctwSerieCredito(machine, brand, n => valorTotalProdutos + ctwExtraPara(n, extraValue) - entradaValue).forEach(r => {
        tableRows += `<tr class="copyable-row${r.ini ? ' ctw-mix-ini' : ''}" data-installments="${r.n}" data-parcela="${r.parcela.toFixed(2)}" data-total="${r.total.toFixed(2)}"><td>${r.n}x</td><td>${r.parcela.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td><td${r.aj > 0.004 ? ` data-aj="${ctwBRL(r.aj)}"` : ''}>${r.total.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td></tr>`;
    });

        // ... (parte anterior do calculateAparelho continua igual) ...

    let finalHtml = headerHtml;
    if(tableRows) {
        // ... (código do html da tabela) ...
        finalHtml += ctwCabecalhoTabela();
        finalHtml += `<div class="table-responsive"><table class="table results-table"><thead><tr><th>Parcelas</th><th>Valor da Parcela</th><th>Total a Passar</th></tr></thead><tbody>${tableRows}</tbody></table></div>`;
    }
    resultDiv.innerHTML = finalHtml;
    exportContainer.style.display = tableRows.trim() !== "" ? 'block' : 'none';
    
    // REMOVEMOS A PARTE QUE SALVAVA O RASCUNHO AQUI
}


// Últimos aparelhos calculados: viram atalhos no card "Qual aparelho o cliente quer?" do Início
function ctwGuardarAparelhoRecente(nome) {
    if (!nome) return;
    let lista = [];
    try { lista = JSON.parse(safeStorage.getItem('ctwAparelhosRecentes') || '[]'); } catch (e) { lista = []; }
    lista = [nome, ...lista.filter(n => n !== nome)].slice(0, 3);
    safeStorage.setItem('ctwAparelhosRecentes', JSON.stringify(lista));
    if (typeof window.ctwDesenharRecentes === 'function') window.ctwDesenharRecentes();
}

function handleProductSelectionForAparelho(product) {
    ctwGuardarAparelhoRecente(product.nome);
    // Adiciona ao carrinho
    carrinhoDeAparelhos.push({ ...product }); 
    
    // Limpa a busca
    document.getElementById('aparelhoSearch').value = ''; 
    document.getElementById('aparelhoResultsContainer').innerHTML = '';
    
    // Configurações iniciais
    if (carrinhoDeAparelhos.length === 1) {
        document.getElementById('valorExtraAparelho').value = String(CTW_EXTRA_PARCELADO);
    }
    if (carrinhoDeAparelhos.length === 2) {
        showCustomModal({ message: "Múltiplos produtos: Textos de etiqueta desativados." });
    }

    // Esconde a nota antiga (pois agora tudo estará no carrinho unificado)
    document.getElementById('aparelhoInfoNote').classList.add('hidden');
    document.getElementById('aparelhoInfoNote').innerHTML = '';

    // Atualiza a tela unificada
    renderCarrinho();
    calculateAparelho();
}



function handleProductSelectionForVenda(product) {
    fecharVendaPrecoBase = parseFloat(product.valor);
    if (!document.getElementById('fecharVendaPrecoBase')) {
        // Novo módulo fecharVenda.js: delega para ele
        window._fecharVendaPrecoBase = fecharVendaPrecoBase;
        if (typeof window._fvSelectProduct === 'function') window._fvSelectProduct(product);
        return;
    }
    const _fvPrecoEl = document.getElementById('fecharVendaPrecoBase');
    if (_fvPrecoEl) _fvPrecoEl.value = fecharVendaPrecoBase.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const _fvSearchEl = document.getElementById('vendaProdutoSearch');
    if (_fvSearchEl) _fvSearchEl.value = product.nome;
    const _fvResEl = document.getElementById('vendaSearchResultsContainer');
    if (_fvResEl) _fvResEl.innerHTML = '';
    if (!document.getElementById('entradaAVistaCheckbox').checked) {
        const tax = getRate(document.getElementById("machine1").value, document.getElementById("brand1").value, parseInt(document.getElementById("installments1").value, 10));
        const _fvValEl = document.getElementById('fecharVendaValue'); if (_fvValEl) _fvValEl.value = (tax !== undefined) ? (fecharVendaPrecoBase / (1 - tax / 100)).toFixed(2) : fecharVendaPrecoBase.toFixed(2);
    }
    updateFecharVendaUI();
}
async function exportResultsToImage(resultsContainerId, fileName = 'calculo-taxas.png', customTitle = '') {

    toggleLoader(true, 'Criando Imagem...'); // LIGA A TELA


    try {
        const resultsEl = document.getElementById(resultsContainerId);
        if (!resultsEl || !resultsEl.innerHTML.trim()) {
            showCustomModal({ message: "Não há resultados para exportar." });
            return;
        }

        // 1. Container Principal
        const exportContainer = document.createElement('div');
        exportContainer.className = 'export-container-temp';
        
        // CONFIGURAÇÃO: 1080 x 1350 (Vertical 4:5)
        exportContainer.style.position = 'fixed';
        exportContainer.style.left = '-9999px';
        exportContainer.style.top = '0';
        exportContainer.style.width = '1080px';
        exportContainer.style.minHeight = '1350px';
        exportContainer.style.padding = '60px';
        exportContainer.style.boxSizing = 'border-box';
        
        // Cores (Fundo Branco Forçado)
        const style = getComputedStyle(document.body);
        const primaryColor = style.getPropertyValue('--primary-color').trim() || '#EF5350';
        const bgColor = '#ffffff';
        const textColor = '#000000';
        const subTextColor = '#555555';
        const cardBg = '#f8f9fa';
        const cardBorder = '#e9ecef';

        exportContainer.style.background = bgColor;
        exportContainer.style.fontFamily = "'Poppins', sans-serif";
        exportContainer.style.color = textColor;
        exportContainer.style.display = 'flex';
        exportContainer.style.flexDirection = 'column';
        exportContainer.style.justifyContent = 'space-between';

        // 2. Processar Entrada e Título
        const tempDiv = document.createElement('div');
        tempDiv.innerHTML = resultsEl.innerHTML;
        
        let entradaValor = '';
        let alertsAndTitle = ''; // Conteúdo HTML extra (alertas, etc)
        
        // Separa o valor da entrada para colocar no topo
        Array.from(tempDiv.children).forEach(child => {
            if (child.querySelector('#multiSelectToggle')) return; // controle da tela ("Selecionar Vários"), não vai na imagem
            const text = child.innerText || '';
            // Se for o alerta de entrada, extrai o valor e não renderiza embaixo
            if (child.classList.contains('alert') && (text.includes('Entrada') || text.includes('entrada'))) {
                const match = text.match(/R\$\s?[\d.,]+/);
                if(match) entradaValor = match[0];
                return; 
            }
            // Outros elementos (Títulos H4 antigos ou Alertas de erro)
            if (child.tagName !== 'DIV' && child.tagName !== 'H4' || (!child.querySelector('table') && child.tagName !== 'H4')) {
                // Estiliza alertas restantes
                if(child.classList.contains('alert')) {
                    child.style.background = '#f1f3f5';
                    child.style.borderLeft = `6px solid ${primaryColor}`;
                    child.style.color = textColor;
                    child.style.fontSize = '1.2rem';
                    child.style.padding = '15px';
                    child.style.marginBottom = '20px';
                    child.style.borderRadius = '12px';
                    child.className = '';
                }
                alertsAndTitle += child.outerHTML;
            }
        });

        // 3. Montar Cabeçalho
        const displayTitle = customTitle || "ORÇAMENTO PERSONALIZADO";
        const headerDiv = document.createElement('div');
        headerDiv.style.textAlign = 'center';
        headerDiv.style.marginBottom = '30px';
        
        let entradaBadge = '';
        if(entradaValor) {
            entradaBadge = `
            <div style="margin-top: 20px; font-size: 1.4rem; color: #fff; background: #222; padding: 8px 30px; border-radius: 50px; display: inline-block; font-weight: 700">
                ENTRADA: <span style="color: ${primaryColor};">${entradaValor}</span>
            </div>`;
        }

        headerDiv.innerHTML = `
            <div style="display: flex; flex-direction: column; align-items: center;">
                <div style="font-size: 3rem; font-weight: 900; color: ${textColor}; letter-spacing: -1px; text-transform: uppercase; margin-bottom: 10px;">WORKCELL <span style="color:${primaryColor}">TECNOLOGIA</span></div>
                
                <div style="
                    background: ${primaryColor}; 
                    color: #fff; 
                    font-size: 1.6rem; 
                    font-weight: 800; 
                    letter-spacing: 1px; 
                    text-transform: uppercase; 
                    padding: 8px 35px; 
                    border-radius: 60px; 
                    display: inline-block;
                ">
                    ${displayTitle}
                </div>
                ${entradaBadge}
            </div>
        `;
        
        // 4. Montar Tabela (2 Colunas)
        const contentDiv = document.createElement('div');
        contentDiv.style.width = '100%';
        contentDiv.style.flex = '1';
        
        const rows = Array.from(tempDiv.querySelectorAll('tbody tr'));
        let columnsHtml = '';
        
        // Função auxiliar para criar os cards
        const renderCards = (list) => list.map(row => {
            const cells = row.querySelectorAll('td');
            const parcelas = cells[0].innerText;
            const valorParcela = cells[1] ? cells[1].innerText : '';
            const total = cells[2] ? cells[2].innerText : '';
            
            const isHighlight = parcelas.includes('Débito') || parcelas === '1x';
            const borderStyle = isHighlight ? `2px solid ${primaryColor}` : `1px solid ${cardBorder}`;
            const badgeStyle = `background: ${primaryColor}; color: #fff;`;

            return `
            <div class="list-item" style="border: ${borderStyle}; background: ${cardBg};">
                <div class="parcela-badge" style="${badgeStyle}${parcelas.length > 3 ? ' font-size: 0.72rem; letter-spacing: -0.3px;' : ''}">${parcelas}</div>
                <div class="info-group">
                    <div class="label" style="color: ${subTextColor}">Parcela</div>
                    <div class="value-main" style="color: ${textColor}">${valorParcela}</div>
                </div>
                <div class="info-group text-end">
                    <div class="label" style="color: ${subTextColor}">Total</div>
                    <div class="value-sub" style="color: ${primaryColor}">${total}</div>
                </div>
            </div>`;
        }).join('');

        // Divide em 2 colunas se tiver mais de 6 itens
        if (rows.length > 6) {
            const splitIndex = Math.ceil(rows.length / 2); 
            const col1Rows = rows.slice(0, splitIndex);
            const col2Rows = rows.slice(splitIndex);
            columnsHtml = `
            <div class="columns-wrapper">
                <div class="column">${renderCards(col1Rows)}</div>
                <div class="column">${renderCards(col2Rows)}</div>
            </div>`;
        } else {
            columnsHtml = `<div class="list-container">${renderCards(rows)}</div>`;
        }

        const styles = `
            <style>
                .columns-wrapper { display: flex; gap: 30px; width: 100%; align-items: flex-start; }
                .column { flex: 1; display: flex; flex-direction: column; gap: 15px; }
                .list-container { display: flex; flex-direction: column; gap: 15px; width: 100%; }
                .list-item { display: flex; align-items: center; justify-content: space-between; padding: 12px 20px; border-radius: 14px; position: relative; height: 80px; box-sizing: border-box; }
                .parcela-badge { position: absolute; top: 50%; left: -15px; transform: translateY(-50%); font-weight: 800; width: 55px; height: 55px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 1rem; z-index: 2; border: 4px solid #fff; }
                .info-group { display: flex; flex-direction: column; margin-left: 30px; }
                .text-end { align-items: flex-end; margin-left: 0; }
                .label { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 2px; }
                .value-main { font-size: 1.4rem; font-weight: 700; letter-spacing: -0.5px; }
                .value-sub { font-size: 1.1rem; font-weight: 600; }
            </style>
        `;
        
        contentDiv.innerHTML = styles + alertsAndTitle + columnsHtml;

        // 5. Rodapé
        const footerDiv = document.createElement('div');
        footerDiv.style.marginTop = '40px';
        footerDiv.style.textAlign = 'center';
        footerDiv.innerHTML = `
            <div style="display: inline-block; background: #000; color: #fff; padding: 10px 30px; border-radius: 50px; font-size: 1.1rem; font-weight: 600;">Válido por tempo limitado ⚠️</div>
            <div style="margin-top: 15px; font-size: 0.9rem; color: #aaa;">Gerado via App Central Workcell</div>
        `;

        exportContainer.appendChild(headerDiv);
        exportContainer.appendChild(contentDiv);
        exportContainer.appendChild(footerDiv);
        document.body.appendChild(exportContainer);

        // 6. Gerar Imagem
        await garantirPdfLibs();
        await new Promise(resolve => setTimeout(resolve, 300)); // Delay para garantir renderização
        const canvas = await html2canvas(exportContainer, { backgroundColor: null, scale: 1, logging: false });
        const link = document.createElement('a');
        link.download = fileName;
        link.href = canvas.toDataURL("image/png");
        link.click();
        
        document.body.removeChild(exportContainer);
    toggleLoader(false); // DESLIGA A TELA (Sucesso)



    } catch (error) {
        console.error('Erro na exportação:', error);
        showCustomModal({ message: 'Erro ao criar imagem. Tente novamente.' });
        // Limpeza de emergência
        const oldContainer = document.querySelector('.export-container-temp');
        if(oldContainer) document.body.removeChild(oldContainer);

        toggleLoader(false); // DESLIGA A TELA (Erro)

    }
}


function showSkeletonLoader(container) {
    if(!container) return;
    container.classList.add('is-loading');
    let skeletonHTML = '';
    for(let i=0; i<3; i++) {
        skeletonHTML += '<div class="skeleton skeleton-item"></div>';
    }
    container.innerHTML = skeletonHTML;
}

function hideSkeletonLoader(container) {
    if(!container) return;
    container.classList.remove('is-loading');
    container.innerHTML = '';
}

function loadRatesFromDB() { 
    const ratesRef = ref(db, 'rates'); 
    onValue(ratesRef, (snapshot) => { 
        if (snapshot.exists()) { 
            rates = snapshot.val(); 

            // --- INSTALADOR AUTOMÁTICO NUBANK ---
            // Verifica se o Nubank existe na nuvem. Se não, envia agora.
            if (!rates.nubank) {
                const nubankRates = {
                    debito: 0,
                    credito: [4.20, 6.09, 7.01, 7.91, 8.80, 9.67, 12.59, 13.42, 14.25, 15.06, 15.87, 16.53]
                };
                // Envia para o Firebase
                update(ref(db, 'rates/nubank'), {
                    visa: nubankRates, mastercard: nubankRates, elo: nubankRates,
                    hipercard: nubankRates, hiper: nubankRates, amex: nubankRates
                });
            }
            // ------------------------------------

            areRatesLoaded = true;
            // ── Expõe para módulos externos (fecharVenda.js etc.) ──
            window._rates              = rates;
            window._areRatesLoaded     = true;
            window._getRate            = getRate;
            window._parseBrazilianCurrencyToFloat = parseBrazilianCurrencyToFloat;
            updateInstallmentsOptions(); 
            console.log("Taxas carregadas."); 
            
            // --- RECALCULAR ASSIM QUE AS TAXAS CHEGAREM ---
            if (currentCalculatorSectionId === 'calcularPorAparelho') {
                calculateAparelho();
            }
            if (currentCalculatorSectionId === 'fecharVenda') {
                if (typeof window._fvOnRatesLoaded === 'function') window._fvOnRatesLoaded();
                else if (typeof window._initFecharVenda === 'function') window._initFecharVenda();
            }
            // ---------------------------------------------------------

            if (currentMainSectionId === 'administracao' && document.getElementById('adminModeToggle')?.checked) renderRatesEditor(); 
        } else { 
            console.error("ERRO: As taxas não foram encontradas."); 
            showCustomModal({ message: "Erro crítico: Não foi possível carregar as taxas." }); 
        } 
    }, (error) => { 
        console.error("Erro ao carregar taxas:", error); 
        showCustomModal({ message: `Erro ao carregar taxas: ${error.message}` }); 
    }); 
}
 //fim da funcao

const getProductsRef = () => ref(db, 'products');

function loadProductsFromDB() {
    if (!db || !isAuthReady) return;
    
    const searchContainers = [document.getElementById('vendaSearchResultsContainer'), document.getElementById('aparelhoResultsContainer')];
    searchContainers.forEach(c => showSkeletonLoader(c));
    
    if (productsListener) off(getProductsRef(), 'value', productsListener);
    
    productsListener = onValue(getProductsRef(), (snapshot) => {
        searchContainers.forEach(c => hideSkeletonLoader(c));
        const data = snapshot.val(); 
        products = data ? Object.keys(data).map(key => ({ id: key, ...data[key] })) : [];
        window.products = products;
        if (window.ctwEhDev && window.ctwEhDev()) { window.ctwSemEstoqueOuvir(); window.ctwDevVigiar(); }
        loadCheckedItems();
        setupFuse();
        window._fuse = fuse; // expõe para fecharVenda.js
        
        const aparelhoContent = document.getElementById('aparelhoContentWrapper');
        const aparelhoEmptyState = document.getElementById('aparelhoEmptyStateWrapper');
        if (products.length === 0) {
            if (aparelhoContent) aparelhoContent.classList.add('hidden');
            if (aparelhoEmptyState) aparelhoEmptyState.classList.remove('hidden');
        } else {
            if (aparelhoContent) aparelhoContent.classList.remove('hidden');
            if (aparelhoEmptyState) aparelhoEmptyState.classList.add('hidden');
        }
        
        const placeholderText = products.length > 0 ? `Pesquisar entre ${products.length} produtos...` : 'Nenhum produto cadastrado';
        const vendaSearch = document.getElementById('vendaProdutoSearch');
        if (vendaSearch) vendaSearch.placeholder = placeholderText;
        document.getElementById('aparelhoSearch').placeholder = placeholderText;
        if(document.getElementById('adminSearchInput')) document.getElementById('adminSearchInput').placeholder = `Filtrar ${products.length} produtos...`;
        
        if (currentMainSectionId === 'administracao') filterAdminProducts();
        if (currentMainSectionId === 'stock') filterStockProducts();
        
    }, (error) => {
        console.error("Firebase Read Error:", error);
        searchContainers.forEach(c => hideSkeletonLoader(c));
    });
}

async function updateProductInDB(id, data) { 
    try { 
        const antes = data && data.valor !== undefined ? products.find(p => p.id === id) : null;
        await update(ref(db, `products/${id}`), data); 
        if (antes) {   // preço mudou: vira pendência na lista "Alterar no WhatsApp"
            const num = v => typeof v === 'number' ? v : parseBrazilianCurrencyToFloat(v);
            window.ctwZapRegistrar([{ id, nome: data.nome || antes.nome, de: num(antes.valor), para: num(data.valor) }]);
        }
    } catch (error) { 
        console.error(`Erro ao atualizar: ${error.message}`); 
    } 
}

function renderAdminProductList(filteredList = products) {
    const container = document.getElementById('productsListContainer');
    if (!container) return;
    const tags = getTagList();
    if (filteredList.length === 0) {
        container.innerHTML = `
        <div class="text-center p-5">
            <i class="bi bi-journal-x" style="font-size: 4rem; color: var(--text-secondary);"></i>
            <h5 class="mt-3">Nenhum produto encontrado</h5>
            <p class="text-secondary">Adicione um novo produto para começar.</p>
        </div>`;
    } else {
        container.innerHTML = filteredList.map(product => {
            const tagOptions = tags.map(tag => `<option value="${escapeHtml(tag)}" ${product.tag === tag ? 'selected' : ''}>${escapeHtml(tag)}</option>`).join('');
            return `
            <div class="admin-product-accordion" data-id="${product.id}">
                <div class="admin-product-header">
                    <h6 class="product-name-title mb-0">${escapeHtml(product.nome)}</h6>
                    <i class="bi bi-chevron-down"></i>
                </div>
                <div class="admin-product-body">
                    <div class="admin-product-card-grid">
                        <div class="form-group full-width">
                            <label class="form-label">Nome do Produto</label>
                            <input type="text" class="form-control" value="${escapeHtml(product.nome)}" data-field="nome">
                        </div>
                        <div class="form-group">
                            <label class="form-label">Valor</label>
                            <input type="text" class="form-control" value="${(product.valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}" data-field="valor">
                        </div>
                        <div class="form-group">
                            <label class="form-label">Qtd.</label>
                            <input type="number" class="form-control text-center" value="${product.quantidade || 0}" data-field="quantidade" min="0" step="1">
                        </div>
                        <div class="form-group full-width">
                            <label class="form-label">Etiqueta</label>
                            <select class="form-select" data-field="tag">${tagOptions}</select>
                        </div>
                    </div>
                    <div class="admin-product-actions">
                        <div class="form-check form-switch">
                            <input class="form-check-input ignore-toggle-switch-admin" type="checkbox" role="switch" id="ignore-admin-${product.id}" data-id="${product.id}" ${product.ignorarContagem ? 'checked' : ''}>
                            <label class="form-check-label" for="ignore-admin-${product.id}">Ignorar</label>
                        </div>
                        <button class="btn btn-sm btn-outline-danger delete-product-btn" data-id="${product.id}"><i class="bi bi-trash"></i> Apagar</button>
                    </div>
                </div>
            </div>`;
        }).join('');
    }
}

function filterAdminProducts() { 
    const searchTerm = document.getElementById('adminSearchInput').value; 
    renderAdminProductList(!fuse || !searchTerm ? products : fuse.search(searchTerm).map(r => r.item)); 
}

async function importFromPasteOrFile(content) {
    const lines = content.split('\n').filter(line => line.trim());
    const productsToImport = lines.map(line => {
        const parts = line.split('-').map(p => p.trim());
        if (parts.length >= 2) {
            const nome = parts[0];
            const valor = parseBrazilianCurrencyToFloat(parts[1]);
            const quantidade = parts.length > 2 ? parseInt(parts[2], 10) : 1;
            if (nome && !isNaN(valor) && !isNaN(quantidade)) {
                return { nome, valor, quantidade, cores: [], ignorarContagem: false, tag: 'Nenhuma' };
            }
        }
        return null;
    }).filter(Boolean);
    
    if (productsToImport.length > 0) {
        try {
            const updates = {};
            productsToImport.forEach(p => {
                const newKey = push(getProductsRef()).key;
                updates[newKey] = p;
            });
            await update(getProductsRef(), updates);
            showCustomModal({ message: `${productsToImport.length} produtos importados!` });
        } catch (error) {
            showCustomModal({ message: `Erro ao importar: ${error.message}` });
        }
    } else {
        showCustomModal({ message: 'Nenhum produto válido encontrado.' });
    }
}

function exportProducts(format) { 
    const dataStr = format === 'txt' ? products.map(p => `${p.nome} - ${(p.valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`).join('\n') : JSON.stringify(products.map(({id, ...rest}) => rest), null, 2); 
    const blob = new Blob([dataStr], { type: `text/${format === 'txt' ? 'plain' : 'json'}` }); 
    const a = document.createElement('a'); 
    a.href = URL.createObjectURL(blob); 
    a.download = `products.${format}`; 
    document.body.appendChild(a); 
    a.click(); 
    document.body.removeChild(a); 
    URL.revokeObjectURL(a.href); 
}

function showCustomModal({ message, onConfirm, onCancel, showPassword = false, confirmText = 'OK', cancelText = 'Cancelar' }) {
        const isInformational = typeof onConfirm !== 'function' && typeof onCancel !== 'function' && !showPassword;
    
    if (isInformational) {
        const toast = document.getElementById('toastNotification');
        
        // 1. Define o Ícone baseado no texto (Inteligência simples)
        let icon = '<i class="bi bi-info-circle-fill" style="color: var(--primary-color);"></i>'; // Padrão
        toast.className = ''; // Limpa classes antigas (success/error)
        
        const msgLower = message.toLowerCase();
        if (msgLower.includes('sucesso') || msgLower.includes('copiado') || msgLower.includes('salvo') || msgLower.includes('atualizado')) {
            icon = '<i class="bi bi-check-circle-fill"></i>';
            toast.classList.add('success');
        } else if (msgLower.includes('erro') || msgLower.includes('falha') || msgLower.includes('inválido')) {
            icon = '<i class="bi bi-x-circle-fill"></i>';
            toast.classList.add('error');
        }

        // 2. Monta o HTML da Ilha
        toast.innerHTML = `${icon} <span>${message}</span>`;
        
        // 3. Ativa a Animação
        if (toast.currentTimeout) clearTimeout(toast.currentTimeout);
        
        // Pequeno delay para garantir que a animação de "entrada" funcione se já estiver visível
        requestAnimationFrame(() => {
            toast.classList.add('show');
        });

        // 4. Vibraçãozinha de satisfação (Já que adicionamos haptics!)
        if (navigator.vibrate) navigator.vibrate(20);

        toast.currentTimeout = setTimeout(() => {
            toast.classList.remove('show');
        }, 2500); // Fica visível por 2.5s
        
        return;
    }


    const overlay = document.getElementById('customModalOverlay');
    const messageEl = document.getElementById('customModalMessage');
    const passInput = document.getElementById('customModalPasswordInput');
    const okBtn = overlay.querySelector('.btn-ok');
    const cancelBtn = overlay.querySelector('.btn-cancel');
    const buttonsContainer = document.getElementById('customModalButtons');

    const closeModal = () => {
        overlay.classList.remove('active');
    };

    messageEl.textContent = message;
    passInput.value = '';
    passInput.classList.toggle('hidden', !showPassword);
    buttonsContainer.classList.remove('hidden');

    if (typeof onConfirm === 'function') {
        okBtn.textContent = confirmText;
        okBtn.style.display = 'inline-flex';
        okBtn.onclick = () => {
            closeModal();
            onConfirm(passInput.value);
        };
    } else {
        okBtn.style.display = 'none';
    }

    if (typeof onCancel === 'function') {
        cancelBtn.textContent = cancelText;
        cancelBtn.style.display = 'inline-flex';
        cancelBtn.onclick = () => {
            closeModal();
            onCancel();
        };
    } else {
        cancelBtn.style.display = 'none';
    }

    overlay.classList.add('active');
    if (showPassword) {
        passInput.focus();
    }
}

async function deleteAllProducts() { 
    showCustomModal({ 
        message: "Para excluir TODOS os produtos, digite 'excluir'.", 
        showPassword: true, 
        confirmText: "Excluir", 
        onConfirm: async (password) => { 
            if (password === "excluir") { 
                showCustomModal({ 
                    message: "Ação IRREVERSÍVEL. Apagar TUDO?", 
                    confirmText: 'SIM, EXCLUIR', 
                    onConfirm: async () => { 
                        try { 
                            await remove(getProductsRef()); 
                            showCustomModal({message: 'Todos os produtos foram excluídos.'}); 
                        } catch (error) { 
                            showCustomModal({ message: `Erro: ${error.message}` }); 
                        } 
                    }, 
                    onCancel: () => {} 
                }); 
            } else showCustomModal({ message: "Senha incorreta." }); 
        }, 
        onCancel: () => {} 
    }); 
}

function displayDynamicSearchResults(searchTerm, resultsContainerId, onItemClick) { 
    const resultsContainer = document.getElementById(resultsContainerId); 
    resultsContainer.innerHTML = ''; 
    
    // 1. FILTRO DE ETIQUETA (O "Funil" Principal)
    let filteredList = products;
    if (activeTagFilter) {
        // Só deixa passar produtos que têm a etiqueta IGUALZINHA a selecionada
        filteredList = products.filter(p => p.tag === activeTagFilter);
    }

    // 2. FILTRO DE TEXTO (Dentro do que sobrou)
    let finalResults = [];
    
    if (searchTerm && searchTerm.length >= 1) {
        // Cria uma busca nova APENAS dentro da lista filtrada
        const fuseLocal = new Fuse(filteredList, {
            keys: ['nome'],
            threshold: 0.3,
            ignoreLocation: true
        });
        finalResults = fuseLocal.search(searchTerm).map(r => r.item);
    } else if (activeTagFilter) {
        // Se não digitou nada, mostra todos da etiqueta
        finalResults = filteredList;
    }

    // 3. Renderiza
    if (finalResults.length === 0) {
        // Mensagem inteligente de "Não encontrado"
        if (activeTagFilter && searchTerm) {
             resultsContainer.innerHTML = `<div class="list-group-item bg-transparent text-secondary border-0 small">Não achei "${searchTerm}" dentro de "${activeTagFilter}".</div>`;
        } else if (activeTagFilter) {
             resultsContainer.innerHTML = `<div class="list-group-item bg-transparent text-secondary border-0 small">Nenhum produto com a etiqueta "${activeTagFilter}".</div>`;
        }
        // Hint "não cadastrado?" — apenas para a busca de aparelho
        if (searchTerm && searchTerm.length >= 2 && resultsContainerId === 'aparelhoResultsContainer') {
            const hint = document.createElement('a');
            hint.href = '#';
            hint.className = 'search-not-found-hint';
            hint.innerHTML = `🤨🤔Hmm... <strong>"${escapeHtml(searchTerm)}"</strong> parece não estar cadastrado. <span class="hint-action-link">Adicionar agora?</span>`;
            hint.onclick = (e) => { e.preventDefault(); openQuickAddModal(searchTerm, 'aparelho'); };
            resultsContainer.appendChild(hint);
        }
        return; 
    }
    
    // Limita a 15 resultados
    finalResults.slice(0, 15).forEach(product => { 
        const a = document.createElement('a'); 
        a.href = '#'; 
        a.className = 'list-group-item list-group-item-action border-bottom border-secondary border-opacity-10'; 
        a.style.backgroundColor = 'var(--glass-bg)';
        a.style.color = 'var(--text-color)';
        a.innerHTML = `<div class="d-flex justify-content-between"><span ${ctwSemPid(product.id)} class="${ctwSemCls(product.id).trim()}"${ctwSemCls(product.id) ? ' title="Sem estoque no último PDF"' : ''}>${escapeHtml(product.nome)}</span> <span class="fw-bold text-success">${(product.valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</span></div>`; 
        a.onclick = (e) => { e.preventDefault(); onItemClick(product); }; 
        resultsContainer.appendChild(a); 
    }); 
}

function setupFuse() {
    fuse = new Fuse(products, {
        keys: ['nome'],
        includeScore: true,
        // CONFIGURAÇÃO TURBINADA:
        threshold: 0.2,       // Deixamos bem mais rigoroso (antes era 0.3).
        ignoreLocation: true, // O SEGREDO: Ignora se tem emoji no começo, foca só se as letras batem.
        minMatchCharLength: 2,
        useExtendedSearch: true // Entende melhor palavras separadas
    });
}


let currentEditingProductId = null;

// --- DADOS DAS BANDEIRAS (Correção para o botão funcionar) ---
const flagData = {
    visa: { name: 'Visa', icon: 'bi-credit-card-2-front' },
    mastercard: { name: 'Mastercard', icon: 'bi-credit-card-2-back' },
    hiper: { name: 'Hiper', icon: 'bi-credit-card' },
    hipercard: { name: 'Hipercard', icon: 'bi-credit-card' },
    elo: { name: 'Elo', icon: 'bi-credit-card' },
    amex: { name: 'Amex', icon: 'bi-credit-card' }
};

let tempSelectedColors = [];



const colorPalette = [
    { nome: 'Preto', hex: '#212121' }, { nome: 'Branco', hex: '#FFFFFF' }, { nome: 'Cinza Espacial', hex: '#535559' }, { nome: 'Prata', hex: '#E0E0E0' },
    { nome: 'Dourado', hex: '#FFD700' }, { nome: 'Rosê', hex: '#E0BFB8' }, { nome: 'Rosa', hex: '#FFC0CB' }, { nome: 'Rosa Claro', hex: '#FFD1DC' },
    { nome: 'Titânio Natural', hex: '#8A837E' }, { nome: 'Titânio Azul', hex: '#2E435E' }, { nome: 'Titânio Branco', hex: '#F5F5F7'}, { nome: 'Titânio Preto', hex: '#4A4A4A'},
    { nome: 'Azul', hex: '#1565C0' }, { nome: 'Azul-Céu', hex: '#87CEEB' }, { nome: 'Azul-Sierra', hex: '#A9C2D8' }, { nome: 'Verde', hex: '#2E7D32' },
    { nome: 'Verde-Menta', hex: '#98FF98' }, { nome: 'Verde-Alpino', hex: '#597D61' }, { nome: 'Roxo', hex: '#6A1B9A' }, { nome: 'Roxo Profundo', hex: '#4B0082'},
    { nome: 'Lilás', hex: '#C8A2C8' }, { nome: 'Vermelho', hex: '#C62828' }, { nome: 'Laranja', hex: '#F57C00' }, { nome: 'Coral', hex: '#FF7F50' },
    { nome: 'Amarelo', hex: '#FBC02D' }, { nome: 'Creme', hex: '#FFFDD0' }, { nome: 'Grafite', hex: '#455A64' }
];

// A conferência é compartilhada entre aparelhos: o "conferido" mora em cada produto no Firebase (conferidoEm / conferidoPor).
// A marcação antiga, guardada só no aparelho, foi descartada de propósito (a contagem recomeça do zero).
function loadCheckedItems() {
    safeStorage.removeItem(CHECKED_ITEMS_KEY);
    checkedItems = {};
    products.forEach(p => { if (p.conferidoEm) checkedItems[p.id] = { checked: true, timestamp: p.conferidoEm, por: p.conferidoPor || '' }; });
    window.checkedItems = checkedItems;
}

function renderStockList(list) {
    const container = document.getElementById('stockTableBody');
    if (!container) return;
    
    // --- CÓDIGO NOVO: ATUALIZA A BARRA DE PROGRESSO ---
    // 1. Pega apenas produtos que contam (ignora os "ignorarContagem")
    const totalInventory = products.filter(p => !p.ignorarContagem);
    const totalCount = totalInventory.length;
    
    // 2. Conta quantos desses estão marcados no checkedItems
    const checkedCount = totalInventory.reduce((acc, p) => {
        return acc + (checkedItems[p.id]?.checked ? 1 : 0);
    }, 0);

    // 3. Calcula a porcentagem
    const percent = totalCount > 0 ? (checkedCount / totalCount) * 100 : 0;

    // 4. Atualiza a tela
    const bar = document.getElementById('stockProgressBar');
    const text = document.getElementById('stockProgressText');
    const count = document.getElementById('stockProgressCount');
    
    // faixa que diz em qual lista você está (contando x ignorados), com cor própria
    const faixa = document.getElementById('stockModoFaixa');
    if (faixa) {
        const nIgn = products.length - totalCount;
        faixa.className = 'stock-modo ' + (onlyShowIgnored ? 'stock-modo-a' : 'stock-modo-v');
        faixa.querySelector('i').className = 'bi ' + (onlyShowIgnored ? 'bi-eye-slash-fill' : 'bi-eye-fill');
        document.getElementById('stockModoTit').textContent = onlyShowIgnored ? `IGNORADOS · ${nIgn} produto${nIgn === 1 ? '' : 's'}` : `CONTANDO · ${totalCount} produto${totalCount === 1 ? '' : 's'}`;
        document.getElementById('stockModoSub').textContent = onlyShowIgnored ? 'Não entram na contagem. Toque no olho do topo para voltar.' : 'O olho riscado lá em cima mostra os ignorados.';
    }

    if (bar) bar.style.width = `${percent}%`;
    if (count) count.textContent = checkedCount;
    if (text) text.textContent = `de ${totalCount} conferidos (${Math.round(percent)}%)`;
    // --------------------------------------------------

    const sortedList = [...list].sort((a, b) => {
        const aIsChecked = checkedItems[a.id]?.checked || false;
        const bIsChecked = checkedItems[b.id]?.checked || false;
        if (aIsChecked !== bIsChecked) {
            return aIsChecked ? 1 : -1;
        }
        return a.nome.localeCompare(b.nome);
    });
    
    if (sortedList.length === 0) {
        container.innerHTML = `<div class="text-center p-5"><i class="bi bi-box-seam" style="font-size: 3rem; color: var(--text-secondary);"></i><h5 class="mt-3">Nenhum produto para exibir.</h5><p class="text-secondary">Verifique os filtros ou adicione produtos na Administração.</p></div>`;
    } else {
        container.innerHTML = sortedList.map(product => {
            const isChecked = checkedItems[product.id]?.checked || false;
            const cardClass = isChecked ? 'is-checked' : 'not-checked';
            return `
            <div class="stock-item-card ${cardClass}${product.ignorarContagem ? ' is-ignored' : ''}" data-id="${product.id}">
                <div class="stock-item-main">
                    <div class="product-info">
                        <div class="product-name">${escapeHtml(product.nome)}</div>
                        ${product.ignorarContagem ? `<div class="stock-chips"><span class="stock-chip">Ignorado</span>${product.ignorarSempre ? '<span class="stock-chip" data-dev-only>Ignorar sempre · PDF não mexe</span>' : ''}</div>` : ''}
                        <div class="product-colors-display">${(product.cores || []).map(cor => `<div class="color-swatch-sm" style="background-color:${cor.hex};" title="${cor.nome}"></div>`).join('')}</div>
                    </div>
                    <div class="form-check form-switch d-flex align-items-center">
                        <input class="form-check-input stock-checked-toggle" type="checkbox" title="Marcar como conferido" id="check-${product.id}" data-id="${product.id}" ${isChecked ? 'checked' : ''}>
                    </div>
                </div>
                <div class="stock-item-controls">
                    <div class="input-group input-group-sm">
                        <button class="btn btn-outline-secondary stock-qty-btn" data-change="-1" aria-label="Diminuir">-</button>
                        <input type="number" class="form-control text-center stock-qty-input px-1" value="${product.quantidade || 0}" min="0" step="1" style="max-width: 70px;">
                        <button class="btn btn-outline-secondary stock-qty-btn" data-change="1" aria-label="Aumentar">+</button>
                    </div>
                    <div class="d-flex align-items-center gap-2">
                        <button class="btn btn-sm btn-secondary open-color-picker-btn" data-id="${product.id}" title="Editar Cores"><i class="bi bi-palette-fill"></i></button>
                        <button class="btn btn-sm btn-secondary ignore-toggle-btn${product.ignorarContagem ? ' on' : ''}" data-id="${product.id}" title="${product.ignorarContagem ? 'Mostrar na contagem' : 'Ignorar na contagem'}">
                            <i class="bi ${product.ignorarContagem ? 'bi-eye-slash-fill' : 'bi-eye-fill'}"></i>
                        </button>
                        <button class="btn btn-sm ignore-always-btn${product.ignorarSempre ? ' on' : ''}" data-dev-only data-id="${product.id}" aria-pressed="${!!product.ignorarSempre}">Ignorar sempre${product.ignorarSempre ? ' ✓' : ''}</button>
                    </div>
                </div>
            </div>`;
        }).join('');
    }
}


function filterStockProducts() {
    const searchTerm = document.getElementById('stockSearchInput').value;
    let baseList;
    
    // Filtra primeiro quem está ignorado ou não
    if (onlyShowIgnored) {
        baseList = products.filter(p => p.ignorarContagem);
    } else {
        baseList = products.filter(p => !p.ignorarContagem);
    }

    // Configuração de busca ESPECIAL para o estoque (Mais exata)
    const fuseInstance = new Fuse(baseList, { 
        keys: ['nome'], 
        threshold: 0.2,       // Rigoroso: Evita mostrar "X7" quando digita "F7"
        ignoreLocation: true, // Ignora os emojis atrapalhando o começo da frase
        useExtendedSearch: true 
    });

    // Se não tiver nada escrito, mostra tudo. Se tiver, usa a busca inteligente.
    const filtered = !searchTerm ? baseList : fuseInstance.search(searchTerm).map(r => r.item);

    // Hint "não cadastrado?" — exibido perto do campo de busca
    const stockHint = document.getElementById('stockNotFoundHint');
    if (stockHint) {
        if (searchTerm && searchTerm.length >= 2 && filtered.length === 0) {
            stockHint.innerHTML = `<a href="#" class="search-not-found-hint stock-hint" id="stockAddHintLink">Hmm... <strong>"${escapeHtml(searchTerm)}"</strong> parece não estar cadastrado. <span class="hint-action-link">Adicionar agora?</span></a>`;
            const link = document.getElementById('stockAddHintLink');
            if (link) link.onclick = (e) => { e.preventDefault(); openQuickAddModal(searchTerm, 'stock'); };
        } else {
            stockHint.innerHTML = '';
        }
    }

    renderStockList(filtered);
}


// Relatório do Estoque em PDF (jsPDF, como o contrato): a janela de impressão do navegador não existe no app do celular.
// As fontes do PDF não têm emoji; o emoji do começo do nome (🍏 🟡 🔵…) é desenhado como imagem, igual ao que o celular mostra.
const CTW_EMOJI_RE = /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu;
const ctwEmojiCache = {};
function ctwEmojiPng(em) {
    if (em in ctwEmojiCache) return ctwEmojiCache[em];
    let png = null;
    try {
        const c = document.createElement('canvas'); c.width = c.height = 96;
        const g = c.getContext('2d');
        g.font = '72px "Noto Color Emoji","Apple Color Emoji","Segoe UI Emoji",sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(em, 48, 52);
        const px = g.getImageData(0, 0, 96, 96).data;
        for (let i = 3; i < px.length; i += 4) { if (px[i] > 0) { png = c.toDataURL('image/png'); break; } }     // vazio = o celular não desenhou o emoji
    } catch (e) { png = null; }
    return (ctwEmojiCache[em] = png);
}
// { emojis: [...do começo], texto } — emoji no meio do nome é descartado (nunca vira "?")
function ctwSepararEmojis(nome) {
    const s = String(nome || '').trim();
    const ini = /^(?:\s*\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)+/u.exec(s);
    const emojis = ini ? (ini[0].match(CTW_EMOJI_RE) || []) : [];
    const resto = s.slice(ini ? ini[0].length : 0).replace(CTW_EMOJI_RE, '').replace(/[\uFE0F\u200D]/g, '').trim();
    return { emojis, texto: resto };
}

function ctwGerarPdfRelatorioEstoque({ produtos, conferidos, titulo, filtro }) {
    const pdf = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
    pdf.setProperties({ title: titulo, creator: 'Central Workcell' });
    const F = CTW_PDF.fonte, L = 10, R = 200, W = R - L, ALT = CTW_PDF.alt;
    const X1 = L, X2 = L + W * 0.5, X3 = L + W * 0.8;          // colunas: Produto 50% · Cores 30% · Quantidade 20%
    const LH = 4.4, EM = 4, PTXT = 10;                          // altura de linha, tamanho do emoji (mm), fonte
    let y = 0;
    const linha = (x1, y1, x2, y2) => { pdf.setDrawColor(204); pdf.setLineWidth(0.2); pdf.line(x1, y1, x2, y2); };
    const cabecalhoTabela = () => {
        pdf.setFillColor(240, 240, 240); pdf.rect(L, y, W, 9, 'F');
        pdf.setDrawColor(204); pdf.setLineWidth(0.2); pdf.rect(L, y, W, 9);
        linha(X2, y, X2, y + 9); linha(X3, y, X3, y + 9);
        pdf.setFont(F, 'bold'); pdf.setFontSize(PTXT); pdf.setTextColor(0);
        pdf.text('Produto', X1 + 2.5, y + 5.9); pdf.text('Cores Disponíveis', X2 + 2.5, y + 5.9); pdf.text('Quantidade', (X3 + R) / 2, y + 5.9, { align: 'center' });
        y += 9;
    };
    pdf.setFont(F, 'bold'); pdf.setFontSize(16); pdf.setTextColor(0);
    pdf.text(ctwPdfTexto(titulo), CTW_PDF.larg / 2, 20, { align: 'center' });
    pdf.setFont(F, 'normal'); pdf.setFontSize(9); pdf.setTextColor(90);
    const agora = new Date();
    pdf.text(`Gerado em: ${agora.toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' })} às ${agora.toLocaleTimeString('pt-BR')}`, CTW_PDF.larg / 2, 26.5, { align: 'center' });
    y = 32;
    if (filtro) { pdf.text(ctwPdfTexto('Filtro: ' + filtro), CTW_PDF.larg / 2, y + 1, { align: 'center' }); y += 5; }
    cabecalhoTabela();
    let faltouConferir = false;
    produtos.forEach(p => {
        const conferido = !!(conferidos[p.id] && conferidos[p.id].checked);
        if (!conferido) faltouConferir = true;
        const { emojis, texto } = ctwSepararEmojis(p.nome);
        const imgs = emojis.map(ctwEmojiPng).filter(Boolean);
        const recuo = imgs.length ? imgs.length * (EM + 0.8) + 0.6 : 0;
        pdf.setFont(F, 'normal'); pdf.setFontSize(PTXT);
        const linhasNome = pdf.splitTextToSize(ctwPdfTexto(texto) + (conferido ? '' : '  (NÃO CONFERIDO)'), (X2 - X1) - 5 - recuo);
        const linhasCor = pdf.splitTextToSize(ctwPdfTexto((p.cores || []).map(c => c.nome).join(', ') || '-'), (X3 - X2) - 5);
        const n = Math.max(linhasNome.length, linhasCor.length, 1), h = Math.max(10.6, n * LH + 4.2);
        if (y + h > ALT - 16) { pdf.addPage(); y = 12; cabecalhoTabela(); pdf.setFont(F, 'normal'); pdf.setFontSize(PTXT); }
        const topo = (hh, k) => y + (h - k * LH) / 2 + 3.3;     // 1ª linha de texto centrada na altura da célula
        if (conferido) pdf.setTextColor(0); else pdf.setTextColor(200, 0, 0);
        pdf.text(linhasNome, X1 + 2.5 + recuo, topo(h, linhasNome.length), { lineHeightFactor: LH / (PTXT * 0.3528) });
        pdf.text(linhasCor, X2 + 2.5, topo(h, linhasCor.length), { lineHeightFactor: LH / (PTXT * 0.3528) });
        pdf.text(String(p.quantidade || 0), (X3 + R) / 2, topo(h, 1), { align: 'center' });
        imgs.forEach((png, i) => pdf.addImage(png, 'PNG', X1 + 2.5 + i * (EM + 0.8), y + (h - linhasNome.length * LH) / 2 + 0.2, EM, EM));
        pdf.setDrawColor(204); pdf.setLineWidth(0.2);
        pdf.rect(L, y, W, h); linha(X2, y, X2, y + h); linha(X3, y, X3, y + h);
        y += h;
    });
    if (faltouConferir) {
        if (y + 10 > ALT - 14) { pdf.addPage(); y = 12; }
        pdf.setFont(F, 'normal'); pdf.setFontSize(8); pdf.setTextColor(85);
        pdf.text('* Itens em vermelho não foram marcados como conferidos.', L, y + 6);
    }
    const n = pdf.getNumberOfPages();
    for (let i = 1; i <= n; i++) { pdf.setPage(i); pdf.setFontSize(8); pdf.setTextColor(120); pdf.text(`Página ${i} de ${n}`, CTW_PDF.larg / 2, ALT - 8, { align: 'center' }); }
    return pdf.output('blob');
}

async function generateStockReport() {
    try {
        const visibleProducts = onlyShowIgnored ? products.filter(p => p.ignorarContagem) : products.filter(p => !p.ignorarContagem);
        const searchTerm = document.getElementById('stockSearchInput').value;
        const fuseInstance = new Fuse(visibleProducts, { keys: ['nome'], threshold: 0.4 });
        const filteredProducts = !searchTerm ? visibleProducts : fuseInstance.search(searchTerm).map(r => r.item);
        if (!filteredProducts.length) { showCustomModal({ message: 'Não há produtos nesta lista para gerar o relatório.' }); return; }
        showCustomModal({ message: 'Gerando o PDF do relatório…' });
        await garantirPdfLibs({ soContrato: true });
        if (!window.jspdf || !window.jspdf.jsPDF) throw new Error('as bibliotecas de PDF não carregaram (verifique a internet)');
        const titulo = onlyShowIgnored ? 'Relatório de Estoque (ignorados)' : 'Relatório de Estoque';
        const blob = ctwGerarPdfRelatorioEstoque({ produtos: filteredProducts, conferidos: checkedItems, titulo, filtro: searchTerm.trim() });
        const d = new Date(), dia = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        await ctwEntregarPdf(blob, `Relatorio-Estoque-${dia}.pdf`, '', '', { titulo, texto: titulo + ' - Workcell Tecnologia', confirma: 'PDF do relatório pronto! Toque em "Compartilhar" para enviar ou salvar.' });
    } catch (err) {
        console.error('[relatório estoque]', err);
        showCustomModal({ message: 'Não consegui gerar o PDF do relatório: ' + ((err && err.message) || err), onConfirm: () => {}, onCancel: () => {}, confirmText: 'OK', cancelText: 'Fechar' });
    }
}

function openColorPicker(productId) {
    currentEditingProductId = productId;
    const product = products.find(p => p.id === productId);
    if (!product) return;
    tempSelectedColors = [...(product.cores || [])];
    document.getElementById('colorPickerProductName').textContent = product.nome;
    renderColorPickerPalette();
    renderSelectedColors();
    document.getElementById('customColorNameInput').value = '';
    document.getElementById('customColorHexInput').value = '#CCCCCC';
    document.getElementById('colorPickerModalOverlay').classList.add('active');
}

function renderColorPickerPalette() {
    const paletteContainer = document.getElementById('colorPalette');
    paletteContainer.innerHTML = colorPalette.map(color => {
        const isSelected = tempSelectedColors.some(sc => sc.hex.toLowerCase() === color.hex.toLowerCase());
        return `<div class="color-swatch-lg ${isSelected ? 'selected' : ''}" style="background-color: ${color.hex}" data-hex="${color.hex}" data-nome="${color.nome}" title="${color.nome}"></div>`;
    }).join('');
}

function renderSelectedColors() {
    const selectedContainer = document.getElementById('selectedColors');
    if (tempSelectedColors.length === 0) {
        selectedContainer.innerHTML = '<p class="text-secondary small">Nenhuma cor selecionada.</p>';
    } else {
        selectedContainer.innerHTML = tempSelectedColors.map(color => `
        <div class="selected-color-tag">
            <div class="color-swatch-sm" style="background-color: ${color.hex}"></div>
            <span>${color.nome}</span>
            <span class="remove-color-btn" data-hex="${color.hex}">&times;</span>
        </div>`).join('');
    }
}

function toggleColorSelection(hex, nome) {
    const index = tempSelectedColors.findIndex(c => c.hex.toLowerCase() === hex.toLowerCase());
    if (index > -1) {
        tempSelectedColors.splice(index, 1);
    } else {
        tempSelectedColors.push({ nome, hex });
    }
    renderColorPickerPalette();
    renderSelectedColors();
}

// ============================================================
// QUICK ADD PRODUCT MODAL
// ============================================================
let _quickAddContext = 'aparelho'; // 'aparelho' ou 'stock'
let _quickAddColors = [];

function renderQuickAddColors() {
    const palette = document.getElementById('quickAddColorPalette');
    const selected = document.getElementById('quickAddSelectedColors');
    if (!palette || !selected) return;
    palette.innerHTML = colorPalette.map(c => {
        const isSel = _quickAddColors.some(s => s.hex.toLowerCase() === c.hex.toLowerCase());
        return `<div class="quick-swatch ${isSel ? 'selected' : ''}" style="background:${c.hex};" title="${c.nome}" data-hex="${c.hex}" data-nome="${c.nome}"></div>`;
    }).join('');
    selected.innerHTML = _quickAddColors.length === 0
        ? '<span class="text-secondary" style="font-size:0.75rem;">Nenhuma cor selecionada</span>'
        : _quickAddColors.map(c => `
            <div class="selected-color-tag">
                <div class="color-swatch-sm" style="background:${c.hex};"></div>
                <span>${c.nome}</span>
                <span class="remove-color-btn" data-hex="${c.hex}">&times;</span>
            </div>`).join('');
    palette.querySelectorAll('.quick-swatch').forEach(el => {
        el?.addEventListener('click', () => {
            const hex = el.dataset.hex; const nome = el.dataset.nome;
            const idx = _quickAddColors.findIndex(c => c.hex.toLowerCase() === hex.toLowerCase());
            if (idx > -1) _quickAddColors.splice(idx, 1); else _quickAddColors.push({ nome, hex });
            renderQuickAddColors();
        });
    });
    selected.querySelectorAll('.remove-color-btn').forEach(el => {
        el?.addEventListener('click', () => {
            _quickAddColors = _quickAddColors.filter(c => c.hex.toLowerCase() !== el.dataset.hex.toLowerCase());
            renderQuickAddColors();
        });
    });
}

function openQuickAddModal(searchTerm, context) {
    _quickAddContext = context || 'aparelho';
    _quickAddColors = [];
    document.getElementById('quickAddProductName').value = searchTerm || '';
    document.getElementById('quickAddProductValue').value = '';
    document.getElementById('quickAddProductQty').value = '1';
    renderQuickAddColors();
    document.getElementById('quickAddModalOverlay').classList.add('active');
    setTimeout(() => document.getElementById('quickAddProductValue').focus(), 150);
}
window.openQuickAddModal = openQuickAddModal;

function getAparelhoFavorites() { return JSON.parse(safeStorage.getItem(APARELHO_FAVORITES_KEY) || '{}'); }
function saveAparelhoFavorites(favorites) { safeStorage.setItem(APARELHO_FAVORITES_KEY, JSON.stringify(favorites)); }

function renderAparelhoFavorites() {
    const container = document.getElementById('aparelhoFavoritosContainer');
    if (!container) return;
    const favorites = getAparelhoFavorites();
    const favoriteNames = Object.keys(favorites);
    if (favoriteNames.length === 0) { container.innerHTML = ''; return; }
    container.innerHTML = favoriteNames.map(name => `
    <div class="favorito">
        <button class="favorito-btn" data-name="${escapeHtml(name)}">${escapeHtml(name)}</button>
        <span class="remove-favorito-btn" data-name="${escapeHtml(name)}">🗑️</span>
    </div>`).join('');
}

function applyAparelhoFavorite(name) {
    const favorites = getAparelhoFavorites();
    const favData = favorites[name];
    if (!favData) return;
    const product = products.find(p => p.nome === favData.productName);
    if (!product) { showCustomModal({ message: `Produto "${favData.productName}" não encontrado.` }); return; }
    handleProductSelectionForAparelho(product);
    document.getElementById('entradaAparelho').value = favData.entryValue ? ctwFmtEntrada(favData.entryValue) : '';
    document.getElementById('valorExtraAparelho').value = favData.additionalValue || '';
    const toggleBtn = document.getElementById('toggleValorExtraBtn');
    const extraContainer = document.getElementById('valorExtraContainer');
    if (favData.additionalValue > 0) {
        toggleBtn.classList.add('is-active');
        extraContainer.classList.add('is-active');
    } else {
        toggleBtn.classList.remove('is-active');
        extraContainer.classList.remove('is-active');
    }
    calculateAparelho();
}

function removeAparelhoFavorite(name) {
    const favorites = getAparelhoFavorites();
    delete favorites[name];
    saveAparelhoFavorites(favorites);
    renderAparelhoFavorites();
}

// ── Aviso de atualização do app ──────────────────────────────────────────────
// Mostra "Atualização encontrada" por cima de tudo enquanto o app baixa a versão nova e reinicia.
function ctwAtualizacaoAvisar(texto) {
    let ov = document.getElementById('ctwUpdOv');
    if (!ov) {
        ov = document.createElement('div');
        ov.id = 'ctwUpdOv';
        ov.className = 'ctw-upd';
        ov.setAttribute('role', 'alertdialog');
        ov.setAttribute('aria-live', 'polite');
        ov.innerHTML = '<div class="ctw-upd-box"><div class="ctw-upd-spin" aria-hidden="true"></div>' +
            '<b>Atualização encontrada</b><span id="ctwUpdTxt"></span></div>';
        document.body.appendChild(ov);
    }
    const t = document.getElementById('ctwUpdTxt');
    if (t) t.textContent = texto || '';
}
function ctwAtualizacaoFechar() { document.getElementById('ctwUpdOv')?.remove(); }

// Qual documento (garantia/contrato/orçamento) está aberto na tela com algo digitado? null se nenhum.
function ctwDocAbertoComDados() {
    if (currentMainSectionId !== 'contract') return null;
    const aberto = (id) => { const el = document.getElementById(id); return !!el && !el.classList.contains('hidden') && el.style.display !== 'none'; };
    if (aberto('areaContratoWrapper') && ctwContratoTemDados() && !ctwContratoEmEdicao()) return 'contrato';
    if (aberto('areaBookipWrapper') && ctwFormularioBookipTemDados() && currentEditingBookipId === null) return ctwEhOrcamento() ? 'orcamento' : 'garantia';
    return null;
}

// Recarrega para usar a versão nova, mas espera acabar o que não pode ser interrompido
// (análise do CreditoScan em andamento) para não perder o trabalho.
function ctwRecarregarQuandoLivre() {
    const ocupado = () => typeof window._csOcupado === 'function' && window._csOcupado();
    const ir = () => {
        // O que está sendo digitado vai para o rascunho antes de recarregar, e a tela de Documentos reabre sozinha depois.
        try { window.ctwSalvarRascunhosAgora && window.ctwSalvarRascunhosAgora(); } catch (e) {}
        try {
            sessionStorage.setItem('ctwAtualizandoEm', String(Date.now()));
            const doc = ctwDocAbertoComDados();
            if (doc) sessionStorage.setItem('ctwReabrirDoc', doc);
        } catch (e) {}
        window.location.reload();
    };
    if (!ocupado()) { setTimeout(ir, 1200); return; }
    ctwAtualizacaoAvisar('Pronto! Reinicio assim que a análise em andamento terminar.');
    const espera = setInterval(() => { if (!ocupado()) { clearInterval(espera); setTimeout(ir, 1200); } }, 2000);
}

// Depois que o app reinicia numa versão diferente da última vista, avisa uma vez.
function ctwAvisarVersaoNova() {
    try {
        const atual = ((document.getElementById('ctwVersaoApp')?.textContent || '').match(/ctw-\d+/) || [])[0];
        if (!atual) return;
        const vista = localStorage.getItem('ctwVersaoVista');
        localStorage.setItem('ctwVersaoVista', atual);
        if (!vista || vista === atual) return;
        const t = document.createElement('div');
        t.className = 'ctw-upd-toast';
        t.textContent = '✅ App atualizado (' + atual + ')';
        document.body.appendChild(t);
        setTimeout(() => t.remove(), 3500);
    } catch (e) {}
}

function setupPWA() {
    // Resolve URL base para que ícones relativos funcionem dentro do blob manifest
    const base = window.location.href.replace(/\/[^\/]*$/, '/');
    let manifestData = document.getElementById('manifest-data').textContent;
    // Substitui caminhos relativos de ícones por URLs absolutas
    manifestData = manifestData
        .replace(/"icon-192\.png"/g,  '"' + base + 'icon-192.png"')
        .replace(/"icon-512\.png"/g,  '"' + base + 'icon-512.png"')
        .replace(/"icon-1024\.png"/g, '"' + base + 'icon-1024.png"');
    const manifestBlob = new Blob([manifestData], {type: 'application/json'});
    const manifestURL = URL.createObjectURL(manifestBlob);
    document.querySelector('link[rel="manifest"]').setAttribute('href', manifestURL);
    
    if ('serviceWorker' in navigator) {
        // Usa URL relativa — funciona tanto em github.io/repo/ quanto em domínio próprio
        const swUrl = new URL('sw.js', window.location.href).href;
        navigator.serviceWorker.register(swUrl)
            .then(reg => {
                console.log('✅ SW registrado:', reg.scope);

                // FIX: sem isso, o navegador podia continuar servindo arquivos
                // antigos do cache do Service Worker por dias, mesmo com F5 —
                // "as mudanças não aparecem" era esse cache, não o código.
                // Checa updates toda vez que o app abre/volta ao primeiro plano.
                reg.update();
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') reg.update();
                });

                // Nova versão encontrada: mostra o aviso "Atualização encontrada", espera ela
                // assumir o controle e recarrega o app sozinho.
                reg.addEventListener('updatefound', () => {
                    const novoSW = reg.installing;
                    // Sem SW controlando a página = primeira instalação, não é atualização.
                    if (!novoSW || !navigator.serviceWorker.controller) return;
                    // Trava contra recarregar em loop (ex.: duas atualizações seguidas em segundos)
                    try {
                        if (Date.now() - Number(sessionStorage.getItem('ctwAtualizandoEm') || 0) < 15000) return;
                    } catch (e) {}
                    ctwAtualizacaoAvisar('Atualizando o app…');
                    let recarregou = false;
                    const concluir = () => {
                        if (recarregou) return;
                        recarregou = true;
                        ctwAtualizacaoAvisar('Pronto! Reiniciando…');
                        ctwRecarregarQuandoLivre();
                    };
                    novoSW.addEventListener('statechange', () => {
                        if (novoSW.state === 'activated') concluir();
                        // Se por algum motivo não chegar a ativar, recarrega assim mesmo logo depois de instalar
                        else if (novoSW.state === 'installed') setTimeout(concluir, 3000);
                        else if (novoSW.state === 'redundant') ctwAtualizacaoFechar();
                    });
                    // Segurança: se nada acontecer em 30s, tira o aviso para não travar a tela
                    setTimeout(() => { if (!recarregou) ctwAtualizacaoFechar(); }, 30000);
                });
            })
            .catch(err => console.warn('SW falhou:', err));
    }
}

function formatCurrency(value) {
    return value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function calculateContractPayments() {
    // ── NOVA LÓGICA: usuário digita parcela → sistema calcula total e prazo ──
    const parcelas    = parseInt(document.getElementById('numeroParcelas')?.value, 10) || 0;
    const entrada     = parseFloat(document.getElementById('valorEntrada')?.value)     || 0;
    const valorParc   = parseFloat(document.getElementById('valorParcela')?.value)     || 0;
    const frequencia  = document.getElementById('tipoParcela')?.value || 'mensais';

    // Valor Total = entrada + (parcela × nº parcelas)
    const total = entrada + (valorParc * parcelas);
    const saldo = total - entrada; // = valorParc * parcelas

    // Preenche campos hidden usados pelo contrato e pelo Firebase
    const hiddenTotal = document.getElementById('valorTotal');
    if (hiddenTotal) hiddenTotal.value = total.toFixed(2);

    // Exibe formatado
    const dispTotal = document.getElementById('valorTotalDisplay');
    if (dispTotal) dispTotal.value = total > 0 ? formatCurrency(total) : '—';

    const dispSaldo = document.getElementById('saldoRestante');
    if (dispSaldo) dispSaldo.value = saldo > 0 ? formatCurrency(saldo) : '0,00';

    // Calcula prazo automaticamente: 
    //   mensais   → parcelas meses
    //   quinzenais → parcelas × 0.5 meses (arredondado)
    //   semanais  → parcelas semanas (exibe como "X semanas")
    let prazoTexto = '—';
    let prazoValor = '';
    if (parcelas > 0) {
        if (frequencia === 'mensais') {
            prazoValor = String(parcelas);
            prazoTexto = parcelas === 1 ? '1 mês' : `${parcelas} meses`;
        } else if (frequencia === 'quinzenais') {
            const meses = Math.round(parcelas * 0.5 * 10) / 10;
            prazoValor = String(meses);
            prazoTexto = meses === 1 ? '1 mês' : `${meses} meses`;
        } else if (frequencia === 'semanais') {
            prazoValor = String(parcelas); // em semanas
            prazoTexto = parcelas === 1 ? '1 semana' : `${parcelas} semanas`;
        }
    }

    // Campo oculto que alimenta contrato (safeSet 'prevPrazo' lê 'contratoPrazo')
    const hiddenPrazo = document.getElementById('contratoPrazo');
    if (hiddenPrazo) hiddenPrazo.value = prazoValor;

    // Campo de exibição readonly
    const dispPrazo = document.getElementById('contratoPrazoDisplay');
    if (dispPrazo) dispPrazo.value = prazoTexto;
}

// Gera um código interno único para o contrato, formato DDMM-XXX (ex: 2609-001).
// Usa transação atômica no Firebase (contadores/contratoSeq/DDMM) para garantir
// que dois contratos criados ao mesmo tempo por usuários diferentes NUNCA
// recebam o mesmo número — mesmo que caiam no mesmo instante.
// O código é interno (busca/organização): não aparece no PDF do contrato.
async function gerarCodigoContrato() {
    const agora = new Date();
    const dd = String(agora.getDate()).padStart(2, '0');
    const mm = String(agora.getMonth() + 1).padStart(2, '0');
    const chaveDia = dd + mm; // ex: "2609"

    const contadorRef = ref(db, 'contadores/contratoSeq/' + chaveDia);
    const resultado = await runTransaction(contadorRef, (valorAtual) => (valorAtual || 0) + 1);
    const seq = resultado.snapshot.val() || 1;

    return chaveDia + '-' + String(seq).padStart(3, '0');
}

function numeroPorExtenso(numero, tipo = 'normal') {
    const unidades = ["", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove"];
    const especiais = ["dez", "onze", "doze", "treze", "catorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove"];
    const dezenas = ["", "", "vinte", "trinta", "quarenta", "cinquenta", "sessenta", "setenta", "oitenta", "noventa"];
    const centenas = ["", "cento", "duzentos", "trezentos", "quatrocentos", "quinhentos", "seiscentos", "setecentos", "oitocentos", "novecentos"];
    
    const converterGrupo = (n) => {
        if (n === 0) return "";
        if (n === 100) return "cem";
        if (n < 0) return "";
        let str = "";
        let c = Math.floor(n / 100);
        let d = Math.floor((n % 100) / 10);
        let u = n % 10;
        if (c > 0) {
            str += centenas[c];
            if (n % 100 !== 0) str += " e ";
        }
        if (d === 1) {
            str += especiais[u];
        } else {
            if (d > 1) {
                str += dezenas[d];
                if (u > 0) str += " e ";
            }
            if (u > 0) {
                str += unidades[u];
            }
        }
        return str;
    };
    
    if (tipo === 'moeda') {
        const valor = parseFloat(numero) || 0;
        if (valor === 0) return "zero reais";
        const parteInteira = Math.floor(valor);
        const parteDecimal = Math.round((valor - parteInteira) * 100);
        let strInteira = "";
        
        if (parteInteira > 0) {
            const mil = Math.floor(parteInteira / 1000);
            const resto = parteInteira % 1000;
            if (mil > 0) {
                strInteira += (mil === 1 ? "mil" : converterGrupo(mil) + " mil");
                if (resto > 0) strInteira += (resto < 100 || resto % 100 === 0 ? " e " : " ");
            }
            if (resto > 0) {
                strInteira += converterGrupo(resto);
            }
            strInteira += (parteInteira === 1 ? " real" : " reais");
        }
        
        let strDecimal = "";
        if (parteDecimal > 0) {
            strDecimal += converterGrupo(parteDecimal);
            strDecimal += (parteDecimal === 1 ? " centavo" : " centavos");
        }
        
        if (strInteira && strDecimal) return strInteira + " e " + strDecimal;
        return strInteira || strDecimal || "zero reais";
    } else {
        if (numero === 0) return "zero";
        return converterGrupo(numero);
    }
}

// ============================================================
// 📄 CONTRATO DE LOCAÇÃO — construtor ÚNICO
// A prévia, o PDF e o "Reenviar" usam exatamente o mesmo texto, montado
// por montarContratoHtml(). Antes havia um template com <strong id="prevX">
// preenchido depois por getElementById (frágil: campo opcional vazio,
// IDs duplicados e o conteúdo dependendo do DOM do formulário).
// ============================================================

// Converte "1.592,00", "1592.00", "R$ 300,00" ou número em Number (0 se inválido).
function ctwNumeroBR(v) {
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    let s = String(v == null ? '' : v).replace(/R\$|\s/g, '');
    if (!s) return 0;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    const n = parseFloat(s);
    return isFinite(n) ? n : 0;
}

// Moeda pt-BR sem depender do ICU do aparelho (WebViews antigos formatam diferente).
function ctwFmtMoeda(v) {
    const [int, dec] = ctwNumeroBR(v).toFixed(2).split('.');
    return int.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + dec;
}

function ctwFmtData(d) {
    if (!(d instanceof Date) || isNaN(d)) return '';
    return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
}

// "5 meses", "8 semanas", "2,5 meses" (quinzenais). Vazio se não houver parcelas.
function ctwPrazoContrato(tipoParcela, numeroParcelas) {
    const n = parseInt(numeroParcelas, 10) || 0;
    if (n <= 0) return '';
    if (tipoParcela === 'semanais') return n === 1 ? '1 semana' : `${n} semanas`;
    if (tipoParcela === 'quinzenais') {
        const m = Math.round(n * 0.5 * 10) / 10;
        return m === 1 ? '1 mês' : `${String(m).replace('.', ',')} meses`;
    }
    return n === 1 ? '1 mês' : `${n} meses`;
}

// ── 1º vencimento: sugestão (contrato + 1 período) e aviso quando foge do normal ──
// <venc-helpers> (funções puras: testadas sem tela)
const CTW_VENC_TOLERANCIA = { mensais: 4, quinzenais: 3, semanais: 2 };   // dias a mais que o vendedor pode dar ao cliente
const CTW_VENC_ROTULO = { mensais: '1 mês', quinzenais: '15 dias', semanais: '7 dias' };
function ctwIsoLocal(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function ctwIsoParaData(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    return (d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3]) ? d : null;
}
function ctwFmtBR(d) { return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear(); }
function ctwSomarDias(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
// +1 mês no mesmo dia; se o dia não existe no mês seguinte (31/01), vai para o último dia dele (28 ou 29/02)
function ctwSomarMes(d) {
    const ultimo = new Date(d.getFullYear(), d.getMonth() + 2, 0).getDate();
    return new Date(d.getFullYear(), d.getMonth() + 1, Math.min(d.getDate(), ultimo));
}
function ctwVencPadrao(tipo, base) {
    const b = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    return tipo === 'semanais' ? ctwSomarDias(b, 7) : tipo === 'quinzenais' ? ctwSomarDias(b, 15) : ctwSomarMes(b);
}
// Datas normais: do padrão até padrão + tolerância
function ctwVencJanela(tipo, base) {
    const min = ctwVencPadrao(tipo, base), n = CTW_VENC_TOLERANCIA[tipo] !== undefined ? CTW_VENC_TOLERANCIA[tipo] : 4;
    const datas = [];
    for (let i = 0; i <= n; i++) datas.push(ctwSomarDias(min, i));
    return { min, max: datas[n], datas };
}
// null = dentro do normal (ou vazio); senão, o texto do aviso
function ctwVencAvaliar(iso, tipo, base) {
    const d = ctwIsoParaData(iso);
    if (!d) return null;
    const j = ctwVencJanela(tipo, base), b = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    if (d >= j.min && d <= j.max) return null;
    const dias = Math.round((d - b) / 864e5);
    const normal = 'O normal é de ' + ctwFmtBR(j.min) + ' a ' + ctwFmtBR(j.max) + ' (' + CTW_VENC_ROTULO[tipo || 'mensais'] + ' depois do contrato, com pouca tolerância).';
    if (dias <= 0) return 'O 1º vencimento (' + ctwFmtBR(d) + ') é ANTES (ou no mesmo dia) da data do contrato (' + ctwFmtBR(b) + '). ' + normal;
    if (d < j.min) return 'O 1º vencimento (' + ctwFmtBR(d) + ') fica só ' + dias + (dias === 1 ? ' dia' : ' dias') + ' depois do contrato. ' + normal;
    return 'O 1º vencimento (' + ctwFmtBR(d) + ') está ' + Math.round((d - j.max) / 864e5) + ' dia(s) depois do limite normal. ' + normal;
}
// </venc-helpers>

// Data de referência do contrato: hoje (contrato novo) ou a data ORIGINAL (editando um salvo)
function ctwDataBaseContrato() {
    const id = document.getElementById('editingBoletoId')?.value || window.currentEditingBoletoId || null;
    if (id) {
        const original = _boletosHistoryCache.find(b => b.id === id);
        if (original) return ctwDadosContratoDoRegistro(original).dataContrato;
    }
    return new Date();
}

// Preenche o 1º vencimento com a sugestão (se o vendedor não escolheu outra data) e desenha os botões de data.
// A data continua LIVRE: é só sugestão; o aviso de data fora do normal aparece ao gerar o contrato.
function ctwVencSincronizar(ev) {
    const inp = document.getElementById('primeiroVencimento');
    const box = document.getElementById('vencChips'), hint = document.getElementById('vencHint');
    if (!inp) return;
    const tipo = document.getElementById('tipoParcela')?.value || 'mensais';
    const base = ctwDataBaseContrato();
    const padrao = ctwIsoLocal(ctwVencPadrao(tipo, base));
    const mexeuNoCampo = !!(ev && ev.target && ev.target.id === 'primeiroVencimento');
    // vazio ou ainda é a sugestão anterior (não foi escolhido à mão) → acompanha frequência/dia
    if (!mexeuNoCampo && (!inp.value || inp.value === window._ctwVencAuto)) {
        inp.value = padrao;
        window._ctwVencAuto = padrao;
    }
    if (!box) return;
    const j = ctwVencJanela(tipo, base);
    box.innerHTML = '';
    j.datas.forEach(d => {
        const iso = ctwIsoLocal(d), sel = inp.value === iso;
        const b = document.createElement('button');
        b.type = 'button'; b.dataset.iso = iso;
        b.textContent = String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + ' ' + ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'][d.getDay()];
        b.style.cssText = 'padding:6px 10px;border-radius:999px;font-size:.8rem;cursor:pointer;border:1px solid ' + (sel ? '#198754' : 'var(--input-border, #555)') + ';background:' + (sel ? '#198754' : 'transparent') + ';color:' + (sel ? '#fff' : 'inherit');
        box.appendChild(b);
    });
    if (hint) {
        const v = ctwIsoParaData(inp.value);
        const extra = (v && tipo === 'mensais' && v.getDate() >= 29) ? ' Atenção: dia ' + v.getDate() + ' não existe em todos os meses.' : '';
        hint.textContent = 'Normal: ' + CTW_VENC_ROTULO[tipo] + ' depois do contrato (' + ctwFmtBR(j.min) + ' até ' + ctwFmtBR(j.max) + '). Pode escolher outra data no calendário se for uma exceção.' + extra;
    }
}

// E-mail do cliente (opcional): só vira link "mailto:" se tiver formato válido; o texto sempre passa por escapeHtml.
// Fica fora de ctwResolverCamposContrato de propósito — o e-mail NÃO sai no contrato/PDF.
function ctwEmailValido(v) {
    return /^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]+$/.test(String(v || '').trim());
}
function ctwEmailHtml(v, vazio) {
    const e = String(v || '').trim();
    if (!e) return vazio || '';
    return ctwEmailValido(e) ? `<a href="mailto:${escapeHtml(e)}">${escapeHtml(e)}</a>` : escapeHtml(e);
}

// Lê o formulário aberto → objeto simples (mesmos nomes do registro salvo no Firebase).
function ctwDadosContratoDoFormulario() {
    const val = (id) => (document.getElementById(id)?.value ?? '').toString().trim();
    const num = (id) => parseFloat(document.getElementById(id)?.value) || 0;
    const numeroParcelas = parseInt(document.getElementById('numeroParcelas')?.value, 10) || 0;
    const valorEntrada = num('valorEntrada');
    const valorParcela = num('valorParcela');
    return {
        compradorNome: val('compradorNome'),
        compradorCpf: val('compradorCpf'),
        compradorRg: val('compradorRg'),
        compradorTelefone: val('compradorTelefone'),
        compradorEmail: val('compradorEmail').toLowerCase(),   // opcional; só cadastro/histórico, NUNCA vai para o PDF
        compradorContatoEmergencia: val('compradorContatoEmergencia'),   // idem: só histórico e "Copiar dados"
        compradorEndereco: val('compradorEndereco'),
        produtoModelo: val('produtoModelo'),
        produtoImei: val('produtoImei'),
        aparelhoEstado: val('aparelhoEstado') || 'Novo',
        aparelhoAcessorios: val('aparelhoAcessorios'),
        tipoParcela: val('tipoParcela') || 'mensais',
        numeroParcelas,
        valorEntrada,
        valorParcela,
        saldoRestante: valorParcela * numeroParcelas,
        valorTotal: valorEntrada + valorParcela * numeroParcelas,
        primeiroVencimento: val('primeiroVencimento'),
        dataContrato: new Date()
    };
}

// Lê um registro salvo (histórico) → mesmo formato. A data do contrato é a ORIGINAL.
function ctwDadosContratoDoRegistro(b) {
    const numeroParcelas = parseInt(b.numeroParcelas, 10) || 0;
    const valorParcela = ctwNumeroBR(b.valorParcela);
    const valorEntrada = ctwNumeroBR(b.valorEntrada);
    const saldoRestante = valorParcela * numeroParcelas;
    let data = new Date(Number(b.criadoEmTs) || Date.parse(b.criadoEm));
    if (isNaN(data)) data = new Date();
    return {
        compradorNome: b.compradorNome || '',
        compradorCpf: b.compradorCpf || '',
        compradorRg: b.compradorRg || '',
        compradorTelefone: b.compradorTelefone || '',
        compradorEmail: b.compradorEmail || '',
        compradorContatoEmergencia: b.compradorContatoEmergencia || '',
        compradorEndereco: b.compradorEndereco || '',
        produtoModelo: b.produtoModelo || '',
        produtoImei: b.produtoImei || '',
        aparelhoEstado: b.aparelhoEstado || 'Novo',
        aparelhoAcessorios: b.aparelhoAcessorios || '',
        tipoParcela: b.tipoParcela || 'mensais',
        numeroParcelas,
        valorEntrada,
        valorParcela,
        saldoRestante,
        valorTotal: ctwNumeroBR(b.valorTotal) || (valorEntrada + saldoRestante),
        primeiroVencimento: b.primeiroVencimento || '',
        dataContrato: data
    };
}

// Todo texto do cliente passa por escapeHtml; campo opcional vazio nunca deixa buraco.
function ctwResolverCamposContrato(d) {
    const txt = (v, vazio) => escapeHtml((v == null ? '' : String(v)).trim() || vazio || '');
    let diaVenc = '—', dataVenc = '—';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.primeiroVencimento || '');
    if (m) { diaVenc = m[3]; dataVenc = `${m[3]}/${m[2]}/${m[1]}`; }
    return {
        prevNome: txt(d.compradorNome, '—'),
        prevCPF: txt(d.compradorCpf, '—'),
        prevRG: txt(d.compradorRg, 'Não informado'),
        prevEndereco: txt(d.compradorEndereco, '—'),
        prevTelefone: txt(d.compradorTelefone, 'Não informado'),
        prevModelo: txt(d.produtoModelo, '—'),
        prevIMEI: txt(d.produtoImei, '—'),
        prevEstado: txt(d.aparelhoEstado, 'Novo'),
        prevAcessorios: txt(d.aparelhoAcessorios, 'Nenhum'),
        prevPrazo: txt(ctwPrazoContrato(d.tipoParcela, d.numeroParcelas), '—'),
        prevValorTotal: ctwFmtMoeda(d.valorTotal),
        prevEntrada: ctwFmtMoeda(d.valorEntrada),
        prevSaldoRestante: ctwFmtMoeda(d.saldoRestante),
        prevQtdParcelas: String(parseInt(d.numeroParcelas, 10) || 0),
        prevTipoParcela: txt(d.tipoParcela, 'mensais'),
        prevValorParcela: ctwFmtMoeda(d.valorParcela),
        prevVencimento: diaVenc,
        prevDataVencimento: dataVenc,
        prevDataAtual: ctwFmtData(d.dataContrato) || ctwFmtData(new Date()),
        prevAssinaturaNome: txt(d.compradorNome, '—'),
        prevAssinaturaCPF: txt(d.compradorCpf, '—')
    };
}

const CTW_CT_TITULO = 'font-weight:bold;margin:12px 0 4px;text-transform:uppercase;';

// Cada item é um bloco que NUNCA é cortado ao meio na paginação do PDF.
const CTW_CONTRATO_FRAGMENTOS = [
    (V) => `
<h4 style="text-align:center;font-weight:bold;font-size:10.5pt;line-height:1.4;margin:0 0 16px;">CONTRATO PARTICULAR DE LOCAÇÃO DE BEM MÓVEL (SMARTPHONE)<br>COM OPÇÃO DE AQUISIÇÃO, GARANTIAS E CONFISSÃO DE DÍVIDA</h4>
<p>Pelo presente instrumento particular, as partes abaixo identificadas:</p>
<p><strong>LOCADORA:</strong><br>
WHORKCELL TECNOLOGIA E SERVIÇOS LTDA, pessoa jurídica de direito privado, inscrita no CNPJ nº 50.299.715/0001-65, com sede em Av. Goiás, nº 4118, sala 05, St. Crimeia Oeste, Goiânia – GO, doravante denominada simplesmente LOCADORA.</p>
<p><strong>LOCATÁRIO:</strong><br>
Nome: <strong>${V.prevNome}</strong><br>
CPF: <strong>${V.prevCPF}</strong><br>
RG: <strong>${V.prevRG}</strong><br>
Endereço: <strong>${V.prevEndereco}</strong><br>
Telefone/WhatsApp: <strong>${V.prevTelefone}</strong><br>
Doravante denominado simplesmente LOCATÁRIO.</p>
<p>As partes têm entre si justo e contratado o que segue:</p>`,

    (V) => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 1 – DO OBJETO</div>
<p>1.1. O presente contrato tem por objeto a locação de bem móvel consistente em aparelho celular com as seguintes características:<br>
Marca/Modelo: <strong>${V.prevModelo}</strong><br>
IMEI: <strong>${V.prevIMEI}</strong><br>
Estado: <strong>${V.prevEstado}</strong><br>
Acessórios inclusos: <strong>${V.prevAcessorios}</strong></p>
<p>1.2. O bem permanecerá, durante toda a vigência contratual, como propriedade exclusiva da LOCADORA, não se operando qualquer transferência dominial até eventual aquisição final.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 2 – DA NATUREZA JURÍDICA</div>
<p>2.1. As partes reconhecem expressamente que o presente instrumento configura contrato de locação de bem móvel, nos termos dos artigos 565 e seguintes do Código Civil Brasileiro.<br>
2.2. O presente contrato não constitui compra e venda parcelada, financiamento ou operação de crédito.<br>
2.3. A eventual transferência de propriedade somente ocorrerá após a quitação integral das obrigações assumidas pelo LOCATÁRIO.</p>`,

    (V) => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 3 – DO PRAZO</div>
<p>3.1. O prazo da locação é de <strong>${V.prevPrazo}</strong>, iniciando-se na data de assinatura deste instrumento.<br>
3.2. O contrato poderá ser rescindido antecipadamente nas hipóteses previstas neste instrumento.</p>`,

    (V) => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 4 – DO PREÇO E FORMA DE PAGAMENTO</div>
<p>4.1. Pela locação do bem, o LOCATÁRIO pagará à LOCADORA:<br>
Valor total: R$ <strong>${V.prevValorTotal}</strong><br>
Entrada: R$ <strong>${V.prevEntrada}</strong><br>
Saldo restante: R$ <strong>${V.prevSaldoRestante}</strong><br>
Parcelado em: <strong>${V.prevQtdParcelas}</strong> parcelas <strong>${V.prevTipoParcela}</strong> de R$ <strong>${V.prevValorParcela}</strong>.<br>
4.2. O pagamento será realizado mediante boleto bancário com vencimento todo dia <strong>${V.prevVencimento}</strong> do período, com início em <strong>${V.prevDataVencimento}</strong>.<br>
4.3. O não recebimento do boleto não exime o LOCATÁRIO da obrigação de pagamento na data de vencimento.<br>
4.4. O atraso implicará incidência de multa, juros e correção monetária conforme legislação vigente.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 5 – DA POSSE E CONDIÇÃO DE FIEL DEPOSITÁRIO</div>
<p>5.1. O LOCATÁRIO recebe o bem na qualidade de possuidor direto e fiel depositário, obrigando-se a zelar pela sua guarda, conservação e integridade.<br>
5.2. O LOCATÁRIO compromete-se a restituir o bem sempre que solicitado pela LOCADORA nas hipóteses previstas neste contrato.<br>
5.3. A não devolução injustificada do bem poderá caracterizar ilícito civil e, quando cabível, ilícito penal.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 6 – DAS OBRIGAÇÕES DO LOCATÁRIO</div>
<p>O LOCATÁRIO obriga-se a:<br>
I – Utilizar o aparelho de forma adequada e exclusivamente para fins lícitos;<br>
II – Não alienar, ceder, emprestar, sublocar ou transferir o bem a terceiros;<br>
III – Não oferecer o bem em garantia ou penhor;<br>
IV – Não adulterar IMEI, hardware ou software para ocultar identificação;<br>
V – Comunicar imediatamente à LOCADORA qualquer perda, furto, roubo ou dano relevante;<br>
VI – Manter seus dados cadastrais atualizados.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 7 – RESPONSABILIDADE POR PERDA, ROUBO OU DANOS</div>
<p>7.1. O LOCATÁRIO responderá integralmente pela perda, furto, roubo ou danos ao aparelho.<br>
7.2. Tais eventos não extinguem a obrigação de pagamento das parcelas restantes.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 8 – DO BLOQUEIO REMOTO E MONITORAMENTO</div>
<p>8.1. O LOCATÁRIO autoriza expressamente a instalação e utilização de sistemas de segurança, rastreamento e bloqueio remoto do aparelho.<br>
8.2. Em caso de inadimplência, a LOCADORA poderá restringir funcionalidades do dispositivo, independentemente de autorização judicial.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 9 – DA INADIMPLÊNCIA</div>
<p>9.1. O atraso superior a 1 dia implicará mora automática do LOCATÁRIO.<br>
9.2. Em caso de inadimplemento, a LOCADORA poderá:<br>
I – Considerar rescindido o contrato;<br>
II – Exigir a devolução imediata do bem;<br>
III – Realizar bloqueio remoto do aparelho;<br>
IV – Promover a inscrição do nome do LOCATÁRIO nos órgãos de proteção ao crédito;<br>
V – Protestar o débito;<br>
VI – Promover cobrança judicial ou extrajudicial.<br>
9.3. As parcelas pagas não serão devolvidas, por corresponderem à contraprestação pelo uso do bem.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 10 – DA CONFISSÃO DE DÍVIDA</div>
<p>10.1. O LOCATÁRIO reconhece a certeza, liquidez e exigibilidade das obrigações financeiras decorrentes deste contrato.<br>
10.2. O presente instrumento constitui título executivo extrajudicial, nos termos do artigo 784 do Código de Processo Civil.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 11 – DA BUSCA E APREENSÃO</div>
<p>11.1. Em caso de inadimplemento e não devolução voluntária do bem, a LOCADORA poderá promover a retomada do aparelho pelas vias judiciais cabíveis.<br>
11.2. O LOCATÁRIO compromete-se a informar a localização do bem sempre que solicitado.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 12 – DA OPÇÃO DE AQUISIÇÃO</div>
<p>12.1. Após a quitação integral de todas as parcelas, o LOCATÁRIO poderá exercer a opção de aquisição definitiva do bem.<br>
12.2. A transferência da propriedade será formalizada mediante termo de quitação emitido pela LOCADORA.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 13 – DA PROTEÇÃO DE DADOS (LGPD)</div>
<p>13.1. O LOCATÁRIO autoriza o tratamento de seus dados pessoais pela LOCADORA para execução deste contrato, análise de crédito e cobrança, nos termos da Lei nº 13.709/2018.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 14 – DA IRREVOGABILIDADE E IRRETRATABILIDADE</div>
<p>14.1. O presente contrato é celebrado em caráter irrevogável e irretratável, obrigando as partes e seus sucessores.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 15 – DA ASSINATURA DIGITAL</div>
<p>15.1. As partes reconhecem como válida a assinatura eletrônica ou digital realizada por plataformas certificadas, produzindo os mesmos efeitos jurídicos da assinatura manuscrita.</p>`,

    () => `
<div class="section-title" style="${CTW_CT_TITULO}">CLÁUSULA 16 – DO FORO</div>
<p>16.1. Fica eleito o foro da comarca de Goiânia - Goiás, renunciando a qualquer outro por mais privilegiado que seja.</p>`,

    (V) => `
<p style="font-weight:bold;">DECLARAÇÃO FINAL</p>
<p>O LOCATÁRIO declara ter recebido o aparelho em perfeito estado de funcionamento, com todos os acessórios informados, e que leu, compreendeu e concorda integralmente com todas as cláusulas deste contrato.</p>
<p style="text-align:center;margin-top:18px;">Goiânia - GO, <strong>${V.prevDataAtual}</strong></p>
<p style="text-align:center;margin-top:34px;">_________________________________________________________________<br>
<strong>LOCADORA:</strong> WORKCELL TECNOLOGIA E SERVIÇOS LTDA – CNPJ: 50.299.715/0001-65</p>
<p style="text-align:center;margin-top:34px;">_________________________________________________________________<br>
<strong>LOCATÁRIO:</strong> <strong>${V.prevAssinaturaNome}</strong><br>
CPF: <strong>${V.prevAssinaturaCPF}</strong></p>`
];

// Estilo do "papel": largura fixa de 750px (= A4 a 96dpi), independente do tema do app.
const CTW_CT_ESTILO_PAPEL = 'width:750px;box-sizing:border-box;padding:0 28px;background:#fff;color:#000;' +
    "font-family:'Times New Roman',Times,serif;font-size:10pt;line-height:1.5;text-align:justify;" +
    'overflow-wrap:anywhere;word-break:normal;';
// !important: o tema escuro do app define cor/fonte em p, div, strong...; o "papel" do contrato é sempre preto sobre branco.
const CTW_CT_CSS = '.ctw-ct p{margin:0 0 8px}.ctw-ct,.ctw-ct *{color:#000!important;font-family:\'Times New Roman\',Times,serif!important;letter-spacing:normal!important;text-shadow:none!important}';

function ctwEnvolverPapelContrato(innerHtml, estiloExtra = '') {
    return `<div class="ctw-ct" style="${CTW_CT_ESTILO_PAPEL}${estiloExtra}"><style>${CTW_CT_CSS}</style>${innerHtml}</div>`;
}

function montarContratoFragmentosResolvidos(d) {
    const V = ctwResolverCamposContrato(d);
    return CTW_CONTRATO_FRAGMENTOS.map(f => f(V));
}

function montarContratoHtml(d) {
    return ctwEnvolverPapelContrato(montarContratoFragmentosResolvidos(d).join(''));
}

// Mantém #contractPreview (usado por imprimirUniversal) coerente com o formulário.
function populatePreview() {
    const previewContainer = document.getElementById('contractPreview');
    if (previewContainer) previewContainer.innerHTML = montarContratoHtml(ctwDadosContratoDoFormulario());
}

// ------------------------------------------------------------
// PDF DO CONTRATO — texto VETORIAL em folha A4 (jsPDF), sem imagem.
// Antes: cada página era uma foto (html2canvas) montada com cláusulas
// inteiras, o que deixava grandes espaços vazios, pulava de página e
// deixava as letras serrilhadas. Agora o MESMO texto do contrato
// (CTW_CONTRATO_FRAGMENTOS, que também alimenta a prévia) é lido e
// diagramado linha a linha: margens fixas, justificado, quebra de
// página só entre linhas (sem viúva/órfã), título nunca sozinho no fim
// da folha e assinaturas sempre juntas. Letras ficam nítidas e o
// arquivo fica pequeno (~20 KB).
// ------------------------------------------------------------
const CTW_PDF = {
    fonte: 'helvetica',                  // sans padrão (Arial/Google Sans-like), embutida no jsPDF
    larg: 210, alt: 297,                 // mm (A4)
    mEsq: 20, mDir: 20, mTopo: 20, mBase: 22,
    corpoPt: 10, corpoLh: 4.8,           // texto: corpo e altura da linha (mm)
    tituloPt: 11, tituloLh: 5.4,         // títulos de cláusula e do contrato
    pxMm: 0.2646
};

// Largura (mm) SEM kerning: é assim que o jsPDF desenha; getTextWidth() aplica kerning e subestima (palavras coladas).
function ctwPdfW(pdf, txt) {
    return pdf.getStringUnitWidth(txt, { doKerning: false }) * pdf.getFontSize() / pdf.internal.scaleFactor;
}

// Fontes padrão do PDF só desenham Latin-1/Windows-1252; o resto vira letra base (ou "?"), nunca quadrado/corte.
const CTW_PDF_CP1252_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
function ctwPdfTexto(s) {
    let out = '';
    const base = String(s).replace(/[   ]/g, ' ').replace(/[​-‍⁠﻿­]/g, '');
    for (const ch of base) {
        const c = ch.codePointAt(0);
        if (c < 32) out += ' ';
        else if (c < 127 || (c >= 160 && c <= 255) || CTW_PDF_CP1252_EXTRA.includes(ch)) out += ch;
        else if (c < 160) out += '';
        else { const b = ch.normalize('NFD').replace(/[̀-ͯ]/g, ''); out += (b && b.charCodeAt(0) < 127) ? b : '?'; }
    }
    return out;
}

// HTML do fragmento → blocos { logicas:[[{t,b}]], alinhar, pt, lh, mt, mb, manter }
// Reconhece só o que os fragmentos usam: h4, p, div.section-title, <br>, <strong>, text-align:center, margin-top.
function ctwPdfBlocosDoFragmento(html) {
    const C = CTW_PDF;
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const blocos = [];
    tpl.content.childNodes.forEach(no => {
        if (no.nodeType !== 1) return;
        const estilo = (no.getAttribute('style') || '').toLowerCase();
        const h4 = no.tagName === 'H4';
        const titulo = no.classList.contains('section-title');
        const mtPx = /margin-top:\s*(\d+(?:\.\d+)?)px/.exec(estilo);
        const bloco = {
            alinhar: h4 || /text-align:\s*center/.test(estilo) ? 'centro' : (titulo ? 'esq' : 'justificar'),
            pt: h4 || titulo ? C.tituloPt : C.corpoPt,
            lh: h4 || titulo ? C.tituloLh : C.corpoLh,
            mt: titulo ? 3.2 : (mtPx ? parseFloat(mtPx[1]) * C.pxMm : 0),
            mb: h4 ? 4.2 : (titulo ? 1.1 : 2.1),
            manter: titulo,
            logicas: []
        };
        const negrito = h4 || titulo || /font-weight:\s*bold/.test(estilo);
        const linhas = [[]];
        (function andar(n, b) {
            n.childNodes.forEach(c => {
                if (c.nodeType === 3) linhas[linhas.length - 1].push({ t: ctwPdfTexto(c.nodeValue.replace(/\s+/g, ' ')), b });
                else if (c.nodeType === 1) {
                    if (c.tagName === 'BR') linhas.push([]);
                    else andar(c, b || c.tagName === 'STRONG' || c.tagName === 'B');
                }
            });
        })(no, negrito);
        linhas.forEach(runs => {
            while (runs.length && !runs[0].t.replace(/^ +/, '')) runs.shift();
            if (runs.length) runs[0].t = runs[0].t.replace(/^ +/, '');
            while (runs.length && !runs[runs.length - 1].t.replace(/ +$/, '')) runs.pop();
            if (runs.length) runs[runs.length - 1].t = runs[runs.length - 1].t.replace(/ +$/, '');
            if (runs.length) bloco.logicas.push(runs);
        });
        if (bloco.logicas.length) blocos.push(bloco);
    });
    return blocos;
}

// Largura (mm) de um trecho com o estilo (normal/negrito) atual.
function ctwPdfLarg(pdf, pecas) {
    let w = 0;
    for (const s of pecas) { pdf.setFont(CTW_PDF.fonte, s.b ? 'bold' : 'normal'); w += ctwPdfW(pdf, s.t); }
    return w;
}

// Linha lógica → palavras (cada palavra = lista de peças com o mesmo negrito; "R$ <b>1</b>." vira 2 palavras, "<b>x</b>." fica 1).
function ctwPdfPalavras(runs) {
    const palavras = []; let atual = [];
    for (const r of runs) {
        let buf = '';
        for (const ch of r.t) {
            if (ch === ' ') {
                if (buf) { atual.push({ t: buf, b: r.b }); buf = ''; }
                if (atual.length) { palavras.push(atual); atual = []; }
            } else buf += ch;
        }
        if (buf) atual.push({ t: buf, b: r.b });
    }
    if (atual.length) palavras.push(atual);
    return palavras;
}

// Palavra maior que a linha inteira (ex.: endereço/IMEI sem espaços): corta em [cabe, resto] sem perder nenhuma letra.
function ctwPdfCortarPalavra(pdf, pal, max) {
    const cabe = []; let w = 0;
    for (let i = 0; i < pal.length; i++) {
        const s = pal[i];
        pdf.setFont(CTW_PDF.fonte, s.b ? 'bold' : 'normal');
        const chars = Array.from(s.t);
        for (let j = 0; j < chars.length; j++) {
            const cw = ctwPdfW(pdf, chars[j]);
            if (w + cw > max && (cabe.length || j > 0)) {
                const headT = chars.slice(0, j).join('');
                const head = cabe.concat(headT ? [{ t: headT, b: s.b }] : []);
                const resto = [{ t: chars.slice(j).join(''), b: s.b }].concat(pal.slice(i + 1));
                return [head, resto];
            }
            w += cw;
        }
        cabe.push(s);
    }
    return [pal, []];
}

// Quebra de linha gulosa; devolve linhas visuais { palavras, larg, dura }.
function ctwPdfQuebrar(pdf, palavras, max, pt) {
    pdf.setFontSize(pt);
    pdf.setFont(CTW_PDF.fonte, 'normal');
    const esp = ctwPdfW(pdf, ' ');
    const lim = max + 0.01;
    const linhas = []; let atual = [], w = 0;
    const fechar = () => { if (atual.length) linhas.push({ palavras: atual, larg: w }); atual = []; w = 0; };
    for (const pal of palavras) {
        let p = pal, pw = ctwPdfLarg(pdf, p);
        if (pw > lim) {
            fechar();
            while (pw > lim) {
                const [h, resto] = ctwPdfCortarPalavra(pdf, p, max);
                if (!resto.length) break;
                linhas.push({ palavras: [h], larg: ctwPdfLarg(pdf, h), dura: true });
                p = resto; pw = ctwPdfLarg(pdf, p);
            }
        }
        const novo = atual.length ? w + esp + pw : pw;
        if (atual.length && novo > lim) { fechar(); atual = [p]; w = pw; }
        else { atual.push(p); w = novo; }
    }
    fechar();
    return linhas;
}

function ctwPdfMedirBlocos(pdf, blocos, larguraUtil) {
    return blocos.map(b => {
        const linhas = [];
        b.logicas.forEach(runs => {
            if (/^_{5,}$/.test(runs.map(r => r.t).join(''))) { linhas.push({ regra: true, ultima: true }); return; }
            const vis = ctwPdfQuebrar(pdf, ctwPdfPalavras(runs), larguraUtil, b.pt);
            vis.forEach((l, i) => { l.ultima = i === vis.length - 1; linhas.push(l); });
        });
        const ptMm = b.pt * 0.3528;
        return Object.assign({}, b, { linhas, base: (b.lh - ptMm) / 2 + ptMm * 0.78 });
    });
}

// Distribui as linhas pelas folhas. Regras:
//  - quebra só entre linhas; nunca deixa 1 linha sozinha no fim ou no começo de folha;
//  - título de cláusula sempre acompanhado das 2 primeiras linhas do texto;
//  - grupo "juntar" (declaração final + assinaturas) não se parte.
function ctwPdfPaginar(grupos) {
    const C = CTW_PDF, limite = C.alt - C.mBase;
    const paginas = [[]]; let y = C.mTopo;
    const nova = () => { paginas.push([]); y = C.mTopo; };
    const noTopo = () => y <= C.mTopo + 0.01;
    const colocar = (b, ini, qtd) => {
        for (let k = 0; k < qtd; k++) { paginas[paginas.length - 1].push({ y, linha: b.linhas[ini + k], bloco: b }); y += b.lh; }
    };
    for (const g of grupos) {
        if (g.juntar && !noTopo()) {
            const total = g.blocos.reduce((s, b) => s + b.mt + b.linhas.length * b.lh + b.mb, 0);
            if (total > limite - y) nova();
        }
        g.blocos.forEach((b, bi) => {
            const prox = g.blocos[bi + 1];
            let i = 0;
            while (i < b.linhas.length) {
                const mt = noTopo() ? 0 : b.mt;
                const livre = limite - y - mt + 0.01;
                const resta = b.linhas.length - i;
                const cabem = Math.floor(livre / b.lh);
                if (b.manter) {
                    const extra = prox ? b.mb + Math.min(2, prox.linhas.length) * prox.lh : 0;
                    if (!noTopo() && resta * b.lh + extra > livre) { nova(); continue; }
                    y += mt; colocar(b, i, resta); i += resta;
                } else if (resta <= cabem) {
                    y += mt; colocar(b, i, resta); i += resta;
                } else {
                    let qtd = cabem;
                    if (resta - qtd < 2) qtd = resta - 2;          // não deixa linha órfã na folha seguinte
                    if (qtd < 2 && !noTopo()) { nova(); continue; } // não começa com 1 linha só no fim da folha
                    qtd = Math.max(qtd, 1);
                    y += mt; colocar(b, i, qtd); i += qtd; nova();
                }
            }
            y += b.mb;
        });
    }
    return paginas.filter(p => p.length);
}

// Desenha uma linha visual (justificada, centralizada ou à esquerda) na posição calculada.
function ctwPdfDesenharLinha(pdf, op) {
    const C = CTW_PDF, b = op.bloco, l = op.linha;
    const max = C.larg - C.mEsq - C.mDir;
    if (l.regra) {
        const meio = C.larg / 2, yy = op.y + b.lh * 0.72;
        pdf.setDrawColor(0); pdf.setLineWidth(0.25);
        pdf.line(meio - 55, yy, meio + 55, yy);
        return;
    }
    pdf.setFontSize(b.pt);
    pdf.setTextColor(0);
    const yb = op.y + b.base;
    pdf.setFont(CTW_PDF.fonte, 'normal');
    const esp = ctwPdfW(pdf, ' ');
    const n = l.palavras.length;
    const justificar = b.alinhar === 'justificar' && !l.ultima && !l.dura && n > 1;
    let gap = esp;
    if (justificar) { const g = esp + (max - l.larg) / (n - 1); if (g <= esp * 3) gap = g; }
    let x = b.alinhar === 'centro' ? C.mEsq + (max - l.larg) / 2 : C.mEsq;
    if (justificar && gap !== esp) {
        // palavra a palavra, com o espaço esticado
        l.palavras.forEach((pal, k) => {
            pal.forEach(s => { pdf.setFont(CTW_PDF.fonte, s.b ? 'bold' : 'normal'); pdf.text(s.t, x, yb); x += ctwPdfW(pdf, s.t); });
            if (k < n - 1) x += gap;
        });
        return;
    }
    // espaçamento natural: junta trechos de mesmo estilo (texto selecionável/copiável sem cortes)
    const segs = [];
    l.palavras.forEach((pal, k) => {
        pal.forEach(s => {
            const ult = segs[segs.length - 1];
            if (ult && ult.b === s.b) ult.t += s.t; else segs.push({ t: s.t, b: s.b });
        });
        if (k < n - 1) { if (segs.length) segs[segs.length - 1].t += ' '; }
    });
    segs.forEach(s => { pdf.setFont(CTW_PDF.fonte, s.b ? 'bold' : 'normal'); pdf.text(s.t, x, yb); x += ctwPdfW(pdf, s.t); });
}

async function ctwGerarPdfContratoPaginado(dados) {
    await garantirPdfLibs({ soContrato: true });
    if (!window.jspdf || !window.jspdf.jsPDF) throw new Error('as bibliotecas de PDF não carregaram (verifique a internet)');
    const C = CTW_PDF;
    const pdf = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
    pdf.setProperties({ title: 'Contrato de locação', creator: 'Central Workcell' });

    const fragmentos = montarContratoFragmentosResolvidos(dados);
    const larguraUtil = C.larg - C.mEsq - C.mDir;
    const grupos = fragmentos.map((f, i) => ({
        blocos: ctwPdfMedirBlocos(pdf, ctwPdfBlocosDoFragmento(f), larguraUtil),
        juntar: i === fragmentos.length - 1      // declaração final + data + assinaturas
    }));
    const esperadas = grupos.reduce((s, g) => s + g.blocos.reduce((t, b) => t + b.linhas.length, 0), 0);
    const paginas = ctwPdfPaginar(grupos);
    if (!esperadas || paginas.reduce((s, p) => s + p.length, 0) !== esperadas) throw new Error('falha ao paginar o contrato');

    paginas.forEach((ops, i) => {
        if (i > 0) pdf.addPage();
        ops.forEach(op => ctwPdfDesenharLinha(pdf, op));
        pdf.setFont(CTW_PDF.fonte, 'normal');
        pdf.setFontSize(8);
        pdf.setTextColor(120);
        pdf.text(`Página ${i + 1} de ${paginas.length}`, C.larg / 2, C.alt - 10, { align: 'center' });
        pdf.setTextColor(0);
    });
    return pdf.output('blob');
}


// ------------------------------------------------------------
// SALVAR + ENTREGAR O CONTRATO (seguro para internet ruim e celular fraco)
// Regra de ouro: o PDF só é entregue ao cliente DEPOIS do contrato estar
// confirmado no Firebase (histórico). Se a nuvem falhar, nada de PDF e o
// contrato fica guardado no celular (ctw_contrato_pendente) para reenvio —
// sem duplicar, porque a chave do registro é criada uma vez e reaproveitada.
// ------------------------------------------------------------
const CTW_CT_PENDENTE_KEY = 'ctw_contrato_pendente';
let _contratoEmAndamento = false;   // trava de duplo clique (salvar ou reenviar)
let _ultimoContratoSalvo = null;    // { sig, codigo } do último salvo nesta sessão

function ctwLerPendente() {
    try { return JSON.parse(localStorage.getItem(CTW_CT_PENDENTE_KEY) || 'null'); } catch (e) { return null; }
}
function ctwGravarPendente(r) {
    try { localStorage.setItem(CTW_CT_PENDENTE_KEY, JSON.stringify(r)); } catch (e) { /* armazenamento cheio/bloqueado: segue sem rascunho */ }
}
function ctwLimparPendente() {
    try { localStorage.removeItem(CTW_CT_PENDENTE_KEY); } catch (e) {}
}

function ctwComTimeout(promessa, ms, mensagem) {
    let t;
    const limite = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(mensagem)), ms); });
    return Promise.race([promessa, limite]).finally(() => clearTimeout(t));
}

// Aviso que fica na tela até ser trocado/removido (o toast comum some em 2,5s).
function ctwProgresso(msg) {
    let el = document.getElementById('ctwProgressoContrato');
    if (!msg) { if (el) el.remove(); return; }
    if (!el) {
        el = document.createElement('div');
        el.id = 'ctwProgressoContrato';
        el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;left:50%;bottom:90px;transform:translateX(-50%);z-index:100000;max-width:90vw;' +
            'padding:12px 18px;border-radius:14px;background:#111827;color:#fff;font-size:.95rem;display:flex;gap:10px;' +
            'align-items:center;box-shadow:0 6px 24px rgba(0,0,0,.45);';
        el.innerHTML = '<span class="spinner-border spinner-border-sm" aria-hidden="true"></span><span></span>';
        document.body.appendChild(el);
    }
    el.lastElementChild.textContent = msg;
}

// Mensagem que exige um toque em OK (não some sozinha).
function ctwAviso(message) {
    return new Promise(res => showCustomModal({ message, onConfirm: () => res() }));
}
function ctwConfirmar(message, confirmText, cancelText) {
    return new Promise(res => showCustomModal({
        message, confirmText, cancelText, onConfirm: () => res(true), onCancel: () => res(false)
    }));
}

// Chave do cadastro de clientes: CPF (só dígitos) ou "nome_telefone" quando não há CPF.
function ctwClienteId(nome, cpf, tel) {
    const cpfLimpo = String(cpf || '').replace(/\D/g, '');
    if (cpfLimpo.length > 5) return cpfLimpo;
    const nomeLimpo = String(nome || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const telLimpo = String(tel || '').replace(/\D/g, '');
    return `${nomeLimpo}_${telLimpo}`;
}

// Contrato salvo com e-mail → guarda o e-mail no cadastro do cliente (só se ele já existir:
// contrato não cria cliente). Atualiza apenas o campo "email"; nunca bloqueia nem quebra o contrato.
async function ctwSincronizarEmailCliente(d) {
    try {
        const email = String((d && d.compradorEmail) || '').trim().toLowerCase();
        if (!email || !ctwEmailValido(email)) return;
        const id = ctwClienteId(d.compradorNome, d.compradorCpf, d.compradorTelefone);
        if (!id) return;
        const cliente = (window.dbClientsCache || []).find(c => c.id === id);
        if (!cliente || String(cliente.email || '').trim().toLowerCase() === email) return;
        await update(ref(db, 'clientes/' + id), { email });
    } catch (e) { console.warn('E-mail do cliente não sincronizado:', e); }
}

// Registro como vai para o Firebase (campos de criação ficam de fora na edição).
function ctwRegistroParaFirebase(d) {
    return {
        compradorNome: d.compradorNome,
        compradorCpf: d.compradorCpf,
        compradorRg: d.compradorRg,
        compradorTelefone: d.compradorTelefone,
        compradorEmail: d.compradorEmail || '',
        compradorContatoEmergencia: d.compradorContatoEmergencia || '',
        compradorEndereco: d.compradorEndereco,
        produtoModelo: d.produtoModelo,
        produtoImei: d.produtoImei,
        aparelhoEstado: d.aparelhoEstado,
        aparelhoAcessorios: d.aparelhoAcessorios,
        contratoPrazo: document.getElementById('contratoPrazo')?.value || '',
        valorTotal: d.valorTotal,
        valorEntrada: d.valorEntrada,
        saldoRestante: ctwFmtMoeda(d.saldoRestante),
        numeroParcelas: d.numeroParcelas,
        valorParcela: ctwFmtMoeda(d.valorParcela),
        tipoParcela: d.tipoParcela,
        primeiroVencimento: d.primeiroVencimento
    };
}

// Grava (ou regrava) no Firebase. Idempotente: a mesma chave nunca gera dois contratos.
async function ctwGravarContratoNuvem(r) {
    const alvo = ref(db, 'boletos/' + r.key);
    if (r.editId) {
        const existe = await get(alvo);
        if (!existe.exists()) {
            const err = new Error('este contrato foi excluído por outra pessoa');
            err.definitivo = true;   // repetir não resolve
            throw err;
        }
        await update(alvo, { ...r.dados, editadoEm: new Date().toISOString(), editadoPor: currentUserProfile || 'Desconhecido' });
        return;
    }
    if (!r.codigoInterno) {
        r.codigoInterno = await gerarCodigoContrato();
        ctwGravarPendente(r);
    }
    await set(alvo, {
        ...r.dados,
        codigoInterno: r.codigoInterno,
        criadoEm: new Date().toISOString(),
        criadoEmTs: serverTimestamp(),   // hora do SERVIDOR: relógio errado do celular não esconde o contrato
        criadoPor: currentUserProfile || 'Desconhecido'
    });
}

async function ctwSalvarContratoComSeguranca(r) {
    if (navigator.onLine === false) throw new Error('o celular está sem internet');
    await ctwComTimeout(ctwGravarContratoNuvem(r), 20000, 'a internet está lenta demais (sem resposta em 20 segundos)');
}

// Entrega o PDF: compartilhar (WhatsApp etc.); se o celular recusar, pede um toque novo; senão baixa.
function ctwBaixarPdf(blob, nomeArq) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = nomeArq;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);   // revogar já causava download vazio em alguns Android
}

async function ctwEntregarPdf(blob, nomeArq, nomeCliente, telefone, textos) {
    const file = new File([blob], nomeArq, { type: 'application/pdf' });
    const baixar = () => ctwBaixarPdf(blob, nomeArq);
    const tx = textos || {};      // outros PDFs (ex.: relatório do estoque) trocam os textos; o contrato usa os padrões
    const dadosShare = { files: [file], title: tx.titulo || 'Contrato Workcell Tecnologia', text: tx.texto || ('Olá ' + (nomeCliente || 'Cliente') + ', segue seu contrato em anexo.'), telefone: telefone };
    if (!(navigator.canShare && navigator.canShare({ files: [file] }))) { baixar(); return 'baixado'; }
    try {
        await navigator.share(dadosShare);
        return 'compartilhado';
    } catch (e) {
        if (e && e.name === 'AbortError') return 'cancelado';
        // Gerar o PDF em celular lento gasta o "toque" do usuário; um novo toque libera o compartilhamento.
        const compartilhar = await ctwConfirmar(tx.confirma || 'PDF pronto! Toque em "Compartilhar" para enviar ao cliente.', 'Compartilhar', 'Só baixar');
        if (!compartilhar) { baixar(); return 'baixado'; }
        try { await navigator.share(dadosShare); return 'compartilhado'; }
        catch (e2) { if (!e2 || e2.name !== 'AbortError') baixar(); return 'baixado'; }
    }
}

function ctwNomeArquivoContrato(nome) {
    const primeiro = String(nome || 'cliente').trim().split(/\s+/)[0]
        .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9_-]/g, '') || 'cliente';
    return 'Contrato-' + primeiro + '.pdf';
}

// Rótulos da última etapa da tela de salvar / gerar PDF (usados pelo Histórico de documentos e de contratos)
const CTW_ACAO_PDF = {
    gmail:        { rotulo: 'Enviar',       icone: 'bi-send-fill',  sub: 'Toque em Enviar quando quiser mandar ao cliente.' },
    compartilhar: { rotulo: 'Compartilhar', icone: 'bi-share-fill', sub: 'Toque em Compartilhar para escolher para quem mandar.' },
    baixar:       { rotulo: 'Baixar',       icone: 'bi-download',   sub: 'Toque em Baixar para guardar o arquivo no celular.' },
};

// Linhas de resumo na tela de salvar / gerar PDF
function ctwDocInfoContrato(d) {
    return '<strong style="color:var(--text-color)">' + escapeHtml(d.compradorNome) + '</strong><br>' +
        escapeHtml(d.produtoModelo) + (d.valorTotal > 0 ? ' · R$ ' + ctwFmtMoeda(d.valorTotal) : '') +
        ' · ' + escapeHtml(ctwPrazoContrato(d.tipoParcela, d.numeroParcelas));
}
// Gera o PDF do contrato já pronto para enviar: { pdfBlob, nomeFinalArquivo }
async function ctwPdfBlobDoContrato(dados, progresso) {
    if (typeof progresso === 'function') progresso(30);
    return { pdfBlob: await ctwGerarPdfContratoPaginado(dados), nomeFinalArquivo: ctwNomeArquivoContrato(dados.compradorNome) };
}
// Envia (ou baixa, se o celular não compartilha) o PDF que já está pronto
async function ctwEnviarPdfContrato(pdfPronto, nome, telefone) {
    const resultado = await ctwEntregarPdf(pdfPronto.pdfBlob, pdfPronto.nomeFinalArquivo, nome, telefone);
    if (resultado === 'baixado') showCustomModal({ message: 'PDF baixado! 📂' });
    return resultado;
}

async function ctwFinalizarContrato() {
    if (_contratoEmAndamento) return;
    const form = document.getElementById('contractForm');
    const btn = document.getElementById('btnImprimir');
    const emailEl = document.getElementById('compradorEmail');
    if (emailEl && emailEl.value.trim() && !emailEl.checkValidity()) {
        showCustomModal({ message: 'O e-mail do cliente parece inválido. Corrija ou deixe o campo vazio (ele é opcional).' });
        emailEl.scrollIntoView({ block: 'center' });
        emailEl.focus();
        return;
    }
    if (!form.checkValidity()) {
        showCustomModal({ message: 'Por favor, preencha todos os campos obrigatórios.' });
        form.reportValidity();
        return;
    }
    calculateContractPayments();   // saldo/total/prazo sempre frescos antes de ler o formulário
    const dados = ctwDadosContratoDoFormulario();
    if (dados.valorParcela <= 0 || dados.numeroParcelas <= 0) {
        showCustomModal({ message: 'Preencha o Valor da Parcela e o Nº de Parcelas.' });
        return;
    }

    const hiddenIdEl = document.getElementById('editingBoletoId');
    const editId = (hiddenIdEl && hiddenIdEl.value) ? hiddenIdEl.value : (window.currentEditingBoletoId || null);
    if (editId) {
        // Editar não muda a data do contrato: o PDF sai com a data em que ele foi criado.
        const original = _boletosHistoryCache.find(b => b.id === editId);
        if (original) dados.dataContrato = ctwDadosContratoDoRegistro(original).dataContrato;
    }

    // 1º vencimento fora do normal (ex.: digitou 31/10 em vez de 30/11)? Avisa, mas o vendedor pode manter (exceção).
    // Editando um contrato salvo sem mexer na data, não incomoda.
    {
        const orig = editId ? _boletosHistoryCache.find(b => b.id === editId) : null;
        const inalterado = !!(orig && orig.primeiroVencimento === dados.primeiroVencimento);
        const aviso = inalterado ? null : ctwVencAvaliar(dados.primeiroVencimento, dados.tipoParcela, editId ? dados.dataContrato : new Date());
        if (aviso) {
            const manter = await ctwConfirmar('⚠️ ' + aviso + ' Manter essa data mesmo assim?', 'Manter assim', 'Corrigir data');
            if (!manter) {
                const inp = document.getElementById('primeiroVencimento');
                if (inp) { inp.scrollIntoView({ block: 'center' }); inp.focus(); }
                return;
            }
        }
    }

    _contratoEmAndamento = true;
    if (btn) btn.disabled = true;
    try {
        const registro = ctwRegistroParaFirebase(dados);
        const sig = JSON.stringify([editId || null, registro]);

        // Mesmo contrato salvo de novo sem querer (duplo toque / voltar e clicar)?
        if (!editId && _ultimoContratoSalvo && _ultimoContratoSalvo.sig === sig) {
            const outro = await ctwConfirmar('Este contrato (#' + _ultimoContratoSalvo.codigo + ') acabou de ser salvo com os mesmos dados. Salvar OUTRO contrato igual?', 'Sim, salvar outro', 'Cancelar');
            if (!outro) return;
            _ultimoContratoSalvo = null;
        }

        const docInfo = ctwDocInfoContrato(dados);
        // Rascunho no celular ANTES de falar com a nuvem; reaproveita a chave se for o mesmo contrato.
        let r = ctwLerPendente();
        if (!r || r.sig !== sig) {
            r = { sig, editId: editId || null, key: editId || push(ref(db, 'boletos')).key, codigoInterno: null, dados: registro, nome: dados.compradorNome, ts: Date.now() };
        }
        ctwGravarPendente(r);

        // Já grava: a prévia vira a animação do salvamento (só termina quando gravou de verdade). Depois, a seta gera o PDF e o Enviar só envia.
        const sp = ctwSavePreview.salvando({
            previewHtml: montarContratoHtml(dados),
            docInfo,
            etapas: ['Gravando o contrato'].concat(editId ? [] : ['Conferindo a data do contrato']),
        });
        sp.passo('Gravando o contrato');
        try {
            await ctwSalvarContratoComSeguranca(r);
        } catch (err) {
            console.error('Erro ao salvar contrato na nuvem:', err);
            if (err.definitivo) {
                // Contrato original não existe mais: sai do modo edição e mantém os dados para salvar como NOVO.
                ctwLimparPendente();
                sp.fechar();
                if (typeof window.cancelarEdicaoBoleto === 'function') window.cancelarEdicaoBoleto();
                await ctwAviso('⚠️ Não foi salvo: ' + err.message + '. O formulário foi mantido e saiu do modo edição — toque em "Finalizar" para salvar como um contrato NOVO.');
                return;
            }
            sp.falhar('O contrato NÃO foi salvo no histórico: ' + (err.message || err) + '. Nenhum PDF foi gerado. Seus dados continuam na tela e ficaram guardados no celular', () => ctwFinalizarContrato());
            return;
        }
        ctwLimparPendente();
        ctwContratoLimparRascunho();   // salvo no histórico: não precisa mais do rascunho
        ctwSincronizarEmailCliente(dados);
        if (!editId) {
            _ultimoContratoSalvo = { sig, codigo: r.codigoInterno || '' };
            // O PDF sai com a MESMA data que o histórico mostra (hora do servidor, não a do celular).
            sp.passo('Conferindo a data do contrato');
            try {
                const salvo = (await ctwComTimeout(get(ref(db, 'boletos/' + r.key)), 8000, 'sem resposta')).val();
                const quando = new Date(Number(salvo && salvo.criadoEmTs));
                if (!isNaN(quando)) dados.dataContrato = quando;
            } catch (e) { /* mantém a data do celular */ }
        }
        if (editId && typeof window.cancelarEdicaoBoleto === 'function') window.cancelarEdicaoBoleto();

        const codigo = r.codigoInterno || ((_boletosHistoryCache.find(b => b.id === editId) || {}).codigoInterno) || '';
        sp.concluir({
            titulo: 'Contrato' + (codigo ? ' #' + codigo : '') + ' salvo',
            docInfo,
            html: montarContratoHtml(dados),
            // seta de baixar = gerar o PDF; o Enviar só envia o que já está pronto
            gerarPdf: (progresso) => ctwPdfBlobDoContrato(dados, progresso),
            onEnviar: (botao, pdfPronto) => ctwEnviarPdfContrato(pdfPronto, dados.compradorNome, dados.compradorTelefone),
        });
    } finally {
        _contratoEmAndamento = false;
        if (btn) btn.disabled = false;
    }
}

// Ao abrir a tela de Contratos: se sobrou um contrato que não chegou à nuvem, oferece enviar.
async function ctwOferecerContratoPendente() {
    const r = ctwLerPendente();
    if (!r || !r.dados || _contratoEmAndamento) return;
    const enviar = await ctwConfirmar('O contrato de ' + (r.nome || 'um cliente') + ' foi preenchido mas não chegou ao histórico. Enviar agora?', 'Enviar agora', 'Agora não');
    if (!enviar) {
        if (await ctwConfirmar('Descartar de vez o contrato guardado de ' + (r.nome || 'cliente') + '? Ele não poderá ser recuperado.', 'Descartar', 'Manter')) ctwLimparPendente();
        return;
    }
    _contratoEmAndamento = true;
    try {
        ctwProgresso('Enviando contrato guardado...');
        await ctwSalvarContratoComSeguranca(r);
        ctwLimparPendente();
        ctwSincronizarEmailCliente(r.dados);
        ctwProgresso();
        showCustomModal({ message: 'Contrato de ' + (r.nome || 'cliente') + ' salvo no histórico! ✅' });
    } catch (err) {
        ctwProgresso();
        if (err.definitivo) { ctwLimparPendente(); await ctwAviso('Contrato guardado descartado: ' + err.message + '.'); return; }
        await ctwAviso('Não consegui enviar ainda: ' + (err.message || err) + '. Ele continua guardado; tente de novo ao reabrir esta tela.');
    } finally {
        ctwProgresso();
        _contratoEmAndamento = false;
    }
}

// ============================================================
// RASCUNHO DO CONTRATO: o que está sendo digitado fica no celular e volta depois de atualizar/fechar o app.
// (Separado do "contrato pendente", que é o contrato já finalizado que ainda não chegou à nuvem.)
// ============================================================
const CTW_CT_RASCUNHO_KEY = 'ctw_contrato_rascunho_v1';
let _ctwCtRascTimer = null;

function ctwContratoCampos() {
    const form = document.getElementById('contractForm');
    return form ? [...form.querySelectorAll('input, select, textarea')].filter(el => el.id && !['file', 'hidden', 'button', 'submit'].includes(el.type)) : [];
}
function ctwContratoTemDados() {
    // só conta o que a pessoa digitou (campos de texto diferentes do valor inicial); seletores, calculados e o 1º vencimento
    // (que o app preenche sozinho) não contam
    return ctwContratoCampos().some(el => el.tagName !== 'SELECT' && el.id !== 'primeiroVencimento' && !el.readOnly && el.type !== 'checkbox' && el.type !== 'radio' && String(el.value).trim() !== String(el.defaultValue || '').trim());
}
function ctwContratoEmEdicao() {
    const h = document.getElementById('editingBoletoId');
    return !!((h && h.value) || window.currentEditingBoletoId);
}
function ctwContratoSalvarRascunhoAgora() {
    clearTimeout(_ctwCtRascTimer);
    if (ctwContratoEmEdicao() || _contratoEmAndamento) return;   // editar um contrato salvo não vira rascunho
    try {
        if (!ctwContratoTemDados()) { localStorage.removeItem(CTW_CT_RASCUNHO_KEY); return; }
        const campos = {};
        ctwContratoCampos().forEach(el => { campos[el.id] = (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value; });
        localStorage.setItem(CTW_CT_RASCUNHO_KEY, JSON.stringify({ campos, nome: (document.getElementById('compradorNome')?.value || '').trim(), ts: Date.now() }));
    } catch (e) { /* armazenamento cheio/bloqueado: segue sem rascunho */ }
}
function ctwContratoAgendarRascunho() {
    clearTimeout(_ctwCtRascTimer);
    _ctwCtRascTimer = setTimeout(ctwContratoSalvarRascunhoAgora, 800);
}
function ctwContratoLimparRascunho() {
    clearTimeout(_ctwCtRascTimer);
    try { localStorage.removeItem(CTW_CT_RASCUNHO_KEY); } catch (e) {}
}
function ctwContratoRestaurarRascunho(r) {
    ctwContratoCampos().forEach(el => {
        if (!(el.id in r.campos) || el.readOnly) return;
        if (el.type === 'checkbox' || el.type === 'radio') el.checked = !!r.campos[el.id]; else el.value = r.campos[el.id];
    });
    const form = document.getElementById('contractForm');
    if (form) form.dispatchEvent(new Event('input', { bubbles: true }));   // recalcula parcelas, total e vencimento
}
// Ao abrir a tela de Contratos: se sobrou um contrato digitado e não finalizado, oferece continuar.
async function ctwOferecerRascunhoContrato() {
    let r = null;
    try { r = JSON.parse(localStorage.getItem(CTW_CT_RASCUNHO_KEY) || 'null'); } catch (e) { r = null; }
    if (!r || !r.campos) return;
    if (ctwLerPendente() || _contratoEmAndamento || ctwContratoEmEdicao() || ctwContratoTemDados()) return;   // já tem coisa na tela
    const continuar = await ctwConfirmar('Havia um contrato não finalizado de ' + (r.nome || 'um cliente') + '. Deseja continuar ele?', 'Sim, recuperar', 'Não, apagar');
    if (!continuar) { ctwContratoLimparRascunho(); return; }
    ctwContratoRestaurarRascunho(r);
    showCustomModal({ message: 'Rascunho do contrato recuperado! 📂' });
}

// Botão "Limpar campos": zera o formulário e sai do modo edição.
window.ctwLimparFormularioContrato = function (pedirConfirmacao) {
    if (_contratoEmAndamento) { showCustomModal({ message: 'Aguarde o contrato terminar de salvar antes de limpar.' }); return; }
    const limpar = () => {
        ctwContratoLimparRascunho();
        const form = document.getElementById('contractForm');
        if (form) form.reset();
        ['valorTotal', 'saldoRestante', 'contratoPrazo', 'valorTotalDisplay', 'contratoPrazoDisplay'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        if (typeof window.cancelarEdicaoBoleto === 'function') window.cancelarEdicaoBoleto();
        const prev = document.getElementById('contractPreview');
        if (prev) prev.innerHTML = '';
        document.getElementById('compradorNome')?.focus();
        showCustomModal({ message: 'Campos limpos.' });
    };
    if (!pedirConfirmacao) { limpar(); return; }
    showCustomModal({
        message: 'Apagar tudo o que está digitado neste formulário? Esta ação não pode ser desfeita.',
        confirmText: 'Sim, limpar', cancelText: 'Cancelar',
        onConfirm: limpar, onCancel: () => {}
    });
};


// --- CARREGAR CONFIGURAÇÕES (ATUALIZADO) ---
// --- CARREGAR CONFIGURAÇÕES (ATUALIZADO COM IMAGENS) ---
function loadSettingsFromDB() {
    if (!db || !isAuthReady) return;
    onValue(ref(db, 'settings'), (snapshot) => {
        if (snapshot.exists()) {
            receiptSettings = snapshot.val();
        }
        
        // Preenche Texto
        const headerInput = document.getElementById('settingHeaderInput');
        const termsInput = document.getElementById('settingTermsInput');
        const msgInput = document.getElementById('settingEmailMsgInput');
        
        if (headerInput) headerInput.value = receiptSettings.header || '';
        if (termsInput) termsInput.value = receiptSettings.terms || '';
        if (msgInput) msgInput.value = receiptSettings.emailMessage || '';

        // Preenche Imagens (Preview)
        const imgLogo = document.getElementById('previewLogo');
        const imgSig = document.getElementById('previewSignature');

        if (imgLogo && receiptSettings.logoBase64) {
            imgLogo.src = receiptSettings.logoBase64;
            imgLogo.style.display = 'block';
        }
        if (imgSig && receiptSettings.signatureBase64) {
            imgSig.src = receiptSettings.signatureBase64;
            imgSig.style.display = 'block';
        }
    });
}


function loadBoletosHistory() {
    if (!db || !isAuthReady) return;
    const boletosRef = ref(db, 'boletos');
    const historyContainer = document.getElementById('historyBoletoContent');
    historyContainer.innerHTML = '<div class="text-center p-4"><div class="spinner-border text-primary" role="status"><span class="visually-hidden">Carregando...</span></div></div>';

    _boletosHistoryLimiteExibicao = 40; // reinicia o lote ao reabrir a tela
    hookBoletosHistoryActions(); // liga o listener delegado uma única vez (idempotente)

    if (boletosListener) off(boletosRef, 'value', boletosListener);
    
    boletosListener = onValue(boletosRef, (snapshot) => {
        if (snapshot.exists()) {
            const data = snapshot.val();
            renderBoletosHistory(data);
        } else {
            historyContainer.innerHTML = `<div class="text-center p-5">
            <i class="bi bi-journal-x" style="font-size: 4rem; color: var(--text-secondary);"></i>
            <h5 class="mt-3">Nenhum formulário no histórico</h5>
            <p class="text-secondary">Crie um novo formulário para vê-lo aqui.</p>
            </div>`;
        }
    }, (error) => {
        console.error("Firebase Read Error (Boletos):", error);
        historyContainer.innerHTML = `<div class="alert alert-danger">Erro ao carregar o histórico.</div>`;
    });
}

function renderBoletosHistory(data) {
    const boletosArray = Object.keys(data).map(key => ({ id: key, ...data[key] }));
    // Ordena pela hora do SERVIDOR (criadoEmTs); contratos antigos usam criadoEm.
    const quando = (b) => Number(b.criadoEmTs) || Date.parse(b.criadoEm) || 0;
    boletosArray.sort((a, b) => quando(b) - quando(a));
    _boletosHistoryCache = boletosArray; // guarda o array completo para a busca reutilizar

    // Preserva o que já estiver digitado na busca ao re-renderizar (ex: novo dado chegou do Firebase)
    const buscaAtual = document.getElementById('buscaContratoInput')?.value || '';
    renderBoletosHistoryFiltrado(buscaAtual);
}

function renderBoletosHistoryFiltrado(termoBusca) {
    const historyContainer = document.getElementById('historyBoletoContent');
    const termo = (termoBusca || '').toLowerCase().trim();

    let boletosArray = !termo ? _boletosHistoryCache : _boletosHistoryCache.filter(b => {
        const alvo = [b.codigoInterno, b.compradorNome, b.compradorCpf, b.compradorTelefone, b.compradorEmail, b.compradorContatoEmergencia, b.produtoImei, b.produtoModelo]
            .map(v => (v || '').toString().toLowerCase())
            .join(' ');
        return alvo.includes(termo);
    });

    // PERFORMANCE: sem busca ativa, renderiza só os mais recentes de cada vez
    // (a lista já vem ordenada do mais novo pro mais antigo). Isso evita
    // montar centenas/milhares de itens no DOM de uma vez em celulares mais
    // fracos. Com busca ativa, mostra todos os resultados encontrados —
    // já que aí a lista tende a ser pequena.
    const LOTE_INICIAL = _boletosHistoryLimiteExibicao;
    let temMais = false;
    if (!termo && boletosArray.length > LOTE_INICIAL) {
        temMais = boletosArray.length - LOTE_INICIAL;
        boletosArray = boletosArray.slice(0, LOTE_INICIAL);
    }

    const buscaHtml = `
        <div class="mb-3">
            <input type="text" id="buscaContratoInput" class="form-control" placeholder="🔎 Buscar por nome, CPF, telefone, e-mail ou IMEI..." value="${escapeHtml(termoBusca || '')}">
        </div>`;

    if (_boletosHistoryCache.length === 0) {
        historyContainer.innerHTML = `<div class="text-center p-5">
            <i class="bi bi-journal-x" style="font-size: 4rem; color: var(--text-secondary);"></i>
            <h5 class="mt-3">Nenhum formulário no histórico</h5>
            <p class="text-secondary">Crie um novo formulário para vê-lo aqui.</p>
        </div>`;
        return;
    }

    if (boletosArray.length === 0) {
        historyContainer.innerHTML = buscaHtml + `<div class="text-center p-5">
            <i class="bi bi-search" style="font-size: 3rem; color: var(--text-secondary);"></i>
            <h5 class="mt-3">Nenhum contrato encontrado</h5>
            <p class="text-secondary">Tente buscar por outro nome, CPF, telefone ou IMEI.</p>
        </div>`;
        hookBuscaContratoInput();
        return;
    }

    historyContainer.innerHTML = buscaHtml + `<div class="accordion w-100 history-accordion" id="boletosAccordion">${boletosArray.map(boleto => {
        const whatsappLink = window.ctwWaUrl(boleto.compradorTelefone);
        const telefoneHtml = whatsappLink ? `<a href="${whatsappLink}" target="_blank" class="btn btn-sm btn-success py-0"><i class="bi bi-whatsapp"></i> ${escapeHtml(boleto.compradorTelefone)}</a>` : '(Não informado)';
        const codigoTag = boleto.codigoInterno ? `<span class="badge bg-secondary me-2">#${escapeHtml(boleto.codigoInterno)}</span>` : '';
        return `
        <div class="accordion-item">
            <h2 class="accordion-header" id="heading-${boleto.id}">
                <button class="accordion-button collapsed" type="button" data-bs-toggle="collapse" data-bs-target="#collapse-${boleto.id}" aria-expanded="false" aria-controls="collapse-${boleto.id}">
                    ${codigoTag}${escapeHtml(boleto.compradorNome)} — ${ctwFmtData(new Date(Number(boleto.criadoEmTs) || Date.parse(boleto.criadoEm)))}
                </button>
            </h2>
            <div id="collapse-${boleto.id}" class="accordion-collapse collapse" aria-labelledby="heading-${boleto.id}" data-bs-parent="#boletosAccordion">
                <div class="accordion-body">
                    ${boleto.codigoInterno ? `<p class="mb-1"><strong>Código:</strong> #${escapeHtml(boleto.codigoInterno)}</p>` : ''}
                    <p class="mb-1"><strong>Comprador:</strong> ${escapeHtml(boleto.compradorNome)}</p>
                    <p class="mb-1"><strong>CPF:</strong> ${escapeHtml(boleto.compradorCpf || '—')}</p>
                    <p class="mb-1"><strong>Telefone:</strong> ${telefoneHtml}</p>
                    <p class="mb-1"><strong>E-mail:</strong> ${ctwEmailHtml(boleto.compradorEmail, '(Não informado)')}</p>
                    <p class="mb-2"><strong>Contato de emergência:</strong> ${escapeHtml(boleto.compradorContatoEmergencia || '(Não informado)')}</p>
                    <p class="mb-1"><strong>Produto:</strong> ${escapeHtml(boleto.produtoModelo || '—')}</p>
                    <p class="mb-2"><strong>IMEI:</strong> ${escapeHtml(boleto.produtoImei || '—')}</p>
                    <p class="mb-1"><strong>Valor Total:</strong> R$ ${Number(boleto.valorTotal||0).toLocaleString('pt-BR', {minimumFractionDigits: 2})}</p>
                    <p class="mb-1"><strong>Entrada:</strong> R$ ${Number(boleto.valorEntrada||0).toLocaleString('pt-BR', {minimumFractionDigits: 2})}</p>
                    <p class="mb-2"><strong>Parcelas:</strong> ${boleto.numeroParcelas}x de R$ ${boleto.valorParcela}</p>
                    <hr style="border-color: var(--glass-border); margin: 8px 0;">
                    <div class="ctw-hist-actions">
                        <button class="btn btn-sm btn-primary copiar-boleto-btn" data-id="${boleto.id}" title="Copiar um resumo curto deste contrato"><i class="bi bi-clipboard-check"></i> Copiar dados</button>
                        <button class="btn btn-sm btn-success reenviar-boleto-btn" data-id="${boleto.id}"><i class="bi bi-share-fill"></i> Reenviar</button>
                        <button class="btn btn-sm btn-outline-primary editar-boleto-btn" data-id="${boleto.id}"><i class="bi bi-pencil-fill"></i> Editar</button>
                        <button class="btn btn-sm btn-outline-primary duplicar-boleto-btn" data-id="${boleto.id}" title="Criar novo contrato reaproveitando os dados deste cliente"><i class="bi bi-files"></i> Duplicar</button>
                        <button class="btn btn-sm btn-outline-primary baixar-boleto-btn" data-id="${boleto.id}"><i class="bi bi-download"></i> Baixar PDF</button>
                        <button class="btn btn-sm btn-outline-danger delete-boleto-btn" data-id="${boleto.id}"><i class="bi bi-trash"></i> Excluir</button>
                    </div>
                </div>
            </div>
        </div>`
    }).join('')}</div>${temMais ? `<div class="text-center mt-3"><button class="btn btn-outline-secondary btn-sm" id="btnCarregarMaisContratos">Carregar mais ${temMais} contrato${temMais > 1 ? 's' : ''}</button></div>` : ''}`;

    // Os cliques (Editar/Reenviar/Excluir) são tratados por delegação de evento
    // em hookBoletosHistoryActions(), ligada uma única vez — não aqui. Antes,
    // cada render recriava um addEventListener por botão (centenas deles),
    // o que deixava a busca pesada a cada tecla digitada.
    hookBuscaContratoInput();
}

// Vencimento da parcela nº k (0 = a primeira), a partir do 1º vencimento (AAAA-MM-DD).
// Mensal conta sempre a partir do dia original (31/01 → 28/02 → 31/03), sem "perder" o dia pelo caminho.
function ctwVencimentoParcela(iso, tipo, k) {
    const d = ctwIsoParaData(iso);
    if (!d) return null;
    if (tipo === 'semanais') return ctwSomarDias(d, 7 * k);
    if (tipo === 'quinzenais') return ctwSomarDias(d, 15 * k);
    const ultimoDia = new Date(d.getFullYear(), d.getMonth() + k + 1, 0).getDate();
    return new Date(d.getFullYear(), d.getMonth() + k, Math.min(d.getDate(), ultimoDia));
}

// Resumo do contrato em texto puro, curto para colar no WhatsApp (campo vazio não ocupa linha).
// É o único lugar fora do histórico que mostra e-mail e contato de emergência — o PDF não leva nenhum dos dois.
function ctwResumoContratoTexto(b) {
    const d = ctwDadosContratoDoRegistro(b);
    const t = (v) => String(v == null ? '' : v).trim();
    const n = d.numeroParcelas;
    const primeira = n > 0 ? ctwVencimentoParcela(d.primeiroVencimento, d.tipoParcela, 0) : null;
    const ultima = n > 0 ? ctwVencimentoParcela(d.primeiroVencimento, d.tipoParcela, n - 1) : null;
    const estado = t(d.aparelhoEstado);
    const venc = [primeira && '1º venc. ' + ctwFmtData(primeira), ultima && 'último ' + ctwFmtData(ultima)].filter(Boolean).join(' · ');
    return [
        '*CONTRATO' + (b.codigoInterno ? ' #' + b.codigoInterno : '') + '* — ' + ctwFmtData(d.dataContrato),
        '👤 ' + (t(d.compradorNome) || 'Não informado'),
        [t(d.compradorCpf) && 'CPF ' + t(d.compradorCpf), t(d.compradorRg) && 'RG ' + t(d.compradorRg)].filter(Boolean).join(' · '),
        [t(d.compradorTelefone) && '📞 ' + t(d.compradorTelefone), t(d.compradorEmail) && '✉️ ' + t(d.compradorEmail)].filter(Boolean).join(' · '),
        t(d.compradorEndereco) && '📍 ' + t(d.compradorEndereco),
        t(d.compradorContatoEmergencia) && '🆘 ' + t(d.compradorContatoEmergencia),
        '📱 ' + (t(d.produtoModelo) || 'Não informado') + (estado && estado !== 'Novo' ? ' (' + estado + ')' : ''),
        t(d.produtoImei) && 'IMEI: ' + t(d.produtoImei),
        t(d.aparelhoAcessorios) && 'Acessórios: ' + t(d.aparelhoAcessorios),
        '💰 Total R$ ' + ctwFmtMoeda(d.valorTotal) + ' · Entrada R$ ' + ctwFmtMoeda(d.valorEntrada),
        '📅 ' + n + 'x de R$ ' + ctwFmtMoeda(d.valorParcela) + ' ' + d.tipoParcela,
        venc
    ].filter(Boolean).join('\n');
}

// Copia texto: API moderna e, se o aparelho/WebView não deixar, o método antigo (textarea).
async function ctwCopiarTexto(texto) {
    try {
        if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(texto); return true; }
    } catch (e) { /* tenta o método antigo */ }
    try {
        const ta = document.createElement('textarea');
        ta.value = texto;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, texto.length);
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch (e) { return false; }
}

async function acaoCopiarResumoBoleto(boletoId, boletosArray) {
    const boleto = boletosArray.find(b => b.id === boletoId);
    if (!boleto) return;
    const ok = await ctwCopiarTexto(ctwResumoContratoTexto(boleto));
    showCustomModal({ message: ok ? 'Resumo do contrato copiado! ✅ Agora é só colar.' : 'Não consegui copiar automaticamente neste aparelho.' });
}

// Ação de Editar um contrato existente: preenche o formulário para edição.
function acaoEditarBoleto(boletoId, boletosArray) {
    const boleto = boletosArray.find(b => b.id === boletoId);
    if (!boleto) return;

    // Guarda ID no campo hidden do formulário (mais seguro que variável JS)
    const hiddenId = document.getElementById('editingBoletoId');
    if (hiddenId) hiddenId.value = boletoId;
    window.currentEditingBoletoId = boletoId; // mantém compatibilidade

    // Preenche o formulário
    document.getElementById('compradorNome').value = boleto.compradorNome || '';
    document.getElementById('compradorCpf').value = boleto.compradorCpf || '';
    document.getElementById('compradorRg').value = boleto.compradorRg || '';
    document.getElementById('compradorTelefone').value = boleto.compradorTelefone || '';
    document.getElementById('compradorEmail').value = boleto.compradorEmail || '';
    document.getElementById('compradorContatoEmergencia').value = boleto.compradorContatoEmergencia || '';
    document.getElementById('compradorEndereco').value = boleto.compradorEndereco || '';
    document.getElementById('produtoModelo').value = boleto.produtoModelo || '';
    document.getElementById('produtoImei').value = boleto.produtoImei || '';
    if (document.getElementById('aparelhoEstado')) {
        if (boleto.aparelhoEstado !== undefined) document.getElementById('aparelhoEstado').value = boleto.aparelhoEstado;
        else document.getElementById('aparelhoEstado').value = 'Novo';
    }
    if (document.getElementById('aparelhoAcessorios')) document.getElementById('aparelhoAcessorios').value = boleto.aparelhoAcessorios || '';
    if (document.getElementById('contratoPrazo')) document.getElementById('contratoPrazo').value = boleto.contratoPrazo || '';
    // valorTotal → campo hidden
    document.getElementById('valorTotal').value = boleto.valorTotal || '';
    document.getElementById('valorEntrada').value = boleto.valorEntrada || '';
    document.getElementById('numeroParcelas').value = boleto.numeroParcelas || '';
    document.getElementById('tipoParcela').value = boleto.tipoParcela || 'mensais';
    // valorParcela salvo como "R$ X,XX" — extrai o número para o input numérico
    if (boleto.valorParcela) {
        const vpNum = parseBrazilianCurrencyToFloat(String(boleto.valorParcela));
        if (!isNaN(vpNum)) document.getElementById('valorParcela').value = vpNum.toFixed(2);
    }
    // Recalcula todos os campos derivados (prazo display, total display, saldo)
    calculateContractPayments();
    document.getElementById('primeiroVencimento').value = boleto.primeiroVencimento || '';
    document.getElementById('valorTotal').dispatchEvent(new Event('input'));

    // Troca para aba "Novo" SEM disparar o change (evita re-render do histórico)
    const toggle = document.getElementById('boletoModeToggle');
    if (toggle && toggle.checked) {
        toggle.checked = false;
        // Troca as divs manualmente sem chamar loadBoletosHistory
        const newContent = document.getElementById('newBoletoContent');
        const histContent = document.getElementById('historyBoletoContent');
        if (newContent) newContent.classList.remove('hidden');
        if (histContent) histContent.classList.add('hidden');
    }

    // Atualiza o botão para indicar edição
    const btnImprimir = document.getElementById('btnImprimir');
    if (btnImprimir) {
        btnImprimir.innerHTML = '<i class="bi bi-save-fill"></i> Salvar Alterações';
        btnImprimir.classList.remove('btn-primary');
        btnImprimir.classList.add('btn-warning');
    }

    // Banner de alerta de edição
    let banner = document.getElementById('editingBannerBoleto');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'editingBannerBoleto';
        banner.style.cssText = 'background:#f0ad4e;color:#000;padding:8px 12px;border-radius:8px;margin-bottom:10px;font-weight:bold;display:flex;justify-content:space-between;align-items:center;';
        const form = document.getElementById('contractForm');
        if (form) form.parentNode.insertBefore(banner, form);
    }
    banner.innerHTML = '<span>✏️ Editando contrato de <strong>' + escapeHtml(boleto.compradorNome || '') + '</strong></span>' +
        '<button type="button" onclick="ctwLimparFormularioContrato(true)" title="Cancelar edição e limpar" style="background:none;border:none;font-size:1.2rem;cursor:pointer;">✕</button>';
    banner.style.display = 'flex';
    document.getElementById('areaContratoWrapper')?.scrollTo(0, 0);   // a tela de contrato é o container rolável
}

// Ação de Duplicar um contrato existente: aproveita os dados do CLIENTE
// (nome, CPF, RG, telefone, endereço) para começar um contrato novo, sem
// levar os dados do aparelho/valores — que mudam a cada venda. Útil quando
// o mesmo cliente compra de novo e não precisa redigitar os dados pessoais.
function acaoDuplicarBoleto(boletoId, boletosArray) {
    const boleto = boletosArray.find(b => b.id === boletoId);
    if (!boleto) return;

    // Garante que não há edição em andamento — este é sempre um contrato
    // NOVO, nunca deve sobrescrever o original nem o que estava sendo editado.
    if (typeof window.cancelarEdicaoBoleto === 'function') window.cancelarEdicaoBoleto();
    const hiddenId = document.getElementById('editingBoletoId');
    if (hiddenId) hiddenId.value = '';
    window.currentEditingBoletoId = null;

    // Reseta o formulário inteiro antes de preencher, para não arrastar
    // nenhum resíduo de aparelho/valores de uma tela anterior.
    const form = document.getElementById('contractForm');
    if (form) form.reset();

    // Preenche SÓ os dados do cliente
    document.getElementById('compradorNome').value = boleto.compradorNome || '';
    document.getElementById('compradorCpf').value = boleto.compradorCpf || '';
    document.getElementById('compradorRg').value = boleto.compradorRg || '';
    document.getElementById('compradorTelefone').value = boleto.compradorTelefone || '';
    document.getElementById('compradorEmail').value = boleto.compradorEmail || '';
    document.getElementById('compradorContatoEmergencia').value = boleto.compradorContatoEmergencia || '';
    document.getElementById('compradorEndereco').value = boleto.compradorEndereco || '';
    // Dados do aparelho e valores ficam em branco de propósito — são de
    // uma venda nova, não da venda antiga que está sendo duplicada.

    // Troca para aba "Novo" SEM disparar o change (evita re-render do histórico)
    const toggle = document.getElementById('boletoModeToggle');
    if (toggle && toggle.checked) {
        toggle.checked = false;
        const newContent = document.getElementById('newBoletoContent');
        const histContent = document.getElementById('historyBoletoContent');
        if (newContent) newContent.classList.remove('hidden');
        if (histContent) histContent.classList.add('hidden');
    }

    // Garante que o botão de salvar está no estado "novo contrato" (não "editar")
    const btnImprimir = document.getElementById('btnImprimir');
    if (btnImprimir) {
        btnImprimir.innerHTML = '<i class="bi bi-check-circle-fill"></i> Finalizar e Salvar Documento';
        btnImprimir.classList.remove('btn-warning');
        btnImprimir.classList.add('btn-primary');
    }

    // Aviso discreto (reaproveita showCustomModal, sem travar o fluxo)
    if (typeof showCustomModal === 'function') {
        showCustomModal({ message: 'Dados de ' + (boleto.compradorNome || 'cliente') + ' copiados. Preencha os dados do aparelho para este novo contrato.' });
    }

    // Foca no primeiro campo que precisa ser preenchido (aparelho)
    document.getElementById('produtoModelo')?.focus();
}

// Ação de Reenviar / Baixar: abre a tela de salvar só com a 2ª fase (o contrato já está na nuvem). A seta refaz o PDF
// a partir do registro salvo, com a data ORIGINAL do contrato. Não mexe no formulário (antes sobrescrevia o que estava digitado).
function acaoReenviarBoleto(boletoId, boletosArray, soBaixar = false) {
    const boleto = boletosArray.find(b => b.id === boletoId);
    if (!boleto) return;
    if (_contratoEmAndamento) { showCustomModal({ message: 'Aguarde: outro contrato ainda está sendo processado.' }); return; }
    const dados = ctwDadosContratoDoRegistro(boleto);
    const acao = CTW_ACAO_PDF[soBaixar ? 'baixar' : 'gmail'];
    ctwSavePreview.salvando({ previewHtml: montarContratoHtml(dados), docInfo: ctwDocInfoContrato(dados), etapas: [] }).concluir({
        titulo: 'Contrato' + (boleto.codigoInterno ? ' #' + boleto.codigoInterno : ''),
        subPronto: acao.sub, rotuloEnvio: acao.rotulo, iconeEnvio: acao.icone,
        gerarPdf: (progresso) => ctwPdfBlobDoContrato(dados, progresso),
        onEnviar: soBaixar
            ? async (botao, pdfPronto) => { ctwBaixarPdf(pdfPronto.pdfBlob, pdfPronto.nomeFinalArquivo); showCustomModal({ message: 'PDF baixado! 📂' }); }
            : (botao, pdfPronto) => ctwEnviarPdfContrato(pdfPronto, boleto.compradorNome, boleto.compradorTelefone),
    });
}

// Ação de Excluir um contrato existente, com dupla confirmação.
function acaoExcluirBoleto(boletoId, boletosArray) {
    const boleto = boletosArray.find(b => b.id === boletoId);
    const nomeCliente = boleto ? boleto.compradorNome : 'este registro';
    showCustomModal({
        message: 'Tem certeza que deseja excluir o contrato de ' + escapeHtml(nomeCliente) + '? Esta ação NÃO pode ser desfeita.',
        confirmText: "Sim, Excluir",
        onConfirm: async () => {
            showCustomModal({
                message: 'CONFIRMAÇÃO FINAL: Apagar o contrato de ' + escapeHtml(nomeCliente) + ' permanentemente?',
                confirmText: "Apagar Definitivamente",
                onConfirm: async () => {
                    try {
                        await remove(ref(db, 'boletos/' + boletoId));
                        showCustomModal({ message: "Registro excluído com sucesso." });
                    } catch (error) {
                        showCustomModal({ message: 'Erro ao excluir: ' + error.message });
                    }
                },
                onCancel: () => {}
            });
        },
        onCancel: () => {}
    });
}

// Liga UMA ÚNICA VEZ o listener delegado de cliques do histórico de contratos
// (Editar/Reenviar/Excluir). Antes, cada render recriava um addEventListener
// por botão — com centenas de contratos isso deixava a busca pesada a cada
// tecla digitada. Delegação = 1 listener fixo no container, sempre.
let _boletosHistoryActionsHooked = false;
function hookBoletosHistoryActions() {
    if (_boletosHistoryActionsHooked) return;
    _boletosHistoryActionsHooked = true;

    const historyContainer = document.getElementById('historyBoletoContent');
    if (!historyContainer) return;

    historyContainer.addEventListener('click', (e) => {
        const editBtn = e.target.closest('.editar-boleto-btn');
        if (editBtn) { acaoEditarBoleto(editBtn.dataset.id, _boletosHistoryCache); return; }

        const copyBtn = e.target.closest('.copiar-boleto-btn');
        if (copyBtn) { acaoCopiarResumoBoleto(copyBtn.dataset.id, _boletosHistoryCache); return; }

        const dupBtn = e.target.closest('.duplicar-boleto-btn');
        if (dupBtn) { acaoDuplicarBoleto(dupBtn.dataset.id, _boletosHistoryCache); return; }

        const resendBtn = e.target.closest('.reenviar-boleto-btn');
        if (resendBtn) { acaoReenviarBoleto(resendBtn.dataset.id, _boletosHistoryCache); return; }

        const baixarBtn = e.target.closest('.baixar-boleto-btn');
        if (baixarBtn) { acaoReenviarBoleto(baixarBtn.dataset.id, _boletosHistoryCache, true); return; }

        const delBtn = e.target.closest('.delete-boleto-btn');
        if (delBtn) { acaoExcluirBoleto(delBtn.dataset.id, _boletosHistoryCache); return; }

        const maisBtn = e.target.closest('#btnCarregarMaisContratos');
        if (maisBtn) {
            _boletosHistoryLimiteExibicao += 40;
            const buscaAtual = document.getElementById('buscaContratoInput')?.value || '';
            renderBoletosHistoryFiltrado(buscaAtual);
            return;
        }
    });
}

// Liga o listener de digitação do campo de busca de contratos.
// Chamado toda vez que o histórico é (re)renderizado, já que o input é recriado no innerHTML.
let _buscaContratoDebounce = null;
function hookBuscaContratoInput() {
    const input = document.getElementById('buscaContratoInput');
    if (!input) return;
    input.addEventListener('input', (e) => {
        const valor = e.target.value;
        const cursorPos = e.target.selectionStart;
        clearTimeout(_buscaContratoDebounce);
        _buscaContratoDebounce = setTimeout(() => {
            _boletosHistoryLimiteExibicao = 40; // nova busca reinicia o lote de exibição
            renderBoletosHistoryFiltrado(valor);
            // Restaura foco e posição do cursor, já que o input foi recriado no innerHTML
            const novoInput = document.getElementById('buscaContratoInput');
            if (novoInput) {
                novoInput.focus();
                novoInput.setSelectionRange(cursorPos, cursorPos);
            }
        }, 350);
    });
}

function setupNotificationListeners() {
    const todayStr = new Date().toISOString().split('T')[0];

    const generalNotifsRef = ref(db, 'scheduled_notifications');
    if (generalNotificationsListener) off(generalNotifsRef, 'value', generalNotificationsListener);
    generalNotificationsListener = onValue(generalNotifsRef, (snapshot) => {
        let generalNotifications = [];
        if (snapshot.exists()) {
            const data = snapshot.val();
            Object.keys(data).forEach(key => {
                const notif = data[key];
                if (notif.date === todayStr) {
                    generalNotifications.push({
                        isGeneral: true,
                        message: `<div class="d-flex align-items-start"><i class="bi bi-megaphone-fill me-2 text-info"></i> <div style="white-space: pre-wrap;"><strong>Aviso:</strong> ${escapeHtml(notif.text)}</div></div>`
                    });
                }
            });
        }
        // (Alertas de parcela/boleto não existem mais: só aniversários, consertos e avisos)
        updateNotificationUI(generalNotifications);
    });

    // Aniversários (aguarda 5s para dbClientsCache estar preenchido)
    setTimeout(() => window.checarAniversariosHoje && window.checarAniversariosHoje(), 5000);
}

function updateNotificationUI(notifications) {
    // Guarda TODAS as notificações (sem filtro) para referência
    window._currentNotifications = notifications || [];

    // Aplica filtro de preferência antes de mostrar
    notifications = typeof window.filterNotifsByPref === 'function'
        ? window.filterNotifsByPref(notifications || [])
        : (notifications || []);

    console.log("🔔 Notificações:", notifications.length, "| pref:", window.getNotifPref?.() || 'all');

    // Push nativo (só quando há alertas)
    if (notifications.length > 0) {
        window.dispararNotificacaoNativa && window.dispararNotificacaoNativa(notifications);
    } else {
        window._currentNotifications = [];
    }
    // Sino do Início, avisos do Início, selo do "Mais" e folha de Alertas (chamado de qualquer caminho: aniversários, consertos, avisos)
    if (typeof window.ctwAtualizarAlertas === 'function') window.ctwAtualizarAlertas();
}


// --- FUNÇÕES RECUPERADAS (ESSENCIAIS PARA O ADMIN) ---
function getTagList() {
    return (typeof tags !== 'undefined' && Array.isArray(tags)) ? tags : ['Nenhuma'];
}

async function saveTagList(newTags) {
    try {
        await update(ref(db), { 'tags': newTags });
        tags = newTags;
        populateTagSelects();
        if (typeof renderSearchChips === 'function') renderSearchChips(); 
    } catch (error) {
        console.error("Erro ao salvar tags:", error);
        showCustomModal({ message: "Erro ao salvar etiquetas." });
    }
}

function populateTagSelects() {
    const tagList = getTagList();
    const newProductSelect = document.getElementById('newProductTag');
    if (newProductSelect) {
        const currentVal = newProductSelect.value;
        newProductSelect.innerHTML = tagList.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
        if (tagList.includes(currentVal)) newProductSelect.value = currentVal;
    }
}

async function updateTagNameInProducts(oldName, newName) {
    if (!products || products.length === 0) return;
    const updates = {};
    products.forEach(p => {
        if (p.tag === oldName) {
            updates[`products/${p.id}/tag`] = newName;
        }
    });
    if (Object.keys(updates).length > 0) {
        await update(ref(db), updates);
    }
}
// -----------------------------------------------------

function renderTagManagementUI() {
    const container = document.getElementById('adminTagsContent');
    if (!container) return;
    const tags = getTagList();

    const optionsHtml = `
    <div class="admin-section w-100">
        <h4 class="text-start"><i class="bi bi-clipboard-check-fill"></i> Opções de Cópia</h4>
        <div class="form-check form-switch bg-dark p-3 rounded-3 mb-4 d-flex justify-content-between align-items-center">
            <label class="form-check-label" for="invertCopyOrderToggle">
                <strong class="fs-5">Inverter Ordem do Texto Copiado</strong>
                <p class="text-secondary small mb-0">Coloca o nome do produto antes dos valores da parcela.</p>
            </label>
            <input class="form-check-input" type="checkbox" role="switch" id="invertCopyOrderToggle" style="width: 4em; height: 2em;">
        </div>
    </div>
    `;

    const tagsOff = ctwAvistaTagsOff();
    let tagsHtml = tags.map(tag => {
        if (tag === 'Nenhuma') return '';
        const savedText = tagTexts[tag] || '';
        return `
        <div class="p-3 mb-2 rounded" style="background-color: rgba(0,0,0,0.2);">
            <div class="mb-2">
                <label class="form-label small">Nome da Etiqueta</label>
                <input type="text" class="form-control form-control-sm tag-name-input" value="${escapeHtml(tag)}" data-original-name="${escapeHtml(tag)}">
            </div>
            <div class="mb-3">
                <label class="form-label small">Texto Personalizado</label>
                <textarea class="form-control form-control-sm tag-text-input" rows="3" placeholder="Texto para ${escapeHtml(tag)}">${escapeHtml(savedText)}</textarea>
            </div>
            <div class="form-check form-switch mb-3">
                <input class="form-check-input tag-avista-off-input" type="checkbox" id="avistaOff-${escapeHtml(tag)}" ${tagsOff[tag] ? 'checked' : ''}>
                <label class="form-check-label small" for="avistaOff-${escapeHtml(tag)}">Não usar o texto à vista (antes/depois) nesta etiqueta</label>
            </div>
            <div class="text-end">
                <button class="btn btn-sm btn-outline-danger delete-tag-btn" data-tag="${escapeHtml(tag)}"><i class="bi bi-trash"></i></button>
                <button class="btn btn-sm btn-primary save-tag-btn" data-tag="${escapeHtml(tag)}"><i class="bi bi-save-fill"></i> Salvar</button>
            </div>
        </div>
        `;
    }).join('');
    
    const avistaCfg = ctwAvistaCfg();
    const avistaHtml = `
    <div class="admin-section w-100">
        <h4 class="text-start"><i class="bi bi-cash-coin"></i> À vista (Pix ou dinheiro)</h4>
        <p class="text-start text-secondary">Aparece acima do Débito em "Calcular por aparelho". Ao tocar, copia: <em>*Produto* sai por *valor* a vista no dinheiro ou pix</em>.</p>
        <div class="p-3 mb-4 rounded" style="background-color: rgba(0,0,0,0.2);">
            <div class="mb-3">
                <label class="form-label small">Valor extra à vista (R$) — soma ao valor salvo, no lugar do extra do parcelado</label>
                <input type="number" inputmode="decimal" step="0.01" min="0" class="form-control form-control-sm" id="avistaExtraInput" value="${avistaCfg.extra || ''}" placeholder="0">
            </div>
            <div class="mb-3">
                <label class="form-label small">Texto antes</label>
                <textarea class="form-control form-control-sm" rows="3" id="avistaAntesInput" placeholder="Ex.: Opa, tudo bem? Segue o valor:"></textarea>
                <div class="form-text small">Para deixar uma linha em branco antes do produto, aperte Enter uma vez no final deste texto (cada Enter a mais é mais uma linha em branco).</div>
            </div>
            <div class="mb-3">
                <label class="form-label small">Texto depois</label>
                <textarea class="form-control form-control-sm" rows="3" id="avistaDepoisInput" placeholder="Ex.: Qualquer dúvida estou à disposição!"></textarea>
                <div class="form-text small">Para deixar uma linha em branco depois do produto, aperte Enter uma vez no começo deste texto.</div>
            </div>
            <div class="text-end"><button class="btn btn-sm btn-primary" id="avistaSalvarBtn"><i class="bi bi-save-fill"></i> Salvar à vista</button></div>
        </div>
    </div>`;

    container.innerHTML = `
    ${optionsHtml}
    ${avistaHtml}
    <div class="admin-section w-100">
        <h4 class="text-start" id="adminTagsTitulo" style="user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent"><i class="bi bi-tags-fill"></i> Gerenciar Etiquetas e Textos</h4>
        <p class="text-start text-secondary">Adicione, edite ou remova etiquetas e seus textos personalizados.</p>
        <div class="p-3 mb-4 rounded" style="background-color: rgba(0,0,0,0.2);">
            <form id="addTagForm">
                <label class="form-label">Adicionar Nova Etiqueta</label>
                <div class="d-flex gap-2">
                    <input type="text" class="form-control" id="newTagName" placeholder="Nome da nova etiqueta" required>
                    <button type="submit" class="btn btn-success"><i class="bi bi-plus-lg"></i> Adicionar</button>
                </div>
            </form>
        </div>
        <div id="tag-editor-list">
            ${tagsHtml}
        </div>
    </div>
    `;

    // Porta do Módulo dev: 7 toques seguidos (até 2s entre eles) no título. Quem não é dev não vê efeito nenhum.
    let toquesPorta = 0, ultimoToque = 0;
    document.getElementById('adminTagsTitulo')?.addEventListener('click', () => {
        const agora = Date.now();
        toquesPorta = agora - ultimoToque > 2000 ? 1 : toquesPorta + 1; ultimoToque = agora;
        if (toquesPorta >= 7) { toquesPorta = 0; window.ctwDevPorta(); }
    });

    const avistaAntesEl = document.getElementById('avistaAntesInput'), avistaDepoisEl = document.getElementById('avistaDepoisInput');
    if (avistaAntesEl) avistaAntesEl.value = avistaCfg.antes;
    if (avistaDepoisEl) avistaDepoisEl.value = avistaCfg.depois;
    document.getElementById('avistaSalvarBtn')?.addEventListener('click', () => {
        const extra = Math.max(0, parseFloat(document.getElementById('avistaExtraInput').value) || 0);
        safeStorage.setItem(AVISTA_CFG_KEY, JSON.stringify({
            extra,
            antes: document.getElementById('avistaAntesInput').value.replace(/\r/g, ''),
            depois: document.getElementById('avistaDepoisInput').value.replace(/\r/g, '')
        }));
        ctwTextosAvista(document.getElementById('avistaAntesInput').value.replace(/\r/g, ''), document.getElementById('avistaDepoisInput').value.replace(/\r/g, ''));
        if (typeof calculateAparelho === 'function') calculateAparelho();
        showCustomModal({ message: 'Configuração do à vista salva!' });
    });

    const invertToggle = document.getElementById('invertCopyOrderToggle');
    if (invertToggle) {
        invertToggle.checked = safeStorage.getItem('ctwInvertCopyOrder') === 'true';
        invertToggle?.addEventListener('change', () => {
            safeStorage.setItem('ctwInvertCopyOrder', invertToggle.checked);
            showCustomModal({ message: `Ordem de cópia ${invertToggle.checked ? 'ATIVADA' : 'DESATIVADA'}.` });
        });
    }
}


// --- FUNÇÃO PARA DESENHAR OS CHIPS DE FILTRO ---
function renderSearchChips() {
    const container = document.getElementById('searchChipsContainer');
    const searchInput = document.getElementById('aparelhoSearch');
    if (!container) return;

    const activeTags = (typeof tags !== 'undefined' ? tags : []).filter(t => t !== 'Nenhuma');

    if (activeTags.length === 0) {
        container.style.display = 'none';
        return;
    }

    container.style.display = 'flex';
    container.innerHTML = '';

    activeTags.forEach(tag => {
        const btn = document.createElement('button');
        btn.className = 'chip-btn';
        if (activeTagFilter === tag) btn.classList.add('active'); // Mantém aceso se já estava
        btn.textContent = tag;
        
        btn?.addEventListener('click', () => {
            // 1. Lógica de Alternar (Ligar/Desligar)
            if (activeTagFilter === tag) {
                activeTagFilter = null; // Desliga se clicar no mesmo
                btn.classList.remove('active');
            } else {
                activeTagFilter = tag; // Liga o novo
                // Apaga luz dos outros
                container.querySelectorAll('.chip-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
            }
            
            // 2. Dispara a busca (Agora usando o filtro real)
            // Mesmo que o input esteja vazio, ele vai filtrar pela tag
            const currentSearchTerm = searchInput.value;
            displayDynamicSearchResults(currentSearchTerm, 'aparelhoResultsContainer', handleProductSelectionForAparelho);
        });
        
        container.appendChild(btn);
    });
}


function loadTagsFromDB() {
    if (!db || !isAuthReady) return;
    const tagsRef = ref(db, 'tags');
    if (tagsListener) off(tagsRef, 'value', tagsListener);
    
    tagsListener = onValue(tagsRef, (snapshot) => {
        if (snapshot.exists()) {
            tags = snapshot.val();
            if (!Array.isArray(tags) || !tags.includes('Nenhuma')) {
                // Se der erro no formato, reseta para o básico
                tags = ['Nenhuma', 'Apple', 'Samsung', 'Xiaomi', 'Motorola'];
            }
        } else {
            tags = ['Nenhuma', 'Apple', 'Samsung', 'Xiaomi', 'Motorola'];
            update(ref(db), { 'tags': tags });
        }
        
        // Atualiza os selects do Admin
        if (typeof populateTagSelects === 'function') populateTagSelects(); 
        
        // Atualiza a tela de Admin se estiver aberta
        if (document.getElementById('adminTagsContent') && !document.getElementById('adminTagsContent').classList.contains('hidden')) {
            renderTagManagementUI();
        }

        // NOVO: Atualiza os Chips na calculadora
        renderSearchChips();

    }, (error) => {
        console.error("Firebase Read Error (Tags):", error);
        tags = [];
    });
}


function renderScheduledNotificationsAdminList() {
    const listContainer = document.getElementById('scheduledNotificationsList');
    if (!listContainer) return;
    const notifsRef = ref(db, 'scheduled_notifications');
    
    onValue(notifsRef, (snapshot) => {
        listContainer.innerHTML = '';
        if (snapshot.exists()) {
            const data = snapshot.val();
            const notificationsArray = Object.keys(data).map(key => ({ id: key, ...data[key] }));
            notificationsArray.sort((a, b) => new Date(b.date) - new Date(a.date));

            if (notificationsArray.length === 0) {
                 listContainer.innerHTML = '<p class="text-secondary text-center">Nenhuma notificação agendada.</p>';
                 return;
            }
            listContainer.innerHTML = notificationsArray.map(notif => `
                <div class="d-flex justify-content-between align-items-center p-3 border-bottom" style="border-color: var(--glass-border) !important;">
                    <div>
                        <p class="mb-1" style="white-space: pre-wrap;"><strong>${escapeHtml(notif.text)}</strong></p>
                        <small class="text-secondary">Para o dia: ${new Date(notif.date + 'T12:00:00').toLocaleDateString('pt-BR')}</small>
                    </div>
                    <button class="btn btn-sm btn-outline-danger delete-notification-btn" data-id="${notif.id}"><i class="bi bi-trash"></i></button>
                </div>
            `).join('');
        } else {
            listContainer.innerHTML = '<p class="text-secondary text-center">Nenhuma notificação agendada.</p>';
        }
    });
}
// ── À vista (Pix/dinheiro): extra próprio + texto universal antes/depois ──
// Fica no aparelho, como os textos das etiquetas. Etiquetas "desligadas" não levam o texto de antes/depois.
const AVISTA_CFG_KEY = 'ctwAvistaCfg';
const AVISTA_TAGS_OFF_KEY = 'ctwAvistaTagsOff';

function ctwAvistaCfg() {
    let c = {};
    try { c = JSON.parse(safeStorage.getItem(AVISTA_CFG_KEY) || '{}') || {}; } catch (e) { c = {}; }
    // antes/depois guardam as quebras de linha exatamente como foram digitadas (sem trim)
    return { extra: Math.max(0, parseFloat(c.extra) || 0), antes: String(c.antes || ''), depois: String(c.depois || '') };
}

function ctwAvistaTagsOff() {
    try { return JSON.parse(safeStorage.getItem(AVISTA_TAGS_OFF_KEY) || '{}') || {}; } catch (e) { return {}; }
}

// Uma linha por produto do carrinho: valor salvo + extra à vista (sem taxa de máquina, sem o extra oculto do parcelado)
function ctwAvistaLinhas() {
    const extra = ctwAvistaCfg().extra;
    return carrinhoDeAparelhos.map(p => ({ nome: p.nome, tag: p.tag, valor: (parseFloat(p.valor) || 0) + extra }));
}

function ctwAvistaTexto() {
    const cfg = ctwAvistaCfg(), off = ctwAvistaTagsOff();
    const brl = v => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const linhas = ctwAvistaLinhas();
    const corpo = linhas.map(l => `*${l.nome}* sai por *${brl(l.valor)}* a vista no dinheiro ou pix`).join('\n\n');   // linha em branco entre produtos: no WhatsApp cada um fica no seu bloco
    // antes/depois só some quando TODOS os produtos do carrinho são de etiquetas desligadas
    const semTexto = linhas.length > 0 && linhas.every(l => l.tag && off[l.tag]);
    let texto = corpo;
    // Entre os blocos sempre há uma quebra; cada Enter que o usuário deixou no fim do "antes" ou no começo do "depois" vira uma linha em branco
    if (!semTexto && cfg.antes.trim()) texto = cfg.antes + '\n' + texto;
    if (!semTexto && cfg.depois.trim()) texto = texto + '\n' + cfg.depois;
    return texto;
}

// ── Textos por perfil: textos das etiquetas + à vista antes/depois + "não usar à vista nesta etiqueta" ──
// Moram no Firebase em settings/textosPerfil/{idDoPerfil}; qualquer aparelho com aquele perfil usa e recebe as mudanças ao vivo.
// O localStorage vira só cache (funciona sem internet). O valor extra à vista continua por aparelho.
const TEXTOS_PATH = 'settings/textosPerfil';
const TEXTOS_DONO_KEY = 'ctwTextosDono';   // de qual perfil é o cache deste aparelho
const _tk = nome => encodeURIComponent(String(nome)).replace(/\./g, '%2E');   // chave segura do Firebase (sem . $ # [ ] /)
const _tkDec = k => { try { return decodeURIComponent(k); } catch (e) { return k; } };
let _textosCancel = null, _textosPid = null;

function ctwTextosPid() {
    const nome = (localStorage.getItem('ctwUserProfile') || '').trim();
    if (!nome) return null;
    const achou = Object.entries(window.teamProfilesList || {}).find(([id, p]) => p && p.name === nome);
    return achou ? achou[0] : null;
}

function ctwTextosLocal() {
    const cfg = ctwAvistaCfg(), off = ctwAvistaTagsOff(), tags = {}, tagsOff = {};
    Object.keys(tagTexts).forEach(t => { if (tagTexts[t]) tags[_tk(t)] = tagTexts[t]; });
    Object.keys(off).forEach(t => { if (off[t]) tagsOff[_tk(t)] = true; });
    return { tags, tagsOff, avista: { antes: cfg.antes, depois: cfg.depois } };
}

function ctwTextosAplicar(v) {
    const tags = {}, off = {}, a = v.avista || {}, cfg = ctwAvistaCfg();
    Object.entries(v.tags || {}).forEach(([k, t]) => { tags[_tkDec(k)] = String(t); });
    Object.keys(v.tagsOff || {}).forEach(k => { if (v.tagsOff[k]) off[_tkDec(k)] = true; });
    tagTexts = tags;
    safeStorage.setItem(TAG_TEXTS_KEY, JSON.stringify(tags));
    safeStorage.setItem(AVISTA_TAGS_OFF_KEY, JSON.stringify(off));
    safeStorage.setItem(AVISTA_CFG_KEY, JSON.stringify({ extra: cfg.extra, antes: String(a.antes || ''), depois: String(a.depois || '') }));
}

function ctwTextosIniciar() {
    if (typeof db === 'undefined' || !db || !isAuthReady) return;
    const pid = ctwTextosPid();
    if (pid === _textosPid) return;
    if (_textosCancel) { _textosCancel(); _textosCancel = null; }
    _textosPid = pid;
    if (!pid) return;
    _textosCancel = onValue(ref(db, `${TEXTOS_PATH}/${pid}`), snap => {
        const v = snap.val(), dono = safeStorage.getItem(TEXTOS_DONO_KEY);
        if (v) { ctwTextosAplicar(v); safeStorage.setItem(TEXTOS_DONO_KEY, pid); return; }
        // Perfil sem nada no banco ainda:
        if (!dono) {   // cache antigo (de antes da sincronização): sobe uma vez, para ninguém perder os textos
            const l = ctwTextosLocal();
            if (Object.keys(l.tags).length || Object.keys(l.tagsOff).length || l.avista.antes.trim() || l.avista.depois.trim()) {
                update(ref(db, `${TEXTOS_PATH}/${pid}`), l).catch(e => console.warn('Textos do perfil: não consegui enviar', e));
            }
        } else if (dono !== pid) {   // o cache era de OUTRO perfil: este perfil começa vazio
            ctwTextosAplicar({});
        }
        safeStorage.setItem(TEXTOS_DONO_KEY, pid);
    }, err => console.warn('Textos do perfil: sem acesso', err));
}

// Grava no perfil atual (e, ao renomear/apagar uma etiqueta, acerta a chave em TODOS os perfis).
// antigo/novo: nome da etiqueta antes/depois (novo = null apaga); texto/off: valores do perfil atual.
async function ctwTextosEtiqueta(antigo, novo, texto, off) {
    const pid = ctwTextosPid(), up = {}, ko = _tk(antigo), kn = novo == null ? null : _tk(novo);
    if (ko !== kn) {
        try {
            const todos = (await get(ref(db, TEXTOS_PATH))).val() || {};
            Object.entries(todos).forEach(([id, v]) => {
                if (!v) return;
                ['tags', 'tagsOff'].forEach(g => {
                    if (v[g] && v[g][ko] !== undefined) {
                        if (kn && id !== pid) up[`${id}/${g}/${kn}`] = v[g][ko];
                        up[`${id}/${g}/${ko}`] = null;
                    }
                });
            });
        } catch (e) { console.warn('Textos do perfil: não consegui ler os outros perfis', e); }
    }
    if (pid && kn) { up[`${pid}/tags/${kn}`] = texto || null; up[`${pid}/tagsOff/${kn}`] = off ? true : null; }
    if (!Object.keys(up).length) return;
    if (pid) safeStorage.setItem(TEXTOS_DONO_KEY, pid);
    try { await update(ref(db, TEXTOS_PATH), up); }
    catch (e) { showCustomModal({ message: 'Salvei neste aparelho, mas não consegui enviar os textos para os outros: ' + e.message }); }
}

function ctwTextosAvista(antes, depois) {
    const pid = ctwTextosPid(); if (!pid) return;
    safeStorage.setItem(TEXTOS_DONO_KEY, pid);
    update(ref(db, `${TEXTOS_PATH}/${pid}/avista`), { antes, depois })
        .catch(e => showCustomModal({ message: 'Salvei neste aparelho, mas não consegui enviar o texto à vista para os outros: ' + e.message }));
}

function loadTagTexts() {
    try {
        const stored = safeStorage.getItem(TAG_TEXTS_KEY);
        tagTexts = stored ? JSON.parse(stored) : {};
    } catch (e) {
        console.error("Erro ao carregar textos das etiquetas:", e);
        tagTexts = {};
    }
}

// ============================================================
// ============================================================
// 🤖 FUNÇÃO DE TEMA (ESPECIAL PARA ANDROID)
// Seletor de cores removido — o app usa uma única paleta fixa
// (verde), só claro/escuro continuam alternáveis. Mantém apenas
// a sincronização da barra de status do Android com o fundo atual.
// ============================================================
(function syncAndroidStatusBar() {
    setTimeout(() => {
        const metaTheme = document.getElementById('status-bar-color');
        if (!metaTheme) return;

        const style = getComputedStyle(document.body);
        let androidColor = style.getPropertyValue('--tertiary-color').trim();
        if (!androidColor || androidColor === 'rgba(0, 0, 0, 0)') {
            androidColor = style.backgroundColor;
        }
        if (!androidColor || androidColor === 'rgba(0, 0, 0, 0)') {
            androidColor = '#000000';
        }
        metaTheme.setAttribute('content', androidColor);
    }, 200);
})();





// ════════════════════════════════════════════════════
// TELA DE SALVAR / GERAR PDF — Central Workcell
// Serve a garantia, o orçamento, o contrato e o histórico. Duas fases na mesma tela:
//  1ª) Salvar: o anel contorna o papel conforme o documento é gravado na nuvem (só termina quando gravou de verdade).
//  2ª) Seta de baixar: gera o PDF — o documento aparece de cima para baixo — e só então vem o Enviar (que só envia).
// Uso:
//   const sp = ctwSavePreview.salvando({ previewHtml, docInfo, etapas });
//   sp.passo('etapa'); sp.concluir({ titulo, gerarPdf, onEnviar, ... }); sp.falhar(msg, aoTentar, aoFechar); sp.fechar();
// Documento que já está salvo (histórico): salvando({ etapas: [] }) e concluir() em seguida — só a 2ª fase.
// ════════════════════════════════════════════════════
const ctwSavePreview = (() => {
    // Perímetro do retângulo SVG (266+374)×2 = 1280
    // O rect no SVG: x=3,y=3,w=266,h=374 → perímetro = (266+374)*2 = 1280
    const CIRCUMFERENCE = 1280;

    let _creep = null;   // avanço visual dentro da etapa em curso (a barra nunca fica parada)

    function _el(id) { return document.getElementById(id); }

    // Põe o anel e o % num ponto (0–100) — o avanço vem das etapas reais, não de um relógio
    function _anelEm(pct) {
        const arc = _el('ctwSpArc'), pctEl = _el('ctwSpPct');
        if (arc) arc.style.strokeDashoffset = (CIRCUMFERENCE * (1 - pct / 100)).toFixed(2);
        if (pctEl) pctEl.textContent = Math.round(pct) + '%';
    }

    // 2ª fase: o botão de baixar mostra o avanço e o documento aparece de cima para baixo (0–100)
    function _revelarEm(pct) {
        const da = _el('ctwSpDlArc'), dp = _el('ctwSpDlPct'), sc = _el('ctwSpScroll'), ln = _el('ctwSpLine'), sk = _el('ctwSpSk');
        if (da) da.style.strokeDashoffset = (226 * (1 - pct / 100)).toFixed(2);
        if (dp) dp.textContent = Math.round(pct) + '%';
        if (sc) sc.style.clipPath = pct >= 100 ? 'none' : `inset(0 0 ${(100 - pct).toFixed(2)}% 0)`;
        if (sk) sk.style.clipPath = pct >= 100 ? 'inset(100% 0 0 0)' : `inset(${pct.toFixed(2)}% 0 0 0)`;
        if (ln) { ln.style.top = `calc(${pct.toFixed(2)}% - 3px)`; ln.style.opacity = pct > 0 && pct < 100 ? 1 : 0; }
    }

    // Volta tudo ao estado inicial (sem esqueleto, seta nem recorte)
    function _sairModoSeta() {
        _el('ctwSavePreviewOverlay')?.classList.remove('ctw-sp-dlmode');
        const sc = _el('ctwSpScroll'); if (sc) sc.style.clipPath = '';
        const sk = _el('ctwSpSk'); if (sk) sk.style.clipPath = '';
        const ln = _el('ctwSpLine'); if (ln) { ln.style.opacity = 0; ln.style.top = ''; }
        const pc = _el('ctwSpPct'); if (pc) pc.style.visibility = '';
        const dl = _el('ctwSpDl'); if (dl) { dl.className = 'ctw-sp-dl'; dl.onclick = null; dl.firstElementChild.style.display = ''; }
        const da = _el('ctwSpDlArc'); if (da) da.style.strokeDashoffset = 226;
        const dp = _el('ctwSpDlPct'); if (dp) dp.textContent = '0%';
        _el('ctwSpHint')?.classList.add('hidden');
        const c = _el('ctwSpBtnConfirm'); if (c) c.style.display = '';
        _limparEnviado();
    }

    // Tira da tela o que só existe depois do envio por e-mail (selo, etiqueta e as cores dos botões)
    function _limparEnviado() {
        document.querySelector('#ctwSavePreviewOverlay .ctw-sp-selo')?.remove();
        _el('ctwSpDocInfo')?.querySelector('.ctw-sp-chip-env')?.remove();
        _el('ctwSpBtnConfirm')?.classList.remove('enviado');
        _el('ctwSpBtnCancel')?.classList.remove('destaque', 'apagado');
    }

    // Troca os dois botões do rodapé (e os toques deles)
    function _botoes(rotConfirmar, rotCancelar, aoConfirmar, aoCancelar) {
        const c = _el('ctwSpBtnConfirm'), x = _el('ctwSpBtnCancel');
        const nc = c.cloneNode(false), nx = x.cloneNode(false);
        nc.innerHTML = rotConfirmar || ''; nx.innerHTML = rotCancelar;
        nx.classList.remove('apagado');
        nc.style.display = rotConfirmar ? '' : 'none';
        c.replaceWith(nc); x.replaceWith(nx);
        nc.addEventListener('click', () => aoConfirmar && aoConfirmar(nc));
        nx.addEventListener('click', () => aoCancelar());
        _el('ctwSpActions')?.classList.remove('hidden');
    }

    // Fecha a tela com animação de saída
    function _close() {
        const overlay = _el('ctwSavePreviewOverlay');
        if (!overlay) return;
        clearInterval(_creep);

        overlay.classList.remove('entering');
        overlay.classList.add('leaving');

        setTimeout(() => {
            if (!overlay.classList.contains('leaving')) return;      // já abriu de novo nesse meio tempo: não apaga o estado novo
            overlay.classList.remove('leaving');
            overlay.classList.add('hidden');
            // Limpa estado
            const arc = _el('ctwSpArc');
            if (arc) {
                arc.style.strokeDashoffset = 1280;
                arc.classList.remove('done');
            }
            const pctEl = _el('ctwSpPct');
            if (pctEl) { pctEl.textContent = '0%'; pctEl.classList.remove('done'); }
            _el('ctwSpActions')?.classList.add('hidden');
            _el('ctwSpSteps')?.classList.add('hidden');
            _el('ctwSpMsg')?.classList.add('hidden');
            _el('ctwSpPreviewInner').innerHTML = '';
            _sairModoSeta();
        }, 300);
    }

    // API pública
    return {
        // Abre a tela e começa a fase de salvar.
        // Devolve { passo(texto), concluir({...}), falhar(mensagem, aoTentar, aoFechar), fechar() }
        salvando({ previewHtml = '', docInfo = '', etapas = [], titulo = 'Salvando na nuvem…', subtitulo = 'Só termina quando gravar de verdade. Não feche.' }) {
            clearInterval(_creep);
            _limparEnviado();
            const overlay = _el('ctwSavePreviewOverlay');
            overlay.classList.add('ctw-sp-dlmode');
            const dl = _el('ctwSpDl'), hint = _el('ctwSpHint'), lista = _el('ctwSpSteps'), arcRect = _el('ctwSpArc');
            const inner = _el('ctwSpPreviewInner'); if (inner) inner.innerHTML = previewHtml;
            const msg = (texto, ruim) => { const m = _el('ctwSpMsg'); m.textContent = texto; m.classList.toggle('bad', !!ruim); m.classList.toggle('hidden', !texto); };
            const dica = t => { hint.textContent = t; hint.classList.toggle('hidden', !t); };
            const titulos = (t, sub) => { _el('ctwSpTitle').textContent = t; _el('ctwSpSubtitle').textContent = sub; };
            let atual = 0, falhou = false;
            const desenhar = () => {
                lista.innerHTML = etapas.map((t, k) => `<div class="${k < atual ? 'ok' : k === atual ? (falhou ? 'bad' : 'now') : ''}"><span class="d">${k < atual ? '✓' : (falhou && k === atual ? '!' : '')}</span>${t}</div>`).join('');
                lista.classList.remove('hidden');
            };

            // 1ª fase: salvando na nuvem (o botão de baixar ainda não existe)
            dl.className = 'ctw-sp-dl'; dl.onclick = null; dl.setAttribute('aria-label', 'Gerar o PDF');
            dl.querySelector('.ic').innerHTML = '<path d="M12 4v12M6 11l6 6 6-6M5 20h14"/>';
            _revelarEm(0);
            arcRect.classList.remove('done');
            titulos(titulo, subtitulo);
            dica(''); msg('');
            _el('ctwSpDocInfo').innerHTML = docInfo;
            _el('ctwSpActions')?.classList.add('hidden');
            _anelEm(0); desenhar();
            if (overlay.classList.contains('hidden') || overlay.classList.contains('leaving')) {
                overlay.classList.remove('hidden', 'leaving');
                overlay.classList.add('entering');
            }
            dl.classList.add('esconder');
            _el('ctwSpPct').style.visibility = '';

            return {
                passo(txt) {
                    const k = etapas.indexOf(txt); if (k < 0) return;
                    atual = k; falhou = false; desenhar(); _anelEm(k / etapas.length * 100);
                },
                // Gravou na nuvem. gerarPdf(progresso) devolve o PDF pronto ({ pdfBlob, nomeFinalArquivo }); onEnviar(botao, pdfPronto) só envia.
                concluir({ titulo: tit = 'Salvo', subtitulo: sub = 'Já está na nuvem. Toque na seta para gerar o PDF.', subPronto = 'Toque em Enviar quando quiser mandar ao cliente.',
                           docInfo: info = '', html = '', aviso = '', gerarPdf = null, onEnviar = null,
                           rotuloEnvio = 'Enviar', iconeEnvio = 'bi-send-fill', aoFechar = null } = {}) {
                    atual = etapas.length; lista.classList.add('hidden');
                    _anelEm(100); arcRect.classList.add('done'); _el('ctwSpPct').style.visibility = 'hidden';
                    if (info) _el('ctwSpDocInfo').innerHTML = info;
                    if (html && inner) inner.innerHTML = html;       // o documento final, com o número de verdade (aparece quando o PDF ficar pronto)
                    msg(aviso, true);
                    let pdf = null, enviando = false;
                    const fechar = () => { _close(); if (typeof aoFechar === 'function') aoFechar(); };
                    // enviado: depois de um envio de e-mail confirmado o botão vira "Enviado ✓" (toque = enviar de novo) e o Fechar ganha destaque
                    const enviar = (enviado) => {
                        _botoes(enviado ? '<span>Enviado ✓</span><small>toque para enviar de novo</small>' : `<i class="bi ${iconeEnvio}"></i> ${rotuloEnvio}`, '<i class="bi bi-x-lg"></i> Fechar',
                            (botao) => {
                                if (enviando || typeof onEnviar !== 'function') return;     // um toque de cada vez (a folha de compartilhar não abre duas vezes)
                                enviando = true;
                                let r; try { r = onEnviar(botao, pdf); } catch (e) { console.error(e); }
                                Promise.resolve(r).then(res => { if (res && res.enviado) marcarEnviado(res); }).catch(e => console.error(e)).finally(() => { enviando = false; });
                            }, fechar);
                        _el('ctwSpBtnConfirm').classList.toggle('enviado', !!enviado);
                        _el('ctwSpBtnCancel').classList.toggle('destaque', !!enviado);
                    };
                    const marcarEnviado = (res) => {
                        titulos('✓ Enviado!', 'O PDF foi para o e-mail do cliente.');
                        const roda = document.querySelector('#ctwSavePreviewOverlay .ctw-sp-ring-wrap');
                        if (roda && !roda.querySelector('.ctw-sp-selo')) roda.insertAdjacentHTML('beforeend', '<div class="ctw-sp-selo"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg>ENVIADO</div>');
                        const info = _el('ctwSpDocInfo');
                        info?.querySelector('.ctw-sp-chip-env')?.remove();
                        info?.insertAdjacentHTML('beforeend', '<div class="ctw-sp-chip-env"><i class="bi bi-envelope-at-fill"></i><span>' + escapeHtml(res.para || '') + ' · ' + escapeHtml(res.texto || '') + '</span></div>');
                        enviar(true);
                    };
                    const pronta = () => {
                        clearInterval(_creep);
                        _revelarEm(100); dl.classList.add('fim'); dica('');
                        titulos('✓ PDF pronto', subPronto);
                        enviar();
                    };
                    const gerar = async () => {
                        dl.onclick = null; dl.className = 'ctw-sp-dl run'; dica('');
                        titulos('Gerando o PDF…', 'O documento aparece conforme o PDF fica pronto.');
                        _el('ctwSpActions')?.classList.add('hidden');
                        let cur = 0, alvo = 4; _revelarEm(0);
                        clearInterval(_creep);
                        _creep = setInterval(() => { cur += (alvo - cur) * 0.12; _revelarEm(cur); }, 120);
                        try {
                            const limite = new Promise((_, rej) => setTimeout(() => rej(new Error('demorou demais')), 120000));   // nunca fica preso para sempre
                            pdf = await Promise.race([gerarPdf(p => { alvo = Math.min(95, Math.max(alvo, p)); }), limite]);
                            pronta();
                        } catch (e) {
                            clearInterval(_creep);
                            console.error(e);
                            dl.className = 'ctw-sp-dl err'; dl.firstElementChild.style.display = 'none';
                            titulos(tit + ': o PDF não saiu', '');
                            msg('Não consegui gerar o PDF: ' + ((e && e.message) || 'erro desconhecido') + '.', true);
                            dica('Toque na seta para tentar de novo.');
                            dl.onclick = gerar;
                            _botoes(null, '<i class="bi bi-x-lg"></i> Fechar', null, fechar);
                        }
                    };
                    // 2ª fase: esqueleto + seta
                    dl.classList.remove('esconder'); dl.firstElementChild.style.display = '';
                    titulos('✓ ' + tit, sub);
                    dica('Toque na seta para gerar o PDF.');
                    dl.onclick = gerar;
                    _botoes(null, '<i class="bi bi-x-lg"></i> Fechar', null, fechar);
                },
                falhar(mensagem, aoTentar, aoFechar) {
                    falhou = true; desenhar();
                    titulos('Não terminou de salvar', '');
                    msg(String(mensagem).replace(/[.\s]*$/, '.') + ' Ao tentar de novo, nada fica duplicado.', true);
                    _botoes('<i class="bi bi-arrow-repeat"></i> Tentar de novo', '<i class="bi bi-x-lg"></i> Fechar',
                        () => { if (typeof aoTentar === 'function') aoTentar(); },
                        () => { _close(); if (typeof aoFechar === 'function') aoFechar(); });
                },
                // Fecha a tela sem mais nada (quando o aviso que vem depois precisa aparecer por cima do que está por baixo)
                fechar() { _close(); },
            };
        },
    };
})();

async function main() {
    try {
        setupPWA();
        setTimeout(ctwAvisarVersaoNova, 2500);
        applyTheme(safeStorage.getItem('ctwTheme') === 'dark' ? 'dark' : 'light');

        app = initializeApp(firebaseConfig); 
        auth = getAuth(app); 
        db = getDatabase(app);

        // Indicador de status de conexão (bolinha no topo v2). Usa o nó
        // especial .info/connected do Realtime Database, que reflete a
        // conexão de verdade com o Firebase (não só "tem internet").
        onValue(ref(db, '.info/connected'), (snap) => {
            const conectado = snap.val() === true;
            const el = document.getElementById('ctwConnStatus');
            if (!el) return;
            const label = el.querySelector('.ctw-conn-label');
            el.classList.remove('ctw-conn-checking', 'ctw-conn-online', 'ctw-conn-offline');
            if (conectado) {
                el.classList.add('ctw-conn-online');
                el.title = 'Conectado';
                if (label) label.textContent = 'Online';
            } else {
                el.classList.add('ctw-conn-offline');
                el.title = 'Sem conexão — as alterações podem não estar sendo salvas';
                if (label) label.textContent = 'Offline';
            }
        });

        onAuthStateChanged(auth, async (user) => {
            if (user) {
                userId = user.uid;
                isAuthReady = true;
                // Expõe db AGORA — depois do auth, quando db está pronto
                window._firebaseDB = db;
                document.dispatchEvent(new CustomEvent('ctwDBReady'));
                window._dbRef    = ref;    // expõe ref() para módulos IIFE
                window._dbUpdate = update; // expõe update() para módulos IIFE

                // Cache de garantias para VIP/Ranking: só é baixado quando uma tela precisa dele
                // (Clientes; a tela de Garantia já mantém o cache pelo próprio listener). Baixar todas
                // as garantias no boot pesava em celular fraco e em dados móveis.
                window._bookipsCache = window._bookipsCache || [];
                window.ctwIniciarCacheBookips = () => {
                    if (window._bookipsCacheOn) return;
                    window._bookipsCacheOn = true;
                    onValue(ref(db, 'bookips'), snap => {
                        const v = snap.val();
                        window._bookipsCache = v ? Object.values(v) : [];
                        const tela = document.getElementById('clientsContainer');
                        if (tela && !tela.classList.contains('hidden')) window._renderRankingEstrelas?.();
                    });
                };

                // PERFORMANCE: esconde loading IMEDIATAMENTE após auth
                // dados carregam em background sem bloquear a UI
                const loadingOverlay = document.getElementById('loadingOverlay');
                
                // Navega já — sempre para a tela inicial (a pedido do
                // usuário, removido o "lembrar última tela" que fazia o
                // app abrir direto em telas como a calculadora sozinho).
                showMainSection('main');

                // Tira a tela de abertura: a logo cresce e a tela inicial abre de dentro dela
                if (typeof window.ctwAbrirApp === 'function') window.ctwAbrirApp();
                else if (loadingOverlay) loadingOverlay.style.display = 'none';

                // Carrega dados em background — paralelo, sem travar a UI
                setTimeout(() => {
                    loadRatesFromDB();
                    loadProductsFromDB();
                    loadTagsFromDB();
                    loadTagTexts();
                    loadSettingsFromDB();
                    setupNotificationListeners();
                    setupTeamProfilesListener();
                }, 50);
            } else {
                await signInAnonymously(auth);
            }
        });
    } catch (error) { 
        console.error("Erro:", error); 
    }
}

    

document.addEventListener('DOMContentLoaded', () => {

        // --- LÓGICA DE MÁSCARA DE DINHEIRO (R$) AO VIVO ---
    
    const moneyInput = document.getElementById('editPriceInput');

    moneyInput?.addEventListener('input', (e) => {
        let value = e.target.value;
        
        // 1. Remove tudo que não for dígito (0-9)
        value = value.replace(/\D/g, "");
        
        // 2. Divide por 100 para considerar os centavos
        // Ex: se digitou "259900", vira 2599.00
        const floatValue = (parseFloat(value) / 100);
        
        if(isNaN(floatValue)) {
            e.target.value = "";
            return;
        }

        // 3. Formata como moeda brasileira
        e.target.value = floatValue.toLocaleString('pt-BR', {
            style: 'currency',
            currency: 'BRL'
        });
    });

    // Confirmar valor: modo 'calculo' (ajuste só desta conta, todos os perfis) ou 'sistema' (grava no banco, só perfil dev)
    document.getElementById('confirmEditPriceBtn')?.addEventListener('click', async () => {
        const index = document.getElementById('editPriceProductIndex').value;
        const modo = document.getElementById('editPriceModo').value;
        const itemCarrinho = carrinhoDeAparelhos[index]; // O item no carrinho
        if (!itemCarrinho) { closePriceModal(); return; }

        // Pega o valor do campo e limpa a formatação (R$)
        const cleanValue = (parseFloat(document.getElementById('editPriceInput').value.replace(/\D/g, "")) || NaN) / 100;
        if (!(cleanValue > 0)) { showCustomModal({ message: "Valor inválido." }); return; }

        if (modo === 'calculo') {
            // Ajuste só deste cálculo: não toca no banco nem na lista de produtos (o item do carrinho é uma cópia)
            // (dev: vale para todas as unidades do mesmo card)
            ctwGrupoIdx(index).forEach(i => {
                const it = carrinhoDeAparelhos[i];
                const original = it.valorOriginal !== undefined ? it.valorOriginal : it.valor;
                it.valor = cleanValue;
                if (Math.abs(cleanValue - original) < 0.005) delete it.valorOriginal; else it.valorOriginal = original;
            });
            renderCarrinho(); calculateAparelho(); closePriceModal();
            return;
        }

        // Modo sistema: grava o preço oficial (só perfil dev)
        if (!ctwPodeEditarSistema()) { closePriceModal(); showCustomModal({ message: 'Só o perfil dev altera o cadastro do sistema.' }); return; }
        const productId = itemCarrinho.id;
        try {
            await updateProductInDB(productId, { valor: cleanValue });
            carrinhoDeAparelhos.forEach(it => { if (it.id === productId) { it.valor = cleanValue; delete it.valorOriginal; } });
            const produtoNaMemoria = products.find(p => p.id === productId);
            if (produtoNaMemoria) produtoNaMemoria.valor = cleanValue;
            renderCarrinho(); calculateAparelho(); closePriceModal();
            showCustomModal({ message: "Preço atualizado no sistema com sucesso!" });
        } catch (error) {
            console.error(error);
            showCustomModal({ message: "Erro ao salvar no banco de dados." });
        }
    });

    // LISTENER PARA O NOVO CARD (Cores e Preço)
        // LISTENER ATUALIZADO PARA O CARRINHO UNIFICADO
    // Mudamos de 'aparelhoInfoNote' para 'carrinhoAparelhosContainer'
        // LISTENER DO CARRINHO (Editar Valor, Editar Cores E FAVORITAR)
    const carrinhoContainer = document.getElementById('carrinhoAparelhosContainer');
    
    if (carrinhoContainer) {
        carrinhoContainer?.addEventListener('click', (e) => {

            // Quantidade (dev): [−] tira uma unidade, [+] repete o aparelho
            const qtdBtn = e.target.closest('[data-qtd]');
            if (qtdBtn) { e.preventDefault(); ctwMudarQtd(parseInt(qtdBtn.dataset.index, 10), parseInt(qtdBtn.dataset.qtd, 10)); return; }

            // --- CÓDIGO NOVO: CLIQUE DA ENGRENAGEM ---
            const gearBtn = e.target.closest('.btn-settings-toggle');
            if (gearBtn) {
                e.preventDefault();
                const card = gearBtn.closest('.product-action-card');
                const abrir = !gearBtn.classList.contains('active');
                // Liga/Desliga os painéis do card (ajuste do cálculo e, para o dev, o cadastro do sistema)
                card.querySelectorAll('.product-adjust-panel, .product-admin-panel').forEach(pn => pn.classList.toggle('active', abrir));
                gearBtn.classList.toggle('active', abrir);
                return; // Para aqui e não executa o resto
            }

            // Card dev: valor deste cálculo (chip), cor (bolinha) e cadastro no sistema (engrenagem)
            const chip = e.target.closest('.ctw-valor');
            if (chip) { e.preventDefault(); ctwAbrirPreco('calculo', chip.dataset.index); return; }
            const corBtn = e.target.closest('.ctw-cor');
            if (corBtn) { e.preventDefault(); if (ctwPodeEditarSistema()) openColorPicker(corBtn.dataset.id); return; }
            const engr = e.target.closest('.ctw-gear');
            if (engr) {
                e.preventDefault();
                if (!ctwPodeEditarSistema()) return;
                const ov = document.getElementById('ctwSysOverlay');
                ov.dataset.index = engr.dataset.index; ov.dataset.id = engr.dataset.id;
                document.getElementById('ctwSysNome').textContent = carrinhoDeAparelhos[engr.dataset.index]?.nome || '';
                ov.classList.add('active');
                return;
            }

            // 0. Ajuste só deste cálculo (todos os perfis)
            const adjBtn = e.target.closest('.adj-price-btn');
            if (adjBtn) { e.preventDefault(); ctwAbrirPreco('calculo', adjBtn.dataset.index); return; }
            const resetBtn = e.target.closest('.adj-reset-btn');
            if (resetBtn) { e.preventDefault(); ctwVoltarOriginal(resetBtn.dataset.index); return; }

            // Edição do cadastro oficial: só perfil dev (a tela já nem mostra os botões para os demais)
            if (e.target.closest('.edit-colors-btn, .edit-price-btn, .edit-name-btn') && !ctwPodeEditarSistema()) return;

            // 1. Botão Editar Cores
            const colorBtn = e.target.closest('.edit-colors-btn');
            if (colorBtn) { 
                e.preventDefault(); 
                openColorPicker(colorBtn.dataset.id); 
                return;
            }

            // 2. Botão Editar Valor
            const priceBtn = e.target.closest('.edit-price-btn');
            if (priceBtn) { e.preventDefault(); ctwAbrirPreco('sistema', priceBtn.dataset.index); return; }

            // 3. Botão Editar Nome
            const nameBtn = e.target.closest('.edit-name-btn');
            if (nameBtn) { e.preventDefault(); ctwAbrirNome(nameBtn.dataset.index, nameBtn.dataset.id); }
        });
    }

    // Engrenagem do card dev: escolhe o que editar no cadastro do sistema (reaproveita os modais de nome, valor e cores)
    const sysOv = document.getElementById('ctwSysOverlay');
    sysOv?.addEventListener('click', (e) => {
        if (e.target === sysOv || e.target.closest('#ctwSysFechar')) { sysOv.classList.remove('active'); return; }
        const r = e.target.closest('[data-sys]');
        if (!r || !ctwPodeEditarSistema()) return;
        sysOv.classList.remove('active');
        if (r.dataset.sys === 'nome') ctwAbrirNome(sysOv.dataset.index, sysOv.dataset.id);
        else if (r.dataset.sys === 'valor') ctwAbrirPreco('sistema', sysOv.dataset.index);
        else openColorPicker(sysOv.dataset.id);
    });
    document.getElementById('editPriceResetBtn')?.addEventListener('click', () => {
        if (ctwVoltarOriginal(document.getElementById('editPriceProductIndex').value)) closePriceModal();
    });

    // Lógica do Modal de Editar Preço
    const closePriceModal = () => document.getElementById('editPriceModalOverlay').classList.remove('active');
    document.getElementById('cancelEditPriceBtn')?.addEventListener('click', closePriceModal);

    // Lógica do Modal de Editar Nome
    const closeNameModal = () => { const m = document.getElementById('editNameModalOverlay'); if(m) m.classList.remove('active'); };
    const _cancelEditNameBtn = document.getElementById('cancelEditNameBtn');
    const _confirmEditNameBtn = document.getElementById('confirmEditNameBtn');
    const _editNameModalOverlay = document.getElementById('editNameModalOverlay');
    if (_cancelEditNameBtn) _cancelEditNameBtn?.addEventListener('click', closeNameModal);
    if (_editNameModalOverlay) _editNameModalOverlay?.addEventListener('click', (e) => { if (e.target.id === 'editNameModalOverlay') closeNameModal(); });
    if (_confirmEditNameBtn) _confirmEditNameBtn?.addEventListener('click', async () => {
        if (!ctwPodeEditarSistema()) { closeNameModal(); return; }
        const newName = document.getElementById('editNameInput').value.trim();
        const productId = document.getElementById('editNameProductId').value;
        const index = document.getElementById('editNameProductIndex').value;
        if (!newName) { showCustomModal({ message: 'O nome não pode ficar vazio.' }); return; }
        try {
            await updateProductInDB(productId, { nome: newName });
            // Atualiza carrinho
            if (carrinhoDeAparelhos[index]) carrinhoDeAparelhos[index].nome = newName;
            carrinhoDeAparelhos.forEach(it => { if (it.id === productId) it.nome = newName; });   // unidades do mesmo produto continuam juntas
            // Atualiza lista em memória
            const p = products.find(p => p.id === productId);
            if (p) p.nome = newName;
            renderCarrinho();
            calculateAparelho();
            closeNameModal();
            showCustomModal({ message: `Nome atualizado para "${newName}" com sucesso!` });
        } catch (err) {
            showCustomModal({ message: 'Erro ao salvar o nome.' });
        }
    });

    // Lógica do Modal Quick Add Produto
    const closeQuickAddModal = () => { const m = document.getElementById('quickAddModalOverlay'); if(m) m.classList.remove('active'); };
    const _cancelQuickAddBtn = document.getElementById('cancelQuickAddBtn');
    const _confirmQuickAddBtn = document.getElementById('confirmQuickAddBtn');
    const _quickAddModalOverlay = document.getElementById('quickAddModalOverlay');
    if (_cancelQuickAddBtn) _cancelQuickAddBtn?.addEventListener('click', closeQuickAddModal);
    if (_quickAddModalOverlay) _quickAddModalOverlay?.addEventListener('click', (e) => { if (e.target.id === 'quickAddModalOverlay') closeQuickAddModal(); });
    if (_confirmQuickAddBtn) _confirmQuickAddBtn?.addEventListener('click', async () => {
        const nome = document.getElementById('quickAddProductName').value.trim();
        const valorRaw = document.getElementById('quickAddProductValue').value;
        const quantidade = parseInt(document.getElementById('quickAddProductQty').value) || 1;
        if (!nome) { showCustomModal({ message: 'O nome é obrigatório.' }); return; }
        const valor = parseBrazilianCurrencyToFloat(valorRaw);
        if (isNaN(valor) || valor <= 0) { showCustomModal({ message: 'Informe um valor válido.' }); return; }
        const newProduct = { nome, valor, quantidade, cores: [..._quickAddColors], ignorarContagem: false, tag: 'Nenhuma' };
        try {
            const newRef = await push(getProductsRef(), newProduct);
            const saved = { ...newProduct, id: newRef.key };
            closeQuickAddModal();
            const aparelhoInput = document.getElementById('aparelhoSearch');
            const stockInput = document.getElementById('stockSearchInput');
            if (_quickAddContext === 'aparelho') {
                if (aparelhoInput) { aparelhoInput.value = ''; document.getElementById('aparelhoResultsContainer').innerHTML = ''; }
                handleProductSelectionForAparelho(saved);
            } else {
                if (stockInput) { stockInput.value = ''; }
                const hint = document.getElementById('stockNotFoundHint');
                if (hint) hint.innerHTML = '';
                filterStockProducts();
            }
            showCustomModal({ message: `"${nome}" adicionado ao sistema com sucesso!` });
        } catch (err) {
            showCustomModal({ message: `Erro ao salvar: ${err.message}` });
        }
    });
    
    // Tema escuro e Claro

    // 1. Usa a chave correta 'ctwTheme' (antes estava 'theme' e dava erro)
    const savedTheme = safeStorage.getItem('ctwTheme') === 'dark' ? 'dark' : 'light';
    
    // 2. Aplica o tema visualmente no site
    applyTheme(savedTheme);
    
    // 3. A CORREÇÃO MÁGICA: Sincroniza o botão
    if (themeToggleCheckbox) {
        // Se o tema salvo for 'light', força o botão a ficar MARCADO.
        // Se for 'dark', força a ficar DESMARCADO.
        themeToggleCheckbox.checked = (savedTheme === 'light');
        
        // Garante que o evento só seja adicionado uma vez
        themeToggleCheckbox.removeEventListener('change', toggleTheme);
        themeToggleCheckbox?.addEventListener('change', toggleTheme);
    }


    // Estoque pede senha. Usado pela ferramenta "Estoque" do Início.
    // aoLiberar (opcional) roda só depois da senha certa, antes de abrir a tela.
    window.ctwAbrirEstoque = (aoLiberar) => {
        ctwComSenha({
            message: "Digite a senha para acessar o Estoque:",
            showPassword: true,
            confirmText: "Acessar",
            onConfirm: (password) => {
                if (password === "220390") {
                    if (typeof aoLiberar === 'function') aoLiberar();
                    showMainSection('stock');
                } else {
                    showCustomModal({ message: "Senha incorreta." });
                }
            },
            onCancel: () => {}
        });
    };
    document.getElementById('goToAdmin')?.addEventListener('click', () => showMainSection('administracao'));
    // Atalhos do Módulo dev (só aparecem com o módulo ligado): WhatsApp e Preços no Mais
    document.getElementById('ctwSheetPrecos')?.addEventListener('click', () => {
        if (!window.ctwEhDev()) return;
        window.ctwCarregarModulo('precosync').then(m => m.abrir()).catch(() => showCustomModal({ message: "Erro ao abrir o módulo. Verifique a internet e tente de novo." }));
    });
    // Estoque → botão do PDF (só dev): abre direto a tela de enviar o PDF para conferir as quantidades
    document.getElementById('stockPdfBtn')?.addEventListener('click', () => {
        if (!window.ctwEhDev()) return;
        window.ctwCarregarModulo('precosync').then(m => m.abrir({ enviar: true })).catch(() => showCustomModal({ message: "Erro ao abrir o módulo. Verifique a internet e tente de novo." }));
    });
    // Mais → "Dev" (só aparece com o Módulo dev ligado): abre o painel
    document.getElementById('ctwSheetDev')?.addEventListener('click', () => {
        if (!window.ctwEhDev()) return;
        window.ctwCarregarModulo('modulodev').then(m => m.abrir()).catch(() => showCustomModal({ message: "Não consegui abrir agora. Tente de novo." }));
    });

    document.getElementById('backFromStock')?.addEventListener('click', () => showMainSection('main'));
    document.getElementById('backFromAdmin')?.addEventListener('click', () => showMainSection('mais'));
    document.getElementById('backFromRepairs')?.addEventListener('click', () => showMainSection('main'));
    document.getElementById('backFromReposicao')?.addEventListener('click', () => showMainSection('main'));

   


    // 1. Botão que está DENTRO da Administração para ir aos Clientes
    const btnAdminClients = document.getElementById('btnAdminClients');
    if (btnAdminClients) {
        btnAdminClients?.addEventListener('click', () => {
            showMainSection('clients');
        });
    }

    // 2. Botão Voltar (Da tela de Clientes volta para Administração)
    const btnBackFromClients = document.getElementById('backFromClients');
    if (btnBackFromClients) {
        btnBackFromClients?.addEventListener('click', () => {
            showMainSection('administracao'); 
        });
    }

    // 3. Campo de Busca na tabela
    const clientSearchInput = document.getElementById('clientSearchInput');
    if (clientSearchInput) {
        clientSearchInput?.addEventListener('input', (e) => {
            renderClientsTable(e.target.value);
        });
    }
    
    // 4. Botão Importar (Ainda sem função, só avisa)
    const btnImport = document.getElementById('btnImportClients');
    if(btnImport) {
        btnImport?.addEventListener('click', () => {
            showCustomModal({ message: "Aguarde o próximo passo para importar CSV!" });
        });
    }
    // =======================================================

    // ... o resto do código continua (goToAdminFromEmptyState etc) ...
    document.getElementById('goToAdminFromEmptyState')?.addEventListener('click', () => showMainSection('administracao'));

    // Voltar da tela de Taxas (qualquer aba): sai da calculadora e limpa a seleção múltipla do "Por aparelho"
    document.getElementById('backFromCalc')?.addEventListener('click', () => {
        const fabBtn = document.getElementById('fabCopyMulti');
        if (fabBtn) fabBtn.style.display = 'none';
        document.querySelectorAll('.copyable-row.is-selected').forEach(r => r.classList.remove('is-selected'));
        showMainSection('main');
    });

    // ── Aplica padrão de maquininha em TODOS os selects logo no início ──
    (function aplicarPadraoMaquinaGlobal() {
        const defMachine = safeStorage.getItem('ctwDefaultMachine');
        const defBrand   = safeStorage.getItem('ctwDefaultBrand');
        if (!defMachine) return;
        ['machine1','machine2','machine3','machine4','machine5'].forEach(id => {
            const sel = document.getElementById(id);
            if (sel) sel.value = defMachine;
        });
        if (defMachine !== 'pagbank' && defBrand) {
            ['brand1','brand2','brand3','brand4','brand5'].forEach(id => {
                const sel = document.getElementById(id);
                if (sel) sel.value = defBrand;
            });
        }
    })();

    // Pílulas de Taxas: trocar de aba não empilha histórico; tocar na aba em que já está não faz nada (não zera o que foi digitado)
    ['openFecharVenda', 'openRepassarValores', 'openCalcularEmprestimo', 'openCalcularPorAparelho'].forEach(id => {
        const _btn = document.getElementById(id);
        const destino = id.slice(4).charAt(0).toLowerCase() + id.slice(5);
        if (_btn) _btn.addEventListener('click', () => { if (currentCalculatorSectionId !== destino) openCalculatorSection(destino); });
    });

    const installmentsSlider = document.getElementById('installments1');
    const installmentsValueDisplay = document.getElementById('installments1Value');
    installmentsSlider?.addEventListener('input', () => {
        const value = installmentsSlider.value;
        installmentsValueDisplay.textContent = (value === '0') ? 'Débito' : `${value}x`;
        updateFecharVendaUI();
    });

    document.getElementById('machine1')?.addEventListener('change', (event) => {
    updateInstallmentsOptions(); 
    updateFecharVendaUI(); 
    if(event.isTrusted && document.getElementById('machine1')?.value !== 'pagbank') {
        openFlagModal(document.getElementById('machine1'));
    } 
});
    document.getElementById('brand1')?.addEventListener('change', updateFecharVendaUI);
    document.getElementById('vendaModeToggle')?.addEventListener('change', updateFecharVendaUI);
    document.querySelectorAll('input[name="manualMode"]').forEach(radio => radio?.addEventListener('change', updateFecharVendaUI));
    document.getElementById('vendaProdutoSearch')?.addEventListener('input', () => displayDynamicSearchResults(document.getElementById('vendaProdutoSearch')?.value, 'vendaSearchResultsContainer', handleProductSelectionForVenda));
    document.getElementById('fecharVendaValue')?.addEventListener('input', calculateFecharVenda);
    document.getElementById('resultFecharVenda')?.addEventListener('change', e => { if (e.target && e.target.id === 'descontarFoneCheckbox') calculateFecharVenda(); });
    document.getElementById('entradaAVistaCheckbox')?.addEventListener('change', toggleEntradaAVistaUI);
    document.getElementById('valorEntradaAVista')?.addEventListener('input', calculateFecharVenda);
    document.getElementById('valorPassadoNoCartao')?.addEventListener('input', calculateFecharVenda);

    document.getElementById('aparelhoSearch')?.addEventListener('input', () => {
        const searchTerm = document.getElementById('aparelhoSearch').value;
        if (currentlySelectedProductForCalc && searchTerm !== currentlySelectedProductForCalc.nome) {
            currentlySelectedProductForCalc = null;
        }
        displayDynamicSearchResults(searchTerm, 'aparelhoResultsContainer', handleProductSelectionForAparelho);
    });
    // Busca por IA (atalho do Módulo dev) no Por aparelho
    document.getElementById('aparelhoIaBtn')?.addEventListener('click', async () => {
        if (!window.ctwEhDev()) return;
        try { (await window.ctwCarregarModulo('buscaia')).abrir(); }
        catch (err) { console.warn('[busca ia]', err); showCustomModal({ message: 'Não consegui abrir a busca por IA agora. Tente de novo.' }); }
    });
    // Entrada em texto com vírgula: ao sair do campo vira "1.000,00"; ao entrar volta para "1000,00" para editar
    const entradaEl = document.getElementById('entradaAparelho');
    entradaEl?.addEventListener('input', calculateAparelho);
    entradaEl?.addEventListener('blur', () => { const v = ctwEntradaVal(); entradaEl.value = v > 0 ? ctwFmtEntrada(v) : ''; });
    entradaEl?.addEventListener('focus', () => { const v = ctwEntradaVal(); if (v > 0) { entradaEl.value = v.toFixed(2).replace('.', ','); setTimeout(() => { try { entradaEl.select(); } catch (e) { /* ok */ } }, 0); } });
    document.getElementById('valorExtraAparelho')?.addEventListener('input', calculateAparelho);
    document.getElementById('toggleValorExtraBtn')?.addEventListener('click', (e) => {
        const btn = e.currentTarget;
        const container = document.getElementById('valorExtraContainer');
        btn.classList.toggle('is-active');
        container.classList.toggle('is-active');
    });

    // Faixas de valor a mais (dev): cada linha vale "a partir da parcela N, o extra é R$ X"
    ctwFxRender();
    const fxBox = document.getElementById('ctwFxBox');
    fxBox?.addEventListener('input', (e) => {
        const t = e.target, l = ctwFaixasRaw();
        const i = t.dataset.fxDe !== undefined ? parseInt(t.dataset.fxDe, 10) : parseInt(t.dataset.fxV, 10);
        if (!l[i]) return;
        if (t.dataset.fxDe !== undefined) l[i].de = t.value; else l[i].v = t.value;
        ctwFaixasSalvar(l); ctwFxAviso(); calculateAparelho();   // sem refazer as linhas: o campo não perde o foco
    });
    fxBox?.addEventListener('click', (e) => {
        const l = ctwFaixasRaw();
        if (e.target.closest('#ctwFxAdd')) {
            if (l.length >= CTW_FX_MAX) return;
            const ult = Math.max(0, ...ctwFaixasAnalisa().map(f => f.de || 0));
            l.push({ de: String(Math.min(99, ult ? ult + 6 : 6)), v: '' });
        } else {
            const del = e.target.closest('[data-fx-del]'); if (!del) return;
            l.splice(parseInt(del.dataset.fxDel, 10), 1);
        }
        ctwFaixasSalvar(l); ctwFxRender(); calculateAparelho();
    });

    // Maquininhas (dev): a gaveta abre e fecha; "Usar uma | Usar duas", trocar principal/segunda e guardar o padrão
    const maq = document.getElementById('ctwMaq');
    if (maq) {
        const refaz = () => { _mixSig = ''; calculateAparelho(); };
        maq.addEventListener('click', (e) => {
            if (e.target.closest('#ctwMaqH, #ctwMaqOk')) { _maqAberta = !_maqAberta; refaz(); return; }
            const n = e.target.closest('[data-maq-n]');
            if (n) { const cfg = ctwMixCfg(); cfg.on = n.dataset.maqN === '2'; ctwMixSalvar(cfg); refaz(); return; }
            if (e.target.closest('#ctwMaqSalva')) {
                const sel = document.getElementById('machine3'), cfg = ctwMixCfg(), m2 = ctwMixMaquina(sel.value);
                safeStorage.setItem(CTW_MAQ_PAD_KEY, JSON.stringify({ m1: sel.value, on: !!m2, machine: m2 || cfg.machine || ctwMaqPadrao().machine }));
                refaz(); return;
            }
            if (e.target.closest('#ctwMaqVolta')) {
                const mudou = ctwMaqAplicarPadrao(); _maqAberta = true;
                if (mudou) updateCalcularPorAparelhoUI(); else refaz();
            }
        });
        // Principal: troca a maquininha de verdade (mesmo caminho do seletor antigo, inclusive a escolha da bandeira)
        document.getElementById('ctwMaqM1')?.addEventListener('change', (e) => {
            const sel = document.getElementById('machine3');
            sel.value = e.target.value;
            const ev = new Event('change'); ev.ctwUser = true; sel.dispatchEvent(ev);
        });
        document.getElementById('ctwMixSel')?.addEventListener('change', (e) => {
            const cfg = ctwMixCfg(); cfg.machine = e.target.value; ctwMixSalvar(cfg); refaz();
        });
    }

    // Modo cliente (dev): olho no topo. Segurar 1 s desliga; o Android acha que segurar é "copiar texto", então bloqueamos seleção e menu
    const cliBtn = document.getElementById('ctwCliBtn');
    if (cliBtn) {
        let timer = null, segurou = false;
        const parar = () => { clearTimeout(timer); timer = null; };
        cliBtn.addEventListener('pointerdown', () => {
            segurou = false; parar();
            if (!ctwCliOn()) return;   // desligado: o toque é tratado no "click"
            timer = setTimeout(() => {
                timer = null; segurou = true;
                safeStorage.setItem(CTW_CLI_KEY, '0'); ctwCliAplicar();
                try { if (navigator.vibrate) navigator.vibrate(40); } catch (err) { /* sem vibração: tudo bem */ }
            }, CTW_CLI_HOLD_MS);
        });
        ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => cliBtn.addEventListener(ev, parar));
        ['contextmenu', 'selectstart', 'dragstart'].forEach(ev => cliBtn.addEventListener(ev, e => e.preventDefault()));
        cliBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (segurou) { segurou = false; return; }   // o clique que sobra de segurar
            if (!ctwDevOn() || ctwCliOn()) return;      // oculto: toque curto não faz nada
            safeStorage.setItem(CTW_CLI_KEY, '1'); ctwCliAplicar();
        });
    }

    document.getElementById('machine3')?.addEventListener('change', (event) => {
    updateCalcularPorAparelhoUI(); 
    if((event.isTrusted || event.ctwUser) && document.getElementById('machine3').value !== 'pagbank') {
        openFlagModal(document.getElementById('machine3'));
    }
});
    document.getElementById('brand3')?.addEventListener('change', updateCalcularPorAparelhoUI);

    document.getElementById('aparelhoFavoritosContainer')?.addEventListener('click', e => {
        const favoriteBtn = e.target.closest('.favorito-btn');
        const removeBtn = e.target.closest('.remove-favorito-btn');
        if (favoriteBtn) {
            applyAparelhoFavorite(favoriteBtn.dataset.name);
        } else if (removeBtn) {
            removeAparelhoFavorite(removeBtn.dataset.name);
        }
    });

    // --- Seleção múltipla e cópia do "Por aparelho" (o texto sai de ctwCopiarLinhas) ---
    let fab = document.getElementById('fabCopyMulti');
    if (!fab) {
        fab = document.createElement('button');
        fab.id = 'fabCopyMulti';
        fab.className = 'btn btn-primary';
        fab.style.display = 'none';
        document.body.appendChild(fab);
    }
    fab.onclick = () => ctwCopiarLinhas([...document.querySelectorAll('#resultCalcularPorAparelho .copyable-row.is-selected')], false);

    document.getElementById('resultCalcularPorAparelho')?.addEventListener('click', (e) => {
        const modo = e.target.closest('[data-apmodo]');
        if (modo) { ctwApModo = modo.dataset.apmodo; calculateAparelho(); return; }

        if (e.target.closest('.avista-row') && carrinhoDeAparelhos.length > 0) {
            const textoAvista = ctwAvistaTexto();
            const area = document.createElement('textarea');
            area.value = textoAvista;
            document.body.appendChild(area);
            area.select();
            try { document.execCommand('copy'); } catch (err) { /* segue: o aviso abaixo confirma o resultado */ }
            document.body.removeChild(area);
            if (window.salvarHistoricoAparelho) {
                window.salvarHistoricoAparelho(textoAvista, `À vista • ${carrinhoDeAparelhos.map(p => p.nome).join(' e ')}`);
            }
            showCustomModal({ message: 'À vista copiado!' });
            return;
        }

        const row = e.target.closest('.copyable-row');
        if (!row || carrinhoDeAparelhos.length === 0) return;
        const toggle = document.getElementById('multiSelectToggle');
        if (toggle && toggle.checked) { row.classList.toggle('is-selected'); ctwAtualizaFab(); return; }
        document.querySelectorAll('#resultCalcularPorAparelho .copyable-row.is-selected').forEach(r => r.classList.remove('is-selected'));
        ctwAtualizaFab();
        ctwCopiarLinhas([row], true);
    });

    // Valor a mais (dev): escolhe a faixa e toca na pílula para somar nela; "zerar" limpa só a faixa escolhida
    document.getElementById('extraRapido')?.addEventListener('click', (e) => {
        const campo = document.getElementById('valorExtraAparelho');
        const act = e.target.closest('[data-xr-act]');
        if (act && act.dataset.xrAct === 'abrir') { _xrAberto = !_xrAberto; ctwXrRender(); return; }
        if (act && act.dataset.xrAct === 'sem') { _semExtra = !_semExtra; _manual = false; document.getElementById('xrManual').value = ''; ctwXrRender(); calculateAparelho(); return; }
        const rg = e.target.closest('[data-xr-rg]');
        if (rg) { ctwRegraAplicar(parseInt(rg.dataset.xrRg, 10)); return; }
        if (act && act.dataset.xrAct === 'nova') { const i = ctwRegraNova(); if (i >= 0) { ctwRegraAplicar(i); ctwXrAbrirRegra(); } return; }
        if (act && act.dataset.xrAct === 'cfg') ctwXrAbrirRegra();
    });
    // Valor a mais digitado à mão: vale de 1x até o fim e desliga a regra; apagar o campo volta para a regra escolhida
    document.getElementById('extraRapido')?.addEventListener('input', (e) => {
        if (e.target.id !== 'xrManual') return;
        const raw = e.target.value.trim(), v = ctwNumBR(raw);
        if (!raw) { ctwRegraAplicar(parseInt(safeStorage.getItem(CTW_RGSEL_KEY), 10) || 0); return; }
        _manual = true; _semExtra = false;
        document.getElementById('valorExtraAparelho').value = v > 0 ? String(v) : '';
        ctwFaixasSalvar([]); ctwFxRender(); calculateAparelho();
    });
    // Valor de 1x e débito digitado no modal de configuração
    document.getElementById('xrBaseInput')?.addEventListener('input', (e) => {
        document.getElementById('valorExtraAparelho').value = e.target.value;
        calculateAparelho();
    });
    const xrOverlay = document.getElementById('xrCfgModalOverlay');
    const xrFechar = () => {
        const i = parseInt(xrOverlay.dataset.regra, 10);
        if (xrOverlay.classList.contains('active') && Number.isInteger(i)) ctwRegraSync(i, document.getElementById('xrNomeInput').value);
        xrOverlay.classList.remove('active'); ctwXrRender(); calculateAparelho();
    };
    document.getElementById('xrCfgOk')?.addEventListener('click', xrFechar);
    xrOverlay?.addEventListener('click', (e) => { if (e.target === xrOverlay) xrFechar(); });
    document.getElementById('xrRegDel')?.addEventListener('click', () => {
        const i = parseInt(xrOverlay.dataset.regra, 10);
        if (ctwRegraExcluir(i)) { xrOverlay.classList.remove('active'); ctwXrRender(); }
    });

    ['resultRepassarValores', 'resultCalcularEmprestimo'].forEach(containerId => {
        document.getElementById(containerId)?.addEventListener('click', (e) => {
            const row = e.target.closest('.copyable-row');
            if (!row) return;

            const installments = row.dataset.installments;
            const parcelaValue = parseFloat(row.dataset.parcela);
            const totalValue = parseFloat(row.dataset.total);
            
            const parcelaFormatted = parcelaValue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
            const totalFormatted = totalValue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

            const textToCopy = `${installments}x de ${parcelaFormatted}\n_(Total: ${totalFormatted})_`;
            
            const textArea = document.createElement("textarea");
            textArea.value = textToCopy;
            textArea.style.position = "fixed";
            textArea.style.top = "0";
            textArea.style.left = "0";
            textArea.style.opacity = "0";
            document.body.appendChild(textArea);
            textArea.focus();
            textArea.select();
            try {
                const successful = document.execCommand('copy');
                if (successful) {
                    showCustomModal({ message: 'Simulação copiada!' });
                } else {
                    showCustomModal({ message: 'Falha ao copiar.' });
                }
            } catch (err) {
                console.error('Erro ao copiar:', err);
                showCustomModal({ message: 'Erro ao copiar.' });
            }
            document.body.removeChild(textArea);
        });
    });

    const favoriteNameModal = document.getElementById('favoriteNameModalOverlay');
    const favoriteNameInput = document.getElementById('favoriteNameInput');
    const confirmSaveFavoriteBtn = document.getElementById('confirmSaveFavoriteBtn');
    const cancelSaveFavoriteBtn = document.getElementById('cancelSaveFavoriteBtn');
    const closeFavoriteNameModal = () => favoriteNameModal.classList.remove('active');
    
    document.getElementById('saveAparelhoFavoriteBtn')?.addEventListener('click', () => {
        const favorites = getAparelhoFavorites();
        if (Object.keys(favorites).length >= MAX_FAVORITES) {
            showCustomModal({ message: `Você já tem ${MAX_FAVORITES} favoritos. Remova um para salvar outro.` });
            return;
        }
        favoriteNameInput.value = '';
        favoriteNameModal.classList.add('active');
        favoriteNameInput.focus();
    });
    
        // --- CORREÇÃO DO BOTÃO SALVAR FAVORITO ---
    document.getElementById('confirmSaveFavoriteBtn')?.addEventListener('click', () => {
        const favoriteName = document.getElementById('favoriteNameInput').value.trim();
        const favorites = getAparelhoFavorites();

        // 1. Validação do Nome
        if (!favoriteName) {
            showCustomModal({ message: "Por favor, digite um nome para o favorito." });
            return;
        }
        if (favorites[favoriteName]) {
            showCustomModal({ message: "Já existe um favorito com este nome. Escolha outro." });
            return;
        }

        // 2. Validação do Carrinho (Precisa ter algo na tela pra salvar)
        if (carrinhoDeAparelhos.length === 0) {
             showCustomModal({ message: "Não há nenhum produto na tela para salvar." });
             closeFavoriteNameModal();
             return;
        }

        // 3. Monta os dados do Favorito baseados no PRIMEIRO item do carrinho
        // (Assumindo que o atalho é focado no produto principal)
        const produtoPrincipal = carrinhoDeAparelhos[0];

        const favoriteData = {
            productName: produtoPrincipal.nome, // Pega o nome real do objeto, não da busca
            entryValue: ctwEntradaVal(),
            additionalValue: parseFloat(document.getElementById('valorExtraAparelho').value) || 0,
            // Salvamos também o preço editado, caso você tenha mudado
            savedPrice: produtoPrincipal.valor 
        };

        // 4. Salva e Atualiza
        favorites[favoriteName] = favoriteData;
        saveAparelhoFavorites(favorites);
        renderAparelhoFavorites();
        
        closeFavoriteNameModal();
        showCustomModal({ message: "Atalho salvo com sucesso!" });
    });

    
    cancelSaveFavoriteBtn?.addEventListener('click', closeFavoriteNameModal);
    favoriteNameModal?.addEventListener('click', (e) => { if (e.target === favoriteNameModal) closeFavoriteNameModal(); });

   document.getElementById('machine2')?.addEventListener('change', (event) => {
    updateRepassarValoresUI(); 
    if((event.isTrusted || event.ctwUser) && document.getElementById('machine2').value !== 'pagbank') {
        openFlagModal(document.getElementById('machine2'));
    }
});
    document.getElementById('brand2')?.addEventListener('change', updateRepassarValoresUI);
    document.getElementById('repassarValue')?.addEventListener('input', calculateRepassarValores);

// --- OUVINTES DO LUCRO EXTRA (REPASSAR) ---
const inputRepassarExtra = document.getElementById('repassarExtra');
if (inputRepassarExtra) {
    // Garante que o valor 40 esteja lá
    if(!inputRepassarExtra.value) inputRepassarExtra.value = "40";
    inputRepassarExtra?.addEventListener('input', calculateRepassarValores);
}

const btnToggleRepassar = document.getElementById('toggleRepassarExtraBtn');
if (btnToggleRepassar) {
    btnToggleRepassar?.addEventListener('click', (e) => {
        const btn = e.currentTarget;
        const container = document.getElementById('repassarExtraContainer');
        btn.classList.toggle('is-active');
        container.classList.toggle('is-active');
    });
}




    document.getElementById('emprestimoValue')?.addEventListener('input', calculateEmprestimo);
    document.getElementById('machine4')?.addEventListener('change', (event) => {
    updateCalcularEmprestimoUI(); 
    if((event.isTrusted || event.ctwUser) && document.getElementById('machine4').value !== 'pagbank') {
        openFlagModal(document.getElementById('machine4'));
    }
});
    document.getElementById('brand4')?.addEventListener('change', updateCalcularEmprestimoUI);
    
    const lucroModalOverlay = document.getElementById('lucroModalOverlay');
    const lucroPercentInput = document.getElementById('lucroPercentInput');
    const closeLucroModal = () => lucroModalOverlay.classList.remove('active');
    
    document.getElementById('openLucroModalBtn')?.addEventListener('click', () => {
        lucroPercentInput.value = emprestimoLucroPercentual;
        lucroModalOverlay.classList.add('active');
        lucroPercentInput.focus();
    });
    
    document.getElementById('saveLucroBtn')?.addEventListener('click', () => {
        const newPercent = parseFloat(lucroPercentInput.value);
        if (!isNaN(newPercent) && newPercent >= 0) {
            emprestimoLucroPercentual = newPercent;
            calculateEmprestimo();
            closeLucroModal();
        } else {
            showCustomModal({ message: 'Por favor, insira um valor de lucro válido.' });
        }
    });
    
    document.getElementById('cancelLucroBtn')?.addEventListener('click', closeLucroModal);
    lucroModalOverlay?.addEventListener('click', (e) => { if (e.target === lucroModalOverlay) closeLucroModal(); });

    document.getElementById('adminSearchInput')?.addEventListener('input', filterAdminProducts);
    
    document.getElementById('addProductForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const nome = document.getElementById('newProductName').value.trim();
        const valorStr = document.getElementById('newProductValue').value;
        const quantidade = parseInt(document.getElementById('newProductQuantity').value) || 1;
        const coresStr = document.getElementById('newProductColors').value.trim();
        const tag = document.getElementById('newProductTag').value;
        
        if (!nome || !valorStr) {
            showCustomModal({ message: "Nome e Valor são obrigatórios." });
            return;
        }
        
        const valor = parseBrazilianCurrencyToFloat(valorStr);
        if (isNaN(valor)) {
            showCustomModal({ message: "Valor inválido." });
            return;
        }
        
        const cores = coresStr.split(',')
            .map(nomeCor => nomeCor.trim())
            .filter(Boolean)
            .map(nomeCor => {
                const paletaCor = colorPalette.find(p => p.nome.toLowerCase() === nomeCor.toLowerCase());
                return paletaCor || { nome: nomeCor, hex: '#cccccc' };
            });
        
        const newProduct = { nome, valor, quantidade, cores, ignorarContagem: false, tag: tag };
        
        try {
            await push(getProductsRef(), newProduct);
            showCustomModal({ message: `Produto "${nome}" adicionado com sucesso!`});
            e.target.reset();
            document.getElementById('newProductTag').value = 'Nenhuma';
        } catch (error) {
            showCustomModal({ message: `Erro ao adicionar produto: ${error.message}` });
        }
    });

    document.getElementById('deleteAllProductsBtn')?.addEventListener('click', deleteAllProducts);
        // --- C: SALVAR CONFIGURAÇÕES DE RECIBO ---
        // --- BOTÃO SALVAR CONFIGURAÇÕES (ATUALIZADO) ---
        // --- BOTÃO SALVAR CONFIGURAÇÕES (ATUALIZADO COM UPLOAD) ---
    const saveSettingsBtn = document.getElementById('saveSettingsBtn');
    if (saveSettingsBtn) {
        saveSettingsBtn?.addEventListener('click', () => {
            ctwComSenha({
                message: "Senha de Administrador:",
                showPassword: true,
                confirmText: "Salvar",
                onConfirm: async (password) => {
                    if (password === "220390") {
                        const btnOriginalText = saveSettingsBtn.innerHTML;
                        saveSettingsBtn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Salvando...';
                        
                        try {
                            const header = document.getElementById('settingHeaderInput').value;
                            const terms = document.getElementById('settingTermsInput').value;
                            const emailMessage = document.getElementById('settingEmailMsgInput').value;

// LINHA NOVA CORRIGIDA:
let updates = { header, terms, emailMessage, shareMessage: emailMessage };


                            // Processa Logo (se tiver selecionado nova)
                            const logoInput = document.getElementById('uploadLogoInput');
                            if (logoInput.files && logoInput.files[0]) {
                                const logoBase64 = await processarImagemParaBase64(logoInput.files[0], 300); // Max 300px
                                updates.logoBase64 = logoBase64;
                            }

                            // Processa Assinatura (se tiver selecionado nova)
                            const sigInput = document.getElementById('uploadSignatureInput');
                            if (sigInput.files && sigInput.files[0]) {
                                const sigBase64 = await processarImagemParaBase64(sigInput.files[0], 300); // Max 300px
                                updates.signatureBase64 = sigBase64;
                            }

                            // Salva no Firebase
                            await update(ref(db, 'settings'), updates);
                            
                            // Atualiza localmente para ver na hora
                            receiptSettings = { ...receiptSettings, ...updates };
                            
                            showCustomModal({ message: "Configurações e Imagens salvas!" });
                            saveSettingsBtn.innerHTML = btnOriginalText;

                        } catch (error) {
                            console.error(error);
                            showCustomModal({ message: "Erro ao salvar: " + error.message });
                            saveSettingsBtn.innerHTML = btnOriginalText;
                        }
                    } else {
                        showCustomModal({ message: "Senha incorreta." });
                    }
                },
                onCancel: () => {}
            });
        });
    }


    const productsListContainer = document.getElementById('productsListContainer');
    productsListContainer?.addEventListener('click', e => {
        const header = e.target.closest('.admin-product-header');
        if (header) {
            e.preventDefault();
            const accordionItem = header.parentElement;
            if (!accordionItem.classList.contains('is-open')) {
                const openItems = productsListContainer.querySelectorAll('.admin-product-accordion.is-open');
                openItems.forEach(item => {
                    if (item !== accordionItem) {
                        item.classList.remove('is-open');
                    }
                });
            }
            accordionItem.classList.toggle('is-open');
            return;
        }

        const deleteBtn = e.target.closest('.delete-product-btn');
        if (deleteBtn) {
            e.preventDefault();
            const id = deleteBtn.dataset.id;
            showCustomModal({ message: "Excluir este produto?", onConfirm: async () => await remove(ref(db, `products/${id}`)), onCancel: () => {} });
            return;
        }
    });
    
    productsListContainer?.addEventListener('change', e => {
        if (e.target.matches('.form-control, .form-select')) {
            const card = e.target.closest('.admin-product-accordion');
            if (card) {
                const { field } = e.target.dataset;
                const id = card.dataset.id;
                let value;
                if (field === 'valor') {
                    value = parseBrazilianCurrencyToFloat(e.target.value);
                } else if (field === 'quantidade') {
                    value = parseInt(e.target.value, 10);
                    if (isNaN(value) || value < 0) value = 0;
                } else {
                    value = e.target.value;
                }
                if (id && field && value !== undefined) {
                    updateProductInDB(id, { [field]: value });
                }
            }
        }
        if (e.target.matches('.ignore-toggle-switch-admin')) {
            const id = e.target.dataset.id;
            const isChecked = e.target.checked;
            const pAdm = products.find(p => p.id === id);
            updateProductInDB(id, (!isChecked && pAdm && pAdm.ignorarSempre) ? { ignorarContagem: false, ignorarSempre: false } : { ignorarContagem: isChecked });
        }
    });

    
    //comeco
    
    // --- D: NAVEGAÇÃO DO ADMIN (ATUALIZADA) ---
document.getElementById('admin-nav-buttons')?.addEventListener('click', e => {
    // closest: o clique pode vir do ícone dentro do botão; botões sem data-admin-section (Clientes, Perfis) têm ação própria
    const buttonElement = e.target.closest('button[data-admin-section]');
    if (!buttonElement) return;
    const targetId = buttonElement.dataset.adminSection;

    if (buttonElement.classList.contains('active')) return;

    const switchAdminTab = (id, btn) => {
        // Esconde todas as abas
        document.getElementById('adminProductsContent').classList.add('hidden');
        document.getElementById('adminRatesContent').classList.add('hidden');
        document.getElementById('adminTagsContent').classList.add('hidden');
        document.getElementById('adminNotificationsContent').classList.add('hidden');
        document.getElementById('adminSettingsContent').classList.add('hidden'); // NOVA ABA

        // Remove active dos botões
        document.querySelectorAll('#admin-nav-buttons button').forEach(b => b.classList.remove('active'));

        // Mostra a aba certa
        document.getElementById(id).classList.remove('hidden');
        btn.classList.add('active');

        if (id === 'adminRatesContent') renderRatesEditor();
        if (id === 'adminTagsContent') renderTagManagementUI();
        if (id === 'adminNotificationsContent') renderScheduledNotificationsAdminList();

        // Se abriu a aba de config, preenche os dados
        if (id === 'adminSettingsContent') {
            document.getElementById('settingHeaderInput').value = receiptSettings.header || '';
            document.getElementById('settingTermsInput').value = receiptSettings.terms || '';
        }
    };

    if (targetId === 'adminNotificationsContent' || targetId === 'adminSettingsContent') {
        // Pede senha para Notificações E Configurações
        ctwComSenha({
            message: "Acesso Restrito. Senha:",
            showPassword: true,
            confirmText: "Acessar",
            onConfirm: (password) => {
                if (password === "220390") {
                    switchAdminTab(targetId, buttonElement);
                } else {
                    showCustomModal({ message: "Senha incorreta." });
                }
            },
            onCancel: () => {}
        });
    } else {
        switchAdminTab(targetId, buttonElement);
    }
});

    
    
    document.getElementById('scheduleNotificationForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const text = document.getElementById('notificationText').value.trim();
        const date = document.getElementById('notificationDate').value;
        if (!text || !date) {
            showCustomModal({ message: "Por favor, preencha o texto e a data." });
            return;
        }
        const newNotification = {
            text: text,
            date: date,
            createdAt: new Date().toISOString()
        };
        try {
            await push(ref(db, 'scheduled_notifications'), newNotification);
            showCustomModal({ message: "Notificação agendada com sucesso!" });
            e.target.reset();
        } catch (error) {
            showCustomModal({ message: `Erro ao agendar: ${error.message}` });
        }
    });
    
    document.getElementById('administracao')?.addEventListener('click', e => {
        const deleteNotifBtn = e.target.closest('.delete-notification-btn');
        if (deleteNotifBtn) {
            const notifId = deleteNotifBtn.dataset.id;
            showCustomModal({
                message: "Tem certeza que deseja apagar esta notificação?",
                confirmText: "Apagar",
                onConfirm: async () => {
                    await remove(ref(db, `scheduled_notifications/${notifId}`));
                    showCustomModal({ message: "Notificação apagada." });
                },
                onCancel: () => {}
            });
        }
        const deleteTagBtn = e.target.closest('.delete-tag-btn');
        const saveTagBtn = e.target.closest('.save-tag-btn');
        if (deleteTagBtn) {
            const tagToDelete = deleteTagBtn.dataset.tag;
            ctwComSenha({
                message: "Digite a senha de administrador para excluir.",
                showPassword: true,
                confirmText: "Confirmar",
                onConfirm: (password) => {
                    if (password !== "220390") {
                        showCustomModal({ message: "Senha incorreta." });
                        return;
                    }
                    showCustomModal({
                        message: `Tem certeza que quer remover a etiqueta "${tagToDelete}"?`,
                        confirmText: 'Remover',
                        onConfirm: async () => {
                            let currentTags = getTagList();
                            currentTags = currentTags.filter(t => t !== tagToDelete);
                            await saveTagList(currentTags);
                            delete tagTexts[tagToDelete];
                            const tagsOffDel = ctwAvistaTagsOff(); delete tagsOffDel[tagToDelete];
                            safeStorage.setItem(AVISTA_TAGS_OFF_KEY, JSON.stringify(tagsOffDel));
                            safeStorage.setItem(TAG_TEXTS_KEY, JSON.stringify(tagTexts));
                            await ctwTextosEtiqueta(tagToDelete, null);
                        },
                        onCancel: () => {}
                    });
                },
                onCancel: () => {}
            });
        }
        if (saveTagBtn) {
            const originalName = saveTagBtn.dataset.tag;
            const container = saveTagBtn.closest('div.p-3');
            const newNameInput = container.querySelector('.tag-name-input');
            const newName = newNameInput.value.trim();
            if(originalName !== newName) {
                ctwComSenha({
                    message: "Digite a senha de administrador para editar o nome.",
                    showPassword: true,
                    confirmText: "Confirmar",
                    onConfirm: (password) => {
                        if (password !== "220390") {
                            showCustomModal({ message: "Senha incorreta." });
                            newNameInput.value = originalName;
                            return;
                        }
                        saveTagChanges(originalName, container);
                    },
                    onCancel: () => {
                        newNameInput.value = originalName;
                    }
                });
            } else {
                saveTagChanges(originalName, container);
            }
        }
    });


    document.getElementById('administracao')?.addEventListener('submit', e => {
        if (e.target.id === 'addTagForm') {
            e.preventDefault();
            const input = document.getElementById('newTagName');
            const newTag = input.value.trim();
            if (newTag && newTag.toLowerCase() !== "nenhuma") {
                const currentTags = getTagList();
                if (!currentTags.find(t => t.toLowerCase() === newTag.toLowerCase())) {
                    saveTagList([...currentTags, newTag]);
                    input.value = '';
                } else {
                    showCustomModal({ message: 'Essa etiqueta já existe.' });
                }
            }
        }
    });
    
    
    
    async function saveTagChanges(originalName, container) {
        const newName = container.querySelector('.tag-name-input').value.trim();
        const newText = container.querySelector('.tag-text-input').value.trim();
        
        if (!newName) {
            showCustomModal({ message: 'O nome da etiqueta não pode ficar em branco.' });
            return;
        }
        
        const currentTags = getTagList();
        if (newName !== originalName && currentTags.find(t => t.toLowerCase() === newName.toLowerCase())) {
            showCustomModal({ message: 'Já existe uma etiqueta com esse nome.' });
            return;
        }
        
        const index = currentTags.indexOf(originalName);
        if (index > -1) {
            currentTags[index] = newName;
        }
        
        delete tagTexts[originalName];
        tagTexts[newName] = newText;
        const tagsOff = ctwAvistaTagsOff();
        delete tagsOff[originalName];
        if (container.querySelector('.tag-avista-off-input')?.checked) tagsOff[newName] = true;
        safeStorage.setItem(AVISTA_TAGS_OFF_KEY, JSON.stringify(tagsOff));
        await saveTagList(currentTags);
        safeStorage.setItem(TAG_TEXTS_KEY, JSON.stringify(tagTexts));
        await ctwTextosEtiqueta(originalName, newName, newText, !!tagsOff[newName]);
        
        if (originalName !== newName) {
            await updateTagNameInProducts(originalName, newName);
        } else {
            showCustomModal({ message: 'Etiqueta salva!' });
        }
    }

    const flagModalOverlay = document.getElementById('flagSelectorModalOverlay');
    document.getElementById('closeFlagModalBtn')?.addEventListener('click', closeFlagModal);
    flagModalOverlay?.addEventListener('click', (e) => { if (e.target === flagModalOverlay) closeFlagModal(); });
    ['flagDisplayButton1', 'flagDisplayButton2', 'flagDisplayButton3', 'flagDisplayButton4'].forEach(id => { document.getElementById(id)?.addEventListener('click', (e) => { const sectionNumber = id.replace('flagDisplayButton', ''); openFlagModal(document.getElementById(`machine${sectionNumber}`)); }); });

    document.addEventListener('click', (e) => { document.querySelectorAll('.search-wrapper').forEach(wrapper => { if (!wrapper.contains(e.target)) { const resultsContainer = wrapper.querySelector('.search-results-container'); if (resultsContainer) resultsContainer.innerHTML = ''; } }); });

    document.getElementById('stockSearchInput')?.addEventListener('input', function() {
        filterStockProducts();
        const clearBtn = document.getElementById('stockSearchClear');
        if (clearBtn) clearBtn.style.display = this.value ? 'block' : 'none';
    });
    document.getElementById('generateReportBtn')?.addEventListener('click', generateStockReport);
    document.getElementById('toggleIgnoredBtn')?.addEventListener('click', (e) => {
        onlyShowIgnored = !onlyShowIgnored;
        const btn = e.currentTarget;
        const icon = btn.querySelector('i');
        document.getElementById('stockSearchInput').value = '';
        if (onlyShowIgnored) {
            btn.title = "Mostrar produtos visíveis";
            icon.className = 'bi bi-eye-fill';
            btn.classList.add('active');
        } else {
            btn.title = "Mostrar produtos ignorados";
            icon.className = 'bi bi-eye-slash-fill';
            btn.classList.remove('active');
        }
        filterStockProducts();
    });

    document.getElementById('resetCountBtn')?.addEventListener('click', () => {
        showCustomModal({
            message: "Tem certeza que deseja resetar o status de todos os itens para 'não conferido'? Vale para todos os aparelhos.",
            confirmText: "Sim, Resetar",
            onConfirm: async () => {
                const upd = {};
                products.forEach(p => { if (p.conferidoEm) { upd[`products/${p.id}/conferidoEm`] = null; upd[`products/${p.id}/conferidoPor`] = null; delete p.conferidoEm; delete p.conferidoPor; } });
                loadCheckedItems();
                filterStockProducts();
                if (Object.keys(upd).length) { try { await update(ref(db), upd); } catch (e) { showCustomModal({ message: 'Não consegui resetar para os outros aparelhos: ' + e.message }); } }
            },
            onCancel: () => {}
        });
    });

    const stockTableBody = document.getElementById('stockTableBody');
    const handleStockUpdate = (inputElement) => {
        const card = inputElement.closest('.stock-item-card');
        if (!card) return;
        const id = card.dataset.id;
        const product = products.find(p => p.id === id);
        if (!product) return;
        const oldValue = product.quantidade || 0;
        let newValue = parseInt(inputElement.value, 10);
        if (isNaN(newValue) || newValue < 0) {
            newValue = 0;
            inputElement.value = 0;
        }
        if (oldValue !== newValue) {
            updateProductInDB(id, { quantidade: newValue });
            modificationTracker[id] = { ...modificationTracker[id], quantity: true };
        }
    };
    
    if(stockTableBody) {
        stockTableBody?.addEventListener('change', e => {
            if (e.target.classList.contains('stock-qty-input')) {
                handleStockUpdate(e.target);
            }
                        if (e.target.classList.contains('stock-checked-toggle')) {
                const id = e.target.dataset.id;
                const isChecked = e.target.checked;
                const prod = products.find(x => x.id === id);
                if (isChecked) {
                    const timestamp = Date.now(), por = (localStorage.getItem('ctwUserProfile') || '').trim();
                    checkedItems[id] = { checked: true, timestamp: timestamp, por };
                    if (prod) { prod.conferidoEm = timestamp; prod.conferidoPor = por; }
                    updateProductInDB(id, { lastCheckedTimestamp: timestamp, conferidoEm: timestamp, conferidoPor: por });
                    // Adiciona a notificação toast
                    const product = products.find(p => p.id === id);
                    if (product) {
                        showCustomModal({ message: `Produto "${product.nome}" conferido e salvo!`});
                    }
                } else {
                    delete checkedItems[id];
                    if (prod) { delete prod.conferidoEm; delete prod.conferidoPor; }
                    updateProductInDB(id, { lastCheckedTimestamp: null, conferidoEm: null, conferidoPor: null });
                }
                delete modificationTracker[id];
                filterStockProducts();
            }

        });
        
        stockTableBody?.addEventListener('click', e => {
            const qtyButton = e.target.closest('.stock-qty-btn');
            const colorButton = e.target.closest('.open-color-picker-btn');
            const ignoreBtn = e.target.closest('.ignore-toggle-btn');
            const alwaysBtn = e.target.closest('.ignore-always-btn');
            if (qtyButton) {
                const change = parseInt(qtyButton.dataset.change, 10);
                const input = qtyButton.parentElement.querySelector('.stock-qty-input');
                if(!input) return;
                let currentValue = parseInt(input.value, 10);
                if (isNaN(currentValue)) currentValue = 0;
                const newValue = Math.max(0, currentValue + change);
                input.value = newValue;
                handleStockUpdate(input);
            }
            if (colorButton) {
                const id = colorButton.dataset.id;
                openColorPicker(id);
            }
            if (ignoreBtn) {
                const id = ignoreBtn.dataset.id;
                const product = products.find(p => p.id === id);
                if (product) {
                    const newIgnoredState = !product.ignorarContagem;
                    // voltar a contar à mão também desliga o "ignorar mesmo com quantidade" (as duas travas não se contradizem)
                    updateProductInDB(id, (!newIgnoredState && product.ignorarSempre) ? { ignorarContagem: false, ignorarSempre: false } : { ignorarContagem: newIgnoredState });
                }
            }
            if (alwaysBtn && window.ctwEhDev()) {
                // "Ignorar sempre" (ignorarSempre): o PDF não mexe nesse produto. Ligar já liga o "ignorar contagem"; desligar só tira a trava nova.
                // Abre a explicação antes de mudar, para ficar claro o que o botão faz.
                const id = alwaysBtn.dataset.id;
                const product = products.find(p => p.id === id);
                if (product) {
                    const ligado = !!product.ignorarSempre;
                    showCustomModal({
                        message: ligado
                            ? 'Ignorar sempre está ligado: a conferência por PDF não mexe na quantidade deste produto. Desligar deixa o PDF voltar a mudar a quantidade. O produto continua fora da contagem até você tocar no olho.'
                            : 'Ignorar sempre: o PDF não mexe. Com ele ligado, a conferência por PDF não muda a quantidade deste produto e ele fica fora da contagem, mesmo que o PDF traga uma quantidade.',
                        confirmText: ligado ? 'Desligar Ignorar sempre' : 'Ligar Ignorar sempre',
                        cancelText: 'Cancelar',
                        onConfirm: () => {
                            const vivo = products.find(p => p.id === id);
                            if (vivo) updateProductInDB(id, vivo.ignorarSempre ? { ignorarSempre: false } : { ignorarSempre: true, ignorarContagem: true });
                        },
                        onCancel: () => {}
                    });
                }
            }
        });
    }

    const colorPickerModal = document.getElementById('colorPickerModalOverlay');
    document.getElementById('colorPalette')?.addEventListener('click', e => {
        const swatch = e.target.closest('.color-swatch-lg');
        if (swatch) {
            toggleColorSelection(swatch.dataset.hex, swatch.dataset.nome);
        }
    });
    document.getElementById('selectedColors')?.addEventListener('click', e => {
        const removeBtn = e.target.closest('.remove-color-btn');
        if(removeBtn) {
            toggleColorSelection(removeBtn.dataset.hex);
        }
    });
    document.getElementById('addCustomColorBtn')?.addEventListener('click', () => {
        const nameInput = document.getElementById('customColorNameInput');
        const hexInput = document.getElementById('customColorHexInput');
        const nome = nameInput.value.trim();
        const hex = hexInput.value;
        if (nome) {
            toggleColorSelection(hex, nome);
            nameInput.value = '';
        } else {
            showCustomModal({message: "Por favor, digite um nome para a cor personalizada."});
        }
    });
    document.getElementById('cancelColorPicker')?.addEventListener('click', () => colorPickerModal.classList.remove('active'));
        // --- CORREÇÃO: SALVAR COR E ATUALIZAR O CARRINHO IMEDIATAMENTE ---
    document.getElementById('saveColorPicker')?.addEventListener('click', () => {
        if (currentEditingProductId) {
            const newTimestamp = Date.now();
            
            // 1. Atualiza no Banco de Dados (Para o futuro)
            updateProductInDB(currentEditingProductId, { 
                cores: tempSelectedColors,
                lastCheckedTimestamp: newTimestamp
            });
            
            // 2. Atualiza o produto que JÁ ESTÁ no carrinho (Para o presente)
            // Percorre o carrinho e atualiza todos os itens que têm esse ID
            let houveMudancaNoCarrinho = false;
            carrinhoDeAparelhos.forEach(item => {
                if (item.id === currentEditingProductId) {
                    item.cores = [...tempSelectedColors]; // Copia as cores novas
                    item.lastCheckedTimestamp = newTimestamp;
                    houveMudancaNoCarrinho = true;
                }
            });

            // 3. Se mudou algo no carrinho, redesenha a tela e SALVA O RASCUNHO
            if (houveMudancaNoCarrinho) {
                renderCarrinho();      // Atualiza o visual (ex: Preto -> Verde)
                calculateAparelho();   // Força salvar o rascunho novo no navegador
            }
        }
        document.getElementById('colorPickerModalOverlay').classList.remove('active');
    });


    document.getElementById('boletoModeToggle')?.addEventListener('change', (e) => {
        const showHistory = e.target.checked;
        document.getElementById('newBoletoContent').classList.toggle('hidden', showHistory);
        document.getElementById('historyBoletoContent').classList.toggle('hidden', !showHistory);
        if (showHistory) {
            loadBoletosHistory();
        } else {
            // FIX: ao voltar para "Novo Contrato" sem ter cancelado uma edição
            // em andamento, o editingBoletoId ficava "preso" no ID antigo e o
            // próximo save sobrescrevia (update) o contrato errado em vez de
            // criar um novo (push). Limpa o estado de edição aqui também.
            if (typeof window.cancelarEdicaoBoleto === 'function') window.cancelarEdicaoBoleto();
        }
    });
    document.getElementById('contractForm')?.addEventListener('input', (ev) => {
        calculateContractPayments();
        ctwVencSincronizar(ev);
        ctwContratoAgendarRascunho();
    });
    document.getElementById('contractForm')?.addEventListener('change', ctwContratoAgendarRascunho);
    document.getElementById('contractForm')?.addEventListener('reset', () => setTimeout(() => { window._ctwVencAuto = null; ctwVencSincronizar(); }, 0));
    document.getElementById('vencChips')?.addEventListener('click', (ev) => {
        const b = ev.target.closest && ev.target.closest('button[data-iso]');
        const inp = document.getElementById('primeiroVencimento');
        if (!b || !inp) return;
        inp.value = b.dataset.iso;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    ctwVencSincronizar();
    document.getElementById('btnImprimir')?.addEventListener('click', ctwFinalizarContrato);
    document.getElementById('btnLimparContrato')?.addEventListener('click', () => window.ctwLimparFormularioContrato(true));

    document.getElementById('exportRepassarBtn')?.addEventListener('click', () => {
        exportResultsToImage('resultRepassarValores', 'repassar-valores.png');
    });
       document.getElementById('exportEmprestimoBtn')?.addEventListener('click', () => {
        const valorBase = parseFloat(document.getElementById('emprestimoValue').value) || 0;
        if (valorBase <= 0) {
            showCustomModal({ message: "Insira um valor base para exportar." });
            return;
        }
        
        // AQUI ESTÁ A MÁGICA: Passamos o texto direto, sem HTML
        const titulo = `VOCÊ RECEBE NA HORA: ${valorBase.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`;
        
        exportResultsToImage('resultCalcularEmprestimo', 'calculo-emprestimo.png', titulo);
    });

        document.getElementById('exportAparelhoBtn')?.addEventListener('click', () => {
        if (carrinhoDeAparelhos.length === 0) {
            showCustomModal({ message: "Adicione um aparelho para exportar." });
            return;
        }

        const productCounts = carrinhoDeAparelhos.reduce((acc, product) => {
            acc[product.nome] = (acc[product.nome] || 0) + 1;
            return acc;
        }, {});
        const aparelhoNome = Object.entries(productCounts)
            .map(([nome, qtd]) => qtd > 1 ? `${qtd}x ${nome}` : nome)
            .join(' e ');

        // Passa apenas o nome do aparelho como título
        const fileName = aparelhoNome.replace(/[^a-z0-9]/gi, '_').toLowerCase() || 'calculo-aparelho';
        exportResultsToImage('resultCalcularPorAparelho', `${fileName}.png`, aparelhoNome);
    });

    
    window.addEventListener('afterprint', () => {
        document.body.classList.remove('print-only-contract', 'print-only-report');
    });

    main();
    
    const arredondarToggle = document.getElementById('arredondarToggle');
    if (arredondarToggle) {
        arredondarToggle.checked = safeStorage.getItem('ctwArredondarEnabled') === 'true';
        arredondarToggle?.addEventListener('change', () => {
            safeStorage.setItem('ctwArredondarEnabled', arredondarToggle.checked);
            showCustomModal({ message: `Arredondamento ${arredondarToggle.checked ? 'ATIVADO' : 'DESATIVADO'}.` });
        });
    }
//






















    // Visibility Toggles for Machines
    const DISABLED_MACHINES_KEY = 'disabledMachines';
    function getDisabledMachines() {
        try {
            const disabled = localStorage.getItem(DISABLED_MACHINES_KEY);
            return disabled ? JSON.parse(disabled) : [];
        } catch (e) {
            console.error('Erro ao ler as maquininhas desativadas do localStorage:', e);
            return [];
        }
    }

    function saveDisabledMachines(disabled) {
        try {
            localStorage.setItem(DISABLED_MACHINES_KEY, JSON.stringify(disabled));
        } catch (e) {
            console.error('Erro ao salvar as maquininhas desativadas no localStorage:', e);
        }
    }

    function updateMachineVisibility() {
        const disabledMachines = getDisabledMachines();
        const selects = document.querySelectorAll('#machine1, #machine2, #machine3, #machine4');
        selects.forEach(select => {
            let isSelectedOptionHidden = false;
            for (const option of select.options) {
                const machineValue = option.value;
                const shouldBeHidden = disabledMachines.includes(machineValue);
                option.hidden = shouldBeHidden;
                if (option.selected && shouldBeHidden) {
                    isSelectedOptionHidden = true;
                }
            }
            if (isSelectedOptionHidden) {
                const firstVisibleOption = select.querySelector('option:not([hidden])');
                if (firstVisibleOption) {
                    select.value = firstVisibleOption.value;
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                }
            }
        });
    }

    function setupVisibilityToggles() {
        const toggles = document.querySelectorAll('.visibility-toggle');
        toggles.forEach(toggle => {
            const machineName = toggle.dataset.machine;
            const disabledMachines = getDisabledMachines();
            toggle.checked = !disabledMachines.includes(machineName);
            toggle?.addEventListener('change', () => {
                const currentDisabled = getDisabledMachines();
                if (toggle.checked) {
                    const newDisabled = currentDisabled.filter(m => m !== machineName);
                    saveDisabledMachines(newDisabled);
                } else {
                    if (!currentDisabled.includes(machineName)) {
                        currentDisabled.push(machineName);
                        saveDisabledMachines(currentDisabled);
                    }
                }
                updateMachineVisibility();
            });
        });
    }
    
    setupVisibilityToggles();
    updateMachineVisibility();

// --- TOGGLE NOVO / HISTÓRICO (CORRIGIDO E SEM BUG VISUAL) ---
const bookipToggle = document.getElementById('bookipModeToggle');

if (bookipToggle) {
    bookipToggle?.addEventListener('change', (e) => {
        const isHistoryMode = e.target.checked; // true = Histórico, false = Novo

        // 1. Elementos da Aba "NOVO" (Formulário)
        const newContent = document.getElementById('newBookipContent');
        if (newContent) {
            // Se estiver no histórico, ESCONDE o conteúdo novo
            newContent.classList.toggle('hidden', isHistoryMode);
        }

        // 2. Elementos da Aba "HISTÓRICO" (Lista + Busca + Filtros)
        const historyContent = document.getElementById('historyBookipContent');
        const searchContainer = document.getElementById('bookipSearchContainer');
        const filterBar = document.getElementById('filterBarProfiles');

        // Esses elementos só aparecem se isHistoryMode for TRUE
        if (historyContent) historyContent.classList.toggle('hidden', !isHistoryMode);
        if (searchContainer) searchContainer.classList.toggle('hidden', !isHistoryMode);
        if (filterBar) filterBar.classList.toggle('hidden', !isHistoryMode);

        // 3. LÓGICA DE DADOS (Mantendo a correção do Bug de Edição)
        if (isHistoryMode) {
            // --- Entrou no Histórico ---
            if (typeof loadBookipHistory === 'function') loadBookipHistory();
        } else {
            // --- Entrou no Novo (Formulário) ---
            
            // Verifica a TRAVA DO SISTEMA
            if (window.isSystemSwitching) {
                // Foi o botão editar que mandou vir pra cá?
                console.log("🔒 Modo Edição: Mantendo dados.");
                window.isSystemSwitching = false; // Destrava para o futuro
            } else {
                // Foi o dedo do usuário. Só começa um formulário limpo se saiu de uma edição;
                // se estava digitando um novo, o que já foi digitado (e o rascunho) continua aí.
                if (currentEditingBookipId !== null) {
                    if (typeof window.resetFormulariosBookip === 'function') window.resetFormulariosBookip();
                }
            }
        }
    });
}






    // ============================================================
    // CORREÇÃO: LÓGICA DE BUSCA E ADIÇÃO DE ITENS NO BOOKIP
    // ============================================================
    
    const inputBuscaBookip = document.getElementById('bookipProductSearch');
    const containerResultados = document.getElementById('bookipSearchResults');
    const btnAddLista = document.getElementById('btnAdicionarItemLista');
    const listaVisual = document.getElementById('bookipListaItens');
    const totalDisplay = document.getElementById('bookipTotalDisplay');

    // 1. Lógica da Busca (Consertada)
    if (inputBuscaBookip && containerResultados) {
        inputBuscaBookip?.addEventListener('input', (e) => {
            const termo = e.target.value.toLowerCase();
            
            // Se digitar, já joga pro nome do produto caso não selecione nada
            document.getElementById('bookipProdNomeTemp').value = e.target.value;
            
            containerResultados.innerHTML = '';
            
            if (termo.length < 1) {
                containerResultados.style.display = 'none';
                return;
            }

            // Filtra os produtos salvos
            const filtrados = products.filter(p => p.nome.toLowerCase().includes(termo));

            if (filtrados.length > 0) {
                containerResultados.style.display = 'block';
                                filtrados.slice(0, 5).forEach(p => { 
                    const item = document.createElement('a');
                    item.className = 'list-group-item list-group-item-action';
                    // AQUI A CORREÇÃO: Força usar as cores do tema (Fundo do input e Cor do texto)
                    item.style.cssText = "cursor: pointer; background-color: var(--input-bg); color: var(--text-color); border-color: var(--glass-border);";
                    
                    item.innerHTML = `
                        <div class="d-flex justify-content-between align-items-center">
                            <strong>${p.nome}</strong>
                            <span class="fw-bold text-success">R$ ${parseFloat(p.valor).toLocaleString('pt-BR', {minimumFractionDigits: 2})}</span>
                        </div>`;
                    
                    item?.addEventListener('click', () => {


                                            // AQUI A MÁGICA: Chama a função que limpa o emoji antes de preencher
                    document.getElementById('bookipProdNomeTemp').value = limparTextoEmoji(p.nome);


                        // --- VERSÃO BLINDADA: Formata Valor + Some com a Lista ---
try {
    // 1. Formata o valor
    var valParaFormatar = parseFloat(p.valor || 0);
    var campoValor = document.getElementById('bookipProdValorTemp');
    
    if(campoValor) {
        campoValor.value = valParaFormatar.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        campoValor.dispatchEvent(new Event('input')); // Acorda a máscara
    }

    // 2. FORÇA BRUTA: Some com a lista de resultados
    var listaResultados = document.getElementById('bookipSearchResults');
    if(listaResultados) {
        listaResultados.style.display = 'none'; // Esconde visualmente
        listaResultados.innerHTML = '';         // Limpa o conteúdo pra garantir
    }
    
    // 3. Limpa o campo de busca também (opcional, fica mais limpo)
    document.getElementById('bookipProductSearch').value = '';

} catch (erro) {
    console.log("Erro ao selecionar produto:", erro);
    // Mesmo com erro, tenta esconder a lista pra não travar a tela
    document.getElementById('bookipSearchResults').style.display = 'none';
}
// ---------------------------------------------------------
                        document.getElementById('bookipProdCorTemp').value = cor;
                        
                        inputBuscaBookip.value = p.nome;
                        containerResultados.style.display = 'none';
                    });
                    
                    containerResultados.appendChild(item);
                });



            } else {
                containerResultados.style.display = 'none';
            }
        });

        // Fecha a busca se clicar fora
        document.addEventListener('click', (e) => {
            if (!inputBuscaBookip.contains(e.target) && !containerResultados.contains(e.target)) {
                containerResultados.style.display = 'none';
            }
        });
    }

        // ============================================================
    // 2. LÓGICA DE ADICIONAR / EDITAR PRODUTO NA LISTA (ATUALIZADO)
    // ============================================================
    
    if (btnAddLista) {
        btnAddLista?.addEventListener('click', (e) => {
            e.preventDefault(); 

            // 1. DESCOBRE O MODO (PRODUTO vs SITUAÇÃO)
            // Tenta pegar o radio selecionado. Se não existir (erro defensivo), assume 'produto'.
            const radioAtivo = document.querySelector('input[name="tipoInput"]:checked');
            const modo = radioAtivo ? radioAtivo.value : 'produto';

            let itemObjeto = null;

            if (modo === 'situacao') {
                // --- MODO SITUAÇÃO: Pega o texto do relato ---
                const campoTexto = document.getElementById('sitDescricao');
                const texto = campoTexto ? campoTexto.value.trim() : "";

                if (!texto) {
                    showCustomModal({ message: "Por favor, descreva a situação ocorrida." });
                    return;
                }

                // Cria o objeto especial "Situação"
                itemObjeto = { 
                    nome: texto, 
                    qtd: 1, 
                    valor: 0, 
                    cor: "", 
                    obs: "", 
                    isSituation: true // <--- A CHAVE QUE O PDF VAI LER PARA MUDAR O VISUAL
                };

                // Limpa o campo de texto após adicionar
                if(campoTexto) campoTexto.value = "";

            } else {
                // --- MODO PRODUTO: Lógica Original ---
                const nomeInput = document.getElementById('bookipProdNomeTemp');
                const qtdInput = document.getElementById('bookipProdQtdTemp');
                const valorInput = document.getElementById('bookipProdValorTemp');
                const corInput = document.getElementById('bookipProdCorTemp');
                const obsInput = document.getElementById('bookipProdObsTemp');

                const nome = nomeInput.value.trim();
                const qtd = parseInt(qtdInput.value) || 1;


                            // --- CORREÇÃO DE VALOR (Lê R$ corretamente) ---
            let valorRaw = valorInput.value;
            let valorFinal = 0;
            
            if (valorRaw.includes(',') || valorRaw.includes('.')) {
                // Tira o ponto de milhar e troca vírgula por ponto (1.500,00 -> 1500.00)
                valorRaw = valorRaw.replace(/\./g, '').replace(',', '.');
                valorFinal = parseFloat(valorRaw);
            } else {
                valorFinal = parseFloat(valorRaw);
            }
            if(isNaN(valorFinal)) valorFinal = 0;
            
            // Agora use 'valorFinal' no seu objeto, em vez de 'valor'
            // Ex: valor: valorFinal,




                const cor = corInput.value;
                const obs = obsInput.value;

                if (!nome) {
                    showCustomModal({ message: "Digite ou busque o nome do produto." });
                    return;
                }

            // CRIA O OBJETO (Corrigido para usar valorFinal)
            itemObjeto = { 
                nome, 
                qtd, 
                valor: valorFinal, // <--- O SEGREDO TÁ AQUI (antes era 'valor')
                cor, 
                obs,
                isSituation: false 
            };


                // Limpa os campos de produto
                if(inputBuscaBookip) inputBuscaBookip.value = '';
                nomeInput.value = '';
                valorInput.value = '';
                corInput.value = '';
                obsInput.value = '';
                qtdInput.value = '1';
            }

            // --- 2. SALVA NA LISTA (Igual para os dois modos) ---

            if (editingItemIndex !== null) {
                // MODO EDIÇÃO: Atualiza o item existente
                bookipCartList[editingItemIndex] = itemObjeto;
                editingItemIndex = null; 
                
                // Reseta o botão para o estado normal
                btnAddLista.innerHTML = '<i class="bi bi-plus-lg"></i> Adicionar à Lista';
                btnAddLista.classList.remove('btn-warning');
                btnAddLista.classList.add('btn-primary');
                
                showCustomModal({ message: "Item atualizado!" });
            } else {
                // MODO NOVO: Adiciona ao final da lista
                bookipCartList.push(itemObjeto);
            }

            // Atualiza o visual da lista na tela
            atualizarListaVisualBookip();
        });
    }


// FERRAMENTA: Limpa Emojis 🧹
function limparTextoEmoji(texto) {
    if (!texto) return "";
    return texto.replace(/([\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD10-\uDDFF])/g, '')
                .replace(/\s+/g, ' ').trim();
}

// MÁSCARA: Formata R$ ao digitar 💰
const inputValorBookip = document.getElementById('bookipProdValorTemp');
if (inputValorBookip) {
    inputValorBookip.type = "text"; 
    inputValorBookip?.addEventListener('input', (e) => {
        let value = e.target.value.replace(/\D/g, ""); // Só números
        if (value === "") { e.target.value = ""; return; }
        // Divide por 100 pra virar centavos
        e.target.value = (parseFloat(value) / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
    });
}



    // 3. Função para Atualizar a Lista Visual (USANDO SEU CSS NOVO)
    function atualizarListaVisualBookip() {
        if (!listaVisual) return;
        if (typeof window.ctwAgendarRascunho === 'function') window.ctwAgendarRascunho();
        
        listaVisual.innerHTML = ''; 
        let total = 0;

        if (bookipCartList.length === 0) {
            listaVisual.innerHTML = `
                <div class="text-center p-4" style="opacity: 0.6;">
                    <i class="bi bi-cart-x" style="font-size: 2rem;"></i>
                    <p class="mb-0 small text-secondary">Lista vazia.</p>
                </div>`;
        } else {
            bookipCartList.forEach((item, index) => {
                const subtotal = item.valor * item.qtd;
                total += subtotal;

                // Cria o elemento usando as classes do CSS que você acabou de colar
                const li = document.createElement('div');
                li.className = 'bookip-item-card'; 
                
                // Formatação dos detalhes
                let detalhes = [];
                if(item.qtd > 1) detalhes.push(`x${item.qtd}`);
                if(item.cor) detalhes.push(item.cor);
                if(item.obs) detalhes.push(item.obs);
                const detalhesTexto = detalhes.join(' | ');

                li.innerHTML = `
                    <div class="bk-info">
                        <div class="bk-title">${escapeHtml(item.nome)}</div>
                        <div class="bk-details">${escapeHtml(detalhesTexto)}</div>
                    </div>

                    <div class="bk-actions-area">
                        <div class="bk-price">R$ ${subtotal.toLocaleString('pt-BR', {minimumFractionDigits: 2})}</div>
                        
                        <div class="bk-buttons">
                            <button class="btn-icon-circle btn-edit-c edit-item-bookip" data-index="${index}" title="Editar">
                                <i class="bi bi-pencil-fill" style="font-size: 0.8rem;"></i>
                            </button>

                            <button class="btn-icon-circle btn-del-c remove-item-bookip" data-index="${index}" title="Remover">
                                <i class="bi bi-trash-fill" style="font-size: 0.8rem;"></i>
                            </button>
                        </div>
                    </div>
                `;
                listaVisual.appendChild(li);
            });
        }

        if (totalDisplay) {
            totalDisplay.innerText = total.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        }

        // --- ATIVAR BOTÕES ---

        // 1. Remover
        document.querySelectorAll('.remove-item-bookip').forEach(btn => {
            btn?.addEventListener('click', (e) => {
                const idx = parseInt(e.currentTarget.dataset.index);
                // Se estava editando esse, cancela a edição
                if (editingItemIndex === idx) {
                    editingItemIndex = null;
                    btnAddLista.innerHTML = '<i class="bi bi-plus-lg"></i> Adicionar o Produto';
                    btnAddLista.classList.remove('btn-warning');
                    btnAddLista.classList.add('btn-primary');
                    document.getElementById('bookipProdNomeTemp').value = '';
                    document.getElementById('bookipProdValorTemp').value = '';
                }
                
                bookipCartList.splice(idx, 1);
                atualizarListaVisualBookip();
            });
        });

        // 2. Editar (A Lógica do Lápis)
        document.querySelectorAll('.edit-item-bookip').forEach(btn => {
            btn?.addEventListener('click', (e) => {
                const idx = parseInt(e.currentTarget.dataset.index);
                const item = bookipCartList[idx];

                // Devolve os dados para os campos de cima
                document.getElementById('bookipProdNomeTemp').value = item.nome;
                document.getElementById('bookipProdQtdTemp').value = item.qtd;


                // --- CORREÇÃO DE EDIÇÃO (Auto-Formatador) ---
// Pega o valor do item (se der erro, assume 0)
let valBruto = parseFloat(item.valor || 0); 

let campoInput = document.getElementById('bookipProdValorTemp');

// 1. Formata e joga no input (ex: 2.500,00)
campoInput.value = valBruto.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// 2. Acorda a máscara para permitir edição manual depois
campoInput.dispatchEvent(new Event('input'));
// ------------------------------------------------




                document.getElementById('bookipProdCorTemp').value = item.cor;
                document.getElementById('bookipProdObsTemp').value = item.obs;

                editingItemIndex = idx; // Marca qual estamos mexendo

                // Muda o botão principal para "Salvar Alteração" (Amarelo)
                btnAddLista.innerHTML = '<i class="bi bi-check-lg"></i> Salvar Alteração';
                btnAddLista.classList.remove('btn-primary');
                btnAddLista.classList.add('btn-warning');

                // Rola a tela para cima suavemente
                document.getElementById('bookipProdNomeTemp').scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
        });
// Adicione isso no final da função atualizarListaVisualBookip
if(typeof salvarRascunhoBookip === 'function') window.salvarRascunhoBookip();

    }


    // ============================================================

// CARREGAR HISTÓRICO (VERSÃO MASTER: TUDO INCLUSO 🏆)
// ============================================================
window.ctwCarregarHistorico = () => loadBookipHistory();   // a lista mora dentro do bloco de inicialização: a Garantia detalhada a chama por aqui
function loadBookipHistory() {
    // Verificações de segurança originais
    if (!db || !isAuthReady) return;
    
    // NOTA: Se o seu banco for separado por usuário, lembre-se de usar 'bookips/' + userId
    // Mas mantive exatamente como você mandou:
    const colDoc = ctwDocCol();            // 'bookips' (Garantia) ou 'orcamentos'
    const ehOrc = colDoc === 'orcamentos';
    const bookipsRef = ref(db, colDoc);
    const container = document.getElementById('historyBookipContent');
    
    // Variáveis de controle
    let listaCompletaCache = []; 
    let listaFiltradaCache = []; 
    let itensVisiveis = 50;      
    const incremento = 50;       

    // Expõe função para a busca global navegar direto para um item,
    // superando o "Ver Mais" ao expandir itensVisiveis até o item aparecer
    window._bookipNavigateTo = function(id) {
        var idx = listaFiltradaCache.findIndex(function(i) { return i.id === id; });
        if (idx === -1) {
            // Item não está no filtro ativo — tenta na lista completa
            idx = listaCompletaCache ? listaCompletaCache.findIndex(function(i) { return i.id === id; }) : -1;
            if (idx === -1) return false;
            // Reseta filtros e refiltra
            listaFiltradaCache = listaCompletaCache.slice();
        }
        // Garante que o item está dentro dos visíveis
        if (idx >= itensVisiveis) {
            itensVisiveis = idx + 1;
            renderizarLote();
        }
        return true;
    };

    // Loading...
    container.innerHTML = '<div class="text-center p-4"><div class="spinner-border text-primary"></div><p class="mt-2 text-secondary">Carregando histórico...</p></div>';

// --- CRIA BARRA DE FILTROS ---
        // --- CRIA BARRA DE FILTROS (Com Seleção Automática) ---
        if (!document.getElementById('filterBarProfiles')) {
            // Define qual botão começa aceso
            const filtroAtual = window.activeProfileFilter || 'todos';
            const clsTodos = filtroAtual === 'todos' ? ' on' : '';
            const clsMeus = filtroAtual !== 'todos' ? ' on' : '';

            const filterHTML = `
<div id="filterBarProfiles" class="ctw-hfiltros">
    <div class="ctw-hseg" role="group" aria-label="Quem fez">
        <button type="button" class="filter-profile-btn${clsTodos}" onclick="filtrarHistoricoPorPerfil('todos', this)">Todas</button>
        <button type="button" class="filter-profile-btn${clsMeus}" onclick="filtrarHistoricoPorPerfil('MEUS_ARQUIVOS_DINAMICO', this)">Só as minhas</button>
    </div>
    <button type="button" class="ctw-hlix" onclick="abrirLixeiraModal()" aria-label="Ver lixeira" title="Ver Lixeira"><i class="bi bi-trash"></i></button>
</div>`;


            const searchBox = document.getElementById('bookipSearchContainer');
            if(searchBox) searchBox.insertAdjacentHTML('beforebegin', filterHTML);
        }



    // Remove listener antigo para não duplicar
    ctwDesligarListenerHistorico();

    // Reabriu o histórico: mostra na hora o que já veio da última vez (já ordenado) e o Firebase atualiza por trás.
    // Sem isso, toda abertura mostrava "Carregando..." e baixava todas as garantias de novo.
    const _memoHist = (window._bookipsHistMemo || {})[colDoc];
    if (_memoHist && _memoHist.length) {
        listaCompletaCache = _memoHist.slice();
        configurarFiltros();
        aplicarFiltrosCombinados();
    }

    // Novo Listener do Firebase
    bookipListener = onValue(bookipsRef, (snapshot) => {
        if (snapshot.exists()) {
            const data = snapshot.val();
            // 1. Transforma em lista
            listaCompletaCache = Object.keys(data).map(key => ({ id: key, ...data[key] }));
            // VIP, ranking e Zelador leem só as garantias: orçamento nunca entra nessa conta.
            if (!ehOrc) window._bookipsCache = listaCompletaCache;
            
            // ==========================================================
            // 2. ORDENAÇÃO INTELIGENTE (MODIFICADO AQUI)
            // ==========================================================
            listaCompletaCache.sort((a, b) => {
                // Passo A: Normaliza a Data do Documento (YYYY-MM-DD)
                const getData = (item) => {
                    if (item.dataVenda) return item.dataVenda; 
                    if (item.criadoEm) return new Date(item.criadoEm).toISOString().split('T')[0];
                    return '0000-00-00';
                };

                const dataA = getData(a);
                const dataB = getData(b);

                // PRIORIDADE 1: DATA DO DOCUMENTO
                // Se B for maior (futuro), B vem primeiro
                if (dataB > dataA) return 1;
                if (dataB < dataA) return -1;

                // PRIORIDADE 2: HORA DA CRIAÇÃO (Desempate)
                // Se as datas são iguais, o cadastro mais recente (hora) vem primeiro
                const horaA = a.criadoEm ? new Date(a.criadoEm).getTime() : 0;
                const horaB = b.criadoEm ? new Date(b.criadoEm).getTime() : 0;
                
                return horaB - horaA; 
            });
            // ==========================================================
            
            // 3. Configura e aplica filtros
            (window._bookipsHistMemo = window._bookipsHistMemo || {})[colDoc] = listaCompletaCache.slice();
            configurarFiltros();
            aplicarFiltrosCombinados();
        } else {
            (window._bookipsHistMemo = window._bookipsHistMemo || {})[colDoc] = [];
            container.innerHTML = `<p class="text-center text-secondary mt-4">${ehOrc ? 'Nenhum orçamento salvo.' : 'Nenhum recibo salvo.'}</p>`;
        }


    });

    // --- CALENDÁRIO ÚNICO DO PERÍODO ---
    // Um só calendário: o primeiro toque marca o dia inicial (e já vale como "só esse dia"), o segundo marca o final.
    // Os campos De/Até continuam sendo a fonte da data (a lista e a Garantia detalhada leem eles); ficam escondidos.
    const CAL_MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
    const _cal = { y: 0, m: 0, fase: 'ini' };            // fase 'fim' = o próximo toque escolhe o dia final
    const calIso = (y, m, d) => y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    const calFmt = (i) => i.slice(8) + '/' + i.slice(5, 7);
    function ctwCalHistAbrir() {
        const de = document.getElementById('bookipDateFrom'), v = (de && de.value) || ctwHojeISO();
        _cal.y = +v.slice(0, 4); _cal.m = +v.slice(5, 7) - 1;
        const box = document.getElementById('bookipCal');
        if (box && !box._calLigado) {
            box._calLigado = true;
            box.addEventListener('click', ctwCalHistClique);
        }
        ctwCalHistRender();
    }
    function ctwCalHistRender() {
        const box = document.getElementById('bookipCal'); if (!box) return;
        const de = document.getElementById('bookipDateFrom').value, ate = document.getElementById('bookipDateTo').value, hoje = ctwHojeISO();
        const inicio = new Date(_cal.y, _cal.m, 1).getDay(), dias = new Date(_cal.y, _cal.m + 1, 0).getDate();
        const mesFut = calIso(_cal.y, _cal.m, 1) >= hoje.slice(0, 8) + '01';
        let cel = '';
        for (let k = 0; k < inicio; k++) cel += '<span></span>';
        for (let d = 1; d <= dias; d++) {
            const i = calIso(_cal.y, _cal.m, d), ponta = i === de || i === (ate || de), dentro = de && ate && i > de && i < ate;
            cel += `<button type="button" class="ctw-cal-d${ponta ? ' on' : dentro ? ' in' : ''}" data-d="${i}"${i > hoje ? ' disabled' : ''}>${d}</button>`;
        }
        const faixa = !de ? 'Toque no dia inicial' : _cal.fase === 'fim' ? 'Início ' + calFmt(de) + ' · toque no dia final' : (de === ate ? calFmt(de) : calFmt(de) + ' a ' + calFmt(ate));
        box.innerHTML = `<div class="ctw-cal-h"><button type="button" data-nav="-1" aria-label="Mês anterior">‹</button><b>${CAL_MESES[_cal.m]} ${_cal.y}</b><button type="button" data-nav="1" aria-label="Próximo mês"${mesFut ? ' disabled' : ''}>›</button></div>
            <div class="ctw-cal-g">${['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map(w => `<i>${w}</i>`).join('')}${cel}</div>
            <p class="ctw-cal-f">${faixa}</p>
            <div class="ctw-cal-a"><button type="button" class="btn btn-sm btn-outline-secondary" data-cal="limpa">Todas as datas</button><button type="button" class="btn btn-sm btn-primary" data-cal="ok">Aplicar</button></div>`;
    }
    function ctwCalHistClique(e) {
        const b = e.target.closest('button'); if (!b || b.disabled) return;
        const de = document.getElementById('bookipDateFrom'), ate = document.getElementById('bookipDateTo');
        if (b.dataset.nav) { const t = _cal.y * 12 + _cal.m + +b.dataset.nav; _cal.y = Math.floor(t / 12); _cal.m = t % 12; return ctwCalHistRender(); }
        if (b.dataset.cal === 'ok') return document.getElementById('bookipDatePanel').classList.add('hidden');
        if (b.dataset.cal === 'limpa') { de.value = ''; ate.value = ''; _cal.fase = 'ini'; }
        else if (b.dataset.d) {
            const i = b.dataset.d;
            if (_cal.fase === 'fim' && de.value) { if (i < de.value) { ate.value = de.value; de.value = i; } else ate.value = i; _cal.fase = 'ini'; }
            else { de.value = i; ate.value = i; _cal.fase = 'fim'; }
        } else return;
        ate.dispatchEvent(new Event('change'));            // refaz a lista (e a contagem da Garantia detalhada)
        ctwCalHistRender();
    }

    // --- FUNÇÕES INTERNAS DE FILTRO ---
    function configurarFiltros() {
        window.ctwHistRefiltrar = aplicarFiltrosCombinados;           // a Garantia detalhada refaz a lista quando o filtro dela muda
        const searchInput = document.getElementById('bookipHistorySearch');
        const de = document.getElementById('bookipDateFrom'), ate = document.getElementById('bookipDateTo');
        const painel = document.getElementById('bookipDatePanel');
        const iconDisplay = document.getElementById('calendarIconDisplay');

        if (searchInput) searchInput.oninput = aplicarFiltrosCombinados;
        [de, ate].forEach(el => { if (el) { el.max = ctwHojeISO(); el.onchange = aplicarFiltrosCombinados; } });
        if (iconDisplay && iconDisplay.parentElement && painel) {
            iconDisplay.parentElement.onclick = () => { painel.classList.toggle('hidden'); if (!painel.classList.contains('hidden')) ctwCalHistAbrir(); };   // o calendário abre/fecha
        }
    }

    function aplicarFiltrosCombinados() {
        const elTexto = document.getElementById('bookipHistorySearch');
        const elDe = document.getElementById('bookipDateFrom'), elAte = document.getElementById('bookipDateTo');
        const elIcone = document.getElementById('calendarIconDisplay');

        const termo = elTexto ? elTexto.value.toLowerCase().trim() : '';
        // Intervalo "de tal dia a tal dia" (inclui os dois). Só um lado preenchido vale como "a partir de" / "até". De maior que Até: troca.
        let dataDe = elDe ? elDe.value : '', dataAte = elAte ? elAte.value : '';
        if (dataDe && dataAte && dataDe > dataAte) [dataDe, dataAte] = [dataAte, dataDe];
        const dataFiltro = dataDe || dataAte;

        // Visual do ícone de data
        if (elIcone) {
            if (dataFiltro) {
                elIcone.className = "bi bi-calendar-check-fill";
                elIcone.style.color = "var(--primary-color)"; 
                elIcone.style.filter = "drop-shadow(0 0 5px rgba(0,255,0,0.3))";
            } else {
                elIcone.className = "bi bi-calendar-event";
                elIcone.style.color = "var(--text-secondary)";
                elIcone.style.filter = "none";
            }
        }

        // Lógica de Filtragem CORRIGIDA
        listaFiltradaCache = listaCompletaCache.filter(item => {
            const nDoc = ((item.docNumber || '') + ' ' + ctwNumDocFmt(item)).toLowerCase();
            const nome = (item.nome || '').toLowerCase();
            const cpf = (item.cpf || '').toLowerCase();
            const email = (item.email || '').toLowerCase(); 
            const telLimpo = (item.tel || '').toLowerCase().replace(/\D/g, ''); 
            const telOriginal = (item.tel || '').toLowerCase();

            // Pega o nome de TODOS os produtos dessa venda
            const produtosTexto = (item.items || []).map(p => p.nome).join(' ').toLowerCase(); 
            
            const matchTexto = termo === '' || 
                               nDoc.includes(termo) || 
                               nome.includes(termo) || 
                               cpf.includes(termo) || 
                               email.includes(termo) || 
                               telOriginal.includes(termo) || 
                               telLimpo.includes(termo) ||
                               produtosTexto.includes(termo);

            let matchData = true;
            if (dataFiltro) {
                let dataItem = item.dataVenda || '';
                if (!dataItem && item.criadoEm) {           // sem data da venda: o dia (local) em que foi criado
                    const c = new Date(item.criadoEm);
                    if (!isNaN(c)) dataItem = c.getFullYear() + '-' + String(c.getMonth() + 1).padStart(2, '0') + '-' + String(c.getDate()).padStart(2, '0');
                }
                matchData = !!dataItem && (!dataDe || dataItem >= dataDe) && (!dataAte || dataItem <= dataAte);
            }

            // --- AQUI ESTÁ A CORREÇÃO (O FILTRO DE PERFIL AGORA FUNCIONA) ---
            let matchPerfil = true;
            // Se o filtro NÃO for 'todos', verifica se o criador é igual ao filtro ativo
            if (window.activeProfileFilter && window.activeProfileFilter !== 'todos') {
                matchPerfil = item.criadoPor === window.activeProfileFilter;
            }

            // Retorna apenas se TUDO for verdadeiro (Texto E Data E Perfil)
            return matchTexto && matchData && matchPerfil;
        });

        // Garantia detalhada (dev): garantias com pagamento detalhado por informar sobem para o começo (ou ficam só elas, se a pessoa pediu)
        if (window.ctwEhDev && window.ctwEhDev() && window.ctwGdHistAtivo && window.ctwGdHistAtivo() && typeof window.ctwGdPendAplicar === 'function') listaFiltradaCache = window.ctwGdPendAplicar(listaFiltradaCache, listaCompletaCache);
        else window._ctwGdPend = null;

        window._ctwHistIds = listaFiltradaCache.map(i => i.id);          // o que o filtro deixou passar: a contagem e o filtro de lucro da Garantia detalhada partem daqui
        document.dispatchEvent(new Event('ctw-hist-filtrado'));
        itensVisiveis = 50; // Reseta paginação ao filtrar
        renderizarLote();
    }




    // --- RENDERIZAÇÃO NA TELA ---
    function renderizarLote() {
        const fatia = listaFiltradaCache.slice(0, itensVisiveis);
        const temMais = listaFiltradaCache.length > itensVisiveis;

        if (fatia.length === 0) {
            container.innerHTML = `<div class="text-center p-4 opacity-75"><i class="bi bi-search" style="font-size: 2rem;"></i><p class="mt-2 text-secondary small">Nada encontrado.</p></div>`;
            return;
        }

        const devLiq = !!(window.ctwEhDev && window.ctwEhDev() && window.ctwGdHistAtivo && window.ctwGdHistAtivo());   // valor líquido (dev): só dentro da Garantia detalhada
        const mapaPend = devLiq ? window._ctwGdPend : null;      // id → o que falta no pagamento detalhado (só nas que faltam)

        let html = `<div class="accordion w-100 history-accordion" id="bookipAccordion">` +
                fatia.map(item => {
            // --- 1. TRATAMENTO DE DATA ---
            let dataVisual = '---';
            let dataVendaObj = new Date();

            if (item.dataVenda) {
                 const p = item.dataVenda.split('-'); 
                 // Cria data segura (Ano, Mês-1, Dia)
                 dataVendaObj = new Date(p[0], p[1]-1, p[2]);
                 dataVisual = `${p[2]}/${p[1]}/${p[0]}`;
            } else if (item.criadoEm) {
                 dataVendaObj = new Date(item.criadoEm);
                 dataVisual = dataVendaObj.toLocaleDateString('pt-BR');
            }


            // --- CIRÚRGICO: Pega a hora ---
            let horaVisual = '';
            if (item.criadoEm) {
                try {
                    const d = new Date(item.criadoEm);
                    horaVisual = d.toLocaleTimeString('pt-BR', {hour: '2-digit', minute:'2-digit'});
                } catch(e) {}
            }
            // ------------------------------

            
            const docNum = ctwNumDocFmt(item);

            // --- 2. SEMÁFORO INTELIGENTE (Separação Recibo vs Garantia) ---
            const diasGarantia = parseInt(item.diasGarantia) || 0;
            const dataVencimento = new Date(dataVendaObj);
            dataVencimento.setDate(dataVendaObj.getDate() + diasGarantia);
            
            const hoje = new Date();
            // Zera as horas para comparar apenas datas (evita bugs de fuso)
            hoje.setHours(0,0,0,0);
            dataVencimento.setHours(0,0,0,0);

            const diferencaTempo = dataVencimento - hoje;
            const diasRestantes = Math.ceil(diferencaTempo / (1000 * 60 * 60 * 24));

            // CORES PADRÃO
            let corStatus = '#0d6efd'; // Azul (Padrão para Recibos/Neutro)
            let textoStatus = 'Recibo';
            let textoCor = '#0d6efd'; // Cor do texto do status

            // Lógica de Prioridade
            const isSituacao = (item.type === 'situacao') || (item.items && item.items[0] && item.items[0].isSituation);
            const isRecibo = (item.type === 'recibo');

            const isOrc = (item.type === 'orcamento');

            if (isOrc) {
                // ORÇAMENTO: semáforo pela validade (verde / laranja ≤2 dias / vermelho expirado)
                const v = ctwValidadeOrcamento(item);
                if (v.restantes < 0) {
                    corStatus = '#dc3545'; textoCor = '#dc3545';
                    textoStatus = `Expirado há ${Math.abs(v.restantes)} dia${Math.abs(v.restantes) === 1 ? '' : 's'}`;
                } else if (v.restantes <= 2) {
                    corStatus = '#fd7e14'; textoCor = '#fd7e14';
                    textoStatus = v.restantes === 0 ? 'Vence hoje!' : `Vence em ${v.restantes} dia${v.restantes === 1 ? '' : 's'}!`;
                } else {
                    corStatus = '#198754'; textoCor = '#198754';
                    textoStatus = `Válido até ${ctwFmtData(v.ate).slice(0, 5)}`;   // sem o ano: cabe na linha do cartão
                }
            }
            else if (isSituacao) {
                // SITUAÇÃO: Amarelo
                corStatus = '#ffc107'; 
                textoStatus = 'Situação';
                textoCor = '#b58900'; // Amarelo mais escuro para ler melhor
            } 
            else if (isRecibo) {
                 // RECIBO: Azul (Neutro - Não confunde com garantia)
                 corStatus = '#0d6efd'; 
                 textoStatus = 'Recibo Simples';
                 textoCor = '#0d6efd';
            } 
            else if (diasGarantia > 0) {
                // GARANTIA: Aqui entra o Semáforo
                if (diasRestantes < 0) {
                    corStatus = '#dc3545'; // Vermelho
                    textoStatus = `Vencida há ${Math.abs(diasRestantes)} dias`;
                    textoCor = '#dc3545';
                } else if (diasRestantes <= 7) {
                    corStatus = '#fd7e14'; // Laranja
                    textoStatus = `Vence em ${diasRestantes} dias!`;
                    textoCor = '#fd7e14';
                } else {
                    corStatus = '#198754'; // Verde
                    textoStatus = 'Garantia Ativa';
                    textoCor = '#198754';
                }
            } else {
                // Caso não tenha dias definidos mas não seja recibo explícito
                textoStatus = 'Sem Garantia';
            }

            // --- 3. VISUAL DO CARTÃO ---
            const foiEnviado = (item.statusEnvio === true);
            
            // Fundo verde claro APENAS se enviado (Feedback de ação)
            const fundoCard = foiEnviado ? 'rgba(var(--primary-color-rgb), 0.08)' : 'transparent';
            
            // A Borda Esquerda é quem manda no Status (Semáforo)
            const pendRot = mapaPend && mapaPend.get(item.id);
            const styleCard = `border-left: 6px solid ${corStatus}; background-color: ${fundoCard};`;
            
            // Botões
            const classBtnEnvio = foiEnviado ? 'ctw-env-ok' : 'btn-warning';
            const iconBtnEnvio = 'bi-envelope-at-fill';
            const titleBtnEnvio = foiEnviado ? 'Já enviado por e-mail (toque para enviar de novo)' : 'Enviar por Gmail';
            // Etiqueta na linha do cartão: dá para ver sem abrir se já foi enviado, quando e quantas vezes
            const chipEnvio = foiEnviado
                ? `<span class="ctw-env-chip ok">✓ Enviado ${escapeHtml(ctwEnvioTexto(item))}</span>`
                : `<span class="ctw-env-chip no">Não enviado</span>`;

                                    return `
            <div class="accordion-item" style="${styleCard}">
                ${pendRot ? `<button type="button" class="ctw-pend-tira" data-pend-abrir data-id="${item.id}" data-dev-only><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18h.01"/></svg><span>${escapeHtml(pendRot.rot)}</span><b>${escapeHtml(pendRot.acao)}</b></button>` : ''}
                <h2 class="accordion-header" id="head-bk-${item.id}">
                    <button class="accordion-button collapsed" type="button" data-bs-toggle="collapse" data-bs-target="#collapse-bk-${item.id}">
                        
                        <span class="badge me-2" style="background-color: ${corStatus}; color: ${isSituacao ? '#000' : '#fff'};">Doc ${docNum}</span> 
                        
                        <div class="d-flex flex-column text-truncate" style="max-width: 160px;">
                            <span class="fw-bold">${item.nome}</span>
                            <span style="font-size: 0.75rem; color: ${textoCor}; font-weight: 700; text-transform: uppercase;">${textoStatus}</span>
                            ${chipEnvio}
                        </div>

                        <div class="text-end ms-auto" style="min-width: 80px;">
                            <small class="d-block text-secondary" style="font-size: 0.7rem;">${dataVisual}</small>

                            <small class="d-block text-secondary" style="font-size: 0.65rem; opacity: 0.8;">${horaVisual}</small>


                            <span class="badge bg-secondary bg-opacity-25 text-light border border-secondary border-opacity-25${(window.ctwEhDev && window.ctwEhDev()) ? ' btn-atribuir' : ''}" ${(window.ctwEhDev && window.ctwEhDev()) ? `data-id="${item.id}" data-dev-only` : ''} style="font-size: 0.65rem; font-weight: normal; letter-spacing: 0.5px;">
                                <i class="bi bi-person me-1"></i>${item.criadoPor || 'Geral'}
                            </span>
                        </div>
                        </button>
                </h2>
                
                <div id="collapse-bk-${item.id}" class="accordion-collapse collapse" data-bs-parent="#bookipAccordion">
                    <div class="accordion-body">
                        
                        <div class="mb-2">
                            <strong>Cliente:</strong> ${escapeHtml(item.nome)}<br>
                            ${item.tel ? `<small class="text-secondary"><i class="bi bi-whatsapp text-success me-1"></i> ${escapeHtml(item.tel)}</small>` : ''}
                        </div>

                        <ul class="list-unstyled small mb-3">
                            ${(item.items || []).map(i => `<li>${escapeHtml(i.qtd)}x ${escapeHtml(i.nome)} - R$ ${parseFloat(i.valor).toFixed(2)}</li>`).join('')}
                        </ul>

                        ${(devLiq && !isOrc && !isSituacao) ? `<div class="ctw-liq-slot mb-2" data-id="${item.id}" data-dev-only></div>` : ''}

                        <div class="d-flex justify-content-end gap-2 mt-2 flex-wrap">

                            ${(() => {
                                const telLimpo = (item.tel || '').replace(/\D/g, '');
                                if (telLimpo.length >= 8) {
                                    const numFinal = telLimpo.length <= 11 ? '55' + telLimpo : telLimpo;
                                    return `<a href="https://wa.me/${numFinal}" target="_blank" class="btn btn-sm btn-success" title="Abrir WhatsApp"><i class="bi bi-whatsapp"></i></a>`;
                                }
                                return ''; 
                            })()}

                            ${isOrc ? '' : `<button class="btn btn-sm btn-dark btn-copy-nf" data-id="${item.id}" title="Copiar dados para NF" style="font-weight: bold;">NF</button>`}

                            <button class="btn btn-sm btn-info edit-bookip-btn" data-id="${item.id}" title="Editar"><i class="bi bi-pencil-square"></i></button>

                            <button class="btn btn-sm ${classBtnEnvio} email-history-btn" data-id="${item.id}" title="${titleBtnEnvio}"><i class="bi ${iconBtnEnvio}"></i></button>

                            <button class="btn btn-sm btn-primary btn-share-hist" data-id="${item.id}" title="Compartilhar (WhatsApp, e-mail, Telegram...)"><i class="bi bi-share-fill"></i></button>

                            <button class="btn btn-sm btn-outline-primary btn-download-seguro" data-id="${item.id}" title="Baixar PDF (só salva no celular)">
                                <i class="bi bi-download"></i>
                            </button>

                            ${item.fotoUrl ? `
                            <button class="btn btn-sm btn-outline-info btn-ver-foto" 
                                data-foto="${escapeHtml(item.fotoUrl)}" 
                                data-nome="${escapeHtml(item.nome || 'Cliente')}"
                                title="Ver foto do produto">
                                <i class="bi bi-image"></i>
                            </button>` : ''}

                            <button class="btn btn-sm btn-outline-danger delete-bookip-btn" data-id="${item.id}" title="Apagar"><i class="bi bi-trash"></i></button>
                        </div>
                    </div>
                </div>
            </div>`;



        }).join('') + `</div>`;

        if (temMais) {
            html += `<div class="text-center py-3"><button id="btnLoadMoreBookip" class="btn btn-outline-primary rounded-pill px-4">Ver Mais</button></div>`;
        }

        container.innerHTML = html;
        reativarListeners();
        if (devLiq) window.ctwCarregarModulo('fechamentoia').then(m => m.decorarHistorico(container, listaCompletaCache)).catch(e => console.warn('[líquido] histórico:', e));

        const btnMore = document.getElementById('btnLoadMoreBookip');
        if (btnMore) btnMore?.addEventListener('click', () => { itensVisiveis += incremento; renderizarLote(); });
    }

    // --- REATIVAR BOTÕES INTERNOS ---
    function reativarListeners() {
        container.querySelectorAll('.edit-bookip-btn').forEach(b => b?.addEventListener('click', e => carregarDadosParaEdicao(listaCompletaCache.find(i => i.id === e.target.closest('button').dataset.id))));
        container.querySelectorAll('.email-history-btn').forEach(b => b?.addEventListener('click', e => ctwAbrirPdfDoDocumento(listaCompletaCache.find(i => i.id === e.target.closest('button').dataset.id), b, 'gmail')));
        container.querySelectorAll('.btn-share-hist').forEach(b => b?.addEventListener('click', e => ctwAbrirPdfDoDocumento(listaCompletaCache.find(i => i.id === e.target.closest('button').dataset.id), b, 'compartilhar')));
        // Dev: tocar na etiqueta com o nome do dono abre "Atribuir a outro" (sem abrir/fechar o card)
        container.querySelectorAll('.btn-atribuir').forEach(b => b?.addEventListener('click', async e => {
            e.stopPropagation(); e.preventDefault();
            const item = listaCompletaCache.find(i => i.id === b.dataset.id);
            if (!item) return;
            try { (await window.ctwCarregarModulo('fechamentoia')).atribuirDono(item, ctwColDoDoc(item)); }
            catch (err) { console.warn('[atribuir]', err); showCustomModal({ message: 'Não consegui abrir agora. Tente de novo.' }); }
        }));
        container.querySelectorAll('.btn-ver-foto').forEach(b => b?.addEventListener('click', e => {
            const btn = e.target.closest('button');
            const fotoUrl = btn.dataset.foto;
            const nome = btn.dataset.nome || 'Produto';
            window.abrirFotoBookip(fotoUrl, nome);
        }));
        container.querySelectorAll('.print-old-bookip').forEach(b => b?.addEventListener('click', e => printBookip(listaCompletaCache.find(i => i.id === e.target.closest('button').dataset.id))));


container.querySelectorAll('.delete-bookip-btn').forEach(b => b?.addEventListener('click', e => {
    const id = e.target.closest('button').dataset.id;
    
    showCustomModal({
        message: "Deseja mover este documento para a Lixeira?", 
        confirmText: "Mover p/ Lixeira", 
        onConfirm: async () => { 
            // Agora chama a função de lixeira em vez de apagar direto
            await moverParaLixeira(id); 
        }, 
        onCancel: ()=>{}
    });
}));


        // --- LÓGICA DO BOTÃO NF (COM NOTIFICAÇÃO NATIVA) ---
        container.querySelectorAll('.btn-copy-nf').forEach(btn => {
            btn?.addEventListener('click', e => {
                const id = e.target.closest('button').dataset.id;
                const item = listaCompletaCache.find(i => i.id === id);

                if (item) {
                    let textoNF = `Gerar NF\n`;
                    textoNF += `Nome: ${item.nome || ''}\n`;
                    textoNF += `CPF: ${item.cpf || 'Não informado'}\n`;
                    
                    // Prioriza celular, se não tiver tenta telefone fixo
                    textoNF += `Numero: ${item.tel || item.telefone || 'Não informado'}\n`; 
                    
                    // Usa endereço completo se tiver
                    const enderecoCompleto = item.end ? item.end : (item.cep ? `CEP: ${item.cep}` : 'Não informado');
                    textoNF += `Endereço/Cep: ${enderecoCompleto}\n\n`; 

                    textoNF += `--- ITENS ---\n`;
                    
                    let totalGeralNota = 0;

                    if (item.items && item.items.length > 0) {
                        item.items.forEach((prod, index) => {
                            const qtd = parseInt(prod.qtd) || 1;
                            const valorUnit = parseFloat(prod.valor) || 0;
                            const valorTotalItem = qtd * valorUnit;
                            
                            totalGeralNota += valorTotalItem;

                            let linhaProduto = '';
                            if (qtd > 1) {
                                // Se for mais de 1: Mostra (Unitário) e Total
                                linhaProduto = `${qtd}x ${prod.nome} (R$ ${valorUnit.toFixed(2)} un.) ➤ R$ ${valorTotalItem.toFixed(2)}`;
                            } else {
                                // Se for apenas 1: Mostra direto o valor
                                linhaProduto = `${qtd}x ${prod.nome} - R$ ${valorTotalItem.toFixed(2)}`;
                            }

                            textoNF += `Produto: ${linhaProduto}\n`;
                            textoNF += `Cor: ${prod.cor || 'Padrão'}\n`;
                            textoNF += `Imei/Obs: ${prod.obs || '---'}\n`; 
                            
                            if (index < item.items.length - 1) textoNF += `\n`; 
                        });
                    }
                    
                    textoNF += `----------------\n`;
                    textoNF += `Valor Total: R$ ${totalGeralNota.toFixed(2)}\n`;
                    textoNF += `Forma de pagamento: ${item.pagamento || 'Não informado'}`;

                    navigator.clipboard.writeText(textoNF).then(() => {
                        // AQUI ESTÁ A CORREÇÃO: Usando sua função nativa
                        if (typeof showCustomModal === 'function') {
                            showCustomModal({ message: "Dados para NF Copiados com sucesso! 📋" });
                        } else {
                            alert(" Dados para NF Copiados!"); // Fallback só por segurança
                        }
                    });
                }
            });
        });



// --- NOVO: Listener para o Botão de Download Seguro ---
container.querySelectorAll('.btn-download-seguro').forEach(b => {
    b?.addEventListener('click', e => {
        const btn = e.target.closest('button');
        const id = btn.dataset.id;
        // Pega os dados da memória (seguro e rápido)
        const item = listaCompletaCache.find(i => i.id === id);
        
        if(item) {
            ctwAbrirPdfDoDocumento(item, btn, 'baixar');
}
    });
});

    }
}

// --- FUNÇÃO AUXILIAR: CARREGAR DADOS NO FORMULÁRIO (CORRIGIDA DE VERDADE) ---
function carregarDadosParaEdicao(item) {
    if (!item) return;
    if (window.ctwGdHistAtivo && window.ctwGdHistAtivo() && window.ctwGdEditar && window.ctwGdEditar(item)) return;   // aberta pela Garantia detalhada (devolve false e fecha a tela quando o documento não cabe nela)

    // 1. Mata o rascunho antigo
    localStorage.removeItem(ctwDocRascunhoKey());

    // 2. PRIMEIRO: Troca a aba e deixa o sistema limpar o que quiser
    const toggle = document.getElementById('bookipModeToggle');
    if (toggle && toggle.checked) {
        window.isSystemSwitching = true; // Trava o sistema
        toggle.checked = false;
        toggle.dispatchEvent(new Event('change')); // Dispara o reset()
    }

    // 3. AGORA SIM: Injetamos os dados nas variáveis CERTAS (Sem 'window.')
    // Usamos setTimeout para garantir que rodamos DEPOIS do reset da aba
    setTimeout(() => {
        
        // A. ID CORRETO (Sem 'window.') - Isso corrige a Duplicação
        // Agora o botão Salvar vai ler essa variável aqui.
        currentEditingBookipId = item.id;

        // B. LISTA CORRETA (Sem 'window.') - Isso corrige a Edição de Produto
        // Agora a função de desenho vai ler essa lista aqui.
        bookipCartList = item.items || [];
        
        // C. Atualiza o Visual da Lista (Agora vai funcionar pq a lista tá certa)
        if (typeof atualizarListaVisualBookip === 'function') {
            atualizarListaVisualBookip();
        }

        // D. Preenche os campos do Formulário
        const campos = {
            'bookipNome': item.nome,
            'bookipCpf': item.cpf,
            'bookipTelefone': item.tel,
            'bookipEndereco': item.end,
            'bookipEmail': item.email,
            'bookipDataManual': item.dataVenda
        };

        for (let id in campos) {
            const el = document.getElementById(id);
            if (el) el.value = campos[id] || '';
        }

        // E. Restaura Pagamentos
        document.querySelectorAll('.check-pagamento').forEach(chk => chk.checked = false);
        if (item.pagamento) {
            const formasSalvas = item.pagamento.split(/,\s*/).map(s => s.trim().toLowerCase());
            document.querySelectorAll('.check-pagamento').forEach(chk => {
                const valCheck = chk.value.toLowerCase();
                if (formasSalvas.some(s => valCheck.includes(s) || s.includes(valCheck))) {
                    chk.checked = true;
                }
            });
        }

        // F. Restaura Garantia (ou Validade, no Orçamento)
        const selectGarantia = document.getElementById('bookipGarantiaSelect');
        const inputGarantia = document.getElementById('bookipGarantiaCustomInput');
        if (ctwEhOrcamento()) {
            ctwSetValidadeOrcamentoNoForm(item.validadeDias);
        } else if (selectGarantia) {
            const dias = parseInt(item.diasGarantia);
            const isPadrao = [30, 120, 180, 365].includes(dias);
            if (isPadrao) {
                selectGarantia.value = dias;
                if (inputGarantia) inputGarantia.classList.add('hidden');
            } else {
                selectGarantia.value = 'custom';
                if (inputGarantia) {
                    inputGarantia.value = dias;
                    inputGarantia.classList.remove('hidden');
                }
            }
        }

        // G. Ajusta o Botão Salvar (Para Amarelo)
        const btnAdd = document.getElementById('btnAdicionarItemLista');
        if (btnAdd) {
            btnAdd.innerHTML = '<i class="bi bi-pencil-square"></i> Salvar Alteração';
            btnAdd.classList.remove('btn-primary');
            btnAdd.classList.add('btn-warning');
        }

        // H. Restaura a Foto (se existir)
        if (item.fotoUrl) {
            window._bookipFotoUrl  = item.fotoUrl;
            window._bookipFotoBlob = null;
            var imgEl   = document.getElementById('bookipPhotoImg');
            var preview = document.getElementById('bookipPhotoPreview');
            var lbl     = document.getElementById('bookipPhotoBtnLabel');
            if (imgEl)   imgEl.src = item.fotoUrl;
            if (preview) preview.classList.remove('hidden');
            if (lbl)     lbl.textContent = 'Substituir foto';
        } else {
            window._bookipFotoUrl  = '';
            window._bookipFotoBlob = null;
            var preview2 = document.getElementById('bookipPhotoPreview');
            if (preview2) preview2.classList.add('hidden');
        }

        // I. Finalização
        // O rolável desta tela é o #areaBookipWrapper (window.scrollTo não tinha efeito aqui):
        // sem isto o formulário editado abria no meio da página, onde estava a lista.
        document.getElementById('areaBookipWrapper')?.scrollTo({ top: 0, behavior: 'smooth' });
        window.isSystemSwitching = false; // Destrava

        console.log("✅ Edição carregada. ID Interno:", currentEditingBookipId);

    }, 50); // 50ms é o tempo para o reset passar e a gente entrar com os dados

    showCustomModal({ message: "Dados carregados! Edite e salve." });
}

// FLUXO DE GARANTIA LAPIDADO (SALVAR -> DEPOIS OPÇÕES)
// ============================================================

// Documento já gravado na nuvem por uma tentativa de salvar que não terminou (sem internet, foto...): { id, col, doc }.
// A nova tentativa atualiza ESTE documento, com o mesmo número, em vez de criar outro.
let _bookipParcial = null;

// Textos da tela de salvar / gerar PDF (garantia, orçamento, situação e recibo)
const CTW_NOME_TIPO_DOC = { garantia: 'Garantia', orcamento: 'Orçamento', situacao: 'Situação', recibo: 'Recibo' };
function ctwTituloDoc(d) {
    return (CTW_NOME_TIPO_DOC[d.type] || 'Garantia') + (d.docNumber ? ' Doc ' + d.docNumber : '');
}
function ctwDocInfoHtml(d) {
    const n = Array.isArray(d.items) ? d.items.length : Object.keys(d.items || {}).length;   // do Firebase, a lista pode chegar como objeto
    const prazo = d.type === 'orcamento' ? 'Validade: ' + (d.validadeDias || 0) : 'Garantia: ' + (d.diasGarantia || 0);
    return `<strong style="color:var(--text-color)">${escapeHtml(d.nome || 'Consumidor')}</strong><br>${n} ${n === 1 ? 'item' : 'itens'} · ${prazo} dias`;
}
function ctwHtmlDocPreview(d) {
    return typeof getReciboHTML === 'function'
        ? `<div style="width:750px;overflow:hidden;background:#fff;color:#000;">${getReciboHTML(d)}</div>`
        : '<p style="color:#000;padding:20px">Prévia indisponível</p>';
}
// Gera o PDF do documento já pronto para enviar: { pdfBlob, nomeFinalArquivo }
async function ctwPdfBlobDoDocumento(dados, progresso) {
    const { worker, nomeFinalArquivo } = await ctwRenderizarPdf(dados, progresso);
    return { pdfBlob: await worker.output('blob'), nomeFinalArquivo };
}
// Histórico: a mesma tela de salvar, só com a 2ª fase (o documento já está na nuvem): seta de baixar → PDF pronto → Enviar / Compartilhar / Baixar.
// modo: 'gmail' | 'compartilhar' | 'baixar'; origem: o botão do Histórico que foi tocado
function ctwAbrirPdfDoDocumento(dados, origem, modo) {
    if (!dados) { showCustomModal({ message: 'Não encontrei este documento. Atualize o histórico e tente de novo.' }); return; }
    const acao = CTW_ACAO_PDF[modo] || CTW_ACAO_PDF.gmail;
    ctwSavePreview.salvando({ previewHtml: ctwHtmlDocPreview(dados), docInfo: ctwDocInfoHtml(dados), etapas: [] }).concluir({
        titulo: ctwTituloDoc(dados),
        subPronto: acao.sub, rotuloEnvio: acao.rotulo, iconeEnvio: acao.icone,
        gerarPdf: (progresso) => ctwPdfBlobDoDocumento(dados, progresso),
        onEnviar: (botao, pdfPronto) => gerarPdfDoHistorico(dados, botao, modo, pdfPronto, origem),
    });
}

// 1. AÇÃO: CLICAR EM "FINALIZAR E SALVAR"
const btnSave = document.getElementById('btnSaveBookip');
if (btnSave) {
    btnSave?.addEventListener('click', async () => {
        // Validação Básica
        if (bookipCartList.length === 0) {
            showCustomModal({ message: "A lista está vazia! Adicione itens primeiro." });
            return;
        }

        // ── CAPCUT PREVIEW ──────────────────────────────────
        // Monta preview parcial com dados atuais do formulário
        // (sem foto ainda — foto só sobe após confirmar)
        const previewDadosTemp = {
            nome:        document.getElementById('bookipNome')?.value || 'Consumidor',
            cpf:         document.getElementById('bookipCpf')?.value  || '',
            tel:         document.getElementById('bookipTelefone')?.value || '',
            items:       bookipCartList,
            diasGarantia: ctwEhOrcamento() ? 0 : ((document.getElementById('bookipGarantiaSelect')?.value === 'custom' ? parseInt(document.getElementById('bookipGarantiaCustomInput')?.value) : parseInt(document.getElementById('bookipGarantiaSelect')?.value)) || 365),
            dataVenda:   document.getElementById('bookipDataManual')?.value || (ctwEhOrcamento() ? ctwHojeISO() : new Date().toISOString().split('T')[0]),
            criadoEm:    new Date().toISOString(),
            type:        ctwEhOrcamento() ? 'orcamento' : (bookipCartList.some(i => i.isSituation) ? 'situacao' : (window.isSimpleReceiptMode ? 'recibo' : 'garantia')),
            fotoUrl:     window._bookipFotoUrl || '',
        };
        if (ctwEhOrcamento()) {
            previewDadosTemp.pagamento = [...document.querySelectorAll('.check-pagamento:checked')].map(c => c.value).join(', ');
            previewDadosTemp.validadeDias = ctwLerValidadeOrcamentoDoForm();
            previewDadosTemp.docNumber = '';   // o número só é definido ao salvar
        }
        const docInfoHtml = ctwDocInfoHtml(previewDadosTemp);

        // Não pede confirmação antes: já grava, e a prévia vira a animação do salvamento (só termina quando gravou de verdade).
        // Depois, a seta de baixar gera o PDF e o Enviar só envia.
        const gdFluxo = !!(window.ctwGdEmCurso && window.ctwGdEmCurso() && !ctwEhOrcamento());
        const sp = ctwSavePreview.salvando({
            previewHtml: ctwHtmlDocPreview(previewDadosTemp),
            docInfo: docInfoHtml,
            etapas: ['Conferindo a numeração', 'Gravando o documento'].concat(window._bookipFotoBlob ? ['Enviando a foto'] : [], ctwEhOrcamento() ? [] : ['Salvando o cliente'], gdFluxo ? ['Registrando o lucro'] : []),
        });
        // ────────────────────────────────────────────────────

        // Feedback visual
        const originalText = btnSave.innerHTML;
        btnSave.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Salvando...';
        btnSave.disabled = true;

        try {
            // --- BLOCO CIRÚRGICO: CAPTURAR PAGAMENTO ---
            const pags = [];
            document.querySelectorAll('.check-pagamento:checked').forEach(c => pags.push(c.value));
            const txtPag = pags.length > 0 ? pags.join(', ') : (ctwEhOrcamento() ? '' : 'Não informado');
            // --------------------------------------------

            const modoOrc = ctwEhOrcamento();      // fixa o modo desta gravação (não muda se a tela mudar no meio)
            const colSalvar = ctwDocCol();
            let dias = 365;
            if (modoOrc) {
                dias = 0;
            } else {
                const sel = document.getElementById('bookipGarantiaSelect').value;
                if (sel === 'custom') dias = parseInt(document.getElementById('bookipGarantiaCustomInput').value) || 0;
                else dias = parseInt(sel);
            }

            const dataManualInput = document.getElementById('bookipDataManual').value;
            const dataFinalVenda = dataManualInput ? dataManualInput : (modoOrc ? ctwHojeISO() : new Date().toISOString().split('T')[0]);

            // =========================================================
            // 🧠 NOVIDADE: DETECTA O TIPO DO DOCUMENTO PARA A COR
            // =========================================================
            let docType = 'garantia'; // O padrão é Azul (Garantia)
            
            // 1. Se tiver qualquer item marcado como "Situação", vira Situação (Amarelo)
            const temSituacao = bookipCartList.some(i => i.isSituation === true);
            
            if (modoOrc) {
                docType = 'orcamento';
            } else if (temSituacao) {
                docType = 'situacao';
            } 
            // 2. Se não for situação e a chave "Modo Simples" estiver ligada, vira Recibo (Verde)
            else if (window.isSimpleReceiptMode === true) {
                docType = 'recibo';
            }
            // =========================================================

            // ---------------------------------------------------------
            // CORREÇÃO: GERAÇÃO DO NÚMERO DOC (EVITA DUPLICIDADE)
            // ---------------------------------------------------------
            // Sem internet o Firebase espera sem responder. Um limite evita a animação ficar presa para sempre.
            const limite = (promessa) => Promise.race([promessa, new Promise((_, rej) => setTimeout(() => rej(new Error('Sem conexão: não deu para gravar agora.')), 25000))]);
            // Tentativa anterior que gravou o documento mas não terminou (sem internet, foto...): a nova tentativa atualiza o MESMO documento e mantém o número, nunca cria outro.
            const idParcial = (gdFluxo && window.ctwGdParcial ? window.ctwGdParcial() : (_bookipParcial && _bookipParcial.col === colSalvar && _bookipParcial.id)) || '';
            const idExistente = currentEditingBookipId || idParcial || '';
            sp.passo('Conferindo a numeração');
            const snapshot = await limite(get(ref(db, colSalvar)));
            let docNumberFormatted = '001';

            if (idExistente) {
                // MODO EDIÇÃO (ou nova tentativa): Tenta manter o número original
                const itemAtual = snapshot.exists() ? snapshot.val()[idExistente] : null;
                if (itemAtual && itemAtual.docNumber) {
                    docNumberFormatted = itemAtual.docNumber;
                } else if (!currentEditingBookipId && _bookipParcial && _bookipParcial.col === colSalvar && _bookipParcial.id === idExistente && _bookipParcial.doc) {
                    docNumberFormatted = _bookipParcial.doc;      // a gravação da tentativa anterior ainda não chegou ao servidor: o número dela continua o mesmo
                }
            } else {
                // MODO NOVO: Procura o MAIOR número existente e soma +1
                let maiorNumero = 0;
                
                if (snapshot.exists()) {
                    const todos = snapshot.val();
                    Object.values(todos).forEach(item => {
                        const num = parseInt(item.docNumber || '0', 10);
                        if (!isNaN(num) && num > maiorNumero) {
                            maiorNumero = num;
                        }
                    });
                }
                
                if (modoOrc) {
                    // Orçamento: contador atômico (dois celulares salvando juntos nunca repetem o número).
                    // Se o contador estiver indisponível, cai no "maior + 1" (mesmo critério da Garantia).
                    let proximo = maiorNumero + 1;
                    try {
                        const r = await runTransaction(ref(db, 'contadores/orcamentoSeq'), (atual) => Math.max(atual || 0, maiorNumero) + 1);
                        if (r.committed && r.snapshot.val() > 0) proximo = r.snapshot.val();
                    } catch (e) { console.warn('Contador de orçamento indisponível, usando maior+1:', e); }
                    docNumberFormatted = String(proximo).padStart(3, '0');
                } else {
                    docNumberFormatted = String(maiorNumero + 1).padStart(3, '0');
                }
            }
            // ---------------------------------------------------------

            // Objeto Final
            const dados = {
                docNumber: docNumberFormatted,
                type: docType,
                nome: document.getElementById('bookipNome').value || 'Consumidor',
                cpf: document.getElementById('bookipCpf').value || '',
                tel: document.getElementById('bookipTelefone').value || '',
                end: document.getElementById('bookipEndereco').value || '',
                email: document.getElementById('bookipEmail').value || '',
                items: bookipCartList,
                
                pagamento: txtPag, // <--- ADICIONE ESTA LINHA AQUI
                
                diasGarantia: dias,
                dataVenda: dataFinalVenda,
                criadoEm: new Date().toISOString(),
criadoPor: currentUserProfile || "Desconhecido",
                fotoUrl: window._bookipFotoUrl || "",
            };
            if (modoOrc) dados.validadeDias = ctwLerValidadeOrcamentoDoForm();
            if (!modoOrc && window.ctwGdEmCurso && window.ctwGdEmCurso()) dados.detalhada = true;   // feita na Garantia detalhada (dev): só estas mostram o líquido no histórico

            // SALVA NO FIREBASE
            sp.passo('Gravando o documento');
            if (idExistente) {
                // Atualiza existente
                await limite(update(ref(db, `${colSalvar}/${idExistente}`), dados));
                dados.id = idExistente;
            } else {
                // Cria novo
                const newRef = push(ref(db, colSalvar), dados);   // a chave já existe aqui, antes da resposta do servidor
                // se a conexão cair, "Tentar de novo" atualiza este mesmo documento (a Garantia detalhada guarda a chave por conta própria)
                if (gdFluxo) { if (window.ctwGdParcialSet) window.ctwGdParcialSet(newRef.key); }
                else _bookipParcial = { id: newRef.key, col: colSalvar, doc: docNumberFormatted };
                await limite(newRef);
                dados.id = newRef.key;
            }

            // UPLOAD FOTO via Imgur (se houver blob pendente)
            if (window._bookipFotoBlob) {
                sp.passo('Enviando a foto');
                const fotoUrl = await limite(window.uploadFotoCloudinary(window._bookipFotoBlob));
                if (fotoUrl) {
                    dados.fotoUrl = fotoUrl;
                    window._bookipFotoUrl = fotoUrl;
                    await limite(update(ref(db, colSalvar + '/' + dados.id), { fotoUrl }));
                }
                window._bookipFotoBlob = null;
            }

            // SALVA CLIENTE (ROBÔ) — orçamento é só uma proposta: não cria cliente no cadastro
            if (!modoOrc) {
                sp.passo('Salvando o cliente');
                await limite(salvarClienteAutomatico({
                    nome: dados.nome, cpf: dados.cpf, tel: dados.tel, end: dados.end, email: dados.email,
                    nasc: document.getElementById('bookipNascimento')?.value || ''
                }));
            }

            // VALOR LÍQUIDO (dev): a Garantia detalhada grava o líquido junto da garantia. Falha aqui nunca desfaz a garantia.
            if (gdFluxo) sp.passo('Registrando o lucro');
            if (!modoOrc && docType !== 'situacao' && (!currentEditingBookipId || (window.ctwGdEmCurso && window.ctwGdEmCurso())) && window.ctwLiqSalvar) {
                try { await window.ctwLiqSalvar(dados); } catch (e) { console.warn('[líquido] não salvou:', e); }
            }

            // SUCESSO!
            _bookipParcial = null;
            const htmlFinal = ctwHtmlDocPreview(dados);   // o documento final, com o número de verdade
            const tipoTitulo = ctwTituloDoc(dados) + (dados.type === 'orcamento' || dados.type === 'recibo' ? ' salvo' : ' salva');

            // Toca vibração se tiver no celular
            if (navigator.vibrate) navigator.vibrate(50);

            // O formulário volta limpo (e o rascunho some): o documento já está na nuvem. A tela de salvar cobre tudo até o Fechar.
            btnSave.disabled = false;
            window.resetFormulariosBookip(gdFluxo ? { manterRascunho: true } : undefined);
            window.scrollTo({ top: 0 });

            // A animação termina aqui, já com o documento final e a seta de baixar
            sp.concluir({
                titulo: tipoTitulo,
                docInfo: ctwDocInfoHtml(dados),
                html: htmlFinal,
                aviso: dados.liqErro ? 'O valor líquido NÃO foi salvo: ' + dados.liqErro + ' Abra a Garantia detalhada, aba Histórico, expanda o card e toque em “Dev · Valor líquido” para completar.' : '',
                // seta de baixar = gerar o PDF; o Enviar só envia o que já está pronto
                gerarPdf: (progresso) => ctwPdfBlobDoDocumento(dados, progresso),
                onEnviar: (botao, pdfPronto) => gerarPdfDoHistorico(dados, botao, 'gmail', pdfPronto),
            });

        } catch (error) {
            console.error(error);
            btnSave.innerHTML = originalText;
            btnSave.disabled = false;
            sp.falhar((error && error.message) || 'erro desconhecido', () => btnSave.click(), () => { if (window.ctwGdPreviaCancelada) window.ctwGdPreviaCancelada(); });
        }
    });
}


// "Começar um novo recibo/orçamento": limpa o formulário e o rascunho
const btnNovoCiclo = document.getElementById('btnNewBookipCycle');
if (btnNovoCiclo) {
    btnNovoCiclo.onclick = function(e) {
        if (e) e.preventDefault();
        window.resetFormulariosBookip();

        // Volta para a aba "Novo"
        const toggle = document.getElementById('bookipModeToggle');
        if (toggle && toggle.checked) {
            toggle.checked = false;
            toggle.dispatchEvent(new Event('change'));
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };
}


// ============================================================

 // --- FUNÇÃO AUXILIAR: REDIMENSIONAR IMAGEM PARA BASE64 ---
function processarImagemParaBase64(file, maxWidth = 300) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.readAsDataURL(file);
        reader.onload = (event) => {
            const img = new Image();
            img.src = event.target.result;
            img.onload = () => {
                const canvas = document.createElement('canvas');
                const scaleSize = maxWidth / img.width;
                canvas.width = maxWidth;
                canvas.height = img.height * scaleSize;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                // Converte para texto (Base64) com qualidade 0.7 para ficar leve
                resolve(canvas.toDataURL('image/png', 0.7)); 
            };
            img.onerror = (err) => reject(err);
        };
        reader.onerror = (err) => reject(err);
    });
}

// --- FUNÇÃO INTELIGENTE: SALVAR/ATUALIZAR CLIENTE ---
// --- FUNÇÃO DEPURADORA: SALVAR CLIENTE COM ALERTAS ---
async function salvarClienteAutomatico(dados) {
    // Alerta 1: Saber se a função foi chamada
    // alert("ROBÔ INICIADO: " + dados.nome); 

    if (!dados.nome) {
        alert("ROBÔ ERRO: Nome vazio!");
        return;
    }

    // 1. Cria ID
    const clienteId = ctwClienteId(dados.nome, dados.cpf, dados.tel);

    if (!clienteId) {
        alert("ROBÔ ERRO: Não consegui criar ID (faltou nome/tel/cpf)");
        return;
    }

    // 2. Dados
    // O e-mail também pode vir do contrato; como aqui é SET (substitui tudo), uma garantia
    // sem e-mail não pode apagar o que já está cadastrado.
    const cadastro = (window.dbClientsCache || []).find(c => c.id === clienteId) || {};
    const emailAtual = cadastro.email || '';
    const dadosCliente = {
        id: clienteId,
        nome: dados.nome,
        cpf: dados.cpf || '',
        tel: dados.tel || '',
        end: dados.end || '',
        email: dados.email || emailAtual,
        dataNascimento: dados.nasc || cadastro.dataNascimento || '',
        criadoPor: currentUserProfile || 'Desconhecido',
        ultimoCompra: new Date().toISOString()
    };

    // 3. Tenta Salvar
    try {
        // Usando SET em vez de UPDATE para garantir (força bruta)
        await set(ref(db, `clientes/${clienteId}`), dadosCliente);
        // alert("ROBÔ SUCESSO! Cliente salvo na pasta: " + clienteId); 
        console.log("Cliente salvo: " + clienteId);
    } catch (e) {
        alert("ROBÔ FALHOU AO GRAVAR NO BANCO: " + e.message);
    }
}

//=======================================
// AUTOCOMPLETE DE CLIENTES
// ============================================================
// O cache real de clientes é window.dbClientsCache, carregado pelo
// listener único mais abaixo ("Conexão com o Banco"). Havia um segundo
// listener idêntico aqui, com uma variável local (dbClientsCache) que
// quase nada usava — baixava a lista de clientes do zero duas vezes e
// mantinha dois listeners ativos para sempre. Removido.


// 2. Lógica de Pesquisa
// ============================================================
// 🕵️‍♂️ AUTOCOMPLETE UNIVERSAL (NOME, CPF, TELEFONE)
// ============================================================
function ativarAutocomplete() {
    // Configuração dos campos que queremos monitorar
    const campos = [
        { idInput: 'bookipNome',     tipo: 'nome' },
        { idInput: 'bookipCpf',      tipo: 'cpf' },
        { idInput: 'bookipTelefone', tipo: 'tel' }
    ];

    campos.forEach(campo => {
        const input = document.getElementById(campo.idInput);
        if (!input) return;

        // 1. Cria a lista de sugestões dinamicamente (sem mexer no HTML)
        let listaUl = document.getElementById(`sugestao-${campo.idInput}`);
        if (!listaUl) {
            listaUl = document.createElement('ul');
            listaUl.id = `sugestao-${campo.idInput}`;
            listaUl.className = "list-group position-absolute w-100 shadow";
            listaUl.style.zIndex = "9999";
            listaUl.style.display = "none";
            listaUl.style.maxHeight = "200px";
            listaUl.style.overflowY = "auto";
            // Adiciona a lista logo depois do input
            input.parentNode.appendChild(listaUl);
            // Garante que o pai tenha posição relativa para a lista ficar embaixo
            input.parentNode.style.position = "relative"; 
        }

        // 2. Ouve o que você digita
        input?.addEventListener('input', (e) => {
            const termo = e.target.value.toLowerCase().trim();
            const termoLimpo = termo.replace(/[^a-z0-9]/g, ''); // Tira pontos e traços para comparar

            listaUl.style.display = 'none';
            listaUl.innerHTML = '';

            if (termoLimpo.length < 2) return; // Só busca se tiver 2+ caracteres/números

            // 3. Filtra a base de clientes (dbClientsCache)
            const encontrados = window.dbClientsCache.filter(c => {
                const nomeDb = (c.nome || '').toLowerCase();
                const cpfDb = (c.cpf || '').replace(/[^a-z0-9]/g, '');
                const telDb = (c.tel || '').replace(/[^a-z0-9]/g, '');

                // Lógica de Busca Inteligente
                if (campo.tipo === 'nome') {
                    return nomeDb.includes(termo);
                } else if (campo.tipo === 'cpf') {
                    return cpfDb.includes(termoLimpo);
                } else if (campo.tipo === 'tel') {
                    return telDb.includes(termoLimpo);
                }
                return false;
            });

            // 4. Mostra os resultados
            if (encontrados.length > 0) {
                listaUl.innerHTML = encontrados.slice(0, 5).map(c => `
                    <li class="list-group-item list-group-item-action d-flex justify-content-between align-items-center" 
                        style="cursor: pointer;"
                        onclick='preencherCliente("${c.id}", "sugestao-${campo.idInput}")'>
                        <div>
                            <strong>${c.nome}</strong><br>
                            <small class="text-secondary">${c.cpf || 'S/ CPF'} - ${c.tel || 'S/ Tel'}</small>
                        </div>
                        <i class="bi bi-box-arrow-in-down-left text-primary"></i>
                    </li>
                `).join('');
                listaUl.style.display = 'block';
            }
        });

        // Fecha se clicar fora
        document.addEventListener('click', (e) => {
            if (e.target !== input && e.target !== listaUl) {
                listaUl.style.display = 'none';
            }
        });
    });
}

// Inicia a função assim que o código carrega
ativarAutocomplete();


// 1 Função de Preencher  (Pequeno ajuste para fechar a lista certa)
window.preencherCliente = function(id, idListaParaFechar) {
    const cliente = window.dbClientsCache.find(c => c.id === id);
    
    if (cliente) {
        // Preenche os campos se estiverem vazios ou substitui (decisão de UX)
        // Aqui vou mandar substituir tudo para garantir os dados certos
        document.getElementById('bookipNome').value = cliente.nome || '';
        document.getElementById('bookipCpf').value = cliente.cpf || '';
        document.getElementById('bookipTelefone').value = cliente.tel || '';
        document.getElementById('bookipEndereco').value = cliente.end || '';
        document.getElementById('bookipEmail').value = cliente.email || '';
        
        // Esconde a lista que foi clicada
        if(idListaParaFechar) {
            document.getElementById(idListaParaFechar).style.display = 'none';
        }
        
        // Feedback Visual (Piscadinha verde em todos os campos preenchidos)
        ['bookipNome', 'bookipCpf', 'bookipTelefone'].forEach(id => {
            const el = document.getElementById(id);
            if(el) {
                el.classList.add('is-valid');
                setTimeout(() => el.classList.remove('is-valid'), 1000);
            }
        });

        // 🏆 Botão (i) VIP no Bookip
        if (typeof window._getNivelVip === 'function' && cliente.cpf) {
            const nivel = window._getNivelVip(cliente.cpf);
            window._vipInfoAtual = { cliente, nivel };
            // Injeta ou atualiza o botão (i) no formulário
            const existente = document.getElementById('bookipVipInfoBtn');
            if (existente) existente.remove();
            if (nivel && nivel.total > 0) {
                const cor = nivel.cor || 'var(--primary-color)';
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.id = 'bookipVipInfoBtn';
                btn.title = 'Informações do cliente';
                btn.style.cssText = `position:absolute;top:8px;right:8px;background:${cor}22;border:1px solid ${cor}55;color:${cor};border-radius:50%;width:28px;height:28px;font-weight:700;font-size:.8rem;cursor:pointer;display:flex;align-items:center;justify-content:center;z-index:10;`;
                btn.innerHTML = 'i';
                btn.onclick = window._mostrarVipBanner;
                // Insere relativo ao campo nome
                const nomeField = document.getElementById('bookipNome');
                if (nomeField) {
                    const parent = nomeField.closest('.col-md-12, .col-md-6, .mb-3') || nomeField.parentElement;
                    parent.style.position = 'relative';
                    parent.appendChild(btn);
                }
            }
        }
    }
};

// ============================================================
// AUTOCOMPLETE PARA O FORMULÁRIO DE BOLETO/CONTRATO
// ============================================================
function ativarAutocompleteBoleto() {
    var campos = [
        { idInput: 'compradorNome', tipo: 'nome' },
        { idInput: 'compradorCpf',  tipo: 'cpf' },
        { idInput: 'compradorTelefone', tipo: 'tel' }
    ];

    campos.forEach(function(campo) {
        var input = document.getElementById(campo.idInput);
        if (!input) return;

        var listaId = 'sug-boleto-' + campo.idInput;
        var listaUl = document.getElementById(listaId);
        if (!listaUl) {
            listaUl = document.createElement('ul');
            listaUl.id = listaId;
            listaUl.className = 'list-group position-absolute w-100 shadow';
            listaUl.style.cssText = 'z-index:9999;display:none;max-height:200px;overflow-y:auto;';
            input.parentNode.style.position = 'relative';
            input.parentNode.appendChild(listaUl);
        }

        input?.addEventListener('input', function(e) {
            var termo = e.target.value.toLowerCase().trim();
            var termoLimpo = termo.replace(/[^a-z0-9]/g, '');
            listaUl.style.display = 'none';
            listaUl.innerHTML = '';
            if (termoLimpo.length < 2) return;

            var cache = window.dbClientsCache || [];
            var encontrados = cache.filter(function(c) {
                var nomeDb = (c.nome || '').toLowerCase();
                var cpfDb = (c.cpf || '').replace(/[^0-9]/g, '');
                var telDb = (c.tel || '').replace(/[^0-9]/g, '');
                if (campo.tipo === 'nome') return nomeDb.includes(termo);
                if (campo.tipo === 'cpf') return cpfDb.includes(termoLimpo);
                if (campo.tipo === 'tel') return telDb.includes(termoLimpo);
                return false;
            });

            if (encontrados.length > 0) {
                listaUl.innerHTML = encontrados.slice(0, 5).map(function(c) {
                    return '<li class="list-group-item list-group-item-action d-flex justify-content-between align-items-center" style="cursor:pointer;" onclick="preencherClienteBoleto(\'' + c.id + '\',\'' + listaId + '\')">' +
                        '<div><strong>' + escapeHtml(c.nome) + '</strong><br><small class="text-secondary">' + (c.cpf || 'S/ CPF') + ' — ' + (c.tel || 'S/ Tel') + '</small></div>' +
                        '<i class="bi bi-box-arrow-in-down-left text-primary"></i></li>';
                }).join('');
                listaUl.style.display = 'block';
            }
        });

        document.addEventListener('click', function(e) {
            if (e.target !== input) listaUl.style.display = 'none';
        });
    });
}

window.preencherClienteBoleto = function(id, idLista) {
    var cliente = (window.dbClientsCache || []).find(function(c) { return c.id === id; });
    if (!cliente) return;
    var set = function(elId, val) { var el = document.getElementById(elId); if (el) el.value = val || ''; };
    set('compradorNome', cliente.nome);
    set('compradorCpf', cliente.cpf);
    set('compradorTelefone', cliente.tel);
    set('compradorEmail', cliente.email);
    set('compradorEndereco', cliente.end);
    if (idLista) { var l = document.getElementById(idLista); if (l) l.style.display = 'none'; }
    // Feedback visual
    ['compradorNome','compradorCpf','compradorTelefone'].forEach(function(fid) {
        var el = document.getElementById(fid);
        if (el) { el.classList.add('is-valid'); setTimeout(function() { el.classList.remove('is-valid'); }, 1200); }
    });
};

// Inicia quando a aba de contrato for aberta
setTimeout(ativarAutocompleteBoleto, 800);


// Conexão com o Banco (Atualiza lista automaticamente - dbClientsCache)
if (typeof db !== 'undefined') {
    const clientsRef = ref(db, 'clientes');
    onValue(clientsRef, (snapshot) => {
        if (snapshot.exists()) {
            const dados = snapshot.val();
            window.dbClientsCache = Object.values(dados);
        } else {
            window.dbClientsCache = [];
        }
        // Se a tela estiver aberta, atualiza visualmente
        const container = document.getElementById('clientsContainer');
        if (container && !container.classList.contains('hidden')) {
            if(typeof renderClientsTable === 'function') renderClientsTable();
        }
    });
}

// ============================================================
// Abre bookip específico — mesmo padrão da busca global
// ============================================================
window._abrirGarantiaDoBanner = function(bookipId) {
    document.getElementById('estrelaOverlay')?.remove();
    document.getElementById('resumoClienteOverlay')?.remove();

    if (typeof window.showMainSection === 'function') window.showMainSection('contract');

    setTimeout(function() {
        // 1. Abre a área de histórico
        if (typeof window.openDocumentsSection === 'function') window.openDocumentsSection('bookip');

        // 2. Ativa o toggle de histórico (igual a busca global faz)
        var t = document.getElementById('bookipModeToggle');
        if (t && !t.checked) { t.checked = true; t.dispatchEvent(new Event('change')); }

        // 3. Polling: espera o accordion renderizar
        var attempts = 0;
        function tryOpen() {
            attempts++;
            // Garante que item está visível na lista
            if (typeof window._bookipNavigateTo === 'function') window._bookipNavigateTo(bookipId);

            var el = document.getElementById('collapse-bk-' + bookipId);
            if (el) {
                // Abre o accordion
                if (window.bootstrap) {
                    bootstrap.Collapse.getOrCreateInstance(el, { toggle: false }).show();
                    el?.addEventListener('shown.bs.collapse', function() {
                        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }, { once: true });
                } else {
                    el.classList.add('show');
                    setTimeout(function() { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 200);
                }
            } else if (attempts < 15) {
                setTimeout(tryOpen, 300);
            }
        }
        setTimeout(tryOpen, 500);
    }, 300);
};


// ============================================================
// 🏆 SISTEMA VIP
// ============================================================
window._getNivelVip = function(cpf) {
    if (!cpf) return null;
    const cpfLimpo = cpf.replace(/\D/g, '');
    if (!cpfLimpo) return null;
    const total = (window._bookipsCache || []).filter(b => (b.cpf||'').replace(/\D/g,'') === cpfLimpo).length;
    if (total >= 15) return { label: '⭐ Extraordinário', cor: '#a78bfa', total, prox: null };
    if (total >= 8)  return { label: '💎 VIP',           cor: '#00e5ff', total, prox: 15 };
    if (total >= 5)  return { label: '🥇 Ouro',          cor: '#ffd700', total, prox: 8 };
    if (total >= 3)  return { label: '🥉 Bronze',        cor: '#cd7f32', total, prox: 5 };
    return { label: null, cor: null, total, prox: 3 };
};
window._nivelVipBadgeHTML = function(cpf) {
    const n = window._getNivelVip(cpf);
    if (!n || !n.label) return '';
    const proxMsg = n.prox ? ` · falta ${n.prox - n.total} p/ subir` : ' · máximo!';
    return `<span style="display:inline-block;background:${n.cor}22;border:1px solid ${n.cor}55;color:${n.cor};border-radius:20px;padding:1px 8px;font-size:.68rem;font-weight:700;vertical-align:middle;">${n.label}${proxMsg}</span>`;
};

// ── Banner VIP ao clicar no (i) do Bookip ──
window._mostrarVipBanner = function() {
    const info = window._vipInfoAtual;
    if (!info) return;
    const { cliente, nivel } = info;
    if (!nivel || !nivel.total) return;
    const cor = nivel.cor || '#ffd700';
    const label = nivel.label || `${nivel.total} compra(s)`;
    const prox = nivel.prox ? `Falta <strong>${nivel.prox - nivel.total}</strong> compra(s) para o próximo nível.` : '🎉 Nível máximo!';
    document.getElementById('vipBannerOverlay')?.remove();
    const ov = document.createElement('div');
    ov.id = 'vipBannerOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:10003;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;padding:24px;';
    ov.innerHTML = `<div style="background:var(--card-bg,#1a1a2e);border-radius:20px;width:100%;max-width:340px;padding:28px 22px;border:1px solid ${cor}44;text-align:center;">
        <div style="font-size:2.8rem;">${nivel.label?.split(' ')[0]||'⭐'}</div>
        <div style="font-size:.72rem;color:${cor};font-weight:700;letter-spacing:2px;text-transform:uppercase;margin:6px 0 10px;">${label}</div>
        <div style="font-size:1.1rem;font-weight:700;color:var(--text-color);margin-bottom:6px;">${cliente.nome}</div>
        <div style="background:${cor}15;border:1px solid ${cor}33;border-radius:12px;padding:12px;margin:14px 0;font-size:.85rem;color:var(--text-color);">
            Já comprou <strong style="color:${cor};font-size:1.2rem;">${nivel.total}x</strong> com você!<br>
            <span style="font-size:.75rem;color:var(--text-secondary);">${prox}</span>
        </div>
        <button onclick="document.getElementById('vipBannerOverlay').remove()" style="width:100%;padding:10px;border:none;border-radius:12px;background:var(--primary-color);color:#000;font-weight:700;cursor:pointer;">Fechar</button>
    </div>`;
    ov?.addEventListener('click', e => { if(e.target===ov) ov.remove(); });
    document.body.appendChild(ov);
};

// ── Ranking top 10 ──
window._renderRankingEstrelas = function() {
    const el = document.getElementById('rankingClientesBody');
    if (!el) return;
    const cache = window._bookipsCache || [];
    const clientes = window.dbClientsCache || [];
    if (!cache.length) { el.innerHTML = '<p class="text-secondary small text-center mb-0">Nenhuma compra ainda.</p>'; return; }
    const contagem = {};
    cache.forEach(b => { const cpf = (b.cpf||'').replace(/\D/g,''); if(cpf) contagem[cpf]=(contagem[cpf]||0)+1; });
    const top = Object.entries(contagem).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([cpf,qtd])=>{
        const c = clientes.find(x=>(x.cpf||'').replace(/\D/g,'')===cpf);
        return { nome: c?.nome||'Cliente', cpf, qtd, id: c?.id||'', nivel: window._getNivelVip(cpf) };
    });
    if (!top.length) { el.innerHTML = '<p class="text-secondary small text-center mb-0">Nenhum dado ainda.</p>'; return; }
    const medalhas = ['🥇','🥈','🥉'];
    el.innerHTML = top.map((t,i) => {
        const badge = t.nivel?.label ? `<span style="background:${t.nivel.cor}22;border:1px solid ${t.nivel.cor}55;color:${t.nivel.cor};border-radius:20px;padding:1px 7px;font-size:.65rem;font-weight:700;">${t.nivel.label}</span>` : '';
        const click = t.id ? `onclick="window.abrirEstrelaCliente('${t.id}',${i})"` : '';
        return `<div ${click} style="display:flex;align-items:center;gap:10px;padding:8px 4px;border-bottom:1px solid var(--glass-border);cursor:${t.id?'pointer':'default'};">
            <span style="font-size:1.2rem;width:28px;text-align:center;">${medalhas[i]||(i+1)+'.'}</span>
            <div style="flex:1;min-width:0;"><div style="font-weight:600;font-size:.85rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${t.nome} ${badge}</div><div style="font-size:.72rem;color:var(--text-secondary);">${t.qtd} compra(s)</div></div>
            ${t.id?'<i class="bi bi-chevron-right" style="color:var(--text-secondary);font-size:.7rem;"></i>':''}
        </div>`;
    }).join('');
};

// ── Banner estrela ao clicar no ranking ──
window.abrirEstrelaCliente = async function(id, posicao) {
    const cliente = (window.dbClientsCache||[]).find(c=>c.id===id);
    if (!cliente) return;
    const bookips = (window._bookipsCache||[]).filter(b=>{
        const cpfB=(b.cpf||'').replace(/\D/g,''), cpfC=(cliente.cpf||'').replace(/\D/g,'');
        const nomeB=(b.nome||'').toLowerCase().trim(), nomeC=(cliente.nome||'').toLowerCase().trim();
        return (cpfB&&cpfC&&cpfB===cpfC)||(nomeB&&nomeC&&nomeB===nomeC);
    }).sort((a,b)=>((b.dataVenda||'')>(a.dataVenda||'')?1:-1));
    const nivel = window._getNivelVip ? window._getNivelVip(cliente.cpf) : null;
    const medalhas=['🥇','🥈','🥉'];
    const medalha=medalhas[posicao]||'⭐';
    const cor=nivel?.cor||'#ffd700';
    const comprasHTML = bookips.slice(0,8).map(b=>{
        const itens=(b.items||b.produtos||[]).map(i=>i.nome||i.name||'').filter(Boolean).join(', ')||'—';
        const data=(b.dataVenda||'').split('-').reverse().join('/')||'---';
        const vend=b.criadoPor?`<span style="background:rgba(var(--primary-color-rgb),.15);color:var(--primary-color);border-radius:6px;padding:1px 6px;font-size:.68rem;font-weight:600;">${b.criadoPor}</span>`:'';
        return `<div onclick="window._abrirGarantiaDoBanner('${b.id}')" style="display:flex;align-items:center;gap:8px;padding:8px 4px;border-bottom:1px solid rgba(255,255,255,.06);cursor:pointer;" onmouseover="this.style.background='rgba(255,255,255,.04)'" onmouseout="this.style.background=''">
            <div style="flex:1;"><div style="font-size:.82rem;font-weight:500;color:var(--text-color);">${itens}</div><div style="display:flex;gap:8px;align-items:center;margin-top:3px;">${vend}<span style="font-size:.72rem;color:var(--text-secondary);">${data}</span></div></div>
            <i class="bi bi-file-earmark-text" style="color:var(--text-secondary);font-size:.85rem;"></i>
        </div>`;
    }).join('');
    document.getElementById('estrelaOverlay')?.remove();
    const ov=document.createElement('div');
    ov.id='estrelaOverlay';
    ov.style.cssText='position:fixed;inset:0;z-index:10002;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;padding:20px;';
    ov.innerHTML=`<div style="background:var(--card-bg,#1a1a2e);border-radius:24px;width:100%;max-width:460px;max-height:90vh;overflow-y:auto;padding:28px 22px;border:1px solid ${cor}44;text-align:center;">
        <div style="font-size:3.5rem;margin-bottom:4px;">${medalha}</div>
        <div style="font-size:.75rem;color:${cor};font-weight:700;letter-spacing:2px;text-transform:uppercase;margin-bottom:8px;">${nivel?.label||'Cliente Fiel'}</div>
        <div style="font-size:1.3rem;font-weight:800;color:var(--text-color);margin-bottom:4px;">${cliente.nome}</div>
        <div style="font-size:.8rem;color:var(--text-secondary);margin-bottom:16px;display:flex;justify-content:center;gap:12px;flex-wrap:wrap;">
            ${cliente.cpf?`<span>📋 ${cliente.cpf}</span>`:''}${cliente.tel?`<span>📱 ${cliente.tel}</span>`:''}${cliente.email?`<span>✉️ ${ctwEmailHtml(cliente.email)}</span>`:''}
        </div>
        <div style="background:${cor}15;border:1px solid ${cor}33;border-radius:14px;padding:12px;margin-bottom:18px;display:flex;justify-content:center;gap:24px;">
            <div><div style="font-size:1.6rem;font-weight:800;color:${cor};">${bookips.length}</div><div style="font-size:.72rem;color:var(--text-secondary);">compras</div></div>
            ${nivel?.prox?`<div><div style="font-size:1.6rem;font-weight:800;color:var(--text-secondary);">${nivel.prox-nivel.total}</div><div style="font-size:.72rem;color:var(--text-secondary);">p/ próx.</div></div>`:'<div><div style="font-size:1.6rem;">🎉</div><div style="font-size:.72rem;color:var(--text-secondary);">máximo</div></div>'}
        </div>
        <div style="text-align:left;"><div style="font-weight:700;font-size:.82rem;color:var(--text-color);margin-bottom:8px;">Histórico de Compras</div>${comprasHTML||'<p style="color:var(--text-secondary);font-size:.78rem;">Sem histórico.</p>'}</div>
        <button onclick="document.getElementById('estrelaOverlay').remove()" style="margin-top:18px;width:100%;padding:12px;border:none;border-radius:14px;background:var(--primary-color);color:#000;font-weight:700;font-size:.9rem;cursor:pointer;">Fechar</button>
    </div>`;
    ov?.addEventListener('click',e=>{if(e.target===ov)ov.remove();});
    document.body.appendChild(ov);
};

// ── Resumo do cliente ──
window.abrirResumoCliente = async function(id) {
    const cliente=(window.dbClientsCache||[]).find(c=>c.id===id);
    if (!cliente) return;
    const bookips=(window._bookipsCache||[]).filter(b=>{
        const cpfB=(b.cpf||'').replace(/\D/g,''),cpfC=(cliente.cpf||'').replace(/\D/g,'');
        const nomeB=(b.nome||'').toLowerCase().trim(),nomeC=(cliente.nome||'').toLowerCase().trim();
        return (cpfB&&cpfC&&cpfB===cpfC)||(nomeB&&nomeC&&nomeB===nomeC);
    }).sort((a,b)=>((b.dataVenda||'')>(a.dataVenda||'')?1:-1));
    const nivel=window._getNivelVip?window._getNivelVip(cliente.cpf):null;
    const nivelHTML=nivel?.label?`<span style="background:${nivel.cor}22;border:1px solid ${nivel.cor}55;color:${nivel.cor};border-radius:20px;padding:2px 10px;font-size:.75rem;font-weight:700;">${nivel.label}</span>`:'';
    const comprasHTML=bookips.length?bookips.slice(0,15).map(b=>{
        const itens=(b.items||b.produtos||[]).map(i=>i.nome||i.name||'').filter(Boolean).join(', ')||'Sem detalhes';
        const data=b.dataVenda||''; const dataFmt=data?data.split('-').reverse().join('/'):'---';
        const tipo=b.type==='recibo'?'🧾':b.type==='situacao'?'📋':'📄';
        const vend=b.criadoPor?`<span style="background:rgba(var(--primary-color-rgb),.15);color:var(--primary-color);border-radius:6px;padding:1px 6px;font-size:.67rem;font-weight:600;margin-left:4px;">${b.criadoPor}</span>`:'';
        return `<div onclick="window._abrirGarantiaDoBanner('${b.id}')" style="display:flex;gap:10px;padding:7px 0;border-bottom:1px solid rgba(255,255,255,.06);cursor:pointer;" onmouseover="this.style.background='rgba(255,255,255,.04)'" onmouseout="this.style.background=''">
            <span style="font-size:1.1rem;">${tipo}</span>
            <div style="flex:1;"><div style="font-size:.82rem;font-weight:600;">${itens}${vend}</div><div style="font-size:.72rem;color:var(--text-secondary);">${dataFmt}</div></div>
            <i class="bi bi-chevron-right" style="color:var(--text-secondary);font-size:.7rem;align-self:center;"></i>
        </div>`;
    }).join(''):'<p style="color:var(--text-secondary);text-align:center;padding:12px;">Nenhuma compra registrada.</p>';
    document.getElementById('resumoClienteOverlay')?.remove();
    const ov=document.createElement('div');
    ov.id='resumoClienteOverlay';
    ov.style.cssText='position:fixed;inset:0;z-index:10002;background:rgba(0,0,0,.8);display:flex;align-items:flex-end;justify-content:center;';
    ov.innerHTML=`<div style="background:var(--card-bg,#1a1a2e);border-radius:20px 20px 0 0;width:100%;max-width:600px;max-height:88vh;overflow-y:auto;padding:20px 18px 36px;border-top:2px solid var(--primary-color);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
            <span style="font-weight:700;font-size:1rem;color:var(--text-color);">👤 Perfil do Cliente</span>
            <button onclick="document.getElementById('resumoClienteOverlay').remove()" style="background:none;border:none;color:var(--text-secondary);font-size:1.3rem;cursor:pointer;">✕</button>
        </div>
        <div style="margin-bottom:14px;">
            <div style="font-size:1.1rem;font-weight:700;color:var(--text-color);">${cliente.nome||'?'} ${nivelHTML}</div>
            <div style="font-size:.8rem;color:var(--text-secondary);margin-top:4px;display:flex;flex-wrap:wrap;gap:10px;">
                ${cliente.cpf?`<span>📋 ${cliente.cpf}</span>`:''}${cliente.tel?`<span>📱 ${cliente.tel}</span>`:''}${cliente.email?`<span>✉️ ${ctwEmailHtml(cliente.email)}</span>`:''}${cliente.end?`<span>📍 ${cliente.end}</span>`:''}
            </div>
            <div style="margin-top:8px;font-size:.8rem;color:var(--text-secondary);">${bookips.length} compra(s) registrada(s)</div>
        </div>
        <div style="font-weight:600;font-size:.85rem;margin-bottom:8px;color:var(--text-color);">Histórico de Compras</div>
        <div>${comprasHTML}</div>
    </div>`;
    ov?.addEventListener('click',e=>{if(e.target===ov)ov.remove();});
    document.body.appendChild(ov);
};

// ============================================================
// 🔍 ZELADOR — hash map O(n), sem travar
// ============================================================
window.abrirZelador = function() {
    const clientes = window.dbClientsCache || [];
    if (clientes.length < 2) { showCustomModal({ message: 'Poucos clientes.' }); return; }
    function normCpf(s)  { return (s||'').replace(/\D/g,''); }
    function normTel(s)  { return (s||'').replace(/\D/g,'').replace(/^0+/,''); }
    function normNome(s) { return (s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z\s]/g,'').trim().split(/\s+/).sort().join(' '); }
    const idParaGrupo = new Map();
    const grupos = [];
    function addGrupo(a, b, motivo) {
        const ga=idParaGrupo.get(a.id), gb=idParaGrupo.get(b.id);
        if (ga!==undefined && gb!==undefined && ga===gb) return;
        if (ga!==undefined && gb!==undefined) {
            const mn=Math.min(ga,gb),mx=Math.max(ga,gb);
            grupos[mn].itens.push(...grupos[mx].itens);
            grupos[mx].itens.forEach(c=>idParaGrupo.set(c.id,mn));
            grupos[mn].motivos=[...new Set([...grupos[mn].motivos,...grupos[mx].motivos,motivo])];
            grupos[mx]=null;
        } else if (ga!==undefined) { grupos[ga].itens.push(b); grupos[ga].motivos=[...new Set([...grupos[ga].motivos,motivo])]; idParaGrupo.set(b.id,ga); }
        else if (gb!==undefined) { grupos[gb].itens.push(a); grupos[gb].motivos=[...new Set([...grupos[gb].motivos,motivo])]; idParaGrupo.set(a.id,gb); }
        else { const idx=grupos.length; grupos.push({itens:[a,b],motivos:[motivo]}); idParaGrupo.set(a.id,idx); idParaGrupo.set(b.id,idx); }
    }
    const porCpf={}, porNome={}, porTel={};
    clientes.forEach(c=>{
        const cpf=normCpf(c.cpf); if(cpf.length===11){if(!porCpf[cpf])porCpf[cpf]=[];porCpf[cpf].push(c);}
        const nome=normNome(c.nome); if(nome.length>=6){if(!porNome[nome])porNome[nome]=[];porNome[nome].push(c);}
        const tel=normTel(c.tel); if(tel.length>=10){if(!porTel[tel])porTel[tel]=[];porTel[tel].push(c);}
    });
    Object.values(porCpf).filter(g=>g.length>1).forEach(g=>{for(let i=1;i<g.length;i++)addGrupo(g[0],g[i],'mesmo CPF');});
    Object.values(porNome).filter(g=>g.length>1).forEach(g=>{for(let i=1;i<g.length;i++)addGrupo(g[0],g[i],'mesmo nome');});
    Object.values(porTel).filter(g=>g.length>1).forEach(g=>{for(let i=1;i<g.length;i++)addGrupo(g[0],g[i],'mesmo telefone');});
    const gv = grupos.filter(g=>g!==null&&g.itens.length>1);

    async function mesclarGrupo(grupo) {
        const melhor=(campo)=>grupo.itens.map(c=>c[campo]||'').sort((a,b)=>b.length-a.length)[0]||'';
        const mesclado={nome:melhor('nome'),cpf:melhor('cpf'),tel:melhor('tel'),end:melhor('end'),email:melhor('email'),dataNascimento:melhor('dataNascimento')};
        const idManter=grupo.itens.map(c=>c.id).sort()[0];
        const idsRem=grupo.itens.map(c=>c.id).filter(id=>id!==idManter);
        try {
            await set(ref(db,`clientes/${idManter}`),{...mesclado,id:idManter});
            for(const id of idsRem) await remove(ref(db,`clientes/${id}`));
            return true;
        } catch(e){console.error('[Zelador]',e);return false;}
    }

    document.getElementById('zeladorOverlay')?.remove();
    const ov=document.createElement('div');
    ov.id='zeladorOverlay';
    ov.style.cssText='position:fixed;inset:0;z-index:1050;background:rgba(0,0,0,.8);display:flex;align-items:flex-end;justify-content:center;';

    function renderZ() {
        let corpo='';
        if (!gv.filter(Boolean).length) {
            corpo='<div style="text-align:center;padding:28px;"><span style="font-size:2.5rem;">✅</span><p style="margin-top:10px;color:var(--text-secondary);">Base limpa!</p></div>';
        } else {
            corpo=`<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;"><p style="margin:0;color:var(--text-secondary);font-size:.83rem;"><strong style="color:var(--primary-color)">${gv.filter(Boolean).length}</strong> duplicata(s) em ${clientes.length} clientes.</p><button onclick="window._zelMesclarTodos()" style="padding:5px 12px;border:none;border-radius:8px;background:var(--primary-color);color:#000;font-weight:700;font-size:.75rem;cursor:pointer;">Mesclar Todos</button></div>`;
            gv.forEach((g,gi)=>{
                if(!g)return;
                const campos=g.itens.map(c=>`<div style="padding:5px 0;border-bottom:1px solid rgba(255,255,255,.06);"><strong>${c.nome||'?'}</strong><div style="font-size:.72rem;color:var(--text-secondary);margin-top:2px;display:flex;flex-wrap:wrap;gap:8px;">${c.cpf?`<span>📋 ${c.cpf}</span>`:''} ${c.tel?`<span>📱 ${c.tel}</span>`:''}</div></div>`).join('');
                corpo+=`<div style="background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:12px;margin-bottom:10px;" id="zelGrupo_${gi}"><div style="font-size:.7rem;color:var(--primary-color);font-weight:700;margin-bottom:6px;">🔗 ${g.motivos.join(' · ')}</div>${campos}<button onclick="window._zelMesclar(${gi})" style="width:100%;margin-top:8px;padding:7px;border:1px solid var(--primary-color);border-radius:8px;background:rgba(var(--primary-color-rgb),.15);color:var(--primary-color);font-weight:700;font-size:.78rem;cursor:pointer;">✂️ Mesclar</button></div>`;
            });
        }
        const p=ov.querySelector('#zelPanel');
        if(p)p.innerHTML=`<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;"><span style="font-weight:700;font-size:1rem;color:var(--text-color);">🔍 Zelador de Dados</span><button onclick="document.getElementById('zeladorOverlay').remove()" style="background:none;border:none;color:var(--text-secondary);font-size:1.3rem;cursor:pointer;">✕</button></div><div style="font-size:.85rem;color:var(--text-color);">${corpo}</div>`;
    }

    ov.innerHTML='<div id="zelPanel" style="background:var(--card-bg,#1a1a2e);border-radius:20px 20px 0 0;width:100%;max-width:600px;max-height:88vh;overflow-y:auto;padding:20px 18px 36px;border-top:2px solid var(--primary-color);"></div>';
    document.body.appendChild(ov);
    renderZ();

    window._zelMesclar=async function(gi){
        const g=gv[gi]; if(!g)return;
        const btn=document.querySelector(`#zelGrupo_${gi} button`); if(btn){btn.disabled=true;btn.textContent='Mesclando...';}
        const ok=await mesclarGrupo(g);
        if(ok){gv[gi]=null;showCustomModal({message:'✅ Mesclado!'});renderZ();}
        else{showCustomModal({message:'❌ Erro.'});if(btn){btn.disabled=false;btn.textContent='✂️ Mesclar';}}
    };
    window._zelMesclarTodos=async function(){
        showCustomModal({message:`Mesclar todos os ${gv.filter(Boolean).length} grupos?`,confirmText:'Sim, mesclar',
            onConfirm:async()=>{
                const results=await Promise.all(gv.map((g,i)=>g?mesclarGrupo(g).then(ok=>{if(ok)gv[i]=null;return ok;}):Promise.resolve(false)));
                const ok=results.filter(Boolean).length;
                showCustomModal({message:`✅ ${ok} grupo(s) mesclado(s)!`});
                setTimeout(()=>document.getElementById('zeladorOverlay')?.remove(),300);
            },onCancel:()=>{}});
    };
};

window.renderClientsTable = function(filterText = '') {
    const tbody = document.getElementById('clientsTableBody');
    const countEl = document.getElementById('totalClientsCount');
    
    if (!tbody) return;

    let lista = window.dbClientsCache || [];

    // 1. Filtra (A busca continua rápida na memória)
    if (filterText) {
        const term = filterText.toLowerCase();
        lista = lista.filter(c => 
            (c.nome && c.nome.toLowerCase().includes(term)) || 
            (c.cpf && c.cpf.includes(term))
        );
    }

    // 2. Ordena
    lista.sort((a, b) => (a.nome || '').localeCompare(b.nome || ''));

    // Atualiza contador (Mostra o total real)
    if (countEl) countEl.innerText = `${lista.length} clientes`;

    // Se vazio
    if (lista.length === 0) {
        tbody.innerHTML = `<tr><td colspan="2" class="text-center py-5"><i class="bi bi-person-x" style="font-size: 2rem; color: var(--text-secondary); opacity: 0.5;"></i><p class="text-secondary mt-2 mb-0 small">Nenhum cliente encontrado.</p></td></tr>`;
        return;
    }

    // === O SEGREDO DA PERFORMANCE AQUI ===
    // Só desenha os primeiros 50 itens para não travar o celular
    const limiteVisual = 50;
    const listaVisivel = lista.slice(0, limiteVisual);
    const temMais = lista.length > limiteVisual;

    // Gera HTML só do que é visível
    let html = listaVisivel.map(c => `
        <tr>
            <td class="ps-2">
                <div style="font-weight: 600; font-size: 1rem;">${c.nome}${window._nivelVipBadgeHTML ? " " + window._nivelVipBadgeHTML(c.cpf) : ""}</div>
                <div style="font-size: 0.85rem; color: var(--text-secondary); margin-top: 3px; display: flex; align-items: center; gap: 8px;">
                    <span><i class="bi bi-card-heading"></i> ${c.cpf || '---'}</span>
                    <span style="opacity: 0.3;">|</span>
                    <span><i class="bi bi-whatsapp"></i> ${c.tel || '---'}</span>
                </div>
            </td>
            <td class="text-end pe-2" style="white-space: nowrap; width: 1px;">
                <div class="d-flex justify-content-end gap-2">
                    <button class="client-action-btn" onclick="window.abrirResumoCliente('${c.id}')" title="Ver Resumo" style="background:rgba(var(--primary-color-rgb),.15);color:var(--primary-color);border:1px solid rgba(var(--primary-color-rgb),.3);border-radius:8px;padding:5px 8px;"><i class="bi bi-person-lines-fill"></i></button>
                    <button class="client-action-btn" onclick="window.abrirResumoCliente('${c.id}')" title="Resumo" style="background:rgba(var(--primary-color-rgb),.15);color:var(--primary-color);border:1px solid rgba(var(--primary-color-rgb),.3);border-radius:8px;padding:5px 8px;"><i class="bi bi-person-lines-fill"></i></button>
                    <button class="client-action-btn btn-edit-theme" onclick="editarCliente('${c.id}')" title="Editar"><i class="bi bi-pencil-fill"></i></button>
                    <button class="client-action-btn btn-delete-theme" onclick="excluirCliente('${c.id}')" title="Excluir"><i class="bi bi-trash-fill"></i></button>
                </div>
            </td>
        </tr>
    `).join('');

    // Se tiver mais de 50, adiciona um aviso no final da tabela
    if (temMais) {
        html += `
        <tr>
            <td colspan="2" class="text-center py-3 text-secondary" style="font-size: 0.85rem; border: none;">
                <i class="bi bi-info-circle"></i> Exibindo os primeiros ${limiteVisual} resultados. <br>
                <strong>Use a busca para encontrar o resto.</strong>
            </td>
        </tr>`;
    }

    tbody.innerHTML = html;
};

// 4. Ações: Excluir e Editar
window.excluirCliente = function(id) {
    showCustomModal({
        message: "Apagar este cliente?",
        confirmText: "Apagar",
        onConfirm: async () => {
            try { await remove(ref(db, `clientes/${id}`)); showCustomModal({ message: "Apagado!" }); } 
            catch (e) { showCustomModal({ message: "Erro: " + e.message }); }
        },
        onCancel: () => {}
    });
};

window.editarCliente = function(id) {
    const cliente = window.dbClientsCache.find(c => c.id === id);
    if (!cliente) return;
    document.getElementById('editClientId').value = cliente.id;
    document.getElementById('editClientName').value = cliente.nome || '';
    document.getElementById('editClientCpf').value = cliente.cpf || '';
    document.getElementById('editClientTel').value = cliente.tel || '';
    document.getElementById('editClientAddress').value = cliente.end || '';
    document.getElementById('editClientEmail').value = cliente.email || '';
    const editBirthEl = document.getElementById('editClientBirthdate');
    if (editBirthEl) {
        editBirthEl.value = cliente.dataNascimento || '';
        if (typeof window._bdSetValor === 'function')
            window._bdSetValor('editClientBirthdate','editClientBirthdateBtn','editClientBirthdateLabel', cliente.dataNascimento || '');
    }
    // Popular select com perfis reais — múltiplos fallbacks
    const atribEl = document.getElementById('editClientAtribuido');
    if (atribEl) {
        const valorAtual = cliente.atribuidoA || '';

        // Fonte 1: teamProfilesList (Firebase/cache)
        // Fonte 2: cache_equipe_local no localStorage
        // Fonte 3: pelo menos o usuário atual
        let perfis = Object.values(window.teamProfilesList || {}).map(p => p.name).filter(Boolean);
        if (!perfis.length) {
            try {
                const cacheRaw = localStorage.getItem('cache_equipe_local');
                if (cacheRaw) {
                    const cacheData = JSON.parse(cacheRaw);
                    perfis = Object.values(cacheData).map(p => p.name).filter(Boolean);
                    // Atualiza teamProfilesList enquanto estamos aqui
                    window.teamProfilesList = cacheData;
                }
            } catch(e) {}
        }
        if (!perfis.length) {
            // Fallback final: usuário atual
            const current = window.currentUserProfile || localStorage.getItem('ctwUserProfile') || '';
            if (current) perfis = [current];
        }
        perfis.sort();

        atribEl.innerHTML = '<option value="">— Nenhum (notifica todos) —</option>'
            + perfis.map(n => `<option value="${n}"${n === valorAtual ? ' selected' : ''}>${n}</option>`).join('');

        // Valor legado não encontrado na lista
        if (valorAtual && !perfis.includes(valorAtual)) {
            atribEl.innerHTML += `<option value="${valorAtual}" selected>${valorAtual} ⚠️</option>`;
        }
    }
    document.getElementById('editClientModalOverlay').classList.add('active');
};

// 5. ATIVAÇÃO DOS BOTÕES (COM PROTEÇÃO DE ESCOPO {})
// O uso de { } evita o erro "Identifier already declared"
{
    // Botão Fechar Modal
    const btnClose = document.getElementById('closeEditClientModal');
    if (btnClose) {
        const newBtn = btnClose.cloneNode(true);
        btnClose.parentNode.replaceChild(newBtn, btnClose);
        newBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById('editClientModalOverlay').classList.remove('active');
        });
    }

    // Botão Salvar Edição
    const form = document.getElementById('formEditClient');
    if (form) {
        const newForm = form.cloneNode(true);
        form.parentNode.replaceChild(newForm, form);
        newForm?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = document.getElementById('editClientId').value;
            const btn = newForm.querySelector('button[type="submit"]');
            const txt = btn.innerHTML;
            btn.innerHTML = 'Salvando...'; btn.disabled = true;

            const novosDados = {
                id: id, 
                nome: document.getElementById('editClientName').value,
                cpf: document.getElementById('editClientCpf').value,
                tel: document.getElementById('editClientTel').value,
                end: document.getElementById('editClientAddress').value,
                email: document.getElementById('editClientEmail').value,
                dataNascimento: (document.getElementById('editClientBirthdate')?.value) || '',
                atribuidoA: document.getElementById('editClientAtribuido')?.value || '',
                ultimoCompra: new Date().toISOString()
            };

            try {
                await update(ref(db, `clientes/${id}`), novosDados);
                showCustomModal({ message: "Atualizado!" });
                document.getElementById('editClientModalOverlay').classList.remove('active');
            } catch (err) { showCustomModal({ message: "Erro: " + err.message }); } 
            finally { btn.innerHTML = txt; btn.disabled = false; }
        });
    }
}

// 6. LÓGICA DE IMPORTAÇÃO CSV (PROTEGIDA)
{
    const btnImport = document.getElementById('btnImportClients');
    const fileInput = document.getElementById('csvFileInput');

    if (btnImport && fileInput) {
        // Limpa listeners antigos
        const newBtn = btnImport.cloneNode(true);
        btnImport.parentNode.replaceChild(newBtn, btnImport);
        
        newBtn?.addEventListener('click', () => {
            fileInput.value = ''; 
            fileInput.click();
        });

        fileInput.onchange = (e) => {
            const file = e.target.files[0];
            if (file) {
                const reader = new FileReader();
                reader.onload = (evt) => processarCSV(evt.target.result);
                reader.readAsText(file);
            }
        };
    }

    async function processarCSV(csvText) {
        const linhas = csvText.split('\n');
        // Remove cabeçalho e linhas vazias
        const dados = linhas.slice(1).filter(l => l.trim() !== '');
        
        if (dados.length === 0) {
            showCustomModal({ message: "Arquivo vazio." });
            return;
        }

        // Detecta separador (; ou ,)
        const sep = dados[0].includes(';') ? ';' : ',';
        const updates = {};
        let count = 0;

        showCustomModal({ message: `Processando ${dados.length} linhas...` });

        dados.forEach(linha => {
            const cols = linha.split(sep);
            // Mapeamento: 0=Name, 1=Email, 2=Phone, 3=Tax(CPF), 4=Address
            if (cols.length >= 4) {
                const clean = (t) => t ? t.replace(/["\r]/g, '').trim() : '';
                
                const nome = clean(cols[0]);
                const email = clean(cols[1]);
                let tel = clean(cols[2]).replace(/\D/g, ''); // Limpa tel
                const cpfOrig = clean(cols[3]);
                const end = clean(cols[4]);

                if (nome) {
                    // Cria ID: Se tiver CPF válido (>5 dígitos), usa ele. Senão Nome+Tel
                    const cpfLimpo = cpfOrig.replace(/\D/g, '');
                    let id = (cpfLimpo.length > 5) ? cpfLimpo : `${nome.toLowerCase().replace(/[^a-z0-9]/g, '')}_${tel}`;

                    if (id) {
                        updates[`clientes/${id}`] = {
                            id: id, nome: nome, email: email, tel: tel, cpf: cpfOrig, end: end,
                            origem: 'CSV', ultimoCompra: new Date().toISOString()
                        };
                        count++;
                    }
                }
            }
        });

        if (count > 0) {
            try {
                await update(ref(db), updates);
                showCustomModal({ message: `${count} clientes importados!` });
            } catch (e) { showCustomModal({ message: "Erro: " + e.message }); }
        } else {
            showCustomModal({ message: "Nenhum dado válido." });
        }
    }
}


// ============================================================

















// LÓGICA DOS ATALHOS (INTELIGENTE E EXCLUSIVA)
// ============================================================
const setupProductTags = () => {
    const btnNovo = document.getElementById('tagAddNovo');
    const btnSemi = document.getElementById('tagAddSeminovo');
    const inputNome = document.getElementById('bookipProdNomeTemp');

    const suffixNovo = ' - Novo / Lacrado';
    const suffixSemi = ' - Seminovo';

    // Função que atualiza as cores dos botões
    const updateVisuals = () => {
        const val = inputNome.value;
        
        // Se tiver o texto Novo, acende o botão Novo
        if (val.includes(suffixNovo)) {
            btnNovo.classList.add('active');
            btnNovo.innerHTML = '<i class="bi bi-check"></i> Novo / Lacrado'; // Adiciona check
        } else {
            btnNovo.classList.remove('active');
            btnNovo.innerHTML = '+ Novo / Lacrado';
        }

        // Se tiver o texto Seminovo, acende o botão Seminovo
        if (val.includes(suffixSemi)) {
            btnSemi.classList.add('active');
            btnSemi.innerHTML = '<i class="bi bi-check"></i> Seminovo'; // Adiciona check
        } else {
            btnSemi.classList.remove('active');
            btnSemi.innerHTML = '+ Seminovo';
        }
    };

    // Ação ao clicar no NOVO
    if (btnNovo && inputNome) {
        btnNovo?.addEventListener('click', () => {
            let text = inputNome.value;
            // 1. Remove SEMINOVO se existir (limpa o rival)
            text = text.replace(suffixSemi, '');
            
            // 2. Se já tem NOVO, remove (desmarca). Se não tem, adiciona.
            if (text.includes(suffixNovo)) {
                text = text.replace(suffixNovo, '');
            } else {
                text += suffixNovo;
            }
            
            inputNome.value = text;
            updateVisuals();
        });
    }

    // Ação ao clicar no SEMINOVO
    if (btnSemi && inputNome) {
        btnSemi?.addEventListener('click', () => {
            let text = inputNome.value;
            // 1. Remove NOVO se existir (limpa o rival)
            text = text.replace(suffixNovo, '');

            // 2. Se já tem SEMINOVO, remove (desmarca). Se não tem, adiciona.
            if (text.includes(suffixSemi)) {
                text = text.replace(suffixSemi, '');
            } else {
                text += suffixSemi;
            }

            inputNome.value = text;
            updateVisuals();
        });
    }
    
    // Ouve se o usuário digitar manualmente para atualizar os botões
    if(inputNome) {
        inputNome?.addEventListener('input', updateVisuals);
    }
};
// Inicia a função
setupProductTags();


    // ============================================================
    // NOVA LÓGICA: SUB-MENU DE DOCUMENTOS
    // ============================================================

    // ============================================================
    // CÓDIGO NOVO: SUB-MENU DE DOCUMENTOS
    // ============================================================

    // 1. Função que troca as telas (Menu -> Contrato -> Garantia)
    window.openDocumentsSection = function(subSectionId, modoDoc) {
        const areaContrato = document.getElementById('areaContratoWrapper');
        const areaBookip = document.getElementById('areaBookipWrapper');
        const paiScroll = document.getElementById('contractContainer');

        // Esconde tudo (adiciona hidden E zera style)
        [areaContrato, areaBookip].forEach(el => {
            if (el) { el.classList.add('hidden'); el.style.display = ''; }
        });

        // Pílula da aba aberta (Garantia, Contrato ou Orçamento)
        const abaAtiva = subSectionId === 'contrato' ? 'openContratoView'
            : (subSectionId === 'bookip' && modoDoc === 'orcamento') ? 'openOrcamentoView' : 'openBookipView';
        ctwEntrarSubAba(subSectionId === 'contrato' ? areaContrato : areaBookip,
            ['openBookipView', 'openContratoView', 'openOrcamentoView'].indexOf(abaAtiva), 'docs');
        document.querySelectorAll('#docsPills .ui-pill').forEach(p => {
            p.classList.toggle('on', p.id === abaAtiva);
            p.setAttribute('aria-pressed', p.id === abaAtiva ? 'true' : 'false');
        });

        if (subSectionId === 'contrato') {
            if (areaContrato) {
                areaContrato.classList.remove('hidden');
                // FIX: a classe .container (usada por esta tela) é definida
                // como display:flex — usar 'block' aqui sobrescrevia isso
                // via inline style, quebrando o layout flex esperado pela
                // CSS (e o cálculo de altura/overflow que depende dele).
                areaContrato.style.display = 'flex';
                // Esta tela é o viewport rolável dentro do wrapper de Documentos.
                areaContrato.style.height = '100%';
                areaContrato.style.overflowY = 'auto';
                // Pré-carrega as libs de PDF em background para que o share funcione na hora H
                garantirPdfLibs({ soContrato: true }).catch(() => {});
                Promise.resolve(ctwOferecerContratoPendente()).then(() => ctwOferecerRascunhoContrato());
            }
        } 
        else if (subSectionId === 'bookip') {
            // Sem modo explícito (deep links do banner VIP, busca, favoritos) = Garantia.
            ctwTrocarModoDoc(modoDoc);
            if (areaBookip) {
                areaBookip.classList.remove('hidden');
                // FIX: mesmo motivo do Contrato acima — .container é
                // display:flex, 'block' quebrava o layout e o scroll.
                areaBookip.style.display = 'flex';
                // A área da Garantia é o viewport rolável. O pai fica
                // estático para não criar duas áreas de scroll aninhadas.
                areaBookip.style.height = '100%';
                areaBookip.style.overflowY = 'auto';
            }
        }

        // FIX SCROLL: bug conhecido de WebView Android — ao trocar um
        // elemento de display:none para visível via JS, a altura rolável
        // do PAI (#contractContainer, que tem overflow-y:auto) às vezes
        // não é recalculada automaticamente até acontecer um "reflow"
        // forçado. Ler offsetHeight força o navegador a recalcular layout
        // agora; resetar scrollTop garante que a tela abre do topo, sem
        // ficar "presa" numa posição de rolagem antiga de outra tela.
        if (paiScroll) {
            void paiScroll.offsetHeight; // força o reflow
            paiScroll.scrollTop = 0;
        }
    };

    // 2. Faz os botões clicarem de verdade
    
    // Botão Voltar (Seta) -> Vai para o Início
    const btnBackDoc = document.getElementById('backFromDocs');
    if (btnBackDoc) {
        btnBackDoc.onclick = function() { showMainSection('main'); };
    }

    // Botão "Contrato de Venda"
    const btnOpenContrato = document.getElementById('openContratoView');
    if (btnOpenContrato) {
        btnOpenContrato.onclick = function() { window.openDocumentsSection('contrato'); };
    }

    // ============================================================
    // CONTROLES DE NAVEGAÇÃO (GARANTIA E CONTRATO) - VERSÃO FINAL
    // ============================================================

    // 1. Botão "Garantia (Bookip)"
    const btnOpenBookip = document.getElementById('openBookipView');
    if (btnOpenBookip) {
        btnOpenBookip.onclick = function() { 
            console.log("Abrindo Garantia (Modo Inteligente)...");

            // Se estava no Orçamento, volta ao modo Garantia ANTES de mexer em abas/formulário
            ctwTrocarModoDoc('garantia');

            // --- A. CONFIGURAÇÃO VISUAL (Que estava no código antigo) ---
            window.isSimpleReceiptMode = false;
            window.currentEditingBookipId = null;
            
            const txtNovo = document.getElementById('txtToggleNovo');
            if (txtNovo) txtNovo.innerHTML = '<i class="bi bi-plus-lg"></i> Nova Garantia';

            // Mostra busca e esconde toggle de recibo simples
            const toggleSimples = document.getElementById('toggleModoInputContainer');
            if (toggleSimples) toggleSimples.style.display = 'none'; 
            
            const buscaContainer = document.querySelector('#camposProduto .search-wrapper');
            if (buscaContainer) buscaContainer.classList.remove('hidden'); 

            // Reseta a aba para "Novo" (sem apagar dados)
            const tabToggle = document.getElementById('bookipModeToggle');
            if(tabToggle && tabToggle.checked) {
                tabToggle.checked = false; 
                tabToggle.dispatchEvent(new Event('change'));
            }

            // --- B. ABRE A TELA ---
            window.openDocumentsSection('bookip'); 
            
            // --- C. VERIFICA O RASCUNHO (Com atraso seguro) ---
            setTimeout(() => {
                if(typeof checarRascunhoAoAbrir === 'function') {
                    checarRascunhoAoAbrir();
                } else {
                    // Fallback: Se não tiver rascunho pra checar, ativa o monitoramento agora
                    if(typeof ativarSalvamentoAutomatico === 'function') window.ativarSalvamentoAutomatico();
                }
            }, 300);
        };
    }

    // 1b. Botão "Orçamento" — mesma tela da Garantia, em modo Orçamento
    const btnOpenOrcamento = document.getElementById('openOrcamentoView');
    if (btnOpenOrcamento) {
        btnOpenOrcamento.onclick = function() {
            ctwTrocarModoDoc('orcamento');        // troca coleção/títulos/validade e limpa o formulário se vinha da Garantia
            window.isSimpleReceiptMode = false;
            window.currentEditingBookipId = null;

            const toggleSimples = document.getElementById('toggleModoInputContainer');
            if (toggleSimples) toggleSimples.style.display = 'none';
            document.querySelector('#camposProduto .search-wrapper')?.classList.remove('hidden');

            // Abre em "Novo" (sem apagar o que já está sendo digitado neste modo)
            const tabToggle = document.getElementById('bookipModeToggle');
            if (tabToggle && tabToggle.checked) {
                tabToggle.checked = false;
                tabToggle.dispatchEvent(new Event('change'));
            }

            window.openDocumentsSection('bookip', 'orcamento');

            setTimeout(() => {
                if (typeof checarRascunhoAoAbrir === 'function') checarRascunhoAoAbrir();
                else if (typeof ativarSalvamentoAutomatico === 'function') window.ativarSalvamentoAutomatico();
            }, 300);
        };
    }

// 2. FUNÇÃO IMPRIMIR
// ============================================================
function printBookip(dados) {
    try {
        if (!dados) { alert("Erro: Sem dados."); return; }
        const htmlRecibo = getReciboHTML(dados);
        const preview = document.getElementById('bookipPreview');
        if(preview) {
            preview.innerHTML = htmlRecibo;
            document.body.classList.add('print-bookip');
            
            // Delay maior para garantir que imagens carreguem antes de imprimir
            setTimeout(() => { 
                window.print(); 
                setTimeout(() => document.body.classList.remove('print-bookip'), 1500); 
            }, 600);
        }
    } catch (e) { alert("Erro: " + e.message); document.body.classList.remove('print-bookip'); }
}


// Cancela edição de boleto sem perder dados
window.cancelarEdicaoBoleto = function() {
    const hiddenIdEl = document.getElementById('editingBoletoId');
    if (hiddenIdEl) hiddenIdEl.value = '';
    window.currentEditingBoletoId = null;
    const btn = document.getElementById('btnImprimir');
    if (btn) {
        btn.innerHTML = '<i class="bi bi-printer"></i> Imprimir e Salvar';
        btn.classList.remove('btn-warning');
        btn.classList.add('btn-primary');
    }
    const banner = document.getElementById('editingBannerBoleto');
    if (banner) banner.style.display = 'none';
};

// GERADOR DE PDF (DESIGN VERDE + CORREÇÃO DE QUEBRA)
// ============================================================
function getReciboHTML(dados) {
    // 1. VERIFICAÇÕES DE MODO (RECIBO vs GARANTIA vs SITUAÇÃO)
    const isSimple = (window.isSimpleReceiptMode === true);
    const isOrc = (dados.type === 'orcamento');
    const isSituation = !isOrc && ((dados.type === 'situacao') || (dados.items && dados.items[0] && dados.items[0].isSituation));

    // 2. CONFIGURAÇÕES (Design Mantido)
    const settings = (typeof receiptSettings !== 'undefined' && receiptSettings) ? receiptSettings : {};
    const headerHtml = (settings.header || "WORKCELL TECNOLOGIA").replace(/\n/g, '<br>');
    const rawTerms = (settings.terms || "Garantia legal de 90 dias.");
    
    // CORREÇÃO: Adicionado 'page-break-inside: avoid' em cada linha dos termos
    const termsHtml = rawTerms.split('\n').map(line => {
    if(!line || line.trim() === '') return '<div style="height: 5px;"></div>'; 
    // 👇 ADICIONADO class="no-break" AQUI
    return `<div class="no-break" style="margin-bottom: 3px; text-align: justify; page-break-inside: avoid;">${line}</div>`;
}).join('');

    
    const logoUrl = settings.logoBase64 || "https://i.imgur.com/H6BjyBS.png"; 
    const signatureUrl = settings.signatureBase64 || "https://i.imgur.com/Bh3fVLM.jpeg";

    // 3. DATAS
    let hoje, dataCompra;
    if (dados.dataVenda) {
        try {
            const partes = dados.dataVenda.split('-');
            hoje = new Date(partes[0], partes[1] - 1, partes[2]);
            dataCompra = `${partes[2]}/${partes[1]}/${partes[0]}`;
        } catch (e) { hoje = new Date(); dataCompra = hoje.toLocaleDateString('pt-BR'); }
    } else {
        hoje = dados.criadoEm ? new Date(dados.criadoEm) : new Date();
        dataCompra = hoje.toLocaleDateString('pt-BR');
    }

    // 4. GARANTIA
    const dias = parseInt(dados.diasGarantia) || 0;
    let dataVencimento = "S/ Garantia";
    let txtGarantia = "Sem Garantia";
    
    if (dias > 0) {
        const validade = new Date(hoje);
        validade.setDate(hoje.getDate() + dias);
        dataVencimento = validade.toLocaleDateString('pt-BR');
        if (dias === 365) txtGarantia = "1 Ano";
        else if (dias === 180) txtGarantia = "6 Meses";
        else if (dias === 30) txtGarantia = "30 Dias";
        else txtGarantia = `${dias} Dias`;
    }
    const docNum = ctwNumDocFmt(dados);

    // 4b. ORÇAMENTO: validade no lugar da garantia
    let txtValidade = '', dataValidade = '';
    if (isOrc) {
        const v = ctwValidadeOrcamento(dados);
        txtValidade = v.dias === 1 ? '1 Dia' : `${v.dias} Dias`;
        dataValidade = ctwFmtData(v.ate);
    }

    // 5. LÓGICA DA TABELA
    let tableHeaderHTML = '';
    let tableBodyHTML = '';
    let totalGeral = 0;

    if (isSituation) {
        const relato = (dados.items && dados.items[0]) ? dados.items[0].nome : "Sem relato.";
        tableHeaderHTML = `<th style="padding: 8px; text-align: left; color: #ffffff !important; font-size: 10pt; font-weight: bold;">Situação Ocorrida:</th>`;
        tableBodyHTML = `<tr><td style="padding: 15px; border-bottom: 1px solid #eee; font-size: 10pt; text-align: justify; line-height: 1.5;">${relato.replace(/\n/g, '<br>')}</td></tr>`;
    } else {
        let lista = (dados.items && Array.isArray(dados.items)) ? dados.items : [];
        totalGeral = lista.reduce((acc, i) => acc + (parseFloat(i.valor||0) * (parseInt(i.qtd)||1)), 0);
        tableHeaderHTML = `
            <th style="padding: 8px; text-align: left; color: #ffffff !important; font-size: 10pt; font-weight: bold;">Item</th>
            <th style="padding: 8px; text-align: center; color: #ffffff !important; font-size: 10pt; font-weight: bold;">Qtd</th>
            <th style="padding: 8px; text-align: right; color: #ffffff !important; font-size: 10pt; font-weight: bold;">Unit</th>
            <th style="padding: 8px; text-align: right; color: #ffffff !important; font-size: 10pt; font-weight: bold;">Total</th>`;


        tableBodyHTML = lista.map(item => `
<tr class="no-break" style="page-break-inside: avoid;">

                <td style="padding: 8px; border-bottom: 1px solid #eee; font-size: 10pt;">



                    <strong>${item.nome}</strong><br><span style="color:#666; font-size:8.5pt;">${item.cor||''} ${item.obs||''}</span>
                </td>
                <td style="padding: 8px; border-bottom: 1px solid #eee; text-align: center;">${item.qtd}</td>
                <td style="padding: 8px; border-bottom: 1px solid #eee; text-align: right;">R$ ${parseFloat(item.valor).toLocaleString('pt-BR', {minimumFractionDigits: 2})}</td>
                <td style="padding: 8px; border-bottom: 1px solid #eee; text-align: right;">R$ ${(item.valor * item.qtd).toLocaleString('pt-BR', {minimumFractionDigits: 2})}</td>
            </tr>`).join('');
    }

    const tituloLinha1 = isOrc ? "Proposta de" : (isSituation ? "RELATÓRIO DE" : (isSimple ? "RECIBO DE" : "Comprovante de"));
    const tituloLinha2 = isOrc ? "Orçamento" : (isSituation ? "SITUAÇÃO" : (isSimple ? "VENDA / PEDIDO" : "compra / Garantia"));
    
    const showTotal = !isSituation;
    const showGarantiaRow = !isSituation && !isOrc;
    const showVenceRow = !isSituation && !isSimple && !isOrc;

    // CORREÇÃO: FONTE SEGURA E SEM JUSTIFICAR (RESOLVE O AMONTOADO E O CORTE)
    // Orçamento: sem termos de garantia — só o aviso de que não é comprovante de compra e até quando vale.
    const sectionOrcamento = isOrc ? `
        <div style="margin-top: 15px; border-top: 1px solid #000; padding-top: 10px; font-family: Arial, Helvetica, sans-serif; font-size: 9pt; color: #000; line-height: 1.5;">
            Este documento é um <strong>orçamento</strong> e não vale como comprovante de compra. Valores e disponibilidade dos itens são válidos até <strong>${dataValidade}</strong>; depois dessa data podem ser alterados sem aviso.
        </div>` : "";

    const sectionTermos = (isSimple || isSituation || isOrc) ? "" : `
        <style>
            .termos-wrapper {
                page-break-inside: avoid;
                margin-top: 15px;
                border-top: 1px solid #000;
                padding-top: 10px;
                background-color: #fff; /* Garante fundo limpo */
            }

            .termos-texto {
                /* 1. USE FONTE DE SISTEMA (Métricas perfeitas, sem cortes) */
                font-family: Arial, Helvetica, sans-serif !important;
                font-size: 9pt !important;
                color: #000 !important;
                
                /* 2. O SEGREDO DO "AMONTOADO": NUNCA JUSTIFICAR EM HTML2CANVAS */
                text-align: left !important; 
                
                /* 3. O SEGREDO DO CORTE: Altura generosa */
                line-height: 1.5 !important; 
                
                /* 4. GARANTIA EXTRA: Um leve respiro entre as letras */
                letter-spacing: 0.3px !important;
                
                /* Reseta qualquer renderização exótica */
                font-variant-ligatures: none !important;
                text-rendering: auto !important;
                display: block !important;
                width: 100% !important;
            }
        </style>

        <div class="termos-wrapper">
            <div style="margin-bottom: 8px;">
                <strong style="font-size: 10pt; text-transform: uppercase; font-family: Arial, sans-serif;">Termos de Garantia</strong>
            </div>
            <div class="termos-texto">
                ${termsHtml}
            </div>
        </div>`;



    return `
        <div style="font-family: 'Segoe UI',






Arial, sans-serif; color: #000; background: #fff; padding: 20px 30px; width: 750px; margin: 0 auto; box-sizing: border-box;">
            <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                <tr>
                    <td style="width: 30%; vertical-align: top;"><img src="${logoUrl}" style="width: 160px; height: auto; object-fit: contain;"></td>
                    <td style="width: 70%; text-align: right; vertical-align: top; font-size: 9pt; color: #444;">
                        <div style="font-size: 20pt; color: #000; line-height: 1.1;">${tituloLinha1}</div>
                        <div style="font-size: 20pt; font-weight: bold; color: #000; margin-bottom: 8px; line-height: 1.1;">${tituloLinha2}</div>
                        ${headerHtml}
                    </td>
                </tr>
            </table>

            <table style="width: 100%; border-top: 1px solid #ccc; margin-bottom: 20px; border-collapse: collapse;">
                <tr>
                    <td style="width: 60%; vertical-align: top; padding-top: 15px; padding-right: 15px;">
                        <div style="font-size: 11pt; font-weight: bold; margin-bottom: 5px;">${dados.nome}</div>
                        <div style="font-size: 10pt; line-height: 1.4;">
                            <strong>CPF:</strong> ${dados.cpf || 'Não inf.'}<br>
                            <strong>Número:</strong> ${dados.tel || 'Não inf.'}<br>
                            <strong>E-mail:</strong> ${dados.email || 'Não inf.'}<br>
                            <strong>Endereço:</strong> ${dados.end || 'Não inf.'}
                        </div>
                    </td>
                    <td style="width: 40%; vertical-align: top; padding-top: 15px; text-align: right;">
                        <table style="width: auto; border-collapse: collapse; font-size: 10pt; float: right;">
                            <tr><td style="text-align: right; font-weight: bold; padding-bottom:4px;">Doc Nº:</td><td style="padding-left:10px; padding-bottom:4px;">${docNum}</td></tr>
                            <tr><td style="text-align: right; padding-bottom:4px;">Data:</td><td style="padding-left:10px; padding-bottom:4px;">${dataCompra}</td></tr>
                            ${showGarantiaRow ? `<tr><td style="text-align: right; padding-bottom:4px;">Garantia:</td><td style="padding-left:10px; padding-bottom:4px;">${txtGarantia}</td></tr>` : ''}
                            ${isOrc ? `<tr><td style="text-align: right; padding-bottom:4px;">Validade:</td><td style="padding-left:10px; padding-bottom:4px;">${txtValidade}</td></tr>
                            <tr><td style="text-align: right; padding-bottom:4px;">Válido até:</td><td style="padding-left:10px; padding-bottom:4px;">${dataValidade}</td></tr>` : ''}
                            ${showVenceRow ? `<tr><td style="text-align: right; padding-left:10px; padding-bottom:4px;">Vence:</td><td style="padding-left:10px; padding-bottom:4px;">${dataVencimento}</td></tr>` : ''}
                        </table>
                    </td>
                </tr>
            </table>

            <table style="width: 100%; border-collapse: collapse; margin-bottom: 5px;">
                <thead>
                    <tr style="background-color: #6da037 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact;">
                        ${tableHeaderHTML}
                    </tr>
                </thead>
                <tbody>${tableBodyHTML}</tbody>
            </table>

            ${showTotal ? `
            <div style="margin-top: 10px; margin-bottom: 25px; border-top: 1px solid #eee; padding-top: 10px;">
                <table style="width: 100%; border-collapse: collapse;">
                    <tr>
                        <td style="text-align: left; vertical-align: middle; font-size: 10pt; color: #444;">
                            ${isOrc
                                ? (dados.pagamento ? `<strong>Formas de pagamento aceitas:</strong> <span style="color: #000; font-weight: 500;">${dados.pagamento}</span>` : '')
                                : `<strong>Forma de Pagamento:</strong> <span style="color: #000; font-weight: 500;">${dados.pagamento || 'Não informado'}</span>`}
                        </td>
                        
                        <td style="text-align: right; vertical-align: middle;">
                            <div style="display: inline-block; background-color: #f2f2f2; padding: 10px 20px; font-size: 12pt; font-weight: bold; border-radius: 4px;">
                                Total: <span style="color: #2e7d32;">R$ ${totalGeral.toLocaleString('pt-BR', {minimumFractionDigits: 2})}</span>
                            </div>
                        </td>
                    </tr>
                </table>
            </div>` : '<div style="height:30px;"></div>'}

            ${sectionTermos}
            ${sectionOrcamento}

            <div style="width: 100%; text-align: right; margin-top: 40px; page-break-inside: avoid;">
                <img src="${signatureUrl}" style="width: 200px; height: auto; display: inline-block;">
            </div>
        </div>
    `;
}


// Monta o PDF do documento (captura em alta resolução, paginada em A4) e devolve { worker, nomeFinalArquivo }.
// aoProgresso(0–100) avisa em que ponto está (a Garantia detalhada usa isso para mostrar o documento aparecendo).
async function ctwRenderizarPdf(dados, aoProgresso) {
    const prog = typeof aoProgresso === 'function' ? aoProgresso : () => {};
    await garantirPdfLibs();
    prog(10);
    try {
        // PRE-AQUECE POPPINS (evita letras emboladas com font-display:swap)
        const _fw = document.createElement('div');
        _fw.style.cssText = 'position:fixed;top:0;left:0;opacity:0.01;pointer-events:none;z-index:99999;font-family:Poppins,sans-serif;';
        _fw.innerHTML = '<b style="font-weight:300">.</b><b style="font-weight:400">.</b><b style="font-weight:600">.</b><b style="font-weight:700">.</b>';
        document.body.appendChild(_fw);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        document.body.removeChild(_fw);

        prog(25);
        // --- A. MONTA O HTML ESCONDIDO ---
        const containerTemp = document.createElement('div');
        // Mantém fixo em 794px (A4) e fora da tela
        containerTemp.style.cssText = "position: fixed; top: 0; left: -9999px; width: 794px; background: white; z-index: -100;";
        
        if (typeof getReciboHTML === 'function') {
            containerTemp.innerHTML = getReciboHTML(dados);
            
            // CSS para garantir preto absoluto e remover sombras
            const styleFix = document.createElement('style');
            styleFix.innerHTML = `
                #pdf-dl-fix-final, #pdf-dl-fix-final * { 
                    color: #000000 !important; 
                    text-shadow: none !important;
                    letter-spacing: normal !important; 
                    word-spacing: normal !important;
                    font-kerning: auto !important;
                    font-variant-ligatures: none !important;
                } 
                #pdf-dl-fix-final th { color: #ffffff !important; }
            `;
            containerTemp.id = 'pdf-dl-fix-final';
            containerTemp.appendChild(styleFix);
        } else {
            throw new Error("Layout do documento não encontrado.");
        }
        document.body.appendChild(containerTemp);

        // --- B. RENDERIZA COMO IMAGEM (CAPTURA) ---
        window.scrollTo(0,0);
        await new Promise(r => setTimeout(r, 2000)); // Tempo para fontes
        await new Promise(r => requestAnimationFrame(r)); // Frame extra para reflow

        // 🔥 ESCALA 2 + PNG = O equilíbrio perfeito para Android (Nitidez sem travar)
        prog(35);
        const fullCanvas = await html2canvas(containerTemp, {
            scale: 4, 
            useCORS: true,
            windowWidth: 794,
            backgroundColor: '#ffffff'
        });

        prog(70);
        // --- C. PAGINAÇÃO MANUAL (CORREÇÃO DE CORTE + TARJA BRANCA) ---
        const pdfRatio = 297 / 210; 
        const pageHeightPixels = Math.floor(fullCanvas.width * pdfRatio);
        const margemSeguranca = 100;
        const contentHeightPerPage = pageHeightPixels - (margemSeguranca * 2) - 15;
        const totalHeight = fullCanvas.height;
        let currentHeight = 0;
        let pageCount = 1;

        const printContainer = document.createElement('div');
        printContainer.style.width = '794px';

        // Função que procura uma linha branca próxima ao corte ideal
        // para não cortar no meio de uma linha de texto
        function encontrarCorteSeguro(canvas, corteIdeal, margem) {
            var ctx2 = canvas.getContext('2d');
            var largura = canvas.width;
            // Procura até 80px acima do corte ideal por uma linha quase branca
            var melhor = corteIdeal;
            for (var y = corteIdeal; y > corteIdeal - 80; y--) {
                var pixels = ctx2.getImageData(0, y, largura, 1).data;
                var ehBranco = true;
                for (var p = 0; p < pixels.length; p += 4) {
                    // Se algum pixel não for quase branco (>240), não é linha branca
                    if (pixels[p] < 240 || pixels[p+1] < 240 || pixels[p+2] < 240) {
                        ehBranco = false;
                        break;
                    }
                }
                if (ehBranco) { melhor = y; break; }
            }
            return melhor;
        }

        while (currentHeight < totalHeight) {
            var pageCanvas = document.createElement('canvas');
            pageCanvas.width = fullCanvas.width;
            pageCanvas.height = pageHeightPixels;
            var ctx = pageCanvas.getContext('2d');

            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);

            var heightLeft = totalHeight - currentHeight;
            var corteIdeal = Math.min(contentHeightPerPage, heightLeft);

            // Se não é a última página, tenta encontrar um corte em linha branca
            var sliceHeight = corteIdeal;
            if (heightLeft > corteIdeal) {
                sliceHeight = encontrarCorteSeguro(fullCanvas, currentHeight + corteIdeal, margemSeguranca) - currentHeight;
                if (sliceHeight <= 0) sliceHeight = corteIdeal;
            }

            var margemTopo = (pageCount > 1) ? margemSeguranca + 40 : margemSeguranca;

            ctx.drawImage(
                fullCanvas,
                0, currentHeight, fullCanvas.width, sliceHeight,
                0, margemTopo, fullCanvas.width, sliceHeight
            );

            // Tarja branca no topo para limpar qualquer resíduo
            if (pageCount > 1) {
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, pageCanvas.width, margemTopo - 2);
            }

            var imgSlice = document.createElement('img');
            imgSlice.src = pageCanvas.toDataURL('image/jpeg', 0.95);
            imgSlice.style.width = '100%';
            imgSlice.style.display = 'block';

            var pageDiv = document.createElement('div');
            pageDiv.style.cssText = 'position: relative; width: 100%; margin: 0; padding: 0; page-break-after: always;';
            pageDiv.appendChild(imgSlice);
            printContainer.appendChild(pageDiv);

            currentHeight += sliceHeight;
            pageCount++;
        }

        prog(85);
        // --- D. GERA O ARQUIVO PDF ---
        const nomeClienteLimpo = (dados.nome || 'Cliente').replace(/[^a-z0-9]/gi, '_');
        const nomeFinalArquivo = dados.type === 'orcamento'
            ? `Orcamento_${nomeClienteLimpo}_${dados.docNumber || '000'}.pdf`
            : `Doc_${nomeClienteLimpo}_${dados.docNumber || '000'}.pdf`;

        // Substitua o bloco const opt por este:
const opt = {
    margin: 0, 
    filename: nomeFinalArquivo,
    image: { type: 'jpeg', quality: 0.95 }, // <--- Mudar para jpeg
    html2canvas: { scale: 4, useCORS: true }, // <--- Mudar para 4
    jsPDF: { unit: 'px', format: [794, 1123], orientation: 'portrait' } 
};


        const worker = html2pdf().set(opt).from(printContainer);
        return { worker, nomeFinalArquivo };

    } finally {
        document.getElementById('pdf-dl-fix-final')?.remove();
    }
}

// ============================================================
// FUNÇÃO MESTRA: GERAR PDF (UNIFICADA: BAIXAR E ENVIAR)
// ============================================================
// modo: 'baixar' (só salva) | 'gmail' | 'compartilhar' | indefinido = envio de sempre (tela pós-salvar)
// preparado: { pdfBlob, nomeFinalArquivo } quando o PDF já foi gerado antes (seta de baixar da tela de salvar): só envia/baixa, sem gerar de novo.
// origem: o botão do Histórico que abriu a tela (o visual de "já enviado" vai nele, não no botão da tela de salvar).
async function gerarPdfDoHistorico(dados, botao, modo, preparado, origem) {
    if (!preparado) await garantirPdfLibs();
    const apenasBaixar = (modo === true || modo === 'baixar');
    const nativo = !!(window.ctwNativo && window.ctwNativo.ativo());

    // --- 0. PREPARAÇÃO (Copiar E-mail se existir, apenas se for modo Envio) ---
    if (!apenasBaixar && modo !== 'compartilhar' && dados.email && dados.email.trim() !== '') {
        try {
            if (navigator.clipboard) await navigator.clipboard.writeText(dados.email.trim());
        } catch (e) {}
    }

    // --- 1. FEEDBACK VISUAL (LOADING) ---
    const textoOriginal = botao.innerHTML;
    // Muda o texto dependendo da ação
    if (!preparado) botao.innerHTML = apenasBaixar 
        ? '<span class="spinner-border spinner-border-sm"></span> Baixando...' 
        : '<span class="spinner-border spinner-border-sm"></span> Processando...';
    
    botao.disabled = true;

    // Loader Global ou Local (PDF já pronto: nada a esperar)
    if (preparado) {
        // sem loader
    } else if(typeof toggleLoader === 'function') {
        toggleLoader(true, apenasBaixar ? "Baixando PDF..." : "Gerando PDF...");
    } else {
        // Fallback caso não tenha loader global
        const loadingOverlay = document.createElement('div');
        loadingOverlay.id = "tempLoadingPdf";
        loadingOverlay.style.cssText = `position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(255, 255, 255, 0.98); z-index: 2147483647; display: flex; flex-direction: column; align-items: center; justify-content: center;`;
        loadingOverlay.innerHTML = `<div class="spinner-border text-primary" style="width: 3rem; height: 3rem;"></div><div class="mt-3">${apenasBaixar ? "Baixando..." : "Preparando..."}</div>`;
        document.body.appendChild(loadingOverlay);
    }

    const removerLoading = () => {
        if(typeof toggleLoader === 'function') toggleLoader(false);
        const tmp = document.getElementById("tempLoadingPdf");
        if(tmp) tmp.remove();
        const tmpContainer = document.getElementById("pdf-dl-fix-final");
        if(tmpContainer) tmpContainer.remove();
    };

    try {
        // PDF: o que veio pronto da Garantia detalhada (seta de baixar) ou o que se monta agora
        let worker = null, nomeFinalArquivo, pdfBlob = null;
        if (preparado) { pdfBlob = preparado.pdfBlob; nomeFinalArquivo = preparado.nomeFinalArquivo; }
        else ({ worker, nomeFinalArquivo } = await ctwRenderizarPdf(dados));

        // Texto que acompanha o envio (agradecimento configurado em Ajustes + foto, se houver)
        const montarTextoEnvio = () => {
            const settings = (typeof receiptSettings !== 'undefined') ? receiptSettings : {};
            const saudacao = 'Olá ' + (dados.nome || 'Cliente') + ',';
            const corpoMensagem = settings.shareMessage || 'segue seu documento em anexo.';
            const fotoMsg = dados.fotoUrl ? '\n\n📷 Foto do produto: ' + dados.fotoUrl : '';
            return saudacao + '\n\n' + corpoMensagem + fotoMsg;
        };
        const tituloEnvio = dados.type === 'orcamento' ? "Orçamento Workcell Tecnologia" : "Documento Workcell Tecnologia";

        // ==========================================
        // 🛣️ ROTA 1: APENAS BAIXAR (DOWNLOAD)
        // ==========================================
        if (apenasBaixar) {
            let mensagem = "Download concluído! Verifique seus arquivos. 📂";
            const salvarArquivo = async () => { if (worker) await worker.save(); else ctwBaixarPdf(pdfBlob, nomeFinalArquivo); };   // PDF já pronto: baixa o arquivo que já existe
            if (nativo) {
                // APK: grava em Downloads sem abrir nada; se o Android/APK não puder, cai no "salvar ou enviar"
                const blobDl = pdfBlob || await worker.output('blob');
                try {
                    await window.ctwNativo.salvarEmDownloads(blobDl, nomeFinalArquivo);
                    mensagem = "PDF salvo em Downloads! 📂";
                } catch (errDl) {
                    await salvarArquivo();
                    mensagem = "PDF pronto! Escolha onde salvar ou enviar. 📂";
                }
            } else {
                await salvarArquivo(); // Baixa direto
            }

            removerLoading();
            botao.innerHTML = textoOriginal;
            botao.disabled = false;

            if(typeof showCustomModal === 'function') {
                showCustomModal({ message: mensagem });
            }
            return; // Encerra a função aqui
        }

        // ==========================================
        // 🛣️ ROTA 2: COMPARTILHAR / ENVIAR (WHATSAPP)
        // ==========================================
        if (!pdfBlob) pdfBlob = await worker.output('blob');
        const file = new File([pdfBlob], nomeFinalArquivo, { type: 'application/pdf' });
        
        removerLoading();

        // Gmail: se o servidor de e-mail estiver pronto e o cliente tiver e-mail, envia direto (sem abrir o Gmail).
        // Devolve true quando já resolveu (enviou ou você cancelou); false = segue o jeito de sempre (abrir o Gmail).
        if (modo === 'gmail') {
            botao.innerHTML = textoOriginal;
            botao.disabled = false;
            const direto = await ctwEnviarEmailDireto({ dados, pdfBlob, nomeFinalArquivo, assunto: tituloEnvio, texto: montarTextoEnvio(), botao, origem });
            if (direto === 'enviado') return { enviado: true, para: String(dados.email || '').trim(), texto: ctwEnvioTexto(dados) };   // a tela de salvar vira "Enviado!"
            if (direto) return;
        }

        // APK, Gmail ou Compartilhar: um toque só (no APK o Android não exige o segundo toque que o Chrome exige)
        if (nativo && (modo === 'gmail' || modo === 'compartilhar')) {
            botao.innerHTML = textoOriginal;
            botao.disabled = false;
            try {
                if (modo === 'gmail') {
                    try {
                        await window.ctwNativo.enviarEmail(pdfBlob, nomeFinalArquivo, { para: (dados.email || '').trim(), assunto: tituloEnvio, texto: montarTextoEnvio() });
                    } catch (errMail) {
                        // sem Gmail (ou APK antigo): compartilhamento normal, com o e-mail do cliente já copiado
                        await navigator.share({ files: [file], title: tituloEnvio, text: montarTextoEnvio() });
                    }
                } else {
                    await navigator.share({ files: [file], title: tituloEnvio, text: montarTextoEnvio() });
                }
                if ((dados.id || dados.docId) && typeof marcarComoEnviadoNoBanco === 'function') {
                    marcarComoEnviadoNoBanco(dados.id || dados.docId, ctwColDoDoc(dados), dados);
                }
                ctwBtnEmailEnviado((origem || botao).closest('.accordion-body')?.querySelector('.email-history-btn'));
            } catch (errEnvio) {
                if (errEnvio && errEnvio.name !== 'AbortError' && typeof showCustomModal === 'function') {
                    showCustomModal({ message: 'Não consegui abrir o envio: ' + (errEnvio.message || errEnvio) });
                }
            }
            return;
        }

        // Configura o botão para estado de "Pronto para Enviar" (PDF já pronto: o próprio toque no Enviar já abre o envio)
        let novoBotao = botao;
        if (!preparado) {
            botao.innerHTML = modo === 'compartilhar' ? '<i class="bi bi-share-fill"></i> Enviar PDF' : modo === 'gmail' ? '<i class="bi bi-envelope-at-fill"></i> Enviar PDF' : '<i class="bi bi-whatsapp"></i> Enviar PDF'; 
            botao.classList.remove('btn-primary', 'btn-outline-primary', 'btn-secondary', 'btn-dark'); 
            botao.classList.add('btn-success'); 
            botao.disabled = false; 

            // Clone para limpar listeners antigos
            novoBotao = botao.cloneNode(true);
            botao.parentNode.replaceChild(novoBotao, botao);
        }

        // Clique para Compartilhar
        const aoTocarEnviar = async () => {
            if (navigator.canShare && navigator.canShare({ files: [file] })) {
                try {
                    await navigator.share({
                        files: [file],
                        title: tituloEnvio,
                        text: montarTextoEnvio(),
                        telefone: modo ? undefined : dados.tel   // Gmail/Compartilhar: quem escolhe o destino é você
                    });
                    
                    // Sucesso Visual
                    novoBotao.innerHTML = '<i class="bi bi-check-circle-fill"></i> Enviado!';
                    novoBotao.classList.replace('btn-success', 'btn-dark');
                    
                    const alvoVisual = origem || novoBotao;
                    const card = alvoVisual.closest('.list-group-item') || alvoVisual.closest('.card');
                    if(card) { card.style.borderLeft = "6px solid #28a745"; card.style.backgroundColor = "rgba(var(--primary-color-rgb), 0.08)"; }
                    
                    if((dados.id || dados.docId) && typeof marcarComoEnviadoNoBanco === 'function') {
                        marcarComoEnviadoNoBanco(dados.id || dados.docId, ctwColDoDoc(dados), dados);
                    }
                } catch (err) {
                    console.log("Compartilhamento cancelado", err);
                    if (err.name !== 'AbortError') {
                        // Se der erro real no share, oferece download
                        alert("Não foi possível abrir o WhatsApp direto. O arquivo será baixado.");
                        const link = document.createElement('a');
                        link.href = window.URL.createObjectURL(pdfBlob);
                        link.download = nomeFinalArquivo;
                        link.click();
                    }
                }
            } else {
                // Fallback para PC
                const link = document.createElement('a');
                link.href = window.URL.createObjectURL(pdfBlob);
                link.download = nomeFinalArquivo;
                link.click();
            }
        };
        if (preparado) { botao.disabled = false; await aoTocarEnviar(); botao.innerHTML = textoOriginal; }
        else novoBotao?.addEventListener('click', aoTocarEnviar);

    } catch (e) {
        removerLoading();
        console.error(e);
        const msg = "Erro ao processar PDF: " + e.message;
        if (typeof showCustomModal === 'function') {
            showCustomModal({message: msg});
        } else {
            alert(msg);
        }
        botao.innerHTML = textoOriginal;
        botao.disabled = false;
    }
}

// 🧹 FAXINA DO FIREBASE (GLOBAL)
// ============================================================
window.limparImportacaoErrada = async function() {
    // 1. Verificação de Segurança do Banco
    if (!db) {
        alert("Erro: O Banco de Dados ainda não conectou. Tente novamente em 5 segundos.");
        return;
    }

    // 2. Senha de Segurança
    showCustomModal({
        message: "⚠️ ZONA DE PERIGO ⚠️\n\nIsso vai escanear o Firebase e apagar clientes que parecem erros (ex: nome '12929' ou sem telefone).\n\nDigite a senha:",
        showPassword: true,
        confirmText: "INICIAR VARREDURA",
        onConfirm: (password) => {
            if (password === "220390") {
                executarVarreduraReal();
            } else {
                showCustomModal({ message: "Senha incorreta." });
            }
        },
        onCancel: () => {}
    });
};

async function executarVarreduraReal() {
    const loadingToast = document.getElementById('toastNotification');
    if(loadingToast) {
        loadingToast.innerHTML = '<i class="spinner-border spinner-border-sm"></i> Escaneando Firebase...';
        loadingToast.classList.add('show');
    }

    try {
        // 1. Baixa TUDO da pasta clientes
        const snapshot = await get(ref(db, 'clientes'));
        
        if (!snapshot.exists()) {
            showCustomModal({ message: "O banco de dados de clientes está vazio." });
            return;
        }

        const clientes = snapshot.val();
        const updates = {};
        let contador = 0;
        let amostra = [];

        // 2. O Algoritmo de Detecção de "Lixo"
        Object.keys(clientes).forEach(key => {
            const c = clientes[key];
            const nome = String(c.nome || '').trim();
            const tel = String(c.tel || '').replace(/\D/g, ''); // Só números
            const cpf = String(c.cpf || '');

            // CRITÉRIO 1: O Nome é puramente numérico? (Ex: "159700", "12.90")
            // Regex: Só aceita números, pontos, traços e espaços. Sem letras.
            const nomePareceCodigo = /^[0-9\s.-]+$/.test(nome) && nome.length > 0;

            // CRITÉRIO 2: Sem telefone E nome curto (Ex: "Eu", "A")
            const cadastroIncompleto = (tel.length < 6) && (nome.length < 3);

            // CRITÉRIO 3: Nome contém palavras de erro de arquivo (Opcional)
            const nomeInvalido = nome.toLowerCase().includes("undefined") || nome.toLowerCase().includes("null");

            if (nomePareceCodigo || cadastroIncompleto || nomeInvalido) {
                // Marca para deletar (null apaga no Firebase)
                updates[`clientes/${key}`] = null;
                contador++;
                
                // Guarda 3 exemplos para te mostrar antes de apagar
                if (amostra.length < 3) amostra.push(`${nome} (ID: ${key})`);
            }
        });

        if(loadingToast) loadingToast.classList.remove('show');

        // 3. Resultado
        if (contador === 0) {
            showCustomModal({ message: "Tudo limpo! Não encontrei nenhum cadastro com erro." });
        } else {
            showCustomModal({
                message: `🚨 ENCONTREI ${contador} ERROS!\n\nExemplos:\n- ${amostra.join('\n- ')}\n\nTem certeza que deseja EXCLUIR DEFINITIVAMENTE esses ${contador} registros do Firebase?`,
                confirmText: "SIM, APAGAR AGORA",
                onConfirm: async () => {
                    await update(ref(db), updates);
                    showCustomModal({ message: `Pronto! ${contador} registros de lixo foram apagados.` });
                    // Atualiza a tabela se estiver aberta
                    if (typeof renderClientsTable === 'function') renderClientsTable();
                },
                onCancel: () => {
                    showCustomModal({ message: "Cancelado. Nada foi apagado." });
                }
            });
        }

    } catch (error) {
        console.error(error);
        alert("Erro técnico: " + error.message);
    }
}


// ============================================================
// ============================================================
// 🪄 MÁGICA: IMPORTAR DADOS DO WHATSAPP (VERSÃO FINAL BLINDADA)
// ==============================================// ============================================================
// 🪄 MÁGICA: IMPORTAR DADOS DO WHATSAPP (VERSÃO FINAL COM ATIVADOR)
// ============================================================

// 1. Função de Abrir a Janela
window.abrirModalColarZap = function() {
    console.log("Abrindo janela do Zap..."); // Aviso no console pra gente saber que funcionou

    const modalHtml = `
    <div class="custom-modal-overlay active" id="modalZapOverlay" style="z-index: 10000;">
        <div class="custom-modal-content" style="max-width: 90%; width: 400px;">
            <div class="d-flex justify-content-between align-items-center mb-3">
                <h5 class="mb-0 text-success"><i class="bi bi-whatsapp"></i> Colar Dados</h5>
                <button class="btn-back" id="btnFecharZap"><i class="bi bi-x-lg"></i></button>
            </div>
            <p class="text-secondary small text-start">Copie a mensagem inteira do cliente e cole abaixo:</p>
            <textarea id="textoZapInput" class="form-control mb-3" rows="8" placeholder="Ex: *Nome*: João..."></textarea>
            <button class="btn btn-success w-100" id="btnProcessarZap">
                <i class="bi bi-magic"></i> Preencher Automático
            </button>
        </div>
    </div>`;

    // Remove anterior se existir
    const existente = document.getElementById('containerModalZap');
    if (existente) existente.remove();

    const div = document.createElement('div');
    div.id = 'containerModalZap';
    div.innerHTML = modalHtml;
    document.body.appendChild(div);

    // Ativa os botões de dentro da janela (Fechar e Processar)
    setTimeout(() => {
        document.getElementById('textoZapInput').focus();
        document.getElementById('btnFecharZap').onclick = function() { 
            document.getElementById('containerModalZap').remove(); 
        };
        document.getElementById('btnProcessarZap').onclick = window.processarTextoZap;
    }, 100);
};

// 2. O Robô Inteligente (Que acha o nome mesmo sem rótulo)
window.processarTextoZap = function() {
    const texto = document.getElementById('textoZapInput').value;
    if (!texto.trim()) { alert("Cole o texto primeiro!"); return; }

    const linhas = texto.split('\n').map(l => l.trim()).filter(l => l !== '');
    const extrair = (chave) => {
        const regex = new RegExp(`${chave}[\\s\\*\\:]+([^\n]+)`, 'i');
        const match = texto.match(regex);
        return match ? match[1].trim() : '';
    };

    // --- LÓGICA DE DETECÇÃO ---
    let nome = extrair('Nome completo') || extrair('Nome') || extrair('Comprador') || extrair('Cliente');

    // Se não achou nome, tenta pegar a primeira linha válida (pulando CPF/Tel/Email)
    if (!nome && linhas.length > 0) {
        for (let i = 0; i < Math.min(linhas.length, 5); i++) {
            let linha = linhas[i];
            const soNumeros = linha.replace(/\D/g, '');
            const ehCPF = soNumeros.length >= 11;
            const ehTel = linha.includes('(') || (soNumeros.length >= 8 && soNumeros.length <= 13);
            const ehEmail = linha.includes('@');
            const ehLixo = linha.includes('Dados') || linha.includes('👇') || linha.includes(':');

            if (!ehCPF && !ehTel && !ehEmail && !ehLixo && linha.length > 2) {
                nome = linha.replace(/[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2580-\u27BF]|\uD83E[\uDD10-\uDDFF]/g, '').trim();
                break;
            }
        }
    }

    // CPF, Tel, Email
    let cpf = extrair('CPF').replace(/\D/g, ''); 
    if (!cpf) { const m = texto.match(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/); if(m) cpf = m[0].replace(/\D/g, ''); }
    if(cpf.length > 3) cpf = cpf.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4");

    let tel = extrair('Whatsapp') || extrair('Telefone') || extrair('Celular');
    if (!tel) { const m = texto.match(/\(?\d{2}\)?\s?9?\d{4}-?\d{4}/); if(m) tel = m[0]; }
    tel = tel ? tel.replace(/\D/g, '') : '';

    const mEmail = texto.match(/[\w.-]+@[\w.-]+\.[a-zA-Z]{2,}/);
    let email = mEmail ? mEmail[0] : '';

    // Endereço e CEP
    const mCep = texto.match(/\b\d{5}[-.]?\d{3}\b/);
    let cepEncontrado = mCep ? mCep[0] : '';
    
    let endereco = '';
    const camposEnd = [extrair('Rua'), extrair('Número'), extrair('Setor'), extrair('Bairro'), extrair('Cidade')];
    endereco = camposEnd.filter(c => c).join(', ');
    
    if (cepEncontrado) {
        if (!endereco) endereco = `CEP: ${cepEncontrado}`;
        else if (!endereco.includes(cepEncontrado)) endereco += ` (${cepEncontrado})`;
    }

    // Data de Nascimento
    // Tenta extrair via rótulo
    let dataNasc = extrair('Data de Nascimento') || extrair('Nascimento') || extrair('Nasc') || extrair('Data Nasc') || extrair('Dt Nasc') || extrair('Aniversário');
    
    // Se não achou por rótulo, procura padrão de data no texto (DD/MM/AAAA ou DD-MM-AAAA)
    if (!dataNasc) {
        const mData = texto.match(/\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})\b/);
        if (mData) dataNasc = mData[0];
    }
    
    // Converte para formato YYYY-MM-DD que o input type="date" exige
    let dataNascISO = '';
    if (dataNasc) {
        // Limpa e tenta parse
        const partes = dataNasc.replace(/[\/-]/g, '/').split('/');
        if (partes.length === 3) {
            const [d, m, a] = partes.map(p => p.trim().replace(/\D/g,''));
            if (d && m && a && a.length === 4) {
                dataNascISO = a + '-' + m.padStart(2,'0') + '-' + d.padStart(2,'0');
            }
        }
    }

    // Preenche
    if (nome) document.getElementById('bookipNome').value = nome;
    if (cpf) document.getElementById('bookipCpf').value = cpf;
    if (tel) document.getElementById('bookipTelefone').value = tel;
    if (email) document.getElementById('bookipEmail').value = email;
    if (endereco.length > 5) document.getElementById('bookipEndereco').value = endereco;
    if (dataNascISO) {
        const nascEl = document.getElementById('bookipNascimento');
        if (nascEl) nascEl.value = dataNascISO;
        if (typeof window._bdSetValor === 'function')
            window._bdSetValor('bookipNascimento','bookipNascimentoBtn','bookipNascimentoLabel', dataNascISO);
    }

    // Fecha janela
    document.getElementById('containerModalZap').remove();
    
    if (typeof showCustomModal === 'function') showCustomModal({ message: "Dados Processados! ✅" });
    else alert("Dados Processados!");
};

// 3. ATIVADOR DO BOTÃO (O SEGREDO!)
// Isso procura o botão pelo ID e liga ele na força bruta
setTimeout(() => {
    const btnZap = document.getElementById('btnZapMagico');
    if (btnZap) {
        btnZap?.addEventListener('click', (e) => {
            e.preventDefault(); // Evita recarregar se estiver num form
            window.abrirModalColarZap();
        });
        console.log("Botão Zap CONECTADO com sucesso!");
    } else {
        console.error("ERRO: Não achei o botão com id='btnZapMagico' no HTML");
    }
}, 1000); // Espera 1 segundo pra garantir que o HTML carregou

// ============================================================
// COLAR DO ZAP (IA) — Garantia/Bookip
// Opção paralela ao "Colar do Zap" tradicional (regex). Usa o mesmo motor
// de visão do CreditoScan (OpenRouter/Qwen-VL) para ler o texto colado +
// uma foto opcional do produto, e preencher TUDO: dados do cliente, dados
// do produto (nome, cor, IMEI), forma de pagamento e valor total.
// ============================================================
window._zapIaFotoBase64 = null;

window.abrirModalColarZapIA = function() {
    const modalHtml = `
    <div class="custom-modal-overlay active" id="modalZapIAOverlay" style="z-index: 10000;">
        <div class="custom-modal-content" style="max-width: 90%; width: 420px;">
            <div class="d-flex justify-content-between align-items-center mb-3">
                <h5 class="mb-0 text-info"><i class="bi bi-stars"></i> Colar do Zap (IA)</h5>
                <button class="btn-back" id="btnFecharZapIA"><i class="bi bi-x-lg"></i></button>
            </div>
            <p class="text-secondary small text-start">Cole a mensagem do cliente (dados, produto, pagamento) e, se tiver, adicione uma foto do produto — a IA preenche tudo sozinha.</p>
            <textarea id="textoZapIAInput" class="form-control mb-3" rows="8" placeholder="Ex: *Nome*: João... 200 a vista no pix + 12x de 199,00..."></textarea>

            <div class="mb-3">
                <input type="file" id="zapIAFotoInput" accept="image/*" style="display:none">
                <div id="zapIAFotoPreviewWrap" class="hidden" style="position:relative;margin-bottom:8px;">
                    <img id="zapIAFotoPreview" src="" style="width:100%;max-height:180px;object-fit:contain;border-radius:10px;border:1px solid var(--glass-border);">
                    <button type="button" id="btnZapIARemoverFoto" style="position:absolute;top:6px;right:6px;background:rgba(0,0,0,.6);color:#fff;border:none;border-radius:50%;width:28px;height:28px;"><i class="bi bi-x-lg"></i></button>
                </div>
                <button type="button" class="btn btn-sm btn-outline-info w-100" id="btnZapIASelecionarFoto">
                    <i class="bi bi-camera-fill"></i> Adicionar foto do produto (opcional)
                </button>
            </div>

            <button class="btn btn-info w-100" id="btnProcessarZapIA">
                <i class="bi bi-magic"></i> Preencher com IA
            </button>
            <div id="zapIAStatus" class="text-center small text-secondary mt-2"></div>
        </div>
    </div>`;

    const existente = document.getElementById('containerModalZapIA');
    if (existente) existente.remove();
    window._zapIaFotoBase64 = null;

    const div = document.createElement('div');
    div.id = 'containerModalZapIA';
    div.innerHTML = modalHtml;
    document.body.appendChild(div);

    setTimeout(() => {
        document.getElementById('textoZapIAInput').focus();
        document.getElementById('btnFecharZapIA').onclick = function() {
            document.getElementById('containerModalZapIA').remove();
        };

        const fotoInput = document.getElementById('zapIAFotoInput');
        document.getElementById('btnZapIASelecionarFoto').onclick = () => fotoInput.click();
        fotoInput.onchange = async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            if (typeof window._ctwResizeToBase64 !== 'function') {
                showCustomModal({ message: 'Módulo de IA ainda carregando, tente novamente em instantes.' });
                return;
            }
            const base64 = await window._ctwResizeToBase64(file);
            if (!base64) return;
            window._zapIaFotoBase64 = base64;
            document.getElementById('zapIAFotoPreview').src = 'data:image/jpeg;base64,' + base64;
            document.getElementById('zapIAFotoPreviewWrap').classList.remove('hidden');
        };
        document.getElementById('btnZapIARemoverFoto').onclick = () => {
            window._zapIaFotoBase64 = null;
            document.getElementById('zapIAFotoPreviewWrap').classList.add('hidden');
            fotoInput.value = '';
        };

        document.getElementById('btnProcessarZapIA').onclick = window.processarTextoZapIA;
    }, 100);
};

// Monta o prompt de instrução para a IA — regras exatas conforme especificado.
function _buildPromptZapIA() {
    return 'Você é um assistente que lê uma mensagem de WhatsApp de venda (e opcionalmente uma foto do produto) e extrai dados estruturados para preencher um formulário de garantia.\n\n' +
        'A mensagem pode conter, em qualquer ordem: nome do cliente, CPF, telefone, endereço, data de nascimento, nome do produto, cor, forma(s) de pagamento e valores.\n\n' +
        'REGRA DE FORMATO NUMÉRICO (muito importante, fonte comum de erro):\n' +
        'Os valores estão em formato brasileiro: PONTO separa milhar, VÍRGULA separa decimal. ' +
        'Exemplos de conversão correta: "2.337,93" = 2337.93 (dois mil trezentos e trinta e sete reais e noventa e três centavos, NÃO 233793). ' +
        '"1.250,00" = 1250.00. "199,00" = 199.00. "50" = 50.00. ' +
        'O campo valorTotal do JSON deve ser sempre um número no padrão americano (ponto decimal, sem separador de milhar) — nunca copie os pontos/vírgulas do texto original diretamente.\n\n' +
        'REGRA DE VALOR TOTAL — muito importante:\n' +
        'Se a mensagem tiver um valor à vista (Pix/Dinheiro) SEPARADO de um valor parcelado no cartão (ex: "200 a vista no pix" + "12x de 199,00" com um "Total: 2.388,00"), ' +
        'o "Total" informado geralmente é APENAS a soma das parcelas do cartão. Nesse caso, some o valor à vista + esse total do cartão para chegar no valorTotal final. ' +
        'Exemplo: 200 (pix) + 2388.00 (total do cartão, já convertido do formato brasileiro) = valorTotal 2588.00. ' +
        'Se só houver um valor mencionado (sem separação pix+cartão), use esse valor direto, já convertido para o padrão americano.\n\n' +
        'REGRA DE FORMA DE PAGAMENTO:\n' +
        'Identifique todas as formas de pagamento mencionadas. Valores possíveis: "pix" (inclui dinheiro/pix), "credito", "debito", "boleto", "troca". Pode haver mais de uma.\n\n' +
        'REGRA DA FOTO (se houver foto do produto):\n' +
        'Olhe a foto e tente identificar o nome/modelo do produto, a cor, um número de série/IMEI visível (em etiqueta, caixa ou tela de configurações), e a CAPACIDADE DE ARMAZENAMENTO + RAM se estiverem escritas na caixa/etiqueta. ' +
        'Muitas caixas de celular trazem uma linha como "12GB RAM 512GB ROM" ou "RAM 12GB | ROM 512GB" — quando encontrar isso, acrescente ao final do produtoNome no formato "<Modelo> <ArmazenamentoGB>/<RAMGB>" (armazenamento primeiro, depois RAM, separados por barra, SEM a cor — cor sempre vai no campo produtoCor separado). ' +
        'Exemplo: etiqueta diz "REDMI Note 15 Pro+ 5G Glacier Blue" + "12GB RAM 512GB ROM" → produtoNome = "REDMI Note 15 Pro+ 5G 512GB/12GB", produtoCor = "Glacier Blue". ' +
        'Se a foto não tiver essa informação de armazenamento/RAM legível, não invente — use só o nome/modelo que conseguir ler. ' +
        'Priorize o que estiver escrito no texto da mensagem para nome/cor; use a foto para completar o que faltar (principalmente armazenamento, RAM e IMEI, que raramente vêm no texto) ou confirmar.\n\n' +
        'REGRA MASTER DE OBSERVAÇÃO (campo obs): só coloque o IMEI/Serial nesse campo. Se não houver IMEI/Serial identificável em nenhuma fonte, deixe o campo obs vazio ("").\n\n' +
        'Retorne APENAS um JSON válido, sem texto extra, sem markdown, no formato exato:\n' +
        '{"nome":"","cpf":"","telefone":"","endereco":"","email":"","dataNascimento":"","produtoNome":"","produtoCor":"","imei":"","valorTotal":0,"pagamento":{"pix":false,"credito":false,"debito":false,"boleto":false,"troca":false}}\n\n' +
        'Datas de nascimento no formato AAAA-MM-DD (se não souber o ano, deixe vazio). Não invente dados que não estão presentes. Campos não encontrados ficam com string vazia ou false.';
}

window.processarTextoZapIA = async function() {
    const texto = document.getElementById('textoZapIAInput').value.trim();
    const foto = window._zapIaFotoBase64;
    if (!texto && !foto) {
        showCustomModal({ message: 'Cole o texto ou adicione uma foto do produto.' });
        return;
    }

    const btn = document.getElementById('btnProcessarZapIA');
    const status = document.getElementById('zapIAStatus');
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Processando...'; }
    if (status) status.textContent = 'A IA está lendo os dados...';

    try {
        if (typeof window._ctwAiVision !== 'function') {
            throw new Error('Módulo de IA ainda não carregou. Tente novamente em instantes.');
        }
        const imagens = foto ? [{ base64: foto }] : [];
        const resposta = await window._ctwAiVision(imagens, texto, _buildPromptZapIA());

        // Extrai o JSON da resposta (a IA às vezes envolve em texto/markdown, mesmo pedindo pra não)
        const jsonMatch = resposta.match(/\{[\s\S]*\}/);
        if (!jsonMatch) throw new Error('A IA não retornou dados reconhecíveis. Tente reformular o texto.');
        const dados = JSON.parse(jsonMatch[0]);

        _preencherFormularioComDadosIA(dados);

        // FIX: fechar o modal (que tinha um textarea com foco e o teclado
        // aberto) podia deixar a tela com um deslocamento horizontal
        // residual em alguns WebViews Android, cortando o início de
        // labels/textos longos. Tira o foco antes de remover o modal
        // (fecha o teclado de forma mais limpa) e reseta qualquer scroll
        // horizontal residual na tela e no container rolável da garantia.
        document.activeElement?.blur();
        const modalZapIA = document.getElementById('containerModalZapIA');
        if (modalZapIA) modalZapIA.remove();
        window.scrollTo(0, window.scrollY);
        const areaBookipScroll = document.getElementById('areaBookipWrapper');
        if (areaBookipScroll) areaBookipScroll.scrollLeft = 0;
        document.documentElement.scrollLeft = 0;
        document.body.scrollLeft = 0;

        if (typeof showCustomModal === 'function') showCustomModal({ message: 'Dados preenchidos pela IA! Confira antes de salvar. ✅' });
    } catch (err) {
        console.error('Erro no Colar do Zap (IA):', err);
        if (status) status.textContent = '';
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="bi bi-magic"></i> Preencher com IA'; }
        showCustomModal({ message: 'Erro ao processar com IA: ' + err.message });
        return;
    }
};

// Preenche os campos do cliente + produto temp + checkboxes de pagamento,
// e adiciona o item à lista automaticamente (equivalente a clicar em
// "Adicionar à Lista").
function _preencherFormularioComDadosIA(d) {
    // --- Dados do cliente ---
    if (d.nome) document.getElementById('bookipNome').value = d.nome;
    if (d.cpf) {
        let cpfLimpo = d.cpf.replace(/\D/g, '');
        if (cpfLimpo.length === 11) cpfLimpo = cpfLimpo.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4");
        document.getElementById('bookipCpf').value = cpfLimpo || d.cpf;
    }
    if (d.telefone) document.getElementById('bookipTelefone').value = d.telefone.replace(/\D/g, '');
    if (d.endereco) document.getElementById('bookipEndereco').value = d.endereco;
    if (d.email) document.getElementById('bookipEmail').value = d.email;
    if (d.dataNascimento && /^\d{4}-\d{2}-\d{2}$/.test(d.dataNascimento)) {
        const nascEl = document.getElementById('bookipNascimento');
        if (nascEl) nascEl.value = d.dataNascimento;
        if (typeof window._bdSetValor === 'function') {
            window._bdSetValor('bookipNascimento', 'bookipNascimentoBtn', 'bookipNascimentoLabel', d.dataNascimento);
        }
    }

    // --- Dados do produto (campos temporários, antes de "Adicionar à Lista") ---
    if (d.produtoNome) document.getElementById('bookipProdNomeTemp').value = d.produtoNome;
    if (d.produtoCor) document.getElementById('bookipProdCorTemp').value = d.produtoCor;
    // Regra master: só IMEI/Serial na observação — nunca outro texto.
    document.getElementById('bookipProdObsTemp').value = d.imei ? d.imei : '';

    const valorInput = document.getElementById('bookipProdValorTemp');
    if (valorInput && d.valorTotal) {
        let valor = Number(d.valorTotal);
        // Rede de segurança: se a IA não converteu corretamente o formato
        // brasileiro (ex: leu "2.337,93" como 233793 em vez de 2337.93),
        // o valor fica 100x maior que o esperado. Preço de aparelho acima
        // de R$100.000 é praticamente impossível — nesse caso, assume erro
        // de conversão e corrige dividindo por 100.
        if (valor > 100000) valor = valor / 100;
        // FIX: o campo espera formato BRASILEIRO (vírgula decimal), lido
        // depois por uma função que trata todo "." como separador de
        // milhar. Preencher com toFixed(2) (formato americano, ex:
        // "2699.00") fazia essa função ler "269900" — 100x maior. Usa
        // toLocaleString('pt-BR') como o resto do código já faz, e
        // dispara o evento 'input' para "acordar" a máscara do campo.
        valorInput.value = valor.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        valorInput.dispatchEvent(new Event('input'));
    }
    const qtdInput = document.getElementById('bookipProdQtdTemp');
    if (qtdInput && !qtdInput.value) qtdInput.value = 1;

    // --- Forma(s) de pagamento ---
    const pag = d.pagamento || {};
    const mapaCheckbox = { pix: 'pagPix', credito: 'pagCredito', debito: 'pagDebito', boleto: 'pagBoleto', troca: 'pagTroca' };
    Object.keys(mapaCheckbox).forEach(function(chave) {
        const cb = document.getElementById(mapaCheckbox[chave]);
        if (cb && pag[chave]) cb.checked = true;
    });

    // --- Adiciona o item à lista automaticamente, se houver nome de produto ---
    if (d.produtoNome) {
        const btnAdd = document.getElementById('btnAdicionarItemLista');
        if (btnAdd) btnAdd.click();
    }

    // --- Anexa automaticamente a foto usada na IA como foto do produto ---
    // Evita o usuário ter que subir a MESMA foto duas vezes (uma para a
    // IA ler, outra manualmente no botão de anexar foto da garantia).
    // Só faz isso se ainda não houver foto anexada, para não sobrescrever
    // algo que o usuário já tenha colocado manualmente.
    if (window._zapIaFotoBase64 && !window._bookipFotoBlob && !window._bookipFotoUrl) {
        if (typeof window._bookipHandlePhotoFile === 'function') {
            try {
                const byteChars = atob(window._zapIaFotoBase64);
                const byteNumbers = new Array(byteChars.length);
                for (let i = 0; i < byteChars.length; i++) byteNumbers[i] = byteChars.charCodeAt(i);
                const byteArray = new Uint8Array(byteNumbers);
                const blob = new Blob([byteArray], { type: 'image/jpeg' });
                window._bookipHandlePhotoFile(blob);
            } catch (e) {
                console.error('Erro ao anexar foto automaticamente:', e);
            }
        }
    }
}

// Garantia detalhada (dev): preenche o formulário da Garantia (que continua oculto) com dados prontos; quem salva é o botão de sempre.
// Devolve { ocupado: true } se há uma garantia normal em andamento (a menos que spec.forcar).
window.ctwPreencherGarantia = function(spec) {
    if (ctwEhOrcamento()) {
        ctwTrocarModoDoc('garantia');                  // o que estava no orçamento vai para o rascunho dele
    } else if (!spec.forcar && (currentEditingBookipId !== null || ctwFormularioBookipTemDados())) {
        return { ocupado: true };
    }
    window.isSimpleReceiptMode = false;
    window.resetFormulariosBookip({ manterRascunho: true });
    if (spec.editarId) currentEditingBookipId = spec.editarId;      // edição de uma garantia já salva: o botão de sempre atualiza o mesmo documento e mantém o número
    const c = spec.cli || {};
    const campo = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
    campo('bookipNome', c.nome); campo('bookipCpf', c.cpf); campo('bookipTelefone', c.tel); campo('bookipEndereco', c.end); campo('bookipEmail', c.email);
    if (spec.dataVenda) campo('bookipDataManual', spec.dataVenda);
    if (spec.fotoUrl) window._bookipFotoUrl = spec.fotoUrl;         // a foto que o documento já tem continua (uma nova, em spec.foto, a substitui ao salvar)
    if (c.nasc && /^\d{4}-\d{2}-\d{2}$/.test(c.nasc)) {
        campo('bookipNascimento', c.nasc);
        if (typeof window._bdSetValor === 'function') window._bdSetValor('bookipNascimento', 'bookipNascimentoBtn', 'bookipNascimentoLabel', c.nasc);
    }
    const selGar = document.getElementById('bookipGarantiaSelect');     // o prazo vem da tela; não pode herdar o que ficou no formulário
    if (selGar && spec.dias) {
        const manual = document.getElementById('bookipGarantiaCustomInput');
        selGar.value = String(spec.dias);
        if (selGar.value === String(spec.dias)) {                       // uma das opções da lista
            if (manual) { manual.value = ''; manual.classList.add('hidden'); }
        } else if (manual) {                                            // prazo digitado: usa o campo "Manual"
            selGar.value = 'custom'; manual.value = String(spec.dias); manual.classList.remove('hidden');
        } else selGar.value = '365';
    }
    (spec.items || []).forEach(i => bookipCartList.push(i));
    document.querySelectorAll('.check-pagamento').forEach(cb => { cb.checked = (spec.formas || []).includes(cb.id); });
    atualizarListaVisualBookip();
    if (spec.foto && typeof window._bookipHandlePhotoFile === 'function') {
        try {
            const bin = atob(spec.foto), bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            window._bookipHandlePhotoFile(new Blob([bytes], { type: 'image/jpeg' }));
        } catch (e) { console.warn('Foto do produto não anexada:', e); }
    }
    return { ok: true };
};

// ============================================================
// FUNÇÃO DE FAXINA (LIMPA TUDO: DADOS, VISUAL E RASCUNHO)
// ============================================================
window.resetFormulariosBookip = function(opcoes) {
    console.log("🧹 Executando faxina completa...");

    // 👇 CORREÇÃO CRÍTICA AQUI 👇
    // Removi o 'window.' para ele limpar a variável REAL do módulo app.js
    currentEditingBookipId = null; 
    // 👆 AGORA ELE LIMPA DE VERDADE 👆
    _bookipParcial = null;      // formulário novo: uma tentativa antiga que ficou pela metade não vale mais

    // Garante que o rascunho velho morra quando você pede um novo.
    if (!(opcoes && opcoes.manterRascunho) && typeof limparRascunhoBookipDefinitivo === 'function') {
        limparRascunhoBookipDefinitivo();
    }

    // 1. Limpa Campos de Texto do Cliente
    // Limpa foto
    window._bookipFotoUrl = '';
    window._bookipFotoBlob = null;
    const _photoPreview = document.getElementById('bookipPhotoPreview');
    const _photoBtnLabel = document.getElementById('bookipPhotoBtnLabel');
    const _photoInput = document.getElementById('bookipPhotoInput');
    if (_photoPreview) _photoPreview.classList.add('hidden');
    if (_photoBtnLabel) _photoBtnLabel.textContent = 'Da galeria';
    if (_photoInput) _photoInput.value = '';

    const camposCliente = ['bookipNome', 'bookipCpf', 'bookipTelefone', 'bookipEndereco', 'bookipEmail', 'bookipDataManual'];
    camposCliente.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });

    // 2. Limpa Campos de Produto (Temp)
    const camposProd = ['bookipProductSearch', 'bookipProdNomeTemp', 'bookipProdValorTemp', 'bookipProdCorTemp', 'bookipProdObsTemp'];
    camposProd.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    
    // Reseta quantidade para 1
    const qtd = document.getElementById('bookipProdQtdTemp');
    if (qtd) qtd.value = '1';

    // 3. Limpa Descrição de Situação
    const sit = document.getElementById('sitDescricao');
    if (sit) sit.value = '';

    // 4. Reseta Checkboxes de Pagamento (e a validade do orçamento para 7 dias)
    document.querySelectorAll('.check-pagamento').forEach(c => c.checked = false);
    ctwSetValidadeOrcamentoNoForm(7);

    // 5. Restaura o Botão de Salvar (Verde)
    const btnSave = document.getElementById('btnSaveBookip');
    if (btnSave) {
        btnSave.innerHTML = '<i class="bi bi-check-circle-fill"></i> Finalizar e Salvar Documento';
        btnSave.classList.remove('btn-warning', 'btn-info'); 
        btnSave.classList.add('btn-success'); 
        btnSave.disabled = false;
    }
    
    // 6. Restaura o Botão de Adicionar Item (Azul)
    const btnAdd = document.getElementById('btnAdicionarItemLista');
    if (btnAdd) {
        btnAdd.innerHTML = '<i class="bi bi-plus-lg"></i> Adicionar à Lista';
        btnAdd.classList.remove('btn-warning');
        btnAdd.classList.add('btn-primary');
    }

    // 7. ZERA A LISTA NA MEMÓRIA E NA TELA
    // Mesma coisa aqui: limpamos a variável direta, sem 'window' se possível, ou ambas por segurança
    if (typeof bookipCartList !== 'undefined') {
        bookipCartList = []; 
    } else {
        window.bookipCartList = [];
    }
    
    // Força apagar os itens da tela visualmente
    if (typeof window.atualizarListaVisualBookip === 'function') {
        window.atualizarListaVisualBookip();
    } else if (typeof atualizarListaVisualBookip === 'function') {
        atualizarListaVisualBookip();
    }

    console.log("✅ Sistema limpo e pronto para novo cadastro (ID: null).");
};






    // --- GATILHOS CORRIGIDOS: EMPRESTAR VALORES ---
    // ============================================================
    
    // 1. Botões de Navegação
    const btnOpenEmprestar = document.getElementById('openEmprestarValores');
    if(btnOpenEmprestar) btnOpenEmprestar?.addEventListener('click', () => openCalculatorSection('emprestarValores'));
    
    const btnBackEmprestar = document.getElementById('backFromEmprestarValores');
    if(btnBackEmprestar) btnBackEmprestar?.addEventListener('click', () => showMainSection('main'));

    // 2. OUVINTE GERAL (Atualiza a conta se mexer em QUALQUER coisa)
    const itensParaVigiar = ['emprestarValorBase', 'emprestarLucroReais', 'emprestarEntrada', 'machine5', 'brand5'];
    
    itensParaVigiar.forEach(id => {
        const el = document.getElementById(id);
        if(el) {
            // "input" serve para quando você digita números
            el?.addEventListener('input', calculateEmprestarValores);
            // "change" é CRUCIAL para quando você troca a maquininha ou bandeira
            el?.addEventListener('change', calculateEmprestarValores);
        }
    });

    // 3. Lógica Especial da Maquininha (Troca Visual + Recalculo)
    const maquina5 = document.getElementById('machine5');
    if(maquina5) {
        maquina5?.addEventListener('change', (event) => {
            // 1. Atualiza a visibilidade da bandeira
            const containerFlag = document.getElementById("flagDisplayContainer5");
            if(containerFlag) {
                 if(maquina5.value !== "pagbank") {
                    containerFlag.style.display = 'block';
                    // Tenta atualizar o ícone da bandeira se a função existir
                    if(typeof updateFlagDisplay === 'function') updateFlagDisplay('5');
                } else {
                    containerFlag.style.display = 'none';
                }
            }
            
            // 2. Abre o modal de bandeiras (se não for pagbank e for clique real do usuário)
            if((event.isTrusted || event.ctwUser) && maquina5.value !== 'pagbank' && typeof openFlagModal === 'function') {
                openFlagModal(maquina5);
            }

            // 3. FORÇA O CÁLCULO IMEDIATAMENTE
            calculateEmprestarValores();
        });
    }

    // 4. Botão de Exportar
    const btnExportEmprestimo = document.getElementById('exportEmprestarBtn');
    if(btnExportEmprestimo) {
        // Clona para garantir que não tenha eventos duplicados
        const newBtn = btnExportEmprestimo.cloneNode(true);
        btnExportEmprestimo.parentNode.replaceChild(newBtn, btnExportEmprestimo);
        
        newBtn?.addEventListener('click', () => {
            const nomeProd = document.getElementById('emprestarNomeProduto').value;
            const titulo = nomeProd ? nomeProd : "Simulação de Empréstimo";
            exportResultsToImage('resultEmprestarValores', 'simulacao-emprestimo.png', titulo);
        });
    }




// ============================================================
// ENVIO DIRETO DE E-MAIL (função "enviar-email" do Supabase, pelo Gmail da loja)
// Usa a mesma senha do servidor do CreditoScan (Configurações). Sem senha, sem e-mail do cliente
// ou com o servidor de e-mail ainda não configurado: devolve false e o app abre o Gmail como sempre.
// ============================================================
function ctwEmailUrl() {
    let u = '';
    try { u = localStorage.getItem('ctwServerUrl') || ''; } catch (e) {}
    const m = /^(https:\/\/[a-z0-9-]+\.supabase\.co\/functions\/v1)\/[A-Za-z0-9_-]+\/?$/i.exec(String(u).trim());
    return (m ? m[1] : 'https://mgjkjwsotzwmhrcwefhg.supabase.co/functions/v1') + '/enviar-email';
}
function ctwFetchComTempo(url, opts, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    return fetch(url, Object.assign({}, opts, { signal: ctl.signal })).finally(() => clearTimeout(t));
}
function ctwBlobParaBase64(blob) {
    return new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(String(fr.result).split(',')[1] || '');
        fr.onerror = () => rej(fr.error || new Error('leitura do PDF falhou'));
        fr.readAsDataURL(blob);
    });
}
function ctwPerguntar(message, confirmText, cancelText) {
    return new Promise(res => showCustomModal({ message, confirmText, cancelText, onConfirm: () => res(true), onCancel: () => res(false) }));
}
function ctwAvisar(message) {
    return new Promise(res => showCustomModal({ message, confirmText: 'OK', onConfirm: () => res(), onCancel: () => res() }));
}
let _ctwEmailEnviando = false;   // trava contra duplo toque (um e-mail por vez, da pergunta até o fim do envio)
async function ctwEnviarEmailDireto(args) {
    if (_ctwEmailEnviando) return true;
    _ctwEmailEnviando = true;
    try { return await ctwEnviarEmailDiretoPasso(args); } finally { _ctwEmailEnviando = false; }   // 'enviado' | true (cancelou / sem resposta) | false (segue para o Gmail)
}
async function ctwEnviarEmailDiretoPasso({ dados, pdfBlob, nomeFinalArquivo, assunto, texto, botao, origem }) {
    let token = '';
    try { token = localStorage.getItem('ctwServerToken') || ''; } catch (e) {}
    const para = String(dados.email || '').trim();
    if (!token || !ctwEmailValido(para) || /[,;:()\[\]\\]/.test(para)) return false;

    // O servidor de e-mail já tem o Gmail configurado? (senão nem oferece: abre o Gmail)
    try {
        const rs = await ctwFetchComTempo(ctwEmailUrl(), { method: 'GET', headers: { 'x-app-token': token } }, 5000);
        const js = rs.ok ? await rs.json() : null;
        if (!js || js.configurado !== true) return false;
    } catch (e) { return false; }

    const nomeDoc = dados.type === 'orcamento' ? 'orçamento' : 'documento';
    let msg = 'Enviar o ' + nomeDoc + ' para ' + para + '?';
    if (dados.statusEnvio === true) {
        let quando = '';
        try { if (dados.dataEnvio) quando = ' em ' + new Date(dados.dataEnvio).toLocaleDateString('pt-BR'); } catch (e) {}
        msg = 'Este ' + nomeDoc + ' já foi enviado' + quando + '. Enviar de novo para ' + para + '?';
    }
    if (!(await ctwPerguntar(msg, 'Enviar', 'Cancelar'))) return true;

    const textoBotao = botao.innerHTML;
    botao.disabled = true;
    botao.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Enviando...';
    const fecharSheet = () => botao.closest('#ctwSpActions')?.querySelector('#ctwSpBtnCancel');   // na tela de salvar, o Fechar fica apagado enquanto envia
    fecharSheet()?.classList.add('apagado');
    const restaurar = () => { botao.innerHTML = textoBotao; botao.disabled = false; fecharSheet()?.classList.remove('apagado'); };
    try {
        const pdfBase64 = await ctwBlobParaBase64(pdfBlob);
        let r;
        try {
            r = await ctwFetchComTempo(ctwEmailUrl(), {
                method: 'POST',
                headers: { 'x-app-token': token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ para, assunto, texto, nomeArquivo: nomeFinalArquivo, pdfBase64 })
            }, 90000);
        } catch (errRede) {
            restaurar();
            if (errRede && errRede.name === 'AbortError') {
                // sem resposta: o Gmail pode ter enviado — não abre o Gmail para não duplicar
                await ctwAvisar('Sem resposta do servidor de e-mail. Confira a pasta Enviados do Gmail antes de tentar de novo.');
                return true;
            }
            await ctwAvisar('Sem conexão com o servidor de e-mail. Vou abrir o Gmail.');
            return false;
        }
        let j = null;
        try { j = await r.json(); } catch (e) {}
        if (r.ok && j && j.ok === true) {
            if ((dados.id || dados.docId) && typeof marcarComoEnviadoNoBanco === 'function') {
                marcarComoEnviadoNoBanco(dados.id || dados.docId, ctwColDoDoc(dados), dados, { enviadoPara: para });
            } else {
                dados.statusEnvio = true; dados.dataEnvio = new Date().toISOString(); dados.enviosQtd = (Number(dados.enviosQtd) || 0) + 1;
            }
            ctwBtnEmailEnviado((origem || botao).closest('.accordion-body')?.querySelector('.email-history-btn'));
            restaurar();
            if (!botao.closest('#ctwSpActions')) showCustomModal({ message: 'E-mail enviado para ' + para + ' ✅' });   // na tela de salvar quem avisa é a própria tela ("Enviado!")
            return 'enviado';
        }
        restaurar();
        const motivo = (j && (j.erro || j.detalhe)) ? String(j.erro === 'smtp' ? j.detalhe : j.erro) : ('HTTP ' + r.status);
        await ctwAvisar('Não consegui enviar direto (' + motivo + '). Vou abrir o Gmail.');
        return false;
    } catch (err) {
        restaurar();
        await ctwAvisar('Não consegui enviar direto (' + ((err && err.message) || err) + '). Vou abrir o Gmail.');
        return false;
    }
}

// ============================================================
// FUNÇÃO AUXILIAR: ATUALIZA STATUS NO FIREBASE
// ============================================================
// ============================================================
// CORREÇÃO: SALVAR NO REALTIME DATABASE (Compatível com seu histórico)
// ============================================================
// dados (opcional): o documento aberto na tela; ele ganha na hora o novo status e a contagem de envios (a tela mostra sem esperar o Firebase).
// extra (opcional): campos a mais para gravar junto (ex.: { enviadoPara }).
async function marcarComoEnviadoNoBanco(idDocumento, colecao = 'bookips', dados = null, extra = null) {
    if (!idDocumento) return;

    const agora = new Date().toISOString();
    // Documento que já tinha sido enviado antes desta contagem existir vale 1 envio
    const vezes = (Number(dados && dados.enviosQtd) || (dados && dados.statusEnvio === true ? 1 : 0)) + 1;
    if (dados) { dados.statusEnvio = true; dados.dataEnvio = agora; dados.enviosQtd = vezes; }

    // 1. Cria a referência para o item específico dentro da pasta 'bookips'
    // ATENÇÃO: O 'db' aqui deve ser o mesmo objeto que você usa no loadBookipHistory
    const itemRef = ref(db, `${colecao}/${idDocumento}`);
    try {
        // 2. Atualiza o status, a data e a contagem de envios
        await update(itemRef, Object.assign({ statusEnvio: true, dataEnvio: agora, enviosQtd: vezes }, extra || {}));
        console.log("✅ (Realtime DB) Status salvo com sucesso!");
    } catch (error) {
        console.error("Erro ao atualizar no Realtime DB (completo):", error);
        try {
            // se as regras do banco não aceitarem os campos novos, grava só o status de sempre
            await update(itemRef, { statusEnvio: true, dataEnvio: agora });
        } catch (error2) {
            console.error("Erro ao atualizar no Realtime DB:", error2);
            alert("Erro ao salvar status: " + error2.message);
        }
    }
}

// Texto curto do último envio: "hoje 11:32 · 2x", "18/11" (a contagem só aparece a partir do 2º envio)
function ctwEnvioTexto(item) {
    let quando = '';
    try {
        if (item && item.dataEnvio) {
            const d = new Date(item.dataEnvio);
            if (!isNaN(d)) {
                quando = d.toDateString() === new Date().toDateString()
                    ? 'hoje ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
                    : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
            }
        }
    } catch (e) {}
    const n = Number(item && item.enviosQtd) || 0;
    return (quando || 'já enviado') + (n > 1 ? ' · ' + n + 'x' : '');
}

// Botão de e-mail do Histórico no estado "já enviado" (verde cheio)
function ctwBtnEmailEnviado(btn) {
    if (!btn) return;
    btn.classList.remove('btn-warning', 'btn-dark'); btn.classList.add('ctw-env-ok');
    btn.innerHTML = '<i class="bi bi-envelope-at-fill"></i>';
    btn.title = 'Já enviado por e-mail (toque para enviar de novo)';
}

// ============================================================
// FUNÇÕES DA CALCULADORA "EMPRESTAR VALORES" (FINAL DO ARQUIVO)
// ============================================================
// FUNÇÃO: EMPRESTAR VALORES (CÁLCULO REVERSO + COLUNA LUCRO)
// ============================================================
// FUNÇÃO: EMPRESTAR VALORES (CORREÇÃO DE VISIBILIDADE MODO CLARO)
// ============================================================
function calculateEmprestarValores() {
    const resultDiv = document.getElementById("resultEmprestarValores");
    const exportContainer = document.getElementById('exportEmprestarContainer');
    
    // 1. Pega os valores
    const valorInvestido = parseFloat(document.getElementById("emprestarValorBase").value) || 0;
    const lucroDesejado = parseFloat(document.getElementById("emprestarLucroReais").value) || 0;
    const valorEntrada = parseFloat(document.getElementById("emprestarEntrada").value) || 0;
    
    // Configurações da Máquina
    const machineEl = document.getElementById("machine5");
    const brandEl = document.getElementById("brand5");
    const machine = machineEl ? machineEl.value : 'valorante';
    const brand = brandEl ? brandEl.value : 'visa';
    
    if (valorInvestido <= 0 && lucroDesejado <= 0) {
        if(resultDiv) resultDiv.innerHTML = "";
        if(exportContainer) exportContainer.style.display = 'none';
        return;
    }

    // 2. META
    const valorLiquidoMeta = valorInvestido + lucroDesejado;

    // 3. ENTRADA VISUAL
    let entradaHtml = '';
    if (valorEntrada > 0) {
        entradaHtml = `
        <div style="display: flex; justify-content: center; width: 100%; margin-bottom: 20px;">
            <div style="background-color: #000; color: #28a745; padding: 12px 35px; border-radius: 50px; font-size: 2rem; font-weight: 800; box-shadow: 0 4px 15px rgba(0,0,0,0.2); text-align: center; line-height: 1;">
                ENTRADA: R$ ${valorEntrada.toLocaleString('pt-BR', {minimumFractionDigits: 2})}
            </div>
        </div>`;
    }

    // 4. AVISO
    const avisoHtml = `
        <div style="margin-top: 15px; margin-bottom: 50px; padding: 15px 10px; background-color: #f8f9fa; border-radius: 12px; text-align: center; border: 1px solid #e9ecef; width: 90%; max-width: 450px; margin-left: auto; margin-right: auto;">
            <h5 style="color: #000; font-weight: 800; text-transform: uppercase; font-size: 11px; letter-spacing: 1px; margin-bottom: 8px;">CONDIÇÕES VÁLIDAS POR TEMPO LIMITADO</h5>
            <p style="color: #555; font-size: 10px; margin: 0; line-height: 2.0; font-weight: 600; letter-spacing: 0.5px;">Os valores apresentados são uma estimativa e podem sofrer alterações sem aviso prévio. Consulte a disponibilidade.</p>
        </div>
    `;

    // 5. TABELA
    let tableRows = "";
    
    for (let i = 1; i <= 12; i++) {
        const taxa = (typeof getRate === 'function') ? getRate(machine, brand, i) : 0;
        
        let valorBrutoTotal = 0;
        if(taxa < 100) {
             valorBrutoTotal = valorLiquidoMeta / (1 - (taxa / 100));
        }

        let valorParcela = valorBrutoTotal / i;
        let lucroParaExibir = valorBrutoTotal - valorInvestido;
        

        tableRows += `
        <tr class="copyable-row">
            <td class="fw-bold" style="font-size: 1.1rem;">${i}x</td>
            <td class="text-primary fw-bold" style="font-size: 1.1rem;">${valorParcela.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
            <td class="text-secondary small">${valorBrutoTotal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
            
            <td class="text-success fw-bold small text-end" style="font-size: 0.85rem; border-left: 1px solid #333;">
                Lucro: ${lucroParaExibir.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
            </td>
        </tr>`;
    }

    // 6. RENDERIZA
    if (resultDiv) {
        resultDiv.innerHTML = `
        ${entradaHtml}
        ${avisoHtml}
        <div class="table-responsive w-100" style="max-width: 500px;">
            <table class="table results-table table-hover align-middle">
                <thead>
                    <tr>
                        <th style="font-size: 1.1rem;">X</th>
                        <th style="font-size: 1.1rem;">Parcela</th>
                        <th style="font-size: 1.1rem;">Total</th>
                        <th class="text-success text-end" style="font-size: 0.9rem;">Lucro</th>
                    </tr>
                </thead>
                <tbody>${tableRows}</tbody>
            </table>
        </div>
        `;
        if(exportContainer) exportContainer.style.display = 'block';
    }
}


// ============================================================
// FUNÇÃO QUE FALTAVA: LIMPAR FORMULÁRIO DE GARANTIA
// ============================================================
function resetGarantiaForm() {
    // 1. Limpa os campos de texto (Nome, CPF, Aparelho, IMEI, Valor)
    const camposParaLimpar = [
        'warrantyClientName', 
        'warrantyClientCPF', 
        'warrantyDevice', 
        'warrantyIMEI', 
        'warrantyValue'
    ];

    camposParaLimpar.forEach(id => {
        const elemento = document.getElementById(id);
        if (elemento) elemento.value = '';
    });

    // 2. Reseta Data e Hora para o momento atual (pra não ficar em branco)
    const agora = new Date();
    
    const inputData = document.getElementById('warrantyDate');
    if (inputData) inputData.valueAsDate = agora;

    const inputHora = document.getElementById('warrantyTime');
    if (inputHora) {
        const horas = String(agora.getHours()).padStart(2, '0');
        const minutos = String(agora.getMinutes()).padStart(2, '0');
        inputHora.value = `${horas}:${minutos}`;
    }

    // 3. Foca no primeiro campo (Nome do Cliente) para agilizar
    const inputNome = document.getElementById('warrantyClientName');
    if (inputNome) inputNome.focus();
}

// ==========================================
// FUNÇÃO DEFINITIVA: SALVAR TAXAS
// ==========================================
async function salvarTaxasDefinitivo() {
    console.log("🟢 Cliquei no botão salvar!");

    const btn = document.getElementById('saveRatesBtn');
    if (!btn) {
        console.error("🔴 Botão saveRatesBtn não encontrado no DOM!");
        return;
    }

    // 1. Feedback Visual
    const textoOriginal = btn.innerHTML;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Salvando...';
    btn.disabled = true;

    try {
        // 2. Coleta inputs. Note que usamos "input[type=number]" dentro do accordion
        const inputs = document.querySelectorAll('#ratesAccordion input[type="number"]');
        console.log(`🔍 Encontrados ${inputs.length} campos de taxa para processar.`);

        const updates = {};
        let contadorMudancas = 0;

        inputs.forEach(input => {
            // Pega os dados dos atributos data- (que é como seu renderRatesEditor cria)
            const machine = input.dataset.machine;
            const type = input.dataset.type; // 'debito' ou 'credito'
            const brand = input.dataset.brand; // 'visa', etc (pode ser null no pagbank)
            const installments = input.dataset.installments ? parseInt(input.dataset.installments) : 0;
            
            let val = parseFloat(input.value);
            if (isNaN(val)) val = 0;

            // Monta o caminho do Firebase
            let path = '';

            if (machine === 'pagbank') {
                if (type === 'debito') {
                    path = `rates/pagbank/debito`;
                } else if (type === 'credito' && installments > 0) {
                    // Firebase array indexa do 0 (parcela 1 = index 0)
                    path = `rates/pagbank/credito/${installments - 1}`;
                }
            } else {
                // Outras máquinas (Infinity, Valorante, Nubank)
                if (brand) {
                    if (type === 'debito') {
                        path = `rates/${machine}/${brand}/debito`;
                    } else if (type === 'credito' && installments > 0) {
                        path = `rates/${machine}/${brand}/credito/${installments - 1}`;
                    }
                }
            }

            if (path) {
                updates[path] = val;
                contadorMudancas++;
            }
        });

        // 3. Envia para o Firebase
        if (contadorMudancas > 0) {
            console.log("📤 Enviando atualizações para o Firebase...", updates);
            // IMPORTANTE: db, ref e update devem ter sido importados no topo do arquivo
            await update(ref(db), updates);
            
            showCustomModal({ message: "Taxas salvas com sucesso! ✅" });
            
            // Recarrega para garantir que a memória local está atualizada
            if (typeof loadRatesFromDB === 'function') loadRatesFromDB();
        } else {
            console.warn("⚠️ Nenhuma taxa válida encontrada para salvar.");
            showCustomModal({ message: "Nenhum dado encontrado para salvar." });
        }

    } catch (error) {
        console.error("🔴 Erro fatal ao salvar:", error);
        showCustomModal({ message: "Erro ao salvar: " + error.message });
    } finally {
        // 4. Restaura o botão
        btn.innerHTML = originalText;
        btn.disabled = false;
    }
}

// ATIVADOR DO BOTÃO (Listener)
// Colocamos um listener direto no documento para garantir que pegue o clique
document.addEventListener('click', function(e) {
    // Verifica se clicou no botão ou no ícone dentro dele
    const target = e.target.closest('#saveRatesBtn');
    
    if (target) {
        e.preventDefault(); // Evita comportamento padrão se houver form
        salvarTaxasDefinitivo();
    }
});

// ============================================================
// 🧠 NOVO SISTEMA DE RASCUNHO (OPÇÃO 1: DESCARTÁVEL)
// ============================================================
let timerRascunhoBookip = null;

// 1. MONITORAMENTO (Salva sozinho quando para de digitar)
window.ativarSalvamentoAutomatico = function() {
    const container = document.getElementById('areaBookipWrapper');
    if(!container) return;

    // Badge Visual (O aviso "Salvando...")
    let badge = document.getElementById('badgeRascunhoStatus');
    if (!badge) {
        const header = container.querySelector('h3');
        if(header) {
            badge = document.createElement('span');
            badge.id = 'badgeRascunhoStatus';
            badge.className = 'badge bg-transparent text-secondary ms-2 fw-normal animate__animated animate__fadeIn';
            badge.style.fontSize = '0.75rem';
            header.appendChild(badge);
        }
    }

    // Função de Gatilho (Debounce)
    const gatilho = () => {
        if(badge) {
            badge.className = 'badge bg-warning text-dark ms-2';
            badge.innerHTML = '<i class="bi bi-pencil-fill"></i> ...';
        }
        clearTimeout(timerRascunhoBookip);
        timerRascunhoBookip = setTimeout(executarSalvamentoReal, 1000); // Salva após 1s
    };

    // Adiciona ouvintes em TUDO (Inputs, Selects, Checkboxes)
    container.querySelectorAll('input, select, textarea').forEach(el => {
        el.removeEventListener('input', gatilho);
        el?.addEventListener('input', gatilho);
        // Para checkboxes e selects, usa 'change' também
        el.removeEventListener('change', gatilho); 
        el?.addEventListener('change', gatilho);
    });
};

// 2. EXECUTAR SALVAMENTO (Grava no LocalStorage)
function executarSalvamentoReal() {
    
    // 👇 CORREÇÃO 1: REMOVI O "window."
    // Verifica a variável local. Se ela existir e não for nula, é porque estamos editando.
    // Nesse caso, o rascunho é ignorado para não salvar por cima.
    if (typeof currentEditingBookipId !== 'undefined' && currentEditingBookipId !== null) {
        return; 
    }

    // Pega os pagamentos
    const pags = [];
    document.querySelectorAll('.check-pagamento:checked').forEach(c => pags.push(c.value));

    const dados = {
        nome: document.getElementById('bookipNome')?.value || '',
        cpf: document.getElementById('bookipCpf')?.value || '',
        tel: document.getElementById('bookipTelefone')?.value || '',
        end: document.getElementById('bookipEndereco')?.value || '',
        email: document.getElementById('bookipEmail')?.value || '',
        dataManual: document.getElementById('bookipDataManual')?.value || '',
        garantia: document.getElementById('bookipGarantiaSelect')?.value,
        garantiaCustom: document.getElementById('bookipGarantiaCustomInput')?.value,
        validade: document.getElementById('orcValidadeSelect')?.value,
        validadeCustom: document.getElementById('orcValidadeCustomInput')?.value,
        pagamentos: pags,
        
        // 👇 CORREÇÃO 2: LISTA DE PRODUTOS
        // Usa a variável local 'bookipCartList' em vez de 'window.bookipCartList'
        // Isso garante que o rascunho salve os produtos que estão na memória
        listaProdutos: typeof bookipCartList !== 'undefined' ? bookipCartList : [], 

        // produto que estava sendo digitado e ainda não foi para a lista
        prodTemp: ['bookipProdNomeTemp', 'bookipProdValorTemp', 'bookipProdCorTemp', 'bookipProdObsTemp', 'bookipProdQtdTemp']
            .reduce((o, id) => { o[id] = document.getElementById(id)?.value || ''; return o; }, {}),
        
        timestamp: Date.now()
    };

    // Verifica se tem algum dado preenchido
    const temAlgumDado = dados.nome || dados.cpf || dados.tel || dados.email || dados.listaProdutos.length > 0 ||
        dados.prodTemp.bookipProdNomeTemp.trim() || dados.prodTemp.bookipProdValorTemp.trim();

    if (temAlgumDado) {
        localStorage.setItem(ctwDocRascunhoKey(), JSON.stringify(dados));
        
        const badge = document.getElementById('badgeRascunhoStatus');
        if(badge) {
            badge.className = 'badge bg-success text-white ms-2';
            badge.innerHTML = '<i class="bi bi-cloud-check"></i> Rascunho Salvo';
        }
    }
}

// Usado ao trocar Garantia <-> Orçamento: salva agora o formulário no rascunho do modo atual.
window.ctwSalvarRascunhoAgora = function() {
    clearTimeout(timerRascunhoBookip);
    executarSalvamentoReal();
};

// Adicionar/remover item da lista não dispara 'input' em nenhum campo: agenda o salvamento por aqui.
window.ctwAgendarRascunho = function() {
    clearTimeout(timerRascunhoBookip);
    timerRascunhoBookip = setTimeout(executarSalvamentoReal, 1000);
};

// Ao sair do app (home, trocar de app, fechar) o Android pode matar a página sem aviso: grava tudo agora.
window.ctwSalvarRascunhosAgora = function() {
    try { window.ctwSalvarRascunhoAgora(); } catch (e) { console.warn('rascunho da garantia:', e); }
    try { ctwContratoSalvarRascunhoAgora(); } catch (e) { console.warn('rascunho do contrato:', e); }
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') window.ctwSalvarRascunhosAgora(); });
window.addEventListener('pagehide', () => window.ctwSalvarRascunhosAgora());

// 3. VERIFICAR AO ABRIR (A Lógica Inteligente - Mensagem Limpa)
function ctwFormularioBookipTemDados() {
    const txt = ['bookipNome', 'bookipCpf', 'bookipTelefone', 'bookipEmail'].some(id => (document.getElementById(id)?.value || '').trim() !== '');
    return txt || (typeof bookipCartList !== 'undefined' && bookipCartList.length > 0);
}

window.checarRascunhoAoAbrir = function() {
    // Formulário já preenchido (voltou da aba Histórico, por exemplo): é o próprio rascunho, não pergunta de novo.
    if (ctwFormularioBookipTemDados()) { window.ativarSalvamentoAutomatico(); return; }
    const salvo = localStorage.getItem(ctwDocRascunhoKey());
    
    // Se não tem nada salvo, só liga o monitoramento e sai
    if (!salvo) {
        window.ativarSalvamentoAutomatico();
        return;
    }

    const dados = JSON.parse(salvo);
    
    // Pergunta se quer usar o rascunho
    showCustomModal({
        // 👇 AQUI ESTÁ A CORREÇÃO: MENSAGEM LIMPA SEM HTML 👇
        message: `Havia um documento não finalizado para ${dados.nome || 'Cliente sem nome'}. Deseja continuar ele?`,
        confirmText: "Sim, recuperar",
        cancelText: "Não, apagar",
        onConfirm: () => {
            // --- RECUPERAÇÃO ---
            if(document.getElementById('bookipNome')) document.getElementById('bookipNome').value = dados.nome;
            if(document.getElementById('bookipCpf')) document.getElementById('bookipCpf').value = dados.cpf;
            if(document.getElementById('bookipTelefone')) document.getElementById('bookipTelefone').value = dados.tel;
            if(document.getElementById('bookipEndereco')) document.getElementById('bookipEndereco').value = dados.end;
            if(document.getElementById('bookipEmail')) document.getElementById('bookipEmail').value = dados.email;
            if(document.getElementById('bookipDataManual')) document.getElementById('bookipDataManual').value = dados.dataManual;

            // Recupera Validade (Orçamento) ou Garantia
            if (ctwEhOrcamento()) {
                const selVal = document.getElementById('orcValidadeSelect');
                if (selVal && dados.validade) {
                    selVal.value = dados.validade;
                    const inputVal = document.getElementById('orcValidadeCustomInput');
                    if (inputVal) {
                        inputVal.value = dados.validadeCustom || '';
                        inputVal.classList.toggle('hidden', dados.validade !== 'custom');
                    }
                }
            }
            const selGar = ctwEhOrcamento() ? null : document.getElementById('bookipGarantiaSelect');
            if(selGar) {
                selGar.value = dados.garantia || '365';
                const inputGar = document.getElementById('bookipGarantiaCustomInput');
                if(inputGar) {
                    inputGar.value = dados.garantiaCustom || '';
                    if(dados.garantia === 'custom') inputGar.classList.remove('hidden');
                }
            }

            // Recupera Pagamentos
            document.querySelectorAll('.check-pagamento').forEach(c => c.checked = false);
            if (dados.pagamentos) {
                dados.pagamentos.forEach(val => {
                    const check = document.querySelector(`.check-pagamento[value="${val}"]`);
                    if (check) check.checked = true;
                });
            }

            // Produto que estava sendo digitado
            Object.entries(dados.prodTemp || {}).forEach(([id, v]) => { const el = document.getElementById(id); if (el && v !== '') el.value = v; });

            // Recupera Itens
            window.bookipCartList = dados.listaProdutos || [];
            if (typeof atualizarListaVisualBookip === 'function') atualizarListaVisualBookip();

            window.ativarSalvamentoAutomatico();
            showCustomModal({ message: "Rascunho recuperado! 📂" });
        },
        onCancel: () => {
            // --- DESTRUIÇÃO ---
            localStorage.removeItem(ctwDocRascunhoKey());
            
            if(typeof resetFormulariosBookip === 'function') resetFormulariosBookip();
            
            const badge = document.getElementById('badgeRascunhoStatus');
            if(badge) badge.innerHTML = '';
            
            window.ativarSalvamentoAutomatico();
        }
    });
};

// 4. LIMPEZA FINAL (Chamar após salvar no Firebase)
window.limparRascunhoBookipDefinitivo = function() {
    localStorage.removeItem(ctwDocRascunhoKey());
    const badge = document.getElementById('badgeRascunhoStatus');
    if(badge) badge.innerHTML = ''; 
};

// Inicia ao carregar (para garantir que os listeners existam)
document.addEventListener('DOMContentLoaded', () => {
    // Se a tela já estiver aberta, ativa
    if(document.getElementById('areaBookipWrapper')?.style.display !== 'none') {
        window.ativarSalvamentoAutomatico();
    }
});



// 🖨️ IMPRESSÃO QUE RESPEITA O DESIGN MAS DESTRAVA AS PÁGINAS
// ============================================================
window.imprimirUniversal = function() {
    // 1. Identifica qual documento está na tela
    const contratoDiv = document.getElementById('contractPreview');
    const bookipDiv = document.getElementById('bookipPreview');
    
    let conteudo = "";
    let titulo = "Documento";

    // Verifica quem tem texto
    if (contratoDiv && contratoDiv.innerHTML.replace(/<[^>]*>?/gm, '').trim().length > 20) {
        conteudo = contratoDiv.innerHTML;
        titulo = "Contrato";
    } else if (bookipDiv && bookipDiv.innerHTML.replace(/<[^>]*>?/gm, '').trim().length > 20) {
        conteudo = bookipDiv.innerHTML;
        titulo = "Garantia";
    } else {
        alert("Nada para imprimir! Gere o documento primeiro.");
        return;
    }

    // 2. Abre uma janela nova (Clone)
    const janela = window.open('', '_blank', 'height=900,width=800');
    if (!janela) {
        showCustomModal({ message: 'Não foi possível abrir a tela de impressão aqui. Use "Baixar PDF" ou "Compartilhar" e imprima o PDF.' });
        return;
    }
    
    // 3. Monta o HTML puxando o seu CSS original + A Correção de Rolagem
    janela.document.write(`
        <html>
            <head>
                <title>${titulo}</title>
                <link rel="stylesheet" href="style.css?v=${Date.now()}">
                <link href="bootstrap-lite.css" rel="stylesheet">
                
                <style>
                    /* AQUI ESTÁ O SEGRED0: DESTRAVA SÓ NESSA JANELA */
                    html, body {
                        height: auto !important;
                        overflow: visible !important;
                        background: white !important;
                        color: black !important;
                        display: block !important;
                    }
                    /* Remove botões e coisas inúteis se tiverem vindo junto */
                    .no-print, button, .btn { display: none !important; }
                    
                    /* Ajustes de margem para papel */
                    @page { margin: 10mm; }
                    body { padding: 20px; }
                </style>
            </head>
            <body>
                ${conteudo}
                <script>
                    // Espera carregar o CSS antes de imprimir
                    window.onload = function() {
                        setTimeout(() => {
                            window.print();
                            // window.close(); // Se quiser fechar sozinho depois
                        }, 1000);
                    };
                </script>
            </body>
        </html>
    `);
    janela.document.close();
};


// --- CORREÇÃO FINAL (BLINDADA) ---
// Funciona mesmo se o botão for criado depois
document.addEventListener('click', function(e) {
    // Verifica se clicou no botão de Gerar Relatório (ou no ícone dentro dele)
    if (e.target && (e.target.id === 'generateReportBtn' || e.target.closest('#generateReportBtn'))) {
        
        // 1. Limpa o lixo dos outros documentos
        const lixo = ['bookipPreview', 'contractPreview'];
        lixo.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = ''; 
        });

        // 2. Garante que não tem travas no corpo do site
        document.body.classList.remove('print-only-contract', 'print-only-bookip');
        
        // (Opcional) Console log para você saber que limpou
        console.log("Lixeira de impressão esvaziada!");
    }
});
// ============================================================
// 🔍 FUNÇÃO DE CLIQUE NO FILTRO (Adicione ao final do app.js)
// ============================================================
window.filtrarHistoricoPorPerfil = function(perfil, btn) {
    // 1. Define qual perfil filtrar
    if (perfil === 'MEUS_ARQUIVOS_DINAMICO') {
        if (!currentUserProfile) {
            // Se o usuário não tiver logado/escolhido perfil
            if(typeof showCustomModal === 'function') showCustomModal({ message: "Selecione seu perfil no menu primeiro." });
            else alert("Selecione seu perfil primeiro.");
            return;
        }
        window.activeProfileFilter = currentUserProfile;
    } else {
        window.activeProfileFilter = 'todos';
    }

    // 2. Atualiza visual dos botões (Pinta o ativo de branco)
    document.querySelectorAll('.filter-profile-btn').forEach(b => b.classList.remove('on'));
    if (btn) btn.classList.add('on');

    // 3. Força a atualização da lista (Chama a função que já existe no seu código)
    // Disparar um evento no campo de busca obriga o filtro a rodar de novo
    const searchInput = document.getElementById('bookipHistorySearch');
    if(searchInput) {
        searchInput.dispatchEvent(new Event('input'));
    }
};


// --- MÁSCARA DE DINHEIRO RÁPIDA ---
const inputVenda = document.getElementById('fecharVendaValue');
if (inputVenda) {
    inputVenda?.addEventListener('input', (e) => {
        let value = e.target.value.replace(/\D/g, ""); // Só deixa números
        if (value === "") { e.target.value = ""; return; }
        
        // Formata: Divide por 100 e coloca virgula/ponto
        e.target.value = (parseFloat(value) / 100).toLocaleString('pt-BR', {
            minimumFractionDigits: 2, maximumFractionDigits: 2
        });
        
        // Chama o cálculo automaticamente
        calculateFecharVenda();
    });
}


// ============================================================
// 📜 HISTÓRICO DE SIMULAÇÕES (CALCULAR POR APARELHO)
// ============================================================
const HISTORICO_KEY = 'ctwSimulacoesHistory';

// 1. Salva automaticamente
window.salvarHistoricoAparelho = function(texto, titulo) {
    if (!texto) return;
    let lista = JSON.parse(localStorage.getItem(HISTORICO_KEY) || '[]');
    
    // Evita salvar duplicado se clicar 2x seguidas
    if(lista.length > 0 && lista[0].texto === texto) return;

    lista.unshift({
        id: Date.now(),
        data: new Date().toISOString(),
        titulo: titulo || "Simulação",
        texto: texto
    });

    // Mantém só os últimos 30
    if (lista.length > 30) lista = lista.slice(0, 30);
    localStorage.setItem(HISTORICO_KEY, JSON.stringify(lista));
};

// 2. Abre a janelinha (Versão Visual Melhorada)
window.abrirHistoricoAparelho = function() {
    let lista = JSON.parse(localStorage.getItem(HISTORICO_KEY) || '[]');
    
    let htmlItens = lista.length === 0 
        ? '<div class="text-center p-5 text-secondary"><i class="bi bi-clock-history fs-1"></i><p class="mt-2">Nada aqui ainda.</p></div>'
        : lista.map(item => {
            const dataObj = new Date(item.data);
            const dataStr = dataObj.toLocaleDateString('pt-BR');
            const horaStr = dataObj.toLocaleTimeString('pt-BR').slice(0,5);
            
            // Lógica visual: Se tiver o separador "•", a gente quebra em duas linhas
            let destaque = item.titulo;
            let detalhe = "";
            
            if (item.titulo.includes('•')) {
                const partes = item.titulo.split('•');
                destaque = partes[0].trim(); // A parte do valor (Ex: 12x R$ 200)
                detalhe = partes[1].trim();  // A parte do nome (Ex: iPhone 11)
            }

            return `
            <div class="mb-2 p-3 rounded-3" onclick="copiarItemHistorico('${item.id}')" 
                 style="cursor: pointer; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); transition: all 0.2s;">
                
                <div class="d-flex justify-content-between align-items-start">
                    <div style="flex: 1;">
                        <div class="fw-bold text-success mb-1" style="font-size: 1.1rem;">${destaque}</div>
                        ${detalhe ? `<div class="text-light opacity-75 small"><i class="bi bi-phone"></i> ${detalhe}</div>` : ''}
                    </div>
                    
                    <div class="text-end ms-2">
                        <small class="d-block text-secondary" style="font-size: 0.7rem;">${dataStr}</small>
                        <small class="d-block text-secondary" style="font-size: 0.7rem;">${horaStr}</small>
                    </div>
                </div>
                
                <div class="mt-2 pt-2 border-top border-secondary border-opacity-25 d-flex justify-content-end">
                    <small class="text-info" style="font-size: 0.75rem;"><i class="bi bi-clipboard"></i> Toque para copiar</small>
                </div>
            </div>`;
        }).join('');

    const modalHtml = `
    <div class="custom-modal-overlay active" id="modalHistApp" style="z-index: 10000; display: flex;">
        <div class="custom-modal-content" style="width: 450px; max-height: 85vh; display: flex; flex-direction: column; background: #1a1d21;">
            <div class="d-flex justify-content-between align-items-center mb-3 pb-2 border-bottom border-secondary border-opacity-25">
                <h5 class="mb-0 text-white"><i class="bi bi-clock-history text-warning me-2"></i>Histórico</h5>
                <button class="btn-back" onclick="document.getElementById('modalHistApp').remove()"><i class="bi bi-x-lg"></i></button>
            </div>
            <div class="overflow-auto flex-grow-1 px-1">${htmlItens}</div>
            <button class="btn btn-outline-danger btn-sm mt-3 w-100" onclick="localStorage.removeItem('${HISTORICO_KEY}'); document.getElementById('modalHistApp').remove();">
                <i class="bi bi-trash"></i> Limpar Histórico
            </button>
        </div>
    </div>`;

    // Remove anterior se existir para não duplicar
    const anterior = document.getElementById('modalHistApp');
    if(anterior) anterior.remove();

    const div = document.createElement('div');
    div.innerHTML = modalHtml;
    document.body.appendChild(div.firstElementChild);
};

// 3. Copia do histórico
window.copiarItemHistorico = function(id) {
    let lista = JSON.parse(localStorage.getItem(HISTORICO_KEY) || '[]');
    const item = lista.find(i => i.id == id);
    if(item) {
        const txt = document.createElement("textarea");
        txt.value = item.texto;
        document.body.appendChild(txt);
        txt.select();
        document.execCommand('copy');
        document.body.removeChild(txt);
        document.getElementById('modalHistApp').remove();
        showCustomModal({ message: "Copiado novamente! ✅" });
    }
};

// ============================================================



// ============================================================
// 🗑️ SISTEMA DE LIXEIRA (SOFT DELETE)
// ============================================================

// 1. MOVER PARA LIXEIRA (Substitui o apagar imediato)
async function moverParaLixeira(id) {
    try {
        // Pega o item original
        const colAtual = ctwDocCol(), lixeira = ctwDocLixeira();
        const snapshot = await get(ref(db, `${colAtual}/${id}`));
        if (snapshot.exists()) {
            const dados = snapshot.val();
            
            // Adiciona data de exclusão
            dados.deletedAt = Date.now(); 
            dados.originalId = id; // Guarda o ID original por segurança

            // 1. Salva na pasta de lixo
            await set(ref(db, `${lixeira}/${id}`), dados);
            
            // 2. Remove da pasta principal
            await remove(ref(db, `${colAtual}/${id}`));
            // Valor líquido (dev): o registro ligado à garantia vai junto (recalcula-se se ela voltar)
            if (window.ctwEhDev && window.ctwEhDev()) window.ctwCarregarModulo('fechamentoia').then(m => m.removerDaGarantia(id)).catch(() => {});
            
            showCustomModal({ message: "Item movido para a lixeira! 🗑️" });
        }
    } catch (error) {
        console.error(error);
        alert("Erro ao mover para lixeira: " + error.message);
    }
}

// ============================================================
// CORREÇÃO: PENDURAR AS FUNÇÕES NO 'WINDOW' PARA O BOTÃO FUNCIONAR
// ============================================================

// 2. RESTAURAR DA LIXEIRA (Agora visível para o botão)
window.restaurarDaLixeira = async function(id) {
    try {
        const lixeira = ctwDocLixeira();
        const snapshot = await get(ref(db, `${lixeira}/${id}`));
        if (snapshot.exists()) {
            const dados = snapshot.val();
            
            // Remove dados de controle da lixeira
            if(dados.deletedAt) delete dados.deletedAt;
            if(dados.originalId) delete dados.originalId;

            // 1. Devolve para a pasta de origem (bookips ou orcamentos, conforme o próprio documento)
            await set(ref(db, `${ctwColDoDoc(dados)}/${id}`), dados);
            
            // 2. Remove da lixeira
            await remove(ref(db, `${lixeira}/${id}`));
            
            // Recarrega a lista para sumir o item restaurado
            abrirLixeiraModal(); 
            
            // Atualiza o histórico principal se estiver aberto atrás
            if(typeof loadBookipHistory === 'function') loadBookipHistory();

            showCustomModal({ message: "Item restaurado com sucesso! ♻️" });
        }
    } catch (error) {
        console.error(error);
        alert("Erro ao restaurar: " + error.message);
    }
};

window.excluirPermanente = async function(id) {
    // 1. O NOME CERTO É 'modalLixeiraOverlay', não 'trashModal'
    const modalEl = document.getElementById('modalLixeiraOverlay');
    
    if (modalEl) {
        console.log("Lixeira encontrada, removendo agora...");
        // Remove o elemento inteiro da tela na hora!
        modalEl.remove(); 
        
        // Limpa o fundo escuro se o Bootstrap tiver criado um
        const backdrop = document.querySelector('.modal-backdrop');
        if (backdrop) backdrop.remove();
        
        // Destrava o scroll do site
        document.body.classList.remove('modal-open');
        document.body.style.overflow = '';
    }

    // 2. AGORA CHAMA O "TEM CERTEZA"
    showCustomModal({
        message: "Tem certeza? Isso apagará o item PARA SEMPRE.",
        confirmText: "Sim, Adeus",
        onConfirm: async () => {
            try {
                // Deleta do Firebase usando o caminho que está no seu app.js
                await remove(ref(db, `${ctwDocLixeira()}/${id}`));
                
                // Recarrega a lixeira para mostrar que o item sumiu
                abrirLixeiraModal();
                
                showCustomModal({ message: "Item apagado permanentemente." });
            } catch (error) {
                alert("Erro ao excluir: " + error.message);
                abrirLixeiraModal(); // Tenta voltar se der erro
            }
        },
        onCancel: () => {
            // Se desistir de apagar, mostra a lixeira de volta
            abrirLixeiraModal();
        }
    });
};




// 4. LIMPEZA AUTOMÁTICA (15 DIAS)
async function limparLixeiraAutomatico() {
    const agora = Date.now();
    const DIAS_EM_MS = 15 * 24 * 60 * 60 * 1000; // 15 dias em milissegundos

    const updates = {};
    let count = 0;

    const snapshot = await get(ref(db, 'trash_bookips'));
    if (snapshot.exists()) {
        const lixo = snapshot.val();
        Object.keys(lixo).forEach(key => {
            const item = lixo[key];
            if (item.deletedAt && (agora - item.deletedAt > DIAS_EM_MS)) {
                updates[`trash_bookips/${key}`] = null; // Marca para deletar
                count++;
            }
        });
    }

    if (count > 0) {
        await update(ref(db), updates);
        console.log(`🧹 Faxina: ${count} itens antigos removidos da lixeira.`);
    }
}

// Roda a limpeza apenas após autenticação estar pronta
setTimeout(function() {
    if (typeof db !== 'undefined' && typeof isAuthReady !== 'undefined' && isAuthReady) {
        limparLixeiraAutomatico();
    }
}, 8000); 


// ============================================================
// 🗑️ INTERFACE DA LIXEIRA (ADICIONAR NO FINAL DO ARQUIVO)
// ============================================================

window.abrirLixeiraModal = function() {
    // 1. Cria o Modal na hora (HTML Dinâmico)
    const modalHtml = `
    <div class="custom-modal-overlay active" id="modalLixeiraOverlay" style="z-index: 10000; display: flex;">
        <div class="custom-modal-content" style="width: 500px; max-height: 85vh; display: flex; flex-direction: column; background: #1a1d21;">
            <div class="d-flex justify-content-between align-items-center mb-3 pb-2 border-bottom border-secondary border-opacity-25">
                <h5 class="mb-0 text-white"><i class="bi bi-trash text-danger me-2"></i>Lixeira (Recuperar)</h5>
                <button class="btn-back" onclick="document.getElementById('modalLixeiraOverlay').remove()"><i class="bi bi-x-lg"></i></button>
            </div>
            
            <div id="listaLixeiraContent" class="overflow-auto flex-grow-1 px-1">
                <div class="text-center p-4"><div class="spinner-border text-light"></div></div>
            </div>
            
            <div class="mt-3 pt-2 border-top border-secondary border-opacity-25 text-center">
                <small class="text-secondary">Itens com mais de 15 dias são apagados sozinhos.</small>
            </div>
        </div>
    </div>`;

    // Remove anterior se existir para não duplicar
    const anterior = document.getElementById('modalLixeiraOverlay');
    if(anterior) anterior.remove();

    const div = document.createElement('div');
    div.innerHTML = modalHtml;
    document.body.appendChild(div.firstElementChild);

    // 2. Carrega os dados do Firebase (trash_bookips; cada tela filtra os documentos do seu tipo)
    // ATENÇÃO: Certifique-se que 'db', 'ref' e 'onValue' estão importados/disponíveis
    const trashRef = ref(db, ctwDocLixeira());
    
    onValue(trashRef, (snapshot) => {
        const container = document.getElementById('listaLixeiraContent');
        if(!container) return; // Se o modal já fechou, para tudo

        const data = snapshot.exists() ? snapshot.val() : {};
        const lista = Object.keys(data).map(key => ({ id: key, ...data[key] })).filter(ctwDocDaTelaAtual);
        if (!lista.length) {
            container.innerHTML = '<div class="text-center p-5 text-secondary"><i class="bi bi-check-circle fs-1"></i><p class="mt-2">Lixeira vazia.</p></div>';
            return;
        }
        
        // Ordena: Excluídos mais recentemente primeiro
        lista.sort((a, b) => b.deletedAt - a.deletedAt);

        container.innerHTML = lista.map(item => {
            const dataDel = item.deletedAt ? new Date(item.deletedAt).toLocaleDateString() : '---';
            
            // Calcula dias restantes para exclusão automática
            const diasPassados = Math.floor((Date.now() - item.deletedAt) / (1000 * 60 * 60 * 24));
            const diasRestantes = 15 - diasPassados;
            
            // Calcula valor total do documento para exibir
            const totalDoc = (item.items || []).reduce((acc, i) => acc + (parseFloat(i.valor||0) * (parseInt(i.qtd)||1)), 0);

            return `
            <div class="mb-2 p-3 rounded-3 d-flex justify-content-between align-items-center" 
                 style="background: rgba(220, 53, 69, 0.1); border: 1px solid rgba(220, 53, 69, 0.3);">
                
                <div class="text-start">
                    <div class="fw-bold text-light">${item.nome || 'Sem Nome'}</div>
                    <div class="small text-secondary">Doc: ${ctwNumDocFmt(item)} • R$ ${totalDoc.toLocaleString('pt-BR', {minimumFractionDigits: 2})}</div>
                    <div class="small text-danger" style="font-size: 0.75rem;">
                        Apagado em: ${dataDel} (Expira em ${diasRestantes} dias)
                    </div>
                </div>

                <div class="d-flex gap-2">
                    <button class="btn btn-sm btn-success" onclick="restaurarDaLixeira('${item.id}')" title="Restaurar">
                        <i class="bi bi-arrow-counterclockwise"></i>
                    </button>
                    <button class="btn btn-sm btn-outline-danger" onclick="excluirPermanente('${item.id}')" title="Excluir Agora">
                        <i class="bi bi-x-lg"></i>
                    </button>
                </div>
            </div>`;
        }).join('');
    }, { onlyOnce: true }); // Lê apenas uma vez para economizar dados
};

// ============================================================
// CORREÇÃO: LÓGICA DO SELECT DE GARANTIA (Manual vs Padrão)
// ============================================================
const selectValidadeOrc = document.getElementById('orcValidadeSelect');
const inputValidadeOrc = document.getElementById('orcValidadeCustomInput');
if (selectValidadeOrc && inputValidadeOrc) {
    selectValidadeOrc.addEventListener('change', function() {
        const manual = this.value === 'custom';
        inputValidadeOrc.classList.toggle('hidden', !manual);
        if (manual) inputValidadeOrc.focus(); else inputValidadeOrc.value = '';
    });
}

const selectGarantia = document.getElementById('bookipGarantiaSelect');
const inputGarantiaManual = document.getElementById('bookipGarantiaCustomInput');

if (selectGarantia && inputGarantiaManual) {
    selectGarantia?.addEventListener('change', function() {
        if (this.value === 'custom') {
            // Se escolheu Manual, mostra o campo e já coloca o cursor lá
            inputGarantiaManual.classList.remove('hidden');
            inputGarantiaManual.focus();
        } else {
            // Se escolheu outra coisa, esconde o campo
            inputGarantiaManual.classList.add('hidden');
            inputGarantiaManual.value = ''; // Opcional: limpa o valor
        }
    });
}

        });


// → Movido para bookip.js: abrirFotoBookip

// ============================================================
// EXPORTS — expõe funções para os módulos externos
// Necessário porque app.js é type="module" e funções são locais
// ============================================================
window.showMainSection       = showMainSection;
window.showCustomModal       = showCustomModal;

// ============================================================
// 🔔 PREFERÊNCIAS DE NOTIFICAÇÃO — painel granular
// ============================================================
(function() {
    var PREFS_KEY = 'ctwNotifPrefs';

    function getPrefs() {
        try {
            var raw = safeStorage.getItem(PREFS_KEY);
            if (raw) { var p = JSON.parse(raw); return { aniversarios: p.aniversarios !== false, reparos: p.reparos !== false }; }
        } catch(e) {}
        return { aniversarios: true, reparos: true };
    }
    function savePrefs(p) { safeStorage.setItem(PREFS_KEY, JSON.stringify(p)); }

    function updateLabels(prefs) {
        var parts = ['📢'];
        if (prefs.aniversarios) parts.push('🎂');
        if (prefs.reparos)      parts.push('🔧');
        var label = parts.join(' ');
        var el1 = document.getElementById('notifPrefLabel');
        var el2 = document.getElementById('notifPrefLabelSheet');
        if (el1) el1.textContent = label;
        if (el2) el2.textContent = label;
    }

    // Abre/fecha painel bottom-sheet
    window.toggleNotifPref = function() {
        var existing = document.getElementById('_notifPrefPanel');
        if (existing) { existing.remove(); return; }
        var prefs = getPrefs();
        var cur = Object.assign({}, prefs);

        var panel = document.createElement('div');
        panel.id = '_notifPrefPanel';
        panel.style.cssText = 'position:fixed;inset:0;z-index:30000;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.65);';

        function cbHtml(on) {
            return on ? '<span style="width:22px;height:22px;border-radius:6px;background:var(--primary-color,#00e5ff);display:flex;align-items:center;justify-content:center;font-size:.85rem;color:#000;font-weight:900;">✓</span>'
                      : '<span style="width:22px;height:22px;border-radius:6px;border:2px solid rgba(255,255,255,.2);display:flex;align-items:center;justify-content:center;"></span>';
        }

        function row(id, icon, bg, color, title, sub, key) {
            return '<div id="_np_' + id + '" style="display:flex;align-items:center;gap:14px;padding:14px 22px;cursor:pointer;">'
                + '<div style="width:42px;height:42px;border-radius:12px;background:' + bg + ';color:' + color + ';display:flex;align-items:center;justify-content:center;font-size:1.3rem;flex-shrink:0;">' + icon + '</div>'
                + '<div style="flex:1;"><div style="font-size:.9rem;font-weight:600;">' + title + '</div><div style="font-size:.72rem;color:var(--text-secondary,#8899aa);">' + sub + '</div></div>'
                + '<div id="_npcb_' + key + '">' + cbHtml(cur[key]) + '</div>'
                + '</div>';
        }

        panel.innerHTML = '<div style="background:var(--bg-color,#0b1325);border-radius:24px 24px 0 0;padding:0 0 env(safe-area-inset-bottom,16px);width:100%;max-width:480px;">'
            + '<style>@keyframes _npUp{from{transform:translateY(100%)}to{transform:translateY(0)}}</style>'
            + '<div style="animation:_npUp .28s cubic-bezier(.34,1.56,.64,1);">'
            + '<div style="width:40px;height:4px;background:rgba(255,255,255,.15);border-radius:99px;margin:14px auto 18px;"></div>'
            + '<div style="font-weight:700;font-size:1rem;color:var(--text-color,#fff);padding:0 22px 14px;display:flex;align-items:center;gap:8px;"><i class="bi bi-bell-fill" style="color:var(--primary-color,#00e5ff);"></i> Preferências de Notificação</div>'
            + '<div style="display:flex;align-items:center;gap:14px;padding:14px 22px;opacity:.5;">'
            +   '<div style="width:42px;height:42px;border-radius:12px;background:rgba(0,229,255,.12);color:#00e5ff;display:flex;align-items:center;justify-content:center;font-size:1.3rem;">📢</div>'
            +   '<div style="flex:1;"><div style="font-size:.9rem;font-weight:600;">Avisos do administrador</div><div style="font-size:.72rem;color:var(--text-secondary,#8899aa);">Comunicados e novidades</div></div>'
            +   '<span style="font-size:.65rem;font-weight:700;padding:2px 8px;border-radius:99px;background:rgba(239,68,68,.15);color:#ef4444;border:1px solid rgba(239,68,68,.3);">Obrigatório</span>'
            + '</div>'
            + '<div style="height:1px;background:rgba(255,255,255,.07);margin:0 22px;"></div>'
            + row('aniv','🎂','rgba(251,146,60,.12)','#fb923c','Aniversários de clientes','Alerta no dia do aniversário','aniversarios')
            + row('rep','🔧','rgba(168,85,247,.12)','#a855f7','Alertas de reparo','Prazos próximos e vencidos','reparos')
            + '<button id="_npSaveBtn" style="width:calc(100% - 32px);margin:14px 16px 0;padding:14px;border:none;border-radius:14px;background:var(--primary-color,#00e5ff);color:#000;font-weight:700;font-size:.95rem;cursor:pointer;">Salvar preferências</button>'
            + '</div></div>';

        panel?.addEventListener('click', function(e) { if (e.target === panel) panel.remove(); });
        document.body.appendChild(panel);

        ['aniversarios','reparos'].forEach(function(key) {
            var idMap = { aniversarios:'aniv', reparos:'rep' };
            var _npBtn = document.getElementById('_np_' + idMap[key]);
            if (_npBtn) _npBtn?.addEventListener('click', function() {
                cur[key] = !cur[key];
                var _npcb = document.getElementById('_npcb_' + key);
                if (_npcb) _npcb.innerHTML = cbHtml(cur[key]);
            });
        });
        var _npSaveBtn = document.getElementById('_npSaveBtn');
        if (_npSaveBtn) _npSaveBtn?.addEventListener('click', function() {
            savePrefs(cur);
            updateLabels(cur);
            panel.remove();
            if (typeof window.updateNotificationUI === 'function') window.updateNotificationUI(window._currentNotifications || []);
        });
    };

    window.getNotifPref = function() { return getPrefs(); };

    window.filterNotifsByPref = function(notifications) {
        var prefs = getPrefs();
        return notifications.filter(function(n) {
            if (n.isGeneral)  return true;
            if (n.isBirthday) return prefs.aniversarios;
            if (n.repairId)   return prefs.reparos;
            return true;
        });
    };

    function init() { updateLabels(getPrefs()); }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        setTimeout(init, 500);
    }
})();

// ============================================================
// 📸 AVATAR DO USUÁRIO
// ============================================================
(function() {

    var CLD_URL    = 'https://api.cloudinary.com/v1_1/dmvynrze6/image/upload';
    var CLD_PRESET = 'g8rdi3om';

    function comprimirAvatar(file) {
        return new Promise(function(resolve, reject) {
            var img = new Image();
            var objectUrl = URL.createObjectURL(file);
            img.onload = function() {
                URL.revokeObjectURL(objectUrl);
                var MAX = 256, w = img.width, h = img.height, side = Math.min(w, h);
                var canvas = document.createElement('canvas');
                canvas.width = MAX; canvas.height = MAX;
                canvas.getContext('2d').drawImage(img, (w-side)/2, (h-side)/2, side, side, 0, 0, MAX, MAX);
                canvas.toBlob(function(blob) { resolve(blob); }, 'image/webp', 0.82);
            };
            img.onerror = function() { URL.revokeObjectURL(objectUrl); reject(new Error('Imagem inválida')); };
            img.src = objectUrl;
        });
    }

    async function uploadCloudinary(blob) {
        var fd = new FormData();
        fd.append('file', blob, 'avatar.webp');
        fd.append('upload_preset', CLD_PRESET);
        fd.append('folder', 'bookip_fotos');
        var r = await fetch(CLD_URL, { method: 'POST', body: fd });
        if (!r.ok) throw new Error('Cloudinary HTTP ' + r.status);
        var data = await r.json();
        if (!data.secure_url) throw new Error('Cloudinary sem URL');
        return data.secure_url;
    }

    function getCacheKey(nome) {
        return 'ctwAvatar_' + (nome || '').toLowerCase().replace(/\s+/g, '_');
    }

    // Aplica a foto nos elementos da tela
    function aplicarAvatar(url) {
        if (typeof window.ctwPintarAvatar === 'function') window.ctwPintarAvatar(url);
    }

    // Carrega avatar: teamProfilesList → localStorage
    function loadAvatar() {
        var nome = localStorage.getItem('ctwUserProfile') || '';
        if (!nome) { aplicarAvatar(null); return; }

        // 1. teamProfilesList (já em memória, vindo do Firebase)
        var lista = window.teamProfilesList || {};
        for (var id in lista) {
            if ((lista[id].name || '').toLowerCase() === nome.toLowerCase()) {
                if (lista[id].avatarUrl) {
                    aplicarAvatar(lista[id].avatarUrl);
                    // Atualiza cache local com o valor do Firebase
                    localStorage.setItem(getCacheKey(nome), lista[id].avatarUrl);
                    return;
                }
                break;
            }
        }
        // 2. Cache localStorage
        aplicarAvatar(localStorage.getItem(getCacheKey(nome)) || null);
    }

    // Salva no Firebase em background (não bloqueia a UX)
    function salvarFirebaseBackground(nome, url) {
        // Tenta imediatamente; se não puder, agenda retry
        function tentar(vez) {
            if (vez > 20) return;
            var _db     = window._firebaseDB;
            var _ref    = window._dbRef;
            var _update = window._dbUpdate;
            var lista   = window.teamProfilesList || {};
            var profId  = null;

            for (var id in lista) {
                if ((lista[id].name || '').toLowerCase() === nome.toLowerCase()) { profId = id; break; }
            }
            // Fallback cache_equipe_local
            if (!profId) {
                try {
                    var c = JSON.parse(localStorage.getItem('cache_equipe_local') || '{}');
                    for (var cid in c) {
                        if ((c[cid].name || '').toLowerCase() === nome.toLowerCase()) { profId = cid; break; }
                    }
                } catch(e) {}
            }

            if (!_db || !_ref || !_update || !profId) {
                setTimeout(function() { tentar(vez + 1); }, 2000);
                return;
            }

            _update(_ref(_db, 'team_profiles/' + profId), { avatarUrl: url })
                .then(function() {
                    console.log('[Avatar] ✅ Firebase salvo para', nome);
                    // Atualiza memória local para que outros reads encontrem
                    if (window.teamProfilesList && window.teamProfilesList[profId]) {
                        window.teamProfilesList[profId].avatarUrl = url;
                    }
                })
                .catch(function(e) { console.warn('[Avatar] Firebase erro:', e.message); });
        }
        tentar(1);
    }

    function initAvatar() {
        loadAvatar();
        var input = document.getElementById('avatarPhotoInput');
        if (!input) return;

        input?.addEventListener('change', async function(e) {
            var file = e.target.files[0];
            input.value = '';
            if (!file) return;
            try {
                var blob = await comprimirAvatar(file);
                var nome = localStorage.getItem('ctwUserProfile') || '';

                // 1. Preview imediato
                var previewUrl = URL.createObjectURL(blob);
                aplicarAvatar(previewUrl);

                // 2. Upload Cloudinary
                var url = await uploadCloudinary(blob);

                // 3. Salvar localmente E em memória (garante exibição imediata no sheet)
                localStorage.setItem(getCacheKey(nome), url);
                // Atualiza teamProfilesList em memória para syncSheetProfile encontrar
                var lista = window.teamProfilesList || {};
                for (var id in lista) {
                    if ((lista[id].name || '').toLowerCase() === nome.toLowerCase()) {
                        window.teamProfilesList[id].avatarUrl = url;
                        break;
                    }
                }
                aplicarAvatar(url);

                // 4. Salvar no Firebase em background (não bloqueia)
                salvarFirebaseBackground(nome, url);

            } catch(err) {
                console.error('[Avatar] erro:', err.message);
                if (typeof showCustomModal === 'function') {
                    showCustomModal({ message: '❌ Erro ao processar foto.' });
                }
            }
        });
    }

    // Recarrega ao trocar perfil
    if (typeof window.setProfile === 'function') {
        var _orig = window.setProfile;
        window.setProfile = function(nome) { _orig(nome); setTimeout(loadAvatar, 300); };
    }

    window._loadAvatar = loadAvatar;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() { setTimeout(initAvatar, 400); });
    } else {
        setTimeout(initAvatar, 400);
    }
})();

window.setupNotificationListeners = setupNotificationListeners;
window.escapeHtml            = typeof escapeHtml === 'function' ? escapeHtml : (s) => s;
window.safeStorage           = safeStorage;
window.checkedItems          = checkedItems;
window.saveCheckedItems      = typeof saveCheckedItems === 'function' ? saveCheckedItems : null;
window.updateProductInDB     = typeof updateProductInDB === 'function' ? updateProductInDB : null;
window.filterStockProducts   = typeof filterStockProducts === 'function' ? filterStockProducts : null;
window.colorPalette          = typeof colorPalette !== 'undefined' ? colorPalette : [];
// window.products já é atualizado diretamente via listener do Firebase
window.updateNotificationUI  = updateNotificationUI;
// db exposto via window._firebaseDB no onAuthStateChanged (ver abaixo)


// ============================================================
// 👥 GERENCIAMENTO DE PERFIS — painel no admin, senha 220390
// ============================================================
(function() {
    var ADMIN_SENHA = '220390';

    // Abre o painel com verificação de senha
    window.abrirGerenciarPerfis = function() {
        if (window.ctwEhDev && window.ctwEhDev()) { _renderPerfilPanel(); return; }
        var ov = document.createElement('div');
        ov.id = '_gPerfisSenhaOv';
        ov.style.cssText = 'position:fixed;inset:0;z-index:25000;background:rgba(0,0,0,.88);display:flex;align-items:center;justify-content:center;padding:20px;';
        ov.innerHTML = `
            <div style="background:var(--bg-color,#0b1325);border:1px solid var(--glass-border);border-radius:20px;padding:24px;width:100%;max-width:340px;display:flex;flex-direction:column;gap:14px;">
                <div style="font-weight:700;font-size:1rem;color:var(--text-color);">🔐 Senha do Administrador</div>
                <input id="_gPerfisSenhaInput" type="password" class="form-control" placeholder="Senha de acesso" style="text-align:center;letter-spacing:4px;font-size:1.1rem;" autocomplete="off">
                <div style="display:flex;gap:10px;">
                    <button id="_gPerfisSenhaCancel" class="btn btn-outline-secondary flex-fill">Cancelar</button>
                    <button id="_gPerfisSenhaOk"     class="btn btn-primary flex-fill">Entrar</button>
                </div>
            </div>
        `;
        document.body.appendChild(ov);
        var inp = document.getElementById('_gPerfisSenhaInput');
        setTimeout(function(){ if(inp) inp.focus(); }, 80);

        function check() {
            var val = inp ? inp.value.trim() : '';
            ov.remove();
            if(val === ADMIN_SENHA) {
                _renderPerfilPanel();
            } else {
                if(typeof showCustomModal === 'function') showCustomModal({ message: '❌ Senha incorreta.' });
            }
        }
        var _gSOk = document.getElementById('_gPerfisSenhaOk');
        var _gSCan = document.getElementById('_gPerfisSenhaCancel');
        if (_gSOk) _gSOk?.addEventListener('click', check);
        if (_gSCan) _gSCan?.addEventListener('click', function(){ ov.remove(); });
        if(inp) inp?.addEventListener('keydown', function(e){ if(e.key==='Enter') check(); });
    };

    function _renderPerfilPanel() {
        var existing = document.getElementById('_gPerfisPanel');
        if(existing) existing.remove();

        var panel = document.createElement('div');
        panel.id = '_gPerfisPanel';
        panel.style.cssText = 'position:fixed;inset:0;z-index:24000;background:var(--bg-color,#0b1325);display:flex;flex-direction:column;overflow:hidden;';

        panel.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;padding:18px 20px;border-bottom:1px solid var(--glass-border);flex-shrink:0;">
                <span style="font-weight:700;font-size:1.05rem;color:var(--text-color);">👥 Perfis e Usuários</span>
                <button id="_gPerfisClose" style="background:rgba(255,255,255,.08);border:none;color:var(--text-secondary);border-radius:50%;width:32px;height:32px;font-size:.85rem;cursor:pointer;display:flex;align-items:center;justify-content:center;">✕</button>
            </div>
            <div id="_gPerfisList" style="flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;-webkit-overflow-scrolling:touch;"></div>
            <div style="padding:14px 16px 20px;border-top:1px solid var(--glass-border);flex-shrink:0;">
                <button id="_gPerfisAddBtn" class="btn btn-outline-success w-100 py-2">
                    <i class="bi bi-plus-lg"></i> Adicionar Novo Perfil
                </button>
            </div>
        `;
        document.body.appendChild(panel);

        var _gClose = document.getElementById('_gPerfisClose');
        var _gAdd = document.getElementById('_gPerfisAddBtn');
        if (_gClose) _gClose?.addEventListener('click', function(){ panel.remove(); });
        if (_gAdd) _gAdd?.addEventListener('click', _addPerfil);
        _loadPerfis();
    }

    function _loadPerfis() {
        var container = document.getElementById('_gPerfisList');
        if(!container) return;
        if(!teamProfilesList || Object.keys(teamProfilesList).length === 0) {
            container.innerHTML = '<div style="text-align:center;color:var(--text-secondary);padding:40px 0;">Nenhum perfil encontrado.</div>';
            return;
        }
        var arr = Object.entries(teamProfilesList).map(function(e){ return Object.assign({id:e[0]}, e[1]); });
        arr.sort(function(a,b){ return (a.createdAt||a.id).localeCompare(b.createdAt||b.id); });

        container.innerHTML = '';
        arr.forEach(function(p) {
            var card = document.createElement('div');
            card.style.cssText = 'background:var(--glass-bg);border:1px solid var(--glass-border);border-radius:16px;padding:14px 16px;display:flex;align-items:center;gap:12px;';
            var cores = ['#EF5350','#2979FF','#00E676','#FFD600','#AB47BC','#FF7043'];
            var cor = cores[p.name.length % cores.length];
            var temSenha = !!p.senha;
            var isCurrent = p.name === currentUserProfile;

            card.innerHTML = `
                <div style="width:42px;height:42px;border-radius:50%;background:${cor};display:flex;align-items:center;justify-content:center;font-weight:800;font-size:1.1rem;color:#fff;flex-shrink:0;">${p.name.charAt(0).toUpperCase()}</div>
                <div style="flex:1;min-width:0;">
                    <div style="font-weight:700;font-size:.9rem;color:var(--text-color);">${p.name} ${p.dev === true ? '<span style="font-size:.6rem;background:#7c3aed;color:#fff;padding:1px 6px;border-radius:6px;margin-left:4px;">DEV</span>' : ''} ${p.gestor === true ? '<span style="font-size:.6rem;background:#f5b84a;color:#2a1c00;padding:1px 6px;border-radius:6px;margin-left:4px;">GESTOR</span>' : ''} ${isCurrent ? '<span style="font-size:.6rem;background:#10b981;color:#fff;padding:1px 6px;border-radius:999px;vertical-align:middle;">VOCÊ</span>' : ''}</div>
                    <div style="font-size:.72rem;color:var(--text-secondary);margin-top:2px;">${temSenha ? '🔐 Senha definida' : '🔓 Sem senha'}</div>
                </div>
                <button data-pid="${p.id}" data-pname="${p.name}" data-psenha="${p.senha||''}" class="_gPerfisEditBtn" style="background:rgba(59,130,246,.12);border:1px solid rgba(59,130,246,.25);color:#3b82f6;border-radius:8px;padding:6px 10px;font-size:.72rem;cursor:pointer;white-space:nowrap;">✏️ Editar</button>
                <button data-pid="${p.id}" data-pname="${p.name}" class="_gPerfisDelBtn" style="background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.2);color:#ef4444;border-radius:8px;padding:6px 10px;font-size:.72rem;cursor:pointer;">🗑</button>
            `;
            container.appendChild(card);
        });

        container.querySelectorAll('._gPerfisEditBtn').forEach(function(btn){
            btn?.addEventListener('click', function(){ _editPerfil(btn.dataset.pid, btn.dataset.pname, btn.dataset.psenha); });
        });
        container.querySelectorAll('._gPerfisDelBtn').forEach(function(btn){
            btn?.addEventListener('click', function(){ _deletePerfil(btn.dataset.pid, btn.dataset.pname); });
        });
    }

    function _editPerfil(pid, nome, senhaAtual) {
        var ov = document.createElement('div');
        ov.style.cssText = 'position:fixed;inset:0;z-index:26000;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;padding:20px;';
        ov.innerHTML = `
            <div style="background:var(--bg-color,#0b1325);border:1px solid var(--glass-border);border-radius:20px;padding:24px;width:100%;max-width:360px;display:flex;flex-direction:column;gap:16px;">

                <div style="font-weight:700;font-size:1rem;color:var(--text-color);">✏️ Editar Perfil</div>

                <!-- Nome -->
                <div>
                    <label style="font-size:.75rem;color:var(--text-secondary);margin-bottom:4px;display:block;">Nome</label>
                    <input id="_editPerfilNome" class="form-control" type="text" value="${nome}" autocomplete="off">
                </div>

                <!-- Bloco de senha -->
                <div style="background:rgba(255,255,255,0.04);border:1px solid var(--glass-border);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px;">

                    ${senhaAtual ? `
                    <!-- Tem senha: mostra status + opções -->
                    <div style="display:flex;align-items:center;gap:8px;">
                        <span style="font-size:1.1rem;">🔐</span>
                        <span style="font-size:.78rem;color:var(--text-color);font-weight:600;">Senha definida</span>
                    </div>

                    <div id="_editSenhaOpcoes" style="display:flex;flex-direction:column;gap:8px;">
                        <button id="_btnAlterarSenha" style="background:rgba(59,130,246,.12);border:1px solid rgba(59,130,246,.3);color:#3b82f6;border-radius:8px;padding:8px;font-size:.75rem;cursor:pointer;font-weight:600;">
                            🔄 Alterar senha
                        </button>
                        <button id="_btnRemoverSenha" style="background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.3);color:#ef4444;border-radius:8px;padding:8px;font-size:.75rem;cursor:pointer;font-weight:600;">
                            🔓 Remover senha (deixar sem senha)
                        </button>
                    </div>

                    <div id="_novaSenhaContainer" style="display:none;">
                        <label style="font-size:.72rem;color:var(--text-secondary);margin-bottom:4px;display:block;">Nova senha</label>
                        <input id="_editPerfilSenha" class="form-control" type="password" placeholder="Digite a nova senha..." autocomplete="new-password">
                    </div>

                    <div id="_removerSenhaConfirm" style="display:none;background:rgba(239,68,68,.08);border:1px solid rgba(239,68,68,.2);border-radius:8px;padding:10px;font-size:.75rem;color:#ef4444;line-height:1.4;">
                        ⚠️ A senha será <strong>removida</strong> ao salvar. Este perfil ficará sem proteção.
                    </div>
                    ` : `
                    <!-- Sem senha: mostra campo direto -->
                    <div style="display:flex;align-items:center;gap:8px;margin-bottom:2px;">
                        <span style="font-size:1.1rem;">🔓</span>
                        <span style="font-size:.78rem;color:var(--text-secondary);">Sem senha definida</span>
                    </div>
                    <label style="font-size:.72rem;color:var(--text-secondary);margin-bottom:2px;display:block;">Definir senha (opcional)</label>
                    <input id="_editPerfilSenha" class="form-control" type="password" placeholder="Deixe vazio para continuar sem senha..." autocomplete="new-password">
                    `}
                </div>

                <label style="display:flex;align-items:flex-start;gap:10px;background:rgba(255,255,255,0.04);border:1px solid var(--glass-border);border-radius:12px;padding:12px;cursor:pointer;">
                    <input id="_editPerfilDev" type="checkbox" ${((window.teamProfilesList || {})[pid] || {}).dev === true ? 'checked' : ''} style="width:20px;height:20px;margin-top:2px;flex-shrink:0;">
                    <span style="font-size:.78rem;color:var(--text-color);line-height:1.35;"><b>🛠 Perfil Dev</b><br><span style="color:var(--text-secondary);">Não pede a senha 220390 e mostra telas extras (Sincronizar preços e Alterar no WhatsApp).</span></span>
                </label>

                ${(window.ctwPerfilDev && window.ctwPerfilDev()) ? `
                <label style="display:flex;align-items:flex-start;gap:10px;background:rgba(245,184,74,.08);border:1px solid rgba(245,184,74,.35);border-radius:12px;padding:12px;cursor:pointer;">
                    <input id="_editPerfilGestor" type="checkbox" ${((window.teamProfilesList || {})[pid] || {}).gestor === true ? 'checked' : ''} style="width:20px;height:20px;margin-top:2px;flex-shrink:0;">
                    <span style="font-size:.78rem;color:var(--text-color);line-height:1.35;"><b style="color:#f5b84a;">Gestor</b><br><span style="color:var(--text-secondary);">Recebe a fila do CreditoScan, responde os produtos fora da lista e vê a nota de todas as análises.</span></span>
                </label>` : ''}

                <div style="display:flex;gap:10px;">
                    <button id="_editPerfilCancel" class="btn btn-outline-secondary flex-fill">Cancelar</button>
                    <button id="_editPerfilSave"   class="btn btn-primary flex-fill">💾 Salvar</button>
                </div>
            </div>
        `;
        document.body.appendChild(ov);

        var nomeInp  = document.getElementById('_editPerfilNome');
        var senhaInp = document.getElementById('_editPerfilSenha');
        setTimeout(function(){ if(nomeInp) nomeInp.focus(); }, 80);

        // Lógica dos botões de senha (só existe se já tiver senha)
        var _removerSenha = false;
        if (senhaAtual) {
            var _btnAlt = document.getElementById('_btnAlterarSenha');
            var _btnRem = document.getElementById('_btnRemoverSenha');
            if (_btnAlt) _btnAlt?.addEventListener('click', function() {
                _removerSenha = false;
                document.getElementById('_novaSenhaContainer').style.display = 'block';
                document.getElementById('_removerSenhaConfirm').style.display = 'none';
                document.getElementById('_editSenhaOpcoes').style.display = 'none';
                setTimeout(function(){ if(senhaInp) senhaInp.focus(); }, 60);
            });
            if (_btnRem) _btnRem?.addEventListener('click', function() {
                _removerSenha = true;
                document.getElementById('_removerSenhaConfirm').style.display = 'block';
                document.getElementById('_novaSenhaContainer').style.display = 'none';
                document.getElementById('_editSenhaOpcoes').style.display = 'none';
            });
        }

        var _editCan = document.getElementById('_editPerfilCancel');
        var _editSav = document.getElementById('_editPerfilSave');
        if (_editCan) _editCan?.addEventListener('click', function(){ ov.remove(); });
        if (_editSav) _editSav?.addEventListener('click', function(){
            var novoNome  = nomeInp.value.trim();
            var novaSenha = senhaInp ? senhaInp.value : '';
            if(!novoNome) { alert('Nome obrigatório.'); return; }

            var updates = { name: novoNome, dev: document.getElementById('_editPerfilDev').checked ? true : null };
            var _gChk = document.getElementById('_editPerfilGestor');
            if (_gChk && window.ctwPerfilDev && window.ctwPerfilDev()) updates.gestor = _gChk.checked ? true : null;   // so o dev concede/retira; sem a caixa, a tag atual fica como esta

            if (_removerSenha) {
                // Remove explicitamente a senha do Firebase
                updates.senha = null;
            } else if (novaSenha) {
                updates.senha = novaSenha;
            } else if (senhaAtual && !_removerSenha) {
                updates.senha = senhaAtual; // mantém a existente
            }

            update(ref(db, 'team_profiles/' + pid), updates).then(function(){
                if(nome === currentUserProfile && novoNome !== nome) {
                    currentUserProfile = novoNome;
                    localStorage.setItem('ctwUserProfile', novoNome);
                    window.ctwDevRenomear();
                    if (window.ctwCSWidget) window.ctwCSWidget.publicar();   // widget do CreditoScan acompanha o perfil
                }
                ov.remove();
                _loadPerfis();
                var msg = _removerSenha ? '✅ Senha removida! Perfil sem proteção.' : '✅ Perfil atualizado!';
                if(typeof showCustomModal === 'function') showCustomModal({ message: msg });
            }).catch(function(e){ alert('Erro: ' + e.message); });
        });
    }

    function _deletePerfil(pid, nome) {
        // Modal estilizado de confirmação com senha de admin
        var ov = document.createElement('div');
        ov.style.cssText = 'position:fixed;inset:0;z-index:26000;background:rgba(0,0,0,.9);display:flex;align-items:center;justify-content:center;padding:20px;';
        ov.innerHTML = `
            <div style="background:var(--bg-color,#0b1325);border:1px solid rgba(239,68,68,.35);border-radius:20px;padding:24px;width:100%;max-width:340px;display:flex;flex-direction:column;align-items:center;gap:16px;text-align:center;">

                <!-- Ícone de perigo -->
                <div style="width:60px;height:60px;border-radius:50%;background:rgba(239,68,68,.15);border:2px solid rgba(239,68,68,.3);display:flex;align-items:center;justify-content:center;font-size:1.8rem;">
                    🗑️
                </div>

                <!-- Título -->
                <div style="display:flex;flex-direction:column;gap:4px;">
                    <span style="font-size:1rem;font-weight:700;color:#ef4444;">Excluir perfil?</span>
                    <span style="font-size:.82rem;color:var(--text-color);font-weight:600;">"${nome}"</span>
                    <span style="font-size:.73rem;color:var(--text-secondary);line-height:1.4;margin-top:2px;">
                        Essa ação é irreversível e vai remover<br>este perfil para <strong>toda a equipe</strong>.
                    </span>
                </div>

                <!-- Campo de senha -->
                <div style="width:100%;text-align:left;">
                    <label style="font-size:.72rem;color:var(--text-secondary);margin-bottom:6px;display:block;">🔑 Confirme com a senha de administrador:</label>
                    <input id="_deletePerfilSenha" class="form-control" type="password"
                           placeholder="••••••"
                           autocomplete="off"
                           style="text-align:center;letter-spacing:6px;font-size:1.1rem;">
                    <div id="_deletePerfilErro" style="display:none;margin-top:6px;font-size:.72rem;color:#ef4444;font-weight:600;">
                        ❌ Senha incorreta. Tente novamente.
                    </div>
                </div>

                <!-- Botões -->
                <div style="display:flex;gap:10px;width:100%;">
                    <button id="_deletePerfilCancel" style="
                        flex:1;padding:10px;border-radius:10px;
                        background:rgba(255,255,255,0.06);
                        border:1px solid var(--glass-border);
                        color:var(--text-color);font-size:.85rem;
                        font-weight:600;cursor:pointer;">
                        Cancelar
                    </button>
                    <button id="_deletePerfilConfirm" style="
                        flex:1;padding:10px;border-radius:10px;
                        background:rgba(239,68,68,.2);
                        border:1px solid rgba(239,68,68,.4);
                        color:#ef4444;font-size:.85rem;
                        font-weight:700;cursor:pointer;">
                        🗑️ Excluir
                    </button>
                </div>
            </div>
        `;
        document.body.appendChild(ov);

        var senhaInp = document.getElementById('_deletePerfilSenha');
        var erroDiv  = document.getElementById('_deletePerfilErro');
        setTimeout(function(){ if(senhaInp) senhaInp.focus(); }, 80);

        var _delCan = document.getElementById('_deletePerfilCancel');
        var _delCon = document.getElementById('_deletePerfilConfirm');
        if (_delCan) _delCan?.addEventListener('click', function(){ ov.remove(); });
        if (_delCon) _delCon?.addEventListener('click', function(){
            if(senhaInp.value !== '220390') {
                erroDiv.style.display = 'block';
                senhaInp.value = '';
                senhaInp.focus();
                // Shake animation
                senhaInp.style.transition = 'transform 0.08s';
                var shakes = ['-6px','6px','-4px','4px','0px'];
                var i = 0;
                var shake = setInterval(function(){
                    senhaInp.style.transform = 'translateX(' + shakes[i++] + ')';
                    if(i >= shakes.length) { clearInterval(shake); senhaInp.style.transform = ''; }
                }, 60);
                return;
            }
            // Senha correta — exclui perfil e marca registros vinculados
            ov.remove();

            async function _excluirPerfilComMarcacao() {
                const tag = '⚠️ Perfil removido (' + nome + ')';

                // Helper: varre um nó e marca campos que correspondam ao perfil
                async function marcarNo(no, campos) {
                    try {
                        const snap = await get(ref(db, no));
                        if (!snap.exists()) return;
                        const upd = {};
                        snap.forEach(child => {
                            const d = child.val();
                            campos.forEach(campo => {
                                if (d[campo] === nome) {
                                    upd[no + '/' + child.key + '/' + campo] = tag;
                                }
                            });
                        });
                        if (Object.keys(upd).length > 0) await update(ref(db), upd);
                    } catch(e) { console.warn('Erro ao marcar ' + no + ':', e); }
                }

                // 1. Bookips — criadoPor
                await marcarNo('bookips', ['criadoPor']);

                // 2. Lixeira de Bookips — criadoPor (cópia do bookip, mesmo campo)
                await marcarNo('trash_bookips', ['criadoPor']);

                // 2b. Orçamentos — criadoPor (a lixeira deles é a trash_bookips acima)
                await marcarNo('orcamentos', ['criadoPor']);

                // 3. Contratos / Boletos — criadoPor
                await marcarNo('boletos', ['criadoPor']);

                // 4. Clientes — criadoPor + atribuidoA
                await marcarNo('clientes', ['criadoPor', 'atribuidoA']);

                // 5. Consertos — criadoPor + responsavel + cada user da timeline
                try {
                    const snapRep = await get(ref(db, 'repairs'));
                    if (snapRep.exists()) {
                        const updRep = {};
                        snapRep.forEach(child => {
                            const d   = child.val();
                            const base = 'repairs/' + child.key;
                            if (d.criadoPor   === nome) updRep[base + '/criadoPor']   = tag;
                            if (d.responsavel === nome) updRep[base + '/responsavel'] = tag;
                            // Cada etapa da timeline pode ter o user do perfil
                            if (d.timeline && typeof d.timeline === 'object') {
                                Object.entries(d.timeline).forEach(([etapa, val]) => {
                                    if (val && val.user === nome) {
                                        updRep[base + '/timeline/' + etapa + '/user'] = tag;
                                    }
                                });
                            }
                        });
                        if (Object.keys(updRep).length > 0) await update(ref(db), updRep);
                    }
                } catch(e) { console.warn('Erro ao marcar repairs:', e); }

                // 6. Remove o nó do perfil em si (favorites, avatarUrl, senha somem junto)
                await remove(ref(db, 'team_profiles/' + pid));

                // 7. Limpa localStorage do dispositivo que está fazendo a exclusão
                localStorage.removeItem('ctwAvatar_' + nome.toLowerCase().replace(/\s+/g, '_'));
                localStorage.removeItem('ctw_favs_'  + nome.toLowerCase().replace(/\s+/g, '_'));
                if (nome === currentUserProfile) {
                    currentUserProfile = '';
                    localStorage.removeItem('ctwUserProfile');
                    ctwTextosIniciar();
                    if (window.ctwCSWidget) window.ctwCSWidget.publicar();   // widget do CreditoScan acompanha o perfil
                }

                // 8. Invalida cache da equipe para forçar recarga
                localStorage.removeItem('cache_equipe_local');

                _loadPerfis();
                if (typeof showCustomModal === 'function') {
                    showCustomModal({ message: '✅ Perfil "' + nome + '" removido.\nTodos os registros vinculados foram marcados.' });
                }
            }

            _excluirPerfilComMarcacao().catch(function(e){ alert('Erro: ' + e.message); });
        });

        // Enter no campo de senha confirma
        senhaInp?.addEventListener('keydown', function(e){
            if(e.key === 'Enter') document.getElementById('_deletePerfilConfirm').click();
        });
    }

    function _addPerfil() {
        var ov = document.createElement('div');
        ov.style.cssText = 'position:fixed;inset:0;z-index:26000;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;padding:20px;';
        ov.innerHTML = `
            <div style="background:var(--bg-color,#0b1325);border:1px solid var(--glass-border);border-radius:20px;padding:24px;width:100%;max-width:360px;display:flex;flex-direction:column;gap:14px;">
                <div style="font-weight:700;font-size:1rem;color:var(--text-color);">➕ Novo Perfil</div>
                <div>
                    <label style="font-size:.75rem;color:var(--text-secondary);margin-bottom:4px;display:block;">Nome</label>
                    <input id="_addPerfilNome" class="form-control" type="text" placeholder="Ex: Carlos" autocomplete="off">
                </div>
                <div>
                    <label style="font-size:.75rem;color:var(--text-secondary);margin-bottom:4px;display:block;">Senha (opcional)</label>
                    <input id="_addPerfilSenha" class="form-control" type="password" placeholder="Deixe vazio para sem senha" autocomplete="new-password">
                </div>
                <div style="display:flex;gap:10px;">
                    <button id="_addPerfilCancel" class="btn btn-outline-secondary flex-fill">Cancelar</button>
                    <button id="_addPerfilSave"   class="btn btn-primary flex-fill">Criar</button>
                </div>
            </div>
        `;
        document.body.appendChild(ov);
        var nomeInp  = document.getElementById('_addPerfilNome');
        var senhaInp = document.getElementById('_addPerfilSenha');
        setTimeout(function(){ if(nomeInp) nomeInp.focus(); }, 80);

        var _addCan = document.getElementById('_addPerfilCancel');
        var _addSav = document.getElementById('_addPerfilSave');
        if (_addCan) _addCan?.addEventListener('click', function(){ ov.remove(); });
        if (_addSav) _addSav?.addEventListener('click', function(){
            var nome  = nomeInp.value.trim();
            var senha = senhaInp.value;
            if(!nome) { alert('Nome obrigatório.'); return; }
            var data = { name: nome, createdAt: new Date().toISOString() };
            if(senha) data.senha = senha;
            push(ref(db, 'team_profiles'), data).then(function(){
                ov.remove();
                _loadPerfis();
                if(typeof showCustomModal === 'function') showCustomModal({ message: '✅ Perfil "' + nome + '" criado!' });
            }).catch(function(e){ alert('Erro: ' + e.message); });
        });
    }
})();

// ============================================================
// BARRA INFERIOR (Início · Taxas · [+] · Docs · Mais), folhas "Criar novo" e
// "Alertas", avisos do Início, tela Mais (perfil, tema, Modo leve) e Modo leve
// ============================================================
(function() {
    // Aba (id do botão) que corresponde a cada seção do app
    var ABA_DA_SECAO = { main: 'ctwNavHome', calculator: 'ctwNavTaxas', contract: 'ctwNavDocs', mais: 'ctwNavMais' };
    var FOLHAS = ['ctwCriarSheet', 'ctwAlertasSheet'];
    var timers = {};

    function $(id) { return document.getElementById(id); }

    function criar(tag, cls, texto) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (texto != null) e.textContent = texto;
        return e;
    }

    function icone(path, cls) {
        var ns = 'http://www.w3.org/2000/svg';
        var svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('class', 'ui-ic ' + (cls || ''));
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        var p = document.createElementNS(ns, 'path');
        p.setAttribute('d', path);
        svg.appendChild(p);
        return svg;
    }

    var ICO = {
        presente: 'M20 12v9H4v-9M2 7h20v5H2zM12 21V7M12 7H7.5a2.5 2.5 0 1 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 1 0 0-5C13 2 12 7 12 7z',
        conserto: 'M14.7 6.3a4 4 0 0 0-5 5L3 18l3 3 6.7-6.7a4 4 0 0 0 5-5l-2.5 2.5-2.5-.5-.5-2.5z',
        aviso:    'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10 21a2 2 0 0 0 4 0',
        seta:     'M9 6l6 6-6 6',
        zap:      'M3 21l1.7-5.2A8.5 8.5 0 1 1 8 19.4z'
    };

    // ── Alertas ──────────────────────────────────────────────
    function textoPuro(html) {
        var d = document.createElement('div');
        d.innerHTML = html || '';
        return d.textContent.trim().replace(/^[^\p{L}\p{N}]+/u, '');
    }

    // Alertas "limpos" no aparelho: valem só no dia em que foram limpos (amanhã o que ainda estiver valendo volta)
    var CHAVE_LIMPOS = 'ctwAlertasLimpos';
    var limpos = null;

    function hojeLocal() {
        var d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    // Identifica o alerta: aniversário e conserto têm id próprio; o aviso da loja é pelo texto.
    // Conserto "prazo próximo" que vira "vencido" é outro alerta (volta a aparecer mesmo se o primeiro foi limpo).
    function chaveAlerta(n) {
        if (!n.notificationId) return 'aviso_' + textoPuro(n.message);
        return String(n.notificationId) + (/^repair_deadline_/.test(n.notificationId) && /VENCIDO/i.test(n.message || '') ? '_vencido' : '');
    }

    function chavesLimpas() {
        if (!limpos) { try { limpos = JSON.parse(localStorage.getItem(CHAVE_LIMPOS) || 'null'); } catch (e) { limpos = null; } }
        if (!limpos || limpos.dia !== hojeLocal() || !Array.isArray(limpos.chaves)) limpos = { dia: hojeLocal(), chaves: [] };
        return limpos.chaves;
    }

    // Alertas que valem agora: respeita as preferências de Notificações (aniversários, consertos) e os já limpos
    window.ctwAlertasAtuais = function() {
        var todas = (window._currentNotifications || []).slice();
        (window._ctwAniversariosHoje || []).forEach(function(b) {
            if (!todas.some(function(t) { return t.notificationId === b.notificationId; })) todas.unshift(b);
        });
        var visiveis = typeof window.filterNotifsByPref === 'function' ? window.filterNotifsByPref(todas) : todas;
        var limpas = chavesLimpas();
        return visiveis.filter(function(n) { return limpas.indexOf(chaveAlerta(n)) < 0; });
    };

    function limparAlertas() {
        var limpas = chavesLimpas();
        window.ctwAlertasAtuais().forEach(function(n) { limpas.push(chaveAlerta(n)); });
        try { localStorage.setItem(CHAVE_LIMPOS, JSON.stringify(limpos)); } catch (e) {}
        window.ctwAtualizarAlertas();
    }

    // Tipo, título e texto de cada alerta (mesmo texto na tela inicial e na folha)
    function descrever(n) {
        if (n.isBirthday) {
            return { tipo: 'niver', icone: ICO.presente, titulo: 'Aniversário hoje', texto: (n.clienteNome || textoPuro(n.message)) + ' faz aniversário hoje' };
        }
        if (n.repairId) {
            return { tipo: 'conserto', icone: ICO.conserto, titulo: 'Conserto', texto: textoPuro(n.message) };
        }
        return { tipo: 'aviso', icone: ICO.aviso, titulo: 'Aviso da loja', texto: textoPuro(n.message).replace(/^Aviso:\s*/i, '') };
    }

    function setVisivel(e, visivel) { if (e) e.hidden = !visivel; }

    function desenharAvisosDoInicio(alertas) {
        var box = $('ctwHomeAvisos');
        if (!box) return;
        box.textContent = '';
        alertas.slice(0, 3).forEach(function(n) {
            var d = descrever(n);
            var b = criar('button', 'ui-card ui-aviso');
            b.type = 'button';
            if (d.tipo === 'aviso') {
                var t = criar('span', 'ui-grow');
                t.appendChild(criar('b', null, d.titulo));
                t.appendChild(criar('span', 'ui-cap', d.texto));
                b.appendChild(t);
            } else {
                var i = criar('span', 'ui-aviso-ic');
                i.appendChild(icone(d.icone, 'ui-ic-s'));
                b.appendChild(i);
                var g = criar('span', 'ui-grow');
                g.appendChild(criar('span', 'ui-mute2', d.titulo + ' · '));
                g.appendChild(criar('b', null, d.texto));
                b.appendChild(g);
                b.appendChild(icone(ICO.seta, 'ui-ic-s ui-mute'));
            }
            b.addEventListener('click', abrirAlertas);
            box.appendChild(b);
        });
        box.hidden = alertas.length === 0;
    }

    function desenharFolhaAlertas(alertas) {
        var lista = $('ctwAlertasLista');
        if (!lista) return;
        lista.textContent = '';
        if (!alertas.length) {
            lista.appendChild(criar('div', 'ui-cap ui-vazio', 'Nenhum alerta por enquanto.'));
            return;
        }
        alertas.forEach(function(n) {
            var d = descrever(n);
            var linha = criar(d.tipo === 'conserto' ? 'button' : 'div', 'ui-srow');
            if (d.tipo === 'conserto') {
                linha.type = 'button';
                linha.addEventListener('click', function() { fecharFolhas(); irParaSecao('repairs'); });
            }
            var ic = criar('span', 'ui-bub');
            ic.appendChild(icone(d.icone));
            linha.appendChild(ic);
            var g = criar('span', 'ui-grow');
            g.appendChild(criar('b', null, d.titulo));
            g.appendChild(criar('small', 'ui-quebra', d.texto));
            linha.appendChild(g);
            if (d.tipo === 'niver' && n.clienteTel) {
                var wa = criar('button', 'ui-go ui-go-sm');
                wa.type = 'button';
                wa.setAttribute('aria-label', 'Mandar parabéns no WhatsApp');
                wa.appendChild(icone(ICO.zap, 'ui-ic-s'));
                wa.addEventListener('click', function(ev) {
                    ev.stopPropagation();
                    var msg = 'Olá ' + (n.clienteNome || '') + '! 🎂 Feliz aniversário! Desejamos tudo de bom pra você nesse dia especial! 🎉';
                    var url = window.ctwWaUrl(n.clienteTel, msg);
                    if (url) window.open(url, '_blank');
                });
                linha.appendChild(wa);
            }
            lista.appendChild(linha);
        });
    }

    // Sino da Início (único lugar de alertas além dos avisos do Início), botão Limpar e folha de Alertas
    window.ctwAtualizarAlertas = function() {
        var alertas = window.ctwAlertasAtuais();
        var total = alertas.length;

        var bell = $('ctwTopBell');
        if (bell) bell.setAttribute('aria-label', total ? 'Alertas, ' + total + (total === 1 ? ' novo' : ' novos') : 'Alertas');
        setVisivel($('ctwTopBellDot'), total > 0);
        setVisivel($('ctwAlertasLimpar'), total > 0);

        desenharAvisosDoInicio(alertas);
        desenharFolhaAlertas(alertas);
    };

    function abrirAlertas() {
        window.ctwAtualizarAlertas();
        abrirFolha('ctwAlertasSheet');
    }

    // ── Folhas (Criar novo, Alertas) ─────────────────────────
    function abrirFolha(id) {
        var f = $(id);
        if (!f) return;
        fecharFolhas();
        clearTimeout(timers[id]);
        f.hidden = false;
        void f.offsetHeight;
        f.classList.add('ui-open');
    }

    // Devolve true se havia alguma folha aberta (o botão voltar do celular usa isso)
    function fecharFolhas() {
        var fechou = false;
        FOLHAS.forEach(function(id) {
            var f = $(id);
            if (!f || !f.classList.contains('ui-open')) return;
            fechou = true;
            f.classList.remove('ui-open');
            clearTimeout(timers[id]);
            timers[id] = setTimeout(function() { f.hidden = true; }, 260);
        });
        return fechou;
    }
    window.ctwFecharFolhas = fecharFolhas;

    // ── Cabeçalho do Início ──────────────────────────────────
    function syncGreeting() {
        var e = $('ctwGreeting');
        if (!e) return;
        var h = new Date().getHours();
        e.textContent = (h < 12) ? 'Bom dia' : (h < 18) ? 'Boa tarde' : 'Boa noite';
    }

    // Foto/inicial do usuário nos dois lugares (Início e Mais)
    window.ctwPintarAvatar = function(url, nome) {
        var letra = (nome || localStorage.getItem('ctwUserProfile') || 'V').trim().charAt(0).toUpperCase() || 'V';
        [['avatarPhotoImg', 'avatarPhotoIcon'], ['ctwHomeAvatarImg', 'ctwHomeAvatarLetter']].forEach(function(par) {
            var img = $(par[0]), ini = $(par[1]);
            if (ini) { ini.textContent = letra; ini.style.display = url ? 'none' : ''; }
            if (!img) return;
            if (url) { img.src = url; img.hidden = false; img.style.display = 'block'; }
            else { img.removeAttribute('src'); img.hidden = true; img.style.display = 'none'; }
        });
    };

    // Nome e foto do usuário (Início e tela Mais)
    function syncSheetProfile() {
        syncGreeting();
        var name = localStorage.getItem('ctwUserProfile') || 'visitante';
        var nameEl = $('ctwSheetProfileName'), headEl = $('ctwTopHeaderName');
        if (nameEl) nameEl.textContent = name;
        if (headEl) headEl.textContent = name;

        var avatarUrl = null;
        var lista = window.teamProfilesList || {};
        for (var id in lista) {
            if ((lista[id].name || '').toLowerCase() === name.toLowerCase()) { avatarUrl = lista[id].avatarUrl || null; break; }
        }
        if (!avatarUrl) avatarUrl = localStorage.getItem('ctwAvatar_' + name.toLowerCase().replace(/\s+/g, '_')) || null;
        window.ctwPintarAvatar(avatarUrl, name);
    }
    window.syncSheetProfile = syncSheetProfile;

    // ── Tema e Modo leve (tela Mais) ─────────────────────────
    function syncTema() {
        var claro = document.documentElement.dataset.theme === 'light';
        var l = $('ctwThemeLight'), d = $('ctwThemeDark');
        if (l) { l.classList.toggle('on', claro); l.setAttribute('aria-pressed', claro ? 'true' : 'false'); }
        if (d) { d.classList.toggle('on', !claro); d.setAttribute('aria-pressed', claro ? 'false' : 'true'); }
    }

    function definirTema(tema) {
        window.applyTheme(tema);
        var cb = $('theme-toggle-checkbox');
        if (cb) cb.checked = (tema === 'light');
        syncTema();
    }

    function leveAtivo() { return document.documentElement.classList.contains('ctw-leve'); }

    function syncLeve() {
        var sw = $('ctwLeveSwitch'), sub = $('ctwLeveSub');
        var on = leveAtivo();
        if (sw) { sw.setAttribute('aria-checked', on ? 'true' : 'false'); sw.classList.toggle('on', on); }
        if (sub) {
            var manual = null;
            try { manual = localStorage.getItem('ctwModoLeve'); } catch (e) {}
            sub.textContent = !on ? 'Barra de baixo com desfoque' : (manual === '1' ? 'Sem desfoque nem animações' : 'Ligado automaticamente neste aparelho');
        }
    }

    // Garantia detalhada (dev): liga/desliga a linha escondida no "+" (localStorage 'ctwGdAtivo': '0' = desligada)
    function gdLigado() { try { return localStorage.getItem('ctwGdAtivo') !== '0'; } catch (e) { return true; } }
    function syncGd() {
        var linha = document.querySelector('[data-criar="garantiadet"]');
        if (linha) linha.hidden = !gdLigado();
    }
    // Atalhos soltos nas telas (Busca por IA no Por aparelho, WhatsApp e Preços no Mais): cada um liga/desliga no painel do Módulo dev,
    // por aparelho (localStorage 'ctwDevAt_<k>': '0' = desligado). Só aparecem se o módulo estiver ligado.
    function atalhoDevLigado(k) { try { return localStorage.getItem('ctwDevAt_' + k) !== '0'; } catch (e) { return true; } }
    function syncAtalhosDev() { ['ia', 'precos'].forEach(function(k) { document.documentElement.classList.toggle('ctw-at-' + k + '-off', !atalhoDevLigado(k)); }); }
    window.ctwDevAtalho = {
        ligado: atalhoDevLigado,
        alternar: function(k) {
            try { localStorage.setItem('ctwDevAt_' + k, atalhoDevLigado(k) ? '0' : '1'); } catch (e) {}
            syncAtalhosDev();
            return atalhoDevLigado(k);
        }
    };
    syncAtalhosDev();
    // O botão de ligar/desligar o atalho fica no painel do Módulo dev
    window.ctwGdAtalho = {
        ligado: gdLigado,
        alternar: function() {
            try { localStorage.setItem('ctwGdAtivo', gdLigado() ? '0' : '1'); } catch (e) {}
            syncGd();
            return gdLigado();
        }
    };

    // Escolha manual: vale sempre, até ser trocada de novo
    window.ctwDefinirModoLeve = function(on) {
        document.documentElement.classList.toggle('ctw-leve', !!on);
        try { localStorage.setItem('ctwModoLeve', on ? '1' : '0'); } catch (e) {}
        syncLeve();
    };

    // ── Barra de baixo ───────────────────────────────────────
    // Marca a aba da seção atual (nenhuma em Estoque, Consertos, Reposição, Administração)
    function setNavActive(btnId) {
        document.querySelectorAll('.ui-nav-it').forEach(function(b) {
            b.classList.toggle('on', b.id === btnId);
        });
    }

    // Abre uma seção a partir de qualquer tela. Saindo do Início, empilha o histórico
    // (o "voltar" do celular desfaz um nível); entre telas já abertas não empilha.
    function irParaSecao(secao, aoAbrir) {
        if (!isAuthReady) return;   // ainda entrando: showMainSection não navegaria
        if (currentMainSectionId === 'main') window._ctwPushNav();
        showMainSection(secao);
        if (typeof aoAbrir === 'function') aoAbrir();
    }
    window.ctwIrParaSecao = irParaSecao;

    // Abre a tela de Documentos já na aba pedida: 'garantia' | 'contrato' | 'orcamento'
    var PILULA_DOC = { garantia: 'openBookipView', contrato: 'openContratoView', orcamento: 'openOrcamentoView' };
    window.ctwAbrirDoc = function(tipo) {
        irParaSecao('contract', function() {
            var b = $(PILULA_DOC[tipo] || PILULA_DOC.garantia);
            if (b) b.click();
        });
    };

    // Depois de uma atualização automática: volta para o documento que estava aberto (o rascunho é oferecido ao abrir).
    (function reabrirDocAposAtualizar() {
        var tipo = null;
        try {
            var recente = Date.now() - Number(sessionStorage.getItem('ctwAtualizandoEm') || 0) < 60000;
            tipo = recente ? sessionStorage.getItem('ctwReabrirDoc') : null;
            sessionStorage.removeItem('ctwReabrirDoc');
        } catch (e) { tipo = null; }
        if (!tipo) return;
        var tentativas = 0, espera = setInterval(function() {
            if (++tentativas > 40) { clearInterval(espera); return; }
            if (!isAuthReady) return;
            clearInterval(espera);
            window.ctwAbrirDoc(tipo);
        }, 300);
    })();

    // Início → Taxas "Por aparelho" já com o texto buscado
    function abrirCalculadoraComBusca(texto) {
        window.ctwBuscaPendente = texto || '';
        if (currentMainSectionId === 'calculator') { showMainSection('calculator'); return; }
        irParaSecao('calculator');
    }

    function desenharRecentes() {
        var box = $('ctwHeroRecentes');
        if (!box) return;
        var lista = [];
        try { lista = JSON.parse(localStorage.getItem('ctwAparelhosRecentes') || '[]'); } catch (e) { lista = []; }
        box.textContent = '';
        lista.forEach(function(nome) {
            var b = criar('button', 'ui-pill', nome);
            b.type = 'button';
            b.setAttribute('data-aparelho', nome);
            box.appendChild(b);
        });
        box.hidden = lista.length === 0;
    }

    // Estoque pede senha; só empilha o histórico depois da senha certa
    function abrirEstoque() {
        if (!isAuthReady || currentMainSectionId === 'stock') return;
        window.ctwAbrirEstoque(function() { if (currentMainSectionId === 'main') window._ctwPushNav(); });
    }
    window.ctwAbrirEstoqueDoInicio = abrirEstoque;

    function irParaAba(aba) {
        fecharFolhas();
        if (!isAuthReady) return;
        var atual = currentMainSectionId;
        if (aba === 'home') { showMainSection('main'); return; }
        if (aba === 'taxas')  { if (atual !== 'calculator') irParaSecao('calculator'); return; }
        if (aba === 'docs')   { if (atual !== 'contract') window.ctwAbrirDoc('garantia'); return; }
        if (aba === 'mais')   { if (atual !== 'mais') irParaSecao('mais'); return; }
    }

    function criarNovo(tipo) {
        fecharFolhas();
        if (tipo === 'credito') {
            var cs = $('goCS2');
            if (cs) cs.click();
            return;
        }
        if (tipo === 'garantiadet') {
            if (!window.ctwEhDev() || !gdLigado() || !isAuthReady) return;
            window.ctwCarregarModulo('fechamentoia').then(function(m) { m.abrirGarantiaDet(); })
                .catch(function() { if (window.showCustomModal) window.showCustomModal({ message: 'Não consegui abrir agora. Tente de novo.' }); });
            return;
        }
        window.ctwAbrirDoc(tipo);
    }

    var _navInitialized = false; // listeners só registrados UMA vez

    function initBottomNav() {
        document.body.classList.add('ctw-v2-active');   // a barra está sempre visível (CreditoScan usa a classe para dar espaço)
        if (_navInitialized) return;
        _navInitialized = true;

        var abas = { ctwNavHome: 'home', ctwNavTaxas: 'taxas', ctwNavDocs: 'docs', ctwNavMais: 'mais' };
        Object.keys(abas).forEach(function(id) {
            var b = $(id);
            if (b) b.addEventListener('click', function() { irParaAba(abas[id]); });
        });

        var mais = $('ctwNavCriar');
        if (mais) mais.addEventListener('click', function() {
            if ($('ctwCriarSheet').classList.contains('ui-open')) fecharFolhas(); else abrirFolha('ctwCriarSheet');
        });

        // Toque fora (no fundo escuro) fecha
        document.querySelectorAll('[data-fechar-folha]').forEach(function(d) { d.addEventListener('click', fecharFolhas); });
        document.querySelectorAll('[data-criar]').forEach(function(b) {
            b.addEventListener('click', function() { criarNovo(b.getAttribute('data-criar')); });
        });

        // Início: avatar → Mais; sino → Alertas; card e ferramentas
        var av = $('ctwHomeAvatar');
        if (av) av.addEventListener('click', function() { irParaAba('mais'); });
        var sino = $('ctwTopBell');
        if (sino) sino.addEventListener('click', abrirAlertas);
        var limpar = $('ctwAlertasLimpar');
        if (limpar) limpar.addEventListener('click', limparAlertas);
        var tg = $('ctwGoGarantia');
        if (tg) tg.addEventListener('click', function() { window.ctwAbrirDoc('garantia'); });
        var tc = $('goToContract');
        if (tc) tc.addEventListener('click', function() { window.ctwAbrirDoc('contrato'); });
        var to = $('ctwGoOrcamento');
        if (to) to.addEventListener('click', function() { window.ctwAbrirDoc('orcamento'); });
        var te = $('goToStock');
        if (te) te.addEventListener('click', abrirEstoque);
        var tr = $('goToRepairs');
        if (tr) tr.addEventListener('click', function() { irParaSecao('repairs'); });
        var tp = $('goToReposicao');
        if (tp) tp.addEventListener('click', function() { irParaSecao('reposicao'); });

        // Início: busca por aparelho e atalhos dos últimos aparelhos
        var form = $('ctwHeroForm');
        if (form) form.addEventListener('submit', function(e) {
            e.preventDefault();
            var campo = $('ctwHeroSearch');
            abrirCalculadoraComBusca(campo ? campo.value.trim() : '');
            if (campo) campo.value = '';
        });
        var rec = $('ctwHeroRecentes');
        if (rec) rec.addEventListener('click', function(e) {
            var b = e.target.closest('[data-aparelho]');
            if (b) abrirCalculadoraComBusca(b.getAttribute('data-aparelho'));
        });
        // atalho do widget: 'aparelho' (padrão) | 'repassar' | 'emprestimo'
        var PILULA_CALC = { repassar: 'openRepassarValores', emprestimo: 'openCalcularEmprestimo' };
        window.ctwAbrirCalculadora = function(modo) {
            if (!PILULA_CALC[modo]) { abrirCalculadoraComBusca(''); return; }
            irParaSecao('calculator', function() { var b = $(PILULA_CALC[modo]); if (b) b.click(); });
        };
        window.ctwDesenharRecentes = desenharRecentes;
        desenharRecentes();

        // Documentos: tocar na aba em que já está não refaz a abertura (programático passa)
        var pilulasDocs = $('docsPills');
        if (pilulasDocs) pilulasDocs.addEventListener('click', function(e) {
            var b = e.target.closest('.ui-pill');
            if (b && e.isTrusted && b.classList.contains('on')) e.stopPropagation();
        }, true);

        // Tela Mais
        document.querySelectorAll('[data-theme-btn]').forEach(function(b) {
            b.addEventListener('click', function() { definirTema(b.getAttribute('data-theme-btn')); });
        });
        var linhaLeve = $('ctwSheetLeve');
        if (linhaLeve) linhaLeve.addEventListener('click', function() { window.ctwDefinirModoLeve(!leveAtivo()); });
        var linhaNotif = $('ctwSheetNotif');
        if (linhaNotif) linhaNotif.addEventListener('click', function() { if (window.toggleNotifPref) window.toggleNotifPref(); });
        var linhaTrocar = $('ctwSheetTrocar');
        if (linhaTrocar) linhaTrocar.addEventListener('click', function() { $('profileSelectorModal').classList.add('active'); });
        var linhaSair = $('ctwSheetSair');
        if (linhaSair) linhaSair.addEventListener('click', function() { window.sairDoPerfil(); });

        // A saudação acompanha o relógio mesmo com o app aberto de um dia para o outro
        document.addEventListener('visibilitychange', function() { if (!document.hidden) syncGreeting(); });

        window.ctwAtualizarAlertas();
        syncSheetProfile();
        syncLeve();
        syncGd();
        syncTema();
        setNavActive(ABA_DA_SECAO[currentMainSectionId] || '');
    }

    // showMainSection avisa aqui a cada troca de tela (inclusive as chamadas internas do app)
    window.ctwAoMudarSecao = function(secao) {
        fecharFolhas();
        setNavActive(ABA_DA_SECAO[secao] || '');
        if (secao === 'main') syncGreeting();
        if (secao === 'mais') { syncSheetProfile(); syncLeve(); syncGd(); syncTema(); }
    };

    // Init
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initBottomNav);
    } else {
        initBottomNav();
    }
})();
