// ================================================================
// precosync.js — Sincronizar preços: catálogo do Stock 2.0 (PDF) → CTW
// Preços: atualiza SOMENTE o campo "valor" de products/{id}.
// Quantidades (coluna EST. ATUAL, tela "Conferir quantidades"): atualiza "quantidade" e, se o produto volta a contar, "ignorarContagem".
// Casamento: nome idêntico (normalizado) → vínculo já aprendido → pergunta ao admin.
// Firebase: settings/precosync/{aliases, ignoradosPdf, ignoradosCtw, log} e settings/semEstoque (produtos fora do último PDF)
// ================================================================

import { ref, get, update, push, query, orderByKey, limitToLast }
    from "https://www.gstatic.com/firebasejs/11.9.1/firebase-database.js";

const PDFJS_URL    = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
// As regras do Firebase só liberam caminhos conhecidos; "settings" já é liberado e usado por outros recursos.
const BASE = 'settings/precosync';
const DIAS_EM_FALTA = 15;          // produto "em falta" some da revisão por esse tempo; depois volta a aparecer
const MAX_LOGS = 10;               // o nó "settings" é baixado a cada abertura do app: mantém só os últimos registros
const LIMITE_SUSPEITO = 0.30;      // variação acima disso exige confirmação explícita
const LIMIAR_PERGUNTA = 0.5;       // semelhança mínima de nome para perguntar ao admin
const LIMIAR_VINCULO  = 0.25;      // idem, na revisão manual de produtos do CTW

// ── Normalização de nomes ───────────────────────────────────────
const COR = new Set(['PRETO', 'PRETA', 'BRANCO', 'BRANCA', 'AZUL', 'LARANJA', 'ROSA', 'VERDE', 'CINZA', 'DOURADO',
    'DOURADA', 'PRATA', 'VERMELHO', 'VERMELHA', 'AMARELO', 'ROXO', 'LILAS', 'GRAFITE', 'TITANIO', 'NATURAL', 'E']);
const RUIDO = new Set(['DE', 'DO', 'DA', 'COM', 'GB', 'RAM', 'SSD', 'CELULAR', 'SMARTPHONE', 'APARELHO', 'GALAXY',
    'SAMSUNG', 'XIAOMI', 'MOTOROLA', 'MOTO', 'APPLE', 'REALME', 'OPPO', 'HONOR', 'TERRA']);
const NAO_SINCRONIZAR = /N[AÃ]O\s*VENDER|TIRAR\s*PE[CÇ]AS|\bB\.?\s?O\.?\s+DE\s+PLACA/i;

function semAcento(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, ''); }
const norm = x => semAcento(x).toUpperCase().replace(/\s+/g, " ").trim();

// Quebra o nome em: núcleo (modelo), armazenamento, RAM e estado (novo/seminovo).
function analisar(nomeBruto) {
    let s = semAcento(nomeBruto).toUpperCase();
    s = s.replace(/\bI\s+PHONE\b/g, 'IPHONE').replace(/\bPROMAX\b/g, 'PRO MAX').replace(/\+/g, ' PLUS ');
    s = s.replace(/\b1\s*TERRA(\s*GB)?\b/g, ' 1TB ');
    let cond = '';
    if (/\bSEMI[\s-]?NOVO\b|\bSEMI\b/.test(s)) cond = 'SEMINOVO';
    else if (/\bNOVO\b/.test(s)) cond = 'NOVO';
    s = s.replace(/\bSEMI[\s-]?NOVO\b|\bSEMI\b|\bNOVO\b/g, ' ');
    s = s.replace(/[^A-Z0-9/%. ]/g, ' ').replace(/\s+/g, ' ');
    let st = 0, ram = 0, m;
    if ((m = s.match(/\b(\d{1,4})\s*(?:GB)?\s*\/\s*(\d{1,4})\s*(?:GB)?\b/))) {
        st = Math.max(+m[1], +m[2]); ram = Math.min(+m[1], +m[2]);
        s = s.replace(m[0], ' ');
    }
    if ((m = s.match(/\b(\d{1,2})\s*GB\s+RAM\b/))) { ram = +m[1]; s = s.replace(m[0], ' '); }
    if ((m = s.match(/\b(\d{1,2})\s*TB\b/))) { st = +m[1] * 1024; s = s.replace(m[0], ' '); }
    if (!st && (m = s.match(/\b(\d{2,4})\s*GB\b/))) { st = +m[1]; s = s.replace(m[0], ' '); }
    if (!st && (m = s.match(/\bDE\s+(64|128|256|512|1024)\b/))) { st = +m[1]; s = s.replace(m[0], ' '); }
    if (!st && (m = s.match(/\b(64|128|256|512|1024)\b/))) { st = +m[1]; s = s.replace(m[0], ' '); }
    if (!ram && (m = s.match(/\b(\d{1,2})\s*GB\b/))) { ram = +m[1]; s = s.replace(m[0], ' '); }   // "128GB 4GB": o que sobrar é RAM
    const nucleo = s.split(' ').filter(t => t && !RUIDO.has(t) && !COR.has(t)).map(t => t.replace(/\.$/, ''));
    const key = nucleo.slice().sort().join(' ') + '|S' + st + '|R' + ram + '|' + cond;
    return { nucleo, st, ram, cond, key };
}

function parcial(a, b) {
    if (a === b) return 1;
    const da = a.replace(/^[A-Z]+(?=\d)/, ''), db = b.replace(/^[A-Z]+(?=\d)/, '');
    return (da && da === db && /\d/.test(da)) ? 0.7 : 0;
}

function similaridade(A, B) {
    if (!A.length || !B.length) return 0;
    const usados = new Set();
    let soma = 0, forte = false;
    for (const a of A) {
        let melhor = 0, idx = -1;
        B.forEach((b, i) => { if (usados.has(i)) return; const v = parcial(a, b); if (v > melhor) { melhor = v; idx = i; } });
        if (idx >= 0) {
            usados.add(idx); soma += melhor;
            if (!(/^\d+$/.test(a) && /^\d+$/.test(B[idx]))) forte = true;   // só o número em comum ("15") não basta
        }
    }
    return forte ? 2 * soma / (A.length + B.length) : 0;
}

// Diferenças que mudam o produto (256 GB ≠ 512 GB, novo ≠ seminovo…)
function diferencas(a, b) {
    const d = [];
    if (a.st && b.st && a.st !== b.st) d.push({ forte: true, t: `armazenamento ${a.st} ≠ ${b.st}` });
    else if (!!a.st !== !!b.st) d.push({ forte: false, t: 'armazenamento só em um dos lados' });
    if (a.ram && b.ram && a.ram !== b.ram) d.push({ forte: true, t: `RAM ${a.ram} ≠ ${b.ram}` });
    if (a.cond && b.cond && a.cond !== b.cond) d.push({ forte: true, t: `${a.cond.toLowerCase()} ≠ ${b.cond.toLowerCase()}` });
    else if (!!a.cond !== !!b.cond) d.push({ forte: false, t: 'estado (novo/seminovo) só em um dos lados' });
    return d;
}

const assinatura = a => `${a.st}|${a.ram}|${a.cond}`;
const chaveFb = txt => String(txt).replace(/[^A-Z0-9]+/g, '_').slice(0, 140);
const chaveNome = a => 'n' + chaveFb(a.key);
const chaveCodigo = c => 'c' + chaveFb(c);

// ── Utilidades ──────────────────────────────────────────────────
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const brl = n => (Number(n) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const igual = (a, b) => Math.abs(a - b) < 0.005;

function valorCtw(p) {
    if (typeof p.valor === 'number') return p.valor;
    let t = String(p.valor == null ? '' : p.valor).replace(/R\$|\s/g, '');
    if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
    const n = parseFloat(t);
    return isFinite(n) ? n : 0;
}

function getDb() { return window._firebaseDB || null; }

function carregarScript(url) {
    return new Promise((ok, erro) => {
        if (document.querySelector(`script[src="${url}"]`) && window.pdfjsLib) return ok();
        const s = document.createElement('script');
        s.src = url; s.onload = () => ok(); s.onerror = () => erro(new Error('Sem internet para carregar o leitor de PDF.'));
        document.head.appendChild(s);
    });
}

// ── Leitura do PDF do Stock 2.0 ─────────────────────────────────
const RE_PRECO = /R\$\s*([\d.]+,\d{2})/;

async function lerPdf(arquivo) {
    await carregarScript(PDFJS_URL);
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    const pdf = await window.pdfjsLib.getDocument({ data: await arquivo.arrayBuffer() }).promise;
    const linhas = [], avisos = [];
    let xCod = null;                       // o cabeçalho só aparece na 1ª página: as outras herdam a posição das colunas
    let temQtd = false;                    // o PDF novo do Stock 2.0 tem a coluna "EST. ATUAL" (herdada pelas outras páginas, como xCod)
    for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        // o PDF costuma quebrar letras acentuadas em pedaços ("REL" + "Ó" + "GIO"): une os que se encostam
        const brutos = (await page.getTextContent()).items
            .map(i => ({ t: String(i.str), x: i.transform[4], y: i.transform[5], w: i.width || 0 }))
            .filter(i => i.t.trim())                         // espaçadores do layout (largos) atrapalham a junção
            .sort((a, b) => b.y - a.y || a.x - b.x);
        const itens = [];
        for (const it of brutos) {
            const ult = itens[itens.length - 1];
            if (ult && Math.abs(ult.y - it.y) <= 2.5 && it.x - ult.fim < 1.2 && it.x - ult.fim > -1.5) { ult.t += it.t; ult.fim = it.x + it.w; }
            else itens.push({ t: it.t, x: it.x, y: it.y, fim: it.x + it.w });
        }
        itens.forEach(i => { i.t = i.t.trim(); });
        itens.splice(0, itens.length, ...itens.filter(i => i.t));
        // agrupa por linha (mesmo y)
        itens.sort((a, b) => b.y - a.y || a.x - b.x);
        const rows = [];
        for (const it of itens) {
            const r = rows.find(r => Math.abs(r.y - it.y) <= 2.5);
            if (r) r.itens.push(it); else rows.push({ y: it.y, itens: [it] });
        }
        rows.forEach(r => r.itens.sort((a, b) => a.x - b.x));
        const cab = rows.find(r => r.itens.some(i => semAcento(i.t).toUpperCase() === 'CODIGO') && r.itens.some(i => /^PRODUTO$/i.test(i.t)));
        if (cab) { xCod = cab.itens.find(i => semAcento(i.t).toUpperCase() === 'CODIGO').x; temQtd = cab.itens.some(i => /ATUAL/i.test(semAcento(i.t))); }
        if (xCod === null) { if (rows.some(r => RE_PRECO.test(r.itens.map(i => i.t).join(' ')))) avisos.push(`Página ${p}: cabeçalho da tabela não reconhecido.`); continue; }
        for (const r of rows) {
            if (cab && r.y >= cab.y - 1) continue;                // acima/na linha do cabeçalho
            const texto = r.itens.map(i => i.t).join(' ');
            const nome = r.itens.filter(i => i.x < xCod - 5).map(i => i.t).join(' ').replace(/\s+/g, ' ').trim();
            const pm = texto.match(RE_PRECO);
            if (!pm) { if (nome) avisos.push(`Linha sem valor ignorada: “${nome}”`); continue; }
            const cod = r.itens.find(i => i.x >= xCod - 5 && /^\d{1,9}$/.test(i.t));
            const valor = parseFloat(pm[1].replace(/\./g, '').replace(',', '.'));
            if (!nome) { avisos.push('Linha com valor mas sem nome ignorada: ' + pm[0]); continue; }
            // quantidade = o número com casa decimal ("3.0") colado ao valor; sem ela, ou quebrada ("2.5"), a linha segue só para o preço
            let qtd = null;
            if (temQtd) {
                const mq = texto.match(/(\d+[.,]\d+)\s*R\$/);
                const n = mq ? parseFloat(mq[1].replace(',', '.')) : NaN;
                if (Number.isInteger(n) && n >= 0) qtd = n;
                else avisos.push(`Sem quantidade válida (não conferida): “${nome}”${mq ? ' (' + mq[1] + ')' : ''}`);
            }
            linhas.push({ nome, codigo: cod ? cod.t : '', valor, qtd });
        }
    }
    const vistos = new Map();
    linhas.forEach(l => { if (l.codigo) vistos.set(l.codigo, (vistos.get(l.codigo) || 0) + 1); });
    vistos.forEach((n, cod) => { if (n > 1) avisos.push(`O código ${cod} aparece ${n} vezes no PDF.`); });
    return { linhas, avisos, temQtd };
}

// ── Estado e acesso ao banco ────────────────────────────────────
let S = null;           // estado da importação em andamento
let APR = { aliases: {}, ignoradosPdf: {}, ignoradosCtw: {}, catAliases: {}, catIgnorados: {}, catalogo: null, esg: {}, contas: {}, contasZip: {}, naoWhats: {} };

// Contas de WhatsApp: cada uma tem catálogo, esgotados e lista de pendências próprios. "loja" é a original (caminhos antigos).
// Vínculos de nomes são compartilhados. O PDF do Stock 2.0 alimenta todas as contas de uma vez.
let CONTA = (() => { try { return localStorage.getItem('ctwPsConta') || 'loja'; } catch (e) { return 'loja'; } })();
const raiz = (id = CONTA) => id === 'loja' ? BASE : `${BASE}/contas/${id}`;
function usarConta(id) {
    if (!APR.contas[id]) id = 'loja';
    CONTA = id; try { localStorage.setItem('ctwPsConta', id); } catch (e) {}
    APR.catalogo = APR.contas[id].catalogo; APR.esg = APR.contas[id].esg;
}
async function criarConta(nome) {
    nome = String(nome || '').trim().slice(0, 30); if (!nome) return;
    let id = semAcento(nome).toLowerCase().replace(/[^a-z0-9]+/g, '') || 'conta', k = id, n = 1;
    while (APR.contas[id]) id = k + (++n);
    await update(ref(getDb()), { [`${BASE}/contasNomes/${id}`]: nome });
    APR.contas[id] = { nome, catalogo: null, esg: {}, zap: {}, fixos: {} };
    usarConta(id);
}
async function renomearConta(id, nome) {
    nome = String(nome || '').trim().slice(0, 30); if (!nome || !APR.contas[id]) return;
    await update(ref(getDb()), { [id === 'loja' ? `${BASE}/lojaNome` : `${BASE}/contasNomes/${id}`]: nome });   // a conta original guarda o nome à parte (os caminhos dela são os antigos)
    APR.contas[id].nome = nome;
}
async function excluirConta(id) {
    if (id === 'loja' || !APR.contas[id]) return;
    const upd = { [`${BASE}/contasNomes/${id}`]: null, [`${BASE}/contas/${id}`]: null };
    Object.entries(APR.contasZip).forEach(([k, cid]) => { if (cid === id) upd[`${BASE}/contasZip/${k}`] = null; });
    await update(ref(getDb()), upd);
    delete APR.contas[id];
    if (CONTA === id) usarConta('loja');
}

async function carregarAprendizado() {
    const snap = await get(ref(getDb(), BASE));
    const v = snap.val() || {};
    APR = { aliases: v.aliases || {}, ignoradosPdf: v.ignoradosPdf || {}, ignoradosCtw: v.ignoradosCtw || {}, catAliases: v.catAliases || {}, catIgnorados: v.catIgnorados || {}, ultimoPdf: v.ultimoPdf || null, catalogo: v.catalogo || null, esg: v.esg || {}, contas: {}, contasZip: v.contasZip || {}, naoWhats: v.naoWhats || {} };
    APR.contas.loja = { nome: v.lojaNome || 'Loja', catalogo: v.catalogo || null, esg: v.esg || {}, zap: v.zap || {}, fixos: v.fixos || {}, adicionados: v.adicionados || {} };
    Object.entries(v.contasNomes || {}).forEach(([id, nome]) => { if (id === 'loja') return; const d = (v.contas || {})[id] || {}; APR.contas[id] = { nome, catalogo: d.catalogo || null, esg: d.esg || {}, zap: d.zap || {}, fixos: d.fixos || {}, adicionados: d.adicionados || {} }; });
    usarConta(CONTA);
}

function usuario() { try { return localStorage.getItem('ctwUserProfile') || ''; } catch (e) { return ''; } }

// ── Apoio: idade do catálogo, pendências por conta, aviso "Desfazer", navegação ──
const DIAS_ANTIGO = 14;           // catálogo mais velho que isso: o aviso de esgotado pode estar errado
const idadeDias = cat => (cat && cat.atualizado) ? Math.floor((Date.now() - cat.atualizado) / 86400000) : null;
const idadeTxt = cat => { const d = idadeDias(cat); return d === null ? 'sem catálogo' : d === 0 ? 'de hoje' : d === 1 ? 'de há 1 dia' : `de há ${d} dias`; };
const catAntigo = cat => { const d = idadeDias(cat); return d !== null && d > DIAS_ANTIGO; };
// preço de quem também precisa reativar aparece só em "Reativar" (mudar preço + reativar num cartão)
function pend(id) {
    const c = APR.contas[id] || {}, e = Object.values(c.esg || {});
    return { preco: Object.keys(c.zap || {}).filter(k => !(c.esg && c.esg[k] && c.esg[k].estado === 'reativar')).length, desativar: e.filter(x => x.estado === 'desativar').length, reativar: e.filter(x => x.estado === 'reativar').length, adicionar: e.filter(x => x.estado === 'adicionar').length };
}
const totalPend = id => { const p = pend(id); return p.preco + p.desativar + p.reativar + p.adicionar; };

let TELA = 'hub';                 // para o botão ‹ saber voltar
let _toastT = null, _toastFn = null;
function toast(msg, desfazer) {
    if (!overlay) return;
    clearTimeout(_toastT);
    const velho = overlay.querySelector('.ps-toast'); if (velho) velho.remove();
    _toastFn = desfazer || null;
    const el = document.createElement('div'); el.className = 'ps-toast';
    el.innerHTML = `<span>${esc(msg)}</span>${desfazer ? '<button type="button" data-act="toastdesfazer">Desfazer</button>' : ''}`;
    overlay.appendChild(el);
    _toastT = setTimeout(() => { el.remove(); _toastFn = null; }, 6000);
}
function titulo(t) { const el = overlay && overlay.querySelector('.ps-topo b'); if (el) el.textContent = t; }

// ── Classificação ───────────────────────────────────────────────
function classificar(linhasPdf, produtos) {
    const ctw = produtos.map(p => ({ p, id: p.id, nome: p.nome || '', valor: valorCtw(p), an: analisar(p.nome || '') }));
    const porId = new Map(ctw.map(c => [c.id, c]));
    const porKey = new Map();
    ctw.forEach(c => { if (!porKey.has(c.an.key)) porKey.set(c.an.key, []); porKey.get(c.an.key).push(c); });

    let pdf = linhasPdf.map((l, i) => ({ ...l, i, an: analisar(l.nome), ignorar: NAO_SINCRONIZAR.test(l.nome) }));
    // Vários nomes do Stock 2.0 ligados ao MESMO produto do CTW viram uma linha só: quantidade somada.
    // Se os valores forem diferentes, o preço desse produto não é alterado (r.conflito) e a tela avisa para desligar um dos nomes.
    const grupos = new Map();
    pdf.forEach(r => {
        if (r.ignorar) return;
        const al = (r.codigo && APR.aliases[chaveCodigo(r.codigo)]) || APR.aliases[chaveNome(r.an)];
        if (al && porId.has(al.pid) && al.spec === assinatura(r.an)) (grupos.get(al.pid) || grupos.set(al.pid, []).get(al.pid)).push(r);
    });
    // A linha que já casa pelo nome idêntico do produto (sem vínculo) também entra na soma do grupo.
    const jaNoGrupo = new Set([].concat(...grupos.values()));
    grupos.forEach((rs, pid) => {
        const c = porId.get(pid), mesmo = c && porKey.get(c.an.key);
        if (!mesmo || mesmo.length !== 1) return;
        const propria = pdf.find(r => !r.ignorar && !jaNoGrupo.has(r) && r.an.key === c.an.key && !((r.codigo && APR.aliases[chaveCodigo(r.codigo)]) || APR.aliases[chaveNome(r.an)]));
        if (propria) { rs.unshift(propria); jaNoGrupo.add(propria); }
    });
    const juntadas = new Set();
    grupos.forEach(rs => {
        if (rs.length < 2) return;
        const p = rs[0];
        p.juntas = rs.map(x => ({ nome: x.nome, valor: x.valor, qtd: x.qtd }));
        p.qtd = rs.every(x => x.qtd != null) ? rs.reduce((t, x) => t + x.qtd, 0) : null;
        if (!rs.every(x => igual(x.valor, p.valor))) p.conflito = rs.map(x => ({ nome: x.nome, valor: x.valor }));
        rs.slice(1).forEach(x => juntadas.add(x));
    });
    if (juntadas.size) pdf = pdf.filter(r => !juntadas.has(r));
    const contaKey = new Map();
    pdf.filter(r => !r.ignorar).forEach(r => { (contaKey.get(r.an.key) || contaKey.set(r.an.key, []).get(r.an.key)).push(r); });

    const reivindicado = new Map();     // id CTW → linha do PDF
    const resultado = { casados: [], perguntas: [], semCtw: [], naoVender: pdf.filter(r => r.ignorar), semMudancaAvisos: [] };

    const reivindicar = (r, c, origem) => {
        if (reivindicado.has(c.id)) return false;
        reivindicado.set(c.id, r);
        resultado.casados.push({ r, c, origem });
        return true;
    };

    const pendentes = [];
    for (const r of pdf) {
        if (r.ignorar) continue;
        // 1) vínculo aprendido (código do Stock 2.0 primeiro, depois nome)
        const al = (r.codigo && APR.aliases[chaveCodigo(r.codigo)]) || APR.aliases[chaveNome(r.an)];
        if (al && porId.has(al.pid) && al.spec === assinatura(r.an) && reivindicar(r, porId.get(al.pid), 'aprendido')) continue;
        pendentes.push(r);
    }
    const restantes = [];
    for (const r of pendentes) {
        // 2) nome idêntico — só se for inequívoco dos dois lados
        const iguais = (porKey.get(r.an.key) || []).filter(c => !reivindicado.has(c.id));
        const mesmasLinhas = contaKey.get(r.an.key) || [];
        const conflito = mesmasLinhas.length > 1 && mesmasLinhas.some(o => !igual(o.valor, r.valor));
        if (iguais.length === 1 && !conflito && reivindicar(r, iguais[0], 'igual')) continue;
        restantes.push(r);
    }
    for (const r of restantes) {
        // "Não existe no CTW" respondido antes: não pergunta de novo (só "Decidir depois" volta a perguntar)
        const jaIgnorado = (r.codigo && APR.ignoradosPdf[chaveCodigo(r.codigo)]) || APR.ignoradosPdf[chaveNome(r.an)];
        if (jaIgnorado) { resultado.semCtw.push(r); continue; }
        const cands = candidatos(r, ctw, reivindicado, LIMIAR_PERGUNTA);
        if (cands.length) resultado.perguntas.push(r); else resultado.semCtw.push(r);
    }
    return { ctw, pdf, reivindicado, ...resultado };
}

