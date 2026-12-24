const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const https = require('https');
const os = require('os');
const { execSync, spawn } = require('child_process');
const multer = require('multer');
const { ZipArchive } = require('archiver');

const uploadTempDir = path.join(os.tmpdir(), 'giffu-entrega-uploads');
try { fs.mkdirSync(uploadTempDir, { recursive: true }); } catch (e) {}

// Limpa arquivos temporários antigos deixados em /tmp por reinicializações do container para recuperar espaço em disco
try {
  const tmpFiles = fs.readdirSync(uploadTempDir);
  for (const f of tmpFiles) {
    try { fs.unlinkSync(path.join(uploadTempDir, f)); } catch (e) {}
  }
} catch (e) {}

const upload = multer({
  dest: uploadTempDir,
  limits: { fileSize: 10 * 1024 * 1024 * 1024 } // 10 GB
});

// Tratamento global de exceções e rejeições para proteger o processo Node contra quedas em produção (Railway/Docker)
process.on('uncaughtException', (err) => {
  console.error('[Process] Exceção não capturada interceptada para prevenir queda do servidor:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Rejeição assíncrona não tratada interceptada:', reason);
});

const app = express();
const PORT = process.env.PORT || 3000;

// Permite trust proxy para plataformas de hospedagem em nuvem (Railway, Render, Fly, Nginx, Cloudflare)
app.set('trust proxy', 1);

// Headers HTTP de proteção essencial contra clickjacking, MIME sniffing e XSS
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  next();
});

app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// Bloqueia qualquer tentativa de acesso HTTP direto a arquivos de dados ou JSONs internos (exceto manifest.json do PWA)
app.use((req, res, next) => {
  const reqPath = (req.path || '').toLowerCase();
  if (reqPath === '/manifest.json') {
    return next();
  }
  if (reqPath.startsWith('/data') || (reqPath.endsWith('.json') && !reqPath.startsWith('/api/'))) {
    return res.status(403).json({ error: 'Acesso negado' });
  }
  next();
});

app.get(['/favicon.ico', '/favicon.svg'], (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.sendFile(path.join(__dirname, 'public', 'assets', 'Cloud_Entrega.svg'));
});

app.use(express.static(path.join(__dirname, 'public')));

// Database helpers (fallback seguro sem gravar texto puro)
function readDB() {
  const currentYear = new Date().getFullYear().toString();
  return { settings: {}, years: [currentYear], projects: [], comments: [] };
}

function writeDB() {
  return true;
}

function generateSlug(text) {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // remove accents
    .replace(/\s+/g, '_')                              // replace spaces with _
    .replace(/[^a-z0-9_-]/g, '')                       // remove invalid chars
    .replace(/_+/g, '_');                              // collapse multiple _
}

function classifyResolution(input, height) {
  if (typeof input === 'number' && typeof height === 'number') {
    const p = Math.min(input, height);
    if (p >= 3841) return 'ULTRA';
    if (p >= 1441) return '4K';
    if (p >= 721) return 'FHD';
    if (p >= 561) return 'HD';
    return 'SD';
  }
  if (typeof input === 'number') {
    const p = input;
    if (p >= 3841) return 'ULTRA';
    if (p >= 1441) return '4K';
    if (p >= 721) return 'FHD';
    if (p >= 561) return 'HD';
    return 'SD';
  }
  const str = String(input || '').toUpperCase();
  if (['ULTRA', '4K', 'FHD', 'HD', 'SD'].includes(str)) return str;
  if (str.includes('8K') || str.includes('4320') || str.includes('ULTRA')) return 'ULTRA';
  if (str.includes('4K') || str.includes('2160') || str.includes('3840') || str.includes('UHD')) return '4K';
  if (str.includes('FHD') || str.includes('1080') || str.includes('1440') || str.includes('FULL HD') || str.includes('2K')) return 'FHD';
  if (str.includes('HD') || str.includes('720')) return 'HD';
  if (str.includes('SD') || str.includes('480') || str.includes('360') || str.includes('540')) return 'SD';
  const match = str.match(/(\d{3,4})P?/);
  if (match) {
    const p = parseInt(match[1], 10);
    if (p >= 3841) return 'ULTRA';
    if (p >= 1441) return '4K';
    if (p >= 721) return 'FHD';
    if (p >= 561) return 'HD';
    return 'SD';
  }
  return 'FHD';
}

// Storage & Multi-Tenant Databases
const storage = require('./storage');

function extractSlugOrCodeFromUrl(urlStr) {
  try {
    const parsed = new URL(urlStr, 'http://localhost');
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (!parts.length || parts[0] === 'author') {
      const targetParam = parsed.searchParams.get('video') || parsed.searchParams.get('folder') || parsed.searchParams.get('pasta') || parsed.searchParams.get('project');
      return targetParam || null;
    }
    if (['api', 'assets', 'css', 'js', 'privacidade', 'privacy', 'termos', 'terms'].includes(parts[0])) return null;
    if (parts[0] === 'entrega' && parts[1]) return parts[1];
    if (/^\d{4}$/.test(parts[0]) && parts[1]) return parts[1];
    return parts[0];
  } catch (e) {}
  return null;
}

// Authentication (real Google login + signed sessions)
const { createAuth } = require('./auth');
const auth = createAuth(storage);
const { requireAuthor, requireUser } = auth;
auth.register(app);

// Google Drive API (espelhamento + streaming)
const google = require('./google');
const driveApi = require('./drive');
const cloudStorage = require('./cloudStorage');

// Espelha a pasta do projeto: API oficial do Drive usando estritamente a conta conectada do autor ou provedor multi-cloud
async function mirrorProject(project, userDb) {
  const provider = cloudStorage.detectProvider(project.driveLink);
  if (provider && provider !== 'google') {
    return await cloudStorage.mirrorProject(project, userDb, classifyResolution);
  }

  // Google Drive (com suporte tanto à conta principal quanto a contas adicionais conectadas)
  const user = userDb || (project.userId ? storage.getUserDb(project.userId) : null);
  const hasPrimaryTokens = Boolean(user && user.driveTokens && user.driveTokens.refresh_token);
  const hasSecondaryTokens = Boolean(
    user && project.accountId && project.accountId !== 'primary-google' &&
    Array.isArray(user.connectedAccounts) &&
    user.connectedAccounts.some(a => a.id === project.accountId && a.provider === 'google' && a.driveTokens && a.driveTokens.refresh_token)
  );
  if (user && (hasPrimaryTokens || hasSecondaryTokens)) {
    const driveCtx = (project.accountId && project.accountId !== 'primary-google')
      ? google.makeAccountContext(user, project.accountId)
      : user;
    const r = await driveApi.mirrorFolder(driveCtx, project.driveLink, classifyResolution);
    project.driveFolderId = r.folderId;
    project.driveFolderName = r.folderName;
    delete project.resolvedDrivePath;
    project.cloudProvider = 'google';
    project.folders = r.folders || [];
    project.videos = r.videos;
    project.lastSyncedAt = new Date().toISOString();

    const isLoose = Boolean(r.isFile || cloudStorage.isLinkAFile(project.driveLink));
    if (isLoose) {
      project.isFile = true;
      project.isIsolatedFile = true;
      if (r.videos && r.videos[0]) {
        project.fileType = r.videos[0].itemType || r.videos[0].type || 'file';
        project.fileExt = (r.videos[0].fileName || r.folderName || '').split('.').pop() || '';
      }
    }

    return { source: 'api', resolvedFolder: r.folderName, detected: r.videos.length, foldersCount: (r.folders || []).length, isFile: isLoose };
  }

  const err = new Error('Sua conta do Google Drive não está conectada. Faça login com o Google para autorizar o acesso ao seu Google Drive.');
  err.code = 'DRIVE_NOT_CONNECTED';
  err.status = 403;
  throw err;
}

function applyMirror(target, draft) {
  target.driveLink = draft.driveLink;
  target.driveFolderId = draft.driveFolderId;
  target.driveFolderName = draft.driveFolderName;
  target.cloudProvider = draft.cloudProvider || 'google';
  target.cloudSharedUrl = draft.cloudSharedUrl;
  if (draft.isFile !== undefined) target.isFile = draft.isFile;
  if (draft.isIsolatedFile !== undefined) target.isIsolatedFile = draft.isIsolatedFile;
  if (draft.fileType !== undefined) target.fileType = draft.fileType;
  if (draft.fileExt !== undefined) target.fileExt = draft.fileExt;

  // Preserva shortCodes, allowComments, allowShare, hideBrandName, password, color, customizações e ordem existentes de pastas e arquivos/vídeos
  const oldFoldersMap = new Map((target.folders || []).map((f, idx) => [f.id, { ...f, _prevIdx: idx }]));
  (draft.folders || []).forEach(f => {
    const prev = oldFoldersMap.get(f.id);
    if (!prev) return;
    if (!f.shortCode && prev.shortCode) f.shortCode = prev.shortCode;
    if (f.allowComments === undefined && prev.allowComments !== undefined) f.allowComments = prev.allowComments;
    if (f.allowShare === undefined && prev.allowShare !== undefined) f.allowShare = prev.allowShare;
    if (f.hideBrandName === undefined && prev.hideBrandName !== undefined) f.hideBrandName = prev.hideBrandName;
    if (f.password === undefined && prev.password) f.password = prev.password;
    if (f.color === undefined && prev.color) f.color = prev.color;
    if (f.photoMosaic === undefined && prev.photoMosaic !== undefined) f.photoMosaic = prev.photoMosaic;
    ['customTitle', 'customSubtitle', 'customLogoUrl', 'customTheme', 'allowClientViewSwitch', 'showPageHeader', 'fastPhotoPreview', 'customUrl', 'sortOrder', 'coverPhotoId'].forEach(k => {
      if (f[k] === undefined && prev[k] !== undefined) f[k] = prev[k];
    });
    f._prevOrder = (typeof prev.sortOrder === 'number') ? prev.sortOrder : prev._prevIdx;
  });

  if ((target.folders || []).some(f => typeof f.sortOrder === 'number')) {
    (draft.folders || []).sort((a, b) => {
      const oa = (typeof a._prevOrder === 'number') ? a._prevOrder : 999999;
      const ob = (typeof b._prevOrder === 'number') ? b._prevOrder : 999999;
      return oa - ob;
    });
  }
  (draft.folders || []).forEach(f => { delete f._prevOrder; });

  const oldVideosMap = new Map((target.videos || []).map((v, idx) => [v.driveFileId || v.id, { ...v, _prevIdx: idx }]));
  (draft.videos || []).forEach(v => {
    const key = v.driveFileId || v.id;
    const prev = oldVideosMap.get(key);
    if (!prev) {
      const persistedCover = resolvePersistedCustomCoverUrl(v.id, v.driveFileId);
      if (persistedCover) {
        v.customThumbnailUrl = persistedCover;
        v.coverUrl = persistedCover;
        v.thumbnailUrl = persistedCover;
        v.hasCustomCover = true;
      }
      return;
    }
    if (!v.shortCode && prev.shortCode) v.shortCode = prev.shortCode;
    if (v.allowComments === undefined && prev.allowComments !== undefined) v.allowComments = prev.allowComments;
    if (v.allowShare === undefined && prev.allowShare !== undefined) v.allowShare = prev.allowShare;
    if (v.hideBrandName === undefined && prev.hideBrandName !== undefined) v.hideBrandName = prev.hideBrandName;
    if (v.password === undefined && prev.password) v.password = prev.password;
    if (v.color === undefined && prev.color) v.color = prev.color;
    const prevCover = prev.customThumbnailUrl || prev.coverUrl || resolvePersistedCustomCoverUrl(v.id, v.driveFileId);
    if (prevCover) {
      v.customThumbnailUrl = prevCover;
      v.coverUrl = prev.coverUrl || prevCover;
      v.thumbnailUrl = prevCover;
      v.hasCustomCover = true;
    }
    if ((!v.width || !v.height) && prev.width && prev.height) {
      v.width = prev.width;
      v.height = prev.height;
      if (!v.dimensions && prev.dimensions) v.dimensions = prev.dimensions;
    }
    if (!v.sizeBytes && prev.sizeBytes) {
      v.sizeBytes = prev.sizeBytes;
    }
    if (v.sortOrder === undefined && prev.sortOrder !== undefined) {
      v.sortOrder = prev.sortOrder;
    }
    v._prevOrder = (typeof prev.sortOrder === 'number') ? prev.sortOrder : prev._prevIdx;
  });

  if ((target.videos || []).some(v => typeof v.sortOrder === 'number')) {
    (draft.videos || []).sort((a, b) => {
      const oa = (typeof a._prevOrder === 'number') ? a._prevOrder : 999999;
      const ob = (typeof b._prevOrder === 'number') ? b._prevOrder : 999999;
      return oa - ob;
    });
  }
  (draft.videos || []).forEach(v => { delete v._prevOrder; });

  target.folders = draft.folders || [];
  target.videos = draft.videos || [];
  delete target.removedDriveFileIds;
  ['resolvedDrivePath', 'driveFolderId', 'driveFolderName', 'lastSyncedAt'].forEach(k => {
    if (draft[k] === undefined) delete target[k];
    else target[k] = draft[k];
  });
}

function mirrorErrorStatus(err) {
  if (err.code === 'DRIVE_NOT_CONNECTED') return 403;
  if ([400, 401, 403, 404].includes(err.status)) return err.status;
  if (err.code === 'DRIVE_NOT_OWNER_OR_EDITOR' || err.code === 'DRIVE_FORBIDDEN') return 403;
  if (err.code === 'DRIVE_NOT_FOUND') return 404;
  if (err.code === 'DRIVE_BAD_LINK') return 400;
  return 502;
}

// Helpers de verificação de propriedade e desbloqueio de senha de diretório, pastas e arquivos
function isProjectOwnerUser(user, ownerUserId, ownerDb) {
  if (!user) return false;
  if (ownerUserId && user.id === ownerUserId) return true;
  const userEmail = user.email ? String(user.email).trim().toLowerCase() : '';
  const dbEmail = ownerDb && ownerDb.user && ownerDb.user.email
    ? String(ownerDb.user.email).trim().toLowerCase()
    : '';
  return Boolean(userEmail && dbEmail && userEmail === dbEmail);
}

function isScopeAuthorized(req, scope, ownerUserId, ownerDb) {
  if (!scope) return true;
  const pwd = scope.password ? String(scope.password).trim() : '';
  if (!pwd) return true;
  if (isProjectOwnerUser(req.user, ownerUserId, ownerDb)) return true;

  const candidates = [scope.id, scope.shortCode, scope.slug, scope.driveFileId].filter(Boolean);
  if (auth && typeof auth.hasPasswordUnlock === 'function') {
    for (const c of candidates) {
      if (auth.hasPasswordUnlock(req, c)) return true;
    }
  }

  const providedPwd = (req.query && req.query.pwd) || (req.body && req.body.password) || req.headers['x-project-password'];
  if (providedPwd) {
    const pStr = String(providedPwd).trim();
    const isMatch = (auth && typeof auth.safeEqual === 'function')
      ? auth.safeEqual(pStr, pwd)
      : (pStr === pwd);
    if (isMatch) return true;
  }
  return false;
}

function isProjectAccessAuthorized(req, project, ownerUserId, ownerDb) {
  if (!project) return false;
  const pwd = project.password ? String(project.password).trim() : '';
  if (!pwd) return true;
  return isScopeAuthorized(req, {
    scopeType: 'project',
    id: project.id,
    shortCode: project.shortCode,
    slug: project.slug,
    password: pwd
  }, ownerUserId, ownerDb);
}

function isFolderAccessAuthorized(req, folderOrId, project, ownerUserId, ownerDb, scopedFolderId = null) {
  if (!project) return false;
  if (isProjectOwnerUser(req.user, ownerUserId, ownerDb)) return true;
  const chain = storage.getFolderPasswordChain(folderOrId, project, scopedFolderId);
  if (chain.length === 0) return true;
  // Quando é acesso direto à pasta escopada, o escopo imediato governante (chain[0]) desbloqueia a pasta
  if (scopedFolderId && (folderOrId === scopedFolderId || (folderOrId && folderOrId.id === scopedFolderId))) {
    return isScopeAuthorized(req, chain[0], ownerUserId, ownerDb);
  }
  return chain.every(s => isScopeAuthorized(req, s, ownerUserId, ownerDb));
}

function isVideoAccessAuthorized(req, videoOrId, project, ownerUserId, ownerDb) {
  if (!project) return false;
  if (isProjectOwnerUser(req.user, ownerUserId, ownerDb)) return true;
  const chain = storage.getVideoPasswordChain(videoOrId, project);
  if (chain.length === 0) return true;
  // O escopo governante mais específico (chain[0]: senha do próprio arquivo, ou da pasta-pai, ou do diretório-pai)
  // deve estar desbloqueado.
  return isScopeAuthorized(req, chain[0], ownerUserId, ownerDb);
}

function sanitizeVideoForClient(v) {
  if (!v || typeof v !== 'object') return v;
  const copy = { ...v };
  delete copy.localPath;
  delete copy.password;
  return copy;
}

function buildSafeClientPayload(req, { project, userDb, userId, type = 'project', code = null, folderId = null, videoId = null, includeResolvedTarget = false }) {
  let rootLocked = false;
  let lockedTargetType = type || 'project';
  let lockedTargetName = project.name;
  let lockedFolderId = folderId || null;
  let lockedVideoId = videoId || null;

  if (type === 'file' && videoId) {
    const targetVid = (project.videos || []).find(v => v.id === videoId || v.shortCode === code || v.driveFileId === videoId);
    const vChain = storage.getVideoPasswordChain(targetVid || videoId, project);
    if (vChain.length > 0 && !isScopeAuthorized(req, vChain[0], userId, userDb)) {
      rootLocked = true;
      lockedTargetType = 'file';
      lockedTargetName = (targetVid && (targetVid.title || targetVid.fileName)) || project.name;
      lockedVideoId = targetVid ? targetVid.id : videoId;
    }
  } else if (type === 'folder' && folderId) {
    const targetFolder = (project.folders || []).find(f => f.id === folderId || f.shortCode === code || (f.customUrl && f.customUrl === code));
    const fChain = storage.getFolderPasswordChain(targetFolder || folderId, project, folderId);
    if (fChain.length > 0 && !isScopeAuthorized(req, fChain[0], userId, userDb)) {
      rootLocked = true;
      lockedTargetType = 'folder';
      lockedTargetName = (targetFolder && (targetFolder.customTitle || targetFolder.name)) || project.name;
      lockedFolderId = targetFolder ? targetFolder.id : folderId;
    }
  } else {
    const hasProjPassword = Boolean(project.password && String(project.password).trim());
    if (hasProjPassword && !isProjectAccessAuthorized(req, project, userId, userDb)) {
      rootLocked = true;
      lockedTargetType = 'project';
      lockedTargetName = project.customTitle || project.name;
    }
  }

  let safeProject;
  let filteredComments = [];

  if (rootLocked) {
    const lockedFolObj = lockedFolderId ? (project.folders || []).find(f => f.id === lockedFolderId) : null;
    safeProject = {
      id: project.id,
      name: project.name,
      slug: project.slug,
      shortCode: project.shortCode,
      customUrl: project.customUrl || '',
      customTitle: (lockedFolObj && lockedFolObj.customTitle) || project.customTitle || '',
      customSubtitle: (lockedFolObj && lockedFolObj.customSubtitle) || project.customSubtitle || '',
      customLogoUrl: (lockedFolObj && lockedFolObj.customLogoUrl) || project.customLogoUrl || '',
      customTheme: (lockedFolObj && lockedFolObj.customTheme) || project.customTheme || 'dark',
      showPageHeader: (lockedFolObj && lockedFolObj.showPageHeader !== undefined)
        ? Boolean(lockedFolObj.showPageHeader)
        : Boolean(project.showPageHeader),
      fastPhotoPreview: (lockedFolObj && lockedFolObj.fastPhotoPreview !== undefined)
        ? Boolean(lockedFolObj.fastPhotoPreview)
        : (project.fastPhotoPreview !== false),
      allowClientViewSwitch: (lockedFolObj && lockedFolObj.allowClientViewSwitch !== undefined)
        ? lockedFolObj.allowClientViewSwitch
        : Boolean(project.allowClientViewSwitch),
      photoMosaic: (lockedFolObj && lockedFolObj.photoMosaic !== undefined)
        ? lockedFolObj.photoMosaic
        : (project.photoMosaic !== false),
      year: project.year,
      category: project.category,
      hideBrandName: project.hideBrandName,
      allowComments: project.allowComments,
      password: true,
      isLocked: true,
      lockedTargetType,
      lockedTargetName,
      lockedFolderId,
      lockedVideoId,
      videos: [],
      folders: []
    };
  } else {
    let rawFolders = Array.isArray(project.folders) ? [...project.folders] : [];
    let rawVideos = Array.isArray(project.videos) ? [...project.videos] : [];

    if (type === 'file' && videoId) {
      rawVideos = rawVideos.filter(v => v.id === videoId || v.shortCode === code || v.driveFileId === videoId);
      rawFolders = [];
    } else if (type === 'folder' && folderId) {
      const folderSet = new Set([folderId]);
      let added = true;
      while (added) {
        added = false;
        for (const f of rawFolders) {
          if (folderSet.has(f.parentId) && !folderSet.has(f.id)) {
            folderSet.add(f.id);
            added = true;
          }
        }
      }
      rawFolders = rawFolders.filter(f => folderSet.has(f.id));
      rawVideos = rawVideos.filter(v => folderSet.has(v.driveFolderId || v.folderId));
    }

    const scopedRootId = (type === 'folder' && folderId) ? folderId : null;

    // 1. Identifica subpastas que possuem senha própria ainda não desbloqueada
    const ownLockedFolderIds = new Set();
    for (const f of rawFolders) {
      if (scopedRootId && f.id === scopedRootId) continue;
      const fPwd = f.password ? String(f.password).trim() : '';
      if (fPwd) {
        const fScope = { scopeType: 'folder', id: f.id, shortCode: f.shortCode, password: fPwd };
        if (!isScopeAuthorized(req, fScope, userId, userDb)) {
          ownLockedFolderIds.add(f.id);
        }
      }
    }

    // 2. Identifica pastas descendentes de uma pasta bloqueada (não devem ser expostas antes do desbloqueio do pai)
    const foldersById = new Map(rawFolders.map(f => [f.id, f]));
    const hiddenDescendantFolderIds = new Set();
    for (const f of rawFolders) {
      let curParentId = f.parentId;
      const visited = new Set([f.id]);
      while (curParentId && !visited.has(curParentId)) {
        visited.add(curParentId);
        if (ownLockedFolderIds.has(curParentId)) {
          hiddenDescendantFolderIds.add(f.id);
          break;
        }
        if (scopedRootId && curParentId === scopedRootId) break;
        const pObj = foldersById.get(curParentId);
        curParentId = pObj ? pObj.parentId : null;
      }
    }

    const allowedFolders = rawFolders
      .filter(f => !hiddenDescendantFolderIds.has(f.id))
      .map(f => {
        const fChain = storage.getFolderPasswordChain(f, project);
        const hasOwnPassword = Boolean(f.password && String(f.password).trim());
        const isLockedFolder = ownLockedFolderIds.has(f.id);
        const fCopy = { ...f };
        delete fCopy.password;
        fCopy.password = fChain.length > 0;
        fCopy.hasOwnPassword = hasOwnPassword;
        fCopy.isLocked = isLockedFolder;
        return fCopy;
      });

    // 3. Filtra vídeos dentro de pastas bloqueadas e sanitiza vídeos individuais com senha própria
    const allowedVideos = rawVideos
      .filter(v => {
        const vFid = v.driveFolderId || v.folderId;
        if (!vFid) return true;
        return !ownLockedFolderIds.has(vFid) && !hiddenDescendantFolderIds.has(vFid);
      })
      .map(v => {
        const vChain = storage.getVideoPasswordChain(v, project);
        const hasOwnPassword = Boolean(v.password && String(v.password).trim());
        let isLockedVideo = false;
        if (hasOwnPassword && !(type === 'file' && videoId)) {
          const vScope = { scopeType: 'file', id: v.id, shortCode: v.shortCode, driveFileId: v.driveFileId, password: String(v.password).trim() };
          if (!isScopeAuthorized(req, vScope, userId, userDb)) {
            isLockedVideo = true;
          }
        }
        const vCopy = sanitizeVideoForClient(v);
        vCopy.password = vChain.length > 0;
        vCopy.hasOwnPassword = hasOwnPassword;
        vCopy.isLocked = isLockedVideo;
        if (isLockedVideo) {
          vCopy.url = null;
          vCopy.previewUrl = null;
          vCopy.thumbnailUrl = null;
          vCopy.customThumbnailUrl = null;
          vCopy.coverUrl = null;
          vCopy.driveFileId = null;
          vCopy.cloudFileId = null;
          vCopy.directDownloadUrl = null;
        }
        return vCopy;
      });

    safeProject = {
      ...project,
      password: false,
      hasOwnPassword: Boolean(project.password && String(project.password).trim()),
      isLocked: false,
      folders: allowedFolders,
      videos: allowedVideos
    };
    delete safeProject.driveLink;
    delete safeProject.resolvedDrivePath;

    const unlockedVideoIds = new Set(allowedVideos.filter(v => !v.isLocked).map(v => v.id));
    filteredComments = (userDb.comments || []).filter(c => c.projectId === project.id && unlockedVideoIds.has(c.videoId));
  }

  const s = (userDb && userDb.settings) || {};
  const safeSettings = {
    appName: s.appName || 'Giffú Entrega',
    baseDomain: s.baseDomain || 'giffu.com.br',
    authorName: s.authorName || (userDb && userDb.user && userDb.user.name) || 'Autor',
    authorAvatar: s.authorAvatar || (userDb && userDb.user && userDb.user.avatar) || '',
    theme: s.theme || 'dark',
    defaultColor: s.defaultColor || '#FF5400',
    showFileExtensions: s.showFileExtensions
  };

  const payload = {
    user: userDb && userDb.user ? {
      id: userDb.user.id,
      name: safeSettings.authorName,
      avatar: safeSettings.authorAvatar
    } : null,
    settings: safeSettings,
    categories: [{ id: 'cat-padrao', name: project.category || 'Categoria Padrão' }],
    years: [project.year || new Date().getFullYear().toString()],
    projects: [safeProject],
    comments: filteredComments
  };

  if (includeResolvedTarget) {
    payload.resolvedTarget = {
      type,
      code,
      folderId: folderId || null,
      videoId: videoId || null
    };
  }

  return payload;
}

// REST APIs

// Sincronização automática ao vivo do Drive quando cliente ou administrador abre um link criado
const liveProjectSyncInflight = new Map(); // projectId -> Promise<project|null>

async function syncProjectLiveIfNeeded(userId, userDb, project, { minIntervalMs = 5000, timeoutMs = 4500 } = {}) {
  if (!userId || !project || !project.id || !project.driveLink) return project;

  const lastTs = project.lastSyncedAt ? Date.parse(project.lastSyncedAt) : 0;
  if (lastTs && (Date.now() - lastTs) < minIntervalMs) {
    return project;
  }

  let syncPromise = liveProjectSyncInflight.get(project.id);
  if (!syncPromise) {
    syncPromise = (async () => {
      try {
        const freshDb = storage.getUserDb(userId);
        const liveProj = (freshDb && Array.isArray(freshDb.projects))
          ? freshDb.projects.find(p => p.id === project.id)
          : null;
        if (!liveProj || !liveProj.driveLink) return project;

        const draft = JSON.parse(JSON.stringify(liveProj));
        await mirrorProject(draft, freshDb);

        // Re-lê antes de salvar para nunca sobrescrever edições concorrentes (comentários, customizações, etc.)
        const latestDb = storage.getUserDb(userId);
        const targetProj = (latestDb && Array.isArray(latestDb.projects))
          ? latestDb.projects.find(p => p.id === project.id)
          : null;
        if (!targetProj) return project;

        applyMirror(targetProj, draft);
        targetProj.lastSyncedAt = new Date().toISOString();
        targetProj.updatedAt = new Date().toISOString();
        storage.saveUserDb(userId, latestDb);
        return targetProj;
      } catch (err) {
        console.warn(`[LiveSync] Falha ao atualizar projeto ${project.id} do Drive:`, err.message);
        return project;
      } finally {
        liveProjectSyncInflight.delete(project.id);
      }
    })();
    liveProjectSyncInflight.set(project.id, syncPromise);
  }

  if (!timeoutMs || timeoutMs <= 0) {
    return await syncPromise;
  }

  return await Promise.race([
    syncPromise,
    new Promise(resolve => setTimeout(() => resolve(project), timeoutMs))
  ]);
}

// 1. Get initial data (multi-tenant aware: cada usuário acessa exclusivamente seu banco)
app.get('/api/data', async (req, res) => {
  // Caso 1: Consulta de projeto por código curto ou slug (visitante / cliente ou link direto de entrega)
  const codeParam = req.query.code;
  let resolvedShortLink = codeParam ? storage.resolveShortLink(codeParam) : null;

  const slugParam = req.query.slug || (!resolvedShortLink && !req.query.project && req.headers.referer ? extractSlugOrCodeFromUrl(req.headers.referer) : null);
  if (!resolvedShortLink && slugParam) {
    resolvedShortLink = storage.resolveShortLink(slugParam);
  }

  // Se alguém abriu uma URL com ?project=... (ex: copiou a barra de endereço do modo autor)
  // e NÃO está logado como o dono daquele projeto, resolve como link compartilhado de cliente
  if (!resolvedShortLink && req.query.project) {
    const targetCandidate = req.query.video || req.query.folder || req.query.pasta || req.query.project;
    const candidateResolved = storage.resolveShortLink(targetCandidate) || storage.resolveShortLink(req.query.project);
    if (candidateResolved) {
      const isOwner = isProjectOwnerUser(req.user, candidateResolved.userId, candidateResolved.userDb);
      if (!isOwner) {
        resolvedShortLink = candidateResolved;
      }
    }
  }

  if (resolvedShortLink) {
    const { project, userDb, userId, type, folderId, videoId, code } = resolvedShortLink;
    const syncedProject = await syncProjectLiveIfNeeded(userId, userDb, project, { minIntervalMs: 5000, timeoutMs: 4500 });
    const latestUserDb = storage.getUserDb(userId) || userDb;
    const finalProject = (latestUserDb.projects || []).find(p => p.id === (syncedProject?.id || project.id)) || syncedProject || project;
    return res.json(buildSafeClientPayload(req, {
      project: finalProject,
      userDb: latestUserDb,
      userId,
      type,
      code,
      folderId,
      videoId,
      includeResolvedTarget: true
    }));
  }

  if (slugParam) {
    const found = storage.findProjectBySlug(slugParam);
    if (found) {
      const { project, userDb, userId } = found;
      const syncedProject = await syncProjectLiveIfNeeded(userId, userDb, project, { minIntervalMs: 5000, timeoutMs: 4500 });
      const latestUserDb = storage.getUserDb(userId) || userDb;
      const finalProject = (latestUserDb.projects || []).find(p => p.id === (syncedProject?.id || project.id)) || syncedProject || project;
      return res.json(buildSafeClientPayload(req, {
        project: finalProject,
        userDb: latestUserDb,
        userId,
        type: 'project',
        code: finalProject.shortCode || finalProject.slug,
        includeResolvedTarget: false
      }));
    }
    if (req.query.slug) {
      return res.status(404).json({ error: 'Projeto não encontrado' });
    }
  }

  // Caso 2: Autor autenticado -> carrega exclusivamente a base de dados do autor logado (sem expor tokens OAuth)
  if (req.user && req.user.isAuthor) {
    const userDb = storage.getUserDb(req.user.id);
    if (Array.isArray(userDb.projects)) {
      userDb.projects.sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' }));
    }
    if (Array.isArray(userDb.categories)) {
      userDb.categories.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
    }
    const safeAuthorDb = { ...userDb };
    delete safeAuthorDb.driveTokens;
    delete safeAuthorDb.cloudVaultFileId;
    safeAuthorDb.primaryAccount = {
      id: 'primary-google',
      provider: 'google',
      name: (userDb.user && userDb.user.name) || 'Google Drive',
      email: (userDb.user && userDb.user.email) || '',
      avatar: (userDb.user && userDb.user.avatar) || '',
      isPrimary: true,
      status: Boolean(userDb.driveTokens && userDb.driveTokens.refresh_token) ? 'connected' : 'disconnected'
    };
    safeAuthorDb.connectedAccounts = cloudStorage.getConnectedAccounts(userDb).map(acc => ({
      id: acc.id,
      provider: acc.provider,
      name: acc.name,
      email: acc.email || '',
      avatar: acc.avatar || '',
      status: acc.status || 'connected',
      connectedAt: acc.connectedAt || acc.createdAt || null
    }));
    return res.json(safeAuthorDb);
  }

  // Caso 3: Visitante genérico / não logado -> estrutura vazia (nunca expõe dados de outro usuário)
  res.json({
    settings: { appName: 'Giffú Entrega', theme: 'dark' },
    categories: [{ id: 'cat-padrao', name: 'Categoria Padrão' }],
    years: [new Date().getFullYear().toString()],
    projects: [],
    comments: []
  });
});

