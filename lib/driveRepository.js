function makeDriveRepository(getPool) {
  const query = (...args) => getPool().query(...args);
  const one = async (...args) => (await query(...args)).rows[0];
  return {
    connection: (ownerId) => one('SELECT * FROM drive_connection WHERE owner_user_id = $1', [ownerId]),
    playbackConnection: (connectionId, ownerId) => one(`SELECT * FROM drive_connection WHERE id = $1
      AND owner_user_id IS NOT DISTINCT FROM $2::uuid`, [connectionId, ownerId]),
    async connect(ownerId, account, email, encryptedToken) {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM drive_connection WHERE owner_user_id = $1 AND google_account <> $2', [ownerId, account]);
        const { rows } = await client.query(`INSERT INTO drive_connection (owner_user_id, google_account, email, encrypted_refresh_token, status)
          VALUES ($1, $2, $3, $4, 'connected') ON CONFLICT (owner_user_id) DO UPDATE
          SET email = $3, encrypted_refresh_token = $4, status = 'connected' RETURNING *`, [ownerId, account, email, encryptedToken]);
        await client.query('COMMIT');
        return rows[0];
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    setStatus: (connection, status) => query(`UPDATE drive_connection SET status = $2, encrypted_refresh_token = NULL
      WHERE id = $1 AND encrypted_refresh_token IS NOT DISTINCT FROM $3`, [connection.id, status, connection.encrypted_refresh_token]),
    list: async (ownerId) => (await query(`SELECT d.* FROM drive_catalog d JOIN drive_connection c ON c.id = d.connection_id
      WHERE c.owner_user_id = $1 ORDER BY d.added_at DESC`, [ownerId])).rows,
    entry: (id, ownerId) => one(`SELECT d.* FROM drive_catalog d JOIN drive_connection c ON c.id = d.connection_id
      WHERE d.id = $1 AND c.owner_user_id = $2`, [id, ownerId]),
    playbackEntry: (id, ownerId) => one(`SELECT d.* FROM drive_catalog d JOIN drive_connection c ON c.id = d.connection_id
      WHERE d.id = $1 AND c.owner_user_id IS NOT DISTINCT FROM $2::uuid`, [id, ownerId]),
    byFile: (connectionId, fileId) => one('SELECT * FROM drive_catalog WHERE connection_id = $1 AND google_file_id = $2', [connectionId, fileId]),
    save: (connectionId, file) => one(`INSERT INTO drive_catalog
      (connection_id, google_file_id, resource_key, title, size, mime_type, revision, duration_ms, has_thumbnail)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (connection_id, google_file_id) DO UPDATE
      SET resource_key = $3, title = $4, size = $5, mime_type = $6, revision = $7, duration_ms = $8, has_thumbnail = $9,
        availability = 'available', checked_at = now()
      RETURNING *`, [connectionId, file.id, file.resourceKey, file.title, file.size, file.mimeType, file.revision,
      file.durationMs, file.hasThumbnail]),
    refreshMetadata: (entry, file) => query(`UPDATE drive_catalog
      SET title = $3, duration_ms = COALESCE($4, duration_ms), has_thumbnail = $5, availability = 'available', checked_at = now()
      WHERE id = $1 AND revision = $2`, [entry.id, entry.revision, file.title, file.durationMs, file.hasThumbnail]),
    mark: (entry, availability) => query(`UPDATE drive_catalog SET availability = $3, checked_at = now()
      WHERE id = $1 AND revision = $2`, [entry.id, entry.revision, availability]),
    remove: (id, ownerId) => query(`DELETE FROM drive_catalog d USING drive_connection c
      WHERE d.id = $1 AND d.connection_id = c.id AND c.owner_user_id = $2`, [id, ownerId]),
  };
}

module.exports = { makeDriveRepository };