function candidatos(r, ctw, reivindicado, limiar) {
    return ctw
        .filter(c => !reivindicado.has(c.id))
        .map(c => ({ c, s: similaridade(r.an.nucleo, c.an.nucleo), d: diferencas(r.an, c.an) }))
        .filter(x => x.s >= limiar)
        .sort((a, b) => (a.d.some(z => z.forte) - b.d.some(z => z.forte)) || b.s - a.s)
        .slice(0, 4);
}

// ── Interface ───────────────────────────────────────────────────
let overlay = null;

function abrirOverlay(titulo) {
    if (overlay) overlay.remove();
    overlay = document.createElement('div');
    overlay.className = 'ps-overlay';
    overlay.setAttribute('data-dev-only', '');       // some junto se o Módulo dev for desligado (inclusive de longe)
    overlay.innerHTML = `<div class="ps-topo"><button type="button" class="ps-x" data-act="voltar" aria-label="Voltar">‹</button><b>${esc(titulo || 'WhatsApp e Preços')}</b></div><div class="ps-corpo" id="psCorpo"></div>`;
    overlay.addEventListener('click', aoClicar);
    overlay.addEventListener('input', aoDigitar);
    overlay.addEventListener('change', aoMudar);
    document.body.appendChild(overlay);
    document.documentElement.classList.add('ps-aberto');
}

function fechar() {
    if (overlay) { overlay.remove(); overlay = null; }
    document.documentElement.classList.remove('ps-aberto');
    IGN_ABERTO = {}; S = null; CAT = null; ESC_.pdf = null; ESC_.zips = {}; clearTimeout(_toastT); _toastFn = null;
}

function tela(html) {
    const c = overlay && overlay.querySelector('#psCorpo');
    if (c) { c.innerHTML = html; c.scrollTop = 0; }
}

const chip = (t, forte) => `<span class="ps-chip${forte ? ' ps-forte' : ''}">${esc(t)}</span>`;

const ESC_ = { pdf: null, zips: {} };   // arquivos escolhidos, ainda não analisados: pdf e { conta: { nome, texto, pasta, nota } }
const chipsContas = (comTotal, ativa = CONTA) => `<div class="ps-contas">${Object.entries(APR.contas).map(([id, c]) => `<button type="button" class="${id === ativa ? 'on' : ''}" data-act="conta" data-id="${esc(id)}">${esc(c.nome)}${comTotal ? ' · ' + totalPend(id) : ''}</button>`).join('')}</div>`;

// ── 1 · Início ──────────────────────────────────────────────────
async function telaInicio() {
    TELA = 'hub'; titulo('WhatsApp e Preços');
    tela('<div class="ps-msg">Carregando…</div>');
    try { await carregarAprendizado(); }
    catch (e) { return tela(`<div class="ps-msg ps-erro">Não consegui acessar o banco de dados (${esc(e.message)}). Verifique a internet e tente de novo.</div>`); }
    const ids = Object.keys(APR.contas), conta = APR.contas[CONTA], p = pend(CONTA);
    const avisos = ids.filter(id => !APR.contas[id].catalogo || catAntigo(APR.contas[id].catalogo));
    tela(`
      <div class="ps-card ps-grande">
        <div class="ps-cap">Passo 1</div>
        <b class="ps-tit">Atualizar preços</b>
        <p>Mande o PDF do Stock 2.0. O app atualiza o CTW e já diz o que fazer em cada WhatsApp.</p>
        <button type="button" class="ps-btn ps-prim ps-grande" data-act="enviar">Começar</button>
      </div>
      <div class="ps-card ps-grande">
        <div class="ps-cap">Passo 2 · Fazer no WhatsApp</div>
        ${chipsContas(true)}
        <div class="ps-tiles">
          <div class="ps-tile"><b class="ps-c-verm">${p.preco}</b><span>Corrigir preço</span></div>
          <div class="ps-tile"><b class="ps-c-amar">${p.desativar}</b><span>Desativar</span></div>
          <div class="ps-tile"><b class="ps-c-azul">${p.reativar}</b><span>Reativar</span></div>
          <div class="ps-tile"><b class="ps-c-verde">${p.adicionar}</b><span>Adicionar</span></div>
        </div>
        <button type="button" class="ps-btn" data-act="zap">Abrir a lista de ${esc(conta.nome)}</button>
      </div>
      ${avisos.map(id => `<div class="ps-aviso-card"><b>${APR.contas[id].catalogo ? `Catálogo de ${esc(APR.contas[id].nome)} está antigo` : `${esc(APR.contas[id].nome)} ainda não tem catálogo`}</b>
        <span>${APR.contas[id].catalogo ? `O último ZIP é ${idadeTxt(APR.contas[id].catalogo)}. Os avisos de esgotado dessa conta podem estar errados.` : 'Sem o ZIP, essa conta não recebe aviso de esgotado.'}</span></div>`).join('')}
      <button type="button" class="ps-btn ps-suave" data-act="avancado">Avançado ›</button>`);
}

// ── 2 · Atualizar preços (PDF + ZIP de cada conta) ──────────────
function telaEnviar() {
    TELA = 'enviar'; titulo('Atualizar preços');
    const nZip = Object.keys(ESC_.zips).length;
    const arq = (f, texto) => f ? `<div class="ps-nome">${esc(f.name)}</div><div class="ps-sub">${texto}</div>` : '';
    tela(`
      <div class="ps-card">
        <div class="ps-passo"><span class="ps-n on">1</span><b>PDF do Stock 2.0</b></div>
        <div class="ps-arq"><span class="ps-tipo ps-pdf">PDF</span><div class="ps-grow">${ESC_.pdf ? arq(ESC_.pdf, 'pronto para analisar') : '<div class="ps-sub">Escolha o “Catálogo de produtos” gerado no Stock 2.0.</div>'}</div>
          <button type="button" class="ps-link" data-act="escolherarq" data-alvo="#psArquivo">${ESC_.pdf ? 'Trocar' : 'Escolher'}</button><input type="file" id="psArquivo" class="ps-fileoff" accept="application/pdf,.pdf" tabindex="-1" aria-hidden="true"></div>
        <div class="ps-sub">Vale para todas as contas de WhatsApp.</div>
      </div>
      <div class="ps-card">
        <div class="ps-passo"><span class="ps-n">2</span><b class="ps-grow">Catálogo de cada WhatsApp</b><span class="ps-opc">opcional</span></div>
        ${Object.entries(APR.contas).map(([id, c]) => { const z = ESC_.zips[id]; return `
          <div class="ps-arq${!z && catAntigo(c.catalogo) ? ' ps-arq-aviso' : ''}"><div class="ps-grow">
            <div class="ps-nome">${esc(c.nome)}</div>
            <div class="ps-sub${!z && catAntigo(c.catalogo) ? ' ps-c-amar' : ''}">${z ? `${esc(z.nome)} · pronto para analisar${z.pasta ? '' : ''}` : c.catalogo ? `ZIP ${idadeTxt(c.catalogo)} · ${Object.keys(c.catalogo.itens || {}).length} produtos${catAntigo(c.catalogo) ? ' · antigo' : ''}` : 'Ainda sem ZIP'}</div>
            ${z && z.nota ? `<div class="ps-sub ps-c-amar">${esc(z.nota)}</div>` : ''}</div>
            <button type="button" class="ps-link" data-act="escolherarq" data-alvo=".psZipIn[data-conta='${esc(id)}']">${z ? 'Trocar' : c.catalogo ? 'Atualizar' : 'Escolher'}</button><input type="file" class="psZipIn ps-fileoff" data-conta="${esc(id)}" accept=".zip,.csv,application/zip,text/csv" tabindex="-1" aria-hidden="true"></div>`; }).join('')}
        <div class="ps-sub">Ao escolher um ZIP o app lê o nome da loja dentro do arquivo e já sabe de qual conta ele é.</div>
      </div>
      <button type="button" class="ps-btn ps-prim ps-grande" data-act="analisar"${ESC_.pdf || nZip ? '' : ' disabled'}>${ESC_.pdf ? 'Analisar' : nZip ? 'Guardar catálogo' : 'Escolha o PDF para analisar'}</button>`);
}

// Lê o ZIP/CSV agora (o texto fica na memória até "Analisar") e descobre de qual conta ele é pela pasta de dentro do ZIP
async function aoEscolherZip(arq, cid) {
    if (!arq) return;
    tela('<div class="ps-msg">Lendo o arquivo…</div>');
    try {
        let texto, pasta = '';
        if (/\.zip$/i.test(arq.name)) { const r = await lerZip(await arq.arrayBuffer()); texto = r.texto; pasta = r.pasta; }
        else texto = await arq.text();
        if (!itensDoCsv(texto).length) throw new Error('Não encontrei produtos com preço nesse arquivo.');
        let alvo = cid, nota = '';
        const chave = pasta ? chaveFb(norm(pasta)) : '';
        const mapeada = chave && APR.contasZip[chave];
        if (mapeada && APR.contas[mapeada] && mapeada !== cid) { alvo = mapeada; nota = `Reconhecido: este ZIP é da conta ${APR.contas[mapeada].nome}.`; }
        else if (mapeada && APR.contas[mapeada]) nota = 'Conta confirmada pelo nome da loja no ZIP.';
        ESC_.zips[alvo] = { nome: arq.name, texto, pasta, nota };
    } catch (e) {
        telaEnviar();
        return overlay.querySelector('#psCorpo').insertAdjacentHTML('afterbegin', `<div class="ps-msg ps-erro">${esc(e.message)}</div>`);
    }
    telaEnviar();
}

async function analisarTudo() {
    const { pdf, zips } = ESC_, ids = Object.keys(zips);
    if (!pdf && !ids.length) return;
    ESC_.pdf = null; ESC_.zips = {}; S = null; CAT = null;
    for (const cid of ids) {
        usarConta(cid);
        tela(`<div class="ps-msg">Lendo o catálogo de ${esc(APR.contas[cid].nome)}…</div>`);
        await importarCatalogo(zips[cid].texto, true);
        const k = zips[cid].pasta ? chaveFb(norm(zips[cid].pasta)) : '';
        if (k && APR.contasZip[k] !== cid) {                    // lembra: esta pasta é desta conta
            await update(ref(getDb()), { [`${BASE}/contasZip/${k}`]: cid }); APR.contasZip[k] = cid;
        }
    }
    if (!pdf) return fimCatalogo();
    return aoEscolherPdf(pdf);
}

