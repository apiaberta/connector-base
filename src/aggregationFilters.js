import { invalidNifError, normalizeNif } from './nifs.js'
import { parseIsoDate, yearDateRange } from './queryLimits.js'
import { canonicalDistrict, districtMatchValues } from './place.js'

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

function parseNifParam(value, name) {
    const raw = firstString(value)
    if (!raw) return null
    const nif = normalizeNif(raw)
    if (!nif) throw invalidNifError(raw)
    return nif
}

export function parseAggregationFilters(query = {}) {
    const yearRaw = firstString(query.year ?? query.ano)
    const year = yearRaw ? Number.parseInt(yearRaw, 10) : null
    if (yearRaw && (!Number.isFinite(year) || year < 1000 || year > 9999)) {
        throw badRequest('year must be a calendar year (YYYY)')
    }

    const from = parseIsoDate(query.from)
    const to = parseIsoDate(query.to)
    if (firstString(query.from) && !from) throw badRequest('from must be YYYY-MM-DD')
    if (firstString(query.to) && !to) throw badRequest('to must be YYYY-MM-DD')
    if (from && to && from > to) throw badRequest('from must be on or before to')

    const type = firstString(query.type ?? query.procedure ?? query.procedimento) || null
    const districtRaw = firstString(query.district ?? query.distrito) || null
    const municipality = firstString(query.municipality ?? query.municipio ?? query.concelho) || null
    const local = firstString(query.local) || null

    return {
        year: yearRaw ? year : null,
        from,
        to,
        type,
        district: districtRaw ? canonicalDistrict(districtRaw) : null,
        municipality,
        local,
        nif: parseNifParam(query.nif, 'nif'),
        entity_nif: parseNifParam(query.entity_nif ?? query.entityNif, 'entity_nif'),
        supplier_nif: parseNifParam(query.supplier_nif ?? query.supplierNif, 'supplier_nif'),
    }
}

export function dateClause(filters) {
    if (filters.from || filters.to) {
        const range = {}
        if (filters.from) range.$gte = filters.from
        if (filters.to) range.$lte = filters.to
        return { date: range }
    }
    const yearRange = yearDateRange(filters.year)
    if (yearRange) return { date: yearRange }
    return null
}

export function buildAggregationMatch(filters, { placeIndexed = true } = {}) {
    const parts = []
    const dates = dateClause(filters)
    if (dates) parts.push(dates)
    if (filters.type) parts.push({ type: filters.type })
    if (filters.nif) {
        parts.push({ $or: [{ contractingNifs: filters.nif }, { awardedNifs: filters.nif }] })
    }
    if (filters.entity_nif) parts.push({ contractingNifs: filters.entity_nif })
    if (filters.supplier_nif) parts.push({ awardedNifs: filters.supplier_nif })

    if (filters.district) {
        if (placeIndexed) {
            parts.push({ district: { $in: districtMatchValues(filters.district) } })
        } else {
            const escaped = filters.district.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            parts.push({ local: { $regex: escaped, $options: 'i' } })
        }
    }
    if (filters.municipality) {
        if (placeIndexed) {
            parts.push({ municipality: filters.municipality })
        } else {
            const escaped = filters.municipality.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            parts.push({ local: { $regex: escaped, $options: 'i' } })
        }
    }
    if (filters.local) {
        const escaped = filters.local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        parts.push({ local: { $regex: escaped, $options: 'i' } })
    }

    if (parts.length === 0) return {}
    if (parts.length === 1) return parts[0]
    return { $and: parts }
}

export function sliceKey(filters = {}) {
    const parts = []
    if (filters.year) parts.push(`year:${filters.year}`)
    else parts.push('year:*')
    if (filters.district) parts.push(`district:${filters.district}`)
    if (filters.type) parts.push(`type:${filters.type}`)
    return parts.join('|')
}

export function canUsePrecompute(filters) {
    if (filters.from || filters.to) return false
    if (filters.nif || filters.entity_nif || filters.supplier_nif) return false
    if (filters.municipality || filters.local) return false
    return true
}

export function publicFilters(filters) {
    const out = {}
    for (const [key, value] of Object.entries(filters)) {
        if (value != null && value !== '') out[key] = value
    }
    return out
}
