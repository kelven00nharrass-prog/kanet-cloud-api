/**
 * Rotas da API do J.A.R.V.I.S. KaNet (Fase 1)
 */

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { createJarvisService } = require('../services/jarvisService');
const { createJarvisMonitor } = require('../services/jarvisMonitor');

function createJarvisRouter(options = {}) {
  const router = express.Router();
  const masterTokens = options.masterTokens || new Set([
    process.env.MASTER_TOKEN || 'AxionKelven2026Secure',
    'GitoAquinoMasterToken2025'
  ]);

  const jarvis = createJarvisService(options);
  global.jarvisAskMaster = (opts) => jarvis.ask(opts);
  const monitor = createJarvisMonitor({
    jarvisService: jarvis,
    getBaileys: options.getBaileys
  });
  if (options.enableMonitor !== false) {
    monitor.start();
  }

  function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = bearer || req.headers['x-jarvis-token'] || req.query.token || req.body?.token || '';

    if (!token || !masterTokens.has(token)) {
      return res.status(401).json({
        success: false,
        error: 'Acesso negado. Token master inválido ou ausente.'
      });
    }
    return next();
  }

  router.get('/health', (req, res) => {
    res.json({
      success: true,
      service: 'J.A.R.V.I.S. KaNet (Fase 1)',
      configured: jarvis.isConfigured(),
      timestamp: new Date().toISOString()
    });
  });

  router.get('/overview', requireAuth, async (req, res) => {
    try {
      const overview = await jarvis.executeTool('get_system_overview', {});
      res.json({ success: true, overview });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.post('/tool', requireAuth, async (req, res) => {
    try {
      const { name, args, sessionId } = req.body || {};
      const toolName = String(name || '').trim();
      if (!toolName) {
        return res.status(400).json({ success: false, error: 'Nome da ferramenta obrigatório.' });
      }
      const result = await jarvis.executeTool(toolName, args || {}, {
        sessionId: sessionId || 'kelven-main'
      });
      res.json({ success: true, result });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.post('/ask', requireAuth, async (req, res) => {
    try {
      const { message, audioBase64, audioMimeType, sessionId } = req.body || {};
      const result = await jarvis.ask({
        sessionId: sessionId || 'kelven-main',
        message: message ? String(message).trim() : '',
        audioBase64: audioBase64 || null,
        audioMimeType: audioMimeType || 'audio/webm'
      });

      res.json({
        success: true,
        ...result
      });
    } catch (err) {
      console.error('❌ [JARVIS /ask ERRO]:', err.response?.data || err.message);
      res.status(500).json({
        success: false,
        error: err.response?.data?.error?.message || err.message
      });
    }
  });

  router.post('/session/clear', requireAuth, (req, res) => {
    const { sessionId } = req.body || {};
    jarvis.clearSession(sessionId || 'kelven-main');
    res.json({ success: true, mensagem: 'Memória da sessão limpa.' });
  });

  router.post('/action/confirm', requireAuth, async (req, res) => {
    try {
      const { actionId, sessionId } = req.body || {};
      const result = await jarvis.confirmAction(actionId, sessionId || 'kelven-main');
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.post('/action/cancel', requireAuth, (req, res) => {
    const { actionId, sessionId } = req.body || {};
    const result = jarvis.cancelAction(actionId, sessionId || 'kelven-main');
    res.json(result);
  });

  router.get('/alerts', requireAuth, (req, res) => {
    const unread = req.query.unread === '1' || req.query.unread === 'true';
    res.json({ success: true, alerts: monitor.getAlerts(unread) });
  });

  router.post('/alerts/:id/ack', requireAuth, (req, res) => {
    const ok = monitor.acknowledgeAlert(req.params.id);
    res.json({ success: ok });
  });

  router.post('/tts', requireAuth, (req, res) => {
    const rawText = String(req.body?.text || '').trim();
    if (!rawText) {
      return res.status(400).json({ success: false, error: 'Texto obrigatório.' });
    }

    const allowedVoices = new Set(['pt-PT-DuarteNeural', 'pt-BR-AntonioNeural']);
    const voice = allowedVoices.has(req.body?.voice) ? req.body.voice : 'pt-PT-DuarteNeural';

    const cleanText = rawText
      .replace(/https?:\/\/\S+/g, 'o endereço configurado')
      .replace(/[*_`#>-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1200);

    const outPath = path.join(os.tmpdir(), `jarvis_tts_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mp3`);

    execFile(
      'python',
      ['-m', 'edge_tts', '--voice', voice, '--rate=+4%', '--text', cleanText, '--write-media', outPath],
      { timeout: 15000 },
      (err) => {
        if (err || !fs.existsSync(outPath)) {
          return res.status(503).json({ success: false, error: 'TTS neural indisponível.' });
        }
        res.setHeader('Content-Type', 'audio/mpeg');
        const stream = fs.createReadStream(outPath);
        stream.on('close', () => {
          fs.unlink(outPath, () => {});
        });
        stream.on('error', () => {
          fs.unlink(outPath, () => {});
        });
        stream.pipe(res);
      }
    );
  });

  return router;
}

module.exports = { createJarvisRouter };
