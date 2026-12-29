import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    buildAggregationMatch,
    canUsePrecompute,
    parseAggregationFilters,
    sliceKey,
} from '../src/aggregationFilters.js'

describe('parseAggregationFilters', () => {
    it('accepts year, date range, place, type and NIFs', () => {
        const filters = parseAggregationFilters({
            year: '2026',
            from: '2026-01-01',
            to: '2026-06-30',
            district: 'Açores',
            municipality: 'Ponta Delgada',
            type: 'Ajuste Direto Regime Geral',
            entity_nif: '508142156',
            supplier_nif: '506187071',
        })
        assert.equal(filters.year, 2026)
        assert.equal(filters.district, 'Açores')
        assert.equal(filters.entity_nif, '508142156')
        assert.equal(filters.supplier_nif, '506187071')
    })

    it('rejects a bad NIF', () => {
        assert.throws(() => parseAggregationFilters({ entity_nif: 'abc' }), /9 digits/)
    })
})

describe('buildAggregationMatch', () => {
    it('uses indexed district values including autonomous-region aliases', () => {
        const match = buildAggregationMatch(parseAggregationFilters({ year: 2026, district: 'Açores' }))
        assert.ok(match.$and)
        const district = match.$and.find(part => part.district)
        assert.ok(district.district.$in.includes('Açores'))
        assert.ok(district.district.$in.includes('Região Autónoma dos Açores'))
    })

    it('falls back to local regex when place fields are not indexed', () => {
        const match = buildAggregationMatch(
            parseAggregationFilters({ district: 'Lisboa' }),
            { placeIndexed: false }
        )
        assert.equal(match.local.$regex, 'Lisboa')
    })
})

describe('precompute slice keys', () => {
    it('does not use precompute for NIF or custom date ranges', () => {
        assert.equal(canUsePrecompute(parseAggregationFilters({ year: 2026 })), true)
        assert.equal(canUsePrecompute(parseAggregationFilters({ year: 2026, entity_nif: '508142156' })), false)
        assert.equal(canUsePrecompute(parseAggregationFilters({ from: '2026-01-01', to: '2026-01-31' })), false)
        assert.equal(sliceKey({ year: 2026, district: 'Lisboa' }), 'year:2026|district:Lisboa')
    })
})
