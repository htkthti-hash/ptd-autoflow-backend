/**
 * publishService.js
 * Module tự động tải video .mp4 từ Google Drive, đăng Facebook Reels (Meta Graph API v27.0),
 * đẩy video nháp vào TikTok Inbox (Content Posting API v2 - FILE_UPLOAD),
 * xử lý lỗi độc lập từng kênh và gửi thông báo về Telegram.
 *
 * Cài đặt dependency:
 *   npm install axios
 *
 * Biến môi trường cần cấu hình (.env / Render Environment Variables):
 *   META_GRAPH_VERSION=v27.0
 *   FB_PAGE_ID=your_page_id
 *   FB_PAGE_ACCESS_TOKEN=your_long_lived_page_access_token
 *   TIKTOK_ACCESS_TOKEN=your_tiktok_user_access_token   // scope: video.upload
 *   GOOGLE_DRIVE_API_KEY=your_api_key_optional           // dùng nếu file chỉ share link hoặc qua API key
 *   TELEGRAM_BOT_TOKEN=your_bot_token
 *   TELEGRAM_CHAT_ID=your_chat_id
 *   PUBLISH_WEBHOOK_SECRET=your_random_secret            // bảo vệ endpoint webhook từ Google Sheets
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');

const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
const FB_PAGE_ID = process.env.FB_PAGE_ID;
const FB_PAGE_ACCESS_TOKEN = process.env.FB_PAGE_ACCESS_TOKEN;
const TIKTOK_CLIENT_KEY = process.env.TIKTOK_CLIENT_KEY || '';
const TIKTOK_CLIENT_SECRET = process.env.TIKTOK_CLIENT_SECRET || '';
let cachedTikTokAccessToken = process.env.TIKTOK_ACCESS_TOKEN || '';
let cachedTikTokRefreshToken = process.env.TIKTOK_REFRESH_TOKEN || '';
const TIKTOK_PUBLISH_MODE = String(process.env.TIKTOK_PUBLISH_MODE || 'inbox').trim().toLowerCase(); // 'inbox' hoặc 'direct'
const TIKTOK_PRIVACY_LEVEL = String(process.env.TIKTOK_PRIVACY_LEVEL || 'SELF_ONLY').trim().toUpperCase(); // 'SELF_ONLY' khi chưa duyệt, 'PUBLIC_TO_EVERYONE' sau khi duyệt

async function refreshTikTokAccessToken() {
  if (!TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET || !cachedTikTokRefreshToken) {
    throw new Error('Không thể tự gia hạn TikTok token (thiếu TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET / TIKTOK_REFRESH_TOKEN).');
  }
  const form = new URLSearchParams({
    client_key: TIKTOK_CLIENT_KEY,
    client_secret: TIKTOK_CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: cachedTikTokRefreshToken,
  });
  const res = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', form.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 30000,
  });
  const data = res.data || {};
  if (!data.access_token) {
    throw new Error(`Làm mới TikTok token thất bại: ${JSON.stringify(data).slice(0, 200)}`);
  }
  cachedTikTokAccessToken = data.access_token;
  if (data.refresh_token) cachedTikTokRefreshToken = data.refresh_token;
  console.log('[TIKTOK] Đã tự làm mới access_token thành công.');
  return cachedTikTokAccessToken;
}
const GOOGLE_DRIVE_API_KEY = process.env.GOOGLE_DRIVE_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

// Chống đăng trùng trong cùng tiến trình (nên kết hợp đổi trạng thái "Đang đăng" trên Google Sheets)
const inFlightJobs = new Set();

/**
 * Tách Google Drive file ID từ URL đầy đủ hoặc trả về nguyên chuỗi nếu đã là ID.
 */
function extractDriveFileId(input) {
  if (!input) return '';
  const trimmed = String(input).trim();
  const patterns = [
    /\/file\/d\/([a-zA-Z0-9_-]+)/,
    /[?&]id=([a-zA-Z0-9_-]+)/,
    /\/uc\?.*id=([a-zA-Z0-9_-]+)/,
  ];
  for (const re of patterns) {
    const m = trimmed.match(re);
    if (m && m[1]) return m[1];
  }
  return trimmed;
}

/**
 * Đọc thông báo lỗi gọn, dễ hiểu từ phản hồi axios.
 */
