import mongoose from 'mongoose'
import { getSyncFreshness } from './syncState.js'
import { QUERY_MAX_TIME_MS, clampPageLimit } from './queryLimits.js'
import { invalidNifError, normalizeNif } from './nifs.js'
import { canonicalDistrict } from './place.js'
import { SINAIS, SINAIS_META } from './signalIndexes.js'
import { SIGNAL_TYPES, SIGNALS_METHOD } from './signalsMethod.js'

export function officialContractPageUrl(id) {
    return `https://www.base.gov.pt/Base4/pt/detalhe/?type=contratos&id=${encodeURIComponent(String(id))}`
}

function db() {
    return mongoose.connection.db
}

function badRequest(message) {
    const err = new Error(message)
    err.statusCode = 400
    return err
}

function firstString(value) {
    if (Array.isArray(value)) return firstString(value[0])
    if (value == null) return ''
    return String(value).trim()
}

function parseNifParam(value) {
    const raw = firstString(value)
    if (!raw) return null
    const nif = normalizeNif(raw)
    if (!nif) throw invalidNifError(raw)
    return nif
}

export function parseSignalFilters(query = {}) {
    const type = firstString(query.type ?? query.tipo) || null
    if (type && !SIGNAL_TYPES.includes(type)) {
        throw badRequest(`type must be one of: ${SIGNAL_TYPES.join(', ')}`)
    }
    const yearRaw = firstString(query.year ?? query.ano)
    const year = yearRaw ? Number.parseInt(yearRaw, 10) : null
    if (yearRaw && (!Number.isFinite(year) || year < 1000 || year > 9999)) {
        throw badRequest('year must be a calendar year (YYYY)')
    }
    const minScoreRaw = firstString(query.min_score ?? query.minScore)
    const minScore = minScoreRaw ? Number(minScoreRaw) : null
    if (minScoreRaw && (!Number.isFinite(minScore) || minScore < 0 || minScore > 100)) {
        throw badRequest('min_score must be a number between 0 and 100')
    }
    const districtRaw = firstString(query.district ?? query.distrito) || null
    const municipality = firstString(query.municipality ?? query.municipio ?? query.concelho) || null
    const { page, limit } = clampPageLimit(query.page, query.limit)
    return {
        type,
        year: yearRaw ? year : null,
        district: districtRaw ? canonicalDistrict(districtRaw) : null,
        municipality,
        entity_nif: parseNifParam(query.entity_nif ?? query.entityNif),
        supplier_nif: parseNifParam(query.supplier_nif ?? query.supplierNif),
        min_score: minScore,
        page,
        limit,
    }
}

function matchFromFilters(filters) {
    const match = {}
    if (filters.type) match.type = filters.type
    if (filters.year) match.year = filters.year
    if (filters.district) match.district = filters.district
    if (filters.municipality) match.municipality = filters.municipality
    if (filters.entity_nif) match.entity_nif = filters.entity_nif
    if (filters.supplier_nif) match.supplier_nif = filters.supplier_nif
    if (filters.min_score != null) match.score = { $gte: filters.min_score }
    return match
}

function publicFilters(filters) {
    const out = {}
    for (const key of ['type', 'year', 'district', 'municipality', 'entity_nif', 'supplier_nif', 'min_score']) {
        if (filters[key] != null && filters[key] !== '') out[key] = filters[key]
    }
    return out
}

function listItem(doc) {
    const { contract_ids, _id, built_at, ...rest } = doc
    return {
        ...rest,
        n_contracts: doc.n_contracts ?? (contract_ids || []).length,
    }
}

async function metaPayload() {
    const freshness = await getSyncFreshness()
    let stored = null
    try {
        stored = db() ? await db().collection(SINAIS_META).findOne({ _id: 'base' }) : null
    } catch {
        stored = null
    }
    return {
        last_sync: freshness.last_success,
        signals_at: freshness.signals_at || stored?.built_at || null,
        method: stored?.method || SIGNALS_METHOD,
        source: stored ? 'precomputed' : 'missing',
        counts: stored?.counts || null,
    }
}

export async function listSignals(query = {}) {
    const filters = parseSignalFilters(query)
    const meta = await metaPayload()
    if (!db()) {
        return {
            ...meta,
            warning: 'Signal store unavailable',
            total: 0,
            page: filters.page,
            limit: filters.limit,
            pages: 0,
            filters: publicFilters(filters),
            data: [],
        }
    }
    const match = matchFromFilters(filters)
    const coll = db().collection(SINAIS)
    const total = await coll.countDocuments(match, { maxTimeMS: QUERY_MAX_TIME_MS })
    const rows = await coll.find(match)
        .project({ contract_ids: 0, built_at: 0 })
        .sort({ score: -1, id: 1 })
        .skip((filters.page - 1) * filters.limit)
        .limit(filters.limit)
        .maxTimeMS(QUERY_MAX_TIME_MS)
        .toArray()
    const warning = meta.source === 'missing'
        ? 'Os sinais ainda não foram pré-calculados. Correr npm run precompute:sinais após o sync.'
        : undefined
    return {
        ...meta,
        warning,
        total,
        page: filters.page,
        limit: filters.limit,
        pages: total ? Math.ceil(total / filters.limit) : 0,
        filters: publicFilters(filters),
        data: rows.map(listItem),
    }
}

export async function getSignal(id) {
    const key = firstString(id)
    if (!key) {
        const err = new Error('Signal not found')
        err.statusCode = 404
        throw err
    }
    const meta = await metaPayload()
    if (!db()) {
        const err = new Error('Signal not found')
        err.statusCode = 404
        throw err
    }
    const doc = await db().collection(SINAIS).findOne({ id: key }, { maxTimeMS: QUERY_MAX_TIME_MS })
    if (!doc) {
        const err = new Error('Signal not found')
        err.statusCode = 404
        throw err
    }
    const contract_ids = doc.contract_ids || []
    const { _id, built_at, ...rest } = doc
    return {
        ...meta,
        ...rest,
        contract_ids,
        contratos: contract_ids.map(contractId => ({
            id: contractId,
            url: officialContractPageUrl(contractId),
        })),
    }
}
