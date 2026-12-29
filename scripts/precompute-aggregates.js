/**
 * One-shot place-field backfill, aggregation indexes, and dashboard
 * precompute. Run on the production host after deploy — not at HTTP boot.
 *
 *   NODE_ENV=production npm run precompute:aggregates
 *
 * Safe to re-run. Streams contracts in small batches. Do not point
 * MONGO_URI at production from a laptop or from `npm test`.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import mongoose from 'mongoose'
import { precomputeAggregates } from '../src/precomputeAggregates.js'

const envPath = resolve(process.cwd(), '.env')
if (existsSync(envPath)) process.loadEnvFile(envPath)

const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/apiaberta-base'

const logger = {
    info(obj, msg) {
        if (typeof obj === 'string') console.log(obj)
        else console.log(msg || 'info', obj)
    },
    warn(obj, msg) {
        if (typeof obj === 'string') console.warn(obj)
        else console.warn(msg || 'warn', obj)
    },
    error(obj, msg) {
        if (typeof obj === 'string') console.error(obj)
        else console.error(msg || 'error', obj)
    },
}

logger.info({ mongo: MONGO_URI.replace(/\/\/.*@/, '//<redacted>@') }, 'Aggregate precompute connecting')

await mongoose.connect(MONGO_URI)
try {
    const result = await precomputeAggregates(logger)
    logger.info(result, 'Aggregate precompute finished')
} catch (err) {
    logger.error({ err }, 'Aggregate precompute failed')
    process.exitCode = 1
} finally {
    await mongoose.disconnect().catch(() => {})
}
