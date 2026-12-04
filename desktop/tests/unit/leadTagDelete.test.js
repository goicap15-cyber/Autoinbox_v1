const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getTestDatabase } = require('../helpers/testDatabase');
const { LeadTagModel } = require('../../backend/models');

async function withTagDb(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-lead-tag-delete-test-'));
  const dbFile = path.join(dir, 'test.db');
  const db = getTestDatabase(dbFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      color TEXT DEFAULT '#6366F1',
      text_color TEXT DEFAULT '#FFFFFF'
    );
  `);
  db.prepare("INSERT INTO accounts (id, name, profile_dir) VALUES ('acc_1', 'Demo', '/tmp/p1')").run();
  db.prepare("INSERT INTO threads (id, account_id, contact_name) VALUES ('t1', 'acc_1', 'Khách 1')").run();
  db.prepare("INSERT INTO threads (id, account_id, contact_name) VALUES ('t2', 'acc_1', 'Khách 2')").run();
  db.prepare("INSERT INTO threads (id, account_id, contact_name) VALUES ('t3', 'acc_1', 'Khách 3')").run();
  try {
    return await run(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('LeadTagModel.deleteById xóa nhãn khỏi lead_tags và tự gỡ sạch khỏi contacts.tags (JSON & CSV)', () =>
  withTagDb((db) => {
    const tag = LeadTagModel.upsertByName({ name: 'long', color: '#3B82F6', textColor: '#FFFFFF' }, db);
    const other = LeadTagModel.upsertByName({ name: 'VIP', color: '#F59E0B', textColor: '#000000' }, db);

    db.prepare("INSERT INTO contacts (thread_id, tags) VALUES ('t1', ?)").run(JSON.stringify(['Tiềm năng', 'long', 'VIP']));
    db.prepare("INSERT INTO contacts (thread_id, tags) VALUES ('t2', ?)").run('LONG, Quan tâm');
    db.prepare("INSERT INTO contacts (thread_id, tags) VALUES ('t3', ?)").run(JSON.stringify(['Tiềm năng']));

    const res = LeadTagModel.deleteById(tag.id, db);
    assert.equal(res.deleted, true);
    assert.equal(res.name, 'long');
    assert.equal(res.affectedContacts, 2);

    // Kiểm tra bảng lead_tags
    const remainingDefs = LeadTagModel.listAll(db);
    assert.equal(remainingDefs.some((d) => d.id === tag.id), false);
    assert.equal(remainingDefs.some((d) => d.id === other.id), true);

    // Kiểm tra contacts.tags đã gỡ sạch "long" và giữ nguyên các nhãn khác
    const c1 = JSON.parse(db.prepare("SELECT tags FROM contacts WHERE thread_id = 't1'").get().tags);
    const c2 = JSON.parse(db.prepare("SELECT tags FROM contacts WHERE thread_id = 't2'").get().tags);
    const c3 = JSON.parse(db.prepare("SELECT tags FROM contacts WHERE thread_id = 't3'").get().tags);
    assert.deepEqual(c1, ['Tiềm năng', 'VIP']);
    assert.deepEqual(c2, ['Quan tâm']);
    assert.deepEqual(c3, ['Tiềm năng']);
  }));

test('LeadTagModel.deleteById trả deleted: false khi id không tồn tại', () =>
  withTagDb((db) => {
    const res = LeadTagModel.deleteById(999999, db);
    assert.equal(res.deleted, false);
    assert.equal(res.affectedContacts, 0);
  }));
