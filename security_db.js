const fs = require('fs');
const path = require('path');

const SECURITY_DB_PATH = path.join(__dirname, 'global_security_db.json');
const LEGACY_CONCORRENTES_PATH = path.join(__dirname, 'concorrentes_db.json');
const LEGACY_FORN_BANIDOS_PATH = path.join(__dirname, 'fornecimento_banidos.json');

let firestoreDb = null;

const state = {
    banidos: new Set(),
    concorrentes_revenda: new Set(),
    concorrentes_fornecimento: new Set()
};

function normalizeDigits(raw) {
    const d = String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
    if (!d) return '';
    if (d.length === 12 && d.startsWith('258')) return d.slice(3);
    return d;
}

function addToSet(setObj, raw) {
    const norm = normalizeDigits(raw);
    if (!norm || norm.length < 8) return false;
    const before = setObj.size;
    setObj.add(norm);
    if (norm.length === 9 && /^8[2-7]/.test(norm)) {
        setObj.add('258' + norm);
    }
    return setObj.size > before;
}

function removeFromSet(setObj, raw) {
    const norm = normalizeDigits(raw);
    if (!norm) return false;
    let removed = setObj.delete(norm);
    if (norm.length === 9) removed = setObj.delete('258' + norm) || removed;
    const rawClean = String(raw || '').replace(/\D/g, '');
    if (rawClean) removed = setObj.delete(rawClean) || removed;
    return removed;
}

function loadJsonSafe(filePath, fallback) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (_) {}
    return fallback;
}

function loadAll() {
    const data = loadJsonSafe(SECURITY_DB_PATH, {});
    if (Array.isArray(data.banidos)) data.banidos.forEach(n => addToSet(state.banidos, n));
    if (Array.isArray(data.concorrentes_revenda)) data.concorrentes_revenda.forEach(n => addToSet(state.concorrentes_revenda, n));
    if (Array.isArray(data.concorrentes_fornecimento)) data.concorrentes_fornecimento.forEach(n => addToSet(state.concorrentes_fornecimento, n));

    const legConc = loadJsonSafe(LEGACY_CONCORRENTES_PATH, []);
    if (Array.isArray(legConc)) legConc.forEach(n => addToSet(state.concorrentes_revenda, n));

    const legBan = loadJsonSafe(LEGACY_FORN_BANIDOS_PATH, []);
    if (Array.isArray(legBan)) legBan.forEach(n => addToSet(state.banidos, n));
}
loadAll();

function compactArray(setObj) {
    const out = new Set();
    for (const item of setObj) {
        const norm = normalizeDigits(item);
        if (norm) out.add(norm);
    }
    return Array.from(out).sort();
}

function saveAll() {
    const payload = {
        banidos: compactArray(state.banidos),
        concorrentes_revenda: compactArray(state.concorrentes_revenda),
        concorrentes_fornecimento: compactArray(state.concorrentes_fornecimento),
        updatedAt: new Date().toISOString()
    };
    try {
        fs.writeFileSync(SECURITY_DB_PATH, JSON.stringify(payload, null, 2), 'utf8');
    } catch (_) {}
    try {
        fs.writeFileSync(LEGACY_CONCORRENTES_PATH, JSON.stringify(payload.concorrentes_revenda, null, 2), 'utf8');
    } catch (_) {}
    if (firestoreDb) {
        firestoreDb.collection('global_security').doc('lists').set(payload, { merge: true }).catch(() => {});
    }
    return payload;
}

function setFirestore(db) {
    firestoreDb = db || null;
}

async function restoreFromFirestore(db) {
    if (db) firestoreDb = db;
    if (!firestoreDb) return false;
    try {
        const doc = await firestoreDb.collection('global_security').doc('lists').get();
        if (doc.exists) {
            const d = doc.data() || {};
            if (Array.isArray(d.banidos)) d.banidos.forEach(n => addToSet(state.banidos, n));
            if (Array.isArray(d.concorrentes_revenda)) d.concorrentes_revenda.forEach(n => addToSet(state.concorrentes_revenda, n));
            if (Array.isArray(d.concorrentes_fornecimento)) d.concorrentes_fornecimento.forEach(n => addToSet(state.concorrentes_fornecimento, n));
            saveAll();
            console.log(`🛡️ [SEGURANÇA GLOBAL] Restaurado: ${compactArray(state.banidos).length} banidos | ${compactArray(state.concorrentes_revenda).length} conc. revenda | ${compactArray(state.concorrentes_fornecimento).length} conc. fornecimento`);
            return true;
        }
    } catch (e) {
        console.warn('⚠️ [SEGURANÇA GLOBAL] Falha ao restaurar do Firestore:', e.message);
    }
    return false;
}

function hasInSet(setObj, raw) {
    const norm = normalizeDigits(raw);
    const rawClean = String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
    if (!norm && !rawClean) return false;
    return (norm && (setObj.has(norm) || setObj.has('258' + norm))) || (rawClean && setObj.has(rawClean));
}

/**
 * Verifica se um número está bloqueado para o sistema ('revenda' ou 'fornecimento').
 * - Revenda: bloqueia banidos, concorrentes_revenda e concorrentes_fornecimento.
 * - Fornecimento: bloqueia banidos, concorrentes_fornecimento e concorrentes_revenda.
 */
