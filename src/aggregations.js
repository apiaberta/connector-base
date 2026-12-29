import mongoose from 'mongoose'
import { Contract } from './models/contract.js'
import { getSyncFreshness } from './syncState.js'
import {
    AGGREGATION_MAX_TIME_MS,
    PRECOMPUTE_BATCH_SIZE,
    yieldToEventLoop,
} from './queryLimits.js'
import {
    buildAggregationMatch,
    canUsePrecompute,
    parseAggregationFilters,
    publicFilters,
    sliceKey,
} from './aggregationFilters.js'
import { isAjusteDireto, partyFromDoc } from './party.js'
import { parsePlace } from './place.js'
import { placeFieldsReady } from './aggregationIndexes.js'

export const AGG_OVERVIEW = 'agg_overview'
export const AGG_TIMELINE = 'agg_timeline'
export const AGG_RANKINGS = 'agg_rankings'
export const AGG_PLACES = 'agg_places'
export const AGG_META = 'agg_meta'

const RANKING_STORE_LIMIT = 100
const DEFAULT_RANKING_LIMIT = 10
const MAX_RANKING_LIMIT = 100

function db() {
    return mongoose.connection.db
}

function collection(name) {
    return db().collection(name)
}

function badRequest(message) {
    const err = new Error(message)
    err.statusCode = 400
    return err
}

function timeoutError() {
    const err = new Error('Aggregation timed out; narrow the filters or wait for the daily precompute')
    err.statusCode = 504
    return err
}

export function clampRankingLimit(limit) {
    const n = Number.parseInt(limit, 10)
    if (!Number.isFinite(n) || n < 1) return DEFAULT_RANKING_LIMIT
    return Math.min(n, MAX_RANKING_LIMIT)
}

export function parseGranularity(value) {
    const text = String(value || 'month').trim().toLowerCase()
    if (text === 'month' || text === 'day') return text
    throw badRequest('granularity must be month or day')
}

export function parseRankingBy(value) {
    const text = String(value || 'entity').trim().toLowerCase()
    if (text === 'entity' || text === 'supplier') return text
    throw badRequest('by must be entity or supplier')
}

export function parsePlaceLevel(value) {
    const text = String(value || 'district').trim().toLowerCase()
    if (text === 'district' || text === 'municipality') return text
    throw badRequest('level must be district or municipality')
}

function roundShare(part, total) {
    if (!total) return 0
    return Math.round((part / total) * 10000) / 10000
}

