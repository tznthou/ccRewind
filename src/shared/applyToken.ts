/**
 * storage:apply 拒絕失效的預覽時丟的錯誤訊息。IPC 只把訊息文字帶到 renderer（Electron 會在前面加字），
 * 所以兩邊共用這一句來辨認，見 exclusionDialog.ts 的 isPreviewExpired
 */
export const PREVIEW_EXPIRED_MESSAGE = 'Apply token expired or invalid. Please preview again.'