function checkBlockedForSystem(raw, sistema = 'revenda') {
    const num = normalizeDigits(raw);
    if (!num) return { blocked: false, reason: null, number: '' };

    if (hasInSet(state.banidos, num)) {
        return { blocked: true, reason: 'Banido Geral', list: 'banidos', number: num };
    }
    if (sistema === 'fornecimento') {
        if (hasInSet(state.concorrentes_fornecimento, num)) {
            return { blocked: true, reason: 'Concorrente (Fornecimento)', list: 'concorrentes_fornecimento', number: num };
        }
        if (hasInSet(state.concorrentes_revenda, num)) {
            return { blocked: true, reason: 'Concorrente (Revenda)', list: 'concorrentes_revenda', number: num };
        }
    } else {
        if (hasInSet(state.concorrentes_revenda, num)) {
            return { blocked: true, reason: 'Concorrente (Revenda)', list: 'concorrentes_revenda', number: num };
        }
        if (hasInSet(state.concorrentes_fornecimento, num)) {
            return { blocked: true, reason: 'Concorrente (Fornecimento)', list: 'concorrentes_fornecimento', number: num };
        }
    }
    return { blocked: false, reason: null, number: num };
}

function addNumber(listName, raw) {
    const target = state[listName];
    if (!target) return false;
    const ok = addToSet(target, raw);
    saveAll();
    return ok;
}

function removeNumber(listName, raw) {
    if (listName === 'all') {
        const a = removeFromSet(state.banidos, raw);
        const b = removeFromSet(state.concorrentes_revenda, raw);
        const c = removeFromSet(state.concorrentes_fornecimento, raw);
        saveAll();
        return a || b || c;
    }
    const target = state[listName];
    if (!target) return false;
    const ok = removeFromSet(target, raw);
    saveAll();
    return ok;
}

function getLists() {
    return {
        banidos: compactArray(state.banidos),
        concorrentes_revenda: compactArray(state.concorrentes_revenda),
        concorrentes_fornecimento: compactArray(state.concorrentes_fornecimento)
    };
}

function getBlockedSetForSystem(sistema = 'revenda') {
    const out = new Set();
    const lists = getLists();
    lists.banidos.forEach(n => { out.add(n); if (n.length === 9) out.add('258' + n); });
    lists.concorrentes_revenda.forEach(n => { out.add(n); if (n.length === 9) out.add('258' + n); });
    lists.concorrentes_fornecimento.forEach(n => { out.add(n); if (n.length === 9) out.add('258' + n); });
    return out;
}

async function extractTargetsFromMessage(msg, text, sock = null, groupJid = null, resolverFn = null) {
    const numbers = new Set();
    const jidsToRemove = new Set();
    const ctx = msg && msg.message && msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo;
    const mentioned = (ctx && Array.isArray(ctx.mentionedJid)) ? ctx.mentionedJid : [];

    // Números explícitos no texto (múltiplos, separados por espaço, vírgula ou quebra de linha)
    const cleanBody = String(text || '').replace(/^[.!/]\S+\s*/i, '');
    const inlineMatches = cleanBody.match(/(?:\+?258)?8[2-7]\d{7}|\b\d{9,12}\b/g) || [];
    for (const m of inlineMatches) {
        const norm = normalizeDigits(m);
        if (norm && norm.length >= 8) numbers.add(norm);
    }

    // Se respondeu a uma mensagem sem mencionar nem digitar números, considerar o autor da mensagem citada
    const targetsFromMention = [...mentioned];
    if (targetsFromMention.length === 0 && numbers.size === 0 && ctx && ctx.participant) {
        targetsFromMention.push(ctx.participant);
    }

    let participants = null;
    if (groupJid && String(groupJid).endsWith('@g.us') && sock && (targetsFromMention.length > 0 || numbers.size > 0)) {
        try {
            const meta = await sock.groupMetadata(groupJid);
            participants = (meta && meta.participants) || [];
        } catch (_) {}
    }

    for (const mJid of targetsFromMention) {
        if (!mJid) continue;
        jidsToRemove.add(mJid);
        const rawPart = String(mJid).split('@')[0].split(':')[0].replace(/\D/g, '');
        if (String(mJid).endsWith('@lid')) {
            let resolved = resolverFn ? resolverFn(rawPart) : '';
            if (!resolved && participants) {
                const found = participants.find(p => p.id === mJid || p.lid === mJid || String(p.id || '').includes(rawPart));
                if (found) {
                    resolved = normalizeDigits(found.phoneNumber || found.jid || '');
                }
            }
            if (resolved) numbers.add(normalizeDigits(resolved));
            else if (rawPart) numbers.add(rawPart);
        } else {
            const norm = normalizeDigits(rawPart);
            if (norm) numbers.add(norm);
        }
    }

    // Mapear números digitados para JIDs do grupo (para poder remover do grupo)
    if (participants && numbers.size > 0) {
        for (const p of participants) {
            const pPhone = normalizeDigits(p.phoneNumber || p.jid || p.id || '');
            if (pPhone && numbers.has(pPhone) && p.id) {
                jidsToRemove.add(p.id);
            }
        }
    }
    for (const n of numbers) {
        if (n.length === 9 && /^8[2-7]/.test(n)) {
            jidsToRemove.add(`258${n}@s.whatsapp.net`);
        }
    }

    return {
        numbers: Array.from(numbers),
        jidsToRemove: Array.from(jidsToRemove)
    };
}

module.exports = {
    normalizeDigits,
    setFirestore,
    restoreFromFirestore,
    checkBlockedForSystem,
    addNumber,
    removeNumber,
    getLists,
    getBlockedSetForSystem,
    extractTargetsFromMessage,
    saveAll
};