function money(value) {
    const n = Number(value)
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

async function coverageMeta({ filters, contracts, from, to, source, placeIndexed }) {
    const freshness = await getSyncFreshness()
    let universe = null
    try {
        universe = await Contract.estimatedDocumentCount()
    } catch {
        universe = null
    }
    return {
        last_sync: freshness.last_success,
        coverage: {
            contracts,
            universe,
            from: from || filters.from || (filters.year ? `${filters.year}-01-01` : null),
            to: to || filters.to || (filters.year ? `${filters.year}-12-31` : null),
            filters: publicFilters(filters),
            source,
            complete: true,
            place_indexed: Boolean(placeIndexed),
            aggregates_at: freshness.aggregates_at,
        },
    }
}

async function readPrecomputed(collName, key) {
    if (!db()) return null
    return collection(collName).findOne({ _id: key })
}

async function runAggregate(pipeline, { maxTimeMS = AGGREGATION_MAX_TIME_MS } = {}) {
    const cursor = Contract.aggregate(pipeline, {
        allowDiskUse: true,
        maxTimeMS,
    })
    return cursor
}

function matchStage(filters, placeIndexed) {
    const match = buildAggregationMatch(filters, { placeIndexed })
    return Object.keys(match).length ? [{ $match: match }] : []
}

function valueExpr() {
    return { $ifNull: ['$value', 0] }
}

export function overviewPipeline(filters, { placeIndexed = true } = {}) {
    return [
        ...matchStage(filters, placeIndexed),
        {
            $facet: {
                totals: [{
                    $group: {
                        _id: null,
                        count: { $sum: 1 },
                        value: { $sum: valueExpr() },
                        minDate: { $min: '$date' },
                        maxDate: { $max: '$date' },
                    },
                }],
                by_procedure: [
                    {
                        $group: {
                            _id: { $ifNull: ['$type', 'unknown'] },
                            count: { $sum: 1 },
                            value: { $sum: valueExpr() },
                        },
                    },
                    { $sort: { count: -1, _id: 1 } },
                ],
            },
        },
    ]
}

export function distinctPipeline(filters, side, { placeIndexed = true } = {}) {
    const nifField = side === 'supplier' ? '$awardedNifs' : '$contractingNifs'
    const labelField = side === 'supplier' ? '$awarded' : '$contractingEntity'
    return [
        ...matchStage(filters, placeIndexed),
        {
            $project: {
                keys: {
                    $cond: [
                        { $gt: [{ $size: { $ifNull: [nifField, []] } }, 0] },
                        nifField,
                        [{ $ifNull: [labelField, 'sem-nif'] }],
                    ],
                },
            },
        },
        { $unwind: '$keys' },
        { $group: { _id: '$keys' } },
        { $count: 'n' },
    ]
}

export function timelinePipeline(filters, granularity, { placeIndexed = true } = {}) {
    const size = granularity === 'day' ? 10 : 7
    return [
        ...matchStage(filters, placeIndexed),
        { $match: { date: { $type: 'string', $regex: '^\\d{4}-\\d{2}-\\d{2}' } } },
        {
            $group: {
                _id: { $substrBytes: ['$date', 0, size] },
                count: { $sum: 1 },
                value: { $sum: valueExpr() },
            },
        },
        { $sort: { _id: 1 } },
    ]
}

export function rankingPipeline(filters, side, { placeIndexed = true } = {}) {
    const nifField = side === 'supplier' ? '$awardedNifs' : '$contractingNifs'
    const labelField = side === 'supplier' ? '$awarded' : '$contractingEntity'
    return [
        ...matchStage(filters, placeIndexed),
        {
            $project: {
                nif: { $arrayElemAt: [{ $ifNull: [nifField, []] }, 0] },
                label: labelField,
                value: valueExpr(),
            },
        },
        {
            $group: {
                _id: { $ifNull: ['$nif', '$label'] },
                nif: { $first: '$nif' },
                name: { $first: '$label' },
                count: { $sum: 1 },
                value: { $sum: '$value' },
            },
        },
    ]
}

export function placesPipeline(filters, level, { placeIndexed = true } = {}) {
    if (placeIndexed) {
        const id = level === 'municipality'
            ? { district: '$district', municipality: '$municipality' }
            : '$district'
        return [
            ...matchStage(filters, placeIndexed),
            {
                $group: {
                    _id: id,
                    count: { $sum: 1 },
                    value: { $sum: valueExpr() },
                },
            },
            { $sort: { value: -1, count: -1 } },
        ]
    }
    return [
        ...matchStage(filters, placeIndexed),
        { $project: { local: 1, value: valueExpr() } },
    ]
}

function formatProcedureRows(rows, totalCount, totalValue) {
    return (rows || []).map(row => ({
        type: row._id || 'unknown',
        count: row.count,
        value: money(row.value),
        count_share: roundShare(row.count, totalCount),
        value_share: roundShare(row.value, totalValue),
    }))
}

function ajusteFromProcedures(rows, totalCount, totalValue) {
    let count = 0
    let value = 0
    for (const row of rows || []) {
        if (isAjusteDireto(row.type || row._id)) {
            count += row.count
            value += row.value
        }
    }
    return {
        count,
        value: money(value),
        count_share: roundShare(count, totalCount),
        value_share: roundShare(value, totalValue),
    }
}

function rankingName(label, nif) {
    const parsed = partyFromDoc({
        contractingEntity: label,
        contractingNifs: nif ? [nif] : [],
    }, 'entity')
    return parsed.name || label || null
}

async function liveOverview(filters, placeIndexed) {
    const [facet] = await runAggregate(overviewPipeline(filters, { placeIndexed }))
    const totals = facet?.totals?.[0] || { count: 0, value: 0, minDate: null, maxDate: null }
    const [entities] = await runAggregate(distinctPipeline(filters, 'entity', { placeIndexed }))
    const [suppliers] = await runAggregate(distinctPipeline(filters, 'supplier', { placeIndexed }))
    const byProcedure = formatProcedureRows(facet?.by_procedure, totals.count, totals.value)
    return {
        totals,
        distinct_entities: entities?.n || 0,
        distinct_suppliers: suppliers?.n || 0,
        by_procedure: byProcedure,
    }
}

async function liveTimeline(filters, granularity, placeIndexed) {
    const rows = await runAggregate(timelinePipeline(filters, granularity, { placeIndexed }))
    return rows.map(row => ({
        period: row._id,
        count: row.count,
        value: money(row.value),
    }))
}

async function liveRankings(filters, side, limit, placeIndexed) {
    const grouped = await runAggregate(rankingPipeline(filters, side, { placeIndexed }))
    const rows = grouped.map(row => ({
        nif: row.nif || null,
        name: rankingName(row.name, row.nif),
        count: row.count,
        value: money(row.value),
    }))
    const byValue = [...rows].sort((a, b) => b.value - a.value || b.count - a.count).slice(0, limit)
    const byCount = [...rows].sort((a, b) => b.count - a.count || b.value - a.value).slice(0, limit)
    return { by_value: byValue, by_count: byCount, contracts: rows.reduce((s, r) => s + r.count, 0) }
}

async function livePlaces(filters, level, placeIndexed) {
    if (placeIndexed) {
        const rows = await runAggregate(placesPipeline(filters, level, { placeIndexed }))
        return rows.map(row => {
            if (level === 'municipality') {
                return {
                    district: row._id?.district || null,
                    municipality: row._id?.municipality || null,
                    count: row.count,
                    value: money(row.value),
                }
            }
            return {
                district: row._id || null,
                count: row.count,
                value: money(row.value),
            }
        }).filter(row => row.district || row.municipality)
    }

    const cursor = Contract.find(buildAggregationMatch(filters, { placeIndexed: false }))
        .select('local value district municipality')
        .lean()
        .cursor({ batchSize: PRECOMPUTE_BATCH_SIZE })
    const totals = new Map()
    for await (const doc of cursor) {
        const parsed = parsePlace(doc.local)
        const district = doc.district || parsed.district
        const municipality = doc.municipality || parsed.municipality
        if (level === 'district' && !district) continue
        if (level === 'municipality' && !municipality) continue
        const key = level === 'municipality' ? `${district || ''}::${municipality}` : district
        const current = totals.get(key) || {
            district: district || null,
            municipality: level === 'municipality' ? municipality : undefined,
            count: 0,
            value: 0,
        }
        current.count += 1
        current.value += Number(doc.value) || 0
        totals.set(key, current)
        if (totals.size % 500 === 0) await yieldToEventLoop()
    }
    return [...totals.values()]
        .map(row => ({ ...row, value: money(row.value) }))
        .sort((a, b) => b.value - a.value || b.count - a.count)
}

async function withTimeout(promise) {
    try {
        return await promise
    } catch (err) {
        if (err?.code === 50 || err?.codeName === 'MaxTimeMSExpired' || /max.?time/i.test(err?.message || '')) {
            throw timeoutError()
        }
        throw err
    }
}

export async function getOverview(query = {}) {
    const filters = parseAggregationFilters(query)
    const placeIndexed = await placeFieldsReady(Contract.collection)
    const key = sliceKey(filters)
    if (canUsePrecompute(filters)) {
        const stored = await readPrecomputed(AGG_OVERVIEW, key)
        if (stored) {
            const meta = await coverageMeta({
                filters,
                contracts: stored.total_contracts,
                from: stored.from,
                to: stored.to,
                source: 'precomputed',
                placeIndexed,
            })
            return {
                ...meta,
                total_contracts: stored.total_contracts,
                total_value: stored.total_value,
                distinct_entities: stored.distinct_entities,
                distinct_suppliers: stored.distinct_suppliers,
                ajuste_direto: stored.ajuste_direto,
                by_procedure: stored.by_procedure,
            }
        }
    }

    const live = await withTimeout(liveOverview(filters, placeIndexed))
    const meta = await coverageMeta({
        filters,
        contracts: live.totals.count,
        from: live.totals.minDate,
        to: live.totals.maxDate,
        source: 'live',
        placeIndexed,
    })
    return {
        ...meta,
        total_contracts: live.totals.count,
        total_value: money(live.totals.value),
        distinct_entities: live.distinct_entities,
        distinct_suppliers: live.distinct_suppliers,
        ajuste_direto: ajusteFromProcedures(live.by_procedure, live.totals.count, live.totals.value),
        by_procedure: live.by_procedure,
    }
}

export async function getTimeline(query = {}) {
    const filters = parseAggregationFilters(query)
    const granularity = parseGranularity(query.granularity)
    const placeIndexed = await placeFieldsReady(Contract.collection)
    const key = sliceKey(filters)
    if (canUsePrecompute(filters)) {
        const stored = await readPrecomputed(AGG_TIMELINE, key)
        if (stored) {
            const data = granularity === 'day' ? stored.day : stored.month
            const contracts = (data || []).reduce((sum, row) => sum + row.count, 0)
            const meta = await coverageMeta({
                filters,
                contracts,
                from: stored.from,
                to: stored.to,
                source: 'precomputed',
                placeIndexed,
            })
            return { ...meta, granularity, data: data || [] }
        }
    }
    const data = await withTimeout(liveTimeline(filters, granularity, placeIndexed))
    const contracts = data.reduce((sum, row) => sum + row.count, 0)
    const meta = await coverageMeta({
        filters,
        contracts,
        from: data[0]?.period || null,
        to: data[data.length - 1]?.period || null,
        source: 'live',
        placeIndexed,
    })
    return { ...meta, granularity, data }
}

export async function getRankings(query = {}) {
    const filters = parseAggregationFilters(query)
    const by = parseRankingBy(query.by)
    const limit = clampRankingLimit(query.limit)
    const placeIndexed = await placeFieldsReady(Contract.collection)
    const key = `${sliceKey(filters)}|by:${by}`
    if (canUsePrecompute(filters)) {
        const stored = await readPrecomputed(AGG_RANKINGS, key)
        if (stored) {
            const meta = await coverageMeta({
                filters,
                contracts: stored.contracts,
                from: stored.from,
                to: stored.to,
                source: 'precomputed',
                placeIndexed,
            })
            return {
                ...meta,
                by,
                limit,
                by_value: (stored.by_value || []).slice(0, limit),
                by_count: (stored.by_count || []).slice(0, limit),
            }
        }
    }
    const live = await withTimeout(liveRankings(filters, by, limit, placeIndexed))
    const meta = await coverageMeta({
        filters,
        contracts: live.contracts,
        source: 'live',
        placeIndexed,
    })
    return { ...meta, by, limit, by_value: live.by_value, by_count: live.by_count }
}

export async function getDistricts(query = {}) {
    const filters = parseAggregationFilters(query)
    const level = parsePlaceLevel(query.level)
    const placeIndexed = await placeFieldsReady(Contract.collection)
    const key = `${sliceKey(filters)}|level:${level}`
    if (canUsePrecompute(filters) && !filters.municipality) {
        const stored = await readPrecomputed(AGG_PLACES, key)
        if (stored) {
            const contracts = (stored.data || []).reduce((sum, row) => sum + row.count, 0)
            const meta = await coverageMeta({
                filters,
                contracts,
                from: stored.from,
                to: stored.to,
                source: 'precomputed',
                placeIndexed,
            })
            return { ...meta, level, data: stored.data || [] }
        }
    }
    const data = await withTimeout(livePlaces(filters, level, placeIndexed))
    const contracts = data.reduce((sum, row) => sum + row.count, 0)
    const meta = await coverageMeta({
        filters,
        contracts,
        source: 'live',
        placeIndexed,
    })
    return { ...meta, level, data }
}

export { RANKING_STORE_LIMIT }
