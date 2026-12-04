# Spec 065: Lead Tag Global Delete & Customer Detach Clarity

## Requirements
1. `LeadTagModel.deleteById(id, database)` runs in a SQLite transaction: looks up the tag by ID, deletes it from `lead_tags`, and removes matching tag names (case-insensitive) from `contacts.tags` across all contacts (supporting both JSON array and legacy comma-separated formats), returning `{ deleted, id, name, affectedContacts }`.
2. `DELETE /api/lead-tags/:id` returns 404 if the tag does not exist, emits `THREAD_LIST_UPDATED` via Socket.IO when deleted, and returns `{ success: true, deleted_name, affected_contacts }`.
3. `LeadTagEditor` clearly distinguishes detaching a tag from the current customer vs permanently deleting a custom tag definition from the system (with Trash2 button + confirmation modal via `LeadDetailsPanel`), updating `tagDefs`, `committedTags`, `draftTags`, and `tagColors` immediately.
