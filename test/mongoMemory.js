import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'

let mongod = null

export function assertSafeTestMongoUri(uri) {
    const text = String(uri || '')
    if (!text) throw new Error('Test MongoDB URI is empty')
    if (/apiaberta\.pt|mongodb\.net|production/i.test(text)) {
        throw new Error('Tests refuse a production MongoDB URI')
    }
    if (!/127\.0\.0\.1|localhost/.test(text)) {
        throw new Error('Tests only allow local/in-memory MongoDB')
    }
}

export async function startMemoryMongo() {
    if (process.env.MONGO_URI) {
        assertSafeTestMongoUri(process.env.MONGO_URI)
    }
    mongod = await MongoMemoryServer.create({
        instance: { dbName: 'apiaberta-base-test' },
    })
    const uri = mongod.getUri()
    assertSafeTestMongoUri(uri)
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect()
    }
    await mongoose.connect(uri)
    return uri
}

export async function stopMemoryMongo() {
    await mongoose.disconnect().catch(() => {})
    if (mongod) {
        await mongod.stop()
        mongod = null
    }
}
