/** v4。旧 JSONL 中流式片段常常独占一行。只合并定位信息，日志仍按原格式解析。 */
export const CHUNK_WINDOW = 256

export const COMPACT_INDEX_SQL = [
  'ALTER TABLE session_log_index RENAME TO log_spans_v3',
  `CREATE TABLE session_log_index (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, seq_last INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('header','event','chunk-batch','chunk-run')),
    type TEXT NOT NULL, byte_offset INTEGER NOT NULL, byte_length INTEGER NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY(session_id, seq)
  ) WITHOUT ROWID`,
  `INSERT INTO session_log_index SELECT * FROM log_spans_v3
   WHERE NOT (kind='event' AND type='assistant/chunk' AND seq=seq_last)`,
  // 同一会话中，序号减去行号相同的片段连续。按窗口再切分，限制单次 seek 的扫描量。
  `INSERT INTO session_log_index
    WITH chunks AS (
      SELECT *, seq - row_number() OVER (PARTITION BY session_id ORDER BY seq) AS run
      FROM log_spans_v3 WHERE kind='event' AND type='assistant/chunk' AND seq=seq_last
    )
    SELECT session_id, min(seq), max(seq), CASE WHEN count(*)=1 THEN 'event' ELSE 'chunk-run' END,
           'assistant/chunk', min(byte_offset), sum(byte_length), max(created_at)
    FROM chunks GROUP BY session_id, run, seq / ${CHUNK_WINDOW}`,
  'DROP TABLE log_spans_v3',
  'DROP TRIGGER trg_search_index_insert',
  'DROP TRIGGER trg_search_index_delete',
  'DROP TRIGGER trg_search_index_update',
  'DROP TABLE search_index',
  'ALTER TABLE messages_projection RENAME TO messages_v3',
  // 显式 INTEGER PRIMARY KEY 保证 VACUUM 后 FTS 的 rowid 仍能正确关联。
  `CREATE TABLE messages_projection (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    surface_index INTEGER NOT NULL, seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user','assistant','tool')),
    block_kind TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
    text_bytes INTEGER NOT NULL DEFAULT 0,
    fts_text TEXT GENERATED ALWAYS AS (lcode_segment(summary)) VIRTUAL,
    replaced_by_seq INTEGER, is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, UNIQUE(session_id, surface_index)
  )`,
  `INSERT INTO messages_projection
    (id,session_id,surface_index,seq,role,block_kind,summary,text_bytes,replaced_by_seq,is_active,created_at)
    SELECT rowid,session_id,surface_index,seq,role,block_kind,summary,text_bytes,replaced_by_seq,is_active,created_at
    FROM messages_v3`,
  'DROP TABLE messages_v3',
  'CREATE INDEX idx_messages_seq ON messages_projection(session_id,seq)',
  "CREATE VIEW search_documents AS SELECT id, fts_text AS text, session_id, seq, role FROM messages_projection WHERE is_active=1 AND fts_text<>''",
  `CREATE VIRTUAL TABLE search_index USING fts5(
    text, session_id UNINDEXED, seq UNINDEXED, role UNINDEXED, content='search_documents', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  )`,
  `INSERT INTO search_index(search_index) VALUES('rebuild')`,
  `CREATE TRIGGER trg_search_index_insert AFTER INSERT ON messages_projection
   WHEN NEW.is_active=1 AND NEW.fts_text<>'' BEGIN
     INSERT INTO search_index(rowid,text) VALUES(NEW.id,NEW.fts_text);
   END`,
  `CREATE TRIGGER trg_search_index_delete AFTER DELETE ON messages_projection
   WHEN OLD.is_active=1 AND OLD.fts_text<>'' BEGIN
     INSERT INTO search_index(search_index,rowid,text) VALUES('delete',OLD.id,OLD.fts_text);
   END`,
  `CREATE TRIGGER trg_search_index_update AFTER UPDATE OF summary,is_active ON messages_projection
   WHEN OLD.summary IS NOT NEW.summary OR OLD.is_active IS NOT NEW.is_active BEGIN
     INSERT INTO search_index(search_index,rowid,text) SELECT 'delete',OLD.id,OLD.fts_text WHERE OLD.is_active=1 AND OLD.fts_text<>'';
     INSERT INTO search_index(rowid,text) SELECT NEW.id,NEW.fts_text WHERE NEW.is_active=1 AND NEW.fts_text<>'';
   END`,
] as const
