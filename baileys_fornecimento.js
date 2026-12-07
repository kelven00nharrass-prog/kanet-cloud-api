/**
 * ==============================================================================
 * KA-NET CLOUD WHATSAPP ENGINE — FORNECIMENTO (SESSÃO SECUNDÁRIA BAILEYS)
 * ==============================================================================
 * Atendimento dedicado e exclusivo para venda de megas/dados no atacado (Fornecimento),
 * parceiros e grandes revendedores.
 */

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const http = require('http');

let sock = null;
let currentQrBase64 = null;
const pendingCombinedForn = new Map(); // senderJid -> { txns: [], valorTotal: 0, multiDest: null, singlePhone: null, updatedAt }
const WALLET_PATH = path.join(__dirname, 'carteira_fornecimento.json');
const carteiraFornecimento = new Map(); // walletKey -> { saldo: number, updatedAt: number }

function carregarCarteiras() {
    try {
        if (fs.existsSync(WALLET_PATH)) {
            const raw = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'));
            if (raw && typeof raw === 'object') {
                for (const [k, v] of Object.entries(raw)) {
                    if (v && Number(v.saldo) > 0) {
                        carteiraFornecimento.set(k, { saldo: Number(v.saldo), updatedAt: Number(v.updatedAt) || Date.now() });
                    }
                }
            }
        }
    } catch (e) {
        console.warn('⚠️ [FORNECIMENTO CARTEIRA] Erro ao carregar:', e.message);
    }
}
function salvarCarteiras() {
    try {
        const obj = {};
        for (const [k, v] of carteiraFornecimento.entries()) {
            if (v && Number(v.saldo) > 0) obj[k] = v;
        }
        fs.writeFileSync(WALLET_PATH, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.warn('⚠️ [FORNECIMENTO CARTEIRA] Erro ao salvar:', e.message);
    }
}
carregarCarteiras();

function getWalletKey(senderJid) {
    return String(senderJid || '').split('@')[0].split(':')[0].trim();
}
function getWalletBalance(senderJid) {
    const rec = carteiraFornecimento.get(getWalletKey(senderJid));
    return rec ? Math.round(Number(rec.saldo || 0) * 100) / 100 : 0;
}
function creditWallet(senderJid, amount) {
    const key = getWalletKey(senderJid);
    const cur = getWalletBalance(senderJid);
    const next = Math.round((cur + Number(amount || 0)) * 100) / 100;
    carteiraFornecimento.set(key, { saldo: next, updatedAt: Date.now() });
    salvarCarteiras();
    return next;
}
function debitWallet(senderJid, amount) {
    const key = getWalletKey(senderJid);
    const cur = getWalletBalance(senderJid);
    const next = Math.max(0, Math.round((cur - Number(amount || 0)) * 100) / 100);
    if (next <= 0) carteiraFornecimento.delete(key);
    else carteiraFornecimento.set(key, { saldo: next, updatedAt: Date.now() });
    salvarCarteiras();
    return next;
}
let connectionStatus = 'connecting';
let connectedUser = null;
let orderDispatchCallback = null;
let firestoreDbInstance = null;
let isConnecting = false;
let reconnectAttempts = 0;

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys_fornecimento');
if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
}

// Configurações
const BOT_CONFIG_PATH = path.join(__dirname, 'bot_config.js');
let DYN_CFG = {};
try {
    if (fs.existsSync(BOT_CONFIG_PATH)) {
        DYN_CFG = require(BOT_CONFIG_PATH);
    }
} catch (e) {
    console.warn('⚠️ [FORNECIMENTO] Erro ao carregar bot_config.js:', e.message);
}

const recentLogs = [];
function addLog(msg) {
    const entry = `[${new Date().toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo' })}] ${msg}`;
    console.log(entry);
    recentLogs.unshift(entry);
    if (recentLogs.length > 50) recentLogs.pop();
}

// Backup para Firestore se disponível
let backupDebounceTimer = null;
function backupAuthToFirestore(db) {
    if (!db || !fs.existsSync(AUTH_DIR)) return;
    if (backupDebounceTimer) clearTimeout(backupDebounceTimer);
    backupDebounceTimer = setTimeout(async () => {
        try {
            const files = fs.readdirSync(AUTH_DIR);
            let batch = db.batch();
            let count = 0;
            for (const file of files) {
                const filePath = path.join(AUTH_DIR, file);
                if (fs.statSync(filePath).isFile()) {
                    const content = fs.readFileSync(filePath, 'utf8');
                    batch.set(db.collection('whatsapp_fornecimento_auth').doc(encodeURIComponent(file)), {
                        content,
                        updatedAt: new Date().toISOString()
                    });
                    count++;
                }
            }
            if (count > 0) {
                await batch.commit();
                console.log(`☁️ [FORNECIMENTO FIRESTORE] Backup de ${count} ficheiros de autenticação concluído.`);
            }
        } catch (e) {
            console.warn('⚠️ [FORNECIMENTO FIRESTORE] Falha no backup:', e.message);
        }
    }, 5000);
}

async function restoreAuthFromFirestore(db) {
    if (!db) return;
    try {
        const snap = await db.collection('whatsapp_fornecimento_auth').get();
        if (!snap.empty) {
            console.log(`☁️ [FORNECIMENTO FIRESTORE] Restaurando ${snap.docs.length} ficheiros de sessão...`);
            for (const doc of snap.docs) {
                const fileName = decodeURIComponent(doc.id);
                const filePath = path.join(AUTH_DIR, fileName);
                fs.writeFileSync(filePath, doc.data().content, 'utf8');
            }
        }
    } catch (e) {
        console.warn('⚠️ [FORNECIMENTO FIRESTORE] Falha ao restaurar sessão:', e.message);
    }
}

function loadLiveBotConfig() {
    try {
        if (fs.existsSync(BOT_CONFIG_PATH)) {
            delete require.cache[require.resolve(BOT_CONFIG_PATH)];
            DYN_CFG = require(BOT_CONFIG_PATH);
        }
    } catch (e) {
        console.warn('⚠️ [FORNECIMENTO] Erro ao recarregar bot_config.js:', e.message);
    }
    try {
        const mainEngine = require('./baileys_engine');
        if (mainEngine && mainEngine.DYN_CFG) {
            return { ...(DYN_CFG || {}), ...mainEngine.DYN_CFG };
        }
    } catch (_) {}
    return DYN_CFG || {};
}

function readLocalConfig() {
    try {
        const raw = fs.readFileSync(path.join(__dirname, 'local_config.json'), 'utf8').replace(/^\uFEFF/, '');
        return JSON.parse(raw);
    } catch (_) {
        return {};
    }
}

function getFornecimentoConfig() {
    const cfg = loadLiveBotConfig();
    const localCfg = readLocalConfig();

    // Números de pagamento do Fornecimento (com fallback para os números principais da conta)
    const mpesaNum  = cfg.FORNECIMENTO_MPESA_NUMBER  || localCfg.fornecimento_mpesa_number  || process.env.FORNECIMENTO_MPESA_NUMBER || cfg.MPESA_NUMBER  || localCfg.mpesa_number  || process.env.MPESA_NUMBER || '';
    const mpesaName = cfg.FORNECIMENTO_MPESA_NAME    || localCfg.fornecimento_mpesa_name    || process.env.FORNECIMENTO_MPESA_NAME   || cfg.MPESA_NAME    || localCfg.mpesa_name    || process.env.MPESA_NAME   || '';
    const emolaNum  = cfg.FORNECIMENTO_EMOLA_NUMBER  || localCfg.fornecimento_emola_number  || process.env.FORNECIMENTO_EMOLA_NUMBER || cfg.EMOLA_NUMBER  || localCfg.emola_number  || process.env.EMOLA_NUMBER || '';
    const emolaName = cfg.FORNECIMENTO_EMOLA_NAME    || localCfg.fornecimento_emola_name    || process.env.FORNECIMENTO_EMOLA_NAME   || cfg.EMOLA_NAME    || localCfg.emola_name    || process.env.EMOLA_NAME   || '';
    const bimNum    = cfg.FORNECIMENTO_BIM_NUMBER    || localCfg.fornecimento_bim_number    || process.env.FORNECIMENTO_BIM_NUMBER   || cfg.BIM_NUMBER    || localCfg.bim_number    || process.env.BIM_NUMBER   || '';
    const bimName   = cfg.FORNECIMENTO_BIM_NAME      || localCfg.fornecimento_bim_name      || process.env.FORNECIMENTO_BIM_NAME     || cfg.BIM_NAME      || localCfg.bim_name      || process.env.BIM_NAME     || '';
    const sysName   = (localCfg.nome_sistema || cfg.NOME_SISTEMA || 'KA-NET').toUpperCase();

    // Grupos de notificações e erros exclusivos do Fornecimento
    const grupoNotif  = cfg.FORNECIMENTO_GRUPO_NOTIFICACOES || localCfg.fornecimento_grupo_notificacoes || process.env.FORNECIMENTO_GRUPO_NOTIFICACOES || '';
    const grupoErros  = cfg.FORNECIMENTO_GRUPO_ERROS        || localCfg.fornecimento_grupo_erros        || process.env.FORNECIMENTO_GRUPO_ERROS        || '';

    return { cfg, mpesaNum, mpesaName, emolaNum, emolaName, bimNum, bimName, sysName, grupoNotif, grupoErros };
}

async function getSenderCandidates(msg, senderJid) {
    const rawCandidates = [
        msg?.key?.participantPn,
        msg?.participantPn,
        msg?.key?.participant,
        msg?.participant,
        msg?.key?.remoteJidAlt,
        msg?.key?.remoteJid,
        senderJid
    ].filter(Boolean).map(c => String(c));

    // Tentar resolver @lid para número real via signalRepository.lidMapping do Baileys
    const lidMapper = sock?.signalRepository?.lidMapping;
    if (lidMapper && typeof lidMapper.getPNForLID === 'function') {
        for (const c of [...rawCandidates]) {
            if (c.endsWith('@lid')) {
                try {
                    const pn = await lidMapper.getPNForLID(c);
                    if (pn) rawCandidates.unshift(String(pn));
                } catch (_) {}
            }
        }
    }
    return [...new Set(rawCandidates)];
}

