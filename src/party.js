import { extractNifsFromLabel, normalizeNif } from './nifs.js'

const LABEL = /^(\d{9})\s*[-–—]\s*(.+)$/

export function parsePartyLabel(label) {
    const text = String(label ?? '').split(/\r?\n/)[0].trim()
    if (!text) return { nif: null, name: null }
    const match = text.match(LABEL)
    if (match) {
        return { nif: match[1], name: match[2].trim() || null }
    }
    const nifs = extractNifsFromLabel(text)
    return { nif: nifs[0] || null, name: text.replace(/^[-–—]\s*/, '') || null }
}

export function partyFromDoc(doc, side) {
    const nifs = side === 'supplier' ? doc?.awardedNifs : doc?.contractingNifs
    const label = side === 'supplier' ? doc?.awarded : doc?.contractingEntity
    const parsed = parsePartyLabel(label)
    const nif = (Array.isArray(nifs) && nifs.find(n => normalizeNif(n))) || parsed.nif
    return {
        nif: nif || null,
        name: parsed.name,
        key: nif || (parsed.name ? `sem-nif:${parsed.name}` : 'sem-nif:desconhecido'),
    }
}

export function isAjusteDireto(type) {
    const folded = String(type ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
    return folded.includes('ajuste direto')
}
