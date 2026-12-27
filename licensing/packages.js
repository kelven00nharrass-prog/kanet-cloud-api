/**
 * Ka-Net Licensing System — Definição de Pacotes, Limites e Modos
 * -----------------------------------------------------------------
 */

'use strict';

const MODES = {
  diarios: {
    id: 'diarios',
    name: '⚡ Diários',
    legacyName: 'Diários',
    desc: 'Envio automático de pacotes diários (24h)'
  },
  escudo: {
    id: 'escudo',
    name: '🛡️ Escudo Ka-Net',
    legacyName: 'Guardian',
    desc: 'Anticoncorrência global, banidos gerais e remoção automática com menção'
  },
  atendente: {
    id: 'atendente',
    name: '🤖 Atendente IA',
    legacyName: 'Attendant',
    desc: 'Atendimento automático inteligente e respostas contextuais no WhatsApp'
  },
  piloto: {
    id: 'piloto',
    name: '🚀 Piloto Automático',
    legacyName: 'Autopilot',
    desc: 'Receptor fixo, multi-destino, pacotes especiais (8077) e renovação'
  },
  fidelidade: {
    id: 'fidelidade',
    name: '🏆 Fidelidade & Ranking',
    legacyName: 'Loyalty',
    desc: 'Ranking por grupo em GB, bónus de indicação e planos ilimitados'
  },
  fornecimento: {
    id: 'fornecimento',
    name: '🏭 Modo Fornecimento',
    legacyName: 'Fornecimento',
    desc: 'Bot dedicado de atacado, carteira de depósitos, saques em lote e porta saldo'
  }
};

const PACKAGES = {
  start: {
    id: 'start',
    name: '⚪ Ka-Net Start',
    price: 750,
    priceMonthly: 750,
    priceWeekly: 190,
    approxDaily: 25,
    maxPhones: 2,
    maxWhatsapps: 1,
    maxGroupsPerWhatsapp: 1,
    maxTables: 1,
    maxPackagesPerTable: -1,
    salesLimitMonth: 1800,
    salesLimitWeek: 450,
    salesLimitDay: 120,
    nextPackageId: 'essencial',
    modes: ['diarios'],
    ports: { normalCount: 2, port8777: true, saldo: false },
    portMapping: false,
    masterNumbers: true,
    description: 'Só Revenda: 2 celulares de transferência (+1 pagamentos), 1 WhatsApp, 1 grupo, 1 tabela, até 1.800 vendas/mês.'
  },

  essencial: {
    id: 'essencial',
    name: '🔵 Ka-Net Essencial',
    price: 1000,
    priceMonthly: 1000,
    priceWeekly: 250,
    approxDaily: 33,
    maxPhones: 3,
    maxWhatsapps: 1,
    maxGroupsPerWhatsapp: 5,
    maxTables: 1,
    maxPackagesPerTable: -1,
    salesLimitMonth: 2400,
    salesLimitWeek: 600,
    salesLimitDay: 160,
    nextPackageId: 'avancado',
    modes: ['diarios', 'escudo'],
    ports: { normalCount: 3, port8777: true, saldo: false },
    portMapping: false,
    masterNumbers: true,
    description: 'Só Revenda: 3 celulares (Diários, Semanal, Mensal e Ilimitado), 1 WhatsApp, 5 grupos, 1 tabela, até 2.400 vendas/mês. Inclui: Escudo Ka-Net.'
  },

  avancado: {
    id: 'avancado',
    name: '🟡 Ka-Net Avançado',
    price: 1200,
    priceMonthly: 1200,
    priceWeekly: 300,
    approxDaily: 40,
    maxPhones: 5,
    maxWhatsapps: 1,
    maxGroupsPerWhatsapp: 10,
    maxTables: 2,
    maxPackagesPerTable: -1,
    salesLimitMonth: 6000,
    salesLimitWeek: 1500,
    salesLimitDay: 350,
    nextPackageId: 'turbo',
    modes: ['diarios', 'escudo', 'atendente'],
    ports: { normalCount: 5, port8777: true, saldo: false },
    portMapping: false,
    masterNumbers: true,
    description: 'Só Revenda: 5 celulares (Diários, Semanal, Mensal e Ilimitado), 1 WhatsApp, 10 grupos, 2 tabelas, até 6.000 vendas/mês. Inclui: Escudo + Atendente IA.'
  },

  turbo: {
    id: 'turbo',
    name: '🔴 Ka-Net Turbo (Mais Escolhido)',
    popular: true,
    price: 1500,
    priceMonthly: 1500,
    priceWeekly: 380,
    approxDaily: 50,
    maxPhones: -1,
    maxWhatsapps: 2,
    maxGroupsPerWhatsapp: 15,
    maxTables: 4,
    maxPackagesPerTable: -1,
    salesLimitMonth: 15000,
    salesLimitWeek: 3750,
    salesLimitDay: 1000,
    nextPackageId: 'ilimitado',
    modes: ['diarios', 'escudo', 'atendente', 'piloto'],
    ports: { normalCount: -1, port8777: true, saldo: false },
    portMapping: false,
    masterNumbers: true,
    description: 'Só Revenda: Celulares ILIMITADOS (Diários, Semanal, Mensal e Ilimitado), 2 WhatsApps, 15 grupos/núm, 4 tabelas (pacotes ilimitados), até 15.000 vendas/mês.'
  },

  fornecedor: {
    id: 'fornecedor',
    name: '🟠 Ka-Net Fornecedor',
    price: 1800,
    priceMonthly: 1800,
    priceWeekly: 450,
    approxDaily: 60,
    maxPhones: -1,
    maxWhatsapps: 2,
    maxGroupsPerWhatsapp: -1,
    maxTables: 6,
    maxPackagesPerTable: -1,
    salesLimitMonth: -1,
    salesLimitWeek: -1,
    salesLimitDay: -1,
    nextPackageId: 'ilimitado',
    modes: ['diarios', 'escudo', 'atendente', 'fidelidade', 'fornecimento'],
    ports: { normalCount: -1, port8777: false, saldo: true },
    portMapping: true,
    masterNumbers: true,
    description: 'Só Fornecimento: Celulares ilimitados + Saldo, 2 WhatsApps, grupos e vendas ilimitados, 6 tabelas.'
  },

  ilimitado: {
    id: 'ilimitado',
    name: '👑 Ka-Net Ilimitado',
    price: 2000,
    priceMonthly: 2000,
    priceWeekly: 500,
    approxDaily: 67,
    maxPhones: -1,
    maxWhatsapps: 3,
    maxGroupsPerWhatsapp: -1,
    maxTables: 10,
    maxPackagesPerTable: -1,
    salesLimitMonth: -1,
    salesLimitWeek: -1,
    salesLimitDay: -1,
    nextPackageId: null,
    modes: ['diarios', 'escudo', 'atendente', 'piloto', 'fidelidade', 'fornecimento'],
    ports: { normalCount: -1, port8777: true, saldo: true },
    portMapping: true,
    masterNumbers: true,
    description: 'Revenda + Fornecimento: Celulares ilimitados + Saldo, 3 WhatsApps, grupos, pacotes e vendas ilimitados. Todos os módulos.'
  }
};

