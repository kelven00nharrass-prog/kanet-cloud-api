/**
 * ==============================================================================
 * KA-NET CLOUD WHATSAPP ENGINE — FORNECIMENTO (SESSÃO SECUNDÁRIA BAILEYS)
 * ==============================================================================
 * Atendimento dedicado e exclusivo para venda de megas/dados no atacado (Fornecimento),
 * parceiros e grandes revendedores.
 */

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const http = require('http');

let sock = null;
let currentQrBase64 = null;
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
    return DYN_CFG || {};
}

function getFornecimentoConfig() {
    const cfg = loadLiveBotConfig();
    let localCfg = {};
    try { localCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'local_config.json'), 'utf8')); } catch (_) {}
    const mpesaNum = cfg.FORNECIMENTO_MPESA_NUMBER || localCfg.mpesa_number || cfg.MPESA_NUMBER || '856268811';
    const mpesaName = cfg.FORNECIMENTO_MPESA_NAME || localCfg.mpesa_name || cfg.MPESA_NAME || 'Kelven Junior Anabela Nharrava';
    const emolaNum = cfg.FORNECIMENTO_EMOLA_NUMBER || localCfg.emola_number || cfg.EMOLA_NUMBER || '879691565';
    const emolaName = cfg.FORNECIMENTO_EMOLA_NAME || localCfg.emola_name || cfg.EMOLA_NAME || 'Kelven Junior Anabela Nharrava';
    const sysName = (localCfg.nome_sistema || cfg.NOME_SISTEMA || 'KA-NET').toUpperCase();
    return { cfg, mpesaNum, mpesaName, emolaNum, emolaName, sysName };
}

function isSenderMaster(msg, senderJid) {
    let localCfg = {};
    try { localCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'local_config.json'), 'utf8')); } catch (_) {}
    const cfg = loadLiveBotConfig();
    const senderClean = String(msg.key.participant || senderJid || '').split('@')[0].replace(/\D/g, '');
    const masterList = [
        localCfg.master_number,
        cfg.MASTER_NUMBER,
        cfg.ADMIN_NUMBER,
        ...(Array.isArray(cfg.MASTER_NUMBERS) ? cfg.MASTER_NUMBERS : []),
        ...(Array.isArray(localCfg.masters) ? localCfg.masters : [])
    ].map(n => String(n || '').replace(/\D/g, '')).filter(Boolean);
    return Boolean(msg.key.fromMe) || (senderClean && masterList.some(m => senderClean.endsWith(m) || m.endsWith(senderClean)));
}