async function aoEscolherPdf(arq) {
    if (!arq) return;
    tela('<div class="ps-msg">Lendo o PDF…</div>');
    try {
        const { linhas, avisos, temQtd } = await lerPdf(arq);
        if (!linhas.length) throw new Error('Não encontrei nenhum produto com valor nesse PDF. É o “Catálogo de produtos” do Stock 2.0?');
        const produtos = (window.products || []).filter(p => p && p.id);
        if (!produtos.length) throw new Error('O CTW ainda não carregou os produtos. Aguarde alguns segundos e tente de novo.');
        await carregarAprendizado();
        const cl = classificar(linhas, produtos);
        try {      // últimas linhas do PDF: a aba Nomes ligados busca nelas para ligar mais de um nome ao mesmo produto
            const itens = {}; linhas.forEach((l, i) => { if (!NAO_SINCRONIZAR.test(l.nome)) itens['l' + i] = { n: l.nome, c: l.codigo || '', q: l.qtd == null ? null : l.qtd, p: l.valor }; });
            await update(ref(getDb()), { [`${BASE}/ultimoPdf`]: { quando: Date.now(), arquivo: arq.name || '', usuario: usuario(), itens } });
        } catch (e) { /* só atrapalha a busca de nomes; segue sem */ }
        S = { arquivo: arq.name, pdfData: arq.lastModified || 0, temQtd: !!temQtd, avisos, cl, linhas, decisoes: [], novosAliases: [], novosIgnoradosPdf: [], pularResto: false, fila: cl.perguntas.slice(), total: cl.perguntas.length, aceitar: {} };
        proximaPergunta();
    } catch (e) {
        tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div><button type="button" class="ps-btn" data-act="inicio">Voltar</button>`);
    }
}

function proximaPergunta() {
    if (!S.fila.length || S.pularResto) return telaPrevia();
    const r = S.fila[0];
    const cands = candidatos(r, S.cl.ctw, S.cl.reivindicado, LIMIAR_PERGUNTA);
    if (!cands.length) { S.cl.semCtw.push(r); S.fila.shift(); return proximaPergunta(); }
    S.fase = 'pdf'; TELA = 'pergunta'; titulo('É este produto?');
    const n = S.total - S.fila.length + 1;
    tela(`
      <div class="ps-prog">Pergunta ${n} de ${S.total}</div>
      <div class="ps-card">
        <div class="ps-cap">No Stock 2.0</div>
        <div class="ps-nome">${esc(r.nome)}</div>
        <div class="ps-valor">${brl(r.valor)}</div>
      </div>
      <div class="ps-cap ps-esp">É o mesmo produto de qual item do CTW?</div>
      ${cands.map(x => `
        <button type="button" class="ps-cand" data-act="mesmo" data-id="${esc(x.c.id)}">
          <span class="ps-nome">${esc(x.c.nome)}</span>
          <span class="ps-sub">hoje ${brl(x.c.valor)} → ${brl(r.valor)}</span>
          <span class="ps-chips">${x.d.length ? x.d.map(z => chip(z.t, z.forte)).join('') : chip('especificações iguais')}</span>
        </button>`).join('')}
      <div class="ps-busca"><input type="search" id="psBusca" placeholder="Buscar outro produto do CTW…" autocomplete="off"></div>
      <div id="psBuscaRes"></div>
      <button type="button" class="ps-btn ps-prim" data-act="pular">Pular por agora</button>
      <button type="button" class="ps-btn" data-act="naoexiste">Não existe no CTW</button>
      <button type="button" class="ps-btn ps-suave" data-act="maisopc">Mais opções ${S.maisOpc ? '⌃' : '›'}</button>
      ${S.maisOpc ? `<button type="button" class="ps-btn" data-act="addform" data-origem="pergunta" data-i="${r.i}">Adicionar ao CTW (editar nome e preço)</button>
      <button type="button" class="ps-btn" data-act="pularresto">Pular as ${S.fila.length} perguntas restantes</button>` : ''}`);
}

function resultadoBusca(q) {
    const box = overlay.querySelector('#psBuscaRes'); if (!box) return;
    const t = semAcento(q).toUpperCase().split(/\s+/).filter(Boolean);
    if (!t.length) { box.innerHTML = ''; return; }
    const r = S.fila[0];
    const lista = S.cl.ctw.filter(c => !S.cl.reivindicado.has(c.id) && t.every(w => semAcento(c.nome).toUpperCase().includes(w))).slice(0, 8);
    box.innerHTML = lista.map(c => {
        const d = diferencas(r.an, c.an);
        return `<button type="button" class="ps-cand" data-act="mesmo" data-id="${esc(c.id)}"><span class="ps-nome">${esc(c.nome)}</span><span class="ps-sub">hoje ${brl(c.valor)} → ${brl(r.valor)}</span><span class="ps-chips">${d.map(z => chip(z.t, z.forte)).join('')}</span></button>`;
    }).join('') || '<div class="ps-cap">Nada encontrado.</div>';
}

function aoDigitar(e) {
    if (e.target.id === 'psBuscaVinc') {
        const q = norm(e.target.value).split(' ').filter(Boolean);
        overlay.querySelectorAll('.ps-it[data-q], .ps-vc[data-q]').forEach(el => { el.hidden = !q.every(t => el.dataset.q.includes(t)); });
    }
    if (e.target.id === 'psBuscaDiag') { const box = overlay.querySelector('#psDiagRes'); if (box) box.innerHTML = diagnosticoPdf(e.target.value); }
    if (e.target.id === 'psBuscaLigar' && VINC.pid) { const box = overlay.querySelector('#psLigarRes'); if (box) box.innerHTML = resultadosLigar(VINC.pid, e.target.value); }
    if (e.target.id === 'psBusca' && S) resultadoBusca(e.target.value);
    if (e.target.id === 'psBuscaPdf' && S && S.vinculo) resultadoBuscaPdf(e.target.value);
    if (e.target.classList && e.target.classList.contains('psDiag') && S) { const box = e.target.closest('details').querySelector('.psDiagRes'); if (box) box.innerHTML = diagAdd(e.target.dataset.conta, e.target.value); }
    if (e.target.id === 'psBuscaAdd' && S) { const box = overlay.querySelector('#psAddRes'); if (box) box.innerHTML = listaAdicionar(e.target.value); }
}
function aoMudar(e) {
    if (e.target.id === 'psArquivo') { ESC_.pdf = (e.target.files && e.target.files[0]) || ESC_.pdf; telaEnviar(); }
    if (e.target.classList && e.target.classList.contains('psZipIn')) aoEscolherZip(e.target.files && e.target.files[0], e.target.dataset.conta);
    if (e.target.id === 'psCatExtra') { const n = numero(e.target.value); try { localStorage.setItem('ctwCatExtra', String(n)); } catch (x) {} }
    if (e.target.id === 'psPrints') aoEscolherPrints(e.target.files);
    if (S && S.q && e.target.dataset && (e.target.dataset.qsel !== undefined || e.target.dataset.qzero !== undefined)) {
        if (e.target.dataset.qsel !== undefined) S.qSel[e.target.dataset.qsel] = e.target.checked; else S.qZero[e.target.dataset.qzero] = e.target.checked;
        const bt = overlay.querySelector('[data-act="qaplicar"]');
        const n = S.q.linhas.filter(x => x.mudou && qMarcada(x)).length + S.q.ausentes.filter(qZera).length;
        if (bt) { bt.textContent = n ? `Atualizar ${n} quantidade(s)` : 'Nada marcado'; bt.disabled = !n || (S.q.abaixo && !S.q70); }
        return;
    }
    if (S && e.target.dataset && e.target.dataset.sus !== undefined) {
        S.aceitar[e.target.dataset.sus] = e.target.checked;
        const bt = overlay.querySelector('[data-act="aplicar"]');
        const n = S.mud.filter(x => x.mudou && !x.invalido && (!x.suspeito || S.aceitar[x.id])).length;
        if (bt && n) bt.textContent = `Atualizar ${n} preço(s) no CTW`;
    }
}

function confirmarVinculo(r, c) {
    S.cl.reivindicado.set(c.id, r);
    S.cl.casados.push({ r, c, origem: 'confirmado' });
    S.novosAliases.push({ r, c });
}

// ── Prévia ──────────────────────────────────────────────────────
function montarMudancas() {
    return S.cl.casados.map(({ r, c, origem }) => {
        const de = c.valor, para = r.valor;
        const mudou = !igual(de, para);
        const pct = de > 0 ? (para - de) / de : null;
        const invalido = !(para > 0) || !!r.conflito;
        const suspeito = !invalido && mudou && (pct === null ? false : Math.abs(pct) > LIMITE_SUSPEITO);
        return { r, c, origem, de, para, mudou, pct, invalido, suspeito, id: c.id, conflito: r.conflito || null };
    });
}

function telaPrevia() {
    TELA = 'previa'; titulo('Conferir antes de atualizar');
    S.mud = montarMudancas();
    const m = S.mud;
    const muda = m.filter(x => x.mudou && !x.invalido);
    const sem = m.filter(x => !x.mudou && !x.invalido);
    const inval = m.filter(x => x.invalido && !x.conflito);
    const conflitos = m.filter(x => x.conflito);
    muda.forEach(x => { if (x.suspeito && !(x.id in S.aceitar)) S.aceitar[x.id] = false; });
    const linha = x => `
      <div class="ps-it${x.suspeito ? ' ps-sus' : ''}">
        ${x.suspeito ? `<label class="ps-ck"><input type="checkbox" data-sus="${esc(x.id)}" ${S.aceitar[x.id] ? 'checked' : ''}></label>` : ''}
        <div class="ps-grow"><div class="ps-nome">${esc(x.c.nome)}</div>
          <div class="ps-sub">${brl(x.de)} → <b>${brl(x.para)}</b>${x.pct === null ? ' · sem preço antes' : ` · ${x.pct > 0 ? '+' : ''}${(x.pct * 100).toFixed(0)}%`}${x.origem !== 'igual' ? ` · ${x.origem}` : ''}</div>
          ${x.suspeito ? '<div class="ps-aviso">Variação grande — marque a caixa para aplicar.</div>' : ''}</div>
      </div>`;
    const nAplicar = muda.filter(x => !x.suspeito || S.aceitar[x.id]).length;
    tela(`
      <div class="ps-card">
        <div class="ps-lin"><span>Preços que vão mudar</span><b>${muda.length}</b></div>
        <div class="ps-lin"><span>Já estão iguais ao Stock 2.0</span><b>${sem.length}</b></div>
        <div class="ps-lin"><span>Sem correspondência no CTW (não mexo)</span><b>${S.cl.semCtw.length + S.fila.length}</b></div>
        ${inval.length ? `<div class="ps-lin"><span>Valor inválido no PDF (não aplico)</span><b>${inval.length}</b></div>` : ''}
        ${S.avisos.length ? `<details class="ps-det"><summary>${S.avisos.length} aviso(s) na leitura do PDF</summary>${S.avisos.map(a => `<div class="ps-sub">${esc(a)}</div>`).join('')}</details>` : ''}
      </div>
      ${conflitos.length ? `<div class="ps-aviso-card"><b>${conflitos.length} produto(s) com valores diferentes (preço não alterado)</b>${conflitos.map(x => `<span><b>${esc(x.c.nome)}</b>: ${x.conflito.map(v => `${esc(v.nome)} ${brl(v.valor)}`).join(' · ')}. Desligue um dos nomes em Avançado › Nomes ligados.</span>`).join('')}</div>` : ''}
      ${cartaoWhats(calcTodasEsg())}
      ${cartaoQuantidades()}
      ${muda.length ? muda.map(linha).join('') : '<div class="ps-msg">Nenhum preço precisa mudar.</div>'}
      <button type="button" class="ps-btn ps-prim" data-act="aplicar">${muda.length ? `Atualizar ${nAplicar} preço(s) no CTW` : 'Concluir'}</button>
      <button type="button" class="ps-btn ps-suave" data-act="inicio">Cancelar (nada é alterado)</button>`);
}

// ── Quantidades: coluna "EST. ATUAL" do PDF → products/{id}/quantidade ─────────────────────
// Só o TOTAL do produto muda (as cores ficam). Produto que vem no PDF com quantidade volta a contar (tira o "ignorar contagem");
// "ignorar mesmo com quantidade" (ignorarSempre) e itens "NÃO VENDER"/"TIRAR PEÇAS"/"B.O DE PLACA" não são mexidos.
// Quem o CTW tem e o PDF não trouxe só zera se você marcar. Tudo gravado de uma vez, com registro para desfazer.
const LIMIAR_CASADOS_QTD = 0.7;     // menos que isso do PDF casado com o CTW: provável PDF errado/incompleto
const SALTO_QTD = 10;               // diferença grande (e ≥ 3x ou ≤ 1/3): não vem marcada

const qtdCtw = p => Math.max(0, parseInt(p && p.quantidade, 10) || 0);
const produtoVivo = id => (window.products || []).find(p => p && p.id === id);

function montarQuantidades() {
    const linhas = [], sempre = [], semQtd = [];
    for (const { r, c } of S.cl.casados) {
        if (r.qtd == null) { semQtd.push(r); continue; }
        const p = produtoVivo(c.id) || c.p;
        if (p.ignorarSempre) { sempre.push({ r, c }); continue; }
        const de = qtdCtw(p), para = r.qtd, volta = !!p.ignorarContagem;
        const salto = Math.abs(para - de) >= SALTO_QTD && (de === 0 ? para >= SALTO_QTD * 2 : (para >= de * 3 || para <= de / 3));
        linhas.push({ id: c.id, c, r, de, para, volta, mudou: de !== para || volta, salto });
    }
    const pres = presencaPdf(), duv = duvidaPdf();
    const naoVenderKeys = new Set(S.cl.naoVender.map(r => r.an.key));
    const ausentes = S.cl.ctw.filter(c => {
        const p = produtoVivo(c.id) || c.p;
        return !pres.has(c.id) && !duv.has(c.id) && qtdCtw(p) > 0 && !p.ignorarContagem && !p.ignorarSempre
            && !NAO_SINCRONIZAR.test(c.nome) && !naoVenderKeys.has(c.an.key) && !(S.ctwDescartados && S.ctwDescartados.has(c.id));
    }).map(c => ({ id: c.id, c, de: qtdCtw(produtoVivo(c.id) || c.p) }));
    const base = S.cl.pdf.filter(r => !r.ignorar).length;
    const frac = base ? S.cl.casados.length / base : 1;
    return { linhas, sempre, semQtd, ausentes, naoVender: S.cl.naoVender, frac, abaixo: frac < LIMIAR_CASADOS_QTD };
}

const qMarcada = x => (x.id in S.qSel ? S.qSel[x.id] : (x.mudou && !x.salto));
const qZera = x => !!S.qZero[x.id];

function qResumo() {
    const q = montarQuantidades();
    return { q, muda: q.linhas.filter(x => x.mudou), iguais: q.linhas.filter(x => !x.mudou) };
}

async function telaQuantidades() {
    TELA = 'quantidades'; titulo('Conferir quantidades');
    S.qSel = S.qSel || {}; S.qZero = S.qZero || {};
    let ult = null;
    try { ult = (await get(ref(getDb(), `${BASE}/qtdUltima`))).val(); } catch (e) { /* aviso de data é só informativo */ }
    const { q, muda, iguais } = qResumo();
    S.q = q;
    const quando = t => new Date(t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    const velho = ult && ult.pdfData && S.pdfData && S.pdfData < ult.pdfData;
    const nMarc = muda.filter(qMarcada).length + q.ausentes.filter(qZera).length;
    const bloqueado = q.abaixo && !S.q70;
    const volta = muda.filter(x => x.volta).length;
    const linha = x => `
      <div class="ps-it${x.salto ? ' ps-sus' : ''}">
        <label class="ps-ck"><input type="checkbox" data-qsel="${esc(x.id)}" ${qMarcada(x) ? 'checked' : ''}></label>
        <div class="ps-grow"><div class="ps-nome">${esc(x.c.nome)}</div>
          <div class="ps-sub">No app <b>${x.de}</b> → PDF <b>${x.para}</b>${x.para !== x.de ? ` (${x.para > x.de ? '+' : ''}${x.para - x.de})` : ''}</div>
          <div class="ps-chips">${x.volta ? chip('volta a contar', true) : ''}${x.salto ? chip('diferença grande', true) : ''}</div></div>
      </div>`;
    tela(`
      <div class="ps-sub">${esc(S.arquivo || '')}</div>
      <div class="ps-card">
        <div class="ps-lin"><span>Quantidades que diferem</span><b>${muda.length}</b></div>
        ${volta ? `<div class="ps-lin"><span>Voltam a contar (estavam em “ignorar”)</span><b>${volta}</b></div>` : ''}
        <div class="ps-lin"><span>Já iguais ao PDF</span><b>${iguais.length}</b></div>
        ${q.sempre.length ? `<div class="ps-lin"><span>Ignorados sempre (não mexo)</span><b>${q.sempre.length}</b></div>` : ''}
        ${q.naoVender.length ? `<div class="ps-lin"><span>“Não vender” no PDF (não mexo)</span><b>${q.naoVender.length}</b></div>` : ''}
        ${q.semQtd.length ? `<div class="ps-lin"><span>Sem quantidade válida no PDF (não mexo)</span><b>${q.semQtd.length}</b></div>` : ''}
        <div class="ps-lin"><span>Sem correspondência no CTW (não mexo)</span><b>${S.cl.semCtw.length + S.fila.length}</b></div>
      </div>
      ${q.abaixo ? `<div class="ps-card ps-alerta"><div class="ps-aviso">Só ${Math.round(q.frac * 100)}% das linhas do PDF casaram com produtos do CTW. O PDF pode ser outro ou estar incompleto.</div>
        ${S.q70 ? '<div class="ps-sub">Você confirmou que está certo.</div>' : '<button type="button" class="ps-btn ps-perigo" data-act="q70">Sim, o PDF está certo: liberar</button>'}</div>` : ''}
      ${velho ? `<div class="ps-card ps-alerta"><div class="ps-aviso">Este arquivo é de ${quando(S.pdfData)}, mais antigo que o PDF da última conferência (${quando(ult.pdfData)}). Confira se é o certo.</div></div>` : ''}
      ${!S.temQtd ? '<div class="ps-card ps-alerta"><div class="ps-aviso">Este PDF não tem a coluna “EST. ATUAL”. Gere o catálogo do Stock 2.0 com a quantidade.</div></div>' : ''}
      ${muda.length ? `<div class="ps-lin"><button type="button" class="ps-link" data-act="qmarcar" data-v="1">Marcar todas</button><button type="button" class="ps-link" data-act="qmarcar" data-v="0">Desmarcar todas</button></div>` : '<div class="ps-msg">Nenhuma quantidade precisa mudar.</div>'}
      ${muda.map(linha).join('')}
      ${q.ausentes.length ? `<details class="ps-det"><summary>${q.ausentes.length} no app e fora do PDF (zerar?)</summary>
        <div class="ps-sub">O PDF não trouxe estes produtos. Nada é zerado sem você marcar.</div>
        <div class="ps-lin"><button type="button" class="ps-link" data-act="qzerar" data-v="1">Marcar todos para zerar</button><button type="button" class="ps-link" data-act="qzerar" data-v="0">Desmarcar</button></div>
        ${q.ausentes.map(x => `<div class="ps-it"><label class="ps-ck"><input type="checkbox" data-qzero="${esc(x.id)}" ${qZera(x) ? 'checked' : ''}></label>
          <div class="ps-grow"><div class="ps-nome">${esc(x.c.nome)}</div><div class="ps-sub">No app <b>${x.de}</b> → <b>0</b></div></div></div>`).join('')}</details>` : ''}
      ${q.sempre.length ? `<details class="ps-det"><summary>${q.sempre.length} ignorados sempre (não mexo)</summary>${q.sempre.map(x => `<div class="ps-sub">${esc(x.c.nome)} · PDF ${x.r.qtd}</div>`).join('')}</details>` : ''}
      ${q.naoVender.length ? `<details class="ps-det"><summary>${q.naoVender.length} “não vender” no PDF (não mexo)</summary>${q.naoVender.map(r => `<div class="ps-sub">${esc(r.nome)}${r.qtd != null ? ' · ' + r.qtd : ''}</div>`).join('')}</details>` : ''}
      <button type="button" class="ps-btn ps-prim ps-grande" data-act="qaplicar" ${nMarc && !bloqueado ? '' : 'disabled'}>${nMarc ? `Atualizar ${nMarc} quantidade(s)` : 'Nada marcado'}</button>
      <button type="button" class="ps-btn ps-suave" data-act="qvoltar">Voltar</button>`);
}

async function aplicarQuantidades() {
    const q = S.q; if (!q) return;
    const marcadas = q.linhas.filter(x => x.mudou && qMarcada(x)).map(x => ({ ...x, zerar: false }));
    const zeradas = q.ausentes.filter(qZera).map(x => ({ id: x.id, c: x.c, de: x.de, para: 0, volta: false, zerar: true }));
    const alvo = marcadas.concat(zeradas);
    if (!alvo.length) return;
    tela('<div class="ps-msg">Aplicando…</div>');
    try {
        // outra pessoa pode ter vendido/ajustado durante a conferência: quem mudou desde a tela não é sobrescrito
        const seguros = [], mexidos = [];
        for (const x of alvo) {
            const v = produtoVivo(x.id), ign = v ? !!v.ignorarContagem : false;
            const igualAoVisto = v && qtdCtw(v) === x.de && !v.ignorarSempre && (x.zerar ? true : ign === x.volta);
            (igualAoVisto ? seguros : mexidos).push(x);
        }
        const db = getDb(), upd = updAprendizado(S.novosAliases, S.novosIgnoradosPdf), logItens = {};
        for (const x of seguros) {
            const v = produtoVivo(x.id), ignDe = !!v.ignorarContagem;
            upd[`products/${x.id}/quantidade`] = x.para;
            if (x.volta) upd[`products/${x.id}/ignorarContagem`] = false;
            logItens[x.id] = { nome: x.c.nome, de: x.de, para: x.para, ignDe, ignPara: x.volta ? false : ignDe };
        }
        let logId = null;
        if (seguros.length) {
            logId = push(ref(db, BASE + '/log')).key;
            upd[`${BASE}/log/${logId}`] = { quando: Date.now(), arquivo: S.arquivo || '', usuario: usuario(), tipo: 'quantidade', itens: logItens };
            upd[`${BASE}/qtdUltima`] = { quando: Date.now(), arquivo: S.arquivo || '', usuario: usuario(), pdfData: S.pdfData || 0 };
            const antigos = Object.keys((await get(ref(db, BASE + '/log'))).val() || {}).sort().slice(0, -(MAX_LOGS - 1));
            antigos.forEach(k => { upd[`${BASE}/log/${k}`] = null; });
        }
        if (!Object.keys(upd).length) return telaQuantidades();
        await update(ref(db), upd);                       // tudo ou nada: quantidades + registro + vínculos juntos
        S.novosAliases = []; S.novosIgnoradosPdf = [];    // já foram gravados
        S.qLogId = logId; S.qSel = {}; S.qZero = {};
        const voltaram = seguros.filter(x => x.volta).length, zer = seguros.filter(x => x.zerar).length;
        tela(`<div class="ps-card ps-ok"><b>Quantidades atualizadas</b>
          <div class="ps-lin"><span>Produtos atualizados</span><b>${seguros.length}</b></div>
          ${voltaram ? `<div class="ps-lin"><span>Voltaram a contar</span><b>${voltaram}</b></div>` : ''}
          ${zer ? `<div class="ps-lin"><span>Zerados (fora do PDF)</span><b>${zer}</b></div>` : ''}
          ${mexidos.length ? `<div class="ps-lin"><span>Mudaram durante a conferência (não mexi)</span><b>${mexidos.length}</b></div>` : ''}</div>
          <div class="ps-cap">O que mudou</div>
          ${seguros.slice(0, 40).map(x => `<div class="ps-lh"><div class="ps-grow"><div class="ps-nome">${esc(x.c.nome)}</div>${x.volta ? '<div class="ps-sub"><span class="ps-chip ps-ve">voltou a contar</span></div>' : ''}</div><b>${x.de} → ${x.para}</b></div>`).join('')}
          ${seguros.length > 40 ? `<div class="ps-sub">E mais ${seguros.length - 40}. A lista completa fica em Avançado → Histórico.</div>` : ''}
          ${logId ? `<button type="button" class="ps-ob ps-ob-am" data-act="desfazer" data-id="${esc(logId)}">Desfazer esta conferência</button>` : ''}
          <button type="button" class="ps-btn ps-prim" data-act="qvoltar">Continuar</button>
          <button type="button" class="ps-btn ps-suave" data-act="fechar">Fechar</button>`);
    } catch (e) {
        const regra = /permission/i.test(e.message || '') ? ' O Firebase precisa liberar escrita em “products” e em “settings/precosync”.' : '';
        tela(`<div class="ps-msg ps-erro">Não consegui gravar (${esc(e.message)}). Nada foi alterado.${regra}</div><button type="button" class="ps-btn" data-act="quantidades">Voltar às quantidades</button>`);
    }
}

// cartão que leva à conferência (prévia e relatório): só quando o PDF trouxe a coluna de quantidade
function cartaoQuantidades() {
    if (!S || !S.temQtd) return '';
    const { muda } = qResumo();
    return `<button type="button" class="ps-resumo ps-resumo-btn" data-act="quantidades"><span class="ps-num">${muda.length}</span><span class="ps-grow"><b>Conferir quantidades</b><span class="ps-sub">${muda.length ? 'Estoque do app diferente do PDF' : 'Estoque do app igual ao PDF'}</span></span><i class="bi bi-chevron-right"></i></button>`;
}

// ── Esgotados: o que está no catálogo e não veio no PDF → desativar no WhatsApp ──
// Estados por produto (settings/precosync/esg/{pid}): desativar (aviso pendente) → desativado (você confirmou)
// → reativar (voltou ao PDF) → some quando você reativa. "ainda" = "ainda tem": não avisa até a data.
const DIAS_AINDA_TEM = 15;
const LIMITE_ESGOTADOS = 0.15;     // mais que isso de uma vez = provável PDF incompleto: pergunta antes
const MAX_ZAPLOG = 40;

function presencaPdf() {
    const set = new Set(S.cl.reivindicado.keys());
    (S.mud || []).forEach(x => set.add(x.id));
    S.novosAliases.forEach(a => set.add(a.c.id));
    return set;
}

// Produtos do CTW que podem ser a mesma coisa que um item do PDF ainda sem resposta: não conta como "ausente"
function duvidaPdf() {
    const set = new Set();
    const ignorado = r => S.novosIgnoradosPdf.includes(r) || (r.codigo && APR.ignoradosPdf[chaveCodigo(r.codigo)]) || APR.ignoradosPdf[chaveNome(r.an)];
    S.fila.concat(S.cl.semCtw).filter(r => !ignorado(r) && !(S.vinculados && S.vinculados.has(r.i)))
        .forEach(r => candidatos(r, S.cl.ctw, S.cl.reivindicado, LIMIAR_PERGUNTA).forEach(x => set.add(x.c.id)));
    return set;
}

// `faltando`: produtos do CTW que estão no PDF de hoje (têm estoque) mas não no catálogo da conta → "Adicionar no WhatsApp".
// Só vale com catálogo exato (ZIP) e sem nome duvidoso pendente; `faltando` = { pid: { nome, preco } } já sem os "não vou colocar".
function calcEsgotados(presenca, duvida, catalogo, esgAtual, faltando, adicionados) {
    const cat = (catalogo && catalogo.itens) || {}, esg = esgAtual || {}, agora = Date.now();
    const upd = {}; let novos = 0;
    const duvCat = (catalogo && catalogo.duv) || {}, podeAdd = !!faltando && catalogo && catalogo.origem === 'zip';
    const novosAdd = [], adic = adicionados || {};
    new Set([...Object.keys(cat), ...Object.keys(esg), ...(podeAdd ? Object.keys(faltando) : [])]).forEach(pid => {
        const e = esg[pid], c = cat[pid];
        if (duvida.has(pid)) return;
        if (e && e.estado === 'adicionar') {          // já está no catálogo ou o PDF de hoje não traz mais (acabou): sai da lista
            if (c || !presenca.has(pid)) upd[pid] = null;
            return;
        }
        // "Já adicionei" é definitivo (por conta): nem PDF nem ZIP novo cobram de novo. Para voltar a cobrar: Avançado > Marcados como já adicionados.
        if (!e && !c && podeAdd && faltando[pid] && !duvCat[pid]) { if (!adic[pid]) novosAdd.push(pid); return; }
        if (presenca.has(pid)) {
            if (e && e.estado === 'desativado') upd[pid] = { ...e, estado: 'reativar', desde: agora };
            else if (e && (e.estado === 'desativar' || e.estado === 'ainda')) upd[pid] = null;
            return;
        }
        if (!c && !(e && (e.estado === 'desativado' || e.estado === 'reativar'))) return;     // fora do catálogo e sem histórico
        if (!e) { upd[pid] = { nome: c.n, preco: c.p, estado: 'desativar', desde: agora }; novos++; }
        else if (e.estado === 'ainda' && (e.ate || 0) <= agora) { upd[pid] = { ...e, estado: 'desativar', desde: agora }; novos++; }
        else if (e.estado === 'reativar') upd[pid] = { ...e, estado: 'desativado' };            // faltou de novo antes de você reativar
    });
    // ZIP errado/incompleto faria quase tudo "faltar": acima do limite não avisa nada e mostra o alerta
    const muitos = novosAdd.length > Math.max(10, Math.ceil(presenca.size * 0.4));
    if (!muitos) novosAdd.forEach(pid => { upd[pid] = { nome: faltando[pid].nome, preco: faltando[pid].preco, estado: 'adicionar', desde: agora }; });
    const final = { ...esg };
    Object.entries(upd).forEach(([pid, v]) => { if (v === null) delete final[pid]; else final[pid] = v; });
    const tam = Object.keys(cat).length;
    return {
        upd, novos, adicionar: Object.values(final).filter(e => e.estado === 'adicionar').length, muitosFaltando: muitos ? novosAdd.length : 0,
        suspeito: novos > Math.max(5, Math.ceil(tam * LIMITE_ESGOTADOS)),
        desativar: Object.values(final).filter(e => e.estado === 'desativar').length,
        reativar: Object.values(final).filter(e => e.estado === 'reativar').length
    };
}

// ── Sem estoque: quem não veio no PDF fica registrado e o nome aparece em vermelho no Por aparelho (só dev) ──
// Cada PDF troca a lista inteira (quem voltou ao PDF volta ao normal). PDF com bem menos produtos que o anterior
// = provável PDF incompleto: a lista antiga fica e espera a confirmação.
const SEM_ESTOQUE = 'settings/semEstoque';
const LIMITE_QUEDA_PDF = 0.7;

function calcSemEstoque() {
    const pres = presencaPdf(), duv = duvidaPdf(), ids = {};
    let emEstoque = 0;
    S.cl.ctw.forEach(c => {
        const r = S.cl.reivindicado.get(c.id);
        if (r && r.excluido) return;                       // apagado do CTW agora há pouco
        if (pres.has(c.id)) emEstoque++;
        else if (!duv.has(c.id)) ids[c.id] = true;         // nome ainda em dúvida: não marca
    });
    return { ids, emEstoque };
}

async function gravarSemEstoque(forcar) {
    if (!S || !S.cl) return;
    const db = getDb(), calc = calcSemEstoque();
    const ant = (await get(ref(db, SEM_ESTOQUE))).val();
    if (!forcar && ant && ant.emEstoque > 10 && calc.emEstoque < ant.emEstoque * LIMITE_QUEDA_PDF) {
        S.semEstoqueDuvida = { novo: calc.emEstoque, antes: ant.emEstoque };
        return;
    }
    S.semEstoqueDuvida = null;
    const assin = calc.emEstoque + '|' + Object.keys(calc.ids).sort().join(',');
    if (S.semEstoqueAssin === assin) return;               // nada mudou desde a última gravação
    const val = { quando: Date.now(), arquivo: S.arquivo || '', usuario: usuario(), emEstoque: calc.emEstoque };
    if (Object.keys(calc.ids).length) val.ids = calc.ids;
    await update(ref(db), { [SEM_ESTOQUE]: val });
    S.semEstoqueAssin = assin;
}

function contagemEsg(esg) {
    const v = Object.values(esg || {});
    return { desativar: v.filter(e => e.estado === 'desativar').length, reativar: v.filter(e => e.estado === 'reativar').length, adicionar: v.filter(e => e.estado === 'adicionar').length };
}

function aplicarEsgLocal(esg, upd) {
    Object.entries(upd).forEach(([pid, v]) => { if (v === null) delete esg[pid]; else esg[pid] = v; });
}

// Esgotados/voltaram de cada conta que tem catálogo guardado, a partir do PDF analisado
function calcTodasEsg() {
    const pres = presencaPdf(), duv = duvidaPdf(), out = {}, extra = catExtra();
    const novoPreco = new Map((S.mud || []).filter(x => !x.invalido).map(x => [x.id, x.mudou && (!x.suspeito || S.aceitar[x.id]) ? x.para : x.de]));
    const faltando = {};      // produtos do CTW com estoque hoje (estão no PDF) que ainda não "não vou colocar"
    (window.products || []).forEach(p => {
        if (!p || !pres.has(p.id) || APR.naoWhats[p.id]) return;
        faltando[p.id] = { nome: p.nome || '', preco: Math.round(((novoPreco.get(p.id) ?? valorCtw(p)) + extra) * 100) / 100 };
    });
    Object.entries(APR.contas).forEach(([id, c]) => {
        if (!c.catalogo || !Object.keys(c.catalogo.itens || {}).length) return;
        out[id] = { nome: c.nome, ...calcEsgotados(pres, duv, c.catalogo, c.esg, faltando, c.adicionados) };
    });
    return out;
}

// Diagnóstico de "Adicionar no WhatsApp": diz, conta por conta, por que um produto entrou ou não na lista
function motivoAdd(cid, p) {
    const c = APR.contas[cid], cat = (c.catalogo && c.catalogo.itens) || {}, duvCat = (c.catalogo && c.catalogo.duv) || {}, e = (c.esg || {})[p.id];
    if (!c.catalogo) return 'a conta não tem catálogo guardado';
    if (c.catalogo.origem !== 'zip') return 'o catálogo desta conta veio de prints, não de ZIP (só o ZIP mostra o que falta)';
    if (APR.naoWhats[p.id]) return 'está marcado como “Não vou colocar no WhatsApp”';
    if (!presencaPdf().has(p.id)) return 'o PDF de hoje não trouxe este produto, ou o nome do PDF não foi ligado a ele';
    if (duvidaPdf().has(p.id)) return 'o nome dele no PDF ainda está em dúvida (pergunta sem resposta)';
    if (cat[p.id]) return `já está no catálogo do ZIP como “${cat[p.id].n}”`;
    if ((c.adicionados || {})[p.id]) return 'você marcou “Já adicionei”: o app não cobra de novo (dá para desfazer em Avançado)';
    if (duvCat[p.id]) return 'parece ser um item do ZIP ainda sem resposta (pergunta pulada ao ler o catálogo): responda ou envie o ZIP de novo';
    if (e && e.estado === 'adicionar') return 'já está na lista Adicionar';
    if (e) return `tem o estado “${e.estado}” guardado`;
    return 'deveria estar na lista Adicionar; se não está, o limite de segurança pode ter bloqueado (muitos de uma vez)';
}

function resumoAdd(cid) {
    const c = APR.contas[cid], cat = (c.catalogo && c.catalogo.itens) || {}, duvCat = (c.catalogo && c.catalogo.duv) || {};
    const pres = presencaPdf(), duv = duvidaPdf();
    const doPdf = (window.products || []).filter(p => p && pres.has(p.id));
    const fora = doPdf.filter(p => !cat[p.id] && !APR.naoWhats[p.id] && !duvCat[p.id] && !duv.has(p.id)).length;
    return `Catálogo ${c.catalogo && c.catalogo.origem === 'zip' ? 'do ZIP' : 'de prints'} com ${Object.keys(cat).length} itens (${idadeTxt(c.catalogo)}) · ${doPdf.length} produtos do PDF no CTW · ${fora} fora do catálogo`;
}

function diagAdd(cid, termo) {
    const q = norm(termo).split(' ').filter(Boolean);
    if (!q.length) return '';
    const ach = (window.products || []).filter(p => p && q.every(t => norm(p.nome).includes(t))).slice(0, 5);
    if (!ach.length) return '<div class="ps-sub">Nenhum produto do CTW com esse nome. Se ele é novo no Stock 2.0, primeiro precisa estar no CTW; ele entra em “Adicionar” na próxima conferência do PDF.</div>';
    return ach.map(p => `<div class="ps-sub"><b>${esc(p.nome)}</b>: ${esc(motivoAdd(cid, p))}</div>`).join('');
}

function cartaoWhats(esgs, comBotao) {
    const ids = Object.keys(esgs || {});
    if (!ids.length) return '';
    return ids.map(id => {
        const eg = esgs[id], multi = Object.keys(APR.contas).length > 1;
        return `<div class="ps-card ${eg.suspeito ? 'ps-alerta' : ''}">
        <div class="ps-cap">WhatsApp${multi ? ' · ' + esc(eg.nome) : ' (catálogo)'}</div>
        ${eg.suspeito ? `<div class="ps-aviso">${eg.novos} produtos do catálogo parecem esgotados de uma vez. O PDF veio completo? Nada é avisado até você confirmar.</div>
          ${comBotao ? `<button type="button" class="ps-btn ps-perigo" data-act="esgaplicar" data-conta="${esc(id)}">Sim, o PDF está completo: avisar os esgotados</button>` : ''}`
        : `<div class="ps-lin"><span>Esgotaram (desativar no WhatsApp)</span><b>${eg.desativar}</b></div>`}
        ${eg.reativar ? `<div class="ps-lin"><span>Voltaram ao estoque (reativar)</span><b>${eg.reativar}</b></div>` : ''}
        ${eg.adicionar ? `<div class="ps-lin"><span>Faltam no catálogo (adicionar)</span><b>${eg.adicionar}</b></div>` : ''}
        ${eg.muitosFaltando ? `<div class="ps-aviso">${eg.muitosFaltando} produtos do PDF parecem faltar no catálogo de uma vez. Confira se o ZIP é o certo: não avisei nenhum.</div>` : ''}
        ${S ? `<details class="ps-det"><summary>Por que um produto não aparece em “Adicionar”?</summary>
          <div class="ps-sub">${esc(resumoAdd(id))}</div>
          <div class="ps-busca"><input class="psDiag" data-conta="${esc(id)}" placeholder="Nome do produto" autocomplete="off"></div>
          <div class="psDiagRes"></div></details>` : ''}
      </div>`;
    }).join('');
}

async function logZap(entrada, upd, cid = CONTA) {
    const db = getDb(), R = raiz(cid);
    const log = (await get(ref(db, R + '/zapLog'))).val() || {};
    const key = push(ref(db, R + '/zapLog')).key;
    Object.keys(log).sort().slice(0, -(MAX_ZAPLOG - 1)).forEach(k => { upd[`${R}/zapLog/${k}`] = null; });
    upd[`${R}/zapLog/${key}`] = { quando: Date.now(), usuario: usuario(), ...entrada };
    return key;
}

// ── Aplicar ─────────────────────────────────────────────────────
// Vínculos novos ("é este produto") e "não existe no CTW" respondidos na conferência: vão junto com o que for gravado (preços ou quantidades)
function updAprendizado(aliases, ignoradosPdf) {
    const upd = {};
    for (const { r, c } of aliases) {
        const val = { pid: c.id, nomeEstoque: r.nome, nomeCtw: c.nome, codigo: r.codigo || '', spec: assinatura(r.an), quando: Date.now() };
        upd[`${BASE}/aliases/${chaveNome(r.an)}`] = val;
        if (r.codigo) upd[`${BASE}/aliases/${chaveCodigo(r.codigo)}`] = val;
        upd[`${BASE}/ignoradosPdf/${chaveNome(r.an)}`] = null;
        if (r.codigo) upd[`${BASE}/ignoradosPdf/${chaveCodigo(r.codigo)}`] = null;
        upd[`${BASE}/ignoradosCtw/${c.id}`] = null;
    }
    for (const r of ignoradosPdf) upd[`${BASE}/ignoradosPdf/${r.codigo ? chaveCodigo(r.codigo) : chaveNome(r.an)}`] = { nome: r.nome, quando: Date.now() };
    return upd;
}

async function gravar(itens, aliases, ignoradosPdf, arquivo, tipo, extra) {
    const db = getDb();
    const logId = push(ref(db, BASE + '/log')).key;
    const upd = {};
    const logItens = {};
    for (const x of itens) {
        upd[`products/${x.id}/valor`] = Math.round(x.para * 100) / 100;
        logItens[x.id] = { de: x.de, para: Math.round(x.para * 100) / 100 };
    }
    if (itens.length) {
        upd[`${BASE}/log/${logId}`] = { quando: Date.now(), arquivo: arquivo || '', usuario: usuario(), tipo: tipo || 'importacao', itens: logItens };
    }
    Object.assign(upd, updAprendizado(aliases, ignoradosPdf));
    if (itens.length) {   // cada preço alterado vira pendência na lista "Alterar no WhatsApp"
        const lista = itens.map(x => ({ id: x.id, nome: x.c.nome, de: x.de, para: Math.round(x.para * 100) / 100 }));
        for (const id of Object.keys(APR.contas)) {      // todas as contas de WhatsApp recebem a pendência
            const zap = (await get(ref(db, raiz(id) + '/zap'))).val() || {};
            const fixos = (await get(ref(db, raiz(id) + '/fixos'))).val() || {};
            Object.assign(upd, window.ctwZapCalcular(zap, lista, usuario(), raiz(id) + '/zap', fixos));
        }
    }
    Object.assign(upd, extra || {});
    if (!Object.keys(upd).length) return;
    if (itens.length) {                // poda registros antigos junto com a gravação
        const antigos = Object.keys((await get(ref(db, BASE + '/log'))).val() || {}).sort().slice(0, -(MAX_LOGS - 1));
        antigos.forEach(k => { upd[`${BASE}/log/${k}`] = null; });
    }
    await update(ref(db), upd);       // tudo ou nada: preços + log + vínculos juntos
    return itens.length ? logId : null;
}

async function aplicar() {
    const alvo = S.mud.filter(x => x.mudou && !x.invalido && (!x.suspeito || S.aceitar[x.id]));
    // garante que o preço do CTW não foi mexido por outra pessoa durante a importação
    const atuais = new Map((window.products || []).map(p => [p.id, valorCtw(p)]));
    const mexidos = alvo.filter(x => !igual(atuais.get(x.id) ?? x.de, x.de));
    const seguros = alvo.filter(x => !mexidos.includes(x));
    tela('<div class="ps-msg">Aplicando…</div>');
    try {
        // quem voltou a aparecer no PDF deixa de ser "em falta"/"fora do estoque"
        const voltou = {};
        S.cl.casados.forEach(({ c }) => { if (APR.ignoradosCtw[c.id]) voltou[`${BASE}/ignoradosCtw/${c.id}`] = null; });
        S.esg = calcTodasEsg();          // esgotados / voltaram, em relação ao catálogo guardado de cada conta
        Object.entries(S.esg).forEach(([id, e]) => { if (!e.suspeito) Object.entries(e.upd).forEach(([pid, v]) => { voltou[`${raiz(id)}/esg/${pid}`] = v; }); });
        S.logId = await gravar(seguros, S.novosAliases, S.novosIgnoradosPdf, S.arquivo, 'importacao', voltou);
        Object.keys(voltou).filter(k => k.includes('/ignoradosCtw/')).forEach(k => delete APR.ignoradosCtw[k.split('/').pop()]);
        Object.entries(S.esg).forEach(([id, e]) => { if (!e.suspeito) { aplicarEsgLocal(APR.contas[id].esg, e.upd); Object.assign(e, contagemEsg(APR.contas[id].esg)); } });
    } catch (e) {
        const regra = /permission/i.test(e.message || '') ? ' O Firebase precisa liberar escrita no caminho “settings/precosync” nas regras do banco.' : '';
        tela(`<div class="ps-msg ps-erro">Não consegui gravar (${esc(e.message)}). Nada foi alterado.${regra}</div><button type="button" class="ps-btn" data-act="previa">Voltar à prévia</button>`);
        return;
    }
    S.aplicados = seguros; S.mexidos = mexidos; S.pulados = S.mud.filter(x => x.suspeito && !S.aceitar[x.id]);
    telaRelatorio();
}

// ── Relatório ───────────────────────────────────────────────────
// "Em falta" vale por alguns dias; depois volta para a revisão. Quem não é mais trabalhado é excluído do CTW.
const ctwEscondido = id => { const e = APR.ignoradosCtw[id]; return !!e && !!e.ate && e.ate > Date.now(); };   // marcas antigas sem prazo voltam a aparecer

function ctwSemPdf() {
    return S.cl.ctw.filter(c => !S.cl.reivindicado.has(c.id) && !ctwEscondido(c.id)
        && !(S.ctwDescartados && S.ctwDescartados.has(c.id)));
}

async function telaRelatorio() {
    TELA = 'resultado'; titulo('Pronto');
    try { await carregarAprendizado(); } catch (e) { /* segue com o que já está na memória */ }
    try { await gravarSemEstoque(); S.semEstoqueErro = ''; } catch (e) { S.semEstoqueErro = (e && e.message) || 'erro'; console.warn('[sem estoque] não gravou:', S.semEstoqueErro); }
    const aplic = S.aplicados.filter(x => x.origem !== 'vinculo' || x.para !== x.de);
    const sobem = aplic.filter(x => x.para > x.de).length, descem = aplic.filter(x => x.para < x.de).length;
    const ids = Object.keys(APR.contas);
    const soma = k => ids.reduce((t, id) => t + pend(id)[k], 0);
    const chipsP = k => `<div class="ps-chipsl">${ids.map(id => `<span>${esc(APR.contas[id].nome)} ${pend(id)[k]}</span>`).join('')}</div>`;
    const urgentes = ids.reduce((t, id) => t + Object.values(APR.contas[id].zap || {}).filter(z => z.para > z.de).length, 0);
    const emVarias = {};      // produto que esgotou em mais de uma conta
    ids.forEach(id => Object.entries(APR.contas[id].esg || {}).forEach(([pid, e]) => { if (e.estado === 'desativar') (emVarias[pid] = emVarias[pid] || { nome: e.nome, contas: [] }).contas.push(APR.contas[id].nome); }));
    const exemplos = Object.values(emVarias).filter(x => x.contas.length > 1).slice(0, 2);
    const faltam = ctwSemPdf(), poolPdf = poolSemCtw();
    const duvCat = CAT && CAT.fila ? CAT.fila.length : 0;
    const suspeitas = Object.fromEntries(Object.entries(S.esg || {}).filter(([, e]) => e.suspeito));
    const cartao = (cor, n, tit, sub, act, aba, extra) => `<button type="button" class="ps-resumo" data-act="${act}"${aba ? ` data-aba="${aba}"` : ''}><span class="ps-num ${cor}">${n}</span><span class="ps-grow"><b>${tit}</b><span class="ps-sub">${sub}</span>${extra || ''}</span><span class="ps-seta">›</span></button>`;
    const semCat = ids.filter(id => !APR.contas[id].catalogo || catAntigo(APR.contas[id].catalogo));
    tela(`
      <div class="ps-sub">${esc(S.arquivo || '')}</div>
      <div class="ps-resumo ps-feito"><span class="ps-num ps-c-verde">${aplic.length}</span><span class="ps-grow"><b>${aplic.length ? 'Preços atualizados no CTW' : 'Nenhum preço mudou no CTW'}</b>
        <span class="ps-sub">${aplic.length ? `${sobem} subiram · ${descem} desceram` : 'Tudo já estava igual ao Stock 2.0'}</span></span>
        ${aplic.length && S.logId ? `<button type="button" class="ps-link" data-act="desfazer" data-id="${esc(S.logId)}">Desfazer</button>` : ''}</div>
      ${S.semEstoqueErro ? `<div class="ps-card ps-alerta"><div class="ps-cap">Nomes em vermelho (sem estoque)</div><div class="ps-aviso">Não consegui salvar a lista (${esc(S.semEstoqueErro)}). Os nomes não mudam de cor.${/permission/i.test(S.semEstoqueErro) ? ' O Firebase precisa liberar escrita no caminho “settings/semEstoque” nas regras do banco.' : ''}</div></div>` : ''}
      ${S.semEstoqueDuvida ? `<div class="ps-card ps-alerta"><div class="ps-cap">Nomes em vermelho (sem estoque)</div>
        <div class="ps-aviso">Este PDF trouxe ${S.semEstoqueDuvida.novo} produtos em estoque e o anterior tinha ${S.semEstoqueDuvida.antes}. Pode estar incompleto. A lista de vermelhos não foi trocada.</div>
        <button type="button" class="ps-btn ps-perigo" data-act="semestoque">Trocar a lista mesmo assim</button></div>` : ''}
      ${cartaoQuantidades()}
      ${cartao('ps-c-verm', soma('preco'), 'Corrigir preço no WhatsApp', urgentes ? `${urgentes} estão mais baratos que deveriam` : 'Nenhum mais barato que deveria', 'zap', 'preco', chipsP('preco'))}
      ${cartao('ps-c-amar', soma('desativar'), 'Sem estoque: desativar', 'Estão no catálogo e não vieram no PDF de hoje', 'zap', 'desativar', chipsP('desativar') + (exemplos.length ? `<span class="ps-sub">${exemplos.map(x => `${esc(x.nome)}: ativo em ${x.contas.map(esc).join(' e ')}`).join('<br>')}</span>` : ''))}
      ${cartao('ps-c-azul', soma('reativar'), 'Voltaram: reativar', 'Estavam desativados e voltaram no PDF', 'zap', 'reativar', chipsP('reativar'))}
      ${soma('adicionar') ? cartao('ps-c-verde', soma('adicionar'), 'Adicionar no WhatsApp', 'Estão no PDF e no CTW, mas não no catálogo', 'zap', 'adicionar', chipsP('adicionar')) : ''}
      ${cartaoWhats(suspeitas, true)}
      ${faltam.length ? cartao('ps-c-neutro', faltam.length, 'Produtos do CTW sem correspondência', 'Não achei no Stock 2.0 · o preço não foi mexido', 'revisar') : ''}
      ${poolPdf.length ? cartao('ps-c-neutro', poolPdf.length, 'Itens do Stock 2.0 que não estão no CTW', 'Dá para adicionar ao CTW, se quiser', 'adicionar') : ''}
      ${duvCat ? cartao('ps-c-neutro', duvCat, 'Nomes duvidosos do catálogo', 'O app pergunta uma vez e decora', 'catperguntas') : ''}
      ${semCat.map(id => `<div class="ps-aviso-card"><b>${esc(APR.contas[id].nome)}: ${APR.contas[id].catalogo ? 'catálogo antigo' : 'sem catálogo'}</b><span>${APR.contas[id].catalogo ? `ZIP ${idadeTxt(APR.contas[id].catalogo)}: envie um novo para os avisos ficarem confiáveis.` : 'Envie o ZIP para essa conta receber aviso de esgotado.'}</span></div>`).join('')}
      <details class="ps-det"><summary>Detalhes da importação</summary>
        <div class="ps-lin"><span>Atualizados sem perguntar</span><b>${S.aplicados.filter(x => x.origem === 'igual' || x.origem === 'aprendido').length}</b></div>
        <div class="ps-lin"><span>Atualizados após sua confirmação</span><b>${S.aplicados.filter(x => x.origem === 'confirmado' || x.origem === 'vinculo').length}</b></div>
        <div class="ps-lin"><span>Nomes ligados novos</span><b>${S.novosAliases.length}</b></div>
        ${S.criados ? `<div class="ps-lin"><span>Produtos adicionados ao CTW</span><b>${S.criados}</b></div>` : ''}
        ${S.excluidos ? `<div class="ps-lin"><span>Produtos excluídos do CTW</span><b>${S.excluidos}</b></div>` : ''}
        <div class="ps-lin"><span>Já estavam com o preço certo</span><b>${S.mud.filter(x => !x.mudou && !x.invalido).length}</b></div>
        ${S.pulados.length ? `<div class="ps-lin"><span>Variação grande, não aplicada</span><b>${S.pulados.length}</b></div>` : ''}
        ${S.mexidos.length ? `<div class="ps-lin"><span>Alterados por outra pessoa durante a importação</span><b>${S.mexidos.length}</b></div>` : ''}
      </details>
      <button type="button" class="ps-btn ps-prim ps-grande" data-act="zap">Ver o que fazer no WhatsApp</button>
      <button type="button" class="ps-btn ps-suave" data-act="fechar">Fechar</button>`);
}

// ── Revisão manual: produto do CTW → item do Stock 2.0 ──────────
function proximoCtw() {
    const fila = ctwSemPdf();
    if (S.vinculo && S.vinculo.c && fila[0] && fila[0].id !== S.vinculo.c.id) S.confirmaTodos = false;
    if (!fila.length) { S.vinculo = null; return telaRelatorio(); }
    const c = fila[0];
    if (S.maisPara !== c.id) { S.maisOpc = false; S.maisPara = c.id; }
    S.fase = 'ctw'; TELA = 'revisar'; titulo('Qual item do Stock 2.0?');
    const pool = S.cl.semCtw.concat(S.fila).filter(r => !S.vinculados || !S.vinculados.has(r.i));
    const cands = pool.map(r => ({ r, s: similaridade(r.an.nucleo, c.an.nucleo), d: diferencas(r.an, c.an) }))
        .filter(x => x.s >= LIMIAR_VINCULO)
        .sort((a, b) => (a.d.some(z => z.forte) - b.d.some(z => z.forte)) || b.s - a.s).slice(0, 4);
    S.vinculo = { c, pool, sel: null };
    tela(`
      <div class="ps-prog">${fila.length} produto(s) do CTW sem correspondência</div>
      <div class="ps-card"><div class="ps-cap">No CTW</div><div class="ps-nome">${esc(c.nome)}</div><div class="ps-valor">${brl(c.valor)}</div></div>
      <div class="ps-cap ps-esp">Qual item do Stock 2.0 é esse produto?</div>
      ${cands.map(x => botaoPdf(x.r, c, x.d)).join('') || '<div class="ps-cap">Nenhuma sugestão parecida.</div>'}
      <div class="ps-busca"><input type="search" id="psBuscaPdf" placeholder="Buscar na lista do Stock 2.0…" autocomplete="off"></div>
      <div id="psBuscaRes"></div>
      <button type="button" class="ps-btn ps-prim" data-act="pularctw">Pular por agora</button>
      <button type="button" class="ps-btn" data-act="emfalta">Sem estoque agora</button>
      <div class="ps-sub ps-centro">“Sem estoque agora” esconde este produto por ${DIAS_EM_FALTA} dias.</div>
      <button type="button" class="ps-btn ps-suave" data-act="maisopc">Mais opções ${S.maisOpc ? '⌃' : '›'}</button>
      ${S.maisOpc ? `${fila.length > 1 ? `<button type="button" class="ps-btn${S.confirmaTodos ? ' ps-perigo' : ''}" data-act="emfaltatodos">${S.confirmaTodos ? `Confirmar: ${fila.length} produtos sem estoque agora` : `Marcar os ${fila.length} restantes como sem estoque`}</button>` : ''}
      <button type="button" class="ps-btn ps-perigo" data-act="excluirctw">Não trabalhamos mais (excluir do CTW)</button>
      <button type="button" class="ps-btn ps-suave" data-act="relatorio">Voltar ao resultado</button>` : ''}`);
}

function botaoPdf(r, c, d) {
    return `<button type="button" class="ps-cand" data-act="escolherpdf" data-i="${r.i}"><span class="ps-nome">${esc(r.nome)}</span><span class="ps-sub">hoje ${brl(c.valor)} → ${brl(r.valor)}</span><span class="ps-chips">${d.map(z => chip(z.t, z.forte)).join('')}</span></button>`;
}

function resultadoBuscaPdf(q) {
    const box = overlay.querySelector('#psBuscaRes'); if (!box) return;
    const t = semAcento(q).toUpperCase().split(/\s+/).filter(Boolean);
    if (!t.length) { box.innerHTML = ''; return; }
    const { c, pool } = S.vinculo;
    const lista = pool.filter(r => !(S.vinculados && S.vinculados.has(r.i)) && t.every(w => semAcento(r.nome).toUpperCase().includes(w))).slice(0, 8);
    box.innerHTML = lista.map(r => botaoPdf(r, c, diferencas(r.an, c.an))).join('') || '<div class="ps-cap">Nada encontrado.</div>';
}

function telaConfirmarVinculo(r) {
    const c = S.vinculo.c;
    const pct = c.valor > 0 ? (r.valor - c.valor) / c.valor : null;
    const sus = pct !== null && Math.abs(pct) > LIMITE_SUSPEITO;
    const d = diferencas(r.an, c.an);
    S.vinculo.sel = r;
    tela(`
      <div class="ps-card"><div class="ps-cap">CTW</div><div class="ps-nome">${esc(c.nome)}</div>
        <div class="ps-cap ps-esp">Stock 2.0</div><div class="ps-nome">${esc(r.nome)}</div>
        <div class="ps-valor">${brl(c.valor)} → ${brl(r.valor)}${pct === null ? '' : ` (${pct > 0 ? '+' : ''}${(pct * 100).toFixed(0)}%)`}</div>
        <div class="ps-chips">${d.map(z => chip(z.t, z.forte)).join('')}</div>
        ${sus ? '<div class="ps-aviso">Variação grande. Confira antes de confirmar.</div>' : ''}</div>
      <button type="button" class="ps-btn ps-prim" data-act="vincular">${igual(c.valor, r.valor) ? 'Vincular (preço já igual)' : (sus ? 'Vincular e atualizar mesmo assim' : 'Vincular e atualizar preço')}</button>
      <button type="button" class="ps-btn ps-suave" data-act="revisar">Voltar</button>`);
}

// ── Adicionar ao CTW um item do Stock 2.0 que não existe lá ──────
function poolSemCtw() {
    return S.cl.semCtw.concat(S.fila).filter(r => !(S.vinculados && S.vinculados.has(r.i)));
}

function listaAdicionar(q) {
    const t = semAcento(q || '').toUpperCase().split(/\s+/).filter(Boolean);
    const lista = poolSemCtw().filter(r => t.every(w => semAcento(r.nome).toUpperCase().includes(w)));
    return (lista.slice(0, 60).map(r => `
      <div class="ps-it"><div class="ps-grow"><div class="ps-nome">${esc(r.nome)}</div><div class="ps-sub">${brl(r.valor)}</div></div>
        <button type="button" class="ps-mini" data-act="addform" data-i="${r.i}">Adicionar</button></div>`).join('')
        || '<div class="ps-msg">Nada por aqui.</div>')
        + (lista.length > 60 ? `<div class="ps-cap">Mostrando 60 de ${lista.length}. Use a busca.</div>` : '');
}

function telaAdicionar() {
    S.vinculo = null; TELA = 'adicionar'; titulo('Adicionar ao CTW');
    tela(`
      <div class="ps-prog">Itens do Stock 2.0 que não existem no CTW (${poolSemCtw().length})</div>
      <div class="ps-busca"><input type="search" id="psBuscaAdd" placeholder="Buscar…" autocomplete="off"></div>
      <div id="psAddRes" class="ps-col">${listaAdicionar('')}</div>
      <button type="button" class="ps-btn ps-suave" data-act="relatorio">Voltar ao resultado</button>`);
}

function telaFormAdicionar(r, origem) {
    S.addSel = r; S.addOrigem = origem || 'lista';
    tela(`
      <div class="ps-card"><div class="ps-cap">No Stock 2.0</div><div class="ps-nome">${esc(r.nome)}</div><div class="ps-valor">${brl(r.valor)}</div></div>
      <div class="ps-cap ps-esp">Nome no CTW (pode ajustar)</div>
      <div class="ps-busca"><input type="text" id="psNomeNovo" value="${esc(r.nome)}" maxlength="120" autocomplete="off"></div>
      <div class="ps-cap ps-esp">Valor no CTW</div>
      <div class="ps-busca"><input type="text" id="psValorNovo" inputmode="decimal" value="${esc(r.valor.toFixed(2).replace('.', ','))}" autocomplete="off"></div>
      <div class="ps-sub">O app lembra que esse nome do CTW é o mesmo produto do Stock 2.0, então nas próximas importações o preço atualiza sozinho. Entra com quantidade 0 e sem cor.</div>
      <button type="button" class="ps-btn ps-prim" data-act="addconfirmar">Adicionar ao CTW</button>
      <button type="button" class="ps-btn ps-suave" data-act="${S.addOrigem === 'pergunta' ? 'voltarpergunta' : 'adicionar'}">Voltar</button>`);
}

async function adicionarProduto(r, nome, valorTxt) {
    nome = String(nome || '').replace(/\s+/g, ' ').trim();
    if (!nome) throw new Error('Digite o nome do produto.');
    const igualNome = semAcento(nome).toLowerCase();
    if ((window.products || []).some(p => semAcento(p.nome || '').toLowerCase().trim() === igualNome)) throw new Error('Já existe um produto com esse nome no CTW. Ajuste o nome ou use “Mesmo produto” na importação.');
    const valor = parseFloat(String(valorTxt == null ? r.valor : valorTxt).replace(/R\$|\s/g, '').replace(/\./g, '').replace(',', '.'));
    if (!(valor > 0)) throw new Error('Digite um valor válido (maior que zero).');
    const db = getDb();
    const id = push(ref(db, 'products')).key;
    const upd = { [`products/${id}`]: { nome, valor: Math.round(valor * 100) / 100, quantidade: 0, cores: [], ignorarContagem: false, tag: 'Nenhuma' } };
    const val = { pid: id, nomeEstoque: r.nome, nomeCtw: nome, codigo: r.codigo || '', spec: assinatura(r.an), quando: Date.now() };
    upd[`${BASE}/aliases/${chaveNome(r.an)}`] = val;
    upd[`${BASE}/ignoradosPdf/${chaveNome(r.an)}`] = null;
    if (r.codigo) { upd[`${BASE}/aliases/${chaveCodigo(r.codigo)}`] = val; upd[`${BASE}/ignoradosPdf/${chaveCodigo(r.codigo)}`] = null; }
    await update(ref(db), upd);
    APR.aliases[chaveNome(r.an)] = val;
    S.cl.reivindicado.set(id, r);
    (S.vinculados = S.vinculados || new Set()).add(r.i);   // sai da lista de "não existe no CTW"
    S.criados = (S.criados || 0) + 1;
}

// ── Excluir do CTW um produto que não está no Stock 2.0 ─────────
function telaExcluirCtw() {
    const c = S.vinculo.c;
    tela(`
      <div class="ps-card"><div class="ps-cap">Não trabalhamos mais — excluir do CTW</div><div class="ps-nome">${esc(c.nome)}</div><div class="ps-valor">${brl(c.valor)}</div>
        <div class="ps-aviso">O produto é apagado do CTW (estoque, busca e vendas). Isso não dá para desfazer por aqui.</div></div>
      <button type="button" class="ps-btn ps-perigo" data-act="excluirctw2">Sim, excluir definitivamente</button>
      <button type="button" class="ps-btn ps-suave" data-act="revisar">Cancelar</button>`);
}

async function marcarCtw(c, dias) {
    const val = { nome: c.nome, quando: Date.now(), ate: Date.now() + dias * 86400000 };
    await update(ref(getDb()), { [`${BASE}/ignoradosCtw/${c.id}`]: val });
    APR.ignoradosCtw[c.id] = val;
}

async function excluirProduto(c) {
    const upd = { [`products/${c.id}`]: null, [`${BASE}/ignoradosCtw/${c.id}`]: null };
    for (const [k, v] of Object.entries(APR.aliases)) if (v && v.pid === c.id) upd[`${BASE}/aliases/${k}`] = null;
    await update(ref(getDb()), upd);
    S.cl.reivindicado.set(c.id, { excluido: true });       // some da fila de revisão
    S.excluidos = (S.excluidos || 0) + 1;
}

// ── Avançado ────────────────────────────────────────────────────
async function telaAvancado() {
    TELA = 'avancado'; titulo('Avançado');
    try { await carregarAprendizado(); } catch (e) { return tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); }
    const nLig = new Set(Object.values(APR.aliases).map(v => v.pid + '|' + v.nomeEstoque)).size + Object.keys(APR.catAliases).length;
    const nFix = Object.values(APR.contas).reduce((t, c) => t + Object.keys(c.fixos || {}).length, 0);
    const nAdic = Object.values(APR.contas).reduce((t, c) => t + Object.keys(c.adicionados || {}).length, 0);
    const nIg = Object.keys(APR.ignoradosPdf).length + Object.keys(APR.ignoradosCtw).length + Object.keys(APR.catIgnorados).length + Object.keys(APR.naoWhats).length;
    const nomes = Object.values(APR.contas).map(c => c.nome).join(', ');
    const lin = (act, tit, sub) => `<button type="button" class="ps-resumo" data-act="${act}"><span class="ps-grow"><b>${tit}</b><span class="ps-sub">${sub}</span></span><span class="ps-seta">›</span></button>`;
    tela(`
      <div class="ps-sub">Coisas que você quase não usa. Nada daqui atrapalha o dia a dia.</div>
      ${lin('avcontas', 'Contas de WhatsApp', `${esc(nomes)} · criar, renomear`)}
      <div class="ps-resumo"><span class="ps-grow"><b>Extra à vista</b><span class="ps-sub">Preço do catálogo = valor do CTW + extra</span></span>
        <input type="text" id="psCatExtra" class="ps-inp ps-extra" inputmode="decimal" value="${esc(String(catExtra()).replace('.', ','))}" aria-label="Extra à vista em reais"></div>
      ${lin('vinculos', 'Nomes ligados', `${nLig} · buscar, desligar o que ficou errado`)}
      ${lin('diag', 'Por que este produto?', 'Ver como um item do Stock 2.0 foi tratado e achar ligações trocadas')}
      ${lin('avignorados', 'Sem estoque e ignorados', nIg ? `${nIg} · ver a lista e voltar a perguntar` : 'Nada marcado')}
      ${lin('avadic', 'Marcados como já adicionados', nAdic ? `${nAdic} produto(s) · voltar a cobrar` : 'Nenhum')}
      ${lin('avfixos', 'Preços mantidos de propósito', nFix ? `${nFix} produto(s) · voltar a avisar` : 'Nenhum')}
      ${lin('avprints', 'Catálogo por prints', 'Só se você não tiver o ZIP')}
      ${lin('avhist', 'Histórico', 'Importações de preço e o que foi feito no WhatsApp')}`);
}

async function telaAvContas(msg) {
    TELA = 'av-contas'; titulo('Contas de WhatsApp');
    try { await carregarAprendizado(); } catch (e) { return tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); }
    tela(`${msg ? `<div class="ps-msg">${esc(msg)}</div>` : ''}
      <div class="ps-sub">Cada conta tem catálogo, avisos e histórico próprios. O PDF do Stock 2.0 vale para todas.</div>
      ${Object.entries(APR.contas).map(([id, c]) => `<div class="ps-card">
        <div class="ps-nome">${esc(c.nome)}</div>
        <div class="ps-sub">${c.catalogo ? `ZIP ${idadeTxt(c.catalogo)}` : 'Sem catálogo'} · ${totalPend(id)} pendência(s)${id === 'loja' ? ' · conta original' : ''}</div>
        <div class="ps-busca"><input type="text" id="psRen-${esc(id)}" value="${esc(c.nome)}" maxlength="30" autocomplete="off"></div>
        <button type="button" class="ps-btn" data-act="renomear" data-id="${esc(id)}">Salvar novo nome</button>
        ${id === 'loja' ? '' : `<button type="button" class="ps-btn ps-suave" data-act="excluirconta" data-id="${esc(id)}">Excluir esta conta…</button>`}
      </div>`).join('')}
      <div class="ps-card"><div class="ps-nome">Nova conta</div>
        <div class="ps-busca"><input type="text" id="psNovaConta" placeholder="Nome (ex.: Colega)" maxlength="30" autocomplete="off"></div>
        <button type="button" class="ps-btn ps-prim" data-act="criarconta">Criar conta</button></div>`);
}

function telaAvExcluirConta(id) {
    TELA = 'av-contas'; const c = APR.contas[id]; if (!c) return telaAvContas();
    tela(`<div class="ps-card"><div class="ps-cap">Excluir conta</div><div class="ps-nome">${esc(c.nome)}</div>
      <div class="ps-aviso">Apaga o catálogo, as pendências e o histórico dessa conta. Os produtos do CTW e os nomes ligados não são mexidos. Não dá para desfazer.</div></div>
      <button type="button" class="ps-btn ps-perigo" data-act="excluirconta2" data-id="${esc(id)}">Sim, excluir ${esc(c.nome)}</button>
      <button type="button" class="ps-btn ps-suave" data-act="avcontas">Cancelar</button>`);
}

// Blocos da tela "Sem estoque e ignorados": [chave em APR, título, explicação, ação em massa]
const IGN_BLOCOS = [
    ['ignoradosCtw', 'Produtos do CTW “sem estoque agora”', 'Voltam sozinhos depois de ' + DIAS_EM_FALTA + ' dias.', 'esquecerctw'],
    ['ignoradosPdf', 'Itens do Stock 2.0 “não existe no CTW”', 'O app não pergunta mais sobre eles.', 'esquecerpdf'],
    ['naoWhats', 'Produtos “não vou colocar no WhatsApp”', 'O app não cobra adicionar nenhuma conta.', 'esquecernw'],
    ['catIgnorados', 'Itens do catálogo “não é do CTW”', 'O app não pergunta mais sobre eles.', 'esquecercat']
];
const IGN_PAGINA = 8;
let IGN_ABERTO = {};                // quantos itens de cada bloco estão visíveis

const diaMes = t => { const d = new Date(t); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0'); };
const nomeProd = id => { const p = produtoVivo(id); return p ? p.nome : '(produto removido do CTW)'; };

// { chave, nome, sub } de cada item de um bloco, do mais recente ao mais antigo
function itensIgnorados(col) {
    const m = APR[col] || {};
    return Object.keys(m).map(k => {
        const v = m[k] && typeof m[k] === 'object' ? m[k] : {};
        if (col === 'ignoradosCtw') {
            const dias = v.ate ? Math.max(1, Math.ceil((v.ate - Date.now()) / 86400000)) : 0;
            return { k, q: v.quando || 0, nome: v.nome || nomeProd(k), sub: `sem estoque${v.quando ? ' desde ' + diaMes(v.quando) : ''} · ${v.ate && v.ate > Date.now() ? `volta sozinho em ${dias} dia${dias > 1 ? 's' : ''}` : 'já volta a ser perguntado'}` };
        }
        if (col === 'ignoradosPdf') return { k, q: v.quando || 0, nome: v.nome || k, sub: `ignorado${v.quando ? ' em ' + diaMes(v.quando) : ''}` };
        if (col === 'naoWhats') return { k, q: v.quando || 0, nome: v.nome || nomeProd(k), sub: `não vai no WhatsApp${v.quando ? ' · desde ' + diaMes(v.quando) : ''}${v.usuario ? ' · ' + v.usuario : ''}` };
        return { k, q: 0, nome: k, sub: 'ignorado no catálogo' };
    }).sort((x, y) => y.q - x.q || x.nome.localeCompare(y.nome));
}

async function telaAvIgnorados() {
    TELA = 'av-ign'; titulo('Sem estoque e ignorados');
    try { await carregarAprendizado(); } catch (e) { return tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); }
    const bloco = ([col, tit, sub, act]) => {
        const l = itensIgnorados(col), n = l.length, vis = Math.min(n, IGN_ABERTO[col] || IGN_PAGINA);
        return `<div class="ps-card"><div class="ps-lin"><span>${tit}</span><b>${n}</b></div><div class="ps-sub">${sub}</div>
          ${n > 1 ? `<button type="button" class="ps-ob" data-act="${act}">Voltar a perguntar todos (${n})</button>` : ''}</div>
          ${l.slice(0, vis).map(x => `<div class="ps-it"><div class="ps-grow"><div class="ps-nome">${esc(x.nome)}</div><div class="ps-sub">${esc(x.sub)}</div></div>
            <button type="button" class="ps-ob ps-ob-sm" data-act="esquecer1" data-col="${col}" data-k="${esc(x.k)}">Voltar a perguntar</button></div>`).join('')}
          ${n > vis ? `<button type="button" class="ps-ob ps-ob-ng" data-act="ignmais" data-col="${col}">Ver mais ${n - vis} ›</button>` : ''}`;
    };
    const total = IGN_BLOCOS.reduce((t, b) => t + Object.keys(APR[b[0]] || {}).length, 0);
    tela(total ? IGN_BLOCOS.filter(b => Object.keys(APR[b[0]] || {}).length).map(bloco).join('') : '<div class="ps-msg">Nada ignorado no momento. Tudo é perguntado normalmente.</div>');
}

// Produtos marcados "Já adicionei": o app não cobra mais no Adicionar. Daqui dá para corrigir uma marca errada.
async function telaAvAdicionados() {
    TELA = 'av-adic'; titulo('Marcados como já adicionados');
    try { await carregarAprendizado(); } catch (e) { return tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); }
    const multi = Object.keys(APR.contas).length > 1;
    const blocos = Object.entries(APR.contas).map(([cid, c]) => {
        const l = Object.entries(c.adicionados || {}).map(([id, q]) => ({ id, q: +q || 0, nome: nomeProd(id) })).sort((x, y) => y.q - x.q || x.nome.localeCompare(y.nome));
        return l.length ? (multi ? `<div class="ps-cap ps-esp">${esc(c.nome)} · ${l.length}</div>` : '') + l.map(x => `<div class="ps-it"><div class="ps-grow"><div class="ps-nome">${esc(x.nome)}</div><div class="ps-sub">marcado${x.q ? ' em ' + diaMes(x.q) : ''}</div></div><button type="button" class="ps-ob ps-ob-sm" data-act="adicdesfazer" data-conta="${esc(cid)}" data-id="${esc(x.id)}">Voltar a cobrar</button></div>`).join('') : '';
    }).join('');
    tela(`<div class="ps-sub">Produtos que você marcou “Já adicionei”. O app não cobra mais no Adicionar, nem com PDF ou ZIP novo. Se marcou errado, toque em “Voltar a cobrar”: ele volta para a lista no próximo PDF.</div>${blocos || '<div class="ps-msg">Nenhum produto marcado.</div>'}`);
}

async function telaAvFixos() {
    TELA = 'av-fixos'; titulo('Preços mantidos');
    try { await carregarAprendizado(); } catch (e) { return tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); }
    const multi = Object.keys(APR.contas).length > 1;
    const blocos = Object.entries(APR.contas).map(([cid, c]) => {
        const l = Object.entries(c.fixos || {});
        return l.length ? (multi ? `<div class="ps-cap ps-esp">${esc(c.nome)} · ${l.length}</div>` : '') + l.map(([id, f]) => `<div class="ps-it"><div class="ps-grow"><div class="ps-nome">${esc(f.nome)}</div><div class="ps-sub">Catálogo fica em ${brl(f.preco)} (CTW ${brl(f.ctw)}) · avisa se o CTW mudar</div></div><button type="button" class="ps-mini" data-act="fixodesfazer" data-conta="${esc(cid)}" data-id="${esc(id)}">Voltar a avisar</button></div>`).join('') : '';
    }).join('');
    tela(`<div class="ps-sub">Produtos que você deixou com o preço do WhatsApp diferente de propósito. O app só avisa de novo se o valor no CTW mudar.</div>${blocos || '<div class="ps-msg">Nenhum preço mantido.</div>'}`);
}

function telaAvPrints() {
    TELA = 'av-prints'; titulo('Catálogo por prints');
    tela(`
      <div class="ps-sub">Use só se você não tiver o ZIP. Os prints são lidos por IA e podem ter erros; o ZIP é exato.</div>
      ${Object.keys(APR.contas).length > 1 ? `<div class="ps-cap">Prints de qual conta?</div>${chipsContas(false)}` : ''}
      <div class="ps-card"><div class="ps-nome">Prints do catálogo de ${esc(APR.contas[CONTA].nome)}</div>
        <div class="ps-sub">Até ${CAT_MAX_PRINTS} imagens por vez, mostrando a lista de produtos com preço.</div>
        <label class="ps-btn ps-prim ps-lbl"><input type="file" id="psPrints" accept="image/*" multiple hidden>Escolher prints</label></div>`);
}

async function telaAvHist() {
    TELA = 'av-hist'; titulo('Histórico');
    tela('<div class="ps-msg">Carregando…</div>');
    let logs, zl;
    try { await carregarAprendizado(); const db = getDb(); logs = (await get(ref(db, BASE + '/log'))).val() || {}; zl = (await get(ref(db, raiz() + '/zapLog'))).val() || {}; }
    catch (e) { return tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); }
    const quando = t => new Date(t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    const imp = Object.entries(logs).sort((a, b) => b[0].localeCompare(a[0]));
    const rot = { preco: 'Preço corrigido', desativar: 'Desativado', reativar: 'Reativado', adicionar: 'Adicionado ao catálogo', naovou: 'Não vou colocar no WhatsApp', fixo: 'Mantido de propósito' };
    const h = Object.values(zl).sort((a, b) => (b.quando || 0) - (a.quando || 0));
    tela(`
      <div class="ps-cap">Importações de preço e quantidade no CTW</div>
      ${imp.map(([id, v]) => {
        const itens = Object.entries(v.itens || {}), qtd = v.tipo === 'quantidade';
        const nomeI = (pid, it) => esc(it.nome || nomeProd(pid));
        const lin = ([pid, it]) => qtd
            ? `<div class="ps-lh"><div class="ps-grow"><div class="ps-nome">${nomeI(pid, it)}</div>${it.ignDe && !it.ignPara ? '<div class="ps-sub"><span class="ps-chip ps-ve">voltou a contar</span></div>' : ''}</div><b>${it.de} → ${it.para}</b></div>`
            : `<div class="ps-lh"><div class="ps-grow"><div class="ps-nome">${nomeI(pid, it)}</div></div><b>${brl(it.de)} → ${brl(it.para)}</b></div>`;
        return `<details class="ps-logd"><summary><div class="ps-grow"><div class="ps-nome">${esc(v.arquivo || (v.tipo === 'vinculo' ? 'Vínculo manual' : qtd ? 'Conferência de quantidades' : 'Importação'))}</div>
          <div class="ps-sub">${itens.length} ${qtd ? 'produto(s)' : 'preço(s)'} · ${quando(v.quando)}${v.usuario ? ' · ' + esc(v.usuario) : ''}${v.desfeito ? ' · desfeita' : ''}</div></div></summary>
          <div class="ps-lhs">${itens.length ? itens.map(lin).join('') : '<div class="ps-sub">Só vínculo de nome, sem alteração de valores.</div>'}</div>
          ${v.desfeito ? '' : `<button type="button" class="ps-ob ps-ob-am" data-act="desfazer" data-id="${esc(id)}">Desfazer ${qtd ? 'esta conferência' : 'esta importação'}</button>`}</details>`;
      }).join('') || '<div class="ps-msg">Nenhuma importação ainda.</div>'}
      <div class="ps-cap ps-esp">Feito no WhatsApp</div>
      ${Object.keys(APR.contas).length > 1 ? chipsContas(false) : ''}
      ${h.map(x => `<div class="ps-it"><div class="ps-grow"><div class="ps-nome">${esc(x.nome || '')}</div>
        <div class="ps-sub">${rot[x.tipo] || esc(x.tipo)}${x.tipo === 'preco' ? `: ${brl(x.de)} → ${brl(x.para)}` : x.tipo === 'fixo' ? `: catálogo ${brl(x.de)} (o certo seria ${brl(x.para)})` : ''}</div>
        <div class="ps-sub">${x.quando ? quando(x.quando) : ''}${x.usuario ? ' · ' + esc(x.usuario) : ''}</div></div></div>`).join('') || `<div class="ps-msg">Ainda não há histórico. Guarda as últimas ${MAX_ZAPLOG} ações.</div>`}`);
}

// ── Nomes ligados: a lista é de produtos do CTW; dentro de cada um ficam os nomes do Stock 2.0 e do WhatsApp ligados a ele ──
let VINC = { pid: null, aberto: false };
const pdfPorChave = () => {
    const m = new Map();
    Object.entries((APR.ultimoPdf && APR.ultimoPdf.itens) || {}).forEach(([l, it]) => { const k = chaveNome(analisar(it.n)); if (!m.has(k)) m.set(k, { l, ...it }); });
    return m;
};
const infoPdf = (mapa, nomeEstoque) => mapa.get(chaveNome(analisar(nomeEstoque))) || null;
const estoqueLigados = pid => {
    const vistos = new Set();
    return Object.values(APR.aliases).filter(v => { if (v.pid !== pid || !v.nomeEstoque || vistos.has(v.nomeEstoque)) return false; vistos.add(v.nomeEstoque); return true; });
};
// Linha do PDF que já casa pelo nome idêntico do produto (automática, sem vínculo): só conta quando há outros nomes ligados
function nomePropriaPdf(p, lig, mapa) {
    const i = lig.length ? infoPdf(mapa, p.nome || '') : null;
    return i && !APR.aliases[chaveNome(analisar(i.n))] ? i : null;
}
// Soma das quantidades e valores diferentes entre os nomes ligados que vieram no último PDF
function resumoLigados(nomes, mapa) {
    const infos = nomes.map(n => infoPdf(mapa, n)).filter(Boolean);
    const valores = [];
    infos.forEach(i => { if (!valores.some(v => igual(v, i.p))) valores.push(i.p); });
    return { infos, valores, divergente: infos.length > 1 && valores.length > 1, soma: infos.length > 1 && infos.every(i => i.q != null) ? infos.reduce((t, i) => t + i.q, 0) : null };
}
function nomeCatalogoLigado(k, v) {
    const nomesCat = {};
    Object.values(APR.contas).forEach(c => Object.values((c.catalogo && c.catalogo.itens) || {}).forEach(x => { try { nomesCat[chaveNome(analisar(x.n))] = x.n; } catch (e) {} }));
    return v.n || nomesCat[k] || k.replace(/^n/, '').replace(/_/g, ' ').replace(/\bS0\b|\bR0\b/g, '').replace(/\bS(\d+)\b/g, '$1GB').replace(/\bR(\d+)\b/g, '$1GB RAM').replace(/\s+/g, ' ').trim();
}

async function telaVinculos() {
    TELA = 'av-vinc'; titulo('Nomes ligados'); VINC = { pid: null, aberto: false };
    tela('<div class="ps-msg">Carregando…</div>');
    try { await carregarAprendizado(); } catch (e) { tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); return; }
    const prods = (window.products || []).filter(p => p && p.id).slice().sort((a, b) => (a.nome || '').localeCompare(b.nome || '', 'pt-BR'));
    const ids = new Set(prods.map(p => p.id)), mapa = pdfPorChave();
    const wa = {}; Object.values(APR.catAliases).forEach(v => { wa[v.pid] = (wa[v.pid] || 0) + 1; });
    const card = p => {
        const lig = estoqueLigados(p.id), nomes = lig.map(v => v.nomeEstoque), nW = wa[p.id] || 0, propria = nomePropriaPdf(p, lig, mapa), r = resumoLigados(propria ? nomes.concat([propria.n]) : nomes, mapa);
        const st = nomes.length || nW
            ? `<div class="ps-vst ps-vok">✓ ${nomes.length} ${nomes.length === 1 ? 'nome ligado' : 'nomes ligados'} do Stock 2.0${nW ? ` · ${nW} do WhatsApp` : ''}${r.soma != null ? ` · soma ${r.soma} un.` : ''}</div>`
            : '<div class="ps-vst">Nenhum nome ligado</div>';
        return `<div class="ps-vc" data-q="${esc(norm(p.nome + ' ' + nomes.join(' ')))}"><div class="ps-nome">${esc(p.nome || '')}</div>${st}
          ${r.divergente ? '<div class="ps-vst ps-vam">⚠ Valores diferentes entre os nomes ligados</div>' : ''}
          <button type="button" class="ps-b ps-b-g ps-b-full" data-act="vincprod" data-pid="${esc(p.id)}">${nomes.length || nW ? 'Abrir e ver ligações' : 'Abrir e ligar nomes'}</button></div>`;
    };
    // ligações de produtos que já não existem no CTW: continuam aparecendo para poder desligar
    const vistos = new Set();
    const orfasE = Object.values(APR.aliases).filter(v => { const id = v.pid + '|' + v.nomeEstoque; if (ids.has(v.pid) || vistos.has(id)) return false; vistos.add(id); return true; });
    const orfasW = Object.entries(APR.catAliases).filter(([, v]) => !ids.has(v.pid));
    tela(`
      <div class="ps-sub">Escolha um produto do CTW. Dentro dele você liga os nomes do Stock 2.0 que são o mesmo produto.</div>
      <input type="search" id="psBuscaVinc" class="ps-inp ps-busca" placeholder="Buscar produto do CTW ou nome ligado…">
      ${prods.map(card).join('') || '<div class="ps-msg">O CTW ainda não carregou os produtos.</div>'}
      ${orfasE.length || orfasW.length ? `<div class="ps-cap ps-esp">Ligações de produtos que não existem mais no CTW (${orfasE.length + orfasW.length})</div>
        ${orfasE.map(v => `<div class="ps-vl"><div class="ps-grow"><div class="ps-nome">${esc(v.nomeEstoque || '')}</div><div class="ps-sub">Stock 2.0 · produto removido do CTW</div></div><button type="button" class="ps-b ps-b-r ps-b-sm" data-act="rmvinculo" data-pid="${esc(v.pid)}" data-nome="${esc(v.nomeEstoque)}">✕ Desligar</button></div>`).join('')}
        ${orfasW.map(([k, v]) => `<div class="ps-vl"><div class="ps-grow"><div class="ps-nome">${esc(nomeCatalogoLigado(k, v))}</div><div class="ps-sub">WhatsApp · produto removido do CTW</div></div><button type="button" class="ps-b ps-b-r ps-b-sm" data-act="rmcatvin" data-k="${esc(k)}">✕ Desligar</button></div>`).join('')}` : ''}`);
}

async function telaVinculoProduto(pid) {
    TELA = 'av-vincprod'; titulo('Nomes ligados'); VINC.pid = pid;
    try { await carregarAprendizado(); } catch (e) { tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); return; }
    const p = produtoVivo(pid);
    if (!p) return telaVinculos();
    const mapa = pdfPorChave(), lig = estoqueLigados(pid);
    const propriaNome = nomePropriaPdf(p, lig, mapa);
    const r = resumoLigados(lig.map(v => v.nomeEstoque).concat(propriaNome ? [propriaNome.n] : []), mapa);
    const catW = Object.entries(APR.catAliases).filter(([, v]) => v.pid === pid);
    const linhaE = v => {
        const i = infoPdf(mapa, v.nomeEstoque);
        return `<div class="ps-vl"><div class="ps-grow"><div class="ps-nome">${esc(v.nomeEstoque)}</div><div class="ps-sub">${i ? `${i.q == null ? 'sem quantidade' : i.q + ' un.'} · ${brl(i.p)}` : 'não veio no último PDF'}</div></div>
          <button type="button" class="ps-b ps-b-r ps-b-sm" data-act="rmvinculo" data-pid="${esc(pid)}" data-nome="${esc(v.nomeEstoque)}">✕ Desligar</button></div>`;
    };
    const ultimo = APR.ultimoPdf ? new Date(APR.ultimoPdf.quando).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '';
    tela(`
      <div class="ps-card"><div class="ps-nome">${esc(p.nome || '')}</div><div class="ps-sub">No CTW: ${brl(valorCtw(p))} · ${qtdCtw(p)} un.</div></div>
      <div class="ps-cap ps-esp">1 · Ligados a este produto (${lig.length})</div>
      ${propriaNome ? `<div class="ps-vl"><div class="ps-grow"><div class="ps-nome">${esc(propriaNome.n)}</div><div class="ps-sub">${propriaNome.q == null ? 'sem quantidade' : propriaNome.q + ' un.'} · ${brl(propriaNome.p)} · mesmo nome do CTW (automático)</div></div></div>` : ''}
      ${lig.map(linhaE).join('') || '<div class="ps-info">Ainda não tem nenhum nome do Stock 2.0 ligado. Use o botão verde abaixo.</div>'}
      ${r.soma != null ? `<div class="ps-info"><b>Próximo PDF: ${r.soma} un.</b> no CTW (soma ${r.infos.map(i => i.q).join(' + ')}).</div>` : ''}
      ${r.divergente ? `<div class="ps-info ps-info-am"><b>${r.infos.length} produtos ligados ao produto “${esc(p.nome || '')}” têm valores diferentes (${r.valores.map(brl).join(' e ')}).</b> O preço dele não é alterado enquanto for assim. Desligue um dos nomes do Stock 2.0.</div>` : ''}
      <div class="ps-cap ps-esp">2 · Ligar outro nome do Stock 2.0</div>
      ${VINC.aberto
        ? `<input type="search" id="psBuscaLigar" class="ps-inp ps-busca" placeholder="Buscar no último PDF (ex.: iphone 15)…">
           ${ultimo ? `<div class="ps-sub">Busca no último PDF enviado (${esc(ultimo)}).</div>` : ''}
           <div id="psLigarRes">${resultadosLigar(pid, '')}</div>
           <button type="button" class="ps-b ps-b-ng ps-b-full" data-act="vincfechar">Fechar busca</button>`
        : '<button type="button" class="ps-b ps-b-g ps-b-full" data-act="vincabrir">＋ Ligar nome do Stock 2.0</button>'}
      <div class="ps-cap ps-esp">Nomes do WhatsApp (${catW.length})</div>
      ${catW.map(([k, v]) => `<div class="ps-vl"><div class="ps-grow"><div class="ps-nome">${esc(nomeCatalogoLigado(k, v))}</div></div><button type="button" class="ps-b ps-b-r ps-b-sm" data-act="rmcatvin" data-k="${esc(k)}">✕ Desligar</button></div>`).join('') || '<div class="ps-sub">Nenhum nome do WhatsApp ligado.</div>'}`);
}

// ── Por que este produto? Mostra, para o último PDF enviado, como o sistema trata cada item (ligado, pergunta, sem CTW...) e se alguma ligação parece trocada ──
// A conferência roda de novo agora, com as ligações de hoje; nada é gravado.
function pdfDoUltimoEnvio() {
    return Object.values((APR.ultimoPdf && APR.ultimoPdf.itens) || {}).map(it => ({ nome: it.n, codigo: it.c || '', qtd: it.q == null ? null : it.q, valor: it.p }));
}
// O que há de estranho em ligar o nome do Stock 2.0 (a) a este produto do CTW (b)? [] = parecem o mesmo produto
function alertasLigacao(nomeA, nomeB) {
    const A = analisar(nomeA), B = analisar(nomeB), out = diferencas(A, B).filter(d => d.forte).map(d => d.t);
    if (similaridade(A.nucleo, B.nucleo) < 0.75) out.push('nomes bem diferentes (pode ser só jeito de escrever; confira)');
    return out;
}
function diagnosticoPdf(termo) {
    const q = norm(termo).split(' ').filter(Boolean);
    if (!q.length) return '';
    const linhas = pdfDoUltimoEnvio();
    if (!linhas.length) return '<div class="ps-info">Ainda não há PDF guardado. Envie o PDF do Stock 2.0 uma vez (Sincronizar preços) e volte aqui.</div>';
    const produtos = (window.products || []).filter(p => p && p.id);
    const cl = classificar(linhas, produtos);
    const noPdf = new Set(cl.pdf.map(r => r.i));
    const casado = new Map(cl.casados.map(x => [x.r, x])), pergunta = new Set(cl.perguntas), semCtw = new Set(cl.semCtw);
    const fixos = (APR.contas[CONTA] && APR.contas[CONTA].fixos) || {};
    const linha = (tit, corpo, cor) => `<div class="ps-info${cor ? ' ps-info-' + cor : ''}"><b>${tit}</b><br>${corpo}</div>`;
    let h = '';
    linhas.forEach((l, i) => {
        if (!q.every(t => norm(l.nome).includes(t))) return;
        const r = cl.pdf.find(x => x.i === i) || { ...l, i, an: analisar(l.nome) };
        const cab = `${esc(l.nome)}<br>Stock 2.0: ${brl(l.valor)}${l.qtd != null ? ' · ' + l.qtd + ' un.' : ''}${l.codigo ? ' · código ' + esc(l.codigo) : ''}`;
        let est, cor = '';
        if (!noPdf.has(i)) {   // vários nomes do Stock 2.0 ligados ao mesmo produto do CTW: viram uma linha só
            const al = (l.codigo && APR.aliases[chaveCodigo(l.codigo)]) || APR.aliases[chaveNome(analisar(l.nome))], c = al && produtos.find(p => p.id === al.pid);
            const alerta = c ? alertasLigacao(l.nome, c.nome) : [];
            est = `Ligado ao produto do CTW <b>${c ? esc(c.nome) : '?'}</b> junto com outro nome do Stock 2.0 (a quantidade soma; se os valores forem diferentes, o preço desse produto <b>não é alterado</b>).`;
            if (alerta.length) { est += `<br>⚠ <b>Confira:</b> ${esc(alerta.join(' · '))}. Se não for o mesmo produto, desligue em Nomes ligados.`; cor = 'am'; }
        }
        else if (casado.has(r)) {
            const { c, origem } = casado.get(r), alerta = alertasLigacao(l.nome, c.nome);
            est = `Ligado ao produto do CTW <b>${esc(c.nome)}</b> (${origem === 'aprendido' ? 'ligação feita por você' : 'nome idêntico'}) · no CTW ${brl(c.valor)} → ${igual(c.valor, l.valor) ? 'mesmo valor, nada a mudar' : 'valor diferente, aparece como mudança de preço'}.`
                + (fixos[c.id] ? ' Este produto está em “Preços mantidos de propósito”: o preço não é avisado.' : '');
            if (alerta.length) { est += `<br>⚠ <b>Confira:</b> ${esc(alerta.join(' · '))}. Se não for o mesmo produto, desligue em Nomes ligados.`; cor = 'am'; }
        }
        else if (pergunta.has(r)) est = 'Vai perguntar “é o mesmo produto?” no próximo PDF (há produto parecido no CTW).';
        else if (semCtw.has(r)) {
            const ig = (l.codigo && APR.ignoradosPdf[chaveCodigo(l.codigo)]) || APR.ignoradosPdf[chaveNome(r.an)];
            est = ig ? 'Você respondeu “não existe no CTW” antes: o sistema não pergunta de novo e ele <b>não entra</b> em Adicionar ao CTW. Para voltar a perguntar: Avançado › Sem estoque e ignorados.'
                : 'Não existe no CTW: entra em “Adicionar ao CTW”.';
            cor = ig ? 'am' : '';
        } else est = 'Não é sincronizado.';
        h += linha(cab, est, cor);
    });
    if (!h) h = '<div class="ps-info">Nenhum item do último PDF tem essas palavras.</div>';
    const ctwAch = produtos.filter(p => q.every(t => norm(p.nome).includes(t))).slice(0, 12);
    h += `<div class="ps-cap ps-esp">Produtos do CTW com essas palavras (${ctwAch.length})</div>` + (ctwAch.map(c => {
        const x = cl.ctw.find(y => y.id === c.id), r = x && cl.reivindicado.get(x.id);
        const ig = APR.ignoradosCtw[c.id];
        const est = r ? `Recebe o preço do item <b>${esc(r.nome)}</b> do Stock 2.0 (${brl(r.valor)})` : (ig ? 'Marcado para não aparecer na revisão (ignorado/esgotado).' : 'Nenhum item do último PDF está ligado a ele.');
        return linha(`${esc(c.nome)} · ${brl(valorCtw(c))}`, est, r ? '' : 'am');
    }).join('') || '<div class="ps-info">Nenhum produto do CTW com essas palavras.</div>');
    return h;
}
function ligacoesSuspeitas() {
    const porId = new Map((window.products || []).filter(p => p && p.id).map(p => [p.id, p])), vistos = new Set(), out = [];
    Object.values(APR.aliases).forEach(v => {
        const k = v.pid + '|' + v.nomeEstoque, c = porId.get(v.pid);
        if (!c || !v.nomeEstoque || vistos.has(k)) return;
        vistos.add(k);
        const al = alertasLigacao(v.nomeEstoque, c.nome || '');
        if (al.length) out.push({ pid: v.pid, nomeEstoque: v.nomeEstoque, nomeCtw: c.nome || '', alerta: al, forte: diferencas(analisar(v.nomeEstoque), analisar(c.nome || '')).filter(d => d.forte).length });
    });
    return out.sort((a, b) => b.forte - a.forte);   // primeiro os que diferem em RAM, armazenamento ou novo/seminovo
}
async function telaDiagnostico() {
    TELA = 'av-diag'; titulo('Por que este produto?');
    tela('<div class="ps-msg">Carregando…</div>');
    try { await carregarAprendizado(); } catch (e) { tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div>`); return; }
    const sus = ligacoesSuspeitas();
    tela(`
      <div class="ps-sub">Digite o nome (ex.: iphone 17 semi). Mostra como o último PDF enviado trata esse produto e a quem ele está ligado.</div>
      <input type="search" id="psBuscaDiag" class="ps-inp ps-busca" placeholder="iphone 17 semi…" autocomplete="off">
      <div id="psDiagRes" class="ps-col"></div>
      <div class="ps-cap ps-esp">Ligações que parecem trocadas (${sus.length})</div>
      ${sus.map(x => `<div class="ps-info ps-info-am"><b>${esc(x.nomeEstoque)}</b> (Stock 2.0)<br>está ligado a <b>${esc(x.nomeCtw)}</b> (CTW)<br>⚠ ${esc(x.alerta.join(' · '))}
        <button type="button" class="ps-b ps-b-g ps-b-full" data-act="vincprod" data-pid="${esc(x.pid)}">Abrir e desligar</button></div>`).join('') || '<div class="ps-info">Nenhuma ligação suspeita: todos os nomes ligados parecem o mesmo produto.</div>'}`);
}

