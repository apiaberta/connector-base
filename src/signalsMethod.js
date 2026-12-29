/**
 * Transparent scoring and pt-PT rule text for deterministic BASE risk
 * signals. These are "sinais a verificar", never accusations.
 */

export const SIGNAL_TYPES = ['fracionamento', 'concentracao', 'picos', 'dados']

export const CONCENTRACAO_YEAR_MIN_SHARE = 0.5
export const CONCENTRACAO_3Y_MIN_SHARE = 0.4
export const CONCENTRACAO_YEAR_MIN_VALUE = 50_000
export const CONCENTRACAO_YEAR_MIN_CONTRACTS = 5
export const CONCENTRACAO_3Y_MIN_VALUE = 150_000
export const CONCENTRACAO_3Y_MIN_CONTRACTS = 10

export const PICOS_MIN_MONTHS = 12
export const PICOS_MIN_Z = 2.5
export const PICOS_MIN_MONTH_CONTRACTS = 3
export const PICOS_MIN_MONTH_VALUE = 10_000

export const ABSURD_VALUE_EUR = 1_000_000_000

export const MUNICIPAL_ELECTIONS = [
    { date: '2021-09-26', months: ['2021-06', '2021-07', '2021-08'] },
    { date: '2025-10-12', months: ['2025-07', '2025-08', '2025-09'] },
]

export const SIGNALS_METHOD = {
    id: 'base-sinais-v1',
    disclaimer: 'Sinais a verificar. Não são acusações nem prova de irregularidade. Cada sinal descreve uma regra determinística aplicada aos contratos públicos do Portal BASE.',
    language: 'pt-PT',
    types: {
        fracionamento: {
            regra: 'Mesma entidade adjudicante e mesmo fornecedor, pelo menos dois ajustes diretos (ou consultas prévias) em 12 meses, cada um abaixo do limiar CCP aplicável, com soma igual ou superior a esse limiar. Assinalam-se também contratos a menos de 5% abaixo do limiar.',
            limiares: 'Até 2026-09-30: bens/serviços AD < 20 000 €, CP < 75 000 €; empreitadas AD < 30 000 €, CP < 150 000 €. A partir de 2026-10-01 (DL 177/2026): bens/serviços AD < 75 000 €, CP < 130 000 €; empreitadas AD < 150 000 €, CP < 1 000 000 €. Sem tipo de contrato usa-se o limiar conservador de bens/serviços e a flag tipo_contrato_desconhecido.',
        },
        concentracao: {
            regra: `Entidade em que um fornecedor com pelo menos 2 contratos concentra pelo menos ${CONCENTRACAO_YEAR_MIN_SHARE * 100}% do valor num ano civil (mínimos da entidade: ${CONCENTRACAO_YEAR_MIN_VALUE} € e ${CONCENTRACAO_YEAR_MIN_CONTRACTS} contratos) ou ${CONCENTRACAO_3Y_MIN_SHARE * 100}% em 3 anos (mínimos: ${CONCENTRACAO_3Y_MIN_VALUE} € e ${CONCENTRACAO_3Y_MIN_CONTRACTS} contratos). Reporta quota, posição, n.º de contratos e % de ajuste direto.`,
        },
        picos: {
            regra: `Mês da entidade com z-score ≥ ${PICOS_MIN_Z} face à sua própria linha de base mensal (mínimo ${PICOS_MIN_MONTHS} meses com contratos). Destacam-se dezembro e os 3 meses anteriores às eleições autárquicas de 2021-09-26 e 2025-10-12. Contagens e valor.`,
        },
        dados: {
            regra: 'Anomalias de dados: NIF com dígito de controlo inválido, fornecedor sem NIF, possíveis duplicados (mesma entidade, fornecedor, valor, data e descrição) e valores absurdos (negativos, zero ou ≥ 1 000 000 000 €).',
        },
    },
    score: 'Pontuação 0–100 transparente, só para ordenar a verificação. Não mede culpa.',
}

export function clampScore(value) {
    const n = Number(value)
    if (!Number.isFinite(n)) return 0
    return Math.max(0, Math.min(100, Math.round(n)))
}

export function scoreFracionamento({ sum, threshold, n, nearCount = 0, unknownKind = false }) {
    const ratio = threshold ? sum / threshold : 1
    let score = 40
    score += Math.min(25, Math.max(0, (ratio - 1) * 15))
    score += Math.min(20, Math.max(0, (n - 2) * 4))
    if (nearCount) score += 10
    if (unknownKind) score -= 10
    return clampScore(score)
}