// Faz um pedido HTTP ao servidor local (server.js) sem depender de axios
function httpLocal(method, path, body = null) {
    return new Promise((resolve, reject) => {
        const port = process.env.PORT || 3000;
        const data = body ? JSON.stringify(body) : null;
        const opts = {
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) }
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
    const { cfg, mpesaNum, mpesaName, emolaNum, emolaName, sysName } = getFornecimentoConfig();

    const tabInternet = (cfg.TABELAS_FORNECIMENTO_INTERNET && Object.keys(cfg.TABELAS_FORNECIMENTO_INTERNET).length > 0)
        ? cfg.TABELAS_FORNECIMENTO_INTERNET
        : {
            "254": { quantidade_mb: 10240, nome: "10.0 GB Fornecimento" },
            "508": { quantidade_mb: 20480, nome: "20.0 GB Fornecimento" },
            "762": { quantidade_mb: 30720, nome: "30.0 GB Fornecimento" },
            "1016": { quantidade_mb: 40960, nome: "40.0 GB Fornecimento" },
            "1270": { quantidade_mb: 51200, nome: "50.0 GB Fornecimento" },
            "1524": { quantidade_mb: 61440, nome: "60.0 GB Fornecimento" },
            "1778": { quantidade_mb: 71680, nome: "70.0 GB Fornecimento" },
            "2032": { quantidade_mb: 81920, nome: "80.0 GB Fornecimento" }
        };

    let internetBlock = '';
    const internetEntries = Object.entries(tabInternet).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [preco, pkg] of internetEntries) {
        const mb = pkg.quantidade_mb || pkg.quantidade || 0;
        const gbLabel = mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
        internetBlock += `│ 🔹 *${gbLabel.padEnd(7)}* ➔ *${preco} MT*\n`;
    }

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
           `  🚀 *${sysName} • FORNECIMENTO INTERNET*\n` +
           `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n` +
           `_Atendimento exclusivo para revendedores (Atacado)_\n\n` +
           `🌐 *PACOTES DE INTERNET (ATACADO)*\n` +
           `╭─────────────────────────────╮\n` +
           `${internetBlock}` +
           `╰─────────────────────────────╯\n\n` +
           `💳 *FORMAS DE PAGAMENTO*\n` +
           `▫️ *M-Pesa:* \`${mpesaNum}\` (${mpesaName})\n` +
           `▫️ *e-Mola:* \`${emolaNum}\` (${emolaName})\n\n` +
           `⚡ *COMO COMPRAR*\n` +
           `1️⃣ Transfira o valor exato do pacote.\n` +
           `2️⃣ Envie o comprovativo aqui para ativação automática.\n\n` +
           `💡 _Para ver a tabela de saldo/crédito, envie *Saldo* ou *Crédito*._\n` +
           `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
}

function getMenuSaldoFornecimento() {
    const { cfg, mpesaNum, mpesaName, emolaNum, emolaName, sysName } = getFornecimentoConfig();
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

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
           `  💳 *${sysName} • FORNECIMENTO DE SALDO*\n` +
           `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n` +
           `_Transferência de crédito Vodacom para revendedores_\n\n` +
           `💰 *TABELA DE SALDO (CRÉDITO)*\n` +
           `╭─────────────────────────────╮\n` +
           `${saldoBlock}` +
           `╰─────────────────────────────╯\n\n` +
           `💳 *FORMAS DE PAGAMENTO*\n` +
           `▫️ *M-Pesa:* \`${mpesaNum}\` (${mpesaName})\n` +
           `▫️ *e-Mola:* \`${emolaNum}\` (${emolaName})\n\n` +
           `⚡ *COMO COMPRAR*\n` +
           `1️⃣ Transfira o valor exato da tabela.\n` +
           `2️⃣ Envie o comprovativo aqui para entrega automática.\n\n` +
           `💡 _Para ver a tabela de internet, envie *Tabela*._\n` +
           `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
}

function getPagamentoFornecimento() {
    const { mpesaNum, mpesaName, emolaNum, emolaName, sysName } = getFornecimentoConfig();

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
           `  💳 *${sysName} • FORMAS DE PAGAMENTO*\n` +
           `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n` +
           `_Contas oficiais para pagamentos de Fornecimento_\n\n` +
           `📱 *M-PESA*\n` +
           `▫️ *Número:* \`${mpesaNum}\`\n` +
           (mpesaName ? `▫️ *Titular:* *${mpesaName}*\n\n` : '\n') +
           `📱 *E-MOLA*\n` +
           `▫️ *Número:* \`${emolaNum}\`\n` +
           (emolaName ? `▫️ *Titular:* *${emolaName}*\n\n` : '\n') +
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
        const { version } = await fetchLatestBaileysVersion();

        console.log(`🚀 [FORNECIMENTO] Iniciando Baileys WhatsApp Fornecimento v${version.join('.')}...`);

        sock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            auth: state,
            browser: ['Axion Fornecimento', 'Chrome', '1.0.0'],
            syncFullHistory: false,
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            getMessage: async () => ({ conversation: '' })
        });

        sock.ev.on('creds.update', async () => {
            await saveCreds();
            if (firestoreDbInstance) {
                backupAuthToFirestore(firestoreDbInstance);
            }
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
                addLog(`✅ WhatsApp Fornecimento CONECTADO com SUCESSO! Número: ${connectedUser}`);
                if (firestoreDbInstance) {
                    backupAuthToFirestore(firestoreDbInstance);
                }
            }
        });

        // Receptor de Mensagens
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const msg of messages) {
                if (!msg.message || msg.key.fromMe) continue;

                const senderJid = msg.key.remoteJid;
                const text = (msg.message.conversation ||
                              msg.message.extendedTextMessage?.text ||
                              msg.message.imageMessage?.caption || '').trim();

                if (!text) continue;

                const textLower = text.toLowerCase();

                // ── COMANDO .fila (VER FILA DE ORDENS) ──
                if (textLower === '.fila' || textLower === '!fila' || textLower === '/fila' || textLower === 'fila') {
                    if (!isSenderMaster(msg, senderJid)) {
                        await sock.sendMessage(senderJid, { text: '🚫 *ACESSO NEGADO*\n⚠️ Comando restrito ao Administrador Master.' }, { quoted: msg });
                        continue;
                    }
                    try {
                        const data = await httpLocal('GET', '/api/orders');
                        const orders = Array.isArray(data.orders) ? data.orders : [];
                        const pending  = orders.filter(o => o.status === 'pending');
                        const assigned = orders.filter(o => o.status === 'assigned' || o.status === 'processing');
                        const done     = orders.filter(o => o.status === 'completed');
                        const failed   = orders.filter(o => o.status === 'failed' || o.status === 'cancelled' || o.status === 'expired');

                        const fmt = (list, max = 5) => list.slice(0, max).map(o => {
                            const isForn = o.isFornecimento ? '🏭' : '🛒';
                            return `${isForn} \`${(o.id || o.ref || '').slice(-10)}\` • *${o.numero || '?'}* • ${o.volume || o.quantidade + 'MB'} • _${o.status}_`;
                        }).join('\n') || '_nenhuma_';

                        let msg2 = `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n`;
                        msg2 +=    `  📋 *FILA DE ORDENS — KA-NET*\n`;
                        msg2 +=    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n`;
                        msg2 +=    `🟡 *PENDENTES (${pending.length})*\n${fmt(pending)}\n\n`;
                        msg2 +=    `🔵 *EM PROCESSO (${assigned.length})*\n${fmt(assigned)}\n\n`;
                        msg2 +=    `✅ *CONCLUÍDAS (${done.length})*\n${fmt(done)}\n\n`;
                        msg2 +=    `❌ *FALHADAS/CANCELADAS (${failed.length})*\n${fmt(failed)}\n\n`;
                        msg2 +=    `📊 *Total na fila:* ${orders.length} ordens\n`;
                        msg2 +=    `🏭 _🏭 = Fornecimento  |  🛒 = Retalho_\n`;
                        msg2 +=    `💡 _Para limpar: .limpafila [pending|failed|all]_\n`;
                        msg2 +=    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
                        await sock.sendMessage(senderJid, { text: msg2 }, { quoted: msg });
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao obter fila: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // ── COMANDO .limpafila (LIMPAR FILA DE ORDENS) ──
                if (textLower.startsWith('.limpafila') || textLower.startsWith('!limpafila') || textLower.startsWith('/limpafila')) {
                    if (!isSenderMaster(msg, senderJid)) {
                        await sock.sendMessage(senderJid, { text: '🚫 *ACESSO NEGADO*\n⚠️ Comando restrito ao Administrador Master.' }, { quoted: msg });
                        continue;
                    }

                    // tipo: pending | failed | all  (default: failed)
                    const arg = text.replace(/^[.!/]limpafila\s*/i, '').trim().toLowerCase();
                    const tipo = ['pending', 'failed', 'all', 'finalized'].includes(arg) ? arg : 'failed';

                    const labels = { pending: 'PENDENTES', failed: 'FALHADAS/CANCELADAS', all: 'TODAS', finalized: 'CONCLUÍDAS/CANCELADAS' };

                    try {
                        const data = await httpLocal('POST', `/api/orders/clear?type=${tipo}`);
                        await sock.sendMessage(senderJid, {
                            text: `🧹 *FILA LIMPA — ${labels[tipo] || tipo.toUpperCase()}*\n━━━━━━━━━━━━━━━━━━━\n` +
                                  `🗑️ *Removidas:* ${data.cleared ?? '?'} ordens\n` +
                                  `📋 *Restantes na fila:* ${data.remaining ?? '?'}\n\n` +
                                  `💡 _Tipos disponíveis: .limpafila failed | pending | all_`
                        }, { quoted: msg });
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao limpar fila: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // Comando .addpagamento diretamente na sessão de Fornecimento (Admin Master)
                if (textLower.startsWith('.addpagamento') || textLower.startsWith('!addpagamento') || textLower.startsWith('/addpagamento')) {
                    if (!isSenderMaster(msg, senderJid)) {
                        await sock.sendMessage(senderJid, { text: '🚫 *ACESSO NEGADO*\n⚠️ Comando restrito ao Administrador Master.' }, { quoted: msg });
                        continue;
                    }

                    const body = text.replace(/^[.!/]addpagamento\s*/i, '').trim();
                    const parts = body.split(/\s+/);
                    if (parts.length >= 3) {
                        const tipo = parts[0].toLowerCase().replace(/[^a-z]/g, '');
                        const num = parts[1].replace(/\D/g, '');
                        const nomeTitular = parts.slice(2).join(' ').trim();

                        if ((tipo.includes('mpesa') || tipo.includes('emola')) && num.length >= 9 && nomeTitular) {
                            try {
                                const mainEngine = require('./baileys_engine');
                                const targetCfg = (mainEngine && mainEngine.DYN_CFG) ? mainEngine.DYN_CFG : loadLiveBotConfig();
                                if (tipo.includes('mpesa')) {
                                    targetCfg.FORNECIMENTO_MPESA_NUMBER = num;
                                    targetCfg.FORNECIMENTO_MPESA_NAME = nomeTitular;
                                } else {
                                    targetCfg.FORNECIMENTO_EMOLA_NUMBER = num;
                                    targetCfg.FORNECIMENTO_EMOLA_NAME = nomeTitular;
                                }
                                if (mainEngine && typeof mainEngine.salvarBotConfig === 'function') {
                                    mainEngine.salvarBotConfig();
                                } else {
                                    const content = '// GERADO PELO SISTEMA AXION CLOUD\nmodule.exports = ' + JSON.stringify(targetCfg, null, 4) + ';\n';
                                    fs.writeFileSync(BOT_CONFIG_PATH, content, 'utf8');
                                }
                                const label = tipo.includes('mpesa') ? 'M-Pesa' : 'e-Mola';
                                await sock.sendMessage(senderJid, {
                                    text: `✅ *${label} do Fornecimento Atualizado!*\n\n📱 *Número:* \`${num}\`\n👤 *Titular:* *${nomeTitular}*`
                                }, { quoted: msg });
                            } catch (e) {
                                await sock.sendMessage(senderJid, { text: `⚠️ Erro ao guardar pagamento: ${e.message}` }, { quoted: msg });
                            }
                            continue;
                        }
                    }

                    await sock.sendMessage(senderJid, {
                        text: '💡 *USO DO .addpagamento NO FORNECIMENTO*\n\n`.addpagamento mpesa 841234567 Nome do Titular`\n`.addpagamento emola 861234567 Nome do Titular`'
                    }, { quoted: msg });
                    continue;
                }

                // Comando .addtabela diretamente na sessão de Fornecimento (Admin Master)
                if (textLower.startsWith('.addtabela') || textLower.startsWith('!addtabela')) {
                    if (!isSenderMaster(msg, senderJid)) {
                        await sock.sendMessage(senderJid, { text: '🚫 *ACESSO NEGADO*\n⚠️ Comando restrito ao Administrador Master.' }, { quoted: msg });
                        continue;
                    }

                    let body = text.replace(/^[.!]addtabela\s*/i, '').trim();
                    if (!body) {
                        await sock.sendMessage(senderJid, {
                            text: '💡 *USO DO .addtabela NO FORNECIMENTO*\n\nCole a tabela após o comando:\n`.addtabela\nTabela de Fornecimento\n10.0 GB ➤ 254 MT`'
                        }, { quoted: msg });
                        continue;
                    }

                    if (!/FORNEC|SALDO|DI[AÁ]R|SEMAN|MENS|ILIMIT|TUDO\s*TOP/i.test(body)) {
                        body = `TABELA DE FORNECIMENTO\n${body}`;
                    }

                    try {
                        const mainEngine = require('./baileys_engine');
                        if (mainEngine && typeof mainEngine.processarAddTabelaCompleta === 'function') {
                            const res = mainEngine.processarAddTabelaCompleta(body, null);
                            await sock.sendMessage(senderJid, { text: res }, { quoted: msg });
                        } else {
                            await sock.sendMessage(senderJid, { text: '⚠️ Motor principal indisponível para gravar a tabela.' }, { quoted: msg });
                        }
                    } catch (e) {
                        await sock.sendMessage(senderJid, { text: `⚠️ Erro ao aplicar tabela: ${e.message}` }, { quoted: msg });
                    }
                    continue;
                }

                // Comando de Formas de Pagamento (Fornecimento)
                if (['pagamento', 'pagamentos', '#pagamento', 'formas de pagamento', 'forma de pagamento', 'conta', 'contas', 'mpesa', 'm-pesa', 'emola', 'e-mola'].some(k => textLower === k || textLower.startsWith(k + ' '))) {
                    await sock.sendMessage(senderJid, { text: getPagamentoFornecimento() }, { quoted: msg });
                    continue;
                }

                // Comando de Tabela de Saldo / Crédito (Fornecimento)
                if (['saldo', '#saldo', 'credito', 'crédito', '#credito', '#crédito', 'tabela saldo', 'tabela de saldo', 'tabela credito', 'tabela crédito'].some(k => textLower === k || textLower.startsWith(k + ' '))) {
                    await sock.sendMessage(senderJid, { text: getMenuSaldoFornecimento() }, { quoted: msg });
                    continue;
                }

                // Comandos de Ajuda / Menu / Tabela de Internet de Fornecimento
                if (['menu', '#menu', 'fornecimento', '#fornecimento', 'tabela', 'internet', 'precos', 'preços', 'ola', 'olá', 'bom dia', 'boa tarde', 'boa noite', 'ajuda'].some(k => textLower === k || textLower.startsWith(k + ' '))) {
                    await sock.sendMessage(senderJid, { text: getMenuFornecimento() }, { quoted: msg });
                    continue;
                }

                // ── COMANDO .enviar (ENVIO MANUAL DE MEGAS — FORNECIMENTO) ──
                if (textLower.startsWith('.enviar') || textLower.startsWith('!enviar') || textLower.startsWith('/enviar')) {
                    if (!isSenderMaster(msg, senderJid)) {
                        await sock.sendMessage(senderJid, { text: '🚫 *ACESSO NEGADO*\n⚠️ Comando restrito ao Administrador Master.' }, { quoted: msg });
                        continue;
                    }

                    const body = text.replace(/^[.!/]enviar\s*/i, '').trim();
                    const parts = body.split(/\s+/);

                    if (parts.length >= 2) {
                        let numDest = '';
                        let megas = 0;

                        const p0 = parts[0].replace(/\D/g, '').replace(/^258/, '');
                        const p1 = parts[1].replace(/\D/g, '').replace(/^258/, '');

                        if (p0.length >= 9 && /^8[234567]/.test(p0)) {
                            numDest = p0;
                            megas = parseInt(p1);
                        } else if (p1.length >= 9 && /^8[234567]/.test(p1)) {
                            megas = parseInt(p0);
                            numDest = p1;
                        }

                        if (numDest && megas > 0) {
                            const orderId = 'FORN-MANUAL-' + Date.now();
                            addLog(`👑 [FORNECIMENTO .enviar] Destino: ${numDest} | Megas: ${megas} MB | Ref: ${orderId}`);
                            await sock.sendMessage(senderJid, {
                                text: `⚡ *ENVIO MANUAL DISPACHADO!*\n━━━━━━━━━━━━━━━━━━━\n` +
                                      `📱 Destino: *${numDest}*\n` +
                                      `📦 Quantidade: *${megas} MB*\n` +
                                      `🆔 Ordem: \`${orderId}\`\n\n` +
                                      `⏳ A enviar ordem ao celular ativo...`
                            }, { quoted: msg });

                            if (orderDispatchCallback) {
                                orderDispatchCallback({
                                    orderId,
                                    numero: numDest,
                                    quantidade: megas,
                                    modo: 'diario',
                                    isFornecimento: true,
                                    jid: senderJid
                                });
                            }
                            continue;
                        }
                    }

                    await sock.sendMessage(senderJid, {
                        text: '💡 *Formato:* `.enviar [número] [MB]`\n_Exemplo:_ `.enviar 841234567 1024`'
                    }, { quoted: msg });
                    continue;
                }

                // ── COMANDO .enviarsaldo (ENVIO MANUAL DE SALDO — FORNECIMENTO) ──
                if (textLower.startsWith('.enviarsaldo') || textLower.startsWith('!enviarsaldo') || textLower.startsWith('/enviarsaldo')) {
                    if (!isSenderMaster(msg, senderJid)) {
                        await sock.sendMessage(senderJid, { text: '🚫 *ACESSO NEGADO*\n⚠️ Comando restrito ao Administrador Master.' }, { quoted: msg });
                        continue;
                    }

                    const body = text.replace(/^[.!/]enviarsaldo\s*/i, '').trim();
                    const parts = body.split(/\s+/);

                    if (parts.length >= 2) {
                        let numDest = '';
                        let valorSaldo = 0;

                        const p0 = parts[0].replace(/\D/g, '').replace(/^258/, '');
                        const p1 = parts[1].replace(/\D/g, '').replace(/^258/, '');

                        if (p0.length === 9 && /^8[234567]/.test(p0)) {
                            numDest = p0;
                            valorSaldo = Math.round(parseFloat(parts[1].replace(',', '.')));
                        } else if (p1.length === 9 && /^8[234567]/.test(p1)) {
                            valorSaldo = Math.round(parseFloat(parts[0].replace(',', '.')));
                            numDest = p1;
                        }

                        if (numDest && valorSaldo > 0) {
                            const orderId = 'FORN-SALDO-' + Date.now();
                            addLog(`💳 [FORNECIMENTO .enviarsaldo] Destino: ${numDest} | Saldo: ${valorSaldo} MT | Ref: ${orderId}`);
                            await sock.sendMessage(senderJid, {
                                text: `💳 *ENVIO MANUAL DE SALDO DISPACHADO!*\n━━━━━━━━━━━━━━━━━━━\n` +
                                      `📱 Destino: *${numDest}*\n` +
                                      `💵 Saldo: *${valorSaldo} MT*\n` +
                                      `🆔 Ordem: \`${orderId}\`\n\n` +
                                      `⏳ A enviar ordem para a Porta 8777...`
                            }, { quoted: msg });

                            if (orderDispatchCallback) {
                                orderDispatchCallback({
                                    orderId,
                                    numero: numDest,
                                    quantidade: valorSaldo,
                                    modo: 'saldo',
                                    tipo: 'saldo',
                                    input_val: String(valorSaldo),
                                    porta_obrigatoria: 8777,
                                    permite_retry: true,
                                    isFornecimento: true,
                                    jid: senderJid
                                });
                            }
                            continue;
                        }
                    }

                    await sock.sendMessage(senderJid, {
                        text: '💡 *Formato:* `.enviarsaldo [número] [MT]`\n_Exemplo:_ `.enviarsaldo 841234567 100`'
                    }, { quoted: msg });
                    continue;
                }

                // Deteção de Comprovativo M-Pesa / e-Mola para Fornecimento
                const mpesaMatch = text.match(/([A-Z0-9]{10,12})\s*Confirmado\.?\s*(?:Voce\s+transferiu|Transferiste)\s*([\d,.]+)\s*MT/i) ||
                                   text.match(/Confirmado\.\s*([\d,.]+)\s*MT\s*transferido\s*para.*(?:Ref|TxId|Transaccao)[:\s]*([A-Z0-9]+)/i);

                if (mpesaMatch) {
                    const valorStr = (mpesaMatch[1].match(/^\d/) ? mpesaMatch[1] : mpesaMatch[2]).replace(',', '.');
                    const txnId = mpesaMatch[1].match(/^\d/) ? mpesaMatch[2] : mpesaMatch[1];
                    const valor = parseFloat(valorStr);
                    const vKey = String(Math.round(valor));
                    const cfg = loadLiveBotConfig();
                    const pkgInternet = cfg.TABELAS_FORNECIMENTO_INTERNET && cfg.TABELAS_FORNECIMENTO_INTERNET[vKey];
                    const pkgSaldo = cfg.TABELAS_FORNECIMENTO && cfg.TABELAS_FORNECIMENTO[vKey];
                    const pkg = pkgInternet || pkgSaldo || null;
                    const tipoFornec = pkgInternet ? 'fornecimento' : (pkgSaldo ? 'saldo' : 'fornecimento');

                    addLog(`📥 [FORNECIMENTO COMPROVATIVO] Txn: ${txnId} | Valor: ${valor} MT | Pacote: ${pkg ? pkg.nome : 'Personalizado'} de ${senderJid}`);

                    // Notificar entrega se corresponder a pacote de fornecimento
                    await sock.sendMessage(senderJid, {
                        text: `✅ *COMPROVATIVO DE FORNECIMENTO DETETADO!* \n\n` +
                              `📋 *Transação:* \`${txnId}\`\n` +
                              `💰 *Valor:* \`${valor} MT\`\n` +
                              (pkg ? `📦 *Pacote:* *${pkg.nome}*\n` : '') +
                              `⏳ *Estado:* O seu pedido está a ser processado pela central Axion!`
                    }, { quoted: msg });

                    if (orderDispatchCallback) {
                        orderDispatchCallback({
                            type: tipoFornec,
                            txnId,
                            valor,
                            pkg,
                            senderJid,
                            raw: text
                        });
                    }
                }
            }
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

async function resetSession(db = null) {
    console.log('🔄 [FORNECIMENTO] Reset total da sessão solicitado.');
    try {
        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.ws?.close();
                sock.end?.(undefined);
            } catch (e) {}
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
    getRecentLogs: () => recentLogs
};