// Accounts Management: Multi-Cloud (Google Drive, Dropbox, OneDrive, Box, iCloud)
app.get('/api/accounts', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const primaryGoogle = {
    id: 'primary-google',
    provider: 'google',
    name: (userDb.user && userDb.user.name) || 'Conta Google Principal',
    email: (userDb.user && userDb.user.email) || '',
    avatar: (userDb.user && userDb.user.avatar) || '',
    isPrimary: true,
    status: Boolean(userDb.driveTokens && userDb.driveTokens.refresh_token) ? 'connected' : 'disconnected'
  };
  const accounts = cloudStorage.getConnectedAccounts(userDb).map(acc => ({
    id: acc.id,
    provider: acc.provider,
    name: acc.name,
    email: acc.email || '',
    avatar: acc.avatar || '',
    status: acc.status || 'connected',
    connectedAt: acc.connectedAt || acc.createdAt || null
  }));
  res.json({
    primary: primaryGoogle,
    accounts
  });
});

// =========================================================================
// AirExplorer-Style Direct Account Cloud Browser, Streaming & On-Demand Links
// =========================================================================

function resolveAuthorAccount(userDb, accountId) {
  const cleanId = String(accountId || 'primary-google').trim() || 'primary-google';
  if (cleanId === 'primary-google') {
    return {
      account: {
        id: 'primary-google',
        provider: 'google',
        name: (userDb.user && userDb.user.name) || 'Google Drive',
        email: (userDb.user && userDb.user.email) || '',
        avatar: (userDb.user && userDb.user.avatar) || '',
        isPrimary: true,
        status: Boolean(userDb.driveTokens && userDb.driveTokens.refresh_token) ? 'connected' : 'disconnected'
      },
      driveCtx: userDb
    };
  }
  const acc = cloudStorage.getAccountById(userDb, cleanId);
  if (!acc) return null;
  const driveCtx = acc.provider === 'google' ? google.makeAccountContext(userDb, acc.id) : userDb;
  return { account: acc, driveCtx };
}

function buildExistingLinksIndex(userDb) {
  const byFolderId = new Map();
  const byFileId = new Map();
  const projects = Array.isArray(userDb && userDb.projects) ? userDb.projects : [];

  // Processa primeiro projetos ativos, depois arquivados (para que ativos tenham prioridade)
  const ordered = [
    ...projects.filter(p => !p.archived),
    ...projects.filter(p => p.archived)
  ];

  for (const p of ordered) {
    const isFileProj = Boolean(p.isFile || p.isIsolatedFile);
    if (isFileProj) {
      const vid = (p.videos && p.videos[0]) || null;
      const fid = (vid && vid.driveFileId) || p.driveFolderId;
      if (fid && !byFileId.has(fid)) {
        const code = p.customUrl || p.shortCode || p.slug;
        byFileId.set(fid, {
          hasClientLink: true,
          linkType: 'file',
          linkedProjectId: p.id,
          linkedVideoId: vid ? vid.id : null,
          shortCode: p.shortCode || '',
          customUrl: p.customUrl || '',
          code
        });
      }
    } else if (p.driveFolderId && !byFolderId.has(p.driveFolderId)) {
      const code = p.customUrl || p.shortCode || p.slug;
      byFolderId.set(p.driveFolderId, {
        hasClientLink: true,
        linkType: 'project',
        linkedProjectId: p.id,
        linkedFolderId: null,
        shortCode: p.shortCode || '',
        customUrl: p.customUrl || '',
        code
      });
    }

    for (const fol of (p.folders || [])) {
      if (fol.id && !byFolderId.has(fol.id)) {
        const code = fol.customUrl || fol.shortCode || fol.id;
        byFolderId.set(fol.id, {
          hasClientLink: true,
          linkType: 'folder',
          linkedProjectId: p.id,
          linkedFolderId: fol.id,
          shortCode: fol.shortCode || '',
          customUrl: fol.customUrl || '',
          code
        });
      }
    }

    for (const vid of (p.videos || [])) {
      if (vid.driveFileId && !byFileId.has(vid.driveFileId)) {
        const code = vid.shortCode || vid.id;
        byFileId.set(vid.driveFileId, {
          hasClientLink: true,
          linkType: 'file',
          linkedProjectId: p.id,
          linkedVideoId: vid.id,
          shortCode: vid.shortCode || '',
          customUrl: '',
          code
        });
      }
    }
  }

  return { byFolderId, byFileId };
}

function findExistingLinkForDriveId(userDb, driveId) {
  if (!driveId || !userDb) return null;
  const idx = buildExistingLinksIndex(userDb);
  return idx.byFolderId.get(driveId) || idx.byFileId.get(driveId) || null;
}

// Streaming NDJSON directory listing for any connected cloud account
app.get('/api/cloud/accounts/:accountId/stream-list', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) {
    return res.status(404).json({ error: 'Conta conectada não encontrada.' });
  }

  const { account, driveCtx } = resolved;
  const folderId = req.query.folderId ? String(req.query.folderId).trim() : 'root';
  const section = req.query.section ? String(req.query.section).trim() : 'my_drive';

  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const writeLine = (obj) => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(JSON.stringify(obj) + '\n');
    }
  };

  try {
    const linkIdx = buildExistingLinksIndex(userDb);
    let ancestors = [];
    let folderMeta = { id: folderId, name: account.email || account.name || 'Google Drive' };

    if (account.provider === 'google' && folderId && folderId !== 'root' && folderId !== 'shared_drives') {
      try {
        ancestors = await driveApi.getFolderAncestors(driveCtx, folderId);
        if (ancestors.length > 0) {
          folderMeta = ancestors[ancestors.length - 1];
        }
      } catch (e) {}
    }

    const currentExistingLink = (folderId && folderId !== 'root' && folderId !== 'shared_drives')
      ? (linkIdx.byFolderId.get(folderId) || null)
      : null;

    writeLine({
      type: 'meta',
      accountId: account.id,
      provider: account.provider,
      folderId,
      section,
      folderMeta,
      ancestors,
      existingLink: currentExistingLink
    });

    const result = await cloudStorage.streamListAccountFolder(
      userDb,
      account,
      folderId,
      { section, pageSize: 120, classifyResolution, accountId: account.id },
      async (chunk) => {
        const enrichedFolders = (chunk.folders || []).map(f => {
          const link = linkIdx.byFolderId.get(f.id) || null;
          return link ? { ...f, ...link } : { ...f, hasClientLink: false };
        });
        const enrichedItems = (chunk.items || []).map(it => {
          const link = linkIdx.byFileId.get(it.driveFileId || it.id) || null;
          const merged = link ? { ...it, ...link } : { ...it, hasClientLink: false };
          if (!merged.customThumbnailUrl && !merged.coverUrl) {
            const persistedCover = resolvePersistedCustomCoverUrl(merged.id, merged.driveFileId);
            if (persistedCover) {
              merged.customThumbnailUrl = persistedCover;
              merged.coverUrl = persistedCover;
              merged.thumbnailUrl = persistedCover;
              merged.hasCustomCover = true;
            }
          }
          return merged;
        });
        writeLine({
          type: 'chunk',
          folders: enrichedFolders,
          items: enrichedItems,
          page: chunk.page,
          hasMore: chunk.hasMore
        });
      }
    );

    writeLine({
      type: 'done',
      totalFolders: result.totalFolders || 0,
      totalItems: result.totalItems || 0
    });
    res.end();
  } catch (err) {
    console.error('Erro no stream-list da conta:', err.message);
    writeLine({ type: 'error', error: err.message || 'Erro ao carregar diretórios da conta.' });
    res.end();
  }
});

// Recursive file list for downloading a live cloud folder (including Compartilhados comigo) without creating a client link
app.get('/api/cloud/accounts/:accountId/folder-files', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) return res.status(404).json({ error: 'Conta conectada não encontrada.' });

  const folderId = req.query.folderId ? String(req.query.folderId).trim() : '';
  if (!folderId || folderId === 'root' || folderId === 'shared_drives') {
    return res.status(400).json({ error: 'Selecione uma pasta específica para baixar.' });
  }

  try {
    const { account, driveCtx } = resolved;
    if (account.provider !== 'google') {
      return res.status(400).json({ error: 'Download direto de pasta disponível para contas Google Drive.' });
    }
    const driveLink = `https://drive.google.com/drive/folders/${folderId}`;
    const mirrored = await driveApi.mirrorFolder(driveCtx, driveLink, classifyResolution, { allowReadOnly: true });
    const videos = (mirrored.videos || []).map(v => {
      const item = { ...v, accountId: account.id };
      if (account.id && account.id !== 'primary-google') {
        const sep = (u) => u && u.includes('?') ? '&' : '?';
        if (item.url && !item.url.includes('accountId=')) item.url = `${item.url}${sep(item.url)}accountId=${encodeURIComponent(account.id)}`;
        if (item.previewUrl && !item.previewUrl.includes('accountId=')) item.previewUrl = `${item.previewUrl}${sep(item.previewUrl)}accountId=${encodeURIComponent(account.id)}`;
        if (item.thumbnailUrl && !item.thumbnailUrl.includes('accountId=')) item.thumbnailUrl = `${item.thumbnailUrl}${sep(item.thumbnailUrl)}accountId=${encodeURIComponent(account.id)}`;
      }
      return item;
    });
    return res.json({
      folderId: mirrored.folderId || folderId,
      folderName: mirrored.folderName || 'Pasta',
      folders: mirrored.folders || [],
      videos
    });
  } catch (err) {
    console.error('Erro ao listar arquivos da pasta live para download:', err.message);
    return res.status(err.status || 500).json({ error: err.message || 'Erro ao carregar arquivos da pasta.' });
  }
});

const liveFolderSizeCache = new Map(); // key: userId:accountId:folderId -> { bytes, ts }

app.get('/api/cloud/accounts/:accountId/folder-size', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) return res.status(404).json({ error: 'Conta conectada não encontrada.' });

  const folderId = req.query.folderId ? String(req.query.folderId).trim() : '';
  if (!folderId || folderId === 'root' || folderId === 'shared_drives') {
    return res.json({ folderId, totalBytes: 0 });
  }

  const cacheKey = `${req.user.id}:${resolved.account.id}:${folderId}`;
  const cached = liveFolderSizeCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < 5 * 60 * 1000) {
    return res.json({ folderId, totalBytes: cached.bytes });
  }

  try {
    if (resolved.account.provider !== 'google') {
      return res.json({ folderId, totalBytes: 0 });
    }
    const totalBytes = await driveApi.getFolderTotalSizeBytes(resolved.driveCtx, folderId);
    liveFolderSizeCache.set(cacheKey, { bytes: totalBytes, ts: Date.now() });
    if (liveFolderSizeCache.size > 500) {
      const oldestKey = liveFolderSizeCache.keys().next().value;
      if (oldestKey) liveFolderSizeCache.delete(oldestKey);
    }
    return res.json({ folderId, totalBytes });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Erro ao calcular tamanho da pasta.' });
  }
});

// Live search inside a connected cloud account/folder
app.get('/api/cloud/accounts/:accountId/search', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) return res.status(404).json({ error: 'Conta conectada não encontrada.' });

  const { account, driveCtx } = resolved;
  const q = String(req.query.q || '').trim();
  const folderId = req.query.folderId ? String(req.query.folderId).trim() : null;
  if (!q) return res.json({ folders: [], items: [] });

  try {
    const linkIdx = buildExistingLinksIndex(userDb);
    if (account.provider === 'google') {
      const result = await driveApi.searchDriveItems(driveCtx, q, {
        folderId,
        classifyResolution,
        accountId: account.id
      });
      const folders = (result.folders || []).map(f => {
        const link = linkIdx.byFolderId.get(f.id) || null;
        return link ? { ...f, ...link } : { ...f, hasClientLink: false };
      });
      const items = (result.items || []).map(it => {
        const link = linkIdx.byFileId.get(it.driveFileId || it.id) || null;
        return link ? { ...it, ...link } : { ...it, hasClientLink: false };
      });
      return res.json({ folders, items });
    }
    res.json({ folders: [], items: [] });
  } catch (err) {
    console.error('Erro na busca live da conta:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Erro ao buscar na conta.' });
  }
});

// On-Demand Client Page Creation ("Criar Link" -> "Copiar Link")
app.post('/api/cloud/create-link', requireAuthor, async (req, res) => {
  const { accountId = 'primary-google', driveId, itemType = 'folder', name, category = null } = req.body || {};
  if (!driveId) {
    return res.status(400).json({ error: 'ID da pasta ou arquivo é obrigatório.' });
  }

  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, accountId);
  if (!resolved) {
    return res.status(404).json({ error: 'Conta conectada não encontrada.' });
  }

  // 1. Verifica se já existe página de cliente / link para este item (preserva links existentes!)
  const existingLink = findExistingLinkForDriveId(userDb, driveId);
  if (existingLink) {
    const linkedProject = (userDb.projects || []).find(p => p.id === existingLink.linkedProjectId) || null;
    return res.json({
      success: true,
      created: false,
      project: linkedProject,
      existingLink,
      shortCode: existingLink.shortCode,
      customUrl: existingLink.customUrl || '',
      code: existingLink.code
    });
  }

  const { account, driveCtx } = resolved;
  const isFile = itemType === 'file';
  const driveLink = isFile
    ? `https://drive.google.com/file/d/${driveId}/view`
    : `https://drive.google.com/drive/folders/${driveId}`;

  const id = 'proj-' + Date.now();
  const baseName = String(name || 'Entrega').trim();
  const slug = baseName
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') + '-' + Math.floor(Math.random() * 1000);

  const newProject = {
    id,
    slug,
    name: baseName,
    year: new Date().getFullYear().toString(),
    clientName: baseName,
    category: category ? String(category).trim() : '',
    divisionId: null,
    division: '',
    driveLink,
    accountId: account.id,
    cloudProvider: account.provider || 'google',
    password: '',
    allowComments: true,
    allowShare: true,
    hideBrandName: true,
    photoMosaic: true,
    customTitle: '',
    customSubtitle: '',
    customLogoUrl: '',
    customTheme: 'dark',
    allowClientViewSwitch: false,
    showPageHeader: false,
    fastPhotoPreview: true,
    customUrl: '',
    isFile,
    isIsolatedFile: isFile,
    videos: [],
    folders: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  try {
    if (account.provider === 'google') {
      const mirrored = await driveApi.mirrorFolder(driveCtx, driveLink, classifyResolution);
      newProject.driveFolderId = mirrored.folderId;
      newProject.driveFolderName = mirrored.folderName;
      newProject.folders = mirrored.folders || [];
      newProject.videos = mirrored.videos || [];
      if (mirrored.isFile) {
        newProject.isFile = true;
        newProject.isIsolatedFile = true;
        const fObj = newProject.videos[0] || null;
        if (fObj) {
          newProject.fileType = fObj.type || 'file';
          newProject.fileExt = (fObj.fileName || '').split('.').pop() || '';
        }
      }
      newProject.lastSyncedAt = new Date().toISOString();
    } else {
      await cloudStorage.mirrorProject(newProject, userDb, classifyResolution);
    }
  } catch (err) {
    console.error('Erro ao criar página de cliente (espelhar pasta):', err.message);
    return res.status(err.status || 500).json({ error: err.message || 'Não foi possível criar o link para esta pasta.' });
  }

  userDb.projects = userDb.projects || [];
  userDb.projects.unshift(newProject);
  storage.saveUserDb(req.user.id, userDb);

  const code = newProject.customUrl || newProject.shortCode || newProject.slug;
  res.status(201).json({
    success: true,
    created: true,
    project: newProject,
    shortCode: newProject.shortCode,
    customUrl: newProject.customUrl || '',
    code
  });
});

// Direct Drive operations on live folders (create subfolder, upload, rename, delete)
app.post('/api/cloud/accounts/:accountId/folders', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) return res.status(404).json({ error: 'Conta não encontrada.' });
  const { parentFolderId = 'root', name } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Nome da pasta é obrigatório.' });

  try {
    if (resolved.account.provider !== 'google') {
      return res.status(400).json({ error: 'Criação direta de pastas disponível para contas Google Drive.' });
    }
    const created = await driveApi.createSubfolder(resolved.driveCtx, parentFolderId, String(name).trim());
    res.status(201).json({
      success: true,
      folder: {
        id: created.id,
        name: created.name,
        parentId: parentFolderId,
        path: created.name,
        accountId: resolved.account.id,
        hasClientLink: false
      }
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Erro ao criar pasta no Drive.' });
  }
});

app.post('/api/cloud/accounts/:accountId/upload', requireAuthor, upload.any(), async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) {
    (req.files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch (_) {} });
    return res.status(404).json({ error: 'Conta não encontrada.' });
  }
  const files = req.files || [];
  if (files.length === 0) return res.status(400).json({ error: 'Nenhum arquivo enviado.' });

  const targetFolderId = (req.body && req.body.folderId && String(req.body.folderId).trim()) || 'root';
  const uploadedItems = [];

  try {
    if (resolved.account.provider !== 'google') {
      throw new Error('Upload direto disponível para contas Google Drive.');
    }
    for (const file of files) {
      const originalName = Buffer.from(file.originalname || 'arquivo', 'latin1').toString('utf8');
      const uploaded = await driveApi.uploadFileToFolder(
        resolved.driveCtx,
        targetFolderId,
        file.path,
        originalName,
        file.mimetype || 'application/octet-stream'
      );
      try { fs.unlinkSync(file.path); } catch (_) {}
      const formatted = driveApi.formatDriveItem(uploaded, targetFolderId, '', classifyResolution);
      formatted.accountId = resolved.account.id;
      uploadedItems.push(formatted);
    }
    res.json({ success: true, items: uploadedItems });
  } catch (err) {
    files.forEach(f => { try { fs.unlinkSync(f.path); } catch (_) {} });
    res.status(err.status || 500).json({ error: err.message || 'Erro ao enviar arquivos para o Drive.' });
  }
});

app.put('/api/cloud/accounts/:accountId/items/:driveId/rename', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) return res.status(404).json({ error: 'Conta não encontrada.' });
  const newName = String((req.body && req.body.name) || '').trim();
  if (!newName) return res.status(400).json({ error: 'Novo nome é obrigatório.' });

  try {
    if (resolved.account.provider !== 'google') {
      return res.status(400).json({ error: 'Renomear disponível para contas Google Drive.' });
    }
    await driveApi.renameFile(resolved.driveCtx, req.params.driveId, newName);
    let dbDirty = false;
    (userDb.categories || []).forEach(cat => {
      (cat.items || []).forEach(it => {
        if (it.driveId === req.params.driveId) {
          it.name = newName;
          dbDirty = true;
        }
      });
    });
    if (dbDirty) storage.saveUserDb(req.user.id, userDb);
    res.json({ success: true, name: newName });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Erro ao renomear item no Drive.' });
  }
});

app.delete('/api/cloud/accounts/:accountId/items/:driveId', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const resolved = resolveAuthorAccount(userDb, req.params.accountId);
  if (!resolved) return res.status(404).json({ error: 'Conta não encontrada.' });

  try {
    if (resolved.account.provider !== 'google') {
      return res.status(400).json({ error: 'Exclusão disponível para contas Google Drive.' });
    }
    const ok = await driveApi.deleteDriveFileOrFolder(resolved.driveCtx, req.params.driveId);
    if (!ok) return res.status(500).json({ error: 'Não foi possível excluir o item no Drive.' });

    let dbDirty = false;
    (userDb.categories || []).forEach(cat => {
      if (Array.isArray(cat.items)) {
        const before = cat.items.length;
        cat.items = cat.items.filter(it => it.driveId !== req.params.driveId);
        if (cat.items.length !== before) dbDirty = true;
      }
    });
    if (dbDirty) storage.saveUserDb(req.user.id, userDb);
    res.json({ success: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Erro ao excluir item no Drive.' });
  }
});

app.post('/api/accounts', requireAuthor, (req, res) => {
  const { provider, name, email, token, refreshToken, credentials } = req.body;
  if (!provider) {
    return res.status(400).json({ error: 'Provedor é obrigatório.' });
  }
  const userDb = storage.getUserDb(req.user.id);
  const added = cloudStorage.addConnectedAccount(userDb, {
    provider,
    name,
    email,
    token,
    refreshToken,
    credentials
  });
  storage.saveUserDb(req.user.id, userDb);
  res.status(201).json({
    success: true,
    account: added,
    accounts: cloudStorage.getConnectedAccounts(userDb)
  });
});

app.delete('/api/accounts/:id', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const removed = cloudStorage.removeConnectedAccount(userDb, req.params.id);
  if (!removed) {
    return res.status(404).json({ error: 'Conta não encontrada.' });
  }
  storage.saveUserDb(req.user.id, userDb);
  res.json({
    success: true,
    accounts: cloudStorage.getConnectedAccounts(userDb)
  });
});

// Sincronização automática silenciosa ao vivo para o Administrador ao abrir uma pasta com link criado
app.post('/api/projects/:id/live-sync', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) {
    return res.status(404).json({ error: 'Projeto não encontrado.' });
  }
  const updated = await syncProjectLiveIfNeeded(req.user.id, userDb, project, { minIntervalMs: 2500, timeoutMs: 12000 });
  const latestDb = storage.getUserDb(req.user.id);
  const finalProj = (latestDb.projects || []).find(p => p.id === project.id) || updated || project;
  res.json({ success: true, project: finalProj });
});

// 2. Create project
app.post('/api/projects', requireAuthor, async (req, res) => {
  const {
    name, year, clientName, driveLink, password, allowComments, allowShare, hideBrandName, photoMosaic, category, divisionId,
    customTitle, customSubtitle, customTheme, allowClientViewSwitch, showPageHeader, fastPhotoPreview, customUrl, customLogoBase64
  } = req.body;

  if (!name) {
    return res.status(400).json({ error: 'Nome do projeto é obrigatório' });
  }

  const id = 'proj-' + Date.now();

  if (customUrl !== undefined && String(customUrl).trim()) {
    const urlCheck = storage.isCustomUrlAvailable(customUrl, id);
    if (!urlCheck.available) {
      return res.status(400).json({ error: urlCheck.reason || 'URL personalizada indisponível' });
    }
  }

  const userDb = storage.getUserDb(req.user.id);
  const currentYear = new Date().getFullYear().toString();
  
  // Define a categoria padrão da conta se não especificada
  const defaultCategory = (userDb.categories && userDb.categories[0] && userDb.categories[0].name) || 'Categoria Padrão';
  const projCategory = (category && String(category).trim()) || defaultCategory;

  // Resolve a divisão da categoria (padrão: única disponível ou última na ordem alfabética de A-Z)
  let targetDiv = null;
  if (divisionId) {
    targetDiv = (userDb.divisions || []).find(d => d.id === divisionId);
  }
  if (!targetDiv) {
    const catDivs = (userDb.divisions || []).filter(d => d.category === projCategory);
    if (catDivs.length === 0) {
      const newD = {
        id: `div-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        name: (year && String(year).trim()) || currentYear,
        category: projCategory,
        parentId: null,
        createdAt: new Date().toISOString()
      };
      if (!Array.isArray(userDb.divisions)) userDb.divisions = [];
      userDb.divisions.push(newD);
      catDivs.push(newD);
    }
    catDivs.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
    targetDiv = catDivs[catDivs.length - 1];
  }

  const projYear = targetDiv ? targetDiv.name : ((year && String(year).trim()) || currentYear);

  const slug = generateSlug(name);

  const newProject = {
    id,
    year: projYear,
    divisionId: targetDiv ? targetDiv.id : null,
    division: targetDiv ? targetDiv.name : projYear,
    category: projCategory,
    name: name.trim(),
    slug,
    clientName: (clientName || 'Cliente').trim(),
    driveLink: (driveLink || '').trim(),
    password: (password || '').trim(),
    allowComments: allowComments !== undefined ? Boolean(allowComments) : true,
    allowShare: allowShare !== undefined ? Boolean(allowShare) : true,
    hideBrandName: hideBrandName !== undefined ? Boolean(hideBrandName) : true,
    photoMosaic: photoMosaic !== undefined ? Boolean(photoMosaic) : true,
    customTitle: customTitle ? String(customTitle).trim() : '',
    customSubtitle: customSubtitle ? String(customSubtitle).trim() : '',
    customTheme: (customTheme === 'light' || customTheme === 'dark') ? customTheme : 'dark',
    allowClientViewSwitch: Boolean(allowClientViewSwitch),
    showPageHeader: Boolean(showPageHeader),
    fastPhotoPreview: fastPhotoPreview !== false,
    customUrl: customUrl ? storage.sanitizeCustomUrl(customUrl) : '',
    customLogoUrl: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    videos: []
  };

  if (customLogoBase64) {
    try {
      newProject.customLogoUrl = validateAndSaveCustomLogo(customLogoBase64, id, '');
    } catch (logoErr) {
      return res.status(400).json({ error: logoErr.message });
    }
  }

  // Espelhamento real do Google Drive na criação (usando exclusivamente token do autor)
  if (newProject.driveLink) {
    try {
      const mirrorRes = await mirrorProject(newProject, userDb);
      if (mirrorRes && mirrorRes.isFile) {
        newProject.isFile = true;
        newProject.isIsolatedFile = true;
        if (newProject.videos && newProject.videos[0]) {
          newProject.fileType = newProject.videos[0].itemType || newProject.videos[0].type || 'file';
          newProject.fileExt = (newProject.videos[0].fileName || newProject.name || '').split('.').pop() || '';
          if (!name || name.trim() === 'Novo Arquivo' || name.startsWith('261024-SIGEM')) {
            newProject.name = newProject.videos[0].title || newProject.videos[0].fileName || newProject.name;
          }
        }
      }
    } catch (err) {
      console.error('Falha ao espelhar pasta na criação:', err.message);
      return res.status(mirrorErrorStatus(err)).json({ error: err.message, code: err.code });
    }
  }

  const currentDb = storage.getUserDb(req.user.id);
  if (!currentDb.years.includes(projYear)) {
    currentDb.years.unshift(projYear);
    currentDb.years.sort((a, b) => b.localeCompare(a));
  }
  currentDb.projects.unshift(newProject);
  storage.saveUserDb(req.user.id, currentDb);

  if (newProject.driveLink && Array.isArray(newProject.videos) && newProject.videos.length > 0) {
    syncQueueManager.enqueueVideosFromProject(newProject, userDb);
    if (newProject.photoMosaic) {
      warmMosaicPreviewsForProject(newProject, currentDb);
    }
  }

  res.status(201).json(newProject);
});

// 3. Update project
app.put('/api/projects/:id', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const probe = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!probe) {
    return res.status(400).json({ error: 'Projeto não encontrado' });
  }

  const {
    name, clientName, driveLink, password, allowComments, allowShare, hideBrandName, photoMosaic, year, category, divisionId, color,
    customTitle, customSubtitle, customTheme, allowClientViewSwitch, showPageHeader, fastPhotoPreview, customUrl, customLogoBase64, removeCustomLogo, renameInDrive
  } = req.body;

  if (customUrl !== undefined && String(customUrl).trim()) {
    const urlCheck = storage.isCustomUrlAvailable(customUrl, probe.id);
    if (!urlCheck.available) {
      return res.status(400).json({ error: urlCheck.reason || 'URL personalizada indisponível' });
    }
  }

  // Espelha primeiro sobre uma cópia com os tokens do autor
  const draft = JSON.parse(JSON.stringify(probe));
  if (driveLink !== undefined && driveLink.trim()) {
    draft.driveLink = driveLink.trim();
    try {
      await mirrorProject(draft, userDb);
    } catch (err) {
      console.error('Falha ao espelhar pasta na edição:', err.message);
      return res.status(mirrorErrorStatus(err)).json({ error: err.message, code: err.code });
    }
  } else if (driveLink !== undefined && !driveLink.trim()) {
    draft.driveLink = '';
    draft.videos = [];
  }

  const currentDb = storage.getUserDb(req.user.id);
  const index = (currentDb.projects || []).findIndex(p => p.id === req.params.id);
  if (index === -1) {
    return res.status(400).json({ error: 'Projeto não encontrado' });
  }

  const existing = currentDb.projects[index];

  if (name && name !== existing.name) {
    existing.name = name.trim();
    existing.slug = generateSlug(name);
    // Atualiza também o título exibido nos favoritos/categorias da barra lateral
    (currentDb.categories || []).forEach(cat => {
      (cat.items || []).forEach(it => {
        if (it && (it.projectId === existing.id || (existing.driveFolderId && it.driveId === existing.driveFolderId))) {
          it.name = existing.name;
        }
      });
    });
    // Renomear no Google Drive acontece EXCLUSIVAMENTE pela ação "Renomear" (renameInDrive: true)
    if (renameInDrive === true && existing.driveFolderId) {
      try {
        const driveCtx = (existing.accountId && existing.accountId !== 'primary-google')
          ? google.makeAccountContext(userDb, existing.accountId)
          : userDb;
        await driveApi.renameFile(driveCtx, existing.driveFolderId, existing.name);
        existing.driveFolderName = existing.name;
      } catch (err) {
        console.warn('Erro ao renomear pasta raiz no Google Drive:', err.message);
      }
    }
  }
  if (color !== undefined) {
    existing.color = color ? String(color).trim() : null;
  }
  if (clientName !== undefined) existing.clientName = clientName.trim();
  if (driveLink !== undefined) applyMirror(existing, draft);
  if (password !== undefined) existing.password = password.trim();
  if (allowComments !== undefined) existing.allowComments = Boolean(allowComments);
  if (allowShare !== undefined) existing.allowShare = Boolean(allowShare);
  if (hideBrandName !== undefined) existing.hideBrandName = Boolean(hideBrandName);
  if (photoMosaic !== undefined) existing.photoMosaic = Boolean(photoMosaic);
  if (customTitle !== undefined) existing.customTitle = String(customTitle || '').trim();
  if (customSubtitle !== undefined) existing.customSubtitle = String(customSubtitle || '').trim();
  if (customTheme !== undefined) existing.customTheme = (customTheme === 'light' || customTheme === 'dark') ? customTheme : 'dark';
  if (allowClientViewSwitch !== undefined) existing.allowClientViewSwitch = Boolean(allowClientViewSwitch);
  if (showPageHeader !== undefined) existing.showPageHeader = Boolean(showPageHeader);
  if (fastPhotoPreview !== undefined) existing.fastPhotoPreview = Boolean(fastPhotoPreview);
  if (customUrl !== undefined) existing.customUrl = customUrl ? storage.sanitizeCustomUrl(customUrl) : '';
  if (removeCustomLogo) {
    removeCustomLogoFile(existing.customLogoUrl);
    existing.customLogoUrl = '';
  } else if (customLogoBase64) {
    try {
      existing.customLogoUrl = validateAndSaveCustomLogo(customLogoBase64, existing.id, existing.customLogoUrl);
    } catch (logoErr) {
      return res.status(400).json({ error: logoErr.message });
    }
  }
  
  if (category !== undefined) {
    existing.category = String(category).trim();
  }

  if (divisionId !== undefined && divisionId) {
    const d = (currentDb.divisions || []).find(x => x.id === divisionId);
    if (d) {
      existing.divisionId = d.id;
      existing.division = d.name;
      existing.year = d.name;
      existing.category = d.category;
    }
  } else if (category !== undefined && (!existing.divisionId || (existing.category && existing.category !== probe.category))) {
    // Se mudou de categoria sem divisão específica, atribui a última da categoria em A-Z
    const catDivs = (currentDb.divisions || []).filter(d => d.category === existing.category);
    if (catDivs.length > 0) {
      catDivs.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
      const lastDiv = catDivs[catDivs.length - 1];
      existing.divisionId = lastDiv.id;
      existing.division = lastDiv.name;
      existing.year = lastDiv.name;
    }
  } else if (year !== undefined) {
    existing.year = String(year).trim();
    existing.division = String(year).trim();
  }

  existing.updatedAt = new Date().toISOString();
  currentDb.projects[index] = existing;
  storage.saveUserDb(req.user.id, currentDb);

  if (existing.photoMosaic) {
    warmMosaicPreviewsForProject(existing, currentDb);
  }

  res.json(existing);
});

// 3.1 Quick update project category (for drag & drop)
app.post('/api/projects/:id/category', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });
  const { category, divisionId } = req.body;
  if (!category) return res.status(400).json({ error: 'Categoria é obrigatória' });
  project.category = String(category).trim();

  if (divisionId) {
    const d = (userDb.divisions || []).find(x => x.id === divisionId);
    if (d) {
      project.divisionId = d.id;
      project.division = d.name;
      project.year = d.name;
    }
  } else {
    // Padrão: única divisão disponível ou a última na ordem alfabética de a-z
    const catDivs = (userDb.divisions || []).filter(d => d.category === project.category);
    if (catDivs.length === 0) {
      const currentYear = new Date().getFullYear().toString();
      const newD = {
        id: `div-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        name: currentYear,
        category: project.category,
        parentId: null,
        createdAt: new Date().toISOString()
      };
      if (!Array.isArray(userDb.divisions)) userDb.divisions = [];
      userDb.divisions.push(newD);
      catDivs.push(newD);
    }
    catDivs.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
    const chosen = catDivs[catDivs.length - 1];
    project.divisionId = chosen.id;
    project.division = chosen.name;
    project.year = chosen.name;
  }

  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);
  res.json(project);
});

