/**
 * CCP direct-award / prior-consultation thresholds used as risk-signal
 * rules. Amounts are the statutory ceilings: a contract "below" the
 * threshold is strictly under that euro value.
 *
 * Until 2026-09-30 (before DL 177/2026):
 *   goods/services  AD 20 000 €   CP  75 000 €
 *   works           AD 30 000 €   CP 150 000 €
 * From 2026-10-01:
 *   goods/services  AD 75 000 €   CP    130 000 €
 *   works           AD 150 000 €  CP  1 000 000 €
 *
 * When the contract kind is unknown the conservative goods/services
 * ceilings are used and the signal is flagged `tipo_contrato_desconhecido`.
 */

export const CCP_THRESHOLD_CHANGE = '2026-10-01'
export const NEAR_THRESHOLD_RATIO = 0.95

export const CCP_THRESHOLDS = {
    before: {
        goods_services: { ajuste_direto: 20_000, consulta_previa: 75_000 },
        works: { ajuste_direto: 30_000, consulta_previa: 150_000 },
    },
    after: {
        goods_services: { ajuste_direto: 75_000, consulta_previa: 130_000 },
        works: { ajuste_direto: 150_000, consulta_previa: 1_000_000 },
    },
}

function fold(value) {
    return String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
}

export function firstCpvCode(cpv) {
    const text = String(cpv ?? '')
    const structured = text.match(/cpvID\s*=\s*(\d{2,8})/i)
    if (structured) return structured[1]
    const dashed = text.match(/\b(\d{8})-\d\b/)
    if (dashed) return dashed[1]
    const bare = text.match(/\b(\d{8})\b/)
    return bare ? bare[1] : null
}

/**
 * Classify goods/services vs works.
 * Prefers stored `contractType` (BASE tipoContrato). Falls back to CPV
 * division 45. Mixed works+goods uses the conservative goods/services
 * ceilings.
 */
export function classifyContractKind(doc = {}) {
    const raw = String(doc.contractType ?? '').trim()
    if (raw) {
        const folded = fold(raw)
        const works = /empreitada|obras publicas|concessao de obras/.test(folded)
        const goods = /aquisicao de bens|aquisicao de servicos|locacao de bens|concessao de servicos/.test(folded)
        if (works && goods) {
            return { kind: 'goods_services', source: 'misto', flags: ['tipo_contrato_misto'] }
        }
        if (works) return { kind: 'works', source: 'tipoContrato', flags: [] }
        if (goods) return { kind: 'goods_services', source: 'tipoContrato', flags: [] }
        return { kind: 'goods_services', source: 'desconhecido', flags: ['tipo_contrato_desconhecido'] }
    }

    const cpv = firstCpvCode(doc.cpv)
    if (cpv) {
        if (cpv.startsWith('45')) {
            return { kind: 'works', source: 'cpv', flags: ['tipo_contrato_inferido_cpv'] }
        }
        return { kind: 'goods_services', source: 'cpv', flags: ['tipo_contrato_inferido_cpv'] }
    }

    return { kind: 'goods_services', source: 'desconhecido', flags: ['tipo_contrato_desconhecido'] }
}

export function thresholdEra(date) {
    const day = String(date ?? '').slice(0, 10)
    return day && day >= CCP_THRESHOLD_CHANGE ? 'after' : 'before'
}

export function applicableThreshold({ date, family, kind }) {
    const era = thresholdEra(date)
    const bucket = kind === 'works' ? 'works' : 'goods_services'
    const table = CCP_THRESHOLDS[era][bucket]
    if (family === 'consulta_previa') return table.consulta_previa
    return table.ajuste_direto
}

export function isBelowThreshold(value, threshold) {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 && n < threshold
}

export function isNearThreshold(value, threshold) {
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0 || !threshold) return false
    return n >= threshold * NEAR_THRESHOLD_RATIO && n < threshold
}

export function daysBetween(from, to) {
    const a = Date.parse(`${String(from).slice(0, 10)}T00:00:00Z`)
    const b = Date.parse(`${String(to).slice(0, 10)}T00:00:00Z`)
    if (Number.isNaN(a) || Number.isNaN(b)) return Infinity
    return Math.round((b - a) / 86_400_000)
}
