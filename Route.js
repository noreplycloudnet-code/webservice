import express from "express";
import {
        setReqHeaderParams,
        sendResponse,
        UserAuth,
} from "./config/apiconfig.js";
import { Config } from "./config/Init.js";
import _Signup from './api/Authentication/Signup.js'

import CloudController from './api/CloudNet/CloudController.js';
import TelegramAuthController from './api/CloudNet/TelegramAuthController.js';
import UserController from './api/CloudNet/UserController.js';
import FolderController from './api/CloudNet/FolderController.js';
import ShareController from './api/CloudNet/ShareController.js';
import VaultController from './api/CloudNet/VaultController.js';
import CleanupController from './api/CloudNet/CleanupController.js';

const Apisignup = new _Signup()

var router = express.Router()

const authRequired = UserAuth({ required: true });
const authOptional = UserAuth({ required: false });

router.get(Config.endpointv1 + "/cloudnet/health", authOptional, CloudController.healthCheck, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/search", authRequired, CloudController.search, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/cron/cleanup-trash", CleanupController.purgeExpiredTrash, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/cron/cleanup-trash", CleanupController.purgeExpiredTrash, sendResponse);

// Telegram Auth
router.post(Config.endpointv1 + "/cloudnet/telegram/auth/sendCode", authOptional, TelegramAuthController.sendCode, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/telegram/auth/verifyCode", authOptional, TelegramAuthController.verifyCode, sendResponse);

// User
router.get(Config.endpointv1 + "/cloudnet/user/me", authRequired, UserController.me, sendResponse);
router.put(Config.endpointv1 + "/cloudnet/user/profile", authRequired, UserController.updateProfile, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/user/dashboard", authRequired, UserController.dashboard, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/user/sessions", authRequired, Apisignup.GetActiveSessions, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/user/sessions/revoke", authRequired, Apisignup.RevokeSession, sendResponse);

// Folders
router.post(Config.endpointv1 + "/cloudnet/folders", authRequired, FolderController.createFolder, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/folders", authRequired, FolderController.getFolders, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/folders/breadcrumbs", authRequired, FolderController.getBreadcrumbs, sendResponse);
router.put(Config.endpointv1 + "/cloudnet/folders/rename", authRequired, FolderController.renameFolder, sendResponse);
router.put(Config.endpointv1 + "/cloudnet/folders/color", authRequired, FolderController.updateFolderColor, sendResponse);
router.put(Config.endpointv1 + "/cloudnet/folders/pin", authRequired, FolderController.togglePinFolder, sendResponse);
router.put(Config.endpointv1 + "/cloudnet/folders/move", authRequired, FolderController.moveFolder, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/folders/download", authRequired, FolderController.downloadFolder, sendResponse);
router.delete(Config.endpointv1 + "/cloudnet/folders/delete", authRequired, FolderController.deleteFolder, sendResponse);

// Trash
router.get(Config.endpointv1 + "/cloudnet/trash", authRequired, FolderController.getTrash, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/trash/recover", authRequired, FolderController.recoverFolder, sendResponse);
router.delete(Config.endpointv1 + "/cloudnet/trash/delete", authRequired, FolderController.permanentDeleteFolder, sendResponse);
router.delete(Config.endpointv1 + "/cloudnet/trash/empty", authRequired, FolderController.emptyBin, sendResponse);

// Files & Favorites
import FileController from "./api/CloudNet/FileController.js";
router.get(Config.endpointv1 + "/cloudnet/files/view/:fileId", authOptional, FileController.viewFile);
const rawChunkParser = express.raw({ type: 'application/octet-stream', limit: '25mb' });
router.post(Config.endpointv1 + "/cloudnet/files/upload", authRequired, FileController.uploadFile, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/upload/init", authRequired, FileController.initChunkedUpload, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/upload/chunk", authRequired, rawChunkParser, FileController.uploadChunk, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/upload/complete", authRequired, FileController.completeChunkedUpload, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/upload-folder", authRequired, FileController.uploadFolder, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/files/upload-progress/:uploadId", authRequired, FileController.getUploadProgress, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/upload-cancel/:uploadId", authRequired, FileController.cancelUpload, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/download", authRequired, FileController.downloadFile, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/move", authRequired, FileController.moveFile, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/delete", authRequired, FileController.deleteFile, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/recover", authRequired, FileController.recoverFile, sendResponse);
router.delete(Config.endpointv1 + "/cloudnet/files/delete-permanent", authRequired, FileController.permanentDeleteFile, sendResponse);

router.post(Config.endpointv1 + "/cloudnet/star/toggle", authRequired, FileController.toggleStar, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/star", authRequired, FileController.getStarred, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/files/recent", authRequired, FileController.recordRecentFile, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/files/recent", authRequired, FileController.getRecentFiles, sendResponse);

// Share System Routes
router.post(Config.endpointv1 + "/cloudnet/shares/share", authRequired, ShareController.shareItem, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/shares/shared-with-me", authRequired, ShareController.getSharedWithMe, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/shares/folder-contents", authRequired, ShareController.getSharedFolderContents, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/shares/item-shares", authRequired, ShareController.getItemShares, sendResponse);
router.delete(Config.endpointv1 + "/cloudnet/shares/remove", authRequired, ShareController.removeShare, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/shares/update", authRequired, ShareController.updateSharePermissions, sendResponse);

// Hidden / Private Vault Routes
router.get(Config.endpointv1 + "/cloudnet/vault/status", authRequired, VaultController.getStatus, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/vault/setup", authRequired, VaultController.setupPassword, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/vault/unlock", authRequired, VaultController.unlock, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/vault/change-password", authRequired, VaultController.changePassword, sendResponse);
router.get(Config.endpointv1 + "/cloudnet/vault/files", authRequired, VaultController.getHiddenFiles, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/vault/hide", authRequired, VaultController.hideFiles, sendResponse);
router.post(Config.endpointv1 + "/cloudnet/vault/unhide", authRequired, VaultController.unhideFile, sendResponse);

router.use(setReqHeaderParams)

/****************************************************** User Auth APIs ******************************************************/
router.get(Config.endpointv1 + '/healthcheck', Apisignup.health)
router.post(Config.endpointv1 + "/cust/getaccesstoken", Apisignup.CustomerGetaccesstoken, sendResponse)
router.post(Config.endpointv1 + "/register", Apisignup.Register, sendResponse)                  
router.post(Config.endpointv1 + "/login", Apisignup.Login, sendResponse)
router.post(Config.endpointv1 + "/logindata", Apisignup.LoginData, sendResponse)
router.post(Config.endpointv1 + "/logout", Apisignup.LogOut, sendResponse)
export default router