// 3.1.1 Atualizar permissão de comentários para uma pasta específica
app.put('/api/projects/:id/folders/:folderId/comments', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const folder = (project.folders || []).find(f => f.id === req.params.folderId);
  if (!folder) return res.status(404).json({ error: 'Pasta não encontrada' });

  const {
    allowComments, allowShare, name, hideBrandName, color, password, photoMosaic,
    customTitle, customSubtitle, customTheme, allowClientViewSwitch, showPageHeader, fastPhotoPreview, customUrl, customLogoBase64, removeCustomLogo
  } = req.body;

  if (customUrl !== undefined && String(customUrl).trim()) {
    const urlCheck = storage.isCustomUrlAvailable(customUrl, folder.id);
    if (!urlCheck.available) {
      return res.status(400).json({ error: urlCheck.reason || 'URL personalizada indisponível' });
    }
  }
  if (color !== undefined) {
    folder.color = color ? String(color).trim() : null;
  }
  if (password !== undefined) {
    const trimmedPwd = password ? String(password).trim() : '';
    if (trimmedPwd) {
      folder.password = trimmedPwd;
    } else {
      delete folder.password;
    }
  }
  if (name !== undefined && typeof name === 'string' && name.trim()) {
    const newFolderName = name.trim();
    if (folder.name !== newFolderName) {
      folder.name = newFolderName;
      if (req.body && req.body.renameInDrive === true && folder.id) {
        try {
          const driveCtx = (project.accountId && project.accountId !== 'primary-google')
            ? google.makeAccountContext(userDb, project.accountId)
            : userDb;
          await driveApi.renameFile(driveCtx, folder.id, newFolderName);
        } catch (err) {
          console.warn('Erro ao renomear pasta no Google Drive:', err.message);
        }
      }
    }
  }
  if (allowComments === null || allowComments === undefined || allowComments === 'inherit') {
    delete folder.allowComments;
  } else {
    folder.allowComments = Boolean(allowComments);
  }
  if (allowShare === null || allowShare === undefined || allowShare === 'inherit') {
    delete folder.allowShare;
  } else {
    folder.allowShare = Boolean(allowShare);
  }
  if (hideBrandName === null) {
    delete folder.hideBrandName;
  } else if (hideBrandName !== undefined) {
    folder.hideBrandName = Boolean(hideBrandName);
  }
  if (photoMosaic === null) {
    delete folder.photoMosaic;
  } else if (photoMosaic !== undefined) {
    folder.photoMosaic = Boolean(photoMosaic);
  }
  if (customTitle !== undefined) {
    folder.customTitle = String(customTitle || '').trim();
  }
  if (customSubtitle !== undefined) {
    folder.customSubtitle = String(customSubtitle || '').trim();
  }
  if (customTheme !== undefined) {
    folder.customTheme = (customTheme === 'light' || customTheme === 'dark') ? customTheme : 'dark';
  }
  if (allowClientViewSwitch !== undefined) {
    folder.allowClientViewSwitch = Boolean(allowClientViewSwitch);
  }
  if (showPageHeader !== undefined) {
    folder.showPageHeader = Boolean(showPageHeader);
  }
  if (fastPhotoPreview !== undefined) {
    folder.fastPhotoPreview = Boolean(fastPhotoPreview);
  }
  if (customUrl !== undefined) {
    folder.customUrl = customUrl ? storage.sanitizeCustomUrl(customUrl) : '';
  }
  if (removeCustomLogo) {
    removeCustomLogoFile(folder.customLogoUrl);
    folder.customLogoUrl = '';
  } else if (customLogoBase64) {
    try {
      folder.customLogoUrl = validateAndSaveCustomLogo(customLogoBase64, folder.id, folder.customLogoUrl);
    } catch (logoErr) {
      return res.status(400).json({ error: logoErr.message });
    }
  }

  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);

  if (folder.photoMosaic !== false) {
    warmMosaicPreviewsForProject(project, userDb, folder.id);
  }

  res.json({ success: true, folder, color: folder.color, password: folder.password || '', allowComments: folder.allowComments !== undefined ? folder.allowComments : null, allowShare: folder.allowShare !== undefined ? folder.allowShare : null, hideBrandName: folder.hideBrandName, photoMosaic: folder.photoMosaic !== undefined ? folder.photoMosaic : null });
});

// 3.1.2 Atualizar permissão de comentários e nome para um arquivo/mídia específico (alterando no Google Drive)
app.put('/api/projects/:id/videos/:videoId/comments', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const video = (project.videos || []).find(v => v.id === req.params.videoId);
  if (!video) return res.status(404).json({ error: 'Arquivo não encontrado' });

  const { allowComments, allowShare, title, hideBrandName, color, password } = req.body;
  if (color !== undefined) {
    video.color = color ? String(color).trim() : null;
  }
  if (password !== undefined) {
    const trimmedPwd = password ? String(password).trim() : '';
    if (trimmedPwd) {
      video.password = trimmedPwd;
    } else {
      delete video.password;
    }
  }
  const newName = (typeof title === 'string') ? title.trim() : null;

  if (newName) {
    const currentName = video.fileName || video.title || '';
    if (newName !== currentName) {
      if (video.driveFileId) {
        try {
          // Determina o nome a ser enviado ao Google Drive:
          // Se o usuário não incluiu ponto/extensão mas o original possuía, preservamos a extensão original
          let driveName = newName;
          const origExtMatch = currentName.match(/\.([^.]+)$/);
          if (origExtMatch && !newName.includes('.')) {
            driveName = `${newName}.${origExtMatch[1]}`;
          }

          await driveApi.renameFile(req.user.id, video.driveFileId, driveName);
          video.fileName = driveName;
          video.title = driveName.replace(/\.[^.]+$/, '') || driveName;
        } catch (err) {
          console.error('Erro ao renomear arquivo no Google Drive:', err);
          return res.status(err.status || 502).json({
            error: `Erro ao renomear no Google Drive: ${err.message || 'Falha ao alterar nome no Drive'}`
          });
        }
      } else {
        video.fileName = newName;
        video.title = newName.replace(/\.[^.]+$/, '') || newName;
      }
    }
  }

  if (allowComments === null || allowComments === undefined || allowComments === 'inherit') {
    delete video.allowComments;
  } else {
    video.allowComments = Boolean(allowComments);
  }

  if (allowShare === null || allowShare === undefined || allowShare === 'inherit') {
    delete video.allowShare;
  } else {
    video.allowShare = Boolean(allowShare);
  }

  if (hideBrandName === null) {
    delete video.hideBrandName;
  } else if (hideBrandName !== undefined) {
    video.hideBrandName = Boolean(hideBrandName);
  }

  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, video, password: video.password || '', allowComments: video.allowComments !== undefined ? video.allowComments : null, allowShare: video.allowShare !== undefined ? video.allowShare : null, hideBrandName: video.hideBrandName });
});

// 3.1.3 Definir frame como capa personalizada do vídeo & Logos Personalizados
const APP_DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const COVERS_DIR = path.join(APP_DATA_DIR, 'covers');
try { fs.mkdirSync(COVERS_DIR, { recursive: true }); } catch (e) {}
const LOGOS_DIR = path.join(APP_DATA_DIR, 'logos');
try { fs.mkdirSync(LOGOS_DIR, { recursive: true }); } catch (e) {}
const PREVIEW_CACHE_DIR = path.join(APP_DATA_DIR, 'preview_cache');
try { fs.mkdirSync(PREVIEW_CACHE_DIR, { recursive: true }); } catch (e) {}

function removeCustomLogoFile(existingLogoUrl) {
  if (!existingLogoUrl || typeof existingLogoUrl !== 'string' || !existingLogoUrl.startsWith('/api/logos/')) return;
  const oldName = path.basename(existingLogoUrl.replace('/api/logos/', ''));
  const oldPath = path.join(LOGOS_DIR, oldName);
  if (fs.existsSync(oldPath)) {
    try { fs.unlinkSync(oldPath); } catch (e) {}
  }
}

function pngBufferHasAlphaSupport(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return false;
  // PNG Magic Header: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47 ||
    buf[4] !== 0x0D || buf[5] !== 0x0A || buf[6] !== 0x1A || buf[7] !== 0x0A
  ) {
    return false;
  }
  // IHDR chunk starts at byte 8 (length: 8..11, type 'IHDR': 12..15, data: 16..28)
  const ihdrType = buf.toString('ascii', 12, 16);
  if (ihdrType !== 'IHDR') return false;
  const colorType = buf[25];
  // ColorType 4 = Grayscale + Alpha, ColorType 6 = Truecolor RGBA
  if (colorType === 4 || colorType === 6) return true;
  // ColorType 0, 2 or 3 can have transparency if a tRNS chunk exists
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.toString('ascii', offset + 4, offset + 8);
    if (chunkType === 'tRNS') return true;
    if (chunkType === 'IDAT' || chunkType === 'IEND') break;
    offset += 12 + chunkLen;
  }
  return false;
}

function validateAndSaveCustomLogo(base64Str, entityId, oldLogoUrl) {
  if (!base64Str || typeof base64Str !== 'string') {
    throw new Error('Arquivo de logo inválido.');
  }
  const matches = base64Str.match(/^data:image\/png;base64,([\s\S]+)$/i);
  if (!matches) {
    throw new Error('O logo personalizado precisa estar obrigatoriamente em formato PNG com fundo transparente.');
  }
  const buffer = Buffer.from(matches[1].replace(/\s+/g, ''), 'base64');
  if (!buffer || buffer.length === 0) {
    throw new Error('Arquivo PNG inválido ou vazio.');
  }
  if (buffer.length > 1048576) {
    throw new Error('O logo personalizado deve ter no máximo 1 MB.');
  }
  if (!pngBufferHasAlphaSupport(buffer)) {
    throw new Error('O PNG enviado não possui canal de transparência (fundo transparente obrigatório).');
  }

  fs.mkdirSync(LOGOS_DIR, { recursive: true });
  const safeEntityId = String(entityId || 'logo').replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = `logo_${safeEntityId}_${Date.now()}.png`;
  const filePath = path.join(LOGOS_DIR, fileName);

  removeCustomLogoFile(oldLogoUrl);
  fs.writeFileSync(filePath, buffer);
  return `/api/logos/${fileName}`;
}

app.get('/api/logos/:fileName', (req, res) => {
  const safeName = path.basename(req.params.fileName);
  const filePath = path.join(LOGOS_DIR, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Logo não encontrado');
  }
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=2592000');
  fs.createReadStream(filePath).pipe(res);
});

// 3.1.3c Definir ou remover foto como Capa da Galeria (diretório ou pasta)
app.put('/api/projects/:id/gallery-cover', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const { photoId, folderId } = req.body || {};
  const cleanPhotoId = photoId ? String(photoId).trim() : '';

  if (cleanPhotoId) {
    const exists = (project.videos || []).find(v => v.id === cleanPhotoId);
    if (!exists) return res.status(404).json({ error: 'Foto não encontrada neste diretório' });
  }

  if (folderId) {
    const folder = (project.folders || []).find(f => f.id === folderId);
    if (!folder) return res.status(404).json({ error: 'Pasta não encontrada' });
    if (cleanPhotoId) {
      folder.coverPhotoId = cleanPhotoId;
    } else {
      delete folder.coverPhotoId;
    }
  } else {
    if (cleanPhotoId) {
      project.coverPhotoId = cleanPhotoId;
    } else {
      delete project.coverPhotoId;
    }
  }

  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, coverPhotoId: cleanPhotoId || null, project });
});

// 3.1.3b Reordenar arquivos (fotos/vídeos) e subpastas na galeria (Modo Administrador)
app.put('/api/projects/:id/reorder', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const { videoIds, folderIds } = req.body || {};

  if (Array.isArray(folderIds) && folderIds.length > 0 && Array.isArray(project.folders)) {
    const orderSet = new Map(folderIds.map((fid, i) => [fid, i]));
    const matchingIndices = [];
    const matchingItems = [];
    project.folders.forEach((f, idx) => {
      if (orderSet.has(f.id)) {
        matchingIndices.push(idx);
        matchingItems.push(f);
      }
    });
    matchingItems.sort((a, b) => orderSet.get(a.id) - orderSet.get(b.id));
    matchingIndices.forEach((slotIdx, i) => {
      project.folders[slotIdx] = matchingItems[i];
    });
    project.folders.forEach((f, idx) => { f.sortOrder = idx; });
  }

  if (Array.isArray(videoIds) && videoIds.length > 0 && Array.isArray(project.videos)) {
    const orderSet = new Map(videoIds.map((vid, i) => [vid, i]));
    const matchingIndices = [];
    const matchingItems = [];
    project.videos.forEach((v, idx) => {
      if (orderSet.has(v.id)) {
        matchingIndices.push(idx);
        matchingItems.push(v);
      }
    });
    matchingItems.sort((a, b) => orderSet.get(a.id) - orderSet.get(b.id));
    matchingIndices.forEach((slotIdx, i) => {
      project.videos[slotIdx] = matchingItems[i];
    });
    project.videos.forEach((v, idx) => { v.sortOrder = idx; });
  }

  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, folders: project.folders, videos: project.videos });
});

function parseFormattedSizeToBytes(sizeStr) {
  if (!sizeStr) return 0;
  if (typeof sizeStr === 'number' && sizeStr > 0) return Math.round(sizeStr);
  const str = String(sizeStr).trim().replace(',', '.');
  const m = str.match(/^([\d.]+)\s*(B|KB|MB|GB|TB)$/i);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 0;
  const unit = m[2].toUpperCase();
  const mult = unit === 'TB' ? 1099511627776 : (unit === 'GB' ? 1073741824 : (unit === 'MB' ? 1048576 : (unit === 'KB' ? 1024 : 1)));
  return Math.round(val * mult);
}

app.get('/api/system/disk-space', (req, res) => {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(APP_DATA_DIR);
      const bsize = Number(stats.bsize || stats.frsize || 4096);
      const freeBytes = Number(stats.bavail) * bsize;
      const totalBytes = Number(stats.blocks) * bsize;
      return res.json({ supported: true, freeBytes, totalBytes });
    }
  } catch (e) {}
  res.json({ supported: false, freeBytes: null, totalBytes: null });
});

app.post('/api/projects/:id/download-preflight', async (req, res) => {
  try {
    if (String(req.params.id || '').startsWith('live-')) {
      if (!req.user || !req.user.isAuthor) {
        return res.status(401).json({ error: 'Acesso não autorizado' });
      }
      return res.json({ totalBytes: 0, count: 0, items: [], live: true });
    }
    const found = storage.findUserByProjectId(req.params.id);
    if (!found || !found.project) {
      return res.status(404).json({ error: 'Projeto não encontrado' });
    }
    const { project, userDb, userId } = found;
    if (!isProjectAccessAuthorized(req, project, userId, userDb)) {
      return res.status(401).json({ error: 'Acesso bloqueado: senha necessária' });
    }

    const { itemIds } = req.body || {};
    const idSet = Array.isArray(itemIds) && itemIds.length > 0 ? new Set(itemIds) : null;
    const targetVideos = (project.videos || []).filter(v => (!idSet || idSet.has(v.id)) && isVideoAccessAuthorized(req, v, project, userId, userDb));

    let totalBytes = 0;
    const items = targetVideos.map(v => {
      const bytes = (Number(v.sizeBytes) > 0) ? Number(v.sizeBytes) : parseFormattedSizeToBytes(v.size);
      totalBytes += bytes;
      return {
        id: v.id,
        fileName: v.fileName || v.title || 'arquivo',
        sizeBytes: bytes
      };
    });

    let serverFreeBytes = null;
    try {
      if (typeof fs.statfsSync === 'function') {
        const stats = fs.statfsSync(APP_DATA_DIR);
        const bsize = Number(stats.bsize || stats.frsize || 4096);
        serverFreeBytes = Number(stats.bavail) * bsize;
      }
    } catch (e) {}

    res.json({ totalBytes, count: items.length, items, serverFreeBytes });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao calcular tamanho do download' });
  }
});

app.post('/api/projects/:id/videos/:videoId/cover', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const video = (project.videos || []).find(v => v.id === req.params.videoId);
  if (!video) return res.status(404).json({ error: 'Arquivo não encontrado' });

  const { imageBase64 } = req.body;
  if (!imageBase64 || typeof imageBase64 !== 'string') {
    return res.status(400).json({ error: 'Imagem base64 ausente' });
  }

  try {
    const matches = imageBase64.match(/^data:image\/(jpeg|jpg|png|webp);base64,([\s\S]+)$/i);
    if (!matches) {
      return res.status(400).json({ error: 'Formato de imagem inválido' });
    }
    const ext = matches[1].toLowerCase() === 'jpeg' ? 'jpg' : matches[1].toLowerCase();
    const buffer = Buffer.from(matches[2].replace(/\s+/g, ''), 'base64');
    if (!buffer || buffer.length === 0) {
      return res.status(400).json({ error: 'Imagem inválida ou vazia' });
    }

    fs.mkdirSync(COVERS_DIR, { recursive: true });

    const safeVidId = String(video.id || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `cover_${safeVidId}_${Date.now()}.${ext}`;
    const filePath = path.join(COVERS_DIR, fileName);

    // Remove capa anterior se houver
    if (video.coverUrl && video.coverUrl.startsWith('/api/covers/')) {
      const oldName = path.basename(video.coverUrl.replace('/api/covers/', ''));
      const oldPath = path.join(COVERS_DIR, oldName);
      if (fs.existsSync(oldPath)) {
        try { fs.unlinkSync(oldPath); } catch (e) {}
      }
    }

    try {
      fs.writeFileSync(filePath, buffer);
    } catch (writeErr) {
      if (writeErr && writeErr.code === 'ENOSPC') {
        freeDiskSpaceFromCaches(false);
        try {
          fs.writeFileSync(filePath, buffer);
        } catch (retryErr) {
          if (retryErr && retryErr.code === 'ENOSPC') {
            freeDiskSpaceFromCaches(true);
            fs.writeFileSync(filePath, buffer);
          } else {
            throw retryErr;
          }
        }
      } else {
        throw writeErr;
      }
    }
    const coverUrl = `/api/covers/${fileName}`;
    video.customThumbnailUrl = coverUrl;
    video.coverUrl = coverUrl;
    video.thumbnailUrl = coverUrl;
    video.hasCustomCover = true;

    if (video.driveFileId) {
      for (const otherProj of (userDb.projects || [])) {
        if (!otherProj || otherProj.id === project.id) continue;
        let touched = false;
        for (const ov of (otherProj.videos || [])) {
          if (ov && ov.driveFileId === video.driveFileId) {
            ov.customThumbnailUrl = coverUrl;
            ov.coverUrl = coverUrl;
            ov.thumbnailUrl = coverUrl;
            ov.hasCustomCover = true;
            touched = true;
          }
        }
        if (touched) otherProj.updatedAt = new Date().toISOString();
      }
    }

    project.updatedAt = new Date().toISOString();
    storage.saveUserDb(req.user.id, userDb);

    res.json({ success: true, coverUrl, video });
  } catch (err) {
    console.error('Erro ao salvar capa do vídeo:', err);
    const detail = err && err.code ? ` (${err.code})` : '';
    res.status(500).json({ error: `Erro ao salvar capa do vídeo${detail}` });
  }
});

// 3.1.4 Remover capa manual e restaurar ao padrão
app.delete('/api/projects/:id/videos/:videoId/cover', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const video = (project.videos || []).find(v => v.id === req.params.videoId);
  if (!video) return res.status(404).json({ error: 'Arquivo não encontrado' });

  try {
    const existingCover = video.coverUrl || video.customThumbnailUrl;
    if (existingCover && existingCover.startsWith('/api/covers/')) {
      const oldName = existingCover.replace('/api/covers/', '');
      const oldPath = path.join(COVERS_DIR, oldName);
      if (fs.existsSync(oldPath)) {
        try { fs.unlinkSync(oldPath); } catch (e) {}
      }
    }

    delete video.customThumbnailUrl;
    delete video.coverUrl;
    delete video.hasCustomCover;

    // Se o driveFileId existir e não for imagem, restaura thumbnailUrl original se houver
    if (video.driveFileId && video.type === 'video') {
      delete video.thumbnailUrl;
    }

    if (video.driveFileId) {
      for (const otherProj of (userDb.projects || [])) {
        if (!otherProj || otherProj.id === project.id) continue;
        let touched = false;
        for (const ov of (otherProj.videos || [])) {
          if (ov && ov.driveFileId === video.driveFileId) {
            delete ov.customThumbnailUrl;
            delete ov.coverUrl;
            delete ov.hasCustomCover;
            if (ov.type === 'video') delete ov.thumbnailUrl;
            touched = true;
          }
        }
        if (touched) otherProj.updatedAt = new Date().toISOString();
      }
    }

    project.updatedAt = new Date().toISOString();
    storage.saveUserDb(req.user.id, userDb);

    res.json({ success: true, video });
  } catch (err) {
    console.error('Erro ao remover capa do vídeo:', err);
    res.status(500).json({ error: 'Erro ao remover capa do vídeo' });
  }
});

// Servir capas estáticas salvas
app.get('/api/covers/:fileName', (req, res) => {
  const safeName = path.basename(req.params.fileName);
  const filePath = path.join(COVERS_DIR, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Capa não encontrada');
  }
  const ext = path.extname(safeName).toLowerCase();
  const ctype = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
  res.setHeader('Content-Type', ctype);
  res.setHeader('Cache-Control', 'public, max-age=2592000'); // 30 dias de cache
  fs.createReadStream(filePath).pipe(res);
});

// Helpers para Open Graph e pré-visualizações ricas de links (WhatsApp, Telegram, redes sociais)
function resolvePersistedCustomCoverUrl(videoId, driveFileId) {
  const foundPath = findCustomCoverFile(videoId, driveFileId);
  if (!foundPath) return null;
  return `/api/covers/${path.basename(foundPath)}`;
}

function findCustomCoverFile(videoId, driveFileId) {
  try {
    const candidates = [];
    if (videoId) {
      candidates.push(`cover_${videoId}_`);
      const safeVidId = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_');
      if (safeVidId !== String(videoId)) candidates.push(`cover_${safeVidId}_`);
    }
    if (driveFileId) candidates.push(`cover_vid-${driveFileId}_`);
    const files = fs.readdirSync(COVERS_DIR);
    for (const c of candidates) {
      const match = files.find(f => f.startsWith(c));
      if (match) return path.join(COVERS_DIR, match);
    }
  } catch (e) {}
  return null;
}

function sendDefaultOgIcon(res) {
  const iconPath = path.join(__dirname, 'public', 'assets', 'icon-512.png');
  if (fs.existsSync(iconPath)) {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    return fs.createReadStream(iconPath).pipe(res);
  }
  res.status(404).end();
}

function getRequestOrigin(req, userDb) {
  if (!req) {
    if (userDb && userDb.settings && userDb.settings.baseDomain) {
      const domain = userDb.settings.baseDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      return `https://${domain}`;
    }
    return 'https://cloud.giffu.com.br';
  }
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto = (forwardedProto ? forwardedProto.split(',')[0].trim() : (req.connection && req.connection.encrypted ? 'https' : 'http')) || 'https';
  let host = req.headers['x-forwarded-host'] || req.headers.host || '';
  if (host.includes(',')) host = host.split(',')[0].trim();
  if (!host || host.startsWith('127.0.0.1') || host.startsWith('localhost')) {
    if (userDb && userDb.settings && userDb.settings.baseDomain) {
      host = userDb.settings.baseDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    } else {
      host = 'cloud.giffu.com.br';
    }
  }
  const effectiveProto = (host.includes('giffu.com.br') || host.includes('cloud.')) ? 'https' : proto;
  return `${effectiveProto}://${host}`;
}

function getOgImageUrl(req, userDb, options = {}) {
  const origin = getRequestOrigin(req, userDb);
  const { code, drive, video, proj, cover, v } = options;
  const params = new URLSearchParams();
  if (code) params.set('code', code);
  if (drive) params.set('drive', drive);
  if (video) params.set('video', video);
  if (proj) params.set('proj', proj);
  if (cover) params.set('cover', cover);
  if (v) params.set('v', v);
  const qs = params.toString();
  return qs ? `${origin}/api/og-image?${qs}` : `${origin}/assets/icon-512.png`;
}

function findGalleryCoverItem(project, folderId = null, rawCode = '') {
  if (!project || !Array.isArray(project.videos) || project.videos.length === 0) return null;
  const lowerCode = String(rawCode || '').trim().toLowerCase();
  const findById = (cid) => {
    if (!cid) return null;
    return project.videos.find(v => v.id === cid || v.driveFileId === cid || v.shortCode === cid) || null;
  };
  if (folderId) {
    const folder = (project.folders || []).find(
      f => f.id === folderId || (lowerCode && (f.shortCode === lowerCode || (f.customUrl && f.customUrl === lowerCode)))
    );
    if (folder && folder.coverPhotoId) {
      const folderCover = findById(folder.coverPhotoId);
      if (folderCover) return folderCover;
    }
  }
  if (project.coverPhotoId) {
    const projCover = findById(project.coverPhotoId);
    if (projCover) return projCover;
  }
  return null;
}

