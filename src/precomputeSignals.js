/**
 * Deterministic BASE risk-signal rebuild.
 *
 * Streams contracts year-by-year on the date index, keeps compact maps in
 * Node, and writes the `sinais` collection. Designed for a low-RAM VPS:
 * allowDiskUse on Mongo aggregations, batched writes, no full-universe
 * $facet. Signals are "sinais a verificar", never accusations.
 */

import mongoose from 'mongoose'
import { Contract } from './models/contract.js'
import { PRECOMPUTE_BATCH_SIZE, yearDateRange, yieldToEventLoop } from './queryLimits.js'
import { partyFromDoc, procedureFamily, isAjusteDireto } from './party.js'
import { parsePlace } from './place.js'
import { extractNifsFromLabel, nifCheckDigitValid, nifsFromDoc } from './nifs.js'
import {
    applicableThreshold,
    classifyContractKind,
    daysBetween,
    isBelowThreshold,
    isNearThreshold,
} from './ccpThresholds.js'
import {
    ABSURD_VALUE_EUR,
    CONCENTRACAO_3Y_MIN_CONTRACTS,
    CONCENTRACAO_3Y_MIN_SHARE,
    CONCENTRACAO_3Y_MIN_VALUE,
    CONCENTRACAO_YEAR_MIN_CONTRACTS,
    CONCENTRACAO_YEAR_MIN_SHARE,
    CONCENTRACAO_YEAR_MIN_VALUE,
    PICOS_MIN_MONTH_CONTRACTS,
    PICOS_MIN_MONTH_VALUE,
    PICOS_MIN_MONTHS,
    PICOS_MIN_Z,
    electionMonths,
    explainConcentracao,
    explainDados,
    explainFracionamento,
    explainPertoLimiar,
    explainPico,
    scoreConcentracao,
    scoreDados,
    scoreFracionamento,
    scorePertoLimiar,
    scorePico,
    SIGNALS_METHOD,
} from './signalsMethod.js'
import { SINAIS, SINAIS_META, ensureSignalIndexes } from './signalIndexes.js'
import { markSignalsDone, markSignalsError } from './syncState.js'

export const FIRST_YEAR = 2012
const WINDOW_DAYS = 365

const PROJECTION = {
    _id: 0,
    id: 1,
    date: 1,
    type: 1,
    contractType: 1,
    value: 1,
    local: 1,
    district: 1,
    municipality: 1,
    cpv: 1,
    description: 1,
    contractingEntity: 1,
    awarded: 1,
    contractingNifs: 1,
    awardedNifs: 1,
}

function db() {
    return mongoose.connection.db
}

function money(value) {
    return Math.round((Number(value) || 0) * 100) / 100
}

function yearOf(date) {
    const y = Number.parseInt(String(date ?? '').slice(0, 4), 10)
    return Number.isFinite(y) ? y : null
}

function monthOf(date) {
    const text = String(date ?? '')
    return /^\d{4}-\d{2}/.test(text) ? text.slice(0, 7) : null
}

function majority(map) {
    let best = null
    let n = 0
    for (const [key, count] of map) {
        if (count > n) {
            best = key
            n = count
        }
    }
    return best
}

function bump(map, key) {
    if (!key) return
    map.set(key, (map.get(key) || 0) + 1)
}

function resolveNifs(doc) {
    const storedEntity = Array.isArray(doc.contractingNifs) ? doc.contractingNifs.filter(Boolean) : []
    const storedSupplier = Array.isArray(doc.awardedNifs) ? doc.awardedNifs.filter(Boolean) : []
    if (storedEntity.length || storedSupplier.length) {
        return {
            contractingNifs: storedEntity.length ? storedEntity : extractNifsFromLabel(doc.contractingEntity),
            awardedNifs: storedSupplier.length ? storedSupplier : extractNifsFromLabel(doc.awarded),
        }
    }
    return nifsFromDoc(doc)
}

function normalizeDoc(doc) {
    const nifs = resolveNifs(doc)
    const parsed = parsePlace(doc.local)
    return {
        ...doc,
        contractingNifs: nifs.contractingNifs,
        awardedNifs: nifs.awardedNifs,
        district: doc.district || parsed.district || null,
        municipality: doc.municipality || parsed.municipality || null,
        value: Number(doc.value) || 0,
    }
}

function entityParty(doc) {
    return partyFromDoc(doc, 'entity')
}