function formatAxiosError(err) {
  if (err?.response?.data) {
    const data = err.response.data;
    if (typeof data === 'string') return data.slice(0, 300);
    if (data.error?.message) return `${data.error.message} (code ${data.error.code ?? 'n/a'})`;
    if (data.error?.code) return `${data.error.code}: ${data.error.message || ''}`.trim();
    return JSON.stringify(data).slice(0, 300);
  }
  return err?.message || String(err);
}

/**
 * Tải video .mp4 từ Google Drive về thư mục tạm.
 * Hỗ trợ file share công khai ("Anyone with the link") hoặc dùng GOOGLE_DRIVE_API_KEY.
 */
async function downloadFromGoogleDrive(fileIdOrUrl, destPath) {
  const fileId = extractDriveFileId(fileIdOrUrl);
  if (!fileId) {
    throw new Error('Thiếu Google Drive fileId hoặc URL.');
  }

  const downloadUrl = GOOGLE_DRIVE_API_KEY
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(GOOGLE_DRIVE_API_KEY)}`
    : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`;

  const response = await axios({
    method: 'GET',
    url: downloadUrl,
    responseType: 'stream',
    maxRedirects: 10,
    timeout: 120000,
    headers: {
      'User-Agent': 'OmniAlert-Hub-Publisher/1.0',
    },
  });

  // Kiểm tra nếu Google trả trang HTML cảnh báo/đăng nhập thay vì file video
  const contentType = String(response.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('text/html')) {
    response.data.destroy();
    throw new Error(
      'Google Drive trả về trang HTML thay vì file .mp4. Hãy kiểm tra file đã bật "Bất kỳ ai có đường liên kết đều xem được" hoặc cấu hình GOOGLE_DRIVE_API_KEY.'
    );
  }

  await new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);
    response.data.pipe(writer);
    writer.on('finish', resolve);
    writer.on('error', reject);
    response.data.on('error', reject);
  });

  const stats = fs.statSync(destPath);
  if (!stats.size || stats.size < 1024) {
    throw new Error(`File tải về quá nhỏ hoặc rỗng (${stats.size} bytes).`);
  }

  return { fileId, filePath: destPath, fileSize: stats.size };
}

/**
 * Đăng video lên Facebook Fanpage Reels (Meta Graph API v27.0) theo đúng 3 bước:
 *   1. start   -> lấy video_id & upload_url
 *   2. upload  -> đẩy binary .mp4 lên rupload.facebook.com
 *   3. finish  -> xuất bản (PUBLISHED hoặc SCHEDULED)
 * Tùy chọn tự thêm bình luận đầu tiên (pinnedComment).
 */
