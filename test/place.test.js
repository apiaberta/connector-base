import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { canonicalDistrict, parsePlace, placeFieldsFromLocal } from '../src/place.js'
import { parsePartyLabel, partyFromDoc, isAjusteDireto } from '../src/party.js'

describe('parsePlace', () => {
    it('reads district and municipality from comma-separated local', () => {
        assert.deepEqual(parsePlace('Portugal, Lisboa, Oeiras'), {
            country: 'Portugal',
            district: 'Lisboa',
            municipality: 'Oeiras',
            raw: 'Portugal, Lisboa, Oeiras',
        })
    })

    it('parses structured XLSX party labels', () => {
        const parsed = parsePartyLabel('nifEntContrato=503933813|descEntContrato=Infraestruturas de Portugal|codPaisEntContrato=PRT')
        assert.equal(parsed.nif, '503933813')
        assert.equal(parsed.name, 'Infraestruturas de Portugal')
    })

    it('normalizes autonomous regions to Açores and Madeira', () => {
        assert.equal(parsePlace('Portugal, Região Autónoma dos Açores, Ponta Delgada').district, 'Açores')
        assert.equal(parsePlace('Portugal, Região Autónoma da Madeira, Funchal').district, 'Madeira')
        assert.equal(canonicalDistrict('Açores'), 'Açores')
    })

    it('uses the first place when several are newline-joined', () => {
        const fields = placeFieldsFromLocal('Portugal, Coimbra, Coimbra\nPortugal, Porto, Porto')
        assert.deepEqual(fields, { district: 'Coimbra', municipality: 'Coimbra' })
    })
})

describe('party helpers', () => {
    it('parses NIF - Nome labels', () => {
        assert.deepEqual(parsePartyLabel('508142156 - Unidade Local de Saúde'), {
            nif: '508142156',
            name: 'Unidade Local de Saúde',
        })
    })

    it('parses structured XLSX party labels', () => {
        const parsed = parsePartyLabel('nifEntContrato=503933813|descEntContrato=Infraestruturas de Portugal|codPaisEntContrato=PRT')
        assert.equal(parsed.nif, '503933813')
        assert.equal(parsed.name, 'Infraestruturas de Portugal')
    })

    it('prefers indexed NIF arrays', () => {
        const party = partyFromDoc({
            contractingEntity: '508142156 - ULS Gaia',
            contractingNifs: ['508142156'],
        }, 'entity')
        assert.equal(party.nif, '508142156')
        assert.equal(party.name, 'ULS Gaia')
    })

    it('detects ajuste direto procedure types', () => {
        assert.equal(isAjusteDireto('Ajuste Direto Regime Geral'), true)
        assert.equal(isAjusteDireto('Concurso público'), false)
    })
})