function supplierParty(doc) {
    return partyFromDoc(doc, 'supplier')
}

function emptyPlaceMaps() {
    return { districts: new Map(), municipalities: new Map() }
}

function addPlace(maps, doc) {
    bump(maps.districts, doc.district)
    bump(maps.municipalities, doc.municipality)
}

function placeOf(maps) {
    return {
        district: majority(maps.districts),
        municipality: majority(maps.municipalities),
    }
}

function signalDoc(base) {
    return {
        ...base,
        id: base.id,
        score: base.score,
        contract_ids: [...new Set(base.contract_ids || [])],
        n_contracts: (base.contract_ids || []).length || base.n_contracts || 0,
        flags: base.flags || [],
        built_at: base.built_at,
    }
}

async function* iterateYear(year, Model, batchSize) {
    const range = yearDateRange(year)
    const cursor = Model.find({ date: range }, PROJECTION).sort({ date: 1, id: 1 }).lean().cursor({ batchSize })
    for await (const doc of cursor) yield doc
}

function windowQualifies(contracts) {
    if (contracts.length < 2) return null
    const first = contracts[0]
    const last = contracts[contracts.length - 1]
    if (daysBetween(first.date, last.date) > WINDOW_DAYS) return null
    if (!contracts.every(row => isBelowThreshold(row.value, row.threshold))) return null
    const sum = contracts.reduce((total, row) => total + row.value, 0)
    const threshold = last.threshold
    if (sum < threshold) return null
    return { sum, threshold, first: first.date, last: last.date }
}

function pruneWindow(list, date) {
    while (list.length && daysBetween(list[0].date, date) > WINDOW_DAYS) list.shift()
}

export async function backfillSignalFields(logger, {
    Model = Contract,
    batchSize = PRECOMPUTE_BATCH_SIZE,
} = {}) {
    let scanned = 0
    let updated = 0
    const cursor = Model.find({
        $or: [
            { contractingNifs: { $exists: false } },
            { contractingNifs: { $size: 0 } },
            { awardedNifs: { $exists: false } },
            { awardedNifs: { $size: 0 } },
            { contractType: { $exists: false } },
        ],
    }).select('id contractingEntity awarded contractingNifs awardedNifs contractType').lean().cursor({ batchSize })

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
        const nifs = nifsFromDoc(doc)
        const set = {}
        if (!doc.contractingNifs?.length && nifs.contractingNifs.length) set.contractingNifs = nifs.contractingNifs
        if (!doc.awardedNifs?.length && nifs.awardedNifs.length) set.awardedNifs = nifs.awardedNifs
        if (doc.contractType == null) set.contractType = ''
        if (!Object.keys(set).length) continue
        ops.push({ updateOne: { filter: { id: doc.id }, update: { $set: set } } })
        if (ops.length >= batchSize) {
            await flush()
            logger?.info({ scanned, updated }, 'Signal field backfill batch')
        }
    }
    await flush()
    logger?.info({ scanned, updated }, 'Signal field backfill complete')
    return { scanned, updated }
}

function createDetectors() {
    return {
        fracWindows: new Map(),
        fracBest: new Map(),
        near: new Map(),
        yearConc: new Map(),
        yearHistory: [],
        months: new Map(),
        invalidNifs: new Map(),
        missingSupplier: new Map(),
        absurd: [],
        counts: { scanned: 0 },
    }
}