async function uploadFacebookReel({
  filePath,
  fileSize,
  caption = '',
  pinnedComment = '',
  scheduledPublishTime = null, // Unix timestamp (giây), từ +10 phút đến +75 ngày
  pageId = FB_PAGE_ID,
  pageAccessToken = FB_PAGE_ACCESS_TOKEN,
}) {
  if (!pageId || !pageAccessToken) {
    throw new Error('Thiếu FB_PAGE_ID hoặc FB_PAGE_ACCESS_TOKEN.');
  }

  const baseEndpoint = `https://graph.facebook.com/${META_GRAPH_VERSION}/${pageId}/video_reels`;

  // Bước 1: Khởi tạo phiên upload
  const startRes = await axios.post(
    baseEndpoint,
    {
      upload_phase: 'start',
      access_token: pageAccessToken,
    },
    { timeout: 30000 }
  );

  const { video_id: videoId, upload_url: uploadUrl } = startRes.data || {};
  if (!videoId || !uploadUrl) {
    throw new Error(`Không nhận được video_id/upload_url từ Meta: ${JSON.stringify(startRes.data)}`);
  }

  // Bước 2: Upload binary file lên rupload.facebook.com (gửi Buffer để đủ Content-Length + X-Entity-Length)
  const fileBuffer = fs.readFileSync(filePath);
  await axios.post(uploadUrl, fileBuffer, {
    headers: {
      Authorization: `OAuth ${pageAccessToken}`,
      offset: '0',
      file_size: String(fileSize),
      'Content-Length': String(fileSize),
      'X-Entity-Length': String(fileSize),
      'Content-Type': 'application/octet-stream',
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 180000,
  });

  // Bước 3: Xuất bản Reel
  const finishPayload = {
    access_token: pageAccessToken,
    video_id: videoId,
    upload_phase: 'finish',
    description: caption,
    video_state: scheduledPublishTime ? 'SCHEDULED' : 'PUBLISHED',
  };
  if (scheduledPublishTime) {
    finishPayload.scheduled_publish_time = Number(scheduledPublishTime);
  }

  const finishRes = await axios.post(baseEndpoint, finishPayload, { timeout: 60000 });
  if (!finishRes.data?.success) {
    throw new Error(`Meta finish trả về chưa thành công: ${JSON.stringify(finishRes.data)}`);
  }

  // Tùy chọn: Tự đăng bình luận đầu tiên sau khi Reel được xuất bản
  let commentId = null;
  let commentError = null;
  if (pinnedComment && !scheduledPublishTime) {
    try {
      const commentRes = await axios.post(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${videoId}/comments`,
        {
          message: pinnedComment,
          access_token: pageAccessToken,
        },
        { timeout: 30000 }
      );
      commentId = commentRes.data?.id || null;
    } catch (cErr) {
      commentError = formatAxiosError(cErr);
    }
  }

  return {
    ok: true,
    videoId,
    postUrl: `https://www.facebook.com/reel/${videoId}`,
    state: finishPayload.video_state,
    commentId,
    commentError,
  };
}

/**
 * Đẩy video nháp vào Hộp thư TikTok (Content Posting API v2 - FILE_UPLOAD).
 * Scope bắt buộc: video.upload
 * Lưu ý:
 *   - Với video <= 64 MB (như Full HD 1080x1920 dưới ~7 MB), gửi 1 chunk duy nhất.
 *   - Giới hạn TikTok: tối đa 5 bản nháp chờ xử lý trong 24 giờ và 6 request/phút/token.
 */
async function uploadTikTokInboxDraft({
  filePath,
  fileSize,
  accessToken = cachedTikTokAccessToken,
  checkStatus = true,
  _retried = false,
}) {
  if (!accessToken) {
    if (!_retried && cachedTikTokRefreshToken && TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET) {
      const fresh = await refreshTikTokAccessToken();
      return uploadTikTokInboxDraft({ filePath, fileSize, accessToken: fresh, checkStatus, _retried: true });
    }
    throw new Error('Thiếu TIKTOK_ACCESS_TOKEN.');
  }

  const MAX_SINGLE_CHUNK = 64 * 1024 * 1024; // 64 MB
  const chunkSize = fileSize <= MAX_SINGLE_CHUNK ? fileSize : 10 * 1024 * 1024;
  const totalChunkCount = Math.ceil(fileSize / chunkSize);

  // Bước 1: Khởi tạo upload vào Inbox (bản nháp) — tự gia hạn nếu token hết hạn
  let initRes;
  try {
    initRes = await axios.post(
      'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/',
      {
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: fileSize,
          chunk_size: chunkSize,
          total_chunk_count: totalChunkCount,
        },
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        timeout: 30000,
      }
    );
  } catch (err) {
    const code = err?.response?.data?.error?.code;
    const status = err?.response?.status;
    if (!_retried && (status === 401 || code === 'access_token_invalid') && cachedTikTokRefreshToken) {
      const fresh = await refreshTikTokAccessToken();
      return uploadTikTokInboxDraft({ filePath, fileSize, accessToken: fresh, checkStatus, _retried: true });
    }
    throw err;
  }

  const initError = initRes.data?.error;
  if (initError && initError.code && initError.code !== 'ok') {
    if (!_retried && initError.code === 'access_token_invalid' && cachedTikTokRefreshToken) {
      const fresh = await refreshTikTokAccessToken();
      return uploadTikTokInboxDraft({ filePath, fileSize, accessToken: fresh, checkStatus, _retried: true });
    }
    throw new Error(`TikTok init lỗi [${initError.code}]: ${initError.message || ''}`.trim());
  }

  const { publish_id: publishId, upload_url: uploadUrl } = initRes.data?.data || {};
  if (!publishId || !uploadUrl) {
    throw new Error(`Không nhận được publish_id/upload_url từ TikTok: ${JSON.stringify(initRes.data)}`);
  }

  // Bước 2: Upload file binary bằng PUT theo từng chunk
  const fd = fs.openSync(filePath, 'r');
  try {
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, fileSize) - 1;
      const len = end - start + 1;

      const buffer = Buffer.alloc(len);
      fs.readSync(fd, buffer, 0, len, start);

      await axios.put(uploadUrl, buffer, {
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(len),
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: 180000,
      });
    }
  } finally {
    fs.closeSync(fd);
  }

  // Bước 3 (tùy chọn): Kiểm tra trạng thái xử lý ngay sau khi upload
  let status = 'PROCESSING_UPLOAD';
  let statusError = null;
  if (checkStatus) {
    try {
      const statusRes = await axios.post(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        { publish_id: publishId },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          timeout: 30000,
        }
      );
      status = statusRes.data?.data?.status || status;
      if (statusRes.data?.data?.fail_reason) {
        statusError = statusRes.data.data.fail_reason;
      }
    } catch (sErr) {
      statusError = formatAxiosError(sErr);
    }
  }

  return {
    ok: true,
    publishId,
    status,
    statusError,
    note: 'Đã đẩy vào Hộp thư TikTok — mở app TikTok để gắn caption và bấm Đăng.',
  };
}