// Servir capa ou thumbnail padrão para pré-visualização de links (Open Graph / WhatsApp / Telegram)
app.get('/api/og-image', async (req, res) => {
  try {
    const rawCode = (req.query.code || '').trim();
    const driveId = (req.query.drive || '').trim();
    const videoId = (req.query.video || '').trim();
    const projIdOrSlug = (req.query.proj || '').trim();
    const coverParam = (req.query.cover || '').trim();

    // 1. Capa direta se informada
    if (coverParam) {
      const safeName = path.basename(coverParam);
      const filePath = path.join(COVERS_DIR, safeName);
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
        const ext = path.extname(safeName).toLowerCase();
        const ctype = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
        res.setHeader('Content-Type', ctype);
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return fs.createReadStream(filePath).pipe(res);
      }
    }

    let targetVideo = null;
    let targetProject = null;
    let targetUserDb = null;
    let targetDriveId = driveId;

    // 2. Resolução por shortCode ou slug
    if (rawCode) {
      const resolved = storage.resolveShortLink(rawCode);
      if (resolved) {
        targetProject = resolved.project;
        targetUserDb = resolved.userDb;
        if (resolved.type === 'file' && resolved.videoId) {
          targetVideo = (targetProject.videos || []).find(v => v.id === resolved.videoId || v.driveFileId === resolved.videoId || v.shortCode === rawCode);
        } else if (resolved.type === 'folder' && resolved.folderId) {
          targetVideo = findGalleryCoverItem(targetProject, resolved.folderId, rawCode);
          if (!targetVideo) {
            const folderVids = (targetProject.videos || []).filter(v => v.driveFolderId === resolved.folderId || (v.folderPath && v.folderPath.includes(resolved.folderId)));
            targetVideo = folderVids.find(v => v.hasCustomCover || v.coverUrl) || folderVids[0] || null;
          }
        } else if (resolved.type === 'project') {
          targetVideo = findGalleryCoverItem(targetProject, null, rawCode)
            || (targetProject.videos || []).find(v => v.hasCustomCover || v.coverUrl)
            || (targetProject.videos || [])[0]
            || null;
        }
      }
    }

    // 3. Resolução por driveId se ainda não localizou targetVideo
    if (!targetVideo && targetDriveId) {
      const found = storage.findVideoByDriveId(targetDriveId);
      if (found) {
        targetVideo = found.video;
        targetProject = found.project;
        targetUserDb = found.userDb;
      }
    }

    // 4. Resolução por videoId se ainda não localizou targetVideo
    if (!targetVideo && videoId) {
      const users = ['usr_novelfilmes_gmail_com', 'usr_102181345952808006205', 'usr_105551241729647220818'];
      for (const uid of users) {
        const uDb = storage.getUserDb(uid);
        if (!uDb) continue;
        for (const p of (uDb.projects || [])) {
          const v = (p.videos || []).find(item => item.id === videoId || item.driveFileId === videoId);
          if (v) {
            targetVideo = v;
            targetProject = p;
            targetUserDb = uDb;
            break;
          }
        }
        if (targetVideo) break;
      }
    }

    // 5. Resolução por projeto se ainda não localizou targetVideo
    if (!targetVideo && projIdOrSlug) {
      const foundProj = storage.findProjectBySlug(projIdOrSlug);
      if (foundProj && foundProj.project) {
        targetProject = foundProj.project;
        targetUserDb = foundProj.userDb;
        targetVideo = findGalleryCoverItem(targetProject, null, rawCode)
          || (targetProject.videos || []).find(v => v.hasCustomCover || v.coverUrl)
          || (targetProject.videos || [])[0]
          || null;
      }
    }

    if (targetVideo && !targetDriveId && targetVideo.driveFileId) {
      targetDriveId = targetVideo.driveFileId;
    }

    // REGRA 1: Capa manual definida pelo usuário (se houver, prioridade máxima)
    const hasManualCover = Boolean(
      targetVideo && (
        targetVideo.hasCustomCover === true ||
        (targetVideo.coverUrl && targetVideo.coverUrl.startsWith('/api/covers/')) ||
        (targetVideo.customThumbnailUrl && targetVideo.customThumbnailUrl.startsWith('/api/covers/'))
      )
    );

    if (hasManualCover) {
      const coverUrl = targetVideo.coverUrl || targetVideo.customThumbnailUrl;
      const safeName = path.basename(coverUrl);
      const filePath = path.join(COVERS_DIR, safeName);
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
        const ext = path.extname(safeName).toLowerCase();
        const ctype = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
        res.setHeader('Content-Type', ctype);
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return fs.createReadStream(filePath).pipe(res);
      }
    }

    // Busca arquivo de capa manual correspondente no diretório de capas se existir
    const diskCustomCover = findCustomCoverFile(targetVideo ? targetVideo.id : videoId, targetDriveId);
    if (diskCustomCover && fs.existsSync(diskCustomCover) && fs.statSync(diskCustomCover).size > 0) {
      const ext = path.extname(diskCustomCover).toLowerCase();
      const ctype = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
      res.setHeader('Content-Type', ctype);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      return fs.createReadStream(diskCustomCover).pipe(res);
    }

    // Se o projeto tiver capa manual e o vídeo não tiver capa específica
    if (targetProject && targetProject.coverUrl && targetProject.coverUrl.startsWith('/api/covers/')) {
      const safeName = path.basename(targetProject.coverUrl);
      const filePath = path.join(COVERS_DIR, safeName);
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
        const ext = path.extname(safeName).toLowerCase();
        const ctype = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
        res.setHeader('Content-Type', ctype);
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return fs.createReadStream(filePath).pipe(res);
      }
    }

    // REGRA 2: Capa automática padrão do vídeo (thumbnail gerada automaticamente pelo Google Drive / plataforma)
    if (targetDriveId) {
      // 2.1 Verifica cache em disco (s1024, s600)
      const cacheBase = path.join(PREVIEW_CACHE_DIR, `${targetDriveId}_s1024`);
      const cacheJpg = `${cacheBase}.jpg`;
      const cachePng = `${cacheBase}.png`;
      if (fs.existsSync(cacheJpg) && fs.statSync(cacheJpg).size > 0) {
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return fs.createReadStream(cacheJpg).pipe(res);
      }
      if (fs.existsSync(cachePng) && fs.statSync(cachePng).size > 0) {
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return fs.createReadStream(cachePng).pipe(res);
      }
      const cache600Jpg = path.join(PREVIEW_CACHE_DIR, `${targetDriveId}_s600.jpg`);
      if (fs.existsSync(cache600Jpg) && fs.statSync(cache600Jpg).size > 0) {
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return fs.createReadStream(cache600Jpg).pipe(res);
      }

      // 2.2 Busca miniatura oficial da API do Google Drive
      if (!targetUserDb) {
        targetUserDb = storage.getUserDb('novelfilmes@gmail.com');
      }
      const resolvedAcc = targetProject && targetProject.accountId
        ? resolveAuthorAccount(targetUserDb, targetProject.accountId)
        : null;
      const tokenCtx = (resolvedAcc && resolvedAcc.driveCtx) ? resolvedAcc.driveCtx : (() => targetUserDb);
      const token = await google.getDriveAccessToken(tokenCtx);
      const metaUrl = `https://www.googleapis.com/drive/v3/files/${targetDriveId}?supportsAllDrives=true&fields=id,name,mimeType,hasThumbnail,thumbnailLink`;
      const meta = await new Promise((resolve) => {
        https.get(metaUrl, { headers: { Authorization: `Bearer ${token}` } }, (mres) => {
          let b = '';
          mres.on('data', c => b += c);
          mres.on('end', () => {
            try { resolve(JSON.parse(b)); } catch (e) { resolve(null); }
          });
        }).on('error', () => resolve(null));
      });

      if (meta && meta.hasThumbnail && meta.thumbnailLink) {
        const thumbUrl = meta.thumbnailLink.replace(/=s\d+$/, '=s1024');
        return https.get(thumbUrl, { headers: { Authorization: `Bearer ${token}` } }, (tres) => {
          if (tres.statusCode === 200) {
            const ctype = tres.headers['content-type'] || 'image/jpeg';
            const ext = ctype.includes('png') ? '.png' : '.jpg';
            const targetCachePath = `${cacheBase}${ext}`;
            const tempPath = `${targetCachePath}.tmp.${Date.now()}`;
            const writeStream = fs.createWriteStream(tempPath);

            res.setHeader('Content-Type', ctype);
            res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');

            tres.on('data', chunk => {
              writeStream.write(chunk);
              res.write(chunk);
            });
            tres.on('end', () => {
              writeStream.end(() => {
                try { fs.renameSync(tempPath, targetCachePath); } catch (e) {}
              });
              res.end();
            });
            tres.on('error', () => {
              writeStream.destroy();
              try { fs.unlinkSync(tempPath); } catch (e) {}
              if (!res.headersSent) sendDefaultOgIcon(res);
              else res.destroy();
            });
            return;
          }

          // Fallback para thumbnailLink original caso =s1024 retorne status diferente de 200
          return https.get(meta.thumbnailLink, { headers: { Authorization: `Bearer ${token}` } }, (t2res) => {
            if (t2res.statusCode === 200) {
              res.setHeader('Content-Type', t2res.headers['content-type'] || 'image/jpeg');
              res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
              return t2res.pipe(res);
            }
            sendDefaultOgIcon(res);
          }).on('error', () => sendDefaultOgIcon(res));
        }).on('error', () => sendDefaultOgIcon(res));
      }
    }

    // Fallback: Ícone padrão oficial Giffú Cloud
    return sendDefaultOgIcon(res);
  } catch (err) {
    console.error('Erro na rota /api/og-image:', err.message);
    sendDefaultOgIcon(res);
  }
});

// 3.2 Category Management API (Personalizadas por usuário)
app.get('/api/categories', (req, res) => {
  if (req.user && req.user.isAuthor) {
    const userDb = storage.getUserDb(req.user.id);
    const cats = userDb.categories || [{ id: 'cat-padrao', name: 'Categoria Padrão' }];
    cats.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
    return res.json(cats);
  }
  res.json([{ id: 'cat-padrao', name: 'Categoria Padrão' }]);
});

app.post('/api/categories', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Nome da categoria é obrigatório' });

  if (!Array.isArray(userDb.categories)) {
    userDb.categories = [{ id: 'cat-padrao', name: 'Categoria Padrão' }];
  }

  const existing = userDb.categories.find(c => c.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    return res.status(409).json({ error: 'Já existe uma categoria com este nome', category: existing });
  }

  const newCategory = {
    id: `cat-${Date.now()}`,
    name,
    color: req.body.color ? String(req.body.color).trim() : null
  };

  userDb.categories.push(newCategory);
  userDb.categories.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
  storage.saveUserDb(req.user.id, userDb);
  res.status(201).json({ success: true, category: newCategory, categories: userDb.categories });
});

// 3.3 Renomear Categoria / Atualizar Cor
app.put('/api/categories/:id', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const catId = req.params.id;
  const hasName = req.body.name !== undefined;
  const hasColor = req.body.color !== undefined;

  if (!Array.isArray(userDb.categories)) {
    userDb.categories = [{ id: 'cat-padrao', name: 'Categoria Padrão' }];
  }

  const idx = userDb.categories.findIndex(c => c.id === catId || (c.name && c.name.toLowerCase() === catId.toLowerCase()));
  if (idx === -1) return res.status(404).json({ error: 'Categoria não encontrada' });

  if (hasName) {
    const newName = String(req.body.name || '').trim();
    if (!newName) return res.status(400).json({ error: 'Nome da categoria é obrigatório' });

    const existingSameName = userDb.categories.find((c, i) => i !== idx && c.name.toLowerCase() === newName.toLowerCase());
    if (existingSameName) {
      return res.status(409).json({ error: 'Já existe uma categoria com este nome' });
    }

    const oldName = userDb.categories[idx].name;
    userDb.categories[idx].name = newName;

    // Atualizar projetos que pertenciam ao nome antigo
    (userDb.projects || []).forEach(p => {
      if (p.category === oldName) {
        p.category = newName;
        p.updatedAt = new Date().toISOString();
      }
    });

    // Atualizar divisões que pertenciam ao nome antigo
    (userDb.divisions || []).forEach(d => {
      if (d.category === oldName) {
        d.category = newName;
        d.updatedAt = new Date().toISOString();
      }
    });
  }

  if (hasColor) {
    const newColor = req.body.color ? String(req.body.color).trim() : null;
    userDb.categories[idx].color = newColor;
  }

  userDb.categories.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
  storage.saveUserDb(req.user.id, userDb);
  const updatedCategory = userDb.categories.find(c => c.id === catId || (c.name && c.name.toLowerCase() === catId.toLowerCase()));
  res.json({ success: true, category: updatedCategory, categories: userDb.categories });
});

// 3.4 Deletar Categoria (ATENÇÃO: diretórios vinculados vão para o ARQUIVO)
app.delete('/api/categories/:id', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const catId = req.params.id;

  if (!Array.isArray(userDb.categories) || userDb.categories.length <= 1) {
    return res.status(400).json({ error: 'É necessário manter pelo menos uma categoria no sistema' });
  }

  const idx = (userDb.categories || []).findIndex(c => c.id === catId);
  if (idx === -1) return res.status(404).json({ error: 'Categoria não encontrada' });

  const removedCategory = userDb.categories[idx];
  const removedName = removedCategory.name;
  userDb.categories.splice(idx, 1);

  // Mover diretórios dessa categoria para o Arquivo
  let archivedCount = 0;
  (userDb.projects || []).forEach(p => {
    if (p.category === removedName && !p.archived) {
      p.archived = true;
      p.archivedAt = new Date().toISOString();
      p.updatedAt = new Date().toISOString();
      archivedCount++;
    }
  });

  userDb.categories.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, removedName, archivedCount, categories: userDb.categories });
});

// 3.4.1 Adicionar pasta ou arquivo específico a uma Categoria (comportamento de favoritos/atalhos)
app.post('/api/categories/:id/items', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const catId = req.params.id;
  const cat = (userDb.categories || []).find(
    c => c.id === catId || (c.name && c.name.toLowerCase() === String(catId || '').toLowerCase())
  );
  if (!cat) return res.status(404).json({ error: 'Categoria não encontrada.' });

  const {
    accountId = 'primary-google',
    provider = 'google',
    driveId,
    itemType = 'folder',
    name,
    mimeType = '',
    fileType = 'folder',
    projectId = null,
    moveFromCategoryId = null
  } = req.body || {};

  if (!driveId && !projectId) {
    return res.status(400).json({ error: 'Pasta ou arquivo inválido.' });
  }

  if (projectId) {
    const existingProj = (userDb.projects || []).find(p => p.id === projectId);
    if (existingProj) {
      existingProj.category = cat.name;
      existingProj.updatedAt = new Date().toISOString();
    }
  } else if (driveId) {
    const matchingProj = (userDb.projects || []).find(p => !p.archived && p.driveFolderId === driveId && !p.isFile);
    if (matchingProj && moveFromCategoryId) {
      matchingProj.category = cat.name;
      matchingProj.updatedAt = new Date().toISOString();
    }
  }

  if (moveFromCategoryId && moveFromCategoryId !== cat.id && moveFromCategoryId !== cat.name) {
    const oldCat = (userDb.categories || []).find(
      c => c.id === moveFromCategoryId || (c.name && c.name.toLowerCase() === String(moveFromCategoryId).toLowerCase())
    );
    if (oldCat && Array.isArray(oldCat.items)) {
      oldCat.items = oldCat.items.filter(it =>
        (driveId ? it.driveId !== driveId : true) &&
        (projectId ? it.projectId !== projectId : true)
      );
    }
  }

  if (!Array.isArray(cat.items)) cat.items = [];
  const exists = cat.items.find(it =>
    (driveId && it.driveId === driveId && (it.accountId || 'primary-google') === accountId) ||
    (projectId && it.projectId === projectId)
  );

  if (!exists) {
    cat.items.push({
      id: `catitem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      accountId: accountId || 'primary-google',
      provider: provider || 'google',
      driveId: driveId || '',
      itemType: itemType === 'file' ? 'file' : 'folder',
      name: String(name || 'Item').trim(),
      mimeType: mimeType || '',
      fileType: fileType || (itemType === 'file' ? 'file' : 'folder'),
      projectId: projectId || null,
      addedAt: new Date().toISOString()
    });
  } else {
    if (name) exists.name = String(name).trim();
    if (projectId && !exists.projectId) exists.projectId = projectId;
  }

  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, category: cat, categories: userDb.categories });
});

// 3.4.2 Remover pasta ou arquivo específico de uma Categoria (NUNCA exclui do Drive nem quebra links existentes)
app.delete('/api/categories/:id/items/:itemKey', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const catId = req.params.id;
  const itemKey = decodeURIComponent(req.params.itemKey || '');
  const cat = (userDb.categories || []).find(
    c => c.id === catId || (c.name && c.name.toLowerCase() === String(catId || '').toLowerCase())
  );
  if (!cat) return res.status(404).json({ error: 'Categoria não encontrada.' });

  if (Array.isArray(cat.items)) {
    cat.items = cat.items.filter(it =>
      it.id !== itemKey && it.driveId !== itemKey && it.projectId !== itemKey
    );
  }

  (userDb.projects || []).forEach(p => {
    if (p.category === cat.name && (p.id === itemKey || p.driveFolderId === itemKey)) {
      p.category = '';
      p.updatedAt = new Date().toISOString();
    }
  });

  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, category: cat, categories: userDb.categories });
});

// ==========================================
// 3.5 ROTAS DE DIVISÕES (Substituição de Anos)
// ==========================================

// Listar divisões do autor logado
app.get('/api/divisions', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  res.json(userDb.divisions || []);
});

// Criar nova divisão (ou subdivisão)
app.post('/api/divisions', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const name = String(req.body.name || '').trim();
  const category = String(req.body.category || '').trim();
  const parentId = req.body.parentId ? String(req.body.parentId).trim() : null;

  if (!name) return res.status(400).json({ error: 'Nome da divisão é obrigatório' });
  if (!category) return res.status(400).json({ error: 'Categoria é obrigatória' });

  if (!Array.isArray(userDb.divisions)) userDb.divisions = [];

  const existing = userDb.divisions.find(d => 
    d.category === category && 
    (d.parentId || null) === (parentId || null) && 
    d.name.toLowerCase() === name.toLowerCase()
  );
  if (existing) {
    return res.status(409).json({ error: 'Já existe uma divisão com este nome neste nível', division: existing });
  }

  const newDivision = {
    id: `div-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
    name,
    category,
    parentId: parentId || null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  userDb.divisions.push(newDivision);
  storage.saveUserDb(req.user.id, userDb);
  res.status(201).json({ success: true, division: newDivision, divisions: userDb.divisions });
});

// Atualizar divisão (Renomear, mudar categoria por drag-and-drop, mudar parentId)
app.put('/api/divisions/:id', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const divId = req.params.id;

  if (!Array.isArray(userDb.divisions)) userDb.divisions = [];
  const divIndex = userDb.divisions.findIndex(d => d.id === divId);
  if (divIndex === -1) return res.status(404).json({ error: 'Divisão não encontrada' });

  const division = userDb.divisions[divIndex];
  const oldCategory = division.category;
  const oldName = division.name;

  if (req.body.name !== undefined) {
    const newName = String(req.body.name || '').trim();
    if (!newName) return res.status(400).json({ error: 'Nome da divisão não pode ser vazio' });
    division.name = newName;

    // Se renomeou, atualiza o nome gravado nos projetos associados
    (userDb.projects || []).forEach(p => {
      if (p.divisionId === divId || (p.category === division.category && p.division === oldName)) {
        p.division = newName;
        p.year = newName;
        p.updatedAt = new Date().toISOString();
      }
    });
  }

  let categoryChanged = false;
  if (req.body.category !== undefined) {
    const newCategory = String(req.body.category || '').trim();
    if (newCategory && newCategory !== oldCategory) {
      division.category = newCategory;
      categoryChanged = true;
    }
  }

  if (req.body.parentId !== undefined) {
    const newParentId = req.body.parentId ? String(req.body.parentId).trim() : null;
    if (newParentId !== divId) {
      division.parentId = newParentId;
    }
  }

  if (req.body.color !== undefined) {
    division.color = req.body.color ? String(req.body.color).trim() : null;
  }

  division.updatedAt = new Date().toISOString();

  // Coleta recursiva de todas as subdivisões filhas
  function getAllDescendantDivisionIds(rootId) {
    const result = new Set([rootId]);
    let added = true;
    while (added) {
      added = false;
      userDb.divisions.forEach(d => {
        if (d.parentId && result.has(d.parentId) && !result.has(d.id)) {
          result.add(d.id);
          added = true;
        }
      });
    }
    return result;
  }

  // Se a divisão foi arrastada/movida para outra categoria:
  // Ela leva todas as subdivisões e todos os diretórios de dentro junto!
  if (categoryChanged) {
    const allAffectedDivIds = getAllDescendantDivisionIds(divId);
    
    // Atualiza categoria das subdivisões
    userDb.divisions.forEach(d => {
      if (allAffectedDivIds.has(d.id)) {
        d.category = division.category;
        d.updatedAt = new Date().toISOString();
      }
    });

    // Atualiza os diretórios de dentro junto
    (userDb.projects || []).forEach(p => {
      if (allAffectedDivIds.has(p.divisionId)) {
        p.category = division.category;
        p.updatedAt = new Date().toISOString();
      }
    });
  }

  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, division, divisions: userDb.divisions });
});

