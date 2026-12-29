import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import Fastify from 'fastify'
import mongoose from 'mongoose'
import { Contract } from '../src/models/contract.js'
import { signalRoutes } from '../src/signalRoutes.js'
import { getSignal, listSignals, officialContractPageUrl } from '../src/signals.js'
import { precomputeSignals } from '../src/precomputeSignals.js'
import {
    applicableThreshold,
    classifyContractKind,
    isNearThreshold,
} from '../src/ccpThresholds.js'
import { startMemoryMongo, stopMemoryMongo } from './mongoMemory.js'

function contract(partial) {
    return {
        contractingNifs: partial.contractingNifs,
        awardedNifs: partial.awardedNifs,
        local: partial.local || 'Portugal, Lisboa, Oeiras',
        district: partial.district || 'Lisboa',
        municipality: partial.municipality || 'Oeiras',
        contractType: partial.contractType || 'Aquisição de serviços',
        description: partial.description || 'Serviço',
        ...partial,
    }
}

const ENTITY = '508142156'
const SUPPLIER = '506187071'
const OTHER = '508947642'

const FIXTURES = [
    contract({
        id: 'f1',
        contractingEntity: `${ENTITY} - Entidade Teste`,
        awarded: `${SUPPLIER} - Fornecedor Teste`,
        contractingNifs: [ENTITY],
        awardedNifs: [SUPPLIER],
        value: 12000,
        date: '2025-03-01',
        type: 'Ajuste Direto Regime Geral',
    }),
    contract({
        id: 'f2',
        contractingEntity: `${ENTITY} - Entidade Teste`,
        awarded: `${SUPPLIER} - Fornecedor Teste`,
        contractingNifs: [ENTITY],
        awardedNifs: [SUPPLIER],
        value: 11000,
        date: '2025-08-01',
        type: 'Ajuste Direto Regime Geral',
    }),
    contract({
        id: 'n1',
        contractingEntity: `${ENTITY} - Entidade Teste`,
        awarded: `${OTHER} - Outro Fornecedor`,
        contractingNifs: [ENTITY],
        awardedNifs: [OTHER],
        value: 19500,
        date: '2025-04-10',
        type: 'Ajuste Direto Regime Geral',
        description: 'Perto do limiar',
    }),
    ...Array.from({ length: 5 }, (_, i) => contract({
        id: `c${i + 1}`,
        contractingEntity: '510342647 - Instituto Concentrado',
        awarded: i < 4 ? '508880122 - Fornecedor Dominante' : '512059420 - Fornecedor Residual',
        contractingNifs: ['510342647'],
        awardedNifs: i < 4 ? ['508880122'] : ['512059420'],
        value: i < 4 ? 20000 : 5000,
        date: `2025-0${i + 1}-15`,
        type: i < 3 ? 'Ajuste Direto Regime Geral' : 'Concurso público',
        description: `Lote ${i + 1}`,
        district: 'Faro',
        municipality: 'Loulé',
        local: 'Portugal, Faro, Loulé',
    })),
    contract({
        id: 'd-invalid',
        contractingEntity: '508142157 - NIF inválido',
        awarded: `${SUPPLIER} - Fornecedor Teste`,
        contractingNifs: ['508142157'],
        awardedNifs: [SUPPLIER],
        value: 1000,
        date: '2025-05-01',
        type: 'Concurso público',
        description: 'NIF inválido',
    }),
    contract({
        id: 'd-missing',
        contractingEntity: `${ENTITY} - Entidade Teste`,
        awarded: 'Fornecedor estrangeiro sem NIF',
        contractingNifs: [ENTITY],
        awardedNifs: [],
        value: 800,
        date: '2025-05-02',
        type: 'Concurso público',
        description: 'Sem NIF de fornecedor',
    }),
    contract({
        id: 'd-dup-a',
        contractingEntity: '503941565 - Promotorres',
        awarded: '506734579 - Sons',
        contractingNifs: ['503941565'],
        awardedNifs: ['506734579'],
        value: 8000,
        date: '2025-06-01',
        type: 'Ajuste Direto Regime Geral',
        description: 'Orquestra duplicada',
    }),
    contract({
        id: 'd-dup-b',
        contractingEntity: '503941565 - Promotorres',
        awarded: '506734579 - Sons',
        contractingNifs: ['503941565'],
        awardedNifs: ['506734579'],
        value: 8000,
        date: '2025-06-01',
        type: 'Ajuste Direto Regime Geral',
        description: 'Orquestra duplicada',
    }),
    contract({
        id: 'd-neg',
        contractingEntity: `${ENTITY} - Entidade Teste`,
        awarded: `${SUPPLIER} - Fornecedor Teste`,
        contractingNifs: [ENTITY],
        awardedNifs: [SUPPLIER],
        value: -1500,
        date: '2025-07-01',
        type: 'Concurso público',
        description: 'Valor negativo',
    }),
    contract({
        id: 'w1',
        contractingEntity: `${ENTITY} - Entidade Teste`,
        awarded: `${SUPPLIER} - Fornecedor Teste`,
        contractingNifs: [ENTITY],
        awardedNifs: [SUPPLIER],
        value: 25000,
        date: '2025-09-01',
        type: 'Ajuste Direto Regime Geral',
        contractType: 'Empreitadas de obras públicas',
        description: 'Obra abaixo do limiar de empreitada',
    }),
    contract({
        id: 'u1',
        contractingEntity: '512012814 - Município Pico',
        awarded: `${OTHER} - Outro Fornecedor`,
        contractingNifs: ['512012814'],
        awardedNifs: [OTHER],
        value: 1000,
        date: '2025-01-10',
        type: 'Concurso público',
        contractType: '',
        cpv: '',
        description: 'Tipo desconhecido',
        district: 'Açores',
        municipality: 'Ponta Delgada',
        local: 'Portugal, Região Autónoma dos Açores, Ponta Delgada',
    }),
]

