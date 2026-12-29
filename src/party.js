import { extractNifsFromLabel, normalizeNif } from './nifs.js'

const LABEL = /^(\d{9})\s*[-–—]\s*(.+)$/
const STRUCTURED_NIF = /(?:nifEntContrato|NIPCEntidade|nifEntidade)\s*=\s*(\d{9}|-)/i
const STRUCTURED_NAME = /descEntContrato\s*=\s*([^|\r\n]+)/i

export function parsePartyLabel(label) {
    const text = String(label ?? '').split(/\r?\n/)[0].trim()
    if (!text) return { nif: null, name: null }
    const match = text.match(LABEL)
    if (match) {
        return { nif: match[1], name: match[2].trim() || null }
    }
    const structuredNif = text.match(STRUCTURED_NIF)
    const structuredName = text.match(STRUCTURED_NAME)
    if (structuredNif || structuredName) {
        const nif = structuredNif && structuredNif[1] !== '-' ? structuredNif[1] : null
        const name = structuredName ? structuredName[1].trim() || null : null
        return { nif, name }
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

export function foldProcedure(type) {
    return String(type ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
}

export function isAjusteDireto(type) {
    return foldProcedure(type).includes('ajuste direto')
}

export function isConsultaPrevia(type) {
    return foldProcedure(type).includes('consulta previa')
}

export function procedureFamily(type) {
    if (isAjusteDireto(type)) return 'ajuste_direto'
    if (isConsultaPrevia(type)) return 'consulta_previa'
    return null
}