async function isSenderMaster(msg, senderJid) {
    if (msg && msg.key && msg.key.fromMe) return true;

    const localCfg = readLocalConfig();
    const cfg = loadLiveBotConfig();

    const candidates = await getSenderCandidates(msg, senderJid);
    const candidateDigits = candidates
        .map(c => c.split('@')[0].split(':')[0].replace(/\D/g, ''))
        .filter(Boolean);

    if (candidateDigits.length === 0) return false;

    const masterSet = new Set();
    const addSplit = (val) => {
        if (!val) return;
        String(val).split(/[,;]/).forEach(part => {
            const digits = part.replace(/\D/g, '');
            if (digits) masterSet.add(digits);
        });
    };

    addSplit(localCfg.master_number);
    addSplit(cfg.MASTER_NUMBER);
    addSplit(cfg.ADMIN_NUMBER);
    addSplit(process.env.MASTER_NUMBER);
    addSplit(process.env.MASTER_NUMBERS);
    addSplit(process.env.ADMIN_NUMBER);
    if (Array.isArray(cfg.MASTER_NUMBERS)) cfg.MASTER_NUMBERS.forEach(addSplit);
    if (Array.isArray(localCfg.masters)) localCfg.masters.forEach(addSplit);
    if (Array.isArray(cfg.MASTER_LIDS)) cfg.MASTER_LIDS.forEach(addSplit);

    // Integrar números master e LOCAL_CFG em memória do motor principal
    let mainEngine = null;
    try { mainEngine = require('./baileys_engine'); } catch (_) {}
    if (mainEngine) {
        if (mainEngine.LOCAL_CFG) {
            addSplit(mainEngine.LOCAL_CFG.master_number);
            if (Array.isArray(mainEngine.LOCAL_CFG.masters)) mainEngine.LOCAL_CFG.masters.forEach(addSplit);
        }
        if (typeof mainEngine.getMasterNumbers === 'function') {
            try { mainEngine.getMasterNumbers().forEach(addSplit); } catch (_) {}
        }
        if (mainEngine.DYN_CFG) {
            addSplit(mainEngine.DYN_CFG.MASTER_NUMBER);
            if (Array.isArray(mainEngine.DYN_CFG.MASTER_NUMBERS)) mainEngine.DYN_CFG.MASTER_NUMBERS.forEach(addSplit);
            if (Array.isArray(mainEngine.DYN_CFG.MASTER_LIDS)) mainEngine.DYN_CFG.MASTER_LIDS.forEach(addSplit);
        }
    }

    const masters = Array.from(masterSet);
    let matched = false;

    if (mainEngine && typeof mainEngine.isMaster === 'function') {
        matched = candidates.some(c => {
            try { return mainEngine.isMaster(c); } catch (_) { return false; }
        });
    }

    if (!matched) {
        matched = candidateDigits.some(cand => {
            const cand9 = (cand.startsWith('258') && cand.length >= 11) ? cand.substring(3) : cand;
            return masters.some(m => {
                const m9 = (m.startsWith('258') && m.length >= 11) ? m.substring(3) : m;
                return cand === m || cand9 === m9 || cand.endsWith(m9) || m.endsWith(cand9);
            });
        });
    }

    // Se reconheceu como master e veio com @lid, guardar LID em MASTER_LIDS para futuras mensagens
    if (matched && mainEngine && mainEngine.DYN_CFG) {
        let lidAdded = false;
        for (const c of candidates) {
            if (String(c).endsWith('@lid')) {
                const lidClean = String(c).split('@')[0].split(':')[0].replace(/\D/g, '');
                if (lidClean) {
                    if (!Array.isArray(mainEngine.DYN_CFG.MASTER_LIDS)) mainEngine.DYN_CFG.MASTER_LIDS = [];
                    if (!mainEngine.DYN_CFG.MASTER_LIDS.includes(lidClean)) {
                        mainEngine.DYN_CFG.MASTER_LIDS.push(lidClean);
                        lidAdded = true;
                    }
                }
            }
        }
        if (lidAdded && typeof mainEngine.salvarBotConfig === 'function') {
            try { mainEngine.salvarBotConfig(); } catch (_) {}
        }
    }

    if (!matched) {
        addLog(`🚫 [FORNECIMENTO ACESSO NEGADO] Candidatos: [${candidateDigits.join(', ')}] | Masters: [${masters.join(', ')}]`);
    }

    return matched;
}

async function sendAccessDenied(msg, senderJid) {
    const candidates = await getSenderCandidates(msg, senderJid);
    const detected = candidates
        .map(c => c.split('@')[0].split(':')[0].replace(/\D/g, ''))
        .filter(Boolean)[0] || senderJid;
    await sock.sendMessage(senderJid, {
        text: `🚫 *ACESSO NEGADO*\n⚠️ Comando restrito ao Administrador Master.\n\n📱 _ID detetado:_ \`${detected}\``
    }, { quoted: msg });
}