// Excluir divisão
app.delete('/api/divisions/:id', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const divId = req.params.id;

  if (!Array.isArray(userDb.divisions)) userDb.divisions = [];
  const div = userDb.divisions.find(d => d.id === divId);
  if (!div) return res.status(404).json({ error: 'Divisão não encontrada' });

  // Coleta todas as subdivisões filhas
  const descendants = new Set([divId]);
  let added = true;
  while (added) {
    added = false;
    userDb.divisions.forEach(d => {
      if (d.parentId && descendants.has(d.parentId) && !descendants.has(d.id)) {
        descendants.add(d.id);
        added = true;
      }
    });
  }

  // Remove as divisões
  userDb.divisions = userDb.divisions.filter(d => !descendants.has(d.id));

  // Garante que a categoria ainda tenha ao menos 1 divisão
  const remainingInCat = userDb.divisions.filter(d => d.category === div.category);
  let fallbackDivId = null;
  if (remainingInCat.length === 0) {
    const currentYear = new Date().getFullYear().toString();
    const fallback = {
      id: `div-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      name: currentYear,
      category: div.category,
      parentId: null,
      createdAt: new Date().toISOString()
    };
    userDb.divisions.push(fallback);
    fallbackDivId = fallback.id;
  } else {
    // Escolhe a última em ordem alfabética A-Z
    remainingInCat.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR', { numeric: true, sensitivity: 'base' }));
    fallbackDivId = remainingInCat[remainingInCat.length - 1].id;
  }

  // Reatribui projetos que estavam na divisão excluída para a divisão fallback
  (userDb.projects || []).forEach(p => {
    if (descendants.has(p.divisionId)) {
      p.divisionId = fallbackDivId;
      const targetDiv = userDb.divisions.find(d => d.id === fallbackDivId);
      if (targetDiv) {
        p.division = targetDiv.name;
        p.year = targetDiv.name;
      }
      p.updatedAt = new Date().toISOString();
    }
  });

  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, divisions: userDb.divisions });
});

// Mover projeto diretamente para uma divisão (via drag-and-drop na Sidebar)
app.post('/api/projects/:id/division', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });
  
  const { divisionId } = req.body;
  if (!divisionId) return res.status(400).json({ error: 'Divisão é obrigatória' });

  const targetDiv = (userDb.divisions || []).find(d => d.id === divisionId);
  if (!targetDiv) return res.status(404).json({ error: 'Divisão não encontrada' });

  project.divisionId = targetDiv.id;
  project.division = targetDiv.name;
  project.year = targetDiv.name;
  project.category = targetDiv.category; // também atualiza a categoria do projeto para a da divisão
  project.updatedAt = new Date().toISOString();

  storage.saveUserDb(req.user.id, userDb);
  res.json(project);
});

// 4. Archive project
app.post('/api/projects/:id/archive', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });
  project.archived = true;
  project.archivedAt = new Date().toISOString();
  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);
  res.json(project);
});

// 5. Unarchive project (restore - se restaurado, a categoria restaura junto se não existir)
app.post('/api/projects/:id/unarchive', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });
  project.archived = false;
  delete project.archivedAt;
  project.updatedAt = new Date().toISOString();

  let categoryRestored = null;
  if (project.category) {
    if (!Array.isArray(userDb.categories)) {
      userDb.categories = [{ id: 'cat-padrao', name: 'Categoria Padrão' }];
    }
    const catExists = userDb.categories.some(c => c.name.toLowerCase() === project.category.toLowerCase());
    if (!catExists) {
      const restoredCategory = {
        id: `cat-${Date.now()}`,
        name: project.category
      };
      userDb.categories.push(restoredCategory);
      categoryRestored = restoredCategory.name;
    }
  }

  storage.saveUserDb(req.user.id, userDb);
  res.json({ project, categoryRestored, categories: userDb.categories });
});

// 6. Delete project
app.delete('/api/projects/:id', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  if (req.query.deleteFromDrive === 'true') {
    if (project.driveFolderId) {
      try {
        await driveApi.deleteDriveFileOrFolder(userDb, project.driveFolderId);
      } catch (err) {
        console.warn('Erro ao excluir pasta no Google Drive:', err.message);
      }
    }
  }

  userDb.projects = (userDb.projects || []).filter(p => p.id !== req.params.id);
  userDb.comments = (userDb.comments || []).filter(c => c.projectId !== req.params.id);
  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true });
});

// 7. Add Video to project
app.post('/api/projects/:id/videos', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const { title, aspectRatio, url, resolution, duration, size } = req.body;
  const newVideo = {
    id: 'vid-' + Date.now(),
    title: (title || `${project.name}-VIDEO`).toUpperCase().trim(),
    aspectRatio: aspectRatio || '16:9',
    url: url || (aspectRatio === '9:16' ? '/assets/sample-9x16.mp4' : '/assets/sample-16x9.mp4'),
    resolution: classifyResolution(resolution),
    duration: duration || '00:10',
    size: (size || '').trim()
  };

  project.videos.push(newVideo);
  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);

  res.status(201).json(newVideo);
});

// 7.1 Upload file directly to mirrored Google Drive directory (AUTHOR ONLY)
app.post('/api/projects/:id/upload', requireAuthor, upload.any(), async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  const files = req.files || (req.file ? [req.file] : []);

  if (!project) {
    files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    return res.status(404).json({ error: 'Projeto não encontrado' });
  }

  if (!files || files.length === 0) {
    return res.status(400).json({ error: 'Nenhum arquivo enviado para upload' });
  }

  // Define pasta de destino: query ?folder=... ou body targetFolderId ou project.driveFolderId
  const targetFolderId = req.query.folder || req.body.targetFolderId || project.driveFolderId;
  if (!targetFolderId) {
    files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    return res.status(400).json({ error: 'ID do diretório do Google Drive não configurado para este projeto' });
  }

  const folderObj = (project.folders || []).find(f => f.id === targetFolderId);
  const folderPath = folderObj ? (folderObj.path || folderObj.name) : '';

  const uploadedItems = [];
  const errors = [];

  for (const f of files) {
    try {
      let item;
      if (project.cloudProvider && project.cloudProvider !== 'google') {
        item = await cloudStorage.uploadFileToCloud(
          userDb,
          project,
          targetFolderId,
          f.path,
          f.originalname,
          f.mimetype
        );
      } else {
        const fullItem = await driveApi.uploadFileToFolder(
          userDb,
          targetFolderId,
          f.path,
          f.originalname,
          f.mimetype
        );
        item = driveApi.formatDriveItem(fullItem, targetFolderId, folderPath, classifyResolution);
      }

      // Desmarcar de removidos caso tenha sido excluído anteriormente
      if (project.removedDriveFileIds) {
        project.removedDriveFileIds = project.removedDriveFileIds.filter(
          id => id !== item.driveFileId && id !== item.fileName
        );
      }

      project.videos = project.videos || [];
      const existingIdx = project.videos.findIndex(v => v.driveFileId === item.driveFileId);
      if (existingIdx >= 0) {
        project.videos[existingIdx] = item;
      } else {
        project.videos.unshift(item);
      }
      uploadedItems.push(item);
    } catch (err) {
      console.error(`Erro ao enviar "${f.originalname}" para o Google Drive:`, err.message);
      errors.push({ file: f.originalname, error: err.message, code: err.code });
    } finally {
      try { fs.unlinkSync(f.path); } catch (e) {}
    }
  }

  if (uploadedItems.length > 0) {
    project.updatedAt = new Date().toISOString();
    storage.saveUserDb(req.user.id, userDb);
    syncQueueManager.enqueueVideosFromProject(project, userDb);
    if (project.photoMosaic || (project.folders || []).some(f => f.photoMosaic)) {
      warmMosaicPreviewsForProject(project, userDb);
    }
  }

  if (uploadedItems.length === 0 && errors.length > 0) {
    const firstErr = errors[0];
    const status = firstErr.code === 'DRIVE_INSUFFICIENT_PERMISSIONS' || firstErr.code === 'DRIVE_FORBIDDEN' ? 403 : 502;
    return res.status(status).json({
      error: firstErr.error,
      code: firstErr.code,
      details: errors
    });
  }

  res.status(201).json({
    success: true,
    items: uploadedItems,
    item: uploadedItems[0] || null,
    errors: errors.length > 0 ? errors : undefined,
    message: uploadedItems.length === 1
      ? `Arquivo "${uploadedItems[0].title}" enviado com sucesso para o Google Drive!`
      : `${uploadedItems.length} arquivos enviados com sucesso para o Google Drive!`
  });
});

// 8. Delete Video from project
app.delete('/api/projects/:id/videos/:videoId', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const vid = (project.videos || []).find(v => v.id === req.params.videoId);
  if (vid) {
    if (req.query.deleteFromDrive === 'true' && vid.driveFileId) {
      try {
        await driveApi.deleteDriveFileOrFolder(userDb, vid.driveFileId);
      } catch (err) {
        console.warn('Erro ao excluir arquivo no Google Drive:', err.message);
      }
    }
    project.removedDriveFileIds = project.removedDriveFileIds || [];
    if (vid.driveFileId && !project.removedDriveFileIds.includes(vid.driveFileId)) {
      project.removedDriveFileIds.push(vid.driveFileId);
    }
    if (vid.fileName && !project.removedDriveFileIds.includes(vid.fileName)) {
      project.removedDriveFileIds.push(vid.fileName);
    }
  }

  project.videos = (project.videos || []).filter(v => v.id !== req.params.videoId);
  userDb.comments = (userDb.comments || []).filter(c => c.videoId !== req.params.videoId);
  storage.saveUserDb(req.user.id, userDb);

  res.json({
    success: true,
    message: req.query.deleteFromDrive === 'true'
      ? 'Arquivo excluído do Google Drive e do Entrega com sucesso'
      : 'Arquivo removido da entrega com sucesso (arquivo mantido intacto no Google Drive)'
  });
});

// 8.1 Delete Folder from project
app.delete('/api/projects/:id/folders/:folderId', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const project = (userDb.projects || []).find(p => p.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  const folderId = req.params.folderId;
  const folder = (project.folders || []).find(f => f.id === folderId);
  if (!folder) return res.status(404).json({ error: 'Pasta não encontrada' });

  if (req.query.deleteFromDrive === 'true') {
    try {
      await driveApi.deleteDriveFileOrFolder(userDb, folderId);
    } catch (err) {
      console.warn('Erro ao excluir pasta no Google Drive:', err.message);
    }
  }

  const foldersToRemove = new Set([folderId]);
  let added = true;
  while (added) {
    added = false;
    (project.folders || []).forEach(f => {
      if (f.parentId && foldersToRemove.has(f.parentId) && !foldersToRemove.has(f.id)) {
        foldersToRemove.add(f.id);
        added = true;
      }
    });
  }

  const vidsToRemove = (project.videos || []).filter(v => {
    const fid = v.driveFolderId || v.folderId;
    return fid && foldersToRemove.has(fid);
  });
  const vidIdsToRemove = new Set(vidsToRemove.map(v => v.id));

  project.folders = (project.folders || []).filter(f => !foldersToRemove.has(f.id));
  project.videos = (project.videos || []).filter(v => !vidIdsToRemove.has(v.id));
  userDb.comments = (userDb.comments || []).filter(c => !vidIdsToRemove.has(c.videoId));

  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, userDb);
  res.json({ success: true, message: 'Pasta removida com sucesso' });
});

// Rate limiting para tentativas de senha (mitigação contra força bruta)
// Máximo de 5 tentativas com falha por intervalo de 10 minutos por IP + projeto
const passwordAttempts = new Map();
const MAX_PASSWORD_ATTEMPTS = 5;
const PASSWORD_WINDOW_MS = 10 * 60 * 1000;

function checkPasswordRateLimit(ip, targetId) {
  const key = `${ip}:${targetId}`;
  const now = Date.now();
  const entry = passwordAttempts.get(key);
  if (!entry) return { allowed: true };
  if (now - entry.firstAttempt > PASSWORD_WINDOW_MS) {
    passwordAttempts.delete(key);
    return { allowed: true };
  }
  if (entry.count >= MAX_PASSWORD_ATTEMPTS) {
    const remainingSec = Math.max(1, Math.ceil((PASSWORD_WINDOW_MS - (now - entry.firstAttempt)) / 1000));
    return { allowed: false, remainingSec };
  }
  return { allowed: true };
}

function recordPasswordFailure(ip, targetId) {
  const key = `${ip}:${targetId}`;
  const now = Date.now();
  const entry = passwordAttempts.get(key);
  if (!entry || (now - entry.firstAttempt > PASSWORD_WINDOW_MS)) {
    passwordAttempts.set(key, { count: 1, firstAttempt: now });
  } else {
    entry.count += 1;
  }
}

function clearPasswordFailure(ip, targetId) {
  const key = `${ip}:${targetId}`;
  passwordAttempts.delete(key);
}

// 9. Verify project/folder/file password (emite cookie HttpOnly assinado para desbloqueio seguro no servidor)
app.post('/api/projects/verify-password', (req, res) => {
  const { projectId, shortCode, slug, folderId, videoId, password } = req.body;
  const resolvedLink = shortCode ? storage.resolveShortLink(shortCode) : null;
  const found = (projectId ? storage.findUserByProjectId(projectId) : null)
    || resolvedLink
    || (slug ? storage.findProjectBySlug(slug) : null);
  if (!found || !found.project) return res.status(404).json({ error: 'Projeto não encontrado' });
  const { project } = found;

  const effectiveVideoId = videoId || (resolvedLink && resolvedLink.type === 'file' ? resolvedLink.videoId : null);
  const effectiveFolderId = folderId || (resolvedLink && resolvedLink.type === 'folder' ? resolvedLink.folderId : null);

  const clientIp = (req.ip || (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || 'unknown').trim();
  const targetKey = effectiveVideoId || effectiveFolderId || project.id || shortCode || slug || 'generic';

  const rateLimit = checkPasswordRateLimit(clientIp, targetKey);
  if (!rateLimit.allowed) {
    return res.status(429).json({
      verified: false,
      error: `Muitas tentativas incorretas. Aguarde ${rateLimit.remainingSec}s para tentar novamente.`,
      retryAfter: rateLimit.remainingSec
    });
  }

  let chain = [];
  let targetFolderObj = null;
  let targetVideoObj = null;

  if (effectiveVideoId) {
    targetVideoObj = (project.videos || []).find(v => v.id === effectiveVideoId || v.shortCode === shortCode || v.driveFileId === effectiveVideoId);
    chain = storage.getVideoPasswordChain(targetVideoObj || effectiveVideoId, project);
  } else if (effectiveFolderId) {
    targetFolderObj = (project.folders || []).find(f => f.id === effectiveFolderId || f.shortCode === shortCode);
    chain = storage.getFolderPasswordChain(targetFolderObj || effectiveFolderId, project);
  } else {
    const pPwd = String(project.password || '').trim();
    if (pPwd) {
      chain = [{
        scopeType: 'project',
        id: project.id,
        shortCode: project.shortCode,
        slug: project.slug,
        password: pPwd
      }];
    }
  }

  const provided = String(password || '').trim();
  const checkEqual = (a, b) => (auth && auth.safeEqual ? auth.safeEqual(a, b) : a === b);

  // Verifica se a senha corresponde ao escopo governante mais específico (chain[0])
  // ou a qualquer escopo correspondente na cadeia hierárquica
  const matchedScopes = chain.filter(s => s.password && checkEqual(s.password, provided));
  const isMatch = chain.length === 0 || (chain[0] && checkEqual(chain[0].password, provided));

  if (isMatch) {
    clearPasswordFailure(clientIp, targetKey);
    const unlockedIdentifiers = [];
    for (const s of matchedScopes) {
      if (s.id) unlockedIdentifiers.push(s.id);
      if (s.shortCode) unlockedIdentifiers.push(s.shortCode);
      if (s.slug) unlockedIdentifiers.push(s.slug);
      if (s.driveFileId) unlockedIdentifiers.push(s.driveFileId);
    }
    if (targetVideoObj) {
      if (targetVideoObj.id) unlockedIdentifiers.push(targetVideoObj.id);
      if (targetVideoObj.shortCode) unlockedIdentifiers.push(targetVideoObj.shortCode);
      if (targetVideoObj.driveFileId) unlockedIdentifiers.push(targetVideoObj.driveFileId);
    }
    if (targetFolderObj) {
      if (targetFolderObj.id) unlockedIdentifiers.push(targetFolderObj.id);
      if (targetFolderObj.shortCode) unlockedIdentifiers.push(targetFolderObj.shortCode);
    }
    if (!effectiveVideoId && !effectiveFolderId) {
      if (project.id) unlockedIdentifiers.push(project.id);
      if (project.slug) unlockedIdentifiers.push(project.slug);
      if (project.shortCode) unlockedIdentifiers.push(project.shortCode);
    }

    if (auth && typeof auth.grantPasswordUnlock === 'function') {
      auth.grantPasswordUnlock(req, res, unlockedIdentifiers);
    }
    return res.json({
      verified: true,
      projectId: project.id,
      shortCode: project.shortCode,
      folderId: targetFolderObj ? targetFolderObj.id : null,
      videoId: targetVideoObj ? targetVideoObj.id : null,
      unlockedIds: unlockedIdentifiers
    });
  }

  recordPasswordFailure(clientIp, targetKey);
  return res.status(401).json({ verified: false, error: 'Senha incorreta' });
});

// 10. Add comment (suporta texto e/ou anexo de imagem hospedado na pasta Zomments no Google Drive)
app.post('/api/comments', requireUser, upload.single('image'), async (req, res) => {
  const { projectId, videoId, timecode, timecodeFormatted, content } = req.body;
  const hasImage = Boolean(req.file);

  if (!projectId || !videoId || (!content && !hasImage)) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
    return res.status(400).json({ error: 'Comentário deve conter texto ou imagem anexada' });
  }

  const found = storage.findUserByProjectId(projectId);
  if (!found) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
    return res.status(404).json({ error: 'Projeto não encontrado' });
  }
  const { userDb, userId, project } = found;
  const targetVid = (project.videos || []).find(v => v.id === videoId);

  if (!isVideoAccessAuthorized(req, targetVid || videoId, project, userId, userDb)) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
    return res.status(401).json({ error: 'Item protegido por senha.' });
  }

  // Quem define se é Autor neste comentário é exclusivamente ser o dono deste projeto
  const isAuthor = isProjectOwnerUser(req.user, userId, userDb);
  if (!isAuthor) {
    const vid = (project.videos || []).find(v => v.id === videoId);
    if (!storage.isCommentsAllowed(vid, project)) {
      if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
      return res.status(403).json({ error: 'Comentários estão desativados para este item' });
    }
  }

  let imageAttachment = null;
  if (req.file) {
    try {
      if (project.cloudProvider && project.cloudProvider !== 'google') {
        imageAttachment = await cloudStorage.uploadCommentImageToCloud(
          userDb,
          project,
          req.file.path,
          req.file.originalname,
          req.file.mimetype
        );
      } else {
        const rootFolderId = project.driveFolderId || driveApi.extractFileId(project.driveLink);
        if (!rootFolderId) {
          throw new Error('Diretório raiz do Google Drive não configurado para este projeto');
        }

        // 1. Obtém ou cria a pasta "Zomments" na raiz do diretório do projeto no Drive
        const zommentsFolder = await driveApi.getOrCreateZommentsFolder(userDb, rootFolderId);

        // 2. Lista os arquivos atuais na pasta Zomments para checar colisão de nomes
        const existingFiles = await driveApi.listFilesInFolder(userDb, zommentsFolder.id);
        const existingNames = existingFiles.map(f => f.name);

        // 3. Aplica a regra de resolução: imagens com mesmo nome recebem (1), (2), sucessivamente...
        const finalFileName = driveApi.resolveUniqueFileName(existingNames, req.file.originalname);

        // 4. Faz upload diretamente para a pasta Zomments no Google Drive
        const uploadedItem = await driveApi.uploadFileToFolder(
          userDb,
          zommentsFolder.id,
          req.file.path,
          finalFileName,
          req.file.mimetype
        );

        imageAttachment = {
          name: finalFileName,
          originalName: req.file.originalname,
          driveFileId: uploadedItem.id,
          driveFolderId: zommentsFolder.id,
          mimeType: req.file.mimetype,
          size: req.file.size,
          url: `/api/comments/attachment/${uploadedItem.id}?project=${encodeURIComponent(project.id)}`
        };
      }
    } catch (uploadErr) {
      console.error('Erro ao enviar imagem do comentário:', uploadErr);
      return res.status(502).json({ error: 'Falha ao salvar imagem do comentário: ' + (uploadErr.message || 'Erro desconhecido') });
    } finally {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
    }
  }

  const trimmedContent = (content || '').trim();
  const mentions = storage.extractMentionsFromText(trimmedContent, userDb, projectId);

  const newComment = {
    id: 'comm-' + Date.now(),
    projectId,
    videoId,
    authorName: req.user.name,
    authorEmail: req.user.email,
    authorAvatar: req.user.avatar,
    isAuthor,
    timecode: Number(timecode) || 0,
    timecodeFormatted: timecodeFormatted || '00:00',
    content: trimmedContent,
    image: imageAttachment,
    mentions,
    resolved: false,
    resolvedAt: null,
    resolvedBy: null,
    createdAt: new Date().toISOString(),
    replies: []
  };

  userDb.comments = userDb.comments || [];
  userDb.comments.push(newComment);
  storage.saveUserDb(userId, userDb);

  broadcastNotificationEvent({
    type: 'comment_created',
    commentId: newComment.id,
    projectId: newComment.projectId,
    videoId: newComment.videoId,
    actorEmail: req.user.email || '',
    timestamp: Date.now()
  });

  res.status(201).json(newComment);
});

// 11. Reply to comment
app.post('/api/comments/:id/reply', requireUser, (req, res) => {
  const found = storage.findCommentById(req.params.id);
  if (!found) return res.status(404).json({ error: 'Comentário não encontrado' });
  const { comment, userDb, userId } = found;

  const isAuthor = isProjectOwnerUser(req.user, userId, userDb);
  if (!isAuthor) {
    const proj = (userDb.projects || []).find(p => p.id === comment.projectId);
    const vid = proj && (proj.videos || []).find(v => v.id === comment.videoId);
    if (!storage.isCommentsAllowed(vid, proj)) {
      return res.status(403).json({ error: 'Comentários estão desativados para este item' });
    }
  }

  const { content } = req.body;
  if (!content) return res.status(400).json({ error: 'Conteúdo vazio' });

  const trimmedContent = content.trim();
  const mentions = storage.extractMentionsFromText(trimmedContent, userDb, comment.projectId);

  const reply = {
    id: 'rep-' + Date.now(),
    authorName: req.user.name,
    authorEmail: req.user.email,
    authorAvatar: req.user.avatar,
    isAuthor,
    content: trimmedContent,
    mentions,
    createdAt: new Date().toISOString()
  };

  comment.replies = comment.replies || [];
  comment.replies.push(reply);

  // Qualquer nova resposta torna o comentário pai pendente novamente (mesmo que estivesse concluído)
  comment.resolved = false;
  comment.resolvedAt = null;
  comment.resolvedBy = null;
  comment.updatedAt = reply.createdAt;

  storage.saveUserDb(userId, userDb);

  broadcastNotificationEvent({
    type: 'reply_created',
    commentId: comment.id,
    replyId: reply.id,
    projectId: comment.projectId,
    videoId: comment.videoId,
    actorEmail: req.user.email || '',
    timestamp: Date.now()
  });

  res.status(201).json(reply);
});

// Quem pode editar/excluir: o dono do comentário ou o Autor proprietário do projeto
function canModify(user, ownerEmail, authorUserId, ownerDb) {
  if (!user) return false;
  if (isProjectOwnerUser(user, authorUserId, ownerDb)) return true;
  return Boolean(ownerEmail && user.email && String(user.email).toLowerCase() === String(ownerEmail).toLowerCase());
}

// Edit comment
app.put('/api/comments/:id', requireUser, (req, res) => {
  const found = storage.findCommentById(req.params.id);
  if (!found) return res.status(404).json({ error: 'Comentário não encontrado' });
  const { comment, userDb, userId } = found;

  if (!canModify(req.user, comment.authorEmail, userId, userDb)) {
    return res.status(403).json({ error: 'Sem permissão' });
  }

  const { content } = req.body;
  if (!content) return res.status(400).json({ error: 'Conteúdo vazio' });

  comment.content = content.trim();
  comment.mentions = storage.extractMentionsFromText(comment.content, userDb, comment.projectId);
  comment.updatedAt = new Date().toISOString();
  storage.saveUserDb(userId, userDb);

  broadcastNotificationEvent({
    type: 'comment_updated',
    commentId: comment.id,
    projectId: comment.projectId,
    videoId: comment.videoId,
    actorEmail: req.user.email || '',
    timestamp: Date.now()
  });

  res.json(comment);
});

// Delete comment (exclui a imagem no Drive e, se só houver 1 na pasta Zomments, remove a pasta também)
app.delete('/api/comments/:id', requireUser, async (req, res) => {
  const found = storage.findCommentById(req.params.id);
  if (!found) return res.status(404).json({ error: 'Comentário não encontrado' });
  const { comment, userDb, userId } = found;

  if (!canModify(req.user, comment.authorEmail, userId, userDb)) {
    return res.status(403).json({ error: 'Sem permissão' });
  }

  // Se o comentário tem imagem anexada no Google Drive
  if (comment.image && comment.image.driveFileId) {
    try {
      await driveApi.deleteCommentImage(userDb, comment.image.driveFileId, comment.image.driveFolderId);
    } catch (err) {
      console.warn('Erro ao remover imagem do comentário no Google Drive:', err.message);
    }
  }

  userDb.comments = (userDb.comments || []).filter(c => c.id !== req.params.id);
  storage.saveUserDb(userId, userDb);

  broadcastNotificationEvent({
    type: 'comment_deleted',
    commentId: comment.id,
    projectId: comment.projectId,
    videoId: comment.videoId,
    actorEmail: req.user.email || '',
    timestamp: Date.now()
  });

  res.json({ success: true });
});

// Servir imagem anexada em comentário diretamente do Google Drive (ou placeholder Unavailable Picture)
app.get('/api/comments/attachment/:fileId', async (req, res) => {
  const fileId = req.params.fileId;
  const projectId = req.query.project;

  if (!projectId || !fileId) {
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.status(404).send(driveApi.getUnavailablePictureSvg());
  }

  const found = storage.findUserByProjectId(projectId);
  if (!found) {
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.status(404).send(driveApi.getUnavailablePictureSvg());
  }
  const { userDb, userId, project } = found;

  if (!isProjectAccessAuthorized(req, project, userId, userDb)) {
    return res.status(401).send('Diretório protegido por senha');
  }

  try {
    return await driveApi.streamFile(req, res, userDb, fileId, { download: false, fileName: 'comment-attachment.jpg' });
  } catch (err) {
    console.warn(`[Comments] Imagem indisponível no Drive (${fileId}):`, err.message);
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.status(404).send(driveApi.getUnavailablePictureSvg());
  }
});

// Toggle Resolve comment (Restrito exclusivamente ao Autor proprietário daquele projeto)
app.post('/api/comments/:id/toggle-resolve', requireUser, (req, res) => {
  const found = storage.findCommentById(req.params.id);
  if (!found) return res.status(404).json({ error: 'Comentário não encontrado' });
  const { comment, userDb, userId } = found;

  // Clientes daquele projeto não podem marcar comentários como concluídos - apenas o autor do projeto
  if (!isProjectOwnerUser(req.user, userId, userDb)) {
    return res.status(403).json({ error: 'Apenas o autor deste projeto pode marcar comentários como concluídos.' });
  }

  const shouldResolve = typeof req.body.resolved === 'boolean' ? req.body.resolved : !comment.resolved;
  comment.resolved = shouldResolve;
  comment.resolvedAt = shouldResolve ? new Date().toISOString() : null;
  comment.resolvedBy = shouldResolve ? {
    name: req.user.name,
    email: req.user.email,
    isAuthor: true
  } : null;

  storage.saveUserDb(userId, userDb);

  broadcastNotificationEvent({
    type: 'comment_resolved',
    commentId: comment.id,
    resolved: comment.resolved,
    projectId: comment.projectId,
    videoId: comment.videoId,
    actorEmail: req.user.email || '',
    timestamp: Date.now()
  });

  res.json(comment);
});

// Edit reply
app.put('/api/comments/:id/reply/:replyId', requireUser, (req, res) => {
  const found = storage.findCommentById(req.params.id);
  if (!found) return res.status(404).json({ error: 'Comentário não encontrado' });
  const { comment, userDb, userId } = found;

  const reply = (comment.replies || []).find(r => r.id === req.params.replyId);
  if (!reply) return res.status(404).json({ error: 'Resposta não encontrada' });
  if (!canModify(req.user, reply.authorEmail, userId, userDb)) return res.status(403).json({ error: 'Sem permissão' });

  const { content } = req.body;
  if (!content) return res.status(400).json({ error: 'Conteúdo vazio' });

  reply.content = content.trim();
  reply.mentions = storage.extractMentionsFromText(reply.content, userDb, comment.projectId);
  reply.updatedAt = new Date().toISOString();
  storage.saveUserDb(userId, userDb);

  broadcastNotificationEvent({
    type: 'reply_updated',
    commentId: comment.id,
    replyId: reply.id,
    projectId: comment.projectId,
    videoId: comment.videoId,
    actorEmail: req.user.email || '',
    timestamp: Date.now()
  });

  res.json(reply);
});

// Delete reply
app.delete('/api/comments/:id/reply/:replyId', requireUser, (req, res) => {
  const found = storage.findCommentById(req.params.id);
  if (!found) return res.status(404).json({ error: 'Comentário não encontrado' });
  const { comment, userDb, userId } = found;

  const target = (comment.replies || []).find(r => r.id === req.params.replyId);
  if (target && !canModify(req.user, target.authorEmail, userId, userDb)) {
    return res.status(403).json({ error: 'Sem permissão' });
  }

  comment.replies = (comment.replies || []).filter(r => r.id !== req.params.replyId);
  storage.saveUserDb(userId, userDb);

  broadcastNotificationEvent({
    type: 'reply_deleted',
    commentId: comment.id,
    replyId: req.params.replyId,
    projectId: comment.projectId,
    videoId: comment.videoId,
    actorEmail: req.user.email || '',
    timestamp: Date.now()
  });

  res.json({ success: true });
});

// Real-time Server-Sent Events (SSE) para notificações instantâneas
const notificationSseClients = new Set();

function broadcastNotificationEvent(payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const clientRes of notificationSseClients) {
    try {
      clientRes.write(data);
    } catch (e) {
      notificationSseClients.delete(clientRes);
    }
  }
}

app.get('/api/notifications/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: Date.now() })}\n\n`);
  notificationSseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      clearInterval(heartbeat);
      notificationSseClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    notificationSseClients.delete(res);
  });
});

// Notificações de comentários pendentes e histórico
app.get('/api/notifications', (req, res) => {
  const currentProjectId = req.query.projectId || null;
  const currentCode = req.query.code || null;
  const result = storage.getPendingNotifications(req.user, currentProjectId, currentCode);
  const pending = Array.isArray(result) ? result : (result.pending || []);
  const history = Array.isArray(result) ? [] : (result.history || []);
  res.json({
    ok: true,
    isAuthor: Boolean(req.user && req.user.isAuthor),
    user: req.user ? { id: req.user.id, name: req.user.name, email: req.user.email, isAuthor: req.user.isAuthor } : null,
    pending,
    history
  });
});

// 12. Sync from Google Drive link
app.post('/api/drive/sync', requireAuthor, async (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  const { driveLink, projectId } = req.body;
  const probe = (userDb.projects || []).find(p => p.id === projectId);
  if (!probe) return res.status(404).json({ error: 'Projeto não encontrado' });

  const linkToSync = (driveLink || probe.driveLink || '').trim();
  if (!linkToSync) {
    return res.status(400).json({ error: 'Link do Google Drive não fornecido' });
  }

  const draft = JSON.parse(JSON.stringify(probe));
  draft.driveLink = linkToSync;

  let result;
  try {
    result = await mirrorProject(draft, userDb);
  } catch (err) {
    console.error('Falha ao espelhar pasta:', err.message);
    return res.status(mirrorErrorStatus(err)).json({ error: err.message, code: err.code });
  }

  const currentDb = storage.getUserDb(req.user.id);
  const project = (currentDb.projects || []).find(p => p.id === projectId);
  if (!project) return res.status(404).json({ error: 'Projeto não encontrado' });

  applyMirror(project, draft);
  project.updatedAt = new Date().toISOString();
  storage.saveUserDb(req.user.id, currentDb);

  const count = project.videos.length;
  const videoCount = (project.videos || []).filter(v => v.type !== 'image').length;
  const imageCount = (project.videos || []).filter(v => v.type === 'image').length;
  let breakdown = '';
  if (videoCount > 0 && imageCount > 0) {
    breakdown = ` (${videoCount} vídeo${videoCount > 1 ? 's' : ''}, ${imageCount} foto${imageCount > 1 ? 's' : ''})`;
  } else if (imageCount > 0) {
    breakdown = ` (${imageCount} foto${imageCount > 1 ? 's' : ''})`;
  } else if (videoCount > 0) {
    breakdown = ` (${videoCount} vídeo${videoCount > 1 ? 's' : ''})`;
  }

  let message;
  if (result.source === 'api') {
    message = count > 0
      ? `${count} arquivo(s)${breakdown} espelhado(s) da pasta "${result.resolvedFolder}" pela API do Google Drive.`
      : `Pasta "${result.resolvedFolder}" encontrada, mas nenhum vídeo ou foto foi localizado nela.`;
  } else if (result.source === 'local') {
    message = count > 0
      ? `${count} arquivo(s)${breakdown} espelhado(s) da pasta local do Drive.`
      : 'Pasta localizada, mas nenhum arquivo de vídeo ou foto foi encontrado nela.';
  } else {
    message = 'Pasta vinculada. Faça login com Google como Autor para espelhar pela API do Drive.';
  }

  // Dispara processamento em segundo plano das rendições Frame.io para vídeos novos
  if (project && Array.isArray(project.videos) && project.videos.length > 0) {
    syncQueueManager.enqueueVideosFromProject(project, userDb);
    if (project.photoMosaic || (project.folders || []).some(f => f.photoMosaic)) {
      warmMosaicPreviewsForProject(project, currentDb);
    }
  }

  res.json({
    success: true,
    source: result.source,
    resolvedFolder: result.resolvedFolder,
    detectedFiles: count,
    message
  });
});

