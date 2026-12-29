export const AGGREGATION_INDEXES = [
    { key: { date: 1, type: 1 }, name: 'date_1_type_1' },
    { key: { district: 1, date: 1 }, name: 'district_1_date_1' },
    { key: { municipality: 1, date: 1 }, name: 'municipality_1_date_1' },
]

export async function ensureAggregationIndexes(collection, logger) {
    if (!collection?.createIndex) return { created: [] }
    const created = []
    for (const spec of AGGREGATION_INDEXES) {
        await collection.createIndex(spec.key, { name: spec.name, background: true })
        created.push(spec.name)
    }
    logger?.info({ indexes: created }, 'Aggregation indexes ensured')
    return { created }
}

export async function placeFieldsReady(collection) {
    if (!collection?.findOne) return false
    // district:null is valid (local with no district). Only a missing field
    // means historical rows still need the place backfill.
    const missing = await collection.findOne(
        { district: { $exists: false } },
        { projection: { _id: 1 } }
    )
    return !missing
}
