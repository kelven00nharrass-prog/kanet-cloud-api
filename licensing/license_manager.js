/**
 * Ka-Net Licensing System — Gestor de Licenças
 * ---------------------------------------------
 * Lê e grava licenças num ficheiro JSON local.
 * Não afecta nenhum ficheiro do sistema actual.
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { getPackage, isValidPackage, resolvePackageId, packageHasMode } = require('./packages');

const DB_PATH = path.join(__dirname, 'data', 'licenses.json');
let firestoreDb = null;

// ─── Cache em memória (sobrevive a disco efémero do Render) ──────────────────
// Populado pelo initFirestore. Enquanto o processo vive, as licenças ficam aqui.
let _memCache = null; // { licenses: [], _meta: {} } ou null se ainda não carregado

function _setMemCache(db) {
  if (db && Array.isArray(db.licenses)) _memCache = db;
}

// ─── Helpers de I/O ────────────────────────────────────────────────────────

function readDB() {
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    // Se o ficheiro tem dados, actualiza cache
    if (parsed && Array.isArray(parsed.licenses) && parsed.licenses.length > 0) {
      _memCache = parsed;
    }
    // Se ficheiro está vazio mas temos cache em memória, usa cache
    if ((!parsed || !parsed.licenses || parsed.licenses.length === 0) && _memCache && _memCache.licenses.length > 0) {
      console.warn('[Ka-Net-License] Ficheiro local vazio, usando cache em memória.');
      return _memCache;
    }
    return parsed;
  } catch (e) {
    // Ficheiro não existe — tentar usar cache
    if (_memCache && _memCache.licenses.length > 0) {
      console.warn('[Ka-Net-License] Ficheiro local inacessível, usando cache em memória.');
      return _memCache;
    }
    return { licenses: [], _meta: { version: '1.0' } };
  }
}

function writeDB(db) {
  _setMemCache(db); // actualizar cache antes de escrever em disco
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), 'utf8');
  if (firestoreDb && Array.isArray(db.licenses)) {
    for (const lic of db.licenses) {
      if (lic && lic.licenseId) {
        firestoreDb.collection('kanet_licenses').doc(lic.licenseId).set(lic).catch(err => {
          console.warn(`[Ka-Net-License] Falha ao guardar ${lic.licenseId} no Firestore:`, err.message);
        });
      }
    }
  }
}

async function initFirestore(dbInstance) {
  if (!dbInstance) return;
  firestoreDb = dbInstance;
  try {
    const snap = await firestoreDb.collection('kanet_licenses').get();
    const localDb = readDB();
    const byId = new Map();
    for (const lic of (localDb.licenses || [])) {
      if (lic && lic.licenseId) byId.set(lic.licenseId, lic);
    }
    let cloudCount = 0;
    const cloudIds = new Set();
    snap.forEach(doc => {
      const data = doc.data();
      if (data && data.licenseId) {
        byId.set(data.licenseId, data);
        cloudIds.add(data.licenseId);
        cloudCount++;
      }
    });
    const merged = {
      licenses: Array.from(byId.values()),
      _meta: localDb._meta || { version: '1.0' }
    };
    _setMemCache(merged); // ← popular cache em memória imediatamente
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    fs.writeFileSync(DB_PATH, JSON.stringify(merged, null, 2), 'utf8');

    // Garantir que licenças locais (ex: seed inicial do repositório) sejam enviadas para o Firestore se ainda não estiverem lá
    for (const lic of merged.licenses) {
      if (lic && lic.licenseId && !cloudIds.has(lic.licenseId)) {
        firestoreDb.collection('kanet_licenses').doc(lic.licenseId).set(lic).catch(err => {
          console.warn(`[Ka-Net-License] Falha ao subir ${lic.licenseId} para o Firestore:`, err.message);
        });
      }
    }
    console.log(`🔑 [LICENSING] Firestore sincronizado: ${cloudCount} da nuvem, ${merged.licenses.length} total.`);
  } catch (e) {
    console.warn('⚠️  [LICENSING] Erro ao sincronizar Firestore:', e.message);
  }
}

// ─── Gerador de Token ───────────────────────────────────────────────────────

function generateToken(tenantId) {
  const rand = uuidv4().split('-')[0].toUpperCase();
  return `KN-${tenantId.toUpperCase()}-${rand}`;
}

// ─── Gerador de ID incremental ──────────────────────────────────────────────

function nextLicenseId(db) {
  const ids = db.licenses.map(l => parseInt(l.numericId || 0, 10));
  const max = ids.length > 0 ? Math.max(...ids) : 0;
  const next = max + 1;
  return {
    numericId: next,
    licenseId: `KN${String(next).padStart(3, '0')}`
  };
}

// ─── CREATE ─────────────────────────────────────────────────────────────────

/**
 * Cria uma nova licença
 * @param {Object} opts
 * @param {string} opts.ownerName       - Nome do licenciado
 * @param {string} opts.ownerPhone      - Número de telefone (ex: 258841234567)
 * @param {string} opts.packageId       - ID do pacote (revendedor_basico, etc.)
 * @param {number} opts.durationDays    - Duração em dias (padrão: 30)
 * @param {Array}  opts.masterNumbers   - Números master [{number, permissions:[]}]
 * @param {Object} opts.portMapping     - Mapeamento de portas (só pacote FULL)
 * @returns {Object} licença criada
 */
