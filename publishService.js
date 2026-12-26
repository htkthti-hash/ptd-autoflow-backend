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
const TIKTOK_ACCESS_TOKEN = process.env.TIKTOK_ACCESS_TOKEN;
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
  if (
