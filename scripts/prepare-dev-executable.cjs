'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ResEdit = require('resedit');

const CACHE_VERSION = 1;
const PRODUCT_NAME = 'Camellia';
const EXECUTABLE_NAME = 'Camellia Dev.exe';
const DEFAULT_ICON = path.resolve(__dirname, '..', 'assets', 'icon.ico');

function developmentExecutablePaths(electronPath, iconPath = DEFAULT_ICON) {
  const source = path.resolve(electronPath);
  const directory = path.dirname(source);
  const target = path.join(directory, EXECUTABLE_NAME);
  return { source, target, cache: target + '.json', icon: path.resolve(iconPath) };
}

function developmentExecutableIsCurrent(paths, fsModule = fs) {
  try {
    const cache = JSON.parse(fsModule.readFileSync(paths.cache, 'utf8'));
    const source = fsModule.statSync(paths.source);
    const target = fsModule.statSync(paths.target);
    const icon = fsModule.statSync(paths.icon);
    return cache.version === CACHE_VERSION
      && cache.productName === PRODUCT_NAME
      && target.isFile()
      && cache.sourceSize === source.size
      && cache.sourceMtimeMs === source.mtimeMs
      && cache.iconSize === icon.size
      && cache.iconMtimeMs === icon.mtimeMs;
  } catch {
    return false;
  }
}

function patchDevelopmentExecutable(paths, { fsModule = fs, ResEditModule = ResEdit } = {}) {
  const executable = ResEditModule.NtExecutable.from(fsModule.readFileSync(paths.source), { ignoreCert: true });
  const resources = ResEditModule.NtExecutableResource.from(executable);
  const versions = ResEditModule.Resource.VersionInfo.fromEntries(resources.entries);
  if (!versions.length) throw new Error('Electron executable has no version resource');
  for (const version of versions) {
    for (const language of version.getAllLanguagesForStringValues()) {
      version.setStringValues(language, {
        CompanyName: 'Camellia contributors',
        FileDescription: PRODUCT_NAME,
        InternalName: EXECUTABLE_NAME,
        OriginalFilename: EXECUTABLE_NAME,
        ProductName: PRODUCT_NAME,
      });
    }
    version.outputToResourceEntries(resources.entries);
  }
  const iconFile = ResEditModule.Data.IconFile.from(fsModule.readFileSync(paths.icon));
  ResEditModule.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, 1, 1033,
    iconFile.icons.map(icon => icon.data));
  resources.outputResource(executable);

  const temporary = paths.target + '.' + process.pid + '.tmp';
  try {
    fsModule.writeFileSync(temporary, Buffer.from(executable.generate()));
    fsModule.rmSync(paths.target, { force: true });
    fsModule.renameSync(temporary, paths.target);
  } catch (error) {
    fsModule.rmSync(temporary, { force: true });
    throw error;
  }
  const source = fsModule.statSync(paths.source);
  const icon = fsModule.statSync(paths.icon);
  fsModule.writeFileSync(paths.cache, JSON.stringify({
    version: CACHE_VERSION,
    productName: PRODUCT_NAME,
    sourceSize: source.size,
    sourceMtimeMs: source.mtimeMs,
    iconSize: icon.size,
    iconMtimeMs: icon.mtimeMs,
  }));
}

function prepareDevelopmentExecutable({ electronPath = require('electron'), platform = process.platform,
  iconPath = DEFAULT_ICON, fsModule = fs, ResEditModule = ResEdit } = {}) {
  if (platform !== 'win32') return { executable: electronPath, developmentIdentity: false };
  const paths = developmentExecutablePaths(electronPath, iconPath);
  if (!developmentExecutableIsCurrent(paths, fsModule)) {
    patchDevelopmentExecutable(paths, { fsModule, ResEditModule });
  }
  return { executable: paths.target, developmentIdentity: true };
}

module.exports = {
  DEFAULT_ICON,
  developmentExecutableIsCurrent,
  developmentExecutablePaths,
  prepareDevelopmentExecutable,
};
