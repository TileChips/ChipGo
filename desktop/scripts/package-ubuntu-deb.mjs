import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyDistribution} from './verify-distribution.mjs';
import {buildComponentSet, channel} from './build-component-set.mjs';
import security from '../src/setup/toolchain-manifest.cjs';
import staging from '../src/setup/stage-toolchain.cjs';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const resources = path.join(desktop,'build','ubuntu-setup');
const appPath = 'opt/chipgo';
const target = 'linux-x64';

export async function packageUbuntuDeb({work, appDir, output, mode, appVersion, toolchainVersion = appVersion, manifest, publicKey, volumeDir, privateCollaborators = false}) {
  if (!['online','offline'].includes(mode)) throw new Error('Invalid Ubuntu package mode');
  const {components} = security.verifySetupToolchain(manifest,{appVersion:toolchainVersion,target,publicKey,requireManuals:true});
  const payload = path.join(work,'debian');
  const app = path.join(payload,appPath);
  const setup = path.join(app,'resources','eda-setup');
  const control = path.join(payload,'DEBIAN');
  await fs.mkdir(path.dirname(app),{recursive:true,mode:0o755});
  await fs.rename(appDir, app);
  await fs.mkdir(setup,{recursive:true,mode:0o755});
  await fs.writeFile(path.join(setup,'mode.txt'),mode+'\n',{mode:0o644});
  await fs.writeFile(path.join(setup,'toolchain-linux-x64.json'),JSON.stringify(manifest)+'\n',{mode:0o644});

  verifyDistribution(path.join(app,'resources'),privateCollaborators,{target});
  if (mode === 'offline') {
    const embedded = path.join(setup,'offline-volumes');
    const cacheDir = path.join(work,'verified-volumes');
    await staging.stageToolchain(manifest,{publicKey,appVersion:toolchainVersion,target,cacheDir,
      mode:volumeDir ? 'offline' : 'online',volumeDir});
    await fs.mkdir(embedded,{mode:0o755});
    for (const part of components.flatMap(component => component.parts)) {
      const packaged = path.join(embedded,security.localAssetName(part.name));
      await fs.link(path.join(cacheDir,part.sha256),packaged);
      await fs.chmod(packaged,0o644);
    }
  }

  // The Debian payload gains its final setup mode, manifest and optional
  // volumes here, after electron-builder has staged the desktop resources.
  if ((await fs.readdir(path.join(app,'resources'))).includes('app.asar')) {
    buildComponentSet(path.join(app,'resources'),{target,channel,finalizing:'engine'});
  }

  const staticFiles = [
    [path.join(resources,'org.agenticeda.studio.apparmor'),'etc/apparmor.d/org.agenticeda.studio'],
    [path.join(resources,'org.agenticeda.studio.desktop'),'usr/share/applications/org.agenticeda.studio.desktop'],
    [path.join(desktop,'assets','icon.png'),'usr/share/icons/hicolor/512x512/apps/org.agenticeda.studio.png'],
  ];
  for (const [source,relative] of staticFiles) {
    const destination = path.join(payload,relative);
    await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o755});
    await fs.copyFile(source,destination);
    await fs.chmod(destination,0o644);
  }
  await fs.mkdir(control,{mode:0o755});
  await fs.writeFile(path.join(control,'control'),[
    'Package: chipgo',
    'Version: '+appVersion.replace('-','~'),
    'Architecture: amd64',
    'Section: electronics',
    'Priority: optional',
    'Maintainer: ChipGO <EricYXZ@users.noreply.github.com>',
    'Depends: apparmor, fonts-noto-cjk, pkexec, polkitd, python3, libasound2t64, libgbm1, libgtk-3-0t64, libnss3, libsecret-1-0, libxss1',
    'Recommends: dbus-user-session, gnome-keyring | org.freedesktop.secrets',
    'Description: ChipGO design workbench',
    '',
  ].join('\n'),{mode:0o644});
  await fs.writeFile(path.join(control,'conffiles'),'/etc/apparmor.d/org.agenticeda.studio\n',{mode:0o644});
  // dpkg executes these shebangs directly, including packages built from Windows checkouts.
  for (const script of ['preinst','postinst','prerm']) {
    const file = path.join(control,script);
    const source = await fs.readFile(path.join(resources,script),'utf8');
    await fs.writeFile(file,source.replace(/\r\n/g,'\n'),{mode:0o755});
  }
  execFileSync('/usr/bin/dpkg-deb',['--root-owner-group','-Zxz','-z1','--threads-max=2','--build',payload,output],
    {stdio:'inherit'});
  if ((await fs.stat(output)).size > security.MAX_ASSET_BYTES) throw new Error('Ubuntu package exceeds the release asset limit');
  return output;
}