// Faz pedido HTTP ao server.js local sem precisar de axios
function httpLocal(method, urlPath, body = null) {
    return new Promise((resolve, reject) => {
        const port = process.env.PORT || 3000;
        const data = body ? JSON.stringify(body) : null;
        const opts = {
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
            }
        };
        const req = http.request(opts, res => {
            let raw = '';
            res.on('data', c => raw += c);
            res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({}); } });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

function getMenuFornecimento() {
    const { cfg, mpesaNum, mpesaName, emolaNum, emolaName, bimNum, bimName, sysName } = getFornecimentoConfig();

    const tabInternet = (cfg.TABELAS_FORNECIMENTO_INTERNET && Object.keys(cfg.TABELAS_FORNECIMENTO_INTERNET).length > 0)
        ? cfg.TABELAS_FORNECIMENTO_INTERNET
        : {
            '254':  { quantidade_mb: 10240, nome: '10.0 GB Fornecimento' },
            '508':  { quantidade_mb: 20480, nome: '20.0 GB Fornecimento' },
            '762':  { quantidade_mb: 30720, nome: '30.0 GB Fornecimento' },
            '1016': { quantidade_mb: 40960, nome: '40.0 GB Fornecimento' },
            '1270': { quantidade_mb: 51200, nome: '50.0 GB Fornecimento' },
            '1524': { quantidade_mb: 61440, nome: '60.0 GB Fornecimento' },
            '1778': { quantidade_mb: 71680, nome: '70.0 GB Fornecimento' },
            '2032': { quantidade_mb: 81920, nome: '80.0 GB Fornecimento' }
        };

    let internetBlock = '';
    const internetEntries = Object.entries(tabInternet).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [preco, pkg] of internetEntries) {
        const mb = pkg.quantidade_mb || pkg.quantidade || 0;
        const gbLabel = mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
        internetBlock += `│ 🔹 *${gbLabel.padEnd(7)}* ➔ *${preco} MT*\n`;
    }

    const pagBlock = (mpesaNum || emolaNum || bimNum)
        ? `💳 *FORMAS DE PAGAMENTO*\n` +
          (mpesaNum ? `▫️ *M-Pesa:* \`${mpesaNum}\`${mpesaName ? ` (${mpesaName})` : ''}\n` : '') +
          (emolaNum ? `▫️ *e-Mola:* \`${emolaNum}\`${emolaName ? ` (${emolaName})` : ''}\n` : '') +
          (bimNum ? `🏦 *BIM (Millennium BIM):* \`${bimNum}\`${bimName ? ` (${bimName})` : ''}\n⚠️ _Pagamentos via BIM: informe o administrador sobre a transferência._\n` : '') +
          `\n`
        : `⚠️ _Pagamento ainda não configurado. Contacte o administrador._\n\n`;

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
           `  🚀 *${sysName} • FORNECIMENTO INTERNET*\n` +
           `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n` +
           `_Atendimento exclusivo para revendedores (Atacado)_\n\n` +
           `🌐 *PACOTES DE INTERNET (ATACADO)*\n` +
           `╭─────────────────────────────╮\n` +
           `${internetBlock}` +
           `╰─────────────────────────────╯\n\n` +
           `${pagBlock}` +
           `⚡ *COMO COMPRAR*\n` +
           `1️⃣ Transfira o valor exato do pacote.\n` +
           `2️⃣ Envie o comprovativo aqui para ativação automática.\n\n` +
           `💡 _Para saldo/crédito, envie *Saldo*. Para pagamentos, envie *Pagamento*._\n` +
           `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
}

function getMenuSaldoFornecimento() {
    const { cfg, mpesaNum, mpesaName, emolaNum, emolaName, bimNum, bimName, sysName } = getFornecimentoConfig();
    const tabSaldo = cfg.TABELAS_FORNECIMENTO || {};

    let saldoBlock = '';
    const saldoEntries = Object.entries(tabSaldo).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [preco, pkg] of saldoEntries) {
        const qtd = pkg.quantidade_mb || pkg.quantidade || 0;
        saldoBlock += `│ 💵 *${(`${qtd} MT Saldo`).padEnd(13)}* ➔ *${preco} MT*\n`;
    }

    if (!saldoBlock) {
        saldoBlock = `│ ⚠️ _Tabela de saldo ainda não configurada._\n`;
    }

    const pagBlock = (mpesaNum || emolaNum || bimNum)
        ? `💳 *FORMAS DE PAGAMENTO*\n` +
          (mpesaNum ? `▫️ *M-Pesa:* \`${mpesaNum}\`${mpesaName ? ` (${mpesaName})` : ''}\n` : '') +
          (emolaNum ? `▫️ *e-Mola:* \`${emolaNum}\`${emolaName ? ` (${emolaName})` : ''}\n` : '') +
          (bimNum ? `🏦 *BIM (Millennium BIM):* \`${bimNum}\`${bimName ? ` (${bimName})` : ''}\n⚠️ _Pagamentos via BIM: informe o administrador sobre a transferência._\n` : '') +
          `\n`
        : `⚠️ _Pagamento ainda não configurado. Contacte o administrador._\n\n`;

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
           `  💳 *${sysName} • FORNECIMENTO DE SALDO*\n` +
           `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n` +
           `_Transferência de crédito Vodacom para revendedores_\n\n` +
           `💰 *TABELA DE SALDO (CRÉDITO)*\n` +
           `╭─────────────────────────────╮\n` +
           `${saldoBlock}` +
           `╰─────────────────────────────╯\n\n` +
           `${pagBlock}` +
           `⚡ *COMO COMPRAR*\n` +
           `1️⃣ Transfira o valor exato da tabela.\n` +
           `2️⃣ Envie o comprovativo aqui para entrega automática.\n\n` +
           `💡 _Para internet, envie *Tabela*._\n` +
           `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
}

function getPagamentoFornecimento() {
    const { mpesaNum, mpesaName, emolaNum, emolaName, sysName } = getFornecimentoConfig();

    const mpesaBlock = mpesaNum
        ? `📱 *M-PESA*\n▫️ *Número:* \`${mpesaNum}\`\n` + (mpesaName ? `▫️ *Titular:* *${mpesaName}*\n\n` : '\n')
        : `📱 *M-PESA*\n⚠️ _Não configurado_\n\n`;

    const emolaBlock = emolaNum
        ? `📱 *E-MOLA*\n▫️ *Número:* \`${emolaNum}\`\n` + (emolaName ? `▫️ *Titular:* *${emolaName}*\n\n` : '\n')
        : `📱 *E-MOLA*\n⚠️ _Não configurado_\n\n`;

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
           `  💳 *${sysName} • FORMAS DE PAGAMENTO*\n` +
           `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n` +
           `_Contas oficiais para pagamentos de Fornecimento_\n\n` +
           `${mpesaBlock}` +
           `${emolaBlock}` +
           `⚡ *COMO FINALIZAR*\n` +
           `1️⃣ Transfira o valor exato do pacote ou saldo.\n` +
           `2️⃣ Encaminhe o SMS comprovativo para este WhatsApp.\n\n` +
           `💡 _Envie *Tabela* para internet ou *Saldo* para crédito._\n` +
           `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
}

async function startWhatsApp(orderCallback, db = null) {
    if (db) firestoreDbInstance = db;
    if (orderCallback) orderDispatchCallback = orderCallback;

    if (isConnecting) {
        console.log('🔄 [FORNECIMENTO] Inicialização já em andamento. Ignorando chamada concorrente.');
        return;
    }
    isConnecting = true;

    try {
        if (firestoreDbInstance) {
            await restoreAuthFromFirestore(firestoreDbInstance);
        }

        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.ws?.close();
                sock.end?.(undefined);
            } catch (e) {}
            sock = null;
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const waVer = await fetchLatestWaWebVersion().catch(() => ({ isLatest: false }));
        const version = (waVer?.isLatest && Array.isArray(waVer.version)) ? waVer.version : [2, 3000, 1056653580];

        console.log(`🚀 [FORNECIMENTO] Iniciando Baileys WhatsApp Fornecimento v${version.join('.')}...`);

        sock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            auth: state,
            browser: ['KaNet Fornecimento', 'Chrome', '1.0.0'],
            syncFullHistory: false,
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            getMessage: async () => ({ conversation: '' })
        });

        sock.ev.on('creds.update', async () => {
            await saveCreds();
            if (firestoreDbInstance) backupAuthToFirestore(firestoreDbInstance);
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                connectionStatus = 'qr_ready';
                reconnectAttempts = 0;
                try {
                    currentQrBase64 = await QRCode.toDataURL(qr);
                    console.log('⚡ [FORNECIMENTO] Novo QR Code gerado.');
                } catch (e) {
                    console.warn('⚠️ [FORNECIMENTO] Erro ao converter QR Code:', e.message);
                }
            }

            if (connection === 'close') {
                isConnecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const errMsg = lastDisconnect?.error?.message || 'sem mensagem';
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                connectionStatus = 'disconnected';
                currentQrBase64 = null;

                addLog(`⚠️ [FORNECIMENTO DESCONECTADO] Código: ${statusCode} | Motivo: ${errMsg}`);

                if (shouldReconnect) {
                    const delay = Math.min(3000 * Math.pow(2, Math.min(reconnectAttempts, 4)), 30000);
                    reconnectAttempts++;
                    setTimeout(() => startWhatsApp(orderDispatchCallback, firestoreDbInstance), delay);
                } else {
                    addLog('🔒 [FORNECIMENTO] Sessão encerrada (Logout). Limpando dados locais.');
                    connectedUser = null;
                }
            } else if (connection === 'open') {
                isConnecting = false;
                connectionStatus = 'connected';
                currentQrBase64 = null;
                reconnectAttempts = 0;
                connectedUser = sock?.user?.id?.split(':')[0] || sock?.user?.id || 'Conectado';
                addLog(`✅ WhatsApp Fornecimento CONECTADO! Número: ${connectedUser}`);
                if (firestoreDbInstance) backupAuthToFirestore(firestoreDbInstance);
            }
        });

        // ── RECEPTOR DE MENSAGENS ──────────────────────────────────────────────
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const msg of messages) {
                if (!msg.message || msg.key.fromMe) continue;

                const senderJid = msg.key.remoteJid;
                const text = (
                    msg.message.conversation ||
                    msg.message.extendedTextMessage?.text ||
                    msg.message.imageMessage?.caption || ''
                ).trim();

                if (!text) continue;

                const textLower = text.toLowerCase();

                // 🤫 Silenciador global do bot
                if (global.KANET_BOT_SILENCIADO) {
                    const _isM = await isSenderMaster(msg, senderJid);
                    if (!_isM || !textLower.startsWith('.')) {
                        continue;
                    }
                }

                // ── .comandos (PAINEL DE COMANDOS ADMIN DO FORNECIMENTO) ────
                if (['.comandos', '!comandos', '/comandos', 'comandos', '.ajuda', '!ajuda', '/ajuda'].includes(textLower)) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const { sysName } = getFornecimentoConfig();
                    await sock.sendMessage(senderJid, {
                        text:
                            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                            `  👑 *${sysName} • COMANDOS ADMIN (FORNECIMENTO)*\n` +
                            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                            `⚡ *ENVIOS MANUAIS*\n` +
                            `🔹 \`.enviar [número] [MB]\`\n` +
                            `   _Envia megas manualmente_\n` +
                            `🔹 \`.enviarsaldo [número] [MT]\`\n` +
                            `   _Envia saldo/crédito (Porta 8777)_\n\n` +
                            `💳 *PAGAMENTOS & TABELAS*\n` +
                            `🔹 \`.addpagamento mpesa [número] [nome]\`\n` +
                            `🔹 \`.addpagamento emola [número] [nome]\`\n` +
                            `   _Configura contas de pagamento do Fornecimento_\n` +
                            `🔹 \`.addtabela\`\n` +
                            `   _Atualiza a tabela de preços de Fornecimento_\n\n` +
                            `🔔 *GRUPOS DE NOTIFICAÇÕES & ERROS*\n` +
                            `🔹 \`.addgrupo notif\` _(enviar dentro do grupo)_\n` +
                            `   _Define grupo de notificações do Fornecimento_\n` +
                            `🔹 \`.addgrupo erros\` _(enviar dentro do grupo)_\n` +
                            `   _Define grupo de erros do Fornecimento_\n` +
                            `🔹 \`.grupos\`\n` +
                            `   _Mostra os grupos configurados atualmente_\n\n` +
                            `📋 *GESTÃO DA FILA*\n` +
                            `🔹 \`.fila\`\n` +
                            `   _Ver ordens pendentes, em processo e falhadas_\n` +
                            `🔹 \`.limpafila [failed|pending|all]\`\n` +
                            `   _Limpa ordens da fila_\n\n` +
                            `💡 _Comandos públicos para clientes: *Tabela*, *Saldo*, *Pagamento*_\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`
                    }, { quoted: msg });
                    continue;
                }

                // ── .fila (VER FILA DE ORDENS) ──────────────────────────────
                if (textLower === '.fila' || textLower === '!fila' || textLower === '/fila' || textLower === 'fila') {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    try {
                        const data = await httpLocal('GET', '/api/orders');
                        const orders = Array.isArray(data.orders) ? data.orders : [];
                        const pending  = orders.filter(o => o.status === 'pending');
                        const assigned = orders.filter(o => o.status === 'assigned' || o.status === 'processing');
                        const done     = orders.filter(o => o.status === 'completed');
                        const failed   = orders.filter(o => ['failed','cancelled','expired'].includes(o.status));

                        const fmt = (list, max = 5) => list.slice(0, max).map(o => {
                            const tag = o.isFornecimento ? '🏭' : '🛒';
                            return `${tag} \`${(o.id || o.ref || '').slice(-10)}\` • *${o.numero || '?'}* • ${o.volume || (o.quantidade + 'MB')} • _${o.status}_`;
                        }).join('\n') || '_nenhuma_';

                        const reply =
                            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                            `  📋 *FILA DE ORDENS — KA-NET*\n` +
                            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                            `🟡 *PENDENTES (${pending.length})*\n${fmt(pending)}\n\n` +
                            `🔵 *EM PROCESSO (${assigned.length})*\n${fmt(assigned)}\n\n` +
                            `✅ *CONCLUÍDAS (${done.length})*\n${fmt(done)}\n\n` +
                            `❌ *FALHADAS (${failed.length})*\n${fmt(failed)}\n\n` +
                            `📊 *Total:* ${orders.length} ordens\n` +
                            `🏭 _Fornecimento_  |  🛒 _Retalho_\n` +
                            `💡 _.limpafila [pending|failed|all]_\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
                        await sock.sendMessage(senderJid, { text: reply }, { quoted: msg });
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao obter fila: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // ── .limpafila (LIMPAR FILA DE ORDENS) ──────────────────────
                if (textLower.startsWith('.limpafila') || textLower.startsWith('!limpafila') || textLower.startsWith('/limpafila')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const arg = text.replace(/^[.!/]limpafila\s*/i, '').trim().toLowerCase();
                    const tipo = ['pending', 'failed', 'all', 'finalized'].includes(arg) ? arg : 'failed';
                    const labels = { pending: 'PENDENTES', failed: 'FALHADAS/CANCELADAS', all: 'TODAS', finalized: 'CONCLUÍDAS' };
                    try {
                        const data = await httpLocal('POST', `/api/orders/clear?type=${tipo}`);
                        await sock.sendMessage(senderJid, {
                            text: `🧹 *FILA LIMPA — ${labels[tipo] || tipo.toUpperCase()}*\n` +
                                  `━━━━━━━━━━━━━━━━━━━\n` +
                                  `🗑️ *Removidas:* ${data.cleared ?? '?'} ordens\n` +
                                  `📋 *Restantes:* ${data.remaining ?? '?'}\n\n` +
                                  `💡 _.limpafila failed | pending | all_`
                        }, { quoted: msg });
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao limpar fila: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // ── .carteiras (LISTAR CARTEIRAS COM SALDO) ─────────────────
                if (textLower === '.carteiras' || textLower === '!carteiras') {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const items = Array.from(carteiraFornecimento.entries())
                        .filter(([, v]) => v && Number(v.saldo) > 0)
                        .sort((a, b) => Number(b[1].saldo) - Number(a[1].saldo));
                    if (items.length === 0) {
                        await sock.sendMessage(senderJid, { text: '💳 Nenhuma carteira com saldo positivo no momento.' }, { quoted: msg });
                    } else {
                        const linhas = items.slice(0, 30).map(([k, v], i) => `${i + 1}. \`${k}\` — *${v.saldo} MT*`).join('\n');
                        await sock.sendMessage(senderJid, {
                            text: `💳 *CARTEIRAS COM SALDO (${items.length})*\n━━━━━━━━━━━━━━━━━━━\n${linhas}\n\n💡 _Use \`.zerarcarteira [número]\` ou responda à msg do cliente._`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // ── .zerarcarteira (ZERAR SALDO DE CLIENTE) ─────────────────
                if (textLower === '.zerarcarteira' || textLower.startsWith('.zerarcarteira ') || textLower === '!zerarcarteira' || textLower.startsWith('!zerarcarteira ')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const argNum = text.replace(/^[.!]\s*zerarcarteira\s*/i, '').replace(/\D/g, '');
                    const quotedPart = msg.message?.extendedTextMessage?.contextInfo?.participant || '';
                    const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0] || '';
                    const rawTarget = argNum || (quotedPart ? getWalletKey(quotedPart) : '') || (mentioned ? getWalletKey(mentioned) : '') || (!senderJid.endsWith('@g.us') ? getWalletKey(senderJid) : '');
                    const cleanTarget = String(rawTarget || '').replace(/\D/g, '');
                    if (!cleanTarget) {
                        await sock.sendMessage(senderJid, {
                            text: '⚠️ Indique o número do cliente, responda à mensagem dele ou envie `.zerarcarteira` no privado dele.\nEx: `.zerarcarteira 841234567`'
                        }, { quoted: msg });
                        continue;
                    }
                    const short9 = cleanTarget.length >= 9 ? cleanTarget.slice(-9) : cleanTarget;
                    let removedKey = null;
                    let prevSaldo = 0;
                    for (const [k, v] of carteiraFornecimento.entries()) {
                        const kd = String(k).replace(/\D/g, '');
                        if (k === cleanTarget || kd === cleanTarget || (short9 && kd.endsWith(short9))) {
                            removedKey = k;
                            prevSaldo = Number(v?.saldo || 0);
                            carteiraFornecimento.delete(k);
                        }
                    }
                    if (removedKey) {
                        salvarCarteiras();
                        await sock.sendMessage(senderJid, {
                            text: `✅ *Carteira zerada com sucesso!*\n━━━━━━━━━━━━━━━━━━━\n👤 *Cliente:* \`${removedKey}\`\n💰 *Saldo anterior:* ${prevSaldo} MT\n💳 *Saldo atual:* *0 MT*`
                        }, { quoted: msg });
                    } else {
                        await sock.sendMessage(senderJid, {
                            text: `ℹ️ Nenhuma carteira com saldo encontrada para \`${cleanTarget}\` (já está em *0 MT*).`
                        }, { quoted: msg });
                    }
                    continue;
                }

                // ── .grupos (VER GRUPOS CONFIGURADOS) ───────────────────────
                if (textLower === '.grupos' || textLower === '!grupos' || textLower === '/grupos') {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const { grupoNotif, grupoErros } = getFornecimentoConfig();
                    await sock.sendMessage(senderJid, {
                        text: `📋 *GRUPOS DO FORNECIMENTO*\n━━━━━━━━━━━━━━━━━━━\n` +
                              `🔔 *Notificações:* ${grupoNotif ? `\`${grupoNotif}\`` : '⚠️ _Não configurado_'}\n` +
                              `🚨 *Erros:* ${grupoErros ? `\`${grupoErros}\`` : '⚠️ _Não configurado_'}\n\n` +
                              `💡 _Para configurar, entra no grupo e envia:_\n` +
                              `   • \`.addgrupo notif\`\n` +
                              `   • \`.addgrupo erros\``
                    }, { quoted: msg });
                    continue;
                }

                // ── .addgrupo (CONFIGURAR GRUPOS DE NOTIF/ERROS) ────────────
                if (textLower.startsWith('.addgrupo') || textLower.startsWith('!addgrupo')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    // uso: .addgrupo notif  (dentro do grupo) ou .addgrupo erros (dentro do grupo)
                    const arg = text.replace(/^[.!]addgrupo\s*/i, '').trim().toLowerCase();
                    if (!senderJid.endsWith('@g.us')) {
                        await sock.sendMessage(senderJid, {
                            text: `ℹ️ *Como configurar grupos do Fornecimento:*\n\n` +
                                  `1️⃣ Entra no grupo desejado\n` +
                                  `2️⃣ Envia:\n` +
                                  `   • \`.addgrupo notif\` — grupo de notificações\n` +
                                  `   • \`.addgrupo erros\` — grupo de erros`
                        }, { quoted: msg });
                        continue;
                    }
                    if (!['notif', 'notificacoes', 'erros', 'erro'].includes(arg)) {
                        await sock.sendMessage(senderJid, {
                            text: `💡 *Uso:* \`.addgrupo notif\` ou \`.addgrupo erros\``
                        }, { quoted: msg });
                        continue;
                    }
                    const isTipoNotif = arg === 'notif' || arg === 'notificacoes';
                    const campo = isTipoNotif ? 'FORNECIMENTO_GRUPO_NOTIFICACOES' : 'FORNECIMENTO_GRUPO_ERROS';
                    const label = isTipoNotif ? 'Notificações' : 'Erros';
                    try {
                        const mainEngine = require('./baileys_engine');
                        const targetCfg = (mainEngine && mainEngine.DYN_CFG) ? mainEngine.DYN_CFG : loadLiveBotConfig();
                        targetCfg[campo] = senderJid;
                        if (mainEngine && typeof mainEngine.salvarBotConfig === 'function') {
                            mainEngine.salvarBotConfig();
                        } else {
                            const content = '// GERADO PELO SISTEMA KA-NET\nmodule.exports = ' + JSON.stringify(targetCfg, null, 4) + ';\n';
                            fs.writeFileSync(BOT_CONFIG_PATH, content, 'utf8');
                        }
                        await sock.sendMessage(senderJid, {
                            text: `✅ *Grupo de ${label} do Fornecimento configurado!*\n\n` +
                                  `📋 *ID:* \`${senderJid}\`\n` +
                                  `🔔 As ${label.toLowerCase()} do Fornecimento serão enviadas aqui.`
                        }, { quoted: msg });
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao guardar grupo: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // ── .addpagamento (CONFIGURAR M-PESA / E-MOLA) ──────────────
                if (textLower.startsWith('.addpagamento') || textLower.startsWith('!addpagamento') || textLower.startsWith('/addpagamento')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }

                    const body = text.replace(/^[.!/]addpagamento\s*/i, '').trim();
                    const parts = body.split(/\s+/);
                    if (parts.length >= 3) {
                        const tipo = parts[0].toLowerCase().replace(/[^a-z]/g, '');
                        const num = parts[1].replace(/\D/g, '');
                        const nomeTitular = parts.slice(2).join(' ').trim();

                        if ((tipo.includes('mpesa') || tipo.includes('emola') || tipo.includes('bim')) && num.length >= 9 && nomeTitular) {
                            try {
                                const mainEngine = require('./baileys_engine');
                                const targetCfg = (mainEngine && mainEngine.DYN_CFG) ? mainEngine.DYN_CFG : loadLiveBotConfig();
                                if (tipo.includes('mpesa')) {
                                    targetCfg.FORNECIMENTO_MPESA_NUMBER = num;
                                    targetCfg.FORNECIMENTO_MPESA_NAME = nomeTitular;
                                } else if (tipo.includes('emola')) {
                                    targetCfg.FORNECIMENTO_EMOLA_NUMBER = num;
                                    targetCfg.FORNECIMENTO_EMOLA_NAME = nomeTitular;
                                } else {
                                    targetCfg.FORNECIMENTO_BIM_NUMBER = num;
                                    targetCfg.FORNECIMENTO_BIM_NAME = nomeTitular;
                                }
                                if (mainEngine && typeof mainEngine.salvarBotConfig === 'function') {
                                    mainEngine.salvarBotConfig();
                                } else {
                                    const content = '// GERADO PELO SISTEMA KA-NET\nmodule.exports = ' + JSON.stringify(targetCfg, null, 4) + ';\n';
                                    fs.writeFileSync(BOT_CONFIG_PATH, content, 'utf8');
                                }
                                const label = tipo.includes('mpesa') ? 'M-Pesa' : (tipo.includes('emola') ? 'e-Mola' : 'BIM (Millennium BIM)');
                                await sock.sendMessage(senderJid, {
                                    text: `✅ *${label} do Fornecimento Atualizado!*\n\n` +
                                          `📱 *Número/Conta:* \`${num}\`\n` +
                                          `👤 *Titular:* *${nomeTitular}*` +
                                          (tipo.includes('bim') ? `\n\n⚠️ _Nota: Clientes que pagarem via BIM serão instruídos a informar o administrador sobre a transferência._` : '')
                                }, { quoted: msg });
                            } catch (e) {
                                await sock.sendMessage(senderJid, { text: `⚠️ Erro ao guardar pagamento: ${e.message}` }, { quoted: msg });
                            }
                            continue;
                        }
                    }
                    await sock.sendMessage(senderJid, {
                        text: '💡 *USO DO .addpagamento*\n\n' +
                              '`.addpagamento mpesa 841234567 Nome do Titular`\n' +
                              '`.addpagamento emola 861234567 Nome do Titular`'
                    }, { quoted: msg });
                    continue;
                }

                // ── .nome / .setnome (PERSONALIZAR NOME DA LOJA) ─────────────
                if (textLower.startsWith('.nome ') || textLower === '.nome' || textLower.startsWith('!nome ') || textLower === '!nome' || textLower.startsWith('.setnome ') || textLower === '.setnome' || textLower.startsWith('/nome ') || textLower === '/nome' || textLower.startsWith('.nomeloja ')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const novoNome = text.replace(/^[.!/](set)?nome(loja)?\s*/i, '').trim();
                    if (novoNome.length < 2) {
                        const { sysName } = getFornecimentoConfig();
                        await sock.sendMessage(senderJid, {
                            text: `🏷️ *NOME ATUAL DA LOJA:* *${sysName}*\n\n💡 *Para alterar, envie:*\n\`.nome Nome da Sua Loja\`\n_Exemplo:_ \`.nome Prime Net\``
                        }, { quoted: msg });
                        continue;
                    }
                    try {
                        const mainEngine = require('./baileys_engine');
                        if (mainEngine && mainEngine.LOCAL_CFG) mainEngine.LOCAL_CFG.nome_sistema = novoNome;
                        if (mainEngine && mainEngine.DYN_CFG) mainEngine.DYN_CFG.NOME_SISTEMA = novoNome;
                        if (mainEngine && typeof mainEngine.salvarLocalConfig === 'function') mainEngine.salvarLocalConfig();
                        if (mainEngine && typeof mainEngine.salvarBotConfig === 'function') mainEngine.salvarBotConfig();
                        const lPath = path.join(__dirname, 'local_config.json');
                        const curLocal = readLocalConfig();
                        curLocal.nome_sistema = novoNome;
                        fs.writeFileSync(lPath, JSON.stringify(curLocal, null, 2), 'utf8');
                        await sock.sendMessage(senderJid, {
                            text: `✅ *Nome da Loja Atualizado com Sucesso!*\n\n🏷️ Novo nome: *${novoNome}*\n_As tabelas e mensagens agora usarão *${novoNome.toUpperCase()}*._`
                        }, { quoted: msg });
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao guardar nome: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // ── .addtabela (CONFIGURAR TABELA DE FORNECIMENTO) ───────────
                if (textLower.startsWith('.addtabela') || textLower.startsWith('!addtabela')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const body = text.replace(/^[.!]addtabela\s*/i, '').trim();
                    if (!body) {
                        await sock.sendMessage(senderJid, {
                            text: '💡 *USO DO .addtabela (FORNECIMENTO)*\n\n' +
                                  'Cole a tabela de Internet ou Saldo após o comando:\n' +
                                  '`.addtabela\n10.0 GB ➔ 254 MT\n20.0 GB ➔ 508 MT`\n' +
                                  'ou para Saldo:\n' +
                                  '`.addtabela\nSALDO\n100 MT ➔ 90 MT\n500 MT ➔ 445 MT`'
                        }, { quoted: msg });
                        continue;
                    }

                    try {
                        const mainEngine = require('./baileys_engine');
                        const targetCfg = (mainEngine && mainEngine.DYN_CFG) ? mainEngine.DYN_CFG : DYN_CFG;
                        const lines = body.split(/\r?\n/);
                        let modeSection = null; // 'internet' | 'saldo'
                        const newInternet = {};
                        const newSaldo = {};
                        let countInt = 0;
                        let countSal = 0;

                        for (const rawLine of lines) {
                            const line = rawLine.replace(/[*_~`┌┐└┘│─🔹🔸💎🚀💳💵]/g, '').trim();
                            if (!line) continue;

                            const sizeMatch = line.match(/([\d.,]+)\s*(GB|MB)\b/i);
                            const mtMatches = [...line.matchAll(/([\d.,]+)\s*MT\b/gi)];

                            if (!sizeMatch && mtMatches.length < 2) {
                                if (/SALDO|CR[EÉ]DITO/i.test(line)) { modeSection = 'saldo'; continue; }
                                if (/INTERNET|MEGAS|DADOS|GB|FORNEC/i.test(line)) { modeSection = 'internet'; continue; }
                                continue;
                            }

                            if (sizeMatch && (modeSection !== 'saldo')) {
                                const priceMatch = line.match(/([\d.,]+)\s*MT\b/i) || line.match(/[-—👉:=➔➜➤→>]+\s*([\d.,]+)\s*$/);
                                if (!priceMatch) continue;
                                const preco = Math.round(parseFloat(priceMatch[1].replace(',', '.')));
                                const valSize = parseFloat(sizeMatch[1].replace(',', '.'));
                                const mb = sizeMatch[2].toUpperCase() === 'GB' ? Math.round(valSize * 1024) : Math.round(valSize);
                                if (preco > 0 && mb > 0) {
                                    const gbLabel = mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
                                    newInternet[String(preco)] = {
                                        quantidade: mb,
                                        nome: `${gbLabel} Fornecimento`,
                                        quantidade_mb: mb,
                                        periodo: 'fornecimento',
                                        tipo: 'fornecimento'
                                    };
                                    countInt++;
                                }
                            } else if (mtMatches.length >= 2) {
                                const qtdSaldo = Math.round(parseFloat(mtMatches[0][1].replace(',', '.')));
                                const preco = Math.round(parseFloat(mtMatches[mtMatches.length - 1][1].replace(',', '.')));
                                if (preco > 0 && qtdSaldo > 0) {
                                    newSaldo[String(preco)] = {
                                        quantidade: qtdSaldo,
                                        nome: `Saldo ${qtdSaldo} MT`,
                                        quantidade_mb: qtdSaldo,
                                        periodo: 'imediato',
                                        tipo: 'saldo',
                                        input_val: String(qtdSaldo),
                                        porta_obrigatoria: 8777,
                                        permite_retry: true
                                    };
                                    countSal++;
                                }
                            }
                        }

                        if (countInt === 0 && countSal === 0) {
                            await sock.sendMessage(senderJid, {
                                text: '⚠️ Não consegui identificar pacotes válidos na tabela colada.\nExemplo:\n`10.0 GB ➔ 254 MT`'
                            }, { quoted: msg });
                            continue;
                        }

                        const resumo = [];
                        if (countInt > 0) {
                            targetCfg.TABELAS_FORNECIMENTO_INTERNET = newInternet;
                            DYN_CFG.TABELAS_FORNECIMENTO_INTERNET = newInternet;
                            resumo.push(`🌐 *Internet Fornecimento:* *${countInt}* pacotes`);
                        }
                        if (countSal > 0) {
                            targetCfg.TABELAS_FORNECIMENTO = newSaldo;
                            DYN_CFG.TABELAS_FORNECIMENTO = newSaldo;
                            resumo.push(`💳 *Saldo Fornecimento:* *${countSal}* pacotes`);
                        }

                        if (mainEngine && typeof mainEngine.salvarBotConfig === 'function') {
                            mainEngine.salvarBotConfig();
                        } else {
                            fs.writeFileSync(BOT_CONFIG_PATH, '// GERADO PELO SISTEMA AXION CLOUD\nmodule.exports = ' + JSON.stringify(targetCfg, null, 4) + ';\n', 'utf8');
                        }

                        await sock.sendMessage(senderJid, {
                            text: `✅ *TABELA DE FORNECIMENTO ATUALIZADA!*\n━━━━━━━━━━━━━━━━━━\n${resumo.join('\n')}\n\n_Envie \`menu\` ou \`saldo\` para conferir._`
                        }, { quoted: msg });
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao aplicar tabela: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // ── .enviar (ENVIO MANUAL DE MEGAS) ─────────────────────────
                if (/^[.!/]enviar(?:\s|$)/i.test(textLower)) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const body = text.replace(/^[.!/]enviar\s*/i, '').trim();
                    const parts = body.split(/\s+/);
                    if (parts.length >= 2) {
                        let numDest = '';
                        let megas = 0;
                        const p0 = parts[0].replace(/\D/g, '').replace(/^258/, '');
                        const p1 = parts[1].replace(/\D/g, '').replace(/^258/, '');
                        if (p0.length >= 9 && /^8[234567]/.test(p0)) { numDest = p0; megas = parseInt(p1); }
                        else if (p1.length >= 9 && /^8[234567]/.test(p1)) { megas = parseInt(p0); numDest = p1; }
                        if (numDest && megas > 0) {
                            const orderId = 'FORN-MANUAL-' + Date.now();
                            addLog(`👑 [FORNECIMENTO .enviar] Destino: ${numDest} | Megas: ${megas}MB | Ref: ${orderId}`);
                            await sock.sendMessage(senderJid, {
                                text: `⚡ *ENVIO MANUAL DISPACHADO!*\n━━━━━━━━━━━━━━━━━━━\n` +
                                      `📱 Destino: *${numDest}*\n` +
                                      `📦 Quantidade: *${megas} MB*\n` +
                                      `🆔 Ordem: \`${orderId}\`\n\n` +
                                      `⏳ A enviar ordem ao celular ativo...`
                            }, { quoted: msg });
                            if (orderDispatchCallback) {
                                orderDispatchCallback({ orderId, numero: numDest, quantidade: megas, modo: 'diario', isFornecimento: true, jid: senderJid });
                            }
                            continue;
                        }
                    }
                    await sock.sendMessage(senderJid, { text: '💡 *Formato:* `.enviar [número] [MB]`\n_Exemplo:_ `.enviar 841234567 1024`' }, { quoted: msg });
                    continue;
                }

                // ── .enviarsaldo (ENVIO MANUAL DE SALDO) ────────────────────
                if (textLower.startsWith('.enviarsaldo') || textLower.startsWith('!enviarsaldo') || textLower.startsWith('/enviarsaldo')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const body = text.replace(/^[.!/]enviarsaldo\s*/i, '').trim();
                    const parts = body.split(/\s+/);
                    if (parts.length >= 2) {
                        let numDest = '';
                        let valorSaldo = 0;
                        const p0 = parts[0].replace(/\D/g, '').replace(/^258/, '');
                        const p1 = parts[1].replace(/\D/g, '').replace(/^258/, '');
                        if (p0.length === 9 && /^8[234567]/.test(p0)) { numDest = p0; valorSaldo = Math.round(parseFloat(parts[1].replace(',', '.'))); }
                        else if (p1.length === 9 && /^8[234567]/.test(p1)) { valorSaldo = Math.round(parseFloat(parts[0].replace(',', '.'))); numDest = p1; }
                        if (numDest && valorSaldo > 0) {
                            const orderId = 'FORN-SALDO-' + Date.now();
                            addLog(`💳 [FORNECIMENTO .enviarsaldo] Destino: ${numDest} | Saldo: ${valorSaldo}MT | Ref: ${orderId}`);
                            await sock.sendMessage(senderJid, {
                                text: `💳 *ENVIO MANUAL DE SALDO DISPACHADO!*\n━━━━━━━━━━━━━━━━━━━\n` +
                                      `📱 Destino: *${numDest}*\n` +
                                      `💵 Saldo: *${valorSaldo} MT*\n` +
                                      `🆔 Ordem: \`${orderId}\`\n\n` +
                                      `⏳ A enviar ordem para a Porta 8777...`
                            }, { quoted: msg });
                            if (orderDispatchCallback) {
                                orderDispatchCallback({ orderId, numero: numDest, quantidade: valorSaldo, modo: 'saldo', tipo: 'saldo', input_val: String(valorSaldo), porta_obrigatoria: 8777, permite_retry: true, isFornecimento: true, jid: senderJid });
                            }
                            continue;
                        }
                    }
                    await sock.sendMessage(senderJid, { text: '💡 *Formato:* `.enviarsaldo [número] [MT]`\n_Exemplo:_ `.enviarsaldo 841234567 100`' }, { quoted: msg });
                    continue;
                }

                // ── .limparcarteiras / .zerarcarteira (ADMIN) ──────────────
                if (['.limparcarteiras', '!limparcarteiras', '.zerarsaldos', '!zerarsaldos'].includes(textLower)) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const totalLimpas = carteiraFornecimento.size;
                    carteiraFornecimento.clear();
                    pendingCombinedForn.clear();
                    salvarCarteiras();
                    await sock.sendMessage(senderJid, {
                        text: `🧹 *CARTEIRAS DE CLIENTES LIMPAS!*\nForam zerados *${totalLimpas}* saldos de carteira no Fornecimento.`
                    }, { quoted: msg });
                    continue;
                }

                if (textLower.startsWith('.zerarcarteira ') || textLower.startsWith('!zerarcarteira ') || textLower.startsWith('.limparcarteira ') || textLower.startsWith('!limparcarteira ')) {
                    if (!(await isSenderMaster(msg, senderJid))) {
                        await sendAccessDenied(msg, senderJid);
                        continue;
                    }
                    const targets = new Set();
                    const rawAlvo = text.replace(/^[.!/](?:zerar|limpar)carteira\s+/i, '').replace(/\D/g, '');
                    if (rawAlvo) targets.add(rawAlvo);
                    const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
                    for (const mJid of mentioned) {
                        const d = String(mJid).split('@')[0].split(':')[0].replace(/\D/g, '');
                        if (d) targets.add(d);
                        try {
                            const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(mJid);
                            if (pn) {
                                const pd = String(pn).split('@')[0].split(':')[0].replace(/\D/g, '');
                                if (pd) targets.add(pd);
                            }
                        } catch (_) {}
                    }
                    let removidos = 0;
                    if (targets.size > 0) {
                        for (const k of Array.from(carteiraFornecimento.keys())) {
                            for (const t of targets) {
                                if (k.includes(t) || t.includes(k)) {
                                    carteiraFornecimento.delete(k);
                                    removidos++;
                                    break;
                                }
                            }
                        }
                        salvarCarteiras();
                    }
                    const labelAlvo = rawAlvo || (mentioned[0] ? `@${String(mentioned[0]).split('@')[0]}` : '?');
                    await sock.sendMessage(senderJid, {
                        text: removidos > 0
                            ? `🧹 Carteira(s) correspondente(s) a \`${labelAlvo}\` zerada(s) (${removidos} registo(s)).`
                            : `ℹ️ Nenhum saldo de carteira encontrado para \`${labelAlvo}\`.`
                    }, { quoted: msg });
                    continue;
                }

                // ── CARTEIRA / SAQUE DE DEPÓSITOS (MEGAS OU SALDO) ─────────
                const cmdClean = textLower.replace(/^[.!/]+/, '').trim();
                if (['carteira', 'meusaldo', 'meu saldo', 'deposito', 'depósito', 'saldo carteira', 'minha carteira'].includes(cmdClean)) {
                    const sal = getWalletBalance(senderJid);
                    await sock.sendMessage(senderJid, {
                        text: `🏦 *SUA CARTEIRA DE FORNECIMENTO*\n━━━━━━━━━━━━━━━━━━\n` +
                              `💰 *Saldo Disponível:* *${sal} MT*\n\n` +
                              `📲 *Comandos para sacar:*\n` +
                              `• *Megas (mínimo 10 GB):*\n  \`megas 84XXXXXXX 10gb\`\n` +
                              `• *Saldo / Crédito:*\n  \`saldo 84XXXXXXX 500\`\n` +
                              `_(Substitua pelo número e pela quantidade desejada)_`
                    }, { quoted: msg });
                    continue;
                }

                // Saque de Megas da Carteira: "megas 84XXXXXXX 10gb" / ".megas 84XXXXXXX 10gb"
                const saqueMegasMatch = cmdClean.match(/^(?:sacar\s+)?(?:megas|internet|dados)\s+(?:\+?258)?(8[2-7]\d{7})(?:\s+(\d+(?:[.,]\d+)?)\s*(gb|g|mb|m)?)?$/i);
                if (saqueMegasMatch) {
                    const numDest = saqueMegasMatch[1];
                    const qtdRaw = saqueMegasMatch[2] ? parseFloat(saqueMegasMatch[2].replace(',', '.')) : 10;
                    const unit = (saqueMegasMatch[3] || (qtdRaw >= 100 ? 'mb' : 'gb')).toLowerCase();
                    const reqMb = unit.startsWith('g') ? Math.round(qtdRaw * 1024) : Math.round(qtdRaw);

                    const cfgNow = loadLiveBotConfig();
                    const tabInt = cfgNow.TABELAS_FORNECIMENTO_INTERNET || {};
                    const entriesInt = Object.entries(tabInt)
                        .map(([p, o]) => ({ preco: Number(p), pkg: o, mb: Number(o.quantidade_mb || o.quantidade || 0) }))
                        .filter(e => e.preco > 0 && e.mb > 0)
                        .sort((a, b) => a.mb - b.mb);

                    let chosen = entriesInt.find(e => Math.abs(e.mb - reqMb) <= 50);

                    if (reqMb < 10240 && !chosen) {
                        const minMb = entriesInt.length > 0 ? entriesInt[0].mb : 10240;
                        const minLabel = minMb >= 1024 ? `${(minMb / 1024).toFixed(1).replace(/\.0$/, '')} GB` : `${minMb} MB`;
                        await sock.sendMessage(senderJid, {
                            text: `⚠️ *PACOTE NÃO DISPONÍVEL NA TABELA!*\n\n` +
                                  `O pacote de *${(reqMb / 1024).toFixed(1)} GB* não está configurado na tabela de Fornecimento (mínimo atual: *${minLabel}*).\n` +
                                  `Envie \`menu\` para ver os pacotes disponíveis.`
                        }, { quoted: msg });
                        continue;
                    }

                    if (!chosen && reqMb >= 10240 && entriesInt.length > 0) {
                        const base10 = entriesInt.find(e => e.mb >= 10240) || entriesInt[0];
                        const mult = reqMb / base10.mb;
                        if (Number.isInteger(mult) && mult >= 1) {
                            chosen = {
                                preco: Math.round(base10.preco * mult),
                                mb: reqMb,
                                pkg: { nome: `${(reqMb / 1024).toFixed(0)}.0 GB Fornecimento`, quantidade_mb: reqMb, tipo: 'fornecimento' }
                            };
                        }
                    }

                    if (!chosen) {
                        await sock.sendMessage(senderJid, {
                            text: `⚠️ Não encontrei um pacote de *${(reqMb / 1024).toFixed(1)} GB* na tabela de Fornecimento.\nEnvie \`menu\` para ver os pacotes disponíveis.`
                        }, { quoted: msg });
                        continue;
                    }

                    const saldoAtual = getWalletBalance(senderJid);
                    if (saldoAtual < chosen.preco) {
                        const falta = Math.round((chosen.preco - saldoAtual) * 100) / 100;
                        await sock.sendMessage(senderJid, {
                            text: `❌ *SALDO INSUFICIENTE NA CARTEIRA!*\n\n` +
                                  `📦 *Pedido:* *${chosen.pkg.nome}* (*${chosen.preco} MT*)\n` +
                                  `💰 *Seu Saldo:* *${saldoAtual} MT*\n` +
                                  `📉 *Faltam:* *${falta} MT*\n\n` +
                                  `Envie outro comprovativo M-Pesa/e-Mola para adicionar saldo na carteira!`
                        }, { quoted: msg });
                        continue;
                    }

                    const novoSaldo = debitWallet(senderJid, chosen.preco);
                    const orderId = `FORN-CART-${Date.now()}`;
                    addLog(`🏦 [CARTEIRA SAQUE MEGAS] ${senderJid.split('@')[0]} | -${chosen.preco}MT -> ${chosen.pkg.nome} p/ ${numDest} | Restante: ${novoSaldo}MT`);

                    await sock.sendMessage(senderJid, {
                        text: `✅ *SAQUE DE MEGAS CONFIRMADO!*\n━━━━━━━━━━━━━━━━━━\n` +
                              `📦 *Pacote:* *${chosen.pkg.nome}*\n` +
                              `📱 *Destino:* *${numDest}*\n` +
                              `💳 *Debitado:* *${chosen.preco} MT*\n` +
                              `🏦 *Saldo Restante:* *${novoSaldo} MT*\n` +
                              `⏳ *Estado:* A processar envio!`
                    }, { quoted: msg });

                    if (orderDispatchCallback) {
                        orderDispatchCallback({
                            orderId,
                            type: 'fornecimento',
                            txnId: orderId,
                            valor: chosen.preco,
                            pkg: chosen.pkg,
                            numero: numDest,
                            quantidade: chosen.mb,
                            modo: 'diario',
                            tipo: 'fornecimento',
                            isFornecimento: true,
                            senderJid,
                            jid: senderJid,
                            raw: text
                        });
                    }
                    continue;
                }

                // Saque de Saldo da Carteira: "saldo 84XXXXXXX 500" / ".saldo 84XXXXXXX 500"
                const saqueSaldoMatch = cmdClean.match(/^(?:sacar\s+)?(?:saldo|credito|cr[eé]dito)\s+(?:\+?258)?(8[2-7]\d{7})(?:\s+(\d+))?$/i);
                if (saqueSaldoMatch) {
                    const numDest = saqueSaldoMatch[1];
                    const qtdPedida = saqueSaldoMatch[2] ? parseInt(saqueSaldoMatch[2], 10) : null;
                    const cfgNow = loadLiveBotConfig();
                    const tabSal = cfgNow.TABELAS_FORNECIMENTO || {};
                    const entriesSal = Object.entries(tabSal)
                        .map(([p, o]) => ({ preco: Number(p), pkg: o, qtdSaldo: Number(o.quantidade || o.quantidade_mb || p) }))
                        .filter(e => e.preco > 0)
                        .sort((a, b) => b.preco - a.preco);

                    const saldoAtual = getWalletBalance(senderJid);
                    let chosen = null;
                    if (qtdPedida) {
                        chosen = entriesSal.find(e => e.qtdSaldo === qtdPedida || e.preco === qtdPedida);
                    } else {
                        chosen = entriesSal.find(e => e.preco <= saldoAtual);
                    }

                    if (!chosen) {
                        await sock.sendMessage(senderJid, {
                            text: qtdPedida
                                ? `⚠️ Não encontrei pacote de saldo para *${qtdPedida} MT* na tabela.\nEnvie \`saldo\` para ver os valores disponíveis.`
                                : `❌ *SALDO INSUFICIENTE NA CARTEIRA!* Seu saldo atual é *${saldoAtual} MT*.`
                        }, { quoted: msg });
                        continue;
                    }

                    if (saldoAtual < chosen.preco) {
                        const falta = Math.round((chosen.preco - saldoAtual) * 100) / 100;
                        await sock.sendMessage(senderJid, {
                            text: `❌ *SALDO INSUFICIENTE NA CARTEIRA!*\n\n` +
                                  `💵 *Pedido:* *${chosen.pkg.nome}* (custa *${chosen.preco} MT*)\n` +
                                  `💰 *Seu Saldo:* *${saldoAtual} MT*\n` +
                                  `📉 *Faltam:* *${falta} MT*`
                        }, { quoted: msg });
                        continue;
                    }

                    const novoSaldo = debitWallet(senderJid, chosen.preco);
                    const orderId = `FORN-SALDOCART-${Date.now()}`;
                    addLog(`🏦 [CARTEIRA SAQUE SALDO] ${senderJid.split('@')[0]} | -${chosen.preco}MT -> ${chosen.pkg.nome} p/ ${numDest} | Restante: ${novoSaldo}MT`);

                    await sock.sendMessage(senderJid, {
                        text: `✅ *SAQUE DE SALDO CONFIRMADO!*\n━━━━━━━━━━━━━━━━━━\n` +
                              `💵 *Pacote:* *${chosen.pkg.nome}*\n` +
                              `📱 *Destino:* *${numDest}*\n` +
                              `💳 *Debitado:* *${chosen.preco} MT*\n` +
                              `🏦 *Saldo Restante:* *${novoSaldo} MT*\n` +
                              `⏳ *Estado:* A processar envio na Porta 8777!`
                    }, { quoted: msg });

                    if (orderDispatchCallback) {
                        orderDispatchCallback({
                            orderId,
                            type: 'saldo',
                            txnId: orderId,
                            valor: chosen.preco,
                            pkg: chosen.pkg,
                            numero: numDest,
                            quantidade: chosen.qtdSaldo,
                            modo: 'saldo',
                            tipo: 'saldo',
                            porta_obrigatoria: 8777,
                            isFornecimento: true,
                            senderJid,
                            jid: senderJid,
                            raw: text
                        });
                    }
                    continue;
                }

                // ── RESPOSTA DE NÚMERO PARA COMPROVATIVO PENDENTE ──────────
                const pendingPhoneEntry = pendingCombinedForn.get(senderJid);
                if (pendingPhoneEntry && pendingPhoneEntry.awaitingPhone && (Date.now() - pendingPhoneEntry.updatedAt <= 30 * 60 * 1000)) {
                    const numReplyMatch = text.match(/(?:258)?(8[2-7]\d{7})/);
                    if (numReplyMatch && !/confirmado|transferiste|transaction id|recebeste/i.test(text)) {
                        const targetPhone = numReplyMatch[1];
                        pendingCombinedForn.delete(senderJid);
                        await sock.sendMessage(senderJid, {
                            text: `🚀 *PEDIDO CONFIRMADO E ENVIADO!*\n\n` +
                                  `📦 *Pacote:* *${pendingPhoneEntry.pkg.nome}*\n` +
                                  `📱 *Destino:* *${targetPhone}*\n` +
                                  `📋 *Ref:* \`${pendingPhoneEntry.refsLabel}\`\n` +
                                  `⏳ *Estado:* A processar envio!`
                        }, { quoted: msg });
                        if (orderDispatchCallback) {
                            orderDispatchCallback({
                                orderId: `FORN-${pendingPhoneEntry.txnId}`,
                                type: pendingPhoneEntry.tipoFornec,
                                txnId: pendingPhoneEntry.txnId,
                                valor: pendingPhoneEntry.valorTotal,
                                pkg: pendingPhoneEntry.pkg,
                                numero: targetPhone,
                                quantidade: pendingPhoneEntry.pkg.quantidade_mb,
                                modo: pendingPhoneEntry.tipoFornec === 'saldo' ? 'saldo' : 'diario',
                                tipo: pendingPhoneEntry.tipoFornec,
                                porta_obrigatoria: pendingPhoneEntry.tipoFornec === 'saldo' ? 8777 : undefined,
                                isFornecimento: true,
                                senderJid,
                                jid: senderJid,
                                raw: text
                            });
                        }
                        continue;
                    }
                }

                // ── FORMAS DE PAGAMENTO ──────────────────────────────────────
                if (['pagamento', 'pagamentos', '#pagamento', 'formas de pagamento', 'conta', 'contas', 'mpesa', 'm-pesa', 'emola', 'e-mola'].some(k => textLower === k || textLower.startsWith(k + ' '))) {
                    await sock.sendMessage(senderJid, { text: getPagamentoFornecimento() }, { quoted: msg });
                    continue;
                }

                // ── TABELA DE SALDO / CRÉDITO ────────────────────────────────
                if (['saldo', '#saldo', 'credito', 'crédito', '#credito', '#crédito', 'tabela saldo', 'tabela de saldo', 'tabela credito', 'tabela crédito'].some(k => textLower === k || textLower.startsWith(k + ' '))) {
                    await sock.sendMessage(senderJid, { text: getMenuSaldoFornecimento() }, { quoted: msg });
                    continue;
                }

                // ── MENU PRINCIPAL / TABELA INTERNET ────────────────────────
                if (['menu', '#menu', 'fornecimento', '#fornecimento', 'tabela', 'internet', 'precos', 'preços', 'ola', 'olá', 'bom dia', 'boa tarde', 'boa noite', 'ajuda'].some(k => textLower === k || textLower.startsWith(k + ' '))) {
                    await sock.sendMessage(senderJid, { text: getMenuFornecimento() }, { quoted: msg });
                    continue;
                }

                // ── DETEÇÃO DE COMPROVATIVO M-PESA / E-MOLA (PT & EN) ────────
                const mpesaMatch =
                    text.match(/([A-Z0-9]{8,14})\s*Confirmado\.?\s*(?:Voce\s+transferiu|Transferiste)\s*([\d,.]+)\s*MT/i) ||
                    text.match(/Confirmado\.?\s+([A-Z0-9]{8,14})\.?\s*(?:Voce\s+transferiu|Transferiste|Recebeste)\s*([\d,.]+)\s*MT/i) ||
                    text.match(/Confirmado\.\s*([\d,.]+)\s*MT\s*transferido\s*para.*(?:Ref|TxId|Transaccao)[:\s]*([A-Z0-9]+)/i) ||
                    text.match(/Transaction\s+ID\s+([A-Z0-9.]+?)\.?\s+You\s+transfer(?:ed|red)\s+([\d,.]+)\s*MT/i) ||
                    text.match(/(?:ID\s*(?:da\s*)?transa[cç][aã]o|ID\s*Trans(?:a[cç][aã]o)?|TxId|Ref)[:\s.]*([A-Z0-9]+(?:\.[A-Z0-9]+)*)\.?\s+.*?(?:Transferiu|Transferiste|Recebeu|Recebeste|Confirmado)[\s\S]*?([\d,.]+)\s*MT/i) ||
                    text.match(/\b(PP\d{6}\.\d{4}\.[A-Z0-9]+)\b[\s\S]*?(?:Transferiu|Transferiste|Recebeu|Recebeste)\s*([\d,.]+)\s*MT/i);

                if (mpesaMatch) {
                    let rawVal = (mpesaMatch[1].match(/^\d/) ? mpesaMatch[1] : mpesaMatch[2]).replace(/\s/g, '');
                    if (rawVal.includes(',') && rawVal.includes('.')) {
                        rawVal = rawVal.lastIndexOf('.') > rawVal.lastIndexOf(',')
                            ? rawVal.replace(/,/g, '')
                            : rawVal.replace(/\./g, '').replace(',', '.');
                    } else if (rawVal.includes(',')) {
                        rawVal = /^\d{1,3}(,\d{3})+$/.test(rawVal) ? rawVal.replace(/,/g, '') : rawVal.replace(',', '.');
                    }
                    const valorStr = rawVal;
                    const txnId = mpesaMatch[1].match(/^\d/) ? mpesaMatch[2] : mpesaMatch[1];
                    const valor = parseFloat(valorStr);
                    const cfg = loadLiveBotConfig();

                    // ── VALIDAÇÃO ANTI-FRAUDE E ANTI-DUPLICAÇÃO ──
                    let mainEngine = null;
                    try { mainEngine = require('./baileys_engine'); } catch (_) {}
                    if (mainEngine && typeof mainEngine.isTransacaoJaUsada === 'function' && mainEngine.isTransacaoJaUsada(txnId)) {
                        await sock.sendMessage(senderJid, {
                            text: `🚫 *COMPROVATIVO JÁ UTILIZADO!*\n\nA transação \`${txnId}\` já foi processada anteriormente e não pode ser reutilizada.`
                        }, { quoted: msg });
                        continue;
                    }

                    let smsMatchOp =
                        (mainEngine && typeof mainEngine.findSmsPayment === 'function' ? mainEngine.findSmsPayment(txnId) : null);
                    if (!smsMatchOp && mainEngine && typeof mainEngine.getExternalPaymentFinder === 'function') {
                        const extFinder = mainEngine.getExternalPaymentFinder();
                        if (typeof extFinder === 'function') {
                            smsMatchOp = await Promise.resolve(extFinder(txnId));
                        }
                    }
                    if (!smsMatchOp || typeof smsMatchOp !== 'object' || typeof smsMatchOp.then === 'function') {
                        smsMatchOp = null;
                    }

                    if (!smsMatchOp) {
                        await sock.sendMessage(senderJid, {
                            text: `⏳ *PAGAMENTO AINDA NÃO CONFIRMADO PELO SMS DA OPERADORA*\n\n` +
                                  `📋 *Transação:* \`${txnId}\`\n` +
                                  `💰 *Valor:* \`${valor} MT\`\n\n` +
                                  `Não encontrámos ainda o SMS da operadora para esta referência. Aguarde alguns segundos e reenvie o comprovativo (ou contacte o administrador).`
                        }, { quoted: msg });
                        continue;
                    }

                    if (smsMatchOp.usado) {
                        await sock.sendMessage(senderJid, {
                            text: `🚫 *COMPROVATIVO JÁ UTILIZADO!*\n\nA transação \`${txnId}\` já foi utilizada anteriormente.`
                        }, { quoted: msg });
                        continue;
                    }

                    const valorRealSms = Number(smsMatchOp.valor || 0);
                    if (valorRealSms > 0 && Math.abs(valorRealSms - valor) > 2) {
                        await sock.sendMessage(senderJid, {
                            text: `⚠️ *VALOR DIVERGENTE NO COMPROVATIVO!*\n\nO SMS recebido da operadora confirma *${valorRealSms} MT*, diferente de *${valor} MT* no texto enviado.`
                        }, { quoted: msg });
                        continue;
                    }

                    // ── PAGAMENTO COMBINADO EM SEQUÊNCIA (ex: M-Pesa + e-Mola) ──
                    let pending = pendingCombinedForn.get(senderJid);
                    if (pending && (Date.now() - pending.updatedAt > 30 * 60 * 1000)) {
                        pendingCombinedForn.delete(senderJid);
                        pending = null;
                    }
                    if (pending && pending.txns.some(t => t.txnId === txnId)) {
                        await sock.sendMessage(senderJid, {
                            text: `⚠️ A transação \`${txnId}\` já está somada no seu pagamento parcial (*${pending.valorTotal} MT*). Envie outro comprovativo para completar!`
                        }, { quoted: msg });
                        continue;
                    }

                    const txnsList = pending ? [...pending.txns, { txnId, valor, smsMatchOp }] : [{ txnId, valor, smsMatchOp }];
                    const valorTotal = txnsList.reduce((acc, t) => acc + t.valor, 0);
                    const vKey = String(Math.round(valorTotal));
                    const pkgInternet = cfg.TABELAS_FORNECIMENTO_INTERNET && cfg.TABELAS_FORNECIMENTO_INTERNET[vKey];
                    const pkgSaldo = cfg.TABELAS_FORNECIMENTO && cfg.TABELAS_FORNECIMENTO[vKey];
                    const pkg = pkgInternet || pkgSaldo || null;
                    const tipoFornec = pkgInternet ? 'fornecimento' : (pkgSaldo ? 'saldo' : 'fornecimento');

                    // Extrair destinos desta mensagem (ou reaproveitar do envio parcial anterior)
                    let multiDest = null;
                    try {
                        const cs = require('./customer_services');
                        if (cs && typeof cs.parseMultiDestino === 'function') {
                            multiDest = cs.parseMultiDestino(text, valorTotal);
                        }
                    } catch (_) {}
                    if (!multiDest && pending && pending.multiDest) multiDest = pending.multiDest;

                    const linhasTexto = text.split(/\r?\n/).filter(l => !/(?:confirmado|transferiste|transfered|transferred|transaction id|recebeste|recebeu|account balance|saldo|fee:|liga 100|in case of doubt)/i.test(l)).join('\n');
                    const phoneMatch = linhasTexto.match(/(?:258)?(8[2-7]\d{7})/);
                    const singlePhone = phoneMatch ? phoneMatch[1] : (pending ? pending.singlePhone : null);

                    // Se não atingiu pacote da tabela OU veio sem número de destino (e não é multi-destino): credita na Carteira!
                    if (!pkg || (!singlePhone && !(multiDest && multiDest.length >= 2))) {
                        pendingCombinedForn.delete(senderJid);
                        txnsList.forEach(t => {
                            t.smsMatchOp.usado = true;
                            t.smsMatchOp.usadoPor = `forn_carteira_${senderJid.split('@')[0]}`;
                            t.smsMatchOp.usadoEm = Date.now();
                            if (mainEngine && typeof mainEngine.registrarTransacaoComoUsada === 'function') {
                                mainEngine.registrarTransacaoComoUsada(t.txnId, 'carteira', t.valor, 'whatsapp_fornecimento', senderJid.split('@')[0]);
                            }
                        });
                        if (mainEngine && typeof mainEngine.salvarSmsPayments === 'function') mainEngine.salvarSmsPayments();

                        const novoSaldoCarteira = creditWallet(senderJid, valorTotal);
                        addLog(`🏦 [CARTEIRA DEPÓSITO] ${senderJid.split('@')[0]} | +${valorTotal}MT | Saldo: ${novoSaldoCarteira}MT | Ref: ${txnId}`);

                        await sock.sendMessage(senderJid, {
                            text: `💰 *DEPÓSITO CREDITADO NA SUA CARTEIRA!* 🏦\n━━━━━━━━━━━━━━━━━━\n` +
                                  `📋 *Ref:* \`${txnId}\`\n` +
                                  `💵 *Adicionado:* *+${valorTotal} MT*\n` +
                                  `🏦 *Saldo Disponível:* *${novoSaldoCarteira} MT*\n\n` +
                                  `📲 *Use um comando abaixo para sacar:*\n` +
                                  `• *Megas (mínimo 10 GB):*\n  \`megas 84XXXXXXX 10gb\`\n` +
                                  `• *Saldo / Crédito:*\n  \`saldo 84XXXXXXX 500\`\n` +
                                  `• *Consultar carteira:* \`carteira\``
                        }, { quoted: msg });
                        continue;
                    }

                    pendingCombinedForn.delete(senderJid);

                    const marcarTodosUsados = (destRef) => {
                        txnsList.forEach(t => {
                            t.smsMatchOp.usado = true;
                            t.smsMatchOp.usadoPor = `forn_${senderJid.split('@')[0]}`;
                            t.smsMatchOp.usadoEm = Date.now();
                            if (mainEngine && typeof mainEngine.registrarTransacaoComoUsada === 'function') {
                                mainEngine.registrarTransacaoComoUsada(t.txnId, destRef || '', t.valor, 'whatsapp_fornecimento', senderJid.split('@')[0]);
                            }
                        });
                        if (mainEngine && typeof mainEngine.salvarSmsPayments === 'function') mainEngine.salvarSmsPayments();
                    };

                    const refsLabel = txnsList.map(t => t.txnId).join(' + ');
                    addLog(`📥 [FORNECIMENTO COMPROVATIVO] Txn: ${refsLabel} | Valor: ${valorTotal}MT | Pacote: ${pkg.nome}`);

                    if (multiDest && multiDest.length >= 2) {
                        const totalSolMb = multiDest.reduce((acc, d) => acc + (Number(d.mb) || 0), 0);
                        const pagoMb = pkg.quantidade_mb ? Number(pkg.quantidade_mb) : 0;
                        if (pagoMb > 0 && totalSolMb > (pagoMb + 200)) {
                            const pagoGb = (pagoMb / 1024).toFixed(1);
                            const solGb = (totalSolMb / 1024).toFixed(1);
                            await sock.sendMessage(senderJid, {
                                text: `⚠️ *DIVERGÊNCIA NA DIVISÃO DE MEGAS*\n\n` +
                                      `💰 *Valor Pago:* *${valorTotal} MT* (${pagoGb} GB)\n` +
                                      `📦 *Total Pedido:* *${solGb} GB*\n\n` +
                                      `O total pedido nos números excede o pacote pago. Por favor, reenvie os números com as quantidades corretas!`
                            }, { quoted: msg });
                            continue;
                        }

                        const resumo = multiDest.map((d, i) => {
                            const lbl = d.mb >= 1024 ? `${(d.mb / 1024).toFixed(1)} GB` : `${d.mb} MB`;
                            return `${i + 1}. 📱 *${d.phone}* → *${lbl}*`;
                        }).join('\n');

                        await sock.sendMessage(senderJid, {
                            text: `✅ *COMPROVATIVO MULTI-DESTINO VALIDADO!*\n\n` +
                                  `📋 *Transação(ões):* \`${refsLabel}\`\n` +
                                  `💰 *Valor Total:* \`${valorTotal} MT\`\n` +
                                  `📦 *Envios (${multiDest.length}):*\n${resumo}\n\n` +
                                  `⏳ *Estado:* A despachar para o celular de fornecimento...`
                        }, { quoted: msg });

                        enviarNotificacaoGrupo(
                            `📥 *COMPROVATIVO MULTI-DESTINO — FORNECIMENTO*\n━━━━━━━━━━━━━━━━━━━\n` +
                            `📋 *Transação(ões):* \`${refsLabel}\`\n` +
                            `💰 *Valor Total:* *${valorTotal} MT*\n` +
                            `${resumo}\n` +
                            `👤 *Remetente:* \`${senderJid.split('@')[0]}\``
                        ).catch(() => {});

                        if (orderDispatchCallback) {
                            marcarTodosUsados(multiDest[0]?.phone || '');
                            multiDest.forEach((d, idx) => {
                                if (d.mb > 0) {
                                    orderDispatchCallback({
                                        orderId: `FORN-${txnId}-${idx + 1}`,
                                        txnId,
                                        numero: d.phone,
                                        quantidade: d.mb,
                                        modo: 'diario',
                                        tipo: 'fornecimento',
                                        isFornecimento: true,
                                        valor: Math.round(valorTotal / multiDest.length),
                                        jid: senderJid
                                    });
                                }
                            });
                        }
                        continue;
                    }

                    if (!singlePhone) {
                        marcarTodosUsados('aguardando_numero');
                        pendingCombinedForn.set(senderJid, {
                            txns: [],
                            valorTotal,
                            awaitingPhone: true,
                            pkg,
                            tipoFornec,
                            refsLabel,
                            txnId,
                            updatedAt: Date.now()
                        });
                        await sock.sendMessage(senderJid, {
                            text: `✅ *COMPROVATIVO VALIDADO!*\n\n` +
                                  `📋 *Transação(ões):* \`${refsLabel}\`\n` +
                                  `💰 *Valor Total:* \`${valorTotal} MT\`\n` +
                                  `📦 *Pacote:* *${pkg.nome}*\n\n` +
                                  `📲 *Para qual número deseja enviar?*\nResponda agora com o número (ex: \`84XXXXXXX\`).`
                        }, { quoted: msg });
                        continue;
                    }

                    await sock.sendMessage(senderJid, {
                        text: `✅ *COMPROVATIVO DE FORNECIMENTO DETETADO!*\n\n` +
                              `📋 *Transação(ões):* \`${refsLabel}\`\n` +
                              `💰 *Valor Total:* \`${valorTotal} MT\`\n` +
                              `📦 *Pacote:* *${pkg.nome}*\n` +
                              `📱 *Destino:* *${singlePhone}*\n` +
                              `⏳ *Estado:* O seu pedido está a ser processado!`
                    }, { quoted: msg });

                    enviarNotificacaoGrupo(
                        `📥 *NOVO COMPROVATIVO — FORNECIMENTO*\n━━━━━━━━━━━━━━━━━━━\n` +
                        `📋 *Transação(ões):* \`${refsLabel}\`\n` +
                        `💰 *Valor Total:* *${valorTotal} MT*\n` +
                        `📦 *Pacote:* *${pkg.nome}*\n` +
                        (singlePhone ? `📱 *Destino:* *${singlePhone}*\n` : '') +
                        `👤 *Remetente:* \`${senderJid.split('@')[0]}\``
                    ).catch(() => {});

                    if (orderDispatchCallback && singlePhone) {
                        marcarTodosUsados(singlePhone);
                        orderDispatchCallback({
                            orderId: `FORN-${txnId}`,
                            type: tipoFornec,
                            txnId,
                            valor: valorTotal,
                            pkg,
                            numero: singlePhone,
                            quantidade: pkg.quantidade_mb,
                            modo: tipoFornec === 'saldo' ? 'saldo' : 'diario',
                            tipo: tipoFornec,
                            porta_obrigatoria: tipoFornec === 'saldo' ? 8777 : undefined,
                            isFornecimento: true,
                            senderJid,
                            jid: senderJid,
                            raw: text
                        });
                    }
                }            }
        });

    } catch (err) {
        isConnecting = false;
        connectionStatus = 'error';
        addLog(`❌ [FORNECIMENTO ERRO]: ${err.message}`);
        console.error('❌ [FORNECIMENTO EXCEPTION]:', err);
    }
}