// 13. Batch Zip Download
async function handleDownloadZip(req, res) {
  const projectId = String(req.params.id || '');
  const itemsParam = req.query.items || req.body?.items;
  const folderParam = req.query.folder || req.query.pasta;
  const foldersParam = req.query.folders || req.body?.folders;

  let project = null;
  let userDb = null;
  let driveCtx = null;
  let targetVideos = [];

  if (projectId.startsWith('live-')) {
    if (!req.user || !req.user.isAuthor) {
      return res.status(401).send('Faça login como autor para baixar pastas do Drive.');
    }
    userDb = storage.getUserDb(req.user.id);
    const accountId = projectId.slice('live-'.length) || 'primary-google';
    const resolved = resolveAuthorAccount(userDb, accountId);
    if (!resolved || resolved.account.provider !== 'google') {
      return res.status(404).send('Conta Google Drive não encontrada');
    }
    driveCtx = resolved.driveCtx;

    const allFolders = [];
    const allVideos = [];
    const seenVidIds = new Set();
    const pushVideo = (v) => {
      if (!v || !v.driveFileId || seenVidIds.has(v.driveFileId)) return;
      seenVidIds.add(v.driveFileId);
      allVideos.push(v);
    };

    try {
      const folderIdsToScan = [];
      if (foldersParam) {
        const fids = Array.isArray(foldersParam) ? foldersParam : String(foldersParam).split(',');
        fids.map(s => String(s).trim()).filter(s => s && s !== 'root').forEach(fid => folderIdsToScan.push(fid));
      } else if (folderParam && folderParam !== 'root' && (!itemsParam || itemsParam === 'all')) {
        folderIdsToScan.push(String(folderParam).trim());
      }

      let rootName = (req.query.name && String(req.query.name).trim()) || 'Download';
      for (const fid of folderIdsToScan) {
        const mirrored = await driveApi.mirrorFolder(driveCtx, `https://drive.google.com/drive/folders/${fid}`, classifyResolution, { allowReadOnly: true });
        if (folderIdsToScan.length === 1 && mirrored.folderName) {
          rootName = mirrored.folderName;
        }
        (mirrored.folders || []).forEach(f => allFolders.push(f));
        (mirrored.videos || []).forEach(v => pushVideo(v));
      }

      if (itemsParam && itemsParam !== 'all') {
        const rawIds = Array.isArray(itemsParam) ? itemsParam : String(itemsParam).split(',');
        for (const rawId of rawIds) {
          const cleanId = String(rawId).trim();
          if (!cleanId || seenVidIds.has(cleanId)) continue;
          try {
            const meta = await driveApi.getItem(driveCtx, cleanId);
            if (meta && meta.id && meta.mimeType !== 'application/vnd.google-apps.folder') {
              pushVideo({
                id: meta.id,
                driveFileId: meta.id,
                fileName: meta.name || 'arquivo',
                title: meta.name || 'arquivo',
                mimeType: meta.mimeType || ''
              });
            }
          } catch (e) {}
        }
      }

      project = {
        id: projectId,
        name: rootName,
        driveFolderId: folderIdsToScan.length === 1 ? folderIdsToScan[0] : 'root',
        folders: allFolders,
        videos: allVideos
      };
      targetVideos = allVideos;
    } catch (err) {
      console.error('Erro ao preparar download .zip de pasta live:', err.message);
      return res.status(err.status || 500).send(err.message || 'Erro ao preparar download da pasta');
    }

    if (targetVideos.length === 0) {
      return res.status(404).send('Nenhum arquivo encontrado para compactação');
    }
  } else {
    const found = storage.findUserByProjectId(projectId) || storage.findProjectBySlug(projectId);
    if (!found) return res.status(404).send('Diretório não encontrado');
    project = found.project;
    userDb = found.userDb;
    driveCtx = (project && project.accountId && project.accountId !== 'primary-google')
      ? google.makeAccountContext(userDb, project.accountId)
      : userDb;
    targetVideos = project.videos || [];

  // Se está baixando o diretório inteiro (sem pasta ou itens específicos), exige autorização do diretório
  if (!folderParam && !foldersParam && (!itemsParam || itemsParam === 'all')) {
    if (!isProjectAccessAuthorized(req, project, found.userId, userDb)) {
      return res.status(401).send('Acesso bloqueado: senha incorreta');
    }
  } else if (folderParam && !foldersParam && (!itemsParam || itemsParam === 'all')) {
    if (!isFolderAccessAuthorized(req, folderParam, project, found.userId, userDb, folderParam)) {
      return res.status(401).send('Acesso bloqueado: senha da pasta incorreta');
    }
  }

  if (foldersParam || (itemsParam && itemsParam !== 'all')) {
    const selectedItemIds = new Set();
    if (itemsParam && itemsParam !== 'all') {
      const ids = Array.isArray(itemsParam) ? itemsParam : String(itemsParam).split(',');
      ids.forEach(s => selectedItemIds.add(String(s).trim()));
    }

    if (foldersParam) {
      const fids = Array.isArray(foldersParam) ? foldersParam : String(foldersParam).split(',');
      const folderSet = new Set(fids.map(s => String(s).trim()));
      let added = true;
      while (added) {
        added = false;
        for (const f of (project.folders || [])) {
          if (folderSet.has(f.parentId) && !folderSet.has(f.id)) {
            folderSet.add(f.id);
            added = true;
          }
        }
      }
      (project.videos || []).forEach(v => {
        if (folderSet.has(v.driveFolderId)) {
          selectedItemIds.add(v.id);
        }
      });
    }

    if (selectedItemIds.size > 0) {
      targetVideos = targetVideos.filter(v => selectedItemIds.has(v.id));
    }
  } else if (folderParam) {
    const folderSet = new Set([folderParam]);
    let added = true;
    while (added) {
      added = false;
      for (const f of (project.folders || [])) {
        if (folderSet.has(f.parentId) && !folderSet.has(f.id)) {
          folderSet.add(f.id);
          added = true;
        }
      }
    }
    targetVideos = targetVideos.filter(v => {
      const fid = v.driveFolderId || v.folderId;
      return folderSet.has(fid);
    });
  }

    // Filtra apenas os vídeos para os quais o usuário tem autorização de senha (pasta e arquivo)
    targetVideos = targetVideos.filter(v => isVideoAccessAuthorized(req, v, project, found.userId, userDb));

    if (targetVideos.length === 0) {
      return res.status(401).send('Nenhum arquivo desbloqueado disponível para compactação');
    }
  }

  const scopedFolderObj = folderParam ? (project.folders || []).find(f => f.id === folderParam) : null;
  const zipBaseName = scopedFolderObj ? (scopedFolderObj.name || project.name) : (project.name || 'Entrega');
  const safeProjectName = zipBaseName.replace(/[/\\?%*:|"<>]/g, '_').trim();
  const zipFileName = `${safeProjectName}.zip`;

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(zipFileName)}`);

  const archive = new ZipArchive({
    zlib: { level: 0 }
  });

  archive.on('warning', (err) => {
    console.warn('Aviso no ZipArchive:', err);
  });

  archive.on('error', (err) => {
    console.error('Erro no ZipArchive:', err);
    if (!res.headersSent) res.status(500).send('Erro ao gerar arquivo compactado');
    else res.destroy();
  });

  res.on('close', () => {
    archive.destroy();
  });

  archive.pipe(res);

  // Map folders to calculate relative path in zip
  const folderMap = new Map();
  (project.folders || []).forEach(f => {
    if (f && f.id) folderMap.set(f.id, f);
  });

  function resolveFileFolderPath(v, baseFolderId) {
    let p = '';
    // 1. Direct folderPath from item if present (populated during Drive scan)
    if (v.folderPath) {
      p = v.folderPath;
    } else if (v.driveFolderId && folderMap.has(v.driveFolderId)) {
      const f = folderMap.get(v.driveFolderId);
      if (f.path) {
        p = f.path;
      } else {
        const parts = [];
        let curr = f;
        const visited = new Set();
        while (curr && !visited.has(curr.id) && curr.id !== project.driveFolderId) {
          visited.add(curr.id);
          parts.unshift(curr.name || 'Pasta');
          curr = curr.parentId ? folderMap.get(curr.parentId) : null;
        }
        p = parts.join('/');
      }
    }

    p = (p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();

    // If downloading inside a subfolder (folderParam)
    if (baseFolderId && baseFolderId !== project.driveFolderId && folderMap.has(baseFolderId)) {
      const baseF = folderMap.get(baseFolderId);
      const basePath = (baseF.path || baseF.name || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
      if (basePath && p.startsWith(basePath)) {
        p = p.slice(basePath.length).replace(/^\/+/, '');
      }
    }

    if (!p) return '';
    return p
      .split('/')
      .map(seg => seg.replace(/[/\\?%*:|"<>]/g, '_').trim())
      .filter(seg => seg && seg !== '.' && seg !== '..')
      .join('/');
  }

  const createdDirs = new Set();
  function ensureZipDir(dirPath) {
    if (!dirPath) return;
    const parts = dirPath.split('/');
    let cur = '';
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      const key = cur.toLowerCase() + '/';
      if (!createdDirs.has(key)) {
        createdDirs.add(key);
        try {
          archive.append(null, { name: cur + '/' });
        } catch (e) {}
      }
    }
  }

  const usedPaths = new Set();

  for (const v of targetVideos) {
    let fileName = v.fileName || `${v.title || 'arquivo'}.${v.type === 'image' ? 'jpg' : 'mp4'}`;
    fileName = fileName.replace(/[/\\?%*:|"<>]/g, '_');
    const ext = path.extname(fileName) || (v.type === 'image' ? '.jpg' : '.mp4');
    const baseName = path.basename(fileName, ext);
    let nameCandidate = `${baseName}${ext}`;

    const relDir = resolveFileFolderPath(v, folderParam);
    if (relDir) {
      ensureZipDir(relDir);
    }

    let fullEntryPath = relDir ? `${relDir}/${nameCandidate}` : nameCandidate;
    let counter = 1;
    while (usedPaths.has(fullEntryPath.toLowerCase())) {
      const suffixedName = `${baseName} (${counter})${ext}`;
      fullEntryPath = relDir ? `${relDir}/${suffixedName}` : suffixedName;
      counter++;
    }
    usedPaths.add(fullEntryPath.toLowerCase());

    try {
      let stream = null;
      if (v.driveFileId) {
        stream = await driveApi.getFileStream(driveCtx || userDb, v.driveFileId);
      } else if (v.localPath && fs.existsSync(v.localPath)) {
        stream = fs.createReadStream(v.localPath);
      } else if (v.url && v.url.startsWith('/assets/')) {
        const assetPath = path.join(__dirname, 'public', v.url);
        if (fs.existsSync(assetPath)) {
          stream = fs.createReadStream(assetPath);
        }
      } else if (v.url && v.url.includes('drive=')) {
        const match = v.url.match(/drive=([a-zA-Z0-9_-]+)/);
        if (match) {
          stream = await driveApi.getFileStream(driveCtx || userDb, match[1]);
        }
      }

      if (stream) {
        await new Promise((resolve) => {
          let resolved = false;
          const finish = () => {
            if (!resolved) {
              resolved = true;
              resolve();
            }
          };
          stream.on('error', (err) => {
            console.error(`Erro ao transmitir ${fullEntryPath}:`, err.message);
            finish();
          });
          archive.once('entry', finish);
          archive.append(stream, { name: fullEntryPath });
        });
      }
    } catch (err) {
      console.error(`Erro ao processar ${fullEntryPath} no zip:`, err.message);
    }
  }

  await archive.finalize();
}

app.get('/api/projects/:id/download-zip', handleDownloadZip);
app.post('/api/projects/:id/download-zip', handleDownloadZip);

// 14. High Quality Secure Video Stream with HTTP 206 Partial Content & Alpha WebM VP9 support
const ALPHA_CACHE_DIR = path.join(APP_DATA_DIR, 'alpha_cache');
try { fs.mkdirSync(ALPHA_CACHE_DIR, { recursive: true }); } catch (e) {}

const WEB_VIDEO_CACHE_DIR = path.join(APP_DATA_DIR, 'web_cache');
try { fs.mkdirSync(WEB_VIDEO_CACHE_DIR, { recursive: true }); } catch (e) {}

// Limpeza automática de cache LRU para impedir estouro de espaço em disco (ENOSPC) em volumes Railway
function pruneCacheDir(dirPath, maxBytes = 250 * 1024 * 1024) {
  try {
    if (!fs.existsSync(dirPath)) return;
    const entries = fs.readdirSync(dirPath).map(name => {
      const full = path.join(dirPath, name);
      try {
        const stat = fs.statSync(full);
        return { name, path: full, size: stat.size, mtime: stat.mtimeMs };
      } catch (e) {
        return null;
      }
    }).filter(Boolean);

    let totalSize = entries.reduce((acc, e) => acc + e.size, 0);
    if (totalSize <= maxBytes) return;

    // Remove arquivos mais antigos primeiro (LRU)
    entries.sort((a, b) => a.mtime - b.mtime);
    const targetSize = Math.round(maxBytes * 0.7);

    for (const file of entries) {
      if (totalSize <= targetSize) break;
      try {
        fs.unlinkSync(file.path);
        totalSize -= file.size;
        console.log(`[CachePrune] Liberado espaço removendo cache antigo: ${file.name} (${Math.round(file.size / (1024 * 1024))}MB)`);
      } catch (e) {}
    }
  } catch (err) {
    console.warn('[CachePrune] Aviso ao podar cache:', err.message);
  }
}

// Move arquivos entre sistemas de arquivos diferentes de forma segura (previne EXDEV e trata ENOSPC com poda automática)
function safeMoveFile(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err.code === 'EXDEV' || err.code === 'EPERM') {
      try {
        fs.copyFileSync(src, dest);
        try { fs.unlinkSync(src); } catch (e) {}
      } catch (copyErr) {
        if (copyErr.code === 'ENOSPC') {
          pruneCacheDir(WEB_VIDEO_CACHE_DIR, 200 * 1024 * 1024);
          pruneCacheDir(ALPHA_CACHE_DIR, 50 * 1024 * 1024);
          fs.copyFileSync(src, dest);
          try { fs.unlinkSync(src); } catch (e) {}
        } else {
          throw copyErr;
        }
      }
    } else if (err.code === 'ENOSPC') {
      pruneCacheDir(WEB_VIDEO_CACHE_DIR, 200 * 1024 * 1024);
      fs.renameSync(src, dest);
    } else {
      throw err;
    }
  }
}

// Limpeza de arquivos .tmp órfãos em diretórios de cache
function cleanTempFilesInDir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return;
    for (const name of fs.readdirSync(dirPath)) {
      if (name.includes('.tmp.') || name.endsWith('.tmp')) {
        try { fs.unlinkSync(path.join(dirPath, name)); } catch (e) {}
      }
    }
  } catch (e) {}
}

// Libera espaço em disco removendo apenas caches regeneráveis (nunca remove capas ou bancos de usuários)
function freeDiskSpaceFromCaches(aggressive = false) {
  cleanTempFilesInDir(PREVIEW_CACHE_DIR);
  cleanTempFilesInDir(WEB_VIDEO_CACHE_DIR);
  cleanTempFilesInDir(ALPHA_CACHE_DIR);
  cleanTempFilesInDir(COVERS_DIR);
  if (aggressive) {
    pruneCacheDir(WEB_VIDEO_CACHE_DIR, 0);
    pruneCacheDir(ALPHA_CACHE_DIR, 0);
    pruneCacheDir(PREVIEW_CACHE_DIR, 10 * 1024 * 1024);
  } else {
    pruneCacheDir(WEB_VIDEO_CACHE_DIR, 80 * 1024 * 1024);
    pruneCacheDir(ALPHA_CACHE_DIR, 20 * 1024 * 1024);
    pruneCacheDir(PREVIEW_CACHE_DIR, 35 * 1024 * 1024);
  }
}

// Poda inicial preventiva do cache na inicialização
cleanTempFilesInDir(PREVIEW_CACHE_DIR);
cleanTempFilesInDir(WEB_VIDEO_CACHE_DIR);
cleanTempFilesInDir(ALPHA_CACHE_DIR);
pruneCacheDir(WEB_VIDEO_CACHE_DIR, 220 * 1024 * 1024);
pruneCacheDir(ALPHA_CACHE_DIR, 60 * 1024 * 1024);
pruneCacheDir(PREVIEW_CACHE_DIR, 80 * 1024 * 1024);

const convertingAlphaJobs = new Map();
const convertingWebJobs = new Map();

// Codecs que NÃO rodam nativamente nos navegadores (Chrome, Safari, Firefox, Edge, iOS, Android)
// Estes arquivos (ex: ProRes 422, ProRes LT, ProRes 4444, DNxHD) reproduzem apenas áudio se não convertidos
const NON_BROWSER_VIDEO_CODECS = new Set([
  'prores', 'dnxhd', 'dnxhr', 'cineform', 'cfhd',
  'v210', 'v410', 'rawvideo', 'qtrle', 'mpeg2video', 'dvvideo', 'icod'
]);

function probeVideoNeedsWebTranscode(filePath) {
  return new Promise((resolve) => {
    let ffmpegPath = 'ffmpeg';
    try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}
    const proc = spawn(ffmpegPath, ['-i', filePath]);
    let errStr = '';
    proc.stderr.on('data', d => errStr += d.toString());
    proc.on('close', () => {
      const vMatch = errStr.match(/Stream #\d+:\d+.*?: Video: ([a-zA-Z0-9_-]+)/i);
      const vCodec = vMatch ? vMatch[1].toLowerCase() : null;
      const needsTranscode = Boolean(vCodec && Array.from(NON_BROWSER_VIDEO_CODECS).some(c => vCodec.includes(c)));
      resolve({ vCodec, needsTranscode });
    });
    proc.on('error', () => resolve({ vCodec: null, needsTranscode: false }));
  });
}

// Mutex global para garantir que no máximo 1 transcodificação ocorra por vez em todo o sistema.
// Previne sobrecarga de memória (OOM / Exit code 137) e picos de CPU no servidor cloud (Railway/Docker).
let transcodeLock = Promise.resolve();
function runWithTranscodeLock(fn) {
  const current = transcodeLock;
  let release;
  transcodeLock = new Promise((res) => { release = res; });
  return current
    .then(() => fn())
    .finally(() => {
      release();
    });
}

function transcodeVideoToH264(input, output) {
  let ffmpegPath = 'ffmpeg';
  try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}

  return runWithTranscodeLock(() => {
    return new Promise((resolve, reject) => {
      const isDarwin = process.platform === 'darwin';
      const videoArgs = isDarwin
        ? ['-c:v', 'h264_videotoolbox', '-b:v', '3500k']
        : [
            '-threads', '2',
            '-c:v', 'libx264',
            '-preset', 'ultrafast',
            '-tune', 'fastdecode',
            '-x264-params', 'threads=2:lookahead-threads=1:rc-lookahead=10:sync-lookahead=0',
            '-crf', '23'
          ];

      const proc = spawn(ffmpegPath, [
        '-y',
        '-i', input,
        '-map', '0:v:0',
        '-map', '0:a?',
        ...videoArgs,
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ac', '2',
        '-movflags', '+faststart',
        output
      ]);

      let errStr = '';
      proc.stderr.on('data', d => errStr += d.toString());
      proc.on('close', code => {
        if (code === 0 && fs.existsSync(output) && fs.statSync(output).size > 0) {
          resolve();
        } else {
          reject(new Error(`FFmpeg web transcode failed with code ${code}: ${errStr.slice(-300)}`));
        }
      });
      proc.on('error', reject);
    });
  });
}

async function ensureLocalWebCompatibleVideo(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const crypto = require('crypto');
    const fileKey = crypto.createHash('md5').update(`${filePath}_${stat.size}_${stat.mtimeMs}`).digest('hex');
    const cachePath = path.join(WEB_VIDEO_CACHE_DIR, `local_${fileKey}.mp4`);
    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
      return cachePath;
    }

    if (convertingWebJobs.has(fileKey)) {
      return convertingWebJobs.get(fileKey);
    }

    const job = (async () => {
      const probe = await probeVideoNeedsWebTranscode(filePath);
      if (!probe.needsTranscode) {
        return null;
      }

      const tempTarget = path.join(uploadTempDir, `out_web_${fileKey}_${Date.now()}.mp4`);
      try {
        await transcodeVideoToH264(filePath, tempTarget);
        if (fs.existsSync(tempTarget)) {
          safeMoveFile(tempTarget, cachePath);
          return cachePath;
        }
        return null;
      } finally {
        try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget); } catch (e) {}
        convertingWebJobs.delete(fileKey);
      }
    })();

    convertingWebJobs.set(fileKey, job);
    return job;
  } catch (err) {
    console.error('Erro em ensureLocalWebCompatibleVideo:', err.message);
    return null;
  }
}

// ============================================================================
// FRAME.IO REPRODUÇÃO & PROCESSAMENTO DE RENDIÇÕES NA NUVEM (.cloud_stream)
// ============================================================================
const convertingCloudStreamJobs = new Map();

function probeVideoInfo(filePath) {
  return new Promise((resolve) => {
    let ffmpegPath = 'ffmpeg';
    try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}

    const proc = spawn(ffmpegPath, ['-i', filePath]);
    let errStr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch (e) {}
      resolve({ isAlpha: false, width: 0, height: 0, duration: 0, vCodec: null });
    }, 8000);

    proc.stderr.on('data', d => errStr += d.toString());
    proc.on('close', () => {
      if (timedOut) return;
      clearTimeout(timer);
      const isAlpha = /yuva|rgba|argb|bgra|abgr|gbrp\d*a/i.test(errStr) || /alpha/i.test(errStr);
      const vMatch = errStr.match(/Stream #\d+:\d+.*?: Video: ([a-zA-Z0-9_-]+)/i);
      const vCodec = vMatch ? vMatch[1].toLowerCase() : null;
      const dimMatch = errStr.match(/, (\d{2,5})x(\d{2,5})/);
      const width = dimMatch ? parseInt(dimMatch[1], 10) : 0;
      const height = dimMatch ? parseInt(dimMatch[2], 10) : 0;
      const durMatch = errStr.match(/Duration: (\d{2}):(\d{2}):(\d{2}\.\d+)/);
      let duration = 0;
      if (durMatch) {
        duration = parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseFloat(durMatch[3]);
      }
      resolve({ isAlpha, width, height, duration, vCodec });
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve({ isAlpha: false, width: 0, height: 0, duration: 0, vCodec: null });
    });
  });
}

function transcodeFrameIoRendition(input, output, targetHeight = 1080, isAlpha = false, duration = 0, onProgress = null) {
  let ffmpegPath = 'ffmpeg';
  try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}

  return runWithTranscodeLock(async () => {
    // Sonda o aspecto real do arquivo original para evitar distorções
    let isVertical = false;
    try {
      const vInfo = await probeVideoInfo(input);
      if (vInfo.height > vInfo.width) {
        isVertical = true;
      }
      if (!duration && vInfo.duration) {
        duration = vInfo.duration;
      }
    } catch (e) {}

    const isDarwin = process.platform === 'darwin';
    const maxWidth = Math.round(targetHeight * 16 / 9);
    // Dimensões sempre pares com preservação de vídeos verticais (9:16)
    const scaleFilter = isVertical
      ? `scale=-2:'trunc(min(${targetHeight},ih)/2)*2'`
      : `scale='trunc(min(${maxWidth},iw)/2)*2':-2`;

    let args = [];
    if (isAlpha) {
      args = [
        '-y',
        '-threads', '2',
        '-i', input,
        '-map', '0:v:0',
        '-map', '0:a?',
        '-vf', scaleFilter,
        '-c:v', 'libvpx-vp9',
        '-deadline', 'realtime',
        '-cpu-used', '4',
        '-pix_fmt', 'yuva420p',
        '-b:v', '0',
        '-crf', '32',
        '-c:a', 'libopus',
        '-b:a', '128k',
        output
      ];
    } else if (isDarwin) {
      args = [
        '-y',
        '-i', input,
        '-map', '0:v:0',
        '-map', '0:a?',
        '-vf', scaleFilter,
        '-c:v', 'h264_videotoolbox',
        '-b:v', targetHeight >= 1080 ? '3500k' : (targetHeight >= 720 ? '2000k' : '800k'),
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ac', '2',
        '-movflags', '+faststart',
        output
      ];
    } else {
      args = [
        '-y',
        '-threads', '2',
        '-i', input,
        '-map', '0:v:0',
        '-map', '0:a?',
        '-vf', scaleFilter,
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-tune', 'fastdecode',
        '-x264-params', 'threads=2:lookahead-threads=1:rc-lookahead=10:sync-lookahead=0',
        '-maxrate', targetHeight >= 1080 ? '3200k' : (targetHeight >= 720 ? '1800k' : '800k'),
        '-bufsize', targetHeight >= 1080 ? '4500k' : (targetHeight >= 720 ? '2500k' : '1200k'),
        '-crf', targetHeight >= 1080 ? '24' : (targetHeight >= 720 ? '26' : '28'),
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ac', '2',
        '-movflags', '+faststart',
        output
      ];
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(ffmpegPath, args);
      let errStr = '';

      proc.stderr.on('data', d => {
        const text = d.toString();
        errStr += text;
        if (onProgress && duration > 0) {
          const timeMatch = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (timeMatch) {
            const secs = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseFloat(timeMatch[3]);
            const pct = Math.min(99, Math.max(1, Math.round((secs / duration) * 100)));
            onProgress(pct);
          }
        }
      });

      proc.on('close', code => {
        if (code === 0 && fs.existsSync(output) && fs.statSync(output).size > 0) {
          if (onProgress) onProgress(100);
          resolve();
        } else {
          if (isDarwin && !isAlpha && !errStr.includes('FallbackAttempted')) {
            try { if (fs.existsSync(output)) fs.unlinkSync(output); } catch (e) {}
            const fallbackArgs = [
              '-y',
              '-threads', '2',
              '-i', input,
              '-map', '0:v:0',
              '-map', '0:a?',
              '-vf', scaleFilter,
              '-c:v', 'libx264',
              '-preset', 'ultrafast',
              '-x264-params', 'threads=2:lookahead-threads=1:rc-lookahead=10:sync-lookahead=0',
              '-crf', '24',
              '-pix_fmt', 'yuv420p',
              '-c:a', 'aac',
              '-b:a', '128k',
              '-ac', '2',
              '-movflags', '+faststart',
              output
            ];
            const fbProc = spawn(ffmpegPath, fallbackArgs);
            fbProc.on('close', fbCode => {
              if (fbCode === 0 && fs.existsSync(output) && fs.statSync(output).size > 0) {
                if (onProgress) onProgress(100);
                resolve();
              } else {
                reject(new Error(`Fallback libx264 falhou com código ${fbCode}`));
              }
            });
            fbProc.on('error', reject);
            return;
          }
          reject(new Error(`FFmpeg falhou com código ${code}: ${errStr.slice(-300)}`));
        }
      });

      proc.on('error', reject);
    });
  });
}

function persistCloudStreamId(userId, projectId, videoId, rendition, cloudFileId) {
  if (!userId || !cloudFileId) return;
  try {
    const currentDb = storage.getUserDb(userId);
    let targetProject = null;
    let targetVideo = null;

    if (projectId) {
      targetProject = (currentDb.projects || []).find(p => p.id === projectId);
      if (targetProject) {
        targetVideo = (targetProject.videos || []).find(v => v.id === videoId);
      }
    }

    if (!targetVideo && videoId) {
      for (const p of (currentDb.projects || [])) {
        const foundV = (p.videos || []).find(v => v.id === videoId);
        if (foundV) {
          targetProject = p;
          targetVideo = foundV;
          break;
        }
      }
    }

    if (targetVideo) {
      if (!targetVideo.cloudStream) targetVideo.cloudStream = {};
      if (!targetVideo.cloudStream.renditions) targetVideo.cloudStream.renditions = {};
      targetVideo.cloudStream.renditions[rendition] = cloudFileId;
      targetProject.updatedAt = new Date().toISOString();
      storage.saveUserDb(userId, currentDb);
    }
  } catch (err) {
    console.warn('[CloudStream] Falha ao persistir cloudStream ID:', err.message);
  }
}

function transcodeDirectStreamToProxy(driveUrl, token, outputPath, targetHeight, duration, onProgress) {
  let ffmpegPath = 'ffmpeg';
  try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}

  return runWithTranscodeLock(() => {
    return new Promise((resolve, reject) => {
      const scaleFilter = `scale=min(1920\\,iw):-2`;

      // Lê diretamente do stream HTTP do Google Drive (Zero download do original no disco!)
      const args = [
        '-y',
        '-headers', `Authorization: Bearer ${token}\r\n`,
        '-i', driveUrl,
        '-map', '0:v:0',
        '-map', '0:a?',
        '-vf', scaleFilter,
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-tune', 'fastdecode',
        '-threads', '2',
        '-x264-params', 'threads=2:lookahead-threads=1:rc-lookahead=10:sync-lookahead=0',
        '-crf', '28',
        '-maxrate', '2500k',
        '-bufsize', '4000k',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ac', '2',
        '-movflags', '+faststart',
        outputPath
      ];

      const proc = spawn(ffmpegPath, args);
      let errStr = '';

      proc.stderr.on('data', d => {
        const text = d.toString();
        errStr += text;
        if (onProgress && duration > 0) {
          const timeMatch = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (timeMatch) {
            const secs = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseFloat(timeMatch[3]);
            const pct = Math.min(99, Math.max(1, Math.round((secs / duration) * 100)));
            onProgress(pct);
          }
        }
      });

      proc.on('close', code => {
        if (code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
          if (onProgress) onProgress(100);
          resolve();
        } else {
          reject(new Error(`FFmpeg stream transcode falhou (código ${code}): ${errStr.slice(-250)}`));
        }
      });

      proc.on('error', reject);
    });
  });
}

async function ensureCloudStreamProxy(fileId, video, userDb, project = null, onProgress = null) {
  // 1. Já está registrado no banco de dados?
  if (video?.cloudStream?.renditions?.proxy || video?.cloudStream?.renditions?.['1080p']) {
    if (onProgress) onProgress(100, 'Concluído');
    return { cloudDriveId: video.cloudStream.renditions.proxy || video.cloudStream.renditions['1080p'] };
  }

  // 2. Determina a resolução do proxy
  const w = Number(video?.width) || 0;
  const h = Number(video?.height) || 0;
  const minDim = (w && h) ? Math.min(w, h) : (video?.resolution === '4K' ? 2160 : (video?.resolution === 'FHD' ? 1080 : 720));
  const targetHeight = minDim > 720 ? 1080 : (minDim > 0 ? minDim : 720);

  // 3. Procura arquivo existente na pasta .cloud_stream do Drive
  let cloudStreamFolder = null;
  const parentFolderId = video?.driveFolderId || project?.driveFolderId;
  if (parentFolderId) {
    try {
      cloudStreamFolder = await driveApi.getOrCreateCloudStreamFolder(userDb, parentFolderId);
      if (cloudStreamFolder && cloudStreamFolder.id) {
        const streamFileName = `stream_proxy_${fileId}.mp4`;
        const existingDriveFile = await driveApi.findStreamFileInDrive(userDb, cloudStreamFolder.id, streamFileName);
        if (existingDriveFile && existingDriveFile.id) {
          persistCloudStreamId(userDb.user.id, project?.id, video?.id, 'proxy', existingDriveFile.id);
          if (onProgress) onProgress(100, 'Concluído');
          return { cloudDriveId: existingDriveFile.id };
        }
      }
    } catch (err) {
      console.warn('[CloudStream] Aviso ao buscar .cloud_stream no Drive:', err.message);
    }
  }

  // 4. Se o vídeo já é um MP4 leve <= 1080p e compatível com web, o próprio arquivo original atua como proxy na nuvem
  const isMp4 = (video?.mimeType === 'video/mp4') || String(video?.fileName || '').toLowerCase().endsWith('.mp4');
  if (isMp4 && !video?.isAlpha && targetHeight <= 1080 && (!video?.resolution || video?.resolution === 'FHD' || video?.resolution === 'HD' || video?.resolution === 'SD')) {
    persistCloudStreamId(userDb.user.id, project?.id, video?.id, 'proxy', fileId);
    if (onProgress) onProgress(100, 'Concluído');
    return { cloudDriveId: fileId };
  }

  // 5. Transcodificação via stream HTTP direto (Zero bytes de source no disco!)
  const jobKey = `proxy_${fileId}`;
  if (convertingCloudStreamJobs.has(jobKey)) {
    return convertingCloudStreamJobs.get(jobKey);
  }

  const job = (async () => {
    // Arquivo temporário leve no os.tmpdir() (apagado logo após envio para o Drive)
    const tempTarget = path.join(uploadTempDir, `out_proxy_${fileId}_${Date.now()}.mp4`);

    try {
      if (onProgress) onProgress(5, 'Conectando ao stream da nuvem...');

      const token = await google.getDriveAccessToken(userDb);
      const driveUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;

      let duration = 0;
      if (video?.duration) {
        const parts = String(video.duration).split(':').map(Number);
        if (parts.length === 3) duration = parts[0] * 3600 + parts[1] * 60 + parts[2];
        else if (parts.length === 2) duration = parts[0] * 60 + parts[1];
      }

      if (onProgress) onProgress(15, 'Processando proxy na nuvem (15%)...');

      await transcodeDirectStreamToProxy(driveUrl, token, tempTarget, targetHeight, duration, (pct) => {
        const mappedPct = Math.round(15 + (pct * 0.70));
        if (onProgress) onProgress(mappedPct, `Processando proxy na nuvem (${mappedPct}%)...`);
      });

      if (!fs.existsSync(tempTarget) || fs.statSync(tempTarget).size === 0) {
        throw new Error('Arquivo de proxy não foi gerado ou está vazio');
      }

      if (onProgress) onProgress(88, 'Salvando proxy no Google Drive...');

      let uploadedFileId = null;
      if (cloudStreamFolder && cloudStreamFolder.id) {
        try {
          const uploadRes = await driveApi.uploadFileToFolder(
            userDb,
            cloudStreamFolder.id,
            tempTarget,
            `stream_proxy_${fileId}.mp4`,
            'video/mp4'
          );
          if (uploadRes && uploadRes.id) {
            uploadedFileId = uploadRes.id;
            persistCloudStreamId(userDb.user.id, project?.id, video?.id, 'proxy', uploadedFileId);
            console.log(`[CloudStream] Proxy de ${fileId} salvo no Drive .cloud_stream: ${uploadedFileId}`);
          }
        } catch (uploadErr) {
          console.warn('[CloudStream] Erro no upload do proxy para o Drive:', uploadErr.message);
        }
      }

      if (onProgress) onProgress(100, 'Concluído');
      return uploadedFileId ? { cloudDriveId: uploadedFileId } : null;
    } catch (err) {
      console.error(`[CloudStream] Erro ao gerar proxy de ${fileId}:`, err.message);
      return null;
    } finally {
      // Deleta o arquivo temporário de imediato: ZERO persistência no disco do servidor ou do desenvolvedor
      try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget); } catch (e) {}
      convertingCloudStreamJobs.delete(jobKey);
    }
  })();

  convertingCloudStreamJobs.set(jobKey, job);
  return job;
}

async function ensureCloudStreamRendition(fileId, video, userDb, rendition = 'proxy', project = null, onProgress = null) {
  return ensureCloudStreamProxy(fileId, video, userDb, project, onProgress);
}

// Gerenciador da Fila de Sincronização em Segundo Plano (Background Cloud Sync)
class SyncQueueManager {
  constructor() {
    this.queue = [];
    this.activeItem = null;
    this.isProcessing = false;
  }

  enqueueVideosFromProject() {
    // Opções de proxy desativadas
    return;
  }

  broadcastState() {
    broadcastNotificationEvent({
      type: 'sync_queue_update',
      activeItem: null,
      queue: [],
      totalCount: 0
    });
  }

  async processNext() {
    return;
  }
}

const syncQueueManager = new SyncQueueManager();

async function ensureDriveWebCompatibleVideo(fileId, video, userDb) {
  const cachePath = path.join(WEB_VIDEO_CACHE_DIR, `${fileId}.mp4`);
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    return cachePath;
  }

  if (convertingWebJobs.has(fileId)) {
    return convertingWebJobs.get(fileId);
  }

  const job = (async () => {
    const tempSource = path.join(uploadTempDir, `src_drive_${fileId}_${Date.now()}.mov`);
    const tempTarget = path.join(uploadTempDir, `out_drive_${fileId}_${Date.now()}.mp4`);

    try {
      const stream = await driveApi.getFileStream(userDb, fileId);
      const ws = fs.createWriteStream(tempSource);
      stream.pipe(ws);
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        stream.on('error', reject);
      });

      const probe = await probeVideoNeedsWebTranscode(tempSource);
      if (!probe.needsTranscode) {
        return null;
      }

      await transcodeVideoToH264(tempSource, tempTarget);
      if (fs.existsSync(tempTarget)) {
        safeMoveFile(tempTarget, cachePath);
        return cachePath;
      }
      return null;
    } catch (err) {
      console.error('Erro em ensureDriveWebCompatibleVideo:', err.message);
      return null;
    } finally {
      try { if (fs.existsSync(tempSource)) fs.unlinkSync(tempSource); } catch (e) {}
      try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget); } catch (e) {}
      convertingWebJobs.delete(fileId);
    }
  })();

  convertingWebJobs.set(fileId, job);
  return job;
}

// Solução 4: FastStart Automático em Segundo Plano para Arquivos Pesados (Moov Atom Fix)
// Move o átomo moov para o byte 0 via FFmpeg stream copy (-c copy), sem reencodar nem perder qualidade
const fastStartJobs = new Map();
let activeFastStartCount = 0;
const MAX_CONCURRENT_FASTSTART = 2;
const fastStartQueue = [];

function processNextFastStartQueue() {
  if (activeFastStartCount >= MAX_CONCURRENT_FASTSTART || fastStartQueue.length === 0) return;
  const nextTask = fastStartQueue.shift();
  if (!nextTask) return;
  activeFastStartCount++;
  nextTask().finally(() => {
    activeFastStartCount--;
    processNextFastStartQueue();
  });
}

function queueFastStartTask(taskFn) {
  fastStartQueue.push(taskFn);
  processNextFastStartQueue();
}

function applyFastStartToMp4(input, output) {
  let ffmpegPath = 'ffmpeg';
  try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}

  return new Promise((resolve, reject) => {
    // -c copy: Cópia direta de vídeo e áudio sem reencodar, 100% fidelidade original e execução em segundos
    // -movflags +faststart: reposiciona o índice moov no início do arquivo
    const proc = spawn(ffmpegPath, [
      '-y',
      '-i', input,
      '-c', 'copy',
      '-movflags', '+faststart',
      output
    ]);

    let errStr = '';
    proc.stderr.on('data', d => errStr += d.toString());
    proc.on('close', code => {
      if (code === 0 && fs.existsSync(output) && fs.statSync(output).size > 0) {
        resolve();
      } else {
        reject(new Error(`FastStart ffmpeg failed (code ${code}): ${errStr.slice(-250)}`));
      }
    });
    proc.on('error', reject);
  });
}

function ensureDriveFastStartBackground(fileId, video, userDb) {
  const cachePath = path.join(WEB_VIDEO_CACHE_DIR, `${fileId}_faststart.mp4`);
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    return;
  }
  if (fastStartJobs.has(fileId)) {
    return;
  }

  // Não processa áudio, imagens ou arquivos que já tenham versão web transcodificada
  const webCacheOrig = path.join(WEB_VIDEO_CACHE_DIR, `${fileId}.mp4`);
  if (fs.existsSync(webCacheOrig)) return;

  const fileName = (video?.fileName || video?.title || '').toLowerCase();
  const mime = (video?.mimeType || '').toLowerCase();
  const isVideo = mime.startsWith('video/') || fileName.endsWith('.mp4') || fileName.endsWith('.mov') || fileName.endsWith('.m4v');
  if (!isVideo) return;

  fastStartJobs.set(fileId, true);

  queueFastStartTask(async () => {
    const tempSource = path.join(uploadTempDir, `src_fs_${fileId}_${Date.now()}.tmp`);
    const tempTarget = path.join(uploadTempDir, `out_fs_${fileId}_${Date.now()}.mp4`);
    try {
      const stream = await driveApi.getFileStream(userDb, fileId);
      const ws = fs.createWriteStream(tempSource);
      stream.pipe(ws);
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        stream.on('error', reject);
      });

      if (!fs.existsSync(tempSource) || fs.statSync(tempSource).size === 0) {
        return;
      }

      await applyFastStartToMp4(tempSource, tempTarget);
      if (fs.existsSync(tempTarget) && fs.statSync(tempTarget).size > 0) {
        safeMoveFile(tempTarget, cachePath);
      }
    } catch (err) {
      console.warn(`[FastStart] Não foi possível aplicar faststart para (${fileId}):`, err.message);
    } finally {
      try { if (fs.existsSync(tempSource)) fs.unlinkSync(tempSource); } catch (e) {}
      try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget); } catch (e) {}
      fastStartJobs.delete(fileId);
    }
  });
}

function ensureLocalFastStartBackground(filePath, fileKey) {
  const cachePath = path.join(WEB_VIDEO_CACHE_DIR, `local_${fileKey}_faststart.mp4`);
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    return;
  }
  if (fastStartJobs.has(fileKey)) {
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.mp4' && ext !== '.mov' && ext !== '.m4v') return;

  fastStartJobs.set(fileKey, true);

  queueFastStartTask(async () => {
    const tempTarget = path.join(uploadTempDir, `out_local_fs_${fileKey}_${Date.now()}.mp4`);
    try {
      await applyFastStartToMp4(filePath, tempTarget);
      if (fs.existsSync(tempTarget) && fs.statSync(tempTarget).size > 0) {
        safeMoveFile(tempTarget, cachePath);
      }
    } catch (err) {
      console.warn(`[FastStart] Não foi possível aplicar faststart local (${fileKey}):`, err.message);
    } finally {
      try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget); } catch (e) {}
      fastStartJobs.delete(fileKey);
    }
  });
}

function streamLocalRangeFile(req, res, filePath, customContentType = null, customFileName = null, forceDownload = false) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return res.status(400).send('O caminho solicitado não é um arquivo');
  } catch (err) {
    return res.status(404).send('Arquivo não encontrado');
  }

  const fileSize = stat.size;
  const range = req.headers.range;

  const ext = path.extname(filePath).toLowerCase();
  let contentType = customContentType;
  if (!contentType) {
    if (ext === '.mov') contentType = 'video/quicktime';
    else if (ext === '.webm') contentType = 'video/webm';
    else if (ext === '.mkv') contentType = 'video/x-matroska';
    else if (ext === '.m4v') contentType = 'video/x-m4v';
    else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
    else if (ext === '.png') contentType = 'image/png';
    else if (ext === '.webp') contentType = 'image/webp';
    else if (ext === '.gif') contentType = 'image/gif';
    else if (ext === '.tiff' || ext === '.tif') contentType = 'image/tiff';
    else if (ext === '.heic' || ext === '.heif') contentType = 'image/heic';
    else contentType = 'video/mp4';
  }

  const fileName = customFileName || path.basename(filePath);
  const disposition = forceDownload ? `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}` : 'inline';

  const onStreamError = (file) => file.on('error', (err) => {
    console.error('Erro ao ler stream local:', err.code || err.message);
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });

  if (range) {
    const parts = range.replace(/bytes=/, "").split("-");
    let start;
    let end;
    if (parts[0] === '') {
      const suffix = parseInt(parts[1], 10);
      start = Number.isNaN(suffix) ? NaN : Math.max(fileSize - suffix, 0);
      end = fileSize - 1;
    } else {
      start = parseInt(parts[0], 10);
      const requestedEnd = parts[1] ? parseInt(parts[1], 10) : null;
      if (requestedEnd !== null) {
        end = Math.min(requestedEnd, fileSize - 1);
      } else {
        // Range aberto para streaming local (SSD): transmite continuamente até o fim do arquivo
        // com controle de fluxo natural pelo backpressure do Node.js/TCP
        end = fileSize - 1;
      }
    }

    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= fileSize || end < start) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      return res.end();
    }

    const chunksize = (end - start) + 1;
    if (res.socket && typeof res.socket.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }
    const file = fs.createReadStream(filePath, { start, end, highWaterMark: 1024 * 1024 });
    onStreamError(file);
    req.on('close', () => file.destroy());

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': contentType,
      'Content-Disposition': disposition
    });
    file.pipe(res);
  } else {
    if (res.socket && typeof res.socket.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': disposition
    });
    const file = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    onStreamError(file);
    req.on('close', () => file.destroy());
    file.pipe(res);
  }
}

function probeVideoAlpha(filePath) {
  return new Promise((resolve) => {
    let ffmpegPath = 'ffmpeg';
    try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}
    const proc = spawn(ffmpegPath, ['-i', filePath]);
    let errStr = '';
    proc.stderr.on('data', d => errStr += d.toString());
    proc.on('close', () => {
      // Formats with alpha channel: yuva, rgba, argb, bgra, abgr, ya8, ap4h, ap4x, qtrle
      const hasAlpha = /yuva|rgba|argb|bgra|abgr|ya8|ap4h|ap4x|qtrle/i.test(errStr);
      resolve(hasAlpha);
    });
    proc.on('error', () => resolve(false));
  });
}

async function ensureAlphaWebm(fileId, video, userDb) {
  const cachePath = path.join(ALPHA_CACHE_DIR, `${fileId}.webm`);
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    return cachePath;
  }

  if (convertingAlphaJobs.has(fileId)) {
    return convertingAlphaJobs.get(fileId);
  }

  const job = (async () => {
    let ffmpegPath = 'ffmpeg';
    try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}

    const tempSource = path.join(uploadTempDir, `src_alpha_${fileId}_${Date.now()}.mov`);
    const tempTarget = path.join(uploadTempDir, `out_alpha_${fileId}_${Date.now()}.webm`);

    try {
      const stream = await driveApi.getFileStream(userDb, fileId);
      const ws = fs.createWriteStream(tempSource);
      stream.pipe(ws);
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        stream.on('error', reject);
      });
      const sourcePath = tempSource;

      // Check if video genuinely has an alpha channel
      const hasAlpha = await probeVideoAlpha(sourcePath);
      if (!hasAlpha) {
        if (video) {
          video.isAlpha = false;
          if (userDb && userDb.user && userDb.user.id) {
            storage.saveUserDb(userDb.user.id, userDb);
          }
        }
        return null;
      }

      await runFfmpeg(sourcePath, tempTarget);

      safeMoveFile(tempTarget, cachePath);
      return cachePath;
    } finally {
      try { if (fs.existsSync(tempSource)) fs.unlinkSync(tempSource); } catch (e) {}
      try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget); } catch (e) {}
      convertingAlphaJobs.delete(fileId);
    }

    function runFfmpeg(input, output) {
      return new Promise((resolve, reject) => {
        const proc = spawn(ffmpegPath, [
          '-y',
          '-i', input,
          '-map', '0:v:0',
          '-map', '0:a?',
          '-c:v', 'libvpx-vp9',
          '-pix_fmt', 'yuva420p',
          '-speed', '4',
          '-deadline', 'realtime',
          '-b:v', '3M',
          '-auto-alt-ref', '0',
          '-c:a', 'libopus',
          '-b:a', '128k',
          output
        ]);

        let errStr = '';
        proc.stderr.on('data', d => errStr += d.toString());
        proc.on('close', code => {
          if (code === 0 && fs.existsSync(output) && fs.statSync(output).size > 0) {
            resolve();
          } else {
            reject(new Error(`FFmpeg alpha failed with code ${code}: ${errStr.slice(-300)}`));
          }
        });
        proc.on('error', reject);
      });
    }
  })();

  convertingAlphaJobs.set(fileId, job);
  return job;
}

// Status endpoint para o player saber se o vídeo alpha já está otimizado
app.get('/api/stream/alpha-status', async (req, res) => {
  if (req.query.drive) {
    const fileId = String(req.query.drive);
    const cachePath = path.join(ALPHA_CACHE_DIR, `${fileId}.webm`);
    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
      return res.json({ ready: true, converting: false, isAlpha: true });
    }

    const found = storage.findVideoByDriveId(fileId);
    if (!found) {
      if (req.user && req.user.isAuthor) {
        return res.json({ ready: true, converting: false, isAlpha: false });
      }
      return res.status(404).json({ error: 'Vídeo não encontrado' });
    }

    if (!found.video || !found.video.isAlpha) {
      return res.json({ ready: true, converting: false, isAlpha: false });
    }

    const isConverting = convertingAlphaJobs.has(fileId);
    if (!isConverting) {
      ensureAlphaWebm(fileId, found.video, found.userDb).catch(err => {
        console.error('Erro na conversão alpha em segundo plano:', err.message);
      });
    }

    return res.json({ ready: false, converting: true, isAlpha: true });
  }

  if (req.query.path) {
    let resolvedFilePath = null;
    try {
      resolvedFilePath = path.resolve(decodeURIComponent(req.query.path));
    } catch (e) {
      resolvedFilePath = path.resolve(req.query.path);
    }
    if (!fs.existsSync(resolvedFilePath)) {
      return res.status(404).json({ error: 'Arquivo não encontrado' });
    }
    const crypto = require('crypto');
    const fileHash = crypto.createHash('md5').update(resolvedFilePath).digest('hex');
    const cachePath = path.join(ALPHA_CACHE_DIR, `local_${fileHash}.webm`);
    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
      return res.json({ ready: true, converting: false, isAlpha: true });
    }
    const hasAlpha = await probeVideoAlpha(resolvedFilePath);
    if (!hasAlpha) {
      return res.json({ ready: true, converting: false, isAlpha: false });
    }
    return res.json({ ready: false, converting: true, isAlpha: true });
  }

  return res.json({ ready: true, converting: false, isAlpha: false });
});

// Status endpoint para o player saber se o vídeo (ProRes / codecs não-nativos) precisa de transcode ou já está pronto
app.get('/api/stream/video-status', async (req, res) => {
  if (req.query.drive) {
    const fileId = String(req.query.drive);
    const found = storage.findVideoByDriveId(fileId);
    if (!found) {
      if (req.user && req.user.isAuthor) {
        return res.json({ ready: true, converting: false, quality: 'original' });
      }
      return res.status(404).json({ error: 'Vídeo não encontrado' });
    }

    const fileName = (found.video?.fileName || '').toLowerCase();
    const mime = (found.video?.mimeType || '').toLowerCase();
    const isLikelyProres = fileName.endsWith('.mov') || mime.includes('quicktime');
    if (isLikelyProres) {
      const webCachePath = path.join(WEB_VIDEO_CACHE_DIR, `${fileId}.mp4`);
      if (fs.existsSync(webCachePath) && fs.statSync(webCachePath).size > 0) {
        return res.json({ ready: true, converting: false, quality: 'original' });
      }
      return res.json({ ready: false, converting: true, quality: 'original' });
    }
    return res.json({ ready: true, converting: false, quality: 'original' });
  }

  if (req.query.path) {
    let resolvedFilePath = null;
    try {
      resolvedFilePath = path.resolve(decodeURIComponent(req.query.path));
    } catch (e) {
      resolvedFilePath = path.resolve(req.query.path);
    }
    if (!fs.existsSync(resolvedFilePath)) {
      return res.status(404).json({ error: 'Arquivo não encontrado' });
    }

    const stat = fs.statSync(resolvedFilePath);
    const crypto = require('crypto');
    const fileKey = crypto.createHash('md5').update(`${resolvedFilePath}_${stat.size}_${stat.mtimeMs}`).digest('hex');
    const webCachePath = path.join(WEB_VIDEO_CACHE_DIR, `local_${fileKey}.mp4`);
    if (fs.existsSync(webCachePath) && fs.statSync(webCachePath).size > 0) {
      return res.json({ ready: true, converting: false, needsTranscode: true });
    }

    const probe = await probeVideoNeedsWebTranscode(resolvedFilePath);
    if (!probe.needsTranscode) {
      return res.json({ ready: true, converting: false, needsTranscode: false });
    }

    const isConverting = convertingWebJobs.has(fileKey);
    if (!isConverting) {
      ensureLocalWebCompatibleVideo(resolvedFilePath).catch(err => {
        console.error('Erro na conversão web local em segundo plano:', err.message);
      });
    }

    return res.json({ ready: false, converting: true, needsTranscode: true });
  }

  return res.json({ ready: true, converting: false, needsTranscode: false });
});

// Endpoint para consultar o status da fila de sincronização em segundo plano
app.get('/api/sync/queue', (req, res) => {
  res.json({
    ok: true,
    activeItem: syncQueueManager.activeItem ? {
      id: syncQueueManager.activeItem.id,
      projectId: syncQueueManager.activeItem.projectId,
      videoId: syncQueueManager.activeItem.videoId,
      title: syncQueueManager.activeItem.title,
      percent: syncQueueManager.activeItem.percent || 0
    } : null,
    queue: syncQueueManager.queue.map(item => ({
      id: item.id,
      projectId: item.projectId,
      videoId: item.videoId,
      title: item.title,
      percent: 0
    })),
    totalCount: (syncQueueManager.activeItem ? 1 : 0) + syncQueueManager.queue.length
  });
});

// Pré-visualização renderizada de alta resolução para .psd, .ai, .pdf e imagens (e previews ultrarrápidos para mosaico)
const previewInflightMap = new Map();
let activePreviewFetches = 0;
const previewFetchQueue = [];
const MAX_CONCURRENT_PREVIEW_FETCHES = 10;

function runWithPreviewFetchSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activePreviewFetches++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          activePreviewFetches--;
          if (previewFetchQueue.length > 0) {
            const next = previewFetchQueue.shift();
            next();
          }
        });
    };
    if (activePreviewFetches < MAX_CONCURRENT_PREVIEW_FETCHES) {
      run();
    } else {
      previewFetchQueue.push(run);
    }
  });
}

function getCachedPreviewPath(fileId, sizeBucket) {
  const cacheBase = path.join(PREVIEW_CACHE_DIR, `${fileId}_s${sizeBucket}`);
  const cacheJpg = `${cacheBase}.jpg`;
  const cachePng = `${cacheBase}.png`;
  if (fs.existsSync(cacheJpg) && fs.statSync(cacheJpg).size > 0) {
    return { path: cacheJpg, contentType: 'image/jpeg' };
  }
  if (fs.existsSync(cachePng) && fs.statSync(cachePng).size > 0) {
    return { path: cachePng, contentType: 'image/png' };
  }
  return null;
}

function downloadDriveThumbToCache(thumbUrl, token, cacheBase, redirectsLeft = 2) {
  return new Promise((resolve) => {
    const reqHeaders = token ? { Authorization: `Bearer ${token}` } : {};
    https.get(thumbUrl, { headers: reqHeaders }, (tres) => {
      if ([301, 302, 303, 307, 308].includes(tres.statusCode) && tres.headers.location && redirectsLeft > 0) {
        tres.resume();
        const nextUrl = tres.headers.location.startsWith('http')
          ? tres.headers.location
          : new URL(tres.headers.location, thumbUrl).toString();
        // Redirects to Google CDN generally don't need Bearer header if cross-origin, keep only for googleapis
        const nextToken = nextUrl.includes('googleapis.com') ? token : null;
        return resolve(downloadDriveThumbToCache(nextUrl, nextToken, cacheBase, redirectsLeft - 1));
      }
      if (tres.statusCode !== 200) {
        tres.resume();
        return resolve(null);
      }
      const ctype = tres.headers['content-type'] || 'image/jpeg';
      const ext = ctype.includes('png') ? '.png' : '.jpg';
      const targetCachePath = `${cacheBase}${ext}`;
      const tempPath = `${targetCachePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
      const writeStream = fs.createWriteStream(tempPath);

      tres.pipe(writeStream);
      writeStream.on('finish', () => {
        try {
          if (fs.existsSync(tempPath) && fs.statSync(tempPath).size > 0) {
            fs.renameSync(tempPath, targetCachePath);
            return resolve({ path: targetCachePath, contentType: ctype.includes('png') ? 'image/png' : 'image/jpeg' });
          }
        } catch (e) {}
        try { fs.unlinkSync(tempPath); } catch (e) {}
        resolve(null);
      });
      writeStream.on('error', (wErr) => {
        try { fs.unlinkSync(tempPath); } catch (e) {}
        if (wErr && wErr.code === 'ENOSPC') {
          pruneCacheDir(PREVIEW_CACHE_DIR, 40 * 1024 * 1024);
          pruneCacheDir(WEB_VIDEO_CACHE_DIR, 150 * 1024 * 1024);
        }
        resolve(null);
      });
      tres.on('error', () => {
        writeStream.destroy();
        try { fs.unlinkSync(tempPath); } catch (e) {}
        resolve(null);
      });
    }).on('error', () => resolve(null));
  });
}