/**
 * Tự động đăng thẳng video lên TikTok (Content Posting API v2 - Direct Post / FILE_UPLOAD).
 * Scope bắt buộc: video.publish
 * Lưu ý:
 *   - Chưa qua Audit / đang dùng Sandbox: BẮT BUỘC privacyLevel = 'SELF_ONLY'.
 *   - Sau khi TikTok duyệt Production: đặt TIKTOK_PRIVACY_LEVEL=PUBLIC_TO_EVERYONE trên Render.
 */
async function uploadTikTokDirectPost({
  filePath,
  fileSize,
  caption = '',
  privacyLevel = TIKTOK_PRIVACY_LEVEL,
  accessToken = cachedTikTokAccessToken,
  checkStatus = true,
  _retried = false,
}) {
  if (!accessToken) {
    if (!_retried && cachedTikTokRefreshToken && TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET) {
      const fresh = await refreshTikTokAccessToken();
      return uploadTikTokDirectPost({ filePath, fileSize, caption, privacyLevel, accessToken: fresh, checkStatus, _retried: true });
    }
    throw new Error('Thiếu TIKTOK_ACCESS_TOKEN.');
  }

  const MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
  const chunkSize = fileSize <= MAX_SINGLE_CHUNK ? fileSize : 10 * 1024 * 1024;
  const totalChunkCount = Math.ceil(fileSize / chunkSize);
  const safeTitle = String(caption || '').trim().slice(0, 2200);

  let initRes;
  try {
    initRes = await axios.post(
      'https://open.tiktokapis.com/v2/post/publish/video/init/',
      {
        post_info: {
          title: safeTitle,
          privacy_level: privacyLevel || 'SELF_ONLY',
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: fileSize,
          chunk_size: chunkSize,
          total_chunk_count: totalChunkCount,
        },
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        timeout: 30000,
      }
    );
  } catch (err) {
    const code = err?.response?.data?.error?.code;
    const status = err?.response?.status;
    if (!_retried && (status === 401 || code === 'access_token_invalid') && cachedTikTokRefreshToken) {
      const fresh = await refreshTikTokAccessToken();
      return uploadTikTokDirectPost({ filePath, fileSize, caption, privacyLevel, accessToken: fresh, checkStatus, _retried: true });
    }
    throw err;
  }

  const initError = initRes.data?.error;
  if (initError && initError.code && initError.code !== 'ok') {
    if (!_retried && initError.code === 'access_token_invalid' && cachedTikTokRefreshToken) {
      const fresh = await refreshTikTokAccessToken();
      return uploadTikTokDirectPost({ filePath, fileSize, caption, privacyLevel, accessToken: fresh, checkStatus, _retried: true });
    }
    throw new Error(`TikTok direct init lỗi [${initError.code}]: ${initError.message || ''}`.trim());
  }

  const { publish_id: publishId, upload_url: uploadUrl } = initRes.data?.data || {};
  if (!publishId || !uploadUrl) {
    throw new Error(`Không nhận được publish_id/upload_url từ TikTok: ${JSON.stringify(initRes.data)}`);
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, fileSize) - 1;
      const len = end - start + 1;
      const buffer = Buffer.alloc(len);
      fs.readSync(fd, buffer, 0, len, start);
      await axios.put(uploadUrl, buffer, {
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(len),
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: 180000,
      });
    }
  } finally {
    fs.closeSync(fd);
  }

  let status = 'PROCESSING_UPLOAD';
  let statusError = null;
  if (checkStatus) {
    try {
      const statusRes = await axios.post(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        { publish_id: publishId },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          timeout: 30000,
        }
      );
      status = statusRes.data?.data?.status || status;
      if (statusRes.data?.data?.fail_reason) {
        statusError = statusRes.data.data.fail_reason;
      }
    } catch (sErr) {
      statusError = formatAxiosError(sErr);
    }
  }

  return {
    ok: true,
    mode: 'direct',
    privacyLevel: privacyLevel || 'SELF_ONLY',
    publishId,
    status,
    statusError,
    note: `Đã đăng thẳng lên TikTok (${privacyLevel || 'SELF_ONLY'}).`,
  };
}