function getStatus() {
    return {
        session: 'fornecimento',
        status: connectionStatus,
        user: connectedUser,
        hasQr: !!currentQrBase64,
        qrImage: currentQrBase64
    };
}

async function sendTextMessage(jid, text, options = {}) {
    if (sock && connectionStatus === 'connected') {
        const payload = typeof text === 'string' ? { text } : { ...text };
        if (options && options.mentions && Array.isArray(options.mentions)) {
            payload.mentions = options.mentions;
        }
        return await sock.sendMessage(jid, payload);
    }
    throw new Error('WhatsApp Fornecimento não está conectado');
}

function getGrupoNotificacoes() {
    return getFornecimentoConfig().grupoNotif;
}

function getGrupoErros() {
    return getFornecimentoConfig().grupoErros;
}

async function enviarNotificacaoGrupo(texto) {
    try {
        const jid = getGrupoNotificacoes();
        if (sock && connectionStatus === 'connected' && jid) {
            await sock.sendMessage(jid, { text: texto });
            addLog(`🔔 [FORNECIMENTO NOTIF] Enviada para ${jid}`);
            return true;
        }
    } catch (e) {
        console.warn(`⚠️ [FORNECIMENTO NOTIF ERRO]: ${e.message}`);
    }
    return false;
}

async function enviarErroGrupo(texto) {
    try {
        const jid = getGrupoErros();
        if (sock && connectionStatus === 'connected' && jid) {
            await sock.sendMessage(jid, { text: texto });
            addLog(`🚨 [FORNECIMENTO ERRO] Enviado para ${jid}`);
            return true;
        }
    } catch (e) {
        console.warn(`⚠️ [FORNECIMENTO ERRO GRUPO]: ${e.message}`);
    }
    return false;
}

async function resetSession(db = null) {
    console.log('🔄 [FORNECIMENTO] Reset total da sessão solicitado.');
    try {
        if (sock) {
            try { sock.ev.removeAllListeners(); sock.ws?.close(); sock.end?.(undefined); } catch (e) {}
            sock = null;
        }
        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        }
        if (db) {
            try {
                const snap = await db.collection('whatsapp_fornecimento_auth').get();
                const batch = db.batch();
                snap.docs.forEach(doc => batch.delete(doc.ref));
                await batch.commit();
            } catch (e) {}
        }
        currentQrBase64 = null;
        connectionStatus = 'disconnected';
        connectedUser = null;
        setTimeout(() => startWhatsApp(orderDispatchCallback, db), 1500);
        return { success: true, message: 'Sessão de Fornecimento reiniciada com sucesso' };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

module.exports = {
    startWhatsApp,
    getStatus,
    resetSession,
    sendTextMessage,
    getGrupoNotificacoes,
    getGrupoErros,
    enviarNotificacaoGrupo,
    enviarErroGrupo,
    getRecentLogs: () => recentLogs
};