function considerFracionamento(state, doc, builtAt) {
    const family = procedureFamily(doc.type)
    if (!family) return
    const entity = entityParty(doc)
    const supplier = supplierParty(doc)
    if (!entity.nif || !supplier.nif) return
    if (!doc.date) return

    const kind = classifyContractKind(doc)
    const threshold = applicableThreshold({ date: doc.date, family, kind: kind.kind })
    const row = {
        id: doc.id,
        date: doc.date,
        value: doc.value,
        threshold,
        flags: kind.flags,
        district: doc.district,
        municipality: doc.municipality,
        entity_name: entity.name,
        supplier_name: supplier.name,
        kind: kind.kind,
    }

    if (isNearThreshold(doc.value, threshold)) {
        const year = yearOf(doc.date)
        const key = `perto:${family}:${kind.kind}:${threshold}:${entity.nif}:${supplier.nif}:${year}`
        const group = state.near.get(key) || {
            family,
            kind: kind.kind,
            year,
            entity_nif: entity.nif,
            supplier_nif: supplier.nif,
            entity_name: entity.name,
            supplier_name: supplier.name,
            threshold,
            flags: new Set(kind.flags),
            places: emptyPlaceMaps(),
            ids: [],
            value: 0,
            closest: doc.value,
        }
        group.ids.push(doc.id)
        group.value += doc.value
        if (threshold - doc.value < threshold - group.closest) group.closest = doc.value
        kind.flags.forEach(flag => group.flags.add(flag))
        addPlace(group.places, doc)
        if (!group.entity_name && entity.name) group.entity_name = entity.name
        if (!group.supplier_name && supplier.name) group.supplier_name = supplier.name
        state.near.set(key, group)
    }

    const pairKey = `${family}:${kind.kind}:${entity.nif}:${supplier.nif}`
    const list = state.fracWindows.get(pairKey) || []
    pruneWindow(list, doc.date)
    list.push(row)
    state.fracWindows.set(pairKey, list)

    const qualified = windowQualifies(list)
    if (!qualified) return
    const year = yearOf(doc.date)
    const bestKey = `${pairKey}:${year}`
    const current = state.fracBest.get(bestKey)
    if (current && current.value >= qualified.sum) return

    const flags = new Set()
    const places = emptyPlaceMaps()
    let nearCount = 0
    for (const item of list) {
        item.flags.forEach(flag => flags.add(flag))
        addPlace(places, item)
        if (isNearThreshold(item.value, item.threshold)) nearCount += 1
    }
    const unknownKind = flags.has('tipo_contrato_desconhecido')
    state.fracBest.set(bestKey, {
        id: `fracionamento:${family}:${kind.kind}:${entity.nif}:${supplier.nif}:${year}`,
        type: 'fracionamento',
        subtype: 'soma_acima_limiar',
        family,
        kind: kind.kind,
        year,
        entity_nif: entity.nif,
        supplier_nif: supplier.nif,
        entity_name: entity.name,
        supplier_name: supplier.name,
        threshold: qualified.threshold,
        value: money(qualified.sum),
        from: qualified.first,
        to: qualified.last,
        flags: [...flags],
        contract_ids: list.map(item => item.id),
        n_contracts: list.length,
        near_count: nearCount,
        score: scoreFracionamento({
            sum: qualified.sum,
            threshold: qualified.threshold,
            n: list.length,
            nearCount,
            unknownKind,
        }),
        built_at: builtAt,
        ...placeOf(places),
    })
}

function addConcentration(state, doc) {
    const entity = entityParty(doc)
    const supplier = supplierParty(doc)
    if (!entity.nif) return
    const year = yearOf(doc.date)
    if (!year) return
    const yearMap = state.yearConc.get(year) || new Map()
    const bucket = yearMap.get(entity.nif) || {
        entity_nif: entity.nif,
        entity_name: entity.name,
        year,
        value: 0,
        count: 0,
        ajuste_count: 0,
        ajuste_value: 0,
        places: emptyPlaceMaps(),
        suppliers: new Map(),
        ids: [],
    }
    bucket.value += doc.value
    bucket.count += 1
    if (isAjusteDireto(doc.type)) {
        bucket.ajuste_count += 1
        bucket.ajuste_value += doc.value
    }
    addPlace(bucket.places, doc)
    if (!bucket.entity_name && entity.name) bucket.entity_name = entity.name
    const supplierKey = supplier.nif || supplier.key
    const row = bucket.suppliers.get(supplierKey) || {
        nif: supplier.nif,
        name: supplier.name,
        value: 0,
        count: 0,
        ajuste_count: 0,
        ids: [],
    }
    row.value += doc.value
    row.count += 1
    if (isAjusteDireto(doc.type)) row.ajuste_count += 1
    row.ids.push(doc.id)
    if (!row.name && supplier.name) row.name = supplier.name
    bucket.suppliers.set(supplierKey, row)
    yearMap.set(entity.nif, bucket)
    state.yearConc.set(year, yearMap)
}

function addMonth(state, doc) {
    const entity = entityParty(doc)
    if (!entity.nif) return
    const month = monthOf(doc.date)
    if (!month) return
    const bucket = state.months.get(entity.nif) || {
        entity_nif: entity.nif,
        entity_name: entity.name,
        places: emptyPlaceMaps(),
        series: new Map(),
    }
    const cell = bucket.series.get(month) || { month, count: 0, value: 0, ids: [] }
    cell.count += 1
    cell.value += doc.value
    cell.ids.push(doc.id)
    bucket.series.set(month, cell)
    addPlace(bucket.places, doc)
    if (!bucket.entity_name && entity.name) bucket.entity_name = entity.name
    state.months.set(entity.nif, bucket)
}

