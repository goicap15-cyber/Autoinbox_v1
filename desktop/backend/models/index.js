const db = require('../database/db');
const CampaignModel = require('../repositories/CampaignRepository');
const ContactPhoneCaptureModel = require('../repositories/ContactPhoneCaptureRepository');
const ConversationModel = require('../repositories/ConversationRepository');
const MessageQueueModel = require('../repositories/MessageQueueRepository');
const OutboundAttachmentModel = require('../repositories/OutboundAttachmentRepository');
const OutboundAttemptModel = require('../repositories/OutboundAttemptRepository');

const LeadTagModel = {
  listAll(database = db) {
    return database.prepare('SELECT id, name, color, text_color FROM lead_tags ORDER BY name COLLATE NOCASE ASC').all();
  },
  upsertByName({ name, color, textColor }, database = db) {
    const existing = database.prepare('SELECT id, name FROM lead_tags WHERE name = ? COLLATE NOCASE').get(name);
    if (existing) {
      database.prepare('UPDATE lead_tags SET color = ?, text_color = ? WHERE id = ?').run(color, textColor, existing.id);
      return { id: existing.id, name: existing.name, color, text_color: textColor };
    }
    const r = database.prepare('INSERT INTO lead_tags (name, color, text_color) VALUES (?, ?, ?)').run(name, color, textColor);
    return { id: Number(r.lastInsertRowid), name, color, text_color: textColor };
  },
  deleteById(id, database = db) {
    const tagId = Number(id);
    if (!Number.isFinite(tagId) || tagId <= 0) {
      return { deleted: false, id: tagId, name: null, affectedContacts: 0 };
    }
    const runTx = database.transaction(() => {
      const existing = database.prepare('SELECT id, name FROM lead_tags WHERE id = ?').get(tagId);
      if (!existing) return { deleted: false, id: tagId, name: null, affectedContacts: 0 };

      const targetLower = String(existing.name || '').trim().toLowerCase();
      database.prepare('DELETE FROM lead_tags WHERE id = ?').run(tagId);

      let affectedContacts = 0;
      if (targetLower) {
        const rows = database
          .prepare("SELECT thread_id, tags FROM contacts WHERE tags IS NOT NULL AND TRIM(tags) != ''")
          .all();
        const updateStmt = database.prepare('UPDATE contacts SET tags = ? WHERE thread_id = ?');
        for (const row of rows) {
          const raw = String(row.tags || '').trim();
          if (!raw) continue;
          let list = [];
          let wasJson = false;
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              list = parsed.map((t) => String(t || '').trim()).filter(Boolean);
              wasJson = true;
            }
          } catch (_) {
            // fallback CSV
          }
          if (!wasJson) {
            list = raw.split(',').map((t) => t.trim()).filter(Boolean);
          }
          const filtered = list.filter((t) => t.toLowerCase() !== targetLower);
          if (filtered.length !== list.length) {
            updateStmt.run(JSON.stringify(filtered), row.thread_id);
            affectedContacts++;
          }
        }
      }

      return { deleted: true, id: existing.id, name: existing.name, affectedContacts };
    });
    return runTx();
  },
};

const QuickTemplateModel = {
  listAll(database = db) {
    return database.prepare('SELECT id, title, content, sort_order, created_at FROM quick_templates ORDER BY sort_order ASC, id ASC').all();
  },
  hasDuplicateContent(content, database = db) {
    const normalizedNew = String(content || '').trim().toLowerCase();
    const allTemplates = database.prepare('SELECT id, content FROM quick_templates').all();
    return allTemplates.some((t) => String(t.content || '').trim().toLowerCase() === normalizedNew);
  },
  create({ title, content }, database = db) {
    const maxOrderRow = database.prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM quick_templates').get();
    const nextOrder = (maxOrderRow?.max_order || 0) + 1;
    const info = database.prepare('INSERT INTO quick_templates (title, content, sort_order) VALUES (?, ?, ?)').run(title, content, nextOrder);
    return database.prepare('SELECT id, title, content, sort_order, created_at FROM quick_templates WHERE id = ?').get(info.lastInsertRowid);
  },
  deleteById(id, database = db) {
    return database.prepare('DELETE FROM quick_templates WHERE id = ?').run(Number(id));
  },
};

module.exports = {
  db,
  CampaignModel,
  ContactPhoneCaptureModel,
  ConversationModel,
  MessageQueueModel,
  OutboundAttachmentModel,
  OutboundAttemptModel,
  LeadTagModel,
  QuickTemplateModel,
};
