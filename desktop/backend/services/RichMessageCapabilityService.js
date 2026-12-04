const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const InboxSourceService = require('./InboxSourceService');
const IMAGE_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
const VIDEO_MIME_TYPES = Object.freeze(['video/mp4', 'video/quicktime', 'video/x-msvideo']);
const FILE_MIME_TYPES = Object.freeze([
  'application/pdf', 'text/plain', 'text/csv', 'application/json', 'application/xml',
  'text/html', 'text/markdown', 'application/zip', 'application/vnd.rar',
  'application/x-7z-compressed', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'audio/mpeg', 'audio/wav'
]);

class RichMessageCapabilityError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.name = 'RichMessageCapabilityError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class RichMessageCapabilityService {
  static getConfig() {
    return {
      enabled: process.env.RICH_MESSAGE_ENABLED !== 'false',
      maxBytes: Number(process.env.RICH_MESSAGE_MAX_BYTES) || DEFAULT_MAX_BYTES,
      adapters: {
        page_messenger: {
          image: process.env.RICH_MESSAGE_PAGE_IMAGE_ENABLED !== 'false',
          video: process.env.RICH_MESSAGE_PAGE_VIDEO_ENABLED !== 'false',
          file: process.env.RICH_MESSAGE_PAGE_FILE_ENABLED !== 'false'
        },
        personal_messenger: {
          image: process.env.RICH_MESSAGE_PERSONAL_IMAGE_ENABLED !== 'false',
          video: process.env.RICH_MESSAGE_PERSONAL_VIDEO_ENABLED !== 'false',
          file: process.env.RICH_MESSAGE_PERSONAL_FILE_ENABLED !== 'false'
        }
      }
    };
  }

  static getForThread(threadId, {
    database = require('../database/db'),
    getConnection = () => null,
    config = this.getConfig()
  } = {}) {
    const route = database.prepare(
      "SELECT t.id AS thread_id, t.account_id, COALESCE(t.source_id, 'personal:' || t.account_id) AS source_id, " +
      "COALESCE(s.source_type, 'personal_messenger') AS source_type, " +
      "CASE WHEN s.source_type = 'page_messenger' THEN s.external_id ELSE NULL END AS page_id, " +
      "COALESCE(s.status, 'ACTIVE') AS source_status, COALESCE(a.status, 'ACTIVE') AS account_status " +
      'FROM threads t LEFT JOIN inbox_sources s ON s.id = t.source_id ' +
      'LEFT JOIN accounts a ON a.id = t.account_id WHERE t.id = ?'
    ).get(threadId);

    if (!route) {
      throw new RichMessageCapabilityError('THREAD_NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
    }

    const connection = getConnection(route.account_id);
    const connected = Boolean(connection && connection.readyState === 1);
    const featureReady = config.enabled !== false;
    let textEnabled;
    let disabledReason = null;
    let disabledCode = null;
    if (route.source_type === 'page_messenger') {
      // Thread Page gửi bằng Page Access Token qua Graph API — KHÔNG phụ
      // thuộc Chrome/extension hay trạng thái account. Chỉ cần source ACTIVE
      // và có token thật (kho chuẩn hoặc page_graph_tokens); thiếu token mới
      // là lỗi token thật (báo lỗi 2026-10-10: account DISCONNECTED làm banner
      // đổ nhầm "chưa có Page Access Token" dù page vẫn còn token).
      const token = InboxSourceService.getDecryptedToken(route.source_id, database);
      textEnabled = featureReady && route.source_status === 'ACTIVE' && Boolean(token);
      if (!featureReady) {
        disabledCode = 'FEATURE_DISABLED';
        disabledReason = 'Tính năng gửi rich-message đang tắt.';
      } else if (route.source_status === 'TOKEN_EXPIRED') {
        disabledCode = 'TOKEN_EXPIRED';
        disabledReason = 'Token của Fanpage đã hết hạn. Bấm "Lấy lại token" để kết nối lại.';
      } else if (route.source_status !== 'ACTIVE') {
        disabledCode = 'SOURCE_INACTIVE';
        disabledReason = 'Fanpage đang bị ngắt kết nối.';
      } else if (!token) {
        disabledCode = 'NO_PAGE_TOKEN';
        disabledReason = 'Page chưa có Page Access Token. Bấm "Lấy lại token" để kết nối.';
      }
    } else {
      const sourceReady = route.source_status === 'ACTIVE' && route.account_status === 'ACTIVE';
      textEnabled = featureReady && sourceReady && connected;
      if (!featureReady) {
        disabledCode = 'FEATURE_DISABLED';
        disabledReason = 'Tính năng gửi rich-message đang tắt.';
      } else if (!sourceReady) {
        disabledCode = 'SOURCE_INACTIVE';
        disabledReason = 'Nguồn gửi chưa ở trạng thái hoạt động.';
      } else if (!connected) {
        disabledCode = 'EXTENSION_OFFLINE';
        disabledReason = 'Extension của nguồn gửi chưa kết nối.';
      }
    }
    const adapter = config.adapters?.[route.source_type] || {};
    const imageEnabled = textEnabled && adapter.image === true;
    const videoEnabled = textEnabled && adapter.video === true;
    const fileEnabled = textEnabled && adapter.file === true;

    return {
      thread_id: route.thread_id,
      account_id: route.account_id,
      source_id: route.source_id,
      source_type: route.source_type,
      source_status: route.source_status,
      page_id: route.page_id,
      connected,
      contract_version: 2,
      adapter_version: 'rich-message-v1',
      text: { enabled: textEnabled },
      emoji: { enabled: textEnabled, quick_like: '👍' },
      image: {
        enabled: imageEnabled,
        mime_types: imageEnabled ? [...IMAGE_MIME_TYPES] : [],
        max_bytes: Number(config.maxBytes) || DEFAULT_MAX_BYTES
      },
      video: {
        enabled: videoEnabled,
        mime_types: videoEnabled ? [...VIDEO_MIME_TYPES] : [],
        max_bytes: Number(config.maxBytes) || DEFAULT_MAX_BYTES
      },
      file: {
        enabled: fileEnabled,
        mime_types: fileEnabled ? [...FILE_MIME_TYPES] : [],
        max_bytes: Number(config.maxBytes) || DEFAULT_MAX_BYTES
      },
      disabled_code: disabledCode,
      disabled_reason: disabledReason
    };
  }

  static allowedMimeTypes(capability) {
    return [
      ...(capability?.image?.enabled ? capability.image.mime_types : []),
      ...(capability?.video?.enabled ? capability.video.mime_types : []),
      ...(capability?.file?.enabled ? capability.file.mime_types : [])
    ];
  }
}

RichMessageCapabilityService.Error = RichMessageCapabilityError;
RichMessageCapabilityService.DEFAULT_MAX_BYTES = DEFAULT_MAX_BYTES;
RichMessageCapabilityService.IMAGE_MIME_TYPES = IMAGE_MIME_TYPES;
RichMessageCapabilityService.VIDEO_MIME_TYPES = VIDEO_MIME_TYPES;
RichMessageCapabilityService.FILE_MIME_TYPES = FILE_MIME_TYPES;
module.exports = RichMessageCapabilityService;