// Itens do último PDF para ligar a este produto: sem texto, os mais parecidos; com texto, os que têm todas as palavras
function resultadosLigar(pid, q) {
    const itens = Object.entries((APR.ultimoPdf && APR.ultimoPdf.itens) || {}).map(([l, it]) => ({ l, ...it }));
    if (!itens.length) return '<div class="ps-info">Ainda não tem PDF guardado. Envie o PDF do Stock 2.0 uma vez e a busca passa a funcionar.</div>';
    const p = produtoVivo(pid), ja = new Set(estoqueLigados(pid).map(v => v.nomeEstoque)), termos = norm(q).split(' ').filter(Boolean);
    let lista = itens.filter(it => !ja.has(it.n));
    if (termos.length) lista = lista.filter(it => termos.every(t => norm(it.n).includes(t)));
    else { const an = analisar(p.nome || ''); lista = lista.map(it => ({ it, s: similaridade(analisar(it.n).nucleo, an.nucleo) })).sort((a, b) => b.s - a.s).slice(0, 8).map(x => x.it); }
    if (!lista.length) return '<div class="ps-sub">Nada encontrado no PDF.</div>';
    const nomeDe = id => { const c = produtoVivo(id); return c ? c.nome : '(produto removido do CTW)'; };
    return (termos.length ? '' : '<div class="ps-sub">Mais parecidos com este produto (ou digite para buscar):</div>') + lista.slice(0, 30).map(it => {
        const an = analisar(it.n), al = (it.c && APR.aliases[chaveCodigo(it.c)]) || APR.aliases[chaveNome(an)], outro = al && al.pid !== pid ? al : null;
        return `<div class="ps-vl"><div class="ps-grow"><div class="ps-nome">${esc(it.n)}</div><div class="ps-sub">${it.q == null ? 'sem quantidade' : it.q + ' un.'} · ${brl(it.p)}${outro ? ` · já ligado a ${esc(nomeDe(outro.pid))}` : ''}</div></div>
          <button type="button" class="ps-b ${outro ? 'ps-b-am' : 'ps-b-g'} ps-b-sm" data-act="vinclig" data-l="${esc(it.l)}">${outro ? 'Mover pra cá' : '＋ Ligar'}</button></div>`;
    }).join('');
}