// Mapeamento de IDs antigos para retrocompatibilidade com licenças já emitidas
const LEGACY_PACKAGE_MAP = {
  revendedor_basico: 'essencial',
  revendedor_pro: 'turbo',
  full: 'ilimitado',
  iniciante: 'start',
  padrao: 'essencial',
  plus: 'avancado',
  pro: 'turbo'
};

const MASTER_PERMISSIONS = [
  { id: 'admin',      label: 'Administrador', desc: 'Acesso total ao sistema' },
  { id: 'relatorios', label: 'Relatórios',    desc: 'Ver relatórios de vendas' },
  { id: 'configurar', label: 'Configurações', desc: 'Alterar configurações do bot' },
  { id: 'txeneco',    label: 'Txeneco',       desc: 'Gerir créditos e saldos' },
  { id: 'grupos',     label: 'Grupos',        desc: 'Gerir grupos WhatsApp' },
  { id: 'clientes',   label: 'Clientes',      desc: 'Ver e gerir clientes' }
];

const PORT_TYPES = ['revenda', 'fornecimento', 'ambos'];

function resolvePackageId(packageId) {
  const key = String(packageId || '').toLowerCase().trim();
  return PACKAGES[key] ? key : (LEGACY_PACKAGE_MAP[key] || null);
}

function getPackage(packageId) {
  const resolved = resolvePackageId(packageId);
  return resolved ? PACKAGES[resolved] : null;
}

function isValidPackage(packageId) {
  return Boolean(resolvePackageId(packageId));
}

function listPackages() {
  return Object.values(PACKAGES);
}

function listModes() {
  return Object.values(MODES);
}

function packageHasMode(packageId, modeId) {
  const pkg = getPackage(packageId);
  if (!pkg || !Array.isArray(pkg.modes)) return false;
  const alias = { guardian: 'escudo', attendant: 'atendente', autopilot: 'piloto', loyalty: 'fidelidade' };
  const target = alias[String(modeId || '').toLowerCase()] || String(modeId || '').toLowerCase();
  return pkg.modes.includes(target);
}

module.exports = {
  MODES,
  PACKAGES,
  LEGACY_PACKAGE_MAP,
  MASTER_PERMISSIONS,
  PORT_TYPES,
  resolvePackageId,
  getPackage,
  isValidPackage,
  listPackages,
  listModes,
  packageHasMode
};
