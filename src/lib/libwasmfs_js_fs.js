/**
 * @license
 * Copyright 2026 The Emscripten Authors
 * SPDX-License-Identifier: MIT
 */

// Conversion layer adapting legacy JS FS backends (libfs.js interface:
// type.mount / node_ops / stream_ops / type.syncfs) to run as WasmFS mount
// points via system/lib/wasmfs/backends/js_fs_backend.cpp.

addToLibrary({
  $wasmfsJSFSNextID: 1,
  $wasmfsJSFSNodes: new Map(),
  $wasmfsJSFSMounts: new Map(),

  $wasmfsJSFSRegisterNode: (node) => {
    var id = wasmfsJSFSNextID++;
    wasmfsJSFSNodes.set(id, { node, stream: null });
    return id;
  },

  $wasmfsJSFSModeToKind: (mode) => {
    if (FS.isDir(mode)) {
      return {{{ cDefs['File::DirectoryKind'] }}};
    }
    if (FS.isLink(mode)) {
      return {{{ cDefs['File::SymlinkKind'] }}};
    }
    if (FS.isFile(mode) || FS.isChrdev(mode)) {
      return {{{ cDefs['File::DataFileKind'] }}};
    }
    return {{{ cDefs['File::UnknownKind'] }}};
  },

  $wasmfsJSFSCleanupMountNodes: (mount) => {
    for (var hash = 0; hash < FS.nameTable.length; hash++) {
      var current = FS.nameTable[hash];
      while (current) {
        var next = current.name_next;
        var root = current;
        while (root.parent !== root) {
          root = root.parent;
        }
        if (root === mount.root || current.mount === mount) {
          FS.destroyNode(current);
        }
        current = next;
      }
    }
  },

  $wasmfsJSFSMount__deps: ['wasmfs_create_js_fs_backend'],
  $wasmfsJSFSMount: (type, opts, mountpoint) => {
    var absMountpoint = PATH_FS.resolve(mountpoint);
    var mount = {
      type,
      opts: opts || {},
      mountpoint: absMountpoint,
      mounts: [],
    };
    var mountRoot = type.mount(mount);
    mountRoot.mount = mount;
    mount.root = mountRoot;
    var rootNodeID = wasmfsJSFSRegisterNode(mountRoot);
    var backendPointer = _wasmfs_create_js_fs_backend(rootNodeID);
    try {
      var res = FS.handleError(withStackSave(() =>
        __wasmfs_mount(stringToUTF8OnStack(mountpoint), backendPointer)
      ));
    } catch (e) {
      wasmfsJSFSNodes.delete(rootNodeID);
      wasmfsJSFSCleanupMountNodes(mount);
      throw e;
    }
    wasmfsJSFSMounts.set(absMountpoint, mount);
    return res;
  },

  $wasmfsJSFSUnmount: (mountpoint) => {
    var absMountpoint = PATH_FS.resolve(mountpoint);
    var mount = wasmfsJSFSMounts.get(absMountpoint);
    if (mount) {
      wasmfsJSFSCleanupMountNodes(mount);
      wasmfsJSFSMounts.delete(absMountpoint);
    }
  },

  $wasmfsJSFSLookupPath__deps: ['_wasmfs_jsfs_lookup_path'],
  $wasmfsJSFSLookupPath: (path, opts = {}) => {
    if (!path) {
      throw new FS.ErrnoError(ENOENT);
    }
    var resolvedPath = PATH_FS.resolve(path);
    var nodeID = withStackSave(() =>
      __wasmfs_jsfs_lookup_path(
        stringToUTF8OnStack(path),
        opts.follow ? 1 : 0,
        opts.parent ? 1 : 0
      )
    );
    if (nodeID < 0) {
      if (-nodeID === ENOENT && opts.noent_okay) {
        return { path: resolvedPath };
      }
      throw new FS.ErrnoError(-nodeID);
    }
    var node = nodeID ? wasmfsJSFSNodes.get(nodeID)?.node : null;
    return {
      path: opts.parent ? PATH.dirname(resolvedPath) : resolvedPath,
      node,
    };
  },

  $wasmfsJSFSSyncFS: (populate, callback) => {
    if (typeof populate === 'function') {
      callback = populate;
      populate = false;
    }

    FS.syncFSRequests++;

    if (FS.syncFSRequests > 1) {
      err(`warning: ${FS.syncFSRequests} FS.syncfs operations in flight at once, probably just doing extra work`);
    }

    var mounts = Array.from(wasmfsJSFSMounts.values());
    var completed = 0;

    function doCallback(errCode) {
#if ASSERTIONS
      assert(FS.syncFSRequests > 0);
#endif
      FS.syncFSRequests--;
      return callback(errCode);
    }

    if (!mounts.length) {
      return doCallback(null);
    }

    function done(errCode) {
      if (errCode) {
        if (!done.errored) {
          done.errored = true;
          return doCallback(errCode);
        }
        return;
      }
      if (++completed >= mounts.length) {
        doCallback(null);
      }
    }

    for (var mount of mounts) {
      if (mount.type.syncfs) {
        mount.type.syncfs(mount, populate, done);
      } else {
        done(null);
      }
    }
  },

  $wasmfsJSFSSetAttr: (entry, attr) => {
    if (!entry) return -ENOENT;
    var stream = entry.stream;
    var node = entry.node;
    var setattr = stream?.stream_ops.setattr;
    var arg = setattr ? stream : node;
    setattr ??= node.node_ops.setattr;
    if (!setattr) return -EPERM;
    try {
      setattr(arg, attr);
    } catch (e) {
      if (e instanceof RangeError) return -EFBIG;
      return -(e.errno || EIO);
    }
    return 0;
  },

  // C++ JSFSBackend -> JS imports

  _wasmfs_jsfs_free_node__sig: 'vi',
  _wasmfs_jsfs_free_node: (nodeID) => {
    wasmfsJSFSNodes.delete(nodeID);
  },

  _wasmfs_jsfs_get_attr__sig: 'iippppp',
  _wasmfs_jsfs_get_attr: (nodeID, kindOut, modeOut, atimeOut, mtimeOut, ctimeOut) => {
    var entry = wasmfsJSFSNodes.get(nodeID);
    if (!entry) return -ENOENT;
    var node = entry.node;
    var attr;
    try {
      attr = node.node_ops.getattr ? node.node_ops.getattr(node) : node;
    } catch (e) {
      return -(e.errno || EIO);
    }
    var mode = attr.mode ?? node.mode;
    var kind = wasmfsJSFSModeToKind(mode);
    var toMs = (t) => t instanceof Date ? t.getTime() : (t || 0);
    {{{ makeSetValue('kindOut', 0, 'kind', 'i32') }}};
    {{{ makeSetValue('modeOut', 0, 'mode', 'i32') }}};
    {{{ makeSetValue('atimeOut', 0, 'toMs(attr.atime)', 'double') }}};
    {{{ makeSetValue('mtimeOut', 0, 'toMs(attr.mtime)', 'double') }}};
    {{{ makeSetValue('ctimeOut', 0, 'toMs(attr.ctime)', 'double') }}};
    return 0;
  },

  _wasmfs_jsfs_set_mode__sig: 'iii',
  _wasmfs_jsfs_set_mode: (nodeID, mode) =>
    wasmfsJSFSSetAttr(wasmfsJSFSNodes.get(nodeID), { mode, ctime: Date.now() }),

  _wasmfs_jsfs_set_times__sig: 'iidd',
  _wasmfs_jsfs_set_times: (nodeID, atimeMs, mtimeMs) => {
    var attr = {};
    if (Number.isFinite(atimeMs)) attr.atime = atimeMs;
    if (Number.isFinite(mtimeMs)) attr.mtime = mtimeMs;
    return wasmfsJSFSSetAttr(wasmfsJSFSNodes.get(nodeID), attr);
  },

  _wasmfs_jsfs_set_ctime__sig: 'iid',
  _wasmfs_jsfs_set_ctime: (nodeID, ctimeMs) =>
    wasmfsJSFSSetAttr(wasmfsJSFSNodes.get(nodeID), { ctime: ctimeMs }),

  _wasmfs_jsfs_get_size__sig: 'ji',
  _wasmfs_jsfs_get_size__i53abi: true,
  _wasmfs_jsfs_get_size: (nodeID) => {
    var entry = wasmfsJSFSNodes.get(nodeID);
    if (!entry) return -ENOENT;
    var stream = entry.stream;
    var node = entry.node;
    try {
      var getattr = stream?.stream_ops.getattr;
      var attr = getattr ? getattr(stream) : node.node_ops.getattr(node);
      return attr.size;
    } catch (e) {
      return -(e.errno || EIO);
    }
  },

  _wasmfs_jsfs_set_size__sig: 'iij',
  _wasmfs_jsfs_set_size__i53abi: true,
  _wasmfs_jsfs_set_size: (nodeID, size) => {
    if (isNaN(size)) return -EFBIG;
    return wasmfsJSFSSetAttr(wasmfsJSFSNodes.get(nodeID), {
      size,
      timestamp: Date.now(),
    });
  },

  _wasmfs_jsfs_open__sig: 'iii',
  _wasmfs_jsfs_open: (nodeID, flags) => {
    var entry = wasmfsJSFSNodes.get(nodeID);
    if (!entry) return -ENOENT;
    var node = entry.node;
    var newStream = {
      node,
      path: FS.getPath(node),
      flags,
      seekable: true,
      position: 0,
      stream_ops: node.stream_ops,
      shared: {},
    };
    try {
      newStream.stream_ops.open?.(newStream);
    } catch (e) {
      return -(e.errno || EIO);
    }
    if (entry.stream) {
      try {
        entry.stream.stream_ops.close?.(entry.stream);
      } catch (e) {}
    }
    entry.stream = newStream;
    return 0;
  },

  _wasmfs_jsfs_close__sig: 'ii',
  _wasmfs_jsfs_close: (nodeID) => {
    var entry = wasmfsJSFSNodes.get(nodeID);
    if (!entry) return 0;
    var stream = entry.stream;
    entry.stream = null;
    if (!stream) return 0;
    try {
      stream.stream_ops.close?.(stream);
    } catch (e) {
      return -(e.errno || EIO);
    }
    return 0;
  },

  _wasmfs_jsfs_read__sig: 'pippj',
  _wasmfs_jsfs_read__i53abi: true,
  _wasmfs_jsfs_read: (nodeID, buf, len, offset) => {
    var entry = wasmfsJSFSNodes.get(nodeID);
    var stream = entry?.stream;
    if (!stream?.stream_ops.read) return -EINVAL;
    try {
      return stream.stream_ops.read(stream, HEAPU8, buf, len, offset);
    } catch (e) {
      return -(e.errno || EIO);
    }
  },

  _wasmfs_jsfs_write__sig: 'pippj',
  _wasmfs_jsfs_write__i53abi: true,
  _wasmfs_jsfs_write: (nodeID, buf, len, offset) => {
    var entry = wasmfsJSFSNodes.get(nodeID);
    var stream = entry?.stream;
    if (!stream?.stream_ops.write) return -EINVAL;
    try {
      return stream.stream_ops.write(stream, HEAPU8, buf, len, offset, false);
    } catch (e) {
      return -(e.errno || EIO);
    }
  },

  _wasmfs_jsfs_flush__sig: 'iii',
#if ASYNCIFY
  _wasmfs_jsfs_flush__async: 'auto',
#endif
  _wasmfs_jsfs_flush: (nodeID, allowSyncFS) => {
    var entry = wasmfsJSFSNodes.get(nodeID);
    if (!entry) return 0;
    var stream = entry.stream;
    var node = entry.node;
    var rtn = 0;
    if (stream?.stream_ops.fsync) {
      try {
        rtn = stream.stream_ops.fsync(stream) || 0;
      } catch (e) {
        return -(e.errno || EIO);
      }
    }
#if ASYNCIFY
    if (allowSyncFS) {
      var root = node;
      while (root.parent !== root) {
        root = root.parent;
      }
      var mount = root.mount;
      if (mount?.type.syncfs) {
        return new Promise((resolve) => {
          mount.type.syncfs(mount, false, (err) => resolve(err ? -EIO : rtn));
        });
      }
    }
#endif
    return rtn;
  },

  _wasmfs_jsfs_lookup__sig: 'iip',
  _wasmfs_jsfs_lookup: (parentID, namePtr) => {
    var parent = wasmfsJSFSNodes.get(parentID)?.node;
    if (!parent) return -ENOENT;
    var name = UTF8ToString(namePtr);
    try {
      var child = FS.lookupNode(parent, name);
      return wasmfsJSFSRegisterNode(child);
    } catch (e) {
      return -(e.errno || ENOENT);
    }
  },

  _wasmfs_jsfs_mknod__sig: 'iipii',
  _wasmfs_jsfs_mknod: (parentID, namePtr, mode, dev) => {
    var parent = wasmfsJSFSNodes.get(parentID)?.node;
    if (!parent) return -ENOENT;
    var name = UTF8ToString(namePtr);
    if (!parent.node_ops.mknod) return -EPERM;
    try {
      var child = parent.node_ops.mknod(parent, name, mode, dev);
      return wasmfsJSFSRegisterNode(child);
    } catch (e) {
      return -(e.errno || EIO);
    }
  },

  _wasmfs_jsfs_symlink__sig: 'iipp',
  _wasmfs_jsfs_symlink: (parentID, namePtr, targetPtr) => {
    var parent = wasmfsJSFSNodes.get(parentID)?.node;
    if (!parent) return -ENOENT;
    var name = UTF8ToString(namePtr);
    var target = UTF8ToString(targetPtr);
    if (!parent.node_ops.symlink) return -EPERM;
    try {
      var child = parent.node_ops.symlink(parent, name, target);
      if (!child) {
        child = FS.lookupNode(parent, name);
      }
      return wasmfsJSFSRegisterNode(child);
    } catch (e) {
      return -(e.errno || EIO);
    }
  },

  _wasmfs_jsfs_readlink__sig: 'iipp',
  _wasmfs_jsfs_readlink: (nodeID, bufPtr, bufsize) => {
    var node = wasmfsJSFSNodes.get(nodeID)?.node;
    if (!node?.node_ops.readlink) return -EINVAL;
    try {
      var target = node.node_ops.readlink(node);
      return stringToUTF8(target, bufPtr, bufsize);
    } catch (e) {
      return -(e.errno || EIO);
    }
  },

  _wasmfs_jsfs_remove_child__sig: 'iip',
  _wasmfs_jsfs_remove_child: (parentID, namePtr) => {
    var parent = wasmfsJSFSNodes.get(parentID)?.node;
    if (!parent) return -ENOENT;
    var name = UTF8ToString(namePtr);
    var child;
    try {
      child = FS.lookupNode(parent, name);
    } catch (e) {
      if (e.errno === ENOENT) return 0;
      return -(e.errno || EIO);
    }
    try {
      if (FS.isDir(child.mode)) {
        if (!parent.node_ops.rmdir) return -EPERM;
        parent.node_ops.rmdir(parent, name);
      } else {
        if (!parent.node_ops.unlink) return -EPERM;
        parent.node_ops.unlink(parent, name);
      }
    } catch (e) {
      return -(e.errno || EIO);
    }
    FS.destroyNode(child);
    return 0;
  },

  _wasmfs_jsfs_rename__sig: 'iiip',
  _wasmfs_jsfs_rename: (oldNodeID, newDirID, newNamePtr) => {
    var oldNode = wasmfsJSFSNodes.get(oldNodeID)?.node;
    var newDir = wasmfsJSFSNodes.get(newDirID)?.node;
    if (!oldNode || !newDir) return -ENOENT;
    var oldDir = oldNode.parent;
    var newName = UTF8ToString(newNamePtr);
    if (!oldDir.node_ops.rename) return -EPERM;
    var newNode;
    try {
      newNode = FS.lookupNode(newDir, newName);
    } catch (e) {}
    FS.hashRemoveNode(oldNode);
    try {
      oldDir.node_ops.rename(oldNode, newDir, newName);
      if (newNode) {
        FS.hashRemoveNode(newNode);
      }
      oldNode.parent = newDir;
    } catch (e) {
      return -(e.errno || EIO);
    } finally {
      FS.hashAddNode(oldNode);
    }
    return 0;
  },

  _wasmfs_jsfs_readdir__sig: 'iip',
  _wasmfs_jsfs_readdir__deps: ['_wasmfs_jsfs_record_dirent'],
  _wasmfs_jsfs_readdir: (dirID, entriesVec) => {
    var dir = wasmfsJSFSNodes.get(dirID)?.node;
    if (!dir?.node_ops.readdir) return -ENOTDIR;
    try {
      var names = dir.node_ops.readdir(dir);
      for (var name of names) {
        if (name === '.' || name === '..') continue;
        var type = {{{ cDefs['File::UnknownKind'] }}};
        try {
          var child = FS.lookupNode(dir, name);
          type = wasmfsJSFSModeToKind(child.mode);
        } catch (e) {}
        var sp = stackSave();
        __wasmfs_jsfs_record_dirent(entriesVec, stringToUTF8OnStack(name), type);
        stackRestore(sp);
      }
    } catch (e) {
      return -(e.errno || EIO);
    }
    return 0;
  },
});