function createLicense(opts) {
  const {
    ownerName,
    ownerPhone,
    packageId,
    durationDays = 30,
    masterNumbers = [],
    portMapping = {},
    serverUrl = '',
    notes = ''
  } = opts;

  if (!ownerName || !ownerPhone || !packageId) {
    throw new Error('ownerName, ownerPhone e packageId são obrigatórios');
  }

  if (!isValidPackage(packageId)) {
    throw new Error(`Pacote inválido: ${packageId}`);
  }

  const resolvedPkgId = resolvePackageId(packageId);
  const pkg = getPackage(resolvedPkgId);
  const db  = readDB();
  const { numericId, licenseId } = nextLicenseId(db);

  const now    = new Date();
  const expiry = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
  const billingCycle = durationDays <= 7 ? 'weekly' : 'monthly';
  const todayStr = new Date(now.getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10);

  const license = {
    licenseId,
    numericId,
    ownerName,
    ownerPhone,
    packageId: resolvedPkgId,
    packageName: pkg.name,
    billingCycle,
    status: 'active',          // active | expired | suspended | trial
    startDate:  now.toISOString(),
    expiryDate: expiry.toISOString(),
    durationDays,
    salesThisCycle: 0,
    salesToday: 0,
    salesDate: todayStr,
    pendingUpgradePackageId: null,
    masterToken: generateToken(licenseId),
    masterNumbers: masterNumbers.map(m => ({
      number:      m.number,
      permissions: m.permissions || ['admin']
    })),
    portMapping: pkg.portMapping ? portMapping : {},
    serverUrl: String(serverUrl || '').trim().replace(/\/+$/, ''),
    whatsappSessions: [],      // sessões WA conectadas
    createdAt:    now.toISOString(),
    updatedAt:    now.toISOString(),
    lastHeartbeat: null,
    notes: notes || ''
  };

  db.licenses.push(license);
  writeDB(db);

  return license;
}

// ─── READ ────────────────────────────────────────────────────────────────────

function getAllLicenses() {
  return readDB().licenses;
}

function getLicenseById(licenseId) {
  const db = readDB();
  return db.licenses.find(l => l.licenseId === licenseId) || null;
}

function getLicenseByToken(token) {
  const db = readDB();
  return db.licenses.find(l => l.masterToken === token) || null;
}

function getLicenseByPhone(phone) {
  const db = readDB();
  return db.licenses.find(l => l.ownerPhone === phone) || null;
}

// ─── UPDATE ──────────────────────────────────────────────────────────────────

