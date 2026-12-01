'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

function listInstalledExtensions(codeBin, spawnEnv) {
  const result = spawnSync(
    codeBin,
    ['--list-extensions', '--show-versions'],
    { encoding: 'utf8', timeout: 30000, env: spawnEnv() }
  );
  if (result.error || result.status !== 0) {
    throw new Error(`code --list-extensions failed: ${result.error?.message || result.stderr || result.stdout || result.status}`);
  }
  return result.stdout.split(/\r?\n/).map(line => line.trim().toLowerCase());
}

function ensureBridgeExtensionInstalled(codeBin, agentId, {
  extensionDir,
  spawnEnv,
  broadcast,
}) {
  if (!codeBin) throw new Error('no code shim');

  const pkgPath = path.join(extensionDir, 'package.json');
  if (!fs.existsSync(pkgPath)) throw new Error('bridge extension folder missing');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = pkg.version || '0.0.0';
  const flagFile = path.join(extensionDir, '.installed-version');
  const extensionId = `${pkg.publisher || 'apm'}.${pkg.name}@${version}`.toLowerCase();

  let markerVersion = '';
  try {
    if (fs.existsSync(flagFile)) markerVersion = fs.readFileSync(flagFile, 'utf8').trim();
  } catch { /* keep going */ }

  if (markerVersion === version &&
      listInstalledExtensions(codeBin, spawnEnv).includes(extensionId)) {
    return true;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-bridge-'));
  try {
    const stage = path.join(tmpRoot, 'extension');
    fs.mkdirSync(stage, { recursive: true });

    for (const file of ['package.json', 'extension.js', 'README.md']) {
      const source = path.join(extensionDir, file);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(stage, file));
    }

    const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>
`;
    fs.writeFileSync(path.join(tmpRoot, '[Content_Types].xml'), contentTypes, 'utf8');

    const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${version}" Publisher="${pkg.publisher || 'apm'}"/>
    <DisplayName>${pkg.displayName || pkg.name}</DisplayName>
    <Description xml:space="preserve">${pkg.description || ''}</Description>
    <Tags>apm,copilot</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  </Assets>
</PackageManifest>
`;
    fs.writeFileSync(path.join(tmpRoot, 'extension.vsixmanifest'), manifest, 'utf8');

    const vsixPath = path.join(tmpRoot, `${pkg.name}-${version}.vsix`);
    const zipResult = spawnSync(
      'zip', ['-qr', vsixPath, '.'],
      { cwd: tmpRoot, encoding: 'utf8', timeout: 15000 }
    );
    if (zipResult.status !== 0) {
      throw new Error(`zip failed: ${zipResult.stderr || zipResult.status}`);
    }

    const installResult = spawnSync(
      codeBin, ['--install-extension', vsixPath, '--force'],
      { encoding: 'utf8', timeout: 30000, env: spawnEnv() }
    );
    if (installResult.error || installResult.status !== 0) {
      throw new Error(`code --install-extension failed: ${installResult.error?.message || installResult.stderr || installResult.stdout || installResult.status}`);
    }

    if (!listInstalledExtensions(codeBin, spawnEnv).includes(extensionId)) {
      throw new Error(`code reports ${extensionId} not present after installation`);
    }

    try { fs.writeFileSync(flagFile, version, 'utf8'); } catch { /* marker is only a cache */ }
    broadcast('log', { agentId, level: 'success',
      msg: `Installed ${pkg.name} v${version} into VS Code` });
    return true;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

module.exports = { ensureBridgeExtensionInstalled };