function ensureDrivePreviewCached(userDb, fileId, sizeBucket, video) {
  const existing = getCachedPreviewPath(fileId, sizeBucket);
  if (existing) return Promise.resolve(existing);

  const cacheKey = `${fileId}_s${sizeBucket}`;
  if (previewInflightMap.has(cacheKey)) {
    return previewInflightMap.get(cacheKey);
  }

  const cacheBase = path.join(PREVIEW_CACHE_DIR, cacheKey);
  const promise = runWithPreviewFetchSlot(async () => {
    const again = getCachedPreviewPath(fileId, sizeBucket);
    if (again) return again;

    const token = await google.getDriveAccessToken(userDb);

    // 1. Tentativa direta com thumbnailLink já conhecido em memória (evita chamada extra de metadados)
    if (video && video.thumbnailLink) {
      const fastThumbUrl = video.thumbnailLink.replace(/=s\d+$/, `=s${sizeBucket}`);
      const fastHit = await downloadDriveThumbToCache(fastThumbUrl, token, cacheBase);
      if (fastHit) return fastHit;
    }

    // 2. Busca metadados atualizados do Google Drive
    const metaUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true&fields=id,name,mimeType,hasThumbnail,thumbnailLink`;
    const meta = await new Promise((resolve, reject) => {
      https.get(metaUrl, { headers: { Authorization: `Bearer ${token}` } }, (mres) => {
        let b = '';
        mres.on('data', c => b += c);
        mres.on('end', () => {
          try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });

    if (meta && meta.hasThumbnail && meta.thumbnailLink) {
      if (video) video.thumbnailLink = meta.thumbnailLink;
      const thumbUrl = meta.thumbnailLink.replace(/=s\d+$/, `=s${sizeBucket}`);
      const hit = await downloadDriveThumbToCache(thumbUrl, token, cacheBase);
      if (hit) return hit;
    }

    return null;
  }).catch(() => null).finally(() => {
    previewInflightMap.delete(cacheKey);
  });

  previewInflightMap.set(cacheKey, promise);
  return promise;
}

function warmMosaicPreviewsForProject(project, userDb, targetFolderId = null) {
  if (!project || !userDb) return;
  setImmediate(async () => {
    try {
      const folders = project.folders || [];
      let allowedFolderIds = null;
      if (targetFolderId) {
        allowedFolderIds = new Set([targetFolderId]);
        let added = true;
        while (added) {
          added = false;
          for (const f of folders) {
            if (allowedFolderIds.has(f.parentId) && !allowedFolderIds.has(f.id)) {
              allowedFolderIds.add(f.id);
              added = true;
            }
          }
        }
      } else if (project.photoMosaic === false) {
        const mosaicRoots = folders.filter(f => f.photoMosaic).map(f => f.id);
        if (mosaicRoots.length === 0) return;
        allowedFolderIds = new Set(mosaicRoots);
        let added = true;
        while (added) {
          added = false;
          for (const f of folders) {
            if (allowedFolderIds.has(f.parentId) && !allowedFolderIds.has(f.id) && f.photoMosaic !== false) {
              allowedFolderIds.add(f.id);
              added = true;
            }
          }
        }
      }

      const mosaicMedia = (project.videos || []).filter(v => {
        if (!v || !v.driveFileId) return false;
        const isImg = v.type === 'image' && v.subType !== 'psd' && v.subType !== 'ai';
        const isVid = v.type === 'video';
        if (!isImg && !isVid) return false;
        if (!allowedFolderIds) return true;
        return allowedFolderIds.has(v.driveFolderId || v.folderId);
      });

      for (const media of mosaicMedia) {
        await Promise.all([
          ensureDrivePreviewCached(userDb, media.driveFileId, 400, media),
          ensureDrivePreviewCached(userDb, media.driveFileId, 600, media)
        ]);
      }
    } catch (e) {}
  });
}

app.get('/api/stream/preview', async (req, res) => {
  const fileId = req.query.drive ? String(req.query.drive).trim() : '';
  if (!fileId) return res.status(400).send('ID do arquivo ausente');

  const found = storage.findVideoByDriveId(fileId);
  let video = null;
  let driveCtx = null;

  if (found) {
    const { project, userDb, userId } = found;
    video = found.video;
    if (project && !isVideoAccessAuthorized(req, video, project, userId, userDb)) {
      return res.status(401).send('Acesso bloqueado: senha necessária');
    }
    driveCtx = (project && project.accountId && project.accountId !== 'primary-google')
      ? google.makeAccountContext(userDb, project.accountId)
      : userDb;
  } else if (req.user && req.user.isAuthor) {
    const authorDb = storage.getUserDb(req.user.id);
    const reqAccountId = req.query.accountId ? String(req.query.accountId).trim() : 'primary-google';
    driveCtx = google.makeAccountContext(authorDb, reqAccountId);
  } else {
    return res.status(403).send('Acesso não autorizado');
  }

  const userDb = driveCtx;

  const requestedSize = parseInt(req.query.size, 10);
  const sizeBucket = [320, 400, 600, 1024, 1600, 2048].find(b => b >= requestedSize) || (requestedSize > 2048 ? 2048 : 600);
  const cacheBase = path.join(PREVIEW_CACHE_DIR, `${fileId}_s${sizeBucket}`);

  // 1. Verifica cache em disco imediatamente
  const cached = getCachedPreviewPath(fileId, sizeBucket);
  if (cached) {
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    return fs.createReadStream(cached.path).pipe(res);
  }

  try {
    const generated = await ensureDrivePreviewCached(userDb, fileId, sizeBucket, video);
    if (generated && fs.existsSync(generated.path)) {
      res.setHeader('Content-Type', generated.contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      return fs.createReadStream(generated.path).pipe(res);
    }

    // Fallback: se sips estiver disponível no macOS e o arquivo for PSD ou PDF
    if (process.platform === 'darwin' && /\.(psd|pdf)$/i.test((video && video.fileName) || '')) {
      const scratchDir = path.join(__dirname, 'scratch');
      try { fs.mkdirSync(scratchDir, { recursive: true }); } catch (e) {}
      const tempInput = path.join(scratchDir, `temp_conv_${fileId}_${Date.now()}`);
      const tempOutput = `${cacheBase}.jpg`;

      // Download original from Drive
      const fileStream = await driveApi.getFileStream(() => userDb, fileId);
      const ws = fs.createWriteStream(tempInput);
      await new Promise((resolve, reject) => {
        fileStream.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
      });

      // Executa sips
      await new Promise((resolve, reject) => {
        const proc = spawn('sips', ['-s', 'format', 'jpeg', '--resampleHeightWidthMax', String(sizeBucket), tempInput, '--out', tempOutput]);
        proc.on('close', code => code === 0 ? resolve() : reject(new Error('sips failed with code ' + code)));
        proc.on('error', reject);
      });

      try { fs.unlinkSync(tempInput); } catch (e) {}

      if (fs.existsSync(tempOutput) && fs.statSync(tempOutput).size > 0) {
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        return fs.createReadStream(tempOutput).pipe(res);
      }
    }

    // Fallback para vídeos sem thumbnailLink no Google Drive: nunca despejar o .mp4 bruto numa tag <img>!
    if (video && video.type === 'video') {
      try {
        let ffmpegPath = 'ffmpeg';
        try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}
        const token = await google.getDriveAccessToken(userDb);
        const driveMediaUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
        const tempOutput = `${cacheBase}.jpg`;
        await new Promise((resolve, reject) => {
          const proc = spawn(ffmpegPath, [
            '-y',
            '-headers', `Authorization: Bearer ${token}\r\n`,
            '-ss', '0.5',
            '-i', driveMediaUrl,
            '-frames:v', '1',
            '-vf', `scale='min(${sizeBucket},iw)':-2`,
            '-q:v', '4',
            tempOutput
          ]);
          proc.on('close', code => (code === 0 && fs.existsSync(tempOutput) && fs.statSync(tempOutput).size > 0) ? resolve() : reject(new Error('ffmpeg thumb failed')));
          proc.on('error', reject);
        });
        if (fs.existsSync(tempOutput) && fs.statSync(tempOutput).size > 0) {
          res.setHeader('Content-Type', 'image/jpeg');
          res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
          return fs.createReadStream(tempOutput).pipe(res);
        }
      } catch (vThumbErr) {
        return res.status(404).send('Miniatura de vídeo indisponível');
      }
    }

    // Fallback final (apenas imagens): Stream original
    return driveApi.streamFile(req, res, userDb, fileId, { download: false, fileName: (video && video.fileName) || 'preview.jpg' });
  } catch (err) {
    console.error('Erro na rota /api/stream/preview:', err.message);
    if (!res.headersSent) res.status(500).send('Erro ao gerar pré-visualização');
    else res.destroy();
  }
});

// Multi-Cloud Streaming Proxy (Dropbox, OneDrive, Box, iCloud)
app.get('/api/stream/cloud', async (req, res) => {
  try {
    const { provider, fileId, url, proj } = req.query;
    const isDownload = req.query.download === '1';

    let foundProject = null;
    let foundUserId = null;
    let userDb = null;

    if (proj) {
      const found = storage.findUserByProjectId(proj);
      if (found) {
        foundProject = found.project;
        foundUserId = found.userId;
        userDb = found.userDb;
      }
    }

    if (!userDb && req.user && req.user.id) {
      userDb = storage.getUserDb(req.user.id);
    }

    let targetFile = null;
    if (foundProject && Array.isArray(foundProject.videos)) {
      targetFile = foundProject.videos.find(v => v.id === fileId || v.cloudFileId === fileId);
    }

    if (foundProject) {
      const isAuth = targetFile
        ? isVideoAccessAuthorized(req, targetFile, foundProject, foundUserId, userDb)
        : isProjectAccessAuthorized(req, foundProject, foundUserId, userDb);
      if (!isAuth) {
        return res.status(401).send('Acesso bloqueado: senha necessária');
      }
    }

    if (!targetFile) {
      targetFile = {
        cloudProvider: provider || 'dropbox',
        cloudFileId: fileId,
        directDownloadUrl: url || null,
        fileName: req.query.name || 'arquivo'
      };
    }

    return await cloudStorage.streamCloudFile(req, res, userDb, foundProject, targetFile, { download: isDownload });
  } catch (err) {
    console.error('Erro ao transmitir arquivo em nuvem:', err);
    if (!res.headersSent) res.status(502).send('Erro na transmissão do arquivo em nuvem');
    else res.destroy();
  }
});

app.get('/api/stream', async (req, res) => {
  // Vídeos espelhados pela API do Drive
  if (req.query.drive) {
    const fileId = String(req.query.drive);
    const found = storage.findVideoByDriveId(fileId);
    let video = null;
    let userDb = null;

    if (found) {
      const { project, userId } = found;
      video = found.video;
      if (project && !isProjectAccessAuthorized(req, project, userId, found.userDb)) {
        return res.status(401).send('Acesso bloqueado: senha do diretório necessária');
      }
      userDb = (project && project.accountId && project.accountId !== 'primary-google')
        ? google.makeAccountContext(found.userDb, project.accountId)
        : found.userDb;
    } else if (req.user && req.user.isAuthor) {
      const authorDb = storage.getUserDb(req.user.id);
      const reqAccountId = req.query.accountId ? String(req.query.accountId).trim() : 'primary-google';
      userDb = google.makeAccountContext(authorDb, reqAccountId);
    } else {
      return res.status(403).send('Acesso não autorizado');
    }
    const isDownload = req.query.download === '1';

    if (isDownload) {
      let defaultExt = '.mp4';
      let resolvedFileName = (video && video.fileName) || (req.query.filename ? String(req.query.filename).trim() : '');
      let resolvedMime = video ? video.mimeType : null;

      if (!resolvedFileName) {
        try {
          const liveMeta = await driveApi.getItem(userDb, fileId);
          if (liveMeta && liveMeta.name) resolvedFileName = liveMeta.name;
          if (liveMeta && liveMeta.mimeType) resolvedMime = liveMeta.mimeType;
        } catch (e) {}
      }

      if (video) {
        if (video.type === 'audio' || (video.mimeType && video.mimeType.startsWith('audio/'))) {
          defaultExt = video.extension ? `.${video.extension.toLowerCase().replace('.', '')}` : '.mp3';
        } else if (video.mimeType === 'video/quicktime' || (video.fileName && video.fileName.toLowerCase().endsWith('.mov'))) {
          defaultExt = '.mov';
        }
      }
      const streamFileName = resolvedFileName || `${(video && video.title) || 'arquivo'}${defaultExt}`;

      return driveApi.streamFile(req, res, userDb, fileId, {
        download: true,
        fileName: streamFileName,
        mimeType: resolvedMime
      }).catch((err) => {
        console.error('Erro no download do drive:', err.message);
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
    }

    // REPRODUÇÃO ORIGINAL (Padrão)
    // Se o vídeo é alpha e NÃO é download, serve a versão WebM transparente nativa para suporte a alpha no navegador
    if (video && video.isAlpha) {
      const cachePath = path.join(ALPHA_CACHE_DIR, `${fileId}.webm`);
      if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
        return streamLocalRangeFile(req, res, cachePath, 'video/webm');
      }

      // Se ainda não está pronto, aguarda a geração e serve
      try {
        const result = await ensureAlphaWebm(fileId, video, userDb);
        if (result && fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
          return streamLocalRangeFile(req, res, cachePath, 'video/webm');
        }
      } catch (err) {
        console.error('Falha ao processar vídeo alpha, usando stream original:', err.message);
      }
    }

    // Se é ProRes que o browser nativamente não decodifica, serve versão web compatível
    const fileName = (video?.fileName || '').toLowerCase();
    const mime = (video?.mimeType || '').toLowerCase();
    const isLikelyProres = fileName.endsWith('.mov') || mime.includes('quicktime');

    if (isLikelyProres) {
      const webCachePath = path.join(WEB_VIDEO_CACHE_DIR, `${fileId}.mp4`);
      if (fs.existsSync(webCachePath) && fs.statSync(webCachePath).size > 0) {
        return streamLocalRangeFile(req, res, webCachePath, 'video/mp4');
      }

      try {
        const readyWebPath = await ensureDriveWebCompatibleVideo(fileId, video, userDb);
        if (readyWebPath && fs.existsSync(readyWebPath) && fs.statSync(readyWebPath).size > 0) {
          return streamLocalRangeFile(req, res, readyWebPath, 'video/mp4');
        }
      } catch (err) {
        console.error('Falha ao converter ProRes drive:', err.message);
      }
    }

    let defaultExt = '';
    if (video) {
      if (video.type === 'pdf' || video.mimeType === 'application/pdf') {
        defaultExt = '.pdf';
      } else if (video.type === 'audio' || (video.mimeType && video.mimeType.startsWith('audio/'))) {
        defaultExt = video.extension ? `.${video.extension.toLowerCase().replace('.', '')}` : '.mp3';
      } else if (video.mimeType === 'video/quicktime' || (video.fileName && video.fileName.toLowerCase().endsWith('.mov'))) {
        defaultExt = '.mov';
      } else if (video.type === 'video') {
        defaultExt = '.mp4';
      }
    }
    const queryFilename = req.query.filename ? String(req.query.filename).trim() : '';
    const streamFileName = (video && video.fileName) || queryFilename || `${(video && video.title) || 'arquivo'}${defaultExt}`;

    return driveApi.streamFile(req, res, userDb, fileId, {
      download: false,
      fileName: streamFileName,
      mimeType: video ? video.mimeType : null
    }).catch((err) => {
      console.error('Erro no stream do drive:', err.message);
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
  }

  const target = req.query.path || req.query.url;
  if (!target) return res.status(400).send('Caminho ou URL do vídeo ausente');

  let resolvedFilePath = null;
  if (target.startsWith('/assets/')) {
    resolvedFilePath = path.join(__dirname, 'public', target);
  } else {
    try {
      resolvedFilePath = path.resolve(decodeURIComponent(target));
    } catch (e) {
      resolvedFilePath = path.resolve(target);
    }
  }

  // Security Check: somente vídeos cadastrados em projetos (ou assets públicos) podem ser transmitidos
  const isUnder = (file, root) => file === root || file.startsWith(root + path.sep);
  const registered = new Set();
  (readDB().projects || []).forEach(p => (p.videos || []).forEach(v => {
    if (v.localPath) registered.add(path.resolve(v.localPath));
    if (typeof v.url === 'string' && v.url.startsWith('/api/stream?')) {
      try {
        const q = new URL(v.url, 'http://localhost').searchParams.get('path');
        if (q) registered.add(path.resolve(q));
      } catch (e) {}
    }
  }));

  const isAllowed = isUnder(resolvedFilePath, path.join(__dirname, 'public', 'assets')) ||
    registered.has(resolvedFilePath);
  if (!isAllowed) {
    return res.status(403).send('Acesso não autorizado');
  }

  if (!fs.existsSync(resolvedFilePath)) {
    return res.status(404).send('Arquivo de vídeo não encontrado');
  }

  const isDownload = req.query.download === '1';
  const isAlphaReq = req.query.alpha === '1';

  if (isAlphaReq && !isDownload) {
    const crypto = require('crypto');
    const fileHash = crypto.createHash('md5').update(resolvedFilePath).digest('hex');
    const cachePath = path.join(ALPHA_CACHE_DIR, `local_${fileHash}.webm`);
    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
      return streamLocalRangeFile(req, res, cachePath, 'video/webm');
    }
    try {
      const hasAlpha = await probeVideoAlpha(resolvedFilePath);
      if (hasAlpha) {
        let ffmpegPath = 'ffmpeg';
        try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {}
        const tempTarget = path.join(uploadTempDir, `local_alpha_${fileHash}_${Date.now()}.webm`);
        await new Promise((resolve, reject) => {
          const proc = spawn(ffmpegPath, [
            '-y', '-i', resolvedFilePath,
            '-map', '0:v:0', '-map', '0:a?',
            '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p',
            '-speed', '4', '-deadline', 'realtime', '-b:v', '3M',
            '-auto-alt-ref', '0', '-c:a', 'libopus', '-b:a', '128k',
            tempTarget
          ]);
          let errStr = '';
          proc.stderr.on('data', d => errStr += d.toString());
          proc.on('close', code => {
            if (code === 0 && fs.existsSync(tempTarget)) resolve();
            else reject(new Error(errStr.slice(-200)));
          });
          proc.on('error', reject);
        });
        safeMoveFile(tempTarget, cachePath);
        return streamLocalRangeFile(req, res, cachePath, 'video/webm');
      }
    } catch (e) {
      console.error('Erro na conversão local alpha:', e.message);
    }
  }

  // Se NÃO é download, verifica se o vídeo local precisa de versão web
  if (!isDownload) {
    try {
      const stat = fs.statSync(resolvedFilePath);
      const crypto = require('crypto');
      const fileKey = crypto.createHash('md5').update(`${resolvedFilePath}_${stat.size}_${stat.mtimeMs}`).digest('hex');
      const webCachePath = path.join(WEB_VIDEO_CACHE_DIR, `local_${fileKey}.mp4`);
      if (fs.existsSync(webCachePath) && fs.statSync(webCachePath).size > 0) {
        return streamLocalRangeFile(req, res, webCachePath, 'video/mp4');
      }

      const webPath = await ensureLocalWebCompatibleVideo(resolvedFilePath);
      if (webPath && fs.existsSync(webPath) && fs.statSync(webPath).size > 0) {
        return streamLocalRangeFile(req, res, webPath, 'video/mp4');
      }
    } catch (e) {
      console.error('Erro na conversão web local:', e.message);
    }
  }

  return streamLocalRangeFile(req, res, resolvedFilePath, null, null, isDownload);
});

// 15. Save Settings
app.post('/api/settings', requireAuthor, (req, res) => {
  const userDb = storage.getUserDb(req.user.id);
  if (!userDb) {
    return res.status(500).json({ error: 'Banco de dados do usuário não encontrado' });
  }
  userDb.settings = userDb.settings || {};
  userDb.user = userDb.user || {};
  const allowed = [
    'baseDomain',
    'authorName',
    'authorAvatar',
    'appName',
    'theme',
    'showFileExtensions',
    'autoDeleteResolvedNotifications',
    'autoDeleteResolvedDays',
    'archiveCollapsed',
    'defaultViewMode',
    'videoCoverMode',
    'defaultColor',
    'shareDescription'
  ];
  const updates = {};
  allowed.forEach(key => {
    if (typeof req.body[key] === 'string') updates[key] = req.body[key].trim();
    if (typeof req.body[key] === 'boolean') updates[key] = req.body[key];
    if (typeof req.body[key] === 'number' && !Number.isNaN(req.body[key])) updates[key] = req.body[key];
  });
  if (Array.isArray(req.body.collapsedYears)) {
    updates.collapsedYears = req.body.collapsedYears.map(y => String(y).trim()).filter(Boolean);
  }
  if (Array.isArray(req.body.collapsedCategories)) {
    updates.collapsedCategories = req.body.collapsedCategories.map(c => String(c).trim()).filter(Boolean);
  }
  if (Array.isArray(req.body.collapsedDivisions)) {
    updates.collapsedDivisions = req.body.collapsedDivisions.map(d => String(d).trim()).filter(Boolean);
  }
  if (req.body.projectViewModes && typeof req.body.projectViewModes === 'object' && !Array.isArray(req.body.projectViewModes)) {
    const cleanModes = { ...(userDb.settings && userDb.settings.projectViewModes ? userDb.settings.projectViewModes : {}) };
    for (const [pId, mode] of Object.entries(req.body.projectViewModes)) {
      if (typeof pId === 'string' && (mode === 'columns' || mode === 'grid')) {
        cleanModes[pId] = mode;
      }
    }
    updates.projectViewModes = cleanModes;
  }
  if (updates.autoDeleteResolvedDays !== undefined) {
    const parsedDays = parseInt(updates.autoDeleteResolvedDays, 10);
    updates.autoDeleteResolvedDays = Number.isNaN(parsedDays) ? 7 : Math.max(1, Math.min(365, parsedDays));
  }

  if (updates.authorName) {
    userDb.settings.authorName = updates.authorName;
    userDb.settings.authorNameCustomized = true;
    userDb.user.name = updates.authorName;
    if (req.user) {
      req.user.name = updates.authorName;
    }
    if (auth && typeof auth.updateUserSession === 'function') {
      auth.updateUserSession(req, res, { name: updates.authorName });
    }
  }

  userDb.settings = { ...(userDb.settings || {}), ...updates };
  storage.saveUserDb(req.user.id, userDb);
  res.json(userDb.settings);
});

function sendHtmlWithTitle(reqOrRes, resOrTitle, pageTitle, hideBrand = true, authorName = 'Giffú', authorColor = '#FF5400', ogImageUrl = null, clientBootOpts = null) {
  let req, res;
  if (reqOrRes && reqOrRes.get && reqOrRes.headers) {
    req = reqOrRes;
    res = resOrTitle;
  } else {
    req = null;
    res = reqOrRes;
    pageTitle = resOrTitle;
  }

  try {
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    let html = fs.readFileSync(htmlPath, 'utf-8');

    if (clientBootOpts && clientBootOpts.isClientRoute) {
      const bootTheme = clientBootOpts.customTheme === 'light' ? 'light' : 'dark';
      const hideHdrClass = clientBootOpts.showPageHeader ? '' : ' client-hide-page-header';
      html = html.replace(
        /<html\s+lang="pt-BR"[^>]*>/i,
        `<html lang="pt-BR" data-theme="${bootTheme}" data-client-route="1" class="client-boot-loading">`
      );
      html = html.replace(
        /<body[^>]*>/i,
        `<body data-client-custom-theme="${bootTheme}" class="client-boot-loading${hideHdrClass}">`
      );
    } else if (clientBootOpts && (clientBootOpts.customTheme === 'light' || clientBootOpts.customTheme === 'dark')) {
      const bootTheme = clientBootOpts.customTheme;
      html = html.replace(
        /<html\s+lang="pt-BR"[^>]*>/i,
        `<html lang="pt-BR" data-theme="${bootTheme}" class="client-boot-loading">`
      );
    }
    const safeTitle = (pageTitle || (hideBrand ? 'Cloud' : `${authorName} Cloud`))
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const rawDesc = (clientBootOpts && typeof clientBootOpts.shareDescription === 'string' && clientBootOpts.shareDescription.trim())
      ? clientBootOpts.shareDescription.trim()
      : 'A entrega do seu conteúdo chegou!';
    const safeDesc = rawDesc
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    html = html.replace(/<title>.*?<\/title>/i, `<title>${safeTitle}</title>`);
    html = html.replace(/<meta property="og:title" content=".*?">/i, `<meta property="og:title" content="${safeTitle}">`);
    html = html.replace(/<meta name="twitter:title" content=".*?">/i, `<meta name="twitter:title" content="${safeTitle}">`);
    html = html.replace(/<meta name="description" content=".*?">/i, `<meta name="description" content="${safeDesc}">`);
    html = html.replace(/<meta property="og:description" content=".*?">/i, `<meta property="og:description" content="${safeDesc}">`);
    html = html.replace(/<meta name="twitter:description" content=".*?">/i, `<meta name="twitter:description" content="${safeDesc}">`);

    const siteName = hideBrand ? 'Cloud' : `${authorName} Cloud`;
    html = html.replace(/<meta property="og:site_name" content=".*?">/i, `<meta property="og:site_name" content="${siteName}">`);

    // Injeta imagem absoluta para WhatsApp, Telegram e redes sociais
    const origin = getRequestOrigin(req, null);
    const finalOgImageUrl = ogImageUrl || `${origin}/assets/icon-512.png`;
    const imageType = finalOgImageUrl.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    html = html.replace(/<meta property="og:image" content=".*?">/i, `<meta property="og:image" content="${finalOgImageUrl}">`);
    html = html.replace(/<meta property="og:image:secure_url" content=".*?">/i, `<meta property="og:image:secure_url" content="${finalOgImageUrl}">`);
    html = html.replace(/<meta property="og:image:type" content=".*?">/i, `<meta property="og:image:type" content="${imageType}">`);
    html = html.replace(/<meta name="twitter:image" content=".*?">/i, `<meta name="twitter:image" content="${finalOgImageUrl}">`);
    html = html.replace(/<meta name="twitter:card" content=".*?">/i, `<meta name="twitter:card" content="summary_large_image">`);

    // Injeta estilo CSS e variável com a cor padrão da conta de autor (evita flicker na abertura do link de cliente)
    let hex = (authorColor && typeof authorColor === 'string' && /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(authorColor.trim()))
      ? authorColor.trim()
      : '#FF5400';

    const r = parseInt(hex.length === 4 ? hex[1] + hex[1] : hex.slice(1, 3), 16);
    const g = parseInt(hex.length === 4 ? hex[2] + hex[2] : hex.slice(3, 5), 16);
    const b = parseInt(hex.length === 4 ? hex[3] + hex[3] : hex.slice(5, 7), 16);

    const subtle = `rgba(${r}, ${g}, ${b}, 0.12)`;
    const glow = `rgba(${r}, ${g}, ${b}, 0.28)`;
    const hoverR = Math.min(255, Math.max(0, Math.round(r * 1.12)));
    const hoverG = Math.min(255, Math.max(0, Math.round(g * 1.12)));
    const hoverB = Math.min(255, Math.max(0, Math.round(b * 1.12)));
    const hover = `#${hoverR.toString(16).padStart(2, '0')}${hoverG.toString(16).padStart(2, '0')}${hoverB.toString(16).padStart(2, '0')}`;

    const themeOverrideTag = `<style id="server-theme-override">:root { --brand-orange: ${hex} !important; --brand-orange-hover: ${hover} !important; --brand-orange-subtle: ${subtle} !important; --brand-orange-glow: ${glow} !important; }</style><script>window.__SERVER_DEFAULT_COLOR__ = "${hex}";</script>`;
    html = html.replace('</head>', `${themeOverrideTag}\n</head>`);

    // Em rotas do cliente, já envia o badge como Cloud para evitar flicker inicial
    const brandLogoSvg = '<svg class="brand-badge-logo" viewBox="0 0 1585.74 1030.98" width="22" height="15" fill="currentColor" aria-hidden="true"><path fill="currentColor" d="M86.51,508.26c-.28.3-.55.61-.82.91-1.87-.33-3.73-.63-5.61-.91h6.43Z"/><path fill="currentColor" d="M86.51,508.26c-.28.3-.55.61-.82.91-1.87-.33-3.73-.63-5.61-.91h6.43Z"/><g><path fill="currentColor" d="M331.2,1024.8c-26.64-5.22-52.18-13.64-76.22-24.84C106.1,944.84,0,801.6,0,633.58c0-195.39,143.43-357.25,330.76-386.04-22.01,27.86-34.3,62.6-34.3,99.73v577.31c0,29.93,8.07,58.96,23.33,83.94,3.46,5.66,7.27,11.1,11.41,16.28Z"/><path fill="currentColor" d="M1585.74,693.33c0,122.09-69.26,228.03-170.62,280.62-53.46,36.06-117.43,57.03-186.14,57.03h-636.4l444.28-272.6c49.44-30.34,78.18-83.07,76.87-141.06-1.31-58-32.4-109.38-83.16-137.46l-494.84-273.69c-12.02-6.65-24.56-11.66-37.37-15.05C589.85,74.73,731.91,0,891.42,0c240.88,0,441.95,170.45,489.19,397.33,119.84,44.92,205.13,160.48,205.13,296Z"/></g><g><path fill="currentColor" d="M955.63,698.49l-434.14,266.38c-.14.09-.28.17-.42.25-27.71,16.8-61.1,17.39-89.41,1.54-28.45-15.92-45.44-44.9-45.44-77.5v-506.49c0-31.77,16.34-60.37,43.7-76.51,10.63-6.26,22.1-10.17,33.79-11.69,4.21.59,8.39,1.25,12.55,1.98.52-.89,1.04-1.79,1.57-2.68,13.79.45,27.53,4.17,40.2,11.18l13.91,7.69,420.23,232.42c27.96,15.46,45.09,43.77,45.81,75.71.72,31.94-15.11,60.99-42.34,77.71Z"/><path fill="currentColor" d="M477.83,293.78c-.53.89-1.05,1.78-1.57,2.68-4.16-.74-8.33-1.4-12.55-1.98,3.75-.49,7.53-.74,11.3-.74.94,0,1.88.02,2.82.04Z"/></g></svg>';
    const brandBadgeHtml = hideBrand 
      ? `<div class="brand-badge client-brand-badge">${brandLogoSvg}<span>Cloud</span></div>`
      : `<div class="brand-badge client-brand-badge">${brandLogoSvg}<span class="brand-author-name">${authorName}</span><span class="app-subtitle">Cloud</span></div>`;
    html = html.replace(/<div class="brand-badge desktop-brand-badge" id="btnHeaderLobby">[\s\S]*?<\/div>/i, brandBadgeHtml);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
}

// Routing for front-end
app.get('/entrega/:slug', (req, res) => {
  const codeOrSlug = req.params.slug;
  const resolved = storage.resolveShortLink(codeOrSlug);
  if (resolved) {
    const { project, userDb, type, folderId, videoId } = resolved;
    const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
    const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
    let hideBrand = project ? (project.hideBrandName !== false) : true;
    let title = (project && project.customTitle) || project.name || (hideBrand ? 'Cloud' : `${authorName} Cloud`);
    let ogImageUrl = null;
    if (type === 'file' && videoId) {
      const vid = (project.videos || []).find(v => v.id === videoId || v.driveFileId === videoId || v.shortCode === codeOrSlug);
      if (vid && vid.hideBrandName !== undefined) {
        hideBrand = vid.hideBrandName !== false;
      }
      if (vid) {
        title = vid.title || project.customTitle || project.name;
        ogImageUrl = getOgImageUrl(req, userDb, { code: codeOrSlug, drive: vid.driveFileId, video: vid.id });
      }
    } else if (type === 'folder' && folderId) {
      const f = (project.folders || []).find(fol => fol.id === folderId || fol.shortCode === codeOrSlug || (fol.customUrl && fol.customUrl === codeOrSlug.toLowerCase()));
      if (f && f.hideBrandName !== undefined) {
        hideBrand = f.hideBrandName !== false;
      }
      if (f) title = f.customTitle || f.name || project.customTitle || project.name;
      const folderCoverVer = (f && f.coverPhotoId) || project.coverPhotoId || '';
      ogImageUrl = getOgImageUrl(req, userDb, { code: codeOrSlug, v: folderCoverVer });
    } else {
      ogImageUrl = getOgImageUrl(req, userDb, { code: codeOrSlug, proj: project.slug || project.id, v: project.coverPhotoId || '' });
    }
    let clientTheme = (project && project.customTheme === 'light') ? 'light' : 'dark';
    let clientShowHeader = Boolean(project && project.showPageHeader === true);
    if (type === 'folder' && folderId) {
      const f = (project.folders || []).find(fol => fol.id === folderId || fol.shortCode === codeOrSlug || (fol.customUrl && fol.customUrl === codeOrSlug.toLowerCase()));
      if (f && f.customTheme) clientTheme = f.customTheme === 'light' ? 'light' : 'dark';
      if (f && typeof f.showPageHeader === 'boolean') clientShowHeader = f.showPageHeader;
    }
    const shareDesc = (userDb && userDb.settings && userDb.settings.shareDescription) || 'A entrega do seu conteúdo chegou!';
    return sendHtmlWithTitle(req, res, title, hideBrand, authorName, authorColor, ogImageUrl, { isClientRoute: true, customTheme: clientTheme, showPageHeader: clientShowHeader, shareDescription: shareDesc });
  }

  const found = storage.findProjectBySlug(codeOrSlug);
  const proj = found ? found.project : null;
  const userDb = found ? storage.getUserDb(found.userId) : null;
  const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
  const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
  const hideBrand = proj ? (proj.hideBrandName !== false) : true;
  const defaultTitle = hideBrand ? 'Cloud' : `${authorName} Cloud`;
  const title = proj ? (proj.customTitle || proj.name) : defaultTitle;
  const ogImageUrl = proj ? getOgImageUrl(req, userDb, { proj: proj.slug || proj.id, v: proj.coverPhotoId || '' }) : null;
  const fallbackShareDesc = (userDb && userDb.settings && userDb.settings.shareDescription) || 'A entrega do seu conteúdo chegou!';
  sendHtmlWithTitle(req, res, title, hideBrand, authorName, authorColor, ogImageUrl, { isClientRoute: true, customTheme: (proj && proj.customTheme === 'light') ? 'light' : 'dark', showPageHeader: Boolean(proj && proj.showPageHeader === true), shareDescription: fallbackShareDesc });
});

// Rota para shortlinks diretos ou slugs (ex: /59j640 ou /39ak804 ou /j3j643508j)
app.get('/:code', (req, res, next) => {
  const rawCode = (req.params.code || '').trim();
  const code = rawCode.toLowerCase();
  if (!code || code.includes('.')) {
    return next();
  }
  if (storage.RESERVED_WORDS && storage.RESERVED_WORDS.has(code)) {
    return next();
  }
  const resolved = storage.resolveShortLink(rawCode);
  if (resolved) {
    const { project, userDb, type, folderId, videoId } = resolved;
    const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
    const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
    let hideBrand = project ? (project.hideBrandName !== false) : true;
    let title = (project && project.customTitle) || project.name || (hideBrand ? 'Cloud' : `${authorName} Cloud`);
    let ogImageUrl = null;

    if (type === 'file' && videoId) {
      const vid = (project.videos || []).find(v => v.id === videoId || v.driveFileId === videoId || v.shortCode === code);
      if (vid && vid.hideBrandName !== undefined) {
        hideBrand = vid.hideBrandName !== false;
      }
      if (vid) {
        title = vid.title || project.customTitle || project.name;
        ogImageUrl = getOgImageUrl(req, userDb, { code: rawCode, drive: vid.driveFileId, video: vid.id });
      }
    } else if (type === 'folder' && folderId) {
      const f = (project.folders || []).find(fol => fol.id === folderId || fol.shortCode === code || (fol.customUrl && fol.customUrl === code));
      if (f && f.hideBrandName !== undefined) {
        hideBrand = f.hideBrandName !== false;
      }
      if (f) title = f.customTitle || f.name || project.customTitle || project.name;
      const folderCoverVer = (f && f.coverPhotoId) || project.coverPhotoId || '';
      ogImageUrl = getOgImageUrl(req, userDb, { code: rawCode, v: folderCoverVer });
    } else {
      ogImageUrl = getOgImageUrl(req, userDb, { code: rawCode, proj: project.slug || project.id, v: project.coverPhotoId || '' });
    }
    let clientTheme = (project && project.customTheme === 'light') ? 'light' : 'dark';
    let clientShowHeader = Boolean(project && project.showPageHeader === true);
    if (type === 'folder' && folderId) {
      const f = (project.folders || []).find(fol => fol.id === folderId || fol.shortCode === code || (fol.customUrl && fol.customUrl === code));
      if (f && f.customTheme) clientTheme = f.customTheme === 'light' ? 'light' : 'dark';
      if (f && typeof f.showPageHeader === 'boolean') clientShowHeader = f.showPageHeader;
    }
    const shareDesc = (userDb && userDb.settings && userDb.settings.shareDescription) || 'A entrega do seu conteúdo chegou!';
    return sendHtmlWithTitle(req, res, title, hideBrand, authorName, authorColor, ogImageUrl, { isClientRoute: true, customTheme: clientTheme, showPageHeader: clientShowHeader, shareDescription: shareDesc });
  }
  next();
});

app.get('/entrega/:slug/:videoId', (req, res) => {
  const found = storage.findProjectBySlug(req.params.slug);
  const proj = found ? found.project : null;
  const userDb = found ? storage.getUserDb(found.userId) : null;
  const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
  const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
  const video = proj && (proj.videos || []).find(v => v.id === req.params.videoId);
  let hideBrand = proj ? (proj.hideBrandName !== false) : true;
  if (video && video.hideBrandName !== undefined) {
    hideBrand = video.hideBrandName !== false;
  }
  const defaultTitle = hideBrand ? 'Cloud' : `${authorName} Cloud`;
  const title = video ? video.title : (proj ? (proj.customTitle || proj.name) : defaultTitle);
  const ogImageUrl = video
    ? getOgImageUrl(req, userDb, { drive: video.driveFileId, video: video.id, proj: proj ? (proj.slug || proj.id) : '' })
    : (proj ? getOgImageUrl(req, userDb, { proj: proj.slug || proj.id }) : null);
  const shareDesc = (userDb && userDb.settings && userDb.settings.shareDescription) || 'A entrega do seu conteúdo chegou!';
  sendHtmlWithTitle(req, res, title, hideBrand, authorName, authorColor, ogImageUrl, { isClientRoute: true, customTheme: (proj && proj.customTheme === 'light') ? 'light' : 'dark', showPageHeader: Boolean(proj && proj.showPageHeader === true), shareDescription: shareDesc });
});

app.get('/:year/:slug', (req, res, next) => {
  if (/^\d{4}$/.test(req.params.year)) {
    const found = storage.findProjectBySlug(req.params.slug);
    const proj = found ? found.project : null;
    const userDb = found ? storage.getUserDb(found.userId) : null;
    const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
    const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
    const hideBrand = proj ? (proj.hideBrandName !== false) : true;
    const defaultTitle = hideBrand ? 'Cloud' : `${authorName} Cloud`;
    const title = proj ? (proj.customTitle || proj.name) : defaultTitle;
    const ogImageUrl = proj ? getOgImageUrl(req, userDb, { proj: proj.slug || proj.id, v: proj.coverPhotoId || '' }) : null;
    const shareDesc = (userDb && userDb.settings && userDb.settings.shareDescription) || 'A entrega do seu conteúdo chegou!';
    return sendHtmlWithTitle(req, res, title, hideBrand, authorName, authorColor, ogImageUrl, { isClientRoute: true, customTheme: (proj && proj.customTheme === 'light') ? 'light' : 'dark', showPageHeader: Boolean(proj && proj.showPageHeader === true), shareDescription: shareDesc });
  }
  next();
});

app.get('/:year/:slug/:videoId', (req, res, next) => {
  if (/^\d{4}$/.test(req.params.year)) {
    const found = storage.findProjectBySlug(req.params.slug);
    const proj = found ? found.project : null;
    const userDb = found ? storage.getUserDb(found.userId) : null;
    const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
    const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
    const video = proj && (proj.videos || []).find(v => v.id === req.params.videoId);
    let hideBrand = proj ? (proj.hideBrandName !== false) : true;
    if (video && video.hideBrandName !== undefined) {
      hideBrand = video.hideBrandName !== false;
    }
    const defaultTitle = hideBrand ? 'Cloud' : `${authorName} Cloud`;
    const title = video ? video.title : (proj ? (proj.customTitle || proj.name) : defaultTitle);
    const ogImageUrl = video
      ? getOgImageUrl(req, userDb, { drive: video.driveFileId, video: video.id, proj: proj ? (proj.slug || proj.id) : '' })
      : (proj ? getOgImageUrl(req, userDb, { proj: proj.slug || proj.id }) : null);
    const shareDesc = (userDb && userDb.settings && userDb.settings.shareDescription) || 'A entrega do seu conteúdo chegou!';
    return sendHtmlWithTitle(req, res, title, hideBrand, authorName, authorColor, ogImageUrl, { isClientRoute: true, customTheme: (proj && proj.customTheme === 'light') ? 'light' : 'dark', showPageHeader: Boolean(proj && proj.showPageHeader === true), shareDescription: shareDesc });
  }
  next();
});

app.get(['/privacidade', '/privacy'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacidade.html'));
});

app.get(['/termos', '/terms'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'termos.html'));
});

