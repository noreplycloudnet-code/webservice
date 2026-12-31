import { MainDB, Methods } from "../../config/Init.js";
import _Share from "../../model/Share.js";
import _Folder from "../../model/Folder.js";
import _File from "../../model/File.js";
import _CustomerDetails from "../../model/CustomerDetails/CustomerDetails.js";

const cleanPhone = (phone) => {
    if (!phone) return '';
    let digits = String(phone).replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
        digits = digits.slice(2);
    }
    if (digits.length === 11 && digits.startsWith('0')) {
        digits = digits.slice(1);
    }
    return digits;
};

class ShareController {

    // Helper: Gets folder or ancestor share permissions for user
    _getFolderSharePermissions = async (folderId, userId) => {
        const ObjectId = Methods.getObjectId();
        let currentId = new ObjectId(folderId);

        while (currentId) {
            // Check direct share
            const shareResp = await MainDB.getmenual(
                "tblcloud_shares",
                new _Share(),
                [{
                    $match: {
                        itemId: currentId,
                        itemType: 'folder',
                        sharedWithUserId: new ObjectId(userId)
                    }
                }]
            );

            if (shareResp.ResultData && shareResp.ResultData.length > 0) {
                const s = shareResp.ResultData[0];
                return {
                    hasAccess: s.canView !== false,
                    canView: s.canView !== false,
                    canDownload: s.canDownload !== false,
                    canUpload: s.canUpload === true,
                    share: s
                };
            }

            // Find parent folder
            const parentResp = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [{ $match: { _id: currentId, isDeleted: 0 } }]
            );

            if (parentResp.ResultData && parentResp.ResultData.length > 0) {
                currentId = parentResp.ResultData[0].parentFolderId 
                    ? new ObjectId(parentResp.ResultData[0].parentFolderId) 
                    : null;
            } else {
                break;
            }
        }
        return null;
    };

    // Helper: Checks if folder or any ancestor is shared with user
    _hasFolderAccess = async (folderId, userId, requiredPermission = 'view') => {
        const perms = await this._getFolderSharePermissions(folderId, userId);
        if (!perms || !perms.hasAccess) return false;
        if (requiredPermission === 'upload') return perms.canUpload === true;
        if (requiredPermission === 'download') return perms.canDownload !== false;
        return true;
    };

    /**
     * Share a file or folder with another user by mobile number
     */
    shareItem = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const ownerId = req.headers.uid;
            const { itemId, itemType, mobileNumber, permission = 'view', canDownload = true, canUpload = false } = req.body;

            if (!itemId || !itemType || !mobileNumber) {
                req.ResponseBody = { status: 400, message: "Item ID, item type, and mobile number are required" };
                return next();
            }

            if (!['folder', 'file'].includes(itemType)) {
                req.ResponseBody = { status: 400, message: "Item type must be 'folder' or 'file'" };
                return next();
            }

            // Verify item belongs to owner and exists
            const collectionName = itemType === 'folder' ? 'tblcloud_folders' : 'tblcloud_files';
            const schemaObj = itemType === 'folder' ? new _Folder() : new _File();
            const itemResp = await MainDB.getmenual(
                collectionName,
                schemaObj,
                [{ $match: { _id: new ObjectId(itemId), userId: new ObjectId(ownerId), isDeleted: 0 } }]
            );

            if (!itemResp.ResultData || itemResp.ResultData.length === 0) {
                req.ResponseBody = { status: 404, message: `${itemType === 'folder' ? 'Folder' : 'File'} not found or you don't own it` };
                return next();
            }

            const item = itemResp.ResultData[0];

            // Clean mobile number
            const targetDigits = cleanPhone(mobileNumber);
            if (!targetDigits || targetDigits.length < 10) {
                req.ResponseBody = { status: 400, message: "Please provide a valid 10-digit mobile number" };
                return next();
            }

            // Look up target recipient in tblcloud_customerdetails
            const userResp = await MainDB.getmenual(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{
                    $match: {
                        $or: [
                            { number: targetDigits },
                            { number: `+91${targetDigits}` },
                            { number: `91${targetDigits}` },
                            { number: { $regex: targetDigits + '$' } }
                        ]
                    }
                }]
            );

            if (!userResp.ResultData || userResp.ResultData.length === 0) {
                req.ResponseBody = { status: 404, message: `No user found with mobile number: ${mobileNumber}` };
                return next();
            }

            const targetUser = userResp.ResultData[0];

            // Prevent sharing with oneself
            if (targetUser._id.toString() === ownerId.toString()) {
                req.ResponseBody = { status: 400, message: "You cannot share files with your own account" };
                return next();
            }

            // Check if already shared
            const existingShare = await MainDB.getmenual(
                "tblcloud_shares",
                new _Share(),
                [{
                    $match: {
                        itemId: new ObjectId(itemId),
                        sharedWithUserId: targetUser._id
                    }
                }]
            );

            if (existingShare.ResultData && existingShare.ResultData.length > 0) {
                req.ResponseBody = { status: 400, message: `This ${itemType} is already shared with ${targetUser.name || mobileNumber}` };
                return next();
            }

            // Create share entry
            const shareData = {
                itemId: new ObjectId(itemId),
                itemType,
                ownerId: new ObjectId(ownerId),
                sharedWithUserId: targetUser._id,
                sharedWithNumber: targetUser.number || targetDigits,
                permission,
                canView: true,
                canDownload: canDownload !== false,
                canUpload: itemType === 'folder' ? Boolean(canUpload) : false,
                createdAt: new Date()
            };

            const insertResult = await MainDB.executedata('i', new _Share(), 'tblcloud_shares', shareData);

            if (insertResult.status === 200) {
                req.ResponseBody = {
                    status: 200,
                    message: `${itemType === 'folder' ? 'Folder' : 'File'} shared with ${targetUser.name || mobileNumber} successfully!`,
                    data: {
                        shareId: insertResult.data?._id || insertResult.data,
                        sharedWith: {
                            _id: targetUser._id,
                            name: targetUser.name,
                            number: targetUser.number,
                            email: targetUser.email
                        }
                    }
                };
            } else {
                req.ResponseBody = { status: insertResult.status, message: insertResult.message };
            }
            next();
        } catch (error) {
            console.error("Failed to share item:", error);
            req.ResponseBody = { status: 500, message: "Failed to share item", err: error.message };
            next();
        }
    };

    /**
     * Get all folders and files shared with the logged in user
     */
    getSharedWithMe = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;

            // 1. Fetch all share records for this user
            const sharesResp = await MainDB.getmenual(
                "tblcloud_shares",
                new _Share(),
                [{ $match: { sharedWithUserId: new ObjectId(userid) } }, { $sort: { createdAt: -1 } }]
            );

            const shares = sharesResp.ResultData || [];
            if (shares.length === 0) {
                req.ResponseBody = {
                    status: 200,
                    message: "Shared items fetched",
                    data: { folders: [], files: [] }
                };
                return next();
            }

            const folderShareMap = {};
            const fileShareMap = {};
            const folderIds = [];
            const fileIds = [];

            for (const s of shares) {
                if (s.itemType === 'folder') {
                    folderIds.push(s.itemId);
                    folderShareMap[s.itemId.toString()] = s;
                } else if (s.itemType === 'file') {
                    fileIds.push(s.itemId);
                    fileShareMap[s.itemId.toString()] = s;
                }
            }

            // 2. Fetch shared folders (isDeleted = 0)
            let folders = [];
            if (folderIds.length > 0) {
                const fResp = await MainDB.getmenual(
                    "tblcloud_folders",
                    new _Folder(),
                    [{ $match: { _id: { $in: folderIds }, isDeleted: 0 } }, { $sort: { isPinned: -1, name: 1 } }]
                );
                folders = fResp.ResultData || [];
            }

            // 3. Fetch shared files (isDeleted = 0)
            let files = [];
            if (fileIds.length > 0) {
                const fileResp = await MainDB.getmenual(
                    "tblcloud_files",
                    new _File(),
                    [{ $match: { _id: { $in: fileIds }, isDeleted: 0 } }, { $sort: { name: 1 } }]
                );
                files = fileResp.ResultData || [];
            }

            // 4. Gather unique owner IDs to populate owner information
            const allOwnerIds = [...new Set([
                ...folders.map(f => f.userId.toString()),
                ...files.map(f => f.userId.toString())
            ])].map(id => new ObjectId(id));

            let ownersMap = {};
            if (allOwnerIds.length > 0) {
                const ownersResp = await MainDB.getmenual(
                    "tblcloud_customerdetails",
                    new _CustomerDetails(),
                    [{ $match: { _id: { $in: allOwnerIds } } }]
                );
                if (ownersResp.ResultData) {
                    for (const o of ownersResp.ResultData) {
                        ownersMap[o._id.toString()] = {
                            name: o.name,
                            number: o.number,
                            email: o.email
                        };
                    }
                }
            }

            // 5. Augment folders with owner & share info
            const populatedFolders = folders.map(f => {
                const s = folderShareMap[f._id.toString()];
                const owner = ownersMap[f.userId?.toString()] || {};
                return {
                    ...f,
                    isShared: true,
                    shareId: s?._id,
                    sharedAt: s?.createdAt,
                    sharedBy: owner.name || owner.number || 'User',
                    canView: s?.canView !== false,
                    canDownload: s?.canDownload !== false,
                    canUpload: s?.canUpload === true,
                    owner
                };
            });

            // 6. Augment files with owner & share info
            const populatedFiles = files.map(f => {
                const s = fileShareMap[f._id.toString()];
                const owner = ownersMap[f.userId?.toString()] || {};
                return {
                    ...f,
                    isShared: true,
                    shareId: s?._id,
                    sharedAt: s?.createdAt,
                    sharedBy: owner.name || owner.number || 'User',
                    canView: s?.canView !== false,
                    canDownload: s?.canDownload !== false,
                    owner
                };
            });

            req.ResponseBody = {
                status: 200,
                message: "Shared items fetched",
                data: {
                    folders: populatedFolders,
                    files: populatedFiles
                }
            };
            next();
        } catch (error) {
            console.error("Failed to get shared items:", error);
            req.ResponseBody = { status: 500, message: "Failed to get shared items", err: error.message };
            next();
        }
    };

    /**
     * Get contents of a shared folder (drill-down view)
     */
    getSharedFolderContents = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { folderId } = req.query;

            if (!folderId) {
                req.ResponseBody = { status: 400, message: "Folder ID is required" };
                return next();
            }

            // 1. Fetch target folder
            const folderResp = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [{ $match: { _id: new ObjectId(folderId), isDeleted: 0 } }]
            );

            if (!folderResp.ResultData || folderResp.ResultData.length === 0) {
                req.ResponseBody = { status: 404, message: "Folder not found" };
                return next();
            }

            const currentFolder = folderResp.ResultData[0];

            // 2. Security Check: verify user is owner OR has share access
            const isOwner = currentFolder.userId.toString() === userid.toString();
            let folderPerms = { canView: true, canDownload: true, canUpload: false };

            if (!isOwner) {
                folderPerms = await this._getFolderSharePermissions(folderId, userid);
                if (!folderPerms || !folderPerms.hasAccess) {
                    req.ResponseBody = { status: 403, message: "You do not have permission to view this shared folder" };
                    return next();
                }
            } else {
                folderPerms = { canView: true, canDownload: true, canUpload: true };
            }

            // 3. Fetch subfolders inside this folder
            const subfoldersResp = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [
                    { $match: { parentFolderId: new ObjectId(folderId), isDeleted: 0 } },
                    { $sort: { isPinned: -1, name: 1 } }
                ]
            );

            // 4. Fetch files inside this folder
            const filesResp = await MainDB.getmenual(
                "tblcloud_files",
                new _File(),
                [
                    { $match: { parentFolderId: new ObjectId(folderId), isDeleted: 0 } },
                    { $sort: { name: 1 } }
                ]
            );

            // 5. Fetch owner details for display
            let owner = {};
            const ownerResp = await MainDB.getmenual(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{ $match: { _id: new ObjectId(currentFolder.userId) } }]
            );
            if (ownerResp.ResultData && ownerResp.ResultData.length > 0) {
                owner = {
                    name: ownerResp.ResultData[0].name,
                    number: ownerResp.ResultData[0].number,
                    email: ownerResp.ResultData[0].email
                };
            }

            // 6. Build breadcrumb chain for this shared folder
            let breadcrumbs = [];
            let curr = currentFolder;
            while (curr) {
                breadcrumbs.unshift({ _id: curr._id, name: curr.name });
                if (curr.parentFolderId) {
                    const pResp = await MainDB.getmenual(
                        "tblcloud_folders",
                        new _Folder(),
                        [{ $match: { _id: new ObjectId(curr.parentFolderId), isDeleted: 0 } }]
                    );
                    curr = (pResp.ResultData && pResp.ResultData.length > 0) ? pResp.ResultData[0] : null;
                } else {
                    break;
                }
            }

            const subfoldersWithPerms = (subfoldersResp.ResultData || []).map(f => ({
                ...f,
                isShared: true,
                canDownload: folderPerms.canDownload,
                canUpload: folderPerms.canUpload,
                canView: folderPerms.canView
            }));

            const filesWithPerms = (filesResp.ResultData || []).map(f => ({
                ...f,
                isShared: true,
                canDownload: folderPerms.canDownload,
                canView: folderPerms.canView
            }));

            req.ResponseBody = {
                status: 200,
                message: "Folder contents fetched",
                data: {
                    folder: {
                        ...currentFolder,
                        owner,
                        canDownload: folderPerms.canDownload,
                        canUpload: folderPerms.canUpload,
                        permissions: folderPerms
                    },
                    owner,
                    folders: subfoldersWithPerms,
                    files: filesWithPerms,
                    breadcrumbs
                }
            };
            next();
        } catch (error) {
            console.error("Failed to get shared folder contents:", error);
            req.ResponseBody = { status: 500, message: "Failed to get shared folder contents", err: error.message };
            next();
        }
    };

    /**
     * Get list of users an item is shared with (for the owner)
     */
    getItemShares = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const ownerId = req.headers.uid;
            const { itemId } = req.query;

            if (!itemId) {
                req.ResponseBody = { status: 400, message: "Item ID is required" };
                return next();
            }

            const sharesResp = await MainDB.getmenual(
                "tblcloud_shares",
                new _Share(),
                [{ $match: { itemId: new ObjectId(itemId), ownerId: new ObjectId(ownerId) } }]
            );

            const shares = sharesResp.ResultData || [];
            const recipientIds = shares.map(s => s.sharedWithUserId);

            let recipientsMap = {};
            if (recipientIds.length > 0) {
                const userResp = await MainDB.getmenual(
                    "tblcloud_customerdetails",
                    new _CustomerDetails(),
                    [{ $match: { _id: { $in: recipientIds } } }]
                );
                if (userResp.ResultData) {
                    for (const u of userResp.ResultData) {
                        recipientsMap[u._id.toString()] = {
                            name: u.name,
                            number: u.number,
                            email: u.email
                        };
                    }
                }
            }

            const data = shares.map(s => ({
                shareId: s._id,
                userId: s.sharedWithUserId,
                permission: s.permission || 'view',
                canView: s.canView !== false,
                canDownload: s.canDownload !== false,
                canUpload: s.canUpload === true,
                createdAt: s.createdAt,
                user: recipientsMap[s.sharedWithUserId.toString()] || {
                    name: 'User',
                    number: s.sharedWithNumber
                }
            }));

            req.ResponseBody = { status: 200, message: "Shares fetched", data };
            next();
        } catch (error) {
            console.error("Failed to get item shares:", error);
            req.ResponseBody = { status: 500, message: "Failed to get item shares", err: error.message };
            next();
        }
    };

    /**
     * Remove sharing access for a user
     */
    removeShare = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const currentUserId = req.headers.uid;
            const { shareId, itemId, targetUserId } = req.body;

            let query = {};
            if (shareId) {
                // Requester can be owner OR the sharedWith user (removing from shared with me)
                query = {
                    _id: new ObjectId(shareId),
                    $or: [
                        { ownerId: new ObjectId(currentUserId) },
                        { sharedWithUserId: new ObjectId(currentUserId) }
                    ]
                };
            } else if (itemId && targetUserId) {
                query = {
                    itemId: new ObjectId(itemId),
                    sharedWithUserId: new ObjectId(targetUserId),
                    ownerId: new ObjectId(currentUserId)
                };
            } else {
                req.ResponseBody = { status: 400, message: "Share ID or (item ID and target user ID) required" };
                return next();
            }

            const result = await MainDB.DeleteMany("tblcloud_shares", new _Share(), query);

            req.ResponseBody = { status: 200, message: "Share access removed successfully", data: result };
            next();
        } catch (error) {
            console.error("Failed to remove share:", error);
            req.ResponseBody = { status: 500, message: "Failed to remove share", err: error.message };
            next();
        }
    };

    /**
     * Update permissions for a shared user (view, download, upload)
     */
    updateSharePermissions = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const ownerId = req.headers.uid;
            const { shareId, canView, canDownload, canUpload } = req.body;

            if (!shareId) {
                req.ResponseBody = { status: 400, message: "Share ID is required" };
                return next();
            }

            const shareResp = await MainDB.getmenual(
                "tblcloud_shares",
                new _Share(),
                [{ $match: { _id: new ObjectId(shareId), ownerId: new ObjectId(ownerId) } }]
            );

            if (!shareResp.ResultData || shareResp.ResultData.length === 0) {
                req.ResponseBody = { status: 404, message: "Share not found or you don't own it" };
                return next();
            }

            const share = shareResp.ResultData[0];

            // If view is removed, revoke access completely
            if (canView === false) {
                await MainDB.DeleteMany("tblcloud_shares", new _Share(), { _id: new ObjectId(shareId) });
                req.ResponseBody = { status: 200, message: "Access removed successfully", accessRevoked: true };
                return next();
            }

            const updateData = {};
            if (canDownload !== undefined) updateData.canDownload = Boolean(canDownload);
            if (canUpload !== undefined && share.itemType === 'folder') {
                updateData.canUpload = Boolean(canUpload);
            }

            await MainDB.Update(
                "tblcloud_shares",
                new _Share(),
                [{ _id: new ObjectId(shareId) }, updateData]
            );

            req.ResponseBody = {
                status: 200,
                message: "Permissions updated successfully",
                data: {
                    shareId: share._id,
                    canView: true,
                    canDownload: updateData.canDownload !== undefined ? updateData.canDownload : (share.canDownload !== false),
                    canUpload: updateData.canUpload !== undefined ? updateData.canUpload : (share.canUpload === true)
                }
            };
            next();
        } catch (error) {
            console.error("Failed to update share permissions:", error);
            req.ResponseBody = { status: 500, message: "Failed to update permissions", err: error.message };
            next();
        }
    };
}

export default new ShareController();