function addDados(state, doc) {
    const entity = entityParty(doc)
    const supplier = supplierParty(doc)
    const year = yearOf(doc.date)

    const checkNif = (nif, side, name) => {
        if (!nif || nifCheckDigitValid(nif)) return
        const key = `${side}:${nif}`
        const group = state.invalidNifs.get(key) || {
            nif,
            side,
            name,
            ids: [],
            places: emptyPlaceMaps(),
            years: new Set(),
            entity_nif: entity.nif,
            supplier_nif: supplier.nif,
            entity_name: entity.name,
            supplier_name: supplier.name,
        }
        group.ids.push(doc.id)
        addPlace(group.places, doc)
        if (year) group.years.add(year)
        state.invalidNifs.set(key, group)
    }
    checkNif(entity.nif, 'entity', entity.name)
    for (const nif of doc.awardedNifs || []) checkNif(nif, 'supplier', supplier.name)

    if (!supplier.nif) {
        const key = `${entity.nif || entity.key}:${year || 'na'}`
        const group = state.missingSupplier.get(key) || {
            entity_nif: entity.nif,
            entity_name: entity.name,
            year,
            ids: [],
            places: emptyPlaceMaps(),
            value: 0,
        }
        group.ids.push(doc.id)
        group.value += doc.value
        addPlace(group.places, doc)
        state.missingSupplier.set(key, group)
    }

    if (doc.value < 0 || doc.value === 0 || doc.value >= ABSURD_VALUE_EUR) {
        const subtype = doc.value < 0 ? 'valor_negativo' : (doc.value === 0 ? 'valor_zero' : 'valor_extremo')
        state.absurd.push({
            id: `dados:${subtype}:${doc.id}`,
            type: 'dados',
            subtype,
            year,
            entity_nif: entity.nif,
            supplier_nif: supplier.nif,
            entity_name: entity.name,
            supplier_name: supplier.name,
            district: doc.district,
            municipality: doc.municipality,
            value: money(doc.value),
            contract_ids: [doc.id],
            n_contracts: 1,
            score: scoreDados(subtype, 1),
            flags: [],
        })
    }
}

function emitConcentration(bucket, { window, year, minShare, minValue, minContracts, builtAt }) {
    if (bucket.value < minValue || bucket.count < minContracts) return []
    const ranked = [...bucket.suppliers.values()].sort((a, b) => b.value - a.value || b.count - a.count)
    const out = []
    ranked.forEach((supplier, index) => {
        const share = bucket.value ? supplier.value / bucket.value : 0
        if (share < minShare || supplier.count < 2) return
        const ajusteShare = supplier.count ? supplier.ajuste_count / supplier.count : 0
        const signal = {
            id: `concentracao:${window}:${bucket.entity_nif}:${supplier.nif || 'sem-nif'}:${year}`,
            type: 'concentracao',
            subtype: window,
            window,
            year,
            entity_nif: bucket.entity_nif,
            supplier_nif: supplier.nif,
            entity_name: bucket.entity_name,
            supplier_name: supplier.name,
            share: Math.round(share * 10000) / 10000,
            rank: index + 1,
            n_contracts: supplier.count,
            entity_contracts: bucket.count,
            entity_value: money(bucket.value),
            value: money(supplier.value),
            ajuste_direto_share: Math.round(ajusteShare * 10000) / 10000,
            contract_ids: supplier.ids,
            flags: [],
            score: scoreConcentracao({ share, ajusteShare, value: supplier.value }),
            built_at: builtAt,
            ...placeOf(bucket.places),
        }
        signal.explanation = explainConcentracao(signal)
        out.push(signalDoc(signal))
    })
    return out
}

