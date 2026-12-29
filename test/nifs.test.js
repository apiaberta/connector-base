import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    extractNifsFromLabel,
    invalidNifError,
    nifsFromDoc,
    nifCheckDigitValid,
    normalizeNif,
} from '../src/nifs.js'

describe('normalizeNif', () => {
    it('accepts 9 digits and strips separators', () => {
        assert.equal(normalizeNif('519459369'), '519459369')
        assert.equal(normalizeNif('519 459 369'), '519459369')
        assert.equal(normalizeNif(null), null)
        assert.equal(normalizeNif('123'), null)
        assert.equal(normalizeNif('5194593690'), null)
        assert.equal(normalizeNif('BOUNDLESS'), null)
    })

    it('builds a 400 error', () => {
        const err = invalidNifError('abc')
        assert.equal(err.statusCode, 400)
        assert.match(err.message, /9 digits/)
    })
})

describe('extractNifsFromLabel', () => {
    it('parses NIF - Nome lines and ignores free text', () => {
        assert.deepEqual(
            extractNifsFromLabel('519459369 - BOUNDLESS INTELLIGENCE GROUP LDA'),
            ['519459369']
        )
        assert.deepEqual(
            extractNifsFromLabel('501501501 - Instituto\r\n500500500 - Fornecedor'),
            ['501501501', '500500500']
        )
        assert.deepEqual(extractNifsFromLabel('Aquisição 519459369 sem hífen'), [])
        assert.deepEqual(extractNifsFromLabel(''), [])
    })

    it('reads NIFs from dados.gov.pt nifEntContrato cells', () => {
        assert.deepEqual(
            extractNifsFromLabel('nifEntContrato=503933813|descEntContrato=Infraestruturas de Portugal|codPaisEntContrato=PRT'),
            ['503933813']
        )
        assert.deepEqual(
            extractNifsFromLabel('nifEntContrato=-|descEntContrato=EBSCO Information Services S.L.U.|codPaisEntContrato=ESP'),
            []
        )
    })
})

describe('nifCheckDigitValid', () => {
    it('accepts a valid Portuguese NIF and rejects a bad check digit', () => {
        assert.equal(nifCheckDigitValid('508142156'), true)
        assert.equal(nifCheckDigitValid('508142157'), false)
        assert.equal(nifCheckDigitValid('123'), false)
    })
})

describe('nifsFromDoc', () => {
    it('reads labels and structured entities', () => {
        const nifs = nifsFromDoc({
            contractingEntity: '501501501 - Instituto de Teste, EPE',
            awarded: '500500500 - Fornecedor',
            contractingEntities: [{ nif: '501501501' }],
            awardedEntities: [{ nif: '519459369', name: 'BOUNDLESS INTELLIGENCE GROUP LDA' }],
        })
        assert.deepEqual(nifs.contractingNifs, ['501501501'])
        assert.deepEqual(nifs.awardedNifs.sort(), ['500500500', '519459369'])
    })
})
