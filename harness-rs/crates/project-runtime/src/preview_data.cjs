// Loaded inside a managed preview only. The preview already owns this SQLite
// file. Never connect to the host, expose a listener, or accept a DB path from
// a request. The same sandbox still applies to every other URL and child.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { db, schema, statements, projectId, baseUrl } = require('./wb-preview.json');
const base = new URL(baseUrl);
const originalFetch = globalThis.fetch;
const tablesSql = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name";

function check(valid, message) {
    if (!valid) throw new Error(message);
}

function quote(name) {
    check(typeof name === 'string' && /^[a-z_][a-z_0-9]*$/i.test(name), 'Invalid SQL identifier');
    return '"' + name + '"';
}

function sqlValue(value) {
    if (typeof value === 'boolean') return Number(value);
    check(!Number.isInteger(value) || Number.isSafeInteger(value), 'Integer exceeds safe precision');
    if (value !== null && typeof value === 'object') return JSON.stringify(value);
    return value;
}

function records(conn, table, input, save) {
    const name = quote(table.name);
    const columns = new Set(table.columns.map(c => c.name));
    function column(key) {
        check(columns.has(key), 'Column not declared in project dataSchema');
        return quote(key);
    }
    if (!save) {
        const { columns: selected = null, filters, limit, offset, orderBy, orderDirection } = input;
        check(selected == null || Array.isArray(selected), 'columns must be an array');
        check(filters == null || (typeof filters === 'object' && !Array.isArray(filters)), 'Invalid filters');
        check(orderDirection == null || (typeof orderDirection === 'string' && /^(asc|desc)$/i.test(orderDirection)), 'Invalid orderDirection');
        const values = [];
        const where = Object.entries(filters ?? {}).map(([key, value]) => {
            if (value == null) return column(key) + ' IS NULL';
            values.push(sqlValue(value));
            return column(key) + ' = ?';
        });
        let sql = 'SELECT ' + (selected?.length ? selected.map(column).join(',') : '*') + ' FROM ' + name;
        if (where.length) sql += ' WHERE ' + where.join(' AND ');
        if (orderBy != null) sql += ' ORDER BY ' + column(orderBy) + (/^desc$/i.test(orderDirection) ? ' DESC' : ' ASC');
        if (limit != null) {
            check(Number.isSafeInteger(limit) && limit >= 0, 'Invalid limit');
            sql += ' LIMIT ?';
            values.push(Math.min(1000, Math.max(1, limit)));
        }
        if (offset != null) {
            check(Number.isSafeInteger(offset) && offset >= 0, 'Invalid offset');
            sql += (limit == null ? ' LIMIT -1' : '') + ' OFFSET ?';
            values.push(offset);
        }
        return { rows: conn.prepare(sql).all(...values) };
    }

    const mode = input.mode ?? 'upsert';
    check(mode === 'insert' || mode === 'upsert', 'Invalid save mode');
    const keys = table.columns.filter(c => c.primaryKey === true).map(c => c.name);
    const payload = input.records ?? input.record ?? [];
    const rows = Array.isArray(payload) ? payload : [payload];
    conn.exec('BEGIN');
    try {
        for (const row of rows) {
            check(row && typeof row === 'object' && !Array.isArray(row), 'Invalid record');
            const fields = Object.keys(row);
            check(fields.length, 'Empty record');
            let sql = 'INSERT INTO ' + name + ' (' + fields.map(column).join(',') + ') VALUES (' + fields.map(() => '?').join(',') + ')';
            if (mode === 'upsert' && keys.length && keys.every(k => fields.includes(k))) {
                const changes = fields.filter(k => !keys.includes(k)).map(k => column(k) + '=excluded.' + column(k));
                sql += ' ON CONFLICT (' + keys.map(column).join(',') + ') DO ' + (changes.length ? 'UPDATE SET ' + changes.join(',') : 'NOTHING');
            }
            conn.prepare(sql).run(...Object.values(row).map(sqlValue));
        }
        conn.exec('COMMIT');
        return { success: true, table: table.name, mode, count: rows.length };
    } catch (error) {
        conn.exec('ROLLBACK');
        throw error;
    }
}