function mergeYearBuckets(buckets, year) {
    const merged = new Map()
    for (const yearMap of buckets) {
        if (!yearMap) continue
        for (const bucket of yearMap.values()) {
            const current = merged.get(bucket.entity_nif) || {
                entity_nif: bucket.entity_nif,
                entity_name: bucket.entity_name,
                year,
                value: 0,
                count: 0,
                ajuste_count: 0,
                ajuste_value: 0,
                places: emptyPlaceMaps(),
                suppliers: new Map(),
            }
            current.value += bucket.value
            current.count += bucket.count
            current.ajuste_count += bucket.ajuste_count
            current.ajuste_value += bucket.ajuste_value
            for (const [k, v] of bucket.places.districts) current.places.districts.set(k, (current.places.districts.get(k) || 0) + v)
            for (const [k, v] of bucket.places.municipalities) current.places.municipalities.set(k, (current.places.municipalities.get(k) || 0) + v)
            for (const supplier of bucket.suppliers.values()) {
                const key = supplier.nif || `sem-nif:${supplier.name || 'desconhecido'}`
                const row = current.suppliers.get(key) || {
                    nif: supplier.nif,
                    name: supplier.name,
                    value: 0,
                    count: 0,
                    ajuste_count: 0,
                    ids: [],
                }
                row.value += supplier.value
                row.count += supplier.count
                row.ajuste_count += supplier.ajuste_count
                row.ids.push(...supplier.ids)
                current.suppliers.set(key, row)
            }
            merged.set(bucket.entity_nif, current)
        }
    }
    return merged
}

function meanStd(values) {
    if (!values.length) return { mean: 0, std: 0 }
    const mean = values.reduce((s, n) => s + n, 0) / values.length
    const variance = values.reduce((s, n) => s + (n - mean) ** 2, 0) / values.length
    return { mean, std: Math.sqrt(variance) }
}

function emitPicos(state, builtAt) {
    const elections = electionMonths()
    const out = []
    for (const bucket of state.months.values()) {
        const months = [...bucket.series.values()].sort((a, b) => a.month.localeCompare(b.month))
        if (months.length < PICOS_MIN_MONTHS) continue
        const counts = months.map(row => row.count)
        const values = months.map(row => row.value)
        const countStats = meanStd(counts)
        const valueStats = meanStd(values)
        for (const row of months) {
            if (row.count < PICOS_MIN_MONTH_CONTRACTS && row.value < PICOS_MIN_MONTH_VALUE) continue
            const zCount = countStats.std ? (row.count - countStats.mean) / countStats.std : 0
            const zValue = valueStats.std ? (row.value - valueStats.mean) / valueStats.std : 0
            const z = Math.max(zCount, zValue)
            if (z < PICOS_MIN_Z) continue
            const december = row.month.endsWith('-12')
            const election = elections.has(row.month)
            const year = Number.parseInt(row.month.slice(0, 4), 10)
            const signal = {
                id: `picos:${bucket.entity_nif}:${row.month}`,
                type: 'picos',
                subtype: election ? 'pre_eleicao' : (december ? 'dezembro' : 'zscore'),
                year,
                month: row.month,
                entity_nif: bucket.entity_nif,
                supplier_nif: null,
                entity_name: bucket.entity_name,
                value: money(row.value),
                count: row.count,
                z_value: Math.round(zValue * 100) / 100,
                z_count: Math.round(zCount * 100) / 100,
                baseline_months: months.length,
                december,
                election,
                contract_ids: row.ids,
                n_contracts: row.ids.length,
                flags: [],
                score: scorePico({ z, december, election }),
                built_at: builtAt,
                ...placeOf(bucket.places),
            }
            signal.explanation = explainPico(signal)
            out.push(signalDoc(signal))
        }
    }
    return out
}

async function emitDuplicates(Model, years, builtAt, logger) {
    const out = []
    for (const year of years) {
        const range = yearDateRange(year)
        const cursor = Model.aggregate([
            { $match: { date: range } },
            {
                $group: {
                    _id: {
                        entity: { $arrayElemAt: [{ $ifNull: ['$contractingNifs', []] }, 0] },
                        supplier: { $arrayElemAt: [{ $ifNull: ['$awardedNifs', []] }, 0] },
                        value: { $ifNull: ['$value', 0] },
                        date: '$date',
                        description: { $ifNull: ['$description', ''] },
                    },
                    ids: { $push: '$id' },
                    n: { $sum: 1 },
                    district: { $first: '$district' },
                    municipality: { $first: '$municipality' },
                    entityLabel: { $first: '$contractingEntity' },
                    supplierLabel: { $first: '$awarded' },
                },
            },
            { $match: { n: { $gt: 1 } } },
        ], { allowDiskUse: true })

        for await (const row of cursor) {
            const entity = partyFromDoc({
                contractingEntity: row.entityLabel,
                contractingNifs: row._id.entity ? [row._id.entity] : [],
            }, 'entity')
            const supplier = partyFromDoc({
                awarded: row.supplierLabel,
                awardedNifs: row._id.supplier ? [row._id.supplier] : [],
            }, 'supplier')
            const ids = [...new Set(row.ids)].sort()
            const signal = {
                id: `dados:duplicado:${year}:${ids[0]}`,
                type: 'dados',
                subtype: 'duplicado',
                year,
                entity_nif: entity.nif,
                supplier_nif: supplier.nif,
                entity_name: entity.name,
                supplier_name: supplier.name,
                district: row.district || null,
                municipality: row.municipality || null,
                value: money(row._id.value),
                date: row._id.date,
                contract_ids: ids,
                n_contracts: ids.length,
                flags: [],
                score: scoreDados('duplicado', ids.length),
                built_at: builtAt,
            }
            signal.explanation = explainDados(signal)
            out.push(signalDoc(signal))
        }
        logger?.info({ year, duplicates: out.length }, 'Duplicate scan year')
        await yieldToEventLoop()
    }
    return out
}