async function ligarNomePdf(pid, l) {
    const it = ((APR.ultimoPdf || {}).itens || {})[l], p = produtoVivo(pid);
    if (!it || !p) return;
    const an = analisar(it.n), val = { pid, nomeEstoque: it.n, nomeCtw: p.nome || '', codigo: it.c || '', spec: assinatura(an), quando: Date.now() };
    const upd = { [`${BASE}/aliases/${chaveNome(an)}`]: val, [`${BASE}/ignoradosPdf/${chaveNome(an)}`]: null };
    if (it.c) { upd[`${BASE}/aliases/${chaveCodigo(it.c)}`] = val; upd[`${BASE}/ignoradosPdf/${chaveCodigo(it.c)}`] = null; }
    await update(ref(getDb()), upd);
}

async function removerVinculo(pid, nomeEstoque) {
    const upd = {};
    for (const [k, v] of Object.entries(APR.aliases)) if (v.pid === pid && v.nomeEstoque === nomeEstoque) upd[`${BASE}/aliases/${k}`] = null;
    if (Object.keys(upd).length) await update(ref(getDb()), upd);
}

// Desfazer uma conferência de quantidades: devolve quantidade e "ignorar contagem". Quem foi mexido depois fica como está.
async function desfazerQuantidades(id, log) {
    const upd = {}; let ok = 0, mexidos = 0;
    for (const [pid, it] of Object.entries(log.itens || {})) {
        const v = produtoVivo(pid);
        if (!v) continue;
        if (qtdCtw(v) !== it.para || !!v.ignorarContagem !== !!it.ignPara) { mexidos++; continue; }
        upd[`products/${pid}/quantidade`] = it.de;
        if (!!it.ignDe !== !!it.ignPara) upd[`products/${pid}/ignorarContagem`] = !!it.ignDe;
        ok++;
    }
    upd[`${BASE}/log/${id}/desfeito`] = Date.now();
    await update(ref(getDb()), upd);
    tela(`<div class="ps-card ps-ok"><b>Conferência desfeita</b><div class="ps-lin"><span>Quantidades restauradas</span><b>${ok}</b></div>${mexidos ? `<div class="ps-lin"><span>Mantidos (já tinham sido alterados depois)</span><b>${mexidos}</b></div>` : ''}</div><button type="button" class="ps-btn ps-prim" data-act="fechar">Fechar</button>`);
}

