import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CORE_DIR = path.resolve(process.cwd(), 'shen-api', 'core');
const DB_PATH = path.resolve(CORE_DIR, 'orders.db');
const MAX_QUEUE_DEPTH = 1000;

// Single-isolate SQLite WAL writer (mirrors shen-api/core/db_isolate.shen)
// Hardened with secondary indexes, busy_timeout, bounded queue backpressure,
// and clean WAL checkpoint shutdown.
export class SqliteIsolate {
  constructor(dbPath = DB_PATH) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.queue = Promise.resolve();
    this.pendingCount = 0;
    this.writeCount = 0;
    this.closed = false;

    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        priority TEXT NOT NULL,
        status TEXT NOT NULL,
        owner TEXT NOT NULL,
        cancel_reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orders_created_at
        ON orders (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_owner_created_at
        ON orders (owner, created_at DESC);
    `);

    const modeRow = this.db.prepare('PRAGMA journal_mode;').get();
    this.walMode = modeRow ? String(Object.values(modeRow)[0]) : 'wal';

    // Prepared statements (strictly parameterized, index-backed)
    this.stmtInsert = this.db.prepare(`
      INSERT INTO orders (order_id, sku, quantity, priority, status, owner, cancel_reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtListAll = this.db.prepare(`
      SELECT order_id, sku, quantity, priority, status, owner, cancel_reason, created_at
      FROM orders
      ORDER BY created_at DESC
      LIMIT 200
    `);
    this.stmtListByOwner = this.db.prepare(`
      SELECT order_id, sku, quantity, priority, status, owner, cancel_reason, created_at
      FROM orders
      WHERE owner = ?
      ORDER BY created_at DESC
      LIMIT 200
    `);
    this.stmtFindById = this.db.prepare(`
      SELECT order_id, sku, quantity, priority, status, owner, cancel_reason, created_at
      FROM orders
      WHERE order_id = ?
    `);
    this.stmtCancel = this.db.prepare(`
      UPDATE orders
      SET status = 'cancelled', cancel_reason = ?
      WHERE order_id = ?
    `);
    this.stmtCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM orders');

    this.#seedIfEmpty();
  }

  #seedIfEmpty() {
    const row = this.stmtCount.get();
    if (row && Number(row.cnt) > 0) return;

    const now = Date.now();
    const seeds = [
      {
        order_id: 'ord_91a4c01',
        sku: 'NVME-GEN5-4TB',
        quantity: 40,
        priority: 'standard',
        status: 'accepted',
        owner: 'trader_01',
        created_at: new Date(now - 3600_000 * 3).toISOString(),
      },
      {
        order_id: 'ord_91a4c02',
        sku: 'OPT-QSFP28-100G',
        quantity: 75,
        priority: 'rush',
        status: 'accepted',
        owner: 'trader_01',
        created_at: new Date(now - 3600_000 * 2).toISOString(),
      },
      {
        order_id: 'ord_91a4c03',
        sku: 'FPGA-ALVEO-U250',
        quantity: 180,
        priority: 'rush',
        status: 'accepted',
        owner: 'admin_root',
        created_at: new Date(now - 3600_000).toISOString(),
      },
    ];

    for (const s of seeds) {
      this.stmtInsert.run(
        s.order_id,
        s.sku,
        s.quantity,
        s.priority,
        s.status,
        s.owner,
        null,
        s.created_at
      );
    }
  }

  enqueue(task) {
    if (this.closed) {
      return Promise.reject(Object.assign(new Error('db_isolate_closed'), { statusCode: 503 }));
    }
    if (this.pendingCount >= MAX_QUEUE_DEPTH) {
      return Promise.reject(Object.assign(new Error('db_isolate_overloaded'), { statusCode: 503 }));
    }
    this.pendingCount++;
    const run = this.queue.then(() => {
      try {
        return task();
      } finally {
        this.pendingCount--;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  insertOrder(owner, { sku, quantity, priority }) {
    return this.enqueue(() => {
      const orderId = `ord_${crypto.randomBytes(4).toString('hex')}`;
      const createdAt = new Date().toISOString();
      const status = 'accepted';
      this.stmtInsert.run(orderId, sku, quantity, priority, status, owner, null, createdAt);
      this.writeCount++;
      return {
        order_id: orderId,
        sku,
        quantity,
        priority,
        status,
        owner,
        cancel_reason: null,
        created_at: createdAt,
      };
    });
  }

  listOrders(sub, role) {
    return this.enqueue(() => {
      const rows =
        role === 'admin' || role === 'auditor'
          ? this.stmtListAll.all()
          : this.stmtListByOwner.all(sub);
      return {
        orders: rows,
        total: rows.length,
      };
    });
  }

  cancelOrder(orderId, sub, role, reason) {
    return this.enqueue(() => {
      const existing = this.stmtFindById.get(orderId);
      if (!existing) {
        return { error: 'order_not_found', status: 404 };
      }
      if (role !== 'admin' && existing.owner !== sub) {
        return { error: 'forbidden_resource_owner', status: 403 };
      }
      if (existing.status === 'cancelled') {
        return { error: 'already_cancelled', status: 409 };
      }
      this.stmtCancel.run(reason, orderId);
      this.writeCount++;
      const updated = this.stmtFindById.get(orderId);
      return { order: updated, status: 200 };
    });
  }

  getStats() {
    const row = this.stmtCount.get();
    return {
      walMode: this.walMode,
      totalOrders: row ? Number(row.cnt) : 0,
      sessionWrites: this.writeCount,
      queueDepth: this.pendingCount,
      dbFile: 'shen-api/core/orders.db',
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore if already checkpointed
    }
    try {
      this.db.close();
    } catch {
      // ignore close errors during shutdown
    }
  }
}