/**
 * Gửi thông báo kết quả về Telegram Bot.
 */
async function sendTelegramNotification(text, botToken = TELEGRAM_BOT_TOKEN, chatId = TELEGRAM_CHAT_ID) {
  if (!botToken || !chatId) {
    console.warn('[Telegram] Thiếu TELEGRAM_BOT_TOKEN hoặc TELEGRAM_CHAT_ID, bỏ qua thông báo.');
    return { sent: false };
  }
  await axios.post(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
    {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    },
    { timeout: 15000 }
  );
  return { sent: true };
}

/**
 * Hàm điều phối chính: tải video từ Google Drive -> đẩy độc lập FB Reels & TikTok Inbox ->
 * báo Telegram -> xóa file tạm.
 *
 * @param {object} job
 * @param {string} job.jobId            Mã dòng/bài từ Google Sheets (dùng chống đăng trùng)
 * @param {string} job.title            Tiêu đề bài viết / video
 * @param {string} job.driveFileId      File ID hoặc URL chia sẻ Google Drive
 * @param {string} [job.fbCaption]      Caption đăng Facebook Reels
 * @param {string} [job.pinnedComment]  Bình luận đầu tiên trên Facebook
 * @param {string} [job.tiktokCaption]  Gợi ý caption TikTok (gửi kèm Telegram để copy nhanh)
 * @param {number} [job.scheduledPublishTime] Unix timestamp (giây) nếu hẹn giờ FB
 * @param {object} [job.channels]       { facebook: true, tiktok: true }
 */
