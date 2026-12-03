const { contextBridge, ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');
const { toFsPath, isSafeFilesystemPath } = require('../common/path-utils');

function isSafePath(targetPath) {
  return isSafeFilesystemPath(targetPath, [
    path.resolve(__dirname, '..', '..'),
    process.resourcesPath
  ]);
}

function assertSafePath(targetPath) {
  if (!isSafePath(targetPath)) {
    throw new Error('Access denied: unsafe or restricted path');
  }
}

function serializeStat(s) {
  const isDir = typeof s.isDirectory === 'function' ? s.isDirectory() : false;
  const isFile = typeof s.isFile === 'function' ? s.isFile() : false;
  return {
    isDirectory: () => isDir,
    isFile: () => isFile,
    size: s.size,
    mtime: s.mtime,
    mtimeMs: s.mtimeMs
  };
}

function mapDirents(entries, opts) {
  if (opts && opts.withFileTypes && Array.isArray(entries)) {
    return entries.map(d => {
      if (d && typeof d === 'object' && typeof d.name === 'string') {
        const isDir = typeof d.isDirectory === 'function' ? d.isDirectory() : false;
        const isFile = typeof d.isFile === 'function' ? d.isFile() : false;
        return { name: d.name, isDirectory: () => isDir, isFile: () => isFile };
      }
      return d;
    });
  }
  return entries;
}

const listenerMap = new Map();

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  cwd: () => process.cwd(),
  versions: process.versions,
  ipcRenderer: {
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
    send: (channel, ...args) => ipcRenderer.send(channel, ...args),
    on: (channel, func) => {
      if (typeof func !== 'function') return;
      const wrapped = (_event, ...args) => func({}, ...args);
      if (!listenerMap.has(channel)) listenerMap.set(channel, []);
      listenerMap.get(channel).push({ orig: func, wrapped });
      ipcRenderer.on(channel, wrapped);
    },
    removeAllListeners: (channel) => {
      listenerMap.delete(channel);
      ipcRenderer.removeAllListeners(channel);
    }
  },
  fs: {
    existsSync: (p) => { try { return isSafePath(p) && fs.existsSync(toFsPath(p)); } catch (_) { return false; } },
    readFileSync: (p, opts) => { assertSafePath(p); return fs.readFileSync(toFsPath(p), opts); },
    writeFileSync: (p, data, opts) => { assertSafePath(p); return fs.writeFileSync(toFsPath(p), data, opts); },
    readdirSync: (p, opts) => { assertSafePath(p); return mapDirents(fs.readdirSync(toFsPath(p), opts), opts); },
    mkdirSync: (p, opts) => { assertSafePath(p); return fs.mkdirSync(toFsPath(p), opts); },
    unlinkSync: (p) => { assertSafePath(p); return fs.unlinkSync(toFsPath(p)); },
    statSync: (p) => { assertSafePath(p); return serializeStat(fs.statSync(toFsPath(p))); },
    promises: {
      readFile: (p, opts) => { assertSafePath(p); return fs.promises.readFile(toFsPath(p), opts); },
      writeFile: (p, data, opts) => { assertSafePath(p); return fs.promises.writeFile(toFsPath(p), data, opts); },
      mkdir: (p, opts) => { assertSafePath(p); return fs.promises.mkdir(toFsPath(p), opts); },
      readdir: async (p, opts) => { assertSafePath(p); return mapDirents(await fs.promises.readdir(toFsPath(p), opts), opts); },
      stat: async (p) => { assertSafePath(p); return serializeStat(await fs.promises.stat(toFsPath(p))); },
      access: (p, mode) => { assertSafePath(p); return fs.promises.access(toFsPath(p), mode); },
      unlink: (p) => { assertSafePath(p); return fs.promises.unlink(toFsPath(p)); }
    }
  },
  path: {
    sep: path.sep,
    join: (...args) => path.join(...args),
    resolve: (...args) => path.resolve(...args),
    dirname: (p) => path.dirname(p),
    basename: (p, ext) => path.basename(p, ext),
    extname: (p) => path.extname(p),
    relative: (from, to) => path.relative(from, to),
    isAbsolute: (p) => path.isAbsolute(p)
  },
  shell: {
    openExternal: (url) => ipcRenderer.invoke('open-external', url)
  }
});
