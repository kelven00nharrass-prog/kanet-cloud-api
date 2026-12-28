require('dotenv').config();
const axionRedis = require('./axion_redis');
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const { exec, spawn } = require('child_process');
const crypto = require('crypto');
const geminiAI = require('./gemini_ai');

const app = express();
const PORT = process.env.PORT || 3000;

// -- INICIALIZAR REDIS --
Promise.resolve(axionRedis.initRedis()).then(ok => {
  if (ok) {
    console.log('✅ [REDIS] Upstash Redis conectado com sucesso!');
  } else {
    console.warn('⚠️  [REDIS] Redis não disponível — a usar apenas ficheiros locais e seeds.');
  }
}).catch(e => console.error('❌ [REDIS] Erro na inicialização:', e.message));

// -- CAPTURA DE LOGS DO SERVIDOR EM MEMÓRIA (ÚLTIMOS 150 EVENTOS) --
const recentServerLogs = [];
const origLog = console.log;
const origWarn = console.warn;
const origErr = console.error;

function pushServerLog(type, args) {
  try {
    const text = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
    const entry = `[${new Date().toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo' })}] [${type}] ${text}`;
    recentServerLogs.unshift(entry);
    if (recentServerLogs.length > 150) recentServerLogs.pop();
  } catch (_) {}
}

console.log = function(...args) { pushServerLog('INFO', args); origLog.apply(console, args); };
console.warn = function(...args) { pushServerLog('WARN', args); origWarn.apply(console, args); };
console.error = function(...args) { pushServerLog('ERROR', args); origErr.apply(console, args); };

const MASTER_TOKENS = new Set([
  process.env.MASTER_TOKEN || 'AxionKelven2026Secure',
  'KaNetKelven2026Secure',
  'KaNet-MASTER-KELVEN-2026',
  'GitoAquinoMasterToken2025'
]);

function authenticateAdmin(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim() ||
                req.headers['x-master-token'] ||
                req.query.token ||
                req.body?.token;
  if (!token || !MASTER_TOKENS.has(token)) {
    return res.status(403).json({ success: false, error: 'Acesso não autorizado. Token Master inválido.' });
  }
  next();
}

function hashPassword(password, salt = 'AxionSalt2026') {
  return crypto.createHash('sha256').update(String(password) + salt).digest('hex');
}

function verifyPassword(inputPassword, storedPassword, salt = 'AxionSalt2026') {
  if (!storedPassword || !inputPassword) return false;
  if (storedPassword.length === 64 && /^[0-9a-f]+$/i.test(storedPassword)) {
    return hashPassword(inputPassword, salt) === storedPassword;
  }
  return storedPassword === String(inputPassword);
}

// ----------------------------------------------------
// 1. FIREBASE INITIALIZATION
// ----------------------------------------------------
let db = null;
let rtdb = null;
try {
  let serviceAccount = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
    const decoded = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8');
    serviceAccount = JSON.parse(decoded);
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    const localKeyPath = path.resolve(__dirname, 'serviceAccountKey.json');
    
    if (fs.existsSync(localKeyPath)) {
      serviceAccount = require(localKeyPath);
    }
  }

  if (serviceAccount) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: process.env.FIREBASE_DATABASE_URL || `https://${serviceAccount.project_id || 'ka-net-math'}.firebaseio.com`
    });
    db = admin.firestore();
    try {
      rtdb = admin.database();
    } catch (_) { console.warn('?? [FIREBASE] RTDB não disponível:', _.message || _); }
    console.log('?? [FIREBASE] Firestore Conectado:', serviceAccount.project_id || 'ka-net-math');
  } else {
    console.log('?? [FIREBASE] Sem credenciais no momento. Operando em modo Cloud Gateway.');
  }
} catch (err) {
  console.error('? [FIREBASE ERRO]:', err.message);
}

// In-Memory Device & Order Store (Fallback & Instant Sync)

// In-Memory Device & Order Store (Dinâmico - sem dispositivos fantasmas)
let pendingBotCommand = null;
let inMemoryMetrics = null;
const inMemoryDevices = {};
let customerServices = null;

const inMemoryOrders = new Map();

// ----------------------------------------------------
// 2. MIDDLEWARES
// ----------------------------------------------------
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));
app.use(express.json());
app.use((req, res, next) => {
  if (typeof RESELLER_LICENSE_TOKEN !== 'undefined' && RESELLER_LICENSE_TOKEN && RESELLER_LICENSE_TOKEN.toLowerCase() !== 'master' && resellerLicenseState.checked && !resellerLicenseState.valid) {
    if (req.path.startsWith('/api/orders') || req.path.startsWith('/api/devices') || req.path.startsWith('/api/sms')) {
      return res.status(403).json({ success: false, error: `Licença suspensa ou expirada: ${resellerLicenseState.reason}` });
    }
  }
  next();
});
app.use(express.urlencoded({ extended: true }));
const compression = require('compression');
app.use(compression()); // Compressão gzip � reduz respostas JSON/HTML em 60-80%
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// ----------------------------------------------------
// 3. HEALTH & ROOT ENDPOINTS
// ----------------------------------------------------
app.get(['/health', '/', '/status'], (req, res) => {
  const now = Date.now();
  const onlineCount = Object.values(inMemoryDevices).filter(d => (now - new Date(d.lastSeen || 0).getTime()) < 90000).length;
  res.json({
    status: 'online',
    service: 'Ka-Net Cloud API (Render + Firebase)',
    version: '2.0.0',
    timestamp: new Date().toISOString(),
    devices_online: onlineCount,
    devices_total: Object.keys(inMemoryDevices).length,
    gemini_ai_configured: geminiAI ? geminiAI.isConfigured() : false,
    firestore_ok: !!db
  });
});

// ----------------------------------------------------
// 4. TRANSFER ENDPOINTS (BOT & WEBHOOKS)
// ----------------------------------------------------
async function handleTransfer(req, res) {
  try {
    const { numero, quantidade, modo = 'data', remetente = 'Bot', porta = null, request_id = null } = req.body;

    if (!numero) {
      return res.status(400).json({ success: false, status: 'erro', mensagem: 'Número obrigatério' });
    }

    const numLimpo = String(numero).replace(/\D/g, '');
    const orderId = (request_id || req.body.ref || req.body.id || `ORD-${Date.now()}-${uuidv4().substring(0, 8)}`).trim();
    const timestamp = new Date().toISOString();
    const qtyMb = Number(quantidade) || Number(req.body.input_val) || 0;
    const valPago = Number(req.body.valor) || Number(req.body.valor_pago) || getValorFromMb(qtyMb, modo);

    // -- 1. PROTEçãO CONTRA DUPLICAçãO POR REFERÊNENCIA / ID --
    if (inMemoryOrders.has(orderId)) {
      const existing = inMemoryOrders.get(orderId);
      if (existing.status === 'completed' || existing.status === 'sucesso') {
        console.warn(`??? [DEDUPLICAçãO] Pedido com referência ${orderId} já foi CONCLUÍDO. Bloqueando duplicação.`);
        return res.status(200).json({
          status: 'concluido',
          success: true,
          duplicado: true,
          orderId,
          mensagem: 'Pedido já concluído.'
        });
      }
      if (existing.status === 'assigned' || existing.status === 'processing' || existing.status === 'pending') {
        console.warn(`??? [DEDUPLICAçãO] Pedido com referência ${orderId} já está na fila (${existing.status}). Ignorando duplicação.`);
        return res.status(200).json({
          status: 'processando',
          success: true,
          duplicado: true,
          orderId,
          mensagem: `Este pedido (${orderId}) já está na fila e a ser atendido!`
        });
      }
    }

    // -- 2. PROTEçãO DE REFERÊNENCIA NO CACHE PERSISTENTE (caso o servidor tenha reiniciado) --
    if (fs.existsSync(ORDERS_CACHE_FILE)) {
      try {
        const cachedList = JSON.parse(fs.readFileSync(ORDERS_CACHE_FILE, 'utf8'));
        const found = cachedList.find(([k, v]) => k === orderId);
        if (found && (found[1].status === 'completed' || found[1].status === 'sucesso')) {
          console.warn(`??? [DEDUPLICAçãO CACHE] Referência ${orderId} já consta como CONCLUÍDA.`);
          return res.status(200).json({
            status: 'concluido',
            success: true,
            duplicado: true,
            orderId,
            mensagem: `Este pedido com a referência ${orderId} já foi atendido e concluído anteriormente!`
          });
        }
      } catch(e) { console.warn('?? [DEDUPLICAçãO] Falha ao ler cache de pedidos:', e.message); }
    }

    const orderDoc = {
      orderId,
      id: orderId,
      numero: numLimpo,
      quantidade: qtyMb,
      valor: valPago,
      valor_pago: valPago,
      modo,
      targetPort: porta ? Number(porta) : null,
      remetente,
      jid: req.body.jid || null,
      input_val: req.body.input_val || '',
      status: 'pending',
      createdAt: timestamp,
      updatedAt: timestamp
    };

    // Aplicar regra Ka-Net de divisão de pacotes Mensais (1ª oferta + resto diário) e Diários
    splitMensalOrderIfEligible(orderDoc);
    splitDailyOrderIfEligible(orderDoc);

    inMemoryOrders.set(orderId, orderDoc);
    saveOrdersToCache();

    if (db) {
      try {
        await db.collection('orders').doc(orderId).set(orderDoc);
        console.log(`?? [FIREBASE] Pedido ${orderId} salvo na nuvem.`);
      } catch (e) {
        console.warn('?? [FIREBASE] Falha ao salvar no Firestore:', e.message);
      }
    }

    // Resposta imediata para o Bot não travar
    return res.status(200).json({
      status: 'sucesso',
      success: true,
      processing: true,
      orderId,
      mensagem: 'Pedido recebido e despachado na nuvem Axion'
    });
  } catch (error) {
    console.error('? [TRANSFER ERRO]:', error);
    return res.status(500).json({ status: 'erro', success: false, mensagem: error.message });
  }
}

app.post(['/api/transferir', '/transferir-dados', '/transferir-dados/'], handleTransfer);

// -- ENDPOINT EXCLUSIVO PARA O ENVIO MANUAL DO AXION ADMIN MASTER --
app.post('/api/send/manual', async (req, res) => {
  try {
    const { numero, volume, quantidade, modo = 'diario', porta = null } = req.body || {};
    if (!numero) {
      return res.status(400).json({ success: false, message: 'Número de telefone � obrigatério.' });
    }

    const numLimpo = String(numero).replace(/\D/g, '');
    const qtyMb = Number(quantidade) || Number(volume) || 350;
    const orderId = `MANUAL-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const timestamp = new Date().toISOString();

    const modoLower = String(modo || 'diario').toLowerCase().trim();
    const isSaldoManual = modoLower === 'saldo' || modoLower === 'credito' || modoLower === 'saldo_ussd';
    const rawBodyValor = Number(req.body.valor ?? req.body.valor_pago);
    let calcValor = (!isNaN(rawBodyValor) && rawBodyValor > 0) ? rawBodyValor : getValorFromMb(qtyMb, modoLower);
    if ((!calcValor || isNaN(calcValor) || calcValor <= 0) && isSaldoManual) {
      calcValor = qtyMb;
    }

    const orderDoc = {
      orderId,
      id: orderId,
      numero: numLimpo,
      quantidade: qtyMb,
      valor: calcValor,
      valor_pago: calcValor,
      modo: modoLower,
      targetPort: porta ? Number(porta) : null,
      remetente: 'Admin Master (Manual)',
      input_val: req.body.input_val || (modoLower === 'mensal' ? '1' : ''),
      status: 'pending',
      createdAt: timestamp,
      updatedAt: timestamp
    };

    // Aplicar regra oficial de divisão mensal (se for mensal > 2867MB), Tudo Top (> 11GB) ou Diário
    splitMensalOrderIfEligible(orderDoc);
    splitDailyOrderIfEligible(orderDoc);

    // Aplicar detector e ativador de Planos Especiais (Renovável e Faseado)
    handleSpecialPlanIfApplicable(orderDoc);

    inMemoryOrders.set(orderId, orderDoc);
    saveOrdersToCache();

    if (db) {
      db.collection('orders').doc(orderId).set(orderDoc).catch(e => console.warn('Firebase manual order save err:', e.message));
    }

    const unitLabel = isSaldoManual ? 'MT' : 'MB';
    console.log(`?? [ENVIO MANUAL] Ordem ${orderId} criada pelo Admin: ${qtyMb}${unitLabel} (${modoLower}) | Valor: ${calcValor} MT para ${numLimpo}`);

    return res.status(200).json({
      success: true,
      orderId,
      message: `Pacote de ${qtyMb}${unitLabel} (${modoLower}) despachado com sucesso para ${numLimpo}!`
    });
  } catch (err) {
    console.error('? [ENVIO MANUAL ERRO]:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ----------------------------------------------------
app.get('/api/devices', async (req, res) => {
  delete inMemoryDevices[0];
  delete inMemoryDevices['0'];
  const now = Date.now();
  const devices = Object.values(inMemoryDevices)
    .filter(dev => dev && dev.porta && Number(dev.porta) > 0)
    .map(dev => {
      const lastSeen = new Date(dev.lastSeen || 0).getTime();
      const online = (now - lastSeen) < 90000; // 90 segundos (resiliente para doze mode Android)
      const apto = isDeviceApto(dev);
      return { ...dev, online, is_apto: apto };
    });
  return res.json({ success: true, count: devices.length, devices });
});

// -- RESET / LIBERTAR PORTA (operador) --
app.post('/api/devices/:port/reset', (req, res) => {
  const port = Number(req.params.port);
  const dev = inMemoryDevices[port];
  if (!dev) return res.status(404).json({ success: false, mensagem: `Porta ${port} não encontrada.` });

  // Resetar flags de bloqueio
  dev.sem_saldo = false;
  dev.sem_saldo_locked = false;
  dev.limite_atingido = false;
  dev.livre = true;
  dev.is_apto = true;
  dev.paused = false;
  dev.pending_order = null;
  dev.currentOrder = null;
  dev.isBusy = false;
  dev._lastBlockLogTime = 0;
  dev.manual_saldo_override = Date.now();

  // Enviar comando ao celular via próximo polling (/health)
  dev.pending_commands = dev.pending_commands || {};
  dev.pending_commands.reset_counters = true;

  // Se o body tiver saldos expl�citos, actualizar
  if (req.body && req.body.sim1_saldo_mb !== undefined) dev.sim1_saldo_mb = Number(req.body.sim1_saldo_mb);
  if (req.body && req.body.sim2_saldo_mb !== undefined) dev.sim2_saldo_mb = Number(req.body.sim2_saldo_mb);
  if (req.body && req.body.saldo_mb !== undefined) dev.saldo_mb = Number(req.body.saldo_mb);
  if (req.body && req.body.saldo_mt !== undefined) dev.saldo_mt = Number(req.body.saldo_mt);

  // Desbloquear esta porta de pedidos que estavam aguardando saldo
  for (const [_, ord] of inMemoryOrders.entries()) {
    if (ord.status === 'pending' && ord.failedPorts && ord.failedPorts.includes(Number(port))) {
      ord.failedPorts = ord.failedPorts.filter(p => p !== Number(port));
      console.log(`?? [FILA DESBLOQUEADA] Pedido ${ord.id} desbloqueado para tentativa na Porta ${port} (saldo restaurado)!`);
    }
  }

  console.log(`?? [MANUSEIO PAINEL] Porta ${port} libertada manualmente pelo operador.`);
  if (baileysEngine && typeof baileysEngine.notificarSistemaLiberado === 'function') {
    baileysEngine.notificarSistemaLiberado('panel_reset').catch(() => {});
  }
  return res.json({ success: true, mensagem: `Porta ${port} libertada e desbloqueada com sucesso!`, device: dev });
});

// -- FUNçãO DE DECREMENTO AUTOMÁTICO DE SALDO (MT NA 8077 / MB NAS DEMAIS PORTAS) --
function decrementDeviceSaldo(port, order) {
  const pNum = Number(port);
  const dev = inMemoryDevices[pNum];
  if (!dev) return;

  if (pNum === 8077) {
    const modoStr = String(order.modo || '').toLowerCase();
    const isMensalOp = modoStr.includes('mensal');
    const isTopOp = modoStr === 'tudo_top' || modoStr.includes('ilimitado') || modoStr.includes('top');
    let orderCostMt = Number(order.custo_operadora_mt || 0);
    if (!orderCostMt || orderCostMt <= 0) {
      if (isMensalOp) orderCostMt = 95;
      else if (isTopOp) orderCostMt = 500;
      else orderCostMt = Number(order.valor || order.valor_pago) || 0;
    }
    if (!orderCostMt || orderCostMt <= 0) {
      if (typeof getValorFromMb === 'function') {
        orderCostMt = getValorFromMb(order.quantidade, order.modo);
      }
    }
    if (!orderCostMt || orderCostMt <= 0) {
      orderCostMt = 500;
    }

    const currentMt = Number(dev.saldo_mt) || 0;
    const newMt = Math.max(0, currentMt - orderCostMt);
    order.custo_operadora_mt = orderCostMt;

    dev.saldo_mt = newMt;
    dev.saldo_credito = `${newMt} MT`;
    dev.manual_saldo_override = Date.now() + (7 * 24 * 60 * 60 * 1000); // 7 dias de override

    console.log(`?? [SALDO 8077 DECREMENTADO] Ativação de ${orderCostMt} MT no pedido ${order.id || order.orderId}! Saldo restante na Porta 8077: ${newMt} MT`);

    if (newMt <= 0) {
      dev.sem_saldo = true;
      dev.is_apto = false;
      console.warn(`?? [ALERTA SALDO 8077 ZERADO] Saldo da Porta 8077 ESGOTADO (${newMt} MT)!`);

      if (baileysEngine && typeof baileysEngine.enviarNotificacaoGrupo === 'function') {
        baileysEngine.enviarNotificacaoGrupo(
          `🚨 *ALERTA CRÍTICO: SALDO 8077 ZERADO!* 🚨\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `📱 *Celular:* Porta 8077 (Tudo Top / Semanais / Mensais)\n` +
          `💰 *Última Ativação:* ${orderCostMt} MT (Ref: \`${order.id || order.orderId}\`)\n` +
          `⚠️ *Saldo Restante:* *0 MT (ESGOTADO)*\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `🛑 *Atendimento Pausado!* O saldo em MT esgotou. Por favor escreva o novo saldo em MT no Painel Admin para reativar.`
        );
      }
    }
  } else {
    // -- DECREMENTO AUTOMÁTICO DE DADOS EM MEGAS (PORTAS 8021, 8022, ETC.) --
    const mbEnviados = Number(order.quantidade) || 0;
    if (mbEnviados > 0) {
      const slot = dev.active_sim_slot || 1;
      if (slot === 2 && dev.sim2_saldo_mb !== undefined) {
        dev.sim2_saldo_mb = Math.max(0, Number(dev.sim2_saldo_mb) - mbEnviados);
        dev.saldo_mb = dev.sim2_saldo_mb;
      } else if (dev.sim1_saldo_mb !== undefined) {
        dev.sim1_saldo_mb = Math.max(0, Number(dev.sim1_saldo_mb) - mbEnviados);
        dev.saldo_mb = dev.sim1_saldo_mb;
      } else if (dev.saldo_mb !== undefined) {
        dev.saldo_mb = Math.max(0, Number(dev.saldo_mb) - mbEnviados);
      }
      console.log(`?? [SALDO DADOS DECREMENTADO] Celular Porta ${pNum} enviou ${mbEnviados}MB. Saldo restante no painel: ${dev.saldo_mb}MB (SIM ${slot})`);

      if (dev.saldo_mb < 100) {
        const otherSlotSaldo = slot === 2 ? (Number(dev.sim1_saldo_mb) || 0) : (Number(dev.sim2_saldo_mb) || 0);
        if (otherSlotSaldo < 100) {
          dev.sem_saldo = true;
          dev.is_apto = false;
          console.warn(`?? [SALDO ESGOTADO] Celular Porta ${pNum} ficou com saldo abaixo do mínimo (<100MB) em ambos os chips!`);
        }
      }
    }
  }
}

// -- AJUSTAR SALDO MANUALMENTE (operador) --
app.post('/api/devices/:port/set-saldo', (req, res) => {
  const port = Number(req.params.port);
  const dev = inMemoryDevices[port];
  if (!dev) return res.status(404).json({ success: false, mensagem: `Porta ${port} não encontrada.` });

  const { sim1_saldo_mb, sim2_saldo_mb, saldo_mb, saldo_mt } = req.body || {};
  if (sim1_saldo_mb !== undefined) dev.sim1_saldo_mb = Number(sim1_saldo_mb);
  if (sim2_saldo_mb !== undefined) dev.sim2_saldo_mb = Number(sim2_saldo_mb);
  if (saldo_mb !== undefined) dev.saldo_mb = Number(saldo_mb);
  if (saldo_mt !== undefined) dev.saldo_mt = Number(saldo_mt);

  if (port === 8077) {
    const valMt = Number(saldo_mt !== undefined ? saldo_mt : (saldo_mb || sim1_saldo_mb || 0));
    dev.saldo_mt = valMt;
    dev.saldo_credito = `${valMt} MT`;
  }

  dev.manual_saldo_override = Date.now() + (7 * 24 * 60 * 60 * 1000);

  // Enviar novo saldo ao aplicativo no celular
  dev.pending_commands = dev.pending_commands || {};
  if (sim1_saldo_mb !== undefined) dev.pending_commands.set_sim1_saldo_mb = Number(sim1_saldo_mb);
  if (sim2_saldo_mb !== undefined) dev.pending_commands.set_sim2_saldo_mb = Number(sim2_saldo_mb);

  // Se o saldo configurado for > 0 MT (ou MB >= 100 em portas normais), desmarcar sem_saldo
  const isOk8077 = port === 8077 && (dev.saldo_mt || 0) > 0;
  const maxMb = Math.max(dev.sim1_saldo_mb || 0, dev.sim2_saldo_mb || 0, dev.saldo_mb || 0);
  if (isOk8077 || maxMb >= 100 || (dev.saldo_mt !== undefined && dev.saldo_mt > 0)) {
    dev.sem_saldo = false;
    dev.sem_saldo_locked = false;
    dev.is_apto = true;
    dev.livre = true;
  } else {
    dev.sem_saldo = true;
    dev.is_apto = false;
  }

  if (dev.is_apto) {
    for (const [_, ord] of inMemoryOrders.entries()) {
      if (ord.status === 'pending' && ord.failedPorts && ord.failedPorts.includes(Number(port))) {
        ord.failedPorts = ord.failedPorts.filter(p => p !== Number(port));
        console.log(`?? [FILA DESBLOQUEADA] Pedido ${ord.id} desbloqueado para Porta ${port} (saldo atualizado no painel)!`);
      }
    }
  }

  console.log(`?? [MANUSEIO PAINEL] Saldo da Porta ${port} ajustado para: SIM1=${dev.sim1_saldo_mb}MB | SIM2=${dev.sim2_saldo_mb}MB | Saldo=${dev.saldo_mb}MB / ${dev.saldo_mt}MT`);
  return res.json({ success: true, mensagem: `Saldo da Porta ${port} atualizado com sucesso!`, device: dev });
});

// -- ALTERNAR SIM ATIVO (operador) --
app.post('/api/devices/:port/set-sim', (req, res) => {
  const port = Number(req.params.port);
  const dev = inMemoryDevices[port];
  if (!dev) return res.status(404).json({ success: false, mensagem: `Porta ${port} não encontrada.` });

  const slot = Number(req.body && req.body.slot);
  if (slot !== 1 && slot !== 2) {
    return res.status(400).json({ success: false, mensagem: 'Slot de SIM deve ser 1 ou 2.' });
  }

  dev.active_sim_slot = slot;
  dev.carrier = dev.carrier ? dev.carrier.replace(/SIM\s*\d/, `SIM ${slot}`) : `Vodacom (SIM ${slot})`;
  dev.pending_commands = dev.pending_commands || {};
  dev.pending_commands.set_sim_slot = slot;

  console.log(`?? [MANUSEIO PAINEL] Porta ${port} alternada para SIM ${slot}`);
  return res.json({ success: true, mensagem: `Porta ${port} configurada para usar SIM ${slot}!`, device: dev });
});

// -- PAUSAR / RETOMAR CELULAR (operador) --
app.post('/api/devices/:port/toggle-pause', (req, res) => {
  const port = Number(req.params.port);
  const dev = inMemoryDevices[port];
  if (!dev) return res.status(404).json({ success: false, mensagem: `Porta ${port} não encontrada.` });

  dev.paused = !dev.paused;
  console.log(`?? [MANUSEIO PAINEL] Porta ${port} ${dev.paused ? 'PAUSADA' : 'RETOMADA'} pelo operador.`);
  return res.json({
    success: true,
    paused: dev.paused,
    mensagem: dev.paused ? `Porta ${port} pausada. Não receberá pedidos até ser retomada.` : `Porta ${port} retomada e pronta para pedidos!`,
    device: dev
  });
});

// -- FORÇAR DESPACHO DE PEDIDO PARA ESTA PORTA (operador) --
app.post('/api/devices/:port/force-dispatch', (req, res) => {
  const port = Number(req.params.port);
  const dev = inMemoryDevices[port];
  if (!dev) return res.status(404).json({ success: false, mensagem: `Porta ${port} não encontrada.` });

  if (dev.pending_order) {
    return res.status(400).json({ success: false, mensagem: `Porta ${port} já tem um pedido em processamento (${dev.pending_order.numero}).` });
  }

  // Buscar primeiro pedido pendente compatével
  let targetOrder = null;
  let targetOrderId = null;
  for (const [orderId, order] of inMemoryOrders.entries()) {
    if (order.status === 'pending') {
      const isCompat = isPortCompatibleWithModo(port, order.modo);
      if (isCompat) {
        targetOrder = order;
        targetOrderId = orderId;
        break;
      }
    }
  }

  if (!targetOrder) {
    return res.json({ success: false, mensagem: `Nenhum pedido pendente compatével na fila para a Porta ${port}.` });
  }

  targetOrder.status = 'assigned';
  targetOrder.assignedToPort = port;
  targetOrder.targetPort = port;
  targetOrder.processingAt = new Date().toISOString();

  dev.pending_order = {
    id: targetOrderId,
    orderId: targetOrderId,
    numero: targetOrder.numero,
    quantidade: targetOrder.quantidade,
    modo: targetOrder.modo || 'diario',
    input_val: targetOrder.input_val || '',
    jid: targetOrder.jid || null,
    timestamp: Date.now()
  };

  saveOrdersToCache();
  console.log(`? [MANUSEIO PAINEL] Pedido ${targetOrderId} (${targetOrder.quantidade}MB -> ${targetOrder.numero}) despachado FOR�ADO para Porta ${port}!`);
  return res.json({ success: true, mensagem: `Pedido ${targetOrderId} (${targetOrder.quantidade}MB) despachado para a Porta ${port}!`, order: targetOrder });
});

// -- FORÇAR DESPACHO OVERRIDE (ignora modo/compatibilidade) --
// Usar quando portas normais estáo sem saldo mas h� outra porta disponível
app.post('/api/devices/:port/force-dispatch-override', (req, res) => {
  const port = Number(req.params.port);
  const dev = inMemoryDevices[port];
  if (!dev) return res.status(404).json({ success: false, mensagem: `Porta ${port} não encontrada.` });

  if (dev.pending_order) {
    return res.status(400).json({ success: false, mensagem: `Porta ${port} já tem um pedido em processamento (${dev.pending_order.numero}).` });
  }

  // Buscar pedido específico (por ID) ou primeiro pendente qualquer
  const targetOrderId = req.body && req.body.orderId;
  let foundOrder = null;
  let foundId = null;

  if (targetOrderId) {
    foundOrder = inMemoryOrders.get(targetOrderId);
    foundId = targetOrderId;
  } else {
    for (const [orderId, order] of inMemoryOrders.entries()) {
      if (order.status === 'pending') {
        foundOrder = order;
        foundId = orderId;
        break;
      }
    }
  }

  if (!foundOrder || !foundId) {
    return res.json({ success: false, mensagem: `Nenhum pedido pendente encontrado para despacho.` });
  }

  foundOrder.status = 'assigned';
  foundOrder.assignedToPort = port;
  foundOrder.targetPort = port;
  foundOrder.processingAt = new Date().toISOString();
  foundOrder._overrideDispatch = true;

  dev.sem_saldo = false;
  dev.sem_saldo_locked = false;
  dev.limite_atingido = false;
  dev.livre = true;
  dev.is_apto = true;
  dev.pending_order = {
    id: foundId,
    orderId: foundId,
    numero: foundOrder.numero,
    quantidade: foundOrder.quantidade,
    modo: foundOrder.modo || 'diario',
    input_val: foundOrder.input_val || '',
    jid: foundOrder.jid || null,
    timestamp: Date.now()
  };

  saveOrdersToCache();
  console.log(`? [OVERRIDE PAINEL] Pedido ${foundId} (${foundOrder.quantidade}MB -> ${foundOrder.numero}) despachado OVERRIDE para Porta ${port}!`);
  return res.json({ success: true, mensagem: `Pedido ${foundId} (${foundOrder.quantidade}MB ? ${foundOrder.numero}) despachado para a Porta ${port} com override!`, order: foundOrder });
});

// -- LIBERTAR TODOS OS CELULARES (operador) --
app.post('/api/devices/reset-all', (req, res) => {
  let count = 0;
  for (const [portStr, dev] of Object.entries(inMemoryDevices)) {
    dev.sem_saldo = false;
    dev.sem_saldo_locked = false;
    dev.limite_atingido = false;
    dev.livre = true;
    dev.is_apto = true;
    dev.paused = false;
    dev.pending_order = null;
    dev.currentOrder = null;
    dev.isBusy = false;
    dev._lastBlockLogTime = 0;
    count++;
  }
  console.log(`?? [MANUSEIO PAINEL] Todos os ${count} celulares foram libertados e desbloqueados.`);
  if (baileysEngine && typeof baileysEngine.notificarSistemaLiberado === 'function') {
    baileysEngine.notificarSistemaLiberado('reset_all').catch(() => {});
  }
  return res.json({ success: true, mensagem: `Todos os ${count} celulares foram libertados e estáo prontos!`, count });
});

function isSaldoOrder(o) {
  if (!o) return false;
  const m = String(o.modo || '').toLowerCase().trim();
  const p = Number(o.assignedToPort || o.targetPort || 0);
  return m === 'saldo' || m === 'credito' || m === 'saldo_ussd' || String(o.tipo || '').toLowerCase() === 'saldo' || p === 8777;
}

function formatOrderVolume(o, qtyOverride) {
  const qty = Number(qtyOverride !== undefined ? qtyOverride : (o && (o.quantidade || o.quantidade_mb))) || 0;
  if (isSaldoOrder(o)) return `${qty} MT`;
  return qty >= 1024 ? `${(qty / 1024).toFixed(1)} GB` : `${qty} MB`;
}

function isDailyPort(port) {
  const p = Number(port);
  return p !== 8077 && p !== 8777 && p !== 8090;
}

function isPortCompatibleWithModo(port, modo) {
  const p = Number(port);
  if (p === 8090) return false; // ?? Porta 8090 � exclusiva para SMS e Leitura M-Pesa/e-Mola
  const m = String(modo || '').toLowerCase().trim();
  if (m === 'saldo' || m === 'credito' || m === 'saldo_ussd') {
    if (p === 8777) return true;
    if (p === 8077 && inMemoryDevices[8077] && inMemoryDevices[8077].allowSaldo8077) return true;
    return false;
  }
  if (m === 'semanal' || m === 'mensal' || m === 'ilimitado' || m === 'ilimitados' || m.startsWith('esp') || m.includes('seman') || m.includes('mens') || m.includes('top')) {
    return p === 8077;
  }
  // Pacotes Diários: compatével com qualquer celular diário (8021 a 8028)
  return p !== 8077 && p !== 8777 && p !== 8090;
}

function getPortForModo(modo, requiredMb = 0) {
  const m = String(modo || '').toLowerCase().trim();
  if (m === 'saldo' || m === 'credito' || m === 'saldo_ussd') {
    const dev8777 = inMemoryDevices[8777];
    const d8777Online = dev8777 && (Date.now() - new Date(dev8777.lastSeen || 0).getTime() < 90000) && isDeviceApto(dev8777);
    if (d8777Online) return 8777;
    const dev8077 = inMemoryDevices[8077];
    const d8077Hybrid = dev8077 && dev8077.allowSaldo8077 && (Date.now() - new Date(dev8077.lastSeen || 0).getTime() < 90000) && isDeviceApto(dev8077);
    if (d8077Hybrid) return 8077;
    return 8777;
  }
  if (m === 'semanal' || m === 'mensal' || m === 'ilimitado' || m === 'ilimitados' || m.startsWith('esp') || m.includes('seman') || m.includes('mens') || m.includes('top')) return 8077;

  const reqMb = Number(requiredMb) || 0;

  // Para diários de REVENDA: selecionar dinamicamente a melhor porta diária de revenda (excluindo 8020/fornecimento)
  const dailyDevs = Object.values(inMemoryDevices).filter(d => {
    const port = Number(d.porta);
    const isFornDev = port === 8020 || port === 8777 || String(d.operationMode || '').toLowerCase().trim() === 'fornecimento';
    return port !== 8077 && port !== 8777 && port !== 8090 && !isFornDev && isDeviceApto(d);
  });
  if (dailyDevs.length > 0) {
    // 1. Se foi especificada uma quantidade de MB necessária, priorizar dispositivos que cobrem 100% da quantidade
    if (reqMb > 0) {
      const capableDevs = dailyDevs.filter(d => getDeviceAvailableMb(d) >= reqMb);
      if (capableDevs.length > 0) {
        capableDevs.sort((a, b) => {
          const balDiff = getDeviceAvailableMb(b) - getDeviceAvailableMb(a);
          if (balDiff !== 0) return balDiff;
          return (b.transfers_available || 0) - (a.transfers_available || 0);
        });
        return Number(capableDevs[0].porta);
      }
    }

    // 2. Se nenhuma cobre 100%, escolher a que tem MAIOR saldo disponível (e mais transferências livres)
    dailyDevs.sort((a, b) => {
      const balDiff = getDeviceAvailableMb(b) - getDeviceAvailableMb(a);
      if (balDiff !== 0) return balDiff;
      return (b.transfers_available || 0) - (a.transfers_available || 0);
    });
    return Number(dailyDevs[0].porta);
  }
  // Se nenhuma porta diária estiver apta no momento, verificar qualquer porta diária de revenda registrada online
  const anyDailyDev = Object.values(inMemoryDevices).find(d => {
    const port = Number(d.porta);
    const isFornDev = port === 8020 || port === 8777 || String(d.operationMode || '').toLowerCase().trim() === 'fornecimento';
    return port !== 8077 && port !== 8777 && port !== 8090 && !isFornDev;
  });
  if (anyDailyDev) return Number(anyDailyDev.porta);

  return 8025; // fallback padrão (Huawei)
}

// -- REGRA OFICIAL AXION: DIVISÃO INTELIGENTE DE PACOTES ESPECIAIS (SPLIT) --
// 1. Mensal: Vodacom *162# -> 5 -> 1 entrega 3GB (3072MB).
//    Se pedido > 3072MB (ex: 5GB, 8GB, 10GB): Parte 1 (3072MB) via Porta 8077 + Parte 2 (Resto) via Portas Diárias.
// 2. Tudo Top: Vodacom *111# -> 4 -> 3 -> 1 entrega 11GB (11264MB) + Minutos por 500 MT.
//    Se pedido > 11264MB (ex: 15GB, 25GB): Parte 1 (11264MB) via Porta 8077 + Parte 2 (Resto) via Portas Diárias.
const MENSAL_BASE_MB = 3072;     // 3 GB
const TUDO_TOP_BASE_MB = 11878;  // 11.6 GB

function splitSpecialOrderIfEligible(orderDoc) {
  if (!orderDoc || orderDoc.isSplit) return false;
  const modo = String(orderDoc.modo || '').toLowerCase().trim();
  const qty = Number(orderDoc.quantidade) || 0;

  // 1. Split de Pacote Mensal
  if (modo === 'mensal' && qty > MENSAL_BASE_MB) {
    const totalMb = qty;
    const parte1 = MENSAL_BASE_MB;
    const parte2 = totalMb - parte1;
    const parentId = orderDoc.id || orderDoc.orderId;
    const part2Id = `${parentId}-DIARIO`;

    orderDoc.isSplit = true;
    orderDoc.splitPart = 1;
    orderDoc.splitTotalParts = 2;
    orderDoc.splitTotalMb = totalMb;
    orderDoc.splitOtherPartMb = parte2;
    orderDoc.part2Id = part2Id;
    orderDoc.quantidade = parte1;
    orderDoc.targetPort = 8077;
    orderDoc.input_val = '1'; // 1ª oferta mensal
    orderDoc.custo_operadora_mt = 95;

    const orderPart2 = {
      id: part2Id,
      orderId: part2Id,
      parentOrderId: parentId,
      numero: orderDoc.numero,
      quantidade: parte2,
      modo: 'diario',
      input_val: '',
      jid: orderDoc.jid || null,
      sender: orderDoc.sender || null,
      senderPhone: orderDoc.senderPhone || null,
      senderNumber: orderDoc.senderNumber || null,
      senderName: orderDoc.senderName || null,
      senderJid: orderDoc.senderJid || null,
      valor: orderDoc.valor || null,
      valor_pago: orderDoc.valor_pago || null,
      txn_id: orderDoc.txn_id || null,
      sms_ref: orderDoc.sms_ref || null,
      remetente: orderDoc.remetente || 'Bot',
      isFornecimento: Boolean(orderDoc.isFornecimento),
      origem: orderDoc.origem || null,
      tipo: orderDoc.tipo || null,
      targetPort: null,
      isSplit: true,
      splitPart: 2,
      splitTotalParts: 2,
      splitTotalMb: totalMb,
      splitOtherPartMb: parte1,
      status: 'waiting_part1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notified: false,
      groupNotified: false
    };

    inMemoryOrders.set(part2Id, orderPart2);
    saveOrdersToCache();

    console.log(`?? [SPLIT MENSAL AXION] Pedido Mensal ${parentId} (${totalMb}MB) dividido automaticamente:`);
    console.log(`   ?? Parte 1 (Mensal): ${parte1}MB -> Porta 8077 (1ª Oferta *162#)`);
    console.log(`   ?? Parte 2 (Diário): ${parte2}MB -> Portas Diárias (Aguardando conclusão da Parte 1)`);

    return true;
  }

  // 2. Split de Pacote Tudo Top / Ilimitado
  const isTop = modo === 'ilimitado' || modo === 'ilimitados' || modo.includes('top');
  if (isTop && qty > TUDO_TOP_BASE_MB) {
    const totalMb = qty;
    const parte1 = TUDO_TOP_BASE_MB;
    const parte2 = totalMb - parte1;
    const parentId = orderDoc.id || orderDoc.orderId;
    const part2Id = `${parentId}-DIARIO`;

    orderDoc.isSplit = true;
    orderDoc.splitPart = 1;
    orderDoc.splitTotalParts = 2;
    orderDoc.splitTotalMb = totalMb;
    orderDoc.splitOtherPartMb = parte2;
    orderDoc.part2Id = part2Id;
    orderDoc.quantidade = parte1;
    orderDoc.targetPort = 8077;
    orderDoc.input_val = '1'; // 1ª oferta Tudo Top (11GB)
    orderDoc.custo_operadora_mt = 500;

    const orderPart2 = {
      id: part2Id,
      orderId: part2Id,
      parentOrderId: parentId,
      numero: orderDoc.numero,
      quantidade: parte2,
      modo: 'diario',
      input_val: '',
      jid: orderDoc.jid || null,
      sender: orderDoc.sender || null,
      senderPhone: orderDoc.senderPhone || null,
      senderNumber: orderDoc.senderNumber || null,
      senderName: orderDoc.senderName || null,
      senderJid: orderDoc.senderJid || null,
      valor: orderDoc.valor || null,
      valor_pago: orderDoc.valor_pago || null,
      txn_id: orderDoc.txn_id || null,
      sms_ref: orderDoc.sms_ref || null,
      remetente: orderDoc.remetente || 'Bot',
      isFornecimento: Boolean(orderDoc.isFornecimento),
      origem: orderDoc.origem || null,
      tipo: orderDoc.tipo || null,
      targetPort: null,
      isSplit: true,
      splitPart: 2,
      splitTotalParts: 2,
      splitTotalMb: totalMb,
      splitOtherPartMb: parte1,
      status: 'waiting_part1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notified: false,
      groupNotified: false
    };

    inMemoryOrders.set(part2Id, orderPart2);
    saveOrdersToCache();

    console.log(`?? [SPLIT TUDO TOP AXION] Pedido Tudo Top ${parentId} (${totalMb}MB) dividido automaticamente:`);
    console.log(`   ?? Parte 1 (Tudo Top): ${parte1}MB -> Porta 8077 (1ª Oferta *111# 11GB + Minutos)`);
    console.log(`   ?? Parte 2 (Diário): ${parte2}MB -> Portas Diárias (Aguardando conclusão da Parte 1)`);

    return true;
  }

  return false;
}

function splitMensalOrderIfEligible(orderDoc) {
  return splitSpecialOrderIfEligible(orderDoc);
}

// -- REGRA OFICIAL AXION: DIVISÃO INTELIGENTE DE PACOTES DIÁRIOS (SPLIT DIÁRIO) --
// 1. Limite USSD da Vodacom: O valor máximo permitido por transferência � 10.240MB (10GB).
//    Se pedido > 10240MB (ex: 15GB, 20GB): Parte 1 (máx 10240MB) + Parte 2 (Resto).
// 2. Proteção de Saldo: Se nenhum celular diário tem saldo suficiente para cobrir o pedido inteiro,
//    mas o melhor celular tem saldo >= 100MB e a sobra também é >= 100MB:
//    Parte 1 (saldo disponível do melhor celular) + Parte 2 (Resto na fila aguardando).
function splitDailyOrderIfEligible(orderDoc) {
  if (!orderDoc || orderDoc.part2Id || orderDoc.status === 'waiting_part1') return false;
  const modo = String(orderDoc.modo || 'diario').toLowerCase().trim();
  const isDiario = modo === 'diario' || modo === '24hrs' || modo === '24h';
  if (!isDiario) return false;

  const qty = Number(orderDoc.quantidade) || 0;
  if (qty < 200) return false; // Para dividir com mínimo de 100MB por parte, precisa de pelo menos 200MB

  const isFornOrder = !!(orderDoc.isFornecimento || orderDoc.origem === 'fornecimento');

  // Buscar celulares diários online e aptos (isolando Fornecimento vs Revenda)
  const dailyDevs = Object.values(inMemoryDevices).filter(d => {
    const port = Number(d.porta);
    if (port === 8077 || port === 8777 || port === 8090 || !isDeviceApto(d)) return false;
    const devMode = ((port === 8077 || (port >= 8021 && port <= 8028))
      ? 'revenda'
      : (port === 8777 || port === 8020 ? 'fornecimento' : (d.operationMode || 'revenda'))
    ).toLowerCase().trim();
    return isFornOrder ? devMode === 'fornecimento' : devMode === 'revenda';
  });
  if (dailyDevs.length === 0) return false;

  dailyDevs.sort((a, b) => getDeviceAvailableMb(b) - getDeviceAvailableMb(a));
  const bestDev = dailyDevs[0];
  const bestBalance = getDeviceAvailableMb(bestDev);

  let shouldSplit = false;
  let parte1 = 0;
  let parte2 = 0;

  // Caso 1: Pedido maior que o teto máximo permitido por envio USSD da Vodacom (10.240MB = 10GB)
  if (qty > 10240) {
    const maxParte1 = 10240;
    parte1 = bestBalance >= 100 ? Math.min(maxParte1, Math.floor(bestBalance)) : maxParte1;
    if (parte1 >= qty) parte1 = 10240;
    parte2 = qty - parte1;
    if (parte1 >= 100 && parte2 >= 100) {
      shouldSplit = true;
    }
  }
  // Caso 2: Nenhum celular diário tem saldo suficiente para cobrir o pedido inteiro,
  // mas o melhor celular tem saldo >= 100MB e a sobra também é >= 100MB
  else if (bestBalance < qty && bestBalance >= 100 && (qty - bestBalance) >= 100) {
    shouldSplit = true;
    parte1 = Math.floor(bestBalance);
    parte2 = qty - parte1;
  }

  if (shouldSplit && parte1 >= 100 && parte2 >= 100) {
    const currentPart = Number(orderDoc.splitPart) || 1;
    const nextPart = currentPart + 1;
    const parentId = orderDoc.parentOrderId || orderDoc.id || orderDoc.orderId;
    const part2Id = `${parentId}-P${nextPart}`;
    const totalMb = Number(orderDoc.splitTotalMb) || qty;

    orderDoc.isSplit = true;
    orderDoc.splitPart = currentPart;
    orderDoc.splitTotalParts = nextPart;
    orderDoc.splitTotalMb = totalMb;
    orderDoc.splitOtherPartMb = parte2;
    orderDoc.part2Id = part2Id;
    orderDoc.quantidade = parte1;
    orderDoc.targetPort = Number(bestDev.porta);

    const orderPart2 = {
      id: part2Id,
      orderId: part2Id,
      parentOrderId: parentId,
      numero: orderDoc.numero,
      quantidade: parte2,
      modo: 'diario',
      input_val: '',
      jid: orderDoc.jid || null,
      sender: orderDoc.sender || null,
      senderPhone: orderDoc.senderPhone || null,
      senderNumber: orderDoc.senderNumber || null,
      senderName: orderDoc.senderName || null,
      senderJid: orderDoc.senderJid || null,
      valor: orderDoc.valor || null,
      valor_pago: orderDoc.valor_pago || null,
      txn_id: orderDoc.txn_id || null,
      sms_ref: orderDoc.sms_ref || null,
      remetente: orderDoc.remetente || 'Bot',
      isFornecimento: Boolean(orderDoc.isFornecimento),
      origem: orderDoc.origem || null,
      tipo: orderDoc.tipo || null,
      targetPort: null,
      isSplit: true,
      splitPart: nextPart,
      splitTotalParts: nextPart,
      splitTotalMb: totalMb,
      splitOtherPartMb: parte1,
      status: 'waiting_part1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notified: false,
      groupNotified: false
    };

    inMemoryOrders.set(part2Id, orderPart2);
    saveOrdersToCache();

    console.log(`?? [SPLIT DIÁRIO INTELIGENTE] Pedido Diário ${parentId} (${totalMb}MB) dividido automaticamente:`);
    console.log(`   ?? Parte 1: ${parte1}MB -> Porta ${bestDev.porta} (Saldo disponível: ${bestBalance}MB)`);
    console.log(`   ?? Parte 2: ${parte2}MB -> Fila de espera (Aguardando conclusão da Parte 1)`);

    return true;
  }

  return false;
}

function isDeviceApto(dev) {
  if (!dev) return false;
  if (dev.paused === true) return false; // Pausado manualmente pelo operador
  const now = Date.now();
  const lastSeen = new Date(dev.lastSeen || 0).getTime();
  const isOnline = (now - lastSeen) < 90000;
  if (!isOnline) return false;
  if (dev.pending_order) return false;
  if (dev.livre === false) return false;

  const port = Number(dev.porta);

  // -- PORTA DEDICADA DE SMS & ATENDIMENTO (8090) --
  // Nunca atende pacotes de dados USSD (diários, semanais ou mensais)
  if (port === 8090 || dev.tipo === 'sms_dedicated') {
    return false;
  }

  // -- PORTAS ESPECIAIS (8077 - Semanais/Mensais/Ilimitados e 8777 - Saldo/Cr�dito) --
  if (port === 8077 || port === 8777) {
    if (dev.sem_saldo === true) return false;
    return true;
  }

  // -- PORTAS DI�RIAS (todas as demais portas) --
  if (dev.limite_atingido === true) return false;
  if (dev.sem_saldo === true) return false;
  if (dev.transfers_available !== undefined && dev.transfers_available <= 0) return false;

  if (getDeviceAvailableMb(dev) < 100) return false;

  return true;
}

const MIN_TRANSFER_MB = 100;
const MAX_ENVIOS_POR_SIM = 10;

function getDeviceAvailableMb(dev) {
  if (!dev) return 0;
  const port = Number(dev.porta);
  if (port === 8077 || port === 8777) return 102400; // Planos ilimitados/semanais/mensais/saldo
  if (dev.sem_saldo === true || dev.limite_atingido === true) return 0;

  const sim1Envios = (dev.sim1_envios !== undefined && dev.sim1_envios !== null) ? Number(dev.sim1_envios) : 0;
  const sim2Envios = (dev.sim2_envios !== undefined && dev.sim2_envios !== null) ? Number(dev.sim2_envios) : 0;

  const rawS1 = (dev.sim1_saldo_mb !== undefined && dev.sim1_saldo_mb !== null) ? Math.max(0, Number(dev.sim1_saldo_mb)) : null;
  const rawS2 = (dev.sim2_saldo_mb !== undefined && dev.sim2_saldo_mb !== null) ? Math.max(0, Number(dev.sim2_saldo_mb)) : null;

  const s1 = rawS1 !== null ? (sim1Envios >= MAX_ENVIOS_POR_SIM ? 0 : rawS1) : 0;
  const s2 = rawS2 !== null ? (sim2Envios >= MAX_ENVIOS_POR_SIM ? 0 : rawS2) : 0;
  const hasPerSimSaldo = rawS1 !== null || rawS2 !== null;
  const smb = (!hasPerSimSaldo && dev.saldo_mb !== undefined && dev.saldo_mb !== null) ? Math.max(0, Number(dev.saldo_mb)) : 0;

  const slot = dev.active_sim_slot || 1;
  const slotSaldo = slot === 2 ? s2 : s1;

  // 1. Se o slot ativo tem saldo suficiente (>= 100MB) e envios disponiveis, usar o saldo do slot ativo
  if (slotSaldo >= MIN_TRANSFER_MB) {
    return slotSaldo;
  }

  // 2. Se o slot ativo tem < 100MB ou atingiu 10 envios, verificar o outro slot
  const otherSlotSaldo = slot === 2 ? s1 : s2;
  if (otherSlotSaldo >= MIN_TRANSFER_MB) {
    return otherSlotSaldo;
  }

  // 3. Caso geral (apenas se o dispositivo nao reportar saldo por SIM)
  return Math.max(s1, s2, smb);
}

app.get(['/api/devices/:port/health', '/:port/health'], (req, res) => {
  const port = Number(req.params.port);
  let dev = inMemoryDevices[port];
  if (!dev) {
    // Auto-registar qualquer novo celular que reporte pela primeira vez
    const carrierName = port === 8023 ? 'Vodacom (Huawei)' :
                        port === 8025 ? 'Vodacom (Huawei 8025)' :
                        port === 8077 ? 'Movitel (Xiaomi 8077)' :
                        port === 8777 ? 'Vodacom (Saldo)' :
                        `Vodacom (Celular ${port})`;
    dev = {
      porta: port,
      carrier: carrierName,
      saldo_mb: 0,
      sem_saldo: false,
      livre: true,
      is_busy: false,
      pending_order: null,
      lastSeen: new Date().toISOString()
    };
    inMemoryDevices[port] = dev;
    console.log(`?? [NOVO DISPOSITIVO] Celular Porta ${port} registado automaticamente! (${carrierName})`);
  }

  const reqLicenseId = (req.headers['x-license-id'] || req.query.license_id || '').trim();
  const reqOpMode = ((port === 8077 || (port >= 8021 && port <= 8028)) ? 'revenda' : ((port === 8777 || port === 8020) ? 'fornecimento' : (req.headers['x-operation-mode'] || req.query.operation_mode || 'revenda'))).trim().toLowerCase();
  if (reqLicenseId) dev.licenseId = reqLicenseId;
  if (reqOpMode) dev.operationMode = reqOpMode;

  // -- LIMITE DE CELULARES DO PLANO (NÃO-MASTER) --
  const activeLicId = (dev.licenseId || 'master').trim();
  let maxPhonesAllowed = 9999;
  if (activeLicId && activeLicId.toLowerCase() !== 'master') {
    try {
      const lm = require('./licensing/license_manager');
      const lim = lm.getLimites(activeLicId);
      if (lim && lim.celulares_max > 0) maxPhonesAllowed = lim.celulares_max;
    } catch (_) {}
  } else if (global.KANET_LICENSE_LIMITS && Number(global.KANET_LICENSE_LIMITS.celulares_max) > 0) {
    maxPhonesAllowed = Number(global.KANET_LICENSE_LIMITS.celulares_max);
  }
  if (maxPhonesAllowed < 9999) {
    // O limite conta APENAS celulares de transferência (exclui o celular dedicado de SMS/Pagamentos 8090)
    const isPaymentOnlyDev = port === 8090 || dev.tipo === 'sms_dedicated' || reqOpMode === 'sms';
    if (!isPaymentOnlyDev) {
      const activePortsForLic = Object.values(inMemoryDevices)
        .filter(d => d && Number(d.porta) !== 8090 && d.tipo !== 'sms_dedicated' && ((d.licenseId || 'master').trim().toLowerCase() === activeLicId.toLowerCase()) && (Date.now() - new Date(d.lastSeen || 0).getTime()) < 90000)
        .map(d => Number(d.porta))
        .sort((a, b) => a - b);
      const pos = activePortsForLic.indexOf(port);
      if (pos >= maxPhonesAllowed) {
        return res.json({ status: 'ok', has_order: false, pending_order: null, license_phone_limit: true, maxPhones: maxPhonesAllowed });
      }
    }
  }

  // -- AUTO-DISPATCH DE PEDIDOS PENDENTES DA FILA (ROTEAMENTO ESTRITO & APTID�O) --
  // - Portas Diárias (8025, 8023, 8024): Exclusivas para pacotes diários (24hrs)
  // - Porta 8077: Exclusiva para pacotes semanais, mensais e ilimitados (NUNCA assume diários)
  // - Porta 8777: Exclusiva para recargas de saldo/cr�dito
  // - S� atribui pedidos se o celular estiver 100% APTO (com saldo >= 100MB e sem ter atingido limite diário)
  // Auto-desbloqueio de partes filhas (waiting_part1) caso a parte anterior já tenha concluído
  for (const [wId, wOrd] of inMemoryOrders.entries()) {
    if (wOrd.status !== 'waiting_part1') continue;
    const partNum = Number(wOrd.splitPart) || 2;
    const baseParentId = wOrd.parentOrderId || String(wId).replace(/-P\d+$/, '');
    const prevId = partNum <= 2 ? baseParentId : `${baseParentId}-P${partNum - 1}`;
    const prevOrd = inMemoryOrders.get(prevId) || (wOrd.parentOrderId ? inMemoryOrders.get(wOrd.parentOrderId) : null);
    if (prevOrd && prevOrd.status === 'completed') {
      wOrd.status = 'pending';
      wOrd.updatedAt = new Date().toISOString();
      console.log(`🔄 [AUTO-DESBLOQUEIO SPLIT] ${wId} promovido de waiting_part1 para pending (parte anterior ${prevId} concluída).`);
    }
  }

  const cooldownActive = dev.lastOrderCompletedAt && (Date.now() - dev.lastOrderCompletedAt < 6000);
  if (isDeviceApto(dev) && !cooldownActive) {
    for (const [orderId, order] of inMemoryOrders.entries()) {
        if (order.status !== 'pending') continue;

        // -- FILTRO MULTI-TENANT DE LICEN�A (ISOLAMENTO DE CLIENTES) --
        const devLic = (dev.licenseId || 'master').toLowerCase().trim();
        const ordLic = (order.licenseId || 'master').toLowerCase().trim();
        if (devLic !== ordLic) {
          continue; // Pedido pertence a outro cliente/licen�a!
        }

        // -- FILTRO RIGOROSO DE MODO DE OPERA��O (REVENDA vs FORNECIMENTO) --
        const devMode = ((port === 8077 || (port >= 8021 && port <= 8028)) ? 'revenda' : (port === 8777 || port === 8020 ? 'fornecimento' : (dev.operationMode || 'revenda'))).toLowerCase().trim();
        const m = String(order.modo || '').toLowerCase().trim();
        const isEspecial = m === 'semanal' || m === 'mensal' || m === 'ilimitado' || m === 'ilimitados' || m.startsWith('esp') || m.includes('seman') || m.includes('mens') || m.includes('top');
        const isSaldo = m === 'saldo' || m === 'credito' || order.tipo === 'saldo';
        const isFornecOrder = !!(order.isFornecimento || isSaldo || order.origem === 'fornecimento');

        // Regra estrita:
        // - Pedidos de REVENDA (!isFornecOrder) so vao para dispositivos em modo 'revenda' (8077 para especiais, 8021..8028 para diarios)
        // - Pedidos de FORNECIMENTO (isFornecOrder) so vao para dispositivos em modo 'fornecimento' (8777 para saldo, 8020 ou portas de fornecimento para diarios)
        const isHybridSaldo8077 = (port === 8077 && isSaldo && Boolean(dev.allowSaldo8077));
        if (isHybridSaldo8077) {
          const d8777 = inMemoryDevices[8777];
          const has8777Online = d8777 && ((Date.now() - new Date(d8777.lastSeen || 0).getTime()) < 90000) && isDeviceApto(d8777);
          if (has8777Online) continue; // Priorizar sempre celular 8777 dedicado se estiver online
        } else {
          if (isFornecOrder && devMode !== 'fornecimento') {
            continue;
          }
          if (!isFornecOrder && devMode !== 'revenda') {
            continue;
          }
        }
        if (port === 8077 && !isEspecial && !isHybridSaldo8077) {
          continue;
        }
        if (port === 8777 && !isSaldo) {
          continue;
        }

        // TTL / Validade maxima do pedido: 24 horas (pedidos sem saldo ficam na fila ate haver saldo)
        if (order.createdAt) {
          const ageMs = Date.now() - new Date(order.createdAt).getTime();
          if (ageMs > 24 * 60 * 60 * 1000) { // > 24 horas
            order.status = 'expired';
            order.lastError = 'Pedido expirado (mais de 24 horas na fila sem saldo disponivel)';
            order.completedAt = new Date().toISOString();
            console.warn(`? [EXPIRA��O] Pedido ${orderId} (${order.quantidade}MB -> ${order.numero}) expirou apos 24h na fila.`);
            continue;
          }
        }

        // Aplicar regra Ka-Net de divisão de pacotes Mensais (1ª oferta + resto diário) e Diários
        splitMensalOrderIfEligible(order);
        splitDailyOrderIfEligible(order);

        let isCompatible = isPortCompatibleWithModo(port, order.modo);

        // Se este pedido já falhou ou deu timeout nesta porta, dar prioridade a outro celular compatível (mesmo que ocupado no momento)
        if (order.failedPorts && order.failedPorts.includes(port)) {
          const nowCheck = Date.now();
          const hasOtherCompatibleOnline = Object.values(inMemoryDevices).some(d => {
            if (!d || !d.porta) return false;
            const dPort = Number(d.porta);
            if (dPort === port) return false;
            if (order.failedPorts.includes(dPort)) return false;
            if (!isPortCompatibleWithModo(dPort, order.modo)) return false;
            const dLastSeen = new Date(d.lastSeen || 0).getTime();
            const dOnline = (nowCheck - dLastSeen) < 90000;
            return dOnline && isDeviceApto(d);
          });
          if (hasOtherCompatibleOnline) {
            continue; // Pula esta porta que já falhou e aguarda outra porta livre/online!
          }
        }

        if (order.targetPort && order.targetPort !== port) {
          const targetDev = inMemoryDevices[order.targetPort];
          const nowMs = Date.now();
          const targetLastSeen = targetDev ? new Date(targetDev.lastSeen || 0).getTime() : 0;
          const targetOnline = targetDev && (nowMs - targetLastSeen < 90000);
          const targetApto = targetDev && isDeviceApto(targetDev);
          // O celular alvo só impede outros se estiver online, apto, livre E sem nenhuma tarefa pendente atribu�da
          const isTargetReallyFree = targetOnline && targetApto && !targetDev.isBusy && !targetDev.pending_order;
          if (isTargetReallyFree) {
            isCompatible = false;
          } else {
            // Se o alvo não está livre ou ficou offline, limpar targetPort para liberar para qualquer porta apta
            order.targetPort = null;
          }
        }
        // GARANTIA ABSOLUTA: Porta 8077 aceita APENAS semanal, mensal ou ilimitado (ou saldo se Modo Híbrido estiver ativo; NUNCA diários)
        if (port === 8077) {
          const m = String(order.modo || '').toLowerCase().trim();
          const isEspecial = m === 'semanal' || m === 'mensal' || m === 'ilimitado' || m === 'ilimitados' || m.startsWith('esp') || m.includes('seman') || m.includes('mens') || m.includes('top');
          const isSaldoMode = m === 'saldo' || m === 'credito' || m === 'saldo_ussd' || order.tipo === 'saldo';
          if (!isEspecial && !(isSaldoMode && Boolean(dev.allowSaldo8077))) {
            isCompatible = false;
          }
        }
        if (isCompatible) {
          const orderMb = Number(order.quantidade) || 0;
          const availableMb = getDeviceAvailableMb(dev);
          const isDiarioMode = (order.modo || 'diario').toLowerCase().trim() === 'diario' || (order.modo || 'diario').toLowerCase().trim() === '24hrs';

          // Se for modo diário e o celular atual N�O tiver saldo suficiente para cobrir o pedido inteiro:
          if (isDiarioMode && orderMb > availableMb) {
            // Se existir outro celular online, livre e apto com saldo suficiente para cobrir o pedido inteiro,
            // não dividir agora — deixar esse celular pegar o pedido completo!
            const hasFullCapablePort = Object.values(inMemoryDevices).some(d => {
              if (!d || !d.porta) return false;
              const dPort = Number(d.porta);
              if (dPort === port) return false;
              const dLastSeen = new Date(d.lastSeen || 0).getTime();
              const dOnline = (Date.now() - dLastSeen) < 90000;
              if (!dOnline || !isDeviceApto(d) || d.isBusy || d.pending_order) return false;
              if (!isPortCompatibleWithModo(dPort, order.modo)) return false;
              if (order.failedPorts && order.failedPorts.includes(dPort)) return false;
              return getDeviceAvailableMb(d) >= orderMb;
            });
            if (hasFullCapablePort) {
              continue;
            }

            // Tentar divisão inteligente se este celular tiver pelo menos MIN_TRANSFER_MB (100MB) e sobra >= 100MB:
            // FIX: Permitir re-split mesmo em pedidos isSplit=true (ex: camada diaria do mensal/tudo-top)
            //    A flag isSplit indica apenas que eh uma fatia de um pedido maior; ela mesma pode ser
            //    subdividida entre multiplos celulares se nenhum tiver saldo suficiente para cobri-la inteira.
            const currentDepth = Number(order.splitDepth || (order.isSplit ? 1 : 0));
            const p2Count = (String(order.id || order.orderId || orderId).match(/-P2/g) || []).length;
            const canSplit = availableMb >= MIN_TRANSFER_MB &&
                             (orderMb - availableMb) >= MIN_TRANSFER_MB &&
                             currentDepth < 4 &&
                             p2Count < 4;

            if (canSplit && !order.part2Id) {
              const currentPart = Number(order.splitPart) || 1;
              const nextPart = currentPart + 1;
              const totalMb = Number(order.splitTotalMb) || orderMb;
              const parte1 = Math.floor(availableMb);
              const parte2 = orderMb - parte1;
              const parentId = order.parentOrderId || order.id || order.orderId || orderId;
              const part2Id = `${parentId}-P${nextPart}`;

              // Configurar Parte atual nesta ordem
              order.isSplit = true;
              order.splitPart = currentPart;
              order.splitTotalParts = nextPart;
              order.splitDepth = currentDepth + 1;
              order.splitTotalMb = totalMb;
              order.splitOtherPartMb = parte2;
              order.part2Id = part2Id;
              order.quantidade = parte1;
              order.status = 'assigned';
              order.targetPort = port;
              order.assignedToPort = port;
              order.processingAt = new Date().toISOString();

              // Criar próxima parte aguardando a conclusão desta
              const orderPart2 = {
                id: part2Id,
                orderId: part2Id,
                parentOrderId: parentId,
                numero: order.numero,
                quantidade: parte2,
                modo: order.modo || 'diario',
                input_val: '',
                jid: order.jid || null,
                sender: order.sender || null,
                senderPhone: order.senderPhone || null,
                senderNumber: order.senderNumber || null,
                senderName: order.senderName || null,
                senderJid: order.senderJid || null,
                valor: order.valor || null,
                valor_pago: order.valor_pago || null,
                txn_id: order.txn_id || null,
                sms_ref: order.sms_ref || null,
                remetente: order.remetente || 'Bot',
                isFornecimento: Boolean(order.isFornecimento),
                origem: order.origem || null,
                tipo: order.tipo || null,
                targetPort: null,
                isSplit: true,
                splitPart: nextPart,
                splitTotalParts: nextPart,
                splitDepth: currentDepth + 1,
                splitTotalMb: totalMb,
                splitOtherPartMb: parte1,
                status: 'waiting_part1',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                notified: false,
                groupNotified: false
              };
              inMemoryOrders.set(part2Id, orderPart2);
              saveOrdersToCache();

              dev.pending_order = {
                id: order.id || order.orderId || orderId,
                orderId: order.id || order.orderId || orderId,
                numero: order.numero,
                quantidade: parte1,
                modo: order.modo || 'diario',
                input_val: '',
                jid: order.jid || null,
                timestamp: Date.now()
              };

              console.log(`?? [ENVIO INTELIGENTE DIVIDIDO] Pedido ${parentId} de ${totalMb}MB dividido em 2 partes:`);
              console.log(`   ?? Parte 1: ${parte1}MB atribu�do � Porta ${port} (Saldo disponível: ${availableMb}MB)`);
              console.log(`   ?? Parte 2: ${parte2}MB aguardando conclusão da Parte 1 para despacho por outra porta.`);

              break;
            } else {
              // ??? Celular não tem saldo para o pedido completo e não � eleg�vel para split:
              // NUNCA atribuir este pedido a esta porta! Pular para o próximo pedido da fila.
              continue;
            }
          }

          // Atribuição padrão (celular tem saldo suficiente para cobrir o pedido)
          order.status = 'assigned';
          order.targetPort = port;
          order.assignedToPort = port;
          order.processingAt = new Date().toISOString();
          saveOrdersToCache();

          dev.pending_order = {
            id: order.id || order.orderId,
            orderId: order.id || order.orderId,
            numero: order.numero,
            quantidade: order.quantidade,
            modo: order.modo || 'diario',
            input_val: order.input_val || '',
            jid: order.jid || null,
            timestamp: Date.now()
          };
          console.log(`?? [FILA NUVEM] Atribuindo pedido ${orderId} (${order.quantidade}MB [${order.modo || 'diario'}] -> ${order.numero}) ao Celular Apto Porta ${port} (Saldo: ${availableMb}MB)`);
          break;
        }
      }
  } else if (dev.limite_atingido || dev.sem_saldo || (dev.transfers_available !== undefined && dev.transfers_available <= 0)) {
    // -- L�GICA DE FALLBACK: redirecionar pedidos desta porta para outra porta disponível --
    const now2 = Date.now();
    const lastBlockLog = dev._lastBlockLogTime || 0;
    if (now2 - lastBlockLog > 30000) { // logar máx 1x a cada 30s por porta
      dev._lastBlockLogTime = now2;
      console.log(`?? [PAUSA OPERACIONAL] Celular Porta ${port} sem saldo ou atingiu o limite. A verificar portas alternativas...`);
    }

    for (const [orderId, order] of inMemoryOrders.entries()) {
      if (order.status === 'pending') {
        const designatedPort = order.targetPort || getPortForModo(order.modo, order.quantidade);
        if (designatedPort !== port) continue; // não � desta porta, ignorar

        // Procurar outra porta disponível que suporte o mesmo modo
        const modoOrder = (order.modo || 'diario').toLowerCase().trim();
        let fallbackDev = null;
        let fallbackPort = null;

        for (const [candidatePortStr, candidateDev] of Object.entries(inMemoryDevices)) {
          const candidatePort = Number(candidatePortStr);
          if (candidatePort === port) continue; // não usar a porta esgotada
          if (!isDeviceApto(candidateDev)) continue; // deve estar apto

          // Verificar se a porta candidata � compatével com o modo do pedido
          const candidateDesignated = getPortForModo(modoOrder, order.quantidade);
          // Aceitar apenas se o candidato for a porta correta para esse modo
          // Exceção: se a porta original for 8077 e não houver outra 8077, mas houver 8023 disponível e ambos forem vodacom
          // ? Para pacotes diários (8023) ? fallback: outra porta vodacom disponível  
          // ? Para semanais/mensais (8077) ? fallback: outra porta vodacom disponível
          // ? Para saldo (8777) ? sem fallback (porta específica)
          // FIX: Verificar saldo do candidato antes de aceitar como fallback (evitar deadlock)
          const cIsOrderDaily = modoOrder === 'diario' || modoOrder === '24hrs' || modoOrder === '24h';
          const cCandBalance = getDeviceAvailableMb(candidateDev);
          const cHasSaldo = cIsOrderDaily ? (cCandBalance >= (order.quantidade || 0)) : true;

          if (candidateDesignated === candidatePort && cHasSaldo) {
            // Porta perfeita para o modo E com saldo suficiente
            fallbackDev = candidateDev;
            fallbackPort = candidatePort;
            break;
          }

          // -- FALLBACK ESTRITO: manter compatibilidade de modo --
          // Diários (8024/8025/8023) ? só fallback para outras portas diárias (NUNCA 8077 nem 8777)
          // Semanais/Mensais/Ilimitados (8077) ? só fallback para portas não-diárias e não-8777
          // Saldo (8777) ? sem fallback
          const isOrderDaily = modoOrder === 'diario' || modoOrder === '24hrs' || modoOrder === '24h';
          const candidateIsDaily = candidatePort !== 8077 && candidatePort !== 8777;
          if (modoOrder !== 'saldo' && modoOrder !== 'credito' && candidatePort !== 8777) {
            // Pedido diário ? candidato deve ser porta diária (não 8077)
            if (isOrderDaily && !candidateIsDaily) continue; // BLOQUEAR 8077 para pedidos diários
            // Pedido semanal/mensal/ilimitado ? NUNCA enviar para portas diárias!
            if (!isOrderDaily && candidateIsDaily) continue;
            if (!isPortCompatibleWithModo(candidatePort, modoOrder)) continue;
            // FIX: So aceitar fallback com saldo suficiente
            if (!fallbackDev && cHasSaldo) {
              fallbackDev = candidateDev;
              fallbackPort = candidatePort;
            }
          }
        }

        const isOrderDaily = modoOrder === 'diario' || modoOrder === '24hrs' || modoOrder === '24h';
        const fallbackHasBalance = fallbackDev ? (isOrderDaily ? getDeviceAvailableMb(fallbackDev) >= (order.quantidade || 0) : true) : false;

        if (fallbackDev && fallbackPort && fallbackHasBalance) {
          // Redirecionar pedido para a porta de fallback
          const volStr = formatOrderVolume(order);
          const volLabel = isSaldoOrder(order) ? '💵 *Saldo:*' : '📦 *Volume:*';
          const horaAgora = new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' });

          order.status = 'assigned';
          order.targetPort = fallbackPort;
          order.assignedToPort = fallbackPort;
          order.originalPort = port;
          order.redirected = true;
          order.processingAt = new Date().toISOString();

          fallbackDev.pending_order = {
            id: order.orderId || order.id,
            orderId: order.orderId || order.id,
            numero: order.numero,
            quantidade: order.quantidade,
            modo: order.modo || 'diario',
            input_val: order.input_val || '',
            jid: order.jid || null,
            timestamp: Date.now()
          };

          console.log(`?? [REDIRECIONAMENTO] Pedido ${orderId} redirecionado: Porta ${port} (cheia/sem saldo) ? Porta ${fallbackPort} (apta)`);

          // Notificar o grupo de notificações sobre o redirecionamento
          notificarGrupoOrdem(order, 'notif',
            `🔀 *REDIRECIONAMENTO AUTOMÁTICO DE PEDIDO* ⚡\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🔑 *Ref:* \`${orderId}\`\n` +
            `📲 *Destino:* *${order.numero}*\n` +
            `${volLabel} *${volStr}*\n` +
            `📱 *Porta Original:* Celular ${port} (Sem saldo / Limite atingido)\n` +
            `🔄 *Redirecionado Para:* Celular ${fallbackPort} (Disponível)\n` +
            `🕒 *Hora:* ${horaAgora}\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🚀 O pedido será processado automaticamente pelo celular alternativo.`
          );
          break; // só redirecionar 1 por vez
        } else {
          // Nenhuma porta disponível para este modo � avisar grupo (1x por pedido)
          // FIX DEADLOCK: Garantir que o pedido fica em 'pending' com targetPort=null
          // para que qualquer porta que recarregue saldo possa pega-lo imediatamente.
          order.status = 'pending';
          order.targetPort = null;
          order.assignedToPort = null;
          order.processingAt = null;
          if (!order._noFallbackNotified) {
            order._noFallbackNotified = true;
            const volStr = formatOrderVolume(order);
            const volLabel = isSaldoOrder(order) ? '💵 *Saldo:*' : '📦 *Volume:*';
            const horaAgora = new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' });
            notificarGrupoOrdem(order, 'erro',
              `⏳ *PEDIDO EM ESPERA — SEM CELULAR DISPONÍVEL* ⚠️\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              `🔑 *Ref:* \`${orderId}\`\n` +
              `📲 *Destino:* *${order.numero}*\n` +
              `${volLabel} *${volStr}*\n` +
              `📱 *Porta Necessária:* Celular ${port}\n` +
              `🕒 *Hora:* ${horaAgora}\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              `⚠️ Todos os celulares disponíveis para este tipo de pacote estão sem saldo ou atingiram o limite.\n` +
              `💡 *Solução:* Abra o *Slim SIM Card* para zerar os contadores ou troque os cartões.`
            );
            console.log(`?? [SEM FALLBACK] Pedido ${orderId} (${volStr}) em espera � nenhum celular disponível para Porta ${port}.`);
          }
          if (!order._clientWaitNotified && order.jid && baileysEngine) {
            order._clientWaitNotified = true;
            if (typeof baileysEngine.addWaitingBuyer === 'function') {
              baileysEngine.addWaitingBuyer(order.jid);
            }
            const volCli = formatOrderVolume(order);
            sendOrderClientMessage(order, order.jid,
              `⏳ *UM MOMENTO, POR FAVOR!* 🙏\n\n` +
              `O teu pedido (*${volCli}* para *${order.numero}*) já está guardado na fila, mas neste momento os celulares atingiram o limite de transferência / ficaram sem stock temporariamente.\n\n` +
              `Pedimos que aguardes um pouco mais — assim que o ADM trocar os cartões e zerar as portas, o envio entra automaticamente! 🚀`
            ).catch(() => {});
          }
          break;
        }
      }
    }
  }

  const now = Date.now();
  const lastSeen = new Date(dev.lastSeen || 0).getTime();
  const isOnline = (now - lastSeen) < 180000; // 3 min window

  const pendingCmds = dev.pending_commands || {};
  dev.pending_commands = null; // consumido

  let pendingSms = null;
  if (smsSalesEngine && typeof smsSalesEngine.getNextPendingSms === 'function') {
    const isSmsCapable = port === 8077 || port === 8090 || dev.tipo === 'sms_and_ussd' || dev.tipo === 'sms' || dev.tipo === 'sms_dedicated';
    pendingSms = smsSalesEngine.getNextPendingSms(port, isSmsCapable);
  }

  return res.json({
    status: isOnline ? 'ok' : 'offline',
    online: isOnline,
    pending_sms: pendingSms,
    ...pendingCmds,
    ...dev
  });
});

app.post(['/api/devices/:port/status', '/api/devices/:port/heartbeat'], (req, res) => {
  const port = Number(req.params.port);
  const currentDev = inMemoryDevices[port] || {};

  // Preservar pending_order existente se o heartbeat não enviou pending_order explicitamente
  let pendingOrder = currentDev.pending_order;
  if ('pending_order' in req.body) {
    pendingOrder = req.body.pending_order;
  }

  // -- FIX SALDO NULL: Nunca sobrescrever saldo conhecido com null/undefined --
  // O app Android envia null quando o saldo ainda não foi consultado via USSD.
  // Preservar o último saldo real para não confundir o roteador de pedidos.
  const bodyClean = { ...req.body };

  const reqStatusLic = (req.body?.license_id || req.headers['x-license-id'] || req.query.license_id || '').trim();
  const reqStatusMode = ((port === 8077 || (port >= 8021 && port <= 8028)) ? 'revenda' : ((port === 8777 || port === 8020) ? 'fornecimento' : (req.body?.operation_mode || req.headers['x-operation-mode'] || req.query.operation_mode || ''))).trim().toLowerCase();
  if (reqStatusLic) bodyClean.licenseId = reqStatusLic;
  if (reqStatusMode) bodyClean.operationMode = reqStatusMode;
  if ('allow_saldo_8077' in (req.body || {})) bodyClean.allowSaldo8077 = Boolean(req.body.allow_saldo_8077);

  // -- REGRA OBRIGAT�RIA PORTA 8077: Apenas 1 Cart�o SIM (SIM 1) --
  if (port === 8077) {
    bodyClean.sim2_saldo_mb = 0;
    bodyClean.sim2_envios = 0;
    bodyClean.active_sim_slot = 1;
    bodyClean.carrier = 'Vodacom (1 Cart�o - SIM 1)';
  }

  const saldoFields = ['sim1_saldo_mb', 'sim2_saldo_mb', 'saldo_mb'];
  for (const field of saldoFields) {
    if (field in bodyClean && (bodyClean[field] === null || bodyClean[field] === undefined || bodyClean[field] < 0)) {
      // Manter o valor anterior se existir; caso contr�rio remover para não poluir
      if (currentDev[field] !== null && currentDev[field] !== undefined && currentDev[field] >= 0) {
        bodyClean[field] = currentDev[field]; // preservar saldo real anterior
      } else {
        delete bodyClean[field]; // nunca havia saldo, não definir
      }
    }
  }

  // Se o operador definiu o saldo manualmente pelo painel nos últimos 5 minutos,
  // não deixar o celular sobrescrever com saldo menor/sem_saldo antes que o novo saldo seja aplicado
  const isManualOverride = currentDev.manual_saldo_override && (Date.now() - currentDev.manual_saldo_override < 300000);
  if (isManualOverride) {
    if (bodyClean.sim1_saldo_mb !== undefined && bodyClean.sim1_saldo_mb < 100 && (currentDev.sim1_saldo_mb || 0) >= 100) {
      bodyClean.sim1_saldo_mb = currentDev.sim1_saldo_mb;
      bodyClean.saldo_mb = currentDev.saldo_mb;
      bodyClean.sem_saldo = false;
      bodyClean.is_apto = true;
      bodyClean.livre = true;
    }
  } else if (currentDev.sem_saldo_locked) {
    const phoneDidReset =
      bodyClean.manual_reset === true ||
      (bodyClean.sem_saldo === false && (
        (Number(bodyClean.transfers_available || 0) >= 20 && Number(currentDev.transfers_available || 0) < 20) ||
        (Number(bodyClean.sim1_saldo_mb || 0) >= 10240 && Number(currentDev.sim1_saldo_mb || 0) < 10240) ||
        (Number(bodyClean.sim2_saldo_mb || 0) >= 10240 && Number(currentDev.sim2_saldo_mb || 0) < 10240)
      ));
    const lockExpired = currentDev.sem_saldo_locked_at && (Date.now() - currentDev.sem_saldo_locked_at > 10 * 60 * 1000);
    if (phoneDidReset || lockExpired) {
      currentDev.sem_saldo_locked = false;
      currentDev.sem_saldo_locked_at = null;
      currentDev.sem_saldo = false;
      currentDev.limite_atingido = false;
      for (const [, ord] of inMemoryOrders.entries()) {
        if (ord.status === 'pending' && ord.failedPorts && ord.failedPorts.includes(Number(port))) {
          ord.failedPorts = ord.failedPorts.filter(p => p !== Number(port));
        }
      }
      console.log(`🔓 [DESBLOQUEIO PORTA ${port}] Bloqueio sem_saldo_locked removido (${phoneDidReset ? 'Zerar no Gateway' : 'timeout 10min'}).`);
      if (phoneDidReset && baileysEngine && typeof baileysEngine.notificarSistemaLiberado === 'function') {
        baileysEngine.notificarSistemaLiberado('phone_reset').catch(() => {});
      }
    } else {
      // Manter porta bloqueada por falta de saldo até o operador zerar ou atualizar o saldo
      bodyClean.sem_saldo = true;
      bodyClean.is_apto = false;
    }
  }

  // Auto-expirar currentOrder preso por mais de 10 min
  if (currentDev.currentOrder && currentDev.currentOrder.timestamp) {
    if (Date.now() - Number(currentDev.currentOrder.timestamp) > 10 * 60 * 1000) {
      currentDev.currentOrder = null;
      currentDev.isBusy = false;
    }
  }
  if (req.body.last_result) {
    currentDev.currentOrder = null;
    currentDev.isBusy = false;
    pendingOrder = null;
  }

  inMemoryDevices[port] = {
    ...currentDev,
    ...bodyClean,
    porta: port,
    pending_order: pendingOrder,
    lastSeen: new Date().toISOString()
  };

  // -- FIX PEDIDOS FANTASMA: TTL de 10 min para pedidos presos em 'assigned'/'processing' --
  // Se o celular pegou o pedido mas nunca reportou resultado (crash, offline, etc.),
  // o pedido fica travado. Após 10 min sem resultado, volta automaticamente para 'pending'.
  const PROCESSING_TTL_MS = 3 * 60 * 1000; // 3 minutos
  for (const [orderId, order] of inMemoryOrders.entries()) {
    if ((order.status === 'assigned' || order.status === 'processing') &&
        order.assignedToPort === port && order.processingAt) {
      const processingAge = Date.now() - new Date(order.processingAt).getTime();
      if (processingAge > PROCESSING_TTL_MS) {
        order.status = 'pending';
        order.assignedToPort = null;
        order.processingAt = null;
        order.targetPort = null;
        order.lastError = `Timeout: celular porta ${port} não reportou resultado em ${Math.round(processingAge/60000)}min`;
        order.retryCount = (order.retryCount || 0) + 1;
        order.notified = false;
        order.groupNotified = false;
        saveOrdersToCache();
        console.warn(`? [TIMEOUT PEDIDO] Pedido ${orderId} estava em ${order.status} na Porta ${port} h� ${Math.round(processingAge/60000)}min sem resultado. Devolvido à fila.`);
      }
    }
  }

  // Notificar cliente no WhatsApp assim que o celular finalizar o envio USSD
  // Notificar cliente no WhatsApp e grupos assim que o celular finalizar o envio USSD
  if (req.body.last_result && req.body.last_result.id) {
    const resId = req.body.last_result.id;
    const order = inMemoryOrders.get(resId);
    let success = !!req.body.last_result.success;
    const resMsg = String(req.body.last_result.result || req.body.last_result.mensagem || req.body.last_result.error || '').toLowerCase();
    const isVodacomZeroMb = (resMsg.includes('0mb') || resMsg.includes('0 mb') || resMsg.includes('minim') || resMsg.includes('mínim')) &&
                            (resMsg.includes('tranferencia') || resMsg.includes('transferencia') || resMsg.includes('transferência') || resMsg.includes('ficar com') || resMsg.includes('obrigado'));
    const isTudoTopOrOffer = (
      resMsg.includes('recebeu') && (
        resMsg.includes('tudo top') || resMsg.includes('minutos') || resMsg.includes('sms') ||
        resMsg.includes('ilimitad') || resMsg.includes('validos') || resMsg.includes('válidos') ||
        resMsg.includes('validas') || resMsg.includes('válidas') ||
        resMsg.includes('mb') || resMsg.includes('gb') || resMsg.includes('oferta') || resMsg.includes('pacote') ||
        resMsg.includes('dados') || resMsg.includes('mensal') || resMsg.includes('semanal')
      )
    ) || resMsg.includes('tudo top') || resMsg.includes('oferta de dados') ||
    resMsg.includes('dados mensal') || resMsg.includes('dados semanal') ||
    resMsg.includes('minutos e sms ilimitados') || resMsg.includes('ilimitados p/ todas redes');
    const isSuccessText = isVodacomZeroMb || isTudoTopOrOffer ||
                          resMsg.includes('transferencia') || resMsg.includes('transferência') || resMsg.includes('tranferencia') ||
                          resMsg.includes('mmi') || resMsg.includes('concluid') || resMsg.includes('sucesso') ||
                          resMsg.includes('transferiste') || resMsg.includes('transferiu');
    const isErrorText = !isVodacomZeroMb && !isTudoTopOrOffer && (
      resMsg.includes('saldo insuficiente') || resMsg.includes('sem saldo') ||
      resMsg.includes('atingiste o limite') || resMsg.includes('invalido') || resMsg.includes('inválido')
    );
    const isParcialReported = !!(req.body.last_result && req.body.last_result.parcial);
    if (!success && isSuccessText && !isErrorText && !isParcialReported) {
      console.log(`? [USSD AUTO-OVERRIDE] Resposta contém confirmação Tudo Top/0MB/Transferência ('${resMsg}'). Marcando como SUCESSO!`);
      success = true;
      req.body.last_result.success = true;
    }
    const targetNum = (order && order.numero) || req.body.last_result.numero || 'N/A';
    const rawQty = (order && (order.splitTotalMb || order.quantidade)) || req.body.last_result.quantidade || 1024;
    const volStr = rawQty < 1024 ? `${rawQty} MB` : `${(rawQty / 1024).toFixed(rawQty % 1024 === 0 ? 0 : 1)} GB`;
    const horaAgora = new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' });

    // Resolver JID do cliente com m�xima resili�ncia (do pedido em cache, do body ou do histórico Baileys)
    let clientJid = (order && order.jid) || req.body.last_result.jid || null;
    if (!clientJid && resId && baileysEngine && typeof baileysEngine.getJidForOrder === 'function') {
      clientJid = baileysEngine.getJidForOrder(resId);
    }
    if (!clientJid && order && (order.sender || order.senderPhone || order.senderNumber || order.cliente_solicitante || order.numero)) {
      const p = String(order.sender || order.senderPhone || order.senderNumber || order.cliente_solicitante || order.numero).replace(/\D/g, '');
      if (p.length === 9) clientJid = `258${p}@s.whatsapp.net`;
      else if (p.length === 12 && p.startsWith('258')) clientJid = `${p}@s.whatsapp.net`;
    }

    if (clientJid && (!order || !order.notified) && baileysEngine) {
      if (success) {
        if (order) order.notified = true;

        const modoStr = String((order && order.modo) || req.body.last_result.modo || 'diario').toLowerCase().trim();
        let modoBadge = '';
        if (modoStr === 'semanal') {
          modoBadge = ' (Semanal - 7 Dias)';
        } else if (modoStr === 'mensal') {
          modoBadge = ' (Mensal - 30 Dias)';
        } else if (modoStr === 'tudo_top' || modoStr === 'ilimitado') {
          modoBadge = ' (Tudo Top / Ilimitado)';
        }

        const rawSender = (order && (order.senderPhone || order.sender || order.senderNumber)) || (req.body.last_result && req.body.last_result.sender) || '';
        const senderNome = (order && (order.senderName || order.nomeCliente)) || (req.body.last_result && req.body.last_result.senderName) || '';
        const senderJid = (order && (order.senderJid || order.participant)) || null;

        const isGroup = clientJid && clientJid.endsWith('@g.us');
        
        // Validação rigorosa: NUNCA usar LID como menção de número
        let realPhone = null;
        const cleanSenderDigits = String(rawSender).replace(/\D/g, '');
        if (cleanSenderDigits.length === 12 && cleanSenderDigits.startsWith('258') && /^2588[2-7]\d{7}$/.test(cleanSenderDigits)) {
          realPhone = cleanSenderDigits;
        } else if (cleanSenderDigits.length === 9 && /^8[2-7]\d{7}$/.test(cleanSenderDigits)) {
          realPhone = '258' + cleanSenderDigits;
        }

        // Se o remetente for LID (sem telefone limpo direto), usar o número ativado (targetNum) para mencionar o comprador
        if (!realPhone && targetNum) {
          const cleanTarget = String(targetNum).replace(/\D/g, '');
          if (cleanTarget.length === 9 && /^8[2-7]\d{7}$/.test(cleanTarget)) {
            realPhone = '258' + cleanTarget;
          } else if (cleanTarget.length === 12 && cleanTarget.startsWith('258') && /^2588[2-7]\d{7}$/.test(cleanTarget)) {
            realPhone = cleanTarget;
          }
        }

        let saudacao = '';
        const mentionsList = [];

        if (isGroup) {
          if (realPhone) {
            saudacao = `👤 *Cliente:* @${realPhone}\n`;
            mentionsList.push(realPhone + '@s.whatsapp.net');
            if (senderJid && String(senderJid).endsWith('@lid')) {
              mentionsList.push(senderJid);
            }
          } else if (senderNome && senderNome !== 'Cliente') {
            saudacao = `👤 *Cliente:* @${senderNome}\n`;
            if (senderJid) mentionsList.push(senderJid);
          }
        }

        const valorPago = (order && (order.valor || order.valor_pago)) || (req.body.last_result && (req.body.last_result.valor || req.body.last_result.valor_pago)) || null;
        const valorLinha = valorPago ? `💰 *Valor:* *${valorPago} MT*\n` : '';
        const cleanRef = (order && (order.txn_id || order.sms_ref)) || (String(resId).startsWith('WA-') ? String(resId).split('-')[1] : resId);

        // -- NOTIFICAÇÃO ESPECÍFICA DE PACOTES EM PARTES (SPLIT) --
        if (order && order.isSplit && order.part2Id) {
          const partNum = Number(order.splitPart) || 1;
          const totalParts = Number(order.splitTotalParts) || (partNum + 1);
          const part1Mb = Number(order.quantidade) || 0;
          const part1Str = part1Mb < 1024 ? `${part1Mb} MB` : `${(part1Mb / 1024).toFixed(part1Mb % 1024 === 0 ? 0 : 1)} GB`;
          const part2Mb = Number(order.splitOtherPartMb) || 0;
          const part2Str = part2Mb < 1024 ? `${part2Mb} MB` : `${(part2Mb / 1024).toFixed(part2Mb % 1024 === 0 ? 0 : 1)} GB`;
          const totalMb = Number(order.splitTotalMb) || (part1Mb + part2Mb);
          const totalStr = totalMb < 1024 ? `${totalMb} MB` : `${(totalMb / 1024).toFixed(totalMb % 1024 === 0 ? 0 : 1)} GB`;

          const msgParte1 = (
            `⚡ *${partNum}ª PARTE ENTREGUE (${partNum}/${totalParts})* 📦\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            saudacao +
            `📦 *Entregue agora:* *${part1Str}*\n` +
            `⏳ *Restante na fila:* *${part2Str}* _(Total: ${totalStr})_\n` +
            `📲 *Destino:* *${targetNum}*\n` +
            valorLinha +
            `🔑 *Ref:* \`${cleanRef}\`\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `⏳ _A ${partNum + 1}ª parte já está na fila e entra assim que houver saldo disponível!_`
          );

          try {
            sendOrderClientMessage(order, clientJid, msgParte1, { mentions: mentionsList })
              .catch(errSend => console.error(`❌ [NOTIFICAÇÃO WA PARTE ${partNum} ERRO]:`, errSend.message));
            console.log(`✅ [NOTIFICAÇÃO WA] Cliente ${clientJid} notificado de ${partNum}ª PARTE (${part1Str} de ${totalStr}) no pedido ${resId}`);
          } catch(errSendSync) {
            console.error(`❌ [NOTIFICAÇÃO WA PARTE ${partNum} CRASH]:`, errSendSync.message);
          }
        } else {
          const isSaldoTransfer = (modoStr === 'saldo' || modoStr === 'credito' || modoStr === 'saldo_ussd' || (order && order.tipo === 'saldo'));
          const qtdSaldoMt = (order && (order.quantidade || order.quantidade_mb)) || (req.body.last_result && req.body.last_result.quantidade) || 0;
          let headerConclusao = isSaldoTransfer ? `✅ *TRANSFERÊNCIA DE SALDO CONCLUÍDA* 💳\n` : `✅ *RECARGA CONCLUÍDA* ⚡\n`;
          let pacoteLinha = isSaldoTransfer ? `💵 *Saldo Enviado:* *${qtdSaldoMt} MT*\n` : `📦 *Pacote:* *${volStr}*${modoBadge}\n`;
          let consultaSaldoLinha = isSaldoTransfer ? `📊 *Consultar Saldo:* \`*100#\`\n` : `📊 *Consultar Saldo:* \`*100*03#\`\n`;

          if (!isSaldoTransfer && order && order.isSplit && !order.part2Id) {
            const partNum = Number(order.splitPart) || 2;
            const totalParts = Number(order.splitTotalParts) || partNum;
            const totalMb = Number(order.splitTotalMb) || Number(order.quantidade) || 0;
            const totalVolStr = totalMb < 1024 ? `${totalMb} MB` : `${(totalMb / 1024).toFixed(totalMb % 1024 === 0 ? 0 : 1)} GB`;
            headerConclusao = `✅ *RECARGA 100% CONCLUÍDA (${partNum}/${totalParts})* ⚡\n`;
            pacoteLinha = `📦 *Pacote Total:* *${totalVolStr}*${modoBadge} _(Entregue em ${totalParts} partes)_\n`;
          }

          const rankingFooter = buildRankingFooter(order);
          try {
            sendOrderClientMessage(order, clientJid,
              headerConclusao +
              `━━━━━━━━━━━━━━━━━━\n` +
              saudacao +
              pacoteLinha +
              `📲 *Destino:* *${targetNum}*\n` +
              valorLinha +
              `🔑 *Ref:* \`${cleanRef}\`\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              rankingFooter +
              consultaSaldoLinha +
              `_Obrigado por escolher a Axion!_`,
              { mentions: mentionsList }
            ).catch(errSend => {
              console.error(`? [NOTIFICAçãO WA ERRO] Falha ao enviar para ${clientJid}:`, errSend.message);
            });
            console.log(`?? [NOTIFICAçãO WA] Cliente ${clientJid} notificado de SUCESSO (${modoStr}) no pedido ${resId}`);
          } catch(errSendSync) {
            console.error(`? [NOTIFICAçãO WA CRASH]:`, errSendSync.message);
          }
        }
      } else {
        // ??? NUNCA enviar mensagem de aviso de instabilidade ao cliente no WhatsApp!
        // O reenvio acontece automaticamente no background. Enviar aviso assusta o cliente, que exige reembolso.
        console.log(`?? [RETRY SILENCIOSO] Instabilidade temporária no pedido ${resId}. Cliente não notificado para evitar falsos alarmes.`);
      }
    }

    // -- NOTIFICA��ES PARA OS GRUPOS DO SISTEMA (Anti-duplicação) --
    if (order) {
      const isParcial = !!(req.body.last_result && req.body.last_result.parcial) || (!success && Number(req.body.last_result.quantidade) > 0 && Number(req.body.last_result.quantidade) < (Number(req.body.last_result.quantidade_solicitada) || Number(order.quantidade) || 0));
      const qtdEntregue = Number(req.body.last_result.quantidade) || 0;
      const qtdPedida = Number(req.body.last_result.quantidade_solicitada) || Number(order.quantidade) || 0;

      if (success && !isParcial) {
        order.status = 'completed';
        order.completedAt = new Date().toISOString();
        order.lastError = null;
        if (inMemoryDevices[port]) inMemoryDevices[port].lastOrderCompletedAt = Date.now();
        console.log(`?? [PEDIDO SUCESSO] Pedido ${resId} concluído com sucesso pelo Celular Porta ${port}!`);
        if (baileysEngine && baileysEngine.addLog) {
          baileysEngine.addLog(`🔍 [STATUS COMPLETE] resId=${resId} porta=${port} jaNotif=${!!order.groupNotified}`);
        }
        try { decrementDeviceSaldo(port, order); } catch (e) { console.warn('[DECREMENT SALDO ERRO]', e.message); }
        if (order.licenseId && String(order.licenseId).toLowerCase() !== 'master') {
          try { require('./licensing/license_manager').recordLicenseSale(order.licenseId); } catch (_) {}
        }

        if (smsSalesEngine) {
          try { smsSalesEngine.notifyOrderCompleted(order); } catch (e) { console.warn('[SMS NOTIFY ERRO]', e.message); }
        }

        // Se este pedido foi parte de uma divisão inteligente, liberar a próxima parte na fila
        if (order.isSplit && order.part2Id) {
          const part2Order = inMemoryOrders.get(order.part2Id);
          if (part2Order && part2Order.status === 'waiting_part1') {
            part2Order.status = 'pending';
            part2Order.updatedAt = new Date().toISOString();
            console.log(`🚀 [PARTE ${part2Order.splitPart || 2} LIBERADA] (${part2Order.id} - ${part2Order.quantidade}MB) liberada para envio!`);
          }
        }
      } else if (isParcial && qtdEntregue > 0 && qtdPedida > qtdEntregue) {
        // ?? ENVIO PARCIAL CONCLUÍDO NO CELULAR: A primeira parte foi entregue!
        const diffMb = qtdPedida - qtdEntregue;
        order.status = 'completed';
        order.quantidade = qtdEntregue;
        order.completedAt = new Date().toISOString();
        order.lastError = `Parcial entregue: ${qtdEntregue}MB de ${qtdPedida}MB`;

        if (smsSalesEngine) {
          try { smsSalesEngine.notifyOrderCompleted(order); } catch (e) { console.warn('[SMS NOTIFY ERRO]', e.message); }
        }

        // ??? REGRA VODACOM: O envio mínimo por USSD � 100MB!
        // Se a diferen�a for insignificante (< 50MB, ex: 23MB de 1001MB entregues num pedido de 1024MB):
        // O cliente já recebeu ~98% do pacote (1GB). Não criar pedido de 23MB que ficaria preso na fila!
        if (diffMb < 50) {
          console.log(`? [PARCIAL QUASE TOTAL] Pedido ${resId} entregou ${qtdEntregue}MB de ${qtdPedida}MB. Diferen�a de apenas ${diffMb}MB (< 50MB tolerância). Pedido considerado 100% satisfeito!`);
        } else {
          // Se faltar >= 50MB e < 100MB, arredondar para 100MB para que a operadora aceite o USSD!
          const restanteMb = diffMb < 100 ? 100 : diffMb;
          const restanteId = `${resId}-RESTANTE`;
          const orderRestante = {
            id: restanteId,
            orderId: restanteId,
            parentOrderId: resId,
            numero: order.numero,
            quantidade: restanteMb,
          modo: order.modo || 'diario',
          input_val: '', // ?? Limpar input_val para que envie estritamente a diferen�a restante (restanteMb)
          jid: order.jid || null,
          sender: order.sender || null,
          senderPhone: order.senderPhone || null,
          senderNumber: order.senderNumber || null,
          senderName: order.senderName || null,
          senderJid: order.senderJid || null,
          valor: order.valor || null,
          valor_pago: order.valor_pago || null,
          txn_id: order.txn_id || null,
          sms_ref: order.sms_ref || null,
          remetente: order.remetente || 'Bot',
          isFornecimento: Boolean(order.isFornecimento),
          origem: order.origem || null,
          tipo: order.tipo || null,
          targetPort: null,
          isSplit: true,
          splitPart: 2,
          splitTotalParts: 2,
          splitTotalMb: qtdPedida,
          splitOtherPartMb: qtdEntregue,
          status: 'pending',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          notified: false,
          groupNotified: false
        };
        inMemoryOrders.set(restanteId, orderRestante);
        console.log(`?? [ENVIO PARCIAL REGISTADO] Pedido ${resId} entregou ${qtdEntregue}MB. Criado pedido ${restanteId} de ${restanteMb}MB na fila para conclusão!`);

        // Notificar cliente da 1ª parte parcial entregue no WhatsApp
        if (clientJid && baileysEngine) {
          const part1Str = qtdEntregue < 1024 ? `${qtdEntregue} MB` : `${(qtdEntregue / 1024).toFixed(qtdEntregue % 1024 === 0 ? 0 : 1)} GB`;
          const part2Str = restanteMb < 1024 ? `${restanteMb} MB` : `${(restanteMb / 1024).toFixed(restanteMb % 1024 === 0 ? 0 : 1)} GB`;
          const totalStr = qtdPedida < 1024 ? `${qtdPedida} MB` : `${(qtdPedida / 1024).toFixed(qtdPedida % 1024 === 0 ? 0 : 1)} GB`;
          const cleanRef = (order && (order.txn_id || order.sms_ref)) || (String(resId).startsWith('WA-') ? String(resId).split('-')[1] : resId);

          const rawSender = (order && (order.senderPhone || order.sender || order.senderNumber)) || '';
          const senderNome = (order && (order.senderName || order.nomeCliente)) || '';
          const isGroup = clientJid && clientJid.endsWith('@g.us');
          let saudacao = '';
          const mentionsList = [];
          if (isGroup) {
            const cleanSenderDigits = String(rawSender).replace(/\D/g, '');
            if (cleanSenderDigits.length === 9) {
              saudacao = `👤 *Cliente:* @258${cleanSenderDigits}\n`;
              mentionsList.push(`258${cleanSenderDigits}@s.whatsapp.net`);
            } else if (cleanSenderDigits.length === 12 && cleanSenderDigits.startsWith('258')) {
              saudacao = `👤 *Cliente:* @${cleanSenderDigits}\n`;
              mentionsList.push(`${cleanSenderDigits}@s.whatsapp.net`);
            } else if (senderNome && senderNome !== 'Cliente') {
              saudacao = `👤 *Cliente:* @${senderNome}\n`;
            }
          }
          const valorPago = order.valor || order.valor_pago || null;
          const valorLinha = valorPago ? `💰 *Valor:* *${valorPago} MT*\n` : '';

          const msgParcial = (
            `⚡ *1ª PARTE ENTREGUE (1/2)* 📦\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            saudacao +
            `? *Entregue agora:* *${part1Str}*\n` +
            `? *Restante a caminho:* *${part2Str}* _(Total: ${totalStr})_\n` +
            `📲 *Destino:* *${targetNum}*\n` +
            valorLinha +
            `🔑 *Ref:* \`${cleanRef}\`\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `?? _A 2ª parte já está na fila para envio imediato por outro terminal!_`
          );

          sendOrderClientMessage(order, clientJid, msgParcial, { mentions: mentionsList })
            .catch(e => console.warn('?? [ENVIO PARCIAL WA ERRO]:', e.message));
        }
        } // fecha o else do if (diffMb < 50)
      } else {
        const errorMsg = (req.body.last_result && req.body.last_result.error) || 'Falha USSD / Timeout';
        order.lastError = errorMsg;
        order.retryCount = (order.retryCount || 0) + 1;
        order.failedPorts = order.failedPorts || [];
        if (!order.failedPorts.includes(port)) order.failedPorts.push(port);

        // AUTO-FAILOVER NA FILA:
        // Se for falta de saldo/crédito/txuna/limite, bloquear a porta (até zerar) e manter na fila sem gastar tentativas.
        // Se for outro erro (timeout USSD, etc.), recolocar na fila para outra porta (até 5 tentativas).
        const errLower = String(errorMsg || '').toLowerCase();
        const isNoSaldoErr = errLower.includes('saldo') || errLower.includes('txuna') ||
          errLower.includes('credito suficiente') || errLower.includes('crédito suficiente') ||
          errLower.includes('recarregar') || errLower.includes('insuficiente') || errLower.includes('limite');

        if (isNoSaldoErr) {
          order.retryCount = Math.max(0, (order.retryCount || 1) - 1);
          if (inMemoryDevices[port]) {
            inMemoryDevices[port].sem_saldo = true;
            inMemoryDevices[port].sem_saldo_locked = true;
            inMemoryDevices[port].sem_saldo_locked_at = Date.now();
            inMemoryDevices[port].is_apto = false;
          }
          order.status = 'pending';
          order.assignedToPort = null;
          order.processingAt = null;
          order.targetPort = null;
          order.notified = false;
          order.groupNotified = false;
          console.log(`⏸️ [SEM SALDO -> FILA] Porta ${port} sem saldo/crédito para ${resId} (${errorMsg}). Porta bloqueada até zerar e pedido mantido na fila.`);
        } else if (order.retryCount < 5) {
          order.status = 'pending';
          order.assignedToPort = null;
          order.processingAt = null;
          order.targetPort = null;
          order.notified = false;
          order.groupNotified = false;
          console.log(`🔄 [AUTO-FAILOVER] Celular ${port} falhou para ${resId} (${errorMsg}). Recolocado na fila para outra porta (Tentativa #${order.retryCount}/5).`);
        } else {
          order.status = 'failed';
          order.completedAt = new Date().toISOString();
          console.warn(`❌ [FAILOVER ESGOTADO] Pedido ${resId} atingiu ${order.retryCount} tentativas e falhou definitivamente (${errorMsg}).`);

          // Se a Parte 1 falhou definitivamente, cancelar a Parte 2
          if (order.isSplit && order.splitPart === 1 && order.part2Id) {
            const part2Order = inMemoryOrders.get(order.part2Id);
            if (part2Order && part2Order.status === 'waiting_part1') {
              part2Order.status = 'cancelled';
              part2Order.completedAt = new Date().toISOString();
              part2Order.lastError = 'Cancelado devido a falha na Parte 1';
              console.warn(`🚫 [PARTE 2 CANCELADA] Parte 2 ${part2Order.id} cancelada devido à falha definitiva da Parte 1.`);
            }
          }
        }
      }
      saveOrdersToCache();

      if (db) {
        const orderIdToSave = order.orderId || order.id || resId;
        const valToSave = Number(order.valor || order.valor_pago) || getValorFromMb(order.quantidade, order.modo);
        db.collection('orders').doc(orderIdToSave).set({
          ...order,
          status: order.status,
          completedAt: order.completedAt || null,
          assignedToPort: port,
          valor: valToSave,
          valor_pago: valToSave,
          updatedAt: new Date().toISOString()
        }, { merge: true }).catch(e => {
          console.warn('?? [FIREBASE] Erro ao sincronizar status do pedido no Firestore:', e.message);
        });
      }
    }

    // ?? REGISTAR COMPRA NO SISTEMA DE FIDELIDADE & TXENECO
    // REGRA FUNDAMENTAL: O cliente � EXCLUSIVAMENTE quem compra (envia comprovativo / paga), NUNCA o destinatério que apenas recebe os Megas!
    // Evitar registrar 2x se for a Parte 2 de um pedido dividido (split)
    const isSplitPart2 = !!(order && order.isSplit && order.splitPart === 2);
    if (success && !isSplitPart2) {
      try {
      let candidates = [
        order && order.senderPhone,
        order && order.cliente_solicitante,
        order && order.pagador,
        order && order.senderNumber,
        order && order.sender,
        order && order.numero
      ];
      let clientTel = '';
      for (const c of candidates) {
        if (!c) continue;
        const res = (customerServices && typeof customerServices.resolverTelefoneDeIdentificador === 'function')
          ? customerServices.resolverTelefoneDeIdentificador(c)
          : null;
        if (res && res.length === 9 && /^8[2-7]\d{7}$/.test(res)) {
          clientTel = res;
          break;
        }
        const norm = customerServices && typeof customerServices.normalizarTelefone === 'function'
          ? customerServices.normalizarTelefone(c)
          : String(c || '').replace(/\D/g, '').slice(-9);
        if (norm && norm.length === 9 && /^8[2-7]\d{7}$/.test(norm)) {
          clientTel = norm;
          break;
        }
      }

      // Se temos o telefone e algum dos campos era um LID, vincular imediatamente!
      const orderLid = (order && order.senderJid && String(order.senderJid).endsWith('@lid'))
        ? String(order.senderJid).replace(/\D/g, '')
        : (order && order.jid && String(order.jid).endsWith('@lid') ? String(order.jid).replace(/\D/g, '') : null);
      if (orderLid && clientTel && customerServices && typeof customerServices.vincularLidTelefone === 'function') {
        try { customerServices.vincularLidTelefone(orderLid, clientTel); } catch (_) { }
      }

      const idParaRegistro = clientTel || (order && (order.cliente_solicitante || order.senderPhone || order.sender || order.numero));
      if (idParaRegistro && customerServices && typeof customerServices.registrarCompra === 'function') {
        try {
          const vipAlert = customerServices.registrarCompra(idParaRegistro, (order && order.orderId) || resId, (order && (order.valor || order.valor_pago)) || 0, (order && order.quantidade) || 0);
          if (vipAlert && vipAlert.mensagemVip && clientJid && baileysEngine && typeof baileysEngine.sendTextMessage === 'function') {
            setTimeout(() => {
              sendOrderClientMessage(order, clientJid, vipAlert.mensagemVip)
                .catch(e => console.warn('?? [VIP ALERT] Falha ao enviar para cliente:', e.message));
            }, 2500);
          }
        } catch (errRegCompra) {
          console.warn('⚠️ [REGISTRAR COMPRA ERRO]:', errRegCompra.message);
          if (baileysEngine && baileysEngine.addLog) baileysEngine.addLog(`⚠️ [REGISTRAR COMPRA ERRO] ${resId}: ${errRegCompra.message}`);
        }
      }

      // ?? Auto-registo de Assinatura Ilimitada / Mensal (30 Dias)
      const valPagoNum = Number((order && (order.valor || order.valor_pago)) || 0);
      const ehIlimitado = (order && (
        (order.modo && (order.modo === 'ilimitado' || order.modo === 'mensal' || order.modo === 'faseado_mensal')) ||
        (order.pacoteNome && /ilimitad|mensal|30\s*dias/i.test(order.pacoteNome)) ||
        [450, 469, 570, 850, 950, 1450, 232, 461, 700].includes(valPagoNum)
      ));
      if (ehIlimitado && customerServices && typeof customerServices.cadastrarOuRenovarAssinaturaIlimitada === 'function') {
        try {
          customerServices.cadastrarOuRenovarAssinaturaIlimitada({
            phone: clientTel || (order && (order.senderPhone || order.cliente_solicitante || order.sender)),
            lid: orderLid,
            jid: clientJid || (order && order.jid),
            nomeCliente: (order && (order.senderName || order.nomeCliente)) || null,
            planoNome: (order && (order.pacoteNome || order.planoNome)) || `Pacote Ilimitado (${valPagoNum} MT)`,
            tipoPlano: (order && order.modo) || 'ilimitado',
            valor: valPagoNum,
            numeroDestino: targetNum || (order && order.numero),
            dias: 30
          });
        } catch (errSub) {
          console.warn('[ILIMITADOS] Erro ao auto-cadastrar assinatura ilimitada:', errSub.message);
        }
      }
      } catch (errFidelidade) {
        console.warn('⚠️ [FIDELIDADE BLOCO ERRO]:', errFidelidade.message);
        if (baileysEngine && baileysEngine.addLog) baileysEngine.addLog(`⚠️ [FIDELIDADE ERRO] ${resId}: ${errFidelidade.message}`);
      }
    }

    const isRetryingInQueue = !success && Boolean(order && order.status === 'pending');
    const jaNotificadoGrupo = !!(order && order.groupNotified);
    const ussdProva = String((req.body.last_result && (req.body.last_result.ussd_response || req.body.last_result.error)) || '').trim();
    const ussdProvaBloco = ussdProva ? `\n📟 *Popup Operadora:*\n> ${ussdProva}` : '';
    if (order && ussdProva) order.ussdResponse = ussdProva;
    if (baileysEngine && baileysEngine.addLog) {
      baileysEngine.addLog(`🔍 [NOTIF DEBUG] resId=${resId} success=${success} jaNotif=${jaNotificadoGrupo} retry=${isRetryingInQueue} isForn=${!!(order && order.isFornecimento)} hasBE=${!!baileysEngine}`);
    }
    if ((baileysEngine || baileysFornecimento) && !jaNotificadoGrupo && !isRetryingInQueue) {
      if (order) order.groupNotified = true;
      if (success) {
        if (order && order.isSplit && order.splitPart === 1) {
          notificarGrupoOrdem(order, 'notif',
            `⚡ *1ª PARTE ENTREGUE (1/2)* 📦\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🔑 *Ref:* \`${resId}\`\n` +
            `📲 *Destino:* *${targetNum}*\n` +
            `📦 *Volume:* *${volStr}* (Total: ${order.splitTotalMb} MB)\n` +
            `📱 *Porta:* Celular ${port}\n` +
            `🕒 *Hora:* ${horaAgora}\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `⏳ *Status:* 1ª parte entregue! 2ª parte (${order.splitOtherPartMb} MB) liberada para envio imediato.${ussdProvaBloco}`
          );
        } else if (order && order.isSplit && order.splitPart === 2) {
          notificarGrupoOrdem(order, 'notif',
            `🎉 *PACOTE 100% CONCLUÍDO (2/2)* ⚡\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🔑 *Ref:* \`${resId}\`\n` +
            `📲 *Destino:* *${targetNum}*\n` +
            `📦 *Volume:* *${volStr}* (Total: ${order.splitTotalMb} MB)\n` +
            `📱 *Porta:* Celular ${port}\n` +
            `🕒 *Hora:* ${horaAgora}\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `✅ *Status:* Pedido dividido totalmente finalizado com sucesso!${ussdProvaBloco}`
          );
        } else {
          notificarGrupoOrdem(order, 'notif',
            `✅ *PACOTE ATIVADO COM SUCESSO!* ⚡\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🔑 *Ref:* \`${resId}\`\n` +
            `📲 *Destino:* *${targetNum}*\n` +
            `📦 *Volume:* *${volStr}*\n` +
            `📱 *Porta:* Celular ${port}\n` +
            `🕒 *Hora:* ${horaAgora}\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🚀 *Status:* Concluído e confirmado pela operadora${ussdProvaBloco}`
          );
        }
      } else {
        const errMsg = (req.body.last_result && (req.body.last_result.error || req.body.last_result.message)) || 'Falha no disparo USSD';
        notificarGrupoOrdem(order, 'erro',
          `❌ *ERRO DETECTADO [NORMAL]* ⚠️\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `🔑 *Referência:* \`${resId}\`\n` +
          `📲 *Número:* *${targetNum}*\n` +
          `🏷️ *Tipo:* ${(order && order.modo) || 'diario'}${order && order.isSplit ? ` (Parte ${order.splitPart}/2)` : ''}\n` +
          `📱 *Porta:* Celular ${port}\n` +
          (((order && (order.modo === 'saldo' || order.modo === 'credito' || order.tipo === 'saldo')) || Number(port) === 8777) ? `💵 *Saldo:* ${(order && (order.quantidade || order.quantidade_mb)) || (req.body.last_result && req.body.last_result.quantidade) || 0} MT\n` : `📦 *Volume:* ${volStr}\n`) +
          `🕒 *Data/Hora:* ${horaAgora}\n` +
          `⚠️ *Erro:* ${errMsg}\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `⏳ *Status:* Aguardando verificação / intervenção manual${ussdProvaBloco}`
        );
      }
    }
  }

  if (db) {
    db.collection('devices').doc(String(port)).set(inMemoryDevices[port], { merge: true }).catch(() => {});
  }

  return res.json({ success: true, timestamp: new Date().toISOString() });
});

// Endpoint para o Aplicativo Android buscar transferências pendentes (sem cabo)
app.get('/api/devices/:port/tasks', async (req, res) => {
  const port = Number(req.params.port);
  
  // Atualizar lastSeen do dispositivo
  if (inMemoryDevices[port]) {
    inMemoryDevices[port].lastSeen = new Date().toISOString();
  }

  // Buscar próximo pedido pendente para esta porta ou gen�rico
  let task = null;
  const isPortDaily = isDailyPort(port);

  for (const [orderId, order] of inMemoryOrders.entries()) {
    if (order.status === 'pending') {
      const modo = (order.modo || 'diario').toLowerCase().trim();
      const isOrderDaily = modo === 'diario' || modo === '24hrs' || modo === '24h';

      // ?? REGRA ESTRITA: Porta 8077 NUNCA pode pegar pedidos diários!
      if (port === 8077 && isOrderDaily) continue;
      // ?? REGRA ESTRITA: Portas diárias NUNCA podem pegar pedidos semanais, mensais ou saldo!
      if (isPortDaily && !isOrderDaily) continue;

      // Se este pedido já falhou nesta porta, dar prioridade a outra porta compatível online/apta
      if (order.failedPorts && order.failedPorts.includes(port)) {
        const nowTasksCheck = Date.now();
        const hasOtherPort = Object.values(inMemoryDevices).some(d => {
          if (!d || !d.porta) return false;
          const dPort = Number(d.porta);
          if (dPort === port) return false;
          if (order.failedPorts.includes(dPort)) return false;
          if (!isPortCompatibleWithModo(dPort, order.modo)) return false;
          const dLastSeen = new Date(d.lastSeen || 0).getTime();
          return (nowTasksCheck - dLastSeen) < 90000 && isDeviceApto(d);
        });
        if (hasOtherPort) continue;
      }

      if (!order.targetPort || order.targetPort === port) {
        order.status = 'processing';
        order.assignedToPort = port;
        order.processingAt = new Date().toISOString();
        task = order;
        break;
      }
    }
  }

  if (task) {
    console.log(`?? [APP WIRELESS] Despachando pedido ${task.orderId} para Celular Porta ${port}: ${task.quantidade}MB para ${task.numero}`);
    return res.json({ hasTask: true, task });
  }

  return res.json({ hasTask: false });
});

// Endpoint para o Aplicativo Android confirmar conclusão de USSD
app.post('/api/devices/:port/tasks/:orderId/result', async (req, res) => {
  const { port, orderId } = req.params;
  let { success, mensagem, saldo_mb } = req.body;

  const resMsg = String(mensagem || '').toLowerCase();
  const isVodacomZeroMb = (resMsg.includes('0mb') || resMsg.includes('0 mb') || resMsg.includes('minim') || resMsg.includes('mínim')) &&
                          (resMsg.includes('tranferencia') || resMsg.includes('transferencia') || resMsg.includes('transferência') || resMsg.includes('ficar com') || resMsg.includes('obrigado'));
  const isTudoTopOrOffer = (
      resMsg.includes('recebeu') && (
        resMsg.includes('tudo top') || resMsg.includes('minutos') || resMsg.includes('sms') ||
        resMsg.includes('ilimitad') || resMsg.includes('validos') || resMsg.includes('válidos') ||
        resMsg.includes('validas') || resMsg.includes('válidas') ||
        resMsg.includes('mb') || resMsg.includes('gb') || resMsg.includes('oferta') || resMsg.includes('pacote') ||
        resMsg.includes('dados') || resMsg.includes('mensal') || resMsg.includes('semanal')
      )
    ) || resMsg.includes('tudo top') || resMsg.includes('oferta de dados') ||
    resMsg.includes('dados mensal') || resMsg.includes('dados semanal') ||
    resMsg.includes('minutos e sms ilimitados') || resMsg.includes('ilimitados p/ todas redes');
  // Anti-falso positivo: 'mmi' aparece em dialogos de carregamento ("A executar codigo MMI...")
  // 'concluid'/'sucesso' sozinhos podem estar em msgs de ERRO ("Operacao nao concluida com sucesso")
  const hasNegationServer = resMsg.includes('nao ') || resMsg.includes('não ') ||
                            resMsg.includes('sem sucesso') || resMsg.includes('sem saldo') ||
                            resMsg.includes('nao foi') || resMsg.includes('não foi');
  const isSuccessText = isVodacomZeroMb || isTudoTopOrOffer ||
                        resMsg.includes('transferencia') || resMsg.includes('transferência') || resMsg.includes('tranferencia') ||
                        resMsg.includes('transferiste') || resMsg.includes('transferiu') ||
                        (!hasNegationServer && (resMsg.includes('codigo mmi concluido') || resMsg.includes('código mmi concluído') ||
                          resMsg.includes('mmi concluido') || resMsg.includes('mmi concluído'))) ||
                        (!hasNegationServer && resMsg.includes('concluid') &&
                          (resMsg.includes('transferen') || resMsg.includes('envio') || resMsg.includes('pedido') || resMsg.includes('operac'))) ||
                        (!hasNegationServer && resMsg.includes('com sucesso') &&
                          (resMsg.includes('transferen') || resMsg.includes('pedido') || resMsg.includes('operac') || resMsg.includes('recarga')));
  const isErrorText = !isVodacomZeroMb && !isTudoTopOrOffer && (
    resMsg.includes('saldo insuficiente') || resMsg.includes('sem saldo') ||
    resMsg.includes('atingiste o limite') || resMsg.includes('invalido') || resMsg.includes('inválido')
  );
  const isTaskParcial = !!(req.body.parcial || req.body.isParcial);
  if (!success && isSuccessText && !isErrorText && !isTaskParcial) {
    console.log(`? [TASKS AUTO-OVERRIDE] Mensagem contém confirmação Tudo Top/0MB/Transferência ('${resMsg}'). Marcando como SUCESSO!`);
    success = true;
  }

  const order = inMemoryOrders.get(orderId);
  if (order) {
    if (success) {
      order.status = 'completed';
      order.resultMessage = mensagem || '';
      order.completedAt = new Date().toISOString();
      order.lastError = null;
      if (baileysEngine && baileysEngine.addLog) {
        baileysEngine.addLog(`🔍 [TASKS COMPLETE] orderId=${orderId} porta=${port} jaNotif=${!!order.groupNotified}`);
      }
      try { decrementDeviceSaldo(port, order); } catch (e) { console.warn('[DECREMENT SALDO ERRO]', e.message); }

      if (smsSalesEngine) {
        try { smsSalesEngine.notifyOrderCompleted(order); } catch (e) { console.warn('[SMS NOTIFY ERRO]', e.message); }
      }

      if (db) {
        db.collection('orders').doc(orderId).set({
          ...order,
          status: 'completed',
          resultMessage: mensagem || '',
          completedAt: order.completedAt,
          updatedAt: new Date().toISOString()
        }, { merge: true }).catch(() => {});
      }
      if (customerServices && typeof customerServices.registrarCompra === 'function') {
        try {
          const clientPhone = (customerServices.resolverTelefoneDeIdentificador && (customerServices.resolverTelefoneDeIdentificador(order.senderPhone) || customerServices.resolverTelefoneDeIdentificador(order.cliente_solicitante)))
            || order.cliente_solicitante || order.senderPhone || order.pagador || order.sender || order.numero;
          const oLid = (order.senderJid && String(order.senderJid).endsWith('@lid'))
            ? String(order.senderJid).replace(/\D/g, '')
            : (order.jid && String(order.jid).endsWith('@lid') ? String(order.jid).replace(/\D/g, '') : null);
          if (oLid && clientPhone && typeof customerServices.vincularLidTelefone === 'function') {
            try { customerServices.vincularLidTelefone(oLid, clientPhone); } catch (_) { }
          }
          customerServices.registrarCompra(clientPhone, orderId, order.valor || order.valor_pago || 0, order.quantidade || 0);
        } catch (errRegCompra2) {
          console.warn('⚠️ [REGISTRAR COMPRA RESULT ERRO]:', errRegCompra2.message);
          if (baileysEngine && baileysEngine.addLog) baileysEngine.addLog(`⚠️ [REGISTRAR COMPRA ERRO] ${orderId}: ${errRegCompra2.message}`);
        }
      }

      // Se este pedido foi parte de uma divisão inteligente, liberar a próxima parte na fila
      if (order.isSplit && order.part2Id) {
        const part2Order = inMemoryOrders.get(order.part2Id);
        if (part2Order && part2Order.status === 'waiting_part1') {
          part2Order.status = 'pending';
          part2Order.updatedAt = new Date().toISOString();
          console.log(`?? [PARTE 2 LIBERADA] Parte 2 (${part2Order.id} - ${part2Order.quantidade}MB) liberada para envio imediato por outra porta!`);
        }
      }

      if (baileysEngine && baileysEngine.addLog) {
        baileysEngine.addLog(`🔍 [RESULT DEBUG] orderId=${orderId} success=${success} jaNotif=${!!order.groupNotified} isForn=${!!order.isFornecimento}`);
      }
      // Notificar Grupo de Notificações sobre conclusão (evitando duplicação com heartbeat)
      if ((baileysEngine || baileysFornecimento) && !order.groupNotified) {
        order.groupNotified = true;
        const gRawQty = Number(order.quantidade) || 1024;
        const gVolStr = (order.modo === 'saldo' || order.modo === 'credito' || order.tipo === 'saldo' || Number(port) === 8777)
          ? `${gRawQty} MT`
          : (gRawQty < 1024 ? `${gRawQty} MB` : `${(gRawQty / 1024).toFixed(gRawQty % 1024 === 0 ? 0 : 1)} GB`);
        const gHora = new Date().toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo' });
        if (order.isSplit && order.splitPart === 1) {
          notificarGrupoOrdem(order, 'notif',
            `⚡ *1ª PARTE ENTREGUE (1/2)* 📦\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🔑 *Ref:* \`${orderId}\`\n` +
            `📲 *Destino:* *${order.numero || '?'}*\n` +
            `📦 *Volume:* *${gVolStr}* (Total: ${order.splitTotalMb} MB)\n` +
            `📱 *Porta:* Celular ${port}\n` +
            `🕒 *Hora:* ${gHora}\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `⏳ *Status:* 1ª parte entregue! 2ª parte (${order.splitOtherPartMb} MB) liberada para envio imediato.`
          );
        } else if (order.isSplit && order.splitPart === 2) {
          notificarGrupoOrdem(order, 'notif',
            `🎉 *PACOTE 100% CONCLUÍDO (2/2)* ⚡\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🔑 *Ref:* \`${orderId}\`\n` +
            `📲 *Destino:* *${order.numero || '?'}*\n` +
            `📦 *Volume:* *${gVolStr}* (Total: ${order.splitTotalMb} MB)\n` +
            `📱 *Porta:* Celular ${port}\n` +
            `🕒 *Hora:* ${gHora}\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `✅ *Status:* Pedido dividido totalmente finalizado com sucesso!`
          );
        } else {
          notificarGrupoOrdem(order, 'notif',
            `✅ *PACOTE ATIVADO COM SUCESSO!* ⚡\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🔑 *Ref:* \`${orderId}\`\n` +
            `📲 *Destino:* *${order.numero || '?'}*\n` +
            `📦 *Volume:* *${gVolStr}*\n` +
            `📱 *Porta:* Celular ${port}\n` +
            `🕒 *Hora:* ${gHora}\n` +
            `━━━━━━━━━━━━━━━━━━\n` +
            `🚀 *Status:* Concluído e confirmado pela operadora`
          );
        }
      }

      // Notificar cliente no WhatsApp caso ainda não tenha sido notificado
      if (!order.notified && baileysEngine) {
        let clientJid = order.jid || null;
        if (!clientJid && typeof baileysEngine.getJidForOrder === 'function') {
          clientJid = baileysEngine.getJidForOrder(orderId);
        }
        if (!clientJid && (order.sender || order.senderPhone || order.senderNumber || order.numero)) {
          const p = String(order.sender || order.senderPhone || order.senderNumber || order.numero).replace(/\D/g, '');
          if (p.length === 9) clientJid = `258${p}@s.whatsapp.net`;
          else if (p.length === 12 && p.startsWith('258')) clientJid = `${p}@s.whatsapp.net`;
        }
        if (clientJid) {
          order.notified = true;
          const rawQty = order.splitTotalMb || order.quantidade || 1024;
          const volStr = rawQty < 1024 ? `${rawQty} MB` : `${(rawQty / 1024).toFixed(rawQty % 1024 === 0 ? 0 : 1)} GB`;
          const valorPago = order.valor || order.valor_pago || null;
          const valorLinha = valorPago ? `💰 *Valor:* *${valorPago} MT*\n` : '';
          const senderNome = order.senderName || order.nomeCliente || '';
          const isGroup = clientJid && clientJid.endsWith('@g.us');
          let saudacao = '';
          const mentionsList = [];

          if (isGroup) {
            const rawSender = order.senderPhone || order.sender || order.senderNumber || '';
            const cleanDigits = String(rawSender).replace(/\D/g, '');
            if (cleanDigits.length === 9) {
              saudacao = `👤 *Cliente:* @258${cleanDigits}\n`;
              mentionsList.push(`258${cleanDigits}@s.whatsapp.net`);
            } else if (cleanDigits.length === 12 && cleanDigits.startsWith('258')) {
              saudacao = `👤 *Cliente:* @${cleanDigits}\n`;
              mentionsList.push(`${cleanDigits}@s.whatsapp.net`);
            } else if (senderNome && senderNome !== 'Cliente') {
              saudacao = `👤 *Cliente:* @${senderNome}\n`;
            }
          }

          const cleanRef = (order && (order.txn_id || order.sms_ref)) || (String(orderId).startsWith('WA-') ? String(orderId).split('-')[1] : orderId);

          if (order && order.isSplit && order.splitPart === 1) {
            const part1Mb = Number(order.quantidade) || 0;
            const part1Str = part1Mb < 1024 ? `${part1Mb} MB` : `${(part1Mb / 1024).toFixed(part1Mb % 1024 === 0 ? 0 : 1)} GB`;
            const part2Mb = Number(order.splitOtherPartMb) || 0;
            const part2Str = part2Mb < 1024 ? `${part2Mb} MB` : `${(part2Mb / 1024).toFixed(part2Mb % 1024 === 0 ? 0 : 1)} GB`;
            const totalMb = Number(order.splitTotalMb) || (part1Mb + part2Mb);
            const totalStr = totalMb < 1024 ? `${totalMb} MB` : `${(totalMb / 1024).toFixed(totalMb % 1024 === 0 ? 0 : 1)} GB`;

            const msgParte1 = (
              `⚡ *1ª PARTE ENTREGUE (1/2)* 📦\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              saudacao +
              `? *Entregue agora:* *${part1Str}*\n` +
              `? *Restante a caminho:* *${part2Str}* _(Total: ${totalStr})_\n` +
              `📲 *Destino:* *${order.numero}*\n` +
              valorLinha +
              `🔑 *Ref:* \`${cleanRef}\`\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              `?? _A 2ª parte já está a ser processada e entra em instantes!_`
            );

            try {
              sendOrderClientMessage(order, clientJid, msgParte1, { mentions: mentionsList })
                .catch(e => console.error('? [NOTIFICAçãO WA PARTE 1 ERRO]:', e.message));
              console.log(`?? [NOTIFICAçãO WA] Cliente ${clientJid} notificado de 1ª PARTE no pedido ${orderId}`);
            } catch(e) {
              console.error('? [NOTIFICAçãO WA PARTE 1 CRASH]:', e.message);
            }
          } else {
            let headerConclusao = `✅ *RECARGA CONCLUÍDA* ⚡\n`;
            let pacoteLinha = `📦 *Pacote:* *${volStr}*\n`;

            if (order && order.isSplit && order.splitPart === 2) {
              headerConclusao = `✅ *RECARGA 100% CONCLUÍDA (2/2)* ⚡\n`;
              pacoteLinha = `📦 *Pacote Total:* *${volStr}* _(Entregue em 2 partes)_\n`;
            }

            const rankingFooter = buildRankingFooter(order);
            try {
              sendOrderClientMessage(order, clientJid,
                headerConclusao +
                `━━━━━━━━━━━━━━━━━━\n` +
                saudacao +
                pacoteLinha +
                `📲 *Destino:* *${order.numero}*\n` +
                valorLinha +
                `🔑 *Ref:* \`${cleanRef}\`\n` +
                `━━━━━━━━━━━━━━━━━━\n` +
                rankingFooter +
                `📊 *Consultar Saldo:* \`*100*03#\`\n` +
                `_Obrigado por escolher a Axion!_`,
                { mentions: mentionsList }
              ).catch(e => console.error('? [NOTIFICAçãO WA ERRO]:', e.message));
              console.log(`?? [NOTIFICAçãO WA] Cliente ${clientJid} notificado de SUCESSO no pedido ${orderId}`);
            } catch(e) {
              console.error('? [NOTIFICAçãO WA CRASH]:', e.message);
            }
          }
        }
      }
    } else {
      order.retryCount = (order.retryCount || 0) + 1;
      order.failedPorts = order.failedPorts || [];
      if (!order.failedPorts.includes(Number(port))) order.failedPorts.push(Number(port));

      // Se for falta de saldo/crédito/txuna/limite, bloquear a porta (até zerar) e manter na fila sem gastar tentativas.
      // Se for outro erro, recolocar na fila para tentar noutra porta disponível (ou aguardar porta livre), até 5 tentativas.
      const errLowerRes = String(mensagem || '').toLowerCase();
      const isNoSaldoRes = errLowerRes.includes('saldo') || errLowerRes.includes('txuna') ||
        errLowerRes.includes('credito suficiente') || errLowerRes.includes('crédito suficiente') ||
        errLowerRes.includes('recarregar') || errLowerRes.includes('insuficiente') || errLowerRes.includes('limite');

      if (isNoSaldoRes) {
        order.retryCount = Math.max(0, (order.retryCount || 1) - 1);
        if (inMemoryDevices[port]) {
          inMemoryDevices[port].sem_saldo = true;
          inMemoryDevices[port].sem_saldo_locked = true;
          inMemoryDevices[port].sem_saldo_locked_at = Date.now();
          inMemoryDevices[port].is_apto = false;
        }
        order.status = 'pending';
        order.assignedToPort = null;
        order.processingAt = null;
        order.targetPort = null;
        order.notified = false;
        order.groupNotified = false;
        order.lastError = mensagem || 'Sem saldo/crédito - aguardando zerar ou outra porta';
        console.log(`⏸️ [SEM SALDO -> FILA] Celular ${port} sem saldo/crédito para ${orderId} (${order.lastError}). Porta bloqueada até zerar e pedido mantido na fila.`);
      } else if ((order.retryCount || 0) < 5) {
        order.status = 'pending';
        order.assignedToPort = null;
        order.processingAt = null;
        order.targetPort = null;
        order.notified = false;
        order.groupNotified = false;
        order.lastError = mensagem || 'Falha no envio - recolocado na fila para outra porta';
        console.log(`🔄 [AUTO-FAILOVER] Pedido ${orderId} falhou no Celular ${port} (${order.lastError}). Recolocado na fila para outra porta (Tentativa #${order.retryCount}/5).`);
      } else {
        order.status = 'failed';
        order.resultMessage = mensagem || '';
        order.completedAt = new Date().toISOString();
        console.warn(`❌ [APP RESULT ESGOTADO] Pedido ${orderId} atingiu 5 tentativas e falhou definitivamente.`);

        if (order.isSplit && order.splitPart === 1 && order.part2Id) {
          const part2Order = inMemoryOrders.get(order.part2Id);
          if (part2Order && part2Order.status === 'waiting_part1') {
            part2Order.status = 'cancelled';
            part2Order.completedAt = new Date().toISOString();
            part2Order.lastError = 'Cancelado devido a falha na Parte 1';
            console.warn(`🚫 [PARTE 2 CANCELADA] Parte 2 ${part2Order.id} cancelada devido à falha definitiva da Parte 1.`);
          }
        }
      }
    }
    saveOrdersToCache();
  }

  if (db) {
    db.collection('orders').doc(orderId).set({
      status: order ? order.status : (success ? 'completed' : 'failed'),
      resultMessage: mensagem || '',
      completedAt: (order && order.completedAt) || (success ? new Date().toISOString() : null),
      retryCount: (order && order.retryCount) || 0
    }, { merge: true }).catch(() => {});
  }

  console.log(`?? [APP RESULT] Pedido ${orderId} finalizado pelo Celular ${port}: ${success ? 'SUCESSO' : 'FALHA'}`);
  return res.json({ success: true });
});

// -- PERSIST�NCIA DE PEDIDOS EM CACHE LOCAL --
const ORDERS_CACHE_FILE = path.resolve(__dirname, 'orders_cache.json');
const ORDERS_SEED_FILE = path.resolve(__dirname, 'orders_seed.json');

let _ordersSaveTimer = null;
function _flushOrdersToCacheNow() {
  try {
    const list = Array.from(inMemoryOrders.entries()).slice(-2000);
    fs.writeFileSync(ORDERS_CACHE_FILE, JSON.stringify(list), 'utf8');
  } catch(e) { console.error('❌ [CACHE] Falha ao gravar orders_cache.json:', e.message); }
  // Guardar no Redis em background
  if (axionRedis.isRedisAvailable()) {
    axionRedis.saveAllOrders(Array.from(inMemoryOrders.values()))
      .catch(e => console.warn('⚠️  [REDIS] Falha ao guardar orders:', e.message));
  }
}

function saveOrdersToCache() {
  if (_ordersSaveTimer) return;
  _ordersSaveTimer = setTimeout(() => {
    _ordersSaveTimer = null;
    _flushOrdersToCacheNow();
  }, 400);
}

function loadOrdersFromCache() {
  // Tentar Redis primeiro (async — resultado aplicado após init)
  if (axionRedis.isRedisAvailable()) {
    axionRedis.loadAllOrders().then(orders => {
      if (orders && orders.length > 0) {
        orders.forEach(o => { if (o && o.orderId) inMemoryOrders.set(o.orderId, o); });
        console.log(`📦 [REDIS] ${inMemoryOrders.size} pedidos restaurados do Redis.`);
        return;
      }
      _loadOrdersFromFile();
    }).catch(() => _loadOrdersFromFile());
  } else {
    _loadOrdersFromFile();
  }
}

function _loadOrdersFromFile() {
  try {
    let loadedCount = 0;
    if (fs.existsSync(ORDERS_CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(ORDERS_CACHE_FILE, 'utf8'));
      if (Array.isArray(data) && data.length > 0) {
        data.forEach(([k, v]) => { inMemoryOrders.set(k, v); loadedCount++; });
        console.log(`📦 [CACHE PEDIDOS] ${inMemoryOrders.size} pedidos restaurados do histórico local.`);
      }
    }
    if (loadedCount === 0 && fs.existsSync(ORDERS_SEED_FILE)) {
      const data = JSON.parse(fs.readFileSync(ORDERS_SEED_FILE, 'utf8'));
      if (Array.isArray(data)) {
        data.forEach(([k, v]) => inMemoryOrders.set(k, v));
        console.log(`🌱 [SEED PEDIDOS] ${inMemoryOrders.size} pedidos restaurados da semente permanente.`);
      }
    }
  } catch(e) { console.error('❌ [CACHE] Falha ao carregar orders_cache.json:', e.message); }
}


async function restoreAllDataFromFirestore() {
  if (!db) return;
  try {
    const snapOrders = await db.collection('orders').orderBy('createdAt', 'desc').limit(500).get();
    if (!snapOrders.empty) {
      let count = 0;
      snapOrders.docs.forEach(doc => {
        const orderData = doc.data();
        const orderId = orderData.orderId || orderData.id || doc.id;
        if (orderId) {
          // Nunca reprocessar pedidos antigos (ex: PLAN-FASEADO / PLAN-RENOVAVEL antigos) que ficaram pending/assigned no Firestore
          const st = String(orderData.status || '').toLowerCase();
          if (['pending', 'assigned', 'processing'].includes(st)) {
            const refTs = orderData.createdAt ? new Date(orderData.createdAt).getTime() : 0;
            const idTsMatch = String(orderId).match(/-(17\d{11})/);
            const idTs = idTsMatch ? Number(idTsMatch[1]) : 0;
            const effectiveTs = refTs || idTs;
            const ageMs = effectiveTs ? (Date.now() - effectiveTs) : Infinity;
            if (ageMs > 2 * 60 * 60 * 1000) {
              orderData.status = 'expired';
              orderData.erro = 'Expirado automaticamente ao restaurar (pedido antigo)';
              db.collection('orders').doc(doc.id).set({ status: 'expired', erro: orderData.erro }, { merge: true }).catch(() => {});
            }
          }
          if (!inMemoryOrders.has(orderId)) {
            inMemoryOrders.set(orderId, orderData);
            count++;
          }
          // Marcar historico como ja notificado para nao disparar mensagens no WhatsApp
          clientRemindersSent.add(`${orderId}_D3`);
          clientRemindersSent.add(`${orderId}_D0`);
        }
      });
      console.log(`?? [FIRESTORE RESTORE] ${count} pedidos de vendas históricos restaurados do Firestore.`);
      saveOrdersToCache();
    }
  } catch (err) {
    console.warn('?? [FIRESTORE RESTORE ERRO] Pedidos:', err.message);
  }

  try {
    const snapPayments = await db.collection('sms_payments').orderBy('timestamp', 'desc').limit(500).get();
    if (!snapPayments.empty) {
      let countP = 0;
      snapPayments.docs.forEach(doc => {
        const pData = doc.data();
        if (typeof isIncomingOperatorPayment === 'function' && !isIncomingOperatorPayment(pData)) return;
        const ref = pData.ref || pData.txn_id || pData.id || doc.id;
        if (ref && !adminReceiptsHistory.some(p => (p.ref || p.id || p.txn_id) === ref)) {
          // [SYNC RAM] Garantir também em inMemoryPayments
          if (!inMemoryPayments.has(ref)) {
            inMemoryPayments.set(ref, { ...pData, txn_id: ref });
          }
          adminReceiptsHistory.push({
            id: ref,
            ref,
            operadora: typeof detectarOperadoraPagamento === 'function' ? detectarOperadoraPagamento(pData) : (pData.operadora || pData.metodo || 'M-Pesa'),
            metodo: pData.metodo || pData.operadora || 'M-Pesa',
            valor: Number(pData.valor || 0),
            numero: pData.numero || pData.remetente || '',
            remetente: pData.remetente || pData.numero || '',
            raw_sms: pData.raw_sms || '',
            timestamp: pData.processedAt || pData.timestamp || pData.createdAt || new Date().toISOString(),
            status: pData.usado ? 'ativado' : (pData.status || 'recebido'),
            detalhes: pData.detalhes || ''
          });
          countP++;
        }
      });
      console.log(`?? [FIRESTORE RESTORE] ${countP} extratos de pagamentos históricos restaurados do Firestore.`);
      savePaymentsToCache();
    }
  } catch (err) {
    console.warn('?? [FIRESTORE RESTORE ERRO] Pagamentos:', err.message);
  }

  try {
    const cfgDoc = await db.collection('bot_settings').doc('pricing_tables').get();
    if (cfgDoc.exists) {
      const cfgData = cfgDoc.data() || {};
      const cfgPath = path.resolve(__dirname, 'bot_config.js');
      let localCfg = {};
      try {
        delete require.cache[require.resolve(cfgPath)];
        localCfg = require(cfgPath);
      } catch (_) {}
      if (cfgData.CUSTO_GB_MT !== undefined) localCfg.CUSTO_GB_MT = Number(cfgData.CUSTO_GB_MT);
      if (cfgData.CUSTO_SALDO_1000MT !== undefined) localCfg.CUSTO_SALDO_1000MT = Number(cfgData.CUSTO_SALDO_1000MT);
      if (cfgData.PRECO_VENDA_GB_MT !== undefined) localCfg.PRECO_VENDA_GB_MT = Number(cfgData.PRECO_VENDA_GB_MT);
      if (baileysEngine && baileysEngine.DYN_CFG) {
        if (cfgData.CUSTO_GB_MT !== undefined) baileysEngine.DYN_CFG.CUSTO_GB_MT = Number(cfgData.CUSTO_GB_MT);
        if (cfgData.CUSTO_SALDO_1000MT !== undefined) baileysEngine.DYN_CFG.CUSTO_SALDO_1000MT = Number(cfgData.CUSTO_SALDO_1000MT);
        if (cfgData.PRECO_VENDA_GB_MT !== undefined) baileysEngine.DYN_CFG.PRECO_VENDA_GB_MT = Number(cfgData.PRECO_VENDA_GB_MT);
      }
      fs.writeFileSync(cfgPath, '// GERADO PELO SISTEMA AXION CLOUD\nmodule.exports = ' + JSON.stringify(localCfg, null, 4) + ';\n', 'utf8');
      console.log(`?? [FIRESTORE RESTORE] Custos restaurados: GB=${localCfg.CUSTO_GB_MT} MT | Saldo1000=${localCfg.CUSTO_SALDO_1000MT} MT`);
    }
  } catch (err) {
    console.warn('?? [FIRESTORE RESTORE ERRO] Custos:', err.message);
  }

  try {
    const snapPlans = await db.collection('scheduled_plans').where('status', '==', 'ativo').get();
    if (!snapPlans.empty) {
      let countPlans = 0;
      snapPlans.docs.forEach(doc => {
        const pData = doc.data();
        if (pData && pData.planId) {
          scheduledPlans.set(pData.planId, pData);
          countPlans++;
        }
      });
      console.log(`?? [FIRESTORE RESTORE] ${countPlans} planos agendados (faseado/renovável) ativos restaurados.`);
      saveScheduledPlans();
    }
  } catch (err) {
    console.warn('?? [FIRESTORE RESTORE ERRO] Planos agendados:', err.message);
  }

  // -- Restaurar contas de clientes do Client Hub --
  try {
    const snapClients = await db.collection('client_users').get();
    if (!snapClients.empty) {
      let countC = 0;
      snapClients.docs.forEach(doc => {
        const userData = doc.data();
        const phone = userData.phone || doc.id;
        if (phone && !clientUsers.has(phone)) {
          clientUsers.set(phone, userData);
          countC++;
        }
      });
      if (countC > 0) {
        try { fs.writeFileSync(path.resolve(__dirname, 'clients_store.json'), JSON.stringify([...clientUsers.values()], null, 2), 'utf8'); } catch(_) {}
        console.log(`?? [FIRESTORE RESTORE] ${countC} contas de clientes restauradas do Firestore.`);
      }
    }
  } catch (err) {
    console.warn('?? [FIRESTORE RESTORE ERRO] Clientes:', err.message);
  }
  // -- Restaurar Banco de Dados Geral de Segurança (Banidos & Anticoncorrência) --
  try {
    const securityDb = require('./security_db');
    await securityDb.restoreFromFirestore(db);
  } catch (err) {
    console.warn('⚠️ [FIRESTORE RESTORE ERRO] Segurança global:', err.message);
  }
}

loadOrdersFromCache();
setTimeout(() => restoreAllDataFromFirestore(), 2000);

// -- ENDPOINT GLOBAL DE SEGURANÇA (BANIDOS + ANTICONCORRÊNCIA REVENDA/FORNECIMENTO) --
app.get('/api/security/blacklist', (req, res) => {
  try {
    const securityDb = require('./security_db');
    return res.json({ success: true, ...securityDb.getLists() });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/security/blacklist', (req, res) => {
  const token = req.headers['authorization'] || req.headers['x-master-token'] || req.query.token || req.body?.token;
  const cleanTok = String(token || '').replace('Bearer ', '').trim();
  if (!MASTER_TOKENS.has(cleanTok) && cleanTok !== 'AxionKelven2026Secure') {
    return res.status(403).json({ error: 'Não autorizado' });
  }
  const { list, number, action } = req.body || {};
  const securityDb = require('./security_db');
  if (!number || !['banidos', 'concorrentes_revenda', 'concorrentes_fornecimento', 'all'].includes(list)) {
    return res.status(400).json({ success: false, error: 'Parâmetros inválidos (list, number)' });
  }
  if (action === 'remove') {
    securityDb.removeNumber(list, number);
  } else {
    securityDb.addNumber(list, number);
  }
  return res.json({ success: true, ...securityDb.getLists() });
});

// -- ENDPOINTS DE FILA PARA O PAINEL CLOUD --
app.get('/api/orders', (req, res) => {
  const showAll = req.query.all === 'true';
  const now = Date.now();

  const allOrders = Array.from(inMemoryOrders.entries()).map(([id, o]) => {
    const createdMs = o.createdAt ? new Date(o.createdAt).getTime() : 0;
    const processingMs = o.processingAt ? new Date(o.processingAt).getTime() : 0;
    const ageSeconds = createdMs ? Math.round((now - createdMs) / 1000) : null;
    const processingSeconds = processingMs ? Math.round((now - processingMs) / 1000) : null;
    const mbVal = Number(o.quantidade) || 0;
    const volStr = formatOrderVolume(o, mbVal);

    // Detectar pedidos potencialmente fantasmas (assigned h� mais de 5 min sem resultado)
    const isPhantom = (o.status === 'assigned' || o.status === 'processing') &&
                      processingSeconds !== null && processingSeconds > 300;

    return {
      id,
      ref: id,
      numero: o.numero || '?',
      volume: volStr,
      quantidade: mbVal,
      modo: o.modo || 'diario',
      status: o.status,
      porta: o.assignedToPort || o.targetPort || null,
      tentativas: o.retryCount || 0,
      erro: o.lastError || null,
      criado_ha: ageSeconds !== null ? `${Math.floor(ageSeconds/60)}m${ageSeconds%60}s` : null,
      processando_ha: processingSeconds !== null ? `${Math.floor(processingSeconds/60)}m${processingSeconds%60}s` : null,
      fantasma: isPhantom,
      createdAt: o.createdAt || null,
      completedAt: o.completedAt || null,
      isSplit: o.isSplit || false,
      splitPart: o.splitPart || null
    };
  });

  // Separar por grupo de status
  const active    = allOrders.filter(o => o.status === 'assigned' || o.status === 'processing');
  const pending   = allOrders.filter(o => o.status === 'pending');
  const waiting   = allOrders.filter(o => o.status === 'waiting_part1');
  const completed = allOrders.filter(o => o.status === 'completed').sort((a,b) => new Date(b.completedAt||0) - new Date(a.completedAt||0)).slice(0, 20);
  const failed    = allOrders.filter(o => o.status === 'failed').sort((a,b) => new Date(b.completedAt||0) - new Date(a.completedAt||0)).slice(0, 10);
  const expired   = allOrders.filter(o => o.status === 'expired' || o.status === 'cancelled');
  const phantoms  = active.filter(o => o.fantasma);

  const summary = {
    total: allOrders.length,
    activos: active.length,
    pendentes: pending.length,
    aguardando: waiting.length,
    concluidos: completed.length,
    falhados: failed.length,
    expirados: expired.length,
    fantasmas: phantoms.length
  };

  if (showAll) {
    return res.json({ success: true, summary, orders: allOrders, active, pending, waiting, completed, failed, expired, phantoms });
  }

  // Por defeito: mostrar ativos, pendentes, aguardando e falhados
  const displayOrders = [...active, ...pending, ...waiting, ...failed.slice(0, 10)];
  return res.json({
    success: true,
    summary,
    orders: displayOrders,
    all_orders: allOrders,
    active,      // Em processamento agora
    pending,     // à espera de celular
    waiting,     // à espera da parte 1 (split)
    completed: completed.slice(0, 10),
    failed: failed.slice(0, 10),   // últimos falhados
    phantoms     // Pedidos potencialmente travados (>5min sem resultado)
  });
});

// Repetir / Tentar de Novo um pedido que falhou ou travou
app.post('/api/orders/:orderId/retry', (req, res) => {
  const { orderId } = req.params;
  const targetPort = req.body && req.body.targetPort ? Number(req.body.targetPort) : null;
  const order = inMemoryOrders.get(orderId);

  if (!order) {
    return res.status(404).json({ success: false, mensagem: 'Pedido não encontrado na fila.' });
  }

  // Desocupar qualquer celular que estivesse com este pedido preso
  for (const dev of Object.values(inMemoryDevices)) {
    if (dev.pending_order && (dev.pending_order.id === orderId || dev.pending_order.orderId === orderId)) {
      dev.pending_order = null;
    }
  }

  order.status = 'pending';
  order.retryCount = (order.retryCount || 0) + 1;
  order.assignedToPort = null;
  order.processingAt = null;
  order.completedAt = null;
  order.lastError = null;
  order.createdAt = new Date().toISOString(); // Resetar TTL para não expirar imediatamente após retry
  if (targetPort) {
    order.targetPort = targetPort;
  }
  order.updatedAt = new Date().toISOString();

  saveOrdersToCache();
  console.log(`?? [PAINEL] Pedido ${orderId} re-enfileirado para reprocessamento imediato! (Tentativa #${order.retryCount})`);
  return res.json({ success: true, mensagem: `Pedido ${orderId} recolocado na fila com status PENDENTE!`, order });
});

// Cancelar pedido
app.post(['/api/orders/:orderId/cancel', '/api/orders/:orderId/cancelar'], (req, res) => {
  const { orderId } = req.params;
  const order = inMemoryOrders.get(orderId);

  if (order) {
    order.status = 'cancelled';
    order.updatedAt = new Date().toISOString();
  }

  // Desocupar qualquer celular
  for (const dev of Object.values(inMemoryDevices)) {
    if (dev.pending_order && (dev.pending_order.id === orderId || dev.pending_order.orderId === orderId)) {
      dev.pending_order = null;
    }
  }

  saveOrdersToCache();
  console.log(`? [PAINEL] Pedido ${orderId} cancelado pelo operador.`);
  return res.json({ success: true, mensagem: `Pedido ${orderId} cancelado.` });
});

// Marcar pedido manualmente como Concluído (quando a operadora concluiu no chip mas deu timeout na tela)
app.post(['/api/orders/:orderId/complete', '/api/orders/:orderId/concluir'], (req, res) => {
  const { orderId } = req.params;
  let order = inMemoryOrders.get(orderId);

  if (!order) {
    order = {
      id: orderId,
      orderId: orderId,
      numero: (req.body && req.body.numero) || '',
      quantidade: Number((req.body && req.body.quantidade) || 0),
      modo: (req.body && req.body.modo) || 'diario',
      status: 'completed',
      createdAt: new Date().toISOString()
    };
    inMemoryOrders.set(orderId, order);
  }

  order.status = 'completed';
  order.completedAt = new Date().toISOString();
  order.lastError = null;
  order.updatedAt = new Date().toISOString();

  // Desocupar qualquer celular que estivesse com este pedido
  for (const dev of Object.values(inMemoryDevices)) {
    if (dev.pending_order && (dev.pending_order.id === orderId || dev.pending_order.orderId === orderId)) {
      dev.pending_order = null;
    }
  }

  // Se este pedido foi a Parte 1 de uma divisão inteligente, liberar a Parte 2 na fila
  if (order.isSplit && order.splitPart === 1 && order.part2Id) {
    const part2Order = inMemoryOrders.get(order.part2Id);
    if (part2Order && part2Order.status === 'waiting_part1') {
      part2Order.status = 'pending';
      part2Order.updatedAt = new Date().toISOString();
      console.log(`?? [PARTE 2 LIBERADA] Parte 2 (${part2Order.id} - ${part2Order.quantidade}MB) liberada para envio imediato!`);
    }
  }

  if (smsSalesEngine) {
    smsSalesEngine.notifyOrderCompleted(order);
  }

  saveOrdersToCache();

  if (db) {
    const orderIdToSave = order.orderId || order.id || orderId;
    db.collection('orders').doc(orderIdToSave).set({
      ...order,
      status: 'completed',
      completedAt: order.completedAt,
      lastError: null,
      updatedAt: new Date().toISOString()
    }, { merge: true }).catch(() => {});
  }

  if (customerServices && typeof customerServices.registrarCompra === 'function') {
    const clientPhone = order.cliente_solicitante || order.senderPhone || order.sender || order.numero;
    customerServices.registrarCompra(clientPhone, orderId, order.valor || order.valor_pago || 0, order.quantidade || 0);
  }

  console.log(`? [PAINEL] Pedido ${orderId} marcado manualmente como CONCLUÍDO pelo operador.`);
  return res.json({ success: true, mensagem: `Pedido ${orderId} marcado com sucesso como CONCLUÍDO!`, order });
});

app.post('/api/orders/clear', (req, res) => {
  const type = (req.body && req.body.type) || req.query.type || 'finalized';
  let cleared = 0;
  for (const [id, order] of inMemoryOrders.entries()) {
    if (type === 'all') {
      inMemoryOrders.delete(id);
      cleared++;
    } else if (type === 'failed') {
      if (order.status === 'failed' || order.status === 'cancelled' || order.status === 'expired') {
        inMemoryOrders.delete(id);
        cleared++;
      }
    } else {
      // finalized / default
      if (order.status === 'completed' || order.status === 'cancelled' || order.status === 'expired') {
        inMemoryOrders.delete(id);
        cleared++;
      }
    }
  }
  saveOrdersToCache();
  console.log(`?? [PAINEL] Fila limpa (${type}): ${cleared} pedidos removidos.`);
  return res.json({ success: true, cleared, remaining: inMemoryOrders.size });
});

app.delete('/api/orders/:orderId', (req, res) => {
  const { orderId } = req.params;
  const existed = inMemoryOrders.has(orderId);
  if (existed) inMemoryOrders.delete(orderId);
  saveOrdersToCache();
  return res.json({ success: existed, message: existed ? `Pedido ${orderId} removido.` : 'Pedido não encontrado.' });
});

// ------------------------------------------------------------------
// ?? AXION ADMIN MASTER API: RELATÓRIOS & EXTRATO DE RECEBIMENTOS
// ------------------------------------------------------------------

// In-Memory Payments store for M-Pesa & e-Mola receipts
const adminReceiptsHistory = [];
const PAYMENTS_CACHE_FILE = path.resolve(__dirname, 'payments_cache.json');
const PAYMENTS_SEED_FILE = path.resolve(__dirname, 'payments_seed.json');

function savePaymentsToCache() {
  try {
    const keep = adminReceiptsHistory.slice(-200);
    fs.writeFileSync(PAYMENTS_CACHE_FILE, JSON.stringify(keep), 'utf8');
  } catch(e) { console.error('❌ [CACHE] Falha ao salvar payments_cache.json:', e.message); }
  // Guardar no Redis em background
  if (axionRedis.isRedisAvailable()) {
    axionRedis.saveAllPayments(adminReceiptsHistory.slice(-200))
      .catch(e => console.warn('⚠️  [REDIS] Falha ao guardar payments:', e.message));
  }
}

function loadPaymentsFromCache() {
  if (axionRedis.isRedisAvailable()) {
    axionRedis.loadAllPayments().then(payments => {
      if (payments && payments.length > 0) {
        adminReceiptsHistory.push(...payments);
        console.log(`📦 [REDIS] ${adminReceiptsHistory.length} comprovativos restaurados do Redis.`);
        return;
      }
      _loadPaymentsFromFile();
    }).catch(() => _loadPaymentsFromFile());
  } else {
    _loadPaymentsFromFile();
  }
}

function _loadPaymentsFromFile() {
  try {
    let loadedCount = 0;
    if (fs.existsSync(PAYMENTS_CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(PAYMENTS_CACHE_FILE, 'utf8'));
      if (Array.isArray(data) && data.length > 0) {
        adminReceiptsHistory.push(...data);
        loadedCount = data.length;
        console.log(`📦 [CACHE PAGAMENTOS] ${adminReceiptsHistory.length} comprovativos restaurados.`);
      }
    }
    if (loadedCount === 0 && fs.existsSync(PAYMENTS_SEED_FILE)) {
      const data = JSON.parse(fs.readFileSync(PAYMENTS_SEED_FILE, 'utf8'));
      if (Array.isArray(data)) {
        adminReceiptsHistory.push(...data);
        console.log(`🌱 [SEED PAGAMENTOS] ${adminReceiptsHistory.length} comprovativos restaurados da semente permanente.`);
      }
    }
  } catch(e) { console.error('❌ [CACHE] Falha ao carregar payments_cache.json:', e.message); }
}

loadPaymentsFromCache();

// -- HELPERS FINANCEIROS CENTRALIZADOS (LUCROS + M-PESA / E-MOLA) --
function isOutgoingOperatorSms(rawSms) {
  const txt = String(rawSms || '').trim();
  if (!txt) return false;
  const isIncoming = /\b(?:recebeste|recebeu|creditado|depositado|recebimento)\b/i.test(txt);
  const isOutgoing = /\b(?:transferiste|pagaste|levantaste|enviaste|compraste|carregaste|enviado\s+para|transferencia\s+para|transferência\s+para)\b/i.test(txt);
  return isOutgoing && !isIncoming;
}

function isIncomingOperatorPayment(p) {
  if (!p) return false;
  const ref = String(p.txn_id || p.ref || p.id || '').trim().toUpperCase();
  if (!ref) return false;
  if (/^(MANUAL|AUTO|WA|PLAN|TEST)-/i.test(ref)) return false;
  if (isOutgoingOperatorSms(p.raw_sms || p.detalhes || '')) return false;
  const val = Number(p.valor || 0);
  if (isNaN(val) || val <= 0) return false;
  return true;
}

function detectarOperadoraPagamento(p) {
  const met = String(p.metodo || p.operadora || p.metodoNome || p.tipo || '').toLowerCase();
  const ref = String(p.txn_id || p.ref || p.id || '').trim();
  const raw = String(p.raw_sms || '').trim();
  if (
    met.includes('emola') ||
    met.includes('e-mola') ||
    met.includes('movitel') ||
    /^PP2\d{5}\.\d{4}/i.test(ref) ||
    /^(ID\s*(da\s*)?transa[cç][aã]o|Transaction\s*ID|ID\s*Trans)/i.test(raw)
  ) {
    return 'e-Mola';
  }
  return 'M-Pesa';
}

function getPeriodStartDate(period) {
  const p = String(period || 'today').toLowerCase().trim();
  const now = new Date();
  if (p === 'all' || p === 'todos') return new Date(0);
  const todayStr = now.toLocaleDateString('sv-SE', { timeZone: 'Africa/Maputo' });
  const todayStart = new Date(todayStr + 'T00:00:00+02:00');
  if (p === 'today' || p === 'hoje' || p === 'diario') return todayStart;
  if (p === 'week' || p === 'semana' || p === 'semanal') return new Date(now.getTime() - 7 * 86400000);
  if (p === 'month' || p === 'mes' || p === 'mensal') return new Date(now.getTime() - 30 * 86400000);
  if (p === 'bimonth' || p === 'bimensal') return new Date(now.getTime() - 60 * 86400000);
  if (p === 'quarter' || p === 'trimestral') return new Date(now.getTime() - 90 * 86400000);
  if (p === 'semester' || p === 'semestral') return new Date(now.getTime() - 180 * 86400000);
  if (p === 'year' || p === 'anual') return new Date(now.getTime() - 365 * 86400000);
  return todayStart;
}

function getSystemCosts() {
  let custoGb = 25;
  let custoFornGb = 25;
  let custoSaldo1000 = 800;
  let vendaGb = 26;
  let vendaFornGb = 22.5;
  try {
    const cfg = (baileysEngine && baileysEngine.DYN_CFG)
      ? baileysEngine.DYN_CFG
      : (() => { try { delete require.cache[require.resolve('./bot_config.js')]; } catch (_) {} return require('./bot_config.js'); })();
    if (cfg && cfg.CUSTO_GB_MT) custoGb = Number(cfg.CUSTO_GB_MT);
    custoFornGb = (cfg && cfg.CUSTO_FORNECIMENTO_GB_MT) ? Number(cfg.CUSTO_FORNECIMENTO_GB_MT) : custoGb;
    if (cfg && cfg.CUSTO_SALDO_1000MT) custoSaldo1000 = Number(cfg.CUSTO_SALDO_1000MT);
    if (cfg && cfg.PRECO_VENDA_GB_MT) vendaGb = Number(cfg.PRECO_VENDA_GB_MT);
    if (cfg && cfg.PRECO_VENDA_FORNECIMENTO_GB_MT) vendaFornGb = Number(cfg.PRECO_VENDA_FORNECIMENTO_GB_MT);
  } catch (_) {}
  return { custoGb, custoFornGb, custoSaldo1000, vendaGb, vendaFornGb };
}

function toMaputoDateStr(dateVal) {
  if (!dateVal) return '';
  try {
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('sv-SE', { timeZone: 'Africa/Maputo' });
  } catch (_) {
    return '';
  }
}

let _lastFbPaymentsFetchMs = 0;
async function loadMergedIncomingPayments(limitCount = 500) {
  const mapAll = new Map();
  const nowMs = Date.now();
  const needFb = db && (
    (inMemoryPayments.size === 0 && adminReceiptsHistory.length === 0) ||
    (nowMs - _lastFbPaymentsFetchMs > 10 * 60 * 1000)
  );
  if (needFb) {
    _lastFbPaymentsFetchMs = nowMs;
    try {
      const snap = await db.collection('sms_payments').orderBy('processedAt', 'desc').limit(Math.min(limitCount, 500)).get();
      snap.docs.forEach(d => {
        const p = d.data() || {};
        const key = String(p.txn_id || p.ref || p.id || d.id || '').trim().toUpperCase();
        if (key) {
          const item = { ...p, txn_id: p.txn_id || key, id: key };
          mapAll.set(key, item);
          if (!inMemoryPayments.has(key)) inMemoryPayments.set(key, item);
        }
      });
    } catch (e) {
      console.warn('[payments] Erro Firebase sms_payments:', e.message);
    }
  }
  inMemoryPayments.forEach((p, k) => {
    const key = String(p.txn_id || p.ref || p.id || k || '').trim().toUpperCase();
    if (key && !mapAll.has(key)) mapAll.set(key, { ...p, txn_id: p.txn_id || key, id: key });
  });
  if (baileysEngine && baileysEngine.smsPaymentsMap) {
    for (const [k, p] of baileysEngine.smsPaymentsMap.entries()) {
      const key = String(p.txn_id || p.ref || p.id || k || '').trim().toUpperCase();
      if (key && !mapAll.has(key)) mapAll.set(key, { ...p, txn_id: p.txn_id || key, id: key });
    }
  }
  adminReceiptsHistory.forEach(p => {
    const key = String(p.txn_id || p.ref || p.id || '').trim().toUpperCase();
    if (key && !mapAll.has(key)) {
      mapAll.set(key, {
        ...p,
        txn_id: key,
        id: key,
        processedAt: p.processedAt || p.timestamp
      });
    }
  });
  return Array.from(mapAll.values()).filter(isIncomingOperatorPayment);
}

let _lastFbOrdersFetchMs = Date.now();
async function loadMergedOrders(startMs = 0, limitCount = 500) {
  const orderMap = new Map();
  inMemoryOrders.forEach((v, k) => {
    const id = v.orderId || v.id || k;
    if (id) orderMap.set(id, v);
  });
  const nowMs = Date.now();
  const needFb = db && (
    inMemoryOrders.size === 0 ||
    (nowMs - _lastFbOrdersFetchMs > 10 * 60 * 1000)
  );
  if (needFb) {
    _lastFbOrdersFetchMs = nowMs;
    const fetchFb = async () => {
      try {
        let query = db.collection('orders').orderBy('createdAt', 'desc');
        if (startMs > 0) {
          query = query.where('createdAt', '>=', new Date(startMs).toISOString());
        }
        const snap = await query.limit(Math.min(limitCount, 500)).get();
        snap.docs.forEach(doc => {
          const d = doc.data();
          const id = d.orderId || d.id || doc.id;
          if (id && !orderMap.has(id)) {
            orderMap.set(id, d);
            inMemoryOrders.set(id, d);
          }
        });
      } catch (_) {
        try {
          const snap = await db.collection('orders').orderBy('createdAt', 'desc').limit(Math.min(limitCount, 500)).get();
          snap.docs.forEach(doc => {
            const d = doc.data();
            const id = d.orderId || d.id || doc.id;
            if (id && !orderMap.has(id)) {
              orderMap.set(id, d);
              inMemoryOrders.set(id, d);
            }
          });
        } catch (e2) {
          console.warn('⚠️ [FIREBASE] Falha ao consultar ordens:', e2.message);
        }
      }
    };
    if (inMemoryOrders.size === 0) {
      await fetchFb();
    } else {
      fetchFb().catch(() => {});
    }
  }
  return Array.from(orderMap.values());
}

function calculateFinancialMetrics(completedList, custos) {
  const { custoGb, custoFornGb, custoSaldo1000, vendaGb, vendaFornGb } = custos || getSystemCosts();
  const sorted = [...completedList].sort((a, b) => {
    const aPart = Number(a.splitPart || 1);
    const bPart = Number(b.splitPart || 1);
    if (aPart !== bPart) return aPart - bPart;
    const aTs = new Date(a.createdAt || a.timestamp || 0).getTime();
    const bTs = new Date(b.createdAt || b.timestamp || 0).getTime();
    return aTs - bTs;
  });

  const seenSplitParents = new Set();
  let totalFaturadoMT = 0;
  let revendaFaturadoMT = 0;
  let revendaVolumeMB = 0;
  let revendaSaldoConsMT = 0;
  let revendaPedidos = 0;
  let fornFaturadoMT = 0;
  let fornVolumeMB = 0;
  let fornSaldoConsMT = 0;
  let fornPedidos = 0;

  sorted.forEach(o => {
    const m = String(o.modo || '').toLowerCase().trim();
    const portNum = Number(o.assignedToPort || o.targetPort || 0);
    const isSaldoDireto = (m === 'saldo' || m === 'credito' || m === 'saldo_ussd' || o.tipo === 'saldo' || portNum === 8777);
    const isPortaDados = (portNum >= 8020 && portNum <= 8069);
    const isOfertaSaldo = !isSaldoDireto && (
      portNum === 8077 ||
      m === 'tudo_top' ||
      m.includes('ilimitado') ||
      ((m === 'mensal' || m === 'semanal') && !isPortaDados)
    );
    // Separação estrita por sistema de origem (NUNCA confundir porta 8020/8077 de revenda com fornecimento)
    const isFornOrder = Boolean(
      o.isFornecimento === true ||
      String(o.origem || '').toLowerCase().trim() === 'fornecimento' ||
      String(o.sistema || '').toLowerCase().trim() === 'fornecimento' ||
      isSaldoDireto
    );

    const oid = String(o.orderId || o.id || '');
    const isChildSplit = (o.isSplit && Number(o.splitPart || 1) > 1) ||
      (!!o.parentOrderId && seenSplitParents.has(o.parentOrderId)) ||
      /-(?:P\d+|RESTANTE|DIARIO)$/i.test(oid);

    const parentKey = o.parentOrderId || oid;
    if (parentKey && o.isSplit) seenSplitParents.add(parentKey);

    const qty = Number(o.quantidade) || 0;
    let orderValor = Number(o.valor || o.valor_pago) || 0;
    if (!isChildSplit && orderValor <= 0) {
      if (isFornOrder && !isSaldoDireto && vendaFornGb > 0 && qty > 0) {
        orderValor = Math.round(((qty / 1024) * vendaFornGb) * 100) / 100;
      } else {
        orderValor = getValorFromMb(qty, o.modo);
        if (orderValor <= 0 && !isFornOrder && !isSaldoDireto && vendaGb > 0 && qty > 0) {
          orderValor = Math.round(((qty / 1024) * vendaGb) * 100) / 100;
        }
        if (orderValor <= 0 && isSaldoDireto) {
          orderValor = qty;
        }
      }
    }
    const rawVal = isChildSplit ? 0 : orderValor;
    totalFaturadoMT += rawVal;

    const getSaldoOperadora = () => {
      if (isSaldoDireto) return qty || rawVal || 0;
      const defaultOpMt = (m === 'tudo_top' || m.includes('ilimitado') || m.includes('top'))
        ? 500
        : (m.includes('mensal') && rawVal <= 120 ? 95 : 0);
      let custoOpMt = Number(o.custo_operadora_mt || o.valor_operadora || o.preco_operadora || 0);
      if (m.includes('mensal') && rawVal > 120 && custoOpMt === 95) custoOpMt = 0;
      if (custoOpMt <= 0) custoOpMt = defaultOpMt;
      return custoOpMt > 0 ? custoOpMt : rawVal;
    };

    if (isFornOrder) {
      if (!isChildSplit) fornPedidos++;
      fornFaturadoMT += rawVal;
      if (isSaldoDireto || isOfertaSaldo) {
        fornSaldoConsMT += getSaldoOperadora();
      } else {
        fornVolumeMB += qty;
      }
    } else {
      if (!isChildSplit) revendaPedidos++;
      revendaFaturadoMT += rawVal;
      if (isOfertaSaldo) {
        revendaSaldoConsMT += getSaldoOperadora();
      } else {
        revendaVolumeMB += qty;
      }
    }
  });

  const revendaCustoDadosMT = (revendaVolumeMB / 1024) * custoGb;
  const revendaCustoSaldoMT = revendaSaldoConsMT * (custoSaldo1000 / 1000);
  const revendaCustoMT = revendaCustoDadosMT + revendaCustoSaldoMT;
  const revendaLucroMT = revendaFaturadoMT - revendaCustoMT;
  const revendaMargemPct = revendaFaturadoMT > 0 ? ((revendaLucroMT / revendaFaturadoMT) * 100) : 0;

  const fornCustoDadosMT = (fornVolumeMB / 1024) * custoFornGb;
  const fornCustoSaldoMT = fornSaldoConsMT * (custoSaldo1000 / 1000);
  const fornCustoMT = fornCustoDadosMT + fornCustoSaldoMT;
  const fornLucroMT = fornFaturadoMT - fornCustoMT;
  const fornMargemPct = fornFaturadoMT > 0 ? ((fornLucroMT / fornFaturadoMT) * 100) : 0;

  const totalVolumeMB = revendaVolumeMB + fornVolumeMB;
  const custoDadosMT = revendaCustoDadosMT + fornCustoDadosMT;
  const custoSaldoTotalMT = revendaCustoSaldoMT + fornCustoSaldoMT;
  const custoTotalMT = revendaCustoMT + fornCustoMT;
  const lucroLiquidoMT = revendaLucroMT + fornLucroMT;
  const margemLucroPct = totalFaturadoMT > 0 ? ((lucroLiquidoMT / totalFaturadoMT) * 100) : 0;
  const precoVendaGb = revendaVolumeMB > 0
    ? (revendaFaturadoMT / (revendaVolumeMB / 1024))
    : (fornVolumeMB > 0 ? (fornFaturadoMT / (fornVolumeMB / 1024)) : vendaGb);

  return {
    totalFaturadoMT: Math.round(totalFaturadoMT * 100) / 100,
    dataFaturadoMT: Math.round(revendaFaturadoMT * 100) / 100,
    saldoFaturadoMT: Math.round(fornFaturadoMT * 100) / 100,
    totalVolumeMB,
    totalVolumeGB: (totalVolumeMB / 1024).toFixed(1),
    totalSaldoConsumidoMT: Math.round((revendaSaldoConsMT + fornSaldoConsMT) * 100) / 100,
    custoDadosMT: Math.round(custoDadosMT * 100) / 100,
    lucroDadosMT: Math.round(revendaLucroMT * 100) / 100,
    custoSaldoTotalMT: Math.round(custoSaldoTotalMT * 100) / 100,
    lucroSaldoMT: Math.round(fornLucroMT * 100) / 100,
    custoTotalMT: Math.round(custoTotalMT * 100) / 100,
    lucroLiquidoMT: Math.round(lucroLiquidoMT * 100) / 100,
    margemLucroPct: Math.round(margemLucroPct * 10) / 10,
    precoVendaGb: Math.round(precoVendaGb * 100) / 100,
    precoVenda10Gb: Math.round(precoVendaGb * 10 * 100) / 100,
    custoGb,
    custoFornGb,
    custoSaldo1000,
    vendaGb,
    vendaFornGb,
    revenda: {
      pedidos: revendaPedidos,
      volume_gb: (revendaVolumeMB / 1024).toFixed(1),
      faturado_mt: Math.round(revendaFaturadoMT * 100) / 100,
      custo_mt: Math.round(revendaCustoMT * 100) / 100,
      lucro_mt: Math.round(revendaLucroMT * 100) / 100,
      margem_pct: Math.round(revendaMargemPct * 10) / 10
    },
    fornecimento: {
      pedidos: fornPedidos,
      volume_gb: (fornVolumeMB / 1024).toFixed(1),
      saldo_consumido_mt: Math.round(fornSaldoConsMT * 100) / 100,
      faturado_mt: Math.round(fornFaturadoMT * 100) / 100,
      custo_mt: Math.round(fornCustoMT * 100) / 100,
      lucro_mt: Math.round(fornLucroMT * 100) / 100,
      margem_pct: Math.round(fornMargemPct * 10) / 10
    }
  };
}

// -- HELPERS FINANCEIROS CENTRALIZADOS (LUCROS + M-PESA / E-MOLA) --
function isOutgoingOperatorSms(rawSms) {
  const txt = String(rawSms || '').trim();
  if (!txt) return false;
  const isIncoming = /\b(?:recebeste|recebeu|creditado|depositado|recebimento)\b/i.test(txt);
  const isOutgoing = /\b(?:transferiste|pagaste|levantaste|enviaste|compraste|carregaste|enviado\s+para|transferencia\s+para|transferência\s+para)\b/i.test(txt);
  return isOutgoing && !isIncoming;
}

function isIncomingOperatorPayment(p) {
  if (!p) return false;
  const ref = String(p.txn_id || p.ref || p.id || '').trim().toUpperCase();
  if (!ref) return false;
  if (/^(MANUAL|AUTO|WA|PLAN|TEST)-/i.test(ref)) return false;
  if (isOutgoingOperatorSms(p.raw_sms || p.detalhes || '')) return false;
  const val = Number(p.valor || 0);
  if (isNaN(val) || val <= 0) return false;
  return true;
}

function detectarOperadoraPagamento(p) {
  const met = String(p.metodo || p.operadora || p.metodoNome || p.tipo || '').toLowerCase();
  const ref = String(p.txn_id || p.ref || p.id || '').trim();
  const raw = String(p.raw_sms || '').trim();
  if (
    met.includes('emola') ||
    met.includes('e-mola') ||
    met.includes('movitel') ||
    /^PP2\d{5}\.\d{4}/i.test(ref) ||
    /^(ID\s*(da\s*)?transa[cç][aã]o|Transaction\s*ID|ID\s*Trans)/i.test(raw)
  ) {
    return 'e-Mola';
  }
  return 'M-Pesa';
}

function getPeriodStartDate(period) {
  const p = String(period || 'today').toLowerCase().trim();
  const now = new Date();
  if (p === 'all' || p === 'todos') return new Date(0);
  const todayStr = now.toLocaleDateString('sv-SE', { timeZone: 'Africa/Maputo' });
  const todayStart = new Date(todayStr + 'T00:00:00+02:00');
  if (p === 'today' || p === 'hoje' || p === 'diario') return todayStart;
  if (p === 'week' || p === 'semana' || p === 'semanal') return new Date(now.getTime() - 7 * 86400000);
  if (p === 'month' || p === 'mes' || p === 'mensal') return new Date(now.getTime() - 30 * 86400000);
  if (p === 'bimonth' || p === 'bimensal') return new Date(now.getTime() - 60 * 86400000);
  if (p === 'quarter' || p === 'trimestral') return new Date(now.getTime() - 90 * 86400000);
  if (p === 'semester' || p === 'semestral') return new Date(now.getTime() - 180 * 86400000);
  if (p === 'year' || p === 'anual') return new Date(now.getTime() - 365 * 86400000);
  return todayStart;
}

function getSystemCosts() {
  let custoGb = 22.5;
  let custoSaldo1000 = 820;
  try {
    const cfg = (baileysEngine && baileysEngine.DYN_CFG)
      ? baileysEngine.DYN_CFG
      : (() => { try { delete require.cache[require.resolve('./bot_config.js')]; } catch (_) {} return require('./bot_config.js'); })();
    if (cfg && cfg.CUSTO_GB_MT) custoGb = Number(cfg.CUSTO_GB_MT);
    if (cfg && cfg.CUSTO_SALDO_1000MT) custoSaldo1000 = Number(cfg.CUSTO_SALDO_1000MT);
  } catch (_) {}
  return { custoGb, custoSaldo1000 };
}

function toMaputoDateStr(dateVal) {
  if (!dateVal) return '';
  try {
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('sv-SE', { timeZone: 'Africa/Maputo' });
  } catch (_) {
    return '';
  }
}

async function loadMergedIncomingPayments(limitCount = 2000) {
  const mapAll = new Map();
  if (db) {
    try {
      const snap = await db.collection('sms_payments').orderBy('processedAt', 'desc').limit(limitCount).get();
      snap.docs.forEach(d => {
        const p = d.data() || {};
        const key = String(p.txn_id || p.ref || p.id || d.id || '').trim().toUpperCase();
        if (key) mapAll.set(key, { ...p, txn_id: p.txn_id || key, id: key });
      });
    } catch (e) {
      console.warn('[payments] Erro Firebase sms_payments:', e.message);
    }
  }
  inMemoryPayments.forEach((p, k) => {
    const key = String(p.txn_id || p.ref || p.id || k || '').trim().toUpperCase();
    if (key && !mapAll.has(key)) mapAll.set(key, { ...p, txn_id: p.txn_id || key, id: key });
  });
  if (baileysEngine && baileysEngine.smsPaymentsMap) {
    for (const [k, p] of baileysEngine.smsPaymentsMap.entries()) {
      const key = String(p.txn_id || p.ref || p.id || k || '').trim().toUpperCase();
      if (key && !mapAll.has(key)) mapAll.set(key, { ...p, txn_id: p.txn_id || key, id: key });
    }
  }
  adminReceiptsHistory.forEach(p => {
    const key = String(p.txn_id || p.ref || p.id || '').trim().toUpperCase();
    if (key && !mapAll.has(key)) {
      mapAll.set(key, {
        ...p,
        txn_id: key,
        id: key,
        processedAt: p.processedAt || p.timestamp
      });
    }
  });
  return Array.from(mapAll.values()).filter(isIncomingOperatorPayment);
}

// (loadMergedOrders unificada na linha ~3338 com cache em memória de 10 min)

function calculateFinancialMetrics(completedList, custos) {
  const { custoGb, custoSaldo1000 } = custos || getSystemCosts();
  const sorted = [...completedList].sort((a, b) => {
    const aPart = Number(a.splitPart || 1);
    const bPart = Number(b.splitPart || 1);
    if (aPart !== bPart) return aPart - bPart;
    const aTs = new Date(a.createdAt || a.timestamp || 0).getTime();
    const bTs = new Date(b.createdAt || b.timestamp || 0).getTime();
    return aTs - bTs;
  });

  const seenSplitParents = new Set();
  let totalFaturadoMT = 0;
  let dataFaturadoMT = 0;
  let saldoFaturadoMT = 0;
  let totalVolumeMB = 0;
  let totalSaldoConsumidoMT = 0;
  let revendaPedidos = 0;
  let fornecimentoPedidos = 0;

  sorted.forEach(o => {
    const m = String(o.modo || '').toLowerCase().trim();
    const portNum = Number(o.assignedToPort || o.targetPort || 0);
    const isSaldoDireto = (m === 'saldo' || m === 'credito' || m === 'saldo_ussd' || o.tipo === 'saldo' || portNum === 8777);
    const isPortaDados = (portNum >= 8020 && portNum <= 8069);
    const isOfertaSaldo = !isSaldoDireto && (
      portNum === 8077 ||
      m === 'tudo_top' ||
      m.includes('ilimitado') ||
      ((m === 'mensal' || m === 'semanal') && !isPortaDados)
    );

    const oid = String(o.orderId || o.id || '');
    const isChildSplit = (o.isSplit && Number(o.splitPart || 1) > 1) ||
      (!!o.parentOrderId && seenSplitParents.has(o.parentOrderId)) ||
      /-(?:P\d+|RESTANTE|DIARIO)$/i.test(oid);

    const parentKey = o.parentOrderId || oid;
    if (parentKey && o.isSplit) seenSplitParents.add(parentKey);

    let orderValor = Number(o.valor || o.valor_pago) || 0;
    if (!isChildSplit && orderValor <= 0) {
      orderValor = getValorFromMb(o.quantidade, o.modo);
      if (orderValor <= 0 && isSaldoDireto) {
        orderValor = Number(o.quantidade) || 0;
      }
    }
    const rawVal = isChildSplit ? 0 : orderValor;
    totalFaturadoMT += rawVal;

    if (isSaldoDireto) {
      if (!isChildSplit) fornecimentoPedidos++;
      saldoFaturadoMT += rawVal;
      totalSaldoConsumidoMT += (Number(o.quantidade) || rawVal || 0);
    } else if (isOfertaSaldo) {
      if (!isChildSplit) fornecimentoPedidos++;
      saldoFaturadoMT += rawVal;
      const defaultOpMt = (m === 'tudo_top' || m.includes('ilimitado') || m.includes('top'))
        ? 500
        : (m.includes('mensal') && rawVal <= 120 ? 95 : 0);
      let custoOpMt = Number(o.custo_operadora_mt || o.valor_operadora || o.preco_operadora || 0);
      if (m.includes('mensal') && rawVal > 120 && custoOpMt === 95) {
        custoOpMt = 0;
      }
      if (custoOpMt <= 0) custoOpMt = defaultOpMt;
      totalSaldoConsumidoMT += (custoOpMt > 0 ? custoOpMt : rawVal);
    } else {
      if (!isChildSplit) revendaPedidos++;
      dataFaturadoMT += rawVal;
      totalVolumeMB += (Number(o.quantidade) || 0);
    }
  });

  const custoDadosMT = (totalVolumeMB / 1024) * custoGb;
  const lucroDadosMT = dataFaturadoMT - custoDadosMT;
  const custoSaldoTotalMT = totalSaldoConsumidoMT * (custoSaldo1000 / 1000);
  const lucroSaldoMT = saldoFaturadoMT - custoSaldoTotalMT;
  const custoTotalMT = custoDadosMT + custoSaldoTotalMT;
  const lucroLiquidoMT = lucroDadosMT + lucroSaldoMT;
  const margemLucroPct = totalFaturadoMT > 0 ? ((lucroLiquidoMT / totalFaturadoMT) * 100) : 0;
  const precoVendaGb = totalVolumeMB > 0 ? (dataFaturadoMT / (totalVolumeMB / 1024)) : 0;

  return {
    totalFaturadoMT: Math.round(totalFaturadoMT * 100) / 100,
    dataFaturadoMT: Math.round(dataFaturadoMT * 100) / 100,
    saldoFaturadoMT: Math.round(saldoFaturadoMT * 100) / 100,
    totalVolumeMB,
    totalVolumeGB: (totalVolumeMB / 1024).toFixed(1),
    totalSaldoConsumidoMT: Math.round(totalSaldoConsumidoMT * 100) / 100,
    custoDadosMT: Math.round(custoDadosMT * 100) / 100,
    lucroDadosMT: Math.round(lucroDadosMT * 100) / 100,
    custoSaldoTotalMT: Math.round(custoSaldoTotalMT * 100) / 100,
    lucroSaldoMT: Math.round(lucroSaldoMT * 100) / 100,
    custoTotalMT: Math.round(custoTotalMT * 100) / 100,
    lucroLiquidoMT: Math.round(lucroLiquidoMT * 100) / 100,
    margemLucroPct: Math.round(margemLucroPct * 10) / 10,
    precoVendaGb: Math.round(precoVendaGb * 100) / 100,
    precoVenda10Gb: Math.round(precoVendaGb * 10 * 100) / 100,
    custoGb,
    custoSaldo1000,
    revenda: {
      pedidos: revendaPedidos,
      volume_gb: (totalVolumeMB / 1024).toFixed(1),
      faturado_mt: Math.round(dataFaturadoMT * 100) / 100,
      custo_mt: Math.round(custoDadosMT * 100) / 100,
      lucro_mt: Math.round(lucroDadosMT * 100) / 100
    },
    fornecimento: {
      pedidos: fornecimentoPedidos,
      saldo_consumido_mt: Math.round(totalSaldoConsumidoMT * 100) / 100,
      faturado_mt: Math.round(saldoFaturadoMT * 100) / 100,
      custo_mt: Math.round(custoSaldoTotalMT * 100) / 100,
      lucro_mt: Math.round(lucroSaldoMT * 100) / 100
    }
  };
}

// -- ENDPOINT DEDICADO: RECEBIMENTOS POR OPERADORA (M-Pesa vs e-Mola) --
app.get('/api/admin/recebimentos', async (req, res) => {
  try {
    const periodo = (req.query.periodo || 'hoje').toLowerCase();
    const startDate = getPeriodStartDate(periodo);
    const startMs = startDate.getTime();
    const todos = await loadMergedIncomingPayments(2000);

    const filtrados = todos.filter(p => {
      const t = new Date(p.processedAt || p.timestamp || 0).getTime();
      return t >= startMs;
    });

    let mpesaTotal = 0, emolaTotal = 0, mpesaCount = 0, emolaCount = 0;
    const lista = [];

    filtrados.forEach(p => {
      const val = Number(p.valor) || 0;
      const operadora = detectarOperadoraPagamento(p);
      const txn = p.txn_id || p.id || '';

      if (operadora === 'e-Mola') { emolaTotal += val; emolaCount++; }
      else                        { mpesaTotal += val; mpesaCount++; }

      lista.push({
        txn_id: txn,
        valor: val,
        operadora,
        metodo: operadora,
        remetente: p.remetente || '',
        processedAt: p.processedAt || p.timestamp || '',
        usado: p.usado || false,
        usadoPor: p.usadoPor || null
      });
    });

    lista.sort((a, b) => new Date(b.processedAt) - new Date(a.processedAt));

    return res.json({
      success: true,
      periodo,
      inicio: startDate.toISOString(),
      resumo: {
        mpesa: { total_mt: Math.round(mpesaTotal * 100) / 100, quantidade: mpesaCount },
        emola: { total_mt: Math.round(emolaTotal * 100) / 100, quantidade: emolaCount },
        total_mt: Math.round((mpesaTotal + emolaTotal) * 100) / 100,
        total_confirmacoes: filtrados.length
      },
      lista
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// 1. Extrato de Pagamentos Recebidos (M-Pesa / e-Mola) para KaNet Admin Master
app.get('/api/admin/payments', async (req, res) => {
  try {
    const limit = Number(req.query.limit) || 100;
    const period = req.query.period ? String(req.query.period).toLowerCase() : '';
    const minMs = (period && period !== 'all') ? getPeriodStartDate(period).getTime() : 0;

    const incoming = await loadMergedIncomingPayments(2000);
    const formatted = incoming
      .map(p => {
        const ref = p.txn_id || p.ref || p.id;
        const operadora = detectarOperadoraPagamento(p);
        return {
          id: ref,
          ref,
          operadora,
          valor: Number(p.valor || 0),
          numero: p.numero || p.remetente || '',
          remetente: p.remetente || p.numero || '',
          timestamp: p.processedAt || p.timestamp || new Date().toISOString(),
          status: p.usado ? 'ativado' : (p.status || 'recebido'),
          detalhes: p.usadoPor ? `Ativado para ${p.usadoPor}` : (operadora === 'e-Mola' ? 'e-Mola Transfer' : 'M-Pesa Transfer')
        };
      })
      .filter(p => {
        if (!minMs) return true;
        const ts = p.timestamp ? (typeof p.timestamp === 'number' ? p.timestamp : new Date(p.timestamp).getTime()) : 0;
        return ts >= minMs;
      })
      .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

    const effectiveLimit = period ? Math.max(limit, 500) : limit;
    const sliced = formatted.slice(0, effectiveLimit);

    let mpesaTotal = 0, mpesaCount = 0, emolaTotal = 0, emolaCount = 0;
    sliced.forEach(p => {
      if (p.operadora === 'e-Mola') { emolaTotal += p.valor; emolaCount++; }
      else                          { mpesaTotal += p.valor; mpesaCount++; }
    });

    return res.json({
      success: true,
      total_registos: sliced.length,
      total_faturado_lista: Math.round((mpesaTotal + emolaTotal) * 100) / 100,
      resumo: {
        mpesa_mt: Math.round(mpesaTotal * 100) / 100,
        mpesa_count: mpesaCount,
        emola_mt: Math.round(emolaTotal * 100) / 100,
        emola_count: emolaCount,
        total_mt: Math.round((mpesaTotal + emolaTotal) * 100) / 100
      },
      payments: sliced
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// Endpoint para registrar recebimento de SMS M-Pesa / e-Mola via Bot ou Celular
app.post('/api/admin/payments/register', (req, res) => {
  const { ref, operadora, valor, numero, remetente, status, detalhes } = req.body || {};
  if (!ref || !valor) {
    return res.status(400).json({ success: false, mensagem: 'Ref e Valor são obrigatórios.' });
  }

  const paymentDoc = {
    id: ref,
    ref,
    operadora: operadora || 'M-Pesa',
    valor: Number(valor),
    numero: numero || '',
    remetente: remetente || '',
    timestamp: new Date().toISOString(),
    status: status || 'recebido',
    detalhes: detalhes || ''
  };

  const existingIdx = adminReceiptsHistory.findIndex(p => p.ref === ref);
  if (existingIdx >= 0) {
    adminReceiptsHistory[existingIdx] = paymentDoc;
  } else {
    adminReceiptsHistory.unshift(paymentDoc);
  }
  savePaymentsToCache();

  return res.json({ success: true, payment: paymentDoc });
});

// 2. Relatórios de Vendas (Diário, Semanal, Mensal, Trimestral, Semestral, Anual) para KaNet Admin Master
app.get('/api/admin/reports', async (req, res) => {
  try {
    const period = (req.query.period || 'today').toLowerCase();
    const now = new Date();
    const startTime = getPeriodStartDate(period);
    const startMs = startTime.getTime();

    const allOrders = await loadMergedOrders(startMs, 2500);
    const filteredOrders = allOrders.filter(o => {
      const t = o.createdAt ? new Date(o.createdAt).getTime() : (o.timestamp || 0);
      return t >= startMs;
    });

    const completed = filteredOrders.filter(o => o.status === 'completed' || o.success === true);
    const failed = filteredOrders.filter(o => o.status === 'failed');
    const pending = filteredOrders.filter(o => o.status === 'pending' || o.status === 'assigned');

    const custos = getSystemCosts();
    const fin = calculateFinancialMetrics(completed, custos);

    const pacotesMap = {};
    completed.forEach(o => {
      const key = `${o.quantidade}MB [${o.modo || 'diario'}]`;
      pacotesMap[key] = (pacotesMap[key] || 0) + 1;
    });

    const pacotesMaisVendidos = Object.entries(pacotesMap)
      .map(([pacote, total]) => ({ pacote, total }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 5);

    const completedDesc = [...completed].sort((a, b) =>
      new Date(b.completedAt || b.createdAt || b.timestamp || 0) - new Date(a.completedAt || a.createdAt || a.timestamp || 0)
    );

    const historicoFormatado = completedDesc.slice(0, 50).map(o => {
      const qty = Number(o.quantidade) || 0;
      const oid = String(o.orderId || o.id || '');
      const isChild = (o.isSplit && Number(o.splitPart || 1) > 1) || /-(?:P\d+|RESTANTE|DIARIO)$/i.test(oid);
      let histVal = Number(o.valor || o.valor_pago || 0);
      if (!isChild && histVal <= 0) {
        histVal = getValorFromMb(qty, o.modo);
        if (histVal <= 0 && isSaldoOrder(o)) histVal = qty;
      }
      return {
        id: oid,
        numero: o.numero || '',
        volume: formatOrderVolume(o, qty),
        valor: isChild ? 0 : histVal,
        status: o.status || 'completed',
        timestamp: new Date(o.completedAt || o.createdAt || 0).getTime(),
        port: Number(o.assignedToPort || o.targetPort || 0)
      };
    });

    return res.json({
      success: true,
      periodo: period,
      data_inicio: startTime.toISOString(),
      data_fim: now.toISOString(),
      metricas: {
        total_faturado_mt: fin.totalFaturadoMT,
        total_pedidos: filteredOrders.length,
        pedidos_concluidos: completed.length,
        pedidos_falhados: failed.length,
        pedidos_pendentes: pending.length,
        taxa_sucesso_pct: filteredOrders.length > 0 ? Math.round((completed.length / filteredOrders.length) * 100) : 100,
        total_volume_mb: fin.totalVolumeMB,
        total_volume_gb: fin.totalVolumeGB,
        custo_gb_mt: fin.custoGb,
        custo_fornecimento_gb_mt: fin.custoFornGb,
        custo_10gb_mt: Math.round(fin.custoGb * 10 * 100) / 100,
        preco_venda_gb_mt: fin.precoVendaGb,
        preco_venda_10gb_mt: fin.precoVenda10Gb,
        data_faturado_mt: fin.dataFaturadoMT,
        custo_dados_mt: fin.custoDadosMT,
        lucro_dados_mt: fin.lucroDadosMT,
        saldo_faturado_mt: fin.saldoFaturadoMT,
        total_saldo_consumido_mt: fin.totalSaldoConsumidoMT,
        custo_saldo_1000mt: fin.custoSaldo1000,
        custo_saldo_total_mt: fin.custoSaldoTotalMT,
        lucro_saldo_mt: fin.lucroSaldoMT,
        custo_total_mt: fin.custoTotalMT,
        lucro_liquido_mt: fin.lucroLiquidoMT,
        margem_lucro_pct: fin.margemLucroPct
      },
      revenda: fin.revenda,
      fornecimento: fin.fornecimento,
      pacotes_mais_vendidos: pacotesMaisVendidos,
      ultimas_vendas: completedDesc.slice(0, 15),
      historico: historicoFormatado
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

const ADB_DEVICE_MAP = {
  '8024': { serial: 'DWH9X17405W12389', name: 'Huawei DIG-L21 (SIM 2)', width: 720, height: 1280, defaultSim: 2 },
  '8077': { serial: 'WOZTG6X455DMXG99', name: 'Xiaomi M2006C3LG (Movitel)', width: 720, height: 1600, defaultSim: 1 },
  '8023': { serial: '192.168.43.190:5555', name: 'Huawei DIG-L21 (SIM 1)', width: 720, height: 1280, defaultSim: 1 },
  '8777': { serial: '192.168.43.192:5555', name: 'Celular 8777 (Saldo/M-Pesa)', width: 720, height: 1280, defaultSim: 1 }
};

const SCRCPY_PATHS = [
  'C:\\Users\\Kelven\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Genymobile.scrcpy_Microsoft.Winget.Source_8wekyb3d8bbwe\\scrcpy-win64-v4.1\\scrcpy.exe',
  'D:\\\\Kelven\\\\KaNet\\\\Kelven System\\scrcpy-win64-v2.4\\scrcpy.exe',
  'scrcpy'
];

function getScrcpyExecutable() {
  for (const p of SCRCPY_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return 'scrcpy';
}

function resolveDeviceConfig(portOrSerial) {
  const pStr = String(portOrSerial).trim();
  if (ADB_DEVICE_MAP[pStr]) return { port: pStr, ...ADB_DEVICE_MAP[pStr] };
  for (const [p, dev] of Object.entries(ADB_DEVICE_MAP)) {
    if (dev.serial === pStr) return { port: p, ...dev };
  }
  return { port: pStr, serial: pStr, name: `Celular (${pStr})`, width: 720, height: 1280 };
}

// 1. Listar celulares disponíveis para controle remoto
app.get('/api/remote/devices', (req, res) => {
  try {
    exec('adb devices -l', { timeout: 3000 }, (err, stdout, stderr) => {
      const lines = (!err && stdout) ? stdout.split('\n').filter(l => l.includes('device product:')) : [];
      const connectedSerials = new Set();
      lines.forEach(l => {
        const parts = l.trim().split(/\s+/);
        if (parts[0]) connectedSerials.add(parts[0]);
      });

      const devices = Object.entries(ADB_DEVICE_MAP).map(([port, dev]) => {
        const isAdbOnline = connectedSerials.has(dev.serial);
        const inMem = inMemoryDevices[port] || {};
        return {
          port: Number(port),
          name: dev.name,
          serial: dev.serial,
          width: dev.width,
          height: dev.height,
          adbOnline: isAdbOnline,
          cloudOnline: !!inMem.online,
          isApto: inMem.is_apto !== false,
          saldo_mb: inMem.saldo_mb || 0,
          activeSim: inMem.active_sim || dev.defaultSim || 1
        };
      });

      return res.json({ success: true, devices });
    });
  } catch (err) {
    const devices = Object.entries(ADB_DEVICE_MAP).map(([port, dev]) => {
      const inMem = inMemoryDevices[port] || {};
      return {
        port: Number(port),
        name: dev.name,
        serial: dev.serial,
        width: dev.width,
        height: dev.height,
        adbOnline: false,
        cloudOnline: !!inMem.online,
        isApto: inMem.is_apto !== false,
        saldo_mb: inMem.saldo_mb || 0,
        activeSim: inMem.active_sim || dev.defaultSim || 1
      };
    });
    return res.json({ success: true, devices });
  }
});

// 2. Captura de tela sob demanda (JPEG/PNG)
app.get('/api/remote/:port/screen', (req, res) => {
  const { port } = req.params;
  const dev = resolveDeviceConfig(port);

  try {
    const adbCmd = `adb -s ${dev.serial} exec-out screencap -p`;
    exec(adbCmd, { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024, timeout: 5000 }, (err, stdout, stderr) => {
      if (err || !stdout || stdout.length === 0) {
        return res.status(503).json({ success: false, mensagem: `ADB indisponível ou celular (${dev.serial}) offline.` });
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      return res.send(stdout);
    });
  } catch(err) {
    return res.status(503).json({ success: false, mensagem: `Erro ao capturar tela: ${err.message}` });
  }
});

// 3. Toque na tela (Tap)
app.post('/api/remote/:port/touch', (req, res) => {
  const { port } = req.params;
  const dev = resolveDeviceConfig(port);
  const { x, y, width, height } = req.body;

  if (x === undefined || y === undefined) {
    return res.status(400).json({ success: false, mensagem: 'Coordenadas (x, y) obrigatérias.' });
  }

  let realX = Math.round(x);
  let realY = Math.round(y);
  if (width && height && width > 0 && height > 0) {
    realX = Math.round((x / width) * dev.width);
    realY = Math.round((y / height) * dev.height);
  }

  try {
    exec(`adb -s ${dev.serial} shell input tap ${realX} ${realY}`, { timeout: 4000 }, (err) => {
      if (err) return res.status(500).json({ success: false, mensagem: err.message });
      return res.json({ success: true, tap: { x: realX, y: realY } });
    });
  } catch(err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// 4. Arrastar / Rolar tela (Swipe)
app.post('/api/remote/:port/swipe', (req, res) => {
  const { port } = req.params;
  const dev = resolveDeviceConfig(port);
  const { x1, y1, x2, y2, duration, width, height } = req.body;

  let rX1 = Math.round(x1 || 0);
  let rY1 = Math.round(y1 || 0);
  let rX2 = Math.round(x2 || 0);
  let rY2 = Math.round(y2 || 0);
  const dur = Math.max(100, Math.min(2000, Number(duration) || 300));

  if (width && height && width > 0 && height > 0) {
    rX1 = Math.round((x1 / width) * dev.width);
    rY1 = Math.round((y1 / height) * dev.height);
    rX2 = Math.round((x2 / width) * dev.width);
    rY2 = Math.round((y2 / height) * dev.height);
  }

  try {
    exec(`adb -s ${dev.serial} shell input swipe ${rX1} ${rY1} ${rX2} ${rY2} ${dur}`, { timeout: 5000 }, (err) => {
      if (err) return res.status(500).json({ success: false, mensagem: err.message });
      return res.json({ success: true, swipe: { x1: rX1, y1: rY1, x2: rX2, y2: rY2, duration: dur } });
    });
  } catch(err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// 5. Teclas de Navegação e Sistema (Keyevent)
app.post('/api/remote/:port/key', (req, res) => {
  const { port } = req.params;
  const dev = resolveDeviceConfig(port);
  const { key } = req.body;

  const KEY_MAP = {
    'BACK': 4,
    'HOME': 3,
    'APP_SWITCH': 187,
    'RECENTS': 187,
    'POWER': 26,
    'WAKE': 224,
    'WAKEUP': 224,
    'VOLUME_UP': 24,
    'VOLUME_DOWN': 25,
    'ENTER': 66,
    'DELETE': 67,
    'DEL': 67,
    'TAB': 61,
    'ESCAPE': 111,
    'MENU': 82,
    'NOTIFICATIONS': 'cmd statusbar expand-notifications'
  };

  const action = KEY_MAP[String(key).toUpperCase()] !== undefined ? KEY_MAP[String(key).toUpperCase()] : key;
  let cmd = `adb -s ${dev.serial} shell input keyevent ${action}`;
  if (String(action).startsWith('cmd ')) {
    cmd = `adb -s ${dev.serial} shell ${action}`;
  }

  try {
    exec(cmd, { timeout: 4000 }, (err) => {
      if (err) return res.status(500).json({ success: false, mensagem: err.message });
      return res.json({ success: true, key });
    });
  } catch(err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// 6. Digitar Texto Remotamente
app.post('/api/remote/:port/type', (req, res) => {
  const { port } = req.params;
  const dev = resolveDeviceConfig(port);
  const { text } = req.body;

  if (!text) return res.status(400).json({ success: false, mensagem: 'Texto não fornecido.' });

  const safeText = String(text).replace(/\s/g, '%s').replace(/["`$\\]/g, '\\$&');
  try {
    exec(`adb -s ${dev.serial} shell input text "${safeText}"`, { timeout: 4000 }, (err) => {
      if (err) return res.status(500).json({ success: false, mensagem: err.message });
      return res.json({ success: true, text });
    });
  } catch(err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// 7. Discar USSD Livre
app.post('/api/remote/:port/ussd', (req, res) => {
  const { port } = req.params;
  const dev = resolveDeviceConfig(port);
  const { code } = req.body;

  if (!code) return res.status(400).json({ success: false, mensagem: 'Código USSD não fornecido.' });

  const encoded = encodeURIComponent(String(code).trim());
  try {
    exec(`adb -s ${dev.serial} shell am start -a android.intent.action.CALL -d "tel:${encoded}"`, { timeout: 5000 }, (err) => {
      if (err) return res.status(500).json({ success: false, mensagem: err.message });
      return res.json({ success: true, code });
    });
  } catch(err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// 8. Iniciar Janela Nativa Scrcpy no Desktop (60 FPS com 1 clique)
app.post('/api/remote/:port/launch-scrcpy', (req, res) => {
  const { port } = req.params;
  const dev = resolveDeviceConfig(port);
  const scrcpyBin = getScrcpyExecutable();

  try {
    const child = spawn(scrcpyBin, [
      '-s', dev.serial,
      '--window-title', `?? Axion - Celular Porta ${port} (${dev.name})`,
      '--always-on-top',
      '--stay-awake'
    ], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();

    console.log(`??? [SCRCPY] Janela nativa iniciada para Porta ${port} (${dev.serial})`);
    return res.json({ success: true, mensagem: `Janela Scrcpy 60 FPS aberta no seu computador para a Porta ${port}!` });
  } catch(e) {
    return res.status(500).json({ success: false, mensagem: `Erro ao iniciar Scrcpy: ${e.message}` });
  }
});

// -- TABELAS DE PREÇOS PARA O PAINEL --
app.get(['/api/price-tables', '/api/prices', '/api/groups/prices'], (req, res) => {
  let cfg = {};
  if (baileysEngine && baileysEngine.DYN_CFG) {
    cfg = baileysEngine.DYN_CFG;
  } else {
    try {
      cfg = require('./bot_config.js');
    } catch (_) { console.warn('?? [CONFIG] Falha ao carregar bot_config.js para /api/price-tables:', _.message); }
  }
  return res.json({
    success: true,
    tabelas: cfg.TABELAS || {},
    planos_especiais: cfg.TABELAS && cfg.TABELAS.ilimitado ? cfg.TABELAS.ilimitado : (cfg.PLANOS_ESPECIAIS || {}),
    tabelas_grupo: cfg.TABELAS_GRUPO || {}
  });
});

// -- BOT STATUS PARA O PAINEL --
app.get('/api/bot-status', (req, res) => {
  try {
    const engine = baileysEngine;
    if (engine && typeof engine.getConnectionStatus === 'function') {
      const status = engine.getConnectionStatus();
      return res.json({ success: true, ...status });
    }
    // Tentar obter estado do m�dulo global
    const connected = global._waConnected || false;
    const phone = global._waPhone || null;
    const qr_pending = global._qrPending || false;
    return res.json({ success: true, connected, phone, qr_pending });
  } catch(e) {
    return res.json({ success: false, connected: false, qr_pending: false, error: e.message });
  }
});
// -- RELATÓRIOS FINANCEIROS E VENDAS PARA O PAINEL --
app.get('/api/reports', async (req, res) => {
  try {
    const todayStr = toMaputoDateStr(new Date());
    const monthStr = todayStr.slice(0, 7);
    const monthStartMs = new Date(monthStr + '-01T00:00:00+02:00').getTime();

    const all = await loadMergedOrders(monthStartMs, 2500);
    all.forEach(o => {
      const v = Number(o.valor || o.valor_pago);
      if (!v || isNaN(v) || v <= 0) {
        const calcVal = getValorFromMb(o.quantidade, o.modo);
        o.valor = calcVal;
        o.valor_pago = calcVal;
      } else {
        o.valor = v;
        o.valor_pago = v;
      }
    });

    const completed = all.filter(o => o.status === 'completed' || o.success === true);
    const custos = getSystemCosts();

    const todaySales = completed.filter(o => toMaputoDateStr(o.completedAt || o.createdAt) === todayStr);
    const monthSales = completed.filter(o => toMaputoDateStr(o.completedAt || o.createdAt).startsWith(monthStr));
    const finToday = calculateFinancialMetrics(todaySales, custos);
    const finMonth = calculateFinancialMetrics(monthSales, custos);

    const payments = await loadMergedIncomingPayments(2000);
    payments.sort((a, b) => new Date(b.processedAt || b.timestamp || 0) - new Date(a.processedAt || a.timestamp || 0));

    const todayPayments = payments.filter(p => toMaputoDateStr(p.processedAt || p.timestamp) === todayStr);
    let mpesaTotal = 0, emolaTotal = 0, mpesaCount = 0, emolaCount = 0;
    todayPayments.forEach(p => {
      const val = Number(p.valor) || 0;
      if (detectarOperadoraPagamento(p) === 'e-Mola') { emolaTotal += val; emolaCount++; }
      else                                           { mpesaTotal += val; mpesaCount++; }
    });

    let mpesaMonth = 0, emolaMonth = 0, mpesaMonthCount = 0, emolaMonthCount = 0;
    payments.filter(p => toMaputoDateStr(p.processedAt || p.timestamp).startsWith(monthStr)).forEach(p => {
      const val = Number(p.valor) || 0;
      if (detectarOperadoraPagamento(p) === 'e-Mola') { emolaMonth += val; emolaMonthCount++; }
      else                                           { mpesaMonth += val; mpesaMonthCount++; }
    });

    return res.json({
      success: true,
      today: {
        valor_mt: finToday.totalFaturadoMT,
        megas: finToday.totalVolumeMB,
        total_vendas: todaySales.length,
        custo_gb: finToday.custoGb,
        custo_total_mt: finToday.custoTotalMT,
        lucro_liquido_mt: finToday.lucroLiquidoMT,
        margem_pct: finToday.margemLucroPct
      },
      month: {
        valor_mt: finMonth.totalFaturadoMT,
        megas: finMonth.totalVolumeMB,
        total_vendas: monthSales.length,
        custo_gb: finMonth.custoGb,
        custo_total_mt: finMonth.custoTotalMT,
        lucro_liquido_mt: finMonth.lucroLiquidoMT,
        margem_pct: finMonth.margemLucroPct
      },
      recebidos: {
        mpesa_mt: Math.round(mpesaTotal * 100) / 100,
        emola_mt: Math.round(emolaTotal * 100) / 100,
        mpesa_count: mpesaCount,
        emola_count: emolaCount,
        total_mt: Math.round((mpesaTotal + emolaTotal) * 100) / 100,
        total_sms: todayPayments.length
      },
      recebidos_month: {
        mpesa_mt: Math.round(mpesaMonth * 100) / 100,
        emola_mt: Math.round(emolaMonth * 100) / 100,
        mpesa_count: mpesaMonthCount,
        emola_count: emolaMonthCount,
        total_mt: Math.round((mpesaMonth + emolaMonth) * 100) / 100
      },
      recentSales: completed.slice(0, 50),
      allSales: all.slice(0, 100),
      recentPayments: todayPayments.slice(0, 50)
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- CONFIGURA��O DE CUSTO DE COMPRA DO GB (PARA C�LCULO DE LUCRO L�QUIDO) --
app.get('/api/admin/config/custo-gb', (req, res) => {
  const c = getSystemCosts();
  return res.json({
    success: true,
    custo_gb_mt: c.custoGb,
    custo_forn_gb_mt: c.custoFornGb,
    custo_saldo_1000mt: c.custoSaldo1000,
    preco_venda_gb_mt: c.vendaGb,
    preco_venda_forn_gb_mt: c.vendaFornGb
  });
});

app.post('/api/admin/config/custo-gb', authenticateAdmin, async (req, res) => {
  try {
    const rawGb = req.body?.custo_gb ?? req.body?.preco_gb;
    const rawFornGb = req.body?.custo_forn_gb ?? req.body?.custo_fornecimento_gb;
    const rawSaldo = req.body?.custo_saldo_1000 ?? req.body?.custo_saldo_1000mt;
    const rawVendaGb = req.body?.venda_gb ?? req.body?.preco_venda_gb ?? req.body?.preco_venda_gb_mt;
    const rawVendaFornGb = req.body?.venda_forn_gb ?? req.body?.preco_venda_forn_gb ?? req.body?.preco_venda_forn_gb_mt;

    const novoCusto = rawGb !== undefined ? parseFloat(rawGb) : null;
    const novoCustoForn = rawFornGb !== undefined ? parseFloat(rawFornGb) : null;
    const novoCustoSaldo = rawSaldo !== undefined ? parseFloat(rawSaldo) : null;
    const novaVendaGb = rawVendaGb !== undefined ? parseFloat(rawVendaGb) : null;
    const novaVendaFornGb = rawVendaFornGb !== undefined ? parseFloat(rawVendaFornGb) : null;

    if (
      (novoCusto === null || isNaN(novoCusto) || novoCusto <= 0) &&
      (novoCustoForn === null || isNaN(novoCustoForn) || novoCustoForn <= 0) &&
      (novoCustoSaldo === null || isNaN(novoCustoSaldo) || novoCustoSaldo <= 0) &&
      (novaVendaGb === null || isNaN(novaVendaGb) || novaVendaGb <= 0) &&
      (novaVendaFornGb === null || isNaN(novaVendaFornGb) || novaVendaFornGb <= 0)
    ) {
      return res.status(400).json({ success: false, mensagem: 'Valor de custo/venda inválido.' });
    }
    const cfgPath = path.resolve(__dirname, 'bot_config.js');
    let cfg = {};
    try {
      delete require.cache[require.resolve(cfgPath)];
      cfg = require(cfgPath);
    } catch (_) { console.warn('⚠️ [CONFIG] Falha ao recarregar bot_config.js:', _.message); }

    const fbUpdate = {};
    const applyField = (key, val) => {
      if (val !== null && !isNaN(val) && val > 0) {
        cfg[key] = val;
        fbUpdate[key] = val;
        if (baileysEngine && baileysEngine.DYN_CFG) baileysEngine.DYN_CFG[key] = val;
      }
    };
    applyField('CUSTO_GB_MT', novoCusto);
    applyField('CUSTO_FORNECIMENTO_GB_MT', novoCustoForn);
    applyField('CUSTO_SALDO_1000MT', novoCustoSaldo);
    applyField('PRECO_VENDA_GB_MT', novaVendaGb);
    applyField('PRECO_VENDA_FORNECIMENTO_GB_MT', novaVendaFornGb);

    fs.writeFileSync(cfgPath, '// GERADO PELO SISTEMA AXION CLOUD\nmodule.exports = ' + JSON.stringify(cfg, null, 4) + ';\n', 'utf8');

    if (db && Object.keys(fbUpdate).length > 0) {
      db.collection('bot_settings').doc('pricing_tables').set(fbUpdate, { merge: true }).catch(() => {});
    }
    const c = getSystemCosts();
    return res.json({
      success: true,
      mensagem: `Preços atualizados! Compra Revenda: ${c.custoGb} | Venda Revenda: ${c.vendaGb} | Compra Forn: ${c.custoFornGb} | Venda Forn: ${c.vendaFornGb}`,
      custo_gb_mt: c.custoGb,
      custo_forn_gb_mt: c.custoFornGb,
      custo_saldo_1000mt: c.custoSaldo1000,
      preco_venda_gb_mt: c.vendaGb,
      preco_venda_forn_gb_mt: c.vendaFornGb
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/config/sync-bot-settings', authenticateAdmin, async (req, res) => {
  try {
    const cfgPath = path.resolve(__dirname, 'bot_config.js');
    delete require.cache[require.resolve(cfgPath)];
    const fileCfg = require(cfgPath);
    const body = req.body || {};

    const target = (baileysEngine && baileysEngine.DYN_CFG) ? baileysEngine.DYN_CFG : fileCfg;
    if (body.TABELAS || fileCfg.TABELAS) target.TABELAS = body.TABELAS || fileCfg.TABELAS;
    if (body.TABELAS_GRUPO || fileCfg.TABELAS_GRUPO) target.TABELAS_GRUPO = body.TABELAS_GRUPO || fileCfg.TABELAS_GRUPO;
    if (body.PRECO_VENDA_GB_MT !== undefined || fileCfg.PRECO_VENDA_GB_MT !== undefined) target.PRECO_VENDA_GB_MT = Number(body.PRECO_VENDA_GB_MT ?? fileCfg.PRECO_VENDA_GB_MT);
    if (body.TABELAS_FORNECIMENTO || fileCfg.TABELAS_FORNECIMENTO) target.TABELAS_FORNECIMENTO = body.TABELAS_FORNECIMENTO || fileCfg.TABELAS_FORNECIMENTO;
    if (body.TABELAS_FORNECIMENTO_INTERNET || fileCfg.TABELAS_FORNECIMENTO_INTERNET) target.TABELAS_FORNECIMENTO_INTERNET = body.TABELAS_FORNECIMENTO_INTERNET || fileCfg.TABELAS_FORNECIMENTO_INTERNET;
    if (body.PLANOS_ESPECIAIS || fileCfg.PLANOS_ESPECIAIS) target.PLANOS_ESPECIAIS = body.PLANOS_ESPECIAIS || fileCfg.PLANOS_ESPECIAIS;
    if (body.NOME_SISTEMA || fileCfg.NOME_SISTEMA) target.NOME_SISTEMA = body.NOME_SISTEMA || fileCfg.NOME_SISTEMA;
    if (body.CUSTO_GB_MT !== undefined || fileCfg.CUSTO_GB_MT !== undefined) target.CUSTO_GB_MT = Number(body.CUSTO_GB_MT ?? fileCfg.CUSTO_GB_MT);
    if (body.CUSTO_SALDO_1000MT !== undefined || fileCfg.CUSTO_SALDO_1000MT !== undefined) target.CUSTO_SALDO_1000MT = Number(body.CUSTO_SALDO_1000MT ?? fileCfg.CUSTO_SALDO_1000MT);
    if (body.MPESA_NUMBER || fileCfg.MPESA_NUMBER) target.MPESA_NUMBER = body.MPESA_NUMBER || fileCfg.MPESA_NUMBER;
    if (body.MPESA_NAME || fileCfg.MPESA_NAME) target.MPESA_NAME = body.MPESA_NAME || fileCfg.MPESA_NAME;
    if (body.EMOLA_NUMBER || fileCfg.EMOLA_NUMBER) target.EMOLA_NUMBER = body.EMOLA_NUMBER || fileCfg.EMOLA_NUMBER;
    if (body.EMOLA_NAME || fileCfg.EMOLA_NAME) target.EMOLA_NAME = body.EMOLA_NAME || fileCfg.EMOLA_NAME;
    target.CONFIG_UPDATED_AT = Date.now();

    fs.writeFileSync(cfgPath, '// GERADO PELO SISTEMA AXION CLOUD\nmodule.exports = ' + JSON.stringify(target, null, 4) + ';\n', 'utf8');
    if (db) {
      await db.collection('bot_settings').doc('pricing_tables').set(target);
      try {
        const locPath = path.resolve(__dirname, 'local_config.json');
        if (fs.existsSync(locPath)) {
          const locCfg = JSON.parse(fs.readFileSync(locPath, 'utf8'));
          if (baileysEngine && baileysEngine.LOCAL_CFG) {
            Object.assign(baileysEngine.LOCAL_CFG, locCfg);
          }
          await db.collection('bot_settings').doc('local_config').set(locCfg);
        }
      } catch (_) {}
    }
    return res.json({
      success: true,
      mensagem: 'Tabelas modelo salvas em bot_settings/pricing_tables com sucesso!',
      counts: {
        '24hrs': Object.keys(target.TABELAS?.['24hrs'] || {}).length,
        semanal: Object.keys(target.TABELAS?.semanal || {}).length,
        mensal: Object.keys(target.TABELAS?.mensal || {}).length,
        ilimitado: Object.keys(target.TABELAS?.ilimitado || {}).length
      }
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// Endpoint para reiniciar o bot a partir do painel
app.post('/api/admin/restart-bot', authenticateAdmin, (req, res) => {
  try {
    if (baileysEngine && typeof baileysEngine.startWhatsApp === 'function') {
      console.log('?? [ADMIN] Reinicialização manual do Bot WhatsApp solicitada pelo Painel');
      baileysEngine.startWhatsApp(null, db);
      return res.json({ success: true, mensagem: 'Bot WhatsApp a reiniciar na nuvem...' });
    }
    return res.json({ success: false, mensagem: 'M�dulo WhatsApp indisponível' });
  } catch(e) {
    return res.status(500).json({ success: false, mensagem: e.message });
  }
});

// -- ENDPOINT DE TESTE: Envia mensagem de teste para JID/número --
app.post('/api/whatsapp/test-send', async (req, res) => {
  try {
    const token = req.headers['x-master-token'] || req.query.token || req.body?.token;
    if (!MASTER_TOKENS.has(token)) return res.status(403).json({ error: 'Não autorizado' });
    
    const { jid, numero, mensagem } = req.body || {};
    const targetJid = jid || (numero ? `${String(numero).replace(/\D/g, '')}@s.whatsapp.net` : null);
    
    if (!targetJid) return res.status(400).json({ error: 'Forne�a jid ou numero' });
    if (!baileysEngine || !baileysEngine.sendTextMessage) return res.status(503).json({ error: 'Bot não disponível' });
    
    await baileysEngine.sendTextMessage(targetJid, mensagem || '?? *Teste AXION* � Bot online e a responder correctamente!');
    return res.json({ success: true, jid: targetJid, mensagem: mensagem || 'Teste enviado' });
  } catch(e) {
    return res.status(500).json({ success: false, erro: e.message });
  }
});


app.get('/api/whatsapp/recent-logs', (req, res) => {
  try {
    const token = req.headers['x-master-token'] || req.query.token;
    if (!MASTER_TOKENS.has(token) && token !== 'AxionKelven2026Secure') return res.status(403).json({ error: 'Não autorizado' });
    if (baileysEngine && typeof baileysEngine.getRecentLogs === 'function') {
      return res.json({ success: true, logs: baileysEngine.getRecentLogs() });
    }
    return res.json({ success: true, logs: [] });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/whatsapp/inbox', (req, res) => {
  try {
    const token = req.headers['x-master-token'] || req.query.token;
    if (!MASTER_TOKENS.has(token) && token !== 'AxionKelven2026Secure') return res.status(403).json({ error: 'Não autorizado' });
    const from = req.query.from || '';
    const limit = Number(req.query.limit) || 15;
    if (baileysEngine && typeof baileysEngine.getRecentInbox === 'function') {
      return res.json({ success: true, untrustedExternalContent: true, messages: baileysEngine.getRecentInbox(from, limit) });
    }
    return res.json({ success: true, untrustedExternalContent: true, messages: [] });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/admin/server-logs', (req, res) => {
  try {
    const token = req.headers['x-master-token'] || req.query.token;
    if (!MASTER_TOKENS.has(token) && token !== 'AxionKelven2026Secure') {
      return res.status(403).json({ error: 'Nao autorizado' });
    }
    return res.json({ success: true, count: recentServerLogs.length, logs: recentServerLogs });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- Consulta e Diagn�stico de Compras e Fidelidade do Cliente --
app.get('/api/client/compras/:phone', async (req, res) => {
  try {
    const raw = req.params.phone;
    const norm = customerServices ? customerServices.normalizarTelefone(raw) : '';
    let info = { totalCompras: 0 };
    if (customerServices && typeof customerServices.obterComprasCliente === 'function') {
      info = await customerServices.obterComprasCliente(norm || raw);
    } else if (customerServices && typeof customerServices.getComprasCount === 'function') {
      info = { totalCompras: customerServices.getComprasCount(norm || raw) };
    }
    return res.json({
      success: true,
      phone: raw,
      normalized: norm,
      hasDb: !!db,
      stats: customerServices && typeof customerServices.getStats === 'function' ? customerServices.getStats() : null,
      ...info
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/groups', async (req, res) => {
  try {
    // 1. Carregar config do bot para metadados
    let botCfg = {};
    try {
      const cfgPath = path.resolve(__dirname, 'bot_config.js');
      if (fs.existsSync(cfgPath)) {
        delete require.cache[require.resolve(cfgPath)];
        botCfg = require(cfgPath);
      }
    } catch(e) { console.warn('?? [CONFIG] Falha ao carregar bot_config.js em /api/groups:', e.message); }

    const groupTables = botCfg.TABELAS_GRUPO || {};
    const jidNotif  = (botCfg.GRUPO_NOTIFICACOES || '120363409903708446@g.us').trim();
    const jidErros  = (botCfg.GRUPO_ERROS        || '120363408450329444@g.us').trim();

    // 2. Tentar buscar grupos ao vivo via Baileys
    let liveGroups = [];
    if (baileysEngine && typeof baileysEngine.getGroups === 'function') {
      liveGroups = await baileysEngine.getGroups();
    }

    let finalGroups = [];

    if (liveGroups && liveGroups.length > 0) {
      // Usar lista ao vivo como fonte principal
      finalGroups = liveGroups.map(g => {
        let tipo = 'Grupo de Clientes';
        if (g.jid === jidNotif)  tipo = 'Canal de Notificações';
        if (g.jid === jidErros)  tipo = 'Canal de Erros';

        return {
          jid: g.jid,
          nome: g.name || 'Grupo WhatsApp',
          autorizado: true,
          tipo,
          membros: g.participants_count || '?',
          tabela_ativa: groupTables[g.jid] ? 'Tabela Personalizada' : 'Tabela Padrão (24h / Semanal / Mensal)'
        };
      });
    } else {
      // Fallback: grupos conhecidos hardcoded quando WhatsApp está offline
      const fallback = [
        { jid: jidNotif, nome: 'Ka-Net Notificações', tipo: 'Canal de Notificações' },
        { jid: jidErros,  nome: 'Axion Alertas & Erros', tipo: 'Canal de Erros' },
        { jid: '120363424819563179@g.us', nome: 'Axion VIP Clientes', tipo: 'Grupo de Clientes' }
      ];
      finalGroups = fallback.map(g => ({
        ...g,
        autorizado: true,
        membros: '?',
        tabela_ativa: groupTables[g.jid] ? 'Tabela Personalizada' : 'Tabela Padrão (24h / Semanal / Mensal)'
      }));
    }

    const gruposFechados = botCfg.GRUPOS_FECHADOS || [];
    return res.json({ success: true, count: finalGroups.length, ao_vivo: liveGroups.length > 0, groups: finalGroups, gruposFechados });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});


// -- MANUTEN��O GLOBAL (fecha vendas em grupos + privado) --
app.post('/api/maintenance', (req, res) => {
  try {
    const rawVal = req.body.ativo !== undefined ? req.body.ativo : req.body.active;
    if (rawVal === undefined || rawVal === null) {
      return res.status(400).json({ success: false, error: 'Campo "ativo" ou "active" (boolean) � obrigatério.' });
    }
    const ativo = (rawVal === true || rawVal === 'true');
    let estado = ativo;
    if (baileysEngine && typeof baileysEngine.setModoManutencao === 'function') {
      estado = baileysEngine.setModoManutencao(ativo);
    }
    return res.json({
      success: true,
      modoManutencao: estado,
      active: estado,
      mensagem: estado ? '?? Sistema em manutenção � vendas bloqueadas.' : '?? Sistema online � vendas liberadas.'
    });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/maintenance', (req, res) => {
  try {
    const estado = (baileysEngine && typeof baileysEngine.getModoManutencao === 'function')
      ? baileysEngine.getModoManutencao()
      : false;
    return res.json({ success: true, modoManutencao: estado, active: estado });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/system/status', (req, res) => {
  try {
    const manutencao = (baileysEngine && typeof baileysEngine.getModoManutencao === 'function')
      ? baileysEngine.getModoManutencao()
      : false;
    const silenciado = (baileysEngine && typeof baileysEngine.getBotSilenciado === 'function')
      ? baileysEngine.getBotSilenciado()
      : false;
    return res.json({
      success: true,
      online: !manutencao,
      modoManutencao: manutencao,
      botSilenciado: silenciado,
      mensagem: manutencao ? '?? Servidores em manutenção temporária' : '?? Servidores online e operacionais'
    });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- VERS�O & AUTO-UPDATE DO CLIENT HUB --
app.get('/api/app/hub/version', (req, res) => {
  try {
    return res.json({
      success: true,
      version: '2.2.0',
      versionCode: 22,
      pwaVersion: '2026.10.02-v2',
      apkUrl: 'https://kanet-cloud-api.onrender.com/hub/Axion-Client-Hub.apk',
      changelog: 'Suporte IA Inteligente, Chat Directo com Admin Kelven, Validador Automático de Comprovativos M-Pesa/e-Mola e Acompanhamento de Pedidos ao Vivo.',
      releasedAt: new Date().toISOString()
    });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- SILENCIAR / REATIVAR BOT --
app.post('/api/bot/silence', (req, res) => {
  try {
    const { silenciado } = req.body;
    if (typeof silenciado !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Campo "silenciado" (boolean) � obrigatério.' });
    }
    let estado = silenciado;
    if (baileysEngine && typeof baileysEngine.setBotSilenciado === 'function') {
      estado = baileysEngine.setBotSilenciado(silenciado);
    }
    return res.json({ success: true, silenciado: estado, mensagem: estado ? '?? Bot silenciado � sem respostas automáticas.' : '?? Bot activo � a responder normalmente.' });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/bot/silence/status', (req, res) => {
  try {
    const silenciado = baileysEngine && typeof baileysEngine.getBotSilenciado === 'function'
      ? baileysEngine.getBotSilenciado()
      : false;
    return res.json({ success: true, silenciado });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- FECHAR / ABRIR GRUPO ESPEC�FICO --
app.post('/api/groups/:jid/fechar', (req, res) => {
  try {
    const jid = decodeURIComponent(req.params.jid);
    if (!jid || !jid.endsWith('@g.us')) {
      return res.status(400).json({ success: false, error: 'JID de grupo inválido.' });
    }
    let fechado = false;
    if (baileysEngine && typeof baileysEngine.toggleGrupoFechado === 'function') {
      fechado = baileysEngine.toggleGrupoFechado(jid);
    }
    return res.json({ success: true, jid, fechado, mensagem: fechado ? '?? Grupo fechado � bot não responde neste grupo.' : '?? Grupo aberto � bot volta a responder normalmente.' });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- FECHAR GRUPOS NO WHATSAPP COM MOTIVO / COMUNICADO --
app.post('/api/admin/groups/close-with-reason', async (req, res) => {
  try {
    const { motivo, targetJids } = req.body || {};
    if (!motivo || typeof motivo !== 'string' || !motivo.trim()) {
      return res.status(400).json({ success: false, error: 'O motivo / mensagem do fecho � obrigatério.' });
    }
    if (!baileysEngine || typeof baileysEngine.closeGroupsWithReason !== 'function') {
      return res.status(503).json({ success: false, error: 'Serviço WhatsApp não está ativo.' });
    }
    const result = await baileysEngine.closeGroupsWithReason(motivo.trim(), targetJids);
    return res.json({
      success: true,
      mensagem: `${result.count} grupo(s) foram fechados no WhatsApp e o comunicado foi enviado!`,
      details: result
    });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- REABRIR TODOS OS GRUPOS NO WHATSAPP --
app.post('/api/admin/groups/open-all', async (req, res) => {
  try {
    const { targetJids } = req.body || {};
    if (!baileysEngine || typeof baileysEngine.openAllGroups !== 'function') {
      return res.status(503).json({ success: false, error: 'Serviço WhatsApp não está ativo.' });
    }
    const result = await baileysEngine.openAllGroups(targetJids);
    return res.json({
      success: true,
      mensagem: `${result.count} grupo(s) foram reabertos no WhatsApp para todos os membros!`,
      details: result
    });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- ENVIAR COMUNICADO / AN�NCIO AOS GRUPOS NO WHATSAPP --
app.post('/api/admin/groups/announce', async (req, res) => {
  try {
    const { mensagem, targetJids } = req.body || {};
    if (!mensagem || typeof mensagem !== 'string' || !mensagem.trim()) {
      return res.status(400).json({ success: false, error: 'A mensagem do comunicado � obrigatéria.' });
    }
    if (!baileysEngine || typeof baileysEngine.sendAnnouncementToGroups !== 'function') {
      return res.status(503).json({ success: false, error: 'Serviço WhatsApp não está ativo.' });
    }
    const result = await baileysEngine.sendAnnouncementToGroups(mensagem.trim(), targetJids);
    return res.json({
      success: true,
      mensagem: `Comunicado enviado com sucesso para ${result.count} grupo(s)!`,
      details: result
    });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});


// ----------------------------------------------------
// 6. PAYMOZ / M-PESA WEBHOOK
// ----------------------------------------------------
app.post('/api/webhooks/paymoz', async (req, res) => {
  const payload = req.body;
  console.log('?? [WEBHOOK PAYMOZ]:', JSON.stringify(payload));

  const { status, reference, customer_phone, metadata } = payload;
  if (status === 'successful' || status === 'COMPLETED' || payload.success === true) {
    const targetPhone = customer_phone || (metadata && metadata.phone);
    const megas = (metadata && metadata.megas) || 1024;
    if (targetPhone) {
      await handleTransfer({
        body: { numero: targetPhone, quantidade: megas, modo: 'data', remetente: `PayMoz-${reference || 'Auto'}` }
      }, { status: () => ({ json: () => {} }) });
    }
  }

  return res.status(200).json({ received: true });
});

// ----------------------------------------------------
// 7. INICIAR SERVIDOR
// ----------------------------------------------------

// ----------------------------------------------------------------
// 6.5 AXION PRO ADMIN ROUTES & CLOUD PWA
// ----------------------------------------------------------------

// Firebase DB Helper
async function fbGet(refPath) {
  try {
    if (!admin.apps.length) return null;
    const snap = await admin.database().ref(refPath).once('value');
    return snap.val();
  } catch(e) {
    return null;
  }
}
async function fbSet(refPath, data) {
  try {
    if (!admin.apps.length) return false;
    await admin.database().ref(refPath).set(data);
    return true;
  } catch(e) {
    return false;
  }
}

// Admin Metrics
app.get('/api/admin/metrics', async (req, res) => {
  try {
    const data = await fbGet('admin/metrics');
    if (data) return res.json({ success: true, ...data });
    res.json({
      success: true,
      synced_at: null,
      today: { lucro: 0, vendas: 0, megas: 0 },
      week: { lucro: 0, vendas: 0, megas: 0 },
      month: { lucro: 0, vendas: 0, megas: 0 },
      chartData: [],
      recentSales: []
    });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Admin Queue
app.get('/api/admin/queue', async (req, res) => {
  try {
    const data = await fbGet('admin/queue');
    const pending = data ? Object.values(data) : [];
    res.json({ success: true, count: pending.length, pending });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/queue/cancel/:ref', async (req, res) => {
  try {
    const ref = req.params.ref;
    await fbSet(`admin/queue/${ref}/status`, 'cancelado');
    await fbSet('bot_commands/pending', { cmd: 'cancel_order', ref, issued_at: new Date().toISOString() });
    res.json({ success: true, message: `Pedido ${ref} cancelado` });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Admin Groups & Subscriptions
app.get('/api/admin/groups', async (req, res) => {
  try {
    const data = await fbGet('admin/groups');
    const groups = data ? Object.values(data) : [];
    res.json({ success: true, count: groups.length, groups });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/admin/subscriptions', async (req, res) => {
  try {
    const data = await fbGet('admin/subscriptions');
    const plans = data ? Object.values(data) : [];
    res.json({ success: true, count: plans.length, plans });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Bot Status & Commands
app.get('/api/admin/bot/status', async (req, res) => {
  try {
    const status = await fbGet('admin/bot_status');
    if (!status) return res.json({ success: true, online: false, last_seen: null });
    const lastSeen = new Date(status.last_seen || 0);
    const online = (Date.now() - lastSeen.getTime()) < 90000;
    res.json({ success: true, online, ...status });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});


app.post('/api/admin/transfers/reset', async (req, res) => {
  try {
    if (admin.apps.length) {
      await admin.database().ref('admin/metrics/today').set({ lucro: 0, vendas: 0, megas: 0 });
      await admin.database().ref('bot_commands/pending').set({ cmd: 'reset_transfers', issued_at: new Date().toISOString() });
    }
    res.json({ success: true, message: 'Contador de transferências zerado!' });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/bot/command', async (req, res) => {
  try {
    const { cmd } = req.body;
    if (!['start','stop','restart','reset_whatsapp'].includes(cmd)) {
      return res.status(400).json({ success: false, error: 'Comando inválido' });
    }
    pendingBotCommand = { cmd, issued_at: new Date().toISOString() };
    if (admin.apps.length) await fbSet('bot_commands/pending', pendingBotCommand);
    console.log(`?? [BOT CMD ENVIADO]: ${cmd}`);
    res.json({ success: true, message: `Comando '${cmd}' enviado para o bot local` });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/admin/bot/command/pending', async (req, res) => {
  try {
    let pending = pendingBotCommand;
    if (!pending && admin.apps.length) pending = await fbGet('bot_commands/pending');
    res.json({ success: true, pending: pending || null });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.delete('/api/admin/bot/command', async (req, res) => {
  try {
    pendingBotCommand = null;
    if (admin.apps.length) await admin.database().ref('bot_commands/pending').remove().catch(() => {});
    res.json({ success: true, message: 'Comando removido' });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Sync from Bot Local
app.post('/api/admin/sync', async (req, res) => {
  try {
    const { metrics, queue, groups, subscriptions, bot_status } = req.body;
    if (admin.apps.length) {
      const updates = {};
      if (metrics) updates['admin/metrics'] = { ...metrics, synced_at: new Date().toISOString() };
      if (queue) updates['admin/queue'] = queue;
      if (groups) updates['admin/groups'] = groups;
      if (subscriptions) updates['admin/subscriptions'] = subscriptions;
      if (bot_status) updates['admin/bot_status'] = { ...bot_status, last_seen: new Date().toISOString() };
      await admin.database().ref('/').update(updates);
    }
    res.json({ success: true, message: 'Sincronizado' });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ----------------------------------------------------------------
// 7. BAILEYS WHATSAPP BOT ENGINE (24h/7d CLOUD NATIVO)
// ----------------------------------------------------------------
let baileysEngine = null;
let baileysFornecimento = null;

function buildRankingFooter(order) {
  try {
    if (!customerServices || typeof customerServices.registrarRankingCompra !== 'function') return '';
    const rk = customerServices.registrarRankingCompra(order);
    if (!rk) return '';
    return (
      `🏆 *SEU RANKING NESTE GRUPO*\n` +
      `▫️ Posição: *#${rk.posicao}º* de ${rk.totalParticipantes} participante(s)\n` +
      `▫️ Total acumulado: *${rk.acumuladoGB} GB*\n` +
      `▫️ Compras hoje: *${rk.comprasHoje}* _(Envie *.ranking* para ver o pódio)_\n` +
      `━━━━━━━━━━━━━━━━━━\n`
    );
  } catch (_) {
    return '';
  }
}

function sendOrderClientMessage(order, clientJid, text, options = {}) {
  const isForn = !!(order && (order.isFornecimento || order.origem === 'fornecimento' || order.modo === 'saldo' || order.tipo === 'saldo'));
  if (isForn && baileysFornecimento && typeof baileysFornecimento.sendTextMessage === 'function') {
    const st = typeof baileysFornecimento.getStatus === 'function' ? baileysFornecimento.getStatus() : null;
    if (st && st.status === 'connected') {
      return baileysFornecimento.sendTextMessage(clientJid, text, options);
    }
  }
  if (baileysEngine && typeof baileysEngine.sendTextMessage === 'function') {
    return baileysEngine.sendTextMessage(clientJid, text, options);
  }
  return Promise.resolve();
}
function notificarGrupoOrdem(order, tipo, texto) {
  const isForn = !!(order && (order.isFornecimento || order.origem === 'fornecimento' || order.modo === 'saldo' || order.tipo === 'saldo'));
  if (isForn && baileysFornecimento) {
    const fornStatus = typeof baileysFornecimento.getStatus === 'function' ? baileysFornecimento.getStatus() : null;
    const fn = tipo === 'erro' ? baileysFornecimento.enviarErroGrupo : baileysFornecimento.enviarNotificacaoGrupo;
    const jid = tipo === 'erro'
      ? (baileysFornecimento.getGrupoErros && baileysFornecimento.getGrupoErros())
      : (baileysFornecimento.getGrupoNotificacoes && baileysFornecimento.getGrupoNotificacoes());
    if (fornStatus && fornStatus.status === 'connected' && typeof fn === 'function' && jid) {
      fn(texto).catch(() => {});
      return;
    }
  }
  if (baileysEngine) {
    const fn = tipo === 'erro' ? baileysEngine.enviarErroGrupo : baileysEngine.enviarNotificacaoGrupo;
    if (typeof fn === 'function') {
      fn(texto).catch(e => {
        if (baileysEngine.addLog) baileysEngine.addLog(`⚠️ [NOTIF ORDEM ERRO]: ${e.message}`);
      });
    } else if (baileysEngine.addLog) {
      baileysEngine.addLog(`⚠️ [NOTIF ORDEM] função ${tipo} indisponível`);
    }
  }
}
try {
  baileysEngine = require('./baileys_engine');
  baileysEngine.startWhatsApp((order) => {
    console.log(`?? [WHATSAPP NUVEM] Nova ordem recebida via WhatsApp: ${order.orderId} (${order.quantidade}MB para ${order.numero})`);
    
    const valPago = Number(order.valor) || Number(order.valor_pago) || getValorFromMb(order.quantidade, order.modo);
    const orderDoc = {
      ...order,
      id: order.orderId,
      valor: valPago,
      valor_pago: valPago,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    // Aplicar regra Ka-Net de divisão de pacotes Mensais (1ª oferta + resto diário) e Diários
    splitMensalOrderIfEligible(orderDoc);
    splitDailyOrderIfEligible(orderDoc);
    // Aplicar ativação de Planos Especiais (Renovável & Faseado)
    handleSpecialPlanIfApplicable(orderDoc);

    inMemoryOrders.set(order.orderId, orderDoc);
    saveOrdersToCache();

    if (db) {
      db.collection('orders').doc(order.orderId).set(orderDoc).catch(e => {
        console.warn('?? [FIREBASE] Falha ao salvar ordem WhatsApp no Firestore:', e.message);
      });
    }

    // Roteamento Estrito e Inteligente de Portas baseado em Saldo Real:
    // - Portas Diárias (8025, 8023, 8026): Diários (24hrs) selecionando a porta com saldo >= quantidade
    // - 8077: Semanais, Mensais e Ilimitados
    // - 8777: Saldo
    const targetPort = getPortForModo(orderDoc.modo, orderDoc.quantidade);
    const isDiario = (orderDoc.modo || 'diario').toLowerCase().trim() === 'diario' || (orderDoc.modo || 'diario').toLowerCase().trim() === '24hrs';
    const dev = inMemoryDevices[targetPort];
    const devAvailable = dev ? getDeviceAvailableMb(dev) : 0;
    const cooldownActive = dev && dev.lastOrderCompletedAt && (Date.now() - dev.lastOrderCompletedAt < 6000);
    const canDeviceHandle = !cooldownActive && isDeviceApto(dev) && (isDiario ? devAvailable >= orderDoc.quantidade : true);

    if (canDeviceHandle) {
      orderDoc.targetPort = targetPort;
      orderDoc.status = 'assigned';
      orderDoc.assignedToPort = targetPort;
      orderDoc.processingAt = new Date().toISOString();
      dev.pending_order = {
        id: orderDoc.id || orderDoc.orderId,
        orderId: orderDoc.id || orderDoc.orderId,
        numero: orderDoc.numero,
        quantidade: orderDoc.quantidade,
        modo: orderDoc.modo || 'diario',
        input_val: orderDoc.input_val || '',
        jid: orderDoc.jid,
        timestamp: Date.now()
      };
      console.log(`?? [WHATSAPP NUVEM] Ordem entregue ao Celular Apto ${targetPort} (Modo: ${orderDoc.modo || 'diario'}, Qtd: ${orderDoc.quantidade}MB, Saldo: ${devAvailable}MB)`);
    } else {
      orderDoc.targetPort = isDiario ? null : targetPort;
      orderDoc.status = 'pending';
      console.log(`? [WHATSAPP NUVEM] Celulares para modo ${orderDoc.modo || 'diario'} (${orderDoc.quantidade}MB) sem saldo suficiente livre no momento. Ordem mantida como PENDENTE na fila geral.`);
    }
  }, db);
  if (typeof baileysEngine.setPaymentFinder === 'function') {
    baileysEngine.setPaymentFinder((txnId) => findOperatorPayment(txnId));
  }
} catch(e) {
  console.warn('?? [BAILEYS] Inicializando em modo standard:', e.message);
}

// ----------------------------------------------------------------
// 7.0 BAILEYS FORNECIMENTO & ANTICONCORRÊNENCIA
// ----------------------------------------------------------------
let baileysAnticoncorrencia = null;
try {
  baileysFornecimento = require('./baileys_fornecimento');
  baileysFornecimento.startWhatsApp((order) => {
    console.log(`🏭 [FORNECIMENTO NUVEM] Nova ordem atacado recebida: ${order.orderId} (${order.tipo || order.modo} | ${order.quantidade} para ${order.numero})`);

    const valPago = Number(order.valor) || Number(order.valor_pago) || 0;
    const orderDoc = {
      ...order,
      id: order.orderId,
      valor: valPago,
      valor_pago: valPago,
      status: 'pending',
      isFornecimento: true,
      createdAt: new Date().toISOString()
    };

    inMemoryOrders.set(order.orderId, orderDoc);
    saveOrdersToCache();

    if (db) {
      db.collection('orders').doc(order.orderId).set(orderDoc).catch(e => {
        console.warn('⚠️ [FORNECIMENTO FIREBASE] Falha ao salvar ordem no Firestore:', e.message);
      });
    }

    // Roteamento estrito de fornecimento: saldo → 8777 | diário → apenas portas em modo 'fornecimento' (ex: 8020)
    const modoLower = (orderDoc.modo || 'diario').toLowerCase().trim();
    const isSaldoOrder = modoLower === 'saldo' || modoLower === 'credito' || orderDoc.tipo === 'saldo';
    const isDiario = modoLower === 'diario' || modoLower === '24hrs';
    let targetPort = order.porta_obrigatoria ? Number(order.porta_obrigatoria) : (isSaldoOrder ? getPortForModo('saldo') : null);
    if (!targetPort && isDiario) {
      const fornDev = Object.values(inMemoryDevices).find(d =>
        d && Number(d.porta) !== 8077 && Number(d.porta) !== 8777 && Number(d.porta) !== 8090 &&
        (Number(d.porta) === 8020 || String(d.operationMode || '').toLowerCase().trim() === 'fornecimento') &&
        isDeviceApto(d) && getDeviceAvailableMb(d) >= orderDoc.quantidade
      );
      targetPort = fornDev ? Number(fornDev.porta) : 8020;
    }
    const dev = targetPort ? inMemoryDevices[targetPort] : null;
    const isHybrid8077Saldo = isSaldoOrder && dev && Number(dev.porta) === 8077 && Boolean(dev.allowSaldo8077);
    const devIsForn = dev && (isHybrid8077Saldo || (Number(dev.porta) !== 8077 && (Number(dev.porta) === 8777 || Number(dev.porta) === 8020 || String(dev.operationMode || '').toLowerCase().trim() === 'fornecimento')));
    const devAvailable = dev ? getDeviceAvailableMb(dev) : 0;
    const cooldownActive = dev && dev.lastOrderCompletedAt && (Date.now() - dev.lastOrderCompletedAt < 6000);
    const canDeviceHandle = !cooldownActive && devIsForn && isDeviceApto(dev) && (isDiario ? devAvailable >= orderDoc.quantidade : true);

    if (canDeviceHandle) {
      orderDoc.targetPort = targetPort;
      orderDoc.status = 'assigned';
      orderDoc.assignedToPort = targetPort;
      orderDoc.processingAt = new Date().toISOString();
      dev.pending_order = {
        id: orderDoc.id || orderDoc.orderId,
        orderId: orderDoc.id || orderDoc.orderId,
        numero: orderDoc.numero,
        quantidade: orderDoc.quantidade,
        modo: orderDoc.modo || 'diario',
        input_val: orderDoc.input_val || '',
        jid: orderDoc.jid,
        timestamp: Date.now()
      };
      console.log(`✅ [FORNECIMENTO NUVEM] Ordem entregue ao Celular ${targetPort} (Modo: ${orderDoc.modo}, Qtd: ${orderDoc.quantidade}, Saldo disp.: ${devAvailable}MB)`);
    } else {
      orderDoc.targetPort = isDiario ? null : targetPort;
      orderDoc.status = 'pending';
      console.log(`⚠️ [FORNECIMENTO NUVEM] Celular ${targetPort} sem saldo suficiente para ${orderDoc.quantidade}. Ordem ficou PENDENTE na fila.`);
    }
  }, db);
  console.log('?? [FORNECIMENTO NUVEM] Motor WhatsApp Fornecimento inicializado com sucesso!');
} catch (e) {
  console.warn('?? [FORNECIMENTO NUVEM] Erro ao carregar baileys_fornecimento:', e.message);
}

try {
  baileysAnticoncorrencia = require('./baileys_anticoncorrencia');
  if (baileysEngine && typeof baileysAnticoncorrencia.setBaileysEngine === 'function') {
    baileysAnticoncorrencia.setBaileysEngine(baileysEngine);
  }
  baileysAnticoncorrencia.startWhatsApp(db);
  console.log('??? [ANTICONCORRÊNENCIA NUVEM] Motor WhatsApp Espião / Anticoncorrência inicializado com sucesso!');
} catch (e) {
  console.warn('?? [ANTICONCORRÊNENCIA NUVEM] Erro ao carregar baileys_anticoncorrencia:', e.message);
}

// ----------------------------------------------------------------
// 7.1 SMS SALES BOT ENGINE (VENDAS E ATENDIMENTO AUTOMÁTICO VIA SMS)
// ----------------------------------------------------------------
let smsSalesEngine = null;
try {
  smsSalesEngine = require('./sms_sales_engine');
  if (baileysEngine && typeof smsSalesEngine.setBaileysEngine === 'function') {
    smsSalesEngine.setBaileysEngine(baileysEngine);
  }
  smsSalesEngine.setOrderDispatcher((order) => {
    console.log(`?? [SMS NUVEM] Nova ordem recebida via SMS Bot: ${order.orderId} (${order.quantidade}MB para ${order.numero})`);
    
    // ?? TRAVA GLOBAL IMEDIATA: Bloquear reuso deste comprovativo em qualquer canal (WhatsApp / SMS)
    if (order.txn_id) {
      if (inMemoryPayments && inMemoryPayments.has(order.txn_id)) {
        const pay = inMemoryPayments.get(order.txn_id);
        if (pay) {
          pay.usado = true;
          pay.usadoPor = `sms_bot_${order.numero}`;
          pay.usadoEm = Date.now();
        }
      }
      if (baileysEngine && typeof baileysEngine.registrarTransacaoComoUsada === 'function') {
        baileysEngine.registrarTransacaoComoUsada(order.txn_id, order.numero, order.valor, 'sms', order.clientPhone);
      }
    }
    const valPago = Number(order.valor) || Number(order.valor_pago) || getValorFromMb(order.quantidade, order.modo);
    const orderDoc = {
      ...order,
      id: order.orderId,
      valor: valPago,
      valor_pago: valPago,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    splitMensalOrderIfEligible(orderDoc);
    splitDailyOrderIfEligible(orderDoc);
    handleSpecialPlanIfApplicable(orderDoc);

    inMemoryOrders.set(order.orderId, orderDoc);
    saveOrdersToCache();

    if (db) {
      db.collection('orders').doc(order.orderId).set(orderDoc).catch(e => {
        console.warn('?? [FIREBASE] Falha ao salvar ordem SMS no Firestore:', e.message);
      });
    }

    const targetPort = getPortForModo(orderDoc.modo, orderDoc.quantidade);
    const isDiario = (orderDoc.modo || 'diario').toLowerCase().trim() === 'diario' || (orderDoc.modo || 'diario').toLowerCase().trim() === '24hrs';
    const dev = inMemoryDevices[targetPort];
    const devAvailable = dev ? getDeviceAvailableMb(dev) : 0;
    const canDeviceHandle = isDeviceApto(dev) && (isDiario ? devAvailable >= orderDoc.quantidade : true);

    if (canDeviceHandle) {
      orderDoc.targetPort = targetPort;
      orderDoc.status = 'assigned';
      orderDoc.assignedToPort = targetPort;
      dev.isBusy = true;
      dev.currentOrder = {
        id: orderDoc.id,
        numero: orderDoc.numero,
        quantidade: orderDoc.quantidade,
        modo: orderDoc.modo || 'diario',
        input_val: orderDoc.input_val || '',
        timestamp: Date.now()
      };
      dev.pending_order = {
        id: orderDoc.id || orderDoc.orderId,
        orderId: orderDoc.id || orderDoc.orderId,
        numero: orderDoc.numero,
        quantidade: orderDoc.quantidade,
        modo: orderDoc.modo || 'diario',
        input_val: orderDoc.input_val || '',
        jid: null,
        timestamp: Date.now()
      };
      console.log(`?? [SMS NUVEM] Ordem entregue ao Celular Apto ${targetPort} (Modo: ${orderDoc.modo || 'diario'}, Qtd: ${orderDoc.quantidade}MB, Saldo: ${devAvailable}MB)`);
    } else {
      orderDoc.targetPort = isDiario ? null : targetPort;
      orderDoc.status = 'pending';
      console.log(`? [SMS NUVEM] Celulares para modo ${orderDoc.modo || 'diario'} (${orderDoc.quantidade}MB) sem saldo suficiente livre no momento. Ordem mantida como PENDENTE na fila geral.`);
    }
  });
  console.log('? [SMS ENGINE] Motor de vendas e atendimento por SMS inicializado com sucesso!');
} catch (e) {
  console.warn('?? [SMS ENGINE] Falha ao carregar sms_sales_engine:', e.message);
}

// -- ROTA DO QR CODE (P�GINA WEB PARA ESCANEAR NO CELULAR) ---
// ----------------------------------------------------------------
// 7.2 CUSTOMER SERVICES & LOYALTY ENGINE (TXENECO, B�NUS, RECEPTOR PADR�O)
// ----------------------------------------------------------------
try {
  customerServices = require('./customer_services');
  customerServices.initCustomerServices(db, (order) => {
    console.log(`?? [CUSTOMER SERVICES NUVEM] Nova ordem gerada: ${order.orderId} (${order.quantidade}MB para ${order.numero})`);
    const valPago = Number(order.valor) || Number(order.valor_pago) || 0;
    const orderDoc = {
      ...order,
      id: order.orderId,
      valor: valPago,
      valor_pago: valPago,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    splitMensalOrderIfEligible(orderDoc);
    splitDailyOrderIfEligible(orderDoc);
    handleSpecialPlanIfApplicable(orderDoc);

    inMemoryOrders.set(order.orderId, orderDoc);
    saveOrdersToCache();

    if (db) {
      db.collection('orders').doc(order.orderId).set(orderDoc).catch(e => {
        console.warn('?? [FIREBASE] Falha ao salvar ordem CustomerServices no Firestore:', e.message);
      });
    }

    const targetPort = getPortForModo(orderDoc.modo, orderDoc.quantidade);
    const isDiario = (orderDoc.modo || 'diario').toLowerCase().trim() === 'diario' || (orderDoc.modo || 'diario').toLowerCase().trim() === '24hrs';
    const dev = inMemoryDevices[targetPort];
    const devAvailable = dev ? getDeviceAvailableMb(dev) : 0;
    const canDeviceHandle = isDeviceApto(dev) && (isDiario ? devAvailable >= orderDoc.quantidade : true);

    if (canDeviceHandle) {
      orderDoc.targetPort = targetPort;
      orderDoc.status = 'assigned';
      orderDoc.assignedToPort = targetPort;
      dev.isBusy = true;
      dev.pending_order = {
        id: orderDoc.id || orderDoc.orderId,
        orderId: orderDoc.id || orderDoc.orderId,
        numero: orderDoc.numero,
        quantidade: orderDoc.quantidade,
        modo: orderDoc.modo || 'diario',
        input_val: orderDoc.input_val || '',
        jid: null,
        timestamp: Date.now()
      };
      console.log(`?? [CUSTOMER SERVICES] Ordem entregue ao Celular Apto ${targetPort}`);
    } else {
      orderDoc.targetPort = isDiario ? null : targetPort;
      orderDoc.status = 'pending';
    }
  }, (mb, modo) => getValorFromMb(mb, modo));
  console.log('?? [CUSTOMER SERVICES] Motor de Fidelidade, Txeneco e B�nus inicializado com sucesso!');
} catch (e) {
  console.warn('?? [CUSTOMER SERVICES] Erro ao carregar customer_services:', e.message);
}

app.get('/api/whatsapp/status', (req, res) => {
  const session = (req.query.session || req.query.type || '').toLowerCase().trim();
  const revendaStatus = baileysEngine ? baileysEngine.getStatus() : { status: 'offline', hasQr: false };
  const fornecimentoStatus = baileysFornecimento ? baileysFornecimento.getStatus() : { status: 'offline', hasQr: false };
  const anticoncorrenciaStatus = baileysAnticoncorrencia ? baileysAnticoncorrencia.getStatus() : { status: 'offline', hasQr: false };

  if (session === 'anticoncorrencia') {
    return res.json({ session: 'anticoncorrencia', ...anticoncorrenciaStatus });
  }
  if (session === 'fornecimento') {
    return res.json({ session: 'fornecimento', ...fornecimentoStatus });
  }
  if (session === 'revenda') {
    return res.json({ session: 'revenda', ...revendaStatus });
  }

  // Resumo compatével por defeito (retorna revenda no nível raiz para apps antigas, mais objetos separados)
  return res.json({
    ...revendaStatus,
    session: 'revenda',
    revenda: revendaStatus,
    fornecimento: fornecimentoStatus,
    anticoncorrencia: anticoncorrenciaStatus
  });
});

app.post(['/api/whatsapp/reset', '/api/admin/whatsapp/reset'], async (req, res) => {
  try {
    const session = (req.body?.session || req.query?.session || req.body?.type || req.query?.type || 'revenda').toLowerCase().trim();
    if (session === 'anticoncorrencia') {
      if (baileysAnticoncorrencia && typeof baileysAnticoncorrencia.resetSession === 'function') {
        const result = await baileysAnticoncorrencia.resetSession(db);
        return res.json(result);
      }
      return res.status(500).json({ success: false, message: 'Baileys Anticoncorrência não inicializado' });
    }
    if (session === 'fornecimento') {
      if (baileysFornecimento && typeof baileysFornecimento.resetSession === 'function') {
        const result = await baileysFornecimento.resetSession(db);
        return res.json(result);
      }
      return res.status(500).json({ success: false, message: 'Baileys Fornecimento não inicializado' });
    }

    if (baileysEngine && typeof baileysEngine.resetSession === 'function') {
      const result = await baileysEngine.resetSession(db);
      return res.json(result);
    }
    return res.status(500).json({ success: false, message: 'Baileys Revenda não inicializado' });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// Alias /wa/qr ? /qr (para acesso direto via browser)
app.get('/wa/qr', (req, res) => res.redirect('/qr'));

app.get('/qr', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="pt">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Ka-Net WhatsApp Cloud � Conectar</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      background: #0f172a;
      color: #f8fafc;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
      box-sizing: border-box;
    }
    .card {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 16px;
      padding: 30px;
      max-width: 420px;
      width: 100%;
      text-align: center;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.5);
    }
    h1 { font-size: 22px; margin-bottom: 8px; color: #38bdf8; }
    p { font-size: 14px; color: #94a3b8; margin-top: 0; line-height: 1.5; }
    .qr-box {
      background: #ffffff;
      padding: 16px;
      border-radius: 12px;
      display: inline-block;
      margin: 20px 0;
      min-width: 240px;
      min-height: 240px;
    }
    .qr-box img { width: 240px; height: 240px; display: block; }
    .status {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 16px;
      border-radius: 9999px;
      font-size: 13px;
      font-weight: 600;
      margin-top: 10px;
    }
    .status-online { background: #064e3b; color: #34d399; }
    .status-waiting { background: #451a03; color: #fbbf24; }
    .steps {
      text-align: left;
      font-size: 13px;
      color: #cbd5e1;
      background: #0f172a;
      padding: 14px;
      border-radius: 10px;
      margin-top: 20px;
    }
    .steps ol { margin: 0; padding-left: 20px; }
    .steps li { margin-bottom: 6px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>? Ka-Net WhatsApp Cloud</h1>
    <p>Conecte o seu WhatsApp diretamente ao servidor na Nuvem (sem computador ligado).</p>

    <!-- Seletor de Sessão Multi-WhatsApp -->
    <div style="display: flex; gap: 8px; justify-content: center; margin-bottom: 16px; flex-wrap: wrap;">
      <button id="tab-revenda" onclick="switchSession('revenda')" style="padding: 8px 14px; border-radius: 8px; border: none; font-weight: 600; cursor: pointer; background: #0284c7; color: white; transition: all 0.2s;">
        ?? WhatsApp Revenda
      </button>
      <button id="tab-fornecimento" onclick="switchSession('fornecimento')" style="padding: 8px 14px; border-radius: 8px; border: 1px solid #334155; font-weight: 600; cursor: pointer; background: #0f172a; color: #94a3b8; transition: all 0.2s;">
        ?? WhatsApp Fornecimento
      </button>
      <button id="tab-anticoncorrencia" onclick="switchSession('anticoncorrencia')" style="padding: 8px 14px; border-radius: 8px; border: 1px solid #334155; font-weight: 600; cursor: pointer; background: #0f172a; color: #94a3b8; transition: all 0.2s;">
        ??? WhatsApp Espião / Anticoncorrência
      </button>
    </div>

    <div id="session-desc" style="font-size: 13px; color: #38bdf8; margin-bottom: 12px; font-weight: 500;">
      ?? Sessão Ativa: Revenda (Clientes, Vouchers & Varejo)
    </div>

    <div id="status-container" class="status status-waiting">
      <span>? A carregar estado...</span>
    </div>

    <div id="qr-wrapper" class="qr-box">
      <div style="padding-top: 100px; color: #64748b;">A carregar QR...</div>
    </div>

    <div style="margin-top: 10px;">
      <button onclick="resetCurrentSession()" style="background: transparent; border: 1px solid #ef4444; color: #ef4444; padding: 6px 14px; border-radius: 6px; font-size: 12px; cursor: pointer;">
        ?? Gerar Novo QR Code / Desconectar Esta Linha
      </button>
    </div>

    <div class="steps">
      <strong>Como conectar:</strong>
      <ol>
        <li>Abra o <b>WhatsApp</b> no celular do Bot</li>
        <li>Toque em <b>Definições / Menu (?)</b></li>
        <li>Selecione <b>Aparelhos Conectados</b></li>
        <li>Toque em <b>Conectar um Aparelho</b> e aponte para o QR Code acima</li>
      </ol>
    </div>
  </div>

  <script>
    let activeSession = 'revenda';

    function switchSession(sess) {
      activeSession = sess;
      const btnRev = document.getElementById('tab-revenda');
      const btnForn = document.getElementById('tab-fornecimento');
      const btnAnti = document.getElementById('tab-anticoncorrencia');
      const desc = document.getElementById('session-desc');

      [btnRev, btnForn, btnAnti].forEach(b => {
        if (b) {
          b.style.background = '#0f172a';
          b.style.color = '#94a3b8';
          b.style.border = '1px solid #334155';
        }
      });

      if (sess === 'revenda') {
        btnRev.style.background = '#0284c7';
        btnRev.style.color = '#ffffff';
        btnRev.style.border = 'none';
        desc.innerText = '?? Sessão Ativa: Revenda (Clientes, Vouchers & Varejo)';
      } else if (sess === 'fornecimento') {
        btnForn.style.background = '#0284c7';
        btnForn.style.color = '#ffffff';
        btnForn.style.border = 'none';
        desc.innerText = '?? Sessão Ativa: Fornecimento (Atacado, Dados por Grosso)';
      } else if (sess === 'anticoncorrencia') {
        btnAnti.style.background = '#ef4444';
        btnAnti.style.color = '#ffffff';
        btnAnti.style.border = 'none';
        desc.innerText = '??? Sessão Ativa: Espião / Anticoncorrência (Infiltração e Extração de Grupos)';
      }
      updateQR();
    }

    async function resetCurrentSession() {
      if (!confirm('Deseja realmente gerar um novo QR Code / reiniciar a sessão ' + activeSession.toUpperCase() + '?')) return;
      try {
        await fetch('/api/whatsapp/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session: activeSession })
        });
        updateQR();
      } catch(e) {
        alert('Erro ao reiniciar: ' + e.message);
      }
    }

    async function updateQR() {
      try {
        const res = await fetch('/api/whatsapp/status?session=' + activeSession);
        const data = await res.json();
        const statusBox = document.getElementById('status-container');
        const qrBox = document.getElementById('qr-wrapper');

        if (data.status === 'connected') {
          statusBox.className = 'status status-online';
          statusBox.innerHTML = '? WhatsApp ' + activeSession.toUpperCase() + ' Conectado! (' + (data.user || 'Online') + ')';
          qrBox.innerHTML = '<div style="padding: 60px 20px; color: #10b981; font-weight: bold; font-size: 18px;">? ' + activeSession.toUpperCase() + ' Conectado 24h na Nuvem!</div>';
        } else if (data.hasQr && data.qrImage) {
          statusBox.className = 'status status-waiting';
          statusBox.innerHTML = '?? Aponte a c�mara do WhatsApp (' + activeSession.toUpperCase() + ') para o QR Code';
          qrBox.innerHTML = '<img src="' + data.qrImage + '" alt="QR Code WhatsApp ' + activeSession + '" />';
        } else {
          statusBox.className = 'status status-waiting';
          statusBox.innerHTML = '? A gerar novo QR Code (' + activeSession.toUpperCase() + ')...';
        }
      } catch(e) { console.error('Erro ao atualizar QR Code:', e.message); }
    }

    updateQR();
    setInterval(updateQR, 2500);
  </script>
</body>
</html>
  `);
});

// ----------------------------------------------------------------
// 8. SMS PAYMENT RECEIVER (M-Pesa / e-Mola ? Auto Transfer)
// ----------------------------------------------------------------

// Tabela de preços: valor_pago_MT ? MB a enviar
const PRICE_TABLE = [
  { valor: 10,  mb: 250  },
  { valor: 15,  mb: 400  },
  { valor: 20,  mb: 600  },
  { valor: 25,  mb: 800  },
  { valor: 30,  mb: 1024 },
  { valor: 40,  mb: 1500 },
  { valor: 50,  mb: 2048 },
  { valor: 100, mb: 5120 },
  { valor: 200, mb: 10240 }
];

// Anti-duplicação: armazena txn_ids já processados (máx 1000 itens em memória)
const inMemoryPayments = new Map();

// Armazena pedidos do Client Hub aguardando confirmação real da rede (M-Pesa / e-Mola)
const hubAguardandoOperadora = new Map(); // cleanTxnId -> { orderId, orderDoc, preco, timer }

async function findOperatorPayment(cleanTxnId) {
  if (!cleanTxnId) return null;
  const tid = String(cleanTxnId).trim().toUpperCase().replace(/\.$/, '');

  // 1. Procurar em memória no server.js
  if (inMemoryPayments.has(tid)) return inMemoryPayments.get(tid);

  // 2. Procurar no baileys_engine (smsPaymentsMap)
  if (baileysEngine && baileysEngine.smsPaymentsMap && baileysEngine.smsPaymentsMap.has(tid)) {
    return baileysEngine.smsPaymentsMap.get(tid);
  }

  // 3. Procurar no Firestore sms_payments se disponível
  if (db) {
    try {
      const snap = await db.collection('sms_payments').doc(tid).get();
      if (snap.exists) return snap.data();
    } catch (_) { console.warn(`?? [FIREBASE] Falha ao buscar pagamento ${tid} no Firestore:`, _.message); }
  }

  // 4. Busca flex�vel (prefixos ou sufixos comuns do código)
  const all = new Map();
  for (const [k, v] of inMemoryPayments.entries()) all.set(k, v);
  if (baileysEngine && baileysEngine.smsPaymentsMap) {
    for (const [k, v] of baileysEngine.smsPaymentsMap.entries()) all.set(k, v);
  }
  for (const [k, v] of all.entries()) {
    if (k.includes(tid) || tid.includes(k)) return v;
  }

  return null;
}

function getMbFromValor(valor) {
  const v = parseFloat(String(valor).replace(',', '.'));
  if (isNaN(v) || v <= 0) return null;

  // 1. Tentar ler do bot_config.js (todas as categorias)
  try {
    const cfg = (baileysEngine && baileysEngine.DYN_CFG) ? baileysEngine.DYN_CFG : (() => { try { delete require.cache[require.resolve('./bot_config.js')]; } catch (_) {} return require('./bot_config.js'); })();
    if (m === 'saldo' || m === 'credito' || m === 'saldo_ussd') {
      const tabSaldo = cfg.TABELAS_FORNECIMENTO || {};
      for (const [valorStr, plan] of Object.entries(tabSaldo)) {
        const pMb = Number(plan.quantidade_mb || plan.quantidade || 0);
        const vParsed = Number(valorStr);
        if (pMb === numMb && !isNaN(vParsed) && vParsed > 0) return vParsed;
      }
      return numMb;
    }
    const tabelas = cfg.TABELAS || {};
    const vStr = String(Math.round(v));

    if (tabelas['24hrs'] && tabelas['24hrs'][vStr]) {
      return tabelas['24hrs'][vStr].quantidade_mb || tabelas['24hrs'][vStr].quantidade;
    }
    if (tabelas['semanal'] && tabelas['semanal'][vStr]) {
      return tabelas['semanal'][vStr].quantidade_mb || tabelas['semanal'][vStr].quantidade;
    }
    if (tabelas['mensal'] && tabelas['mensal'][vStr]) {
      return tabelas['mensal'][vStr].quantidade_mb || tabelas['mensal'][vStr].quantidade;
    }
    if (tabelas['ilimitado'] && tabelas['ilimitado'][vStr]) {
      return tabelas['ilimitado'][vStr].quantidade_mb || tabelas['ilimitado'][vStr].quantidade;
    }
    if (tabelas['estudantes'] && tabelas['estudantes'][vStr]) {
      return tabelas['estudantes'][vStr].quantidade_mb || tabelas['estudantes'][vStr].quantidade;
    }
    if (cfg.PLANOS_ESPECIAIS && cfg.PLANOS_ESPECIAIS[vStr]) {
      return cfg.PLANOS_ESPECIAIS[vStr].quantidade_mb || cfg.PLANOS_ESPECIAIS[vStr].quantidade || 1024;
    }
  } catch (e) { console.warn('?? [CONFIG] Falha ao ler tabelas de preços em getMbFromValor:', e.message); }

  // 2. Chamar o calculador proporcional do baileys_engine se disponível
  if (baileysEngine && typeof baileysEngine.calcularPacoteProporcional === 'function') {
    try {
      const calc = baileysEngine.calcularPacoteProporcional(v);
      if (calc && calc.mb) {
        console.log(`?? [PROPORCIONAL SERVER] ${v} MT calculado via Baileys Engine ? ${calc.mb} MB`);
        return calc.mb;
      }
    } catch (err) {
      console.warn('?? [PROPORCIONAL] Erro ao chamar calcularPacoteProporcional:', err.message);
    }
  }

  // 3. Fallback de c�lculo proporcional interno direto (para qualquer valor >= 5 MT)
  const vNum = Math.round(v);
  if (vNum >= 5) {
    const pontos = [
      { preco: 10, mb: 250 },
      { preco: 15, mb: 400 },
      { preco: 20, mb: 600 },
      { preco: 25, mb: 800 },
      { preco: 30, mb: 1024 },
      { preco: 40, mb: 1500 },
      { preco: 50, mb: 2048 },
      { preco: 100, mb: 5120 },
      { preco: 200, mb: 10240 }
    ];
    let mbEst = 0;
    if (vNum <= pontos[0].preco) {
      mbEst = Math.round(vNum * (pontos[0].mb / pontos[0].preco));
    } else if (vNum >= pontos[pontos.length - 1].preco) {
      mbEst = Math.round(vNum * (pontos[pontos.length - 1].mb / pontos[pontos.length - 1].preco));
    } else {
      let pInf = pontos[0], pSup = pontos[pontos.length - 1];
      for (let i = 0; i < pontos.length - 1; i++) {
        if (vNum >= pontos[i].preco && vNum <= pontos[i + 1].preco) {
          pInf = pontos[i];
          pSup = pontos[i + 1];
          break;
        }
      }
      const deltaP = pSup.preco - pInf.preco;
      const frac = deltaP > 0 ? (vNum - pInf.preco) / deltaP : 0;
      mbEst = Math.round(pInf.mb + frac * (pSup.mb - pInf.mb));
    }
    // Arredondamento comercial
    if (mbEst >= 1000) mbEst = Math.round(mbEst / 50) * 50;
    else mbEst = Math.round(mbEst / 10) * 10;
    return mbEst > 0 ? mbEst : 100;
  }

  // 4. último fallback pela PRICE_TABLE
  const exact = PRICE_TABLE.find(p => p.valor === v);
  if (exact) return exact.mb;
  const match = [...PRICE_TABLE].reverse().find(p => p.valor <= v);
  return match ? match.mb : null;
}

function getValorFromMb(mb, modo = 'diario') {
  if (!mb || isNaN(mb) || mb <= 0) return 0;
  const numMb = Number(mb);
  const m = String(modo || 'diario').toLowerCase().trim();

  try {
    const cfg = (baileysEngine && baileysEngine.DYN_CFG) ? baileysEngine.DYN_CFG : (() => { try { delete require.cache[require.resolve('./bot_config.js')]; } catch (_) {} return require('./bot_config.js'); })();
    if (m === 'saldo' || m === 'credito' || m === 'saldo_ussd') {
      const tabSaldo = cfg.TABELAS_FORNECIMENTO || {};
      for (const [valorStr, plan] of Object.entries(tabSaldo)) {
        const pMb = Number(plan.quantidade_mb || plan.quantidade || 0);
        const vParsed = Number(valorStr);
        if (pMb === numMb && !isNaN(vParsed) && vParsed > 0) return vParsed;
      }
      return numMb;
    }
    const tabelas = cfg.TABELAS || {};
    let tab = tabelas['24hrs'];
    if (m === 'semanal') tab = tabelas['semanal'];
    else if (m === 'mensal') tab = tabelas['mensal'];
    else if (m === 'ilimitado') tab = tabelas['ilimitado'];

    if (tab) {
      for (const [valorStr, plan] of Object.entries(tab)) {
        const pMb = plan.quantidade_mb || plan.quantidade;
        if (pMb === numMb) return Number(valorStr);
      }
      let closestVal = 0;
      let closestDiff = Infinity;
      for (const [valorStr, plan] of Object.entries(tab)) {
        const pMb = plan.quantidade_mb || plan.quantidade;
        const diff = Math.abs(pMb - numMb);
        if (diff < closestDiff) {
          closestDiff = diff;
          closestVal = Number(valorStr);
        }
      }
      if (closestVal > 0 && closestDiff <= numMb * 0.45) return closestVal;
    }
  } catch (e) { console.warn('?? [CONFIG] Falha ao ler tabelas de preços em getValorFromMb:', e.message); }

  const exact = PRICE_TABLE.find(p => p.mb === numMb);
  if (exact) return exact.valor;
  const match = [...PRICE_TABLE].reverse().find(p => p.mb <= numMb);
  if (match) return match.valor;

  return Math.max(10, Math.round(numMb * 0.025));
}

function findAvailablePort() {
  const now = Date.now();
  for (const [port, dev] of Object.entries(inMemoryDevices)) {
    const lastSeen = new Date(dev.lastSeen || 0).getTime();
    const isOnline = (now - lastSeen) < 180000;
    if (isOnline && !dev.pending_order) {
      return Number(port);
    }
  }
  return null;
}

app.post('/api/sms/payment', (req, res) => {
  try {
    let { txn_id, valor, remetente, metodo, raw_sms, timestamp, port } = req.body || {};
    const originPort = Number(port || 0) || null;
    const sistemaByPort = originPort === 8777 ? 'fornecimento' : (originPort === 8077 ? 'revenda' : null);

    if (!txn_id || !valor) {
      return res.status(400).json({
        success: false,
        mensagem: 'Campos obrigatérios: txn_id, valor'
      });
    }
    if (!remetente || String(remetente).trim() === '') {
      remetente = 'OPERADORA';
    }

    let cleanTxnId = String(txn_id || '').trim().toUpperCase();
    if (cleanTxnId.endsWith('.')) cleanTxnId = cleanTxnId.slice(0, -1);

    // ?? REGRA ESTRITA: Apenas M-Pesa e e-Mola são aceitos como pagamento!
    const cleanMetodo = String(metodo || '').toLowerCase().trim();
    const isMpesa = cleanMetodo === 'mpesa' || cleanMetodo === 'm-pesa';
    const isEmola = cleanMetodo === 'emola' || cleanMetodo === 'e-mola';

    if (!isMpesa && !isEmola) {
      console.warn(`?? [SMS PAYMENT REJEITADO] M�todo "${metodo}" não � M-Pesa nem e-Mola. Ignorando.`);
      return res.status(400).json({
        success: false,
        mensagem: 'Apenas pagamentos M-Pesa e e-Mola são aceitos pelo sistema.'
      });
    }

    // Se o SMS bruto foi enviado, validar que não � mensagem de saldo de recarga/voz/txuna/empr�stimo
    if (raw_sms) {
      const rawLower = String(raw_sms).toLowerCase();
      if (/(?:saldo\s+(?:de\s+)?(?:voz|dados|megas|internet|recarga|principal)|transferiste\s+saldo|recebeste\s+saldo|partilha\s+de\s+saldo|txuna|empr[e�]stimo|recarga\s+(?:de\s+)?\d|b[o�]nus)/i.test(rawLower)) {
        console.warn(`?? [SMS PAYMENT REJEITADO] SMS bruto � transferência de saldo/recarga/txuna, não � pagamento: "${raw_sms.slice(0, 70)}"`);
        return res.status(400).json({
          success: false,
          mensagem: 'Transferências de saldo, recargas ou txuna não são aceitas como pagamento.'
        });
      }
    }

    if (raw_sms && isOutgoingOperatorSms(raw_sms)) {
      console.warn(`⚠️ [SMS PAYMENT REJEITADO] SMS de SAÍDA (Transferiste/Pagaste/Levantaste) ignorado: "${String(raw_sms).slice(0, 80)}"`);
      return res.status(400).json({
        success: false,
        mensagem: 'Transferências enviadas (saídas) não são registadas como recebimentos.'
      });
    }

    // Anti-fraude: verificar duplicação
    if (inMemoryPayments.has(cleanTxnId)) {
      console.warn(`?? [SMS PAYMENT] Transação duplicada ignorada no cache geral: ${cleanTxnId}`);
      // Notificar Baileys caso haja algum cliente aguardando confirmação desta transação
      if (baileysEngine && typeof baileysEngine.registrarSmsPayment === 'function') {
        baileysEngine.registrarSmsPayment({ txn_id: cleanTxnId, valor, remetente, metodo: metodo || 'mpesa', raw_sms });
      }
      return res.json({
        success: false,
        duplicado: true,
        mensagem: `Transação ${cleanTxnId} já foi processada`
      });
    }

    // Limpar cache se crescer demais
    if (inMemoryPayments.size > 1000) {
      const firstKey = inMemoryPayments.keys().next().value;
      inMemoryPayments.delete(firstKey);
    }

    // Guardar como processado
    const paymentDoc = {
      txn_id: cleanTxnId,
      valor: Number(valor),
      remetente: String(remetente || ''),
      metodo: metodo || 'mpesa',
      raw_sms: raw_sms || '',
      port: originPort,
      sistema: sistemaByPort,
      processedAt: new Date().toISOString(),
      timestamp: Number(timestamp) || Date.now()
    };

    inMemoryPayments.set(cleanTxnId, paymentDoc);

    if (db) {
      db.collection('sms_payments').doc(cleanTxnId).set(paymentDoc).catch(e => {
        console.warn('?? [FIREBASE] Erro ao salvar sms_payments no Firestore:', e.message);
      });
    }

    // Validar imediatamente pedidos de clientes que estejam no status "Aguardando Confirmação da Operadora" (WhatsApp)
    if (baileysEngine && typeof baileysEngine.registrarSmsPayment === 'function') {
      baileysEngine.registrarSmsPayment({ txn_id: cleanTxnId, valor, remetente, metodo: metodo || 'mpesa', raw_sms });
    }

    // Validar pedidos do Bot de Vendas por SMS aguardando confirmação da operadora
    // -- ?? AUTOMA��O DE RECEPTOR PADR�O (ENVIO DIRETO SEM COMPROVATIVO) ------
    if (customerServices && typeof customerServices.obterReceptorPadrao === 'function') {
      let payerPhone = customerServices.normalizarTelefone(remetente);
      if (!payerPhone || payerPhone.length !== 9) {
        const mPayer = String(raw_sms || '').match(/(?:de|from)\s+[^0-9]{0,40}?(?:258)?(8[2-7]\d{7})/i) ||
                       String(raw_sms || '').match(/(?:de|from)\s+(?:258)?(8[2-7]\d{7})/i) ||
                       String(raw_sms || '').match(/(?:258)?(8[2-7]\d{7})/);
        if (mPayer) payerPhone = mPayer[1];
      }

      const defRec = payerPhone ? customerServices.obterReceptorPadrao(payerPhone) : null;
      if (defRec && defRec.targetPhone) {
        console.log(`? [RECEPTOR PADR�O DETECTADO] Pagador: ${payerPhone} -> Receptor Fixo: ${defRec.targetPhone} | Valor: ${valor} MT`);
        let pacote = null;
        if (baileysEngine && typeof baileysEngine.buscarPacotePorValor === 'function') {
          pacote = baileysEngine.buscarPacotePorValor(Number(valor));
        }
        const custosAtuais = getSystemCosts();
        const isFornPort = sistemaByPort === 'fornecimento';
        const mbQtd = isFornPort
          ? Math.round((Number(valor) / (custosAtuais.vendaFornGb || 22.5)) * 1024)
          : (pacote ? pacote.mb : Math.round((Number(valor) / (custosAtuais.vendaGb || 26)) * 1024));
        const autoOrderId = `AUTO-${cleanTxnId}-${Date.now()}`;
        
        const autoOrder = {
          orderId: autoOrderId,
          id: autoOrderId,
          numero: defRec.targetPhone,
          quantidade: mbQtd,
          valor: Number(valor),
          valor_pago: Number(valor),
          modo: pacote ? pacote.tipo : 'diario',
          status: 'pending',
          origem: isFornPort ? 'fornecimento' : 'receptor_padrao_automatico',
          sistema: sistemaByPort || 'revenda',
          isFornecimento: isFornPort,
          originPort: originPort,
          sender: payerPhone,
          senderPhone: payerPhone,
          remetente: `Receptor Padrão (${payerPhone})`,
          isAutoReceptor: true,
          txn_id: cleanTxnId,
          createdAt: new Date().toISOString()
        };
        
        splitMensalOrderIfEligible(autoOrder);
        splitDailyOrderIfEligible(autoOrder);
        inMemoryOrders.set(autoOrderId, autoOrder);
        saveOrdersToCache();
        if (db) db.collection('orders').doc(autoOrderId).set(autoOrder).catch(e => console.warn('?? [FIREBASE] Erro ao salvar autoOrder:', e.message));

        const targetPort = getPortForModo(autoOrder.modo, autoOrder.quantidade);
        const isDiario = (autoOrder.modo || 'diario').toLowerCase().trim() === 'diario' || (autoOrder.modo || 'diario').toLowerCase().trim() === '24hrs';
        const dev = inMemoryDevices[targetPort];
        const devAvailable = dev ? getDeviceAvailableMb(dev) : 0;
        const canDeviceHandle = isDeviceApto(dev) && (isDiario ? devAvailable >= autoOrder.quantidade : true);
        if (canDeviceHandle) {
          autoOrder.targetPort = targetPort;
          autoOrder.status = 'assigned';
          autoOrder.assignedToPort = targetPort;
          dev.isBusy = true;
          dev.pending_order = {
            id: autoOrder.id,
            orderId: autoOrder.id,
            numero: autoOrder.numero,
            quantidade: autoOrder.quantidade,
            modo: autoOrder.modo || 'diario',
            input_val: autoOrder.input_val || '',
            jid: autoOrder.jid || (defRec && defRec.ownerJid) || null,
            timestamp: Date.now()
          };
          console.log(`?? [RECEPTOR PADR�O] Ordem entregue ao Celular Apto ${targetPort}`);
        }

        if (baileysEngine) {
          if (typeof baileysEngine.registrarTransacaoAutoReceptor === 'function') {
            baileysEngine.registrarTransacaoAutoReceptor(cleanTxnId, defRec.targetPhone, Number(valor), payerPhone);
          }
          const clientJid = defRec.ownerJid || `258${payerPhone}@s.whatsapp.net`;
          if (typeof baileysEngine.enviarMensagemTexto === 'function') {
            const volStr = mbQtd >= 1024 ? `${(mbQtd/1024).toFixed(1)}GB` : `${mbQtd}MB`;
            baileysEngine.enviarMensagemTexto(
              clientJid,
              `⚡⚡⚡━━━━━━━━━━━━━━━━━━\n` +
              `  ⚡ *RECARGA AUTOMÁTICA ENVIADA!* ✅\n` +
              `⚡⚡⚡━━━━━━━━━━━━━━━━━━\n\n` +
              `Detectamos a sua transferência de *${valor} MT* (${metodo || 'M-Pesa'}).\n\n` +
              `📲 *Destino:* *${defRec.targetPhone}*\n` +
              `📦 *Volume:* *${volStr}*\n` +
              `🔑 *Ref:* \`${cleanTxnId}\`\n\n` +
              `🚀 *Os megas já estão a ser ativados automaticamente no número de destino!*\n` +
              `✅ _Não precisas de enviar comprovativo no WhatsApp._`
            ).catch(() => {});
          }
          if (typeof baileysEngine.enviarNotificacaoGrupo === 'function') {
            baileysEngine.enviarNotificacaoGrupo(
              `⚡ *RECARGA AUTOMÁTICA (RECEPTOR PADRÃO)* 🚀\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              `🔑 *Ref:* \`${cleanTxnId}\`\n` +
              `📲 *Destino:* *${defRec.targetPhone}*\n` +
              `👤 *Pagador:* *${payerPhone}*\n` +
              `💰 *Valor:* *${valor} MT* (${metodo || 'M-Pesa'})\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              `✅ *Status:* Disparado automaticamente sem necessidade de comprovativo manual!`
            );
          }
        }
      }
    }

    if (smsSalesEngine && typeof smsSalesEngine.onOperadoraSmsPaymentReceived === 'function') {
      smsSalesEngine.onOperadoraSmsPaymentReceived({ txn_id: cleanTxnId, valor });
    }

    // Validar pedidos do Aplicativo Client Hub que estejam aguardando esta confirmação da operadora
    let hubMatch = null;
    let hubKey = null;
    if (hubAguardandoOperadora.has(cleanTxnId)) {
      hubMatch = hubAguardandoOperadora.get(cleanTxnId);
      hubKey = cleanTxnId;
    } else {
      for (const [k, item] of hubAguardandoOperadora.entries()) {
        const kClean = String(k).toUpperCase().replace(/[^A-Z0-9]/g, '');
        const txnClean = String(cleanTxnId).toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (kClean === txnClean || (Math.min(kClean.length, txnClean.length) >= 8 && (kClean.includes(txnClean) || txnClean.includes(kClean)))) {
          hubMatch = item;
          hubKey = k;
          break;
        }
      }
    }

    if (hubMatch) {
      const item = hubMatch;
      hubAguardandoOperadora.delete(hubKey);
      if (item.timer) clearTimeout(item.timer);

      const vNum = Number(valor);
      if (vNum >= (item.preco - 1)) {
        console.log(`?? [OPERADORA VALIDOU HUB] Pedido ${item.orderId} validado pelo SMS ${cleanTxnId} (${vNum} MT)!`);
        paymentDoc.usado = true;
        paymentDoc.usadoPor = item.orderDoc.cliente_solicitante;
        paymentDoc.usadoEm = Date.now();

        item.orderDoc.status = 'pending';
        item.orderDoc.valor_pago = vNum;
        item.orderDoc.updatedAt = new Date().toISOString();
        inMemoryOrders.set(item.orderId, item.orderDoc);
        saveOrdersToCache();

        if (db) {
          db.collection('orders').doc(item.orderId).set(item.orderDoc).catch(() => {});
        }

        // Tentar despacho imediato para celular apto
        const targetPort = getPortForModo(item.orderDoc.modo, item.orderDoc.quantidade);
        const isDiario = (item.orderDoc.modo || 'diario').toLowerCase().trim() === 'diario' || (item.orderDoc.modo || 'diario').toLowerCase().trim() === '24hrs';
        const dev = inMemoryDevices[targetPort];
        const devAvailable = dev ? getDeviceAvailableMb(dev) : 0;
        const canDeviceHandle = isDeviceApto(dev) && (isDiario ? devAvailable >= item.orderDoc.quantidade : true);

        if (canDeviceHandle) {
          item.orderDoc.targetPort = targetPort;
          item.orderDoc.status = 'assigned';
          item.orderDoc.assignedToPort = targetPort;
          dev.pending_order = {
            id: item.orderDoc.id || item.orderDoc.orderId,
            orderId: item.orderDoc.id || item.orderDoc.orderId,
            numero: item.orderDoc.numero,
            quantidade: item.orderDoc.quantidade,
            modo: item.orderDoc.modo || 'diario',
            input_val: item.orderDoc.input_val || '',
            jid: item.orderDoc.jid || null,
            timestamp: Date.now()
          };
          console.log(`?? [CLIENT HUB NUVEM] Pedido ${item.orderId} entregue diretamente � Porta ${targetPort}!`);
        }

        clientSupportMessages.push({
          id: `MSG-NOTIF-${Date.now()}`,
          clientPhone: String(item.orderDoc.cliente_solicitante).replace(/\D/g, ''),
          clientName: 'Sistema Axion',
          sender: 'admin',
          text: `✅ Pagamento de ${vNum} MT confirmado pela rede (${metodo || 'M-Pesa'})! O seu pacote de ${item.orderDoc.quantidade}MB foi aprovado e está a ser entregue para +258 ${item.orderDoc.numero}.`,
          createdAt: new Date().toISOString(),
          read: false
        });
      } else {
        console.warn(`?? [VALOR INSUFICIENTE HUB] Pedido ${item.orderId}: esperado ${item.preco} MT, recebido ${vNum} MT.`);
        item.orderDoc.status = 'failed';
        item.orderDoc.motivo = `Valor recebido (${vNum} MT) insuficiente para o pacote de ${item.preco} MT.`;
        item.orderDoc.updatedAt = new Date().toISOString();
        inMemoryOrders.set(item.orderId, item.orderDoc);
        saveOrdersToCache();
      }
    }

    // Determinar quantos MB enviar
    const mbAEnviar = getMbFromValor(valor);
    if (!mbAEnviar) {
      console.warn(`?? [SMS PAYMENT] Valor ${valor} MT não corresponde a nenhum plano. Txn: ${txn_id}`);
      return res.json({
        success: false,
        mensagem: `Valor ${valor} MT não corresponde a nenhum plano disponível`,
        planos_disponiveis: PRICE_TABLE.map(p => p.valor + ' MT = ' + p.mb + ' MB')
      });
    }

    // Notificar Grupo de Notificações e aguardar que o cliente envie o comprovativo no WhatsApp com o número de destino
    const volStr = mbAEnviar < 1024 ? `${mbAEnviar} MB` : `${mbAEnviar / 1024} GB`;
    const horaAgora = new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' });

    console.log(`?? [SMS PAYMENT RECEBIDO] ${metodo || 'M-Pesa'} ${txn_id}: ${valor} MT (${volStr}) de ${remetente}. Aguardando cliente enviar número de destino.`);

    if (baileysEngine && typeof baileysEngine.enviarNotificacaoGrupo === 'function') {
      const smsRealBloco = raw_sms ? `\n📩 *SMS Real (${(metodo || 'M-Pesa').toUpperCase()}):*\n> ${String(raw_sms).trim()}` : '';
      baileysEngine.enviarNotificacaoGrupo(
        `💰 *PAGAMENTO RECEBIDO (${(metodo || 'M-Pesa').toUpperCase()})* ✅\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🔑 *Ref / Txn:* \`${txn_id}\`\n` +
        `💵 *Valor Pago:* *${valor} MT*\n` +
        `📦 *Pacote:* *${volStr}*\n` +
        `👤 *Remetente:* *${remetente}*\n` +
        `🕒 *Hora:* ${horaAgora}\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `⏳ *Status:* Registado. A aguardar que o cliente envie o comprovativo com o número de destino no WhatsApp.${smsRealBloco}`
      );
    }

    return res.json({
      success: true,
      txn_id,
      mb_correspondente: mbAEnviar,
      status: 'aguardando_cliente',
      mensagem: `Pagamento ${txn_id} de ${valor} MT (${volStr}) registado. A aguardar número de destino pelo cliente.`
    });
  } catch (err) {
    console.error('? [SMS PAYMENT ERRO]:', err);
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// ----------------------------------------------------------------
// Pesquisa de referências SMS (M-Pesa / e-Mola)
// GET /api/sms/payments          ? lista últimos 50 (aceita ?q= para filtrar)
// GET /api/sms/payments/:txn_id  ? procura por ID exacto (em memória + Firestore)
// ----------------------------------------------------------------
app.get('/api/sms/payments', (req, res) => {
  try {
    const query = (req.query.q || '').toLowerCase().trim();
    // Combinar inMemoryPayments (endpoint) + smsPaymentsMap (baileys_engine)
    const allPayments = new Map();
    for (const [k, v] of inMemoryPayments.entries()) allPayments.set(k, v);
    if (baileysEngine && baileysEngine.smsPaymentsMap) {
      for (const [k, v] of baileysEngine.smsPaymentsMap.entries()) {
        if (!allPayments.has(k)) allPayments.set(k, v);
      }
    }
    let list = [...allPayments.values()];
    if (query) {
      list = list.filter(p =>
        (p.txn_id || '').toLowerCase().includes(query) ||
        (p.remetente || '').toLowerCase().includes(query) ||
        String(p.valor || '').includes(query) ||
        (p.metodo || '').toLowerCase().includes(query)
      );
    }
    // Ordenar mais recente primeiro
    list.sort((a, b) => (b.processedAt || b.timestamp || 0) > (a.processedAt || a.timestamp || 0) ? 1 : -1);
    return res.json({ success: true, count: list.length, payments: list.slice(0, 100) });
  } catch (err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// Pesquisar referência específica por txn_id
app.get('/api/sms/payments/:txn_id', async (req, res) => {
  try {
    const txnId = req.params.txn_id;
    let payment = null;

    // 1. Procurar em memória
    if (inMemoryPayments.has(txnId)) payment = inMemoryPayments.get(txnId);
    if (!payment && baileysEngine && baileysEngine.smsPaymentsMap && baileysEngine.smsPaymentsMap.has(txnId)) {
      payment = baileysEngine.smsPaymentsMap.get(txnId);
    }

    // 2. Procurar no Firestore (se disponível)
    if (!payment && db) {
      try {
        const snap = await db.collection('sms_payments').doc(txnId).get();
        if (snap.exists) payment = snap.data();
      } catch (_) { console.warn(`?? [FIREBASE] Falha ao buscar transação SMS ${txnId} no Firestore:`, _.message); }
    }

    // 3. Pesquisa parcial (contém) nos pagamentos em memória
    let similarResults = [];
    if (!payment) {
      const all = new Map();
      for (const [k, v] of inMemoryPayments.entries()) all.set(k, v);
      if (baileysEngine && baileysEngine.smsPaymentsMap) {
        for (const [k, v] of baileysEngine.smsPaymentsMap.entries()) all.set(k, v);
      }
      similarResults = [...all.values()].filter(p =>
        (p.txn_id || '').toLowerCase().includes(txnId.toLowerCase())
      ).slice(0, 10);
    }

    if (payment) {
      return res.json({ success: true, encontrado: true, payment });
    } else if (similarResults.length > 0) {
      return res.json({ success: true, encontrado: false, similares: similarResults,
        mensagem: `Referência exacta não encontrada. ${similarResults.length} resultado(s) similar(es).` });
    } else {
      return res.status(404).json({ success: false, encontrado: false,
        mensagem: `Referência ${txnId} não encontrada em memória ou base de dados.` });
    }
  } catch (err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

// -- ADMIN: Corrigir duplicatas em TABELAS e TABELAS_GRUPO --
app.all('/api/admin/fix-duplicates', (req, res) => {
  const token = req.headers['x-master-token'] || req.query.token;
  if (!MASTER_TOKENS.has(token)) return res.status(403).json({ error: 'Não autorizado' });

  if (baileysEngine && typeof baileysEngine.limparDuplicatasTabelas === 'function') {
    const alterado = baileysEngine.limparDuplicatasTabelas();
    if (alterado) {
      baileysEngine.salvarBotConfig();
    }
    return res.json({
      ok: true,
      alterado,
      mensagem: alterado ? 'Duplicatas removidas e salvas com sucesso!' : 'Nenhuma duplicata encontrada. Tabelas limpas.',
      timestamp: new Date().toISOString()
    });
  }

  return res.status(500).json({ ok: false, error: 'Motor Baileys não carregado' });
});

// ----------------------------------------------------
// 20. AXION CLIENT HUB API (APP DO CLIENTE & CRM)
// ----------------------------------------------------

// Armazenamento em memória para Clientes, Suporte e Mensagens
const clientUsers = new Map(); // phone -> { phone, name, password, pin, biometricEnabled, createdAt, lastLogin }
const clientSupportMessages = []; // { id, clientPhone, clientName, sender: 'client'|'admin', text, createdAt, read: boolean }
const clientSmsHistory = new Set(); // txn_ids já usados para evitar fraude

// Carregar clientes salvos em cache local
const CLIENTS_CACHE_FILE = path.resolve(__dirname, 'clients_store.json');
try {
  if (fs.existsSync(CLIENTS_CACHE_FILE)) {
    const raw = JSON.parse(fs.readFileSync(CLIENTS_CACHE_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      raw.forEach(u => clientUsers.set(u.phone, u));
      console.log(`?? [CLIENT HUB] ${clientUsers.size} clientes carregados do cache.`);
    }
  }
} catch (e) {
  console.warn('?? [CLIENT HUB] Erro ao ler clients_store.json:', e.message);
}

function saveClientsStore() {
  try {
    fs.writeFileSync(CLIENTS_CACHE_FILE, JSON.stringify([...clientUsers.values()], null, 2), 'utf8');
  } catch (e) {
    console.warn('?? [CLIENT HUB] Erro ao salvar clients_store.json:', e.message);
  }
}

// -- 20.1 Registo / Login de Cliente --
app.post('/api/client/auth/register', (req, res) => {
  try {
    const { phone, name, password, pin } = req.body || {};
    if (!phone || !password) {
      return res.status(400).json({ success: false, mensagem: 'Telefone e senha são obrigatérios.' });
    }
    const cleanPhone = String(phone).replace(/\D/g, '');
    if (clientUsers.has(cleanPhone)) {
      return res.status(400).json({ success: false, mensagem: 'Este número já possui cadastro. Fa�a login.' });
    }
    const user = {
      phone: cleanPhone,
      name: name ? String(name).trim() : `Cliente ${cleanPhone.slice(-4)}`,
      password: hashPassword(password),
      pin: hashPassword(pin ? String(pin) : '1234'),
      biometricEnabled: false,
      createdAt: new Date().toISOString(),
      lastLogin: new Date().toISOString()
    };
    clientUsers.set(cleanPhone, user);
    saveClientsStore();

    if (db) {
      db.collection('client_users').doc(cleanPhone).set(user).catch(e => console.warn('Firebase user save err:', e.message));
    }

    return res.json({
      success: true,
      mensagem: 'Cadastro realizado com sucesso!',
      user: { phone: user.phone, name: user.name, biometricEnabled: user.biometricEnabled }
    });
  } catch (err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

app.post('/api/client/auth/login', (req, res) => {
  try {
    const { phone, password, isBiometric } = req.body || {};
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    const user = clientUsers.get(cleanPhone);

    if (!user) {
      return res.status(404).json({ success: false, mensagem: 'Cliente não encontrado. Por favor registe-se.' });
    }

    if (!isBiometric && !verifyPassword(password, user.password)) {
      return res.status(401).json({ success: false, mensagem: 'Senha incorreta.' });
    }

    // Se a senha estava em formato antigo de texto puro, atualizar para hash seguro
    if (!isBiometric && user.password === String(password)) {
      user.password = hashPassword(password);
    }

    user.lastLogin = new Date().toISOString();
    saveClientsStore();

    return res.json({
      success: true,
      mensagem: 'Login realizado com sucesso!',
      user: { phone: user.phone, name: user.name, biometricEnabled: user.biometricEnabled }
    });
  } catch (err) {
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

app.post('/api/client/auth/biometric-toggle', (req, res) => {
  const { phone, enabled } = req.body || {};
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  const user = clientUsers.get(cleanPhone);
  if (!user) return res.status(404).json({ success: false, mensagem: 'Usu�rio não encontrado.' });

  user.biometricEnabled = Boolean(enabled);
  saveClientsStore();
  return res.json({ success: true, biometricEnabled: user.biometricEnabled });
});

// -- 20.1.5 Proteção do Painel Web por PIN / Palavra-passe --
const SITE_LOCK_FILE = path.join(__dirname, 'site_security_config.json');
let siteLockConfig = { enabled: false, mode: 'pin', passHash: null, updatedAt: null };
try {
  if (fs.existsSync(SITE_LOCK_FILE)) {
    const rawLock = JSON.parse(fs.readFileSync(SITE_LOCK_FILE, 'utf8'));
    if (rawLock && typeof rawLock === 'object') siteLockConfig = { ...siteLockConfig, ...rawLock };
  }
} catch (_) {}
if (db) {
  db.collection('system_config').doc('site_security').get().then(doc => {
    if (doc.exists && doc.data()) {
      siteLockConfig = { ...siteLockConfig, ...doc.data() };
      try { fs.writeFileSync(SITE_LOCK_FILE, JSON.stringify(siteLockConfig, null, 2)); } catch (_) {}
    }
  }).catch(() => {});
}
function hashSitePass(raw) {
  return crypto.createHash('sha256').update('kanet_site_salt_2026:' + String(raw || '').trim()).digest('hex');
}
function saveSiteLockConfig() {
  try { fs.writeFileSync(SITE_LOCK_FILE, JSON.stringify(siteLockConfig, null, 2)); } catch (_) {}
  if (db) {
    db.collection('system_config').doc('site_security').set(siteLockConfig).catch(() => {});
  }
}

app.get('/api/site-lock/status', (req, res) => {
  res.json({ success: true, enabled: Boolean(siteLockConfig.enabled && siteLockConfig.passHash), mode: siteLockConfig.mode || 'pin' });
});

app.post('/api/site-lock/verify', (req, res) => {
  const code = String((req.body && req.body.code) || '').trim();
  if (!siteLockConfig.enabled || !siteLockConfig.passHash) {
    return res.json({ success: true, unlocked: true });
  }
  if (hashSitePass(code) === siteLockConfig.passHash) {
    return res.json({ success: true, unlocked: true });
  }
  return res.status(401).json({ success: false, error: 'PIN ou Palavra-passe incorreta.' });
});

app.post('/api/site-lock/config', (req, res) => {
  const { enabled, mode, newCode, currentCode } = req.body || {};
  if (siteLockConfig.enabled && siteLockConfig.passHash) {
    if (hashSitePass(currentCode) !== siteLockConfig.passHash) {
      return res.status(401).json({ success: false, error: 'A senha/PIN atual está incorreta.' });
    }
  }
  if (enabled === false) {
    siteLockConfig = { enabled: false, mode: siteLockConfig.mode || 'pin', passHash: null, updatedAt: new Date().toISOString() };
    saveSiteLockConfig();
    return res.json({ success: true, enabled: false });
  }
  const cleanNew = String(newCode || '').trim();
  if (cleanNew.length < 4) {
    return res.status(400).json({ success: false, error: 'O PIN ou palavra-passe deve ter pelo menos 4 caracteres.' });
  }
  const cleanMode = mode === 'password' ? 'password' : 'pin';
  if (cleanMode === 'pin' && !/^\d{4,12}$/.test(cleanNew)) {
    return res.status(400).json({ success: false, error: 'No modo PIN, use apenas dígitos (4 a 12 números).' });
  }
  siteLockConfig = { enabled: true, mode: cleanMode, passHash: hashSitePass(cleanNew), updatedAt: new Date().toISOString() };
  saveSiteLockConfig();
  return res.json({ success: true, enabled: true, mode: cleanMode });
});

// -- 20.2 Status do Sistema & Radar de Portas em Tempo Real --
app.get('/api/client/system-status', (req, res) => {
  const now = Date.now();
  const devices = Object.values(inMemoryDevices).map(dev => {
    const lastSeen = new Date(dev.lastSeen || 0).getTime();
    return {
      porta: dev.porta,
      online: (now - lastSeen) < 35000,
      saldo_mb: dev.saldo_mb || 0,
      saldo_mt: dev.saldo_mt || 0,
      sem_saldo: Boolean(dev.sem_saldo),
      is_apto: isDeviceApto(dev)
    };
  });

  // Verificar Portas Diárias (8024, 8023, 8025)
  const dailyDevs = devices.filter(d => d.porta !== 8077 && d.porta !== 8777);
  const dailyOnline = dailyDevs.some(d => d.online && !d.sem_saldo);

  // Verificar Porta Especial de Ofertas com Saldo (8077)
  const special8077 = devices.find(d => d.porta === 8077);
  const specialOnline = special8077 ? (special8077.online && !special8077.sem_saldo) : false;

  return res.json({
    success: true,
    sistema_operacional: dailyOnline || specialOnline,
    diario: {
      disponivel: dailyOnline,
      mensagem: dailyOnline ? 'Pronto para envios diários 24h' : 'Portas diárias temporariamente ocupadas'
    },
    saldo_especial: {
      disponivel: specialOnline,
      mensagem: specialOnline ? 'Porta 8077 pronta para Semanal / Mensal / Tudo Top' : 'Porta 8077 aguardando reposição de cr�dito'
    },
    titulares: {
      mpesa: {
        numero: "856268811",
        titular: "Kelven Junior Anabela Nharrava"
      },
      emola: {
        numero: "879691565",
        titular: "Kelven Junior Anabela Nharrava"
      }
    }
  });
});

const PACKAGES_CACHE_FILE = path.join(__dirname, '..', 'cache_dynamic_packages.json');

const DEFAULT_SERVER_PACKAGES = {
  diario: [
    { preco: 9, nome: "350 MB (24h)", quantidade_mb: 350, display_size: "350 MB", periodo: "24 Horas", modo: "diario" },
    { preco: 14, nome: "550 MB (24h)", quantidade_mb: 550, display_size: "550 MB", periodo: "24 Horas", modo: "diario" },
    { preco: 17, nome: "696 MB (24h)", quantidade_mb: 696, display_size: "696 MB", periodo: "24 Horas", modo: "diario" },
    { preco: 22, nome: "1.0 GB (24h)", quantidade_mb: 1024, display_size: "1.0 GB", periodo: "24 Horas", modo: "diario" },
    { preco: 30, nome: "1.5 GB (24h)", quantidade_mb: 1536, display_size: "1.5 GB", periodo: "24 Horas", modo: "diario" },
    { preco: 44, nome: "2.0 GB (24h)", quantidade_mb: 2048, display_size: "2.0 GB", periodo: "24 Horas", modo: "diario" },
    { preco: 55, nome: "2.5 GB (24h)", quantidade_mb: 2560, display_size: "2.5 GB", periodo: "24 Horas", modo: "diario" },
    { preco: 65, nome: "3.0 GB (24h)", quantidade_mb: 3072, display_size: "3.0 GB", periodo: "24 Horas", modo: "diario" },
    { preco: 85, nome: "4.0 GB (24h)", quantidade_mb: 4096, display_size: "4.0 GB", periodo: "24 Horas", modo: "diario" },
    { preco: 105, nome: "5.0 GB (24h)", quantidade_mb: 5120, display_size: "5.0 GB", periodo: "24 Horas", modo: "diario" }
  ],
  semanal: [
    { preco: 19, nome: "600 MB (7 Dias)", quantidade_mb: 600, display_size: "600 MB", periodo: "7 Dias (Semanal)", modo: "semanal" },
    { preco: 47, nome: "1.5 GB (7 Dias)", quantidade_mb: 1536, display_size: "1.5 GB", periodo: "7 Dias (Semanal)", modo: "semanal" },
    { preco: 92, nome: "3.2 GB (7 Dias)", quantidade_mb: 3277, display_size: "3.2 GB", periodo: "7 Dias (Semanal)", modo: "semanal" },
    { preco: 190, nome: "6.5 GB (7 Dias)", quantidade_mb: 6656, display_size: "6.5 GB", periodo: "7 Dias (Semanal)", modo: "semanal" }
  ],
  mensal: [
    { preco: 97, nome: "3 GB (30 Dias)", quantidade_mb: 3072, display_size: "3 GB", periodo: "30 Dias (Mensal)", modo: "mensal" },
    { preco: 157, nome: "5.0 GB (30 Dias)", quantidade_mb: 5120, display_size: "5.0 GB", periodo: "30 Dias (Mensal)", modo: "mensal" },
    { preco: 262, nome: "8.5 GB (30 Dias)", quantidade_mb: 8704, display_size: "8.5 GB", periodo: "30 Dias (Mensal)", modo: "mensal" },
    { preco: 310, nome: "11.4 GB (30 Dias)", quantidade_mb: 11673, display_size: "11.4 GB", periodo: "30 Dias (Mensal)", modo: "mensal" },
    { preco: 397, nome: "14.3 GB (30 Dias)", quantidade_mb: 14643, display_size: "14.3 GB", periodo: "30 Dias (Mensal)", modo: "mensal" },
    { preco: 517, nome: "17.2 GB (30 Dias)", quantidade_mb: 17612, display_size: "17.2 GB", periodo: "30 Dias (Mensal)", modo: "mensal" },
    { preco: 607, nome: "20.0 GB (30 Dias)", quantidade_mb: 20480, display_size: "20.0 GB", periodo: "30 Dias (Mensal)", modo: "mensal" }
  ],
  diamante: [
    { preco: 460, nome: "11.8 GB + Minutos", quantidade_mb: 12083, display_size: "11.8 GB + Voz", periodo: "?? Vodacom (30 Dias)", modo: "diamante" },
    { preco: 580, nome: "15 GB + Minutos", quantidade_mb: 15360, display_size: "15 GB + Voz", periodo: "?? Vodacom (30 Dias)", modo: "diamante" },
    { preco: 880, nome: "25 GB + Minutos", quantidade_mb: 25600, display_size: "25 GB + Voz", periodo: "?? Vodacom (30 Dias)", modo: "diamante" }
  ],
  especiais: [
    { preco: 76, nome: "?? 3GB+700 (Renovação)", quantidade_mb: 3772, display_size: "3.7 GB", periodo: "Renovação (+100MB/dia)", modo: "renovavel" },
    { preco: 120, nome: "?? 5GB+700 (Renovação)", quantidade_mb: 5820, display_size: "5.8 GB", periodo: "Renovação (+100MB/dia)", modo: "renovavel" },
    { preco: 130, nome: "?? 5GB Faseado (1GB/dia)", quantidade_mb: 5120, display_size: "5.0 GB", periodo: "Diário Faseado (1GB/dia)", modo: "faseado" },
    { preco: 195, nome: "?? 8GB+700 (Renovação)", quantidade_mb: 8892, display_size: "8.8 GB", periodo: "Renovação (+100MB/dia)", modo: "renovavel" },
    { preco: 240, nome: "?? 10GB+700 (Renovação)", quantidade_mb: 10940, display_size: "10.9 GB", periodo: "Renovação (+100MB/dia)", modo: "renovavel" },
    { preco: 255, nome: "?? 10GB Faseado (1GB/dia)", quantidade_mb: 10240, display_size: "10.0 GB", periodo: "Diário Faseado (1GB/dia)", modo: "faseado" },
    { preco: 381, nome: "?? 15GB Faseado (1GB/dia)", quantidade_mb: 15360, display_size: "15.0 GB", periodo: "Diário Faseado (1GB/dia)", modo: "faseado" },
    { preco: 510, nome: "?? 20GB Faseado (1GB/dia)", quantidade_mb: 20480, display_size: "20.0 GB", periodo: "Diário Faseado (1GB/dia)", modo: "faseado" }
  ]
};

let currentDynamicPackages = { ...DEFAULT_SERVER_PACKAGES };

function loadDynamicPackages() {
  try {
    if (fs.existsSync(PACKAGES_CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(PACKAGES_CACHE_FILE, 'utf8'));
      if (data && typeof data === 'object') {
        currentDynamicPackages = { ...DEFAULT_SERVER_PACKAGES, ...data };
      }
    }
  } catch(e) {
    console.warn('?? Erro ao ler cache_dynamic_packages:', e.message);
  }
}
loadDynamicPackages();

// Restaurar pacotes do RTDB se arquivo local não existir (após restart do Render)
async function restoreDynamicPackagesFromRTDB() {
  if (!rtdb) return;
  try {
    const snap = await rtdb.ref('system_packages').once('value');
    const data = snap.val();
    if (data && typeof data === 'object' && (data.diario || data.semanal || data.mensal)) {
      currentDynamicPackages = { ...DEFAULT_SERVER_PACKAGES, ...data };
      saveDynamicPackages();
      console.log('?? [RTDB RESTORE] Pacotes dinâmicos restaurados do Firebase RTDB.');
    }
  } catch (e) {
    console.warn('?? [RTDB RESTORE] Erro ao restaurar pacotes:', e.message);
  }
}
if (!fs.existsSync(PACKAGES_CACHE_FILE)) {
  setTimeout(() => restoreDynamicPackagesFromRTDB(), 3000);
}

function saveDynamicPackages() {
  try {
    fs.writeFileSync(PACKAGES_CACHE_FILE, JSON.stringify(currentDynamicPackages, null, 2), 'utf8');
  } catch(e) {
    console.warn('?? Erro ao salvar cache_dynamic_packages:', e.message);
  }
}

// -- 20.3 Catélogo Completo de Pacotes Dinâmicos (Sincronizado com Admin & Apps) --
app.get('/api/client/packages', (req, res) => {
  return res.json({
    success: true,
    version: Date.now(),
    packages: currentDynamicPackages
  });
});

function getPackagesSyncedFromBotConfig() {
  try {
    const cfg = (baileysEngine && baileysEngine.DYN_CFG)
      ? baileysEngine.DYN_CFG
      : (() => { try { delete require.cache[require.resolve('./bot_config.js')]; } catch (_) {} return require('./bot_config.js'); })();
    const tabs = cfg && cfg.TABELAS ? cfg.TABELAS : null;
    if (!tabs) return currentDynamicPackages;

    const toArr = (obj, modo) => Object.entries(obj || {})
      .map(([preco, p]) => ({
        preco: Number(preco),
        nome: p.nome || `${p.quantidade_mb || p.quantidade || 0} MB`,
        quantidade_mb: Number(p.quantidade_mb || p.quantidade || 0),
        modo
      }))
      .filter(x => x.preco > 0 && x.quantidade_mb > 0)
      .sort((a, b) => a.preco - b.preco);

    const esp = Object.entries(cfg.PLANOS_ESPECIAIS || {})
      .map(([preco, p]) => ({
        preco: Number(preco),
        nome: p.nome || `Plano ${preco} MT`,
        quantidade_mb: Number(p.total || p.quantidade_mb || p.inicial || 0),
        modo: p.tipo || 'renovavel'
      }))
      .filter(x => x.preco > 0)
      .sort((a, b) => a.preco - b.preco);

    return {
      ...currentDynamicPackages,
      diario: tabs['24hrs'] && Object.keys(tabs['24hrs']).length > 0 ? toArr(tabs['24hrs'], 'diario') : currentDynamicPackages.diario,
      semanal: tabs.semanal && Object.keys(tabs.semanal).length > 0 ? toArr(tabs.semanal, 'semanal') : currentDynamicPackages.semanal,
      mensal: tabs.mensal && Object.keys(tabs.mensal).length > 0 ? toArr(tabs.mensal, 'mensal') : currentDynamicPackages.mensal,
      diamante: tabs.ilimitado && Object.keys(tabs.ilimitado).length > 0 ? toArr(tabs.ilimitado, 'ilimitado') : currentDynamicPackages.diamante,
      especiais: esp.length > 0 ? esp : currentDynamicPackages.especiais
    };
  } catch (_) {
    return currentDynamicPackages;
  }
}

app.get('/api/admin/packages', (req, res) => {
  return res.json({
    success: true,
    packages: getPackagesSyncedFromBotConfig()
  });
});

app.post('/api/admin/packages/save', (req, res) => {
  try {
    const { packages } = req.body || {};
    if (!packages || typeof packages !== 'object') {
      return res.status(400).json({ success: false, mensagem: 'Estrutura de pacotes inválida.' });
    }

    if (Array.isArray(packages.diario)) currentDynamicPackages.diario = packages.diario;
    if (Array.isArray(packages.semanal)) currentDynamicPackages.semanal = packages.semanal;
    if (Array.isArray(packages.mensal)) currentDynamicPackages.mensal = packages.mensal;
    if (Array.isArray(packages.diamante)) currentDynamicPackages.diamante = packages.diamante;
    if (Array.isArray(packages.especiais)) currentDynamicPackages.especiais = packages.especiais;

    currentDynamicPackages.version = Date.now();
    currentDynamicPackages.lastUpdated = new Date().toISOString();

    saveDynamicPackages();

    if (rtdb) {
      rtdb.ref('system_packages').set(currentDynamicPackages).catch(e => console.warn('?? [RTDB] Erro ao salvar system_packages:', e.message));
    }

    console.log('? [ADMIN] Tabelas de pacotes atualizadas dinamicamente pelo Admin! Versão:', currentDynamicPackages.version);

    return res.json({
      success: true,
      mensagem: 'Tabela de pacotes atualizada com sucesso em todos os aplicativos!',
      version: currentDynamicPackages.version,
      packages: currentDynamicPackages
    });
  } catch(e) {
    return res.status(500).json({ success: false, mensagem: 'Erro ao salvar pacotes: ' + e.message });
  }
});

// -- 20.3.1 Sistema de Anúncios e Alertas para Clientes (Axion Broadcast) --
const ANNOUNCEMENT_CACHE_FILE = path.resolve(__dirname, 'cache_announcement.json');

let currentAnnouncement = {
  id: 'ANN-DEFAULT',
  title: '?? Bem-vindo ao Ka-Net Client Hub!',
  message: 'Recarregue pacotes de megas com ativação imediata via M-Pesa e e-Mola sem filas!',
  type: 'promo', // 'promo' | 'alert' | 'news' | 'info'
  active: false,
  sendNotification: true,
  version: Date.now(),
  lastUpdated: new Date().toISOString()
};

function loadAnnouncement() {
  try {
    if (fs.existsSync(ANNOUNCEMENT_CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(ANNOUNCEMENT_CACHE_FILE, 'utf8'));
      if (data && typeof data === 'object') {
        currentAnnouncement = { ...currentAnnouncement, ...data };
      }
    }
  } catch(e) {
    console.warn('?? Erro ao ler cache_announcement:', e.message);
  }
}
loadAnnouncement();

// Restaurar anúncio do RTDB se arquivo local não existir (após restart do Render)
async function restoreAnnouncementFromRTDB() {
  if (!rtdb) return;
  try {
    const snap = await rtdb.ref('system_announcement').once('value');
    const data = snap.val();
    if (data && typeof data === 'object' && data.id) {
      currentAnnouncement = { ...currentAnnouncement, ...data };
      saveAnnouncement();
      console.log('?? [RTDB RESTORE] Anúncio restaurado do Firebase RTDB.');
    }
  } catch (e) {
    console.warn('?? [RTDB RESTORE] Erro ao restaurar anúncio:', e.message);
  }
}
if (!fs.existsSync(ANNOUNCEMENT_CACHE_FILE)) {
  setTimeout(() => restoreAnnouncementFromRTDB(), 3500);
}

function saveAnnouncement() {
  try {
    fs.writeFileSync(ANNOUNCEMENT_CACHE_FILE, JSON.stringify(currentAnnouncement, null, 2), 'utf8');
  } catch(e) {
    console.warn('?? Erro ao salvar cache_announcement:', e.message);
  }
}

// Endpoint para os clientes (Client Hub) obterem o anúncio atual
app.get('/api/client/announcement', (req, res) => {
  return res.json({
    success: true,
    announcement: currentAnnouncement
  });
});

// Endpoint Admin para ler o anúncio
app.get('/api/admin/announcement', (req, res) => {
  return res.json({
    success: true,
    announcement: currentAnnouncement
  });
});

// Endpoint Admin para salvar/publicar o anúncio
app.post('/api/admin/announcement', (req, res) => {
  try {
    const { title, message, type, active, sendNotification } = req.body || {};
    
    currentAnnouncement = {
      id: `ANN-${Date.now()}`,
      title: String(title || '').trim(),
      message: String(message || '').trim(),
      type: type || 'promo',
      active: active === true || active === 'true',
      sendNotification: sendNotification !== false && sendNotification !== 'false',
      version: Date.now(),
      lastUpdated: new Date().toISOString()
    };

    saveAnnouncement();

    if (rtdb) {
      rtdb.ref('system_announcement').set(currentAnnouncement).catch(e => console.warn('?? [RTDB] Erro ao salvar system_announcement:', e.message));
    }

    console.log(`?? [ADMIN] Anúncio publicado para os clientes! Ativo: ${currentAnnouncement.active} | T�tulo: ${currentAnnouncement.title}`);

    // Se o bot WhatsApp estiver conectado e o admin marcar para enviar notificação
    if (currentAnnouncement.active && baileysEngine && typeof baileysEngine.enviarNotificacaoGrupo === 'function') {
      const emojiType = currentAnnouncement.type === 'alert' ? '??' : currentAnnouncement.type === 'promo' ? '??' : '??';
      baileysEngine.enviarNotificacaoGrupo(
        `${emojiType} *COMUNICADO OFICIAL AXION* ${emojiType}\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `?? *${currentAnnouncement.title}*\n\n` +
        `${currentAnnouncement.message}\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `?? ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}`
      );
    }

    return res.json({
      success: true,
      mensagem: currentAnnouncement.active 
        ? '?? Anúncio publicado com sucesso! Todos os clientes receberáo alerta no aplicativo.' 
        : 'Anúncio desativado no aplicativo dos clientes.',
      announcement: currentAnnouncement
    });
  } catch(e) {
    return res.status(500).json({ success: false, mensagem: 'Erro ao salvar anúncio: ' + e.message });
  }
});

// -- 20.4 Compra via Confirmação de SMS (M-Pesa / e-Mola) --
// As MESMAS regras do WhatsApp: confirmações que foram REALMENTE recebidas no nosso M-Pesa ou e-Mola
app.post('/api/client/purchase', async (req, res) => {
  try {
    const { clientPhone, recipientPhone, smsText, packagePrice, packageModo, packageMb, packageName } = req.body || {};

    // -- 1. Campos obrigatérios --
    if (!recipientPhone || !smsText || !packagePrice || !packageMb) {
      return res.status(400).json({ success: false, mensagem: 'Preencha todos os campos: número destinatério, comprovativo de pagamento e pacote escolhido.' });
    }

    const smsClean = String(smsText).trim();

    // -- 2. Validar que � um comprovativo M-Pesa / e-Mola --
    const temIndicador = /(Confirmado|Recebeu|Recebeste|Transferiste|Transferiu|e-Mola|eMola|M-Pesa|MPesa|TxId|Transação|Transacao|ID\s*(?:da)?\s*transa|ID\s*Trans|PP2\d{5})/i.test(smsClean);
    const temValor    = /[\d.,]+\s*(?:MT|MZN|Mts?)\b/i.test(smsClean);
    if (!temIndicador || !temValor) {
      return res.status(400).json({
        success: false,
        mensagem: '? Texto inválido. Deve colar a mensagem de confirmação real recebida no M-Pesa ou e-Mola (com valor em MT e código de transação).'
      });
    }

    // -- 3. Extrair ID de transação --
    function extrairTxIdLocal(texto) {
      const mExplicit = texto.match(/(?:ID\s*(?:da)?\s*transa[c�][a�]o|ID\s*Trans|TxId|Ref(?:er[e�]ncia)?)\s*[:.]?\s*([A-Z0-9]+(?:\.[A-Z0-9]+)*)/i);
      if (mExplicit && mExplicit[1] && mExplicit[1].length >= 6) return mExplicit[1].toUpperCase().replace(/\.$/, '');
      const mPP = texto.match(/\b(PP[0-9]{6}\.[0-9]{4}\.[A-Z0-9]{4,8})\b/i);
      if (mPP) return mPP[1].toUpperCase();
      const mConf = texto.match(/Confirmado\s+([A-Z0-9]{8,15})\b/i);
      if (mConf) { const c = mConf[1].toUpperCase(); if (!/^(258)?8[2-7]\d{7}$/.test(c)) return c; }
      const mAlpha = texto.match(/\b([A-Z][A-Z0-9]{9,12})\b/);
      if (mAlpha) {
        const c = mAlpha[1].toUpperCase();
        const ignorar = ['CONFIRMADO','TRANSFERISTE','RECEBESTE','NOTIFICACAO','COMPROVATIVO','AUTOMATICA'];
        if (!ignorar.includes(c) && /[0-9]/.test(c)) return c;
      }
      return 'TXN-' + Date.now();
    }

    // -- 4. Extrair valor pago no SMS --
    function extrairValorLocal(texto) {
      const mTransf = texto.match(/Transferiste\s+([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
      if (mTransf) return parseFloat(mTransf[1].replace(',', '.'));
      const mReceb  = texto.match(/(?:Recebeste|Recebeu|Creditado|Depositado)\s+([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
      if (mReceb)  return parseFloat(mReceb[1].replace(',', '.'));
      const mValor  = texto.match(/Valor\s*[:.]?\s*([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
      if (mValor)  return parseFloat(mValor[1].replace(',', '.'));
      const mGeral  = texto.match(/([\d.,]+)\s*(?:MT|MZN|Mts?)\b/i);
      if (mGeral)  return parseFloat(mGeral[1].replace(',', '.'));
      return null;
    }

    const txnId    = extrairTxIdLocal(smsClean);
    const valorSMS = extrairValorLocal(smsClean);
    const preco    = Number(packagePrice);

    // -- 5. Verificar se o pagamento foi feito para os nossos números oficiais (M-Pesa 856268811 / e-Mola 864882152) --
    const NOSSOS_NUMEROS = ['856268811', '879691565', '864882152'];
    const destinoPagamento = NOSSOS_NUMEROS.find(n => smsClean.includes(n) || smsClean.includes('258' + n));
    if (!destinoPagamento) {
      return res.status(400).json({
        success: false,
        mensagem: `? Pagamento não reconhecido. O comprovativo deve mostrar transferência para uma das contas oficiais Axion:\n?? M-Pesa: 856268811 (Kelven Junior)\n?? e-Mola: 879691565 (Kelven Junior Anabela Nharrava)\n\nCertifique-se de que transferiu para a nossa conta correta.`
      });
    }

    // -- 6. Verificar valor compatével com o preço do pacote (tolerância �1 MT) --
    if (valorSMS !== null && (preco - valorSMS) > 1) {
      return res.status(400).json({
        success: false,
        mensagem: `? Valor insuficiente. O pacote escolhido custa ${preco} MT mas o comprovativo mostra apenas ${valorSMS} MT.`
      });
    }

    // -- 7. Verificar número destinatério de megas (Vodacom/Movitel/Tmcel) --
    const cleanDest = String(recipientPhone).replace(/\D/g, '').slice(-9);
    if (!cleanDest.startsWith('84') && !cleanDest.startsWith('85') && !cleanDest.startsWith('86') && !cleanDest.startsWith('87') && !cleanDest.startsWith('82') && !cleanDest.startsWith('83')) {
      return res.status(400).json({ success: false, mensagem: 'Número destinatério de Moçambique inválido (deve ser Vodacom, Movitel ou Tmcel).' });
    }

    // -- 8. Anti-fraude: bloquear reutilização do mesmo comprovativo --
    if (clientSmsHistory.has(txnId) && !txnId.startsWith('TXN-')) {
      return res.status(400).json({ success: false, mensagem: '? Este comprovativo/referência já foi utilizado anteriormente no sistema. Cada confirmação � válida apenas para 1 compra.' });
    }

    // -- 9. VALIDA��O REAL: A CONFIRMAçãO FOI REALMENTE RECEBIDA NO NOSSO M-PESA OU E-MOLA? --
    let realPay = await findOperatorPayment(txnId);

    // Se ainda não caiu no servidor, aguarda ativamente até 10 segundos (polling de 1s) para cobrir o atraso normal de rede SMS
    if (!realPay && !txnId.startsWith('TXN-')) {
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 1000));
        realPay = await findOperatorPayment(txnId);
        if (realPay) break;
      }
    }

    const orderId = `HUB-${txnId.slice(0, 8)}-${Date.now().toString().slice(-4)}`;
    const modo    = packageModo || 'diario';
    const qtyMb   = Number(packageMb) || 1024;
    const metodo  = (destinoPagamento === '879691565' || destinoPagamento === '864882152') ? 'emola' : 'mpesa';
    const metodoNome = metodo === 'emola' ? 'e-Mola' : 'M-Pesa';

    // CASO A: OPERADORA Já CONFIRMOU O RECEBIMENTO NO NOSSO TELEFONE!
    if (realPay) {
      if (realPay.usado) {
        return res.status(400).json({
          success: false,
          mensagem: '? Este comprovativo já foi confirmado e utilizado anteriormente por outro pedido.'
        });
      }

      const valOperadora = Number(realPay.valor) || valorSMS || preco;
      if (valOperadora < (preco - 1)) {
        return res.status(400).json({
          success: false,
          mensagem: `? Valor recebido pela rede (${valOperadora} MT) � menor que o preço do pacote (${preco} MT).`
        });
      }

      // Marcar SMS da operadora como usado
      realPay.usado = true;
      realPay.usadoPor = cleanDest;
      realPay.usadoEm = Date.now();
      clientSmsHistory.add(txnId);

      if (baileysEngine && typeof baileysEngine.salvarSmsPayments === 'function') {
        baileysEngine.salvarSmsPayments();
      }

      const orderDoc = {
        id: orderId,
        orderId,
        numero: cleanDest,
        cliente_solicitante: clientPhone || cleanDest,
        quantidade: qtyMb,
        valor: preco,
        valor_pago: valOperadora,
        modo,
        status: 'pending', // Despacho imediato!
        origem: 'client_hub',
        metodo,
        sms_ref: txnId,
        sms_original: smsClean.slice(0, 200),
        package_name: packageName || `${qtyMb}MB`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      splitMensalOrderIfEligible(orderDoc);
      splitDailyOrderIfEligible(orderDoc);
      handleSpecialPlanIfApplicable(orderDoc);

      inMemoryOrders.set(orderId, orderDoc);
      saveOrdersToCache();

      if (db) {
        db.collection('orders').doc(orderId).set(orderDoc).catch(e => console.warn('Firebase order save err:', e.message));
      }

      console.log(`?? [CLIENT HUB] Compra VALIDADA PELA OPERADORA: ${orderId} | ${qtyMb}MB para ${cleanDest} | ${valOperadora} MT via ${metodoNome} | Ref: ${txnId}`);

      if (baileysEngine && typeof baileysEngine.enviarNotificacaoGrupo === 'function') {
        baileysEngine.enviarNotificacaoGrupo(
          `🔔 *NOVO PEDIDO VALIDADO PELA OPERADORA (CLIENT HUB)* ⚡\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `🔑 *Ref:* \`${orderId}\`\n` +
          `📲 *Destino:* *${cleanDest}*\n` +
          `📦 *Pacote:* *${packageName || (qtyMb + 'MB')}* (${modo})\n` +
          `💰 *Valor:* *${valOperadora} MT* (${metodoNome})\n` +
          `👤 *Cliente:* *${clientPhone || cleanDest}*\n` +
          `🏢 *Origem:* Ka-Net Client Hub App\n` +
          `🕒 *Hora:* ${new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' })}\n` +
          `━━━━━━━━━━━━━━━━━━\n` +
          `🚀 *Status:* Confirmado pelo SMS da rede. Enviado para ativação imediata!`
        );
      }

      return res.json({
        success: true,
        status: 'confirmed',
        mensagem: `? Pagamento de ${valOperadora} MT confirmado oficialmente pela rede ${metodoNome}! Os seus megas estáo a ser enviados imediatamente para +258 ${cleanDest}.`,
        orderId,
        destinatario: cleanDest,
        quantidade_mb: qtyMb,
        modo,
        metodo,
        txn_id: txnId
      });
    }

    // CASO B: A CONFIRMAçãO DA OPERADORA AINDA N�O ENTROU NO SISTEMA (DELAYS DE REDE SMS)
    // Regra id�ntica ao WhatsApp: status 'aguardando_operadora' por até 3 minutos
    console.log(`? [CLIENT HUB] Ref ${txnId} aguardando SMS da operadora... Iniciando fila de validação.`);

    const orderDoc = {
      id: orderId,
      orderId,
      numero: cleanDest,
      cliente_solicitante: clientPhone || cleanDest,
      quantidade: qtyMb,
      valor: preco,
      valor_pago: valorSMS || preco,
      modo,
      status: 'aguardando_operadora', // Não envia megas até a confirmação real entrar!
      origem: 'client_hub',
      metodo,
      sms_ref: txnId,
      sms_original: smsClean.slice(0, 200),
      package_name: packageName || `${qtyMb}MB`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    splitMensalOrderIfEligible(orderDoc);
    splitDailyOrderIfEligible(orderDoc);
    handleSpecialPlanIfApplicable(orderDoc);

    inMemoryOrders.set(orderId, orderDoc);
    saveOrdersToCache();

    if (db) {
      db.collection('orders').doc(orderId).set(orderDoc).catch(e => console.warn('Firebase order save err:', e.message));
    }

    const timer = setTimeout(() => {
      if (hubAguardandoOperadora.has(txnId)) {
        hubAguardandoOperadora.delete(txnId);
        orderDoc.status = 'failed';
        orderDoc.motivo = 'Confirmação por SMS da operadora não foi recebida no tempo limite (10 min).';
        orderDoc.updatedAt = new Date().toISOString();
        inMemoryOrders.set(orderId, orderDoc);
        saveOrdersToCache();
        console.warn(`? [HUB TIMEOUT] Pedido ${orderId} cancelado: SMS da operadora não entrou em 10 minutos.`);
      }
    }, 10 * 60 * 1000);

    hubAguardandoOperadora.set(txnId, {
      orderId,
      orderDoc,
      preco,
      timer
    });

    return res.json({
      success: true,
      status: 'aguardando_operadora',
      mensagem: `? Comprovativo registado! Estamos a aguardar a confirmação oficial da rede (${metodoNome}). Assim que o SMS da operadora entrar no sistema (geralmente em 30 a 60 segundos), os seus megas ser�o enviados automaticamente. Pode acompanhar na aba 'Meus Pedidos'.`,
      orderId,
      destinatario: cleanDest,
      quantidade_mb: qtyMb,
      modo,
      metodo,
      txn_id: txnId
    });

  } catch (err) {
    console.error('[CLIENT HUB] Erro em /api/client/purchase:', err.message);
    return res.status(500).json({ success: false, mensagem: 'Erro interno do servidor. Tente novamente.' });
  }
});

// -- 20.5 Histórico de Compras do Cliente --
app.get('/api/client/orders/:phone', (req, res) => {
  const cleanPhone = String(req.params.phone || '').replace(/\D/g, '');
  const orders = [...inMemoryOrders.values()]
    .filter(o => {
      const sol = String(o.cliente_solicitante || o.remetente || '').replace(/\D/g, '');
      const num = String(o.numero || '').replace(/\D/g, '');
      return sol.includes(cleanPhone) || num.includes(cleanPhone);
    })
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 30);
  const clientPlans = [...scheduledPlans.values()].filter(p => {
    const cp = String(p.clientPhone || '').replace(/\D/g, '');
    const num = String(p.numero || '').replace(/\D/g, '');
    return cp.includes(cleanPhone) || num.includes(cleanPhone);
  });

  return res.json({ success: true, count: orders.length, orders, scheduledPlans: clientPlans });
});

// -- 20.6 Suporte Bidirecional (Cliente ? Admin) --
app.get('/api/client/support/messages/:phone', (req, res) => {
  const cleanPhone = String(req.params.phone || '').replace(/\D/g, '');
  const msgs = clientSupportMessages.filter(m => m.clientPhone === cleanPhone);
  return res.json({ success: true, messages: msgs });
});

app.post('/api/client/support/send', (req, res) => {
  const { phone, name, text, sender, isDirectAdmin, hasPaymentProof, paymentDetails } = req.body || {};
  if (!phone || !text) return res.status(400).json({ success: false, mensagem: 'Telefone e mensagem são obrigatérios.' });

  const cleanPhone = String(phone).replace(/\D/g, '');
  const msgObj = {
    id: `MSG-${Date.now()}-${Math.floor(Math.random()*1000)}`,
    clientPhone: cleanPhone,
    clientName: name || `Cliente ${cleanPhone.slice(-4)}`,
    sender: sender === 'admin' ? 'admin' : (sender === 'ai' ? 'ai' : 'client'),
    text: String(text).trim(),
    createdAt: new Date().toISOString(),
    read: sender === 'admin',
    isDirectAdmin: !!isDirectAdmin,
    hasPaymentProof: !!hasPaymentProof,
    paymentDetails: paymentDetails || null
  };

  clientSupportMessages.push(msgObj);
  if (clientSupportMessages.length > 500) clientSupportMessages.shift();

  if (isDirectAdmin || hasPaymentProof) {
    console.log(`?? [SUPORTE CLIENTE] ${cleanPhone} ${hasPaymentProof ? '?? [COMPROVATIVO]' : '????? [DIRECTO COM ADM]'}: ${msgObj.text.slice(0, 80)}`);
  }

  return res.json({ success: true, message: msgObj });
});

// -- 20.6.1 Processamento Inteligente de Comprovativo no Chat de Suporte --
app.post('/api/client/support/process-proof', async (req, res) => {
  try {
    const { phone, name, smsText } = req.body || {};
    if (!smsText) return res.status(400).json({ success: false, mensagem: 'Texto do comprovativo � obrigatério.' });

    const smsClean = String(smsText).trim();
    const cleanPhone = String(phone || '').replace(/\D/g, '');

    // 1. Detectar se � realmente um SMS de pagamento
    const temIndicador = /(Confirmado|Recebeu|Recebeste|Transferiste|Transferiu|e-Mola|eMola|M-Pesa|MPesa|TxId|Transa[�c][�a]o|Ref|PP2\d{5})/i.test(smsClean);
    const temValor = /[\d.,]+\s*(?:MT|MZN|Mts?)\b/i.test(smsClean);

    if (!temIndicador && !temValor) {
      return res.json({
        success: false,
        recognized: false,
        mensagem: 'Não foi possível reconhecer este texto como um comprovativo M-Pesa ou e-Mola.'
      });
    }

    // 2. Extrair TxId
    function extrairTxIdChat(texto) {
      const mExplicit = texto.match(/(?:ID\s*(?:da)?\s*transa[�c][�a]o|ID\s*Trans|TxId|Ref(?:er[�e]ncia)?)\s*[:.]?\s*([A-Z0-9]+(?:\.[A-Z0-9]+)*)/i);
      if (mExplicit && mExplicit[1] && mExplicit[1].length >= 6) return mExplicit[1].toUpperCase().replace(/\.$/, '');
      const mPP = texto.match(/\b(PP[0-9]{6}\.[0-9]{4}\.[A-Z0-9]{4,8})\b/i);
      if (mPP) return mPP[1].toUpperCase();
      const mConf = texto.match(/Confirmado\s+([A-Z0-9]{8,15})\b/i);
      if (mConf) { const c = mConf[1].toUpperCase(); if (!/^(258)?8[2-7]\d{7}$/.test(c)) return c; }
      const mAlpha = texto.match(/\b([A-Z][A-Z0-9]{9,12})\b/);
      if (mAlpha) {
        const c = mAlpha[1].toUpperCase();
        const ignorar = ['CONFIRMADO','TRANSFERISTE','RECEBESTE','NOTIFICACAO','COMPROVATIVO','AUTOMATICA'];
        if (!ignorar.includes(c) && /[0-9]/.test(c)) return c;
      }
      return 'TXN-' + Date.now();
    }

    // 3. Extrair Valor
    function extrairValorChat(texto) {
      const mTransf = texto.match(/Transferiste\s+([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
      if (mTransf) return parseFloat(mTransf[1].replace(',', '.'));
      const mReceb  = texto.match(/(?:Recebeste|Recebeu|Creditado|Depositado)\s+([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
      if (mReceb)  return parseFloat(mReceb[1].replace(',', '.'));
      const mValor  = texto.match(/Valor\s*[:.]?\s*([\d.,]+)\s*(?:MT|MZN|Mts?)/i);
      if (mValor)  return parseFloat(mValor[1].replace(',', '.'));
      const mGeral  = texto.match(/([\d.,]+)\s*(?:MT|MZN|Mts?)\b/i);
      if (mGeral)  return parseFloat(mGeral[1].replace(',', '.'));
      return null;
    }

    const txnId = extrairTxIdChat(smsClean);
    const valor = extrairValorChat(smsClean) || 0;
    // Detecção fi�vel por prefixo: e-Mola come�a com "ID da transacao", M-Pesa com "Confirmado DJDXXXXX"
    const isEmolaPrefix = /^(ID\s*(da\s*)?transa[c�][a�]o|Transaction\s*ID|ID\s*Trans)/i.test(smsClean.trim());
    const isMpesaPrefix = /^Confirmado\s+[A-Z0-9]{8,}|PP2\d{5}\.\d{4}/i.test(smsClean.trim());
    const isEmola = isEmolaPrefix ? true : isMpesaPrefix ? false : /e-?mola|879691565|864882152/i.test(smsClean);
    const metodo = isEmola ? 'e-Mola' : 'M-Pesa';

    // 4. Verificar se a operadora já confirmou no gateway
    let realPay = await findOperatorPayment(txnId);

    const paymentDetails = {
      txnId,
      valor,
      metodo,
      operatorConfirmed: !!realPay,
      rawSms: smsClean.slice(0, 180)
    };

    // Registar no chat do cliente como comprovativo reconhecido
    const msgObj = {
      id: `MSG-${Date.now()}-${Math.floor(Math.random()*1000)}`,
      clientPhone: cleanPhone || 'Visitante',
      clientName: name || 'Cliente Hub',
      sender: 'client',
      text: `?? [COMPROVATIVO ENVIADO]\nRef: ${txnId}\nValor: ${valor} MT (${metodo})\n\n"${smsClean.slice(0, 100)}..."`,
      createdAt: new Date().toISOString(),
      read: false,
      isDirectAdmin: true,
      hasPaymentProof: true,
      paymentDetails
    };
    clientSupportMessages.push(msgObj);
    if (clientSupportMessages.length > 500) clientSupportMessages.shift();

    let respostaTexto = '';
    if (realPay) {
      respostaTexto = `? <b>Comprovativo M-Pesa/e-Mola Reconhecido e Validado!</b><br><br>` +
        `� <b>Código/Ref:</b> <code class="text-cyan-400 font-bold">${txnId}</code><br>` +
        `� <b>Valor Recebido:</b> <b>${realPay.valor || valor} MT</b> (${metodo})<br>` +
        `� <b>Status:</b> Confirmado pelo nosso gateway de rede!<br><br>` +
        `?? O seu pagamento já está aprovado no sistema! O Administrador Kelven foi notificado para despachar ou voc� pode ir na aba <b>Loja</b> e concluir a compra com esse comprovativo.`;
    } else {
      respostaTexto = `? <b>Comprovativo de Pagamento Detectado!</b><br><br>` +
        `� <b>Código/Ref:</b> <code class="text-amber-400 font-bold">${txnId}</code><br>` +
        `� <b>Valor Identificado:</b> <b>${valor} MT</b> (${metodo})<br>` +
        `� <b>Status:</b> Registado no sistema! A aguardar o SMS oficial da operadora entrar no telem�vel gateway.<br><br>` +
        `?? <b>Atenção:</b> O sistema e o Administrador Kelven já receberam a sua confirmação. Assim que a rede entregar o SMS (30 a 60 segundos), o envio � liberado!`;
    }

    return res.json({
      success: true,
      recognized: true,
      operatorConfirmed: !!realPay,
      txnId,
      valor,
      metodo,
      respostaTexto,
      paymentDetails
    });
  } catch(e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// -- ENDPOINT: Listar Números Configurados pelos Clientes (Receptores Padrão) --
app.get(['/api/admin/recipients', '/api/recipients'], async (req, res) => {
  const token = req.headers['authorization'] || req.headers['x-master-token'] || req.query.token;
  const cleanTok = String(token || '').replace('Bearer ', '').trim();
  if (!MASTER_TOKENS.has(cleanTok) && cleanTok !== 'AxionKelven2026Secure') {
    return res.status(403).json({ error: 'Não autorizado' });
  }

  let receptores = customerServices && typeof customerServices.listarTodosReceptores === 'function'
    ? customerServices.listarTodosReceptores()
    : [];

  if (receptores.length === 0 && db) {
    try {
      const snap = await db.collection('client_default_recipients').get();
      if (!snap.empty) {
        snap.docs.forEach(doc => {
          receptores.push({ id: doc.id, ...doc.data() });
        });
      }
    } catch (e) {
      console.warn('?? [API RECIPIENTS] Erro ao consultar Firestore:', e.message);
    }
  }

  return res.json({ success: true, count: receptores.length, receptores });
});

// -- ENDPOINT: Configurar Receptor Padrão Manualmente (Admin / API) --
app.post(['/api/admin/recipients', '/api/recipients'], async (req, res) => {
  const token = req.headers['authorization'] || req.headers['x-master-token'] || req.query.token || req.body?.token;
  const cleanTok = String(token || '').replace('Bearer ', '').trim();
  if (!MASTER_TOKENS.has(cleanTok) && cleanTok !== 'AxionKelven2026Secure') {
    return res.status(403).json({ error: 'Não autorizado' });
  }

  const { pagador, pagadores, receptor, destino, ownerJid } = req.body || {};
  const targetReceptor = receptor || destino;
  const listPagadores = pagadores || (pagador ? [pagador] : [targetReceptor]);

  if (!targetReceptor) {
    return res.status(400).json({ success: false, error: 'Receptor obrigatério' });
  }

  if (customerServices && typeof customerServices.definirReceptorPadrao === 'function') {
    const result = customerServices.definirReceptorPadrao(listPagadores, targetReceptor, ownerJid);
    return res.json(result);
  }

  return res.status(500).json({ success: false, error: 'Customer services não inicializado' });
});

// -- ENDPOINT: Remover Receptor Padrão (Admin / API) --
app.delete(['/api/admin/recipients/:phone', '/api/recipients/:phone'], async (req, res) => {
  const token = req.headers['authorization'] || req.headers['x-master-token'] || req.query.token || req.body?.token;
  const cleanTok = String(token || '').replace('Bearer ', '').trim();
  if (!MASTER_TOKENS.has(cleanTok) && cleanTok !== 'AxionKelven2026Secure') {
    return res.status(403).json({ error: 'Não autorizado' });
  }

  const phone = req.params.phone;
  if (customerServices && typeof customerServices.removerReceptorPadrao === 'function') {
    const result = customerServices.removerReceptorPadrao(phone, phone);
    return res.json(result);
  }

  return res.status(500).json({ success: false, error: 'Customer services não inicializado' });
});

// -- 20.7 CRM & Suporte no Ka-Net Admin Master --
app.get('/api/admin/crm/stats', (req, res) => {
  const token = req.headers['authorization'] || req.headers['x-master-token'] || req.query.token;
  const cleanTok = String(token || '').replace('Bearer ', '').trim();
  if (!MASTER_TOKENS.has(cleanTok) && cleanTok !== 'AxionKelven2026Secure') {
    return res.status(403).json({ error: 'Não autorizado' });
  }

  const now = Date.now();
  const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

  const allClients = [...clientUsers.values()];
  const totalCadastrados = allClients.length;

  // Analisar pedidos por cliente
  const allOrders = [...inMemoryOrders.values()];
  const clientPurchases = new Map();

  allOrders.forEach(o => {
    const p = String(o.cliente_solicitante || o.remetente || o.numero || '').replace(/\D/g, '').slice(-9);
    if (!p) return;
    const time = new Date(o.createdAt || 0).getTime();
    if (!clientPurchases.has(p) || clientPurchases.get(p).lastTime < time) {
      clientPurchases.set(p, {
        lastTime: time,
        count: (clientPurchases.get(p)?.count || 0) + 1,
        totalSpent: (clientPurchases.get(p)?.totalSpent || 0) + (Number(o.valor) || 0)
      });
    }
  });

  let ativosRegulares = 0;
  let inativosMais7Dias = 0;
  const clientesDetalhados = allClients.map(c => {
    const stats = clientPurchases.get(c.phone.slice(-9)) || { lastTime: new Date(c.createdAt).getTime(), count: 0, totalSpent: 0 };
    const diasSemComprar = Math.floor((now - stats.lastTime) / (24 * 60 * 60 * 1000));
    const isAtivo = diasSemComprar <= 7;
    if (isAtivo) ativosRegulares++;
    else inativosMais7Dias++;

    return {
      phone: c.phone,
      name: c.name,
      totalCompras: stats.count,
      totalGasto: stats.totalSpent,
      diasSemComprar,
      status: isAtivo ? 'ativo' : 'inativo_7d'
    };
  });

  const totalOrders = allOrders.length;
  const totalRevenue = allOrders.reduce((acc, o) => acc + (Number(o.valor) || 0), 0);
  const openTickets = clientSupportMessages.filter(m => !m.read && m.sender === 'client').length;

  return res.json({
    success: true,
    totalCadastrados,
    totalClients: totalCadastrados,
    totalOrders,
    totalRevenue: Math.round(totalRevenue),
    openTickets,
    ativosRegulares,
    inativosMais7Dias,
    clientes: clientesDetalhados.sort((a, b) => b.totalGasto - a.totalGasto)
  });
});

app.get('/api/admin/crm/support-tickets', (req, res) => {
  // Agrupa mensagens não lidas por cliente para o Admin responder
  const grouped = {};
  clientSupportMessages.forEach(m => {
    if (!grouped[m.clientPhone]) {
      grouped[m.clientPhone] = {
        clientPhone: m.clientPhone,
        clientName: m.clientName,
        unreadCount: 0,
        lastMessage: m.text,
        lastTime: m.createdAt,
        isDirectAdmin: false,
        hasPaymentProof: false,
        paymentDetails: null,
        messages: []
      };
    }
    grouped[m.clientPhone].messages.push(m);
    if (m.isDirectAdmin) grouped[m.clientPhone].isDirectAdmin = true;
    if (m.hasPaymentProof) {
      grouped[m.clientPhone].hasPaymentProof = true;
      grouped[m.clientPhone].paymentDetails = m.paymentDetails;
    }
    if (m.sender === 'client' && !m.read) {
      grouped[m.clientPhone].unreadCount++;
    }
    grouped[m.clientPhone].lastMessage = m.text;
    grouped[m.clientPhone].lastTime = m.createdAt;
  });

  return res.json({ success: true, tickets: Object.values(grouped).sort((a, b) => new Date(b.lastTime) - new Date(a.lastTime)) });
});

app.post('/api/admin/crm/support-reply', (req, res) => {
  const clientPhone = req.body?.clientPhone || req.body?.phone;
  const text = req.body?.text || req.body?.reply || req.body?.message;
  if (!clientPhone || !text) return res.status(400).json({ success: false, mensagem: 'Telefone e resposta obrigatérios.' });

  const cleanPhone = String(clientPhone).replace(/\D/g, '');
  const msgObj = {
    id: `MSG-ADM-${Date.now()}`,
    clientPhone: cleanPhone,
    clientName: 'Administrador Ka-Net',
    sender: 'admin',
    text: String(text).trim(),
    createdAt: new Date().toISOString(),
    read: true
  };

  // Marcar anteriores do cliente como lidas
  clientSupportMessages.forEach(m => {
    if (m.clientPhone === cleanPhone && m.sender === 'client') m.read = true;
  });

  clientSupportMessages.push(msgObj);

  // Se solicitado envio também via SMS de hardware (Porta 8077 do Gateway)
  if (req.body.sendViaSms || req.body.sendSms) {
    const gatewayPort = req.body.port || process.env.SMS_GATEWAY_PORT || 8077;
    const gatewayHost = process.env.SMS_GATEWAY_HOST || '127.0.0.1';
    axios.post(`http://${gatewayHost}:${gatewayPort}/sms/send`, {
      numero: cleanPhone,
      mensagem: String(text).trim(),
      sim_slot: req.body.simSlot ? Number(req.body.simSlot) : 0
    }, { timeout: 6000 }).then(smsRes => {
      console.log(`?? [SMS SUPORTE ENVIADO] Porta ${gatewayPort} -> ${cleanPhone}:`, smsRes.data?.mensagem || 'OK');
    }).catch(err => {
      console.warn(`?? [SMS SUPORTE AVISO] Não foi possível despachar SMS na porta ${gatewayPort}:`, err.message);
    });
  }

  return res.json({ success: true, message: msgObj });
});

// -- 20.7.1 ENDPOINTS DE SMS GATEWAY (PORTA 8077 / SMS & ATENDIMENTO INTEGRADO) --
app.get(['/api/sms/status', '/api/sms/gateway/status'], async (req, res) => {
  const gatewayPort = req.query.port || process.env.SMS_GATEWAY_PORT || 8077;
  const gatewayHost = process.env.SMS_GATEWAY_HOST || '127.0.0.1';
  try {
    const response = await axios.get(`http://${gatewayHost}:${gatewayPort}/sms/status`, { timeout: 3500 });
    return res.json({ success: true, gateway: response.data });
  } catch (err) {
    return res.json({
      success: false,
      porta: Number(gatewayPort),
      mensagem: `Gateway SMS inacess�vel na porta ${gatewayPort}: ${err.message}`,
      status: 'offline'
    });
  }
});

app.get('/api/sms/gateway/payments', async (req, res) => {
  const gatewayPort = req.query.port || process.env.SMS_GATEWAY_PORT || 8077;
  const gatewayHost = process.env.SMS_GATEWAY_HOST || '127.0.0.1';
  try {
    const response = await axios.get(`http://${gatewayHost}:${gatewayPort}/sms/payments`, { timeout: 3500 });
    return res.json(response.data);
  } catch (err) {
    return res.status(502).json({ success: false, mensagem: `Erro ao buscar pagamentos SMS do gateway: ${err.message}` });
  }
});

app.get(['/api/sms/inbox', '/api/sms/gateway/inbox', '/api/sms/messages'], async (req, res) => {
  const gatewayPort = req.query.port || process.env.SMS_GATEWAY_PORT || 8077;
  const gatewayHost = process.env.SMS_GATEWAY_HOST || '127.0.0.1';
  const phone = req.query.phone || '';
  try {
    const response = await axios.get(`http://${gatewayHost}:${gatewayPort}/sms/inbox?phone=${encodeURIComponent(phone)}`, { timeout: 3500 });
    return res.json(response.data);
  } catch (err) {
    return res.status(502).json({ success: false, mensagem: `Erro ao buscar mensagens do gateway: ${err.message}` });
  }
});

app.post(['/api/sms/send', '/api/sms/gateway/send'], async (req, res) => {
  const { numero, phone, destinatario, mensagem, texto, sim_slot = 0, port } = req.body || {};
  const targetNum = numero || phone || destinatario;
  const targetText = mensagem || texto;
  const gatewayPort = port || process.env.SMS_GATEWAY_PORT || 8077;
  const gatewayHost = process.env.SMS_GATEWAY_HOST || '127.0.0.1';

  if (!targetNum || !targetText) {
    return res.status(400).json({ success: false, mensagem: 'Número de telefone e texto do SMS são obrigatérios.' });
  }

  try {
    const response = await axios.post(`http://${gatewayHost}:${gatewayPort}/sms/send`, {
      numero: targetNum,
      mensagem: targetText,
      sim_slot: Number(sim_slot) || 0
    }, { timeout: 7000 });
    return res.json(response.data);
  } catch (err) {
    console.warn(`?? [SMS GATEWAY SEND] Envio direto HTTP falhou (${err.message}). Adicionando � fila da Nuvem.`);
    if (smsSalesEngine && typeof smsSalesEngine.sendSms === 'function') {
      const qRes = await smsSalesEngine.sendSms(targetNum, targetText, Number(sim_slot) || 0);
      return res.json({ success: true, queued: true, mensagem: 'SMS adicionado � fila da Nuvem para despacho pelo celular Gateway', ...qRes });
    }
    return res.status(502).json({
      success: false,
      mensagem: `Falha ao despachar SMS via Gateway (Porta ${gatewayPort}): ${err.response?.data?.mensagem || err.message}`
    });
  }
});

// -- 20.7.1 CONFIRMAçãO DE ENVIO DE SMS PELO GATEWAY ANDROID (PORTA 8090) --
app.post(['/api/sms/outgoing/confirm', '/api/sms/confirm'], (req, res) => {
  const { id, success, error } = req.body || {};
  if (smsSalesEngine && typeof smsSalesEngine.confirmSmsSent === 'function') {
    smsSalesEngine.confirmSmsSent(id, success !== false, error);
  }
  return res.json({ success: true, mensagem: 'Status do SMS confirmado com sucesso' });
});

// -- 20.7.1.1 CONSULTA DE SMS PENDENTES PARA ENVIO PELO GATEWAY --
app.get('/api/sms/outgoing/pending', (req, res) => {
  if (smsSalesEngine && typeof smsSalesEngine.getNextPendingSms === 'function') {
    const item = smsSalesEngine.getNextPendingSms(null, true);
    return res.json({ success: true, pending_sms: item });
  }
  return res.json({ success: true, pending_sms: null });
});

// -- 20.7.2 WEBHOOK DE RECEBIMENTO DE SMS DOS CLIENTES (BOT DE VENDAS AUTOMÁTICO) --
// -- CHAMADA PERDIDA: Registo e resposta SMS automático ----------------------
// POST /api/calls/missed  ? recebe chamada perdida do gateway Android
app.post('/api/calls/missed', async (req, res) => {
  try {
    const { numero, port, sim_slot, timestamp } = req.body || {};
    if (!numero) return res.status(400).json({ success: false, mensagem: 'Campo obrigatorio: numero' });

    const cleanNum = String(numero).replace(/\D/g, '').slice(-9);
    const originPort = port ? Number(port) : null;
    const originSlot = sim_slot !== undefined ? Number(sim_slot) : 0;
    const ts = timestamp || Date.now();

    console.log(`?? [CHAMADA PERDIDA] De: ${cleanNum} | Porta: ${originPort || 'Auto'} | ${new Date(ts).toISOString()}`);

    // Guardar registo no Firestore
    if (db) {
      db.collection('missed_calls').add({
        numero: cleanNum,
        port: originPort,
        sim_slot: originSlot,
        timestamp: new Date(ts).toISOString(),
        respondido: false
      }).catch(e => console.warn('?? [FIREBASE] Erro ao guardar chamada perdida:', e.message));
    }

    // Notificar grupo WhatsApp (se baileys estiver activo)
    if (baileysEngine && typeof baileysEngine.enviarNotificacaoGrupo === 'function') {
      baileysEngine.enviarNotificacaoGrupo(
        `📞 *CHAMADA PERDIDA* — Axion\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `📲 *Número:* *${cleanNum}*\n` +
        `📱 *Porta:* ${originPort || 'Auto'}\n` +
        `🕒 *Hora:* ${new Date(ts).toLocaleTimeString('pt-MZ')}\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `💬 SMS automático enviado ao cliente!`
      );
    }

    return res.json({ success: true, mensagem: `Chamada perdida de ${cleanNum} registada. SMS automatico enviado.` });
  } catch (err) {
    console.error('? [CALLS MISSED ERRO]:', err.message);
    return res.status(500).json({ success: false, mensagem: err.message });
  }
});

app.post(['/api/sms/incoming', '/api/sms/webhook'], async (req, res) => {
  const { sender, remetente, phone, body, text, mensagem, port, sim_slot, simSlot } = req.body || {};
  const cleanSender = sender || remetente || phone;
  const cleanBody = body || text || mensagem;

  if (!cleanSender || !cleanBody) {
    return res.status(400).json({ success: false, mensagem: 'Remetente e mensagem são obrigatérios.' });
  }

  const originPort = port ? Number(port) : null;
  const originSlot = sim_slot !== undefined ? Number(sim_slot) : (simSlot !== undefined ? Number(simSlot) : 0);

  console.log(`?? [SMS WEBHOOK RECEBIDO] Porta: ${originPort || 'Auto'} (SIM ${originSlot + 1}) | De: ${cleanSender} | Texto: ${cleanBody.substring(0, 60)}`);

  if (smsSalesEngine) {
    smsSalesEngine.processIncomingCustomerSms({
      sender: cleanSender,
      body: cleanBody,
      port: originPort,
      simSlot: originSlot,
      inMemoryPayments
    }).catch(err => {
      console.error('? [SMS SALES ENGINE ERRO]:', err.message);
    });
  }

  return res.json({ success: true, mensagem: 'SMS processado pelo Bot de Vendas Ka-Net!' });
});

// -- 20.8 Motor de Alertas de Expiração (D-3 e D-0) & Planos Faseados/Renov�veis --
const clientRemindersSent = new Set(); // chave: `${orderId}_D3` ou `${orderId}_D0`

function processClientPackageReminders() {
  const now = Date.now();
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  for (const order of inMemoryOrders.values()) {
    if (!order.createdAt) continue;
    const modo = (order.modo || '').toLowerCase();
    
    // Determinar duração do pacote em dias
    let duracaoDias = 0;
    if (modo === 'semanal') duracaoDias = 7;
    else if (modo === 'mensal') duracaoDias = 30;
    else if (modo === 'tudo_top' || modo === 'ilimitado') duracaoDias = 30;
    else continue; // diários não precisam de lembrete D-3

    const createdAtTime = new Date(order.createdAt).getTime();
    const dataExpiracaoTime = createdAtTime + (duracaoDias * ONE_DAY_MS);
    const diasRestantes = Math.ceil((dataExpiracaoTime - now) / ONE_DAY_MS);

    const clientPhone = String(order.cliente_solicitante || order.remetente || order.numero || '').replace(/\D/g, '');
    if (!clientPhone) continue;

    // 1. Alerta Faltando 3 Dias (D-3)
    if (diasRestantes === 3) {
      const reminderKey = `${order.id || order.orderId}_D3`;
      if (!order.reminderD3Sent && !clientRemindersSent.has(reminderKey)) {
        clientRemindersSent.add(reminderKey);
        order.reminderD3Sent = true;
        saveOrdersToCache();

        const textoD3 = `⏳ [Ka-Net Lembrete]: Olá! O seu pacote ${order.quantidade}MB (${modo.toUpperCase()}) expira em 3 dias. Para continuar conectado sem interrupções, renove já no seu Ka-Net Client Hub ou via WhatsApp!`;

        // Salvar mensagem no chat de suporte do app para o cliente ver imediatamente
        clientSupportMessages.push({
          id: `REMINDER-${Date.now()}`,
          clientPhone,
          clientName: 'Ka-Net Notificações',
          sender: 'admin',
          text: textoD3,
          createdAt: new Date().toISOString(),
          read: false
        });

        // Enviar via WhatsApp se o motor Baileys estiver conectado
        if (baileysEngine && typeof baileysEngine.enviarMensagemTexto === 'function') {
          baileysEngine.enviarMensagemTexto(`258${clientPhone.slice(-9)}@s.whatsapp.net`, textoD3).catch(() => {});
        }

        console.log(`? [LEMBRETE D-3] Enviado para ${clientPhone} referente ao pedido ${order.id}`);
      }
    }

    // 2. Alerta no Pr�prio Dia de Expiração (D-0) � APENAS no pr�prio dia (não em pedidos antigos)
    if (diasRestantes === 0 && (now - createdAtTime) <= (duracaoDias + 1) * ONE_DAY_MS) {
      const reminderKey = `${order.id || order.orderId}_D0`;
      if (!order.reminderD0Sent && !clientRemindersSent.has(reminderKey)) {
        clientRemindersSent.add(reminderKey);
        order.reminderD0Sent = true;
        saveOrdersToCache();

        const textoD0 = `🚨 [Ka-Net Urgente]: O seu pacote ${order.quantidade}MB (${modo.toUpperCase()}) expira hoje! Evite ficar sem internet, ative agora um novo pacote no seu aplicativo Axion!`;

        clientSupportMessages.push({
          id: `REMINDER-D0-${Date.now()}`,
          clientPhone,
          clientName: 'Ka-Net Notificações',
          sender: 'admin',
          text: textoD0,
          createdAt: new Date().toISOString(),
          read: false
        });

        if (baileysEngine && typeof baileysEngine.enviarMensagemTexto === 'function') {
          baileysEngine.enviarMensagemTexto(`258${clientPhone.slice(-9)}@s.whatsapp.net`, textoD0).catch(() => {});
        }

        console.log(`?? [LEMBRETE D-0] Enviado para ${clientPhone} referente ao pedido ${order.id}`);
      }
    }
  }
}

// Executar verificação de lembretes a cada 1 hora
setInterval(processClientPackageReminders, 60 * 60 * 1000);
// Executar primeira checagem após 15 segundos do boot
setTimeout(processClientPackageReminders, 15000);

// ------------------------------------------------------------------------------
// --- 20.9 MOTOR DE PLANOS AGENDADOS: RENOVÁVEL & FASEADO --------------------
// ------------------------------------------------------------------------------
//
// RENOVÁVEL: Envia MB inicial no momento da compra + MB_diaria cada dia seguinte
//            1 hora mais cedo que o dia anterior.
//            Ex: Compra 3GB+700 às 10h ? agora envia 3072MB inicial
//                Dia 1 ? 09h ? 100MB | Dia 2 ? 08h ? 100MB | ... por 7 dias
//
// FASEADO:   Envia 1GB por dia até esgotar o total.
//            Dia 0 ? agora ? 1024MB | Dia 1 ? 1h antes ? 1024MB | ...
//            Ex: 5GB Faseado (5�1024MB) | 10GB Faseado (10�1024MB)
// ------------------------------------------------------------------------------

const PLANS_CACHE_FILE = path.join(__dirname, 'cache_scheduled_plans.json');
const PLANS_SEED_FILE  = path.join(__dirname, 'plans_seed.json');
const scheduledPlans   = new Map(); // planId ? planDoc

// -- Tabela Oficial de Planos Especiais com Fallback Permanente ---------------
const DEFAULT_PLANOS_ESPECIAIS = {
  "110":  { nome: "♻️ 3GB+700 (Renovação)",   tipo: "renovavel",      total: 3772,  inicial: 3072,  diaria: 100  },
  "170":  { nome: "♻️ 5GB+700 (Renovação)",   tipo: "renovavel",      total: 5820,  inicial: 5120,  diaria: 100  },
  "260":  { nome: "♻️ 8GB+700 (Renovação)",   tipo: "renovavel",      total: 8892,  inicial: 8192,  diaria: 100  },
  "320":  { nome: "♻️ 10GB+700 (Renovação)",  tipo: "renovavel",      total: 10940, inicial: 10240, diaria: 100  },
  "155":  { nome: "📉 5GB Faseado (1GB/dia)",  tipo: "faseado",        total: 5120,  inicial: 1024,  diaria: 1024 },
  "305":  { nome: "📉 10GB Faseado (1GB/dia)", tipo: "faseado",        total: 10240, inicial: 1024,  diaria: 1024 },
  "450":  { nome: "📉 15GB Faseado (1GB/dia)", tipo: "faseado",        total: 15360, inicial: 1024,  diaria: 1024 },
  "600":  { nome: "📉 20GB Faseado (1GB/dia)", tipo: "faseado",        total: 20480, inicial: 1024,  diaria: 1024 },
  "295":  { nome: "📆 10GB Faseado Mensal",    tipo: "faseado_mensal", total: 10240, inicial: 1024,  diaria: 1024 },
  "590":  { nome: "📆 20GB Faseado Mensal",    tipo: "faseado_mensal", total: 20480, inicial: 1024,  diaria: 1024 },
  "890":  { nome: "📆 30GB Faseado Mensal",    tipo: "faseado_mensal", total: 30720, inicial: 1024,  diaria: 1024 }
};

function getPlanosEspeciaisConfig(groupJid = null) {
  let planos = {};
  let cfg = null;
  try {
    const p1 = path.join(__dirname, 'bot_config.js');
    if (fs.existsSync(p1)) {
      delete require.cache[require.resolve(p1)];
      cfg = require(p1);
      if (cfg && cfg.PLANOS_ESPECIAIS) planos = { ...cfg.PLANOS_ESPECIAIS };
    }
  } catch(e) { console.warn('?? [CONFIG] Falha ao carregar PLANOS_ESPECIAIS de ./bot_config.js:', e.message); }
  if (!cfg) {
    try {
      const p2 = path.resolve(__dirname, '..', 'bot_config.js');
      if (fs.existsSync(p2)) {
        delete require.cache[require.resolve(p2)];
        cfg = require(p2);
        if (cfg && cfg.PLANOS_ESPECIAIS) planos = { ...cfg.PLANOS_ESPECIAIS };
      }
    } catch(e) { console.warn('?? [CONFIG] Falha ao carregar PLANOS_ESPECIAIS de ../bot_config.js:', e.message); }
  }
  const base = Object.keys(planos).length > 0 ? { ...planos } : { ...DEFAULT_PLANOS_ESPECIAIS };
  // Incluir pacotes de 2 dias (1 atualização) e 3 dias (2 atualizações) da tabela geral e do grupo
  const appendMultiDia = (tabs) => {
    if (!tabs) return;
    for (const cat of ['2dias', '3dias']) {
      if (tabs[cat]) {
        const diasRenov = cat === '2dias' ? 1 : 2;
        for (const [k, pkg] of Object.entries(tabs[cat])) {
          const ini = pkg.inicial || pkg.quantidade_mb || pkg.quantidade || 1024;
          const dia = pkg.diaria || 100;
          base[k] = {
            nome: pkg.nome || `${ini}MB (${cat})`,
            tipo: cat,
            inicial: ini,
            diaria: dia,
            total: pkg.total || (ini + dia * diasRenov)
          };
        }
      }
    }
  };
  if (cfg && cfg.TABELAS) appendMultiDia(cfg.TABELAS);
  if (groupJid && cfg && cfg.TABELAS_GRUPO && cfg.TABELAS_GRUPO[groupJid]) {
    const grp = cfg.TABELAS_GRUPO[groupJid];
    appendMultiDia(grp.TABELAS || grp);
    if (grp.PLANOS_ESPECIAIS) Object.assign(base, grp.PLANOS_ESPECIAIS);
  }
  return base;
}

// -- Persist�ncia --------------------------------------------------------------
function loadScheduledPlans() {
  if (axionRedis.isRedisAvailable()) {
    axionRedis.loadAllPlans().then(plans => {
      if (plans && plans.length > 0) {
        plans.forEach(p => { if (p && p.planId && p.status === 'ativo') scheduledPlans.set(p.planId, p); });
        console.log(`📦 [REDIS] ${scheduledPlans.size} planos activos restaurados do Redis.`);
        return;
      }
      _loadScheduledPlansFromFile();
    }).catch(() => _loadScheduledPlansFromFile());
  } else {
    _loadScheduledPlansFromFile();
  }
}

function _loadScheduledPlansFromFile() {
  try {
    let loaded = 0;
    if (fs.existsSync(PLANS_CACHE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PLANS_CACHE_FILE, 'utf8'));
      for (const [id, plan] of Object.entries(raw)) {
        if (plan.status === 'ativo') { scheduledPlans.set(id, plan); loaded++; }
      }
      console.log(`📦 [PLANOS] ${scheduledPlans.size} planos activos carregados do cache local.`);
    }
    if (loaded === 0 && fs.existsSync(PLANS_SEED_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PLANS_SEED_FILE, 'utf8'));
      for (const [id, plan] of Object.entries(raw)) {
        if (plan.status === 'ativo') scheduledPlans.set(id, plan);
      }
      console.log(`🌱 [SEED PLANOS] ${scheduledPlans.size} planos activos restaurados da semente permanente.`);
    }
  } catch(e) { console.warn('⚠️  [PLANOS] Erro ao carregar cache local:', e.message); }
}

function saveScheduledPlans() {
  try {
    const obj = {};
    for (const [id, plan] of scheduledPlans.entries()) {
      obj[id] = plan;
      if (db) {
        db.collection('scheduled_plans').doc(id).set(plan).catch(e =>
          console.warn('Firebase scheduled_plan save err:', e.message)
        );
      }
    }
    fs.writeFileSync(PLANS_CACHE_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch(e) { console.warn('⚠️  [PLANOS] Erro ao guardar cache:', e.message); }
  // Guardar planos no Redis em background
  if (axionRedis.isRedisAvailable()) {
    const plansArr = Array.from(scheduledPlans.values());
    axionRedis.saveAllPlans(plansArr)
      .catch(e => console.warn('⚠️  [REDIS] Falha ao guardar planos:', e.message));
  }
}

loadScheduledPlans();

// -- Helper: Calcular próxima hora de entrega ----------------------------------
function calcularProximaEntrega(plan, baseDate) {
  const now = baseDate || new Date();

  // Extrair hora e minutos em Maputo (UTC+2) de forma robusta
  // — funciona independentemente do fuso local do servidor (Render usa UTC)
  const maputoStr = now.toLocaleString('en-US', {
    timeZone: 'Africa/Maputo',
    hour: '2-digit', minute: '2-digit',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour12: false
  });
  // Formato en-US: MM/DD/YYYY, HH:MM
  const parts = maputoStr.match(/(\d+)\/(\d+)\/(\d+),\s*(\d+):(\d+)/);
  const horaMaputo = parseInt(parts[4]);
  const minMaputo  = parseInt(parts[5]);
  const diaMaputo  = parseInt(parts[2]);
  const mesMaputo  = parseInt(parts[1]) - 1; // JS months 0-based
  const anoMaputo  = parseInt(parts[3]);

  if (plan.hora_preferida) {
    // Usar hora definida pelo cliente (ex: "07:00") em Maputo (UTC+2)
    const [h, m] = plan.hora_preferida.split(':').map(Number);
    // Amanha as h:m de Maputo = UTC equivalente (Maputo = UTC+2)
    return new Date(Date.UTC(anoMaputo, mesMaputo, diaMaputo + 1, h - 2, m || 0, 0, 0));
  } else {
    // Padrao: 1h antes da hora de compra (em Maputo), minimo 01:00 Maputo
    const horaEntregaMaputo = Math.max(1, horaMaputo - 1);
    return new Date(Date.UTC(anoMaputo, mesMaputo, diaMaputo + 1, horaEntregaMaputo - 2, minMaputo, 0, 0));
  }
}

// -- Criar Plano ---------------------------------------------------------------
function criarPlano({ numero, tipo, total_mb, mb_inicial, mb_diaria, valor, sms_ref, clientPhone, hora_preferida }) {
  const planId   = `PLAN-${tipo.toUpperCase()}-${Date.now()}-${Math.floor(Math.random()*1000)}`;
  const now      = new Date();

  // Total de entregas diárias adicionais após a entrega inicial
  const entregas_diarias_total = Math.max(1, Math.round((total_mb - (mb_inicial || mb_diaria)) / mb_diaria));

  // Próxima entrega usando o helper (respeita hora_preferida do cliente)
  const proxima = calcularProximaEntrega({ hora_preferida }, now);
  proxima.setSeconds(0);
  proxima.setMilliseconds(0);

  const plan = {
    planId,
    numero:      String(numero).replace(/\D/g, '').slice(-9),
    clientPhone: clientPhone || String(numero).replace(/\D/g, '').slice(-9),
    tipo,       // 'renovavel' | 'faseado' | 'faseado_mensal'
    total_mb,
    mb_inicial:  mb_inicial || mb_diaria,
    mb_diaria,
    hora_preferida: hora_preferida || null,  // ex: "07:00" (faseado_mensal)
    entregas_diarias_total,
    entregas_feitas: 0,
    saldo_mb:    total_mb - (mb_inicial || mb_diaria), // saldo após entrega inicial
    valor,
    sms_ref:     sms_ref || '',
    hora_compra: now.toISOString(),
    proxima_entrega: proxima.toISOString(),
    // Campos específicos do faseado_mensal
    aguardando_confirmacao: false,
    confirmacao_expira_em:  null,
    historico: [],
    status: 'ativo',
    createdAt: now.toISOString()
  };

  scheduledPlans.set(planId, plan);
  saveScheduledPlans();
  console.log(`? [PLANO ${tipo.toUpperCase()}] Criado: ${planId} | Total: ${total_mb}MB | Inicial: ${mb_inicial}MB | Diária: ${mb_diaria}MB/dia | Total dias: ${entregas_diarias_total} | Próxima: ${proxima.toISOString()}`);
  return plan;
}


// -- Detector e Ativador Automático de Planos Especiais ------------------------
function handleSpecialPlanIfApplicable(orderDoc) {
  if (!orderDoc || orderDoc.isSpecialPlanHandled) return false;
  const modoRaw = String(orderDoc.modo || '').toLowerCase().trim();
  const origemRaw = String(orderDoc.origem || '').toLowerCase().trim();
  const idRaw = String(orderDoc.orderId || orderDoc.id || '').toUpperCase();
  if (
    modoRaw === 'saldo' ||
    modoRaw === 'ilimitado' ||
    modoRaw === 'tudo_top' ||
    modoRaw === 'mensal' ||
    modoRaw === 'semanal' ||
    modoRaw === 'diario' ||
    modoRaw === '24hrs' ||
    modoRaw === '24h' ||
    origemRaw === 'fornecimento' ||
    idRaw.startsWith('FORN-')
  ) {
    return false;
  }
  const val = Number(orderDoc.valor) || Number(orderDoc.valor_pago);
  const planos = getPlanosEspeciaisConfig(orderDoc.jid);
  const vKey = val ? String(Math.round(val)) : null;

  let plano = vKey ? planos[vKey] : null;

  // Fallback por nome do pacote ou modo se o valor exato divergir
  if (!plano) {
    const modoLower = String(orderDoc.modo || '').toLowerCase();
    const pkgLower = String(orderDoc.package_name || '').toLowerCase();
    if (modoLower === '2dias' || pkgLower.includes('2 dias') || pkgLower.includes('2dias')) {
      const matchKey = Object.keys(planos).find(k => planos[k].tipo === '2dias');
      if (matchKey) plano = planos[matchKey];
    } else if (modoLower === '3dias' || pkgLower.includes('3 dias') || pkgLower.includes('3dias') || pkgLower.includes('72h')) {
      const matchKey = Object.keys(planos).find(k => planos[k].tipo === '3dias');
      if (matchKey) plano = planos[matchKey];
    } else if (modoLower === 'faseado' || pkgLower.includes('faseado')) {
      const matchKey = Object.keys(planos).find(k => planos[k].tipo === 'faseado' && (orderDoc.quantidade >= planos[k].total * 0.8));
      if (matchKey) plano = planos[matchKey];
    } else if (modoLower.includes('renov') || pkgLower.includes('renov')) {
      const matchKey = Object.keys(planos).find(k => (planos[k].tipo === 'renovacao' || planos[k].tipo === 'renovavel') && (orderDoc.quantidade >= planos[k].total * 0.8));
      if (matchKey) plano = planos[matchKey];
    }
  }

  if (plano && (plano.tipo === 'renovacao' || plano.tipo === 'renovavel' || plano.tipo === '2dias' || plano.tipo === '3dias' || plano.tipo === 'faseado' || plano.tipo === 'faseado_mensal')) {
    orderDoc.isSpecialPlanHandled = true;
    const tipo = (plano.tipo === 'renovacao' || plano.tipo === 'renovavel') ? 'renovavel'
               : plano.tipo === '2dias' ? '2dias'
               : plano.tipo === '3dias' ? '3dias'
               : plano.tipo === 'faseado_mensal' ? 'faseado_mensal'
               : 'faseado';
    const mbInicial = plano.inicial || 1024;
    const mbDiaria  = plano.diaria  || (tipo === 'faseado' || tipo === 'faseado_mensal' ? 1024 : 100);
    const numRenovs = tipo === '2dias' ? 1 : tipo === '3dias' ? 2 : tipo === 'renovavel' ? 7 : 4;
    const totalMb   = plano.total   || (mbInicial + (mbDiaria * numRenovs));
    const labelTipo = tipo === '2dias' ? '2 Dias (24h)'
                    : tipo === '3dias' ? '3 Dias (72h)'
                    : tipo === 'faseado_mensal' ? 'Faseado Mensal'
                    : tipo === 'faseado' ? 'Faseado'
                    : 'Renovável';

    // ?? CRÍTICO: Todos os planos especiais enviam a Fase 1 como pacote DIÁRIO normal
    // pelas portas diárias disponíveis (8023, 8025, etc.)
    orderDoc.quantidade = mbInicial;
    orderDoc.origem = tipo;
    orderDoc.modo = 'diario';
    orderDoc.targetPort = null;
    orderDoc.input_val = '';
    orderDoc.remetente = `Axion ${labelTipo} (Fase 1)`;

    // Criar o plano agendado para as próximas entregas
    const plan = criarPlano({
      numero: orderDoc.numero,
      tipo,
      total_mb: totalMb,
      mb_inicial: mbInicial,
      mb_diaria: mbDiaria,
      valor: val || plano.preco || 0,
      sms_ref: orderDoc.sms_ref || orderDoc.orderId,
      clientPhone: orderDoc.cliente_solicitante || orderDoc.numero
    });

    console.log(`? [PLANO ESPECIAL DETECTADO] Ordem ${orderDoc.orderId} (${val || 0}MT) configurada como ${tipo.toUpperCase()}!`);
    console.log(`   ?? Entrega Inicial: ${mbInicial}MB (enviando agora via celular diário)`);
    console.log(`   ? Próximas entregas: ${plan.mb_diaria}MB/dia | Total: ${plan.entregas_diarias_total} dias | Próxima: ${plan.proxima_entrega}`);


    // Notificar cliente no WhatsApp com explicação detalhada, clara e tranquilizadora do plano
    let clientJid = orderDoc.jid;
    if (!clientJid && baileysEngine && typeof baileysEngine.getJidForOrder === 'function') {
      clientJid = baileysEngine.getJidForOrder(orderDoc.id || orderDoc.orderId);
    }
    if (!clientJid && (orderDoc.cliente_solicitante || orderDoc.numero)) {
      const p = String(orderDoc.cliente_solicitante || orderDoc.numero).replace(/\D/g, '').slice(-9);
      clientJid = `258${p}@s.whatsapp.net`;
    }

    if (clientJid && baileysEngine && typeof baileysEngine.enviarMensagemTexto === 'function') {
      const horaProx = new Date(plan.proxima_entrega).toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo', hour: '2-digit', minute: '2-digit' });
      const msgTexto = tipo === 'faseado'
        ? `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
          `  ⚡ *PLANO FASEADO ACTIVADO!* 🚀\n` +
          `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
          `Olá! Muito obrigado pela sua preferência. O seu plano *${plano.nome}* foi configurado com sucesso:\n\n` +
          `1️⃣ *1ª Fase (Hoje):* *${(mbInicial/1024).toFixed(1)} GB* (Acaba de ser enviado para a sua linha!)\n` +
          `📦 *Próximas Fases:* *${plan.entregas_diarias_total} entregas diárias de ${(mbDiaria/1024).toFixed(1)} GB*\n` +
          `⏰ *Próximo Envio:* *Amanhã às ${horaProx}*\n` +
          `📲 *Destino:* *${orderDoc.numero}*\n` +
          `📊 *Total Contratado:* *${(totalMb/1024).toFixed(1)} GB*\n\n` +
          `💡 *Como funciona o Plano Faseado?\n` +
          `• A cada dia, o nosso sistema envia uma nova fase de ${(mbDiaria/1024).toFixed(1)} GB para si.\n` +
          `• O envio é feito automaticamente *1 hora antes* do anterior expirar, para que os seus megas acumulem e nunca fique sem internet.\n` +
          `• Você receberá uma notificação aqui no WhatsApp a cada fase entregue!\n\n` +
          `📞 *Dúvidas ou Suporte:* Responda a esta mensagem ou envie *Suporte*.`
        : `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
          `  ⚡ *PLANO ${labelTipo.toUpperCase()} ACTIVADO!* 🚀\n` +
          `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
          `Olá! Muito obrigado pela sua preferência. O seu plano *${plano.nome}* foi configurado com sucesso:\n\n` +
          `1️⃣ *Carga Inicial (Hoje):* *${(mbInicial/1024).toFixed(1)} GB* (Acaba de ser enviado para a sua linha!)\n` +
          `📦 *Atualizações Automáticas:* *${plan.entregas_diarias_total} ${plan.entregas_diarias_total === 1 ? 'atualização' : 'atualizações'} de ${mbDiaria} MB*\n` +
          `⏰ *Próximo Envio:* *Amanhã às ${horaProx}*\n` +
          `📲 *Destino:* *${orderDoc.numero}*\n` +
          `📊 *Total Contratado:* *${(totalMb/1024).toFixed(1)} GB*\n\n` +
          `💡 *Como funciona?\n` +
          `• Enviamos hoje a sua carga principal de ${(mbInicial/1024).toFixed(1)} GB.\n` +
          `• Nos próximos *${plan.entregas_diarias_total} ${plan.entregas_diarias_total === 1 ? 'dia' : 'dias'}*, o sistema transfere *${mbDiaria} MB* cerca de 1 hora antes de expirar para renovar e acumular a validade do seu saldo.\n` +
          `• Você receberá uma notificação aqui no WhatsApp a cada atualização!\n\n` +
          `📞 *Dúvidas ou Suporte:* Responda a esta mensagem ou envie *Suporte*.`;

      baileysEngine.enviarMensagemTexto(clientJid, msgTexto).catch(() => {});
    }

    return true;
  }
  return false;
}

// -- Executar entrega diária agendada ------------------------------------------
async function executarEntregaPlano(planId) {
  const plan = scheduledPlans.get(planId);
  if (!plan || plan.status !== 'ativo') return;

  const entregaN = plan.entregas_feitas + 1;
  const orderId  = `${planId}-D${entregaN}`;
  const timestamp = new Date().toISOString();

  // Resetar flags de confirmação (faseado_mensal)
  plan.aguardando_confirmacao = false;
  plan.confirmacao_expira_em  = null;

  const isFaseadoMensal = plan.tipo === 'faseado_mensal';
  const labelTipo = isFaseadoMensal ? 'Faseado Mensal' : plan.tipo === 'faseado' ? 'Faseado' : 'Renovável';

  // Criar ordem diária normal na fila de processamento
  const orderDoc = {
    orderId,
    id:       orderId,
    numero:   plan.numero,
    quantidade: plan.mb_diaria,
    valor:    0, // já pago na compra inicial
    valor_pago: 0,
    modo:     'diario', // USSD diário padrão
    targetPort: null,   // Qualquer porta diária apta pega na hora
    status:   'pending',
    origem:   plan.tipo,
    planId,
    remetente: `Ka-Net Auto (${isFaseadoMensal ? `${labelTipo} - Entrega ${entregaN}` : plan.tipo === 'faseado' ? `Fase ${entregaN + 1}` : `Renovação ${entregaN}`})`,
    createdAt: timestamp,
    updatedAt: timestamp
  };

  inMemoryOrders.set(orderId, orderDoc);

  // Guardar referência da última entrega para monitorizar se foi bem sucedida
  plan.ultima_entrega_orderId = orderId;
  plan.ultima_entrega_tentativas = 0;

  saveOrdersToCache();

  if (db) {
    db.collection('orders').doc(orderId).set(orderDoc).catch(e =>
      console.warn('Firebase plan order err:', e.message));
  }

  // Registar no histórico do plano
  plan.historico.push({ entrega: entregaN, orderId, timestamp, mb: plan.mb_diaria });
  plan.entregas_feitas = entregaN;

  // Atualizar saldo_mb (para faseado_mensal e saque)
  if (plan.saldo_mb !== undefined) {
    plan.saldo_mb = Math.max(0, plan.saldo_mb - plan.mb_diaria);
  }

  // Verificar se o plano terminou (faseado_mensal usa saldo_mb, outros usam contagem)
  const isFinal = plan.tipo === 'faseado_mensal'
    ? (plan.saldo_mb !== undefined ? plan.saldo_mb <= 0 : plan.entregas_feitas >= plan.entregas_diarias_total)
    : plan.entregas_feitas >= plan.entregas_diarias_total;

  const label = plan.tipo === 'faseado_mensal'
    ? `Entrega ${entregaN} (Saldo: ${plan.saldo_mb !== undefined ? (plan.saldo_mb >= 1024 ? (plan.saldo_mb/1024).toFixed(1)+'GB' : plan.saldo_mb+'MB') : 'N/A'})`
    : plan.tipo === 'faseado'
      ? `Fase ${entregaN + 1}/${plan.entregas_diarias_total + 1}`
      : `Renovação ${entregaN}/${plan.entregas_diarias_total}`;
  console.log(`?? [PLANO ${plan.tipo.toUpperCase()}] ${label} ? ${plan.mb_diaria}MB ? ${plan.numero} | Ordem: ${orderId}`);

  // Calcular próxima hora de envio usando o helper (respeita hora_preferida)
  const proxima = calcularProximaEntrega(plan);
  proxima.setSeconds(0);
  proxima.setMilliseconds(0);
  plan.proxima_entrega = proxima.toISOString();

  const horaProx = proxima.toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo', hour: '2-digit', minute: '2-digit' });
  const restantes = plan.tipo === 'faseado_mensal'
    ? (plan.saldo_mb !== undefined ? Math.ceil(plan.saldo_mb / plan.mb_diaria) : 0)
    : plan.entregas_diarias_total - plan.entregas_feitas;
  const saldoFormatado = plan.saldo_mb !== undefined
    ? (plan.saldo_mb >= 1024 ? `${(plan.saldo_mb/1024).toFixed(1)}GB` : `${plan.saldo_mb}MB`)
    : null;

  let textoNotif = '';
  if (plan.tipo === 'faseado_mensal') {
    if (isFinal) {
      textoNotif = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                   `  🎉 *PLANO FASEADO MENSAL CONCLUÍDO!* 🎉\n` +
                   `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                   `Olá! Acabámos de enviar os seus últimos *${(plan.mb_diaria/1024).toFixed(1)} GB* para o número *${plan.numero}*!\n\n` +
                   `? *Total Entregue:* *${(plan.total_mb/1024).toFixed(1)} GB*\n` +
                   `? O seu Plano Faseado Mensal foi concluído com sucesso.\n\n` +
                   `Muito obrigado pela confiança na *Ka-Net*!`;
    } else {
      textoNotif = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                   `  ⚡ *ENTREGA FASEADA MENSAL REALIZADA!* 📦\n` +
                   `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                   `Olá! Acabámos de enviar *${(plan.mb_diaria/1024).toFixed(1)} GB* para o número *${plan.numero}*.\n\n` +
                   `📊 *Estado do seu Plano:*\n` +
                   `� *Saldo Restante:* ${saldoFormatado || 'N/A'}\n` +
                   `� *Aprox. dias restantes:* ${restantes} dia(s)\n` +
                   `� *Próxima confirmação:* Amanhã às *${horaProx}*\n\n` +
                   `💡 *Lembre-se:* Amanhã vamos perguntar se quer receber. Responda *SIM*, *N�O*, ou use *sacar Xgb* para sacar quando quiser.\n\n` +
                   `? _Boa navegação!_`;
    }
  } else if (plan.tipo === 'faseado') {

    if (isFinal) {
      textoNotif = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                   `  🎉 *PLANO FASEADO CONCLUÍDO!* 🎉\n` +
                   `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                   `Olá! Acabámos de enviar a *última Fase (${label})* de *${(plan.mb_diaria/1024).toFixed(1)} GB* para o número *${plan.numero}*!\n\n` +
                   `? *Total Entregue:* *${(plan.total_mb/1024).toFixed(1)} GB*\n` +
                   `? Todas as fases foram concluídas com sucesso.\n\n` +
                   `Muito obrigado pela confiança na *Ka-Net*!`;
    } else {
      textoNotif = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                   `  ⚡ *${label.toUpperCase()} ENTREGUE!* 📦\n` +
                   `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                   `Olá! Acabámos de transferir mais *${(plan.mb_diaria/1024).toFixed(1)} GB* para o seu número *${plan.numero}*.\n\n` +
                   `📊 *Progresso do seu Plano Faseado:*\n` +
                   `� *Fases Conclu�das:* ${entregaN + 1} de ${plan.entregas_diarias_total + 1}\n` +
                   `� *Fases Restantes:* ${restantes} fase(s)\n` +
                   `� *Próximo Envio:* Amanhã às *${horaProx}* (1 hora antes de expirar a anterior)\n\n` +
                   `? _Os dados acumularam com o saldo anterior. Boa navegação!_`;
    }
  } else {
    // Renovável
    if (isFinal) {
      textoNotif = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                   `  🎉 *PLANO RENOVÁVEL CONCLUÍDO!* 🎉\n` +
                   `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                   `Olá! Acabámos de enviar a *última Renovação (${label})* de *+${plan.mb_diaria} MB* para o número *${plan.numero}*!\n\n` +
                   `? *Total Entregue:* *${(plan.total_mb/1024).toFixed(1)} GB*\n` +
                   `? O ciclo de 7 dias de renovações automáticas foi concluído com sucesso.\n\n` +
                   `Muito obrigado pela confiança na *Ka-Net*!`;
    } else {
      textoNotif = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                   `  ⚡ *${label.toUpperCase()} ENTREGUE!* 📦\n` +
                   `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                   `Olá! Acabámos de transferir *+${plan.mb_diaria} MB* de renovação para o seu número *${plan.numero}*.\n\n` +
                   `📊 *Progresso da sua Renovação:*\n` +
                   `� *Renovações Conclu�das:* ${entregaN} de ${plan.entregas_diarias_total}\n` +
                   `� *Renovações Restantes:* ${restantes} dia(s)\n` +
                   `� *Próxima Renovação:* Amanhã às *${horaProx}* (1 hora antes de expirar)\n\n` +
                   `? _A validade dos seus megas foi renovada com sucesso para não expirar!_`;
    }
  }

  if (baileysEngine && typeof baileysEngine.enviarMensagemTexto === 'function') {
    baileysEngine.enviarMensagemTexto(`258${plan.clientPhone.slice(-9)}@s.whatsapp.net`, textoNotif).catch(e => console.warn('?? [WHATSAPP] Erro ao notificar renovação:', e.message));
  }

  // Guardar mensagem no suporte do app
  clientSupportMessages.push({
    id: `PLAN-MSG-${Date.now()}`,
    clientPhone: plan.clientPhone,
    clientName: 'Ka-Net Automático',
    sender: 'admin',
    text: textoNotif,
    createdAt: timestamp,
    read: false
  });

  // Verificar se o plano terminou
  if (isFinal) {
    plan.status = 'concluido';
    plan.concluido_em = timestamp;
    console.log(`?? [PLANO ${plan.tipo.toUpperCase()}] ${planId} CONCLUÍDO! Total entregue: ${plan.total_mb}MB ao ${plan.numero}`);
    saveScheduledPlans();
    return;
  }

  saveScheduledPlans();
  console.log(`? [PLANO] Próxima entrega agendada: ${plan.proxima_entrega}`);
}

// -- Enviar pedido de confirmação ao cliente (faseado_mensal) ------------------
async function enviarPedidoConfirmacao(planId) {
  const plan = scheduledPlans.get(planId);
  if (!plan || plan.status !== 'ativo' || plan.aguardando_confirmacao) return;

  plan.aguardando_confirmacao = true;
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000); // +2 horas
  plan.confirmacao_expira_em  = expiresAt.toISOString();

  const mbF  = plan.mb_diaria >= 1024 ? `${(plan.mb_diaria/1024).toFixed(1)}GB` : `${plan.mb_diaria}MB`;
  const sldF = plan.saldo_mb  >= 1024 ? `${(plan.saldo_mb/1024).toFixed(1)}GB`  : `${plan.saldo_mb}MB`;

  const msg =
    `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
    `  📅 *FASEADO MENSAL — ENTREGA DO DIA* ⚡\n` +
    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
    `Olá! Os seus *${mbF}* de hoje estão prontos para ser enviados para o *${plan.numero}*.\n\n` +
    `📊 *Saldo Restante:* *${sldF}*\n\n` +
    `Quer receber os seus dados agora?\n\n` +
    `1️⃣ Responda *SIM* para receber agora\n` +
    `2️⃣ Responda *NÃO* para adiar para amanhã\n` +
    `3️⃣ Responda *sacar Xgb* para sacar uma quantidade diferente\n\n` +
    `_Esta pergunta expira em 2 horas. Se não responder, a entrega será adiada automaticamente._`;

  // Enviar via WhatsApp
  if (baileysEngine && typeof baileysEngine.enviarMensagemTexto === 'function') {
    baileysEngine.enviarMensagemTexto(`258${plan.clientPhone.slice(-9)}@s.whatsapp.net`, msg).catch(e => console.warn('?? [WHATSAPP] Erro ao notificar plano:', e.message));
  }

  // Guardar notificação para o Hub (clientSupportMessages)
  if (typeof clientSupportMessages !== 'undefined') {
    clientSupportMessages.push({
      id:          `PLAN-CONF-${planId}-${Date.now()}`,
      clientPhone: plan.clientPhone,
      clientName:  'Ka-Net Faseado Mensal',
      sender:      'admin',
      text:        msg,
      type:        'confirmacao_entrega',
      planId,
      createdAt:   new Date().toISOString(),
      read:        false
    });
  }

  saveScheduledPlans();
  console.log(`? [PLANO MENSAL] ${planId}: confirmação enviada. Expira: ${plan.confirmacao_expira_em}`);
}

// -- Processar resposta SIM/N�O do cliente -------------------------------------
// Retorna { success, acao, mensagem }
async function handleConfirmacaoPlano(numero, resposta) {
  const numLimpo = String(numero).replace(/\D/g, '').slice(-9);
  // Encontrar plano activo do número
  let plan = null;
  let planId = null;
  for (const [pid, p] of scheduledPlans.entries()) {
    if (p.status === 'ativo' && p.clientPhone.slice(-9) === numLimpo && p.tipo === 'faseado_mensal') {
      plan = p; planId = pid; break;
    }
  }
  if (!plan) return { success: false, error: 'Nenhum plano Faseado Mensal activo encontrado.' };

  const resp = String(resposta).toLowerCase().trim();

  if (['sim', 's', 'yes', '1'].includes(resp)) {
    if (!plan.aguardando_confirmacao) {
      return { success: false, error: 'Não h� entrega pendente de confirmação neste momento.' };
    }
    await executarEntregaPlano(planId);
    return { success: true, acao: 'entrega_iniciada', mensagem: `? A sua entrega de ${plan.mb_diaria >= 1024 ? (plan.mb_diaria/1024).toFixed(1)+'GB' : plan.mb_diaria+'MB'} foi iniciada!` };

  } else if (['nao', 'não', 'n', 'no', '0'].includes(resp)) {
    plan.aguardando_confirmacao = false;
    plan.confirmacao_expira_em  = null;
    const proxima = calcularProximaEntrega(plan);
    plan.proxima_entrega = proxima.toISOString();
    saveScheduledPlans();
    const horaProx = proxima.toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo', hour: '2-digit', minute: '2-digit' });
    const sldF = plan.saldo_mb >= 1024 ? `${(plan.saldo_mb/1024).toFixed(1)}GB` : `${plan.saldo_mb}MB`;
    return { success: true, acao: 'dia_pulado', mensagem: `⏳ Entrega adiada! Saldo: *${sldF}*. Voltaremos a perguntar amanhã às *${horaProx}*.\n\nUse *sacar Xgb* sempre que quiser sacar.` };

  } else {
    return { success: false, error: 'Resposta inválida. Responda SIM ou N�O.' };
  }
}

// -- Saque imediato do saldo do plano ------------------------------------------
async function executarSaquePlano(numero, mbSolicitado, numeroDestino = null) {
  const numLimpo = String(numero).replace(/\D/g, '').slice(-9);

  // Encontrar plano activo com saldo
  let plan = null;
  let planId = null;
  for (const [pid, p] of scheduledPlans.entries()) {
    if (p.status === 'ativo' && (p.clientPhone.slice(-9) === numLimpo || p.numero.slice(-9) === numLimpo) && (p.saldo_mb || 0) > 0) {
      plan = p; planId = pid; break;
    }
  }
  if (!plan) return { success: false, error: 'Nenhum plano activo com saldo encontrado.' };
  if (!plan.saldo_mb || plan.saldo_mb <= 0) return { success: false, error: 'Saldo esgotado.' };

  const mbReal = Math.min(Number(mbSolicitado), plan.saldo_mb);
  if (mbReal < 100) return { success: false, error: 'Saque mínimo: 100MB.' };

  const targetDestino = numeroDestino ? String(numeroDestino).replace(/\D/g, '').slice(-9) : plan.numero;

  // Criar ordem de saque
  const orderId   = `${planId}-SAQUE-${Date.now()}`;
  const timestamp = new Date().toISOString();
  const orderDoc  = {
    orderId, id: orderId,
    numero:   targetDestino,
    quantidade: mbReal,
    valor:    0, valor_pago: 0,
    modo:     'diario',
    status:   'pending',
    origem:   `saque_${plan.tipo}`,
    planId,
    remetente: `Ka-Net Saque (${plan.tipo})`,
    createdAt: timestamp, updatedAt: timestamp
  };

  inMemoryOrders.set(orderId, orderDoc);
  saveOrdersToCache();
  if (db) db.collection('orders').doc(orderId).set(orderDoc).catch(e => console.warn('?? [FIRESTORE] Erro ao salvar pedido plano:', e.message));

  // Descontar saldo e actualizar histórico
  plan.saldo_mb = Math.max(0, plan.saldo_mb - mbReal);
  if (plan.saldo_mb === 0) { plan.status = 'concluido'; plan.concluido_em = timestamp; }
  plan.historico.push({ tipo: 'saque', orderId, timestamp, mb: mbReal, destino: targetDestino });
  saveScheduledPlans();

  const mbF  = mbReal >= 1024 ? `${(mbReal/1024).toFixed(1)}GB` : `${mbReal}MB`;
  const sldF = plan.saldo_mb >= 1024 ? `${(plan.saldo_mb/1024).toFixed(1)}GB` : `${plan.saldo_mb}MB`;

  // Notificar cliente e revendedor
  const msgCliente =
      `╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮\n` +
      `  ⚡ *SAQUE PROCESSADO!* 🚀\n` +
      `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
      `✅ *${mbF}* activados para o *${targetDestino}*!\n` +
      `📊 *Saldo Restante:* *${sldF}*\n\n` +
    `Use *sacar Xgb* para sacar mais, ou aguarde a próxima entrega diária.`;

  if (baileysEngine && typeof baileysEngine.enviarMensagemTexto === 'function') {
    baileysEngine.enviarMensagemTexto(`258${plan.clientPhone.slice(-9)}@s.whatsapp.net`, msgCliente).catch(e => console.warn('?? [WHATSAPP] Erro ao notificar cliente:', e.message));
  }

  console.log(`?? [SAQUE] Plano ${planId}: ${mbReal}MB ? ${targetDestino} | Saldo: ${plan.saldo_mb}MB`);
  return { success: true, orderId, mb_sacado: mbReal, saldo_restante: plan.saldo_mb, mensagem: msgCliente };
}

// -- Motor de verificação (a cada 1 minuto) ------------------------------------
function checkScheduledPlans() {
  const now = Date.now();
  for (const [planId, plan] of scheduledPlans.entries()) {
    if (plan.status !== 'ativo') continue;

    // -- FASEADO MENSAL: verificar confirmação expirada --
    if (plan.tipo === 'faseado_mensal' && plan.aguardando_confirmacao && plan.confirmacao_expira_em) {
      const confirmaExpira = new Date(plan.confirmacao_expira_em).getTime();
      if (now >= confirmaExpira) {
        // Sem resposta em 2h ? adiar para amanhã (garantir que proxima_entrega fique estritamente no futuro)
        plan.aguardando_confirmacao = false;
        plan.confirmacao_expira_em  = null;
        const proxima = calcularProximaEntrega(plan);
        while (proxima.getTime() <= now + (60 * 60 * 1000)) {
          proxima.setDate(proxima.getDate() + 1);
        }
        plan.proxima_entrega = proxima.toISOString();
        saveScheduledPlans();
        const horaProx = proxima.toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo', hour: '2-digit', minute: '2-digit' });
        const sldF = (plan.saldo_mb || 0) >= 1024 ? `${((plan.saldo_mb||0)/1024).toFixed(1)}GB` : `${plan.saldo_mb||0}MB`;
        const msgAdiado = `⏳ A entrega de hoje foi adiada por falta de resposta. Saldo: *${sldF}*. Voltaremos amanhã às *${horaProx}*. Use *sacar Xgb* quando quiser.`;
        if (baileysEngine && typeof baileysEngine.enviarMensagemTexto === 'function') {
          baileysEngine.enviarMensagemTexto(`258${plan.clientPhone.slice(-9)}@s.whatsapp.net`, msgAdiado).catch(e => console.warn('?? [WHATSAPP] Erro ao notificar adiamento:', e.message));
        }
        console.log(`?? [PLANO MENSAL] ${planId}: confirmação expirou ? adiado para ${plan.proxima_entrega}`);
      }
      continue; // Não verificar proxima_entrega enquanto aguarda/processou confirmação
    }

    // -- RETRY: Verificar se a última entrega falhou e recolocar na fila --------
    if (plan.ultima_entrega_orderId) {
      const ultOrdem = inMemoryOrders.get(plan.ultima_entrega_orderId);
      const MAX_RETRY_PLAN = 3;
      const RETRY_DELAY_MS = 10 * 60 * 1000; // 10 minutos entre tentativas
      if (ultOrdem && ultOrdem.status === 'failed') {
        const tentativas = plan.ultima_entrega_tentativas || 0;
        if (tentativas < MAX_RETRY_PLAN) {
          const ultimaTentativa = ultOrdem.updatedAt ? new Date(ultOrdem.updatedAt).getTime() : 0;
          if (now - ultimaTentativa >= RETRY_DELAY_MS) {
            // Recolocar na fila como pending
            ultOrdem.status = 'pending';
            ultOrdem.retryCount = (ultOrdem.retryCount || 0) + 1;
            ultOrdem.updatedAt = new Date().toISOString();
            ultOrdem.lastError = null;
            plan.ultima_entrega_tentativas = tentativas + 1;
            saveOrdersToCache();
            saveScheduledPlans();
            console.log(`?? [PLANO RETRY] ${planId}: Entrega ${plan.ultima_entrega_orderId} falhou ? Tentativa ${tentativas + 1}/${MAX_RETRY_PLAN} re-enfileirada`);
            continue;
          }
          continue; // Aguardar delay antes do próximo retry
        } else {
          // Esgotou tentativas ? notificar admin e avan�ar
          console.warn(`?? [PLANO FALHA DEFINITIVA] ${planId}: Entrega ${plan.ultima_entrega_orderId} falhou após ${MAX_RETRY_PLAN} tentativas. Avan�ando plano.`);
          plan.ultima_entrega_orderId = null;
          plan.ultima_entrega_tentativas = 0;
          saveScheduledPlans();
        }
      } else if (ultOrdem && (ultOrdem.status === 'pending' || ultOrdem.status === 'assigned' || ultOrdem.status === 'processing')) {
        continue; // Entrega ainda em curso, aguardar
      } else {
        // Conclu�da (completed) ou não encontrada ? limpar referência
        plan.ultima_entrega_orderId = null;
        plan.ultima_entrega_tentativas = 0;
      }
    }
    if (!plan.proxima_entrega) continue;
    const nextMs = new Date(plan.proxima_entrega).getTime();
    if (now >= nextMs) {
      if (plan.tipo === 'faseado_mensal') {
        // Enviar pedido de confirmação ao cliente em vez de entregar directamente
        enviarPedidoConfirmacao(planId).catch(e =>
          console.error(`? [PLANO MENSAL] Erro ao enviar confirmação ${planId}:`, e.message));
      } else {
        executarEntregaPlano(planId).catch(e =>
          console.error(`? [PLANO] Erro na entrega ${planId}:`, e.message));
      }
    }
  }
}

setInterval(checkScheduledPlans, 60 * 1000); // Verificar a cada 1 minuto
setTimeout(checkScheduledPlans, 5000);        // Primeira checagem 5s após boot


// -- ENDPOINT: Listar Planos Agendados Activos --------------------------------
// ------------------------------------------------------------------
// ?? API: GEST�O DE PACOTES ILIMITADOS (30 DIAS)
// ------------------------------------------------------------------
app.get('/api/ilimitados', (req, res) => {
  const filtro = req.query.filtro || 'todas';
  const list = customerServices && typeof customerServices.listarAssinaturasIlimitadas === 'function'
    ? customerServices.listarAssinaturasIlimitadas(filtro)
    : [];
  res.json({ success: true, count: list.length, assinaturas: list });
});

app.post('/api/ilimitados', (req, res) => {
  if (!customerServices || typeof customerServices.cadastrarOuRenovarAssinaturaIlimitada !== 'function') {
    return res.status(500).json({ success: false, erro: 'customerServices não disponível' });
  }
  const sub = customerServices.cadastrarOuRenovarAssinaturaIlimitada(req.body);
  if (!sub) return res.status(400).json({ success: false, erro: 'Dados inválidos' });
  res.json({ success: true, mensagem: 'Assinatura ilimitada registada com sucesso!', assinatura: sub });
});

app.post('/api/ilimitados/:id/renovar', (req, res) => {
  if (!customerServices || typeof customerServices.renovarAssinaturaIlimitadaManual !== 'function') {
    return res.status(500).json({ success: false, erro: 'customerServices não disponível' });
  }
  const dias = parseInt(req.body.dias, 10) || 30;
  const sub = customerServices.renovarAssinaturaIlimitadaManual(req.params.id, dias);
  if (!sub) return res.status(404).json({ success: false, erro: 'Assinatura não encontrada' });
  res.json({ success: true, mensagem: `Assinatura renovada por mais ${dias} dias!`, assinatura: sub });
});

app.post('/api/ilimitados/:id/cancelar', (req, res) => {
  if (!customerServices || typeof customerServices.cancelarAssinaturaIlimitada !== 'function') {
    return res.status(500).json({ success: false, erro: 'customerServices não disponível' });
  }
  const ok = customerServices.cancelarAssinaturaIlimitada(req.params.id);
  if (!ok) return res.status(404).json({ success: false, erro: 'Assinatura não encontrada' });
  res.json({ success: true, mensagem: 'Assinatura cancelada com sucesso.' });
});

// Actualizar campos de uma assinatura (correcção manual de datas, etc.)
app.put('/api/ilimitados/:id', authenticateAdmin, (req, res) => {
  if (!customerServices || typeof customerServices.atualizarAssinaturaIlimitada !== 'function') {
    return res.status(500).json({ success: false, erro: 'customerServices não disponível' });
  }
  const campos = req.body || {};
  delete campos.id; // Não deixar mudar o ID
  const sub = customerServices.atualizarAssinaturaIlimitada(req.params.id, campos);
  if (!sub) return res.status(404).json({ success: false, erro: 'Assinatura não encontrada' });
  res.json({ success: true, mensagem: 'Assinatura actualizada com sucesso!', assinatura: sub });
});

// Sincronização manual: redescobrir assinaturas ilimitadas dos últimos 28 dias a partir de orders
app.post('/api/ilimitados/sync', async (req, res) => {
  if (!customerServices || typeof customerServices.restaurarDoFirestoreIlimitados !== 'function') {
    return res.json({ success: true, mensagem: 'Sincronização agendada no próximo rein�cio (função dedicada não disponível).' });
  }
  // Reinjectar db se customerServices ainda não o tem (pode acontecer se Firebase demorou a inicializar)
  if (db && typeof customerServices.initCustomerServices === 'function') {
    try { customerServices.initCustomerServices(db, null, null); } catch(_) {}
  }
  try {
    await customerServices.restaurarDoFirestoreIlimitados();
    const list = customerServices.listarAssinaturasIlimitadas('todas');
    res.json({ success: true, mensagem: 'Sincronização concluída!', total: list.length });
  } catch (e) {
    // Se Firestore ainda não init, tentar restaurarDoFirestore completo
    if (e.message && e.message.includes('Firestore') && db) {
      try {
        await customerServices.restaurarDoFirestore();
        const list = customerServices.listarAssinaturasIlimitadas('todas');
        return res.json({ success: true, mensagem: 'Sincronização completa concluída!', total: list.length });
      } catch (e2) {
        return res.status(500).json({ success: false, erro: e2.message });
      }
    }
    res.status(500).json({ success: false, erro: e.message });
  }
});

app.get('/api/plans/scheduled', (req, res) => {
  const plans = Array.from(scheduledPlans.values());
  res.json({ success: true, count: plans.length, plans });
});

// -- API: Criar plano renovável / faseado -------------------------------------
app.post('/api/subscribe/plan', async (req, res) => {
  try {
    const { numero, planoKey, sms_ref, clientPhone, recipientPhone } = req.body || {};
    if (!numero && !recipientPhone) {
      return res.status(400).json({ success: false, error: 'Número de destino obrigatério.' });
    }
    if (!planoKey) {
      return res.status(400).json({ success: false, error: 'Chave do plano obrigatéria.' });
    }

    // Ler plano do bot_config
    let botCfg = {};
    try {
      const cfgPath = path.resolve(__dirname, '..', 'bot_config.js');
      if (fs.existsSync(cfgPath)) {
        delete require.cache[require.resolve(cfgPath)];
        botCfg = require(cfgPath);
      }
    } catch(e) { console.warn('bot_config read err:', e.message); }

    const planos = botCfg.PLANOS_ESPECIAIS || {};
    const plano  = planos[String(planoKey)];
    if (!plano) {
      return res.status(404).json({ success: false, error: `Plano "${planoKey}" não encontrado.` });
    }

    const tipo         = plano.tipo; // 'renovavel' | 'faseado' | 'faseado_mensal'
    const total_mb     = plano.total || 0;
    const hora_preferida = req.body.hora_preferida || plano.hora_preferida || null;
    const valor        = Number(planoKey);
    const destino      = String(recipientPhone || numero).replace(/\D/g, '').slice(-9);

    if (tipo !== 'renovavel' && tipo !== 'renovacao' && tipo !== 'faseado' && tipo !== 'faseado_mensal') {
      return res.status(400).json({ success: false, error: 'Tipo de plano inválido. Use renovavel, faseado ou faseado_mensal.' });
    }

    // -- Para faseado_mensal: cliente pode definir mb_diaria personalizado ------
    // O cliente envia mb_diaria (em MB) ou gb_diaria (em GB) no body
    // Se não enviar, usa o padrão do plano (1GB)
    let mb_diaria = plano.diaria || 1024;
    if (tipo === 'faseado_mensal') {
      const clientMbDiaria = req.body.mb_diaria ? Number(req.body.mb_diaria)
        : req.body.gb_diaria ? Math.round(Number(req.body.gb_diaria) * 1024)
        : 0;
      if (clientMbDiaria >= 100 && clientMbDiaria <= total_mb) {
        mb_diaria = clientMbDiaria;
      }
      // Se não especificou, mant�m default (1GB)
    }
    const mb_inicial = mb_diaria; // Primeira fase = mesma quantidade que as seguintes


    // Prevenção de SMS duplicado
    if (sms_ref && clientSmsHistory.has(sms_ref)) {
      return res.status(400).json({ success: false, error: 'Comprovativo já utilizado.' });
    }
    if (sms_ref) clientSmsHistory.add(sms_ref);

    // -- Entrega Inicial --
    const orderId0 = `PLAN-INIT-${Date.now()}`;
    const timestamp = new Date().toISOString();
    const orderInit = {
      orderId: orderId0, id: orderId0,
      numero:  destino,
      quantidade: mb_inicial,
      valor:   valor, valor_pago: valor,
      modo:    'diario',
      status:  'pending',
      origem:  tipo,
      remetente: `Ka-Net ${tipo === 'faseado' ? 'Faseado' : 'Renovável'} (Fase 1)`,
      sms_ref: sms_ref || '',
      createdAt: timestamp, updatedAt: timestamp
    };
    inMemoryOrders.set(orderId0, orderInit);
    saveOrdersToCache();
    if (db) db.collection('orders').doc(orderId0).set(orderInit).catch(e => console.warn('?? [FIRESTORE] Erro ao salvar pedido inicial:', e.message));

    // -- Criar plano agendado (para as entregas dos dias seguintes) --
    const plan = criarPlano({
      numero:        destino,
      tipo:          tipo === 'renovacao' ? 'renovavel' : tipo,
      total_mb,
      mb_inicial,
      mb_diaria,
      hora_preferida,
      valor,
      sms_ref,
      clientPhone: clientPhone || destino
    });

    console.log(`?? [PLANO] Iniciado: ${plan.planId} | Entrega inicial ${mb_inicial}MB ? ${destino} | Plano: ${plano.nome}`);

    return res.json({
      success:   true,
      mensagem:  `? Plano "${plano.nome}" iniciado! ${mb_inicial}MB activados agora. As próximas entregas de ${mb_diaria}MB/dia ser�o automáticas.`,
      planId:    plan.planId,
      orderInit: orderId0,
      plano:     plano.nome,
      total_mb,
      mb_diaria,
      dias_restantes: plan.entregas_diarias_total,
      proxima_entrega: plan.proxima_entrega
    });
  } catch(err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// -- API: Listar planos activos (Admin) ----------------------------------------
app.get('/api/admin/plans', (req, res) => {
  const agora = Date.now();
  const maxFaseadoAgeMs = 35 * 24 * 3600 * 1000;
  const includeExpired = req.query.includeExpired === 'true';

  const all = [...scheduledPlans.values()].map(p => {
    if (p && p.status === 'ativo') {
      const refTs = new Date(p.createdAt || p.hora_compra || 0).getTime();
      const proxTs = new Date(p.proxima_entrega || 0).getTime();
      if ((refTs > 0 && (agora - refTs) > maxFaseadoAgeMs) || (proxTs > 0 && (agora - proxTs) > 15 * 24 * 3600 * 1000)) {
        p.status = 'expirado';
      }
    }
    return p;
  });

  // Incluir também assinaturas ilimitadas ativas para visualização no App Admin e Painel
  if (customerServices && typeof customerServices.listarAssinaturasIlimitadas === 'function') {
    try {
      const subs = customerServices.listarAssinaturasIlimitadas(includeExpired ? 'todas' : 'ativas');
      subs.forEach(s => {
        all.push({
          id: s.id,
          tipo: 'ILIMITADO (30D)',
          planoNome: s.planoNome,
          numero: s.numeroDestino || s.phone,
          clientPhone: s.phone,
          nomeCliente: s.nomeCliente,
          total_mb: s.valor ? (s.valor * 1024) : 10240,
          entregas_feitas: s.notificado_3dias ? 1 : 0,
          entregas_diarias_total: 1,
          proxima_entrega: s.dataExpiracao,
          status: s.status,
          intencaoRenovacao: s.intencaoRenovacao,
          valor: s.valor,
          createdAt: s.createdAt,
          isIlimitadoSub: true
        });
      });
    } catch (_) { }
  }

  const filtered = includeExpired ? all : all.filter(p => p && p.status === 'ativo');
  filtered.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  return res.json({ success: true, count: filtered.length, plans: filtered });
});

// -- API: Cancelar plano (Admin) -----------------------------------------------
app.delete('/api/admin/plans/:planId', (req, res) => {
  const { planId } = req.params;
  const plan = scheduledPlans.get(planId);
  if (!plan) {
    if (customerServices && typeof customerServices.cancelarAssinaturaIlimitada === 'function') {
      const ok = customerServices.cancelarAssinaturaIlimitada(planId);
      if (ok) return res.json({ success: true, mensagem: `Assinatura ilimitada ${planId} cancelada.` });
    }
    return res.status(404).json({ success: false, error: 'Plano ou assinatura não encontrado.' });
  }
  plan.status = 'cancelado';
  plan.cancelado_em = new Date().toISOString();
  saveScheduledPlans();
  if (db) {
    db.collection('scheduled_plans').doc(planId).set({
      status: 'cancelado',
      cancelado_em: plan.cancelado_em,
      updatedAt: plan.cancelado_em
    }, { merge: true }).catch(e => console.warn('⚠️ [FIRESTORE] Erro ao cancelar plano no Firestore:', e.message));
  }
  console.log(`?? [PLANO] Cancelado pelo admin: ${planId}`);
  return res.json({ success: true, mensagem: `Plano ${planId} cancelado.` });
});

// -- API: Disparar Próxima Entrega Manualmente (Admin) -------------------------
app.post('/api/admin/plans/:planId/trigger', async (req, res) => {
  const { planId } = req.params;
  const plan = scheduledPlans.get(planId);
  if (!plan) return res.status(404).json({ success: false, error: 'Plano não encontrado.' });
  if (plan.status !== 'ativo') return res.status(400).json({ success: false, error: 'Plano não está activo.' });
  try {
    await executarEntregaPlano(planId);
    return res.json({ success: true, mensagem: `Entrega disparada com sucesso para o plano ${planId}!` });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// -- API: Atualizar Plano Manualmente (Admin) --------------------------------
app.all(['/api/admin/plans/:planId/update', '/api/admin/plans/:planId'], authenticateAdmin, (req, res) => {
  if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') {
    return res.status(405).json({ success: false, error: 'Método não permitido. Use POST, PUT ou PATCH.' });
  }
  const { planId } = req.params;
  const plan = scheduledPlans.get(planId);
  if (!plan) return res.status(404).json({ success: false, error: 'Plano não encontrado.' });

  const campos = req.body || {};
  delete campos.planId;
  delete campos.id;

  Object.assign(plan, campos);
  saveScheduledPlans();
  if (db) {
    db.collection('scheduled_plans').doc(planId).set(plan, { merge: true }).catch(e => console.warn('⚠️ [FIRESTORE] Erro ao atualizar plano no Firestore:', e.message));
  }
  console.log(`✅ [ADMIN PLAN UPDATE] Plano ${planId} atualizado: Saldo ${plan.saldo_mb}MB | Entregas ${plan.entregas_feitas}/${plan.entregas_diarias_total}`);
  return res.json({ success: true, mensagem: `Plano ${planId} atualizado com sucesso!`, plan });
});

// ------------------------------------------------------------------------------
// --- ROTAS DO FASEADO MENSAL INTERATIVO ---------------------------------------
// ------------------------------------------------------------------------------

// -- Cliente confirma receber a entrega do dia (Hub ou WhatsApp/SMS via API) ---
app.post('/api/plans/confirmar', async (req, res) => {
  try {
    const { numero, planId } = req.body || {};
    if (!numero && !planId) return res.status(400).json({ success: false, error: 'numero ou planId obrigatério.' });

    let result;
    if (planId) {
      // Confirmar por planId directo (usado pelo Hub)
      const plan = scheduledPlans.get(planId);
      if (!plan) return res.status(404).json({ success: false, error: 'Plano não encontrado.' });
      if (!plan.aguardando_confirmacao) return res.status(400).json({ success: false, error: 'Sem entrega pendente de confirmação.' });
      await executarEntregaPlano(planId);
      const mbF = plan.mb_diaria >= 1024 ? `${(plan.mb_diaria/1024).toFixed(1)}GB` : `${plan.mb_diaria}MB`;
      result = { success: true, acao: 'entrega_iniciada', mensagem: `? A sua entrega de ${mbF} foi iniciada!` };
    } else {
      result = await handleConfirmacaoPlano(numero, 'sim');
    }

    if (!result.success) return res.status(400).json(result);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// -- Cliente pula o dia de hoje -------------------------------------------------
app.post('/api/plans/pular', async (req, res) => {
  try {
    const { numero, planId } = req.body || {};
    if (!numero && !planId) return res.status(400).json({ success: false, error: 'numero ou planId obrigatério.' });

    let result;
    if (planId) {
      const plan = scheduledPlans.get(planId);
      if (!plan) return res.status(404).json({ success: false, error: 'Plano não encontrado.' });
      plan.aguardando_confirmacao = false;
      plan.confirmacao_expira_em  = null;
      const proxima = calcularProximaEntrega(plan);
      plan.proxima_entrega = proxima.toISOString();
      saveScheduledPlans();
      const horaProx = proxima.toLocaleTimeString('pt-PT', { timeZone: 'Africa/Maputo', hour: '2-digit', minute: '2-digit' });
      const sldF = (plan.saldo_mb || 0) >= 1024 ? `${((plan.saldo_mb||0)/1024).toFixed(1)}GB` : `${plan.saldo_mb||0}MB`;
      result = { success: true, acao: 'dia_pulado', mensagem: `⏳ Entrega adiada! Saldo: ${sldF}. Voltamos amanhã às ${horaProx}.`, proxima_entrega: plan.proxima_entrega };
    } else {
      result = await handleConfirmacaoPlano(numero, 'nao');
    }

    if (!result.success) return res.status(400).json(result);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// -- Saque imediato do saldo ----------------------------------------------------
app.post('/api/plans/saque', async (req, res) => {
  try {
    const { numero, mb, gb, planId, numero_destino, destino } = req.body || {};
    if (!numero && !planId) return res.status(400).json({ success: false, error: 'numero ou planId obrigatério.' });

    const mbSolicitado = mb ? Number(mb) : gb ? Math.round(Number(gb) * 1024) : 0;
    if (!mbSolicitado || mbSolicitado < 100) {
      return res.status(400).json({ success: false, error: 'Quantidade inválida. M�nimo 100MB. Use mb ou gb no body.' });
    }

    let numParaBusca = numero;
    if (!numParaBusca && planId) {
      const p = scheduledPlans.get(planId);
      numParaBusca = p ? p.clientPhone : null;
    }
    if (!numParaBusca) return res.status(400).json({ success: false, error: 'Número não encontrado.' });

    const targetDestino = numero_destino || destino || null;
    const result = await executarSaquePlano(numParaBusca, mbSolicitado, targetDestino);
    if (!result.success) return res.status(400).json(result);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// -- Consultar saldo e plano do cliente ----------------------------------------
app.get('/api/plans/meu-saldo/:numero', (req, res) => {
  const numLimpo = String(req.params.numero).replace(/\D/g, '').slice(-9);
  const planos = [];
  for (const [planId, plan] of scheduledPlans.entries()) {
    if (plan.clientPhone.slice(-9) === numLimpo || plan.numero.slice(-9) === numLimpo) {
      const sldF = (plan.saldo_mb || 0) >= 1024
        ? `${((plan.saldo_mb||0)/1024).toFixed(1)}GB`
        : `${plan.saldo_mb||0}MB`;
      planos.push({
        planId,
        tipo: plan.tipo,
        status: plan.status,
        saldo_mb: plan.saldo_mb || 0,
        saldo_formatado: sldF,
        mb_diaria: plan.mb_diaria,
        total_mb: plan.total_mb,
        proxima_entrega: plan.proxima_entrega,
        aguardando_confirmacao: plan.aguardando_confirmacao || false,
        confirmacao_expira_em: plan.confirmacao_expira_em || null,
        entregas_feitas: plan.entregas_feitas,
        historico: (plan.historico || []).slice(-5)
      });
    }
  }
  if (planos.length === 0) return res.status(404).json({ success: false, error: 'Nenhum plano activo encontrado.' });
  return res.json({ success: true, numero: numLimpo, planos });
});

// -- Cliente define hora preferida de entrega ----------------------------------
app.post('/api/plans/hora-preferida', (req, res) => {
  try {
    const { numero, planId, hora } = req.body || {};
    if (!hora || !/^\d{1,2}:\d{2}$/.test(hora)) {
      return res.status(400).json({ success: false, error: 'Hora inválida. Use formato HH:MM (ex: 07:00).' });
    }
    const [h, m] = hora.split(':').map(Number);
    if (h < 6 || h > 22) {
      return res.status(400).json({ success: false, error: 'Hora fora do intervalo permitido (06:00�22:00).' });
    }

    let updated = 0;
    const numLimpo = numero ? String(numero).replace(/\D/g, '').slice(-9) : null;

    for (const [pid, plan] of scheduledPlans.entries()) {
      const match = (planId && pid === planId) ||
                    (numLimpo && (plan.clientPhone.slice(-9) === numLimpo || plan.numero.slice(-9) === numLimpo));
      if (match && plan.status === 'ativo') {
        plan.hora_preferida = hora;
        // Recalcular próxima entrega com nova hora
        if (!plan.aguardando_confirmacao) {
          const proxima = calcularProximaEntrega(plan);
          plan.proxima_entrega = proxima.toISOString();
        }
        updated++;
      }
    }

    if (updated === 0) return res.status(404).json({ success: false, error: 'Nenhum plano activo encontrado.' });
    saveScheduledPlans();
    return res.json({ success: true, mensagem: `? Hora preferida actualizada para ${hora}. As entregas ser�o feitas a essa hora.`, planos_actualizados: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});


// -- Ka-Net Licensing System (3 linhas � não altera nada existente) --
const licenseManager = require('./licensing/license_manager');
if (db) licenseManager.initFirestore(db);
global.findAndUseLicensePayment = async function(txnId, licenseId) {
  const cleanId = String(txnId || '').trim().toUpperCase().replace(/\.$/, '');
  if (!cleanId) return { ok: false, reason: 'ID de transação inválido' };
  let pay = inMemoryPayments.get(cleanId) || null;
  if (!pay && baileysEngine && baileysEngine.smsPaymentsMap) {
    pay = baileysEngine.smsPaymentsMap.get(cleanId) || null;
  }
  if (!pay && db) {
    try {
      const doc = await db.collection('sms_payments').doc(cleanId).get();
      if (doc.exists) pay = doc.data();
    } catch (_) {}
  }
  if (!pay) return { ok: false, notFound: true, reason: `Pagamento ${cleanId} ainda não confirmado pela operadora. Aguarde alguns segundos e tente novamente.` };
  if (pay.usado) return { ok: false, used: true, reason: `Comprovativo ${cleanId} já foi utilizado anteriormente.` };
  return {
    ok: true,
    payment: pay,
    markUsed: async () => {
      pay.usado = true;
      pay.usadoPor = `LICENSE-${licenseId}`;
      inMemoryPayments.set(cleanId, pay);
      if (baileysEngine && baileysEngine.smsPaymentsMap) baileysEngine.smsPaymentsMap.set(cleanId, pay);
      if (db) {
        await db.collection('sms_payments').doc(cleanId).set({ usado: true, usadoPor: `LICENSE-${licenseId}`, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
      }
    }
  };
};
global.notifyLicenseRenewal = function(msg) {
  if (baileysEngine && typeof baileysEngine.enviarNotificacaoGrupo === 'function') {
    baileysEngine.enviarNotificacaoGrupo(msg).catch(() => {});
  }
};
app.use('/licensing', require('./licensing/license_routes'));
require('./licensing/license_checker').startChecker();

// -- Verificador Remoto de Licença (para instâncias separadas de revendedores) --
const RESELLER_LICENSE_TOKEN = (process.env.LICENSE_TOKEN || '').trim();
const RESELLER_LICENSE_URL = (process.env.LICENSE_SERVER_URL || 'https://kanet-cloud-api-kpew.onrender.com').replace(/\/$/, '');
let resellerLicenseState = { checked: false, valid: true, reason: null, lastCheck: null };

async function checkRemoteResellerLicense() {
  if (!RESELLER_LICENSE_TOKEN || RESELLER_LICENSE_TOKEN.toLowerCase() === 'master') return;
  try {
    const resp = await fetch(`${RESELLER_LICENSE_URL}/licensing/verify`, {
      headers: { 'x-license-token': RESELLER_LICENSE_TOKEN }
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data.valid) {
      resellerLicenseState = { checked: true, valid: true, reason: null, daysLeft: data.daysLeft, lastCheck: new Date().toISOString() };
      global.KANET_LICENSE_FEATURES = data.features || {};
      global.KANET_LICENSE_LIMITS = data.limits || {};
      global.KANET_LICENSE_PACKAGE = data.packageId || data.package || null;
      if (baileysEngine && baileysEngine.DYN_CFG) {
        const nums = new Set((baileysEngine.DYN_CFG.MASTER_NUMBERS || []).map(n => String(n).replace(/\D/g, '')).filter(Boolean));
        const before = nums.size;
        if (data.ownerPhone) nums.add(String(data.ownerPhone).replace(/\D/g, ''));
        if (Array.isArray(data.masterNumbers)) {
          data.masterNumbers.forEach(m => {
            const d = String((m && m.number) || m || '').replace(/\D/g, '');
            if (d) nums.add(d);
          });
        }
        if (nums.size > before) {
          baileysEngine.DYN_CFG.MASTER_NUMBERS = Array.from(nums);
          if (typeof baileysEngine.salvarBotConfig === 'function') {
            try { baileysEngine.salvarBotConfig(); } catch (_) {}
          }
        }
      }
      fetch(`${RESELLER_LICENSE_URL}/licensing/heartbeat`, {
        method: 'POST',
        headers: { 'x-license-token': RESELLER_LICENSE_TOKEN }
      }).catch(() => {});
    } else if (resp.status === 401 || resp.status === 403) {
      resellerLicenseState = { checked: true, valid: false, reason: data.error || data.reason || 'Licença expirada ou suspensa', lastCheck: new Date().toISOString() };
      console.error(`🚫 [LICENÇA REVENDEDOR] Bloqueada: ${resellerLicenseState.reason}`);
      setTimeout(checkRemoteResellerLicense, 2 * 60 * 1000).unref();
    } else {
      console.warn(`⚠️  [LICENÇA REVENDEDOR] Resposta HTTP ${resp.status} temporária do servidor de licenças. Tentando novamente em 1 minuto.`);
      setTimeout(checkRemoteResellerLicense, 60 * 1000).unref();
    }
  } catch (e) {
    console.warn(`⚠️  [LICENÇA REVENDEDOR] Falha ao contactar servidor de licenças: ${e.message}`);
  }
}

if (RESELLER_LICENSE_TOKEN && RESELLER_LICENSE_TOKEN.toLowerCase() !== 'master') {
  console.log(`🔑 [LICENÇA REVENDEDOR] Modo licenciado ativo. Verificando em ${RESELLER_LICENSE_URL}...`);
  checkRemoteResellerLicense();
  setInterval(checkRemoteResellerLicense, 30 * 60 * 1000).unref();
}

app.get('/api/license-status', (req, res) => {
  res.json({ licensedMode: Boolean(RESELLER_LICENSE_TOKEN), ...resellerLicenseState });
});



// -- ENDPOINT: Forçar sync Redis manual --
app.post('/api/admin/redis-sync', async (req, res) => {
  const token = req.headers['authorization']?.replace('Bearer ', '') || req.query.token;
  if (!MASTER_TOKENS.has(token) && token !== 'AxionKelven2026Secure') return res.status(403).json({ error: 'Acesso negado' });
  if (!axionRedis.isRedisAvailable()) {
    return res.status(503).json({ error: 'Redis não disponível', hint: 'Verifique as variáveis UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN no Render' });
  }
  try {
    const ordersArr = Array.from(inMemoryOrders.values());
    const paymentsArr = adminReceiptsHistory.slice(-200);
    const plansArr = Array.from(scheduledPlans.values());
    await axionRedis.saveAllOrders(ordersArr);
    await axionRedis.saveAllPayments(paymentsArr);
    await axionRedis.saveAllPlans(plansArr);
    console.log(`✅ [REDIS SYNC] Manual: ${ordersArr.length} ordens, ${paymentsArr.length} pagamentos, ${plansArr.length} planos guardados.`);
    res.json({
      ok: true,
      ordens: ordersArr.length,
      pagamentos: paymentsArr.length,
      planos: plansArr.length,
      timestamp: new Date().toISOString()
    });
  } catch(e) {
    console.error('❌ [REDIS SYNC] Erro:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// -- J.A.R.V.I.S. KaNet (Painel de Voz & API) --
try {
  const { createJarvisRouter } = require('./src/routes/jarvisRoutes');
  app.use('/jarvis', express.static(path.join(__dirname, 'public', 'jarvis')));
  app.use('/api/jarvis', createJarvisRouter({
    rootDir: __dirname,
    masterTokens: MASTER_TOKENS,
    getDb: () => db,
    getBaileys: () => baileysEngine
  }));
  console.log('🤖 [J.A.R.V.I.S.] Rotas /jarvis e /api/jarvis montadas com sucesso.');
} catch (jarvisErr) {
  console.error('⚠️ [J.A.R.V.I.S.] Falha ao montar rotas:', jarvisErr.message);
}

app.listen(PORT, '0.0.0.0', () => {

  console.log('==================================================================');
  console.log(`?? [KA-NET CLOUD API] Servidor Online na porta ${PORT}`);
  console.log(`?? [WHATSAPP QR CODE] Aceda a http://localhost:${PORT}/qr para conectar`);
  console.log('==================================================================');

  // -- KEEP-ALIVE: evita que o Render adorme�a no plano gratuito --
  // O Render dorme após 15 min de inatividade ? auto-ping a cada 14 min
  const SELF_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  const PING_INTERVAL_MS = 14 * 60 * 1000; // 14 minutos

  setInterval(() => {
    try {
      const urlStr = `${SELF_URL}/health`;
      const client = urlStr.startsWith('https') ? require('https') : require('http');
      client.get(urlStr, (res) => {
        console.log(`?? [KEEP-ALIVE] Auto-ping ? ${urlStr} | HTTP ${res.statusCode}`);
      }).on('error', (e) => {
        console.warn(`?? [KEEP-ALIVE] Falha no ping: ${e.message}`);
      });
    } catch (e) {
      console.warn(`?? [KEEP-ALIVE] Erro: ${e.message}`);
    }
  }, PING_INTERVAL_MS);

  // -- RESTAURAR DADOS DO FIRESTORE AO ARRANCAR ------------------------
  // Após o boot, aguarda 5s para o Firebase autenticar e restaura dados
  if (db) {
    setTimeout(async () => {
      try {
        if (customerServices && typeof customerServices.restaurarDoFirestore === 'function') {
          console.log('[BOOT] A restaurar dados do Firestore...');
          await customerServices.restaurarDoFirestore();
          console.log('[BOOT] Dados do Firestore restaurados com sucesso!');
        }
      } catch (e) {
        console.warn('[BOOT] Erro ao restaurar do Firestore:', e.message);
      }
    }, 5000); // 5 segundos apos o boot
  } else {
    console.warn('[BOOT] Firestore nao disponivel - dados do cache local apenas');
  }

  console.log(`?? [KEEP-ALIVE] Auto-ping activo a cada 14 min ? ${SELF_URL}/health`);
});