function updateLicense(licenseId, changes) {
  const db = readDB();
  const idx = db.licenses.findIndex(l => l.licenseId === licenseId);
  if (idx === -1) throw new Error(`Licença ${licenseId} não encontrada`);

  // Campos protegidos que não podem ser alterados directamente
  const protected_ = ['licenseId', 'numericId', 'createdAt'];
  protected_.forEach(f => delete changes[f]);

  db.licenses[idx] = {
    ...db.licenses[idx],
    ...changes,
    updatedAt: new Date().toISOString()
  };

  writeDB(db);
  return db.licenses[idx];
}

// ─── RENOVAR ─────────────────────────────────────────────────────────────────

function renewLicense(licenseId, durationDays = 30) {
  const lic = getLicenseById(licenseId);
  if (!lic) throw new Error(`Licença ${licenseId} não encontrada`);

  // Se já expirou, renovar a partir de agora; senão, adicionar ao prazo actual
  const base = (lic.status === 'expired' || new Date(lic.expiryDate) < new Date())
    ? new Date()
    : new Date(lic.expiryDate);

  const newExpiry = new Date(base.getTime() + durationDays * 24 * 60 * 60 * 1000);
  const nextPkgId = lic.pendingUpgradePackageId ? resolvePackageId(lic.pendingUpgradePackageId) : resolvePackageId(lic.packageId);
  const nextPkg = getPackage(nextPkgId);

  return updateLicense(licenseId, {
    status:     'active',
    expiryDate: newExpiry.toISOString(),
    durationDays,
    billingCycle: durationDays <= 7 ? 'weekly' : 'monthly',
    packageId: nextPkg ? nextPkg.id : lic.packageId,
    packageName: nextPkg ? nextPkg.name : lic.packageName,
    salesThisCycle: 0,
    pendingUpgradePackageId: null
  });
}

// ─── SUSPENDER / ACTIVAR ─────────────────────────────────────────────────────

function suspendLicense(licenseId, reason = '') {
  return updateLicense(licenseId, { status: 'suspended', notes: reason });
}

function activateLicense(licenseId) {
  const lic = getLicenseById(licenseId);
  if (!lic) throw new Error(`Licença ${licenseId} não encontrada`);
  // Só activa se ainda não expirou
  if (new Date(lic.expiryDate) < new Date()) {
    throw new Error('Licença expirada — renove primeiro');
  }
  return updateLicense(licenseId, { status: 'active' });
}

// ─── DELETE ──────────────────────────────────────────────────────────────────

function deleteLicense(licenseId) {
  const db = readDB();
  const idx = db.licenses.findIndex(l => l.licenseId === licenseId);
  if (idx === -1) throw new Error(`Licença ${licenseId} não encontrada`);
  const removed = db.licenses.splice(idx, 1)[0];
  writeDB(db);
  if (firestoreDb) {
    firestoreDb.collection('kanet_licenses').doc(licenseId).delete().catch(() => {});
  }
  return removed;
}

// ─── HEARTBEAT ───────────────────────────────────────────────────────────────

function updateHeartbeat(licenseId) {
  return updateLicense(licenseId, { lastHeartbeat: new Date().toISOString() });
}

// ─── VERIFICAÇÃO DE VALIDADE ─────────────────────────────────────────────────

/**
 * Verifica se uma licença é válida neste momento
 * @returns {{ valid: boolean, reason: string, license: Object|null }}
 */
function checkLicenseValidity(token) {
  const lic = getLicenseByToken(token);

  if (!lic) {
    return { valid: false, reason: 'Token inválido', license: null };
  }

  if (lic.status === 'suspended') {
    return { valid: false, reason: 'Licença suspensa', license: lic };
  }

  if (new Date(lic.expiryDate) < new Date()) {
    // Marcar como expirado se ainda não estava
    if (lic.status !== 'expired') {
      updateLicense(lic.licenseId, { status: 'expired' });
      lic.status = 'expired';
    }
    return { valid: false, reason: 'Licença expirada', license: lic };
  }

  if (lic.status !== 'active') {
    return { valid: false, reason: `Estado inválido: ${lic.status}`, license: lic };
  }

  return { valid: true, reason: 'OK', license: lic };
}

// ─── NÚMEROS MASTER ──────────────────────────────────────────────────────────

