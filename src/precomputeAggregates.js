/**
 * Batched rebuild of dashboard aggregate collections.
 *
 * Streams contracts year-by-year (date index), keeps only small maps in
 * Node, and writes overview / timeline / rankings / places. Designed for a
 * low-RAM VPS: no $facet over 2.27 M docs, allowDiskUse on any Mongo
 * aggregation, batch size PRECOMPUTE_BATCH_SIZE.
 */

import { Contract } from './models/contract.js'
import {
    markAggregatesDone,
    markAggregatesError,
    markPlaceBackfillDone,
} from './syncState.js'
import { PRECOMPUTE_BATCH_SIZE, yearDateRange, yieldToEventLoop } from './queryLimits.js'
import { isAjusteDireto, partyFromDoc } from './party.js'
import { parsePlace, placeFieldsFromLocal } from './place.js'
import { sliceKey } from './aggregationFilters.js'
import { ensureAggregationIndexes } from './aggregationIndexes.js'
import {
    AGG_META,
    AGG_OVERVIEW,
    AGG_PLACES,
    AGG_RANKINGS,
    AGG_TIMELINE,
    RANKING_STORE_LIMIT,
} from './aggregations.js'
import mongoose from 'mongoose'

export const FIRST_YEAR = 2012

function db() {
    return mongoose.connection.db
}

function emptyBucket() {
    return {
        total_contracts: 0,
        total_value: 0,
        from: null,
        to: null,
        procedures: new Map(),
        entities: new Set(),
        suppliers: new Set(),
        days: new Map(),
        months: new Map(),
        entityRank: new Map(),
        supplierRank: new Map(),
        districts: new Map(),
        municipalities: new Map(),
    }
}

function touchDate(bucket, date) {
    if (!date) return
    if (!bucket.from || date < bucket.from) bucket.from = date
    if (!bucket.to || date > bucket.to) bucket.to = date
}

function addPeriod(map, key, value) {
    if (!key) return
    const current = map.get(key) || { period: key, count: 0, value: 0 }
    current.count += 1
    current.value += value
    map.set(key, current)
}

function addRank(map, party, value) {
    const current = map.get(party.key) || {
        nif: party.nif,
        name: party.name,
        count: 0,
        value: 0,
    }
    current.count += 1
    current.value += value
    if (!current.name && party.name) current.name = party.name
    if (!current.nif && party.nif) current.nif = party.nif
    map.set(party.key, current)
}

function addPlace(map, key, row, value) {
    if (!key) return
    const current = map.get(key) || { ...row, count: 0, value: 0 }
    current.count += 1
    current.value += value
    map.set(key, current)
}

function addContract(bucket, doc) {
    const value = Number(doc.value) || 0
    bucket.total_contracts += 1
    bucket.total_value += value
    touchDate(bucket, doc.date)

    const type = doc.type || 'unknown'
    const proc = bucket.procedures.get(type) || { type, count: 0, value: 0 }
    proc.count += 1
    proc.value += value
    bucket.procedures.set(type, proc)

    const entity = partyFromDoc(doc, 'entity')
    const supplier = partyFromDoc(doc, 'supplier')
    bucket.entities.add(entity.key)
    bucket.suppliers.add(supplier.key)
    addRank(bucket.entityRank, entity, value)
    addRank(bucket.supplierRank, supplier, value)

    if (doc.date && /^\d{4}-\d{2}-\d{2}/.test(doc.date)) {
        addPeriod(bucket.days, doc.date.slice(0, 10), value)
        addPeriod(bucket.months, doc.date.slice(0, 7), value)
    }

    const parsed = parsePlace(doc.local)
    const district = doc.district || parsed.district
    const municipality = doc.municipality || parsed.municipality
    if (district) addPlace(bucket.districts, district, { district }, value)
    if (municipality) {
        addPlace(
            bucket.municipalities,
            `${district || ''}::${municipality}`,
            { district: district || null, municipality },
            value
        )
    }
}

function money(value) {
    return Math.round((Number(value) || 0) * 100) / 100
}

function roundShare(part, total) {
    if (!total) return 0
    return Math.round((part / total) * 10000) / 10000
}

