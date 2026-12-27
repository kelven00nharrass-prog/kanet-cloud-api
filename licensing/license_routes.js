/**
 * Ka-Net Licensing System — Rotas REST API
 * -----------------------------------------
 * Todas as rotas do sistema de licenciamento.
 * Montadas em /licensing/ no servidor principal.
 */

'use strict';

const express = require('express');
const path    = require('path');
const router  = express.Router();

// ─── Painel Admin (UI estática) ───────────────────────────────────────────────
router.use('/admin', express.static(path.join(__dirname, 'admin')));
router.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin', 'index.html')));

// ─── Painel do Licenciado (Portal do Cliente) ─────────────────────────────
router.use('/portal', express.static(path.join(__dirname, 'client')));
router.get('/portal', (req, res) => res.sendFile(path.join(__dirname, 'client', 'index.html')));

const {
  createLicense, getAllLicenses, getLicenseById,
  getLicenseByToken, renewLicense, suspendLicense,
  activateLicense, deleteLicense, updateLicense,
  addMasterNumber, removeMasterNumber, updateMasterPermissions,
  registerWhatsappSession, unregisterWhatsappSession,
  getLimites,
  getStats, checkLicenseValidity, updateHeartbeat
} = require('./license_manager');

const { requireMaster, requireLicense } = require('./license_middleware');
const { listPackages, getPackage, resolvePackageId } = require('./packages');

// ─── Rota de teste ───────────────────────────────────────────────────────────
router.get('/ping', (req, res) => {
  res.json({ success: true, message: '🟢 Ka-Net Licensing API está online', ts: new Date().toISOString() });
});

