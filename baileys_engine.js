/**
 * ==============================================================================
 * axion CLOUD WHATSAPP ENGINE (POWERED BY BAILEYS) - 100% BOT ORIGINAL
 * ==============================================================================
 * - Estrutura idêntica de tabelas, menus, boas-vindas, formas de pagamento
 * - Suporta TODOS os comandos do painel de ajuda:
 *   • .addtabela (Modo 1: colar tabela formatada / Modo 2: individual)
 *   • .addpagamento (Atualizar M-Pesa e e-Mola)
 *   • .enviar [numero] [MB] (Envio manual instantâneo)
 *   • .comandos / !comandos / /comandos / ajuda (Painel completo)
 *   • !hoje, !vendas, !amanha, !relatorio, .leads
 *   • .manutencao, .online, /status, !status, /limpar, /tentar [ref]
 *   • !abrir, !fechar, .banir, .desbanir, .banidos, .idgrupo
 *   • !convite, !indicado, .meuplano, .estudante
 *   • Comprovativos M-Pesa e e-Mola automáticos
 */

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, downloadMediaMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const geminiAI = require('./gemini_ai');
const customerServices = require('./customer_services');

let _waJarvisInstance = null;
function getWhatsAppJarvis() {
    if (_waJarvisInstance) return _waJarvisInstance;
    try {
        const { createJarvisService } = require('./src/services/jarvisService');
        _waJarvisInstance = createJarvisService({
            rootDir: __dirname,
            getDb: () => (typeof dbRef !== 'undefined' ? dbRef : null),
            getBaileys: () => ({ sendWhatsAppMessage: (p, m) => enviarMensagemDireta(p, m) })
        });
    } catch (e) {
        console.warn('⚠️ [WA JARVIS] Indisponível:', e.message);
        _waJarvisInstance = null;
    }
    return _waJarvisInstance;
}

let sock = null;
let currentQrBase64 = null;
let connectionStatus = 'connecting';
let connectedUser = null;
let orderDispatchCallback = null;
let modoManutencao = false;
let botSilenciado = false;
const maintenanceQueue = []; // Mensagens recebidas durante manutenção para processar ao voltar .online
const maintenanceReplyCooldown = new Map(); // jid -> timestamp (evita spam em grupos)
const waitingBuyers = new Set(); // JIDs à espera de reposição de stock/reset de portas

function addWaitingBuyer(jid) {
    if (jid) waitingBuyers.add(jid);
}

async function getSystemHealthSummary() {
    if (modoManutencao) {
        return {
            canBuyDaily: false,
            reason: 'manutencao',
            queueCount: 0,
            summaryText: 'Sistema em manutenção temporária.'
        };
    }
    try {
        const localPort = process.env.PORT || 3000;
        const [devRes, ordRes] = await Promise.all([
            fetch(`http://127.0.0.1:${localPort}/api/devices`, { signal: AbortSignal.timeout(2500) }),
            fetch(`http://127.0.0.1:${localPort}/api/orders`, { signal: AbortSignal.timeout(2500) })
        ]);
        const devData = await devRes.json().catch(() => ({}));
        const ordData = await ordRes.json().catch(() => ({}));
        const devs = Array.isArray(devData.devices) ? devData.devices : [];
        const dailyDevs = devs.filter(d => d && Number(d.porta) !== 8077 && Number(d.porta) !== 8777 && Number(d.porta) !== 8090);
        const onlineDaily = dailyDevs.filter(d => d.online);
        const aptDaily = onlineDaily.filter(d => d.is_apto && !d.sem_saldo && !d.limite_atingido && (Number(d.saldo_mb) || 0) >= 100);
        const pendingOrders = (ordData.summary && (Number(ordData.summary.pendentes) || 0) + (Number(ordData.summary.activos) || 0)) || 0;

        if (onlineDaily.length === 0) {
            return {
                canBuyDaily: false,
                reason: 'offline',
                queueCount: pendingOrders,
                summaryText: `Nenhum celular diário online neste momento. Pedidos na fila: ${pendingOrders}.`
            };
        }
        if (aptDaily.length === 0) {
            return {
                canBuyDaily: false,
                reason: 'limite_ou_sem_saldo',
                queueCount: pendingOrders,
                summaryText: `Os ${onlineDaily.length} celulares diários atingiram o limite de transferência ou estão sem saldo/stock no momento (0 portas livres). Pedidos na fila: ${pendingOrders}.`
            };
        }
        const totalGb = (aptDaily.reduce((acc, d) => acc + (Number(d.saldo_mb) || 0), 0) / 1024).toFixed(1);
        return {
            canBuyDaily: true,
            reason: 'ok',
            queueCount: pendingOrders,
            summaryText: `${aptDaily.length} celular(es) diário(s) online e livres com ~${totalGb} GB disponíveis. Pedidos na fila: ${pendingOrders}.`
        };
    } catch (_) {
        return {
            canBuyDaily: true,
            reason: 'ok',
            queueCount: 0,
            summaryText: 'Sistema online e operacional.'
        };
    }
}

async function notificarSistemaLiberado(motivo = 'reset') {
    if (!sock || connectionStatus !== 'connected') return;
    if (waitingBuyers.size === 0 && motivo !== 'force') return;
    const targets = Array.from(waitingBuyers);
    waitingBuyers.clear();

    const msgCliente =
        `🟢✨ *BOAS NOTÍCIAS!* ✨🟢\n\n` +
        `Os cartões já foram trocados e as portas estão livres novamente! 🚀\n` +
        `Já podes se sentir à vontade para fazer a tua compra — estamos a despachar na hora! 📲`;

    for (const targetJid of targets) {
        try {
            await sock.sendMessage(targetJid, { text: msgCliente });
        } catch (_) {}
    }

    try {
        await broadcastToGroupsWithAll(
            `🟢⚡ *PORTAS LIBERADAS — PODE COMPRAR À VONTADE!* 📶\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `Os cartões já foram trocados e o sistema está 100% livre para novas recargas!\n\n` +
            `Podem enviar os vossos pedidos normalmente. 🚀\n` +
            `@all`
        );
    } catch (_) {}
    addLog(`🟢 [SISTEMA LIBERADO] ${targets.length} cliente(s) em espera + grupos notificados.`);
}

const AUTH_DIR = path.join(__dirname, '..', 'auth_info_baileys');
if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
}

// ══════════════════════════════════════════════════
// CONFIGURAÇÕES E BANCO LOCAL
// ══════════════════════════════════════════════════
const BOT_CONFIG_PATH = path.join(__dirname, 'bot_config.js');
const LOCAL_CONFIG_PATH = path.join(__dirname, 'local_config.json');
const TRANSACOES_DB_PATH = path.join(__dirname, 'transacoes_db.json');
const SMS_PAYMENTS_DB_PATH = path.join(__dirname, 'sms_payments_db.json');
const AGUARDANDO_OPERADORA_DB_PATH = path.join(__dirname, 'aguardando_operadora_db.json');
const CONCORRENTES_DB_PATH = path.join(__dirname, 'concorrentes_db.json');

const securityDb = require('./security_db');

function isLicenseModeAllowed(modeId) {
    const tok = String(process.env.LICENSE_TOKEN || '').trim();
    if (!tok || tok.toLowerCase() === 'master') return true;
    const feat = global.KANET_LICENSE_FEATURES;
    if (!feat || !Array.isArray(feat.modes)) return true;
    const alias = { guardian: 'escudo', attendant: 'atendente', autopilot: 'piloto', loyalty: 'fidelidade' };
    const m = alias[String(modeId || '').toLowerCase()] || String(modeId || '').toLowerCase();
    return feat.modes.includes(m);
}

function getLicenseMaxTables() {
    const tok = String(process.env.LICENSE_TOKEN || '').trim();
    if (!tok || tok.toLowerCase() === 'master') return 9999;
    const feat = global.KANET_LICENSE_FEATURES;
    if (!feat || feat.maxTables === undefined || feat.maxTables === -1) return 9999;
    return Number(feat.maxTables) || 1;
}
let DYN_CFG = {};
let LOCAL_CFG = {};
const banidosSet = new Set(securityDb.getLists().banidos);

function carregarBlacklistConcorrentes() {
    return securityDb.getBlockedSetForSystem('revenda');
}

function salvarBlacklistConcorrentes(cSet) {
    try {
        for (const n of cSet) securityDb.addNumber('concorrentes_revenda', n);
        return true;
    } catch (_) {
        return false;
    }
}
const clientesLeads = new Set();
const historicoVendas = [];
const transacoesProcessadas = new Set();
const transacoesProcessadasMap = new Map(); // txn_id -> { sender, jid, status: 'locked'|'completed', valor, timestamp }
const smsPaymentsMap = new Map(); // txn_id -> { txn_id, valor, remetente, metodo, raw_sms, timestamp, usado: boolean }
const aguardandoOperadora = new Map(); // txn_id -> { txn_id, valor, metodo, metodoNome, jid, senderNumber, nomeCliente, numDestino, pacote, timestamp, timer }
const recentLogs = [];
function addLog(msg) {
    const entry = `[${new Date().toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo' })}] ${msg}`;
    console.log(entry);
    recentLogs.unshift(entry);
    if (recentLogs.length > 50) recentLogs.pop();
}

const recentInboxMessages = [];
function recordInboxMessage({ jid, senderNumber, senderName, isGroup, text }) {
    if (!text) return;
    recentInboxMessages.push({
        jid: String(jid || ''),
        sender: String(senderNumber || ''),
        senderName: String(senderName || 'Cliente'),
        isGroup: Boolean(isGroup),
        text: String(text).slice(0, 1000),
        timestamp: new Date().toISOString()
    });
    if (recentInboxMessages.length > 150) recentInboxMessages.shift();
}

function getRecentInbox(fromFilter = '', limit = 15) {
    const f = String(fromFilter || '').toLowerCase().trim();
    const lim = Math.min(Math.max(Number(limit) || 15, 1), 50);
    const list = f
        ? recentInboxMessages.filter(
              m =>
                  m.sender.toLowerCase().includes(f) ||
                  m.senderName.toLowerCase().includes(f) ||
                  m.jid.toLowerCase().includes(f)
          )
        : recentInboxMessages;
    return list.slice(-lim);
}

function carregarTransacoes() {
    try {
        if (fs.existsSync(TRANSACOES_DB_PATH)) {
            const data = JSON.parse(fs.readFileSync(TRANSACOES_DB_PATH, 'utf8'));
            for (const [id, val] of Object.entries(data)) {
                transacoesProcessadasMap.set(id, val);
                transacoesProcessadas.add(id);
            }
            console.log(`🔒 [ANTI-FRAUDE] ${transacoesProcessadasMap.size} transações carregadas do banco de proteção.`);
        }
    } catch (e) {
        console.error('❌ Erro ao carregar transacoes_db.json:', e.message);
    }
}

function salvarTransacoes() {
    try {
        // Proteção de armazenamento: manter no máximo as últimas 5.000 transações
        while (transacoesProcessadasMap.size > 5000) {
            const firstKey = transacoesProcessadasMap.keys().next().value;
            transacoesProcessadasMap.delete(firstKey);
            transacoesProcessadas.delete(firstKey);
        }
        const obj = {};
        for (const [id, val] of transacoesProcessadasMap.entries()) {
            obj[id] = val;
        }
        fs.writeFileSync(TRANSACOES_DB_PATH, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.error('❌ Erro ao salvar transacoes_db.json:', e.message);
    }
    // ── Backup Firebase: só guarda a última transação (chamada após cada nova transação) ──
    if (firestoreDbInstance) {
        const ultima = Array.from(transacoesProcessadasMap.entries()).pop();
        if (ultima) {
            const [txnId, dados] = ultima;
            firestoreDbInstance.collection('transacoes_processadas').doc(txnId).set(dados)
                .catch(e => console.warn('⚠️ [FIREBASE] Erro ao salvar transacao:', e.message));
        }
    }
}

function carregarSmsPayments() {
    try {
        if (fs.existsSync(SMS_PAYMENTS_DB_PATH)) {
            const data = JSON.parse(fs.readFileSync(SMS_PAYMENTS_DB_PATH, 'utf8'));
            for (const [id, val] of Object.entries(data)) {
                smsPaymentsMap.set(id, val);
            }
            console.log(`📥 [SMS DB] ${smsPaymentsMap.size} confirmações da operadora carregadas.`);
        }
    } catch (e) {
        console.error('❌ Erro ao carregar sms_payments_db.json:', e.message);
    }
}

function salvarSmsPayments() {
    try {
        // Proteção de armazenamento: manter no máximo os últimos 5.000 SMS
        while (smsPaymentsMap.size > 5000) {
            const firstKey = smsPaymentsMap.keys().next().value;
            smsPaymentsMap.delete(firstKey);
        }
        const obj = {};
        for (const [id, val] of smsPaymentsMap.entries()) {
            obj[id] = val;
        }
        fs.writeFileSync(SMS_PAYMENTS_DB_PATH, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.error('❌ Erro ao salvar sms_payments_db.json:', e.message);
    }
    // ── Backup Firebase: guarda o último SMS de pagamento recebido ──
    if (firestoreDbInstance) {
        const ultima = Array.from(smsPaymentsMap.entries()).pop();
        if (ultima) {
            const [txnId, dados] = ultima;
            firestoreDbInstance.collection('sms_payments').doc(txnId).set({
                ...dados,
                txn_id: txnId,
                processedAt: dados.processedAt || new Date().toISOString()
            }).catch(e => console.warn('⚠️ [FIREBASE] Erro ao salvar sms_payment:', e.message));
        }
    }
}

function carregarConfigs() {
    try {
        if (fs.existsSync(LOCAL_CONFIG_PATH)) {
            LOCAL_CFG = JSON.parse(fs.readFileSync(LOCAL_CONFIG_PATH, 'utf8'));
        }
    } catch (e) {
        console.warn('⚠️ [CONFIG] Erro ao carregar LOCAL_CONFIG:', e.message);
    }

    try {
        if (fs.existsSync(BOT_CONFIG_PATH)) {
            delete require.cache[require.resolve(BOT_CONFIG_PATH)];
            DYN_CFG = require(BOT_CONFIG_PATH);
        }
    } catch (e) {
        console.warn('⚠️ [CONFIG] Erro ao carregar BOT_CONFIG:', e.message);
    }

    if (!DYN_CFG.TABELAS) DYN_CFG.TABELAS = { '24hrs': {}, '2dias': {}, '3dias': {}, 'semanal': {}, 'mensal': {}, 'ilimitado': {}, 'saldo': {} };
    if (!DYN_CFG.PLANOS_ESPECIAIS) DYN_CFG.PLANOS_ESPECIAIS = {};
    if (!DYN_CFG.GRUPOS_FECHADOS) DYN_CFG.GRUPOS_FECHADOS = [];
    if (!DYN_CFG.TABELAS_GRUPO) DYN_CFG.TABELAS_GRUPO = {};
    if (DYN_CFG.CUSTO_GB_MT === undefined || DYN_CFG.CUSTO_GB_MT === null) DYN_CFG.CUSTO_GB_MT = 20;
    // Restaurar modo manutenção persistido
    if (DYN_CFG.MODO_MANUTENCAO !== undefined) modoManutencao = !!DYN_CFG.MODO_MANUTENCAO;

    carregarTransacoes();
    carregarSmsPayments();
    carregarAguardandoOperadora();
    limparDuplicatasTabelas();
}

carregarConfigs();

function salvarBotConfig() {
    try {
        DYN_CFG.CONFIG_UPDATED_AT = Date.now();
        const content = '// GERADO PELO SISTEMA AXION CLOUD\nmodule.exports = ' + JSON.stringify(DYN_CFG, null, 4) + ';\n';
        fs.writeFileSync(BOT_CONFIG_PATH, content, 'utf8');
        try {
            delete require.cache[require.resolve(BOT_CONFIG_PATH)];
        } catch (_) {}
    } catch (e) {
        console.error('❌ Erro ao salvar bot_config.js:', e.message);
    }
    // ✅ Persistência definitiva no Firestore (sem merge: true para refletir deleções e substituições completas)
    if (firestoreDbInstance) {
        firestoreDbInstance.collection('bot_settings').doc('pricing_tables').set(DYN_CFG)
            .then(() => console.log('☁️ [FIRESTORE] Tabelas salvas na nuvem com sucesso!'))
            .catch(e => console.warn('⚠️ [FIRESTORE] Erro ao salvar tabelas no Firestore:', e.message));
    }
}

function salvarLocalConfig() {
    try {
        LOCAL_CFG.config_updated_at = Date.now();
        fs.writeFileSync(LOCAL_CONFIG_PATH, JSON.stringify(LOCAL_CFG, null, 2), 'utf8');
    } catch (e) {
        console.error('❌ Erro ao salvar local_config.json:', e.message);
    }
    // ✅ Persistência definitiva no Firestore
    if (firestoreDbInstance) {
        firestoreDbInstance.collection('bot_settings').doc('local_config').set(LOCAL_CFG, { merge: true })
            .then(() => console.log('☁️ [FIRESTORE] Config local salva na nuvem com sucesso!'))
            .catch(e => console.warn('⚠️ [FIRESTORE] Erro ao salvar local_config no Firestore:', e.message));
    }
}

function limparDuplicatasTabelas() {
    let alterado = false;
    let totalRemovidos = 0;

    // Limpar chaves que não sejam grupos válidos (@g.us) de TABELAS_GRUPO
    if (DYN_CFG.TABELAS_GRUPO) {
        for (const k of Object.keys(DYN_CFG.TABELAS_GRUPO)) {
            if (!k.endsWith('@g.us')) {
                console.log(`🧹 [TABELAS_GRUPO] Removendo chave não-grupo inválida: ${k}`);
                delete DYN_CFG.TABELAS_GRUPO[k];
                alterado = true;
            }
        }
    }

    const alvos = [];
    if (DYN_CFG.TABELAS) alvos.push(DYN_CFG.TABELAS);
    if (DYN_CFG.TABELAS_GRUPO) {
        for (const grp of Object.values(DYN_CFG.TABELAS_GRUPO)) {
            if (grp && grp.TABELAS) alvos.push(grp.TABELAS);
            else if (grp) alvos.push(grp);
        }
    }

    for (const tabelas of alvos) {
        for (const tipo of ['24hrs', 'semanal', 'mensal', 'ilimitado']) {
            const tab = tabelas[tipo];
            if (!tab || typeof tab !== 'object') continue;
            const byVolume = {};
            for (const [precoStr, pkg] of Object.entries(tab)) {
                const mb = pkg.quantidade_mb || pkg.quantidade || 0;
                if (!mb) continue;
                if (!byVolume[mb]) byVolume[mb] = [];
                byVolume[mb].push({ preco: Number(precoStr), precoStr });
            }
            for (const [mb, entries] of Object.entries(byVolume)) {
                if (entries.length > 1) {
                    entries.sort((a, b) => a.preco - b.preco);
                    // Manter o menor preço (mais vantajoso para o cliente) e remover duplicatas
                    for (let i = 1; i < entries.length; i++) {
                        delete tab[entries[i].precoStr];
                        alterado = true;
                        totalRemovidos++;
                    }
                }
            }
        }
    }
    if (totalRemovidos > 0) {
        console.log(`🧹 [DEDUP TABELAS] ${totalRemovidos} entradas duplicadas removidas com sucesso.`);
    }
    return alterado;
}

function getMasterNumbers() {
    const list = new Set(['850401416', '856116039', '856268811', '856250039', '846250039']);
    if (LOCAL_CFG.master_number) {
        String(LOCAL_CFG.master_number).split(/[,;]/).forEach(n => list.add(n.trim().replace(/\D/g, '')));
    }
    if (DYN_CFG.MASTER_NUMBERS && Array.isArray(DYN_CFG.MASTER_NUMBERS)) {
        DYN_CFG.MASTER_NUMBERS.forEach(n => list.add(String(n).replace(/\D/g, '')));
    }
    // Integrar números master cadastrados pelos licenciados no Portal de Licenciamento
    try {
        const { getAllLicenses } = require('./licensing/license_manager');
        const activeLicenses = getAllLicenses().filter(l => l.status === 'active');
        for (const lic of activeLicenses) {
            if (Array.isArray(lic.masterNumbers)) {
                for (const m of lic.masterNumbers) {
                    if (m && m.number) {
                        list.add(String(m.number).replace(/\D/g, ''));
                    }
                }
            }
        }
    } catch (_) { }
    return Array.from(list);
}

function isMaster(numero) {
    if (!numero) return false;
    const clean = String(numero).replace(/\D/g, '');
    const clean9 = (clean.startsWith('258') && clean.length >= 11) ? clean.substring(3) : clean;

    // Números estritos do Criador / Kelven e LID autorizado do WhatsApp
    if (clean.includes('850401416') || clean.includes('856116039') || clean.includes('856268811') ||
        clean9.includes('850401416') || clean9.includes('856116039') || clean9.includes('856268811') ||
        clean.includes('216054655656152')) { // LID verificado do Kelven
        return true;
    }

    // Verificar lista dinâmica de LIDs autorizados
    if (DYN_CFG.MASTER_LIDS && Array.isArray(DYN_CFG.MASTER_LIDS)) {
        if (DYN_CFG.MASTER_LIDS.some(l => clean.includes(String(l).replace(/\D/g, '')))) return true;
    }

    const masters = getMasterNumbers();
    return masters.some(m => {
        const mClean = String(m).replace(/\D/g, '');
        const mClean9 = (mClean.startsWith('258') && mClean.length >= 11) ? mClean.substring(3) : mClean;
        return clean.includes(mClean9) || clean9.includes(mClean9) || mClean.includes(clean9);
    });
}

function getPaymentDetails() {
    return {
        mpesa_num: LOCAL_CFG.mpesa_number || DYN_CFG.MPESA_NUMBER || process.env.MPESA_NUMBER || '856268811',
        mpesa_name: LOCAL_CFG.mpesa_name || DYN_CFG.MPESA_NAME || process.env.MPESA_NAME || 'Kelven Junior Anabela Nharrava',
        emola_num: LOCAL_CFG.emola_number || DYN_CFG.EMOLA_NUMBER || process.env.EMOLA_NUMBER || '879691565',
        emola_name: LOCAL_CFG.emola_name || DYN_CFG.EMOLA_NAME || process.env.EMOLA_NAME || 'Kelven Junior Anabela Nharrava',
        bim_num: LOCAL_CFG.bim_number || DYN_CFG.BIM_NUMBER || process.env.BIM_NUMBER || '',
        bim_name: LOCAL_CFG.bim_name || DYN_CFG.BIM_NAME || process.env.BIM_NAME || ''
    };
}

function getSuporteDetails() {
    let supportNum = '856250039';
    if (LOCAL_CFG.support_number) {
        supportNum = String(LOCAL_CFG.support_number).split(',')[0].trim();
    } else if (DYN_CFG.support_number || DYN_CFG.SUPPORT_NUMBER) {
        supportNum = String(DYN_CFG.support_number || DYN_CFG.SUPPORT_NUMBER).split(',')[0].trim();
    } else if (LOCAL_CFG.master_number) {
        supportNum = String(LOCAL_CFG.master_number).split(',')[0].trim();
    } else if (DYN_CFG.master_number || DYN_CFG.admin_number) {
        supportNum = String(DYN_CFG.master_number || DYN_CFG.admin_number).split(',')[0].trim();
    }
    const sysName = LOCAL_CFG.nome_sistema || DYN_CFG.NOME_SISTEMA || 'Axion System';
    return { supportNum, sysName };
}

function getSaudacaoHora() {
    const hora = new Date().getUTCHours() + 2; // Maputo GMT+2
    const h = (hora >= 24) ? hora - 24 : hora;
    if (h >= 5 && h < 12) return 'Bom dia';
    if (h >= 12 && h < 18) return 'Boa tarde';
    return 'Boa noite';
}

function getGrupoNotificacoes() {
    return DYN_CFG.GRUPO_NOTIFICACOES || LOCAL_CFG.grupo_notificacoes || process.env.GRUPO_NOTIFICACOES || '120363409903708446@g.us';
}

function getGrupoErros() {
    return DYN_CFG.GRUPO_ERROS || LOCAL_CFG.grupo_erros || process.env.GRUPO_ERROS || '120363408450329444@g.us';
}

async function enviarNotificacaoGrupo(texto) {
    try {
        const jid = getGrupoNotificacoes();
        if (sock && connectionStatus === 'connected' && jid) {
            await sock.sendMessage(jid, { text: texto });
            addLog(`🔔 [GRUPO NOTIFICAÇÕES] Mensagem enviada para ${jid}`);
            return true;
        }
        addLog(`⚠️ [GRUPO NOTIFICAÇÕES SKIP] status=${connectionStatus} jid=${jid}`);
    } catch (e) {
        addLog(`⚠️ [GRUPO NOTIFICAÇÕES ERRO]: ${e.message}`);
    }
    return false;
}

async function enviarErroGrupo(texto) {
    try {
        const jid = getGrupoErros();
        if (sock && connectionStatus === 'connected' && jid) {
            await sock.sendMessage(jid, { text: texto });
            addLog(`🚨 [GRUPO ERROS] Mensagem enviada para ${jid}`);
            return true;
        }
        addLog(`⚠️ [GRUPO ERROS SKIP] status=${connectionStatus} jid=${jid}`);
    } catch (e) {
        addLog(`⚠️ [GRUPO ERROS ERRO]: ${e.message}`);
    }
    return false;
}

// ══════════════════════════════════════════════════
// MOTOR DE CONCILIAÇÃO INTELIGENTE (RECONCILIATION ENGINE)
// ══════════════════════════════════════════════════
function cleanTx(s) {
    return String(s || '').trim().toUpperCase();
}

function normalizeTx(s) {
    return cleanTx(s).replace(/[^A-Z0-9]/g, '');
}

/**
 * Compara dois IDs de transação de forma robusta e inteligente (suporta com/sem pontos, prefixos e sufixos)
 */
function matchTxnId(a, b) {
    if (!a || !b) return false;
    const ca = cleanTx(a);
    const cb = cleanTx(b);
    if (ca === cb) return true;

    const na = normalizeTx(ca);
    const nb = normalizeTx(cb);
    if (na === nb) return true;

    // Se ambos são códigos padrão PP (M-Pesa / e-Mola)
    if (na.startsWith('PP') && nb.startsWith('PP')) {
        // Se ambos têm pelo menos 12 caracteres e um contém o outro
        if (Math.min(na.length, nb.length) >= 12 && (na.includes(nb) || nb.includes(na))) {
            return true;
        }
        // Se ambos têm a mesma data (primeiro bloco) e o mesmo sufixo final único (ex: B03818)
        const partsA = ca.split('.');
        const partsB = cb.split('.');
        if (partsA.length === 3 && partsB.length === 3) {
            if (partsA[0] === partsB[0] && partsA[2] === partsB[2]) return true;
        }
    } else {
        // Códigos alfanuméricos padrão (ex: DHJ4L92EBZW)
        const minL = Math.min(na.length, nb.length);
        if (minL >= 8 && (na.includes(nb) || nb.includes(na))) return true;
    }
    return false;
}

let externalPaymentFinder = null;
function setPaymentFinder(finder) {
    externalPaymentFinder = finder;
}

function findSmsPayment(txnId) {
    if (!txnId) return null;
    const cleanId = cleanTx(txnId);
    if (smsPaymentsMap.has(cleanId)) {
        return smsPaymentsMap.get(cleanId);
    }
    for (const [k, p] of smsPaymentsMap.entries()) {
        if (matchTxnId(k, cleanId) || matchTxnId(p.txn_id, cleanId)) {
            return p;
        }
    }
    return null;
}

function findItemAguardandoOperadora(incomingTxnId) {
    if (!incomingTxnId) return null;
    const cleanId = cleanTx(incomingTxnId);
    if (aguardandoOperadora.has(cleanId)) {
        return { key: cleanId, item: aguardandoOperadora.get(cleanId) };
    }
    for (const [k, item] of aguardandoOperadora.entries()) {
        if (matchTxnId(k, cleanId) || matchTxnId(item.txn_id, cleanId)) {
            return { key: k, item };
        }
    }
    return null;
}

function findPendingPayment(jid, senderNumber, rawLidClean) {
    const directKey = `${jid}:${senderNumber}`;
    if (pendingPayments.has(directKey)) {
        return { key: directKey, pay: pendingPayments.get(directKey) };
    }
    if (pendingPayments.has(jid)) {
        return { key: jid, pay: pendingPayments.get(jid) };
    }
    for (const [key, pay] of pendingPayments.entries()) {
        if (pay.jid === jid) {
            if (pay.senderNumber === senderNumber || (rawLidClean && pay.rawLidClean === rawLidClean)) {
                return { key, pay };
            }
        }
    }
    return null;
}

function salvarAguardandoOperadora() {
    try {
        const obj = {};
        const now = Date.now();
        for (const [id, val] of aguardandoOperadora.entries()) {
            const { timer, ...rest } = val;
            if (now - (val.timestamp || 0) < 600_000) {
                obj[id] = rest;
            }
        }
        fs.writeFileSync(AGUARDANDO_OPERADORA_DB_PATH, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.warn('⚠️ [CACHE] Erro ao salvar aguardando_operadora_db.json:', e.message);
    }
}

function expirarItemAguardandoOperadora(txn_id) {
    try {
        if (aguardandoOperadora.has(txn_id)) {
            const item = aguardandoOperadora.get(txn_id);
            aguardandoOperadora.delete(txn_id);
            salvarAguardandoOperadora();
            console.log(`⏱️ [TIMER 10 MIN] Transação ${txn_id} não confirmada pela operadora em 10min. Notificando grupo.`);
            const origemMsg = (item.jid && item.jid.endsWith('@g.us')) ? 'Grupo WhatsApp' : 'Privado';
            enviarNotificacaoGrupo(
                `⏰ *COMPROVATIVO NÃO RECEBIDO DA OPERADORA (10 MIN)*\n` +
                `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                `🔖 *Ref:* \`${txn_id}\`\n` +
                `💳 *Valor:* *${item.valor} MT* (${item.metodoNome || 'M-Pesa/e-Mola'})\n` +
                `👤 *Cliente:* *${item.nomeCliente || 'Cliente'}* (${item.senderNumber || 'N/D'})\n` +
                `🏢 *Origem:* *${origemMsg}*\n` +
                `⏳ *Status:* Tempo limite de 10 min atingido sem confirmação por SMS da operadora.`
            );
        }
    } catch (err) {
        console.error('❌ Erro no timer de 10 minutos do comprovativo:', err);
    }
}

function carregarAguardandoOperadora() {
    try {
        if (fs.existsSync(AGUARDANDO_OPERADORA_DB_PATH)) {
            const data = JSON.parse(fs.readFileSync(AGUARDANDO_OPERADORA_DB_PATH, 'utf8'));
            const now = Date.now();
            for (const [id, val] of Object.entries(data)) {
                const elapsed = now - (val.timestamp || now);
                if (elapsed < 600_000) {
                    const remaining = 600_000 - elapsed;
                    const item = { ...val, timer: null };
                    item.timer = setTimeout(() => {
                        expirarItemAguardandoOperadora(id);
                    }, remaining);
                    aguardandoOperadora.set(id, item);
                }
            }
            if (aguardandoOperadora.size > 0) {
                console.log(`⏳ [CACHE] ${aguardandoOperadora.size} comprovativos aguardando operadora restaurados com sucesso.`);
            }
        }
    } catch (e) {
        console.warn('⚠️ [CACHE] Erro ao carregar aguardando_operadora_db.json:', e.message);
    }
}

// ══════════════════════════════════════════════════
// GERADOR DINÂMICO DE TABELA (DESIGN PREMIUM E ELEGANTE)
// ══════════════════════════════════════════════════
function _fmtSize(mb) {
    if (mb >= 1024) {
        const gb = mb / 1024;
        return (gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1)) + 'GB';
    }
    return mb + 'MB';
}

const DEFAULT_PLANOS_ESPECIAIS = {
    "110": { nome: "♻️ 3GB+700 (Renovação)", tipo: "renovavel", total: 3772, inicial: 3072, diaria: 100 },
    "170": { nome: "♻️ 5GB+700 (Renovação)", tipo: "renovavel", total: 5820, inicial: 5120, diaria: 100 },
    "260": { nome: "♻️ 8GB+700 (Renovação)", tipo: "renovavel", total: 8892, inicial: 8192, diaria: 100 },
    "320": { nome: "♻️ 10GB+700 (Renovação)", tipo: "renovavel", total: 10940, inicial: 10240, diaria: 100 },
    "155": { nome: "📉 5GB Faseado (1GB/dia)", tipo: "faseado", total: 5120, inicial: 1024, diaria: 1024 },
    "305": { nome: "📉 10GB Faseado (1GB/dia)", tipo: "faseado", total: 10240, inicial: 1024, diaria: 1024 },
    "450": { nome: "📉 15GB Faseado (1GB/dia)", tipo: "faseado", total: 15360, inicial: 1024, diaria: 1024 },
    "600": { nome: "📉 20GB Faseado (1GB/dia)", tipo: "faseado", total: 20480, inicial: 1024, diaria: 1024 },
    "295": { nome: "📆 10GB Faseado Mensal", tipo: "faseado_mensal", total: 10240, inicial: 1024, diaria: 1024 },
    "590": { nome: "📆 20GB Faseado Mensal", tipo: "faseado_mensal", total: 20480, inicial: 1024, diaria: 1024 },
    "890": { nome: "📆 30GB Faseado Mensal", tipo: "faseado_mensal", total: 30720, inicial: 1024, diaria: 1024 }
};


// ══════════════════════════════════════════════════
// GUIA OFICIAL E INFORMAÇÕES DE TXENECO (CRÉDITO)
// ══════════════════════════════════════════════════
function gerarInfoTxenecoCompleta(senderNumber) {
    const totalCompras = customerServices.getComprasCount(senderNumber);
    const tetoMb = customerServices.calcularTetoTxeneco(totalCompras);
    const divida = customerServices.getClienteDivida(senderNumber);
    const divMb = divida ? (divida.activeDebtMb || 0) : 0;
    const dispMb = Math.max(0, tetoMb - divMb);
    const dispF = dispMb >= 1024 ? `${(dispMb / 1024).toFixed(0)}GB` : `${dispMb}MB`;
    const tetoF = tetoMb >= 1024 ? `${(tetoMb / 1024).toFixed(0)}GB` : `${tetoMb}MB`;
    const divF = divMb >= 1024 ? `${(divMb / 1024).toFixed(0)}GB` : `${divMb}MB`;

    let statusBox = '';
    if (totalCompras < 100) {
        const faltam = 100 - totalCompras;
        statusBox = `📊 *O SEU STATUS DE FIDELIDADE:*\n` +
            `• Compras realizadas: *${totalCompras}*\n` +
            `• Status: *Em Progresso* ⏳\n` +
            `🎯 *Faltam apenas ${faltam} compras* para desbloquear o seu crédito de até *3 GB*!\n` +
            `_Continue a comprar recargas na Axion para liberar o benefício._\n`;
    } else if (totalCompras < 200) {
        const faltam = 200 - totalCompras;
        statusBox = `📊 *O SEU STATUS VIP DE CRÉDITO:*\n` +
            `• Nível: *Bronze 🥉* (100+ compras)\n` +
            `• Compras realizadas: *${totalCompras}*\n` +
            `• Teto total de crédito: *3 GB* (${tetoF})\n` +
            `• Limite disponível agora: *${dispF}*\n` +
            `🆙 _Faltam ${faltam} compras para subir para 5 GB!_\n` +
            (divida && divida.restanteMt > 0
                ? `• Txeneco ativo: *${divF}* | Dívida pendente: *${divida.restanteMt} MT*\n`
                : `• Situação atual: *Sem dívidas (Crédito 100% Livre!)* ✅\n`);
    } else if (totalCompras < 800) {
        const faltam = 800 - totalCompras;
        statusBox = `📊 *O SEU STATUS VIP DE CRÉDITO:*\n` +
            `• Nível: *Prata 🥈* (200+ compras)\n` +
            `• Compras realizadas: *${totalCompras}*\n` +
            `• Teto total de crédito: *5 GB* (${tetoF})\n` +
            `• Limite disponível agora: *${dispF}*\n` +
            `👑 _Faltam ${faltam} compras para o Nível Ouro (até 10 GB)!_\n` +
            (divida && divida.restanteMt > 0
                ? `• Txeneco ativo: *${divF}* | Dívida pendente: *${divida.restanteMt} MT*\n`
                : `• Situação atual: *Sem dívidas (Crédito 100% Livre!)* ✅\n`);
    } else {
        statusBox = `📊 *O SEU STATUS VIP DE CRÉDITO:*\n` +
            `• Nível: *Ouro VIP 👑* (800+ compras)\n` +
            `• Compras realizadas: *${totalCompras}*\n` +
            `• Teto total de crédito: *10 GB* (Escolha livre até 10 GB!)\n` +
            `• Limite disponível agora: *${dispF}*\n` +
            (divida && divida.restanteMt > 0
                ? `• Txeneco ativo: *${divF}* | Dívida pendente: *${divida.restanteMt} MT*\n`
                : `• Situação atual: *Sem dívidas (Crédito VIP Livre!)* ✅\n`);
    }

    const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  ⚡ *GUIA OFICIAL: TXENECO AXION* 📶\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `O *Txeneco* é o serviço exclusivo de *Internet a Crédito* da Axion: você recebe os seus Megabytes adiantados no celular e paga depois! 🚀\n\n` +
        statusBox + `\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `📋 *COMO FUNCIONA? (NOVOS LIMITES)*\n` +
        `1️⃣ *Escalões de Fidelidade:*
` +
        `   🥉 *A partir de 100 compras:* até *3 GB* no máximo\n` +
        `   🥈 *A partir de 200 compras:* até *5 GB* no máximo\n` +
        `   👑 *A partir de 800 compras:* Você escolhe a quantidade até *10 GB*!\n\n` +
        `2️⃣ *Faixa por pedido:*
` +
        `   Solicite a partir de *350 MB* até o teto do seu nível (3GB, 5GB ou 10GB).\n\n` +
        `3️⃣ *Qual é a taxa?*
` +
        `   Apenas *10% de taxa de serviço* sobre o valor do pacote!\n` +
        `   💡 _Exemplo transparente:_\n` +
        `   1 GB diário custa 23 MT ➔ taxa 10% = 3 MT ➔ *Total a reembolsar: 26 MT*.\n` +
        `   _Sem juros diários ou taxas abusivas!_\n\n` +
        `4️⃣ *Quando pagar?*
` +
        `   • Pague assim que recarregar o celular ou puder transferir.\n` +
        `   • ⚠️ _Regra:_ Enquanto tiver uma dívida pendente, não pode pedir novo crédito.\n` +
        `   • Pagou, o seu teto é liberado e restaurado automaticamente!\n\n` +
        `5️⃣ *Como pagar a dívida?*
` +
        `   Transfira para as nossas contas oficiais:\n` +
        `   🔴 *M-Pesa:* \`${mpesa_num}\` (${mpesa_name})\n` +
        `   🟡 *e-Mola:* \`${emola_num}\` (${emola_name})\n` +
        `   E envie aqui no WhatsApp:\n` +
        `   👉 *.pagar <comprovativo>\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `📲 *COMANDOS RÁPIDOS:*\n` +
        `🔹 *.txenecar* ➔ Consultar seu nível e regras\n` +
        `🔹 *.txenecar <quantidade> <número>* ➔ Pedir crédito\n` +
        `   _Exemplos: .txenecar 1gb 841234567 | .txenecar 3gb 841234567_\n` +
        `🔹 *.pagar* ➔ Ver sua dívida atual\n` +
        `🔹 *.pagar <comprovativo>* ➔ Quitar e restaurar crédito\n` +
        `━━━━━━━━━━━━━━━━━━`;
}

// ══════════════════════════════════════════════════
// GUIA OFICIAL: CONFIGURAR NÚMERO / RECEPTOR PADRÃO
// ══════════════════════════════════════════════════
function gerarGuiaConfigurarNumero(senderNumber) {
    const lista = customerServices.obterReceptoresPorOwner(senderNumber);
    let statusBox = '';

    if (lista && lista.length > 0) {
        const receptorFixo = lista[0].targetPhone;
        const linhasPagadores = lista.map((r, i) => `   ${i + 1}. *${r.payerPhone}*`).join('\n');
        statusBox = `╭─────────────────────────────╮\n` +
            `  📱 *SEU NÚMERO ATUALMENTE CONFIGURADO:*\n` +
            `  🎯 *Destino Fixo:* *${receptorFixo}*\n` +
            `  💳 *Carteiras Vinculadas:*\n${linhasPagadores}\n` +
            `  ⚡ *Status:* Ativo e Pronto (100% Automático) ✅\n` +
            `╰─────────────────────────────╯\n\n` +
            `💡 _Sempre que pagar por essas contas, os Megas caem direto em *${receptorFixo}* sem você precisar enviar comprovativo!_\n`;
    } else {
        statusBox = `╭─────────────────────────────╮\n` +
            `  📱 *STATUS:* Nenhum número configurado ainda ⏳\n` +
            `  Configure abaixo para ativar a recarga automática!\n` +
            `╰─────────────────────────────╯\n\n`;
    }

    return `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  ⚡ *CONFIGURAR NÚMERO FIXO* 📶\n` +
        `  _(Recarga Automática Sem Comprovativo)_\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `Cansado de ter que enviar o SMS de comprovativo toda vez que compra internet? 🤯\n` +
        `Com o *Receptor Padrão Axion*, o sistema vincula o seu M-Pesa / e-Mola ao seu número Vodacom!\n\n` +
        statusBox +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🚀 *COMO FUNCIONA?\n` +
        `1️⃣ Você configura o seu número uma única vez aqui no WhatsApp.\n` +
        `2️⃣ Quando fizer um pagamento no *M-Pesa* ou *e-Mola*, o nosso sistema identifica a transferência na hora.\n` +
        `3️⃣ Os Megabytes correspondentes ao valor pago são recarregados *imediatamente* no seu celular, *sem precisar abrir o WhatsApp nem colar comprovativo*! ⚡\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🛠️ *COMO CONFIGURAR (PASSO A PASSO):\n\n` +
        `🔹 *Caso 1: Você paga com o mesmo número deste WhatsApp:*\n` +
        `   Basta enviar o número Vodacom que deve receber os Megas:\n` +
        `   👉 *.configurar 84XXXXXXX*\n\n` +
        `🔹 *Caso 2: Voce paga por outra carteira (M-Pesa ou e-Mola):*\n` +
        `   Formato: *.configurar <numero_pagador> <numero_receptor>*\n` +
        `   O *ULTIMO numero* e sempre o receptor que recebe os Megas:\n` +
        `   👉 *.configurar 851234567 849998888*\n` +
        `   _Paga pelo 851234567, recebe no 849998888_\n\n` +
        `🔹 *Caso 3: Tem 2 ou mais carteiras pagadoras:*\n` +
        `   Os primeiros sao pagadores, o ULTIMO e o receptor:\n` +
        `   👉 *.configurar 856268811 840401416 840401414*\n` +
        `   👉 *.configurar 856268811 840401416 para 840401414*\n` +
        `   _Pagadores: 856268811 e 840401416 | Receptor: 840401414_\n\n` +
        `🔹 *Caso especial: o numero pagador e o mesmo que recebe:*\n` +
        `   Repita o numero duas vezes (pagador e receptor ao mesmo tempo):\n` +
        `   👉 *.configurar 856268811 840401416 para 840401416*\n` +
        `   _Pagadores: 856268811 e 840401416 | Receptor: 840401416_\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `📋 *COMANDOS ÚTEIS:\n` +
        `▫️ *.configurar* ➔ Ver este guia e o seu status actual\n` +
        `▫️ *.meunumero* ➔ Consultar o número receptor cadastrado\n` +
        `▫️ *.desconfigurar* ➔ Desativar o envio automático\n` +
        `━━━━━━━━━━━━━━━━━━`;
}

function gerarMenuOriginal(jid = null) {
    carregarConfigs(); // Garantir que DYN_CFG.TABELAS está actualizado antes de gerar o menu
    const { supportNum, sysName } = getSuporteDetails();

    // Se a mensagem veio de um grupo e esse grupo tiver uma tabela customizada, exibi-la
    let _tabelas = DYN_CFG.TABELAS || {};
    let _especiais = (DYN_CFG.PLANOS_ESPECIAIS && Object.keys(DYN_CFG.PLANOS_ESPECIAIS).length > 0)
        ? DYN_CFG.PLANOS_ESPECIAIS
        : DEFAULT_PLANOS_ESPECIAIS;

    if (jid && String(jid).endsWith('@g.us') && DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[jid]) {
        const grpCfg = DYN_CFG.TABELAS_GRUPO[jid];
        const grpTab = grpCfg.TABELAS ? grpCfg.TABELAS : grpCfg;
        const baseTab = DYN_CFG.TABELAS || {};
        const mergedGrp = { ...baseTab };
        for (const [cat, catObj] of Object.entries(grpTab || {})) {
            if (catObj && Object.keys(catObj).length > 0) {
                mergedGrp[cat] = catObj;
            }
        }
        _tabelas = mergedGrp;
    }

    const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();

    let out = '';
    out += `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n`;
    out += `  ✨ *${sysName.toUpperCase()} • PACOTES DE INTERNET* ✨\n`;
    out += `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n`;

    // DIÁRIOS (24H)
    if (_tabelas['24hrs'] && Object.keys(_tabelas['24hrs']).length > 0) {
        out += `⚡ *PACOTES DIÁRIOS (24H)*\n`;
        out += `╭─────────────────────────────╮\n`;
        const bestByVol = new Map();
        for (const [pStr, pkg] of Object.entries(_tabelas['24hrs'])) {
            const preco = Number(pStr);
            const mb = pkg.quantidade_mb || pkg.quantidade || 0;
            if (!mb) continue;
            if (!bestByVol.has(mb) || preco < bestByVol.get(mb).preco) {
                bestByVol.set(mb, { preco, pkg });
            }
        }
        const sorted = Array.from(bestByVol.entries()).sort((a, b) => a[0] - b[0]);
        for (const [mb, item] of sorted) {
            const sz = _fmtSize(mb);
            const pad = ' '.repeat(Math.max(1, 6 - sz.length));
            out += `│ 🔹 *${sz}*${pad}➔ *${item.preco} MT*\n`;
        }
        out += `╰─────────────────────────────╯\n\n`;
    }

    // 2 DIAS (24H) — 1 atualização no dia seguinte
    if (_tabelas['2dias'] && Object.keys(_tabelas['2dias']).length > 0) {
        out += `📆 *PACOTES 2 DIAS (24H)*\n`;
        out += `╭─────────────────────────────╮\n`;
        const bestByVol = new Map();
        for (const [pStr, pkg] of Object.entries(_tabelas['2dias'])) {
            const preco = Number(pStr);
            const mb = pkg.quantidade_mb || pkg.quantidade || 0;
            if (!mb) continue;
            if (!bestByVol.has(mb) || preco < bestByVol.get(mb).preco) {
                bestByVol.set(mb, { preco, pkg });
            }
        }
        const sorted = Array.from(bestByVol.entries()).sort((a, b) => a[0] - b[0]);
        for (const [mb, item] of sorted) {
            const sz = _fmtSize(mb);
            const pad = ' '.repeat(Math.max(1, 6 - sz.length));
            out += `│ 🔹 *${sz}*${pad}➔ *${item.preco} MT*\n`;
        }
        out += `╰─────────────────────────────╯\n\n`;
    }

    // 3 DIAS (72H) — 2 atualizações
    if (_tabelas['3dias'] && Object.keys(_tabelas['3dias']).length > 0) {
        out += `📆 *PACOTES 3 DIAS (72H)*\n`;
        out += `╭─────────────────────────────╮\n`;
        const bestByVol = new Map();
        for (const [pStr, pkg] of Object.entries(_tabelas['3dias'])) {
            const preco = Number(pStr);
            const mb = pkg.quantidade_mb || pkg.quantidade || 0;
            if (!mb) continue;
            if (!bestByVol.has(mb) || preco < bestByVol.get(mb).preco) {
                bestByVol.set(mb, { preco, pkg });
            }
        }
        const sorted = Array.from(bestByVol.entries()).sort((a, b) => a[0] - b[0]);
        for (const [mb, item] of sorted) {
            const sz = _fmtSize(mb);
            const pad = ' '.repeat(Math.max(1, 6 - sz.length));
            out += `│ 🔹 *${sz}*${pad}➔ *${item.preco} MT*\n`;
        }
        out += `╰─────────────────────────────╯\n\n`;
    }

    // SEMANAIS (7 DIAS)
    if (_tabelas['semanal'] && Object.keys(_tabelas['semanal']).length > 0) {
        out += `📅 *PACOTES SEMANAIS (7 DIAS)*\n`;
        out += `╭─────────────────────────────╮\n`;
        const bestByVol = new Map();
        for (const [pStr, pkg] of Object.entries(_tabelas['semanal'])) {
            const preco = Number(pStr);
            const mb = pkg.quantidade_mb || pkg.quantidade || 0;
            if (!mb) continue;
            if (!bestByVol.has(mb) || preco < bestByVol.get(mb).preco) {
                bestByVol.set(mb, { preco, pkg });
            }
        }
        const sorted = Array.from(bestByVol.entries()).sort((a, b) => a[0] - b[0]);
        for (const [mb, item] of sorted) {
            const sz = _fmtSize(mb);
            const pad = ' '.repeat(Math.max(1, 6 - sz.length));
            out += `│ 🔹 *${sz}*${pad}➔ *${item.preco} MT*\n`;
        }
        out += `╰─────────────────────────────╯\n\n`;
    }

    // MENSAIS (30 DIAS)
    if (_tabelas['mensal'] && Object.keys(_tabelas['mensal']).length > 0) {
        out += `🗓️ *PACOTES MENSAIS (30 DIAS)*\n`;
        out += `╭─────────────────────────────╮\n`;
        const bestByVol = new Map();
        for (const [pStr, pkg] of Object.entries(_tabelas['mensal'])) {
            const preco = Number(pStr);
            const mb = pkg.quantidade_mb || pkg.quantidade || 0;
            if (!mb) continue;
            if (!bestByVol.has(mb) || preco < bestByVol.get(mb).preco) {
                bestByVol.set(mb, { preco, pkg });
            }
        }
        const sorted = Array.from(bestByVol.entries()).sort((a, b) => a[0] - b[0]);
        for (const [mb, item] of sorted) {
            const sz = _fmtSize(mb);
            const pad = ' '.repeat(Math.max(1, 6 - sz.length));
            out += `│ 🔹 *${sz}*${pad}➔ *${item.preco} MT*\n`;
        }
        out += `╰─────────────────────────────╯\n\n`;
    }

    // PLANOS ESPECIAIS — Semanal Renovável e Planos Faseados (Faseado Mensal Interativo removido da tabela)
    const especiaisGrupo = (jid && String(jid).endsWith('@g.us') && DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[jid] && DYN_CFG.TABELAS_GRUPO[jid].PLANOS_ESPECIAIS)
        ? DYN_CFG.TABELAS_GRUPO[jid].PLANOS_ESPECIAIS
        : null;
    const especiaisFonte = (especiaisGrupo && Object.keys(especiaisGrupo).length > 0) ? especiaisGrupo : _especiais;
    const especiaisRenovaveis = Object.entries(especiaisFonte).filter(([, v]) => v.tipo === 'renovavel' || v.tipo === 'renovacao');
    const especiaisFaseados = Object.entries(especiaisFonte).filter(([, v]) => v.tipo === 'faseado');

    if (especiaisRenovaveis.length > 0) {
        out += `♻️ *SEMANAL RENOVÁVEL (7 DIAS)*\n`;
        out += `╭─────────────────────────────╮\n`;
        especiaisRenovaveis.sort((a, b) => Number(a[0]) - Number(b[0]));
        for (const [preco, info] of especiaisRenovaveis) {
            out += `│ 💎 *${info.nome}* ➔ *${preco} MT*\n`;
        }
        out += `╰─────────────────────────────╯\n\n`;
    }

    if (especiaisFaseados.length > 0) {
        out += `📉 *PLANOS FASEADOS (1 GB/DIA)*\n`;
        out += `╭─────────────────────────────╮\n`;
        especiaisFaseados.sort((a, b) => Number(a[0]) - Number(b[0]));
        for (const [preco, info] of especiaisFaseados) {
            out += `│ 🔹 *${info.nome}* ➔ *${preco} MT*\n`;
        }
        out += `╰─────────────────────────────╯\n\n`;
    }

    // ILIMITADOS
    const ilimitados = _tabelas['ilimitado'] || {};
    if (Object.keys(ilimitados).length > 0) {
        const voda = [];
        const movi = [];
        for (const [p, info] of Object.entries(ilimitados)) {
            if (info.nome && info.nome.includes('Movi')) movi.push([p, info]);
            else voda.push([p, info]);
        }
        voda.sort((a, b) => Number(a[0]) - Number(b[0]));
        movi.sort((a, b) => Number(a[0]) - Number(b[0]));

        if (voda.length > 0 || movi.length > 0) {
            out += `🌐 *ILIMITADOS (30 DIAS + LIGAÇÕES)*\n`;
            out += `╭─────────────────────────────╮\n`;
            for (const [p, info] of voda) {
                const mb = info.ativacao_mb || info.quantidade_mb || info.quantidade || 0;
                out += `│ 🔴 *Voda ${Math.round(mb / 1024)}GB + Min* ➔ *${p} MT*\n`;
            }
            for (const [p, info] of movi) {
                const mb = info.ativacao_mb || info.quantidade_mb || info.quantidade || 0;
                out += `│ 🟢 *Movi ${Math.round(mb / 1024)}GB + Min* ➔ *${p} MT*\n`;
            }
            out += `╰─────────────────────────────╯\n\n`;
        }
    }

    out += `⚡ *COMO COMPRAR:*\n`;
    out += `1️⃣ Escolha o pacote acima.\n`;
    out += `2️⃣ Envie *!pagamento* para ver as contas M-Pesa / e-Mola.\n`;
    out += `3️⃣ Envie o comprovativo com o *número de destino na última linha*.\n\n`;

    out += `📞 *Precisa de ajuda?* Envie *Suporte* ou ligue: *${supportNum}*\n`;
    out += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

    return out;
}


/**
 * Resposta humana e simpatica a agradecimentos
 */
function gerarRespostaAgradecimento(nomeCliente) {
    const r = [
        'De nada, *' + nomeCliente + '*! Se precisar de mais megas, estamos aqui. \u{1F60A}',
        'Com prazer, *' + nomeCliente + '*! Boa navegacao! \u{1F64F}',
        'Sempre as ordens, *' + nomeCliente + '*! \u{1F4AA}'
    ];
    return r[Math.floor(Math.random() * r.length)];
}

function gerarRespostaDespedida(nomeCliente) {
    const r = [
        'Ate logo, *' + nomeCliente + '*! Boa navegacao! \u{1F44B}',
        'Cuide-se, *' + nomeCliente + '*! Volte sempre! \u{1F64F}'
    ];
    return r[Math.floor(Math.random() * r.length)];
}

function gerarRespostaPositiva(nomeCliente) {
    const sd = getSaudacaoHora();
    const r = [
        sd + ', *' + nomeCliente + '*! Como posso ajudar?\n1️⃣ Menu  2️⃣ Pagamento  3️⃣ Suporte',
        'Diga-me o que precisa, *' + nomeCliente + '*. \u{1F60A}  1️⃣ Precos  2️⃣ Pagar  3️⃣ Ajuda'
    ];
    return r[Math.floor(Math.random() * r.length)];
}

function gerarMensagemBoasVindas(nomeCliente, senderNumber = null, jid = null, rawLid = null) {
    const sd = getSaudacaoHora();
    const { supportNum, sysName } = getSuporteDetails();

    let compras = 0;
    const idsToCheck = [
        senderNumber,
        rawLid,
        jid ? String(jid).split('@')[0] : null,
        (rawLid && lidToPhoneMap.has(rawLid) ? lidToPhoneMap.get(rawLid) : null)
    ].filter(Boolean);

    if (customerServices && typeof customerServices.getComprasCount === 'function') {
        for (const id of idsToCheck) {
            const c = customerServices.getComprasCount(id);
            if (c > compras) compras = c;
        }
    }

    const ehNovo = compras === 0;

    if (ehNovo) {
        return (
            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
            `  🎉 *BEM-VINDO(A) À ${sysName.toUpperCase()}!* 🇲🇿\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
            `Olá, *${nomeCliente}*! ${sd}! ✨\n` +
            `Somos a sua plataforma de internet rápida, económica e com ativação automática 24 horas por dia! 🚀\n\n` +
            `📌 *COMO DESEJA COMEÇAR?\n\n` +
            `1️⃣ *Menu* ➔ Ver Pacotes e Preços (Diários, Semanais e Mensais)\n` +
            `2️⃣ *Pagamento* ➔ Ver Contas M-Pesa e e-Mola\n` +
            `3️⃣ *Estudante* ➔ Tabela com Descontos Escolares\n` +
            `4️⃣ *Fidelidade* ➔ Ganhe Megas Indicando Amigos 🏆\n` +
            `5️⃣ *Suporte* ➔ Falar com Atendimento Humano 📞\n` +
            `6️⃣ *Txeneco* ➔ Internet a Crédito (Regras, Taxa e Limites) 💸\n` +
            `7️⃣ *Configurar Número* ➔ Recargas Automáticas sem Comprovativo ⚡\n\n` +
            `👉 _Basta responder com o número da opção desejada (ex: *1*, *2* ou *7*)\n\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `⚡ *COMO COMPRAR PELA PRIMEIRA VEZ (3 PASSOS):\n` +
            `1️⃣ Digite *1* para escolher o seu pacote.\n` +
            `2️⃣ Transfira o valor para a nossa conta M-Pesa ou e-Mola (opção *2*).\n` +
            `3️⃣ Cole o SMS do comprovativo aqui com o seu número Vodacom na última linha!\n` +
            `━━━━━━━━━━━━━━━━━━`
        );
    }

    return (
        `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  👋 *${sd.toUpperCase()}, ${nomeCliente.toUpperCase()}!* ✨\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `Que bom ter você de volta à *${sysName}*! 🇲🇿\n` +
        `📊 *Seu Histórico:* ${compras} compra(s) realizada(s)\n\n` +
        `📌 *COMO POSSO AJUDAR HOJE?\n\n` +
        `1️⃣ *Menu* ➔ Ver Pacotes e Preços\n` +
        `2️⃣ *Pagamento* ➔ Ver Contas M-Pesa e e-Mola\n` +
        `3️⃣ *Estudante* ➔ Tabela com Descontos Escolares\n` +
        `4️⃣ *Fidelidade* ➔ Ganhe Megas Indicando Amigos 🏆\n` +
        `5️⃣ *Suporte* ➔ Falar com Atendimento Humano 📞\n` +
        `6️⃣ *Txeneco* ➔ Internet a Crédito (Regras, Taxa e Limites) 💸\n` +
        `7️⃣ *Configurar Número* ➔ Recargas Automáticas sem Comprovativo ⚡\n\n` +
        `👉 _Responda com o número da opção (ex: *1*, *6* ou *7*)\n\n` +
        `⚡ *COMPRA RÁPIDA:\n` +
        `Já fez o pagamento? Envie o comprovativo com o seu número Vodacom para ativar em segundos!\n` +
        `━━━━━━━━━━━━━━━━━━`
    );
}

function gerarMensagemBoasVindasGrupo(groupName, participantJids) {
    const { supportNum, sysName } = getSuporteDetails();
    const mentions = Array.isArray(participantJids) ? participantJids : [participantJids];

    // Normalizar mentions para garantir JID completo válido no WhatsApp
    const finalMentions = mentions.map(j => {
        const str = String(j || '');
        if (str.includes('@')) return str;
        return `${str.replace(/\D/g, '')}@s.whatsapp.net`;
    }).filter(j => j.length > 5);

    const mentionsText = finalMentions.map(j => {
        const num = String(j).split('@')[0].split(':')[0].replace(/\D/g, '');
        return num ? `@${num}` : '';
    }).filter(Boolean).join(' ');

    const saudacao = getSaudacaoHora();

    return {
        text:
            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
            `  ✨ *BEM-VINDO(A) À ${sysName.toUpperCase()}!* 🇲🇿\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
            `Olá ${mentionsText || 'Novo Membro'}! ${saudacao}! 👋\n` +
            `É um prazer receber-te em *${groupName || sysName}*! 🚀\n` +
            `Aqui compras Megas e Gigas com *entrega 100% automática*, rápida e disponível *24h por dia*.\n\n` +
            `📲 *COMO COMPRAR EM 3 PASSOS:*\n` +
            `1️⃣ Envie *Tabela* para ver os pacotes disponíveis.\n` +
            `2️⃣ Envie *!pagamento* para ver as contas M-Pesa e e-Mola.\n` +
            `3️⃣ Transfira e envie o comprovativo aqui com o *número Vodacom* na última linha.\n\n` +
            `📩 *Sem internet?* Pode comprar por SMS enviando o comprovativo para *856268811*!\n\n` +
            `💡 *ATALHOS ÚTEIS:*\n` +
            `• *.configurar* ➔ Receber megas direto sem enviar comprovativo\n` +
            `• *.ranking* ➔ Ver o pódio de compradores do grupo 🏆\n` +
            `• *.txenecar* ➔ Pedir crédito de megas (clientes fiéis)\n` +
            `• *Suporte* ➔ Falar com a equipa (${supportNum})\n\n` +
            `Boas compras e excelente navegação! 🌐⚡`,
        mentions: finalMentions
    };
}

function gerarMensagemPagamento(nomeCliente) {
    const { mpesa_num, mpesa_name, emola_num, emola_name, bim_num, bim_name } = getPaymentDetails();
    return (
        `💳 *FORMAS DE PAGAMENTO*\n\n` +
        `🔴 *M-Pesa:* \`${mpesa_num}\`\n` +
        `👤 *Titular:* ${mpesa_name}\n\n` +
        `🟠 *e-Mola:* \`${emola_num}\`\n` +
        `👤 *Titular:* ${emola_name}\n\n` +
        (bim_num
            ? `🏦 *BIM (Millennium BIM):* \`${bim_num}\`\n` +
              (bim_name ? `👤 *Titular:* ${bim_name}\n` : '') +
              `⚠️ _Pagamentos via BIM não são automáticos: após transferir, informe o administrador sobre a transferência._\n\n`
            : '') +
        `━━━━━━━━━━━━━━━━━━\n` +
        `📲 Envie o comprovativo com o seu número na última linha.\n` +
        `⚡ _Ativação imediata 24h!_`
    );
}

function gerarMenuEstudante() {
    const itens = (DYN_CFG.TABELAS && DYN_CFG.TABELAS['estudantes']) || {
        "10": { nome: "500MB Estudante", quantidade_mb: 500 },
        "20": { nome: "1.2GB Estudante", quantidade_mb: 1229 },
        "35": { nome: "2.5GB Estudante", quantidade_mb: 2560 },
        "50": { nome: "4GB Estudante", quantidade_mb: 4096 }
    };
    const entries = Object.entries(itens).sort((a, b) => parseInt(a[0]) - parseInt(b[0]));
    const linhas = entries.map(([preco, p]) => `│ 🎓 *${p.nome}* ➔ *${preco} MT*`).join('\n');
    const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();

    return (
        `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  🎓 *TABELA ESPECIAL DE ESTUDANTES* 🎓\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `Pacotes promocionais e acessíveis para estudos e pesquisas:\n\n` +
        `╭─────────────────────────────╮\n` +
        `${linhas}\n` +
        `╰─────────────────────────────╯\n\n` +
        `💳 *M-Pesa:* \`${mpesa_num}\` (${mpesa_name})\n` +
        `💳 *e-Mola:* \`${emola_num}\` (${emola_name})\n\n` +
        `🚀 Envie o comprovativo com seu número na última linha para ativação instantânea!`
    );
}

function gerarMensagemSuporte(nomeCliente) {
    const { supportNum, sysName } = getSuporteDetails();
    return (
        `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  🆘 *CENTRAL DE SUPORTE & AJUDA* 🆘\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `Olá, *${nomeCliente}*! Lamentamos qualquer transtorno ou demora com o seu pedido. Estamos aqui para ajudar!\n\n` +
        `📞 *CONTACTO DIRECTO DO ADMINISTRADOR:*\n` +
        `👤 *WhatsApp / Ligação:* *${supportNum}*\n` +
        `🏢 *Central:* *${sysName}*\n\n` +
        `⚠️ *O SEU PACOTE AINDA NÃO CHEGOU?*\n` +
        `Por favor, envie uma mensagem para o número acima contendo:\n` +
        `1. O *recibo/comprovativo* da transferência.\n` +
        `2. O *número de telefone* onde devia cair a recarga.\n` +
        `3. O *horário aproximado* do envio.\n\n` +
        `⚡ *A nossa equipa responde e resolve qualquer situação com prioridade máxima!*`
    );
}

function gerarPainelAjudaCompleto() {
    return `✨ *𝗞𝗔𝗡𝗘𝗧 𝟮.𝟬 • 𝗣𝗔𝗡𝗘𝗟 𝗗𝗘 𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦* ✨
━━━━━━━━━━━━━━━━━━━━━

📊 *𝗘𝗦𝗧𝗔𝗧𝗜́𝗦𝗧𝗜𝗖𝗔𝗦, 𝗟𝗨𝗖𝗥𝗢 & 𝗖𝗟𝗜𝗘𝗡𝗧𝗘𝗦*
🔹 *!hoje* / *!vendas* - Relatório diário + crescimento
🔹 *!amanha* - Relatório consolidado de ontem
🔹 *!relatorio* - Relatório geral de vendas avançado
🔹 *.lucro* / *.custogb [MT]* - Lucro líquido e custo por GB
🔹 *.zeraracumulado* - Zera acumulado/carteira
🔹 *.leads* - Total de clientes na base de dados

⚙️ *𝗚𝗘𝗦𝗧𝗔̃𝗢 𝗗𝗢 𝗦𝗜𝗦𝗧𝗘𝗠𝗔 𝗘 𝗖𝗘𝗟𝗨𝗟𝗔𝗥𝗘𝗦*
🔹 *.manutencao* / *.online* - Pausa ou retoma o bot 🛑/🟢
🔹 *.celulares* / *.diagnostico* - Saúde dos celulares/portas 📱
🔹 */status* - Status operacional dos telefones e ADB
🔹 *.nome [loja]* - Define o nome da loja
🔹 */limpar* - Limpa fila de transações antigas 🧹
🔹 */tentar [ref]* - Reprocessa uma referência pendente 🔄

🔔 *𝗚𝗥𝗨𝗣𝗢𝗦 & 𝗔𝗩𝗜𝗦𝗢𝗦*
🔹 *.setnotificacoes* / *.seterros* - Define grupo atual
🔹 *.grupos* / *.listargrupos* / *.idgrupo* - Lista/ID de grupos
🔹 *.aviso [mensagem]* - Comunicado em massa para clientes 📢
🔹 *!abrir* / *!fechar* - Abre ou fecha o grupo atual

🛡️ *𝗦𝗘𝗚𝗨𝗥𝗔𝗡𝗖̧𝗔 & 𝗔𝗡𝗧𝗜-𝗖𝗢𝗡𝗖𝗢𝗥𝗥𝗘̂𝗡𝗖𝗜𝗔*
🔹 *.banir [num]* / *.desbanir [num]* / *.banidos*
🔹 *.addconcorrente [num]* / *.addconcorrenteforn [num]*
🔹 *.blacklist* / *.remconcorrente [num]*
🔹 *.verificarconcorrentes* / *.expulsarconcorrentes*
🔹 *.ext grupos* / *.expulsarconcorrentes*

📲 *𝗥𝗘𝗖𝗘𝗣𝗧𝗢𝗥 𝗙𝗜𝗫𝗢, 𝗕𝗢́𝗡𝗨𝗦 & 𝗜𝗟𝗜𝗠𝗜𝗧𝗔𝗗𝗢𝗦*
🔹 *.configurados* - Lista números com receptor fixo
🔹 *.darbonus [num] [MB]* / *.consultarbonus [num]*
🔹 *.ilimitados* / *.addilimitado* / *.renovarilimitado* / *.cancelarilimitado*

💰 *𝗧𝗔𝗕𝗘𝗟𝗔, 𝗣𝗔𝗚𝗔𝗠𝗘𝗡𝗧𝗢 & 𝗘𝗡𝗩𝗜𝗢 𝗠𝗔𝗡𝗨𝗔𝗟*
🔹 *Menu* / *Tabela* | *!pagamento* | *!convite* | *.estudante* | *.ranking*
🔹 *.addtabela* | *.addpagamento*
🔹 *.enviar [número] [MB]* - Envio manual direto de megas`;
}

// ══════════════════════════════════════════════════
// ══════════════════════════════════════════════════
// CALCULADOR PROPORCIONAL INTELIGENTE (VALORES FORA DA TABELA)
// Converte qualquer valor em megas justos protegendo rigorosamente o lucro
// ══════════════════════════════════════════════════
function calcularPacoteProporcional(valor, jid = null) {
    const vNum = Math.round(parseFloat(String(valor).replace(',', '.')));
    if (isNaN(vNum) || vNum < 5) return null; // valor mínimo de segurança

    // Custo de compra dinâmico configurado (Padrão: 17.5 MT por GB)
    const custoGb = Number(DYN_CFG.CUSTO_GB_MT) || 17.5;
    const custoPorMb = custoGb / 1024;

    // 1. Obter pontos da tabela de referência (preferência absoluta pela tabela exclusiva do Grupo!)
    const pontos = [];
    let origemPersonalizada = false;

    if (jid && String(jid).endsWith('@g.us') && DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[jid]) {
        const grpCfg = DYN_CFG.TABELAS_GRUPO[jid];
        const grpTabs = grpCfg.TABELAS || grpCfg;
        for (const [catName, catObj] of Object.entries(grpTabs)) {
            if (catObj && typeof catObj === 'object') {
                for (const [pStr, pObj] of Object.entries(catObj)) {
                    const p = parseFloat(pStr);
                    const mb = Number(pObj.quantidade_mb || pObj.quantidade || 0);
                    if (!isNaN(p) && p > 0 && mb > 0) {
                        pontos.push({ preco: p, mb, cat: catName });
                    }
                }
            }
        }
        if (pontos.length > 0) origemPersonalizada = true;
    }

    if (pontos.length === 0 && DYN_CFG.TABELAS) {
        for (const catName of ['24hrs', 'semanal', 'mensal']) {
            const catObj = DYN_CFG.TABELAS[catName];
            if (catObj && typeof catObj === 'object') {
                for (const [pStr, pObj] of Object.entries(catObj)) {
                    const p = parseFloat(pStr);
                    const mb = Number(pObj.quantidade_mb || pObj.quantidade || 0);
                    if (!isNaN(p) && p > 0 && mb > 0) {
                        pontos.push({ preco: p, mb, cat: catName });
                    }
                }
            }
        }
    }

    pontos.sort((a, b) => a.preco - b.preco);

    // ⚡ ADAPTAÇÃO TOTAL E DINÂMICA: Detecta o preço de venda de 1GB da tabela ativa (Geral ou Grupo)
    let precoVendaGb = Number(DYN_CFG.PRECO_VENDA_GB_MT) || 23.0;
    const ponto1Gb = pontos.find(p => p.mb === 1024 || (p.mb >= 1000 && p.mb <= 1048));
    if (ponto1Gb && ponto1Gb.preco > 0) {
        precoVendaGb = ponto1Gb.preco;
    } else if (pontos.length > 0) {
        const maiores = pontos.filter(p => p.mb >= 1000);
        if (maiores.length > 0) {
            precoVendaGb = Math.round((maiores[0].preco / (maiores[0].mb / 1024)) * 10) / 10;
        }
    }

    let mbEstimado = 0;
    if (vNum >= precoVendaGb) {
        // Para valores a partir de 1GB, entrega estritamente proporcional ao preço do GB da tabela ativa
        mbEstimado = Math.floor((vNum / precoVendaGb) * 1024);
    } else if (pontos.length > 0 && vNum >= pontos[0].preco) {
        // Interpolação linear entre os pontos da tabela
        let pInf = pontos[0];
        let pSup = pontos[pontos.length - 1];
        for (let i = 0; i < pontos.length - 1; i++) {
            if (vNum >= pontos[i].preco && vNum <= pontos[i + 1].preco) {
                pInf = pontos[i];
                pSup = pontos[i + 1];
                break;
            }
        }
        const deltaPreco = pSup.preco - pInf.preco;
        const fator = deltaPreco > 0 ? (vNum - pInf.preco) / deltaPreco : 0;
        mbEstimado = Math.round(pInf.mb + fator * (pSup.mb - pInf.mb));
    } else {
        // Para valores abaixo do menor pacote da tabela (ex: 5 a 10 MT), garantir margem mínima de 40% de lucro
        const gastoMaximo = vNum * 0.60;
        mbEstimado = Math.floor(gastoMaximo / custoPorMb);
    }

    // 2. 🛡️ PROTEÇÃO RIGOROSA DE LUCRO (Meta de Lucro >= 50 MT a cada 10 vendas)
    let tetoMbPermitido = 0;
    if (vNum >= 11 && vNum <= 22) {
        // Para valores de 11 a 22 MT: o lucro por venda NUNCA pode ser menor que 5.00 MT!
        // Custo máximo = vNum - 5.00 MT
        tetoMbPermitido = Math.floor((vNum - 5.00) / custoPorMb);
    } else if (vNum > 22) {
        // Para valores >= 23 MT: o custo não pode exceder a margem oficial (23 MT venda x 17.5 MT custo)
        const margemCustoMax = (custoGb / precoVendaGb); // ~0.7608 (76.1% custo, 23.9% lucro)
        tetoMbPermitido = Math.floor((vNum * margemCustoMax) / custoPorMb);
    } else {
        // Para valores < 11 MT: margem mínima de 40%
        tetoMbPermitido = Math.floor((vNum * 0.60) / custoPorMb);
    }

    if (tetoMbPermitido > 0 && mbEstimado > tetoMbPermitido) {
        mbEstimado = tetoMbPermitido;
    }

    // Arredondamento comercial amigável (múltiplos de 50 MB para pacotes grandes, ou 10 MB para pequenos)
    if (mbEstimado >= 1000) {
        mbEstimado = Math.floor(mbEstimado / 50) * 50;
    } else {
        mbEstimado = Math.floor(mbEstimado / 10) * 10;
    }

    if (mbEstimado < 100) mbEstimado = 100;

    const nomeFormatado = mbEstimado >= 1024 ? `${(mbEstimado / 1024).toFixed(1)} GB` : `${mbEstimado} MB`;

    return {
        nome: `${nomeFormatado} 24h`,
        mb: mbEstimado,
        tipo: '24hrs',
        preco: vNum,
        calculado: true,
        origem: origemPersonalizada ? 'calculador_grupo_exclusivo' : 'calculador_proporcional',
        origemPersonalizada
    };
}

// ══════════════════════════════════════════════════
// BUSCA DE PACOTE PELO VALOR (COM SUPORTE A TABELAS POR GRUPO)
let convitePromoAtivo = false;
const convitesPromoEnviados = new Set();
const INVITE_DAILY_LIMIT = 80;
let convitesHojeDate = '';
let convitesHojeCount = 0;

function getConvitesRestantesHoje() {
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Maputo' });
    if (convitesHojeDate !== today) {
        convitesHojeDate = today;
        convitesHojeCount = 0;
    }
    return Math.max(0, INVITE_DAILY_LIMIT - convitesHojeCount);
}

function buildSafeInviteText(promoLink, preco1Gb, idx) {
    const saudacoes = [
        'Olá! Tudo bem? 👋',
        'Saudações! ⚡',
        'Boas notícias para você! 🔥',
        'Olá! Passando para avisar 😉'
    ];
    const fechamentos = [
        'Entre pelo link abaixo para aproveitar:',
        'Acesse o grupo oficial da promoção aqui:',
        'Garanta já entrando no grupo:'
    ];
    const s = saudacoes[idx % saudacoes.length];
    const f = fechamentos[idx % fechamentos.length];
    return (
        `🔥 *PROMOÇÃO RELÂMPAGO (2 DIAS)* ⚡\n\n` +
        `${s}\n` +
        `Temos uma oferta especial válida por *apenas 2 dias*:\n` +
        `📦 *1 GB por apenas ${preco1Gb} MT!*\n\n` +
        `⚠️ *Atenção:* Esta promoção funciona *somente dentro deste grupo*.\n` +
        `${f}\n👉 ${promoLink}`
    );
}

function runSafeInviteCampaign({ reportJid, alvos, promoLink, preco1Gb, label }) {
    convitePromoAtivo = true;
    (async () => {
        let enviados = 0;
        let falhas = 0;
        let ignorados = 0;
        let errosSeguidos = 0;
        let motivoParada = '';

        for (let i = 0; i < alvos.length; i++) {
            const [rawNum, targetJid] = alvos[i];
            if (!convitePromoAtivo) {
                motivoParada = 'interrompido';
                break;
            }
            if (getConvitesRestantesHoje() <= 0) {
                motivoParada = 'limite_diario';
                break;
            }
            if (!sock || connectionStatus !== 'connected') {
                motivoParada = 'desconectado';
                break;
            }
            if (banidosSet.has(rawNum) || convitesPromoEnviados.has(rawNum)) {
                ignorados++;
                continue;
            }

            try {
                // Verificar se o número existe no WhatsApp antes de enviar
                let exists = true;
                if (typeof sock.onWhatsApp === 'function') {
                    const check = await sock.onWhatsApp(targetJid).catch(() => null);
                    if (Array.isArray(check) && check.length > 0 && check[0] && check[0].exists === false) {
                        exists = false;
                    }
                }
                if (!exists) {
                    ignorados++;
                    continue;
                }

                // Simular digitação humana (1.5s - 3s)
                await sock.sendPresenceUpdate('composing', targetJid).catch(() => {});
                await new Promise(r => setTimeout(r, 1500 + Math.floor(Math.random() * 1500)));

                const textoMsg = buildSafeInviteText(promoLink, preco1Gb, i);
                await sock.sendMessage(targetJid, { text: textoMsg });
                await sock.sendPresenceUpdate('paused', targetJid).catch(() => {});

                convitesPromoEnviados.add(rawNum);
                convitesHojeCount++;
                enviados++;
                errosSeguidos = 0;
            } catch (eSend) {
                falhas++;
                errosSeguidos++;
                console.warn(`⚠️ [CONVITE ERRO] ${rawNum}: ${eSend.message}`);
                if (errosSeguidos >= 5) {
                    motivoParada = 'circuit_breaker';
                    break;
                }
            }

            if (!convitePromoAtivo || i === alvos.length - 1) break;

            // A cada 10 envios, pausa longa de 3 a 5 minutos (anti-banimento)
            if (enviados > 0 && enviados % 10 === 0) {
                const pausaLoteMs = 180000 + Math.floor(Math.random() * 120000);
                console.log(`🛡️ [ANTI-BAN CONVITES] ${enviados} enviados. Pausa de segurança de ${Math.round(pausaLoteMs / 1000)}s...`);
                await new Promise(r => setTimeout(r, pausaLoteMs));
            } else {
                // Intervalo aleatório seguro entre mensagens: 25s a 45s
                const delayMs = 25000 + Math.floor(Math.random() * 20000);
                await new Promise(r => setTimeout(r, delayMs));
            }
        }

        convitePromoAtivo = false;
        const titulo = motivoParada === 'interrompido'
            ? `🛑 *${label} INTERROMPIDO*`
            : motivoParada === 'circuit_breaker'
            ? `🚨 *${label} PAUSADO POR SEGURANÇA (5 erros seguidos)*`
            : motivoParada === 'limite_diario'
            ? `🛡️ *${label} PAUSADO (Limite diário de ${INVITE_DAILY_LIMIT} atingido)*`
            : motivoParada === 'desconectado'
            ? `⚠️ *${label} INTERROMPIDO (WhatsApp desconectado)*`
            : `✅ *${label} CONCLUÍDO*`;

        try {
            await sock.sendMessage(reportJid, {
                text: `${titulo}\n━━━━━━━━━━━━━━━━━━\n` +
                      `📤 *Enviados:* *${enviados}*\n` +
                      `⏭️ *Ignorados/Inválidos:* *${ignorados}*\n` +
                      `❌ *Falhas:* *${falhas}*\n` +
                      `🛡️ *Restante hoje:* *${getConvitesRestantesHoje()}/${INVITE_DAILY_LIMIT}*`
            });
        } catch (_) {}
    })();
}

// ══════════════════════════════════════════════════
function buscarPacotePorValor(valor, jid = null) {
    const vStr = String(Math.round(parseFloat(String(valor).replace(',', '.'))));
    const vNum = parseInt(vStr);

    // 1. PRIORIDADE MÁXIMA: Tabela específica do Grupo (se a mensagem veio de um grupo configurado)
    if (jid && String(jid).endsWith('@g.us') && DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[jid]) {
        const grpCfg = DYN_CFG.TABELAS_GRUPO[jid];
        const grpTabs = grpCfg.TABELAS || grpCfg;
        for (const cat of ['24hrs', '2dias', '3dias', 'semanal', 'mensal', 'ilimitado', 'especial', 'estudantes', 'saldo']) {
            if (grpTabs[cat] && grpTabs[cat][vStr]) {
                const p = grpTabs[cat][vStr];
                if (p.expiraEm && Date.now() > Number(p.expiraEm)) {
                    continue;
                }
                return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: cat, preco: vNum, origem: 'grupo_especifico' };
            }
        }
    }

    // 2. Tabela Geral do Sistema (Diários, Semanais, Mensais, Ilimitados, Especiais)
    if (DYN_CFG.TABELAS['24hrs'] && DYN_CFG.TABELAS['24hrs'][vStr]) {
        const p = DYN_CFG.TABELAS['24hrs'][vStr];
        return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: '24hrs', preco: vNum };
    }
    if (DYN_CFG.TABELAS['2dias'] && DYN_CFG.TABELAS['2dias'][vStr]) {
        const p = DYN_CFG.TABELAS['2dias'][vStr];
        return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, mb_inicial: p.inicial || p.quantidade_mb || p.quantidade, tipo: '2dias', preco: vNum };
    }
    if (DYN_CFG.TABELAS['3dias'] && DYN_CFG.TABELAS['3dias'][vStr]) {
        const p = DYN_CFG.TABELAS['3dias'][vStr];
        return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, mb_inicial: p.inicial || p.quantidade_mb || p.quantidade, tipo: '3dias', preco: vNum };
    }
    if (DYN_CFG.TABELAS['semanal'] && DYN_CFG.TABELAS['semanal'][vStr]) {
        const p = DYN_CFG.TABELAS['semanal'][vStr];
        return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: 'semanal', preco: vNum };
    }
    if (DYN_CFG.TABELAS['mensal'] && DYN_CFG.TABELAS['mensal'][vStr]) {
        const p = DYN_CFG.TABELAS['mensal'][vStr];
        return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: 'mensal', preco: vNum };
    }
    if (DYN_CFG.TABELAS['ilimitado'] && DYN_CFG.TABELAS['ilimitado'][vStr]) {
        const p = DYN_CFG.TABELAS['ilimitado'][vStr];
        return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: 'ilimitado', preco: vNum };
    }
    const pEspeciais = (DYN_CFG.PLANOS_ESPECIAIS && Object.keys(DYN_CFG.PLANOS_ESPECIAIS).length > 0)
        ? DYN_CFG.PLANOS_ESPECIAIS
        : DEFAULT_PLANOS_ESPECIAIS;

    if (pEspeciais && pEspeciais[vStr]) {
        const p = pEspeciais[vStr];
        const isFaseado = (p.tipo === 'faseado') || String(p.nome).toLowerCase().includes('faseado');
        const tipoFinal = isFaseado ? 'faseado' : 'renovavel';
        const mbInicial = p.inicial || (isFaseado ? 1024 : 3072);
        const mbTotal = p.total || (mbInicial + (p.diaria || (isFaseado ? 1024 : 100)) * (isFaseado ? 4 : 7));
        return {
            nome: p.nome,
            mb: mbTotal,
            mb_inicial: mbInicial,
            tipo: tipoFinal,
            preco: vNum
        };
    }
    // (Tabelas de Fornecimento são exclusivas do WhatsApp de Fornecimento — não misturar com Revenda)

    // 3. Fallback: procurar em qualquer grupo se não foi achado na tabela geral
    if (DYN_CFG.TABELAS_GRUPO) {
        for (const [gJid, grpObj] of Object.entries(DYN_CFG.TABELAS_GRUPO)) {
            if (!String(gJid).endsWith('@g.us')) continue;
            const grpTabs = grpObj.TABELAS || grpObj;
            for (const cat of ['24hrs', 'semanal', 'mensal', 'ilimitado', 'especial']) {
                if (grpTabs[cat] && grpTabs[cat][vStr]) {
                    const p = grpTabs[cat][vStr];
                    return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: cat, preco: vNum, origem: 'fallback_outro_grupo' };
                }
            }
        }
    }

    // 4. Tolerância ±1 MT (arredondamento) — PROTECÇÃO DE LUCRO:
    //    Só é válido se o cliente pagou >= preço do pacote (delta negativo = cliente pagou a mais = OK)
    //    NUNCA entregar pacote cujo preço é MAIOR que o valor pago (delta positivo BLOQUEADO)
    for (const delta of [-1, 1]) {
        const precoReal = vNum + delta;
        // ⛔ Bloquear: cliente pagou menos que o preço do pacote (prejuízo)
        if (vNum < precoReal) continue;
        const nearStr = String(precoReal);
        if (DYN_CFG.TABELAS['24hrs'] && DYN_CFG.TABELAS['24hrs'][nearStr]) {
            const p = DYN_CFG.TABELAS['24hrs'][nearStr];
            return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: '24hrs', preco: precoReal };
        }
        if (DYN_CFG.TABELAS['semanal'] && DYN_CFG.TABELAS['semanal'][nearStr]) {
            const p = DYN_CFG.TABELAS['semanal'][nearStr];
            return { nome: p.nome, mb: p.quantidade_mb || p.quantidade, tipo: 'semanal', preco: precoReal };
        }
    }

    // 5. ⚡ CALCULADOR AUTOMÁTICO INTELIGENTE (valores fora da tabela)
    const pacoteCalculado = calcularPacoteProporcional(vNum, jid);
    if (pacoteCalculado) {
        console.log(`🧮 [CALCULADOR PROPORCIONAL] Valor ${vNum} MT fora da tabela convertido em ${pacoteCalculado.mb} MB!`);
        return pacoteCalculado;
    }

    return null;
}

// ══════════════════════════════════════════════════
// DETECÇÃO FLEXÍVEL DE COMPROVATIVOS (PRIVADO E GRUPO)
// Igual ao bot original - identifica qualquer formato M-Pesa/e-Mola
// ══════════════════════════════════════════════════
const pendingPayments = new Map(); // chave: jid + ":" + senderNumber
const lidToPhoneMap = new Map([
    ['216054655656152', '258850401416'],
    ['167894566592572', '258850401416']
]); // chave: cleanLid -> cleanPhone

// Sincronizar LIDs persistentes do customerServices
try {
    if (customerServices && typeof customerServices.obterTodosLids === 'function') {
        const storedLids = customerServices.obterTodosLids();
        for (const [l, p] of storedLids.entries()) {
            lidToPhoneMap.set(l, p);
            try { customerServices.vincularLidTelefone(l, p); } catch (_) { }
        }
    }
} catch (_) { }

function normalizarValorMT(raw) {
    let s = String(raw || '').replace(/\s/g, '');
    if (!s) return null;
    if (s.includes(',') && s.includes('.')) {
        if (s.lastIndexOf('.') > s.lastIndexOf(',')) {
            s = s.replace(/,/g, '');
        } else {
            s = s.replace(/\./g, '').replace(',', '.');
        }
    } else if (s.includes(',')) {
        if (/^\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, '');
        else s = s.replace(',', '.');
    } else if ((s.match(/\./g) || []).length > 1) {
        s = s.replace(/\./g, '');
    }
    return s;
}

function extrairValorMT(texto) {
    if (!texto) return null;
    const mTransf = texto.match(/Transferiste\s+([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
    if (mTransf) return normalizarValorMT(mTransf[1]);
    const mReceb = texto.match(/(?:Recebeste|Recebeu|Creditado|Depositado)\s+([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
    if (mReceb) return normalizarValorMT(mReceb[1]);
    const mValor = texto.match(/Valor\s*[:.]?\s*([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
    if (mValor) return normalizarValorMT(mValor[1]);
    const mGeral = texto.match(/([\d.,]+)\s*(?:MT|MZN|Mts?)\b/i);
    if (mGeral) return normalizarValorMT(mGeral[1]);
    return null;
}

function extrairTxId(texto) {
    if (!texto) return null;

    // 1. Padrão explícito com label de ID/Transação/Ref (MÁXIMA PRIORIDADE - 100% certeiro)
    // Cobre: 'ID da transacao: PP251205.2043.k61611', 'ID da transacao PP...', 'ID Trans: PP260819.0642.B03818', 'Ref: DHJ4L92EBZW', 'TxId: ...'
    const mExplicit = texto.match(/(?:ID\s*(?:da)?\s*transa[cç][aã]o|ID\s*Trans(?:a[cç][aã]o)?|TxId|Ref(?:er[eê]ncia)?|Transa[cç][aã]o(?:\s*N[oº.]?)?)\s*[:.]?\s*([A-Z0-9]+(?:\.[A-Z0-9]+)*)/i);
    if (mExplicit && mExplicit[1]) {
        let cand = mExplicit[1].toUpperCase().trim();
        if (cand.endsWith('.')) cand = cand.slice(0, -1);
        if (!/^(258)?8[2-7]\d{7}$/.test(cand) && cand.length >= 6) {
            return cand;
        }
    }

    // 2. Padrão específico e-Mola / Vodacom PP: PP + 6 dígitos data + 4 dígitos hora + código alfanumérico
    // Ex: PP260818.1138.924955, PP251205.2043.k61611, PP260819.0642.B03818
    const mPP = texto.match(/\b((?:PP|N|T)[0-9]{6,}(?:\.[A-Z0-9]{2,15}){1,4})\b/i) || texto.match(/\b(PP[0-9]{6}\.[0-9]{4}\.[A-Z0-9]{4,8})\b/i);
    if (mPP && mPP[1]) {
        let cand = mPP[1].toUpperCase().trim();
        if (cand.endsWith('.')) cand = cand.slice(0, -1);
        return cand;
    }

    // 3. Padrão específico M-Pesa com 'Confirmado [CODE]' (permite pontos para casos PP e outros)
    const mConf = texto.match(/Confirmado\s+([A-Z0-9]+(?:\.[A-Z0-9]+)*)\b/i);
    if (mConf && mConf[1]) {
        let c = mConf[1].toUpperCase().trim();
        if (c.endsWith('.')) c = c.slice(0, -1);
        if (!/^(258)?8[2-7]\d{7}$/.test(c) && c.length >= 6) return c;
    }

    // 4. Padrão alfanumérico padrão M-Pesa (10 a 12 caracteres com letras e números misturados)
    const mAlphanum = texto.match(/\b([A-Z][A-Z0-9]{9,12})\b/);
    if (mAlphanum && mAlphanum[1]) {
        const c = mAlphanum[1].toUpperCase().trim();
        const commonIgnored = ['CONFIRMADO', 'TRANSFERISTE', 'RECEBESTE', 'NOTIFICACAO', 'COMPROVATIVO', 'AUTOMATICA'];
        if (!commonIgnored.includes(c) && /[0-9]/.test(c)) {
            return c;
        }
    }

    // 5. Fallback geral original aperfeiçoado
    const commonWords = [
        'CONFIRMADO', 'RECEBESTE', 'TRANSFERISTE', 'RECEBEU', 'SALDO', 'VODACOM', 'MOVITEL',
        'EMOLA', 'MPESA', 'PAGAMENTO', 'OPERADORA', 'CONTA', 'VALOR', 'AUTOMATICAMENTE',
        'EXEMPLO', 'COMPROVATIVO', 'DESTINATARIO', 'TRANSFERENCIA', 'INSTANTANEA',
        'ACTIVACAO', 'ATIVACAO', 'NOTIFICACAO', 'MENSAGEM', 'VERIFICADO', 'TRANSAÇÃO', 'TRANSACAO'
    ];
    const regex = /\b([A-Z0-9]{6,25}(?:\.[A-Z0-9]{2,15})*)\b/gi;
    let match;
    let results = [];

    while ((match = regex.exec(texto)) !== null) {
        let ref = match[1].toUpperCase().trim();
        if (ref.endsWith('.')) ref = ref.slice(0, -1);
        if (commonWords.includes(ref)) continue;
        if (/^(258)?(8[2-7]\d{7})$/.test(ref)) continue; // telefone, ignora
        if (/^8[2-7]X+$/i.test(ref)) continue; // exemplo de máscara como 84XXXXXXX

        const temLetra = /[A-Z]/.test(ref);
        const temNumero = /[0-9]/.test(ref);

        if (temLetra && temNumero) {
            results.push({ val: ref, score: 100 });
        } else if (ref.length >= 8 && temNumero) {
            results.push({ val: ref, score: 50 });
        }
    }

    if (results.length === 0) return 'TXN-' + Date.now();
    return results.sort((a, b) => b.score - a.score || b.val.length - a.val.length)[0].val;
}

// ══════════════════════════════════════════════════════════════════════════
// VALIDADORES ESTRITOS DE COMPROVATIVO: APENAS M-PESA E E-MOLA SÃO VÁLIDOS!
// ══════════════════════════════════════════════════════════════════════════

function isMpesaReceipt(texto) {
    if (!texto) return false;
    const cleanLower = String(texto).trim().toLowerCase();

    // 1. Rejeições estritas: transferências de saldo/crédito, recarga voucher, txuna, empréstimo, bónus
    if (/(?:saldo\s+(?:de\s+)?(?:voz|dados|megas|internet|recarga|principal)|transferiste\s+saldo|recebeste\s+saldo|transferiu\s+saldo|recebeu\s+saldo|txuna|empr[eé]stimo|recarga\s+(?:de\s+)?\d|b[oó]nus)/i.test(cleanLower)) {
        return false;
    }

    // 2. Rejeitar mensagens de bancos e outros canais se não for M-Pesa
    if (/(?:bci|millennium|bim|standard\s*bank|moza|banco|carteira\s*m[oó]vel|mkesh|tmcel)/i.test(cleanLower) && !cleanLower.includes('m-pesa') && !cleanLower.includes('mpesa')) {
        return false;
    }

    // 3. Indicadores M-Pesa obrigatórios (Confirmado ou palavra-chave M-Pesa)
    const hasMpesaKeyword = /\bm-?pesa\b/i.test(cleanLower);
    const hasConfirmado = /\bconfirmado\b/i.test(cleanLower);
    if (!hasMpesaKeyword && !hasConfirmado) {
        return false;
    }

    // 4. Ação de transação em dinheiro
    const hasAction = /(?:recebeu|recebeste|depositou|creditou|transferiste|transferiu|pagou|enviou)\s+(?:de\s+)?[\d.,]+\s*(?:mt|mzn|mts?)/i.test(cleanLower) ||
        /[\d.,]+\s*(?:mt|mzn|mts?)\s+(?:de|para)\s+/i.test(cleanLower);

    // 5. Valor monetário em MT/MZN
    const hasValor = /[\d.,]+\s*(?:mt|mzn|mts?)\b/i.test(cleanLower);

    return (hasMpesaKeyword || hasConfirmado) && hasAction && hasValor;
}

function isEmolaReceipt(texto) {
    if (!texto) return false;
    const cleanLower = String(texto).trim().toLowerCase();

    // 1. Rejeições estritas: partilha de saldo de voz/dados, empréstimo, recarga
    if (/(?:partilha\s+de\s+saldo|saldo\s+(?:de\s+)?(?:voz|dados|megas|internet)|cr[eé]dito\s+emprestado|empresta\s+movitel|recarga\s+(?:de\s+)?\d)/i.test(cleanLower)) {
        return false;
    }

    // 2. Rejeitar mensagens de bancos e outros
    if (/(?:bci|millennium|bim|standard\s*bank|moza|banco)/i.test(cleanLower) && !cleanLower.includes('emola') && !cleanLower.includes('e-mola')) {
        return false;
    }

    // 3. Indicadores e-Mola obrigatórios (ID da transação PP... ou palavra-chave e-Mola)
    const hasEmolaKeyword = /\be-?mola\b/i.test(cleanLower);
    const hasIdTrans = /\b(?:id\s*(?:da\s*)?transa[cç][aã]o|id\s*trans|transaction\s*id)\b/i.test(cleanLower);
    const hasPPCode = /\bpp[0-9]{6}\b/i.test(cleanLower);

    if (!hasEmolaKeyword && !hasIdTrans && !hasPPCode) {
        return false;
    }

    // 4. Valor monetário em MT/MZN
    const hasValor = /[\d.,]+\s*(?:mt|mzn|mts?)\b/i.test(cleanLower);

    return hasValor;
}

function isComprovativo(texto) {
    if (!texto) return false;
    return isMpesaReceipt(texto) || isEmolaReceipt(texto);
}

function separarMultiplosComprovativos(texto) {
    if (!texto) return [];
    const regexDivisor = /(?=(?:\bConfirmado\s+[A-Z0-9]{6,}|\b(?:ID\s*(?:da\s*)?transa[cç][aã]o|Transaction\s*ID|ID\s*Trans)\b))/gi;
    let blocos = texto.split(regexDivisor).map(b => b.trim()).filter(b => b.length > 15);
    if (blocos.length < 2) {
        const porLinhas = texto.split(/(?:\r?\n){2,}/).map(b => b.trim()).filter(b => b.length > 15);
        if (porLinhas.length >= 2) blocos = porLinhas;
    }
    const comprovativos = [];
    const idsVistos = new Set();
    for (const bloco of blocos) {
        // 🛑 APENAS processa o bloco se for comprovativo genuíno M-Pesa ou e-Mola!
        if (!isComprovativo(bloco)) continue;

        const val = extrairValorMT(bloco);
        const tx = extrairTxId(bloco);
        if (val && tx && !idsVistos.has(tx)) {
            idsVistos.add(tx);
            const isEmola = isEmolaReceipt(bloco);
            comprovativos.push({
                txn_id: tx,
                valor: parseFloat(val),
                metodo: isEmola ? 'emola' : 'mpesa',
                metodoNome: isEmola ? 'e-Mola' : 'M-Pesa',
                raw: bloco
            });
        }
    }
    return comprovativos;
}

function getNumerosDeposito() {
    const list = new Set();
    try {
        const pay = getPaymentDetails();
        if (pay.mpesa_num) {
            const c = String(pay.mpesa_num).replace(/\D/g, '').slice(-9);
            if (c.length === 9) list.add(c);
        }
        if (pay.emola_num) {
            const c = String(pay.emola_num).replace(/\D/g, '').slice(-9);
            if (c.length === 9) list.add(c);
        }
    } catch (e) {
        console.warn('⚠️ [PAGAMENTO] Erro ao obter números de depósito:', e.message);
    }
    list.add('856268811');
    list.add('879691565');
    list.add('864882152');
    return list;
}

function isNumeroDeposito(num) {
    if (!num) return false;
    const clean = String(num).replace(/\D/g, '').slice(-9);
    return getNumerosDeposito().has(clean);
}

function extrairNumeroDestino(texto, allowDepositNumbers = false) {
    if (!texto) return null;
    const clean = String(texto).trim();
    const digitsOnly = clean.replace(/[^\d]/g, '');

    // Se o texto for exatamente um número de telefone com ou sem 258
    if (/^(?:258)?(8[4-5]\d{7})$/.test(digitsOnly)) {
        const num = digitsOnly.slice(-9);
        if (allowDepositNumbers || !isNumeroDeposito(num)) return num;
        return null;
    }

    // Buscar qualquer número Vodacom (84 ou 85) de 9 dígitos no texto
    const regex = /(?:^|[^\d])(?:258)?(8[4-5]\s*\d{3}\s*\d{4}|8[4-5]\d{7})(?=[^\d]|$)/g;
    let match;
    let candidates = [];
    while ((match = regex.exec(clean)) !== null) {
        const rawNum = match[1].replace(/\s+/g, '');
        if (/^8[4-5]\d{7}$/.test(rawNum) && (allowDepositNumbers || !isNumeroDeposito(rawNum))) {
            candidates.push(rawNum);
        }
    }
    return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

function extrairNumeroDestinoAbaixoDoComprovativo(texto) {
    if (!texto) return null;
    const lines = String(texto).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    // Se só tem 1 linha, o cliente enviou apenas o comprovativo sem número abaixo
    if (lines.length < 2) return null;

    // Verificar da última linha para cima até a segunda linha
    for (let i = lines.length - 1; i >= 1; i--) {
        const l = lines[i];
        // Se a linha contém termos da operadora, faz parte do comprovativo
        if (/(?:confirmado|transferiste|recebeste|recebeu|transferiu|saldo|taxa foi|liga 100|m-pesa|e-mola|vodacom|movitel|em caso de duvida)/i.test(l)) {
            continue;
        }
        // Linha explícita abaixo do comprovativo aceita inclusive números de depósito se escritos separadamente
        const num = extrairNumeroDestino(l, true);
        if (num) {
            return num;
        }
    }
    return null;
}

function isPerguntaOnlineBot(texto) {
    if (!texto) return false;
    const s = String(texto).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    return /\b(?:estao|esta|estas|tao|ta|tas)\s+(?:on|online|ativo|ativos|activos?|ativas?|funcionar|funcionando|operacional|a\s+trabalhar|pronto|prontos)\b/i.test(s) ||
        /\b(?:online|ta\s+on|tao\s+on|estas?\s+ai|alguem\s+ai|voce\s+esta\s+ativo|vc\s+esta\s+ativo|estao\s+ativos?)\b/i.test(s) ||
        /^(?:on|online|ativo|activos?)\??$/i.test(s);
}

function isPerguntaComprarBot(texto) {
    if (!texto) return false;
    const s = String(texto).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    return /\b(?:posso\s+(?:comprar|pagar|transferir|mandar|pedir|fazer\s+pedido|recarregar))\b/i.test(s) ||
        /\b(?:tem\s+(?:megas?|dados?|net|saldo|recarga))\b/i.test(s) ||
        /\b(?:estao\s+a\s+vender|ainda\s+tem\s+(?:megas?|net)|quero\s+comprar)\b/i.test(s);
}

async function gerarRespostaStatusOnline(jid = null) {
    if (modoManutencao) {
        return (
            `⚠️ *EM MANUTENÇÃO NO MOMENTO* ⏳\n\n` +
            `Estou a fazer um ajuste rápido no sistema agora. Assim que voltar online aviso logo por aqui! 🌐`
        );
    }
    const health = await getSystemHealthSummary();
    if (!health.canBuyDaily) {
        if (jid) addWaitingBuyer(jid);
        return (
            `⏳ *ESTOU ON, MAS AS PORTAS ATINGIRAM O LIMITE* 📱\n\n` +
            `Os celulares atingiram o limite de transferência / estão sem stock neste momento` +
            `${health.queueCount > 0 ? ` (temos ${health.queueCount} pedido(s) na fila)` : ''}.\n` +
            `Assim que o ADM trocar os cartões e zerar as portas, mando mensagem aqui para poderes comprar à vontade! 🤝`
        );
    }
    return (
        `🟢⚡ *SIM, ESTOU ONLINE!* 📶\n\n` +
        `Tudo livre por aqui e a despachar na hora! Pode mandar o comprovativo do M-Pesa ou e-Mola com o teu número Vodacom que cai em segundos. 🚀`
    );
}

async function gerarRespostaPossoComprar(jid = null) {
    if (modoManutencao) {
        return (
            `⚠️ *EM MANUTENÇÃO NO MOMENTO* ⏳\n` +
            `Não estou a receber pedidos agora, mas assim que terminar aviso logo!`
        );
    }
    const health = await getSystemHealthSummary();
    if (!health.canBuyDaily) {
        if (jid) addWaitingBuyer(jid);
        return (
            `⚠️ *AINDA NÃO, PEÇO UM POUCO DE PACIÊNCIA!* 🙏\n\n` +
            `Neste momento os celulares atingiram o limite de transferência ou ficaram sem stock temporariamente.\n` +
            `Assim que o ADM trocar os cartões e as portas estiverem livres, eu aviso logo por aqui para poderes comprar à vontade! 📲`
        );
    }
    const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();
    return (
        `🚀 *SIM, PODE COMPRAR À VONTADE!* 🛒\n\n` +
        `As portas estão livres e a ativação está rápida!\n` +
        `🔴 *M-Pesa:* \`${mpesa_num}\` _(${mpesa_name || 'Kelven Junior'})_\n` +
        `🟡 *e-Mola:* \`${emola_num}\` _(${emola_name || 'Kelven Junior Anabela Nharrava'})_\n\n` +
        `📝 _Transfere e manda o SMS, foto ou PDF do comprovativo com o teu número Vodacom._`
    );
}

function extrairTextoAbaixoDoComprovativo(texto) {
    if (!texto) return '';
    const lines = String(texto).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return '';
    const nonReceiptLines = [];
    for (let i = 1; i < lines.length; i++) {
        const l = lines[i];
        if (/(?:confirmado|transferiste|recebeste|recebeu|transferiu|saldo|taxa foi|liga 100|m-pesa|e-mola|vodacom|movitel|em caso de duvida)/i.test(l)) {
            continue;
        }
        nonReceiptLines.push(l);
    }
    return nonReceiptLines.join('\n');
}

function processarAddTabelaCompleta(corpo, targetJid = null) {
    function _parseToMB(sizeStr) {
        sizeStr = sizeStr.trim().replace(/,/g, '.');
        const gMatch = sizeStr.match(/([\d.]+)\s*GB/i);
        if (gMatch) return Math.round(parseFloat(gMatch[1]) * 1024);
        const mMatch = sizeStr.match(/([\d.]+)\s*MB/i);
        if (mMatch) return Math.round(parseFloat(mMatch[1]));
        const num = parseFloat(sizeStr);
        return isNaN(num) ? 0 : Math.round(num);
    }

    const lines = corpo.split(/\n/);
    let currentSection = null;
    let newTabelas = { '24hrs': {}, '2dias': {}, '3dias': {}, 'semanal': {}, 'mensal': {}, 'ilimitado': {}, 'saldo': {} };
    let newEspeciais = {};
    let contador = 0;

    for (const rawLine of lines) {
        const line = rawLine.replace(/[*_~`┌┐└┘│─]/g, '').trim();
        if (!line) continue;

        const priceMatch = line.match(/([\d.,]+)\s*MT\b/i) || line.match(/[-—👉:=➔➜➤→>]+\s*([\d.,]+)\s*$/);
        const sizeMatch = line.match(/([\d.,]+\s*(?:GB|MB))\b/i);
        const isPackageLine = Boolean(priceMatch && sizeMatch);

        if (!isPackageLine) {
            if (/FASEAD.*MENSAL|MENSAL.*INTERATIV/i.test(line)) { currentSection = null; continue; }
            if (/RENOV[AÁ]V/i.test(line)) { currentSection = 'renovavel'; continue; }
            if (/FASEAD/i.test(line)) { currentSection = 'faseado'; continue; }
            if (/2\s*DIAS?|DOIS\s*DIAS?/i.test(line)) { currentSection = '2dias'; continue; }
            if (/3\s*DIAS?|TR[EÊ]S\s*DIAS?|72\s*H/i.test(line)) { currentSection = '3dias'; continue; }
            if (/DI[AÁ]R|24\s*H/i.test(line)) { currentSection = '24hrs'; continue; }
            if (/SEMAN/i.test(line)) { currentSection = 'semanal'; continue; }
            if (/MENS/i.test(line)) { currentSection = 'mensal'; continue; }
            if (/ILIMITAD|TUDO\s*TOP/i.test(line) || /VODACOM|MOVITEL/i.test(line)) { currentSection = 'ilimitado'; continue; }
            if (/SALDO|FORNEC/i.test(line)) { currentSection = 'saldo'; continue; }
            continue;
        }

        let targetSection = currentSection;
        if (!targetSection) {
            if (/RENOV[AÁ]V/i.test(line)) targetSection = 'renovavel';
            else if (/FASEAD/i.test(line)) targetSection = 'faseado';
            else if (/2\s*DIAS?|DOIS\s*DIAS?/i.test(line)) targetSection = '2dias';
            else if (/3\s*DIAS?|TR[EÊ]S\s*DIAS?|72\s*H/i.test(line)) targetSection = '3dias';
            else if (/24\s*H|DI[AÁ]R/i.test(line)) targetSection = '24hrs';
            else if (/7\s*DIAS|SEMAN/i.test(line)) targetSection = 'semanal';
            else if (/30\s*DIAS|MENS/i.test(line)) targetSection = 'mensal';
            else if (/ILIMITAD|TUDO\s*TOP/i.test(line)) targetSection = 'ilimitado';
            else if (/SALDO/i.test(line)) targetSection = 'saldo';
        }
        if (!targetSection) continue;

        const preco = Math.round(parseFloat(priceMatch[1].replace(',', '.')));
        const mb = _parseToMB(sizeMatch[1]);
        if (!(preco > 0 && mb > 0)) continue;

        if (targetSection === 'renovavel') {
            const extraMatch = line.match(/\+\s*([\d.,]+)\s*(MB|GB)?/i);
            const extraMb = extraMatch ? (extraMatch[2] && /GB/i.test(extraMatch[2]) ? Math.round(parseFloat(extraMatch[1].replace(',', '.')) * 1024) : Math.round(parseFloat(extraMatch[1].replace(',', '.')))) : 700;
            const diariaMb = Math.max(100, Math.round(extraMb / 7));
            newEspeciais[String(preco)] = {
                nome: `♻️ ${sizeMatch[1].trim()}+${extraMb} (Renovação)`,
                tipo: 'renovavel',
                total: mb + extraMb,
                inicial: mb,
                diaria: diariaMb
            };
            contador++;
            continue;
        }

        if (targetSection === 'faseado') {
            const diariaMb = 1024;
            const inicialMb = 1024;
            newEspeciais[String(preco)] = {
                nome: `📉 ${sizeMatch[1].trim()} Faseado (1GB/dia)`,
                tipo: 'faseado',
                total: Math.max(mb, inicialMb + diariaMb),
                inicial: inicialMb,
                diaria: diariaMb
            };
            contador++;
            continue;
        }

        const suffix = targetSection === '24hrs' ? ' 24h'
            : targetSection === '2dias' ? ' 2 Dias (24h)'
            : targetSection === '3dias' ? ' 3 Dias (72h)'
            : targetSection === 'semanal' ? ' 7 Dias'
            : targetSection === 'ilimitado' ? ' Tudo Top'
            : targetSection === 'saldo' ? ' Saldo'
            : ' Mensal';
        const nome = sizeMatch[1].trim() + suffix;

        const pkgObj = {
            quantidade: mb,
            nome,
            quantidade_mb: mb,
            periodo: targetSection,
            tipo: targetSection
        };
        if (targetSection === '2dias' || targetSection === '3dias') {
            const diasAtualizacoes = targetSection === '2dias' ? 1 : 2;
            const diariaMb = 100;
            pkgObj.inicial = mb;
            pkgObj.diaria = diariaMb;
            pkgObj.total = mb + (diariaMb * diasAtualizacoes);
        }
        newTabelas[targetSection][String(preco)] = pkgObj;
        contador++;
    }

    if (contador > 0) {
        const resumo = [];
        const catNomes = {
            '24hrs': '📦 Diário (24h)',
            '2dias': '📆 2 Dias (24h)',
            '3dias': '📆 3 Dias (72h)',
            'semanal': '📅 Semanal',
            'mensal': '🗓️ Mensal',
            'ilimitado': '🌐 Ilimitado',
            'saldo': '💳 Saldo'
        };

        // Se foi especificado um grupo, salvar como tabela exclusiva do grupo
        if (targetJid && String(targetJid).endsWith('@g.us')) {
            if (!DYN_CFG.TABELAS_GRUPO) DYN_CFG.TABELAS_GRUPO = {};
            const maxTab = getLicenseMaxTables();
            const existingGroupCount = Object.keys(DYN_CFG.TABELAS_GRUPO).length;
            if (!DYN_CFG.TABELAS_GRUPO[targetJid] && (existingGroupCount + 1) >= maxTab) {
                return `⛔ *LIMITE DE TABELAS DO PLANO ATINGIDO (${maxTab})!*\nO seu plano atual permite até *${maxTab}* tabela(s) no total (1 geral + ${Math.max(0, maxTab - 1)} por grupo).\n💡 Faça upgrade de plano para criar mais tabelas personalizadas.`;
            }
            if (!DYN_CFG.TABELAS_GRUPO[targetJid]) DYN_CFG.TABELAS_GRUPO[targetJid] = { TABELAS: {} };
            if (!DYN_CFG.TABELAS_GRUPO[targetJid].TABELAS) DYN_CFG.TABELAS_GRUPO[targetJid].TABELAS = {};

            for (const cat of Object.keys(newTabelas)) {
                if (Object.keys(newTabelas[cat]).length > 0) {
                    DYN_CFG.TABELAS_GRUPO[targetJid].TABELAS[cat] = newTabelas[cat];
                    resumo.push(`${catNomes[cat] || cat}: *${Object.keys(newTabelas[cat]).length} pacotes*`);
                }
            }
            if (Object.keys(newEspeciais).length > 0) {
                DYN_CFG.TABELAS_GRUPO[targetJid].PLANOS_ESPECIAIS = {
                    ...(DYN_CFG.TABELAS_GRUPO[targetJid].PLANOS_ESPECIAIS || {}),
                    ...newEspeciais
                };
                resumo.push(`♻️/📉 Especiais (Renovável/Faseado): *${Object.keys(newEspeciais).length} pacotes*`);
            }
            salvarBotConfig();
            return `✅ *TABELA EXCLUSIVA DESTE GRUPO ATUALIZADA!* 👥\n\n${resumo.join('\n')}\n\n_Total: ${contador} pacotes salvos exclusivamente para este grupo._\n_Clientes aqui verão e comprarão por estes preços!_`;
        }

        // Caso contrário, salvar na Tabela Geral do Sistema
        for (const cat of Object.keys(newTabelas)) {
            if (Object.keys(newTabelas[cat]).length > 0) {
                // FULL REPLACE — remove all stale old entries for this category
                DYN_CFG.TABELAS[cat] = newTabelas[cat];
                resumo.push(`${catNomes[cat] || cat}: *${Object.keys(newTabelas[cat]).length} pacotes*`);
            }
        }
        if (Object.keys(newEspeciais).length > 0) {
            const renovs = Object.values(newEspeciais).some(x => x.tipo === 'renovavel');
            const fass = Object.values(newEspeciais).some(x => x.tipo === 'faseado');
            const baseEsp = { ...((DYN_CFG.PLANOS_ESPECIAIS && Object.keys(DYN_CFG.PLANOS_ESPECIAIS).length > 0) ? DYN_CFG.PLANOS_ESPECIAIS : DEFAULT_PLANOS_ESPECIAIS) };
            for (const [k, v] of Object.entries(baseEsp)) {
                if ((renovs && v.tipo === 'renovavel') || (fass && v.tipo === 'faseado')) {
                    delete baseEsp[k];
                }
            }
            DYN_CFG.PLANOS_ESPECIAIS = { ...baseEsp, ...newEspeciais };
            resumo.push(`♻️/📉 Especiais (Renovável/Faseado): *${Object.keys(newEspeciais).length} pacotes*`);
        }
        salvarBotConfig();
        return `✅ *TABELA GERAL ATUALIZADA COM SUCESSO!*\n\n${resumo.join('\n')}\n\n_Total: ${contador} pacotes substituídos no sistema geral._`;
    }

    return `⚠️ Não foi possível identificar pacotes na tabela colada.\nUse o formato:\n*1GB 24h - 23 MT*`;
}

let firestoreDbInstance = null;
const fileHashCache = new Map();
let backupDebounceTimer = null;

function isEssentialAuthFile(fileName) {
    return fileName === 'creds.json' || fileName.startsWith('app-state-sync-key-');
}

function backupAuthToFirestore(db) {
    if (!db || !fs.existsSync(AUTH_DIR)) return;
    if (backupDebounceTimer) clearTimeout(backupDebounceTimer);
    backupDebounceTimer = setTimeout(async () => {
        try {
            const files = fs.readdirSync(AUTH_DIR).filter(isEssentialAuthFile);
            let batch = db.batch();
            let count = 0;
            for (const file of files) {
                const filePath = path.join(AUTH_DIR, file);
                if (fs.statSync(filePath).isFile()) {
                    const content = fs.readFileSync(filePath, 'utf8');
                    if (fileHashCache.get(file) !== content) {
                        fileHashCache.set(file, content);
                        batch.set(db.collection('whatsapp_cloud_auth').doc(encodeURIComponent(file)), {
                            content,
                            updatedAt: Date.now()
                        }, { merge: true });
                        count++;
                        if (count % 400 === 0) {
                            await batch.commit();
                            batch = db.batch();
                        }
                    }
                }
            }
            if (count % 400 !== 0 && count > 0) {
                await batch.commit();
            }
            if (count > 0) {
                console.log(`💾 [BAILEYS NUVEM] ${count} ficheiros essenciais de sessão sincronizados no Firestore.`);
            }
        } catch (e) {
            console.warn('⚠️ [BAILEYS NUVEM] Falha no backup para Firestore:', e.message);
        }
    }, 30000);
}

async function restoreAuthFromFirestore(db) {
    if (!db) return;
    try {
        const credsExist = fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
        if (credsExist) {
            console.log('ℹ️ [BAILEYS NUVEM] creds.json local presente. Pulando restore do Firestore para evitar conflito.');
            return;
        }
        const snap = await db.collection('whatsapp_cloud_auth').get();
        if (snap.empty) {
            console.log('ℹ️ [BAILEYS NUVEM] Nenhuma sessão prévia no Firestore.');
            return;
        }
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        let restored = 0;
        for (const doc of snap.docs) {
            const fileName = decodeURIComponent(doc.id);
            if (!isEssentialAuthFile(fileName)) continue;
            const content = doc.data().content;
            if (content) {
                fs.writeFileSync(path.join(AUTH_DIR, fileName), content, 'utf8');
                restored++;
            }
        }
        console.log(`📥 [BAILEYS NUVEM] ${restored} ficheiros essenciais restaurados do Firestore! Sessão recuperada sem QR.`);
    } catch (e) {
        console.warn('⚠️ [BAILEYS NUVEM] Falha ao restaurar sessão do Firestore:', e.message);
    }
}

async function restoreConfigsFromFirestore(db) {
    if (!db) return;
    try {
        const doc = await db.collection('bot_settings').doc('pricing_tables').get();
        const localTs = Number(DYN_CFG.CONFIG_UPDATED_AT || 0);
        if (doc.exists) {
            const data = doc.data() || {};
            const remoteTs = Number(data.CONFIG_UPDATED_AT || 0);
            if (localTs > remoteTs) {
                console.log(`📤 [FIRESTORE CONFIG] bot_config.js local mais recente (${localTs} > ${remoteTs}). Atualizando Firestore com tabelas e contas atuais...`);
                await db.collection('bot_settings').doc('pricing_tables').set(DYN_CFG);
                await db.collection('bot_settings').doc('local_config').set(LOCAL_CFG);
                return;
            }
            if (data && data.TABELAS) {
                // ── Deep merge: preservar TABELAS_GRUPO do bot_config.js como base,
                // e fundir com os dados do Firestore por grupo (Firestore prevalece por grupo,
                // mas grupos só existentes localmente não são apagados).
                const localTabelasGrupo = DYN_CFG.TABELAS_GRUPO || {};
                const remoteTabelasGrupo = data.TABELAS_GRUPO || {};
                const mergedTabelasGrupo = { ...localTabelasGrupo };
                for (const [jid, grpData] of Object.entries(remoteTabelasGrupo)) {
                    // Dados do Firestore têm prioridade (são os mais recentes editados em runtime)
                    mergedTabelasGrupo[jid] = grpData;
                }

                // ── Merge inteligente de TABELAS: se alguma categoria (ex: semanal, mensal, ilimitado)
                // estiver vazia no Firestore, manter os pacotes da tabela geral padrão do bot_config.js
                const localTabelas = DYN_CFG.TABELAS || {};
                const remoteTabelas = data.TABELAS || {};
                const mergedTabelas = { ...localTabelas };
                let preencheuVazias = false;
                for (const cat of new Set([...Object.keys(localTabelas), ...Object.keys(remoteTabelas)])) {
                    const remoteCat = remoteTabelas[cat];
                    const localCat = localTabelas[cat];
                    if (remoteCat && Object.keys(remoteCat).length > 0) {
                        mergedTabelas[cat] = remoteCat;
                    } else if (localCat && Object.keys(localCat).length > 0) {
                        mergedTabelas[cat] = localCat;
                        preencheuVazias = true;
                    }
                }

                const localFornecNet = DYN_CFG.TABELAS_FORNECIMENTO_INTERNET || {};
                const remoteFornecNet = data.TABELAS_FORNECIMENTO_INTERNET || {};
                const mergedFornecNet = Object.keys(remoteFornecNet).length > 0 ? remoteFornecNet : localFornecNet;
                if (Object.keys(remoteFornecNet).length === 0 && Object.keys(localFornecNet).length > 0) preencheuVazias = true;

                const localFornecSaldo = DYN_CFG.TABELAS_FORNECIMENTO || {};
                const remoteFornecSaldo = data.TABELAS_FORNECIMENTO || {};
                const mergedFornecSaldo = Object.keys(remoteFornecSaldo).length > 0 ? remoteFornecSaldo : localFornecSaldo;
                if (Object.keys(remoteFornecSaldo).length === 0 && Object.keys(localFornecSaldo).length > 0) preencheuVazias = true;

                // Aplicar o resto normalmente, usando os merges profundos
                DYN_CFG = {
                    ...DYN_CFG,
                    ...data,
                    TABELAS: mergedTabelas,
                    TABELAS_FORNECIMENTO_INTERNET: mergedFornecNet,
                    TABELAS_FORNECIMENTO: mergedFornecSaldo,
                    TABELAS_GRUPO: mergedTabelasGrupo
                };
                if (DYN_CFG.MODO_MANUTENCAO !== undefined) modoManutencao = !!DYN_CFG.MODO_MANUTENCAO;
                if (!DYN_CFG.TABELAS_GRUPO) DYN_CFG.TABELAS_GRUPO = {};
                const mudou = limparDuplicatasTabelas() || preencheuVazias;
                console.log(`📥 [FIRESTORE CONFIG] Tabelas restauradas! Grupos configurados: ${Object.keys(DYN_CFG.TABELAS_GRUPO).length}`);
                if (mudou) {
                    salvarBotConfig();
                } else {
                    try {
                        const content = '// GERADO PELO SISTEMA AXION CLOUD (CACHE FIRESTORE)\nmodule.exports = ' + JSON.stringify(DYN_CFG, null, 4) + ';\n';
                        fs.writeFileSync(BOT_CONFIG_PATH, content, 'utf8');
                    } catch (_) {
                        console.warn('⚠️ [CACHE] Erro ao salvar BOT_CONFIG local:', _.message);
                    }
                }
            }
        } else {
            console.log('📤 [FIRESTORE CONFIG] Fazendo upload inicial das tabelas padrão para o Firestore...');
            await db.collection('bot_settings').doc('pricing_tables').set(DYN_CFG, { merge: true });
        }

        const locDoc = await db.collection('bot_settings').doc('local_config').get();
        if (locDoc.exists) {
            const locData = locDoc.data();
            if (locData) {
                LOCAL_CFG = { ...LOCAL_CFG, ...locData };
                console.log('📥 [FIRESTORE CONFIG] Configurações locais restauradas do Firestore!');
                try {
                    fs.writeFileSync(LOCAL_CONFIG_PATH, JSON.stringify(LOCAL_CFG, null, 2), 'utf8');
                } catch (_) {
                    console.warn('⚠️ [CACHE] Erro ao salvar LOCAL_CONFIG local:', _.message);
                }
            }
        }
    } catch (err) {
        console.warn('⚠️ [FIRESTORE CONFIG] Falha ao sincronizar configurações do Firestore:', err.message);
    }
}

// ══════════════════════════════════════════════════
// MOTOR PRINCIPAL BAILEYS
// ══════════════════════════════════════════════════
let reconnectAttempts = 0;
let isConnecting = false;

async function startWhatsApp(orderCallback, db = null) {
    if (db) firestoreDbInstance = db;
    if (orderCallback) orderDispatchCallback = orderCallback;

    if (isConnecting) {
        console.log('⏳ [BAILEYS] Inicialização já em andamento. Ignorando chamada concorrente.');
        return;
    }
    isConnecting = true;

    try {
        if (firestoreDbInstance) {
            await restoreAuthFromFirestore(firestoreDbInstance);
            await restoreConfigsFromFirestore(firestoreDbInstance);

            // ── Restaurar SMS de pagamento do Firebase (sobrevive a restarts) ──
            try {
                const snapSms = await firestoreDbInstance.collection('sms_payments').orderBy('processedAt', 'desc').limit(1000).get();
                if (!snapSms.empty) {
                    let countSms = 0;
                    snapSms.docs.forEach(doc => {
                        const d = doc.data();
                        const tid = d.txn_id || doc.id;
                        if (tid && !smsPaymentsMap.has(tid)) {
                            smsPaymentsMap.set(tid, d);
                            countSms++;
                        }
                    });
                    if (countSms > 0) console.log(`📥 [FIREBASE] ${countSms} confirmações de pagamento restauradas do Firestore.`);
                }
            } catch (e) {
                console.warn('⚠️ [FIREBASE] Erro ao restaurar sms_payments:', e.message);
            }

            // ── Restaurar transações anti-fraude do Firebase ──
            try {
                const snapTxn = await firestoreDbInstance.collection('transacoes_processadas').orderBy('timestamp', 'desc').limit(2000).get();
                if (!snapTxn.empty) {
                    let countTxn = 0;
                    snapTxn.docs.forEach(doc => {
                        const d = doc.data();
                        const tid = doc.id;
                        if (tid && !transacoesProcessadasMap.has(tid)) {
                            transacoesProcessadasMap.set(tid, d);
                            transacoesProcessadas.add(tid);
                            countTxn++;
                        }
                    });
                    if (countTxn > 0) console.log(`🔒 [FIREBASE] ${countTxn} transações anti-fraude restauradas do Firestore.`);
                }
            } catch (e) {
                console.warn('⚠️ [FIREBASE] Erro ao restaurar transacoes_processadas:', e.message);
            }
        }

        // Limpeza prévia de socket anterior se existir
        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.ws?.close();
                sock.end?.(undefined);
            } catch (e) {
                console.warn('⚠️ [BAILEYS] Erro ao fechar socket anterior:', e.message);
            }
            sock = null;
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const waVer = await fetchLatestWaWebVersion().catch(() => ({ isLatest: false }));
        const version = (waVer?.isLatest && Array.isArray(waVer.version)) ? waVer.version : [2, 3000, 1056653580];

        console.log(`📡 [BAILEYS] Iniciando Axion WhatsApp Cloud v${version.join('.')}...`);

        sock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: true,
            auth: state,
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            syncFullHistory: false,          // não tentar sincronizar histórico todo (evita timeouts)
            markOnlineOnConnect: false,      // não marcar como online (menos detecção)
            generateHighQualityLinkPreview: false,
            getMessage: async () => ({ conversation: '' })
        });

        sock.ev.on('creds.update', async () => {
            await saveCreds();
            if (firestoreDbInstance) {
                backupAuthToFirestore(firestoreDbInstance);
            }
        });

        customerServices.setWhatsAppNotifier((jid, text) => {
            sendTextMessage(jid, text).catch(() => { });
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                connectionStatus = 'qr_ready';
                reconnectAttempts = 0;
                try {
                    currentQrBase64 = await QRCode.toDataURL(qr);
                    console.log('📱 [BAILEYS] Novo QR Code gerado em /qr');
                } catch (e) {
                    console.warn('⚠️ [BAILEYS] Erro ao converter QR Code para base64:', e.message);
                }
            }

            if (connection === 'close') {
                isConnecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const errMsg = lastDisconnect?.error?.message || (lastDisconnect?.error ? String(lastDisconnect.error) : 'sem msg');
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                connectionStatus = 'disconnected';
                currentQrBase64 = null;
                addLog(`🔌 [DESCONEXÃO] Código: ${statusCode} | Motivo: ${errMsg} | Reconectar: ${shouldReconnect}`);
                console.log(`🔌 [BAILEYS] Conexão fechada (${statusCode} - ${errMsg}). Reconectar: ${shouldReconnect}`);

                try {
                    sock.ws?.close();
                } catch (e) {
                    console.warn('⚠️ [BAILEYS] Erro ao fechar WebSocket na desconexão:', e.message);
                }

                if (shouldReconnect) {
                    const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
                    const delay = isRestartRequired ? 1000 : Math.min(3000 * Math.pow(2, Math.min(reconnectAttempts, 4)), 30000);
                    if (!isRestartRequired) reconnectAttempts++;
                    console.log(`⏳ [BAILEYS] ${isRestartRequired ? 'Stream reset (515) - Reconexão imediata em 1s...' : `Aguardando ${delay / 1000}s antes de reconectar (tentativa #${reconnectAttempts})...`}`);
                    setTimeout(() => startWhatsApp(orderDispatchCallback, firestoreDbInstance), delay);
                } else {
                    console.warn('🚪 [BAILEYS] Sessão encerrada (loggedOut). A limpar credenciais antigas e gerar novo QR Code...');
                    reconnectAttempts = 0;
                    try {
                        if (fs.existsSync(AUTH_DIR)) {
                            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                            fs.mkdirSync(AUTH_DIR, { recursive: true });
                        }
                    } catch (e) {
                        console.error('Erro ao limpar AUTH_DIR:', e.message);
                    }
                    if (firestoreDbInstance) {
                        firestoreDbInstance.collection('whatsapp_cloud_auth').get().then(snap => {
                            const b = firestoreDbInstance.batch();
                            snap.docs.forEach(doc => b.delete(doc.ref));
                            return b.commit();
                        }).catch(e => console.warn('⚠️ [FIRESTORE] Erro ao limpar whatsapp_cloud_auth:', e.message));
                    }
                    console.log('🔄 [BAILEYS] A reiniciar para gerar novo QR Code limpo...');
                    setTimeout(() => startWhatsApp(orderDispatchCallback, firestoreDbInstance), 3000);
                }
            } else if (connection === 'open') {
                isConnecting = false;
                connectionStatus = 'connected';
                currentQrBase64 = null;
                reconnectAttempts = 0; // reset após conexão bem-sucedida
                connectedUser = sock.user?.id || 'Axion Cloud Bot';
                addLog(`✅ WhatsApp Conectado com SUCESSO! Logado como: ${connectedUser}`);
                if (firestoreDbInstance) {
                    backupAuthToFirestore(firestoreDbInstance);
                }
            }
        });

        // Cache de metadados de grupos para verificação ultra-rápida de admins
        const groupMetaCache = new Map();
        async function getCachedGroupMetadata(groupJid) {
            const now = Date.now();
            const cached = groupMetaCache.get(groupJid);
            if (cached && (now - cached.timestamp < 300000)) {
                return cached.meta;
            }
            if (sock && connectionStatus === 'connected') {
                try {
                    const meta = await sock.groupMetadata(groupJid);
                    groupMetaCache.set(groupJid, { meta, timestamp: now });
                    return meta;
                } catch (e) {
                    addLog(`⚠️ [GROUP META ERRO] ${groupJid}: ${e.message}`);
                }
            }
            return null;
        }

        // Cache para evitar boas-vindas duplicadas em curto intervalo
        const recentGroupWelcomes = new Map();

        function extractParticipantJid(p) {
            if (!p) return '';
            if (typeof p === 'string') {
                if (p.trim().startsWith('{')) {
                    try { p = JSON.parse(p); } catch (_) { return p; }
                } else {
                    return p;
                }
            }
            return String(p.phoneNumber || p.id || p.jid || p.lid || '');
        }

        async function processarBoasVindasGrupo(groupJid, rawParticipants) {
            if (!groupJid || !groupJid.endsWith('@g.us')) return;
            if (!Array.isArray(rawParticipants) || rawParticipants.length === 0) return;
            if (botSilenciado) return;

            const myJid = sock?.user?.id ? sock.user.id.split(':')[0].replace(/\D/g, '') : '';
            const now = Date.now();
            const validParticipants = [];
            let botWasAdded = false;

            for (const p of rawParticipants) {
                const rawStr = extractParticipantJid(p);
                const numOnly = rawStr.split('@')[0].split(':')[0].replace(/\D/g, '');
                if (!numOnly && !rawStr.endsWith('@lid')) continue;

                // Verificar se é o próprio bot
                if (myJid && numOnly === myJid) {
                    botWasAdded = true;
                    continue;
                }

                const fullJid = rawStr.includes('@') ? rawStr : `${numOnly}@s.whatsapp.net`;
                const cacheKey = `${groupJid}_${numOnly || rawStr}`;

                const lastSent = recentGroupWelcomes.get(cacheKey) || 0;
                if (now - lastSent < 45000) {
                    // Já recebeu boas-vindas neste grupo nos últimos 45 segundos
                    continue;
                }

                recentGroupWelcomes.set(cacheKey, now);
                validParticipants.push(fullJid);
            }

            // Limpar cache antigo
            if (recentGroupWelcomes.size > 200) {
                for (const [k, time] of recentGroupWelcomes.entries()) {
                    if (now - time > 120000) recentGroupWelcomes.delete(k);
                }
            }

            // Se o próprio bot foi adicionado ao grupo, apresentar-se!
            if (botWasAdded) {
                await new Promise(r => setTimeout(r, 1200));
                let groupName = 'Grupo Axion';
                try {
                    const meta = await getCachedGroupMetadata(groupJid);
                    if (meta && meta.subject) groupName = meta.subject;
                } catch (_) { }

                const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();
                const { supportNum, sysName } = getSuporteDetails();

                const introText =
                    `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                    `  🤖 *${sysName.toUpperCase()} ONLINE NO GRUPO!* 🇲🇿\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `Olá a todos do *${groupName}*! 👋\n` +
                    `Estou conectado e pronto para ativar pacotes de internet Vodacom de forma *100% automática* 24 horas por dia! ⚡\n\n` +
                    `📌 *COMO FUNCIONA:\n` +
                    `• Digite *Menu* para ver a tabela completa de pacotes e preços.\n` +
                    `• Faça o pagamento para:\n` +
                    `   🔴 *M-Pesa:* \`${mpesa_num}\` (${mpesa_name})\n` +
                    `   🟡 *e-Mola:* \`${emola_num}\` (${emola_name})\n` +
                    `• Cole o comprovativo aqui no grupo ou no meu privado com o seu número Vodacom para receber na hora!\n\n` +
                    `📞 *Suporte:* Digite *Suporte* ou ligue para *${supportNum}*.\n` +
                    `Boas compras a todos! 🌐✨`;

                await sock.sendMessage(groupJid, { text: introText });
                addLog(`🤖 [APRESENTAÇÃO NO GRUPO] Bot apresentado no grupo ${groupJid} ("${groupName}")`);
            }

            if (validParticipants.length === 0) return;

            // Aguardar 1.5s para sincronização dos dados do grupo
            await new Promise(r => setTimeout(r, 1500));

            let groupName = 'Grupo Axion';
            try {
                const meta = await getCachedGroupMetadata(groupJid);
                if (meta && meta.subject) groupName = meta.subject;
            } catch (_) { }

            const welcomeObj = gerarMensagemBoasVindasGrupo(groupName, validParticipants);
            await sock.sendMessage(groupJid, {
                text: welcomeObj.text,
                mentions: welcomeObj.mentions
            });
            addLog(`✅ [BOAS-VINDAS ENVIADAS NO GRUPO] "${groupName}" para: ${validParticipants.join(', ')}`);
        }

        // ── BOAS-VINDAS & PROTEÇÃO ANTICONCORRÊNCIA PARA GRUPOS (EVENTO DE GRUPO) ──
        sock.ev.on('group-participants.update', async (update) => {
            try {
                const { id, participants, action } = update || {};
                if (!id || !Array.isArray(participants) || participants.length === 0) return;

                if (action === 'add') {
                    addLog(`👥 [NOVO MEMBRO NO GRUPO EVENT] ${participants.length} participante(s) entraram no grupo ${id}`);
                    
                    // 🛡️ PROTEÇÃO ANTICONCORRÊNCIA GLOBAL: Remover imediatamente banidos e concorrentes (Escudo Ka-Net)
                    const permitidos = [];
                    const aRemover = [];
                    const motivosRem = [];
                    const escudoAtivo = isLicenseModeAllowed('escudo');

                    for (const p of participants) {
                        const pJid = extractParticipantJid(p);
                        const num = pJid.split('@')[0].split(':')[0].replace(/\D/g, '');
                        const chk = escudoAtivo ? securityDb.checkBlockedForSystem(num, 'revenda') : { blocked: false };
                        if (num && chk.blocked) {
                            const remJid = pJid.includes('@') ? pJid : `${num}@s.whatsapp.net`;
                            aRemover.push(remJid);
                            motivosRem.push(`• @${String(remJid).split('@')[0].split(':')[0]} _(${chk.reason})_`);
                        } else if (pJid) {
                            permitidos.push(pJid);
                        }
                    }

                    if (aRemover.length > 0) {
                        try {
                            await sock.groupParticipantsUpdate(id, aRemover, 'remove');
                            addLog(`🚫 [ANTICONCORRÊNCIA REMOÇÃO IMEDIATA] Removido(s) do grupo ${id}: ${aRemover.join(', ')}`);
                            await sock.sendMessage(id, {
                                text: `🚨 *PROTEÇÃO ANTICONCORRÊNCIA KA-NET*\n⚠️ Concorrente/banido detetado e removido automaticamente:\n${motivosRem.join('\n')}`,
                                mentions: aRemover
                            }).catch(() => {});
                        } catch (errRem) {
                            console.warn(`⚠️ [ANTICONCORRÊNCIA] Falha ao remover membro (bot é admin do grupo?):`, errRem.message);
                            await sock.sendMessage(id, {
                                text: `🚨 *ALERTA ANTICONCORRÊNCIA KA-NET*\n⚠️ Concorrente/banido detetado no grupo:\n${motivosRem.join('\n')}\n_Não consegui remover automaticamente — verifique se o bot é Administrador._`,
                                mentions: aRemover
                            }).catch(() => {});
                        }
                    }

                    if (permitidos.length > 0) {
                        await processarBoasVindasGrupo(id, permitidos);
                    }
                }
            } catch (err) {
                console.warn('⚠️ [GRUPO BOAS-VINDAS / ANTICONCORRÊNCIA ERRO]:', err.message);
            }
        });

        // ── PROCESSADOR DE MENSAGENS ─────────────────────────────
        sock.ev.on('messages.upsert', async (m) => {
            try {
                if (m.type !== 'notify') return;
                for (const msg of m.messages) {
                    if (msg.key.fromMe) continue;
                    const jid = msg.key.remoteJid;
                    if (!jid) continue;

                    // 🛡️ FILTRO ANTI-BACKLOG: Ignora mensagens recebidas com mais de 5 minutos de atraso (evita que o bot responda mensagens antigas acumuladas)
                    const msgTimestampSec = Number(msg.messageTimestamp) || 0;
                    if (msgTimestampSec > 0) {
                        const msgAgeMs = Date.now() - (msgTimestampSec * 1000);
                        if (msgAgeMs > 5 * 60 * 1000) { // > 5 minutos
                            addLog(`⏳ [MSG ANTIGA IGNORADA] Mensagem acumulada de ${jid} (${Math.round(msgAgeMs / 1000)}s atrás). Descartada.`);
                            continue;
                        }
                    }

                    // 👥 BOAS-VINDAS & ANTICONCORRÊNCIA: Novo membro que entra via link de convite ou adicionado (detectado via StubType do WhatsApp)
                    if (jid.endsWith('@g.us') && (msg.messageStubType === 27 || msg.messageStubType === 28 || msg.messageStubType === 31)) {
                        const stParticipants = msg.messageStubParameters || [];
                        if (stParticipants.length > 0) {
                            addLog(`👥 [NOVO MEMBRO STUB ${msg.messageStubType}] ${stParticipants.join(', ')} no grupo ${jid}`);
                            
                            // 🛡️ FILTRAR BLACKLIST GLOBAL (BANIDOS + CONCORRENTES REVENDA/FORNECIMENTO)
                            const permitidos = [];
                            const aRemover = [];
                            const motivosRem = [];

                            for (const p of stParticipants) {
                                const pJid = extractParticipantJid(p);
                                const num = pJid.split('@')[0].split(':')[0].replace(/\D/g, '');
                                const chk = securityDb.checkBlockedForSystem(num, 'revenda');
                                if (num && chk.blocked) {
                                    const remJid = pJid.includes('@') ? pJid : `${num}@s.whatsapp.net`;
                                    aRemover.push(remJid);
                                    motivosRem.push(`• @${String(remJid).split('@')[0].split(':')[0]} _(${chk.reason})_`);
                                } else if (pJid) {
                                    permitidos.push(pJid);
                                }
                            }

                            if (aRemover.length > 0) {
                                try {
                                    await sock.groupParticipantsUpdate(jid, aRemover, 'remove');
                                    addLog(`🚫 [ANTICONCORRÊNCIA REMOÇÃO STUB] Removido(s) do grupo ${jid}: ${aRemover.join(', ')}`);
                                    await sock.sendMessage(jid, {
                                        text: `🚨 *PROTEÇÃO ANTICONCORRÊNCIA KA-NET*\n⚠️ Concorrente/banido detetado e removido automaticamente:\n${motivosRem.join('\n')}`,
                                        mentions: aRemover
                                    }).catch(() => {});
                                } catch (errRem) {
                                    console.warn(`⚠️ [ANTICONCORRÊNCIA STUB] Erro ao remover:`, errRem.message);
                                }
                            }

                            if (permitidos.length > 0) {
                                await processarBoasVindasGrupo(jid, permitidos);
                            }
                            continue;
                        }
                    }

                    const innerMsg =
                        msg.message?.ephemeralMessage?.message ||
                        msg.message?.viewOnceMessage?.message ||
                        msg.message?.viewOnceMessageV2?.message ||
                        msg.message?.documentWithCaptionMessage?.message ||
                        msg.message || {};
                    const mediaMsgObj = innerMsg === msg.message ? msg : { ...msg, message: innerMsg };

                    const isImage = !!innerMsg.imageMessage;
                    const isAudio = !!(innerMsg.audioMessage || innerMsg.pttMessage);
                    const isDocument = !!innerMsg.documentMessage;
                    const docMime = innerMsg.documentMessage?.mimetype || '';
                    const docFileName = innerMsg.documentMessage?.fileName || '';
                    const isPdf = isDocument && (docMime.toLowerCase().includes('pdf') || docFileName.toLowerCase().endsWith('.pdf'));
                    let text = innerMsg.conversation ||
                        innerMsg.extendedTextMessage?.text ||
                        innerMsg.imageMessage?.caption ||
                        innerMsg.documentMessage?.caption || '';

                    // ── 📸 GEMINI VISION: Analisa print de M-Pesa/e-Mola ──────────────────────
                    if (isImage && !isComprovativo(text) && geminiAI.isConfigured()) {
                        try {
                            const imgBuffer = await downloadMediaMessage(mediaMsgObj, 'buffer', {});
                            const mimeType = innerMsg.imageMessage?.mimetype || 'image/jpeg';
                            addLog(`🖼️ [GEMINI VISION] Analisando imagem de ${jid}`);
                            const analise = await geminiAI.analisarPrintPagamento(imgBuffer, mimeType);

                            if (analise && analise.valido && analise.txnId) {
                                const sClean = String(analise.servico || '').toLowerCase();
                                const isMpesaOrEmola = sClean.includes('mpesa') || sClean.includes('m-pesa') || sClean.includes('emola') || sClean.includes('e-mola');
                                if (!isMpesaOrEmola) {
                                    addLog(`🛑 [GEMINI VISION] Imagem rejeitada: serviço "${analise.servico}" não é M-Pesa nem e-Mola.`);
                                    await sock.sendMessage(jid, {
                                        text: `⚠️ *Aviso Axion:* O sistema aceita exclusivamente comprovativos oficiais de *M-Pesa* ou *e-Mola*. Outros serviços ou bancos não são aceitos.`
                                    });
                                    continue;
                                }
                                const rawOuSintetico = `Confirmado ${analise.txnId}. Recebeste ${analise.valor || 0}.00MT de Axion\n` + (analise.raw_text || '');
                                const legenda = text.trim();
                                text = legenda ? `${rawOuSintetico}\n${legenda}` : rawOuSintetico;
                                addLog(`🖼️ [GEMINI VISION] Print válido! Serviço: ${analise.servico} | Valor: ${analise.valor} MT | TxnID: ${analise.txnId}`);
                                await sock.sendMessage(jid, {
                                    text: `📸 *Comprovativo detetado pela IA!*\n\n` +
                                        `🏦 Serviço: *${analise.servico || 'M-Pesa/e-Mola'}*\n` +
                                        `💰 Valor: *${analise.valor} MT*\n` +
                                        `🔑 Referência: *${analise.txnId}*\n\n` +
                                        `⏳ A validar com a operadora...`
                                });
                            } else if (analise && !analise.valido) {
                                // Não é comprovativo — acionar aviso visual amigável
                                text = '__gemini_visual_query__';
                            } else if (!analise) {
                                addLog(`🖼️ [GEMINI VISION] Falha ao analisar imagem`);
                                continue;
                            }
                        } catch (imgErr) {
                            addLog(`🖼️ [GEMINI VISION] Erro ao processar imagem: ${imgErr.message}`);
                            continue;
                        }
                    }

                    // ── 📄 GEMINI PDF: Analisa documento PDF de pagamento ─────────────────────
                    if (isPdf && geminiAI.isConfigured()) {
                        try {
                            const pdfBuffer = await downloadMediaMessage(mediaMsgObj, 'buffer', {});
                            addLog(`📄 [GEMINI PDF] Analisando documento PDF de ${jid}`);
                            const analise = await geminiAI.analisarDocumentoPDF(pdfBuffer);

                            if (analise && analise.valido && analise.txnId) {
                                const sClean = String(analise.servico || '').toLowerCase();
                                const isMpesaOrEmola = sClean.includes('mpesa') || sClean.includes('m-pesa') || sClean.includes('emola') || sClean.includes('e-mola');
                                if (!isMpesaOrEmola) {
                                    addLog(`🛑 [GEMINI PDF] Documento rejeitado: serviço "${analise.servico}" não é M-Pesa nem e-Mola.`);
                                    await sock.sendMessage(jid, {
                                        text: `⚠️ *Aviso Axion:* O sistema aceita exclusivamente comprovativos oficiais de *M-Pesa* ou *e-Mola*. Outros serviços ou bancos não são aceitos.`
                                    });
                                    continue;
                                }
                                const rawOuSintetico = `Confirmado ${analise.txnId}. Recebeste ${analise.valor || 0}.00MT de Axion\n` + (analise.raw_text || '');
                                const legenda = text.trim();
                                text = legenda ? `${rawOuSintetico}\n${legenda}` : rawOuSintetico;
                                addLog(`📄 [GEMINI PDF] Documento válido! Serviço: ${analise.servico} | Valor: ${analise.valor} MT | TxnID: ${analise.txnId}`);
                                await sock.sendMessage(jid, {
                                    text: `📄 *Comprovativo PDF lido pela IA!*\n\n` +
                                        `🏦 Serviço: *${analise.servico || 'M-Pesa/e-Mola/Banco'}*\n` +
                                        `💰 Valor: *${analise.valor} MT*\n` +
                                        `🔑 Referência: *${analise.txnId}*\n\n` +
                                        `⏳ A validar com a operadora...`
                                });
                            } else if (analise && !analise.valido) {
                                await sock.sendMessage(jid, {
                                    text: `📄 Recebi o teu PDF, mas não encontrei dados de pagamento nele.\n\n` +
                                        `Por favor, envia o *SMS de confirmação* (texto) do M-Pesa ou e-Mola, ou um *print/screenshot* do comprovativo.`
                                });
                                continue;
                            } else {
                                addLog(`📄 [GEMINI PDF] Falha ao analisar PDF`);
                                await sock.sendMessage(jid, {
                                    text: `📄 Não consegui ler o PDF. Podes enviar o *texto do SMS* ou um *print* do comprovativo?`
                                });
                                continue;
                            }
                        } catch (pdfErr) {
                            addLog(`📄 [GEMINI PDF] Erro ao processar PDF: ${pdfErr.message}`);
                            await sock.sendMessage(jid, {
                                text: `📄 Tive dificuldade a ler o PDF. Tenta enviar o *SMS de texto* ou um *print* do comprovativo.`
                            });
                            continue;
                        }
                    }

                    // ── 🎙️ GEMINI AUDIO: Transcreve mensagem de voz ───────────────────────────
                    if (isAudio && geminiAI.isConfigured()) {
                        try {
                            const audioBuffer = await downloadMediaMessage(mediaMsgObj, 'buffer', {});
                            const audioMsg = innerMsg.audioMessage || innerMsg.pttMessage;
                            const mimeType = audioMsg?.mimetype || 'audio/ogg; codecs=opus';
                            addLog(`🎙️ [GEMINI AUDIO] Transcrevendo áudio de ${jid}`);
                            const transcricao = await geminiAI.transcreverAudio(audioBuffer, mimeType);

                            if (transcricao && transcricao.transcricao) {
                                addLog(`🎙️ [GEMINI AUDIO] Transcrição: "${transcricao.transcricao}" | Intenção: ${transcricao.intencao}`);

                                // Se identificou número e valor = cliente quer comprar
                                if (transcricao.intencao === 'compra' && transcricao.numero_destino && transcricao.valor_pedido) {
                                    text = `${transcricao.numero_destino} ${transcricao.valor_pedido}`;
                                    const payDetails = getPaymentDetails();
                                    await sock.sendMessage(jid, {
                                        text: `🎙️ *Ouvi o teu áudio com clareza!*\n\n` +
                                            `_"${transcricao.transcricao}"_\n\n` +
                                            `📱 *Número a Ativar:* ${transcricao.numero_destino}\n` +
                                            `💵 *Valor do Pacote:* ${transcricao.valor_pedido} MT\n` +
                                            `━━━━━━━━━━━━━━━━━━\n` +
                                            `⚠️ *ATENÇÃO:* Para a ativação ser concluída com sucesso, *envie aqui o SMS de confirmação (comprovativo)* do M-Pesa ou e-Mola!\n\n` +
                                            `📌 *Contas de Pagamento:*\n` +
                                            `🔴 *M-Pesa:* \`${payDetails.mpesa_num}\` (${payDetails.mpesa_name})\n` +
                                            `🟡 *e-Mola:* \`${payDetails.emola_num}\` (${payDetails.emola_name})\n\n` +
                                            `Assim que colares o texto do comprovativo ou enviares o print, os teus megas caem no mesmo segundo!`
                                    });
                                    continue;
                                } else {
                                    // Usar transcrição como texto para o Cérebro com orientação de envio de comprovativo
                                    text = transcricao.transcricao;
                                }
                            } else {
                                await sock.sendMessage(jid, {
                                    text: `🎙️ Não consegui ouvir bem. Podes enviar mensagem escrita?`
                                });
                                continue;
                            }
                        } catch (audioErr) {
                            addLog(`🎙️ [GEMINI AUDIO] Erro ao processar áudio: ${audioErr.message}`);
                            await sock.sendMessage(jid, {
                                text: `🎙️ Não consegui ouvir o áudio. Podes enviar mensagem escrita?`
                            });
                            continue;
                        }
                    }

                    if (!text.trim()) continue;

                    addLog(`📨 [RECEBIDA] JID: ${jid.endsWith('@g.us') ? 'GRUPO' : 'PRIVADO'} (${jid}) | Texto: "${text.slice(0, 50)}"`);

                    // Candidatos a identificador do remetente (suporte a LID e números alternativos)
                    let realSender = msg.key.participant || msg.participant || msg.key.remoteJidAlt || jid;
                    if (String(realSender).endsWith('@lid')) {
                        if (msg.key.remoteJidAlt && !String(msg.key.remoteJidAlt).endsWith('@lid')) {
                            realSender = msg.key.remoteJidAlt;
                        } else if (msg.key.participantPn && !String(msg.key.participantPn).endsWith('@lid')) {
                            realSender = msg.key.participantPn;
                        } else if (msg.participantPn && !String(msg.participantPn).endsWith('@lid')) {
                            realSender = msg.participantPn;
                        }
                    }

                    const rawLidClean = (msg.key.participant && String(msg.key.participant).endsWith('@lid'))
                        ? String(msg.key.participant).replace(/\D/g, '')
                        : (String(realSender).endsWith('@lid') ? String(realSender).replace(/\D/g, '') : null);

                    let senderClean = String(realSender).split('@')[0].split(':')[0].replace(/\D/g, '');

                    // Se senderClean parece número real de Moçambique, registrar no mapa se houver LID
                    const isSenderPhone = (senderClean.length === 12 && senderClean.startsWith('258') && /^2588[2-7]\d{7}$/.test(senderClean)) ||
                        (senderClean.length === 9 && /^8[2-7]\d{7}$/.test(senderClean));
                    if (isSenderPhone && rawLidClean) {
                        const fullPhone = senderClean.startsWith('258') ? senderClean : '258' + senderClean;
                        lidToPhoneMap.set(rawLidClean, fullPhone);
                        try { customerServices.vincularLidTelefone(rawLidClean, senderClean); } catch (_) { }
                    } else if (!isSenderPhone && rawLidClean && lidToPhoneMap.has(rawLidClean)) {
                        // Se o senderClean é um LID, resgatar o telefone real previamente associado
                        senderClean = lidToPhoneMap.get(rawLidClean);
                    }

                    const senderNumber = senderClean; // Alias utilizado em toda a lógica abaixo
                    // Remove menções (@258... ou @nome) e cria comando limpo sem prefixos (. ! / #)
                    const textSemMencoes = text.replace(/@\d+/g, '').replace(/@[\w.-]+/g, '').trim();
                    const cleanText = (textSemMencoes || text).trim().toLowerCase();
                    const cleanCmd = cleanText.replace(/^[.!/#]/, '').trim();

                    // Normalizador de opções numéricas (1, 1., 1), [1], opção 1, opcao 1, numero 1, 1 - menu, etc.)
                    const sLimpoOpcao = cleanCmd.replace(/^[\[(]/, '').replace(/[\])]$/, '').trim();
                    const matchOpcaoMenu = sLimpoOpcao.match(/^(?:op[cç][aã]o|opt|n[uú]mero|n[oº]|n)?\s*([1-7])(?:\s*[.):\-—]|\s+.*|$)/i) ||
                        cleanCmd.match(/^([1-7])\uFE0F?\u20E3?$/);
                    const opcaoMenuNum = matchOpcaoMenu ? matchOpcaoMenu[1] : null;

                    // Lista de todos os identificadores possíveis que o Baileys nos dá
                    const candidateSenders = [
                        msg.key?.participantPn,
                        msg.participantPn,
                        msg.key?.participant,
                        msg.participant,
                        msg.key?.remoteJidAlt,
                        msg.key?.remoteJid,
                        realSender,
                        senderNumber
                    ].filter(Boolean);

                    let senderIsMaster = candidateSenders.some(s => isMaster(s));

                    // 🛡️ SEGURANÇA: Administradores de Grupo de WhatsApp NÃO são Master do Sistema.
                    // Apenas os números estritamente cadastrados em getMasterNumbers() possuem poderes de envio manual e controle.

                    // Se o remetente for master e tiver LID, salvar dinamicamente esse LID para sempre reconhecer
                    if (senderIsMaster) {
                        for (const cand of candidateSenders) {
                            if (String(cand).endsWith('@lid')) {
                                const lidClean = String(cand).replace(/\D/g, '');
                                if (!DYN_CFG.MASTER_LIDS) DYN_CFG.MASTER_LIDS = [];
                                if (!DYN_CFG.MASTER_LIDS.includes(lidClean)) {
                                    DYN_CFG.MASTER_LIDS.push(lidClean);
                                    salvarBotConfig();
                                    console.log(`👑 [MASTER LID VINCULADO] Novo LID de Admin registado: ${lidClean}`);
                                }
                                lidToPhoneMap.set(lidClean, '258850401416');
                                try { customerServices.vincularLidTelefone(lidClean, '258850401416'); } catch (_) { }
                            }
                        }
                    }

                    const nomeCliente = msg.pushName || 'Cliente';

                    // Registar Lead
                    clientesLeads.add(senderNumber);

                    console.log(`🔎 [DEBUG] sender=${senderNumber} | isMaster=${senderIsMaster} | isGrupo=${jid.endsWith('@g.us')} | banido=${banidosSet.has(senderNumber)} | modoManut=${modoManutencao}`);

                    const isGrupo = jid.endsWith('@g.us');
                    recordInboxMessage({ jid, senderNumber, senderName: nomeCliente, isGroup: isGrupo, text });

                    // 🛡️ ANTICONCORRÊNCIA: Se for membro da blacklist e falar num grupo nosso, remover na hora
                    if (isGrupo && !senderIsMaster) {
                        const blacklist = carregarBlacklistConcorrentes();
                        if (blacklist.has(senderNumber)) {
                            console.log(`🚨 [ANTICONCORRÊNCIA DETECTADO] Concorrente ${senderNumber} tentou falar no grupo ${jid}. Removendo imediatamente!`);
                            try {
                                const targetParticipant = msg.key?.participant || `${senderNumber}@s.whatsapp.net`;
                                await sock.groupParticipantsUpdate(jid, [targetParticipant], 'remove');
                                await sock.sendMessage(jid, { delete: msg.key }).catch(() => {});
                                addLog(`🚫 [ANTICONCORRÊNCIA EXPULSO] Concorrente ${senderNumber} removido do grupo ${jid}`);
                            } catch (eRem) {
                                console.warn(`⚠️ [ANTICONCORRÊNCIA] Falha ao expulsar concorrente:`, eRem.message);
                            }
                            continue;
                        }
                    }

                    // Se o bot estiver silenciado, ignorar TUDO (para Master, apenas comandos iniciados com '.')
                    if (botSilenciado && (!senderIsMaster || !cleanText.startsWith('.'))) {
                        console.log(`🤫 [DEBUG] Bloqueado: bot silenciado`);
                        continue;
                    }

                    // Se estiver banido, ignorar
                    if (banidosSet.has(senderNumber) && !senderIsMaster) {
                        console.log(`🚫 [DEBUG] Bloqueado: banido`);
                        continue;
                    }

                    // Se o grupo estiver fechado (vendas desativadas neste grupo), ignorar silenciosamente
                    const gruposFechados = DYN_CFG.GRUPOS_FECHADOS || [];
                    if (isGrupo && gruposFechados.includes(jid) && !senderIsMaster) {
                        console.log(`🚫 [DEBUG] Bloqueado: grupo fechado`);
                        // Grupo fechado — bot não responde para não-admins
                        continue;
                    }

                    // Se estiver em manutenção e não for Master, guardar mensagem na fila e avisar imediatamente
                    if (modoManutencao && !senderIsMaster) {
                        const msgId = msg.key?.id;
                        const alreadyQueued = msgId && maintenanceQueue.some(m => m?.key?.id === msgId);
                        if (!alreadyQueued) {
                            maintenanceQueue.push(msg);
                            if (maintenanceQueue.length > 200) maintenanceQueue.shift();
                        }
                        const nowMs = Date.now();
                        const lastWarn = maintenanceReplyCooldown.get(jid) || 0;
                        const cooldownMs = isGrupo ? 60000 : 15000;
                        if (nowMs - lastWarn >= cooldownMs) {
                            maintenanceReplyCooldown.set(jid, nowMs);
                            await sock.sendMessage(jid, {
                                text: '🛑 *SISTEMA EM MANUTENÇÃO*\n\nEstamos em manutenção no momento. A sua mensagem foi guardada e será processada automaticamente assim que voltarmos online!'
                            }).catch(() => {});
                        }
                        continue;
                    }


                    console.log(`📩 [MSG] ${senderNumber} ${senderIsMaster ? '👑' : ''}: ${text.substring(0, 60)}`);

                    const reply = async (resposta) => {
                        await sock.sendMessage(jid, { text: resposta });
                    };

                    // ── 🎯 COMANDOS DO FASEADO MENSAL INTERATIVO ─────────────────────────────
                    // SIM / NÃO / sacar Xgb / meu saldo — processados antes de tudo
                    const textLimpo = cleanText.trim();
                    const isSim = ['sim', 's', 'yes'].includes(textLimpo);
                    const isNao = ['nao', 'não', 'n', 'no'].includes(textLimpo);
                    const saqueRegex = /^[.!]?sacar\s+(\d+(?:[.,]\d+)?)\s*(gb|mb|g|m)?(?:\s+(?:para\s+)?(8[2-7]\d{7}))?$/i;
                    const matchSaque = textLimpo.match(saqueRegex);
                    const isSaque = !!matchSaque;
                    const isMeuSaldo = ['meu saldo', 'saldo', 'meu plano', 'plano'].includes(textLimpo);

                    if (isSim || isNao) {
                        // Verificar se tem plano faseado_mensal aguardando confirmação
                        const apiBase = `http://localhost:${process.env.PORT || 3000}`;
                        try {
                            const axios = require('axios');
                            const endpoint = isSim ? '/api/plans/confirmar' : '/api/plans/pular';
                            const resp = await axios.post(`${apiBase}${endpoint}`, { numero: senderNumber }, { timeout: 8000 });
                            if (resp.data && resp.data.success) {
                                await reply(resp.data.mensagem);
                                addLog(`✅ [PLANO MENSAL] ${senderNumber} → ${isSim ? 'SIM' : 'NÃO'} | ${resp.data.acao}`);
                                continue;
                            }
                                                        // Se não houver plano pendente, deixar cair para processamento normal
                        } catch (e) { /* continuar processamento normal se erro */ }

                        // ══════════════════════════════════════════════════════════════════
                        // RESPOSTA DO CLIENTE À RENOVAÇÃO DO PACOTE ILIMITADO (SIM / NÃO)
                        // ══════════════════════════════════════════════════════════════════
                        if (!isGroupMsg && customerServices && typeof customerServices.obterAssinaturaPendenteConfirmacao === 'function') {
                            const pendRenovacao = customerServices.obterAssinaturaPendenteConfirmacao(senderNumber) ||
                                (rawLidClean ? customerServices.obterAssinaturaPendenteConfirmacao(rawLidClean) : null);

                            if (pendRenovacao) {
                                if (isSim) {
                                    customerServices.registrarRespostaRenovacao(pendRenovacao.phone, true);
                                    await reply(
                                        `✅ *RENOVAÇÃO CONFIRMADA COM SUCESSO!* 🚀\n` +
                                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                        `Perfeito, *${pendRenovacao.nomeCliente || 'estimado(a) cliente'}*!\n\n` +
                                        `Registamos com sucesso o seu interesse em renovar o pacote *${pendRenovacao.planoNome}*.\n\n` +
                                        `📅 *O que acontece agora:*\n` +
                                        `No dia do vencimento, vamos enviar-lhe um lembrete com 12 horas e outro com 30 minutos de antecedência com as instruções de pagamento para manter a sua internet 100% ativa sem interrupções! 💙📶\n` +
                                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                        `A Axion agradece pela sua confiança e preferência!`
                                    );

                                    // NOTIFICAR O MASTER KELVEN (ADMIN)
                                    const masterJid = '258850401416@s.whatsapp.net';
                                    const dataVenc = new Date(pendRenovacao.dataExpiracao).toLocaleString('pt-PT', {
                                        timeZone: 'Africa/Maputo',
                                        day: '2-digit',
                                        month: '2-digit',
                                        hour: '2-digit',
                                        minute: '2-digit'
                                    });

                                    const avisoAdmin =
                                        `🔔 *[RENOVAÇÃO CONFIRMADA - PACOTE ILIMITADO]* 🔔\n` +
                                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                        `👤 *Cliente:* *${pendRenovacao.nomeCliente || 'Cliente'}*\n` +
                                        `📞 *Contacto:* \`${pendRenovacao.phone}\`\n` +
                                        `📱 *Nº Destino:* \`${pendRenovacao.numeroDestino || pendRenovacao.phone}\`\n` +
                                        `📦 *Plano:* *${pendRenovacao.planoNome}* (${pendRenovacao.valor} MT)\n` +
                                        `📅 *Vencimento:* ${dataVenc}\n` +
                                        `✅ *Decisão:* Confirmou que *VAI RENOVAR* para o próximo mês!\n` +
                                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

                                    try {
                                        await sendTextMessage(masterJid, avisoAdmin);
                                        if (lidToPhoneMap.has('216054655656152')) {
                                            await sendTextMessage('216054655656152@lid', avisoAdmin);
                                        }
                                    } catch (_) { }

                                    addLog(`🔔 [ADMIN NOTIFICADO] Cliente ${pendRenovacao.phone} confirmou renovação de ${pendRenovacao.planoNome}`);
                                    continue;
                                } else {
                                    customerServices.registrarRespostaRenovacao(pendRenovacao.phone, false);
                                    await reply(
                                        `Entendido, *${pendRenovacao.nomeCliente || 'estimado(a) cliente'}*. 👍\n\n` +
                                        `A sua decisão foi registada: o pacote *${pendRenovacao.planoNome}* permanecerá ativo até ao término dos 30 dias e *não será renovado*.\n\n` +
                                        `Se mudar de ideias até lá, basta entrar em contacto connosco a qualquer momento. A Axion agradece pela sua preferência! 🙏`
                                    );

                                    const masterJid = '258850401416@s.whatsapp.net';
                                    const avisoAdminNao =
                                        `ℹ️ *[RENOVAÇÃO RECUSADA - PACOTE ILIMITADO]*\n` +
                                        `👤 *Cliente:* *${pendRenovacao.nomeCliente || 'Cliente'}* (\`${pendRenovacao.phone}\`)\n` +
                                        `📦 *Pacote:* *${pendRenovacao.planoNome}*\n` +
                                        `❌ O cliente informou que *NÃO* vai renovar para o próximo mês.`;
                                    try { await sendTextMessage(masterJid, avisoAdminNao); } catch (_) { }
                                    continue;
                                }
                            }
                        }
                    }

                    if (isSaque) {
                        try {
                            const axios = require('axios');
                            const qtd = parseFloat(matchSaque[1].replace(',', '.'));
                            const unidade = (matchSaque[2] || 'mb').toLowerCase();
                            const mbSolicitado = (unidade === 'gb' || unidade === 'g') ? Math.round(qtd * 1024) : Math.round(qtd);
                            const numDestinoSaque = matchSaque[3] ? matchSaque[3].slice(-9) : null;
                            const apiBase = `http://localhost:${process.env.PORT || 3000}`;
                            const resp = await axios.post(`${apiBase}/api/plans/saque`, {
                                numero: senderNumber,
                                mb: mbSolicitado,
                                numero_destino: numDestinoSaque
                            }, { timeout: 8000 });
                            if (resp.data && resp.data.success) {
                                await reply(resp.data.mensagem);
                                addLog(`💸 [SAQUE] ${senderNumber} → ${mbSolicitado}MB (Destino: ${numDestinoSaque || senderNumber}) | Saldo: ${resp.data.saldo_restante}MB`);
                            } else {
                                await reply(`❌ ${resp.data?.error || 'Não foi possível processar o saque. Verifique o seu saldo com *meu saldo*.'}`);
                            }
                            continue;
                        } catch (e) {
                            await reply(`❌ Erro ao processar saque: ${e.response?.data?.error || e.message}`);
                            continue;
                        }
                    }

                    if (isMeuSaldo) {
                        try {
                            const axios = require('axios');
                            const apiBase = `http://localhost:${process.env.PORT || 3000}`;
                            const resp = await axios.get(`${apiBase}/api/plans/meu-saldo/${senderNumber}`, { timeout: 5000 });
                            if (resp.data && resp.data.success && resp.data.planos.length > 0) {
                                const p = resp.data.planos[0];
                                const tipoLabel = p.tipo === 'faseado_mensal' ? 'Faseado Mensal' : p.tipo === 'faseado' ? 'Faseado' : 'Renovável';
                                const proxData = p.proxima_entrega ? new Date(p.proxima_entrega).toLocaleString('pt-PT', { timeZone: 'Africa/Maputo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'N/A';
                                const mbDiarF = p.mb_diaria >= 1024 ? `${(p.mb_diaria / 1024).toFixed(1)}GB` : `${p.mb_diaria}MB`;
                                const confMsg = p.aguardando_confirmacao ? `\n\n❓ *Entrega pendente de confirmação!* Responda *SIM* para receber ou *NÃO* para adiar.` : '';
                                await reply(
                                    `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                                    `  📊 *MEU PLANO AXION* 📊\n` +
                                    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                    `📦 *Tipo:* ${tipoLabel}\n` +
                                    `💾 *Saldo Restante:* *${p.saldo_formatado}*\n` +
                                    `📅 *Entrega diária:* ${mbDiarF}\n` +
                                    `⏰ *Próxima entrega:* ${proxData}\n` +
                                    `✅ *Entregas feitas:* ${p.entregas_feitas}` +
                                    confMsg +
                                    `\n\n💡 Use *sacar Xgb* para sacar a qualquer hora.\n⏰ Use *hora 08:00* para definir a hora diária.`
                                );
                                addLog(`📊 [MEU SALDO] ${senderNumber} consultou saldo: ${p.saldo_formatado}`);
                                continue;
                            }
                        } catch (e) { /* sem plano — resposta normal abaixo */ }
                    }

                    const horaRegex = /^[.!]?(?:hora|horario|horário)\s+(\d{1,2})(?:[:hH](\d{2}))?$/i;
                    const matchHora = textLimpo.match(horaRegex);
                    if (matchHora) {
                        try {
                            const hh = String(parseInt(matchHora[1], 10)).padStart(2, '0');
                            const mm = String(matchHora[2] ? parseInt(matchHora[2], 10) : 0).padStart(2, '0');
                            const horaFormatada = `${hh}:${mm}`;
                            const axios = require('axios');
                            const apiBase = `http://localhost:${process.env.PORT || 3000}`;
                            const resp = await axios.post(`${apiBase}/api/plans/preferencia`, {
                                numero: senderNumber,
                                hora: horaFormatada
                            }, { timeout: 8000 });
                            if (resp.data && resp.data.success) {
                                await reply(`⏰ *Hora Padrão Atualizada!*\n\nAs suas entregas/confirmações do plano passarão a ser feitas às *${horaFormatada}*.\n_Pode alterar quando quiser enviando:_ \`hora 08:00\` _(entre 06:00 e 22:00)_`);
                                addLog(`⏰ [HORA PREFERIDA] ${senderNumber} definiu ${horaFormatada}`);
                            } else {
                                await reply(`❌ ${resp.data?.error || 'Não foi possível atualizar a hora.'}`);
                            }
                            continue;
                        } catch (e) {
                            await reply(`❌ ${e.response?.data?.error || 'Nenhum plano ativo encontrado ou hora inválida (use entre 06:00 e 22:00, ex: hora 08:00).'}`);
                            continue;
                        }
                    }
                    // ── FIM DOS COMANDOS DO FASEADO MENSAL ───────────────────────────────────

                    // ── RESPOSTA À ESCOLHA DO DESTINO DO BÓNUS DE 500 MB (INDICA E GANHA) ──
                    const bonusKey = [senderNumber, rawLidClean, jid.split('@')[0]].find(k => k && customerServices.temAguardandoDestinoBonus(k));
                    if (bonusKey) {
                        const pendBonus = customerServices.obterAguardandoDestinoBonus(bonusKey);
                        let destFinal = null;

                        if (cleanCmd === '1' || ['meu', 'este', 'aqui', 'proprio', 'próprio', 'sim'].includes(cleanCmd)) {
                            destFinal = pendBonus.padrinhoTel || customerServices.normalizarTelefone(senderNumber);
                        } else {
                            const destExtraido = extrairNumeroDestino(text) || customerServices.normalizarTelefone(text);
                            if (destExtraido && destExtraido.length === 9) {
                                destFinal = destExtraido;
                            }
                        }

                        if (destFinal && /^8[2-7]\d{7}$/.test(destFinal)) {
                            customerServices.removerAguardandoDestinoBonus(bonusKey);
                            [senderNumber, rawLidClean, jid.split('@')[0]].forEach(k => {
                                if (k) customerServices.removerAguardandoDestinoBonus(k);
                            });

                            // Disparar o saque imediato de 500 MB para o destino selecionado!
                            const resSaque = await customerServices.sacarBonus({
                                senderPhone: pendBonus.padrinhoTel || senderNumber,
                                mbSolicitado: 500,
                                numDestino: destFinal,
                                jid
                            });
                            await reply(resSaque.mensagem);
                            continue;
                        } else if (['guardar', 'depois', 'mais tarde', 'cancelar', 'sair', 'menu'].includes(cleanCmd)) {
                            customerServices.removerAguardandoDestinoBonus(bonusKey);
                            [senderNumber, rawLidClean, jid.split('@')[0]].forEach(k => {
                                if (k) customerServices.removerAguardandoDestinoBonus(k);
                            });
                            await reply(
                                `💾 *BÓNUS GUARDADO COM SUCESSO!* ⚡\n\n` +
                                `Os teus *500 MB* estão seguros no teu saldo Axion.\n\n` +
                                `Podes consultar o teu saldo com *.meubonus* ou sacar quando quiseres usando:\n` +
                                `👉 *.sacarbonus 500 [número]*`
                            );
                            continue;
                        }
                    }

                    // ── 1. AGUARDANDO NÚMERO DE DESTINO APÓS COMPROVATIVO ──

                    // Caso o cliente esteja aguardando validação da operadora e tenha enviado o número agora:
                    const itemAguardandoOp = [...aguardandoOperadora.values()].find(it =>
                        (it.senderNumber === senderNumber || (rawLidClean && it.rawLidClean === rawLidClean) || it.jid === jid) && !it.numDestino
                    );
                    if (itemAguardandoOp) {
                        const numDestino = extrairNumeroDestino(text);
                        if (numDestino) {
                            itemAguardandoOp.numDestino = numDestino;
                            salvarAguardandoOperadora();
                            if (rawLidClean) {
                                const fullDest = numDestino.startsWith('258') ? numDestino : '258' + numDestino;
                                lidToPhoneMap.set(rawLidClean, fullDest);
                                try { customerServices.vincularLidTelefone(rawLidClean, numDestino); } catch (_) { }
                            }
                            await reply(
                                `📲 *NÚMERO DE DESTINO REGISTADO:* *${numDestino}*\n\n` +
                                `⏳ O seu comprovativo (\`${itemAguardandoOp.txn_id}\`) continua no status *Aguardando Confirmação da Operadora*.\n` +
                                `Assim que a rede ${itemAguardandoOp.metodoNome} confirmar o valor (*${itemAguardandoOp.valor} MT*), o pacote será enviado imediatamente para este número!`
                            );
                            continue;
                        }
                    }

                    const pendingMatch = findPendingPayment(jid, senderNumber, rawLidClean);
                    if (pendingMatch) {
                        const { key: targetKey, pay } = pendingMatch;
                        if (pay.aguardando_numero) {
                            // Se o cliente enviar "1", "menu", "cancelar" ou "sair", liberta o pagamento pendente para permitir ver o menu
                            if (opcaoMenuNum === '1' || ['menu', 'tabela', 'cancelar', 'sair', 'voltar', 'tabelas'].includes(cleanCmd)) {
                                pendingPayments.delete(targetKey);
                            } else
                                // ── NOVO: PAGAMENTO COMBINADO / SOMA DE COMPROVATIVOS SEQUENCIAIS ──
                                if (isComprovativo(text)) {
                                    const novoValor = extrairValorMT(text);
                                    const novoTxnId = extrairTxId(text);
                                    const isEmolaPattern = /^(ID\s*(da\s*)?transa[cç][aã]o|Transaction\s*ID|ID\s*Trans)/i.test(text.trim());
                                    const isMpesaPattern = /^Confirmado\s+[A-Z0-9]{8,}|PP2\d{5}\.\d{4}/i.test(text.trim());
                                    const novoMetodo = isEmolaPattern ? 'emola' : isMpesaPattern ? 'mpesa' : /e-?mola|emola|movitel|879691565|864882152/i.test(text) ? 'emola' : 'mpesa';
                                    const novoMetodoNome = novoMetodo === 'emola' ? 'e-Mola' : 'M-Pesa';

                                    // 1. Verificar se é repetição da mesma sessão
                                    if (novoTxnId && (pay.txn_id === novoTxnId || (Array.isArray(pay.txn_ids) && pay.txn_ids.includes(novoTxnId)))) {
                                        const vTotal = pay.valor_total || pay.valor;
                                        await reply(
                                            `⚠️ *COMPROVATIVO JÁ ADICIONADO!*\n━━━━━━━━━━━━━━━━━━\n` +
                                            `A transação (\`${novoTxnId}\`) já foi registrada no seu pagamento pendente.\n\n` +
                                            `💰 *Total Acumulado:* *${vTotal} MT*\n` +
                                            `📲 Por favor, envie agora o seu *número Vodacom* que deve receber os megas.`
                                        );
                                        continue;
                                    }

                                    // 2. Verificar se a transação é falsa ou já utilizada no sistema
                                    let jaUsada = false;
                                    if (novoTxnId) {
                                        if (transacoesProcessadas.has(novoTxnId)) jaUsada = true;
                                        const reg = transacoesProcessadasMap.get(novoTxnId);
                                        if (reg && (reg.status === 'completed' || (reg.sender && reg.sender !== senderNumber))) {
                                            jaUsada = true;
                                        }
                                    }

                                    if (jaUsada || !novoValor) {
                                        const valorValido = pay.valor_total || pay.valor;
                                        const pacValido = buscarPacotePorValor(valorValido, jid);
                                        await reply(
                                            `⚠️ *SEGUNDO COMPROVATIVO INVÁLIDO OU JÁ UTILIZADO* ❌\n━━━━━━━━━━━━━━━━━━\n` +
                                            `A transação (\`${novoTxnId || 'N/D'}\`) é inválida ou já foi utilizada anteriormente no sistema.\n\n` +
                                            `💰 *Saldo Válido Mantido:* *${valorValido} MT*\n` +
                                            `📦 *Pacote Correspondente:* *${pacValido ? pacValido.nome : valorValido + ' MT'}*\n\n` +
                                            `📲 *O que fazer agora:*\n` +
                                            `• Envie agora o seu *número Vodacom* para receber o pacote referente aos *${valorValido} MT* já confirmados.\n` +
                                            `• Ou envie outro comprovativo válido caso deseje somar mais valor!`
                                        );
                                        continue;
                                    }

                                    // 2.5. Anti-fraude: confirmar contra SMS real da operadora antes de acumular
                                    const smsOp = findSmsPayment(novoTxnId);
                                    if (!smsOp) {
                                        await reply(
                                            `⏳ *PAGAMENTO AINDA NÃO CONFIRMADO PELO SMS DA OPERADORA*\n\n` +
                                            `📋 *Transação:* \`${novoTxnId}\` (*${novoValor} MT*)\n` +
                                            `Não encontrámos ainda o SMS da operadora para este comprovativo. Aguarde alguns segundos e reenvie!`
                                        );
                                        continue;
                                    }
                                    if (smsOp.usado) {
                                        await reply(`🚫 *COMPROVATIVO JÁ UTILIZADO!*\n\nA transação \`${novoTxnId}\` já foi processada anteriormente.`);
                                        continue;
                                    }
                                    const valorRealSmsSeq = Number(smsOp.valor || 0);
                                    if (valorRealSmsSeq > 0 && Math.abs(valorRealSmsSeq - parseFloat(novoValor)) > 2) {
                                        await reply(`⚠️ *VALOR DIVERGENTE NO COMPROVATIVO!*\n\nO SMS da operadora confirma *${valorRealSmsSeq} MT*, diferente de *${novoValor} MT*.`);
                                        continue;
                                    }

                                    // 3. Transação válida! Acumular saldo
                                    if (!Array.isArray(pay.txn_ids)) pay.txn_ids = [pay.txn_id];
                                    if (!Array.isArray(pay.transacoes)) pay.transacoes = [{ txn_id: pay.txn_id, valor: parseFloat(pay.valor), metodo: pay.metodo || 'mpesa', metodoNome: pay.metodo === 'emola' ? 'e-Mola' : 'M-Pesa', validado: true }];

                                    pay.txn_ids.push(novoTxnId);
                                    pay.transacoes.push({
                                        txn_id: novoTxnId,
                                        valor: parseFloat(novoValor),
                                        metodo: novoMetodo,
                                        metodoNome: novoMetodoNome,
                                        validado: true
                                    });
                                    pay.valor_total = (pay.valor_total || parseFloat(pay.valor)) + parseFloat(novoValor);
                                    pay.valor = pay.valor_total;
                                    pay.pacote = buscarPacotePorValor(pay.valor_total, jid);

                                    // Lock no banco de transações
                                    transacoesProcessadas.add(novoTxnId);
                                    transacoesProcessadasMap.set(novoTxnId, {
                                        sender: senderNumber,
                                        jid,
                                        valor: parseFloat(novoValor),
                                        status: 'locked',
                                        timestamp: Date.now()
                                    });
                                    salvarTransacoes();

                                    // Marcar SMS da operadora como usado
                                    smsOp.usado = true;
                                    smsOp.usadoPor = senderNumber;
                                    smsOp.usadoEm = Date.now();
                                    salvarSmsPayments();

                                    // Verificar se o cliente já enviou o número na linha abaixo do 2º comprovativo
                                    const numDestinoInline2 = extrairNumeroDestinoAbaixoDoComprovativo(text);
                                    if (!numDestinoInline2) {
                                        const listaTxns = pay.transacoes.map((t, idx) => `  ${idx + 1}. *${t.valor} MT* (${t.metodoNome || t.metodo} - \`${t.txn_id}\`)`).join('\n');
                                        const pacoteAtual = pay.pacote;
                                        const volStr = pacoteAtual && pacoteAtual.mb ? (pacoteAtual.mb >= 1024 ? `${(pacoteAtual.mb / 1024).toFixed(1)}GB` : `${pacoteAtual.mb}MB`) : '';

                                        await reply(
                                            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                                            `  🎉 *PAGAMENTO COMBINADO ADICIONADO!* ➕\n` +
                                            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                            `Mais *${novoValor} MT* (${novoMetodoNome}) adicionados à sua compra!\n\n` +
                                            `📋 *Comprovativos Juntos:*\n` +
                                            listaTxns + `\n` +
                                            `━━━━━━━━━━━━━━━━━━\n` +
                                            `💰 *TOTAL ACUMULADO:* *${pay.valor_total} MT*\n` +
                                            `📦 *Pacote Resultante:* *${pacoteAtual ? pacoteAtual.nome : pay.valor_total + ' MT'}*${volStr ? ' (' + volStr + ')' : ''}\n\n` +
                                            `📲 *PARA QUAL NÚMERO DEVEMOS ENVIAR?\n` +
                                            `Por favor, envie agora o seu *número Vodacom* (ex: *84XXXXXXX* ou *85XXXXXXX*).\n` +
                                            `_(Ou envie mais um comprovativo se desejar somar mais valor)_`
                                        );
                                        continue;
                                    }
                                }
                            // ── MULTI-DESTINO QUANDO O CLIENTE ENVIA MÚLTIPLOS NÚMEROS APÓS O COMPROVATIVO ──
                            const textoAbaixo2 = extrairTextoAbaixoDoComprovativo(text);
                            const multiDest = customerServices.parseMultiDestino(textoAbaixo2 || text, parseFloat(pay.valor), (v) => buscarPacotePorValor(v, jid));
                            if (multiDest && multiDest.length >= 2) {
                                pendingPayments.delete(targetKey);
                                multiDest.forEach((item, idx) => {
                                    const subOrderId = `WA-${pay.txn_id}-${idx + 1}-${Date.now()}`;
                                    historicoVendas.push({
                                        orderId: subOrderId,
                                        numero: item.phone,
                                        mb: item.mb,
                                        valor: parseFloat(pay.valor) / multiDest.length,
                                        timestamp: Date.now()
                                    });
                                    if (orderDispatchCallback) {
                                        orderDispatchCallback({
                                            orderId: subOrderId,
                                            numero: item.phone,
                                            quantidade: item.mb,
                                            modo: 'diario',
                                            jid,
                                            sender: pay.senderNumber || senderNumber,
                                            senderName: pay.senderName || nomeCliente,
                                            txn_id: `${pay.txn_id}-${idx + 1}`,
                                            valor: parseFloat(pay.valor) / multiDest.length
                                        });
                                    }
                                });

                                if (pay.txn_id) {
                                    transacoesProcessadas.add(pay.txn_id);
                                    transacoesProcessadasMap.set(pay.txn_id, {
                                        sender: senderNumber,
                                        jid,
                                        destinos: multiDest,
                                        valor: parseFloat(pay.valor),
                                        status: 'completed',
                                        completedAt: Date.now()
                                    });
                                    salvarTransacoes();
                                }

                                const { supportNum } = getSuporteDetails();
                                const resumo = multiDest.map((d, i) => {
                                    const vol = d.mb >= 1024 ? `${(d.mb / 1024).toFixed(1)}GB` : `${d.mb}MB`;
                                    return `  ${i + 1}. *${d.phone}* ➔ *${vol}*`;
                                }).join('\n');

                                await reply(
                                    `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                                    `  🎉 *PAGAMENTO DIVIDIDO COM SUCESSO!* ⚡\n` +
                                    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                    `O seu pagamento de *${pay.valor} MT* foi validado e distribuído entre *${multiDest.length} destinatários*:\n\n` +
                                    resumo + `\n\n` +
                                    `🔖 *Ref:* \`${pay.txn_id}\`\n` +
                                    `🚀 *Todas as ativações automáticas já foram despachadas!*\n\n` +
                                    `📞 *Suporte:* Envie *Suporte* ou ligue para *${supportNum}*`
                                );
                                if (geminiAI.isConfigured()) geminiAI.limparHistoricoConversa(senderNumber);
                                continue;
                            }

                            const numDestino = extrairNumeroDestino(text, true);
                            if (numDestino) {
                                pendingPayments.delete(targetKey);
                                if (rawLidClean) {
                                    const fullDest = numDestino.startsWith('258') ? numDestino : '258' + numDestino;
                                    lidToPhoneMap.set(rawLidClean, fullDest);
                                    try { customerServices.vincularLidTelefone(rawLidClean, numDestino); } catch (_) { }
                                }
                                const isCombined = Array.isArray(pay.transacoes) && pay.transacoes.length > 1;
                                const combinedTxnId = (pay.txn_ids && pay.txn_ids.length > 0) ? pay.txn_ids.join('+') : pay.txn_id;
                                const valorFinal = pay.valor_total || parseFloat(pay.valor);
                                const pacote = pay.pacote || buscarPacotePorValor(valorFinal, jid);
                                const orderId = 'WA-' + (isCombined ? pay.txn_ids[0] : pay.txn_id) + '-' + Date.now();

                                const { supportNum } = getSuporteDetails();
                                const metodoStr = isCombined
                                    ? pay.transacoes.map(t => `${t.valor} MT (${t.metodoNome || t.metodo})`).join(' + ')
                                    : `${valorFinal} MT (${pay.metodo === 'emola' ? 'e-Mola' : 'M-Pesa'})`;

                                await reply(
                                    `✅ *PEDIDO RECEBIDO* ⚡\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📦 *Pacote:* *${pacote ? pacote.nome : valorFinal + ' MT'}*\n` +
                                    `📲 *Destino:* *${numDestino}*\n` +
                                    `💳 *Valor:* *${metodoStr}*\n` +
                                    `🔖 *Ref:* \`${combinedTxnId}\`\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `🚀 *Ativação em andamento...*\n` +
                                    `_Receberá a confirmação em instantes._`
                                );

                                // Registar venda
                                historicoVendas.push({
                                    orderId,
                                    numero: numDestino,
                                    mb: pacote ? pacote.mb : 1024,
                                    valor: parseFloat(pay.valor),
                                    timestamp: Date.now()
                                });

                                // Auto-cadastro se for pacote ilimitado ou mensal de 30 dias
                                const ehIlimitadoTipo = (pacote && (pacote.tipo === 'ilimitado' || pacote.tipo === 'mensal' || pacote.periodo === 'ilimitado')) ||
                                    [450, 469, 570, 850, 950, 1450, 232, 461, 700].includes(Number(valorFinal)) ||
                                    /ilimitad|mensal|30\s*dias/i.test(pacote ? pacote.nome : '');
                                if (ehIlimitadoTipo && customerServices && typeof customerServices.cadastrarOuRenovarAssinaturaIlimitada === 'function') {
                                    customerServices.cadastrarOuRenovarAssinaturaIlimitada({
                                        phone: senderNumber,
                                        lid: rawLidClean,
                                        jid,
                                        nomeCliente,
                                        planoNome: pacote ? pacote.nome : `Pacote ${valorFinal} MT (30 Dias)`,
                                        tipoPlano: (pacote && pacote.tipo) || 'ilimitado',
                                        valor: valorFinal,
                                        numeroDestino: numDestino,
                                        dias: 30
                                    });
                                }
                                if (isCombined && Array.isArray(pay.transacoes)) {
                                    for (const t of pay.transacoes) {
                                        transacoesProcessadas.add(t.txn_id);
                                        const reg = transacoesProcessadasMap.get(t.txn_id) || {};
                                        transacoesProcessadasMap.set(t.txn_id, {
                                            ...reg,
                                            sender: senderNumber,
                                            jid,
                                            numeroDestino: numDestino,
                                            valor: t.valor,
                                            status: 'completed',
                                            completedAt: Date.now(),
                                            isCombined: true,
                                            parentTxn: combinedTxnId
                                        });
                                    }
                                    salvarTransacoes();
                                } else if (pay.txn_id) {
                                    transacoesProcessadas.add(pay.txn_id);
                                    const reg = transacoesProcessadasMap.get(pay.txn_id) || {};
                                    transacoesProcessadasMap.set(pay.txn_id, {
                                        ...reg,
                                        sender: senderNumber,
                                        jid,
                                        numeroDestino: numDestino,
                                        valor: valorFinal,
                                        status: 'completed',
                                        completedAt: Date.now()
                                    });
                                    salvarTransacoes();
                                }

                                const origemMsg = jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
                                const tabelaOrigem = pacote && pacote.origem === 'grupo_especifico' ? 'Tabela Exclusiva deste Grupo' : 'Tabela Padrão Geral';
                                enviarNotificacaoGrupo(
                                    `🔔 *NOVO PEDIDO REGISTADO* ⚡\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📋 *Ref:* \`${orderId}\`\n` +
                                    `📲 *Destino:* *${numDestino}*\n` +
                                    `📦 *Pacote:* *${pacote ? pacote.nome : pay.valor + ' MT'}*\n` +
                                    `💳 *Valor:* *${pay.valor} MT* (${pay.metodo === 'emola' ? 'e-Mola' : 'M-Pesa'})\n` +
                                    `👤 *Cliente:* *${nomeCliente}* (${senderNumber})\n` +
                                    `🏢 *Origem:* *${origemMsg}*\n` +
                                    `🏷️ *Tabela:* *${tabelaOrigem}*\n` +
                                    `🕒 *Hora:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `⏳ *Status:* Enviado para o Celular USSD`
                                );

                                if (orderDispatchCallback) {
                                    try {
                                        orderDispatchCallback({
                                            orderId,
                                            numero: numDestino,
                                            quantidade: pacote ? pacote.mb : 1024,
                                            modo: pacote ? pacote.tipo : 'diario',
                                            jid,
                                            sender: pay.senderNumber || senderNumber,
                                            senderJid: pay.realSender || realSender || jid,
                                            senderPhone: pay.senderNumber || senderNumber,
                                            senderName: pay.senderName || nomeCliente,
                                            txn_id: combinedTxnId,
                                            valor: valorFinal
                                        });
                                        console.log(`🚀 [DESPACHO CELULARES SUCESSO] Ordem ${orderId} (${pacote ? pacote.mb : 1024}MB para ${numDestino}) enviada à fila de ativação!`);
                                    } catch (dispErr) {
                                        console.error(`❌ [ERRO DESPACHO CELULARES] Falha ao despachar ordem ${orderId}:`, dispErr);
                                    }
                                }
                                if (geminiAI.isConfigured()) geminiAI.limparHistoricoConversa(senderNumber);
                                continue;
                            } else {
                                if (isNumeroDeposito(text)) {
                                    await reply(`⚠️ O número digitado (*${text.trim()}*) é a conta de depósito do sistema.\n\nPor favor, envie o seu *próprio número Vodacom* (ex: *84XXXXXXX* ou *85XXXXXXX*) para onde deseja receber a recarga.`);
                                    continue;
                                }
                                // Se for em grupo e o texto não parecer minimamente um número (ex: conversa normal), ignora
                                const pareceNumero = /\d{4,}/.test(text);
                                if (pareceNumero || !jid.endsWith('@g.us')) {
                                    await reply(`⚠️ Por favor, envie um número Vodacom válido com 9 dígitos (ex: *84XXXXXXX* ou *85XXXXXXX*).`);
                                    continue;
                                }
                            }
                        }
                    }

                    // ── 1.0 COMANDO PARA TESTAR BOAS-VINDAS NO GRUPO ──
                                        // ══════════════════════════════════════════════════════════════════
                    // 📡 COMANDOS DE GESTÃO DE PACOTES ILIMITADOS (MASTER KELVEN)
                    // ══════════════════════════════════════════════════════════════════
                    if (cleanCmd === 'ilimitados' || cleanCmd === '.ilimitados' || cleanCmd === '!ilimitados' || cleanCmd === '#ilimitados') {
                        if (!senderIsMaster) {
                            await reply('❌ Apenas administradores do sistema têm acesso à gestão de pacotes ilimitados.');
                            continue;
                        }

                        const assinaturas = customerServices && typeof customerServices.listarAssinaturasIlimitadas === 'function'
                            ? customerServices.listarAssinaturasIlimitadas('todas')
                            : [];

                        if (!assinaturas || assinaturas.length === 0) {
                            await reply(
                                `📡 *GESTÃO DE PACOTES ILIMITADOS (30 DIAS)*\n` +
                                `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                `Nenhuma assinatura de pacote ilimitado ativa no momento.\n\n` +
                                `💡 *Para cadastrar manualmente um cliente:*\n` +
                                `*.addilimitado <numero> <plano> [dias]*\n` +
                                `_Exemplo:_ *.addilimitado 841234567 11GB 30*`
                            );
                            continue;
                        }

                        const agora = Date.now();
                        let msg = `📡 *PACOTES ILIMITADOS ATIVOS (${assinaturas.length})*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;

                        assinaturas.forEach((sub, idx) => {
                            const expiraMs = new Date(sub.dataExpiracao).getTime();
                            const diffDias = Math.ceil((expiraMs - agora) / (1000 * 60 * 60 * 24));
                            const dataVenc = new Date(sub.dataExpiracao).toLocaleDateString('pt-PT');

                            let statusEmoji = '🟢';
                            let statusTexto = `${diffDias} dia(s) restante(s)`;
                            if (diffDias <= 0) {
                                statusEmoji = '🔴';
                                statusTexto = 'Expirado';
                            } else if (diffDias <= 3) {
                                statusEmoji = '🟡';
                                statusTexto = `Vence em ${diffDias}d!`;
                            }

                            let renovacao = '⏳ Aguardando 3 dias';
                            if (sub.intencaoRenovacao === 'confirmou_sim') {
                                renovacao = '✅ Confirmou que VAI renovar';
                            } else if (sub.intencaoRenovacao === 'recusou_nao') {
                                renovacao = '❌ Recusou renovação';
                            } else if (sub.notificado_3dias) {
                                renovacao = '📩 Notificado (aguarda resposta)';
                            }

                            msg += `${idx + 1}. ${statusEmoji} *${sub.nomeCliente || sub.phone}* (\`${sub.phone}\`)\n` +
                                   `   📦 *Plano:* ${sub.planoNome} (${sub.valor} MT)\n` +
                                   `   📅 *Vence:* ${dataVenc} (${statusTexto})\n` +
                                   `   🔄 *Renovação:* ${renovacao}\n\n`;
                        });

                        msg += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                               `💡 *Comandos do Administrador:*\n` +
                               `▫️ *.addilimitado <numero> <plano> [dias]*\n` +
                               `▫️ *.renovarilimitado <numero> [dias]*\n` +
                               `▫️ *.cancelarilimitado <numero>*`;

                        await reply(msg);
                        continue;
                    }

                    // .addilimitado <numero> <plano> [dias]
                    if (cleanCmd.startsWith('addilimitado') || cleanCmd.startsWith('.addilimitado') || cleanCmd.startsWith('!addilimitado')) {
                        if (!senderIsMaster) {
                            await reply('❌ Apenas administradores podem cadastrar assinaturas.');
                            continue;
                        }

                        const rawArgs = text.replace(/^[.!/#]?addilimitado\s*/i, '').trim();
                        const parts = rawArgs.split(/\s+/);
                        const telRaw = parts[0];
                        const planoRaw = parts.slice(1, -1).join(' ') || parts[1] || 'Pacote Ilimitado 30 Dias';
                        const lastPart = parts[parts.length - 1];
                        const diasRaw = (/^\d+$/.test(lastPart) && parts.length > 2) ? parseInt(lastPart, 10) : 30;

                        const telNorm = customerServices.normalizarTelefone(telRaw);
                        if (!telNorm) {
                            await reply('❌ Número inválido. Formato: *.addilimitado <84XXXXXXX> <nome_plano> [dias]*');
                            continue;
                        }

                        const novaSub = customerServices.cadastrarOuRenovarAssinaturaIlimitada({
                            phone: telNorm,
                            planoNome: planoRaw,
                            tipoPlano: 'ilimitado',
                            dias: diasRaw,
                            numeroDestino: telNorm,
                            nomeCliente: `Cliente ${telNorm}`
                        });

                        const dataVenc = new Date(novaSub.dataExpiracao).toLocaleDateString('pt-PT');
                        await reply(
                            `✅ *ASSINATURA ILIMITADA REGISTADA COM SUCESSO!*\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                            `📱 *Cliente:* \`${telNorm}\`\n` +
                            `📦 *Plano:* *${novaSub.planoNome}*\n` +
                            `📅 *Válido até:* *${dataVenc}* (${diasRaw} dias)\n` +
                            `🔔 O cliente será avisado automaticamente 3 dias antes do término!`
                        );
                        continue;
                    }

                    // .renovarilimitado <numero> [dias]
                    if (cleanCmd.startsWith('renovarilimitado') || cleanCmd.startsWith('.renovarilimitado') || cleanCmd.startsWith('!renovarilimitado')) {
                        if (!senderIsMaster) {
                            await reply('❌ Apenas administradores podem renovar assinaturas.');
                            continue;
                        }

                        const rawArgs = text.replace(/^[.!/#]?renovarilimitado\s*/i, '').trim();
                        const parts = rawArgs.split(/\s+/);
                        const telRaw = parts[0];
                        const diasRaw = parseInt(parts[1], 10) || 30;

                        const telNorm = customerServices.normalizarTelefone(telRaw);
                        const renovada = customerServices.renovarAssinaturaIlimitadaManual(telNorm || telRaw, diasRaw);

                        if (!renovada) {
                            await reply(`❌ Nenhuma assinatura encontrada para o número ${telRaw}.`);
                            continue;
                        }

                        const dataVenc = new Date(renovada.dataExpiracao).toLocaleDateString('pt-PT');
                        await reply(
                            `✅ *ASSINATURA RENOVADA COM SUCESSO!*\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                            `📱 *Cliente:* \`${renovada.phone}\`\n` +
                            `📦 *Plano:* *${renovada.planoNome}*\n` +
                            `📅 *Nova Data de Vencimento:* *${dataVenc}* (+${diasRaw} dias)\n` +
                            `🔄 As notificações de 3 dias, 12h e 30min foram rearmadas!`
                        );
                        continue;
                    }

                    // .cancelarilimitado <numero>
                    if (cleanCmd.startsWith('cancelarilimitado') || cleanCmd.startsWith('.cancelarilimitado') || cleanCmd.startsWith('!cancelarilimitado')) {
                        if (!senderIsMaster) {
                            await reply('❌ Apenas administradores podem cancelar assinaturas.');
                            continue;
                        }

                        const rawArgs = text.replace(/^[.!/#]?cancelarilimitado\s*/i, '').trim();
                        const cancelada = customerServices.cancelarAssinaturaIlimitada(rawArgs);

                        if (cancelada) {
                            await reply(`✅ Assinatura de \`${rawArgs}\` cancelada com sucesso.`);
                        } else {
                            await reply(`❌ Assinatura não encontrada para \`${rawArgs}\`.`);
                        }
                        continue;
                    }

                    if (cleanCmd === 'testarboasvindas' || cleanCmd === '.testarboasvindas' || cleanCmd === 'boasvindas' || cleanCmd === '.boasvindas') {
                        if (jid.endsWith('@g.us')) {
                            let gName = 'Grupo Axion';
                            try {
                                const meta = await getCachedGroupMetadata(jid);
                                if (meta && meta.subject) gName = meta.subject;
                            } catch (_) { }
                            const welcomeObj = gerarMensagemBoasVindasGrupo(gName, [senderNumber + '@s.whatsapp.net']);
                            await sock.sendMessage(jid, {
                                text: welcomeObj.text,
                                mentions: welcomeObj.mentions
                            });
                            addLog(`🧪 [TESTE BOAS-VINDAS GRUPO] Disparado por ${senderNumber} em ${jid}`);
                            continue;
                        } else {
                            await reply('💡 Envie *.testarboasvindas* dentro de um *grupo* para visualizar a mensagem que os novos membros recebem!');
                            continue;
                        }
                    }

                    // ── 1.1 COMANDO .txenecar / .txenekar (CRÉDITO DE INTERNET DIÁRIO) ──
                    const ehCmdTxenecar = cleanCmd === 'txenecar' || cleanCmd.startsWith('txenecar ') ||
                        cleanCmd === 'txenekar' || cleanCmd.startsWith('txenekar ') ||
                        cleanCmd === 'txeneco' || cleanCmd.startsWith('txeneco ');
                    if (ehCmdTxenecar) {
                        const rawArgs = text.replace(/^[.!/#]?(txenecar|txenekar|txeneco)\s*/i, '').trim();
                        if (!rawArgs) {
                            await reply(gerarInfoTxenecoCompleta(senderNumber));
                            continue;
                        }

                        const parts = rawArgs.split(/\s+/);
                        let rawQtd = parts[0];
                        let rawDest = parts[1] || (parts[2] ? parts[2] : null);

                        let mbNum = 0;
                        if (/gb|g$/i.test(rawQtd)) {
                            mbNum = Math.round(parseFloat(rawQtd.replace(/,/g, '.').replace(/[^\d.]/g, '')) * 1024);
                        } else if (/mb|m$/i.test(rawQtd)) {
                            mbNum = Math.round(parseFloat(rawQtd.replace(/,/g, '.').replace(/[^\d.]/g, '')));
                        } else {
                            const val = parseFloat(rawQtd.replace(/,/g, '.'));
                            if (!isNaN(val)) {
                                mbNum = val <= 10 ? Math.round(val * 1024) : Math.round(val);
                            }
                        }

                        const destNum = extrairNumeroDestino(rawDest || rawArgs) || (parts.length >= 2 ? extrairNumeroDestino(parts[parts.length - 1]) : null);

                        if (!destNum) {
                            await reply(`⚠️ Número de destino não encontrado. Use:\n👉 *.txenecar ${rawQtd} <número_vodacom>*\nExemplo: *.txenecar 1gb 841234567*`);
                            continue;
                        }

                        const resTxn = await customerServices.solicitarTxeneco({
                            senderPhone: senderNumber,
                            mbSolicitado: mbNum,
                            numDestino: destNum,
                            jid,
                            senderName: nomeCliente
                        });
                        await reply(resTxn.mensagem);
                        continue;
                    }

                    // ── 1.2 COMANDO .pagar (LIQUIDAÇÃO OU AMORTIZAÇÃO DE DÍVIDA DE TXENECO) ──
                    const ehCmdPagar = cleanCmd === 'pagar' || cleanCmd.startsWith('pagar ') ||
                        cleanCmd === 'pagardivida' || cleanCmd.startsWith('pagardivida ');
                    if (ehCmdPagar) {
                        const rawComprovativo = text.replace(/^[.!/#]?(pagardivida|pagar)\s*/i, '').trim();
                        if (!rawComprovativo) {
                            const divida = customerServices.getClienteDivida(targetPhone);
                            if (!divida || !divida.restanteMt || divida.restanteMt <= 0) {
                                await reply(
                                    `ℹ️ *SEM DÍVIDAS DE TXENECO*\n━━━━━━━━━━━━━━━━━━\n` +
                                    `Você não possui nenhuma dívida ativa de Txeneco pendente.\n` +
                                    `O seu limite de crédito está totalmente livre!`
                                );
                            } else {
                                await reply(
                                    `📌 *SUA DÍVIDA ATIVA DE TXENECO*\n━━━━━━━━━━━━━━━━━━\n` +
                                    `💰 *Valor restante devido:* *${divida.restanteMt} MT*\n` +
                                    `💾 *Volume em uso:* *${divida.activeDebtMb || 0} MB*\n\n` +
                                    `💡 Para liquidar total ou parcialmente, efetue a transferência M-Pesa ou e-Mola e envie:\n` +
                                    `👉 *.pagar <comprovativo>*`
                                );
                            }
                            continue;
                        }

                        const valorPago = extrairValorMT(rawComprovativo);
                        const txnId = extrairTxId(rawComprovativo);

                        const resPagar = await customerServices.processarPagamentoDivida({
                            senderPhone: senderNumber,
                            valorPago,
                            txnId,
                            rawText: rawComprovativo,
                            jid
                        });

                        if (resPagar.success && txnId) {
                            transacoesProcessadas.add(txnId);
                            transacoesProcessadasMap.set(txnId, {
                                sender: senderNumber,
                                jid,
                                valor: valorPago,
                                status: 'completed',
                                tipo: 'pagamento_txeneco',
                                timestamp: Date.now()
                            });
                            salvarTransacoes();
                            const smsRec = findSmsPayment(txnId);
                            if (smsRec) {
                                smsRec.usado = true;
                                smsRec.usadoPor = `${senderNumber}_txeneco_quitacao`;
                                smsRec.usadoEm = Date.now();
                                salvarSmsPayments();
                            }
                        }

                        await reply(resPagar.mensagem);

                        // 🎉 Agradecimento público no grupo onde o cliente solicitou ou no grupo oficial
                        if (resPagar.quitado) {
                            let grupoAgradecimento = null;
                            if (jid.endsWith('@g.us')) grupoAgradecimento = jid;
                            else if (resPagar.jidOrigem && resPagar.jidOrigem.endsWith('@g.us')) grupoAgradecimento = resPagar.jidOrigem;
                            else if (DYN_CFG.GRUPO_NOTIFICACOES) grupoAgradecimento = DYN_CFG.GRUPO_NOTIFICACOES;

                            if (grupoAgradecimento && sock) {
                                const mentionUser = `258${senderNumber}@s.whatsapp.net`;
                                sock.sendMessage(grupoAgradecimento, {
                                    text: `🎉 *TXENECO REGULARIZADO COM SUCESSO!* 👏\n` +
                                        `━━━━━━━━━━━━━━━━━━\n` +
                                        `O cliente @${senderNumber} acabou de quitar 100% da sua dívida de Txeneco!\n\n` +
                                        `🔓 *Status:* Crédito totalmente restaurado!\n` +
                                        `🙏 *MUITO OBRIGADO PELA SUA PREFERÊNCIA E HONESTIDADE!* 🌟✨`,
                                    mentions: [mentionUser]
                                }).catch(e => console.warn('⚠️ Erro ao postar agradecimento no grupo:', e.message));
                            }
                        }

                        continue;
                    }

                    // ── 1.3 COMANDOS DE CONFIGURAR NÚMERO / RECEPTOR PADRÃO ──
                    const ehCmdConfigurar =
                        cleanCmd.startsWith('configurar') || cleanCmd.startsWith('configurarnumero') ||
                        cleanCmd.startsWith('definirreceptor') || cleanCmd.startsWith('setreceptor') || cleanCmd.startsWith('receptor') ||
                        cleanCmd.startsWith('definirnumero') || cleanCmd.startsWith('setnumero');

                    if (ehCmdConfigurar) {
                        if (!isLicenseModeAllowed('piloto')) {
                            await reply('🔒 *Piloto Automático (Receptor Fixo)* está disponível a partir do plano *Ka-Net Turbo*.');
                            continue;
                        }
                        const rawBody = text.replace(/^[.!/#]?(configurar|configurarnumero|definirreceptor|setreceptor|receptor|definirnumero|setnumero)\s*/i, '').trim();

                        let pagadores = [];
                        let receptor = null;

                        // Extrair numeros COM repeticoes para detectar numero duplicado
                        const rawAllNums = [...rawBody.matchAll(/(?:258)?(8[2-7]\d{7})/g)].map(m => m[1]);

                        if (rawAllNums.length === 0) {
                            await reply(gerarGuiaConfigurarNumero(senderNumber));
                            continue;

                        } else if (rawAllNums.length === 1) {
                            // Apenas 1 numero unico: receptor e esse
                            receptor = rawAllNums[0];
                            const cleanSender = customerServices.normalizarTelefone(senderNumber);
                            if (cleanSender && cleanSender.length === 9) {
                                pagadores = [cleanSender, receptor];
                            } else {
                                // Se veio de grupo anônimo / LID, o número informado é tanto pagador quanto receptor
                                pagadores = [receptor];
                            }
                            if (rawLidClean) {
                                lidToPhoneMap.set(rawLidClean, '258' + receptor);
                                try { customerServices.vincularLidTelefone(rawLidClean, '258' + receptor); } catch (_) { }
                            }

                        } else {
                            // LOGICA: ULTIMO numero = receptor, PRIMEIROS = pagadores
                            // Se o receptor aparecer repetido, e tambem pagador.
                            //
                            // Exemplos:
                            //   .configurar 851234567 849998888             -> receptor=849998888, pagador=851234567
                            //   .configurar 856268811 840401416 840401414   -> receptor=840401414, pagadores=[856268811,840401416]
                            //   .configurar 856268811 840401416 para 840401414 -> receptor=840401414, pagadores=[856268811,840401416]
                            //   .configurar 856268811 840401416 para 840401416 -> receptor=840401416, pagadores=[856268811,840401416]
                            //   .configurar 840401416 840401416 -> receptor=840401416, pagadores=[840401416]

                            receptor = rawAllNums[rawAllNums.length - 1];
                            const pagadoresRaw = rawAllNums.slice(0, -1);
                            const receptorRepetido = pagadoresRaw.includes(receptor);

                            pagadores = [...new Set(pagadoresRaw)];
                            if (!receptorRepetido) {
                                pagadores = pagadores.filter(p => p !== receptor);
                            }
                            if (pagadores.length === 0) pagadores = [receptor];

                            // Se for um cliente normal (não Admin), incluir o próprio número de WhatsApp nos pagadores e vincular LID
                            if (!senderIsMaster) {
                                const cleanSender = customerServices.normalizarTelefone(senderNumber);
                                if (cleanSender && cleanSender.length === 9 && !pagadores.includes(cleanSender)) {
                                    pagadores.push(cleanSender);
                                }
                                if (rawLidClean) {
                                    lidToPhoneMap.set(rawLidClean, '258' + receptor);
                                    try { customerServices.vincularLidTelefone(rawLidClean, '258' + receptor); } catch (_) { }
                                }
                            }
                        }

                        const resDef = customerServices.definirReceptorPadrao(pagadores, receptor, senderIsMaster ? null : jid);
                        await reply(resDef.mensagem);
                        continue;
                    }

                    if (['.receptores', '.configurados', '.configuracoes', '.listaconfig', '!receptores', '!configurados'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        try {
                            const lista = customerServices && typeof customerServices.listarTodosReceptores === 'function'
                                ? customerServices.listarTodosReceptores()
                                : [];
                            if (!lista || lista.length === 0) {
                                await reply('📋 *NÚMEROS CONFIGURADOS (0)*\n\nNenhum receptor automático configurado no momento.');
                                continue;
                            }
                            let msgOut = `📋 *NÚMEROS CONFIGURADOS (${lista.length})*\n━━━━━━━━━━━━━━━━━━\n`;
                            for (const item of lista) {
                                msgOut += `• \`${item.payerPhone}\` ➔ *${item.targetPhone}*\n`;
                            }
                            msgOut += `\n💡 _Para adicionar:_ *.configurar <pagador> <receptor>*\n💡 _Para remover:_ *.removerreceptor <pagador>*`;
                            await reply(msgOut.trim());
                        } catch (errRec) {
                            await reply(`❌ Erro ao listar configurações: ${errRec.message}`);
                        }
                        continue;
                    }

                    const ehCmdRemoverReceptor =
                        cleanCmd === 'removerreceptor' || cleanCmd.startsWith('removerreceptor ') ||
                        cleanCmd === 'limparreceptor' || cleanCmd === 'delreceptor' ||
                        cleanCmd === 'desconfigurar' || cleanCmd.startsWith('desconfigurar ') ||
                        cleanCmd === 'removernumero' || cleanCmd.startsWith('removernumero ') ||
                        cleanCmd === 'limparnumero';

                    if (ehCmdRemoverReceptor) {
                        const rawTarget = text.replace(/^[.!/#]?(removerreceptor|limparreceptor|delreceptor|desconfigurar|removernumero|limparnumero)\s*/i, '').trim();
                        const pagador = extrairNumeroDestino(rawTarget);
                        let ownerRef = senderNumber;
                        if (rawLidClean && lidToPhoneMap.has(rawLidClean)) {
                            ownerRef = lidToPhoneMap.get(rawLidClean);
                        }
                        const resRem = customerServices.removerReceptorPadrao(pagador, ownerRef);
                        await reply(resRem.mensagem);
                        continue;
                    }

                    const ehCmdMeuReceptor =
                        cleanCmd === 'meureceptor' || cleanCmd === 'receptorpadrao' || cleanCmd === 'verreceptor' ||
                        cleanCmd === 'meunumero' || cleanCmd === 'vernumero' || cleanCmd === 'consultarnumero' ||
                        cleanCmd === 'meu numero' || cleanCmd === 'ver numero' ||
                        cleanCmd.startsWith('meureceptor ') || cleanCmd.startsWith('meunumero ');

                    if (ehCmdMeuReceptor) {
                        const argNum = extrairNumeroDestino(text.replace(/^[.!/#]?(meureceptor|receptorpadrao|verreceptor|meunumero|vernumero|consultarnumero|meu numero|ver numero)\s*/i, ''));
                        const targetConsult = argNum || senderNumber;
                        let lista = customerServices.obterReceptoresPorOwner(targetConsult);
                        if ((!lista || lista.length === 0) && rawLidClean && lidToPhoneMap.has(rawLidClean)) {
                            lista = customerServices.obterReceptoresPorOwner(lidToPhoneMap.get(rawLidClean));
                        }
                        if (lista && lista.length > 0) {
                            const receptorFixo = lista[0].targetPhone;
                            const linhasPagadores = lista.map((r, i) => `  ${i + 1}. *${r.payerPhone}*`).join('\n');
                            await reply(
                                `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                                `  📱 *SEU NÚMERO CONFIGURADO* ⚡\n` +
                                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                `📲 *Número Receptor Fixo:* *${receptorFixo}*\n\n` +
                                `📱 *Número(s) Pagador(es) Vinculado(s):*\n${linhasPagadores}\n\n` +
                                `🚀 Sempre que pagar por *qualquer um* desses números, os megas cairão automaticamente em *${receptorFixo}* sem precisar de enviar comprovativo!\n\n` +
                                `💡 Para desativar e voltar ao modo manual, envie: *.desconfigurar*`
                            );
                        } else {
                            await reply(gerarGuiaConfigurarNumero(senderNumber));
                        }
                        continue;
                    }

                    // ── 1.5 CONSULTA DE STATUS DE COMPRAS & FIDELIDADE VIP ──
                    const cmdWords = cleanCmd.split(/\s+/);
                    const ehConsultaCompras = ['minhascompras', 'compras', 'meustatus', 'vip', 'statusvip'].includes(cmdWords[0]);
                    if (ehConsultaCompras) {
                        let targetPhone = null;

                        // 1. Se o cliente indicou um número explícito (.compras 841234567)
                        if (cmdWords.length > 1) {
                            const spec = customerServices.normalizarTelefone(cmdWords[1]);
                            if (spec && spec.length === 9) targetPhone = spec;
                        }

                        // 2. Se o remetente for Master Kelven e não passou outro número
                        if (!targetPhone && senderIsMaster) {
                            targetPhone = '856250039';
                        }

                        // 3. Se tiver LID mapeado previamente para número de telefone
                        if (!targetPhone && rawLidClean && lidToPhoneMap.has(rawLidClean)) {
                            const mapped = lidToPhoneMap.get(rawLidClean);
                            const norm = customerServices.normalizarTelefone(mapped);
                            if (norm && norm.length === 9) targetPhone = norm;
                        }

                        // 4. Se o senderNumber for um telefone válido de Moçambique
                        if (!targetPhone) {
                            const norm = customerServices.normalizarTelefone(senderNumber);
                            if (norm && norm.length === 9) targetPhone = norm;
                        }

                        // 5. Se ainda for anônimo (ex: participante de grupo com LID oculto pelo WhatsApp)
                        if (!targetPhone || targetPhone.length !== 9) {
                            await reply(
                                `⚠️ *NÚMERO NÃO IDENTIFICADO NO GRUPO*\n` +
                                `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                `Devido à privacidade do WhatsApp, o seu número está oculto neste grupo.\n\n` +
                                `👉 *Para consultar as suas compras, envie:*\n` +
                                `*.compras <seu_número>*\n` +
                                `_Exemplo:_ *.compras 841234567*\n\n` +
                                `💡 _Ou envie *.compras* em privado com este bot!_ 📲`
                            );
                            continue;
                        }

                        // Buscar compras de forma garantida (memória -> Firestore client_loyalty -> Firestore orders)
                        const info = await customerServices.obterComprasCliente(targetPhone);
                        const total = info.totalCompras || 0;
                        const teto = customerServices.calcularTetoTxeneco(total);
                        const divida = customerServices.getClienteDivida(targetPhone);
                        const divMb = divida ? (divida.activeDebtMb || 0) : 0;
                        const dispMb = Math.max(0, teto - divMb);
                        const tetoF = teto >= 1024 ? `${(teto / 1024).toFixed(1)}GB` : `${teto}MB`;
                        const dispF = dispMb >= 1024 ? `${(dispMb / 1024).toFixed(1)}GB` : `${dispMb}MB`;

                        let statusNivel = '';
                        let dicaProgresso = '';

                        if (total < 101) {
                            const faltam = 101 - total;
                            statusNivel = '🥉 *Cliente Regular*';
                            dicaProgresso = `🎯 *Faltam apenas ${faltam} compras* para você desbloquear o *Status VIP* e ter direito a *até 2.0 GB de Txeneco (crédito)* sempre que precisar!`;
                        } else if (total < 500) {
                            const faltam500 = 500 - total;
                            statusNivel = '🌟 *CLIENTE VIP (Nível 1)*';
                            dicaProgresso = `🔓 *Txeneco Liberado:* até *${tetoF}* (Disponível agora: *${dispF}*)\n` +
                                `🎯 *Faltam ${faltam500} compras* para subir para o *Nível Mestre VIP (4.0 GB)*!`;
                        } else {
                            statusNivel = '👑 *MESTRE VIP (Nível Máximo)*';
                            dicaProgresso = `🔓 *Txeneco Máximo Liberado:* até *${tetoF}* (Disponível agora: *${dispF}*)`;
                        }

                        addLog(`🛒 [.compras] Solicitante: ${senderNumber} | Destino: ${targetPhone} | Total: ${total}`);

                        await reply(
                            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                            `  📊 *SEU HISTÓRICO DE COMPRAS* 🏆\n` +
                            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                            `📱 *Cliente:* *${targetPhone}*\n` +
                            `🏷️ *Nível Atual:* ${statusNivel}\n` +
                            `🛒 *Total de Compras:* *${total} compras*\n\n` +
                            dicaProgresso + `\n\n` +
                            (total >= 101 ? `💡 *Para pedir internet a crédito:*\n👉 *.txenecar <quantidade> <número>*\n\n` : '') +
                            `🙏 _Obrigado pela preferência e confiança diária na Axion!_ 🌐✨`
                        );
                        continue;
                    }

                    // ── 1.4 COMANDOS DE BÔNUS (ADMIN MASTER & CLIENTE) ──
                    const ehCmdDarBonus = cleanCmd.startsWith('darbonus') || cleanCmd.startsWith('addbonus');
                    if (ehCmdDarBonus) {
                        if (!senderIsMaster) {
                            await reply('🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.');
                            continue;
                        }
                        const rawBody = text.replace(/^[.!/#]?(darbonus|addbonus)\s*/i, '').trim();
                        const parts = rawBody.split(/\s+/);
                        if (parts.length < 2) {
                            await reply('💡 Uso correto: *.darbonus <número_cliente> <quantidade_mb_ou_gb>*\nExemplo: *.darbonus 841234567 1000* ou *.darbonus 841234567 1gb*');
                            continue;
                        }
                        const targetTel = extrairNumeroDestino(parts[0]) || parts[0];
                        let rawQtd = parts[1];
                        let mbNum = 0;
                        if (/gb|g$/i.test(rawQtd)) {
                            mbNum = Math.round(parseFloat(rawQtd.replace(/,/g, '.').replace(/[^\d.]/g, '')) * 1024);
                        } else if (/mb|m$/i.test(rawQtd)) {
                            mbNum = Math.round(parseFloat(rawQtd.replace(/,/g, '.').replace(/[^\d.]/g, '')));
                        } else {
                            const val = parseFloat(rawQtd.replace(/,/g, '.'));
                            mbNum = val <= 10 ? Math.round(val * 1024) : Math.round(val);
                        }

                        const resBonus = customerServices.atribuirBonusAdmin(targetTel, mbNum, senderNumber);
                        await reply(resBonus.mensagemAdmin);

                        try {
                            const clientJid = `258${targetTel.slice(-9)}@s.whatsapp.net`;
                            await sock.sendMessage(clientJid, { text: resBonus.mensagemCliente });
                        } catch (_) { }
                        continue;
                    }

                    const ehCmdConsultarBonus = cleanCmd.startsWith('consultarbonus') || cleanCmd.startsWith('verbonus');
                    if (ehCmdConsultarBonus) {
                        if (!senderIsMaster) {
                            await reply('🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.');
                            continue;
                        }
                        const rawBody = text.replace(/^[.!/#]?(consultarbonus|verbonus)\s*/i, '').trim();
                        const targetTel = extrairNumeroDestino(rawBody) || rawBody;
                        const saldoMb = customerServices.consultarBonus(targetTel);
                        const sldF = saldoMb >= 1024 ? `${(saldoMb / 1024).toFixed(1)}GB (${saldoMb}MB)` : `${saldoMb}MB`;
                        await reply(`🎁 *SALDO DE BÔNUS DO CLIENTE ${targetTel}:* *${sldF}*`);
                        continue;
                    }

                    const ehCmdMeuBonus = cleanCmd === 'meubonus' || cleanCmd === 'bonus';
                    if (ehCmdMeuBonus) {
                        const saldoMb = customerServices.consultarBonus(senderNumber);
                        if (saldoMb <= 0) {
                            await reply(
                                `🎁 *SALDO DE BÔNUS axion*\n━━━━━━━━━━━━━━━━━━\n` +
                                `Você não possui saldo de bônus acumulado no momento.\n` +
                                `Fique atento às nossas promoções e sorteios no grupo!`
                            );
                        } else {
                            const sldF = saldoMb >= 1024 ? `${(saldoMb / 1024).toFixed(1)}GB (${saldoMb}MB)` : `${saldoMb}MB`;
                            await reply(
                                `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                                `  🎁 *SEU SALDO DE BÔNUS axion* 🎁\n` +
                                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                `💾 *Saldo Disponível:* *${sldF}*\n\n` +
                                `💡 *Como Sacar:*\n` +
                                `Você pode sacar quando quiser para qualquer número usando:\n` +
                                `👉 *.sacarbonus <quantidade> [número]*\n` +
                                `_Exemplo: .sacarbonus 1gb_ ou _.sacarbonus 500mb 841234567_`
                            );
                        }
                        continue;
                    }

                    const ehCmdSacarBonus = cleanCmd.startsWith('sacarbonus') || cleanCmd.startsWith('resgatarbonus');
                    if (ehCmdSacarBonus) {
                        const rawBody = text.replace(/^[.!/#]?(sacarbonus|resgatarbonus)\s*/i, '').trim();
                        const parts = rawBody.split(/\s+/);
                        if (parts.length < 1 || !parts[0]) {
                            await reply('💡 Uso correto: *.sacarbonus <quantidade> [número]*\nExemplo: *.sacarbonus 1gb* ou *.sacarbonus 500mb 841234567*');
                            continue;
                        }
                        let rawQtd = parts[0];
                        let mbNum = 0;
                        if (/gb|g$/i.test(rawQtd)) {
                            mbNum = Math.round(parseFloat(rawQtd.replace(/,/g, '.').replace(/[^\d.]/g, '')) * 1024);
                        } else if (/mb|m$/i.test(rawQtd)) {
                            mbNum = Math.round(parseFloat(rawQtd.replace(/,/g, '.').replace(/[^\d.]/g, '')));
                        } else {
                            const val = parseFloat(rawQtd.replace(/,/g, '.'));
                            mbNum = val <= 10 ? Math.round(val * 1024) : Math.round(val);
                        }

                        const rawDest = parts[1] || (parts[2] ? parts[2] : null);
                        const destNum = rawDest ? (extrairNumeroDestino(rawDest) || parts[1]) : senderNumber;

                        const resSacar = await customerServices.sacarBonus({
                            senderPhone: senderNumber,
                            mbSolicitado: mbNum,
                            numDestino: destNum,
                            jid
                        });
                        await reply(resSacar.mensagem);
                        continue;
                    }

                    // ── 2A. COMANDO .limpartabela (REMOVER CATEGORIA DA TABELA) ──
                    if (/^[.!/]limpartabela\b/i.test(cleanText)) {
                        if (!senderIsMaster) {
                            await reply('🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.');
                            continue;
                        }
                        const arg = cleanText.replace(/^[.!/]limpartabela\s*/i, '').trim().toLowerCase();
                        let cat = '';
                        if (/diar|diár|24/.test(arg)) cat = '24hrs';
                        else if (/seman/.test(arg)) cat = 'semanal';
                        else if (/mens/.test(arg)) cat = 'mensal';
                        else if (/ilimit|top/.test(arg)) cat = 'ilimitado';
                        else if (/sald/.test(arg)) cat = 'saldo';

                        if (!cat) {
                            await reply('💡 *Uso:* `.limpartabela [24hrs | semanal | mensal | ilimitado | saldo]`\n_Exemplo:_ `.limpartabela semanal`');
                            continue;
                        }

                        if (jid.endsWith('@g.us') && DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[jid]?.TABELAS) {
                            DYN_CFG.TABELAS_GRUPO[jid].TABELAS[cat] = {};
                            salvarBotConfig();
                            await reply(`🧹 Categoria *${cat}* removida da tabela exclusiva deste grupo!`);
                        } else {
                            if (!DYN_CFG.TABELAS) DYN_CFG.TABELAS = {};
                            DYN_CFG.TABELAS[cat] = {};
                            salvarBotConfig();
                            await reply(`🧹 Categoria *${cat}* removida da tabela geral! Os pacotes dessa categoria não serão mais exibidos nem vendidos até você adicioná-los novamente com \`.addtabela\`.`);
                        }
                        continue;
                    }

                    // ── 2. COMANDO .addtabela e .addtabelagrupo (ADMIN MASTER) ──
                    const ehCmdAddTabela = cleanText.startsWith('.addtabela') || cleanText.startsWith('!addtabela') ||
                        cleanText.startsWith('.addtabelagrupo') || cleanText.startsWith('!addtabelagrupo');
                    if (ehCmdAddTabela) {
                        if (!senderIsMaster) {
                            await reply('🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.');
                            continue;
                        }

                        const isExplicitGrupo = cleanText.startsWith('.addtabelagrupo') || cleanText.startsWith('!addtabelagrupo');
                        let body = text.replace(/^[.!](addtabelagrupo|addtabela)\s*/i, '').trim();

                        // Determinar se o destino é um grupo específico ou geral
                        let targetGrupoJid = null;
                        if (isExplicitGrupo && jid.endsWith('@g.us')) {
                            targetGrupoJid = jid;
                        } else if (jid.endsWith('@g.us')) {
                            if (/^geral\b/i.test(body)) {
                                targetGrupoJid = null;
                                body = body.replace(/^geral\s*/i, '').trim();
                            } else if (/^grupo\b/i.test(body)) {
                                targetGrupoJid = jid;
                                body = body.replace(/^grupo\s*/i, '').trim();
                            } else {
                                // Se enviado dentro do grupo sem dizer "geral", define para este grupo
                                targetGrupoJid = jid;
                            }
                        }

                        if (/DI[AÁ]R|2\s*DIAS?|3\s*DIAS?|DOIS\s*DIAS?|TR[EÊ]S\s*DIAS?|SEMAN|MENS|ILIMIT|TUDO\s*TOP|SALDO|RENOV|FASEAD|GB|MB/i.test(body) && (body.includes('\n') || body.length > 18)) {
                            const res = processarAddTabelaCompleta(body, targetGrupoJid);
                            await reply(res);
                            continue;
                        }

                        const parts = body.split(/\s+/);
                        if (parts.length >= 4) {
                            const catAliasMap = {
                                diario: '24hrs', '24h': '24hrs', '24hrs': '24hrs',
                                doisdias: '2dias', '2dias': '2dias',
                                tresdias: '3dias', '3dias': '3dias', '72h': '3dias',
                                semanal: 'semanal', mensal: 'mensal', ilimitado: 'ilimitado',
                                renovavel: 'renovavel', faseado: 'faseado', estudantes: 'estudantes', saldo: 'saldo'
                            };
                            const rawCat = parts[0].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                            const cat = catAliasMap[rawCat] || rawCat;
                            const preco = String(parts[1]).replace(/\D/g, '');
                            const mb = parseInt(parts[2]);
                            const nome = parts.slice(3).join(' ') || `${mb}MB`;

                            const catsValidas = ['24hrs', '2dias', '3dias', 'semanal', 'mensal', 'ilimitado', 'renovavel', 'faseado', 'estudantes', 'saldo'];
                            if (!catsValidas.includes(cat)) {
                                await reply(`⚠️ Categoria inválida. Use uma de:\n\`24hrs\`, \`2dias\`, \`3dias\`, \`semanal\`, \`mensal\`, \`ilimitado\`, \`renovavel\`, \`faseado\`, \`estudantes\`, \`saldo\``);
                                continue;
                            }

                            if (cat === 'renovavel' || cat === 'faseado') {
                                const diariaMb = cat === 'faseado' ? 1024 : 100;
                                const inicialMb = cat === 'faseado' ? 1024 : mb;
                                const totalMb = cat === 'faseado' ? Math.max(mb, 2048) : (mb + 700);
                                const espObj = { nome, tipo: cat, total: totalMb, inicial: inicialMb, diaria: diariaMb };
                                if (targetGrupoJid) {
                                    if (!DYN_CFG.TABELAS_GRUPO) DYN_CFG.TABELAS_GRUPO = {};
                                    if (!DYN_CFG.TABELAS_GRUPO[targetGrupoJid]) DYN_CFG.TABELAS_GRUPO[targetGrupoJid] = { TABELAS: {} };
                                    if (!DYN_CFG.TABELAS_GRUPO[targetGrupoJid].PLANOS_ESPECIAIS) DYN_CFG.TABELAS_GRUPO[targetGrupoJid].PLANOS_ESPECIAIS = {};
                                    DYN_CFG.TABELAS_GRUPO[targetGrupoJid].PLANOS_ESPECIAIS[preco] = espObj;
                                } else {
                                    if (!DYN_CFG.PLANOS_ESPECIAIS) DYN_CFG.PLANOS_ESPECIAIS = { ...DEFAULT_PLANOS_ESPECIAIS };
                                    DYN_CFG.PLANOS_ESPECIAIS[preco] = espObj;
                                }
                                salvarBotConfig();
                                await reply(`✅ *Plano ${cat.toUpperCase()} adicionado!*\n💰 Preço: *${preco} MT* | 🏷️ *${nome}*`);
                                continue;
                            }

                            const pkgEntry = {
                                quantidade: mb,
                                nome,
                                quantidade_mb: mb,
                                periodo: cat,
                                tipo: cat
                            };
                            if (cat === '2dias' || cat === '3dias') {
                                pkgEntry.inicial = mb;
                                pkgEntry.diaria = 100;
                                pkgEntry.total = mb + (cat === '2dias' ? 100 : 200);
                            }

                            if (targetGrupoJid) {
                                if (!DYN_CFG.TABELAS_GRUPO) DYN_CFG.TABELAS_GRUPO = {};
                                if (!DYN_CFG.TABELAS_GRUPO[targetGrupoJid]) DYN_CFG.TABELAS_GRUPO[targetGrupoJid] = { TABELAS: {} };
                                if (!DYN_CFG.TABELAS_GRUPO[targetGrupoJid].TABELAS) DYN_CFG.TABELAS_GRUPO[targetGrupoJid].TABELAS = {};
                                if (!DYN_CFG.TABELAS_GRUPO[targetGrupoJid].TABELAS[cat]) DYN_CFG.TABELAS_GRUPO[targetGrupoJid].TABELAS[cat] = {};

                                DYN_CFG.TABELAS_GRUPO[targetGrupoJid].TABELAS[cat][preco] = pkgEntry;
                                salvarBotConfig();
                                await reply(`✅ *Pacote Adicionado EXCLUSIVAMENTE a este Grupo!* 👥\n\n📂 Categoria: *${cat}*\n💰 Preço: *${preco} MT*\n📦 Megas: *${mb} MB*\n🏷️ Nome: *${nome}*`);
                                continue;
                            } else {
                                if (!DYN_CFG.TABELAS[cat]) DYN_CFG.TABELAS[cat] = {};
                                DYN_CFG.TABELAS[cat][preco] = pkgEntry;
                                salvarBotConfig();
                                await reply(`✅ *Pacote Adicionado na Tabela Geral!* 🌐\n\n📂 Categoria: *${cat}*\n💰 Preço: *${preco} MT*\n📦 Megas: *${mb} MB*\n🏷️ Nome: *${nome}*`);
                                continue;
                            }
                        }

                        await reply(
                            `💡 *USO DO COMANDO .addtabela*\n━━━━━━━━━━━━━━━━━━━\n\n` +
                            `*Tabela Completa (Cole a tabela inteira após o comando):*\n` +
                            `• No grupo: \`.addtabela [tabela]\` ➔ Define tabela deste grupo\n` +
                            `• Geral: \`.addtabela geral [tabela]\` ➔ Define tabela geral do sistema\n\n` +
                            `*Pacote Individual:*\n\`.addtabela [categoria] [preço] [megas] [nome]\`\n` +
                            `_Exemplo:_ \`.addtabela 24hrs 25 1024 1GB 24h\`\n\n` +
                            `*Restaurar Tabela Padrão no Grupo:*\n\`.resetartabela\` (neste grupo)`
                        );
                        continue;
                    }

                    // ── COMANDO .resetartabela / .tabelapadrao (ADMIN MASTER) ──
                    if (['.resetartabela', '!resetartabela', '.tabelapadrao', '!tabelapadrao'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Apenas Admin.'); continue; }
                        if (!jid.endsWith('@g.us')) {
                            let resetou = false;
                            if (DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[jid]) {
                                delete DYN_CFG.TABELAS_GRUPO[jid];
                                resetou = true;
                            }
                            if (DYN_CFG.TABELAS_GRUPO) {
                                for (const k of Object.keys(DYN_CFG.TABELAS_GRUPO)) {
                                    if (!k.endsWith('@g.us')) {
                                        delete DYN_CFG.TABELAS_GRUPO[k];
                                        resetou = true;
                                    }
                                }
                            }
                            if (resetou) {
                                salvarBotConfig();
                                await reply('🔄 *CONFIGURAÇÕES DO PRIVADO RESETADAS!*\n\nOverrides removidos. O chat privado está a usar 100% a *Tabela Geral Padrão*.');
                            } else {
                                await reply('ℹ️ No chat privado, o bot já utiliza diretamente a *Tabela Geral* do sistema.\nPara alterar a tabela geral, envie:\n`.addtabela [tabela]`');
                            }
                            continue;
                        }
                        if (DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[jid]) {
                            delete DYN_CFG.TABELAS_GRUPO[jid];
                            salvarBotConfig();
                            await reply('🔄 *TABELA DO GRUPO RESETADA!*\n\nEste grupo voltou a usar a *Tabela Geral Padrão* do sistema.');
                        } else {
                            await reply('ℹ️ Este grupo já está a usar a Tabela Padrão do sistema.');
                        }
                        continue;
                    }

                    // ── 3. COMANDO .addpagamento (ADMIN MASTER) ───────────────
                    if (cleanText.startsWith('.addpagamento') || cleanText.startsWith('!addpagamento')) {
                        if (!senderIsMaster) {
                            await reply('🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.');
                            continue;
                        }

                        const body = text.replace(/^[.!]addpagamento\s*/i, '').trim();
                        const parts = body.split(/\s+/);

                        if (parts.length >= 3) {
                            const tipo = parts[0].toLowerCase();
                            const num = parts[1].replace(/\D/g, '');
                            const nomeTitular = parts.slice(2).join(' ');

                            if (tipo.includes('mpesa')) {
                                LOCAL_CFG.mpesa_number = num;
                                LOCAL_CFG.mpesa_name = nomeTitular;
                                DYN_CFG.MPESA_NUMBER = num;
                                DYN_CFG.MPESA_NAME = nomeTitular;
                                salvarLocalConfig();
                                salvarBotConfig();
                                await reply(`✅ *M-Pesa Atualizado com Sucesso!*\n\n📱 Número: *${num}*\n👤 Titular: *${nomeTitular}*`);
                                continue;
                            } else if (tipo.includes('emola')) {
                                LOCAL_CFG.emola_number = num;
                                LOCAL_CFG.emola_name = nomeTitular;
                                DYN_CFG.EMOLA_NUMBER = num;
                                DYN_CFG.EMOLA_NAME = nomeTitular;
                                salvarLocalConfig();
                                salvarBotConfig();
                                await reply(`✅ *e-Mola Atualizado com Sucesso!*\n\n📱 Número: *${num}*\n👤 Titular: *${nomeTitular}*`);
                                continue;
                            } else if (tipo.includes('bim')) {
                                LOCAL_CFG.bim_number = num;
                                LOCAL_CFG.bim_name = nomeTitular;
                                DYN_CFG.BIM_NUMBER = num;
                                DYN_CFG.BIM_NAME = nomeTitular;
                                salvarLocalConfig();
                                salvarBotConfig();
                                await reply(`✅ *BIM (Millennium BIM) Atualizado com Sucesso!*\n\n🏦 Conta/NIB: *${num}*\n👤 Titular: *${nomeTitular}*\n\n⚠️ _Nota: Clientes que pagarem via BIM serão instruídos a informar o administrador sobre a transferência._`);
                                continue;
                            }
                        }

                        await reply(`💡 *USO DO COMANDO .addpagamento*\n\`.addpagamento [mpesa/emola/bim] [número/conta] [nome do titular]\``);
                        continue;
                    }

                    // ── 4.2 COMANDO .nome / .setnome (PERSONALIZAR NOME DA LOJA) ──
                    if (cleanText.startsWith('.nome ') || cleanText === '.nome' || cleanText.startsWith('!nome ') || cleanText === '!nome' || cleanText.startsWith('.setnome ') || cleanText === '.setnome' || cleanText.startsWith('/nome ') || cleanText === '/nome' || cleanText.startsWith('.nomeloja ')) {
                        if (!senderIsMaster) {
                            await reply('🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.');
                            continue;
                        }
                        const novoNome = text.replace(/^[.!/](set)?nome(loja)?\s*/i, '').trim();
                        if (novoNome.length < 2) {
                            const atual = getSuporteDetails().sysName;
                            await reply(`🏷️ *NOME ATUAL DA LOJA:* *${atual}*\n\n💡 *Para alterar, envie:*\n\`.nome Nome da Sua Loja\`\n_Exemplo:_ \`.nome Prime Net\``);
                            continue;
                        }
                        LOCAL_CFG.nome_sistema = novoNome;
                        DYN_CFG.NOME_SISTEMA = novoNome;
                        salvarLocalConfig();
                        salvarBotConfig();
                        await reply(`✅ *Nome da Loja Atualizado com Sucesso!*\n\n🏷️ Novo nome: *${novoNome}*\n_Todas as tabelas e mensagens agora usarão *${novoNome}*._`);
                        continue;
                    }

                    // ── 4A. COMANDO .enviarsaldo (ENVIO MANUAL DE SALDO - PORTA 8777) ──
                    if (cleanText.startsWith('.enviarsaldo') || cleanText.startsWith('!enviarsaldo') || cleanText.startsWith('/enviarsaldo')) {
                        if (!senderIsMaster) {
                            await reply(`🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.\n\n📱 _Seu número detectado:_ *${senderNumber}*`);
                            continue;
                        }

                        const body = text.replace(/^[.!/]enviarsaldo\s*/i, '').trim();
                        const parts = body.split(/\s+/);

                        if (parts.length >= 2) {
                            let numDest = '';
                            let valorSaldo = 0;

                            const clean0 = parts[0].replace(/\D/g, '').replace(/^258/, '');
                            const clean1 = parts[1].replace(/\D/g, '').replace(/^258/, '');

                            if (clean0.length === 9 && /^8[234567]/.test(clean0)) {
                                numDest = clean0;
                                valorSaldo = Math.round(parseFloat(parts[1].replace(',', '.')));
                            } else if (clean1.length === 9 && /^8[234567]/.test(clean1)) {
                                valorSaldo = Math.round(parseFloat(parts[0].replace(',', '.')));
                                numDest = clean1;
                            }

                            if (numDest && valorSaldo > 0) {
                                const orderId = 'SALDO-MANUAL-' + Date.now();
                                addLog(`💳 [SALDO MANUAL EXECUTADO] Autor: ${senderNumber} | Destino: ${numDest} | Saldo: ${valorSaldo} MT | Ref: ${orderId}`);
                                await reply(
                                    `💳 *ENVIO MANUAL DE SALDO DISPACHADO!*\n━━━━━━━━━━━━━━━━━━━\n` +
                                    `📱 Destino: *${numDest}*\n` +
                                    `💵 Saldo: *${valorSaldo} MT*\n` +
                                    `👤 Autor: *${senderNumber}*\n` +
                                    `🆔 Ordem: \`${orderId}\`\n\n` +
                                    `⏳ A enviar ordem para a Porta 8777...`
                                );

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
                                        jid,
                                        sender: senderNumber
                                    });
                                }
                                continue;
                            }
                        }

                        await reply(`💡 *Formato:* \`.enviarsaldo [número] [MT]\`\n_Exemplo:_ \`.enviarsaldo 841234567 100\``);
                        continue;
                    }

                    // ── 4. COMANDO .enviar (ENVIO MANUAL DIRETO) ────────────
                    if (cleanText.startsWith('.enviar') || cleanText.startsWith('!enviar') || cleanText.startsWith('/enviar') || cleanText.startsWith('comprar ')) {
                        if (!senderIsMaster) {
                            await reply(`🚫 *ACESSO NEGADO*\n━━━━━━━━━━━━━━━━━━━\n⚠️ Comando restrito ao Administrador Master.\n\n📱 _Seu número detectado:_ *${senderNumber}*`);
                            continue;
                        }

                        const body = text.replace(/^[.!/]enviar\s*/i, '').replace(/^comprar\s*/i, '').trim();
                        const parts = body.split(/\s+/);

                        if (parts.length >= 2) {
                            let numDest = '';
                            let megas = 0;

                            if (parts[0].length >= 9 && /^8[234567]/.test(parts[0])) {
                                numDest = parts[0].replace(/\D/g, '');
                                megas = parseInt(parts[1]);
                            } else if (parts[1].length >= 9 && /^8[234567]/.test(parts[1])) {
                                megas = parseInt(parts[0]);
                                numDest = parts[1].replace(/\D/g, '');
                            }

                            if (numDest && megas > 0) {
                                const orderId = 'MANUAL-' + Date.now();
                                addLog(`👑 [COMANDO MANUAL EXECUTADO] Autor: ${senderNumber} | Destino: ${numDest} | Megas: ${megas}MB | Ref: ${orderId}`);
                                await reply(
                                    `⚡ *ENVIO MANUAL DISPACHADO!*\n━━━━━━━━━━━━━━━━━━━\n` +
                                    `📱 Destino: *${numDest}*\n` +
                                    `📦 Quantidade: *${megas} MB*\n` +
                                    `👤 Autor: *${senderNumber}*\n` +
                                    `🆔 Ordem: \`${orderId}\`\n\n` +
                                    `⏳ A enviar ordem ao celular ativo...`
                                );

                                if (orderDispatchCallback) {
                                    orderDispatchCallback({
                                        orderId,
                                        numero: numDest,
                                        quantidade: megas,
                                        modo: 'diario',
                                        jid,
                                        sender: senderNumber
                                    });
                                }
                                continue;
                            }
                        }

                        await reply(`💡 *Formato:* \`.enviar [número] [MB]\`\n_Exemplo:_ \`.enviar 841234567 1024\``);
                        continue;
                    }

                    // ── 5. PAINEL DE COMANDOS COMPLETO ──────────────────────
                    if (['.comandos', '!comandos', '/comandos', 'comandos', 'ajuda', '/ajuda', '!ajuda'].includes(cleanText)) {
                        await reply(gerarPainelAjudaCompleto());
                        continue;
                    }

                    // ── 5.1 RANKING DO GRUPO (REVENDA) ──────────────────────
                    if (['.ranking', '!ranking', '/ranking', 'ranking'].includes(cleanText)) {
                        if (!isLicenseModeAllowed('fidelidade')) {
                            await reply('🔒 *Fidelidade & Ranking* está disponível nos planos *Ka-Net Fornecedor* e *Ka-Net Ilimitado*.');
                            continue;
                        }
                        let groupTitle = null;
                        if (jid.endsWith('@g.us')) {
                            try {
                                const meta = await sock.groupMetadata(jid);
                                groupTitle = meta && meta.subject ? meta.subject : null;
                            } catch (_) {}
                        }
                        const reqIdent = senderNumber || (rawLidClean ? lidToPhoneMap.get(rawLidClean) : null) || jid;
                        await reply(customerServices.formatarMensagemRanking('revenda', jid, reqIdent, groupTitle));
                        continue;
                    }

                    // ── 6. COMANDOS DE RELATÓRIO E ESTATÍSTICA (ADMIN) ──────
                    if (['!hoje', '!vendas', '.vendas', '/vendas'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const hoje = new Date().toDateString();
                        const vendasHoje = historicoVendas.filter(v => new Date(v.timestamp).toDateString() === hoje);
                        const totalMT = vendasHoje.reduce((acc, v) => acc + v.valor, 0);
                        const totalMB = vendasHoje.reduce((acc, v) => acc + v.mb, 0);

                        await reply(
                            `📊 *RELATÓRIO DE VENDAS DE HOJE*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                            `💰 *Total Faturado:* ${totalMT.toFixed(2)} MT\n` +
                            `📦 *Total de Megas:* ${_fmtSize(totalMB)}\n` +
                            `🧾 *Quantidade de Vendas:* ${vendasHoje.length}\n` +
                            `👥 *Clientes Únicos:* ${new Set(vendasHoje.map(v => v.numero)).size}`
                        );
                        continue;
                    }

                    if (['!amanha', '!relatorio', '.relatorio'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const totalMT = historicoVendas.reduce((acc, v) => acc + v.valor, 0);
                        const totalMB = historicoVendas.reduce((acc, v) => acc + v.mb, 0);

                        await reply(
                            `📈 *RELATÓRIO GERAL ACUMULADO*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                            `💰 *Faturamento Total:* ${totalMT.toFixed(2)} MT\n` +
                            `📦 *Volume de Dados:* ${_fmtSize(totalMB)}\n` +
                            `🧾 *Total de Pedidos:* ${historicoVendas.length}\n` +
                            `👥 *Total de Leads (Clientes):* ${clientesLeads.size}`
                        );
                        continue;
                    }

                    if (cleanText === '.leads') {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        await reply(`👥 *TOTAL DE CLIENTES REGISTADOS:* ${clientesLeads.size} números.`);
                        continue;
                    }

                    // ── 7. MANUTENÇÃO E CONTROLE OPERACIONAL (ADMIN) ────────
                    if (['.validades', '.alugueres', '.licencas', '.validade'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        try {
                            const { getAllLicenses } = require('./licensing/license_manager');
                            const list = getAllLicenses() || [];
                            if (list.length === 0) {
                                await reply('📋 *VALIDADES DE ALUGUER*\n\nNenhuma licença encontrada.');
                                continue;
                            }
                            const now = Date.now();
                            let msgOut = `📋 *VALIDADES DE ALUGUER DE BOT (${list.length})*\n━━━━━━━━━━━━━━━━━━\n`;
                            for (const lic of list) {
                                const exp = lic.expiryDate ? new Date(lic.expiryDate) : null;
                                const daysLeft = exp ? Math.ceil((exp.getTime() - now) / (1000 * 60 * 60 * 24)) : 0;
                                const expStr = exp ? exp.toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' }) : 'N/A';
                                const isAtiva = lic.status === 'active' && daysLeft > 0;
                                const icon = isAtiva ? '🟢' : (lic.status === 'suspended' ? '⏸️' : '🔴');
                                const statusLabel = isAtiva ? 'Ativa' : (lic.status === 'suspended' ? 'Suspensa' : 'Expirada');
                                msgOut += `${icon} *${lic.licenseId}* — *${lic.ownerName || 'Sem nome'}*\n` +
                                    `   • Status: *${statusLabel}*\n` +
                                    `   • Expira em: *${expStr}*\n` +
                                    `   • Restam: *${daysLeft > 0 ? daysLeft + ' dia(s)' : '0 dias (Expirada)'}*\n\n`;
                            }
                            await reply(msgOut.trim());
                        } catch (errLic) {
                            await reply(`❌ Erro ao consultar validades: ${errLic.message}`);
                        }
                        continue;
                    }

                    if (['.manutencao', '.manutenção', '!manutencao'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        modoManutencao = true;
                        DYN_CFG.MODO_MANUTENCAO = true;
                        maintenanceReplyCooldown.clear();
                        salvarBotConfig();
                        await reply('🛑 *Modo de Manutenção ATIVADO.*\nNovas mensagens serão guardadas na fila com aviso automático de manutenção até enviar *.online*.');
                        continue;
                    }

                    if (['.online', '!online'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        modoManutencao = false;
                        DYN_CFG.MODO_MANUTENCAO = false;
                        maintenanceReplyCooldown.clear();
                        salvarBotConfig();

                        const pendentesManut = maintenanceQueue.splice(0, maintenanceQueue.length);
                        await reply(`🟢 *Modo de Manutenção DESATIVADO!*\n📢 A notificar todos os grupos com @all e a processar *${pendentesManut.length}* mensagem(ns) guardada(s)...`);

                        // 1. Informar em todos os grupos de clientes com @all
                        broadcastToGroupsWithAll(
                            `🟢⚡ *SISTEMA DE VOLTA ONLINE!* 📶\n` +
                            `━━━━━━━━━━━━━━━━━━\n` +
                            `✅ Manutenção concluída! Já estamos 100% operacionais e a atender pedidos normalmente.\n\n` +
                            `📲 Podem enviar os vossos pedidos e comprovativos!\n` +
                            `@all`
                        ).catch(e => addLog(`⚠️ [ONLINE @all ERRO]: ${e.message}`));

                        // 2. Processar mensagens que chegaram durante a manutenção
                        if (pendentesManut.length > 0 && sock) {
                            setTimeout(() => {
                                try {
                                    addLog(`🔄 [MANUTENÇÃO -> ONLINE] Reprocessando ${pendentesManut.length} mensagem(ns) da fila...`);
                                    sock.ev.emit('messages.upsert', { messages: pendentesManut, type: 'notify' });
                                } catch (eEmit) {
                                    addLog(`⚠️ [MANUTENÇÃO REPROCESSAR ERRO]: ${eEmit.message}`);
                                }
                            }, 2000);
                        }
                        continue;
                    }

                    if (['.aviso', '.anuncio', '.anúncio', '.comunicado', '.informar', '.todos', '!aviso', '!anuncio'].some(p => cleanText === p || cleanText.startsWith(p + ' '))) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const corpoAviso = text.replace(/^[.!]?(aviso|anuncio|anúncio|comunicado|informar|todos)\s*/i, '').trim();
                        if (!corpoAviso) {
                            await reply('⚠️ Escreva a mensagem que deseja enviar.\n*Exemplo:* `.aviso Voltamos com promoção de 1GB a 23MT!`');
                            continue;
                        }
                        await reply('📢 A enviar comunicado para todos os grupos com menção *@all*...');
                        try {
                            const resB = await broadcastToGroupsWithAll(
                                `📢 *COMUNICADO IMPORTANTE* 📢\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `${corpoAviso}\n\n` +
                                `@all`
                            );
                            await reply(`✅ *Comunicado enviado!* Alcançou *${resB.count}/${resB.total}* grupos com menção *@all*.`);
                        } catch (errB) {
                            await reply(`❌ Erro ao enviar comunicado: ${errB.message}`);
                        }
                        continue;
                    }

                    if (['.fechar', '!fechar', '/fechar'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        if (isGrupo) {
                            try {
                                await sock.groupSettingUpdate(jid, 'announcement');
                                if (!Array.isArray(DYN_CFG.GRUPOS_FECHADOS)) DYN_CFG.GRUPOS_FECHADOS = [];
                                if (!DYN_CFG.GRUPOS_FECHADOS.includes(jid)) DYN_CFG.GRUPOS_FECHADOS.push(jid);
                                salvarBotConfig();
                                await reply('🔒 *Grupo fechado!* Apenas administradores podem enviar mensagens agora.');
                            } catch (eFechar) {
                                await reply(`❌ Erro ao fechar o grupo: ${eFechar.message}\n_Verifique se o bot é Administrador do grupo._`);
                            }
                        } else {
                            modoManutencao = true;
                            DYN_CFG.MODO_MANUTENCAO = true;
                            salvarBotConfig();
                            await reply('🛑 *Modo de Manutenção ATIVADO!*\n\nO sistema não receberá mensagens no privado e informará os clientes para aguardarem. Envie *.abrir* para reativar.');
                        }
                        continue;
                    }

                    if (['.abrir', '!abrir', '/abrir'].includes(cleanText)) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        if (isGrupo) {
                            try {
                                await sock.groupSettingUpdate(jid, 'not_announcement');
                                if (Array.isArray(DYN_CFG.GRUPOS_FECHADOS)) {
                                    DYN_CFG.GRUPOS_FECHADOS = DYN_CFG.GRUPOS_FECHADOS.filter(g => g !== jid);
                                }
                                salvarBotConfig();
                                await reply('🔓 *Grupo aberto!* Todos os membros podem enviar mensagens agora.');
                            } catch (eAbrir) {
                                await reply(`❌ Erro ao abrir o grupo: ${eAbrir.message}\n_Verifique se o bot é Administrador do grupo._`);
                            }
                        } else {
                            modoManutencao = false;
                            DYN_CFG.MODO_MANUTENCAO = false;
                            salvarBotConfig();
                            await reply('🟢 *Modo de Manutenção DESATIVADO!*\n\nRecepção de mensagens no privado retomada normalmente.');
                        }
                        continue;
                    }


                    if (['/status', '!status', '.status', 'status'].includes(cleanText) && senderIsMaster) {
                        await reply(
                            `📊 *STATUS DO SISTEMA AXION CLOUD*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                            `🤖 *Cloud Bot:* Online 24h/7d (Render)\n` +
                            `📱 *WhatsApp:* Conectado (${connectedUser})\n` +
                            `🛑 *Manutenção:* ${modoManutencao ? 'ATIVA' : 'DESATIVADA'}\n` +
                            `👑 *Admins Master:* ${getMasterNumbers().join(', ')}\n` +
                            `🔔 *Grupo Notificações:* \`${getGrupoNotificacoes()}\`\n` +
                            `🚨 *Grupo Erros:* \`${getGrupoErros()}\`\n` +
                            `👥 *Leads Ativos:* ${clientesLeads.size}\n` +
                            `🕐 *Horário do Servidor:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}`
                        );
                        continue;
                    }

                    if (['.celulares', '.portas', '.diagnostico', '.saude', '!celulares', '!diagnostico'].includes(cleanText) && senderIsMaster) {
                        try {
                            const localPort = process.env.PORT || 3000;
                            const [devRes, ordRes] = await Promise.all([
                                fetch(`http://127.0.0.1:${localPort}/api/devices`),
                                fetch(`http://127.0.0.1:${localPort}/api/orders`)
                            ]);
                            const devData = await devRes.json().catch(() => ({}));
                            const ordData = await ordRes.json().catch(() => ({}));
                            const devs = Array.isArray(devData.devices) ? devData.devices : [];
                            const summary = ordData.summary || {};
                            const allOrders = ordData.all_orders || ordData.orders || [];

                            let msg = `📱 *CELULARES & DIAGNÓSTICO DO SISTEMA*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
                            if (devs.length === 0) {
                                msg += `⚠️ *Nenhum celular conectado no momento.*\n\n`;
                            } else {
                                for (const d of devs) {
                                    const onlineIcon = d.online ? '🟢' : '🔴';
                                    const aptoTxt = d.is_apto ? 'Apto' : (d.sem_saldo ? 'Sem Saldo / Limite' : 'Pausado');
                                    const isMt = Number(d.porta) === 8077 || Number(d.porta) === 8777;
                                    const saldoTxt = isMt
                                        ? `${d.saldo_mt !== undefined ? d.saldo_mt : (d.saldo_mb || 0)} MT`
                                        : `${d.saldo_mb || 0} MB (${((d.saldo_mb || 0) / 1024).toFixed(1)} GB)`;
                                    msg += `${onlineIcon} *Porta ${d.porta}* (${d.device_model || 'Android'})\n` +
                                        `   • Operadora: ${d.carrier || 'N/A'}\n` +
                                        `   • Saldo: *${saldoTxt}*\n` +
                                        `   • Estado: *${aptoTxt}*\n`;
                                }
                                msg += `\n`;
                            }

                            const recentErrors = allOrders
                                .filter(o => o.status === 'failed' || o.erro || o.lastError)
                                .slice(0, 3);
                            msg += `📦 *FILA DE PEDIDOS:*\n` +
                                `   • Ativos: *${summary.activos || 0}* | Pendentes: *${summary.pendentes || 0}*\n` +
                                `   • Concluídos: *${summary.concluidos || 0}* | Falhados: *${summary.falhados || 0}*\n`;
                            if (recentErrors.length > 0) {
                                msg += `\n⚠️ *ÚLTIMAS FALHAS:*\n`;
                                for (const e of recentErrors) {
                                    msg += `   • \`${e.id}\`: ${e.erro || e.lastError || e.status}\n`;
                                }
                            }
                            await reply(msg.trim());
                        } catch (errDiag) {
                            await reply(`❌ Erro ao gerar diagnóstico: ${errDiag.message}`);
                        }
                        continue;
                    }

                    if (cleanText === '/limpar' && senderIsMaster) {
                        pendingPayments.clear();
                        transacoesProcessadas.clear();
                        transacoesProcessadasMap.clear();
                        salvarTransacoes();
                        await reply('🧹 *Fila de pagamentos pendentes e registos anti-duplicação limpos com sucesso!*');
                        continue;
                    }

                    // ── GERENCIAMENTO DOS GRUPOS DE NOTIFICAÇÃO E ERROS (ADMIN) ──
                    if (cleanText === '.idgrupo' || cleanText === '!idgrupo') {
                        if (jid.endsWith('@g.us')) {
                            await reply(`📋 *ID DO GRUPO ATUAL:*\n\`${jid}\``);
                        } else {
                            await reply(`ℹ️ Este comando deve ser executado dentro de um grupo.`);
                        }
                        continue;
                    }

                    if (cleanText === '.setnotificacoes' && senderIsMaster) {
                        if (!jid.endsWith('@g.us')) {
                            await reply(`⚠️ Este comando deve ser usado dentro do grupo de notificações.`);
                            continue;
                        }
                        LOCAL_CFG.grupo_notificacoes = jid;
                        DYN_CFG.GRUPO_NOTIFICACOES = jid;
                        salvarLocalConfig();
                        salvarBotConfig();
                        await reply(`✅ *Grupo de Notificações definido com sucesso!*\n\n📋 *ID:* \`${jid}\`\n🔔 Todas as notificações de vendas e recargas ativadas serão enviadas para cá.`);
                        continue;
                    }

                    if (cleanText === '.seterros' && senderIsMaster) {
                        if (!jid.endsWith('@g.us')) {
                            await reply(`⚠️ Este comando deve ser usado dentro do grupo de erros.`);
                            continue;
                        }
                        LOCAL_CFG.grupo_erros = jid;
                        DYN_CFG.GRUPO_ERROS = jid;
                        salvarLocalConfig();
                        salvarBotConfig();
                        await reply(`🚨 *Grupo de Erros definido com sucesso!*\n\n📋 *ID:* \`${jid}\`\n⚠️ Todos os alertas de falhas e problemas serão enviados para cá.`);
                        continue;
                    }

                    if ((cleanText === '.zeraracumulado' || cleanText.startsWith('.zeraracumulado ') || cleanText === '.zerarcarteira' || cleanText.startsWith('.zerarcarteira ')) && senderIsMaster) {
                        const argNum = cleanText.replace(/^\.(zeraracumulado|zerarcarteira)\s*/i, '').replace(/\D/g, '');
                        const quotedPart = msg.message?.extendedTextMessage?.contextInfo?.participant || '';
                        const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0] || '';
                        const targetDigits = argNum
                            || (quotedPart ? String(quotedPart).split('@')[0].replace(/\D/g, '') : '')
                            || (mentioned ? String(mentioned).split('@')[0].replace(/\D/g, '') : '')
                            || (!jid.endsWith('@g.us') ? String(jid).split('@')[0].replace(/\D/g, '') : '');
                        const short9 = targetDigits.length >= 9 ? targetDigits.slice(-9) : targetDigits;
                        let clearedCount = 0;
                        let clearedTotal = 0;
                        for (const [pk, pv] of pendingPayments.entries()) {
                            const pkDigits = String(pk).replace(/\D/g, '');
                            const pSender = String(pv?.senderNumber || pv?.sender || '').replace(/\D/g, '');
                            const pJid = String(pv?.jid || '');
                            const matchChat = (!jid.endsWith('@g.us') && !argNum && !quotedPart && !mentioned && (pJid === jid || pk.includes(jid)));
                            const matchNum = targetDigits && (pk.includes(targetDigits) || pSender.includes(targetDigits) || (short9 && (pkDigits.endsWith(short9) || pSender.endsWith(short9))));
                            if (matchChat || matchNum) {
                                clearedTotal += Number(pv?.valor_total || pv?.valor || 0);
                                pendingPayments.delete(pk);
                                clearedCount++;
                            }
                        }
                        if (clearedCount > 0) {
                            await reply(
                                `✅ *Saldo acumulado zerado com sucesso!*\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `👤 *Alvo:* \`${targetDigits || jid}\`\n` +
                                `💰 *Valor acumulado removido:* *${clearedTotal} MT*\n` +
                                `💳 *Saldo acumulado atual:* *0 MT*`
                            );
                        } else {
                            await reply(`ℹ️ Nenhum saldo acumulado pendente encontrado para \`${targetDigits || jid}\` (já está em *0 MT*).`);
                        }
                        continue;
                    }

                    if (cleanText === '.grupos' && senderIsMaster) {
                        await reply(
                            `📋 *GRUPOS CONFIGURADOS NO SISTEMA*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                            `🔔 *Notificações:* \`${getGrupoNotificacoes() || 'Não configurado'}\`\n` +
                            `🚨 *Erros:* \`${getGrupoErros() || 'Não configurado'}\`\n\n` +
                            `💡 *Como alterar:*\n` +
                            `• Entre no grupo e envie *.setnotificacoes*\n` +
                            `• Entre no grupo e envie *.seterros*`
                        );
                        continue;
                    }

                    // ── CONTROLE FINANCEIRO: PREÇO DE COMPRA DO GB (ADMIN MASTER) ──
                    if ((cleanText === '.custogb' || cleanText.startsWith('.custogb ')) && senderIsMaster) {
                        const partes = cleanText.split(/\s+/);
                        if (partes.length > 1) {
                            const novoCusto = parseFloat(partes[1].replace(',', '.'));
                            if (!isNaN(novoCusto) && novoCusto > 0) {
                                DYN_CFG.CUSTO_GB_MT = novoCusto;
                                salvarBotConfig();
                                await reply(
                                    `🏷️ *PREÇO DE COMPRA DO GB ATUALIZADO!*\n` +
                                    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                    `💰 *Novo Custo de Compra:* *${novoCusto.toFixed(2)} MT / GB*\n` +
                                    `📉 *Custo por MB:* *${(novoCusto / 1024).toFixed(4)} MT / MB*\n\n` +
                                    `✅ Salvo na nuvem e ativo no Calculador Inteligente e no Relatório de Lucro!`
                                );
                            } else {
                                await reply(`⚠️ Valor inválido. Exemplo de uso: *.custogb 20*`);
                            }
                        } else {
                            const atual = Number(DYN_CFG.CUSTO_GB_MT) || 20;
                            await reply(
                                `🏷️ *CUSTO DE COMPRA ATUAL DO GB:*\n` +
                                `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                `💰 *${atual.toFixed(2)} MT / GB* (${(atual / 1024).toFixed(4)} MT / MB)\n\n` +
                                `💡 Para alterar, envie: *.custogb [valor]* (ex: *.custogb 22*)`
                            );
                        }
                        continue;
                    }

                    // ── RELATÓRIO DE LUCRO LÍQUIDO REAL POR PERÍODO (ADMIN MASTER) ──
                    if ((cleanText === '.lucro' || cleanText.startsWith('.lucro ')) && senderIsMaster) {
                        const param = cleanText.replace('.lucro', '').trim().toLowerCase() || 'hoje';
                        const now = new Date();
                        let startDate = new Date();
                        let tituloPeriodo = 'HOJE';

                        if (param === 'hoje' || param === 'today' || param === 'diario') {
                            const todayStr = now.toLocaleDateString('sv-SE', { timeZone: 'Africa/Maputo' });
                            startDate = new Date(todayStr + 'T00:00:00+02:00');
                            tituloPeriodo = `HOJE (${now.toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' })})`;
                        } else if (param === 'semana' || param === 'week' || param === 'semanal') {
                            startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
                            tituloPeriodo = 'ÚLTIMOS 7 DIAS';
                        } else if (param === 'mes' || param === 'month' || param === 'mensal') {
                            startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
                            tituloPeriodo = 'ÚLTIMOS 30 DIAS';
                        } else {
                            startDate = new Date(0);
                            tituloPeriodo = 'HISTÓRICO COMPLETO';
                        }

                        const startMs = startDate.getTime();
                        const custoGb = Number(DYN_CFG.CUSTO_GB_MT) || 20;

                        const mapOrders = new Map();

                        // 1. Vendas locais
                        historicoVendas.forEach(v => {
                            const ts = v.timestamp ? new Date(v.timestamp).getTime() : 0;
                            if (ts >= startMs) {
                                mapOrders.set(v.orderId || `${v.timestamp}-${v.numero}`, {
                                    valor: Number(v.valor) || 0,
                                    mb: Number(v.mb) || 0
                                });
                            }
                        });

                        // 2. Vendas do Firestore se disponível
                        if (firestoreDbInstance) {
                            try {
                                const snap = await firestoreDbInstance.collection('orders').orderBy('createdAt', 'desc').limit(300).get();
                                snap.docs.forEach(doc => {
                                    const d = doc.data();
                                    const id = d.orderId || d.id || doc.id;
                                    const t = d.completedAt || d.createdAt ? new Date(d.completedAt || d.createdAt).getTime() : 0;
                                    if (t >= startMs && (d.status === 'completed' || d.success === true)) {
                                        mapOrders.set(id, {
                                            valor: Number(d.valor || d.valor_pago || 0),
                                            mb: Number(d.quantidade || 0)
                                        });
                                    }
                                });
                            } catch (_) {
                                console.warn('⚠️ [FIRESTORE] Erro ao buscar vendas do dia para relatório:', _.message);
                            }
                        }

                        let faturamentoBruto = 0;
                        let totalMegas = 0;
                        mapOrders.forEach(o => {
                            faturamentoBruto += o.valor;
                            totalMegas += o.mb;
                        });

                        // Breakdown de confirmações operadora
                        let mpesaTotal = 0;
                        let emolaTotal = 0;
                        smsPaymentsMap.forEach(p => {
                            const ts = p.processedAt || p.timestamp ? new Date(p.processedAt || p.timestamp).getTime() : 0;
                            if (ts >= startMs) {
                                const val = Number(p.valor) || 0;
                                const isEmola = (p.metodo === 'emola' || /^(ID|PP26)/i.test(p.txn_id || ''));
                                if (isEmola) emolaTotal += val;
                                else mpesaTotal += val;
                            }
                        });

                        const volumeGb = totalMegas / 1024;
                        const custoTotalDados = volumeGb * custoGb;
                        const lucroLiquido = faturamentoBruto - custoTotalDados;
                        const margemPct = faturamentoBruto > 0 ? (lucroLiquido / faturamentoBruto) * 100 : 0;

                        await reply(
                            `📊 *RELATÓRIO FINANCEIRO & LUCRO REAL*\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                            `📅 *Período:* ${tituloPeriodo}\n\n` +
                            `💰 *Faturamento Bruto:* *${faturamentoBruto.toFixed(2)} MT*\n` +
                            `📦 *Volume Vendido:* *${volumeGb.toFixed(2)} GB* (${totalMegas.toLocaleString()} MB)\n` +
                            `🔢 *Pedidos Concluídos:* *${mapOrders.size}*\n\n` +
                            `🏷️ *Custo de Compra:* *${custoGb.toFixed(2)} MT / GB*\n` +
                            `📉 *Custo dos Dados:* *${custoTotalDados.toFixed(2)} MT*\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                            `📈 *LUCRO LÍQUIDO:* *${lucroLiquido >= 0 ? '+' : ''}${lucroLiquido.toFixed(2)} MT*\n` +
                            `📊 *Margem de Lucro:* *${margemPct.toFixed(1)}%*\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                            `💳 *Recebido por Operadora:*\n` +
                            `• 🟥 M-Pesa: *${mpesaTotal.toFixed(2)} MT*\n` +
                            `• 🟨 e-Mola: *${emolaTotal.toFixed(2)} MT*\n\n` +
                            `💡 *Comandos disponíveis:*\n` +
                            `• *.lucro hoje* | *.lucro semana* | *.lucro mes*\n` +
                            `• *.custogb [valor]* (para atualizar o preço do GB)`
                        );
                        continue;
                    }

                    // ── 8. BANIMENTOS E SEGURANÇA (ADMIN) ───────────────────
                    if ((cleanText === '.banir' || cleanText.startsWith('.banir ') || cleanText === '!banir' || cleanText.startsWith('!banir ') || cleanText === '/banir' || cleanText.startsWith('/banir ')) && senderIsMaster) {
                        const ctxInfo = msg.message?.extendedTextMessage?.contextInfo
                            || msg.message?.imageMessage?.contextInfo
                            || msg.message?.videoMessage?.contextInfo
                            || msg.message?.documentMessage?.contextInfo
                            || {};
                        const rawTargetJids = new Set();
                        if (ctxInfo.participant) rawTargetJids.add(ctxInfo.participant);
                        for (const mJid of (ctxInfo.mentionedJid || [])) {
                            if (mJid) rawTargetJids.add(mJid);
                        }

                        const extracted = await securityDb.extractTargetsFromMessage(
                            msg,
                            text,
                            sock,
                            isGrupo ? jid : null,
                            (lid) => lidToPhoneMap.get(lid) || ''
                        );
                        const inlineList = extracted.numbers;
                        const numArg = inlineList.length === 1 ? inlineList[0] : '';
                        const targetNums = new Set();
                        for (const n of inlineList) {
                            targetNums.add(n);
                            if (n.length === 9) targetNums.add(`258${n}`);
                        }

                        if (rawTargetJids.size === 0 && targetNums.size === 0) {
                            await reply('⚠️ Use *.banir 84xxxxxxx*, *.banir @mencao* ou responda a uma mensagem com *.banir*.');
                            continue;
                        }

                        const jidsToRemove = new Set();
                        for (const rJid of rawTargetJids) {
                            jidsToRemove.add(rJid);
                            const digits = String(rJid).split('@')[0].split(':')[0].replace(/\D/g, '');
                            if (digits) targetNums.add(digits);
                            if (String(rJid).endsWith('@lid')) {
                                try {
                                    const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(rJid);
                                    if (pn) {
                                        const pnDigits = String(pn).split('@')[0].split(':')[0].replace(/\D/g, '');
                                        if (pnDigits) targetNums.add(pnDigits);
                                    }
                                } catch (_) {}
                            }
                        }

                        let removedCount = 0;
                        let removeError = null;
                        if (isGrupo) {
                            try {
                                const meta = await sock.groupMetadata(jid);
                                const participants = meta.participants || [];
                                for (const p of participants) {
                                    const pId = p.id;
                                    const pDigits = String(pId || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                                    const pPhone = String(p.phoneNumber || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                                    let matched = false;
                                    for (const t of targetNums) {
                                        const t9 = t.length >= 9 ? t.slice(-9) : t;
                                        if ((pDigits && (pDigits === t || (t9.length === 9 && pDigits.endsWith(t9)))) ||
                                            (pPhone && (pPhone === t || (t9.length === 9 && pPhone.endsWith(t9))))) {
                                            matched = true;
                                            break;
                                        }
                                    }
                                    if (matched) jidsToRemove.add(pId);
                                }
                                if (jidsToRemove.size === 0 && numArg.length >= 9) {
                                    const full258 = numArg.startsWith('258') ? numArg : `258${numArg.slice(-9)}`;
                                    jidsToRemove.add(`${full258}@s.whatsapp.net`);
                                }
                                if (jidsToRemove.size > 0) {
                                    await sock.groupParticipantsUpdate(jid, Array.from(jidsToRemove), 'remove');
                                    removedCount = jidsToRemove.size;
                                }
                            } catch (eRem) {
                                removeError = eRem.message;
                            }
                        }

                        for (const n of targetNums) {
                            if (n.length >= 9) {
                                banidosSet.add(n);
                                securityDb.addNumber('banidos', n);
                            }
                        }

                        const labelAlvo = numArg ? numArg : Array.from(jidsToRemove).map(x => String(x).split('@')[0]).join(', ');
                        if (isGrupo) {
                            if (removeError) {
                                await reply(`⚠️ Número(s) *${labelAlvo}* adicionado(s) aos banidos, mas falhou ao remover do grupo: ${removeError}\n_Verifique se o bot é Administrador do grupo._`);
                            } else {
                                await reply(`🚫 *${labelAlvo}* removido do grupo imediatamente (${removedCount}) e banido do sistema!`);
                            }
                        } else {
                            await reply(`🚫 Número *${labelAlvo}* foi banido do sistema.`);
                        }
                        continue;
                    }

                    if (cleanText.startsWith('.desbanir ') && senderIsMaster) {
                        const extracted = await securityDb.extractTargetsFromMessage(
                            msg, text, sock, isGrupo ? jid : null, (lid) => lidToPhoneMap.get(lid) || ''
                        );
                        if (extracted.numbers.length === 0) {
                            await reply('⚠️ Use *.desbanir 84xxxxxxx* ou *.desbanir @pessoa* (aceita vários).');
                            continue;
                        }
                        extracted.numbers.forEach(n => {
                            banidosSet.delete(n);
                            securityDb.removeNumber('banidos', n);
                        });
                        await reply(`✅ *${extracted.numbers.length}* número(s) desbanido(s) do sistema geral: ${extracted.numbers.join(', ')}`);
                        continue;
                    }

                    if (cleanText === '.banidos' && senderIsMaster) {
                        const lista = securityDb.getLists().banidos;
                        await reply(`🚫 *NÚMEROS BANIDOS (GERAL - ${lista.length}):*\n${lista.length > 0 ? lista.join(', ') : 'Nenhum'}`);
                        continue;
                    }

                    // ── 8.1 GESTÃO ANTICONCORRÊNCIA GLOBAL (REVENDA + FORNECIMENTO) ──
                    if (cleanText === '.blacklist' || cleanText === '.concorrentes' || cleanText === '.blacklist ver' || cleanText === '.concorrentesforn') {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const lists = securityDb.getLists();
                        await reply(`🛡️ *BANCO DE DADOS GLOBAL DE SEGURANÇA KA-NET*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                                    `🚫 *Banidos Gerais:* ${lists.banidos.length} número(s)\n` +
                                    `⚔️ *Concorrentes Revenda:* ${lists.concorrentes_revenda.length} número(s)\n` +
                                    `🏭 *Concorrentes Fornecimento:* ${lists.concorrentes_fornecimento.length} número(s)\n\n` +
                                    `💡 *Comandos disponíveis:*\n` +
                                    `• *.addconcorrente <números>* ➔ Anticoncorrência Revenda\n` +
                                    `• *.addconcorrenteforn <números>* ➔ Anticoncorrência Fornecimento\n` +
                                    `• *.blacklist del <número>* ➔ Remover das listas\n` +
                                    `• *.verificarconcorrentes* / *.expulsarconcorrentes* ➔ Verifica e remove concorrentes/banidos do grupo!`);
                        continue;
                    }

                    if (cleanText.startsWith('.addconcorrenteforn ') || cleanText.startsWith('.blacklist forn add ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const extracted = await securityDb.extractTargetsFromMessage(
                            msg, text, sock, isGrupo ? jid : null, (lid) => lidToPhoneMap.get(lid) || ''
                        );
                        if (extracted.numbers.length === 0) {
                            await reply('⚠️ Nenhum número ou menção detetada. Ex: *.addconcorrenteforn @pessoa 841234567*');
                            continue;
                        }
                        extracted.numbers.forEach(n => securityDb.addNumber('concorrentes_fornecimento', n));
                        await reply(`✅ *${extracted.numbers.length}* número(s) adicionado(s) à *Anticoncorrência Fornecimento*: ${extracted.numbers.join(', ')}`);
                        continue;
                    }

                    if (cleanText.startsWith('.addconcorrente ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const extracted = await securityDb.extractTargetsFromMessage(
                            msg, text, sock, isGrupo ? jid : null, (lid) => lidToPhoneMap.get(lid) || ''
                        );
                        if (extracted.numbers.length === 0) {
                            await reply('⚠️ Nenhum número ou menção detetada. Ex: *.addconcorrente @pessoa 841234567 859876543*');
                            continue;
                        }
                        extracted.numbers.forEach(n => securityDb.addNumber('concorrentes_revenda', n));
                        await reply(`✅ *${extracted.numbers.length}* número(s) adicionado(s) à *Anticoncorrência Revenda*: ${extracted.numbers.join(', ')}`);
                        continue;
                    }

                    if (cleanText.startsWith('.blacklist add ') || cleanText.startsWith('.concorrente add ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const extracted = await securityDb.extractTargetsFromMessage(
                            msg, text, sock, isGrupo ? jid : null, (lid) => lidToPhoneMap.get(lid) || ''
                        );
                        if (extracted.numbers.length === 0) {
                            await reply('⚠️ Nenhum número ou menção detetada. Exemplo: *.blacklist add @pessoa 841234567 859876543*');
                            continue;
                        }
                        let count = 0;
                        extracted.numbers.forEach(n => {
                            if (securityDb.addNumber('concorrentes_revenda', n)) count++;
                        });
                        await reply(`✅ Adicionados *${extracted.numbers.length}* número(s) à Blacklist (${count} novos)!`);
                        continue;
                    }

                    if (cleanText.startsWith('.blacklist del ') || cleanText.startsWith('.concorrente del ') || cleanText.startsWith('.remconcorrente ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const extracted = await securityDb.extractTargetsFromMessage(
                            msg, text, sock, isGrupo ? jid : null, (lid) => lidToPhoneMap.get(lid) || ''
                        );
                        if (extracted.numbers.length === 0) {
                            await reply('⚠️ Indique números ou @menções para remover.');
                            continue;
                        }
                        let remCount = 0;
                        extracted.numbers.forEach(n => { if (securityDb.removeNumber('all', n)) remCount++; });
                        await reply(remCount > 0
                            ? `✅ *${remCount}* número(s) removido(s) das listas globais: ${extracted.numbers.join(', ')}`
                            : `ℹ️ Nenhum dos números indicados constava nas listas.`);
                        continue;
                    }

                    // ── 8.1.1 COMANDOS DE EXTRAÇÃO ESPIÃ (.ext grupos, .ext 1, .ext extrair) NO BOT PRINCIPAL ──
                    if (cleanText === '.ext grupos' || cleanText === '.gruposconcorrencia' || cleanText === '.ext' || cleanText === '.extgrupos') {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        try {
                            const anti = require('./baileys_anticoncorrencia');
                            const grupos = await anti.listarGruposDisponiveis();
                            if (!grupos || grupos.length === 0) {
                                await reply('ℹ️ Nenhum grupo encontrado na sessão espiã. Verifique se o WhatsApp Espião está conectado em /qr e inserido nos grupos rivais.');
                                continue;
                            }
                            let out = '🕵️ *GRUPOS ENCONTRADOS PARA EXTRAÇÃO (' + grupos.length + '):*\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
                            grupos.forEach((g) => {
                                out += '*' + g.indice + '.* ' + g.subject + '\n';
                                out += '   👥 Membros: ' + g.size + ' | ID: `' + g.id + '`\n\n';
                            });
                            out += '💡 *Para extrair os membros, envie:*\n*.ext extrair <número do grupo>*\n_Exemplo:_ *.ext extrair 1* (ou *.ext 1*)';
                            await reply(out);
                        } catch (eExt) {
                            await reply('❌ Erro ao consultar grupos da sessão espiã: ' + eExt.message);
                        }
                        continue;
                    }

                    const isExtCmdMain = 
                        cleanText.startsWith('.ext extrair ') || 
                        cleanText.startsWith('.extrair ') ||
                        /^[.!/]?ext\s+\d+/i.test(cleanText) ||
                        /^[.!/]?extrair\s+\d+/i.test(cleanText) ||
                        /^[.!/]?ext\s+grupo\s+\d+/i.test(cleanText);

                    if (isExtCmdMain) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const param = text.replace(/^[.!/]?(ext extrair|extrair|ext grupo|ext)\s+/i, '').trim();
                        if (!param) {
                            await reply('⚠️ Indique o número ou nome do grupo. Exemplo: *.ext extrair 1* ou *.ext 1*');
                            continue;
                        }

                        await reply('⏳ _A analisar o grupo e extrair concorrentes via sessão espiã... Por favor aguarde._');
                        try {
                            const anti = require('./baileys_anticoncorrencia');
                            const res = await anti.extrairMembrosGrupo(param);
                            await reply(res.mensagem);
                        } catch (eExt) {
                            await reply('❌ Erro na extração: ' + eExt.message);
                        }
                        continue;
                    }

                    // VARRER E EXPULSAR CONCORRENTES DO GRUPO (NO PRIVADO OU NO GRUPO)
                    if (cleanText === '.expulsarconcorrentes' || cleanText.startsWith('.expulsarconcorrentes ') ||
                        cleanText === '.limpargrupoconcorrentes' || cleanText.startsWith('.limpargrupoconcorrentes ') ||
                        cleanText === '.verificarconcorrentes' || cleanText.startsWith('.verificarconcorrentes ') ||
                        cleanText === '.verificargrupo' || cleanText.startsWith('.verificargrupo ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }

                        const paramGrupo = text.replace(/^[.!/]?(expulsarconcorrentes|limpargrupoconcorrentes|verificarconcorrentes|verificargrupo)\s*/i, '').trim();

                        // Se digitou sem parâmetro e está no privado, executa a expulsão em TODOS os grupos administrados
                        if (!paramGrupo && !jid.endsWith('@g.us')) {
                            await reply('⏳ _Iniciando varredura e expulsão automática de concorrentes em TODOS os seus grupos administrados..._');
                            const resExp = await expurgarConcorrentesDeTodosGrupos();
                            await reply(resExp.mensagem);
                            continue;
                        }

                        let targetJid = jid;
                        let targetNome = 'Grupo Atual';

                        // Se especificou o nome do grupo no privado (ex: .expulsarconcorrentes Grupo VIP)
                        if (paramGrupo) {
                            try {
                                const allGroups = await sock.groupFetchAllParticipating();
                                const termo = paramGrupo.toLowerCase();
                                const found = Object.values(allGroups).find(g => 
                                    g.id === paramGrupo || 
                                    (g.subject && g.subject.toLowerCase().includes(termo))
                                );

                                if (!found) {
                                    await reply(`❌ Grupo com nome contendo "${paramGrupo}" não foi encontrado nos seus grupos.`);
                                    continue;
                                }
                                targetJid = found.id;
                                targetNome = found.subject;
                            } catch (eG) {
                                await reply(`❌ Erro ao buscar grupo: ${eG.message}`);
                                continue;
                            }
                        }

                        await reply(`⏳ _Iniciando varredura e expulsão no grupo "${targetNome}"..._`);
                        try {
                            const meta = await sock.groupMetadata(targetJid);
                            const participants = meta.participants || [];
                            const blacklist = carregarBlacklistConcorrentes();
                            const aExpulsar = [];

                            for (const p of participants) {
                                const num = String(p.id || '').split('@')[0].replace(/\D/g, '');
                                if (blacklist.has(num)) {
                                    aExpulsar.push(p.id);
                                }
                            }

                            if (aExpulsar.length === 0) {
                                await reply(`✅ *VARREDURA CONCLUÍDA!* Nenhum concorrente da lista negra foi encontrado no grupo "${targetNome}".`);
                                continue;
                            }

                            // Expulsar imediatamente e mencionar os removidos
                            await sock.groupParticipantsUpdate(targetJid, aExpulsar, 'remove');
                            const tagsExp = aExpulsar.map(j => `@${String(j).split('@')[0].split(':')[0]}`).join(' ');
                            await sock.sendMessage(targetJid, {
                                text: `🚨 *VARREDURA ANTICONCORRÊNCIA KA-NET*\n⚠️ Concorrente(s)/banido(s) detetado(s) e removido(s) de "${targetNome}":\n${tagsExp}`,
                                mentions: aExpulsar
                            }).catch(() => {});
                            if (targetJid !== jid) {
                                await reply(`🚨 *EXPULSÃO CONCLUÍDA NO GRUPO "${targetNome}"!*\nForam removidos *${aExpulsar.length}* membros concorrentes/banidos.`);
                            }
                        } catch (errExp) {
                            await reply(`❌ Erro ao expulsar membros do grupo "${targetNome}": ${errExp.message}\n_Verifique se o bot é Administrador do grupo._`);
                        }
                        continue;
                    }

                    // ── 8B. LISTAR GRUPOS PARA CAMPANHA DE CONVITES ────────
                    if (cleanText === '.listargrupos' || cleanText === '!listargrupos') {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        try {
                            const allGroups = await sock.groupFetchAllParticipating();
                            const lista = Object.values(allGroups).sort((a, b) => (b.participants?.length || 0) - (a.participants?.length || 0));
                            if (lista.length === 0) {
                                await reply('⚠️ O bot não está em nenhum grupo no momento.');
                                continue;
                            }
                            const linhas = lista.map((g, i) => `*${i + 1}.* ${g.subject || 'Sem nome'} (${(g.participants || []).length} membros)`).join('\n');
                            await reply(
                                `📋 *GRUPOS DISPONÍVEIS (${lista.length})*\n━━━━━━━━━━━━━━━━━━\n` +
                                linhas +
                                `\n\n💡 *Para enviar convites da promoção:*\n` +
                                `\`.convidar https://chat.whatsapp.com/LINK 1,2 50\`\n` +
                                `_(link do grupo + números dos grupos + quantidade máxima opcional)_`
                            );
                        } catch (eLG) {
                            await reply('❌ Erro ao listar grupos: ' + eLG.message);
                        }
                        continue;
                    }

                    // ── 8C. PROMOÇÃO EXCLUSIVA NO GRUPO (EX: 1GB = 26MT POR 2 DIAS) ──
                    if (cleanText === '.promogrupo' || cleanText.startsWith('.promogrupo ') || cleanText === '!promogrupo' || cleanText.startsWith('!promogrupo ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        const argsPromo = text.replace(/^[.!/]promogrupo\s*/i, '').trim();
                        let targetPromoJid = jid.endsWith('@g.us') ? jid : null;
                        let targetPromoNome = 'Grupo Atual';

                        const linkMatch = argsPromo.match(/https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/i);
                        if (linkMatch) {
                            try {
                                const info = await sock.groupGetInviteInfo(linkMatch[1]);
                                if (info && info.id) {
                                    targetPromoJid = info.id;
                                    targetPromoNome = info.subject || info.id;
                                }
                            } catch (eInv) {
                                await reply('❌ Não consegui ler os dados do link do grupo: ' + eInv.message);
                                continue;
                            }
                        }

                        if (!targetPromoJid) {
                            await reply(
                                '⚠️ Envie `.promogrupo` **dentro do grupo da promoção** ou passe o link do grupo:\n' +
                                'Exemplo: `.promogrupo https://chat.whatsapp.com/XXXX`'
                            );
                            continue;
                        }

                        if (/^(off|desativar|remover|parar)$/i.test(argsPromo)) {
                            if (DYN_CFG.TABELAS_GRUPO && DYN_CFG.TABELAS_GRUPO[targetPromoJid] && DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS && DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS['24hrs']) {
                                delete DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS['24hrs']['26'];
                                salvarBotConfig();
                            }
                            await reply(`🛑 Promoção de 26 MT desativada no grupo *${targetPromoNome}*.`);
                            continue;
                        }

                        const numsArgs = argsPromo.replace(/https?:\/\/\S+/gi, '').trim().split(/\s+/).filter(Boolean).map(Number).filter(n => !isNaN(n) && n > 0);
                        const precoPromo = numsArgs[0] || 26;
                        const mbPromo = numsArgs[1] || 1024;
                        const diasPromo = numsArgs[2] || 2;
                        const expiraEm = Date.now() + (diasPromo * 24 * 60 * 60 * 1000);

                        if (!DYN_CFG.TABELAS_GRUPO) DYN_CFG.TABELAS_GRUPO = {};
                        if (!DYN_CFG.TABELAS_GRUPO[targetPromoJid]) DYN_CFG.TABELAS_GRUPO[targetPromoJid] = { TABELAS: {} };
                        if (!DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS) DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS = {};
                        if (!DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS['24hrs']) DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS['24hrs'] = {};

                        const gbLabel = mbPromo >= 1024 ? `${(mbPromo / 1024).toFixed(mbPromo % 1024 === 0 ? 0 : 1)}GB` : `${mbPromo}MB`;
                        DYN_CFG.TABELAS_GRUPO[targetPromoJid].TABELAS['24hrs'][String(precoPromo)] = {
                            nome: `${gbLabel} Promo (${diasPromo} Dias)`,
                            quantidade_mb: mbPromo,
                            expiraEm
                        };
                        salvarBotConfig();

                        const expStr = new Date(expiraEm).toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' });
                        await reply(
                            `🔥 *PROMOÇÃO ATIVADA EXCLUSIVAMENTE NO GRUPO!*\n━━━━━━━━━━━━━━━━━━\n` +
                            `👥 *Grupo:* ${targetPromoNome}\n` +
                            `📦 *Oferta:* *${gbLabel}* por *${precoPromo} MT*\n` +
                            `⏳ *Válida por:* *${diasPromo} dias* (até ${expStr})\n` +
                            `🔒 *Regra:* Só funciona para pedidos feitos dentro deste grupo.`
                        );
                        continue;
                    }

                    // ── 8D. PARAR ENVIO DE CONVITES ──────────────────────────
                    if (cleanText === '.pararconvites' || cleanText === '!pararconvites') {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        convitePromoAtivo = false;
                        await reply('🛑 Envio de convites promocionais interrompido.');
                        continue;
                    }

                    // ── 8E2. ENVIAR CONVITES PARA LISTA MANUAL DE NÚMEROS ────
                    if (cleanText === '.convidar_nums' || cleanText.startsWith('.convidar_nums ') || cleanText === '!convidar_nums' || cleanText.startsWith('!convidar_nums ') || cleanText === '/convidar_nums' || cleanText.startsWith('/convidar_nums ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        if (convitePromoAtivo) {
                            await reply('⏳ Já existe uma campanha de convites em andamento. Envie `.pararconvites` para cancelar antes de iniciar outra.');
                            continue;
                        }
                        const restoNums = text.replace(/^[.!/]convidar_nums\s*/i, '').trim();
                        const linkMatchNums = restoNums.match(/https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)(?:\?[^\s]*)?/i);
                        if (!linkMatchNums) {
                            await reply('⚠️ Informe o link do grupo e os números.\nExemplo: `.convidar_nums https://chat.whatsapp.com/SEULINK 841234567 851234567`');
                            continue;
                        }
                        const promoLink = linkMatchNums[0];
                        const semLinkNumsRaw = restoNums.replace(promoLink, ' ');
                        const precoNumsMatch = semLinkNumsRaw.match(/(\d+(?:[.,]\d+)?)\s*mt\b/i);
                        const preco1GbNums = precoNumsMatch ? precoNumsMatch[1].replace(',', '.') : '26';
                        const semLinkNums = precoNumsMatch ? semLinkNumsRaw.replace(precoNumsMatch[0], ' ') : semLinkNumsRaw;
                        const matchesNums = semLinkNums.match(/(?:\+?258)?\s*8[2-7](?:[\s-]?\d){7}/g) || [];
                        const alvosMapNums = new Map();
                        for (const raw of matchesNums) {
                            const d = raw.replace(/\D/g, '');
                            const norm = d.length === 9 ? `258${d}` : (d.length === 12 && d.startsWith('258') ? d : null);
                            if (norm && !convitesPromoEnviados.has(norm) && !alvosMapNums.has(norm)) {
                                alvosMapNums.set(norm, `${norm}@s.whatsapp.net`);
                            }
                        }
                        let alvosNums = Array.from(alvosMapNums.entries());
                        if (alvosNums.length === 0) {
                            await reply('⚠️ Nenhum número novo válido encontrado (ou todos já receberam o convite).');
                            continue;
                        }

                        const restantesHojeNums = getConvitesRestantesHoje();
                        if (restantesHojeNums <= 0) {
                            await reply(`🛡️ *Limite diário de segurança (${INVITE_DAILY_LIMIT} convites/dia) atingido!* Aguarde até amanhã para evitar banimento do número.`);
                            continue;
                        }
                        if (alvosNums.length > restantesHojeNums) {
                            alvosNums = alvosNums.slice(0, restantesHojeNums);
                        }

                        await reply(
                            `🚀 *ENVIO PARA LISTA INICIADO (ANTI-BAN ATIVO)!*\n` +
                            `📦 *Oferta:* *1 GB = ${preco1GbNums} MT*\n` +
                            `📲 *Contactos:* *${alvosNums.length}* (Restante hoje após envio: ${restantesHojeNums - alvosNums.length})\n` +
                            `🛡️ *Proteção:* 25-45s por envio + pausa 3-5min a cada 10 + variação de texto`
                        );

                        runSafeInviteCampaign({
                            reportJid: jid,
                            alvos: alvosNums,
                            promoLink,
                            preco1Gb: preco1GbNums,
                            label: 'ENVIO PARA LISTA'
                        });
                        continue;
                    }

                    // ── 8E. ENVIAR CONVITES DA PROMOÇÃO PARA CONTACTOS DE GRUPOS ──
                    if (cleanText === '.convidar' || cleanText.startsWith('.convidar ') || cleanText === '!convidar' || cleanText.startsWith('!convidar ') || cleanText === '/convidar' || cleanText.startsWith('/convidar ')) {
                        if (!senderIsMaster) { await reply('🚫 Restrito ao Admin.'); continue; }
                        if (convitePromoAtivo) {
                            await reply('⏳ Já existe uma campanha de convites em andamento. Envie `.pararconvites` para cancelar antes de iniciar outra.');
                            continue;
                        }

                        const restoCmd = text.replace(/^[.!/]convidar\s*/i, '').trim();
                        const linkMatch = restoCmd.match(/https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)(?:\?[^\s]*)?/i);
                        if (!linkMatch) {
                            await reply(
                                '⚠️ Informe o **link do grupo da promoção** e os grupos de origem.\n\n' +
                                '1️⃣ Primeiro envie `.listargrupos` para ver os números dos grupos.\n' +
                                '2️⃣ Depois envie:\n' +
                                '`.convidar https://chat.whatsapp.com/SEULINK 1,2 25mt 50`\n' +
                                '_(onde `1,2` são os grupos de origem ou `todos`, `25mt` é o preço de 1GB — opcional, padrão 26mt — e `50` é o máximo de contactos — opcional)_'
                            );
                            continue;
                        }

                        const promoLink = linkMatch[0];
                        const promoCode = linkMatch[1];
                        const semLinkRaw = restoCmd.replace(promoLink, ' ').replace(/\|/g, ' ');
                        const precoMatch = semLinkRaw.match(/(\d+(?:[.,]\d+)?)\s*mt\b/i);
                        const preco1Gb = precoMatch ? precoMatch[1].replace(',', '.') : '26';
                        const semLink = (precoMatch ? semLinkRaw.replace(precoMatch[0], ' ') : semLinkRaw).replace(/\s*,\s*/g, ',').trim();
                        const partes = semLink.split(/\s+/).filter(Boolean);
                        const origemArg = (partes[0] || 'todos').trim();
                        const limiteArg = partes[1] && /^\d+$/.test(partes[1]) ? parseInt(partes[1], 10) : 0;

                        try {
                            const allGroups = await sock.groupFetchAllParticipating();
                            const listaGrupos = Object.values(allGroups).sort((a, b) => (b.participants?.length || 0) - (a.participants?.length || 0));

                            let promoGroupJid = null;
                            const jaNoGrupoPromo = new Set();
                            try {
                                const infoPromo = await sock.groupGetInviteInfo(promoCode);
                                if (infoPromo && infoPromo.id) {
                                    promoGroupJid = infoPromo.id;
                                    const gPromo = allGroups[promoGroupJid] || await sock.groupMetadata(promoGroupJid).catch(() => null);
                                    if (gPromo && Array.isArray(gPromo.participants)) {
                                        for (const p of gPromo.participants) {
                                            const n = String(p.phoneNumber || p.id || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                                            if (n) jaNoGrupoPromo.add(n);
                                        }
                                    }
                                }
                            } catch (_) {}

                            let gruposSelecionados = [];
                            if (origemArg.toLowerCase() === 'todos') {
                                gruposSelecionados = listaGrupos.filter(g => g.id !== promoGroupJid);
                            } else if (/^[\d,]+$/.test(origemArg)) {
                                const idxs = origemArg.split(',').map(x => parseInt(x, 10) - 1).filter(i => i >= 0 && i < listaGrupos.length);
                                gruposSelecionados = idxs.map(i => listaGrupos[i]);
                            } else {
                                const termo = origemArg.toLowerCase();
                                gruposSelecionados = listaGrupos.filter(g => g.subject && g.subject.toLowerCase().includes(termo));
                            }

                            if (gruposSelecionados.length === 0) {
                                await reply('❌ Nenhum grupo de origem encontrado. Use `.listargrupos` para ver os números dos grupos.');
                                continue;
                            }

                            const botNum = sock.user && sock.user.id ? sock.user.id.split(':')[0].split('@')[0].replace(/\D/g, '') : '';
                            const alvosMap = new Map();

                            for (const g of gruposSelecionados) {
                                const meta = (g.participants && g.participants.length > 0) ? g : await sock.groupMetadata(g.id).catch(() => g);
                                for (const p of (meta.participants || [])) {
                                    const rawNum = String(p.phoneNumber || p.id || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                                    if (!rawNum || rawNum.length < 9 || rawNum.length > 15) continue;
                                    if (botNum && rawNum === botNum) continue;
                                    if (jaNoGrupoPromo.has(rawNum)) continue;
                                    if (convitesPromoEnviados.has(rawNum)) continue;
                                    const targetJid = `${rawNum}@s.whatsapp.net`;
                                    if (!alvosMap.has(rawNum)) alvosMap.set(rawNum, targetJid);
                                }
                            }

                            let alvos = Array.from(alvosMap.entries());
                            if (limiteArg > 0 && alvos.length > limiteArg) {
                                alvos = alvos.slice(0, limiteArg);
                            }

                            if (alvos.length === 0) {
                                await reply('⚠️ Nenhum contacto novo disponível para convidar nos grupos selecionados (todos já estão no grupo da promoção ou já receberam o convite).');
                                continue;
                            }

                            const restantesHoje = getConvitesRestantesHoje();
                            if (restantesHoje <= 0) {
                                await reply(`🛡️ *Limite diário de segurança (${INVITE_DAILY_LIMIT} convites/dia) atingido!* Aguarde até amanhã para evitar banimento do número.`);
                                continue;
                            }
                            if (alvos.length > restantesHoje) {
                                alvos = alvos.slice(0, restantesHoje);
                            }

                            await reply(
                                `🚀 *CAMPANHA DE CONVITES INICIADA (ANTI-BAN ATIVO)!*\n━━━━━━━━━━━━━━━━━━\n` +
                                `📦 *Oferta:* *1 GB = ${preco1Gb} MT*\n` +
                                `👥 *Grupos de origem:* ${gruposSelecionados.map(g => g.subject).join(', ')}\n` +
                                `📲 *Contactos a convidar:* *${alvos.length}* (Limite diário: ${INVITE_DAILY_LIMIT}/dia)\n` +
                                `🛡️ *Proteção:* 25-45s por envio + pausa 3-5min a cada 10 + simulação de digitação + variação de texto\n\n` +
                                `_Envie \`.pararconvites\` se precisar interromper._`
                            );

                            runSafeInviteCampaign({
                                reportJid: jid,
                                alvos,
                                promoLink,
                                preco1Gb,
                                label: 'CAMPANHA DE CONVITES'
                            });
                        } catch (eConv) {
                            convitePromoAtivo = false;
                            await reply('❌ Erro ao iniciar convites: ' + eConv.message);
                        }
                        continue;
                    }

                    // ── 9. COMPROVATIVO UNIVERSAL (M-PESA / E-MOLA) ──────────
                    if (isComprovativo(text)) {
                        // ── NOVO: DETECÇÃO DE MÚLTIPLOS COMPROVATIVOS NA MESMA MENSAGEM ──
                        const multiCompMsg = separarMultiplosComprovativos(text);
                        if (multiCompMsg && multiCompMsg.length >= 2) {
                            console.log(`💳 [COMPROVATIVOS COMBINADOS NA MESMA MSG] Detectados ${multiCompMsg.length} comprovativos!`);
                            const validas = [];
                            const rejeitadas = [];

                            for (const c of multiCompMsg) {
                                let jaUsada = transacoesProcessadas.has(c.txn_id);
                                const reg = transacoesProcessadasMap.get(c.txn_id);
                                if (reg && (reg.status === 'completed' || (reg.sender && reg.sender !== senderNumber))) {
                                    jaUsada = true;
                                }
                                const smsOpMulti = findSmsPayment(c.txn_id);
                                if (jaUsada || (smsOpMulti && smsOpMulti.usado)) {
                                    rejeitadas.push({ ...c, motivo: 'já utilizada anteriormente' });
                                } else if (!smsOpMulti) {
                                    rejeitadas.push({ ...c, motivo: 'ainda não confirmado pelo SMS da operadora' });
                                } else if (Number(smsOpMulti.valor || 0) > 0 && Math.abs(Number(smsOpMulti.valor) - Number(c.valor || 0)) > 2) {
                                    rejeitadas.push({ ...c, motivo: `valor divergente (SMS: ${smsOpMulti.valor} MT)` });
                                } else {
                                    validas.push(c);
                                }
                            }

                            if (validas.length === 0) {
                                await reply(
                                    `⚠️ *TODAS AS CONFIRMAÇÕES SÃO INVÁLIDAS OU JÁ UTILIZADAS* ❌\n━━━━━━━━━━━━━━━━━━\n` +
                                    `Nenhum dos ${multiCompMsg.length} comprovativos pôde ser aceito no sistema.\n\n` +
                                    rejeitadas.map(r => `• ${r.metodoNome} (\`${r.txn_id}\`): ${r.motivo}`).join('\n') +
                                    `\n\n💡 Por favor, certifique-se de enviar comprovativos válidos e não reutilizados.`
                                );
                                continue;
                            }

                            const valorTotalValido = validas.reduce((acc, cur) => acc + cur.valor, 0);
                            const pacoteCombinado = buscarPacotePorValor(valorTotalValido, jid);
                            const combinedTxnId = validas.map(v => v.txn_id).join('+');
                            const numDestinoInline = extrairNumeroDestinoAbaixoDoComprovativo(text);
                            const { supportNum } = getSuporteDetails();

                            // Dar lock nas transações válidas
                            for (const v of validas) {
                                transacoesProcessadas.add(v.txn_id);
                                transacoesProcessadasMap.set(v.txn_id, {
                                    sender: senderNumber,
                                    jid,
                                    valor: v.valor,
                                    status: numDestinoInline ? 'completed' : 'locked',
                                    numeroDestino: numDestinoInline || null,
                                    isCombined: true,
                                    parentTxn: combinedTxnId,
                                    timestamp: Date.now()
                                });
                                const smsOp = findSmsPayment(v.txn_id);
                                if (smsOp) {
                                    smsOp.usado = true;
                                    smsOp.usadoPor = senderNumber;
                                    smsOp.usadoEm = Date.now();
                                    salvarSmsPayments();
                                }
                            }
                            salvarTransacoes();

                            const listaValidTxt = validas.map((v, i) => `  ${i + 1}. *${v.valor} MT* (${v.metodoNome} - \`${v.txn_id}\`)`).join('\n');
                            const avisoRejeitadas = rejeitadas.length > 0
                                ? `\n\n⚠️ *Atenção:* ${rejeitadas.length} comprovativo(s) descartado(s) por serem inválidos ou já utilizados:\n` + rejeitadas.map(r => `• \`${r.txn_id}\` (${r.valor} MT) - ${r.motivo}`).join('\n')
                                : '';

                            if (numDestinoInline) {
                                const orderId = 'WA-' + validas[0].txn_id + '-' + Date.now();
                                await reply(
                                    `✅ *PEDIDO RECEBIDO (COMBINADO)* ⚡\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📦 *Pacote:* *${pacoteCombinado ? pacoteCombinado.nome : valorTotalValido + ' MT'}*\n` +
                                    `📲 *Destino:* *${numDestinoInline}*\n` +
                                    `💰 *Total:* *${valorTotalValido} MT*\n` +
                                    `🔖 *Refs:* \`${combinedTxnId}\`` +
                                    avisoRejeitadas + `\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `🚀 *Ativação em andamento...*\n` +
                                    `_Receberá a confirmação em instantes._`
                                );

                                historicoVendas.push({
                                    orderId,
                                    numero: numDestinoInline,
                                    mb: pacoteCombinado ? pacoteCombinado.mb : 1024,
                                    valor: valorTotalValido,
                                    timestamp: Date.now()
                                });

                                if (orderDispatchCallback) {
                                    orderDispatchCallback({
                                        orderId,
                                        numero: numDestinoInline,
                                        quantidade: pacoteCombinado ? pacoteCombinado.mb : 1024,
                                        modo: pacoteCombinado ? pacoteCombinado.tipo : 'diario',
                                        jid,
                                        sender: senderNumber,
                                        senderName: nomeCliente,
                                        txn_id: combinedTxnId,
                                        valor: valorTotalValido
                                    });
                                }
                                if (geminiAI.isConfigured()) geminiAI.limparHistoricoConversa(senderNumber);
                                continue;
                            } else {
                                const pendingKey = `${jid}:${senderNumber}`;
                                pendingPayments.set(pendingKey, {
                                    txn_ids: validas.map(v => v.txn_id),
                                    txn_id: validas[0].txn_id,
                                    transacoes: validas,
                                    valor_total: valorTotalValido,
                                    valor: valorTotalValido,
                                    metodo: validas[0].metodo,
                                    senderName: nomeCliente,
                                    senderNumber,
                                    pacote: pacoteCombinado,
                                    aguardando_numero: true
                                });

                                await reply(
                                    `✅ *PAGAMENTO COMBINADO RECEBIDO* 💳\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    listaValidTxt + `\n` +
                                    `💰 *Total:* *${valorTotalValido} MT*\n` +
                                    `📦 *Pacote:* *${pacoteCombinado ? pacoteCombinado.nome : valorTotalValido + ' MT'}*\n` +
                                    `🔖 *Refs:* \`${combinedTxnId}\`` +
                                    avisoRejeitadas + `\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📲 *Para qual número enviar?*\n` +
                                    `_Responda com o número Vodacom (ex: 84XXXXXXX)_`
                                );
                                continue;
                            }
                        }
                        const valor = extrairValorMT(text);
                        const txn_id = extrairTxId(text);
                        // Detecção fiável: e-Mola começa com "ID da transacao" / "Transaction ID"
                        // M-Pesa começa com "Confirmado DJDXXXXXX" ou tem código "PP26..."
                        const isEmolaPattern = /^(ID\s*(da\s*)?transa[cç][aã]o|Transaction\s*ID|ID\s*Trans)/i.test(text.trim());
                        const isMpesaPattern = /^Confirmado\s+[A-Z0-9]{8,}|PP2\d{5}\.\d{4}/i.test(text.trim());
                        const metodo = isEmolaPattern
                            ? 'emola'
                            : isMpesaPattern
                                ? 'mpesa'
                                : /e-?mola|emola|movitel|879691565|864882152|catia/i.test(text) ? 'emola' : 'mpesa';
                        const metodoNome = metodo === 'emola' ? 'e-Mola' : 'M-Pesa';

                        // ── REGRA 1: SEGURANÇA MÁXIMA ANTI-DUPLICAÇÃO E LOCK EXCLUSIVO ──
                        if (txn_id) {
                            let registoExistente = transacoesProcessadasMap.get(txn_id);
                            if (!registoExistente) {
                                for (const [k, v] of transacoesProcessadasMap.entries()) {
                                    if (matchTxnId(k, txn_id)) {
                                        registoExistente = v;
                                        break;
                                    }
                                }
                            }

                            if (registoExistente) {
                                if (registoExistente.isAutoReceptor) {
                                    await reply(
                                        `⚠️ *PAGAMENTO JÁ PROCESSADO AUTOMATICAMENTE*\n━━━━━━━━━━━━━━━━━━\n` +
                                        `A recarga referente a esta transação (\`${txn_id}\`) de *${registoExistente.valor || valor} MT* já foi entregue automaticamente para o seu número receptor padrão: *${registoExistente.autoTarget || registoExistente.numeroDestino}*!\n\n` +
                                        `✨ Não é necessário enviar o comprovativo no WhatsApp.`
                                    );
                                    continue;
                                } else if (registoExistente.status === 'completed') {
                                    await reply(
                                        `⚠️ *CONFIRMAÇÃO JÁ UTILIZADA*\n━━━━━━━━━━━━━━━━━━\n` +
                                        `❌ Esta transação (\`${txn_id}\`) já foi utilizada anteriormente no sistema e não pode ser reutilizada.\n\n` +
                                        `⏳ Cada comprovativo só é válido para uma única ativação de pacote.`
                                    );
                                    continue;
                                } else if (registoExistente.sender && registoExistente.sender !== senderNumber) {
                                    await reply(
                                        `🚫 *CONFIRMAÇÃO BLOQUEADA*\n━━━━━━━━━━━━━━━━━━\n` +
                                        `❌ Esta transação (\`${txn_id}\`) já foi submetida por outro cliente e está protegida!\n\n` +
                                        `🔒 Por questões de segurança, nenhuma confirmação pode ser compartilhada ou utilizada por duas contas diferentes.`
                                    );
                                    continue;
                                } else if (registoExistente.status === 'locked') {
                                    await reply(
                                        `ℹ️ *AGUARDANDO O SEU NÚMERO*\n━━━━━━━━━━━━━━━━━━\n` +
                                        `Você já submeteu esta confirmação (\`${txn_id}\`).\n\n` +
                                        `📲 Por favor, envie agora apenas o seu *número Vodacom* que deve receber os megas (ex: *84XXXXXXX* ou *85XXXXXXX*).`
                                    );
                                    continue;
                                }
                            } else {
                                let jaProcessada = isTransacaoJaUsada(txn_id);
                                if (jaProcessada) {
                                    await reply(
                                        `⚠️ *CONFIRMAÇÃO JÁ UTILIZADA*\n━━━━━━━━━━━━━━━━━━\n` +
                                        `❌ Esta transação (\`${txn_id}\`) já foi processada anteriormente no sistema.\n\n` +
                                        `⏳ Cada comprovativo só é válido para uma única ativação de pacote.`
                                    );
                                    continue;
                                }
                            }
                        }

                        console.log(`💳 [COMPROVATIVO DETECTADO] ${metodoNome} | Ref: ${txn_id} | Valor: ${valor} MT | Remetente: ${senderNumber}`);

                        if (!valor) {
                            await reply(
                                `⚠️ *Comprovativo detectado, mas não foi possível ler o valor!*\n\n` +
                                `Por favor, certifique-se de que o valor em MT está visível (ex: *25 MT*).`
                            );
                            continue;
                        }

                        const pacote = buscarPacotePorValor(valor, jid);
                        if (!pacote) {
                            await reply(
                                `⚠️ *Comprovativo ${metodoNome} recebido!*\n\n` +
                                `🆔 Ref: *${txn_id}*\n💰 Valor: *${valor} MT*\n\n` +
                                `Porém, não encontramos um pacote correspondente a este valor na tabela.\n` +
                                `Digite *Menu* para verificar os preços disponíveis.`
                            );

                            // Avisar o Grupo de Notificações para o admin não perder o dinheiro!
                            const origemMsg = jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
                            enviarNotificacaoGrupo(
                                `⚠️ *PAGAMENTO SEM PACOTE CORRESPONDENTE* ⚠️\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `🔖 *Ref:* \`${txn_id || 'N/D'}\`\n` +
                                `💳 *Valor Pago:* *${valor} MT* (${metodoNome})\n` +
                                `👤 *Cliente:* *${nomeCliente}* (${senderNumber})\n` +
                                `🏢 *Origem:* *${origemMsg}*\n` +
                                `🕒 *Hora:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `❗ *Atenção:* O cliente pagou ${valor} MT mas este valor não consta na tabela deste grupo/sistema. Verificar e atender manualmente!`
                            );
                            continue;
                        }

                        const { supportNum } = getSuporteDetails();
                        const numDestinoInline = extrairNumeroDestinoAbaixoDoComprovativo(text);

                        // ── 📦 DIVISÃO MULTI-DESTINO EM PAGAMENTO ÚNICO ──
                        const textoAbaixoDoComprovativo = extrairTextoAbaixoDoComprovativo(text);
                        const multiDestinos = customerServices.parseMultiDestino(textoAbaixoDoComprovativo || text, parseFloat(valor), (v) => buscarPacotePorValor(v, jid));
                        const smsOperadoraMulti = multiDestinos && multiDestinos.length >= 2 ? findSmsPayment(txn_id) : null;
                        if (multiDestinos && multiDestinos.length >= 2 && smsOperadoraMulti) {
                            if (smsOperadoraMulti.usado) {
                                await reply(`🚫 *COMPROVATIVO JÁ UTILIZADO!*\n\nA transação \`${txn_id}\` já foi utilizada anteriormente.`);
                                continue;
                            }
                            const valorRealMulti = Number(smsOperadoraMulti.valor || 0);
                            if (valorRealMulti > 0 && Math.abs(valorRealMulti - parseFloat(valor)) > 2) {
                                await reply(`⚠️ *VALOR DIVERGENTE NO COMPROVATIVO!*\n\nO SMS recebido da operadora confirma *${valorRealMulti} MT*, diferente de *${valor} MT* no texto enviado.`);
                                continue;
                            }
                            console.log(`📦 [MULTI-DESTINO DETECTADO] Dividindo ${valor} MT entre ${multiDestinos.length} números:`, multiDestinos);

                            smsOperadoraMulti.usado = true;
                            smsOperadoraMulti.usadoPor = senderNumber;
                            smsOperadoraMulti.usadoEm = Date.now();
                            salvarSmsPayments();

                            multiDestinos.forEach((item, idx) => {
                                const subOrderId = `WA-${txn_id}-${idx + 1}-${Date.now()}`;
                                historicoVendas.push({
                                    orderId: subOrderId,
                                    numero: item.phone,
                                    mb: item.mb,
                                    valor: parseFloat(valor) / multiDestinos.length,
                                    timestamp: Date.now()
                                });
                                if (orderDispatchCallback) {
                                    orderDispatchCallback({
                                        orderId: subOrderId,
                                        numero: item.phone,
                                        quantidade: item.mb,
                                        modo: 'diario',
                                        jid,
                                        sender: senderNumber,
                                        senderPhone: senderNumber, // Cliente é quem compra/paga, NUNCA o destinatário
                                        senderName: nomeCliente,
                                        txn_id: `${txn_id}-${idx + 1}`,
                                        valor: parseFloat(valor) / multiDestinos.length
                                    });
                                }
                            });

                            if (txn_id) {
                                transacoesProcessadas.add(txn_id);
                                transacoesProcessadasMap.set(txn_id, {
                                    sender: senderNumber,
                                    jid,
                                    destinos: multiDestinos,
                                    valor: parseFloat(valor),
                                    status: 'completed',
                                    timestamp: Date.now()
                                });
                                salvarTransacoes();
                            }

                            const resumo = multiDestinos.map((d, i) => {
                                const vol = d.mb >= 1024 ? `${(d.mb / 1024).toFixed(1)}GB` : `${d.mb}MB`;
                                return `  ${i + 1}. *${d.phone}* ➔ *${vol}*`;
                            }).join('\n');

                            await reply(
                                `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                                `  🎉 *PAGAMENTO DIVIDIDO COM SUCESSO!* ⚡\n` +
                                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                `O seu pagamento de *${valor} MT* (${metodoNome}) foi validado e distribuído entre *${multiDestinos.length} destinatários*:\n\n` +
                                resumo + `\n\n` +
                                `🔖 *Ref:* \`${txn_id}\`\n` +
                                `🚀 *Todas as ativações automáticas já foram enviadas para os modems!*\n\n` +
                                `📞 *Suporte:* Envie *Suporte* ou ligue para *${supportNum}*`
                            );

                            const origemMsg = jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
                            enviarNotificacaoGrupo(
                                `🔔 *NOVO PEDIDO MULTI-DESTINO PROCESSADO* ⚡\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `📋 *Ref:* \`${txn_id}\`\n` +
                                `💳 *Valor Pago:* *${valor} MT* (${metodoNome})\n` +
                                `👤 *Cliente:* *${nomeCliente}* (${senderNumber})\n` +
                                `🏢 *Origem:* *${origemMsg}*\n` +
                                `📦 *Distribuição:*\n` +
                                resumo + `\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `⏳ *Status:* Enviados para os Celulares USSD`
                            );

                            if (geminiAI.isConfigured()) geminiAI.limparHistoricoConversa(senderNumber);
                            continue;
                        }

                        // ── VALIDAÇÃO REAL CONTRA CONFIRMAÇÃO DA OPERADORA (M-PESA / E-MOLA) ──
                        const smsOperadora = findSmsPayment(txn_id);
                        if (smsOperadora && smsOperadora.usado) {
                            await reply(
                                `🚫 *COMPROVATIVO JÁ UTILIZADO!*\n━━━━━━━━━━━━━━━━━━\n` +
                                `❌ A transação \`${txn_id}\` já foi utilizada anteriormente no sistema e não pode ser reutilizada.`
                            );
                            continue;
                        }
                        if (smsOperadora && Number(smsOperadora.valor || 0) > 0 && Math.abs(Number(smsOperadora.valor) - parseFloat(valor)) > 2) {
                            await reply(
                                `⚠️ *VALOR DIVERGENTE NO COMPROVATIVO!*\n━━━━━━━━━━━━━━━━━━\n` +
                                `O SMS recebido da operadora confirma *${smsOperadora.valor} MT*, diferente de *${valor} MT* no texto enviado.`
                            );
                            continue;
                        }
                        const jaConfirmadoPelaOperadora = smsOperadora && !smsOperadora.usado;

                        if (jaConfirmadoPelaOperadora) {
                            // ✅ A OPERADORA JÁ CONFIRMOU O VALOR!
                            console.log(`✅ [VALIDAÇÃO IMEDIATA] Ref ${txn_id} já confirmada pela operadora! Ativando...`);
                            smsOperadora.usado = true;
                            smsOperadora.usadoPor = senderNumber;
                            smsOperadora.usadoEm = Date.now();
                            salvarSmsPayments();

                            if (numDestinoInline) {
                                const orderId = 'WA-' + txn_id + '-' + Date.now();
                                await reply(
                                    `✅ *PEDIDO RECEBIDO* ⚡\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📦 *Pacote:* *${pacote.nome}*${pacote.calculado ? ' ⚡ _(Calculado)_' : ''}\n` +
                                    `📲 *Destino:* *${numDestinoInline}*\n` +
                                    `💳 *Valor:* *${valor} MT* (${metodoNome})\n` +
                                    `🔖 *Ref:* \`${txn_id}\`\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `🚀 *Ativação em andamento...*\n` +
                                    `_Receberá a confirmação em instantes._`
                                );

                                historicoVendas.push({
                                    orderId,
                                    numero: numDestinoInline,
                                    mb: pacote.mb,
                                    valor: parseFloat(valor),
                                    timestamp: Date.now()
                                });
                                if (txn_id) {
                                    transacoesProcessadas.add(txn_id);
                                    transacoesProcessadasMap.set(txn_id, {
                                        sender: senderNumber,
                                        jid,
                                        numeroDestino: numDestinoInline,
                                        valor: parseFloat(valor),
                                        status: 'completed',
                                        timestamp: Date.now()
                                    });
                                    salvarTransacoes();
                                }

                                const origemMsg = jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
                                const tabelaOrigem = pacote.origem === 'grupo_especifico' ? 'Tabela Exclusiva deste Grupo' : 'Tabela Padrão Geral';
                                enviarNotificacaoGrupo(
                                    `🔔 *NOVO PEDIDO VALIDADO PELA OPERADORA* ⚡\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📋 *Ref:* \`${orderId}\`\n` +
                                    `📲 *Destino:* *${numDestinoInline}*\n` +
                                    `📦 *Pacote:* *${pacote.nome}*\n` +
                                    `💳 *Valor:* *${valor} MT* (${metodoNome})\n` +
                                    `👤 *Cliente:* *${nomeCliente}* (${senderNumber})\n` +
                                    `🏢 *Origem:* *${origemMsg}*\n` +
                                    `🏷️ *Tabela:* *${tabelaOrigem}*\n` +
                                    `🕒 *Hora:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `⏳ *Status:* Enviado para ativação USSD`
                                );

                                if (orderDispatchCallback) {
                                    if (rawLidClean && numDestinoInline) {
                                        lidToPhoneMap.set(rawLidClean, numDestinoInline.startsWith('258') ? numDestinoInline : '258' + numDestinoInline);
                                    }
                                    orderDispatchCallback({
                                        orderId,
                                        numero: numDestinoInline,
                                        quantidade: pacote.mb,
                                        modo: pacote.tipo,
                                        jid,
                                        sender: senderNumber,
                                        senderJid: msg.key.participant || msg.participant || realSender || jid,
                                        senderPhone: senderNumber, // Cliente é quem compra/paga, NUNCA o destinatário
                                        senderName: nomeCliente,
                                        txn_id,
                                        valor
                                    });
                                }
                                if (geminiAI.isConfigured()) geminiAI.limparHistoricoConversa(senderNumber);
                                continue;
                            } else {
                                // ── VERIFICAR RECEPTOR PADRÃO CONFIGURADO VIA .configurar ──
                                let receptorConfig = customerServices.obterReceptorPadrao(senderNumber);
                                if (!receptorConfig && rawLidClean && lidToPhoneMap.has(rawLidClean)) {
                                    receptorConfig = customerServices.obterReceptorPadrao(lidToPhoneMap.get(rawLidClean));
                                }
                                if (!receptorConfig && smsOperadora && smsOperadora.remetente) {
                                    receptorConfig = customerServices.obterReceptorPadrao(smsOperadora.remetente);
                                }
                                if (receptorConfig && receptorConfig.targetPhone) {
                                    const numReceptor = receptorConfig.targetPhone;
                                    const orderId = 'WA-' + txn_id + '-' + Date.now();
                                    console.log(`⚡ [AUTO-RECEPTOR] Comprovativo de ${senderNumber} → receptor configurado: ${numReceptor}`);

                                    registrarTransacaoAutoReceptor(txn_id, numReceptor, parseFloat(valor), senderNumber);

                                    historicoVendas.push({
                                        orderId,
                                        numero: numReceptor,
                                        mb: pacote.mb,
                                        valor: parseFloat(valor),
                                        timestamp: Date.now()
                                    });

                                    const origemMsg = jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
                                    enviarNotificacaoGrupo(
                                        `🔔 *NOVO PEDIDO (AUTO-RECEPTOR)* ⚡\n` +
                                        `━━━━━━━━━━━━━━━━━━\n` +
                                        `📋 *Ref:* \`${orderId}\`\n` +
                                        `📲 *Destino (Receptor Fixo):* *${numReceptor}*\n` +
                                        `📦 *Pacote:* *${pacote.nome}*\n` +
                                        `💳 *Valor:* *${valor} MT* (${metodoNome})\n` +
                                        `👤 *Pagador:* *${nomeCliente}* (${senderNumber})\n` +
                                        `🏢 *Origem:* *${origemMsg}*\n` +
                                        `🕒 *Hora:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}\n` +
                                        `━━━━━━━━━━━━━━━━━━\n` +
                                        `⏳ *Status:* Enviado automaticamente via receptor configurado`
                                    );

                                    await reply(
                                        `✅ *PEDIDO AUTOMÁTICO CONFIRMADO* ⚡\n` +
                                        `━━━━━━━━━━━━━━━━━━\n` +
                                        `📦 *Pacote:* *${pacote.nome}*\n` +
                                        `📲 *Receptor Fixo:* *${numReceptor}*\n` +
                                        `💳 *Valor:* *${valor} MT* (${metodoNome})\n` +
                                        `🔖 *Ref:* \`${txn_id}\`\n` +
                                        `━━━━━━━━━━━━━━━━━━\n` +
                                        `🚀 *Ativação automática em andamento!*\n` +
                                        `_Sem precisar de enviar número — receptor fixo ativo!_`
                                    );

                                    if (orderDispatchCallback) {
                                        orderDispatchCallback({
                                            orderId,
                                            numero: numReceptor,
                                            quantidade: pacote.mb,
                                            modo: pacote.tipo,
                                            jid,
                                            sender: senderNumber,
                                            senderName: nomeCliente,
                                            txn_id,
                                            valor
                                        });
                                    }
                                    if (geminiAI.isConfigured()) geminiAI.limparHistoricoConversa(senderNumber);
                                    continue;
                                }

                                // Sem receptor configurado — pedir o número manualmente
                                if (txn_id) {
                                    transacoesProcessadas.add(txn_id);
                                    transacoesProcessadasMap.set(txn_id, {
                                        sender: senderNumber,
                                        jid,
                                        valor: parseFloat(valor),
                                        status: 'locked',
                                        timestamp: Date.now()
                                    });
                                    salvarTransacoes();
                                }

                                const pendingKey = `${jid}:${senderNumber}`;
                                pendingPayments.set(pendingKey, {
                                    txn_id,
                                    valor,
                                    metodo,
                                    senderName: nomeCliente,
                                    senderNumber,
                                    aguardando_numero: true
                                });

                                await reply(
                                    `✅ *COMPROVATIVO VALIDADO* ⚡\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📦 *Pacote:* *${pacote.nome}* (${pacote.mb} MB)${pacote.calculado ? ' ⚡ _(Calculado)_' : ''}\n` +
                                    `💳 *Valor:* *${valor} MT* (${metodoNome})\n` +
                                    `🔖 *Ref:* \`${txn_id}\`\n` +
                                    `━━━━━━━━━━━━━━━━━━\n` +
                                    `📲 *Para qual número enviar?*\n` +
                                    `_Responda com o número Vodacom (ex: 84XXXXXXX)_`
                                );
                                continue;
                            }
                        } else {
                            // ⏳ A CONFIRMAÇÃO DA OPERADORA AINDA NÃO CHEGOU AO SISTEMA!
                            // Colocar em status "Aguardando Confirmação da Operadora" por até 10 minutos
                            const itemExistente = findItemAguardandoOperadora(txn_id);
                            if (itemExistente) {
                                await reply(
                                    `⏳ *COMPROVATIVO JÁ EM VERIFICAÇÃO* ⏳\n━━━━━━━━━━━━━━━━━━\n` +
                                    `A transação \`${txn_id}\` já está no status *Aguardando Confirmação da Operadora*.\n\n` +
                                    `Assim que a rede ${metodoNome} confirmar o recebimento do valor (*${valor} MT*), o seu pedido será processado automaticamente!`
                                );
                                continue;
                            }

                            console.log(`⏳ [AGUARDANDO OPERADORA] Ref ${txn_id} (${valor} MT) - Cliente: ${senderNumber}. Iniciando timer de 10 minutos.`);

                            const itemAguardando = {
                                txn_id,
                                valor: parseFloat(valor),
                                metodo,
                                metodoNome,
                                jid,
                                senderNumber,
                                rawLidClean,
                                realSender,
                                nomeCliente,
                                // Usar receptor configurado via .configurar se existir e não vier número inline
                                numDestino: numDestinoInline || (() => {
                                    let rc = customerServices.obterReceptorPadrao(senderNumber);
                                    if (!rc && rawLidClean && lidToPhoneMap.has(rawLidClean)) {
                                        rc = customerServices.obterReceptorPadrao(lidToPhoneMap.get(rawLidClean));
                                    }
                                    return rc && rc.targetPhone ? rc.targetPhone : null;
                                })(),
                                pacote,
                                timestamp: Date.now(),
                                timer: null
                            };

                            itemAguardando.timer = setTimeout(() => {
                                expirarItemAguardandoOperadora(txn_id);
                            }, 600_000); // 10 minutos

                            aguardandoOperadora.set(txn_id, itemAguardando);
                            salvarAguardandoOperadora();

                            // Responder imediatamente ao cliente
                            await reply(
                                `⏳ *COMPROVATIVO RECEBIDO* 📡\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `📦 *Pacote:* *${pacote.nome}*${pacote.calculado ? ' ⚡ _(Calculado)_' : ''}\n` +
                                (numDestinoInline ? `📲 *Destino:* *${numDestinoInline}*\n` : '') +
                                `💳 *Valor:* *${valor} MT* (${metodoNome})\n` +
                                `🔖 *Ref:* \`${txn_id}\`\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `_Aguardando confirmação da rede ${metodoNome} (30s a 2 min). Ativação automática assim que confirmado!_`
                            );

                            // Notificar o grupo de notificações
                            const origemMsg = jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
                            enviarNotificacaoGrupo(
                                `⏳ *COMPROVATIVO EM VERIFICAÇÃO (${metodoNome.toUpperCase()})*\n` +
                                `━━━━━━━━━━━━━━━━━━\n` +
                                `📋 *Ref:* \`${txn_id}\`\n` +
                                `💳 *Valor:* *${valor} MT*\n` +
                                `📦 *Pacote:* *${pacote.nome}*\n` +
                                `👤 *Cliente:* *${nomeCliente}* (${senderNumber})\n` +
                                (numDestinoInline ? `📲 *Destino:* *${numDestinoInline}*\n` : '') +
                                `🏢 *Origem:* *${origemMsg}*\n` +
                                `⏳ *Status:* Aguardando SMS da operadora (limite 2 min)...`
                            );
                            continue;
                        }
                    }

                    // ── 11A. COMANDO !INDICADO / CÓDIGO DE CONVITE (KN-XXXX) ───────────────
                    const mIndicado = cleanText.match(/^[.!/#]?(?:indicado|fui\s+indicado(?:\s+por)?|convite)\s*[:=]?\s*([a-zA-Z0-9\-_]+)/i) ||
                        cleanText.match(/codigo\s+(?:de\s+)?(?:indicad[oa]|convite)\s*[:=]?\s*([a-zA-Z0-9\-_]+)/i) ||
                        cleanText.match(/^(kn[-_]?[0-9]{3,6})$/i);
                    if (mIndicado) {
                        const codPadrinho = mIndicado[1].trim();
                        const friendIdentifier = (rawLidClean && !/^8[2-7]\d{7}$/.test(senderNumber)) ? rawLidClean : senderNumber;
                        const resInd = customerServices.vincularIndicacao(friendIdentifier, codPadrinho);
                        await reply(resInd.mensagem);
                        continue;
                    }

                    // ── 11. SISTEMA DE FIDELIDADE E INDICAÇÃO (OPÇÃO 4) ───────────────
                    if (opcaoMenuNum === '4' || ['4', '4️⃣', '!convite', 'convite', '!fidelidade', 'fidelidade', 'indicar', 'indicacao', 'indicação', 'indica e ganha'].includes(cleanCmd)) {
                        const userIdentifier = (rawLidClean && !/^8[2-7]\d{7}$/.test(senderNumber)) ? rawLidClean : senderNumber;
                        const statusInd = customerServices.obterStatusIndicacao(userIdentifier);
                        const meuCodigo = (statusInd && statusInd.codigo) ? statusInd.codigo : customerServices.gerarCodigoConviteUnico(userIdentifier);
                        const amigosCadastrados = statusInd ? (statusInd.amigosCadastrados || 0) : 0;
                        const amigosCompraram = statusInd ? (statusInd.amigosAtuais || 0) : 0;
                        const faltam = statusInd ? statusInd.faltam : 3;
                        const totalBonus = statusInd ? statusInd.totalBonusMegas : 0;

                        const botPhone = (sock && sock.user && sock.user.id) ? sock.user.id.split(':')[0].split('@')[0] : '258XXXXXXXXX';
                        const linkCompartilhar = `https://wa.me/${botPhone}?text=!indicado%20${meuCodigo}`;

                        let statusProgressoTexto = '';
                        if (amigosCadastrados > 0 && amigosCompraram === 0) {
                            statusProgressoTexto =
                                `👥 *Amigos Indicados:* *${amigosCadastrados} amigo(s)* já ativaram o teu código! ⏳\n` +
                                `🛒 *Compras Confirmadas:* *0 de 3 amigos*\n` +
                                `🎯 *Faltam:* *3 compras* para ganhares *500 MB GRÁTIS*!\n` +
                                `💡 _Assim que eles comprarem o 1º pacote, a pontuação sobe aqui na hora!_`;
                        } else if (amigosCadastrados > 0) {
                            statusProgressoTexto =
                                `👥 *Amigos Indicados:* *${amigosCadastrados} amigo(s)* com o teu código\n` +
                                `🛒 *Compras Confirmadas:* *${amigosCompraram} de 3 amigos* já compraram! ✅\n` +
                                `🎯 *Faltam apenas:* *${faltam} compra(s)* para ganhares *500 MB GRÁTIS*! 🚀`;
                        } else {
                            statusProgressoTexto =
                                `👥 *Amigos Indicados:* *0 amigos*\n` +
                                `🛒 *Compras Confirmadas:* *0 de 3 amigos*\n` +
                                `🎯 *Faltam:* *3 amigos* para o próximo bónus de 500 MB!`;
                        }

                        await reply(
                            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                            `  🎁 *PROGRAMA INDICA E GANHA* ⚡\n` +
                            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                            `Indica *3 amigos* para comprarem na *Axion* e ganha *500 MB GRÁTIS*! 🚀\n\n` +
                            `🔗 *O Teu Código:* \`${meuCodigo}\`\n\n` +
                            `${statusProgressoTexto}\n` +
                            (totalBonus > 0 ? `🏆 *Total Ganho Até Hoje:* *${totalBonus} MB* grátis!\n\n` : `\n`) +
                            `💡 *Como funciona?*\n` +
                            `1. Copia o texto abaixo e manda para os teus amigos ou grupos.\n` +
                            `2. O teu amigo clica no link e compra qualquer pacote pela 1ª vez.\n` +
                            `3. Ao completar 3 amigos com compras confirmadas, o robô ativa *500 MB* no teu número na hora! ⚡\n\n` +
                            `━━━━━━━━━━━━━━━━━━\n` +
                            `👇 *Copia e envia aos teus amigos:*\n\n` +
                            `"Ei! Compra megas automáticos e baratos no WhatsApp da Axion via M-Pesa/e-Mola. Entrega em segundos! ⚡\n\n` +
                            `👉 Clica aqui para ativar com o meu código: ${linkCompartilhar}"`
                        );
                        continue;
                    }

                    // ── 11B. CALCULADOR PROPORCIONAL INTERATIVO (VALORES EM METICAIS) ──
                    const ehConsultaCalcAjuda = ['calc', 'calcular', 'calculador', 'calculadora', '!calc', '.calc', '/calc'].includes(cleanCmd);
                    if (ehConsultaCalcAjuda) {
                        await reply(
                            `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                            `  🧮 *CALCULADOR DE MEGAS AXION* ⚡\n` +
                            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                            `Calculamos megas exatos para *qualquer valor* em Meticais que transferir!\n\n` +
                            `💡 *Como consultar:*\n` +
                            `• Digite: *.calc 35* ou *.calc 80*\n` +
                            `• Ou pergunte: *quanto dá 35 mt?*\n` +
                            `• Ou envie apenas o valor: *35 mt*\n\n` +
                            `⚡ _Aceitamos qualquer valor a partir de 5 MT com ativação automática 24h!_`
                        );
                        continue;
                    }

                    // Detetar consultas: .calc 19, quantos megas terá com 19mt, quanto dá 19 mt, 19 mt dá quantos megas, 19 mt
                    let valorConsultaCalc = null;
                    const cleanSemAcento = cleanText.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

                    const mCalcCmd = cleanSemAcento.match(/^[.!/#]?(?:calc|calcular|calcula)\s+(\d+)\s*(?:mt|mzn|meticais)?$/i);
                    const mQuantosMegas = cleanSemAcento.match(/quantos?\s+(?:megas?|mb|mbs|gigas?|gb|gbs)?.*?(?:com|para|de|por|\s)\s*(\d+)\s*(?:mt|mzn|meticais|\b)/i);
                    const mSePagar = cleanSemAcento.match(/(?:se\s+)?(?:pagar|mandar|enviar|transferir|depositar)\s+(\d+)\s*(?:mt|mzn|meticais)?.*?(?:megas?|mb|gigas?|gb|quanto)/i);
                    const mQuantoDa = cleanSemAcento.match(/^quanto\s+(?:da|e|fica|custa|rende|vale)\s+(\d+)\s*(?:mt|mzn|meticais)?\??$/i);
                    const mInvertido = cleanSemAcento.match(/^(\d+)\s*(?:mt|mzn|meticais)\s+(?:da|sao|rende|vale|equivale|tem|recebo)/i);
                    const mValorPuro = cleanSemAcento.match(/^(\d+)\s*(?:mt|mzn|meticais)$/i);

                    if (mCalcCmd) valorConsultaCalc = parseInt(mCalcCmd[1]);
                    else if (mQuantosMegas && mQuantosMegas[1]) valorConsultaCalc = parseInt(mQuantosMegas[1]);
                    else if (mSePagar && mSePagar[1]) valorConsultaCalc = parseInt(mSePagar[1]);
                    else if (mQuantoDa) valorConsultaCalc = parseInt(mQuantoDa[1]);
                    else if (mInvertido) valorConsultaCalc = parseInt(mInvertido[1]);
                    else if (mValorPuro) {
                        const vp = parseInt(mValorPuro[1]);
                        if (vp >= 5 && vp <= 5000) valorConsultaCalc = vp;
                    }

                    if (valorConsultaCalc && valorConsultaCalc >= 5) {
                        const pkg = buscarPacotePorValor(valorConsultaCalc, jid);
                        if (pkg && pkg.mb > 0) {
                            const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();
                            const volFormatado = pkg.mb >= 1024 ? `${(pkg.mb / 1024).toFixed(1)} GB` : `${pkg.mb} MB`;
                            const taxaMbMt = (pkg.mb / valorConsultaCalc).toFixed(1);
                            const catNome = pkg.calculado ? 'Cálculo Proporcional Automático ⚡' : (pkg.tipo === '24hrs' ? 'Pacote Diário (24h)' : (pkg.tipo === 'semanal' ? 'Pacote Semanal (7 dias)' : 'Pacote Mensal'));

                            await reply(
                                `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                                `  🧮 *CÁLCULO DE MEGAS AXION* ⚡\n` +
                                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                `Para o valor de *${valorConsultaCalc} MT*, você recebe:\n\n` +
                                `╭─────────────────────────────╮\n` +
                                `│ 💰 *Valor Pago:* *${valorConsultaCalc} MT*\n` +
                                `│ 📦 *Recebe:* *${volFormatado}* (${pkg.mb} MB)\n` +
                                `│ ⏱️ *Validade:* 24 Horas\n` +
                                `│ 📈 *Rendimento:* ~${taxaMbMt} MB por MT\n` +
                                `│ 🏷️ *Categoria:* ${catNome}\n` +
                                `╰─────────────────────────────╯\n\n` +
                                `⚡ *COMO ATIVAR AGORA:*\n` +
                                `1️⃣ Transfira *${valorConsultaCalc} MT* para uma das contas:\n` +
                                `   🔴 *M-Pesa:* \`${mpesa_num}\` (${mpesa_name})\n` +
                                `   🟡 *e-Mola:* \`${emola_num}\` (${emola_name})\n` +
                                `2️⃣ Envie a confirmação (SMS ou print) aqui com o seu número Vodacom na última linha.\n` +
                                `3️⃣ O robô ativa os teus megas no mesmo segundo! 🚀`
                            );
                            continue;
                        }
                    }

                    // ── 12. TABELA DE ESTUDANTES (OPÇÃO 3) ────────────────────────────
                    if (opcaoMenuNum === '3' || ['3', '3️⃣', 'estudante', 'estudantes', 'escola', 'escolar'].includes(cleanCmd) || cleanText.includes('estudante')) {
                        await reply(gerarMenuEstudante());
                        continue;
                    }

                    // ── 13. MENU / TABELA ORIGINAL (OPÇÃO 1) ──────────────────────────
                    const ehPedidoMenu = (opcaoMenuNum === '1') || [
                        '1', '1️⃣', 'menu', 'tabela', 'tabelas', 'pacote', 'pacotes', 'plano', 'planos',
                        'preco', 'precos', 'preço', 'preços', 'valores', 'megas', 'gigas', 'comprar'
                    ].includes(cleanCmd) ||
                        cleanCmd === 'menu' || cleanCmd.startsWith('menu ') ||
                        cleanCmd.startsWith('tabela ') || cleanCmd.startsWith('preço') || cleanCmd.startsWith('preco') ||
                        cleanText.includes('tabela') ||
                        cleanText.includes('preco') ||
                        cleanText.includes('preço') ||
                        cleanText.includes('pacote') ||
                        cleanText.includes('valores') ||
                        cleanText.includes('como comprar') ||
                        cleanText.includes('quero comprar') ||
                        cleanText.includes('manda a tabela') ||
                        cleanText.includes('manda tabela') ||
                        cleanText.includes('quero megas') ||
                        cleanText.includes('tem megas');

                    if (ehPedidoMenu) {
                        addLog(`📋 [RESPONDENDO] Menu/Tabela enviado para ${jid}`);
                        await reply(gerarMenuOriginal(jid));
                        continue;
                    }

                    // ── 14. PAGAMENTO ORIGINAL (OPÇÃO 2) ──────────────────────────────
                    const ehPedidoPagamento = (opcaoMenuNum === '2') || [
                        '2', '2️⃣', 'pagamento', 'pagar', 'conta', 'contas', 'mpesa', 'emola', 'dados de pagamento'
                    ].includes(cleanCmd) ||
                        cleanCmd.startsWith('pagamento') ||
                        cleanText.includes('pagamento') ||
                        cleanText.includes('como pagar') ||
                        cleanText.includes('formas de pagamento') ||
                        cleanText.includes('dados de pagamento') ||
                        cleanText.includes('numero de pagamento') ||
                        cleanText.includes('número de pagamento');

                    if (ehPedidoPagamento) {
                        addLog(`💳 [RESPONDENDO] Formas de Pagamento enviadas para ${jid}`);
                        await reply(gerarMensagemPagamento(nomeCliente));
                        continue;
                    }

                    // ── 15. SUPORTE & AJUDA (OPÇÃO 5 OU QUANDO NÃO RECEBEU O PACOTE) ──
                    const ehPedidoSuporte = (opcaoMenuNum === '5') || ['5', '5️⃣', 'suporte', 'ajuda', 'socorro', 'contato', 'contacto', 'admin'].includes(cleanCmd);
                    const ehReclamacaoPacote = [
                        'nao recebi', 'não recebi', 'nao chegou', 'não chegou', 'ainda nao', 'ainda não',
                        'cade meu', 'cadê meu', 'onde esta meu', 'onde está o meu', 'nao ativou', 'não ativou',
                        'nao funciona', 'não funciona', 'demora', 'pacote nao', 'pacote não', 'sem megas', 'sem internet'
                    ].some(frase => cleanText.includes(frase));

                    if (ehPedidoSuporte || ehReclamacaoPacote) {
                        await reply(gerarMensagemSuporte(nomeCliente));
                        continue;
                    }

                    // ── 16.5 GUIA DE CONFIGURAR NÚMERO / RECEPTOR PADRÃO (OPÇÃO 7) ──
                    const ehConsultaConfigurarNumero = (opcaoMenuNum === '7') || [
                        '7', '7️⃣', 'configurar', 'configurar numero', 'configurarnumero', 'como configurar', 'como configurar numero',
                        'como configurar meu numero', 'ajuda configurar', 'guia configurar', 'recarga automatica', 'sem comprovativo',
                        'recarga direta', 'envio automatico'
                    ].includes(cleanCmd) ||
                        cleanText.includes('como configurar numero') ||
                        cleanText.includes('como configurar o numero') ||
                        cleanText.includes('como configurar meu numero') ||
                        cleanText.includes('configurar meu numero') ||
                        cleanText.includes('recarga automatica sem comprovativo');

                    if (ehConsultaConfigurarNumero) {
                        await reply(gerarGuiaConfigurarNumero(senderNumber));
                        continue;
                    }

                    // ── 16. GUIA DO TXENECO / CRÉDITO DE INTERNET (OPÇÃO 6) ──────────
                    const ehConsultaTxeneco = (opcaoMenuNum === '6') || [
                        '6', '6️⃣', 'txeneca', 'txeneco', 'txenecar', 'txenekar', 'tcheneca', 'tcheneco', 'tchenecar',
                        'emprestimo', 'emprestimos', 'empréstimo', 'empréstimos', 'credito', 'crédito', 'adiantamento'
                    ].includes(cleanCmd) ||
                        cleanText.includes('como funciona o txeneca') ||
                        cleanText.includes('como funciona txeneca') ||
                        cleanText.includes('o que e txeneca') ||
                        cleanText.includes('o que é txeneca') ||
                        cleanText.includes('o que e o txeneca') ||
                        cleanText.includes('o que é o txeneca') ||
                        cleanText.includes('taxa do txeneca') ||
                        cleanText.includes('taxa txeneca') ||
                        cleanText.includes('quando pagar txeneca') ||
                        cleanText.includes('como pagar txeneca') ||
                        cleanText.includes('quando pagar') ||
                        cleanText.includes('regras txeneca') ||
                        cleanText.includes('como txenecar') ||
                        cleanText.includes('quero txenecar') ||
                        cleanText.includes('quero credito') ||
                        cleanText.includes('quero crédito') ||
                        cleanText.includes('posso txenecar');

                    if (ehConsultaTxeneco) {
                        addLog(`⚡ [RESPONDENDO] Guia e Info de Txeneco enviado para ${jid}`);
                        await reply(gerarInfoTxenecoCompleta(senderNumber));
                        continue;
                    }

                    // ── 15.1 PEDIDO DO LINK DO GRUPO OFICIAL ────────────────
                    const ehPedidoLinkGrupo = [
                        'link', 'link do grupo', 'link de grupo', 'link grupo', 'grupo', 'grupos',
                        'grupo vip', 'grupo oficial', 'mandar link', 'manda link', 'manda o link',
                        'manda me o link', 'mande o link', 'envia o link', 'envia link', 'qual e o grupo',
                        'qual e o link', 'tem grupo', 'tem grupo de whatsapp', 'entrar no grupo'
                    ].includes(cleanCmd) ||
                        /\b(?:link\s+do\s+grupo|link\s+grupo|entrar\s+no\s+grupo|grupo\s+vip|grupo\s+oficial|manda(?:r)?\s+(?:o\s+)?link|envia(?:r)?\s+(?:o\s+)?link)\b/i.test(cleanText);

                    if (ehPedidoLinkGrupo) {
                        const linkOficialGrupo = DYN_CFG.LINK_GRUPO_OFICIAL || 'https://chat.whatsapp.com/IZHBcmGSo0fFH3QNoEHokT';
                        await reply(
                            `🌐 *GRUPO OFICIAL AXION — VENDAS E PROMOÇÕES* 🚀\n` +
                            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                            `Entre agora no nosso grupo oficial para receber ofertas exclusivas, recargas super rápidas e atendimento 24/7:\n\n` +
                            `👉 ${linkOficialGrupo}\n\n` +
                            `_Seja bem-vindo(a) à melhor e mais rápida rede de recargas!_ ✨`
                        );
                        continue;
                    }


                    // ── 16. SAUDAÇÃO / BOAS VINDAS PADRÃO (PRIVADO OU SAUDAÇÃO EXPLÍCITA) ─
                    const isGroupMsg = jid.endsWith('@g.us');
                    const textNorm = (cleanText || '')
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .replace(/[^\w\s]/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim();

                    // Detectar agradecimentos
                    const ehAgradecimentoWa = /^(?:obrigado|obrigada|obg|obgd|valeu|mto obg|mt obg|muito obrigado|muito obrigada|obrigadissimo|obrigadissima|thanks|thank you|ngiyabonga|enkosi|inkomu)(?:[\s!.]*$)/i.test(textNorm) ||
                        /^(?:ficou bom|chegou|recebi|ja recebi|ja chegou|funcionou|deu certo|esta a funcionar|a funcionar|megas chegaram|chegaram os megas)(?:[\s!.]*$)/i.test(textNorm);

                    const ehDespedidaWa = /^(?:tchau|xau|ate logo|ate amanha|ate breve|ate ja|adeus|bye|ciao|fui|saindo|boa noite obg|boa noite obrigado|ate|falou|vlw|flw)(?:[\s!.]*$)/i.test(textNorm);

                    const ehPositivoWa = /^(?:ok|okay|certo|entendido|perfeito|combinado|pode|sim|claro|com certeza|confirmo|confirmado|beleza|show|otimo|optimo|excelente|fixe|muito bom|boa|bom)(?:[\s!.]*$)/i.test(textNorm) && textNorm.length <= 20;

                    const regexSaudacao = /^(?:ola|oi+|bom dia|boa tarde|boa noite|bom dm|boa td|boa nt|tudo bem|td bem|tudo bom|opa|salve|alo|hello|hi|eae|eai|e ai|start|iniciar|comecar|ajuda|info|ajude|menu)(?:\s|$)/i;
                    const ehSaudacaoExplicita = regexSaudacao.test(textNorm) ||
                        /^(?:ola|oi+|opa|salve)\s+(?:tudo bem|como esta|amigo|mano|irmao|boa|bom)/i.test(textNorm) ||
                        /^(?:como esta|tudo bem|td bem)\??$/i.test(textNorm) ||
                        ['preciso de megas', 'quero megas', 'comprar', 'quero net', 'preciso de net', 'quero comprar', 'como comprar', 'como funciona', 'quanto custa', 'preco', 'precos'].some(w => textNorm.startsWith(w));

                    if (ehAgradecimentoWa) {
                        addLog(`🙏 [AGRADECIMENTO] Resposta humana para ${jid}`);
                        await reply(gerarRespostaAgradecimento(nomeCliente));
                        continue;
                    }
                    if (ehDespedidaWa) {
                        addLog(`👋 [DESPEDIDA] Resposta de despedida para ${jid}`);
                        await reply(gerarRespostaDespedida(nomeCliente));
                        continue;
                    }
                    if (ehPositivoWa && !isGroupMsg) {
                        addLog(`✅ [POSITIVO] Resposta positiva para ${jid}`);
                        await reply(gerarRespostaPositiva(nomeCliente));
                        continue;
                    }
                    if (ehSaudacaoExplicita) {
                        if (isLicenseModeAllowed('atendente') && geminiAI.isConfigured()) {
                            const health = await getSystemHealthSummary();
                            const respIA = await geminiAI.cerebroGemini(senderNumber, cleanText, {
                                nomeCliente,
                                modoManutencao,
                                isMaster: senderIsMaster,
                                systemHealth: health.summaryText
                            });
                            if (respIA) {
                                addLog(`🧠 [SAUDAÇÃO IA] Resposta humana Gemini para ${jid}`);
                                await reply(respIA);
                                continue;
                            }
                        }
                        addLog(`👋 [SAUDAÇÃO] Mensagem padrão de boas-vindas enviada para ${jid}`);
                        await reply(gerarMensagemBoasVindas(nomeCliente, senderNumber, jid, rawLidClean));
                        continue;
                    }

                    // ── 17. MENSAGEM DIRECIONADA OU PERGUNTAS AO BOT NO GRUPO ──
                    if (isGroupMsg) {
                        const myJidNumber = sock?.user?.id ? sock.user.id.split(':')[0].replace(/\D/g, '') : '258876692062';
                        const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
                        const mentionedJids = (contextInfo?.mentionedJid || []).map(j => String(j).replace(/\D/g, ''));

                        const isCallToBot = mentionedJids.some(m => m.includes(myJidNumber)) ||
                            text.includes(myJidNumber) ||
                            /^(?:@?bot|axion|kelven|ka-?net|jarvis)[,:\s]/i.test(cleanCmd) ||
                            /^(?:@?bot|axion|kelven|ka-?net|jarvis)$/i.test(cleanCmd) ||
                            /\b(?:kelven|axion|ka-?net|jarvis)\b/i.test(cleanCmd) ||
                            cleanText.startsWith('@bot') ||
                            cleanText.startsWith('bot ') ||
                            cleanText === 'bot';

                        const queryGroup = cleanCmd.replace(/^(?:@?bot|axion|kelven|ka-?net)[,:\s]*/i, '').trim();

                        // Resposta instantânea de Status Online no grupo
                        if (isPerguntaOnlineBot(queryGroup || cleanCmd) && (isCallToBot || isPerguntaOnlineBot(cleanCmd))) {
                            addLog(`🟢 [STATUS ON GRUPO] Respondendo para ${senderNumber} em ${jid}`);
                            await reply(await gerarRespostaStatusOnline(jid));
                            continue;
                        }

                        // Resposta instantânea se Pode Comprar no grupo
                        if (isPerguntaComprarBot(queryGroup || cleanCmd) && (isCallToBot || isPerguntaComprarBot(cleanCmd))) {
                            addLog(`🛒 [POSSO COMPRAR GRUPO] Respondendo para ${senderNumber} em ${jid}`);
                            await reply(await gerarRespostaPossoComprar(jid));
                            continue;
                        }

                        if (isCallToBot) {
                            if (queryGroup === 'menu' || queryGroup === 'ajuda') {
                                addLog(`📢 [BOT MENCIONADO EM GRUPO] Enviando menu para ${jid}`);
                                await reply(gerarMenuOriginal(jid));
                                continue;
                            }
                            if (isLicenseModeAllowed('atendente') && geminiAI.isConfigured()) {
                                const promptGrupo = queryGroup || (senderIsMaster ? 'Oi Kelven' : text);
                                const health = await getSystemHealthSummary();
                                addLog(`🧠 [GEMINI BRAIN GRUPO] Respondendo: "${promptGrupo}" para ${senderNumber} (master=${senderIsMaster})`);
                                const respostaIa = await geminiAI.cerebroGemini(senderNumber, promptGrupo, {
                                    nomeCliente,
                                    modoManutencao,
                                    isMaster: senderIsMaster,
                                    systemHealth: health.summaryText
                                });
                                if (respostaIa) {
                                    await reply(respostaIa);
                                    continue;
                                }
                            }
                            await reply(senderIsMaster ? 'Sim Boss, estou aqui! Como posso ajudar?' : gerarMenuOriginal(jid));
                            continue;
                        }

                        // Se for mensagem de grupo comum e não bateu nenhum comando/comprovativo/menu, ignorar para não poluir
                        addLog(`ℹ️ [GRUPO DESCARTADO] Sem comando reconhecido: "${cleanCmd}" em ${jid}`);
                        continue;
                    }

                    // Se for __gemini_visual_query__ (imagem que não era comprovativo de pagamento):
                    if (text === '__gemini_visual_query__') {
                        if (geminiAI.isConfigured()) {
                            await reply(
                                `📸 *Imagem recebida!*\n\n` +
                                `Não consegui identificar um comprovativo válido de *M-Pesa* ou *e-Mola* nesta imagem.\n\n` +
                                `💡 *Dica:* Envie o print nítido do SMS onde apareça o valor (MT) e o código da transação.`
                            );
                        }
                        continue;
                    }

                    // Respostas instantâneas no privado: "estão on?", "posso comprar?", etc.
                    if (isPerguntaOnlineBot(cleanCmd)) {
                        addLog(`🟢 [STATUS ON PRIVADO] Respondendo para ${senderNumber}`);
                        await reply(await gerarRespostaStatusOnline(jid));
                        continue;
                    }

                    if (isPerguntaComprarBot(cleanCmd)) {
                        addLog(`🛒 [POSSO COMPRAR PRIVADO] Respondendo para ${senderNumber}`);
                        await reply(await gerarRespostaPossoComprar(jid));
                        continue;
                    }

                    // Se for mensagem privada e for conversacional (ou chamar pelo nome/master), acionar J.A.R.V.I.S. / Cérebro Gemini!
                    const isChamadoPorNome = /\b(?:kelven|axion|ka-?net|bot|jarvis)\b/i.test(cleanCmd);
                    if (senderIsMaster && cleanCmd && !/^[.!/#]/.test(cleanCmd)) {
                        const waJarvis = getWhatsAppJarvis();
                        if (waJarvis && waJarvis.isConfigured()) {
                            try {
                                addLog(`🤖 [JARVIS WA MASTER] ${senderNumber}: "${cleanCmd}"`);
                                const jRes = await waJarvis.ask({
                                    sessionId: `wa-${senderNumber}`,
                                    message: cleanCmd
                                });
                                if (jRes && jRes.reply) {
                                    await reply(jRes.reply);
                                    continue;
                                }
                            } catch (jErr) {
                                addLog(`⚠️ [JARVIS WA MASTER ERRO]: ${jErr.message}`);
                            }
                        }
                    }
                    if (geminiAI.isConfigured() && (geminiAI.isMensagemConversacional(cleanCmd) || isChamadoPorNome || senderIsMaster)) {
                        const health = await getSystemHealthSummary();
                        addLog(`🧠 [GEMINI BRAIN PRIVADO] Conversando com ${senderNumber} (${nomeCliente}, master=${senderIsMaster}): "${cleanCmd}"`);
                        const respostaIa = await geminiAI.cerebroGemini(senderNumber, cleanCmd, {
                            nomeCliente,
                            modoManutencao,
                            isMaster: senderIsMaster,
                            systemHealth: health.summaryText
                        });
                        if (respostaIa) {
                            await reply(respostaIa);
                            continue;
                        }
                    }

                    // Não enviar menu de boas-vindas se for comando de administrador ou anticoncorrência
                    if (/^[.!/]?(ext|extrair|blacklist|concorrente|expulsar)/i.test(cleanText)) {
                        continue;
                    }

                    // No privado, se o cliente mandar algo desconhecido, enviar as boas-vindas de suporte
                    await reply(gerarMensagemBoasVindas(nomeCliente, senderNumber, jid, rawLidClean));
                }
            } catch (err) {
                addLog(`❌ [ERRO MSG]: ${err.message}`);
                console.error('❌ [BAILEYS MSG ERROR]:', err);
            }
        });

    } catch (e) {
        isConnecting = false;
        console.error('❌ [BAILEYS INIT ERROR]:', e);
        setTimeout(() => startWhatsApp(orderDispatchCallback), 10000);
    }
}

function getStatus() {
    return {
        status: connectionStatus,
        user: connectedUser,
        hasQr: !!currentQrBase64,
        qrImage: currentQrBase64,
        modoManutencao,
        gruposFechados: DYN_CFG.GRUPOS_FECHADOS || []
    };
}

async function sendTextMessage(jid, text, options = {}) {
    if (sock && connectionStatus === 'connected') {
        const payload = typeof text === 'string' ? { text } : { ...text };
        if (options && options.mentions && Array.isArray(options.mentions)) {
            payload.mentions = options.mentions;
        } else if (typeof payload.text === 'string') {
            const matches = payload.text.match(/@(\d{9,15})/g);
            if (matches) {
                payload.mentions = matches
                    .map(m => m.replace('@', ''))
                    .filter(num => (num.length === 12 && num.startsWith('258')) || num.length === 9)
                    .map(num => (num.startsWith('258') ? num : '258' + num) + '@s.whatsapp.net');
            }
        }
        return await sock.sendMessage(jid, payload);
    }
    return false;
}

async function getGroups() {
    if (sock && connectionStatus === 'connected') {
        try {
            const groups = await sock.groupFetchAllParticipating();
            return Object.values(groups).map(g => ({
                jid: g.id,
                name: g.subject || 'Grupo Sem Nome',
                participants_count: (g.participants || []).length,
                creation: g.creation,
                owner: g.owner || g.subjectOwner
            }));
        } catch (e) {
            console.error('⚠️ [BAILEYS] Erro ao buscar grupos participantes:', e.message);
        }
    }
    return [];
}

/**
 * 🛡️ ANTICONCORRÊNCIA: Varre TODOS os grupos administrados pelo bot principal
 * e remove na hora qualquer participante que esteja na blacklist!
 */
async function expurgarConcorrentesDeTodosGrupos() {
    if (!sock || connectionStatus !== 'connected') {
        return { success: false, mensagem: 'Bot principal do Axion não está conectado.' };
    }

    const blacklist = carregarBlacklistConcorrentes();
    if (blacklist.size === 0) {
        return { success: true, totalRemovidos: 0, mensagem: 'Blacklist está vazia. Nenhum concorrente a remover.' };
    }

    try {
        const groups = await sock.groupFetchAllParticipating();
        let totalRemovidosGeral = 0;
        const gruposAfetados = [];

        for (const [gid, g] of Object.entries(groups)) {
            // Verificar se o bot é admin deste grupo
            const myJid = sock.user?.id ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : null;
            const participants = g.participants || [];
            const botParticipant = participants.find(p => p.id && (p.id.split(':')[0] === myJid?.split('@')[0] || p.id === myJid));
            const botIsAdmin = botParticipant && (botParticipant.admin === 'admin' || botParticipant.admin === 'superadmin');

            if (!botIsAdmin) continue; // Só pode remover se o bot for admin do grupo

            const aRemoverDesteGrupo = [];
            for (const p of participants) {
                const num = String(p.id || '').split('@')[0].replace(/\D/g, '');
                if (blacklist.has(num)) {
                    aRemoverDesteGrupo.push(p.id);
                }
            }

            if (aRemoverDesteGrupo.length > 0) {
                try {
                    await sock.groupParticipantsUpdate(gid, aRemoverDesteGrupo, 'remove');
                    totalRemovidosGeral += aRemoverDesteGrupo.length;
                    gruposAfetados.push(`${g.subject || gid} (${aRemoverDesteGrupo.length})`);
                    console.log(`🚨 [ANTICONCORRÊNCIA AUTO-EXPULSÃO] Removidos ${aRemoverDesteGrupo.length} concorrentes de "${g.subject}"`);
                } catch (eRem) {
                    console.warn(`⚠️ [ANTICONCORRÊNCIA AUTO-EXPULSÃO] Falha ao remover de ${gid}:`, eRem.message);
                }
            }
        }

        return {
            success: true,
            totalRemovidos: totalRemovidosGeral,
            gruposAfetados,
            mensagem: totalRemovidosGeral > 0
                ? `🚨 *EXPULSÃO AUTOMÁTICA EM MASSA!*\n\nForam expulsos na hora *${totalRemovidosGeral}* membros concorrentes dos seus grupos:\n• ` + gruposAfetados.join('\n• ')
                : `✅ Nenhum concorrente da lista negra estava presente nos seus grupos.`
        };
    } catch (e) {
        console.error('❌ [ANTICONCORRÊNCIA EXPURGO GERAL ERRO]:', e.message);
        return { success: false, mensagem: `Erro ao expulsar: ${e.message}` };
    }
}

/**
 * Ativa ou desativa o modo de manutenção global.
 * Bloqueia compras em grupos E em privado para todos os não-admins.
 */
function setModoManutencao(ativo) {
    modoManutencao = !!ativo;
    DYN_CFG.MODO_MANUTENCAO = modoManutencao;
    salvarBotConfig();
    return modoManutencao;
}

function getModoManutencao() {
    return modoManutencao;
}

/**
 * Silencia completamente o bot — ignora todas as mensagens de não-admins.
 * Útil para manutenção silenciosa ou quando o admin não quer resposta automática.
 */
function setBotSilenciado(ativo) {
    botSilenciado = !!ativo;
    global.KANET_BOT_SILENCIADO = botSilenciado;
    LOCAL_CFG.bot_silenciado = botSilenciado;
    try { salvarLocalConfig(); } catch (_) {}
    return botSilenciado;
}

function getBotSilenciado() {
    if (LOCAL_CFG && typeof LOCAL_CFG.bot_silenciado === 'boolean') {
        botSilenciado = LOCAL_CFG.bot_silenciado;
        global.KANET_BOT_SILENCIADO = botSilenciado;
    }
    return botSilenciado;
}

/**
 * Ativa ou desativa vendas para um grupo específico.
 * Quando fechado, o bot ignora mensagens de não-admins nesse grupo.
 * @returns {boolean} true = grupo agora fechado, false = grupo agora aberto
 */
function toggleGrupoFechado(jid) {
    if (!DYN_CFG.GRUPOS_FECHADOS) DYN_CFG.GRUPOS_FECHADOS = [];
    const idx = DYN_CFG.GRUPOS_FECHADOS.indexOf(jid);
    if (idx === -1) {
        DYN_CFG.GRUPOS_FECHADOS.push(jid);
    } else {
        DYN_CFG.GRUPOS_FECHADOS.splice(idx, 1);
    }
    salvarBotConfig();
    return DYN_CFG.GRUPOS_FECHADOS.includes(jid);
}

function getJidForOrder(orderId) {
    if (!orderId) return null;
    for (const [txnId, reg] of transacoesProcessadasMap.entries()) {
        if (orderId.includes(txnId)) return reg.jid;
    }
    const v = historicoVendas.find(x => x.orderId === orderId);
    if (v && v.jid) return v.jid;
    return null;
}

/**
 * Processa a ativação quando a operadora confirma o pagamento (M-Pesa / e-Mola)
 */
async function processarPedidoAguardandoConfirmado(item, valorPago, metodo, smsOperadoraParam = null) {
    try {
        const smsOperadora = smsOperadoraParam || findSmsPayment(item.txn_id) || (item.ref ? findSmsPayment(item.ref) : null);
        const smsRec = smsOperadora;
        if (smsRec) {
            smsRec.usado = true;
            smsRec.usadoPor = item.senderNumber;
            smsRec.usadoEm = Date.now();
            salvarSmsPayments();
        }

        const { supportNum } = getSuporteDetails();
        const metodoNome = (metodo || item.metodo) === 'emola' ? 'e-Mola' : 'M-Pesa';
        const pacoteFinal = item.pacote || (typeof buscarPacotePorValor === 'function' ? buscarPacotePorValor(valorPago, item.jid) : null) || { nome: `${valorPago} MT`, mb: Math.round((Number(valorPago) / 25) * 1024), tipo: 'diario' };
        const pacoteNome = (item.pacote && item.pacote.nome) || pacoteFinal.nome;
        const pacoteMb = (item.pacote && item.pacote.mb) ? item.pacote.mb : pacoteFinal.mb;
        const pacoteTipo = (item.pacote && item.pacote.tipo) ? item.pacote.tipo : (pacoteFinal.tipo || 'diario');

        if (item.numDestino) {
            const orderId = 'WA-' + item.txn_id + '-' + Date.now();

            if (sock) {
                await sock.sendMessage(item.jid, {
                    text: `✅ *PEDIDO RECEBIDO* ⚡\n` +
                        `━━━━━━━━━━━━━━━━━━\n` +
                        `📦 *Pacote:* *${pacoteNome}*\n` +
                        `📲 *Destino:* *${item.numDestino}*\n` +
                        `💳 *Valor:* *${valorPago} MT* (${metodoNome})\n` +
                        `🔖 *Ref:* \`${item.txn_id}\`\n` +
                        `━━━━━━━━━━━━━━━━━━\n` +
                        `🚀 *Ativação em andamento...*\n` +
                        `_Receberá a confirmação em instantes._`
                });
            }

            historicoVendas.push({
                orderId,
                numero: item.numDestino,
                mb: pacoteMb,
                valor: valorPago,
                timestamp: Date.now()
            });

            transacoesProcessadas.add(item.txn_id);
            transacoesProcessadasMap.set(item.txn_id, {
                sender: item.senderNumber,
                jid: item.jid,
                numeroDestino: item.numDestino,
                valor: valorPago,
                status: 'completed',
                timestamp: Date.now()
            });
            salvarTransacoes();

            const origemMsg = item.jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
            const tabelaOrigem = (item.pacote && item.pacote.origem === 'grupo_especifico') ? 'Tabela Exclusiva deste Grupo' : 'Tabela Padrão Geral';
            enviarNotificacaoGrupo(
                `🔔 *NOVO PEDIDO VALIDADO PELA OPERADORA* ⚡\n` +
                `━━━━━━━━━━━━━━━━━━\n` +
                `📋 *Ref:* \`${orderId}\`\n` +
                `📲 *Destino:* *${item.numDestino}*\n` +
                `📦 *Pacote:* *${pacoteNome}*\n` +
                `💳 *Valor:* *${valorPago} MT* (${metodoNome})\n` +
                `👤 *Cliente:* *${item.nomeCliente}* (${item.senderNumber})\n` +
                `🏢 *Origem:* *${origemMsg}*\n` +
                `🏷️ *Tabela:* *${tabelaOrigem}*\n` +
                `🕒 *Hora:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}\n` +
                `━━━━━━━━━━━━━━━━━━\n` +
                `⏳ *Status:* Validado via SMS da Operadora. Enviado para ativação USSD!`
            );

            if (orderDispatchCallback) {
                try {
                    if (item.rawLidClean && item.numDestino) {
                        const fullDest = item.numDestino.startsWith('258') ? item.numDestino : '258' + item.numDestino;
                        lidToPhoneMap.set(item.rawLidClean, fullDest);
                        customerServices.vincularLidTelefone(item.rawLidClean, item.numDestino);
                    }
                    if (item.rawLidClean && smsOperadora && smsOperadora.remetente) {
                        customerServices.vincularLidTelefone(item.rawLidClean, smsOperadora.remetente);
                    }
                } catch (lidErr) {
                    console.warn('⚠️ [LID VINCULAR] Erro ao vincular LID (ignorado):', lidErr.message);
                }

                try {
                    orderDispatchCallback({
                        orderId,
                        numero: item.numDestino,
                        quantidade: pacoteMb,
                        modo: pacoteTipo,
                        jid: item.jid,
                        sender: item.senderNumber,
                        senderJid: item.realSender || item.jid,
                        senderPhone: item.senderNumber, // Cliente é quem compra/paga, NUNCA o destinatário
                        senderName: item.nomeCliente,
                        txn_id: item.txn_id,
                        valor: valorPago
                    });
                    console.log(`🚀 [DESPACHO CELULARES SUCESSO] Ordem pós-operadora ${orderId} (${pacoteMb}MB para ${item.numDestino}) enviada à fila de ativação!`);
                } catch (dispErr) {
                    console.error(`❌ [ERRO DESPACHO CELULARES] Falha ao despachar ordem ${orderId}:`, dispErr);
                }
            } else {
                console.warn(`⚠️ [ORDER DISPATCH] orderDispatchCallback não está disponível para despachar ${orderId}!`);
            }
        } else {
            // ── VERIFICAR RECEPTOR CONFIGURADO VIA .configurar ──
            let receptorConfig = customerServices.obterReceptorPadrao(item.senderNumber);
            if (!receptorConfig && item.rawLidClean && lidToPhoneMap.has(item.rawLidClean)) {
                receptorConfig = customerServices.obterReceptorPadrao(lidToPhoneMap.get(item.rawLidClean));
            }
            if (!receptorConfig && smsOperadora && smsOperadora.remetente) {
                receptorConfig = customerServices.obterReceptorPadrao(smsOperadora.remetente);
            }
            if (receptorConfig && receptorConfig.targetPhone) {
                const numReceptor = receptorConfig.targetPhone;
                const orderId = 'WA-' + item.txn_id + '-' + Date.now();
                console.log(`⚡ [AUTO-RECEPTOR SMS] Operadora confirmou para ${item.senderNumber} → receptor fixo: ${numReceptor}`);

                registrarTransacaoAutoReceptor(item.txn_id, numReceptor, parseFloat(valorPago), item.senderNumber);

                historicoVendas.push({
                    orderId,
                    numero: numReceptor,
                    mb: pacoteMb,
                    valor: parseFloat(valorPago),
                    timestamp: Date.now()
                });

                const origemMsg = item.jid.endsWith('@g.us') ? 'Grupo WhatsApp' : 'Privado';
                enviarNotificacaoGrupo(
                    `🔔 *NOVO PEDIDO (AUTO-RECEPTOR + OPERADORA)* ⚡\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `📋 *Ref:* \`${orderId}\`\n` +
                    `📲 *Destino (Receptor Fixo):* *${numReceptor}*\n` +
                    `📦 *Pacote:* *${pacoteNome}*\n` +
                    `💳 *Valor:* *${valorPago} MT* (${metodoNome})\n` +
                    `👤 *Pagador:* *${item.nomeCliente}* (${item.senderNumber})\n` +
                    `🏢 *Origem:* *${origemMsg}*\n` +
                    `🕒 *Hora:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `⚡ *Status:* Validado pela operadora + receptor fixo aplicado!`
                );

                if (sock) {
                    await sock.sendMessage(item.jid, {
                        text: `✅ *PEDIDO AUTOMÁTICO CONFIRMADO* ⚡\n` +
                            `━━━━━━━━━━━━━━━━━━\n` +
                            `📦 *Pacote:* *${pacoteNome}*\n` +
                            `📲 *Receptor Fixo:* *${numReceptor}*\n` +
                            `💳 *Valor:* *${valorPago} MT* (${metodoNome})\n` +
                            `🔖 *Ref:* \`${item.txn_id}\`\n` +
                            `━━━━━━━━━━━━━━━━━━\n` +
                            `🚀 *Ativação automática em andamento!*\n` +
                            `_Receptor fixo ativo — sem necessidade de enviar número!_`
                    });
                }

                if (orderDispatchCallback) {
                    try {
                        orderDispatchCallback({
                            orderId,
                            numero: numReceptor,
                            quantidade: pacoteMb,
                            modo: pacoteTipo,
                            jid: item.jid,
                            sender: item.senderNumber,
                            senderJid: item.realSender || item.jid,
                            senderPhone: item.senderNumber,
                            senderName: item.nomeCliente,
                            txn_id: item.txn_id,
                            valor: valorPago
                        });
                        console.log(`🚀 [DESPACHO CELULARES SUCESSO] Ordem auto-receptor ${orderId} (${pacoteMb}MB para ${numReceptor}) enviada à fila de ativação!`);
                    } catch (dispErr) {
                        console.error(`❌ [ERRO DESPACHO CELULARES] Falha ao despachar ordem auto-receptor ${orderId}:`, dispErr);
                    }
                } else {
                    console.warn(`⚠️ [ORDER DISPATCH] orderDispatchCallback não está disponível para despachar auto-receptor ${orderId}!`);
                }
                return;
            }

            // Sem receptor configurado — pedir o número ao cliente
            const pendingKey = `${item.jid}:${item.senderNumber}`;
            pendingPayments.set(pendingKey, {
                txn_id: item.txn_id,
                valor: valorPago,
                metodo: item.metodo,
                senderName: item.nomeCliente,
                senderNumber: item.senderNumber,
                rawLidClean: item.rawLidClean,
                realSender: item.realSender,
                pacote: item.pacote || pacoteFinal,
                aguardando_numero: true
            });

            transacoesProcessadas.add(item.txn_id);
            transacoesProcessadasMap.set(item.txn_id, {
                sender: item.senderNumber,
                jid: item.jid,
                valor: valorPago,
                status: 'locked',
                timestamp: Date.now()
            });
            salvarTransacoes();

            if (sock) {
                await sock.sendMessage(item.jid, {
                    text: `✅ *COMPROVATIVO VALIDADO* ⚡\n` +
                        `━━━━━━━━━━━━━━━━━━\n`
                        +
                        `📦 *Pacote:* *${pacoteNome}* (${pacoteMb} MB)\n` +
                        `💳 *Valor:* *${valorPago} MT* (${metodoNome})\n` +
                        `🔖 *Ref:* \`${item.txn_id}\`\n` +
                        `━━━━━━━━━━━━━━━━━━\n` +
                        `📲 *Para qual número enviar?*\n` +
                        `_Responda com o número Vodacom (ex: 84XXXXXXX)_`
                });
            }
        }
    } catch (e) {
        console.error('❌ Erro ao processar pedido confirmado pós-operadora:', e);
    }
}

/**
 * Chamado quando um SMS real de dinheiro recebido chega via /api/sms/payment
 */
function registrarSmsPayment({ txn_id, valor, remetente, metodo, raw_sms }) {
    if (!txn_id) return;
    const cleanTxnId = String(txn_id).trim().toUpperCase();
    const vNum = parseFloat(valor);
    console.log(`💰 [SMS OPERADORA REGISTADO] Ref: ${cleanTxnId} | Valor: ${vNum} MT | Remetente: ${remetente} (${metodo})`);

    let existing = findSmsPayment(cleanTxnId);
    if (!existing) {
        existing = {
            txn_id: cleanTxnId,
            valor: vNum,
            remetente: remetente || '',
            metodo: metodo || 'mpesa',
            raw_sms: raw_sms || '',
            timestamp: Date.now(),
            usado: false
        };
        smsPaymentsMap.set(cleanTxnId, existing);
        salvarSmsPayments();
    }

    // Se houver algum cliente aguardando no status "Aguardando Confirmação da Operadora":
    const matchAguardando = findItemAguardandoOperadora(cleanTxnId);
    if (matchAguardando) {
        const { key, item } = matchAguardando;
        aguardandoOperadora.delete(key);
        salvarAguardandoOperadora();
        if (item.timer) {
            clearTimeout(item.timer);
            item.timer = null;
        }

        console.log(`🎉 [OPERADORA VALIDOU] Cliente ${item.senderNumber} estava aguardando ref ${item.txn_id || key} (SMS ref: ${cleanTxnId}). Processando imediatamente!`);
        processarPedidoAguardandoConfirmado(item, vNum, metodo || item.metodo, existing);
    }
}

function registrarTransacaoAutoReceptor(cleanTxnId, targetPhone, valor, payerPhone) {
    if (!cleanTxnId) return;
    const txnClean = String(cleanTxnId).trim().toUpperCase();
    transacoesProcessadas.add(txnClean);
    transacoesProcessadasMap.set(txnClean, {
        status: 'completed',
        isAutoReceptor: true,
        autoTarget: targetPhone,
        numeroDestino: targetPhone,
        valor: Number(valor),
        sender: payerPhone,
        completedAt: Date.now()
    });
    const smsRec = findSmsPayment(txnClean);
    if (smsRec) {
        smsRec.usado = true;
        smsRec.usadoPor = `auto_receptor_${targetPhone}`;
        smsRec.usadoEm = Date.now();
    }
    salvarTransacoes();
    salvarSmsPayments();
    console.log(`⚡ [AUTO-RECEPTOR REGISTADO] Ref: ${txnClean} vinculada a ${targetPhone}`);
}

function registrarTransacaoComoUsada(cleanTxnId, targetPhone, valor, canal = 'sms', payerPhone = '') {
    if (!cleanTxnId) return;
    const txnClean = String(cleanTxnId).trim().toUpperCase();
    transacoesProcessadas.add(txnClean);
    transacoesProcessadasMap.set(txnClean, {
        status: 'completed',
        canal,
        numeroDestino: targetPhone,
        valor: Number(valor),
        sender: payerPhone,
        timestamp: Date.now(),
        completedAt: Date.now()
    });
    const smsRec = findSmsPayment(txnClean);
    if (smsRec) {
        smsRec.usado = true;
        smsRec.usadoPor = `${canal}_${targetPhone}`;
        smsRec.usadoEm = Date.now();
    }
    salvarTransacoes();
    salvarSmsPayments();
    console.log(`🔒 [ANTI-FRAUDE CROSS-CHANNEL] Transação ${txnClean} (${valor} MT) travada via canal ${canal} para ${targetPhone}`);
}

function isTransacaoJaUsada(cleanTxnId) {
    if (!cleanTxnId) return false;
    const txnClean = String(cleanTxnId).trim().toUpperCase();
    if (transacoesProcessadas.has(txnClean)) return true;
    for (const item of transacoesProcessadas) {
        if (matchTxnId(item, txnClean)) return true;
    }
    const reg = transacoesProcessadasMap.get(txnClean);
    if (reg && (reg.status === 'completed' || reg.status === 'locked')) return true;
    const smsRec = findSmsPayment(txnClean);
    if (smsRec && smsRec.usado) return true;
    return false;
}

async function resetSession(db) {
    console.log('🧹 [BAILEYS] Reset total de sessão WhatsApp solicitado.');
    try {
        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.ws?.close();
                sock.end?.(undefined);
            } catch (e) {
                console.warn('⚠️ [BAILEYS] Erro ao fechar socket no resetSession:', e.message);
            }
            sock = null;
        }
        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        }
        if (db) {
            try {
                const snap = await db.collection('whatsapp_cloud_auth').get();
                const b = db.batch();
                snap.docs.forEach(d => b.delete(d.ref));
                await b.commit();
            } catch (e) {
                console.warn('⚠️ [FIRESTORE] Erro ao deletar whatsapp_cloud_auth no resetSession:', e.message);
            }
        }
        connectionStatus = 'connecting';
        connectedUser = null;
        currentQrBase64 = null;
        isConnecting = false;
        reconnectAttempts = 0;
        setTimeout(() => startWhatsApp(orderDispatchCallback, db), 1500);
        return { success: true, message: 'Sessão limpa. Novo QR Code a ser gerado...' };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

/**
 * Altera as definições de todos ou de grupos específicos no WhatsApp para 'announcement' (apenas admins enviam mensagens)
 * e envia o comunicado com a mensagem/motivo especificado pelo operador.
 */
async function closeGroupsWithReason(motivo, targetJids = null) {
    if (!sock || connectionStatus !== 'connected') {
        throw new Error('WhatsApp não está conectado');
    }
    const allGroups = await getGroups();
    const jidsToClose = targetJids && Array.isArray(targetJids) && targetJids.length > 0
        ? targetJids
        : allGroups.map(g => g.jid);

    if (!DYN_CFG.GRUPOS_FECHADOS) DYN_CFG.GRUPOS_FECHADOS = [];
    const results = [];
    const msgTexto =
        `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  🛑 *GRUPO TEMPORARIAMENTE FECHADO* 🛑\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `📢 *Comunicado Oficial:*\n` +
        `${motivo || 'Atendimento suspenso temporariamente.'}\n\n` +
        `⏱️ *O bot informará assim que as vendas e o atendimento forem reabertos.*\n` +
        `_Agradecemos a compreensão de todos!_ 🙏`;

    for (const jid of jidsToClose) {
        try {
            // 1. Alterar definições do grupo no WhatsApp (apenas admins podem enviar mensagens)
            await sock.groupSettingUpdate(jid, 'announcement');

            // 2. Enviar mensagem explicativa no grupo
            await sock.sendMessage(jid, { text: msgTexto });

            // 3. Registar no estado interno do bot
            if (!DYN_CFG.GRUPOS_FECHADOS.includes(jid)) {
                DYN_CFG.GRUPOS_FECHADOS.push(jid);
            }
            results.push({ jid, ok: true });
        } catch (e) {
            console.error(`⚠️ [FECHAR GRUPO ERRO] ${jid}: ${e.message}`);
            results.push({ jid, ok: false, error: e.message });
        }
    }
    salvarBotConfig();
    return { count: results.filter(r => r.ok).length, total: jidsToClose.length, results };
}

/**
 * Reabre grupos no WhatsApp (not_announcement) permitindo que todos enviem mensagens
 * e notifica a reabertura no grupo.
 */
async function openAllGroups(targetJids = null) {
    if (!sock || connectionStatus !== 'connected') {
        throw new Error('WhatsApp não está conectado');
    }
    modoManutencao = false;
    DYN_CFG.MODO_MANUTENCAO = false;
    DYN_CFG.GRUPOS_FECHADOS = [];
    salvarBotConfig();

    const allGroups = await getGroups();
    const jidsToOpen = targetJids && Array.isArray(targetJids) && targetJids.length > 0
        ? targetJids
        : allGroups.map(g => g.jid);

    const results = [];
    const msgTexto =
        `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  🟢 *GRUPO REABERTO COM SUCESSO!* 🎉\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `✅ *As vendas e o atendimento já estão 100% operacionais!*\n` +
        `_Envie a palavra desejada para realizar o seu pedido._ 📶`;

    for (const jid of jidsToOpen) {
        try {
            // 1. Alterar definições no WhatsApp (todos podem enviar mensagens)
            await sock.groupSettingUpdate(jid, 'not_announcement');

            // 2. Enviar mensagem de abertura
            await sock.sendMessage(jid, { text: msgTexto });

            // 3. Remover do estado interno de fechados
            if (DYN_CFG.GRUPOS_FECHADOS) {
                const idx = DYN_CFG.GRUPOS_FECHADOS.indexOf(jid);
                if (idx !== -1) DYN_CFG.GRUPOS_FECHADOS.splice(idx, 1);
            }
            results.push({ jid, ok: true });
        } catch (e) {
            console.error(`⚠️ [ABRIR GRUPO ERRO] ${jid}: ${e.message}`);
            results.push({ jid, ok: false, error: e.message });
        }
    }
    salvarBotConfig();
    return { count: results.filter(r => r.ok).length, total: jidsToOpen.length, results };
}

/**
 * Envia um comunicado / anúncio formatado para todos os grupos (ou grupos específicos)
 * sem alterar as definições de quem pode digitar no grupo.
 */
async function sendAnnouncementToGroups(mensagem, targetJids = null) {
    if (!sock || connectionStatus !== 'connected') {
        throw new Error('WhatsApp não está conectado');
    }
    const allGroups = await getGroups();
    const jidsToAnnounce = targetJids && Array.isArray(targetJids) && targetJids.length > 0
        ? targetJids
        : allGroups.map(g => g.jid);

    const results = [];
    const msgTexto =
        `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
        `  📢 *COMUNICADO AXION* 📢\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `${mensagem || 'Comunicado geral para todos os clientes.'}\n\n` +
        `_Atenciosamente, Equipa axion_ 📶`;

    for (const jid of jidsToAnnounce) {
        try {
            await sock.sendMessage(jid, { text: msgTexto });
            results.push({ jid, ok: true });
        } catch (e) {
            console.error(`⚠️ [COMUNICADO GRUPO ERRO] ${jid}: ${e.message}`);
            results.push({ jid, ok: false, error: e.message });
        }
    }
    return { count: results.filter(r => r.ok).length, total: jidsToAnnounce.length, results };
}

async function broadcastToGroupsWithAll(texto) {
    if (!sock || connectionStatus !== 'connected') {
        throw new Error('WhatsApp não está conectado');
    }
    const allGroups = await getGroups();
    const jidNotif = getGrupoNotificacoes();
    const jidErros = getGrupoErros();
    const salesGroups = allGroups.filter(g => g.jid && g.jid !== jidNotif && g.jid !== jidErros);

    const results = [];
    for (const g of salesGroups) {
        try {
            let mentions = [];
            try {
                const meta = await sock.groupMetadata(g.jid);
                if (meta && Array.isArray(meta.participants)) {
                    mentions = meta.participants.map(p => p.id).filter(Boolean);
                }
            } catch (_) {}
            await sock.sendMessage(g.jid, { text: texto, mentions });
            results.push({ jid: g.jid, ok: true, mentioned: mentions.length });
        } catch (e) {
            addLog(`⚠️ [BROADCAST @all ERRO] ${g.jid}: ${e.message}`);
            results.push({ jid: g.jid, ok: false, error: e.message });
        }
    }
    addLog(`📢 [BROADCAST @all] Enviado para ${results.filter(r => r.ok).length}/${salesGroups.length} grupos.`);
    return { count: results.filter(r => r.ok).length, total: salesGroups.length, results };
}


// ────────────────────────────────────────────────────────────────
// MOTOR AUTOMÁTICO DE LEMBRETES DE TXENECO (3X AO DIA)
// ────────────────────────────────────────────────────────────────

/**
 * Monitoramento contínuo e envio de alertas para assinaturas de pacotes ilimitados:
 * - 3 dias antes: pergunta de renovação (SIM ou NÃO)
 * - 12 horas antes: lembrete com M-Pesa / e-Mola caso tenha confirmado que vai renovar
 * - 30 minutos antes: alerta urgente caso tenha confirmado que vai renovar
 */
async function executarLembretesIlimitados() {
    if (!sock || connectionStatus !== 'connected') return;
    if (!customerServices || typeof customerServices.listarAssinaturasIlimitadas !== 'function') return;

    try {
        const agora = Date.now();
        const assinaturas = customerServices.listarAssinaturasIlimitadas('todas');
        if (!assinaturas || assinaturas.length === 0) return;

        for (const sub of assinaturas) {
            if (sub.status !== 'ativo') continue;
            const expiraMs = new Date(sub.dataExpiracao).getTime();
            const diffMs = expiraMs - agora;

            // Se o prazo expirou
            if (diffMs <= 0) {
                sub.status = 'expirado';
                sub.updatedAt = new Date().toISOString();
                customerServices.salvarAssinatura(sub);
                console.log(`🔴 [ILIMITADO EXPIRADO] Assinatura de ${sub.phone} (${sub.planoNome}) expirou.`);
                continue;
            }

            const jidAlvo = sub.jid || (sub.phone ? `258${sub.phone}@s.whatsapp.net` : null);
            if (!jidAlvo) continue;

            const dataFormatada = new Date(sub.dataExpiracao).toLocaleString('pt-PT', {
                timeZone: 'Africa/Maputo',
                day: '2-digit',
                month: '2-digit',
                hour: '2-digit',
                minute: '2-digit'
            });

            // 1. FALTANDO 3 DIAS (<= 72h) E NÃO NOTIFICADO
            if (diffMs <= (3 * 24 * 3600 * 1000) && !sub.notificado_3dias) {
                sub.notificado_3dias = true;
                sub.updatedAt = new Date().toISOString();
                customerServices.salvarAssinatura(sub);

                const msg3Dias =
                    `⏳ *LEMBRETE DE VENCIMENTO: PACOTE ILIMITADO axion* ⏳\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `Olá, *${sub.nomeCliente || 'Estimado(a) Cliente'}*! 👋\n\n` +
                    `Informamos que o seu pacote *${sub.planoNome}* expira em *3 dias*:\n` +
                    `📅 *Data de Vencimento:* ${dataFormatada}\n` +
                    `📱 *Número Beneficiário:* *${sub.numeroDestino || sub.phone}*\n\n` +
                    `Deseja renovar para o próximo mês para garantir a continuidade da sua internet sem cortes?\n\n` +
                    `👉 *Responda com:*\n` +
                    `*SIM* — se vai renovar\n` +
                    `*NÃO* — se não pretende renovar agora\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

                try {
                    await sendTextMessage(jidAlvo, msg3Dias);
                    addLog(`⏳ [ILIMITADO 3 DIAS] Notificação enviada para ${sub.phone} (${sub.planoNome})`);
                } catch (err) {
                    console.warn(`[ILIMITADO] Erro ao enviar aviso 3 dias para ${sub.phone}:`, err.message);
                }
                continue;
            }

            // AS NOTIFICAÇÕES SEGUINTES OCORREM APENAS SE O CLIENTE CONFIRMOU QUE VAI RENOVAR ("confirmou_sim")
            if (sub.intencaoRenovacao === 'confirmou_sim') {

                // 2. FALTANDO 12 HORAS (<= 12h) E NÃO NOTIFICADO
                if (diffMs <= (12 * 3600 * 1000) && !sub.notificado_12h) {
                    sub.notificado_12h = true;
                    sub.updatedAt = new Date().toISOString();
                    customerServices.salvarAssinatura(sub);

                    const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();
                    const horaExp = dataFormatada.includes(',') ? dataFormatada.split(',')[1].trim() : dataFormatada;

                    const msg12h =
                        `⏳ *LEMBRETE axion: FALTAM 12 HORAS* ⏳\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `Olá, *${sub.nomeCliente || 'Cliente'}*! 👋\n\n` +
                        `Faltam apenas *12 horas* para o término do seu pacote *${sub.planoNome}* (expira hoje às ${horaExp}).\n\n` +
                        `Como você confirmou que *vai renovar*, já pode efetuar a transferência para manter a sua internet ativa sem interrupções:\n\n` +
                        `💰 *CONTAS DE PAGAMENTO:*\n` +
                        `🔴 *M-Pesa:* \`${mpesa_num}\` (${mpesa_name})\n` +
                        `🟠 *e-Mola:* \`${emola_num}\` (${emola_name})\n` +
                        `💵 *Valor do Pacote:* *${sub.valor || '—'} MT*\n\n` +
                        `📥 *Como ativar:* Após transferir, cole o SMS do comprovativo aqui com o seu número Vodacom para a renovação automática imediata! 🚀\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

                    try {
                        await sendTextMessage(jidAlvo, msg12h);
                        addLog(`⏳ [ILIMITADO 12H] Lembrete de pagamento enviado para ${sub.phone}`);
                    } catch (err) {
                        console.warn(`[ILIMITADO] Erro ao enviar lembrete 12h para ${sub.phone}:`, err.message);
                    }
                    continue;
                }

                // 3. FALTANDO 30 MINUTOS (<= 30 min) E NÃO NOTIFICADO
                if (diffMs <= (30 * 60 * 1000) && !sub.notificado_30min) {
                    sub.notificado_30min = true;
                    sub.updatedAt = new Date().toISOString();
                    customerServices.salvarAssinatura(sub);

                    const { mpesa_num, mpesa_name, emola_num, emola_name } = getPaymentDetails();
                    const msg30min =
                        `🚨 *URGENTE: O SEU PACOTE ILIMITADO EXPIRA EM 30 MINUTOS!* 🚨\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `Olá, *${sub.nomeCliente || 'Cliente'}*!\n\n` +
                        `O seu pacote *${sub.planoNome}* expira em exatamente *30 minutos*! ⏰\n\n` +
                        `Para a sua conexão não cair, efetue a transferência e envie o comprovativo agora:\n\n` +
                        `🔴 *M-Pesa:* \`${mpesa_num}\` (${mpesa_name})\n` +
                        `🟠 *e-Mola:* \`${emola_num}\` (${emola_name})\n` +
                        `💵 *Valor:* *${sub.valor || '—'} MT*\n\n` +
                        `⚡ Cole o SMS aqui com o seu número Vodacom para renovar instantaneamente!\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

                    try {
                        await sendTextMessage(jidAlvo, msg30min);
                        addLog(`🚨 [ILIMITADO 30MIN] Alerta urgente enviado para ${sub.phone}`);
                    } catch (err) {
                        console.warn(`[ILIMITADO] Erro ao enviar alerta 30min para ${sub.phone}:`, err.message);
                    }
                    continue;
                }
            }
        }
    } catch (err) {
        console.error('❌ [ERRO MONITORAMENTO ILIMITADOS]:', err.message);
    }
}

// Iniciar verificação automática de pacotes ilimitados a cada 10 minutos
setInterval(executarLembretesIlimitados, 10 * 60 * 1000);
setTimeout(executarLembretesIlimitados, 90 * 1000);

async function executarLembretesDividas() {
    try {
        if (!sock || connectionStatus !== 'connected') return;
        const agora = new Date();
        const horaStr = agora.toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo', hour12: false });
        const dataStr = agora.toLocaleDateString('pt-PT', { timeZone: 'Africa/Maputo' });
        const hora = parseInt(horaStr.split(':')[0], 10);

        // 3 Horários de envio por dia (Fuso de Maputo / Moçambique):
        // 1. Manhã: 08:00 às 11:59
        // 2. Tarde: 12:00 às 16:59
        // 3. Noite: 17:00 às 21:59
        let slot = null;
        if (hora >= 8 && hora < 12) slot = { slotId: `${dataStr}:manha`, turno: 'Manhã' };
        else if (hora >= 12 && hora < 17) slot = { slotId: `${dataStr}:tarde`, turno: 'Tarde' };
        else if (hora >= 17 && hora < 22) slot = { slotId: `${dataStr}:noite`, turno: 'Noite' };

        if (!slot) return; // Não envia de madrugada para não incomodar o cliente

        const devedores = customerServices.obterDevedoresAtivos();
        if (!devedores || devedores.length === 0) return;

        for (const dev of devedores) {
            // Se já enviou neste turno de hoje, não repete
            if (dev.ultimoLembreteSlot === slot.slotId) continue;

            const clientPhone = dev.phone;
            const jidPrivado = `258${clientPhone}@s.whatsapp.net`;
            const volStr = dev.activeDebtMb >= 1024 ? `${(dev.activeDebtMb / 1024).toFixed(1)}GB` : `${dev.activeDebtMb}MB`;
            const nomeStr = dev.senderName ? `*${dev.senderName}*` : `Cliente *${clientPhone}*`;

            // 1. Lembrete no PRIVADO do cliente
            const msgPrivado = (
                `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
                `  ⏰ *LEMBRETE DE PAGAMENTO TXENECO* ⏳\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `Olá ${nomeStr}! Este é um lembrete do seu adiantamento de internet no Axion:\n\n` +
                `💰 *Valor Pendente a Liquidar:* *${dev.restanteMt} MT*\n` +
                `📦 *Internet Adiantada:* *${volStr}*\n` +
                `🏷️ *Taxa de Serviço (10%):* já inclusa no valor acima\n\n` +
                `💡 *Como Efetuar o Pagamento:*\n` +
                `1. Transfira o valor de *${dev.restanteMt} MT* via M-Pesa ou e-Mola.\n` +
                `2. Envie aqui o comprovativo com o comando:\n` +
                `👉 *.pagar <comprovativo>*\n\n` +
                `🔓 _Assim que quitar, o seu limite de Txeneco será totalmente liberado!_\n` +
                `🛒 _Lembramos que pode continuar a fazer recargas normais normalmente._ 🌐✨`
            );

            sock.sendMessage(jidPrivado, { text: msgPrivado }).catch(e => {
                console.warn(`⚠️ [LEMBRETE PRIVADO FALHOU] ${clientPhone}:`, e.message);
            });

            // 2. Lembrete no GRUPO (onde o cliente interagiu ou no grupo oficial)
            let targetGrupoJid = null;
            if (dev.jidOrigem && dev.jidOrigem.endsWith('@g.us')) {
                targetGrupoJid = dev.jidOrigem;
            } else if (DYN_CFG.GRUPO_NOTIFICACOES) {
                targetGrupoJid = DYN_CFG.GRUPO_NOTIFICACOES;
            }

            if (targetGrupoJid) {
                const mentionJid = `258${clientPhone}@s.whatsapp.net`;
                const msgGrupo = (
                    `⏰ *AVISO DE REGULARIZAÇÃO TXENECO* ⏳\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `Olá @${clientPhone}! Lembramos que tens um saldo pendente de Txeneco de *${dev.restanteMt} MT* (*${volStr}*).\n\n` +
                    `💳 Para quitar e liberar novo crédito de internet, efetue o pagamento e envie no privado do bot:\n` +
                    `👉 *.pagar <comprovativo>*\n\n` +
                    `🛒 _(Você pode continuar a comprar recargas normais a qualquer momento!)_`
                );

                sock.sendMessage(targetGrupoJid, {
                    text: msgGrupo,
                    mentions: [mentionJid]
                }).catch(e => {
                    console.warn(`⚠️ [LEMBRETE GRUPO FALHOU] ${clientPhone}:`, e.message);
                });
            }

            customerServices.registrarLembreteEnviado(clientPhone, slot.slotId);
            console.log(`⏰ [LEMBRETE TXENECO ENVIADO] Cliente ${clientPhone} (${slot.turno}): ${dev.restanteMt} MT.`);
        }
    } catch (err) {
        console.error('❌ [ERRO LEMBRETES TXENECO]:', err.message);
    }
}

// Iniciar verificação automática a cada 15 minutos
setInterval(executarLembretesDividas, 15 * 60 * 1000);
// E agendar primeira verificação 1 minuto após início
setTimeout(executarLembretesDividas, 60 * 1000);

module.exports = {
    startWhatsApp,
    getStatus,
    getConnectionStatus: getStatus,
    resetSession,
    sendTextMessage,
    enviarMensagemTexto: sendTextMessage,
    enviarNotificacaoGrupo,
    enviarErroGrupo,
    getGrupoNotificacoes,
    getGrupoErros,
    getGroups,
    expurgarConcorrentesDeTodosGrupos,
    carregarBlacklistConcorrentes,
    salvarBlacklistConcorrentes,
    setModoManutencao,
    getModoManutencao,
    setBotSilenciado,
    getBotSilenciado,
    toggleGrupoFechado,
    closeGroupsWithReason,
    openAllGroups,
    sendAnnouncementToGroups,
    getJidForOrder,
    registrarSmsPayment,
    registrarTransacaoAutoReceptor,
    salvarSmsPayments,
    smsPaymentsMap,
    aguardandoOperadora,
    setPaymentFinder,
    getExternalPaymentFinder: () => externalPaymentFinder,
    findSmsPayment,
    findItemAguardandoOperadora,
    salvarAguardandoOperadora,
    limparDuplicatasTabelas,
    salvarBotConfig,
    calcularPacoteProporcional,
    buscarPacotePorValor,
    processarAddTabelaCompleta,
    separarMultiplosComprovativos,
    executarLembretesDividas,
    registrarTransacaoComoUsada,
    isTransacaoJaUsada,
    get DYN_CFG() { return DYN_CFG; },
    get LOCAL_CFG() { return LOCAL_CFG; },
    getMasterNumbers,
    isMaster,
    addLog,
    addWaitingBuyer,
    notificarSistemaLiberado,
    getRecentLogs: () => recentLogs,
    getRecentInbox
};