app.get('/author', (req, res) => {
  if (req.user && req.user.isAuthor) {
    const userDb = storage.getUserDb(req.user.id);
    const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
    const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
    const authorTheme = (userDb && userDb.settings && userDb.settings.theme === 'light') ? 'light' : 'dark';
    return sendHtmlWithTitle(req, res, `${authorName} Cloud`, false, authorName, authorColor, null, { isClientRoute: false, customTheme: authorTheme });
  }
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/', (req, res) => {
  if (req.user && req.user.isAuthor) {
    const userDb = storage.getUserDb(req.user.id);
    const authorColor = (userDb && userDb.settings && userDb.settings.defaultColor) || '#FF5400';
    const authorName = (userDb && userDb.settings && userDb.settings.authorName) || (userDb && userDb.user && userDb.user.name) || 'Giffú';
    const authorTheme = (userDb && userDb.settings && userDb.settings.theme === 'light') ? 'light' : 'dark';
    return sendHtmlWithTitle(req, res, `${authorName} Cloud`, false, authorName, authorColor, null, { isClientRoute: false, customTheme: authorTheme });
  }
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function getLanIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return 'localhost';
}

const HOST = '0.0.0.0';
const server = app.listen(PORT, HOST, () => {
  const lanIp = getLanIp();
  console.log(`\n======================================================`);
  console.log(`🚀 Giffú Cloud rodando:`);
  console.log(`💻 Local:        http://localhost:${PORT}`);
  console.log(`📱 Rede LAN:     http://${lanIp}:${PORT}`);
  console.log(`📁 Modo Autor:   http://${lanIp}:${PORT}/author`);
  console.log(`======================================================\n`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n⚠️  Porta ${PORT} já está em uso.`);
  } else {
    console.error('Erro no servidor:', err);
  }
});
