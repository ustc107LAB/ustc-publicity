export function createBackupRoutes({ requireMinister, backupService }) {
  return async function backups({ path, method, user }) {
    if (path !== '/api/admin/backups/latest' || method !== 'GET') return;
    requireMinister(user);
    const archive = await backupService.createTemporary();
    return {
      __file: archive.path,
      __cleanup: archive.cleanup,
      size: archive.size,
      mime: 'application/zip',
      filename: archive.filename,
    };
  };
}