async function desfazer(id) {
    tela('<div class="ps-msg">Desfazendo…</div>');
    try {
        const snap = await get(ref(getDb(), `${BASE}/log/${id}`));
        const log = snap.val();
        if (!log || log.desfeito) throw new Error('Essa importação já foi desfeita.');
        if (log.tipo === 'quantidade') return desfazerQuantidades(id, log);
        const atuais = new Map((window.products || []).map(p => [p.id, valorCtw(p)]));
        const upd = {}; let ok = 0, mexidos = 0;
        for (const [pid, it] of Object.entries(log.itens || {})) {
            if (!atuais.has(pid)) continue;
            if (!igual(atuais.get(pid), it.para)) { mexidos++; continue; }   // alguém mudou depois: não sobrescreve
            upd[`products/${pid}/valor`] = it.de; ok++;
        }
        upd[`${BASE}/log/${id}/desfeito`] = Date.now();
        const nomes = new Map((window.products || []).map(p => [p.id, p.nome || '']));
        const lista = Object.entries(log.itens || {}).filter(([pid]) => upd[`products/${pid}/valor`] !== undefined).map(([pid, it]) => ({ id: pid, nome: nomes.get(pid), de: it.para, para: it.de }));
        await carregarAprendizado();
        for (const cid of Object.keys(APR.contas)) {
            const zap = (await get(ref(getDb(), raiz(cid) + '/zap'))).val() || {};
            Object.assign(upd, window.ctwZapCalcular(zap, lista, usuario(), raiz(cid) + '/zap'));
        }
        await update(ref(getDb()), upd);
        tela(`<div class="ps-card ps-ok"><b>Importação desfeita</b><div class="ps-lin"><span>Preços restaurados</span><b>${ok}</b></div>${mexidos ? `<div class="ps-lin"><span>Mantidos (já tinham sido alterados depois)</span><b>${mexidos}</b></div>` : ''}</div><button type="button" class="ps-btn" data-act="inicio">Voltar</button>`);
    } catch (e) {
        tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div><button type="button" class="ps-btn" data-act="inicio">Voltar</button>`);
    }
}

// ── Cliques ─────────────────────────────────────────────────────
function voltar() {
    if (TELA === 'hub') return fechar();
    if (TELA === 'av-vincprod') return telaVinculos();
    if (TELA.startsWith('av-')) return telaAvancado();
    if (TELA === 'quantidades') return S && S.aplicados ? telaRelatorio() : telaPrevia();
    if ((TELA === 'revisar' || TELA === 'adicionar') && S && S.aplicados) return telaRelatorio();
    return telaInicio();
}

// Executa uma ação da lista "Fazer no WhatsApp" e oferece "Desfazer" por 6 segundos
async function acaoLista(act, id) {
    const cid = CONTA, R = raiz(cid), db = getDb(), pz = `${R}/zap/${id}`, pe = `${R}/esg/${id}`, pf = `${R}/fixos/${id}`, pa = `${R}/adicionados/${id}`, pn = `${BASE}/naoWhats/${id}`;
    const todosEsg = Object.keys(APR.contas).map(c => `${raiz(c)}/esg/${id}`);
    const antes = {};
    for (const k of new Set([pz, pe, pf, pa, pn, ...todosEsg])) antes[k] = (await get(ref(db, k))).val();
    const z = antes[pz], e = antes[pe], upd = {}, extra = catExtra();
    let log = null, nome = '';
    if (act === 'zapok' && z) { nome = z.nome; upd[pz] = null; log = { tipo: 'preco', nome: z.nome || '', de: (z.de || 0) + extra, para: (z.para || 0) + extra }; }
    else if (act === 'zapfixo' && z) {
        nome = z.nome; upd[pf] = { nome: z.nome || '', preco: Math.round((z.de + extra) * 100) / 100, ctw: z.para, extra, quando: Date.now(), usuario: usuario() }; upd[pz] = null;
        log = { tipo: 'fixo', nome: z.nome || '', de: z.de + extra, para: z.para + extra };
    }
    else if (act === 'esgdesativei' && e && e.estado === 'desativar') { nome = e.nome; upd[pe] = { ...e, estado: 'desativado', desde: Date.now() }; log = { tipo: 'desativar', nome: e.nome || '' }; }
    else if (act === 'esgreativei' && e && e.estado === 'reativar') { nome = e.nome; upd[pe] = null; if (z) upd[pz] = null; log = { tipo: 'reativar', nome: e.nome || '' }; }   // reativou já com o preço novo: a pendência de preço sai junto
    else if (act === 'esgadicionei' && e && e.estado === 'adicionar') { nome = e.nome; upd[pe] = null; upd[pa] = Date.now(); log = { tipo: 'adicionar', nome: e.nome || '', para: e.preco }; }   // pa: lembra que já foi adicionado (o catálogo guardado só muda com um ZIP novo)
    else if (act === 'esgnaovou' && e && e.estado === 'adicionar') {      // vale para todas as contas
        nome = e.nome; upd[pn] = { nome: e.nome || '', quando: Date.now(), usuario: usuario() };
        todosEsg.forEach(k => { if (antes[k] && antes[k].estado === 'adicionar') upd[k] = null; });
        log = { tipo: 'naovou', nome: e.nome || '' };
    }
    else if (act === 'esgainda' && e && e.estado === 'desativar') { nome = e.nome; upd[pe] = { ...e, estado: 'ainda', ate: Date.now() + DIAS_AINDA_TEM * 86400000 }; }
    else return telaZap(S_zapAba);               // outra pessoa já resolveu esse item
    const desfeito = Object.keys(upd).reduce((o, k) => (o[k] = antes[k] === undefined ? null : antes[k], o), {});
    const key = log ? await logZap(log, upd, cid) : null;
    await update(ref(db), upd);
    await telaZap(S_zapAba);
    toast(`Feito: ${nome || 'item'}`, async () => {
        if (key) desfeito[`${R}/zapLog/${key}`] = null;
        await update(ref(db), desfeito);
        await telaZap(S_zapAba);
    });
}

async function aoClicar(e) {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    try {
        if (act === 'fechar') return fechar();
        if (act === 'voltar') return voltar();
        if (act === 'inicio') return telaInicio();
        if (act === 'avancado') return telaAvancado();
        if (act === 'escolherarq') { const inp = overlay.querySelector(b.dataset.alvo); if (inp) inp.click(); return; }   // abre o seletor de arquivos direto do toque
        if (act === 'enviar') return telaEnviar();
        if (act === 'vinculos') return telaVinculos();
        if (act === 'diag') return telaDiagnostico();
        if (act === 'avcontas') return telaAvContas();
        if (act === 'avignorados') return telaAvIgnorados();
        if (act === 'avfixos') return telaAvFixos();
        if (act === 'avadic') return telaAvAdicionados();
        if (act === 'avprints') return telaAvPrints();
        if (act === 'avhist') return telaAvHist();
        if (act === 'desfazer') return desfazer(b.dataset.id);
        if (act === 'toastdesfazer') {
            const f = _toastFn; _toastFn = null; clearTimeout(_toastT);
            const t = overlay.querySelector('.ps-toast'); if (t) t.remove();
            if (f) await f();
            return;
        }
        if (act === 'mais') { const m = b.closest('.ps-lc'), menu = m && m.querySelector('.ps-menu'); if (menu) menu.hidden = !menu.hidden; return; }
        if (act === 'rmvinculo') { await removerVinculo(b.dataset.pid, b.dataset.nome); return VINC.pid ? telaVinculoProduto(VINC.pid) : telaVinculos(); }
        if (act === 'rmcatvin') { const k = b.dataset.k; await update(ref(getDb()), { [`${BASE}/catAliases/${k}`]: null }); delete APR.catAliases[k]; return VINC.pid ? telaVinculoProduto(VINC.pid) : telaVinculos(); }
        if (act === 'vincprod') { VINC.pid = b.dataset.pid; VINC.aberto = false; return telaVinculoProduto(VINC.pid); }
        if (act === 'vincabrir') { VINC.aberto = true; return telaVinculoProduto(VINC.pid); }
        if (act === 'vincfechar') { VINC.aberto = false; return telaVinculoProduto(VINC.pid); }
        if (act === 'vinclig') { await ligarNomePdf(VINC.pid, b.dataset.l); return telaVinculoProduto(VINC.pid); }
        if (act === 'esquecer1') {                         // um item só: volta a ser perguntado
            const col = b.dataset.col, k = b.dataset.k;
            if (!IGN_BLOCOS.some(x => x[0] === col)) return;
            await update(ref(getDb()), { [`${BASE}/${col}/${k}`]: null }); delete APR[col][k];
            return telaAvIgnorados();
        }
        if (act === 'ignmais') { IGN_ABERTO[b.dataset.col] = (IGN_ABERTO[b.dataset.col] || IGN_PAGINA) + 20; return telaAvIgnorados(); }
        {   // "Voltar a perguntar todos" de um bloco
            const bl = IGN_BLOCOS.find(x => x[3] === act);
            if (bl) { await update(ref(getDb()), { [`${BASE}/${bl[0]}`]: null }); APR[bl[0]] = {}; return telaAvIgnorados(); }
        }
        if (act === 'analisar') {
            if (!ESC_.pdf && !Object.keys(ESC_.zips).length) return;
            extraDoCampo();
            b.disabled = true;
            return analisarTudo();
        }
        if (act === 'conta') {
            usarConta(b.dataset.id);
            if (TELA === 'zap') return telaZap(S_zapAba);
            if (TELA === 'av-prints') return telaAvPrints();
            if (TELA === 'av-hist') return telaAvHist();
            return telaInicio();
        }
        if (act === 'criarconta') {
            const i = overlay.querySelector('#psNovaConta');
            if (!i || !i.value.trim()) throw new Error('Digite o nome da conta.');
            await criarConta(i.value); return telaAvContas('Conta criada.');
        }
        if (act === 'renomear') {
            const i = overlay.querySelector(`[id="psRen-${b.dataset.id}"]`);
            if (!i || !i.value.trim()) throw new Error('Digite o nome da conta.');
            await renomearConta(b.dataset.id, i.value); return telaAvContas('Nome salvo.');
        }
        if (act === 'excluirconta') return telaAvExcluirConta(b.dataset.id);
        if (act === 'excluirconta2') { b.disabled = true; await excluirConta(b.dataset.id); return telaAvContas('Conta excluída.'); }
        if (act === 'zapaba') return telaZap(b.dataset.aba);
        if (act === 'zap') {
            let aba = b.dataset.aba;
            if (aba && pend(CONTA)[aba] === 0) { const o = Object.keys(APR.contas).find(id => pend(id)[aba] > 0); if (o) usarConta(o); }
            return telaZap(aba);
        }
        if (act === 'esgaplicar') {
            if (!S) return;
            b.disabled = true;
            const cid = b.dataset.conta, e = S.esg[cid];
            const upd = {}; Object.entries(e.upd).forEach(([pid, v]) => { upd[`${raiz(cid)}/esg/${pid}`] = v; });
            await update(ref(getDb()), upd); aplicarEsgLocal(APR.contas[cid].esg, e.upd);
            S.esg[cid] = { ...e, ...contagemEsg(APR.contas[cid].esg), suspeito: false };
            return telaRelatorio();
        }
        if (act === 'semestoque') {
            if (!S) return;
            b.disabled = true;
            await gravarSemEstoque(true);
            return telaRelatorio();
        }
        if (act === 'adicdesfazer') {
            b.disabled = true;
            await update(ref(getDb()), { [`${raiz(b.dataset.conta || CONTA)}/adicionados/${b.dataset.id}`]: null });
            return telaAvAdicionados();
        }
        if (act === 'fixodesfazer') {
            b.disabled = true;
            const cid = b.dataset.conta || CONTA, id = b.dataset.id, upd = {}, R = raiz(cid), extra = catExtra();
            const f = ((await get(ref(getDb(), `${R}/fixos/${id}`))).val()) || {};
            upd[`${R}/fixos/${id}`] = null;
            const de = Math.round((f.preco - (f.extra || extra)) * 100) / 100;
            if (f.preco > 0 && f.ctw > 0 && !igual(de, f.ctw)) upd[`${R}/zap/${id}`] = { nome: f.nome || '', de, para: f.ctw, quando: Date.now(), usuario: usuario() };
            await update(ref(getDb()), upd);
            return telaAvFixos();
        }
        if (act === 'zapok' || act === 'zapfixo' || act === 'esgdesativei' || act === 'esgreativei' || act === 'esgainda' || act === 'esgadicionei' || act === 'esgnaovou') {
            b.disabled = true;
            return acaoLista(act, b.dataset.id);
        }
        if (act === 'catperguntas') return CAT && telaCatPergunta();
        if (act === 'catfim') return catFim();
        if (act === 'catmesmo' || act === 'catnao' || act === 'catdepois') { if (CAT) { b.disabled = true; await catResponder(act, b.dataset.id); } return; }
        if (!S) return;
        if (act === 'maisopc') { S.maisOpc = !S.maisOpc; return S.fase === 'pdf' ? proximaPergunta() : proximoCtw(); }
        if (act === 'mesmo') {
            const r = S.fila[0], c = S.cl.ctw.find(x => x.id === b.dataset.id);
            if (!r || !c || S.cl.reivindicado.has(c.id)) return;
            confirmarVinculo(r, c); S.fila.shift(); return proximaPergunta();
        }
        // "Não existe no CTW" é lembrado (não pergunta mais); "Pular por agora" não grava nada e volta a perguntar
        if (act === 'naoexiste') { const r = S.fila.shift(); S.novosIgnoradosPdf.push(r); S.cl.semCtw.push(r); return proximaPergunta(); }
        if (act === 'pular') { const r = S.fila.shift(); S.cl.semCtw.push(r); return proximaPergunta(); }
        if (act === 'pularresto') { S.pularResto = true; return telaPrevia(); }
        if (act === 'previa') return telaPrevia();
        if (act === 'aplicar') return aplicar();
        if (act === 'quantidades') return telaQuantidades();
        if (act === 'qvoltar') return S && S.aplicados ? telaRelatorio() : telaPrevia();
        if (act === 'q70') { S.q70 = true; return telaQuantidades(); }
        if (act === 'qaplicar') return aplicarQuantidades();
        if (act === 'qmarcar') { (S.q ? S.q.linhas : []).filter(x => x.mudou).forEach(x => { S.qSel[x.id] = b.dataset.v === '1'; }); return telaQuantidades(); }
        if (act === 'qzerar') { (S.q ? S.q.ausentes : []).forEach(x => { S.qZero[x.id] = b.dataset.v === '1'; }); return telaQuantidades(); }
        if (act === 'relatorio') return telaRelatorio();
        if (act === 'revisar') return proximoCtw();
        if (act === 'adicionar') return telaAdicionar();
        if (act === 'addform') {
            const pergunta = b.dataset.origem === 'pergunta';
            const r = pergunta ? S.fila[0] : poolSemCtw().find(x => String(x.i) === b.dataset.i);
            if (r) telaFormAdicionar(r, pergunta ? 'pergunta' : 'lista');
            return;
        }
        if (act === 'voltarpergunta') return proximaPergunta();
        if (act === 'addconfirmar') {
            const nome = overlay.querySelector('#psNomeNovo').value;
            b.disabled = true;
            await adicionarProduto(S.addSel, nome, overlay.querySelector('#psValorNovo').value);
            if (S.addOrigem === 'pergunta') { S.fila.shift(); return proximaPergunta(); }
            return telaAdicionar();
        }
        if (act === 'excluirctw') return telaExcluirCtw();
        if (act === 'excluirctw2') { b.disabled = true; await excluirProduto(S.vinculo.c); return proximoCtw(); }
        if (act === 'escolherpdf') { const r = S.vinculo.pool.find(x => String(x.i) === b.dataset.i); if (r) telaConfirmarVinculo(r); return; }
        if (act === 'pularctw') { (S.ctwDescartados = S.ctwDescartados || new Set()).add(S.vinculo.c.id); return proximoCtw(); }
        if (act === 'emfaltatodos') {
            if (!S.confirmaTodos) { S.confirmaTodos = true; return proximoCtw(); }
            S.confirmaTodos = false; b.disabled = true;
            const fila = ctwSemPdf(), agora = Date.now(), upd = {};
            fila.forEach(c => { const v = { nome: c.nome, quando: agora, ate: agora + DIAS_EM_FALTA * 86400000 }; upd[`${BASE}/ignoradosCtw/${c.id}`] = v; APR.ignoradosCtw[c.id] = v; });
            if (Object.keys(upd).length) await update(ref(getDb()), upd);
            return proximoCtw();
        }
        if (act === 'emfalta') { await marcarCtw(S.vinculo.c, DIAS_EM_FALTA); return proximoCtw(); }
        if (act === 'vincular') {
            const { c, sel: r } = S.vinculo;
            const para = r.valor, de = c.valor;
            const item = { id: c.id, c, de, para, origem: 'vinculo' };
            const atual = valorCtw((window.products || []).find(p => p.id === c.id) || { valor: de });
            if (!igual(atual, de)) throw new Error('Esse preço foi alterado por outra pessoa agora. Volte e tente de novo.');
            b.disabled = true;
            await gravar(!igual(de, para) && para > 0 ? [item] : [], [{ r, c }], [], S.arquivo, 'vinculo');
            S.cl.reivindicado.set(c.id, r);
            (S.vinculados = S.vinculados || new Set()).add(r.i);
            APR.aliases[chaveNome(r.an)] = { pid: c.id };
            if (!igual(de, para) && para > 0) { c.valor = para; S.aplicados.push(item); }
            S.novosAliases.push({ r, c });
            return proximoCtw();
        }
    } catch (err) {
        if (b) b.disabled = false;
        const c = overlay && overlay.querySelector('#psCorpo');
        if (c) c.insertAdjacentHTML('afterbegin', `<div class="ps-msg ps-erro">${esc(err.message)}</div>`);
    }
}

// ── Conferir catálogo do WhatsApp (prints) ──────────────────────
const CAT_MAX_PX = 1600;
const CAT_MAX_PRINTS = 10;
const CAT_PROMPT = 'Estas imagens são capturas de tela do CATÁLOGO do WhatsApp Business de uma loja de celulares. ' +
    'Leia TODOS os produtos visíveis, com o nome exatamente como aparece e o preço exatamente como escrito. ' +
    'Responda SOMENTE com JSON no formato {"itens":[{"nome":"...","preco":"R$ 1.529,00"}]}. ' +
    'Regras: não invente nem complete nomes; se o mesmo produto aparece em mais de uma imagem (a rolagem repete itens), liste UMA vez; ' +
    'ignore produtos sem preço e textos da interface do WhatsApp.';
let CAT = null;     // { itens, extra, certos, errados, perguntas, semPar, ignorados, feitos:Set, fila }

function catExtra() {
    try {
        const salvo = localStorage.getItem('ctwCatExtra');
        if (salvo !== null && salvo !== '' && isFinite(Number(salvo))) return Number(salvo);
        const e = Number((JSON.parse(localStorage.getItem('ctwAvistaCfg') || '{}') || {}).extra);
        return e > 0 ? e : 30;
    } catch (e) { return 30; }
}

function numero(txt) {
    let t = String(txt == null ? '' : txt).replace(/R\$|\s/g, '');
    if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
    else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
    const n = parseFloat(t);
    return isFinite(n) ? n : 0;
}

function imagemBase64(arq) {
    return new Promise((resolve, reject) => {
        const img = new Image(), url = URL.createObjectURL(arq);
        img.onload = () => {
            URL.revokeObjectURL(url);
            const k = Math.min(1, CAT_MAX_PX / Math.max(img.width, img.height));
            const c = document.createElement('canvas');
            c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
            c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
            resolve(c.toDataURL('image/jpeg', 0.85));
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Não consegui abrir a imagem ' + arq.name)); };
        img.src = url;
    });
}

function interpretarResposta(txt) {
    const i = txt.indexOf('{'), j = txt.lastIndexOf('}');
    if (i < 0 || j <= i) throw new Error('A IA não devolveu a lista de produtos. Tente de novo (prints mais nítidos ajudam).');
    let obj; try { obj = JSON.parse(txt.slice(i, j + 1)); } catch (e) { throw new Error('Não consegui entender a resposta da IA. Tente de novo.'); }
    const vistos = new Set(), itens = [];
    (Array.isArray(obj.itens) ? obj.itens : []).forEach(x => {
        const nome = String((x && x.nome) || '').replace(/\s+/g, ' ').trim(), preco = numero(x && x.preco);
        const k = analisar(nome).key + '|' + preco;
        if (!nome || preco <= 0 || vistos.has(k)) return;
        vistos.add(k); itens.push({ nome, preco, an: analisar(nome), colecao: colecaoDe(nome, '') });
    });
    return itens;
}

function classificarCat(itens, produtos, extra) {
    const ctw = produtos.map(p => ({ p, id: p.id, nome: p.nome || '', valor: valorCtw(p), an: analisar(p.nome || '') }));
    const porId = new Map(ctw.map(c => [c.id, c]));
    const porKey = new Map();
    ctw.forEach(c => { if (!porKey.has(c.an.key)) porKey.set(c.an.key, []); porKey.get(c.an.key).push(c); });
    const out = { certos: [], errados: [], perguntas: [], semPar: [], ignorados: [] };
    itens.forEach((it, i) => {
        it.i = i;
        if (APR.catIgnorados[chaveNome(it.an)]) { out.ignorados.push(it); return; }
        const al = APR.catAliases[chaveNome(it.an)];
        let c = al && porId.has(al.pid) && al.spec === assinatura(it.an) ? porId.get(al.pid) : null;
        if (!c) { const iguais = porKey.get(it.an.key) || []; if (iguais.length === 1) c = iguais[0]; }
        if (c) return out[igual(it.preco, c.valor + extra) ? 'certos' : 'errados'].push({ it, c });
        const cands = candidatos(it, ctw, new Map(), LIMIAR_PERGUNTA);
        (cands.length ? out.perguntas : out.semPar).push(it);
    });
    return { ...out, ctw };
}

async function lerPrints(arquivos) {
    await window.ctwCarregarModulo('creditoscan');
    if (typeof window.ctwIAVisao !== 'function') throw new Error('A leitura por IA não está disponível agora. Abra o CreditoScan uma vez e tente de novo.');
    const content = [];
    for (const f of arquivos) content.push({ type: 'image_url', image_url: { url: await imagemBase64(f) } });
    content.push({ type: 'text', text: CAT_PROMPT });
    return interpretarResposta(await window.ctwIAVisao([{ role: 'user', content }]));
}

// Compara a lista lida (prints ou arquivo) com o CTW e abre o relatório
// Guarda o catálogo lido (produto do CTW → nome e preço no catálogo): é daí que sai o aviso de esgotado.
// ZIP/CSV é exato e substitui tudo; prints podem ser parciais e só acrescentam/atualizam.
async function guardarCatalogo(pares, origem, duv) {
    const db = getDb(), upd = {}, agora = Date.now(), R = raiz(), conta = APR.contas[CONTA];
    const itens = {};
    pares.forEach(({ it, c }) => { itens[c.id] = { n: it.nome, p: it.preco }; });
    if (origem === 'zip') {
        upd[`${R}/catalogo`] = { atualizado: agora, origem, itens, duv: duv || null };
        Object.entries(conta.esg || {}).forEach(([pid, e]) => {            // saiu do catálogo e ninguém desativou: pendência não faz mais sentido
            if (!itens[pid] && (e.estado === 'desativar' || e.estado === 'ainda')) upd[`${R}/esg/${pid}`] = null;
        });
    } else {
        Object.entries(itens).forEach(([pid, v]) => { upd[`${R}/catalogo/itens/${pid}`] = v; });
        upd[`${R}/catalogo/atualizado`] = agora; upd[`${R}/catalogo/origem`] = (conta.catalogo && conta.catalogo.origem) || origem;
    }
    Object.entries(conta.esg || {}).forEach(([pid, e]) => { if (e.estado === 'adicionar' && itens[pid]) upd[`${R}/esg/${pid}`] = null; });   // já entrou no catálogo
    await update(ref(db), upd);
    conta.catalogo = origem === 'zip' ? { atualizado: agora, origem, itens, duv: duv || null } : { atualizado: agora, origem: (conta.catalogo && conta.catalogo.origem) || origem, itens: { ...((conta.catalogo && conta.catalogo.itens) || {}), ...itens } };
    Object.entries(upd).forEach(([k, v]) => { if (v === null && k.includes('/esg/')) delete conta.esg[k.split('/').pop()]; });
    APR.catalogo = conta.catalogo;
}

async function concluirCatalogo(itens, extra, exato, silencioso) {
    const produtos = (window.products || []).filter(p => p && p.id);
    if (!produtos.length) throw new Error('O CTW ainda não carregou os produtos. Aguarde alguns segundos e tente de novo.');
    await carregarAprendizado();
    CAT = { extra, itens, exato: !!exato, feitos: new Set(), ...classificarCat(itens, produtos, extra) };
    CAT.fila = CAT.perguntas.slice();
    const fx = (await get(ref(getDb(), raiz() + '/fixos'))).val() || {};
    CAT.fixos = [];      // preço errado de propósito (e o CTW não mudou desde então): não é para corrigir
    CAT.errados = CAT.errados.filter(x => { if (fixoAtivo(fx[x.c.id], x)) { CAT.fixos.push(x); return false; } return true; });
    if (exato) await zapAlinhar(CAT.certos.concat(CAT.errados, CAT.fixos), extra).catch(e => console.warn('[zap]', e.message));   // arquivo exato: a lista "Alterar no WhatsApp" passa a refletir o catálogo
    const duv = {};      // produtos do CTW que podem ser um item do catálogo ainda sem resposta: não dá para dizer que "faltam"
    CAT.perguntas.forEach(it => candidatos(it, CAT.ctw, new Map(), LIMIAR_PERGUNTA).forEach(x => { duv[x.c.id] = 1; }));
    await guardarCatalogo(CAT.certos.concat(CAT.errados, CAT.fixos), exato ? 'zip' : 'prints', duv).catch(e => console.warn('[catálogo]', e.message));
    if (!silencioso) fimCatalogo();
}

function extraDoCampo() {
    const campo = overlay && overlay.querySelector('#psCatExtra');
    if (campo) { try { localStorage.setItem('ctwCatExtra', String(numero(campo.value))); } catch (x) {} }
    return catExtra();
}

async function aoEscolherPrints(lista) {
    const arquivos = Array.from(lista || []);
    if (!arquivos.length) return;
    try {
        if (arquivos.length > CAT_MAX_PRINTS) throw new Error(`Escolha até ${CAT_MAX_PRINTS} prints por vez.`);
        const extra = extraDoCampo();
        tela(`<div class="ps-msg">Lendo ${arquivos.length} print(s) com a IA… pode levar cerca de 1 minuto.</div>`);
        const itens = await lerPrints(arquivos);
        if (!itens.length) throw new Error('Não encontrei produtos com preço nos prints. Eles mostram a lista do catálogo?');
        await concluirCatalogo(itens, extra);
    } catch (e) {
        tela(`<div class="ps-msg ps-erro">${esc(e.message)}</div><button type="button" class="ps-btn" data-act="inicio">Voltar</button>`);
    }
}

// ── Arquivo exportado do catálogo (ZIP ou CSV da extensão): leitura exata, sem IA ──
function lerCsv(txt) {
    const linhas = []; let campo = '', lin = [], aspas = false;
    for (let i = 0; i < txt.length; i++) {
        const ch = txt[i];
        if (aspas) { if (ch === '"') { if (txt[i + 1] === '"') { campo += '"'; i++; } else aspas = false; } else campo += ch; }
        else if (ch === '"') aspas = true;
        else if (ch === ',') { lin.push(campo); campo = ''; }
        else if (ch === '\n' || ch === '\r') { if (ch === '\r' && txt[i + 1] === '\n') i++; lin.push(campo); campo = ''; linhas.push(lin); lin = []; }
        else campo += ch;
    }
    if (campo !== '' || lin.length) { lin.push(campo); linhas.push(lin); }
    return linhas;
}

// Grupos do relatório. O arquivo exportado só traz a coleção de alguns produtos, então o grupo sai do nome
// (ordem pedida: Poco, Redmi/Xiaomi, Samsung…); o que não casar usa a coleção do catálogo, se houver.
const GRUPOS = [
    [/\bpoco\b/i, 'Xiaomi Poco'],
    [/redmi|xiaomi|\bmi\s?\d/i, 'Xiaomi Redmi / Mi'],
    [/samsung|galaxy/i, 'Samsung'],
    [/motorola|\bmoto\b/i, 'Motorola'],
    [/iphone|apple|ipad|airpods|macbook/i, 'Apple'],
    [/realme|honor|tecno|oppo|infinix|vivo\b/i, 'Realme / Honor / Tecno / Oppo'],
    [/notebook|tablet|vivobook|nitro|ideapad|macbook/i, 'Notebooks e tablets'],
    [/smartwatch|watch|haylou|rel[oó]gio|band\b/i, 'Smartwatch'],
    [/\btv\b|smart\s?tv|polegadas|projetor/i, 'TVs'],
    [/fone|buds|airdots|jbl|caixa de som|bombox|boombox|aiwa|alexa|headset|\bqcy\b/i, 'Áudio'],
    [/carregador|cabo|capa|pel[ií]cula|suporte|caneta|adaptador|fonte\b/i, 'Carregadores e variedades']
];
function colecaoDe(nome, colecaoCatalogo) {
    const g = GRUPOS.find(([re]) => re.test(nome));
    if (g) return g[1];
    const lista = String(colecaoCatalogo || '').split('|').map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
    return lista.find(x => !/promo[cç]/i.test(x)) || 'Outros';
}
const ordemGrupo = g => { const i = GRUPOS.findIndex(x => x[1] === g); return i < 0 ? 99 : i; };

function itensDoCsv(txt) {
    const linhas = lerCsv(txt.replace(/^\uFEFF/, '')).filter(l => l.some(c => c !== ''));
    const cab = (linhas.shift() || []).map(h => h.trim().toLowerCase());
    const iT = cab.indexOf('title'), iP = cab.indexOf('price'), iPT = cab.indexOf('price_text'), iC = cab.indexOf('collections');
    if (iT < 0 || (iP < 0 && iPT < 0)) throw new Error('Esse arquivo não parece o catálogo exportado (faltam as colunas title e price).');
    const itens = [];
    linhas.forEach(l => {
        const nome = String(l[iT] || '').replace(/\s+/g, ' ').trim();
        // Em promoção o preço vem vazio e o texto traz "R$ atual R$ antigo": vale o primeiro valor
        const valores = (String(l[iPT] || '').match(/[\d.]+,\d{2}/g) || []).map(numero);
        const preco = (iP >= 0 && numero(l[iP]) > 0) ? numero(l[iP]) : (valores[0] || 0);
        if (!nome || preco <= 0) return;
        itens.push({ nome, preco, an: analisar(nome), de: valores.length > 1 ? valores[1] : 0, colecao: colecaoDe(nome, iC >= 0 ? l[iC] : '') });
    });
    return itens;
}

async function lerZip(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf);
    let fim = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { fim = i; break; }
    if (fim < 0) throw new Error('Não consegui abrir o ZIP.');
    let pos = dv.getUint32(fim + 16, true);
    for (let n = dv.getUint16(fim + 10, true); n > 0; n--) {
        if (dv.getUint32(pos, true) !== 0x02014b50) break;
        const metodo = dv.getUint16(pos + 10, true), tam = dv.getUint32(pos + 20, true), nl = dv.getUint16(pos + 28, true), el = dv.getUint16(pos + 30, true), cl = dv.getUint16(pos + 32, true), loc = dv.getUint32(pos + 42, true);
        const nome = new TextDecoder().decode(u8.subarray(pos + 46, pos + 46 + nl));
        if (/(^|\/)items\.csv$/i.test(nome)) {
            const ini = loc + 30 + dv.getUint16(loc + 26, true) + dv.getUint16(loc + 28, true), dados = u8.subarray(ini, ini + tam);
            const pasta = nome.includes('/') ? nome.slice(0, nome.indexOf('/')) : '';
            if (metodo === 0) return { texto: new TextDecoder().decode(dados), pasta };
            if (metodo !== 8 || typeof DecompressionStream === 'undefined') throw new Error('Esse navegador não abre este ZIP. Extraia o items.csv e escolha ele.');
            const fluxo = new Blob([dados]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
            return { texto: new TextDecoder().decode(await new Response(fluxo).arrayBuffer()), pasta };
        }
        pos += 46 + nl + el + cl;
    }
    throw new Error('Não achei o arquivo items.csv dentro do ZIP.');
}

async function importarCatalogo(texto, silencioso) {
    const itens = itensDoCsv(texto);
    if (!itens.length) throw new Error('Não encontrei produtos com preço nesse arquivo.');
    await concluirCatalogo(itens, catExtra(), true, silencioso);
}

// Depois de ler um catálogo sem PDF: perguntas de nome duvidoso (se houver) ou direto para a lista
function fimCatalogo() { return CAT && CAT.fila.length ? telaCatPergunta() : telaZap(); }
// Fim das perguntas de nome duvidoso: volta ao resultado do PDF (se houver) ou vai para a lista do WhatsApp
function catFim() { return S && S.aplicados ? telaRelatorio() : telaZap(); }

function telaCatPergunta() {
    const c = CAT, it = c.fila[0];
    if (!it) return catFim();
    TELA = 'catperg'; titulo('É este produto?');
    const cands = candidatos(it, c.ctw, new Map(), LIMIAR_PERGUNTA);
    tela(`
      <div class="ps-prog">Nome duvidoso · faltam ${c.fila.length}</div>
      <div class="ps-card"><div class="ps-cap">No catálogo</div><div class="ps-nome">${esc(it.nome)}</div><div class="ps-valor">${brl(it.preco)}</div></div>
      <div class="ps-cap">É qual produto do CTW?</div>
      ${cands.map(x => `<button type="button" class="ps-cand" data-act="catmesmo" data-id="${esc(x.c.id)}">
          <span class="ps-nome">${esc(x.c.nome)}</span><span class="ps-sub">CTW ${brl(x.c.valor)} → catálogo deveria ser ${brl(x.c.valor + c.extra)}</span>
          ${x.d.length ? `<span class="ps-chips">${x.d.map(d => chip(d.t, d.forte)).join('')}</span>` : ''}</button>`).join('')}
      <button type="button" class="ps-btn ps-prim" data-act="catdepois">Pular por agora</button>
      <button type="button" class="ps-btn" data-act="catnao">Não é do CTW (não perguntar mais)</button>
      <button type="button" class="ps-btn ps-suave" data-act="catfim">Parar por aqui</button>`);
}

async function catResponder(act, id) {
    const c = CAT, it = c.fila.shift();
    if (!it) return catFim();
    if (act === 'catmesmo') {
        const ct = c.ctw.find(x => x.id === id);
        if (!ct) { c.fila.unshift(it); return telaCatPergunta(); }
        await update(ref(getDb()), { [`${BASE}/catAliases/${chaveNome(it.an)}`]: { pid: ct.id, spec: assinatura(it.an), n: it.nome } });
        APR.catAliases[chaveNome(it.an)] = { pid: ct.id, spec: assinatura(it.an), n: it.nome };
        (igual(it.preco, ct.valor + c.extra) ? c.certos : c.errados).push({ it, c: ct });
        if (c.exato) await zapAlinhar([{ it, c: ct }], c.extra).catch(e => console.warn('[zap]', e.message));
        await guardarCatalogo([{ it, c: ct }], 'prints').catch(e => console.warn('[catálogo]', e.message));   // acrescenta ao guardado, sem apagar o resto
    } else if (act === 'catnao') {
        await update(ref(getDb()), { [`${BASE}/catIgnorados/${chaveNome(it.an)}`]: true });
        APR.catIgnorados[chaveNome(it.an)] = true; c.ignorados.push(it);
    } else c.semPar.push(it);   // "decidir depois": não grava; volta a perguntar na próxima conferência
    return telaCatPergunta();
}

// ── Fazer no WhatsApp (só perfil Dev) ───────────────────────────
// Cada mudança de preço no CTW vira uma pendência (app.js: ctwZapCalcular). Sai quando você toca em "Já fiz"
// ou quando o ZIP do catálogo mostra que o preço já está certo.
const tempoAtras = t => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 60 ? `há ${m} min` : m < 1440 ? `há ${Math.round(m / 60)} h` : `há ${Math.round(m / 1440)} dia(s)`; };
let S_zapAba = 'preco';

async function telaZap(aba) {
    const reabre = TELA === 'zap', corpo0 = overlay && overlay.querySelector('#psCorpo'), rolagem = reabre && corpo0 ? corpo0.scrollTop : 0;
    TELA = 'zap'; titulo('Fazer no WhatsApp');
    if (!reabre) tela('<div class="ps-msg">Carregando…</div>');
    try { await carregarAprendizado(); }
    catch (e) { return tela(`<div class="ps-msg ps-erro">Não consegui acessar o banco de dados (${esc(e.message)}).</div>`); }
    if (!overlay || TELA !== 'zap') return;             // fechou ou mudou de tela enquanto carregava
    const c = APR.contas[CONTA], p = pend(CONTA), extra = catExtra(), agora = Date.now();
    if (!aba) aba = p.preco ? 'preco' : p.desativar ? 'desativar' : p.reativar ? 'reativar' : p.adicionar ? 'adicionar' : 'preco';
    S_zapAba = aba;
    const esg = Object.entries(c.esg || {}).map(([id, e]) => ({ id, ...e }));
    const precosTodos = Object.entries(c.zap || {}).map(([id, z]) => ({ id, ...z }));
    const mudaPreco = new Map(precosTodos.map(z => [z.id, z]));
    const precos = precosTodos.filter(z => !(c.esg && c.esg[z.id] && c.esg[z.id].estado === 'reativar'));   // esses vão junto com a reativação
    const desativar = esg.filter(e => e.estado === 'desativar'), reativar = esg.filter(e => e.estado === 'reativar'), adicionar = esg.filter(e => e.estado === 'adicionar');
    const sobe = z => z.para > z.de;           // preço do CTW subiu: o catálogo está mais barato que deveria
    const agrupar = (lista, nomeDe, ordenar) => {
        const g = new Map();
        lista.forEach(z => { const k = colecaoDe(nomeDe(z) || '', ''); if (!g.has(k)) g.set(k, []); g.get(k).push(z); });
        g.forEach(l => l.sort(ordenar));
        return [...g].sort((x, y) => ordemGrupo(x[0]) - ordemGrupo(y[0]));
    };
    const cab = (g, l) => `<div class="ps-cap ps-esp">${esc(g)} · ${l.length}</div>`;
    const botoes = (acao, rotulo, id, menu) => `<div class="ps-lbtns"><button type="button" class="ps-ja" data-act="${acao}" data-id="${esc(id)}">${rotulo}</button>${menu ? '<button type="button" class="ps-mais" data-act="mais" aria-label="Mais opções">⋯</button>' : ''}</div>${menu ? `<div class="ps-menu" hidden>${menu}</div>` : ''}`;
    const cartaoPreco = z => `
        <div class="ps-lc${sobe(z) ? ' ps-lc-urg' : ''}">
          ${sobe(z) ? '<span class="ps-tag-urg">MAIS BARATO QUE DEVERIA</span>' : ''}
          <div class="ps-nome">${esc(z.nome)}</div>
          <div class="ps-sub2">Está ${brl(z.de + extra)} → mude para <b>${brl(z.para + extra)}</b></div>
          ${sobe(z) ? '' : '<div class="ps-sub">Preço desceu · sem pressa</div>'}
          <div class="ps-sub">${z.quando ? tempoAtras(z.quando) : ''}${z.usuario ? ' · ' + esc(z.usuario) : ''}</div>
          ${botoes('zapok', 'Já fiz', z.id, `<button type="button" class="ps-btn" data-act="zapfixo" data-id="${esc(z.id)}">Manter assim</button><div class="ps-sub">Use quando o preço do catálogo está diferente de propósito. O app só avisa de novo se o CTW mudar.</div>`)}
        </div>`;
    // Preço para reativar = valor ATUAL do produto no CTW + extra à vista (o preço guardado no catálogo é de quando foi desativado e pode estar velho)
    const precoReativar = id => { const pv = produtoVivo(id), v = pv ? valorCtw(pv) : NaN; return v > 0 ? brl(v + extra) : ''; };
    const cartaoEsg = e => { const zp = e.estado === 'reativar' ? mudaPreco.get(e.id) : null; return `
        <div class="ps-lc">
          ${zp ? '<span class="ps-tag-urg">MUDAR PREÇO E REATIVAR</span>' : ''}
          <div class="ps-nome">${esc(e.nome)}</div>
          <div class="ps-sub2">${e.estado === 'reativar' ? `Voltou no Stock 2.0: reative no catálogo${precoReativar(e.id) ? ` por <b>${precoReativar(e.id)}</b>` : ''}${zp ? ` · o preço também mudou (era ${brl(zp.de + extra)})` : ''}` : e.estado === 'adicionar' ? `Tem estoque e não está no catálogo · cadastre por <b>${brl(e.preco)}</b>` : `Sem estoque · está no catálogo por ${brl(e.preco)}`}</div>
          <div class="ps-sub">${tempoAtras(e.desde || agora)}</div>
          ${e.estado === 'reativar' ? botoes('esgreativei', 'Já reativei', e.id)
            : e.estado === 'adicionar' ? botoes('esgadicionei', 'Já adicionei', e.id, `<button type="button" class="ps-btn" data-act="esgnaovou" data-id="${esc(e.id)}">Não vou colocar no WhatsApp</button><div class="ps-sub">Vale para todas as contas. O app para de cobrar este produto (dá para voltar em Avançado).</div>`)
            : botoes('esgdesativei', 'Já desativei', e.id, `<button type="button" class="ps-btn" data-act="esgainda" data-id="${esc(e.id)}">Ainda tem estoque</button><div class="ps-sub">Não avisa de novo por ${DIAS_AINDA_TEM} dias.</div>`)}
        </div>`; };
    const abas = [['preco', 'Preço', precos.length], ['desativar', 'Desativar', desativar.length], ['reativar', 'Reativar', reativar.length], ['adicionar', 'Adicionar', adicionar.length]];
    let corpo;
    if (aba === 'preco') corpo = precos.length ? agrupar(precos, z => z.nome, (a, b) => sobe(b) - sobe(a) || (b.quando || 0) - (a.quando || 0)).map(([g, l]) => cab(g, l) + l.map(cartaoPreco).join('')).join('') : '<div class="ps-msg">Nenhum preço para corrigir. 🎉</div>';
    else {
        const lista = aba === 'desativar' ? desativar : aba === 'reativar' ? reativar : adicionar;
        const intro = { desativar: 'Estão no catálogo do WhatsApp e não vieram no PDF do Stock 2.0. No CTW eles continuam normais.', reativar: 'Estavam desativados no WhatsApp e voltaram no Stock 2.0.', adicionar: 'Estão no PDF de hoje (com estoque) e no CTW, mas não no catálogo desta conta. O preço já inclui o extra à vista.' }[aba];
        const vazio = { desativar: 'Nada para desativar.', reativar: 'Nada para reativar.', adicionar: c.catalogo && c.catalogo.origem === 'zip' ? 'Nada para adicionar.' : 'Esta conta precisa de um ZIP do catálogo para saber o que falta.' }[aba];
        corpo = `<div class="ps-sub">${intro}</div>`
            + (lista.length ? agrupar(lista, e => e.nome, (a, b) => (b.desde || 0) - (a.desde || 0)).map(([g, l]) => cab(g, l) + l.map(cartaoEsg).join('')).join('') : `<div class="ps-msg">${vazio} 🎉</div>`);
    }
    const aviso = !c.catalogo ? `<div class="ps-aviso-card"><b>${esc(c.nome)} ainda não tem catálogo</b><span>Sem o ZIP, essa conta não recebe aviso de esgotado.</span></div>`
        : catAntigo(c.catalogo) ? `<div class="ps-aviso-card"><b>Catálogo de ${esc(c.nome)} ${idadeTxt(c.catalogo).replace('de há', 'com')}</b><span>Envie um ZIP novo para os avisos ficarem confiáveis.</span></div>` : '';
    tela(`
      ${Object.keys(APR.contas).length > 1 ? chipsContas(true) : ''}
      <div class="ps-abas">${abas.map(([k, nome, n]) => `<button type="button" class="${k === aba ? 'on' : ''}" data-act="zapaba" data-aba="${k}">${nome} ${n}</button>`).join('')}</div>
      ${aviso}${corpo}
      <button type="button" class="ps-btn ps-suave" data-act="enviar">Enviar PDF ou ZIP novo</button>`);
    const novo = overlay.querySelector('#psCorpo'); if (novo && rolagem) novo.scrollTop = rolagem;
}

async function zapRemover(id) { await update(ref(getDb()), { [`${raiz()}/zap/${id}`]: null }); }

// Alinha a lista com o que o ZIP mostrou: preço certo sai; preço errado entra (catálogo atual = preço lido − extra)
// Exceção "manter assim": vale enquanto o valor do CTW e o preço do catálogo continuam os mesmos de quando você decidiu
const fixoAtivo = (f, x) => !!f && Math.abs(Number(f.ctw) - x.c.valor) < 0.005 && Math.abs(Number(f.preco) - x.it.preco) < 0.005;

async function zapAlinhar(pares, extra) {
    const db = getDb();
    const atual = (await get(ref(db, raiz() + '/zap'))).val() || {};
    const fixos = (await get(ref(db, raiz() + '/fixos'))).val() || {};
    const upd = {}; let total = Object.keys(atual).length;
    pares.forEach(({ it, c }) => {
        const f = fixos[c.id];
        if (f) {
            if (fixoAtivo(f, { it, c })) { if (atual[c.id]) { upd[`${raiz()}/zap/${c.id}`] = null; total--; } return; }
            upd[`${raiz()}/fixos/${c.id}`] = null;       // CTW ou catálogo mudaram: a exceção caiu
        }
        if (igual(it.preco, c.valor + extra)) { if (atual[c.id]) { upd[`${raiz()}/zap/${c.id}`] = null; total--; } return; }
        if (!atual[c.id]) { if (total >= 200) return; total++; }
        upd[`${raiz()}/zap/${c.id}`] = { nome: c.nome, de: Math.round((it.preco - extra) * 100) / 100, para: c.valor, quando: Date.now(), usuario: usuario(), origem: 'zip' };
    });
    if (Object.keys(upd).length) await update(ref(db), upd);
}

// ── Entrada ─────────────────────────────────────────────────────
async function abrir(opcoes) {
    if (!(window.ctwEhDev && window.ctwEhDev())) return;
    if (!getDb()) { if (window.showCustomModal) window.showCustomModal({ message: 'O banco de dados ainda está conectando. Tente de novo em alguns segundos.' }); return; }
    abrirOverlay();
    const inicio = telaInicio();
    if (opcoes && opcoes.enviar) {                      // vindo do Estoque: já na tela de enviar o PDF (depois do início carregar, senão ele sobrescreve)
        await inicio;
        if (overlay && !overlay.querySelector('.ps-erro')) telaEnviar();
    }
}

export { abrir };
