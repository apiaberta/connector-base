import { Contract } from './models/contract.js'
import { getSyncFreshness } from './syncState.js'

export async function metaRoutes(app) {
    app.get('/base/meta', {
        schema: {
            description: 'Metadata and stats for the BASE connector, including last sync attempt/success/error',
            tags: ['Contracts'],
        },
    }, async () => {
        const [contractCount, freshness] = await Promise.all([
            Contract.estimatedDocumentCount(),
            getSyncFreshness(),
        ])
        return {
            connector: 'connector-base',
            version: '1.6.0',
            description: 'Portuguese public contracts from BASE.gov.pt (APIBase2-V2; V1 discontinued 2026-12-04)',
            source: 'https://www.base.gov.pt/APIBase2V2',
            update_freq: 'Daily at 03:00 Europe/Lisbon (V2 incremental + XLSX catch-up)',
            endpoints: [
                { path: '/v1/base/contracts', description: 'Paginated recent contracts (nif, type, year)' },
                { path: '/v1/base/contracts/search', description: 'Full-text and NIF search over contracts' },
                { path: '/v1/base/aggregations/overview', description: 'Universe totals, procedure mix, distinct parties' },
                { path: '/v1/base/aggregations/timeline', description: 'Count and value per month or day' },
                { path: '/v1/base/aggregations/rankings', description: 'Top entities or suppliers by value and count' },
                { path: '/v1/base/aggregations/districts', description: 'Count and value per district or municipality' },
                { path: '/v1/base/sinais', description: 'Sinais a verificar (fracionamento, concentracao, picos, dados)' },
                { path: '/v1/base/sinais/:id', description: 'Signal detail with contract ids and official BASE links' },
            ],
            stats: {
                contracts: contractCount,
                last_sync: freshness.last_success,
                last_attempt: freshness.last_attempt,
                last_success: freshness.last_success,
                last_error: freshness.last_error,
                local_backfill_at: freshness.local_backfill_at,
                local_backfill_year: freshness.local_backfill_year,
                place_backfill_at: freshness.place_backfill_at,
                aggregates_at: freshness.aggregates_at,
                aggregates_error: freshness.aggregates_error,
                signals_at: freshness.signals_at,
                signals_error: freshness.signals_error,
            },
        }
    })
}