function deleteRecord(conn, table, id) {
    const name = quote(table.name);
    // A stale schema, trigger or cascading FK must not turn a one-record
    // request into a broader change. Check and commit under one write lock.
    conn.exec('BEGIN IMMEDIATE');
    try {
        const keys = conn.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0').all(table.name);
        check(keys.length === 1 && keys[0].name === 'id', 'Database must have id as its sole primary key');
        const changes = conn.prepare('SELECT total_changes() AS n');
        const before = changes.get().n;
        // Preserve case and spelling even with NOCASE or numeric affinity.
        const key = String(id);
        const { changes: count } = conn.prepare('DELETE FROM ' + name +
            ' WHERE "id" COLLATE BINARY = ? AND CAST("id" AS TEXT) COLLATE BINARY = ?').run(key, key);
        check(count <= 1 && changes.get().n - before === count, 'Delete would affect additional records');
        conn.exec('COMMIT');
        return { success: true, table: table.name, id, count, deleted: count === 1 };
    } catch (error) {
        conn.exec('ROLLBACK');
        throw error;
    }
}

function handle(route, input) {
    if (route === 'GET /schema' && schema != null) return { schema };
    const recordRequest = route === 'POST /records/save' || route === 'POST /records/query';
    const deleting = route === 'POST /records/delete';
    let table;
    if (recordRequest || deleting) {
        table = schema?.find(t => t.name === input.table);
        check(table, 'Table not declared in project dataSchema');
        if (deleting) {
            const { id } = input;
            check(Object.keys(input).length === 2 && Object.hasOwn(input, 'table') && Object.hasOwn(input, 'id'),
                'Expected exactly table and id');
            check(Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0 && id.trim() === id &&
                !/[\u0000-\u001f\u007f]/.test(id)), 'Invalid record id');
            const keys = table.columns.filter(c => c.primaryKey === true);
            check(keys.length === 1 && keys[0].name === 'id', 'Schema must declare id as its sole primary key');
            check(fs.existsSync(db), 'Database file not found');
        } else {
            fs.mkdirSync(path.dirname(db), { recursive: true });
        }
    }
    if (route === 'GET /summary' && !fs.existsSync(db)) {
        return { projectId, hasData: false, reason: 'Database file not found' };
    }
    const { DatabaseSync } = require('node:sqlite');
    const conn = new DatabaseSync(db, { readOnly: !recordRequest && !deleting });
    try {
        conn.exec('PRAGMA busy_timeout=5000');
        if (deleting) return deleteRecord(conn, table, input.id);
        if (recordRequest) {
            for (const statement of statements) conn.prepare(statement).run();
            return records(conn, table, input, route === 'POST /records/save');
        }
        if (route === 'POST /query') {
            check(typeof input.sql === 'string' && /^\s*select\b/i.test(input.sql), 'Only SELECT queries are allowed');
            return { rows: conn.prepare(input.sql).all() };
        }
        const tables = conn.prepare(tablesSql).all().map(row => row.name);
        if (route === 'GET /tables') return { tables };
        if (route === 'GET /schema') {
            return { schema: tables.map(name => ({ name, columns: conn.prepare('PRAGMA table_info(' + quote(name) + ')').all() })) };
        }
        return { projectId, hasData: true, database: 'sqlite', tables: tables.map(name => ({
            name, rowCount: conn.prepare('SELECT COUNT(*) AS count FROM ' + quote(name)).get().count
        })) };
    } finally {
        conn.close();
    }
}

const routes = new Set(['GET /schema', 'GET /tables', 'GET /summary', 'POST /query', 'POST /records/query', 'POST /records/save', 'POST /records/delete']);
globalThis.fetch = async function fetch(input, init) {
    let url;
    try {
        url = new URL(input instanceof Request ? input.url : input);
    } catch {
        return originalFetch(input, init);
    }
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + '/') || url.username || url.password) {
        return originalFetch(input, init);
    }
    const request = new Request(input, init);
    const route = request.method + ' ' + url.pathname.slice(base.pathname.length);
    if (!routes.has(route)) return Response.json({ error: 'Unknown project data operation' }, { status: 404 });
    request.signal.throwIfAborted();
    try {
        const body = request.method === 'POST' ? await request.json() : {};
        request.signal.throwIfAborted();
        const result = handle(route, body);
        return new Response(JSON.stringify(result, (_, value) => value instanceof Uint8Array ? Array.from(value) : value),
            { headers: { 'content-type': 'application/json' } });
    } catch (error) {
        request.signal.throwIfAborted();
        return Response.json({ error: error.message }, { status: 400 });
    }
};