async function writeSignals(docs, batchSize) {
    if (!docs.length) return 0
    const coll = db().collection(SINAIS)
    let written = 0
    for (let i = 0; i < docs.length; i += batchSize) {
        const slice = docs.slice(i, i + batchSize)
        await coll.insertMany(slice, { ordered: false })
        written += slice.length
        await yieldToEventLoop()
    }
    return written
}

export async function precomputeSignals(logger, {
    Model = Contract,
    years = null,
    batchSize = PRECOMPUTE_BATCH_SIZE,
    backfillFields = true,
} = {}) {
    const started = Date.now()
    const builtAt = new Date()
    try {
        await ensureSignalIndexes(db().collection(SINAIS), logger)
        await db().collection(SINAIS).deleteMany({})
        if (backfillFields) await backfillSignalFields(logger, { Model, batchSize })

        const currentYear = new Date().getFullYear()
        const yearList = years || []
        if (!yearList.length) {
            for (let year = FIRST_YEAR; year <= currentYear; year++) yearList.push(year)
        }

        const state = createDetectors()
        const writtenByType = { fracionamento: 0, concentracao: 0, picos: 0, dados: 0 }

        for (const year of yearList) {
            logger?.info({ year }, 'Signal precompute year')
            for await (const raw of iterateYear(year, Model, batchSize)) {
                const doc = normalizeDoc(raw)
                state.counts.scanned += 1
                considerFracionamento(state, doc, builtAt)
                addConcentration(state, doc)
                addMonth(state, doc)
                addDados(state, doc)
                if (state.counts.scanned % batchSize === 0) await yieldToEventLoop()
            }

            const yearMap = state.yearConc.get(year)
            const yearSignals = []
            if (yearMap) {
                for (const bucket of yearMap.values()) {
                    yearSignals.push(...emitConcentration(bucket, {
                        window: 'year',
                        year,
                        minShare: CONCENTRACAO_YEAR_MIN_SHARE,
                        minValue: CONCENTRACAO_YEAR_MIN_VALUE,
                        minContracts: CONCENTRACAO_YEAR_MIN_CONTRACTS,
                        builtAt,
                    }))
                }
            }
            state.yearHistory.push({ year, map: yearMap || new Map() })
            if (state.yearHistory.length > 3) state.yearHistory.shift()
            if (state.yearHistory.length === 3) {
                const merged = mergeYearBuckets(state.yearHistory.map(item => item.map), year)
                for (const bucket of merged.values()) {
                    yearSignals.push(...emitConcentration(bucket, {
                        window: '3y',
                        year,
                        minShare: CONCENTRACAO_3Y_MIN_SHARE,
                        minValue: CONCENTRACAO_3Y_MIN_VALUE,
                        minContracts: CONCENTRACAO_3Y_MIN_CONTRACTS,
                        builtAt,
                    }))
                }
            }
            writtenByType.concentracao += await writeSignals(yearSignals, batchSize)
            logger?.info({ year, scanned: state.counts.scanned, concentracao: yearSignals.length }, 'Signal year concentration written')
            await yieldToEventLoop()
        }

        const fracSignals = []
        for (const signal of state.fracBest.values()) {
            signal.explanation = explainFracionamento(signal)
            fracSignals.push(signalDoc(signal))
        }
        for (const group of state.near.values()) {
            const signal = {
                id: `fracionamento:perto:${group.family}:${group.kind}:${group.threshold}:${group.entity_nif}:${group.supplier_nif}:${group.year}`,
                type: 'fracionamento',
                subtype: 'perto_limiar',
                family: group.family,
                kind: group.kind,
                year: group.year,
                entity_nif: group.entity_nif,
                supplier_nif: group.supplier_nif,
                entity_name: group.entity_name,
                supplier_name: group.supplier_name,
                threshold: group.threshold,
                value: money(group.value),
                flags: [...group.flags],
                contract_ids: group.ids,
                n_contracts: group.ids.length,
                score: scorePertoLimiar({ value: group.closest, threshold: group.threshold }),
                built_at: builtAt,
                ...placeOf(group.places),
            }
            signal.explanation = explainPertoLimiar(signal)
            fracSignals.push(signalDoc(signal))
        }
        writtenByType.fracionamento += await writeSignals(fracSignals, batchSize)
        logger?.info({ fracionamento: fracSignals.length }, 'Fracionamento signals written')

        const picoSignals = emitPicos(state, builtAt)
        writtenByType.picos += await writeSignals(picoSignals, batchSize)

        const dadosSignals = []
        for (const group of state.invalidNifs.values()) {
            const yearsSeen = [...group.years].sort()
            const signal = {
                id: `dados:nif_invalido:${group.side}:${group.nif}`,
                type: 'dados',
                subtype: 'nif_invalido',
                year: yearsSeen[yearsSeen.length - 1] || null,
                nif_invalido: group.nif,
                entity_nif: group.side === 'entity' ? group.nif : group.entity_nif,
                supplier_nif: group.side === 'supplier' ? group.nif : group.supplier_nif,
                entity_name: group.entity_name,
                supplier_name: group.supplier_name,
                contract_ids: group.ids,
                n_contracts: group.ids.length,
                flags: [],
                score: scoreDados('nif_invalido', group.ids.length),
                built_at: builtAt,
                ...placeOf(group.places),
            }
            signal.explanation = explainDados(signal)
            dadosSignals.push(signalDoc(signal))
        }
        for (const group of state.missingSupplier.values()) {
            const signal = {
                id: `dados:fornecedor_sem_nif:${group.entity_nif || 'sem-nif'}:${group.year || 'na'}`,
                type: 'dados',
                subtype: 'fornecedor_sem_nif',
                year: group.year,
                entity_nif: group.entity_nif,
                supplier_nif: null,
                entity_name: group.entity_name,
                value: money(group.value),
                contract_ids: group.ids,
                n_contracts: group.ids.length,
                flags: [],
                score: scoreDados('fornecedor_sem_nif', group.ids.length),
                built_at: builtAt,
                ...placeOf(group.places),
            }
            signal.explanation = explainDados(signal)
            dadosSignals.push(signalDoc(signal))
        }
        for (const signal of state.absurd) {
            signal.explanation = explainDados(signal)
            signal.built_at = builtAt
            dadosSignals.push(signalDoc(signal))
        }
        const duplicates = await emitDuplicates(Model, yearList, builtAt, logger)
        dadosSignals.push(...duplicates)
        writtenByType.dados += await writeSignals(dadosSignals, batchSize)

        const counts = {
            fracionamento: await db().collection(SINAIS).countDocuments({ type: 'fracionamento' }),
            concentracao: await db().collection(SINAIS).countDocuments({ type: 'concentracao' }),
            picos: await db().collection(SINAIS).countDocuments({ type: 'picos' }),
            dados: await db().collection(SINAIS).countDocuments({ type: 'dados' }),
        }
        const total = Object.values(counts).reduce((s, n) => s + n, 0)
        await db().collection(SINAIS_META).replaceOne(
            { _id: 'base' },
            {
                _id: 'base',
                scanned: state.counts.scanned,
                years: yearList,
                counts,
                total,
                built_at: builtAt,
                duration_ms: Date.now() - started,
                method: SIGNALS_METHOD,
            },
            { upsert: true }
        )
        await markSignalsDone()
        logger?.info({ scanned: state.counts.scanned, counts, duration_ms: Date.now() - started }, 'Signal precompute complete')
        return {
            scanned: state.counts.scanned,
            years: yearList,
            counts,
            total,
            duration_ms: Date.now() - started,
        }
    } catch (err) {
        await markSignalsError(err.message)
        throw err
    }
}
