/**
 * J.A.R.V.I.S. KaNet - Monitor Proativo (Fase 3)
 * Vigia em segundo plano:
 *  - Gateways/celulares offline
 *  - Pedidos travados na fila (> 3 min)
 *  - Pico de falhas recentes
 *  - Resumo diário automático
 */

function createJarvisMonitor(options = {}) {
  const jarvisService = options.jarvisService;
  const getBaileys = typeof options.getBaileys === 'function' ? options.getBaileys : () => null;
  const intervalMs = Number(process.env.JARVIS_MONITOR_INTERVAL_MS) || 90000;

  const alerts = [];
  const cooldowns = new Map();
  let timer = null;
  let lastDailySummaryDate = null;

  function pushAlert({ key, severity = 'warning', title, message }) {
    const now = Date.now();
    const lastSent = cooldowns.get(key) || 0;
    // Evita spam do mesmo alerta por 10 minutos
    if (now - lastSent < 10 * 60 * 1000) return null;

    cooldowns.set(key, now);
    const alert = {
      id: `ALT-${now}-${Math.random().toString(36).slice(2, 6)}`,
      severity,
      title,
      message,
      createdAt: new Date().toISOString(),
      acknowledged: false
    };

    alerts.unshift(alert);
    if (alerts.length > 40) alerts.pop();

    const ownerPhone = (process.env.JARVIS_OWNER_WHATSAPP || '').replace(/\D/g, '');
    const baileys = getBaileys();
    if (ownerPhone && baileys && typeof baileys.sendTextMessage === 'function') {
      const jid = ownerPhone.includes('@') ? ownerPhone : `${ownerPhone}@s.whatsapp.net`;
      baileys.sendTextMessage(jid, `🤖 *J.A.R.V.I.S. Alerta (${severity.toUpperCase()})*\n*${title}*\n${message}`).catch(() => {});
    }

    return alert;
  }

  async function runCheck() {
    if (!jarvisService) return;
    try {
      const [overview, diag] = await Promise.all([
        jarvisService.executeTool('get_system_overview', {}),
        jarvisService.executeTool('diagnose_failures', {})
      ]);

      if (overview.gateways?.total > 0 && overview.gateways?.offline > 0) {
        pushAlert({
          key: 'gateways_offline',
          severity: 'warning',
          title: 'Gateways offline detectados',
          message: `${overview.gateways.offline} de ${overview.gateways.total} gateways estão sem heartbeat.`
        });
      }

      if ((diag.stuckPendingCount || 0) > 0) {
        pushAlert({
          key: 'stuck_orders',
          severity: 'critical',
          title: 'Pedidos travados na fila',
          message: `Há ${diag.stuckPendingCount} pedido(s) pendente(s) há mais de 3 minutos.`
        });
      }

      if ((diag.failedCount || 0) >= 3) {
        pushAlert({
          key: 'failure_spike',
          severity: 'critical',
          title: 'Pico de falhas recentes',
          message: `Foram detectados ${diag.failedCount} pedidos com falha recente.`
        });
      }

      // Resumo diário automático às 20h (ou hora configurada)
      const summaryHour = Number(process.env.JARVIS_DAILY_SUMMARY_HOUR ?? 20);
      const nowDate = new Date();
      const todayKey = nowDate.toISOString().slice(0, 10);
      if (nowDate.getHours() === summaryHour && lastDailySummaryDate !== todayKey) {
        lastDailySummaryDate = todayKey;
        const s = overview.recentOrdersSummary || {};
        pushAlert({
          key: `daily_${todayKey}`,
          severity: 'info',
          title: 'Resumo Diário KaNet',
          message: `Analisados ${s.analyzed || 0} pedidos recentes: ${s.completed || 0} concluídos, ${s.pending || 0} pendentes, ${s.failed || 0} falhas.`
        });
      }
    } catch (_) {
      // Silencioso para não poluir logs do servidor online
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(runCheck, intervalMs);
    setTimeout(runCheck, 8000);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    runCheck,
    getAlerts: (onlyUnread = false) =>
      onlyUnread ? alerts.filter((a) => !a.acknowledged) : alerts,
    acknowledgeAlert: (id) => {
      const found = alerts.find((a) => a.id === id);
      if (!found) return false;
      found.acknowledged = true;
      return true;
    }
  };
}

module.exports = { createJarvisMonitor };
