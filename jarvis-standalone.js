/**
 * J.A.R.V.I.S. KaNet - Runner Independente (Porta 3099)
 * Permite testar e usar o Painel de Voz do Jarvis imediatamente
 * SEM parar ou reiniciar o servidor principal que está online.
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const admin = require('firebase-admin');
const { createJarvisRouter } = require('./src/routes/jarvisRoutes');

const JARVIS_PORT = Number(process.env.JARVIS_PORT) || 3099;
const MASTER_TOKENS = new Set([
  process.env.MASTER_TOKEN || 'AxionKelven2026Secure',
  'GitoAquinoMasterToken2025'
]);

let db = null;
try {
  let serviceAccount = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
    const decoded = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8');
    serviceAccount = JSON.parse(decoded);
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    const localKeyPath = path.resolve(__dirname, 'src', 'serviceAccountKey.json');
    const parentKeyPath = path.resolve(__dirname, '..', 'ka-net-math-firebase-adminsdk-fbsvc-ddc945e250.json');
    if (fs.existsSync(localKeyPath)) {
      serviceAccount = require(localKeyPath);
    } else if (fs.existsSync(parentKeyPath)) {
      serviceAccount = require(parentKeyPath);
    }
  }

  if (serviceAccount && !admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL:
        process.env.FIREBASE_DATABASE_URL ||
        `https://${serviceAccount.project_id || 'ka-net-math'}.firebaseio.com`
    });
    db = admin.firestore();
    console.log('🔥 [JARVIS STANDALONE] Firestore conectado.');
  }
} catch (err) {
  console.warn('⚠️ [JARVIS STANDALONE] Sem Firestore local:', err.message);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));

app.use('/jarvis', express.static(path.join(__dirname, 'public', 'jarvis')));
app.get('/', (req, res) => res.redirect('/jarvis'));

app.use(
  '/api/jarvis',
  createJarvisRouter({
    rootDir: __dirname,
    masterTokens: MASTER_TOKENS,
    getDb: () => db
  })
);

const server = app.listen(JARVIS_PORT, '0.0.0.0', () => {
  console.log('==================================================================');
  console.log(`🤖 [J.A.R.V.I.S. STANDALONE] Online na porta ${JARVIS_PORT}`);
  console.log(`🎙️  Painel de Voz: http://localhost:${JARVIS_PORT}/jarvis`);
  console.log('==================================================================');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`ℹ️ [J.A.R.V.I.S. STANDALONE] Já está rodando na porta ${JARVIS_PORT} (reutilizando instância ativa).`);
    process.exit(0);
  }
  console.error('❌ [J.A.R.V.I.S. STANDALONE] Erro:', err.message);
  process.exit(1);
});