function serializeOverview(bucket) {
    const by_procedure = [...bucket.procedures.values()]
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type))
        .map(row => ({
            type: row.type,
            count: row.count,
            value: money(row.value),
            count_share: roundShare(row.count, bucket.total_contracts),
            value_share: roundShare(row.value, bucket.total_value),
        }))
    let ajusteCount = 0
    let ajusteValue = 0
    for (const row of by_procedure) {
        if (isAjusteDireto(row.type)) {
            ajusteCount += row.count
            ajusteValue += row.value
        }
    }
    return {
        total_contracts: bucket.total_contracts,
        total_value: money(bucket.total_value),
        distinct_entities: bucket.entities.size,
        distinct_suppliers: bucket.suppliers.size,
        from: bucket.from,
        to: bucket.to,
        by_procedure,
        ajuste_direto: {
            count: ajusteCount,
            value: money(ajusteValue),
            count_share: roundShare(ajusteCount, bucket.total_contracts),
            value_share: roundShare(ajusteValue, bucket.total_value),
        },
    }
}

function serializeTimeline(bucket) {
    const sortPeriod = (a, b) => a.period.localeCompare(b.period)
    return {
        from: bucket.from,
        to: bucket.to,
        day: [...bucket.days.values()].sort(sortPeriod).map(row => ({ ...row, value: money(row.value) })),
        month: [...bucket.months.values()].sort(sortPeriod).map(row => ({ ...row, value: money(row.value) })),
    }
}

function topRankings(map) {
    const rows = [...map.values()].map(row => ({
        nif: row.nif || null,
        name: row.name || null,
        count: row.count,
        value: money(row.value),
    }))
    return {
        by_value: [...rows].sort((a, b) => b.value - a.value || b.count - a.count).slice(0, RANKING_STORE_LIMIT),
        by_count: [...rows].sort((a, b) => b.count - a.count || b.value - a.value).slice(0, RANKING_STORE_LIMIT),
    }
}

function serializePlaces(map) {
    return [...map.values()]
        .map(row => ({ ...row, value: money(row.value) }))
        .sort((a, b) => b.value - a.value || b.count - a.count)
}

function bucketFor(store, key) {
    if (!store.has(key)) store.set(key, emptyBucket())
    return store.get(key)
}

async function writeSlice(store, key) {
    const bucket = store.get(key)
    if (!bucket) return
    const overview = serializeOverview(bucket)
    const timeline = serializeTimeline(bucket)
    await db().collection(AGG_OVERVIEW).replaceOne({ _id: key }, { _id: key, ...overview }, { upsert: true })
    await db().collection(AGG_TIMELINE).replaceOne({ _id: key }, { _id: key, ...timeline }, { upsert: true })
    await db().collection(AGG_PLACES).replaceOne(
        { _id: `${key}|level:district` },
        { _id: `${key}|level:district`, from: bucket.from, to: bucket.to, data: serializePlaces(bucket.districts) },
        { upsert: true }
    )
    await db().collection(AGG_PLACES).replaceOne(
        { _id: `${key}|level:municipality` },
        { _id: `${key}|level:municipality`, from: bucket.from, to: bucket.to, data: serializePlaces(bucket.municipalities) },
        { upsert: true }
    )
    for (const side of ['entity', 'supplier']) {
        const ranks = topRankings(side === 'entity' ? bucket.entityRank : bucket.supplierRank)
        await db().collection(AGG_RANKINGS).replaceOne(
            { _id: `${key}|by:${side}` },
            {
                _id: `${key}|by:${side}`,
                contracts: bucket.total_contracts,
                from: bucket.from,
                to: bucket.to,
                ...ranks,
            },
            { upsert: true }
        )
    }
}

const PROJECTION = {
    _id: 0,
    id: 1,
    date: 1,
    type: 1,
    value: 1,
    local: 1,
    district: 1,
    municipality: 1,
    contractingEntity: 1,
    awarded: 1,
    contractingNifs: 1,
    awardedNifs: 1,
}