for (let month = 1; month <= 12; month++) {
    const mm = String(month).padStart(2, '0')
    const spike = month === 12
    const copies = spike ? 8 : 1
    for (let i = 0; i < copies; i++) {
        FIXTURES.push(contract({
            id: `p-${mm}-${i}`,
            contractingEntity: '512012814 - Município Pico',
            awarded: `${OTHER} - Outro Fornecedor`,
            contractingNifs: ['512012814'],
            awardedNifs: [OTHER],
            value: spike ? 20000 : 1000,
            date: `2024-${mm}-10`,
            type: 'Concurso público',
            description: `Mês ${mm}`,
            district: 'Açores',
            municipality: 'Ponta Delgada',
            local: 'Portugal, Região Autónoma dos Açores, Ponta Delgada',
        }))
    }
}

describe('CCP thresholds and contract kind', () => {
    it('uses goods/services ceilings before and after DL 177/2026', () => {
        assert.equal(applicableThreshold({ date: '2026-09-30', family: 'ajuste_direto', kind: 'goods_services' }), 20000)
        assert.equal(applicableThreshold({ date: '2026-10-01', family: 'ajuste_direto', kind: 'goods_services' }), 75000)
        assert.equal(applicableThreshold({ date: '2025-01-01', family: 'consulta_previa', kind: 'works' }), 150000)
        assert.equal(applicableThreshold({ date: '2026-10-01', family: 'consulta_previa', kind: 'works' }), 1000000)
    })

    it('flags unknown contract type and uses CPV 45 as works fallback', () => {
        assert.deepEqual(classifyContractKind({}).flags, ['tipo_contrato_desconhecido'])
        assert.equal(classifyContractKind({ cpv: 'cpvID=45212410-3|cpvdescricao=Obras' }).kind, 'works')
        assert.equal(classifyContractKind({ contractType: 'Empreitadas de obras públicas' }).kind, 'works')
        assert.equal(isNearThreshold(19500, 20000), true)
        assert.equal(isNearThreshold(18000, 20000), false)
    })
})

