import { Pool } from 'pg';
import { createClerkServiceAuthenticator } from '../service/auth.js';
import { createGraphServer } from './server.js';
import { PostgresGraphStore } from './store.js';
import { HostedEveRuntime } from './eve.js';
export function productionGraphServer() {
    const env = process.env;
    if (!env.DATABASE_URL)
        throw new Error('DATABASE_URL is required');
    const database = new URL(env.DATABASE_URL);
    const local = [
        'localhost', '127.0.0.1', '[::1]'
    ].includes(database.hostname);
    database.searchParams.delete('sslmode');
    database.searchParams.delete('ssl');
    const origins = (env.GRAPH_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const authenticate = createClerkServiceAuthenticator({
        publishableKey: env.CLERK_PUBLISHABLE_KEY ?? '', secretKey: env.CLERK_SECRET_KEY ?? '', authorizedParties: origins, allowLocalOrigins: env.NODE_ENV !== 'production'
    });
    return createGraphServer({
        store: new PostgresGraphStore(new Pool({
            connectionString: database.toString(), max: 5, ...(local ? {} : {
                ssl: {
                    rejectUnauthorized: true
                }
            })
        }), Number(env.GRAPH_MAX_ACCOUNT_CREDITS), Number(env.GRAPH_MAX_ACTIVE_RUNS ?? 8)), eve: new HostedEveRuntime(env.EVE_RUNTIME_URL ?? '', env.EVE_RUNTIME_TOKEN ?? ''), origins, publishableKey: env.CLERK_PUBLISHABLE_KEY, authenticate: async (token) => {
            const i = await authenticate(token);
            return i ? `${i.issuer}|${i.userId}` : null;
        }, invocationCredits: Number(env.GRAPH_INVOCATION_CREDITS), maxRunCredits: Number(env.GRAPH_MAX_RUN_CREDITS), model: env.EVE_MODEL ?? '', cronSecret: env.CRON_SECRET
    });
}
