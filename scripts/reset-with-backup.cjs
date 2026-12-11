// Usage: node scripts/reset-with-backup.cjs --host=verified.database.host [--execute]
// Without --execute this only reports table counts. The SQL backup restores
// data into this same, empty schema; Prisma migration history is preserved.
require('dotenv').config({ quiet: true });
const { Client } = require('pg');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const quote = value => '"' + value.replaceAll('"', '""') + '"';

async function main() {
    const url = new URL(process.env.DATABASE_URL);
    const expectedHost = process.argv.find(arg => arg.startsWith('--host='))?.slice(7);
    if (url.hostname !== expectedHost) throw new Error('Pass the verified database hostname with --host before running this script');
    const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 30000 });
    await client.connect();
    try {
        const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations' ORDER BY tablename");
        const schema = (await client.query('SELECT current_schema() AS name')).rows[0].name;
        const tableName = name => `${quote(schema)}.${quote(name)}`;
        const execute = process.argv.includes('--execute');
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await client.query("SET LOCAL lock_timeout = '15s'");
        if (execute) await client.query(`LOCK TABLE ${tables.map(t => tableName(t.tablename)).join(', ')} IN ACCESS EXCLUSIVE MODE`);
        const counts = {};
        for (const { tablename } of tables) counts[tablename] = Number((await client.query(`SELECT COUNT(*) AS count FROM ${tableName(tablename)}`)).rows[0].count);
        console.log(JSON.stringify({ host: url.hostname, database: url.pathname.slice(1), counts }));
        if (!execute) { await client.query('ROLLBACK'); return; }

        // Sort inserts by foreign-key dependencies (self references are safe
        // within one INSERT). No credentials or connection URL go in the dump.
        const dependencies = (await client.query(`SELECT child.relname AS child, parent.relname AS parent FROM pg_constraint c JOIN pg_class child ON child.oid = c.conrelid JOIN pg_class parent ON parent.oid = c.confrelid JOIN pg_namespace ns ON ns.oid = child.relnamespace WHERE c.contype = 'f' AND ns.nspname = current_schema() AND child.oid <> parent.oid`)).rows;
        const pending = new Set(tables.map(t => t.tablename));
        const ordered = [];
        while (pending.size) {
            const ready = [...pending].filter(name => !dependencies.some(d => d.child === name && pending.has(d.parent)));
            if (!ready.length) throw new Error('Cannot create a restorable backup: cyclic foreign keys');
            for (const name of ready) { ordered.push(name); pending.delete(name); }
        }
        const statements = ['-- Najax data backup. Restore only into an empty database with the same schema.', 'BEGIN;'];
        for (const name of ordered) {
            if (!counts[name]) continue;
            const rows = (await client.query(`SELECT row_to_json(t)::text AS data FROM ${tableName(name)} t`)).rows;
            const tag = '$backup_' + crypto.randomBytes(12).toString('hex') + '$';
            const payload = '[' + rows.map(row => row.data).join(',') + ']';
            statements.push(`INSERT INTO ${tableName(name)} SELECT * FROM json_populate_recordset(NULL::${tableName(name)}, ${tag}${payload}${tag}::json);`);
        }
        statements.push('COMMIT;');
        const folder = path.resolve(__dirname, '../../.local-backups');
        fs.mkdirSync(folder, { recursive: true });
        const backup = path.join(folder, 'before-unit-reset-' + new Date().toISOString().replace(/[:.]/g, '-') + '.sql');
        const contents = statements.join('\n\n') + '\n';
        fs.writeFileSync(backup, contents, { flag: 'wx', mode: 0o600 });
        if (fs.readFileSync(backup, 'utf8') !== contents) throw new Error('Backup verification failed');
        console.log('Verified backup: ' + backup);
        // Explicit table list: do not cascade into another schema.
        await client.query(`TRUNCATE TABLE ${tables.map(t => tableName(t.tablename)).join(', ')} RESTART IDENTITY`);
        for (const { tablename } of tables) {
            const count = Number((await client.query(`SELECT COUNT(*) AS count FROM ${tableName(tablename)}`)).rows[0].count);
            if (count !== 0) throw new Error(`Reset verification failed for ${tablename}`);
        }
        await client.query('COMMIT');
        console.log(`RESET COMPLETE: ${tables.length} application tables verified empty; migration history preserved.`);
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally { await client.end(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