function addMasterNumber(licenseId, number, permissions = ['admin']) {
  const lic = getLicenseById(licenseId);
  if (!lic) throw new Error(`Licença ${licenseId} não encontrada`);

  const existing = lic.masterNumbers.find(m => m.number === number);
  if (existing) throw new Error(`Número ${number} já é master nesta licença`);

  lic.masterNumbers.push({ number, permissions });
  return updateLicense(licenseId, { masterNumbers: lic.masterNumbers });
}

function removeMasterNumber(licenseId, number) {
  const lic = getLicenseById(licenseId);
  if (!lic) throw new Error(`Licença ${licenseId} não encontrada`);

  const filtered = lic.masterNumbers.filter(m => m.number !== number);
  return updateLicense(licenseId, { masterNumbers: filtered });
}

function updateMasterPermissions(licenseId, number, permissions) {
  const lic = getLicenseById(licenseId);
  if (!lic) throw new Error(`Licença ${licenseId} não encontrada`);

  const masters = lic.masterNumbers.map(m =>
    m.number === number ? { ...m, permissions } : m
  );
  return updateLicense(licenseId, { masterNumbers: masters });
}

// ─── SESSÕES WHATSAPP ────────────────────────────────────────────────────────

function registerWhatsappSession(licenseId, sessionId, phone) {
  const lic = getLicenseById(licenseId);
  if (!lic) throw new Error(`Licença ${licenseId} não encontrada`);

  const pkg = getPackage(lic.packageId);
  const max = pkg.maxWhatsapps;

  // Verificar limite (se não for ilimitado)
  if (max !== -1 && lic.whatsappSessions.length >= max) {
    throw new Error(`Limite de ${max} WhatsApp(s) atingido para este pacote`);
  }

  const already = lic.whatsappSessions.find(s => s.sessionId === sessionId);
  if (already) return lic; // já registado

  lic.whatsappSessions.push({
    sessionId,
    phone,
    connectedAt: new Date().toISOString(),
    status: 'connected'
  });

  return updateLicense(licenseId, { whatsappSessions: lic.whatsappSessions });
}

function unregisterWhatsappSession(licenseId, sessionId) {
  const lic = getLicenseById(licenseId);
  if (!lic) throw new Error(`Licença ${licenseId} não encontrada`);

  const sessions = lic.whatsappSessions.filter(s => s.sessionId !== sessionId);
  return updateLicense(licenseId, { whatsappSessions: sessions });
}

// ─── LIMITES, VENDAS & MODOS POR PLANO ────────────────────────────────────────

function getLimites(licenseId) {
  const lic = getLicenseById(licenseId);
  const pkg = lic ? getPackage(lic.packageId) : null;
  if (!pkg) {
    return {
      pacote: 'start',
      grupos_max: 1,
      whatsapps_max: 1,
      tabelas_max: 1,
      pacotes_por_tabela_max: 32,
      vendas_ciclo_max: 1800,
      vendas_dia_max: 120,
      modes: ['diarios']
    };
  }
  const isWeekly = lic.billingCycle === 'weekly' || Number(lic.durationDays) <= 7;
  const maxWa = pkg.maxWhatsapps === -1 ? 9999 : pkg.maxWhatsapps;
  const maxGrpPerWa = pkg.maxGroupsPerWhatsapp === -1 ? 9999 : pkg.maxGroupsPerWhatsapp;
  const maxPhones = (pkg.maxPhones === -1 || pkg.maxPhones === undefined) ? 9999 : pkg.maxPhones;
  return {
    pacote: pkg.id,
    pacoteNome: pkg.name,
    billingCycle: isWeekly ? 'weekly' : 'monthly',
    celulares_max: maxPhones,
    grupos_max: maxGrpPerWa === 9999 ? 9999 : maxWa * maxGrpPerWa,
    grupos_por_numero_max: maxGrpPerWa,
    whatsapps_max: maxWa,
    tabelas_max: pkg.maxTables === -1 ? 9999 : pkg.maxTables,
    pacotes_por_tabela_max: pkg.maxPackagesPerTable === -1 ? 9999 : pkg.maxPackagesPerTable,
    vendas_ciclo_max: isWeekly ? pkg.salesLimitWeek : pkg.salesLimitMonth,
    vendas_dia_max: pkg.salesLimitDay,
    modes: pkg.modes || ['diarios']
  };
}