export function scorePertoLimiar({ value, threshold }) {
    if (!threshold) return 40
    const gap = Math.max(0, (threshold - value) / threshold)
    const closeness = Math.max(0, 1 - gap / 0.05)
    return clampScore(50 + closeness * 30)
}

export function scoreConcentracao({ share, ajusteShare, value }) {
    const volume = Math.min(10, Math.log10(Math.max(value, 1)))
    return clampScore(share * 80 + (ajusteShare || 0) * 15 + volume)
}

export function scorePico({ z, december, election }) {
    let score = 30 + Math.max(0, z) * 12
    if (december) score += 8
    if (election) score += 10
    return clampScore(score)
}

export function scoreDados(subtype, n = 1) {
    if (subtype === 'nif_invalido') return 75
    if (subtype === 'fornecedor_sem_nif') return clampScore(45 + Math.min(20, n))
    if (subtype === 'duplicado') return clampScore(55 + Math.min(20, n * 5))
    if (subtype === 'valor_negativo') return 85
    if (subtype === 'valor_zero') return 40
    if (subtype === 'valor_extremo') return 80
    return 50
}

export function electionMonths() {
    return new Set(MUNICIPAL_ELECTIONS.flatMap(item => item.months))
}

export function explainFracionamento(signal) {
    const family = signal.family === 'consulta_previa' ? 'consultas prévias' : 'ajustes diretos'
    return `Sinal a verificar: ${signal.n_contracts} ${family} entre a mesma entidade e o mesmo fornecedor em 12 meses, cada um abaixo do limiar de ${formatEuro(signal.threshold)} e a somar ${formatEuro(signal.value)}. Não é uma acusação.`
}

export function explainPertoLimiar(signal) {
    return `Sinal a verificar: ${signal.n_contracts} contrato(s) a menos de 5% abaixo do limiar CCP de ${formatEuro(signal.threshold)}. Não é uma acusação.`
}

export function explainConcentracao(signal) {
    const window = signal.window === '3y' ? '3 anos' : `o ano ${signal.year}`
    return `Sinal a verificar: o fornecedor representa ${formatPct(signal.share)} do valor contratado pela entidade em ${window} (${signal.n_contracts} contratos, posição ${signal.rank}, ${formatPct(signal.ajuste_direto_share)} em ajuste direto). Não é uma acusação.`
}

export function explainPico(signal) {
    const tags = []
    if (signal.december) tags.push('dezembro')
    if (signal.election) tags.push('período pré-eleitoral autárquico')
    const extra = tags.length ? ` (${tags.join(', ')})` : ''
    return `Sinal a verificar: em ${signal.month} a entidade registou um pico${extra} face à sua própria linha de base (z-score valor ${formatNum(signal.z_value)}, z-score contagem ${formatNum(signal.z_count)}). Não é uma acusação.`
}

export function explainDados(signal) {
    const map = {
        nif_invalido: `Sinal a verificar: NIF ${signal.nif_invalido || signal.entity_nif || signal.supplier_nif} com dígito de controlo inválido em ${signal.n_contracts} contrato(s).`,
        fornecedor_sem_nif: `Sinal a verificar: ${signal.n_contracts} contrato(s) da entidade sem NIF de fornecedor.`,
        duplicado: `Sinal a verificar: ${signal.n_contracts} contratos com a mesma entidade, fornecedor, valor, data e descrição.`,
        valor_negativo: `Sinal a verificar: contrato com valor negativo (${formatEuro(signal.value)}).`,
        valor_zero: `Sinal a verificar: contrato com valor zero.`,
        valor_extremo: `Sinal a verificar: contrato com valor extremo (${formatEuro(signal.value)}).`,
    }
    return `${map[signal.subtype] || 'Sinal a verificar: anomalia de dados.'} Não é uma acusação.`
}

function formatEuro(value) {
    const n = Number(value) || 0
    return `${n.toLocaleString('pt-PT', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} €`
}

function formatPct(share) {
    return `${((Number(share) || 0) * 100).toLocaleString('pt-PT', { maximumFractionDigits: 1 })}%`
}

function formatNum(value) {
    return (Number(value) || 0).toLocaleString('pt-PT', { maximumFractionDigits: 2 })
}
