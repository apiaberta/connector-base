import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import Fastify from 'fastify'
import mongoose from 'mongoose'
import { Contract } from '../src/models/contract.js'
import { aggregationRoutes } from '../src/aggregationRoutes.js'
import { getDistricts, getOverview, getRankings, getTimeline } from '../src/aggregations.js'
import { precomputeAggregates } from '../src/precomputeAggregates.js'
import { overviewPipeline } from '../src/aggregations.js'
import { parseAggregationFilters } from '../src/aggregationFilters.js'
import { startMemoryMongo, stopMemoryMongo } from './mongoMemory.js'

const FIXTURES = [
    {
        id: '1',
        description: 'RX portátil',
        contractingEntity: '508142156 - Unidade Local de Saúde de Gaia/Espinho, EPE',
        awarded: '506187071 - MED X-RAY SISTEMAS MEDICOS, LDA',
        contractingNifs: ['508142156'],
        awardedNifs: ['506187071'],
        value: 13460,
        date: '2026-12-28',
        type: 'Ajuste Direto Regime Geral',
        local: 'Portugal, Porto, Vila Nova de Gaia',
        district: 'Porto',
        municipality: 'Vila Nova de Gaia',
    },
    {
        id: '2',
        description: 'Fardamento',
        contractingEntity: '508169321 - Freguesia de Loulé (São Clemente)',
        awarded: '508880122 - CMN SPORT SOC UNIPESSOAL LDA',
        contractingNifs: ['508169321'],
        awardedNifs: ['508880122'],
        value: 4069.65,
        date: '2026-12-28',
        type: 'Ajuste Direto Regime Geral',
        local: 'Portugal, Faro, Loulé',
        district: 'Faro',
        municipality: 'Loulé',
    },
    {
        id: '3',
        description: 'Orquestra',
        contractingEntity: '503941565 - Promotorres, E. M.',
        awarded: '506734579 - Sons em Trânsito - Espectáculos Culturais, Lda.',
        contractingNifs: ['503941565'],
        awardedNifs: ['506734579'],
        value: 8000,
        date: '2024-12-31',
        type: 'Ajuste Direto Regime Geral',
        local: 'Portugal, Lisboa, Torres Vedras',
        district: 'Lisboa',
        municipality: 'Torres Vedras',
    },
    {
        id: '4',
        description: 'Planos florestais',
        contractingEntity: '510342647 - Instituto da Conservação da Natureza e das Florestas, I. P.',
        awarded: '508947642 - GEOXXI, LDA',
        contractingNifs: ['510342647'],
        awardedNifs: ['508947642'],
        value: 5385,
        date: '2024-12-31',
        type: 'Concurso público',
        local: 'Portugal, Lisboa, Oeiras',
        district: 'Lisboa',
        municipality: 'Oeiras',
    },
    {
        id: '5',
        description: 'Salas',
        contractingEntity: '512012814 - Município de Ponta Delgada',
        awarded: '512059420 - Coliseu Micaelense',
        contractingNifs: ['512012814'],
        awardedNifs: ['512059420'],
        value: 44000,
        date: '2026-12-28',
        type: 'Ajuste Direto Regime Geral',
        local: 'Portugal, Região Autónoma dos Açores, Ponta Delgada',
        district: 'Açores',
        municipality: 'Ponta Delgada',
    },
]

function winningStage(plan) {
    return JSON.stringify(plan)
}