function checkGroupLimit(licenseId, currentGroupsCount) {
  const lim = getLimites(licenseId);
  const allowed = currentGroupsCount < lim.grupos_max;
  return {
    allowed,
    current: currentGroupsCount,
    max: lim.grupos_max,
    pacote: lim.pacoteNome || lim.pacote
  };
}

function hasMode(licenseId, modeId) {
  const lic = getLicenseById(licenseId);
  if (!lic) return false;
  return packageHasMode(lic.packageId, modeId);
}

/**
 * Regista uma venda no ciclo/dia da licença.
 * Nunca pára uma venda: se ultrapassar o limite do plano, agenda upgrade automático para o ciclo seguinte.
 */
function recordLicenseSale(licenseId) {
  const lic = getLicenseById(licenseId);
  if (!lic) return null;
  const pkg = getPackage(lic.packageId);
  if (!pkg) return null;

  const todayStr = new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10);
  const salesToday = (lic.salesDate === todayStr ? Number(lic.salesToday || 0) : 0) + 1;
  const salesThisCycle = Number(lic.salesThisCycle || 0) + 1;
  const isWeekly = lic.billingCycle === 'weekly' || Number(lic.durationDays) <= 7;
  const cycleLimit = isWeekly ? pkg.salesLimitWeek : pkg.salesLimitMonth;
  const dayLimit = pkg.salesLimitDay;

  let pendingUpgradePackageId = lic.pendingUpgradePackageId || null;
  if (!pendingUpgradePackageId && pkg.nextPackageId) {
    if ((cycleLimit > 0 && salesThisCycle > cycleLimit) || (dayLimit > 0 && salesToday > dayLimit)) {
      pendingUpgradePackageId = pkg.nextPackageId;
    }
  }

  return updateLicense(licenseId, {
    salesToday,
    salesThisCycle,
    salesDate: todayStr,
    pendingUpgradePackageId
  });
}

// ─── ESTATÍSTICAS ────────────────────────────────────────────────────────────

function getStats() {
  const all = getAllLicenses();
  const now = new Date();

  return {
    total:     all.length,
    active:    all.filter(l => l.status === 'active' && new Date(l.expiryDate) > now).length,
    expired:   all.filter(l => l.status === 'expired' || new Date(l.expiryDate) <= now).length,
    suspended: all.filter(l => l.status === 'suspended').length,
    byPackage: {
      start:      all.filter(l => resolvePackageId(l.packageId) === 'start').length,
      essencial:  all.filter(l => resolvePackageId(l.packageId) === 'essencial').length,
      avancado:   all.filter(l => resolvePackageId(l.packageId) === 'avancado').length,
      turbo:      all.filter(l => resolvePackageId(l.packageId) === 'turbo').length,
      fornecedor: all.filter(l => resolvePackageId(l.packageId) === 'fornecedor').length,
      ilimitado:  all.filter(l => resolvePackageId(l.packageId) === 'ilimitado').length
    },
    revenueMonthly: all
      .filter(l => l.status === 'active')
      .reduce((sum, l) => {
        const pkg = getPackage(l.packageId);
        return sum + (pkg ? pkg.price : 0);
      }, 0)
  };
}

module.exports = {
  createLicense,
  getAllLicenses,
  getLicenseById,
  getLicenseByToken,
  getLicenseByPhone,
  updateLicense,
  renewLicense,
  suspendLicense,
  activateLicense,
  deleteLicense,
  updateHeartbeat,
  checkLicenseValidity,
  addMasterNumber,
  removeMasterNumber,
  updateMasterPermissions,
  registerWhatsappSession,
  unregisterWhatsappSession,
  getLimites,
  checkGroupLimit,
  hasMode,
  recordLicenseSale,
  getStats,
  initFirestore,
  _getFirestoreDb: () => firestoreDb
};
