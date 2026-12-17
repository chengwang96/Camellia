'use strict';

require('./crash-dialog-suppressor').installCrashDialogSuppressor();
require('./diagnostic-output').installDiagnosticOutput();

if (process.argv.includes('--camellia-directory-progress')) {
  require('./data-directory-progress').showDirectoryMigrationProgress().catch(error => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  const { app } = require('electron');
  try {
    // Recover before profile selection can create a new, empty old directory.
    const directories = require('./data-directory');
    directories.recoverDirectoryMigration(app.getPath('appData'), directories.usesManagedDataDirectory(app) ? undefined : app.getPath('userData'));
    require('./main');
  } catch (error) {
    console.error('Camellia startup: ' + error.message);
    if (error.code === 'CAMELLIA_MIGRATION_BUSY') app.exit(0);
    else {
      require('./fatal-startup').writeFatalStartup(app, error.stack || error.message);
      app.exit(1);
    }
  }
}