async function publishApprovedVideo(job) {
  const {
    jobId,
    title = 'Video không tiêu đề',
    driveFileId,
    fbCaption = '',
    pinnedComment = '',
    tiktokCaption = '',
    scheduledPublishTime = null,
    channels = { facebook: true, tiktok: true },
  } = job || {};

  const lockKey = jobId || driveFileId;
  if (!lockKey) {
    throw new Error('Cần truyền jobId hoặc driveFileId.');
  }
  if (inFlightJobs.has(lockKey)) {
    return {
      ok: false,
      skipped: true,
      reason: `Job ${lockKey} đang được xử lý, bỏ qua để tránh đăng trùng.`,
    };
  }

  inFlightJobs.add(lockKey);
  const tempPath = path.join(os.tmpdir(), `omnialert_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`);

  const result = {
    jobId: lockKey,
    title,
    drive: null,
    facebook: { attempted: Boolean(channels.facebook), ok: false },
    tiktok: { attempted: Boolean(channels.tiktok), ok: false },
  };

  try {
    // 1. Tải video từ Google Drive về file tạm
    const downloaded = await downloadFromGoogleDrive(driveFileId, tempPath);
    result.drive = {
      fileId: downloaded.fileId,
      fileSizeMB: Number((downloaded.fileSize / (1024 * 1024)).toFixed(2)),
    };

    // 2. Đăng song song nhưng độc lập lỗi từng kênh (Facebook lỗi không kéo sập TikTok)
    const tasks = [];

    if (channels.facebook) {
      tasks.push(
        uploadFacebookReel({
          filePath: downloaded.filePath,
          fileSize: downloaded.fileSize,
          caption: fbCaption,
          pinnedComment,
          scheduledPublishTime,
        })
          .then((fbRes) => {
            result.facebook = { attempted: true, ...fbRes };
          })
          .catch((fbErr) => {
            result.facebook = {
              attempted: true,
              ok: false,
              error: formatAxiosError(fbErr),
            };
          })
      );
    }

    if (channels.tiktok) {
      const ttTask = TIKTOK_PUBLISH_MODE === 'direct'
        ? uploadTikTokDirectPost({
            filePath: downloaded.filePath,
            fileSize: downloaded.fileSize,
            caption: tiktokCaption || fbCaption || title,
            privacyLevel: TIKTOK_PRIVACY_LEVEL,
          })
        : uploadTikTokInboxDraft({
            filePath: downloaded.filePath,
            fileSize: downloaded.fileSize,
          });
      tasks.push(
        ttTask
          .then((ttRes) => {
            result.tiktok = { attempted: true, ...ttRes };
          })
          .catch((ttErr) => {
            result.tiktok = {
              attempted: true,
              ok: false,
              error: formatAxiosError(ttErr),
            };
          })
      );
    }

    await Promise.all(tasks);

    // 3. Tạo nội dung báo cáo Telegram
    const lines = [
      `📢 Kết quả đăng bài: ${title}`,
      `🗂 Mã bài: ${lockKey} | Dung lượng: ${result.drive.fileSizeMB} MB`,
      '',
    ];

    if (result.facebook.attempted) {
      if (result.facebook.ok) {
        lines.push(`✅ Facebook Reels (${result.facebook.state}): ${result.facebook.postUrl}`);
        if (result.facebook.commentId) {
          lines.push(`   ↳ Đã đăng bình luận đầu tiên (ID: ${result.facebook.commentId})`);
        } else if (result.facebook.commentError) {
          lines.push(`   ↳ Lưu ý: bình luận đầu tiên lỗi (${result.facebook.commentError})`);
        }
      } else {
        lines.push(`❌ Facebook Reels lỗi: ${result.facebook.error}`);
      }
    }

    if (result.tiktok.attempted) {
      if (result.tiktok.ok) {
        const ttLabel = result.tiktok.mode === 'direct'
          ? `TikTok Direct Post (${result.tiktok.privacyLevel})`
          : 'TikTok Inbox Draft: Đã đẩy vào Hộp thư';
        lines.push(`✅ ${ttLabel} (${result.tiktok.status})`);
        lines.push(`   ↳ publish_id: ${result.tiktok.publishId}`);
        if (result.tiktok.statusError) {
          lines.push(`   ↳ Lưu ý kiểm tra trạng thái: ${result.tiktok.statusError}`);
        }
        if (tiktokCaption) {
          lines.push(`   ↳ Caption TikTok gợi ý:\n${tiktokCaption}`);
        }
      } else {
        lines.push(`❌ TikTok lỗi: ${result.tiktok.error}`);
      }
    }

    try {
      await sendTelegramNotification(lines.join('\n'));
    } catch (tgErr) {
      console.error('[Telegram] Gửi thông báo thất bại:', formatAxiosError(tgErr));
    }

    return result;
  } catch (driveErr) {
    const errMsg = formatAxiosError(driveErr);
    result.error = errMsg;
    try {
      await sendTelegramNotification(
        `❌ Lỗi tải video từ Google Drive\nTiêu đề: ${title}\nMã bài: ${lockKey}\nChi tiết: ${errMsg}`
      );
    } catch (tgErr) {
      console.error('[Telegram] Gửi thông báo lỗi thất bại:', formatAxiosError(tgErr));
    }
    return result;
  } finally {
    inFlightJobs.delete(lockKey);
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch (_) {
        // Bỏ qua lỗi xóa file tạm
      }
    }
  }
}

module.exports = {
  extractDriveFileId,
  downloadFromGoogleDrive,
  uploadFacebookReel,
  uploadTikTokInboxDraft,
  uploadTikTokDirectPost,
  sendTelegramNotification,
  publishApprovedVideo,
};