describe('aggregations on in-memory MongoDB', () => {
    before(async () => {
        await startMemoryMongo()
        await Contract.deleteMany({})
        await Contract.insertMany(FIXTURES)
        await Contract.syncIndexes()
    })

    it('refuses to treat a production URI as a test database', async () => {
        const { assertSafeTestMongoUri } = await import('./mongoMemory.js')
        assert.throws(() => assertSafeTestMongoUri('mongodb://mongo.apiaberta.pt:27017/apiaberta-base'), /production|local/)
    })

    it('computes overview totals from the fixture universe', async () => {
        const overview = await getOverview({ year: 2026 })
        assert.equal(overview.total_contracts, 3)
        assert.equal(overview.total_value, 13460 + 4069.65 + 44000)
        assert.equal(overview.distinct_entities, 3)
        assert.equal(overview.distinct_suppliers, 3)
        assert.equal(overview.ajuste_direto.count, 3)
        assert.equal(overview.coverage.complete, true)
        assert.equal(overview.coverage.source, 'live')
        assert.ok(overview.last_sync === null || overview.last_sync)
    })

    it('filters overview by district, municipality, type and NIF', async () => {
        const lisboa = await getOverview({ district: 'Lisboa' })
        assert.equal(lisboa.total_contracts, 2)
        const oeiras = await getOverview({ municipality: 'Oeiras' })
        assert.equal(oeiras.total_contracts, 1)
        const concurso = await getOverview({ type: 'Concurso público' })
        assert.equal(concurso.total_contracts, 1)
        const entity = await getOverview({ entity_nif: '508142156' })
        assert.equal(entity.total_contracts, 1)
        const supplier = await getOverview({ supplier_nif: '506187071' })
        assert.equal(supplier.total_value, 13460)
        const acores = await getOverview({ district: 'Açores' })
        assert.equal(acores.total_contracts, 1)
    })

    it('builds month and day timelines', async () => {
        const month = await getTimeline({ year: 2026, granularity: 'month' })
        assert.equal(month.granularity, 'month')
        assert.equal(month.data.length, 1)
        assert.equal(month.data[0].period, '2026-12')
        assert.equal(month.data[0].count, 3)
        const day = await getTimeline({ year: 2026, granularity: 'day' })
        assert.equal(day.data[0].period, '2026-12-28')
        assert.equal(day.data[0].count, 3)
    })

    it('ranks entities and suppliers by value and count', async () => {
        const entities = await getRankings({ year: 2026, by: 'entity', limit: 2 })
        assert.equal(entities.by, 'entity')
        assert.equal(entities.by_value[0].nif, '512012814')
        assert.equal(entities.by_value[0].value, 44000)
        assert.ok(entities.by_count.length <= 2)
        const suppliers = await getRankings({ by: 'supplier', limit: 10 })
        assert.ok(suppliers.by_value[0].nif)
        assert.ok(suppliers.by_value[0].name)
    })

    it('aggregates districts and municipalities', async () => {
        const districts = await getDistricts({ year: 2026 })
        const names = districts.data.map(row => row.district).sort()
        assert.deepEqual(names, ['Açores', 'Faro', 'Porto'])
        const municipalities = await getDistricts({ year: 2024, level: 'municipality' })
        assert.equal(municipalities.level, 'municipality')
        assert.ok(municipalities.data.some(row => row.municipality === 'Oeiras'))
    })

    it('precompute matches live totals and is then served as source=precomputed', async () => {
        const live = await getOverview({ year: 2026 })
        await precomputeAggregates(null, { years: [2024, 2026], backfillPlaces: true })
        const stored = await getOverview({ year: 2026 })
        assert.equal(stored.coverage.source, 'precomputed')
        assert.equal(stored.total_contracts, live.total_contracts)
        assert.equal(stored.total_value, live.total_value)
        assert.equal(stored.distinct_entities, live.distinct_entities)
        const timeline = await getTimeline({ year: 2026, granularity: 'month' })
        assert.equal(timeline.coverage.source, 'precomputed')
        const rankings = await getRankings({ year: 2026, by: 'entity', limit: 5 })
        assert.equal(rankings.coverage.source, 'precomputed')
        const districts = await getDistricts({ year: 2026 })
        assert.equal(districts.coverage.source, 'precomputed')
    })

    it('uses an index for year and district matches', async () => {
        const yearPlan = await Contract.aggregate(
            overviewPipeline(parseAggregationFilters({ year: 2026 }))
        ).explain('executionStats')
        const yearText = winningStage(yearPlan)
        assert.match(yearText, /IXSCAN|EXPRESS_IXSCAN|IDHACK|DISTINCT_SCAN/)
        assert.doesNotMatch(yearText, /COLLSCAN/)

        const districtPlan = await mongoose.connection.db.collection('contracts')
            .find({ district: 'Lisboa', date: { $gte: '2024-01-01', $lte: '2024-12-31' } })
            .explain('executionStats')
        const districtText = winningStage(districtPlan)
        assert.match(districtText, /IXSCAN|EXPRESS_IXSCAN/)
        assert.doesNotMatch(districtText, /"stage":"COLLSCAN"/)
    })

    after(async () => {
        await stopMemoryMongo()
    })
})

describe('aggregation routes', () => {
    before(async () => {
        if (mongoose.connection.readyState !== 1) {
            await startMemoryMongo()
            await Contract.deleteMany({})
            await Contract.insertMany(FIXTURES)
        }
    })

    it('exposes the four read-only endpoints and rejects bad input', async () => {
        const app = Fastify({ logger: false })
        await app.register(aggregationRoutes, { prefix: '/base' })
        await app.ready()

        const overview = await app.inject({ method: 'GET', url: '/base/aggregations/overview?year=2026' })
        assert.equal(overview.statusCode, 200)
        assert.equal(overview.json().total_contracts, 3)
        assert.equal(overview.json().coverage.filters.year, 2026)

        const timeline = await app.inject({ method: 'GET', url: '/base/aggregations/timeline?granularity=day&year=2026' })
        assert.equal(timeline.statusCode, 200)
        assert.equal(timeline.json().granularity, 'day')

        const rankings = await app.inject({ method: 'GET', url: '/base/aggregations/rankings?by=supplier&limit=3' })
        assert.equal(rankings.statusCode, 200)
        assert.equal(rankings.json().by, 'supplier')

        const districts = await app.inject({ method: 'GET', url: '/base/aggregations/districts?level=municipality&year=2024' })
        assert.equal(districts.statusCode, 200)

        const bad = await app.inject({ method: 'GET', url: '/base/aggregations/overview?entity_nif=abc' })
        assert.equal(bad.statusCode, 400)

        const badGranularity = await app.inject({ method: 'GET', url: '/base/aggregations/timeline?granularity=week' })
        assert.equal(badGranularity.statusCode, 400)

        await app.close()
    })

    after(async () => {
        await stopMemoryMongo()
    })
})
