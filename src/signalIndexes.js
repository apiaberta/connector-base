export const SINAIS = 'sinais'
export const SINAIS_META = 'sinais_meta'

export const SIGNAL_INDEXES = [
    { key: { id: 1 }, name: 'id_1', unique: true },
    { key: { type: 1, score: -1 }, name: 'type_1_score_-1' },
    { key: { year: 1, score: -1 }, name: 'year_1_score_-1' },
    { key: { district: 1, score: -1 }, name: 'district_1_score_-1' },
    { key: { municipality: 1, score: -1 }, name: 'municipality_1_score_-1' },
    { key: { entity_nif: 1, score: -1 }, name: 'entity_nif_1_score_-1' },
    { key: { supplier_nif: 1, score: -1 }, name: 'supplier_nif_1_score_-1' },
    { key: { score: -1, id: 1 }, name: 'score_-1_id_1' },
]

export async function ensureSignalIndexes(collection, logger) {
    if (!collection?.createIndex) return { created: [] }
    const created = []
    for (const spec of SIGNAL_INDEXES) {
        await collection.createIndex(spec.key, { name: spec.name, unique: Boolean(spec.unique), background: true })
        created.push(spec.name)
    }
    logger?.info({ indexes: created }, 'Signal indexes ensured')
    return { created }
}