describe('risk signals on in-memory MongoDB', () => {
    before(async () => {
        await startMemoryMongo()
        await Contract.deleteMany({})
        await Contract.insertMany(FIXTURES)
        await Contract.syncIndexes()
        await precomputeSignals(null, { years: [2024, 2025], backfillFields: true })
    })

    it('refuses to treat a production URI as a test database', async () => {
        const { assertSafeTestMongoUri } = await import('./mongoMemory.js')
        assert.throws(() => assertSafeTestMongoUri('mongodb://mongo.apiaberta.pt:27017/apiaberta-base'), /production|local/)
    })

    it('detects fracionamento, near-threshold, concentration, peaks and data anomalies', async () => {
        const all = await listSignals({ limit: 100 })
        assert.equal(all.source, 'precomputed')
        assert.ok(all.method?.disclaimer)
        assert.match(all.method.disclaimer, /Sinais a verificar/)
        const types = new Set(all.data.map(row => row.type))
        assert.ok(types.has('fracionamento'))
        assert.ok(types.has('concentracao'))
        assert.ok(types.has('picos'))
        assert.ok(types.has('dados'))

        const frac = await listSignals({ type: 'fracionamento', year: 2025, entity_nif: ENTITY, supplier_nif: SUPPLIER })
        const split = frac.data.find(row => row.subtype === 'soma_acima_limiar')
        assert.ok(split)
        assert.ok(split.n_contracts >= 2)
        assert.equal(split.kind, 'goods_services')
        assert.match(split.explanation, /Sinal a verificar/)
        assert.match(split.explanation, /Não é uma acusação/)
        assert.equal(split.contract_ids, undefined)

        const nearList = await listSignals({ type: 'fracionamento', year: 2025, entity_nif: ENTITY, supplier_nif: OTHER })
        const near = nearList.data.find(row => row.subtype === 'perto_limiar')
        assert.ok(near)

        const conc = await listSignals({ type: 'concentracao', year: 2025, entity_nif: '510342647', district: 'Faro' })
        assert.ok(conc.data.length >= 1)
        assert.ok(conc.data[0].share >= 0.5)
        assert.equal(conc.data[0].rank, 1)
        assert.ok(conc.data[0].ajuste_direto_share >= 0)

        const picos = await listSignals({ type: 'picos', year: 2024, entity_nif: '512012814' })
        assert.ok(picos.data.some(row => row.month === '2024-12'))

        const dados = await listSignals({ type: 'dados', min_score: 40, limit: 100 })
        const subtypes = new Set(dados.data.map(row => row.subtype))
        assert.ok(subtypes.has('nif_invalido'))
        assert.ok(subtypes.has('fornecedor_sem_nif'))
        assert.ok(subtypes.has('duplicado'))
        assert.ok(subtypes.has('valor_negativo'))
    })

    it('returns the full contract id list and official BASE links', async () => {
        const frac = await listSignals({ type: 'fracionamento', year: 2025, entity_nif: ENTITY, supplier_nif: SUPPLIER })
        const split = frac.data.find(row => row.subtype === 'soma_acima_limiar')
        const detail = await getSignal(split.id)
        assert.ok(detail.contract_ids.includes('f1'))
        assert.ok(detail.contract_ids.includes('f2'))
        assert.equal(detail.contratos[0].url, officialContractPageUrl(detail.contratos[0].id))
        assert.match(detail.contratos[0].url, /base\.gov\.pt\/Base4\/pt\/detalhe\/\?type=contratos&id=/)
        assert.ok(detail.last_sync === null || detail.last_sync)
        assert.ok(detail.method)
    })

    it('filters by municipality and min_score and paginates', async () => {
        const page = await listSignals({ municipality: 'Loulé', page: 1, limit: 1 })
        assert.equal(page.limit, 1)
        assert.ok(page.total >= 1)
        const high = await listSignals({ min_score: 90, limit: 100 })
        assert.ok(high.data.every(row => row.score >= 90))
    })

    after(async () => {
        await stopMemoryMongo()
    })
})

describe('signal routes', () => {
    before(async () => {
        if (mongoose.connection.readyState !== 1) {
            await startMemoryMongo()
            await Contract.deleteMany({})
            await Contract.insertMany(FIXTURES)
            await precomputeSignals(null, { years: [2024, 2025], backfillFields: true })
        }
    })

    it('exposes list and detail and rejects bad input', async () => {
        const app = Fastify({ logger: false })
        await app.register(signalRoutes, { prefix: '/base' })
        await app.ready()

        const list = await app.inject({ method: 'GET', url: '/base/sinais?type=dados&limit=5' })
        assert.equal(list.statusCode, 200)
        assert.ok(list.json().method)
        assert.ok(Array.isArray(list.json().data))

        const first = list.json().data[0]
        const detail = await app.inject({ method: 'GET', url: `/base/sinais/${encodeURIComponent(first.id)}` })
        assert.equal(detail.statusCode, 200)
        assert.ok(Array.isArray(detail.json().contract_ids))
        assert.ok(detail.json().contratos[0].url.includes('base.gov.pt'))

        const badType = await app.inject({ method: 'GET', url: '/base/sinais?type=fraude' })
        assert.equal(badType.statusCode, 400)
        const badNif = await app.inject({ method: 'GET', url: '/base/sinais?entity_nif=abc' })
        assert.equal(badNif.statusCode, 400)
        const missing = await app.inject({ method: 'GET', url: '/base/sinais/nao-existe' })
        assert.equal(missing.statusCode, 404)

        await app.close()
    })

    after(async () => {
        await stopMemoryMongo()
    })
})