// ─── Login unificado (Kelven Master ou Licenciado) ───────────────────────────
router.post('/login', (req, res) => {
  try {
    const { username = '', password = '' } = req.body;
    const cleanUser = String(username).trim().toLowerCase();
    const cleanPass = String(password).trim();

    // 1. Verificação MASTER (Kelven)
    const isMasterUser = ['kelven', 'admin', 'master'].includes(cleanUser) || cleanUser === '';
    const isMasterPass = ['kanet2026', 'kanet-master-kelven-2026', 'kanetkelven2026secure'].includes(cleanPass.toLowerCase());

    if ((isMasterUser && isMasterPass) || cleanPass === 'Axion-MASTER-KELVEN-2026' || cleanPass === 'AxionKelven2026Secure') {
      return res.json({
        success: true,
        role: 'master',
        token: 'Axion-MASTER-KELVEN-2026',
        ownerName: 'Kelven (Master)',
        message: 'Bem-vindo, Kelven!'
      });
    }

    // 2. Verificação LICENCIADO
    const all = getAllLicenses();
    const lic = all.find(l => {
      const tokenMatch = (l.masterToken === cleanPass) || (l.masterToken === cleanUser);
      const nameMatch = l.ownerName && l.ownerName.toLowerCase() === cleanUser;
      const idMatch = l.licenseId && l.licenseId.toLowerCase() === cleanUser;
      const phoneMatch = l.ownerPhone && l.ownerPhone.replace(/\D/g, '') === cleanUser.replace(/\D/g, '');

      if (tokenMatch) return true;
      if ((nameMatch || idMatch || phoneMatch) && (cleanPass === l.masterToken || cleanPass.toLowerCase() === l.ownerName.toLowerCase())) {
        return true;
      }
      return false;
    });

    if (lic) {
      const check = checkLicenseValidity(lic.masterToken);
      if (!check.valid) {
        return res.status(403).json({ success: false, error: `Licença ${check.reason || 'inválida ou expirada'}` });
      }
      return res.json({
        success: true,
        role: 'licensee',
        token: lic.masterToken,
        ownerName: lic.ownerName,
        serverUrl: lic.serverUrl || '',
        license: lic,
        message: `Bem-vindo, ${lic.ownerName}!`
      });
    }

    return res.status(401).json({
      success: false,
      error: 'Utilizador ou palavra-passe incorretos.'
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Pacotes disponíveis (público) ───────────────────────────────────────────
router.get('/packages', (req, res) => {
  res.json({ success: true, packages: listPackages() });
});

// ─── Estatísticas (apenas Kelven) ────────────────────────────────────────────
router.get('/stats', requireMaster, (req, res) => {
  try {
    res.json({ success: true, stats: getStats() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Listar todas as licenças (apenas Kelven) ────────────────────────────────
router.get('/licenses', requireMaster, (req, res) => {
  try {
    const all = getAllLicenses();
    res.json({ success: true, count: all.length, licenses: all });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Seed manual do Firestore (apenas Kelven) ────────────────────────────────
// Força upload de todas as licenças locais para o Firestore sem precisar reiniciar
router.post('/seed-firestore', requireMaster, async (req, res) => {
  try {
    const licMgr = require('./license_manager');
    // Reutiliza o firestoreDb já inicializado dentro do license_manager (via initFirestore chamado no boot)
    // Chamamos initFirestore novamente — ele é idempotente e faz merge+seed
    if (typeof licMgr._getFirestoreDb === 'function') {
      const dbInstance = licMgr._getFirestoreDb();
      if (!dbInstance) {
        return res.status(503).json({ success: false, error: 'Firestore ainda não inicializado. Aguarde o boot ou reinicie.' });
      }
      await licMgr.initFirestore(dbInstance);
    } else {
      // fallback: chama seed directo se já foi inicializado internamente
      await licMgr.initFirestore(licMgr._firestoreDb || null);
    }
    const all = getAllLicenses();
    res.json({ success: true, message: `Seed concluído. ${all.length} licença(s) sincronizada(s).`, licenses: all });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Criar licença (apenas Kelven) ───────────────────────────────────────────
router.post('/licenses', requireMaster, (req, res) => {
  try {
    const { ownerName, ownerPhone, packageId, durationDays, masterNumbers, portMapping } = req.body;
    const license = createLicense({ ownerName, ownerPhone, packageId, durationDays, masterNumbers, portMapping });
    res.status(201).json({ success: true, license });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── Ver uma licença específica (apenas Kelven) ───────────────────────────────
router.get('/licenses/:id', requireMaster, (req, res) => {
  try {
    const lic = getLicenseById(req.params.id);
    if (!lic) return res.status(404).json({ success: false, error: 'Licença não encontrada' });
    res.json({ success: true, license: lic });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Renovar licença (apenas Kelven) ─────────────────────────────────────────
router.post('/licenses/:id/renew', requireMaster, (req, res) => {
  try {
    const { durationDays = 30 } = req.body;
    const lic = renewLicense(req.params.id, durationDays);
    res.json({ success: true, license: lic, message: `Licença renovada por ${durationDays} dias` });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── Suspender licença (apenas Kelven) ───────────────────────────────────────
router.post('/licenses/:id/suspend', requireMaster, (req, res) => {
  try {
    const { reason = 'Suspensa pelo administrador' } = req.body;
    const lic = suspendLicense(req.params.id, reason);
    res.json({ success: true, license: lic });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── Activar licença (apenas Kelven) ─────────────────────────────────────────
router.post('/licenses/:id/activate', requireMaster, (req, res) => {
  try {
    const lic = activateLicense(req.params.id);
    res.json({ success: true, license: lic });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── Apagar licença (apenas Kelven) ──────────────────────────────────────────
router.delete('/licenses/:id', requireMaster, (req, res) => {
  try {
    const removed = deleteLicense(req.params.id);
    res.json({ success: true, removed, message: 'Licença eliminada' });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── Actualizar notas / mapeamento de portas (apenas Kelven) ─────────────────
router.patch('/licenses/:id', requireMaster, (req, res) => {
  try {
    const lic = updateLicense(req.params.id, req.body);
    res.json({ success: true, license: lic });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// Rotas do LICENCIADO (usa o próprio token)
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Ver dados da sua própria licença ────────────────────────────────────────
router.get('/me', requireLicense, (req, res) => {
  const lic = req.license;
  // Omitir token por segurança se não for o master
  const safe = { ...lic };
  if (!req.isMaster) delete safe.masterToken;
  res.json({ success: true, license: safe });
});

// ─── Heartbeat (bot envia a cada hora para confirmar que está vivo) ───────────
router.post('/heartbeat', requireLicense, (req, res) => {
  try {
    updateHeartbeat(req.license.licenseId);
    const now = new Date();
    const expiry = new Date(req.license.expiryDate);
    const msLeft = expiry - now;
    const daysLeft = Math.ceil(msLeft / (1000 * 60 * 60 * 24));

    res.json({
      success: true,
      licenseId: req.license.licenseId,
      status: req.license.status,
      daysLeft: daysLeft > 0 ? daysLeft : 0,
      expiryDate: req.license.expiryDate
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Verificar validade rápida (sem dados sensíveis) ─────────────────────────
router.get('/verify', requireLicense, (req, res) => {
  const expiry = new Date(req.license.expiryDate);
  const msLeft = expiry - new Date();
  const pkgId = resolvePackageId(req.license.packageId) || 'start';
  const pkg = getPackage(pkgId);
  const limites = getLimites(req.license.licenseId);
  const modes = (pkg && Array.isArray(pkg.modes)) ? pkg.modes : ['diarios'];
  const allowFornecimento = modes.includes('fornecimento') || pkgId === 'fornecedor' || pkgId === 'ilimitado';
  const allowRevenda = pkgId !== 'fornecedor';
  const maxSalesGroups = limites.grupos_max >= 9999 ? -1 : limites.grupos_max;
  res.json({
    success:       true,
    valid:         true,
    licenseId:     req.license.licenseId,
    package:       pkgId,
    packageId:     pkgId,
    limits:        limites,
    features: {
      allowRevenda,
      allowFornecimento,
      maxSalesGroups,
      maxPhones: limites.celulares_max >= 9999 ? -1 : limites.celulares_max,
      maxTables: limites.tabelas_max >= 9999 ? -1 : limites.tabelas_max,
      salesLimitCycle: limites.vendas_ciclo_max,
      salesLimitDay: limites.vendas_dia_max,
      modes,
      salesThisCycle: req.license.salesThisCycle || 0,
      salesToday: req.license.salesToday || 0,
      pendingUpgradePackageId: req.license.pendingUpgradePackageId || null
    },
    ownerName:     req.license.ownerName || '',
    ownerPhone:    req.license.ownerPhone || '',
    masterNumbers: Array.isArray(req.license.masterNumbers) ? req.license.masterNumbers : [],
    daysLeft:      Math.ceil(msLeft / (1000 * 60 * 60 * 24)),
    expiryDate:    req.license.expiryDate
  });
});

// ─── Renovação automática in-app (M-Pesa / e-Mola) ───────────────────────────
router.post('/me/renew', requireLicense, async (req, res) => {
  try {
    const { packageId, durationDays, proofText } = req.body || {};
    const lic = req.license;
    const targetPkg = String(packageId || lic.packageId || 'revendedor_basico').toLowerCase();
    const days = Number(durationDays) || 30;

    const priceMatrix = {
      revendedor_basico: { 1: 50, 3: 140, 7: 320, 15: 650, 30: 1200 },
      revendedor_pro:    { 1: 60, 3: 170, 7: 400, 15: 800, 30: 1500 },
      fornecedor:        { 1: 75, 3: 200, 7: 480, 15: 950, 30: 1800 },
      full:              { 1: 85, 3: 230, 7: 530, 15: 1050, 30: 2000 }
    };
    const pkgTable = priceMatrix[targetPkg];
    if (!pkgTable || !pkgTable[days]) {
      return res.status(400).json({ success: false, error: 'Pacote ou duração inválida.' });
    }
    const expectedPrice = pkgTable[days];

    const rawProof = String(proofText || '').trim();
    const mTxn = rawProof.match(/\b(PP\d{6}\.\d{4}\.[A-Z0-9]+|[A-Z0-9]{8,14})\b/i);
    if (!mTxn) {
      return res.status(400).json({ success: false, error: 'Cole o SMS completo ou o ID da transação M-Pesa/e-Mola.' });
    }
    const txnId = mTxn[1].toUpperCase();

    if (typeof global.findAndUseLicensePayment !== 'function') {
      return res.status(503).json({ success: false, error: 'Verificador de pagamentos indisponível no momento.' });
    }
    const check = await global.findAndUseLicensePayment(txnId, lic.licenseId);
    if (!check.ok) {
      return res.status(400).json({ success: false, error: check.reason });
    }
    const paidVal = Number(check.payment.valor || 0);
    if (paidVal < expectedPrice) {
      return res.status(400).json({
        success: false,
        error: `Valor insuficiente no comprovativo ${txnId}: recebido ${paidVal} MT, necessário ${expectedPrice} MT.`
      });
    }

    await check.markUsed();
    if (targetPkg !== lic.packageId) {
      updateLicense(lic.licenseId, { packageId: targetPkg });
    }
    const updated = renewLicense(lic.licenseId, days);
    const msLeft = new Date(updated.expiryDate) - new Date();
    const daysLeft = Math.ceil(msLeft / (1000 * 60 * 60 * 24));

    if (typeof global.notifyLicenseRenewal === 'function') {
      global.notifyLicenseRenewal(
        `👑 *RENOVAÇÃO AUTOMÁTICA DE LICENÇA!* ✅\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🆔 *Licença:* ${updated.licenseId} (${updated.ownerName})\n` +
        `📦 *Pacote:* ${targetPkg} (${days} dias)\n` +
        `💰 *Valor:* *${paidVal} MT*\n` +
        `🔑 *Ref:* \`${txnId}\`\n` +
        `📅 *Nova Validade:* ${String(updated.expiryDate).slice(0, 10)} (${daysLeft} dias)`
      );
    }

    return res.json({
      success: true,
      mensagem: `✅ Licença renovada automaticamente por ${days} dias!`,
      license: updated,
      daysLeft
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ─── Gerir números master da sua licença ─────────────────────────────────────
router.get('/me/masters', requireLicense, (req, res) => {
  res.json({ success: true, masterNumbers: req.license.masterNumbers });
});

router.post('/me/masters', requireLicense, (req, res) => {
  try {
    const { number, permissions } = req.body;
    if (!number) return res.status(400).json({ success: false, error: 'number é obrigatório' });
    const lic = addMasterNumber(req.license.licenseId, number, permissions);
    res.status(201).json({ success: true, masterNumbers: lic.masterNumbers });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.delete('/me/masters/:number', requireLicense, (req, res) => {
  try {
    const lic = removeMasterNumber(req.license.licenseId, req.params.number);
    res.json({ success: true, masterNumbers: lic.masterNumbers });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.patch('/me/masters/:number/permissions', requireLicense, (req, res) => {
  try {
    const { permissions } = req.body;
    if (!Array.isArray(permissions)) return res.status(400).json({ success: false, error: 'permissions deve ser array' });
    const lic = updateMasterPermissions(req.license.licenseId, req.params.number, permissions);
    res.json({ success: true, masterNumbers: lic.masterNumbers });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── Mapeamento de portas (pacote FULL) ──────────────────────────────────────
router.get('/me/port-mapping', requireLicense, (req, res) => {
  const pkg = require('./packages').getPackage(req.license.packageId);
  if (!pkg?.portMapping) {
    return res.status(403).json({ success: false, error: 'Mapeamento de portas apenas disponível no pacote FULL' });
  }
  res.json({ success: true, portMapping: req.license.portMapping });
});

router.put('/me/port-mapping', requireLicense, (req, res) => {
  try {
    const pkg = require('./packages').getPackage(req.license.packageId);
    if (!pkg?.portMapping) {
      return res.status(403).json({ success: false, error: 'Mapeamento de portas apenas disponível no pacote FULL' });
    }
    const { portMapping } = req.body;
    // Validar valores: apenas 'revenda', 'fornecimento', 'ambos'
    const valid = ['revenda', 'fornecimento', 'ambos'];
    for (const [port, type] of Object.entries(portMapping)) {
      if (!valid.includes(type)) {
        return res.status(400).json({ success: false, error: `Tipo inválido para porta ${port}: ${type}. Use: ${valid.join(', ')}` });
      }
    }
    const lic = updateLicense(req.license.licenseId, { portMapping });
    res.json({ success: true, portMapping: lic.portMapping });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── Sessões WhatsApp ─────────────────────────────────────────────────────────
router.get('/me/sessions', requireLicense, (req, res) => {
  res.json({ success: true, sessions: req.license.whatsappSessions });
});

router.post('/me/sessions', requireLicense, (req, res) => {
  try {
    const { sessionId, phone } = req.body;
    if (!sessionId || !phone) return res.status(400).json({ success: false, error: 'sessionId e phone são obrigatórios' });
    const lic = registerWhatsappSession(req.license.licenseId, sessionId, phone);
    res.status(201).json({ success: true, sessions: lic.whatsappSessions });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.delete('/me/sessions/:sessionId', requireLicense, (req, res) => {
  try {
    const lic = unregisterWhatsappSession(req.license.licenseId, req.params.sessionId);
    res.json({ success: true, sessions: lic.whatsappSessions });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

module.exports = router;
