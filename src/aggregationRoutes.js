import { getDistricts, getOverview, getRankings, getTimeline } from './aggregations.js'

const nifQuery = {
    type: 'string',
    pattern: '^[0-9]{9}$',
    description: 'Portuguese NIF (9 digits).',
}

const filterQuerystring = {
    type: 'object',
    properties: {
        year: { type: 'integer', description: 'Calendar year (YYYY)' },
        from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Start date (YYYY-MM-DD)' },
        to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'End date (YYYY-MM-DD)' },
        district: { type: 'string', description: 'District or autonomous region (e.g. Lisboa, Açores)' },
        municipality: { type: 'string', description: 'Municipality / concelho (e.g. Oeiras)' },
        type: { type: 'string', description: 'Procedure type (e.g. Ajuste Direto Regime Geral)' },
        nif: nifQuery,
        entity_nif: { ...nifQuery, description: 'Contracting entity NIF (9 digits)' },
        supplier_nif: { ...nifQuery, description: 'Awarded supplier NIF (9 digits)' },
        local: { type: 'string', description: 'Place of execution substring, same as the contract list' },
    },
}

const coverageSchema = {
    type: 'object',
    additionalProperties: true,
    properties: {
        contracts: { type: 'integer' },
        universe: { type: ['integer', 'null'] },
        from: { type: ['string', 'null'] },
        to: { type: ['string', 'null'] },
        filters: { type: 'object', additionalProperties: true },
        source: { type: 'string', enum: ['precomputed', 'live'] },
        complete: { type: 'boolean' },
        place_indexed: { type: 'boolean' },
        aggregates_at: { type: ['string', 'null'] },
    },
}

const metaProps = {
    last_sync: { type: ['string', 'null'] },
    coverage: coverageSchema,
}

function sendError(reply, err) {
    if (err.statusCode) {
        return reply.code(err.statusCode).send({ error: err.message })
    }
    throw err
}

export async function aggregationRoutes(app, opts = {}) {
    const overview = opts.getOverview ?? getOverview
    const timeline = opts.getTimeline ?? getTimeline
    const rankings = opts.getRankings ?? getRankings
    const districts = opts.getDistricts ?? getDistricts

    app.get('/aggregations/overview', {
        schema: {
            description: 'Universe totals: contract count and value, procedure breakdown including ajuste direto share, distinct contracting entities and suppliers. Same filters as the contract list where applicable.',
            tags: ['Aggregations'],
            querystring: filterQuerystring,
            response: {
                200: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                        ...metaProps,
                        total_contracts: { type: 'integer' },
                        total_value: { type: 'number' },
                        distinct_entities: { type: 'integer' },
                        distinct_suppliers: { type: 'integer' },
                        ajuste_direto: {
                            type: 'object',
                            additionalProperties: true,
                            properties: {
                                count: { type: 'integer' },
                                value: { type: 'number' },
                                count_share: { type: 'number' },
                                value_share: { type: 'number' },
                            },
                        },
                        by_procedure: {
                            type: 'array',
                            items: {
                                type: 'object',
                                additionalProperties: true,
                                properties: {
                                    type: { type: 'string' },
                                    count: { type: 'integer' },
                                    value: { type: 'number' },
                                    count_share: { type: 'number' },
                                    value_share: { type: 'number' },
                                },
                            },
                        },
                    },
                },
            },
        },
    }, async (req, reply) => {
        try {
            return await overview(req.query)
        } catch (err) {
            return sendError(reply, err)
        }
    })

    app.get('/aggregations/timeline', {
        schema: {
            description: 'Contract count and value per month or day.',
            tags: ['Aggregations'],
            querystring: {
                type: 'object',
                properties: {
                    ...filterQuerystring.properties,
                    granularity: { type: 'string', enum: ['month', 'day'], default: 'month' },
                },
            },
        },
    }, async (req, reply) => {
        try {
            return await timeline(req.query)
        } catch (err) {
            return sendError(reply, err)
        }
    })

    app.get('/aggregations/rankings', {
        schema: {
            description: 'Top contracting entities or suppliers by value and by count, with NIF and name.',
            tags: ['Aggregations'],
            querystring: {
                type: 'object',
                properties: {
                    ...filterQuerystring.properties,
                    by: { type: 'string', enum: ['entity', 'supplier'], default: 'entity' },
                    limit: { type: 'integer', default: 10, minimum: 1, maximum: 100 },
                },
            },
        },
    }, async (req, reply) => {
        try {
            return await rankings(req.query)
        } catch (err) {
            return sendError(reply, err)
        }
    })

    app.get('/aggregations/districts', {
        schema: {
            description: 'Contract count and value per district, or per municipality with level=municipality.',
            tags: ['Aggregations'],
            querystring: {
                type: 'object',
                properties: {
                    ...filterQuerystring.properties,
                    level: { type: 'string', enum: ['district', 'municipality'], default: 'district' },
                },
            },
        },
    }, async (req, reply) => {
        try {
            return await districts(req.query)
        } catch (err) {
            return sendError(reply, err)
        }
    })
}
