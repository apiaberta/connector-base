import { getSignal, listSignals } from './signals.js'
import { SIGNAL_TYPES } from './signalsMethod.js'

const nifQuery = {
    type: 'string',
    pattern: '^[0-9]{9}$',
    description: 'Portuguese NIF (9 digits).',
}

function sendError(reply, err) {
    if (err.statusCode) {
        return reply.code(err.statusCode).send({ error: err.message })
    }
    throw err
}

export async function signalRoutes(app, opts = {}) {
    const list = opts.listSignals ?? listSignals
    const detail = opts.getSignal ?? getSignal

    app.get('/sinais', {
        schema: {
            description: 'Sinais a verificar (não são acusações). Lista pré-calculada após o sync diário. Filtros: type, year, district, municipality, entity_nif, supplier_nif, min_score.',
            tags: ['Signals'],
            querystring: {
                type: 'object',
                properties: {
                    type: { type: 'string', enum: SIGNAL_TYPES, description: 'fracionamento | concentracao | picos | dados' },
                    year: { type: 'integer', description: 'Calendar year (YYYY)' },
                    district: { type: 'string' },
                    municipality: { type: 'string' },
                    entity_nif: { ...nifQuery, description: 'Contracting entity NIF' },
                    supplier_nif: { ...nifQuery, description: 'Awarded supplier NIF' },
                    min_score: { type: 'number', minimum: 0, maximum: 100 },
                    page: { type: 'integer', default: 1, minimum: 1 },
                    limit: { type: 'integer', default: 25, minimum: 1, maximum: 100 },
                },
            },
        },
    }, async (req, reply) => {
        try {
            return await list(req.query)
        } catch (err) {
            return sendError(reply, err)
        }
    })

    app.get('/sinais/:id', {
        schema: {
            description: 'Detalhe de um sinal a verificar, com a lista completa de ids de contrato e ligações oficiais BASE.',
            tags: ['Signals'],
            params: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'Signal id' },
                },
                required: ['id'],
            },
        },
    }, async (req, reply) => {
        try {
            return await detail(req.params.id)
        } catch (err) {
            return sendError(reply, err)
        }
    })
}