export async function backfillPlaceFields(logger, {
    Model = Contract,
    batchSize = PRECOMPUTE_BATCH_SIZE,
} = {}) {
    let updated = 0
    let scanned = 0
    const cursor = Model.find({
        district: { $exists: false },
    }).select('id local').lean().cursor({ batchSize })

    let ops = []
    const flush = async () => {
        if (!ops.length) return
        const result = await Model.bulkWrite(ops, { ordered: false })
        updated += result?.modifiedCount ?? result?.nModified ?? 0
        ops = []
        await yieldToEventLoop()
    }

    for await (const doc of cursor) {
        scanned += 1
        const fields = placeFieldsFromLocal(doc.local)
        ops.push({
            updateOne: {
                filter: { id: doc.id },
                update: { $set: { district: fields.district ?? null, municipality: fields.municipality ?? null } },
            },
        })
        if (ops.length >= batchSize) {
            await flush()
            logger?.info({ scanned, updated }, 'Place backfill batch')
        }
    }
    await flush()
    if (scanned) await markPlaceBackfillDone()
    else await markPlaceBackfillDone()
    logger?.info({ scanned, updated }, 'Place backfill complete')
    return { scanned, updated }
}

async function* iterateYear(year, Model, batchSize) {
    const range = yearDateRange(year)
    const cursor = Model.find({ date: range }, PROJECTION).lean().cursor({ batchSize })
    for await (const doc of cursor) yield doc
}

export async function precomputeAggregates(logger, {
    Model = Contract,
    years = null,
    batchSize = PRECOMPUTE_BATCH_SIZE,
    backfillPlaces = true,
} = {}) {
    const started = Date.now()
    try {
        await ensureAggregationIndexes(Model.collection, logger)
        if (backfillPlaces) await backfillPlaceFields(logger, { Model, batchSize })

        const currentYear = new Date().getFullYear()
        const yearList = years || []
        if (!yearList.length) {
            for (let year = FIRST_YEAR; year <= currentYear; year++) yearList.push(year)
        }

        const store = new Map()
        const allKey = sliceKey({})
        bucketFor(store, allKey)

        let scanned = 0
        for (const year of yearList) {
            const yearKey = sliceKey({ year })
            bucketFor(store, yearKey)
            logger?.info({ year }, 'Precompute year')
            for await (const doc of iterateYear(year, Model, batchSize)) {
                scanned += 1
                const parsed = parsePlace(doc.local)
                if (!doc.district && parsed.district) doc.district = parsed.district
                if (!doc.municipality && parsed.municipality) doc.municipality = parsed.municipality

                addContract(bucketFor(store, allKey), doc)
                addContract(bucketFor(store, yearKey), doc)

                // Year-scoped district/type slices only: all-time × district
                // ranking maps would keep too many NIF totals in RAM.
                if (doc.district) {
                    addContract(bucketFor(store, sliceKey({ year, district: doc.district })), doc)
                }
                if (doc.type) {
                    addContract(bucketFor(store, sliceKey({ year, type: doc.type })), doc)
                }

                if (scanned % batchSize === 0) await yieldToEventLoop()
            }

            const yearKeys = [...store.keys()].filter(key => key.startsWith(`year:${year}`))
            for (const key of yearKeys) {
                await writeSlice(store, key)
                if (key !== yearKey) store.delete(key)
            }
            await writeSlice(store, yearKey)
            store.delete(yearKey)
            logger?.info({ year, scanned }, 'Precompute year written')
            await yieldToEventLoop()
        }

        for (const key of [...store.keys()]) {
            await writeSlice(store, key)
            store.delete(key)
        }

        await db().collection(AGG_META).replaceOne(
            { _id: 'base' },
            {
                _id: 'base',
                scanned,
                years: yearList,
                built_at: new Date(),
                duration_ms: Date.now() - started,
            },
            { upsert: true }
        )
        await markAggregatesDone()
        logger?.info({ scanned, duration_ms: Date.now() - started }, 'Aggregate precompute complete')
        return { scanned, years: yearList, duration_ms: Date.now() - started }
    } catch (err) {
        await markAggregatesError(err.message)
        throw err
    }
}
