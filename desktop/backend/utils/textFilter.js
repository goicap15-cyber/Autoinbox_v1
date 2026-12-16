// AutoChatbot - Text Filter Utility for Backend & Script Cleanup
const { isKnownPageSystemNotice } = require('./pageSystemNotice');

// Messenger renders relative timestamps as standalone DOM nodes beside real
// bubbles. They are metadata (for example relative minute labels), never message content.
const RELATIVE_TIME_METADATA_RE = /^(?:\d+\s*(?:gi\u00e2y|ph\u00fat|gi\u1edd|ng\u00e0y|tu\u1ea7n|th\u00e1ng|n\u0103m|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mos?|months?|yrs?|years?)(?:\s*(?:tr\u01b0\u1edbc|ago))?|\d{1,3}\s*(?:m|min|mins|minutes?|ph\u00fat|h|hr|hrs|hours?|gi\u1edd)\s+\d{1,2}\s*(?:s|sec|secs|seconds?|gi\u00e2y))$/iu;


// Số điện thoại di động VN dạng số trơn (0/84/+84 + 9 số, đầu số đang hoạt
// động). Khách hay gửi SĐT dưới dạng đúng các con số - pattern junk số dài
// phía dưới KHÔNG được nuốt các giá trị này, nếu không tin nhắn biến mất khỏi
// CRM ngay từ lúc sync và pipeline bắt SĐT (spec 035) không bao giờ thấy.
// Đầu số tham chiếu registry trong src/server/utils/vietnamPhone.js
// (032-039, 052/055/056/058/059, 070, 076-079, 081-089, 090-094, 096-099).
const VN_MOBILE_RE = /^(?:\+?84|0)(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-46-9]|95)\d{7}$/;
function isBareVietnamMobileText(text) {
  const trimmed = String(text || '').trim();
  if (!/^[+\d][\d\s.\-()]{8,19}$/.test(trimmed)) return false;
  return VN_MOBILE_RE.test(trimmed.replace(/[\s.\-()]/g, ''));
}

const SYSTEM_PATTERNS = [
  // E2EE & Security Notices
  /Tin nhắn và cuộc gọi (?:đang )?được bảo mật/i,
  /bảo mật bằng tính năng mã hóa/i,
  /bảo mật đầu cuối/i,
  // Notice E2EE thật trong tab hội thoại Messenger tiếng Anh - filter cũ chỉ
  // có bản VN và mẫu "Personal chats..." (sai chữ) nên notice bị bắt nhầm
  // thành tin của khách mỗi lần initial sweep mở thread (reproduce 2026-10-07).
  /^Messages and calls are secured with end-to-end encryption\.?$/i,
  /^Messages and calls are end-to-end encrypted\.?$/i,
  /^This chat is now (?:secured with )?end-to-end encrypt(?:ed|ion)\.?$/i,
  /^Bạn đang phản hồi bình luận của người dùng về bài viết trên\b/i,
  /^You are replying to a user(?:'s)? comment on a post on\b/i,
  /^[^\n]{1,80}\s+đã trả lời một quảng cáo\.?$/i,
  /^[^\n]{1,80}\s+replied to an ad\.?$/i,
  /^Tác nhân AI sẽ phản hồi\.?$/i,
  // Nhãn phân cách thời gian dạng tắt khi Messenger UI tiếng Anh ("9w",
  // "2d", "5h", "3m", "9 secs"...) - separator/call duration, không phải tin nhắn
  // (reproduce 2026-10-07: "9w" thành bubble rác trong hội thoại).
  /^\d{1,2}\s?(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y)$/i,

  // Footer, Privacy & Links
  /^Tìm hiểu thêm$/i,
  /^Xem thêm$/i,
  /^Quyền riêng tư/i,
  /^Cookie$/i,
  /^Facebook$/i,
  /^Messenger$/i,
  /^Meta$/i,
  /^Trang chủ$/i,
  /^Khôi phục ngay$/i,
  /^Khôi phục tin nhắn$/i,
  /^Restore now$/i,
  /^Restore messages$/i,
  /^Personal chats are secured with end-to-end encryption/i,
  // Bubble nhãn trợ năng trần (không có payload sau colon) - DOM thỉnh thoảng
  // nhả nguyên nhãn "Enter, Message sent 15:15 by Khang" thành một row riêng,
  // tin thật luôn đến bằng row của chính nó (reproduce 15:15).
  /^Enter,\s*Message sent \d{1,2}:\d{2}\s+by\s+.+$/i,
  // Biến thể nhãn trợ năng không có "by <tên>" ("Enter, Message sent Tuesday
  // 3:09", "Enter, Message sent 15:15") - không bao giờ là tin người dùng.
  /^Enter,\s*Message sent\b/i,
  /^Thiếu lịch sử chat/i,
  /^Thiếu tin nhắn\.?$/i,
  /^Không khôi phục được tin nhắn\.?$/i,
  /^(?:Enter,\s*|Nhập,\s*)?Messages?\s+(?:not\s+restored|are\s+missing|is\s+missing|unavailable|cannot\s+be\s+displayed)\.?$/iu,
  /^(?:Enter,\s*|Nhập,\s*)?(?:This\s+message\s+(?:was\s+not\s+restored|is\s+unavailable|cannot\s+be\s+displayed)|Couldn['’]t\s+restore\s+messages?|Unable\s+to\s+restore\s+messages?|Missing\s+messages?|Missing\s+chat\s+history|Some\s+messages\s+are\s+missing|Waiting\s+for\s+this\s+message(?:\.\s*This\s+may\s+take\s+a\s+while)?)\.?$/iu,
  /^Learn\s+more\.?$/i,
  /^Bạn đã tạo nhóm này/i,
  /^Chỉ những người tham gia/i,
  /^Bản quyền Meta/i,
  /^Thêm tin nhắn được cá nhân h(?:óa|oá)\.?$/i,
  /^(?:Chưa có tin nhắn|ChÃ†Â°a cÃƒÂ° tin nhÃ¡ÂºÂ¯n|No messages?)$/i,

  // Right sidebar & header UI elements
  /^(?:Trang cá nhân|View profile)$/i,
  /^(?:Tắt thông báo|Mute notifications)$/i,
  /^(?:Tìm kiếm|Search)$/i,
  /^(?:Thông tin về đoạn chat|Conversation information|Chat info|Chi tiết cuộc trò chuyện)$/i,
  /^(?:Tùy chỉnh đoạn chat|Customize chat)$/i,
  /^(?:File phương tiện,? file và liên kết|Media,? files and links)$/i,
  /^(?:Quyền riêng tư và hỗ trợ|Privacy and support|Privacy & support)$/i,
  /^(?:Chủ đề|Theme)$/i,
  /^(?:Biểu tượng cảm xúc|Emoji)$/i,
  /^(?:Biệt danh|Nicknames)$/i,
  /^(?:Tạo nhóm|Create group)$/i,
  /^(?:Thành viên|Members)$/i,
  /^(?:Tên người dùng|Username)$/i,
  /^(?:Gỡ|Remove|Unsend)$/i,
  /^(?:Trả lời|Reply)$/i,
  /^(?:Chuyển tiếp|Forward)$/i,
  /^(?:Ghim|Pin)$/i,
  /^(?:Sao chép|Copy)$/i,

  // Status & Presence (exact standalone matches only)
  /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i,
  /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)\s+\d+\s+(?:giây|phút|giờ|ngày|tuần|tháng|năm)\s+(?:trước|ago)$/i,
  // Nhãn trạng thái gửi UI EN viết tắt ("Sent 1m ago", "Seen 2h ago",
  // "Delivered just now") - DOM dán dưới bong bóng tin mình gửi, observer
  // nhặt thành lá __bubble_N riêng khiến thread nhảy lên đầu như có tin mới
  // (reproduce 2026-11-09: tin "check check xem nào" kèm lá "Sent 1m ago").
  /^(?:Sent|Delivered|Seen)\s+(?:just\s+now|\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s+ago)$/i,
  /^(?:Đang hoạt động.*|Hoạt động(?:\s+\d+.*)?|Đã hoạt động.*|Active now.*|Active recently.*|Active \d+.*|Online|Offline)$/i,
  /^(?:Typing[.…]*|Đang nhập[.…]*|Đang gửi[.…]*|Sending[.…]*)$/i,
  /^(?:Đang tải|Loading)[.…]*$/i,

  // Accessibility / System standalone
  /^Nhấn Enter để gửi$/i,
  /^(?:Bản nháp:?|Draft:?)\s*.*$/i,

  // Standalone Timestamps (e.g. 09:09, 16:36 T5, 18:00 T5, 12:30 AM, 20ch, 19ch, 8sa, 20:00ch, T5, CN)
  /^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?\d{1,2}:\d{2}(?:\s*(?:T[2-7]|CN|AM|PM|ch|sa|chiều|sáng|tối))?$/i,
  /^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?\d{1,2}\s*(?:ch|sa|am|pm|chiều|sáng|tối)$/i,
  /^(?:T[2-7]|CN)$/i,
  // Pill giờ UI EN có thứ trong tuần ("Tue 3:08 PM", "Thu 10:33 AM", "Thursday 3:09 PM") -
  // cùng họ pill T[2-7]/CN bản VN ngay trên, render giữa nhóm tin trong
  // thread E2EE (reproduce 2026-11-09 & 2026-12-05: lá "Tue 3:08 PM" / "Thu 10:33\u202fAM").
  // Bắt buộc có phút (HH:MM) nên trả lời hẹn lịch kiểu "Tue 3pm" không bị nuốt.
  /^(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|Today|Yesterday),?[\s\u00a0\u202f]+(?:at[\s\u00a0\u202f]+)?\d{1,2}:\d{2}(?::\d{2})?(?:[\s\u00a0\u202f]*(?:AM|PM|SA|CH))?$/i,
  // Short date/time separator headers (e.g. "53 9 Tháng 9, 2026", "9 Tháng 9", "Thứ Năm, 9 Tháng 9")
  /^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?(?:\d{1,2}(?::\d{2})?(?:\s*(?:ch|sa|am|pm))?\s+)?\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?$/i,

  // Video player duration timestamps (e.g. 0:00 / 0:19, 00:00 / 01:23, 0:03, 0:19)
  /^\d{1,2}(?::\d{2}){1,2}\s*\/\s*\d{1,2}(?::\d{2}){1,2}$/i,
  /^0:\d{2}$/i,


  // Nhãn hệ thống của attachment unfurl (link share -> Messenger render
  // 'Bạn đã gửi một file đính kèm.') & nhãn trợ năng rich attachment ('One rich content attachment attached')
  /^Bạn đã gửi (?:một )?(?:file|tệp|tập tin|ảnh|video) đính kèm\.?$/i,
  /^You sent (?:an )?attachment\.?$/i,
  /^(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+|An?)\s+(?:(?:rich\s+content|media|file|audio|voice)\s+)?(?:attachments?|images?|photos?|videos?|files?|audios?|stickers?|gifs?)\s+attached(?:\s*,\s*titled\s+[^\n]+)?\.?$/i,
  /^Có\s+(?:một|\d+)\s+(?:hình\s+ảnh|ảnh|bức\s+ảnh|video|tệp|tập\s+tin|file|tệp\s+âm\s+thanh|tin\s+nhắn\s+thoại|liên\s+kết|nhãn\s+dán|nội\s+dung\s+phong\s+phú|file\s+đính\s+kèm)(?:\s+được)?\s+đính\s+kèm(?:\s*,\s*tiêu\s+đề\s+là\s+[^\n]+)?\.?$/iu,
  /^Có\s+(?:một|\d+)\s+(?:file|tệp|tập\s+tin)\s+đính\s+kèm\s+nội\s+dung\s+phong\s+phú(?:\s+được\s+đính\s+kèm)?\.?$/iu,
  /^(?:Rich\s+content\s+attachment|Một\s+tệp\s+đính\s+kèm\s+nội\s+dung\s+phong\s+phú(?:\s+được\s+đính\s+kèm)?)\.?$/iu,
  /^(?:(?:Bạn|Tôi|You|[^\n]{1,80})\s+)?(?:đã gửi|sent|shared)\s+(?:(?:một|\d+|an?|one)\s+)?(?:ảnh|bức ảnh|photo|photos|image|images|video|videos|tệp|file|files|tập tin|nhãn dán|sticker|GIF|tin nhắn thoại|file âm thanh|voice message|audio)(?:\s+đính kèm)?\.?$/iu,
  /^(?:[^\n]{1,60}[\s\u00a0]*[·•][\s\u00a0]*)?(?:Đã chỉnh sửa|Edited|Đã ghim|Pinned)\.?$/iu,
  /^(?:drive\.google\.com|docs\.google\.com|Google Docs|Google Drive|youtube\.com|youtu\.be|facebook\.com|fb\.watch|tiktok\.com|vt\.tiktok\.com|instagram\.com|zalo\.me|shopee\.vn|lazada\.vn|tiki\.vn|maps\.app\.goo\.gl|goo\.gl|bit\.ly)$/i,

  /^Bạn đã phản hồi ghi chú của (?:họ|họ\.|họ\.?)$/i,
  /^Bạn đã trả lời tin của .+\.$/i,
  // Header trích dẫn reply của Messenger: bubble quote render "Bạn đã trả
  // lời {tên người được reply}" (EN "You replied to {name}") trong row tin
  // reply - DOM nhặt thành tin outgoing riêng với mid thật (reproduce
  // 2026-10-11: nhóm Bi-aaaaaaa dính "Bạn đã trả lời Tiến Quang"/"...Linh").
  // Tin operator thật dạng "Bạn đã trả lời chưa?" / "Bạn đã trả lời em rồi"
  // phải sống sót -> loại từ nối/câu hỏi ở đuôi trước khi nhận diện. Đồng bộ
  // với src/extension/textFilter.js và heal (4c) trong server.js.
  /^Bạn đã trả lời (?!(?:.*\s)?(?:chưa|rồi|xong|sao|đâu|gì|à|hả|nhỉ|nha|thôi|luôn|vậy|đấy|đó|nhé)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu,
  /^You replied to (?!(?:.*\s)?(?:yet|already|right|now|ok|okay)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu,
  // Chiều ngược: quote reply của KHÁCH render "{tên khách} đã trả lời bạn" /
  // "{name} replied to you" - cùng lớp metadata, reproduce 2026-10-11
  // (thread Li Min Tài ×3). Từ nối đuôi được giữ lại như phía trên.
  /^(?!.+(?:chưa|rồi|xong|sao|đâu|gì|à|hả|nhỉ|nha|thôi|luôn|vậy|đấy|đó|nhé)\s*[?！?.!…]*$)[^?！?\n]{1,48} đã trả lời bạn\.?$/iu,
  /^(?!.+(?:yet|already|right|now|ok|okay)\s*[?！?.!…]*$)[^?！?\n]{1,48} replied to you\.?$/iu,

  // Hội thoại hệ thống Messenger tự sinh (connection/friend/call/sticker
  // notice). FB tự treo chấm xanh unread trên các row này; bộ dò chấm xanh
  // hình học (2026-10-03) bắt cả chấm của chúng -> CRM ngập thread rác ở
  // đầu danh sách chưa đọc. Không bao giờ là tin khách.
  /^Các bạn hiện đã được kết nối trên Messenger\.?$/i,
  /^Các bạn hiện đã là bạn bè\.?$/i,
  /^Bạn và .{1,60} hiện đã là bạn bè\.?$/i,
  /^You(?:'re| are) now connected on Messenger\.?$/i,
  /^You(?:'re| are) now friends with .{1,80}\.?$/i,
  /^.{1,60} đã gọi cho bạn\.?$/i,
  /^Cuộc gọi (?:thoại|video) đã kết thúc\.?$/i,
  /^.{1,60} đã rời khỏi nhóm\.?$/i,
  /^Bạn đã gửi \d+ (?:ảnh|video)\.?$/i,
  /^.{1,60} đã gửi một nhãn dán\.?$/i,

  // Chip gợi ý trả lời của Messenger (suggested replies hiện dưới ô soạn thảo / sidebar,
  // vd 'Trao đổi thêm?', 'Follow up?', 'Trả lời?', 'Reply?') - DOM observer/sidebar đọc nhầm thành tin khách.
  /^(?:Trao\s+đổi\s+thêm|Follow\s*-?\s*up)\??$/i,
  /^(?:Trả\s*lời|Reply)\s*\?$/iu,
  // Tóm tắt thông báo chưa đọc trên sidebar tiếng Anh/Việt ("UnreadLê Văn Khang sent you a message: ...", "Lê Văn Khang sent you a message.2w")
  /^(?:Unread\s*|Chưa\s+đọc\s*)?[^\n]{1,80}\s+(?:sent\s+you\s+a\s+message|sent\s+a\s+message|đã\s+gửi\s+(?:một\s+)?tin\s+nhắn(?:\s+cho\s+bạn)?)(?:\s*:\s*["“][\s\S]*["”])?\.?(?:\s*\d+\s*[smhdwy])?$/iu,
  // Nhãn chrome từ ngăn bên phải "Thông tin về đoạn chat / Thành viên trong đoạn chat" trên Messenger nhóm
  /^(?:Thành viên|Members|Thành viên trong đoạn chat|Thành viên nhóm|Người trong đoạn chat|Chat members|Group members|Người tạo nhóm|Group creator|Quản trị viên nhóm|Group admin|Thêm người|Add people|Mời thành viên|Facebook user)$/iu,
  /^[^\n]{1,60}\s+đã thêm$/iu,
  /^Added by\s+[^\n]{1,60}$/iu,

  // AI-agent UI của Business Suite (lead campaign bot) - các chip đánh giá
  // và system notice render trong vùng tin nhắn, crawler nuốt nhầm thành
  // bubble (reproduce 2026-09-28: thread Thành Lê Văn #1443 bị nhân đôi
  // chip + notice kèm timestamp NULL rơi thành cụm "Hôm Nay" ma).
  /^Bạn đã tiếp quản đoạn chat này từ tác nhân AI\.?$/i,
  /^Phản hồi tốt$/i,
  /^Cải thiện phản hồi$/i,
  /^Tác nhân AI sẽ phản hồi\.?$/i,
  // Banner quảng cáo ghim đỉnh hội thoại lead + chip bật AI (harvest orphan
  // dễ nhặt nhầm - 2026-09-28)
  /^Đoạn chat này chứa tin trả lời quảng cáo/i,
  /^Bạn đang phản hồi bình luận của người dùng về bài viết trên\b/i,
  /^You are replying to a user(?:'s)? comment on a post on\b/i,
  /^[^\n]{1,80}\s+đã trả lời một quảng cáo\.?$/i,
  /^[^\n]{1,80}\s+replied to an ad\.?$/i,
  /^Bật tính năng phản hồi bằng AI$/i,
  /^Xem quảng cáo$/i,
  /^Người gửi:?$/i,
  /^Sender:?$/i,

  // Debug trace and junk text patterns (TRACE_ONE_1509, numeric debug strings)
  /^TRACE_[A-Z0-9_]+$/i,
  /^\d{9,}$/,

  // Media label placeholders (e.g. [Ảnh], [Video], [File], [Attachment])
  /^\[?(?:Ảnh|Photo|Image|Video|Tệp|File|Sticker|Nhãn dán|Attachment)\]?$/i,

  // Full date/time separator header Business Suite renders between message
  // groups (e.g. "13:52 6 Tháng 8, 2026") - not covered by the short
  // standalone-clock-time pattern above. Without this, page_content.js's
  // 1s-interval full-page rescan re-detects this separator as a "new"
  // message every tick forever (its direction never resolves, so the
  // dedup Set never remembers it) - one missing pattern here becomes an
  // unbounded stream of duplicate rows, not just one.
  /^\d{1,2}:\d{2}\s+\d{1,2}\s+Tháng\s+\d{1,2},?\s+\d{4}$/i,
  // Short date-only separator, no time/year (e.g. "20 Tháng 4") - live
  // report (2026-08-20) found this leaking in as its own fake message row.
  /^\d{1,2}\s+Tháng\s+\d{1,2}(?:,?\s*\d{4})?$/i,
  // Short day-of-week / relative-day separator, same family (spec 047).
  /^(?:Thứ (?:Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|Hôm nay|Hôm qua|Today|Yesterday)$/i,

  // Pill ngày EN giữa nhóm tin ("Oct 16, 2026, 10:49 AM") + mảnh pill bị
  // DOM cắt ("58 AM by Khang") nhặt thành tin rác (reproduce 2026-11-03).
  // Đồng bộ src/extension/textFilter.js và closure background.js.
  /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}(?:,?\s+\d{1,2}:\d{2}\s*(?:AM|PM)?)?$/i,
  /^\d{1,2}(?::\d{2})?\s*(?:AM|PM)\s+by\s+[A-ZÀ-ỸĐ][\p{L}\p{M}\s.]{0,40}$/u,

  // Meta Business Suite navigation / menu actions
  /^(?:Meta Business Suite|Liên kết|Chỉnh sửa|Trợ giúp|Tùy chọn khác|Cài đặt|Settings|Help|Edit)$/i,
  /^(?:Thông báo|Notifications)$/i,
  /^(?:Trình quản lý quảng cáo|Ads Manager)$/i,
  /^(?:Hộp thư|Hộp thư đến|Inbox)$/i,
  /^(?:Nội dung|Content)$/i,
  /^(?:Nền tảng kết nối người sáng tạo(?: nội dung)?|Creator (?:Studio|platform))$/i,
  /^(?:Công cụ lập kế hoạch|Planner)$/i,
  /^(?:Quảng cáo|Ads)$/i,
  /^(?:Thông tin chi tiết|Insights)$/i,
  /^(?:Kiếm tiền|Monetization)$/i,
  /^(?:Tất cả(?: các)? công cụ|All tools)$/i
];

const SEPARATOR_ONLY_REGEX = /^[\s\u00b7\u2022.\-|•·]+$/;

// Mảnh nhãn giờ-gửi FB dính vào bong bóng ("9:58 AM by Khang", "58 PM by
// You" - reproduce 2026-11-03): label EN "Message sent October 16, 2026,
// 9:58 AM by Khang" bị cắt mất đầu thành bubble rác. Tên người gửi phải viết
// hoa đầu từ để không nuốt tin thật kiểu "gặp 3 PM by zoom". \s đã bao gồm
// U+202F narrow space mà FB dùng giữa phút và AM/PM.
const FB_SENDER_LABEL_FRAGMENT_PATTERNS = [
  /(?:^|\s)\d{0,2}:\d{2}\s?(?:[AaPp][Mm]|[Ss][Aa]|[Cc][Hh]|[Ss][Áá][Nn][Gg]|[Cc][Hh][Ii][Ềề][Uu]|[Tt][Ốố][Ii])?\s+[Bb][Yy]\s+(?:(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})$/u,
  /^\d{1,2}\s?(?:[AaPp][Mm]|[Ss][Aa]|[Cc][Hh])\s+[Bb][Yy]\s+(?:(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})$/u,
  // Mảnh nhãn giờ-gửi E2EE bị tách tên hoặc dùng 'by a participant' ("55 PM by", "36 AM by a participant", "22pm by a participant", "14:55 by")
  /^(?:[Ee]nter,\s*|[Nn]hập,\s*)?\d{1,2}(?::\d{2})?\s*(?:[AaPp][Mm]|[Ss][Aa]|[Cc][Hh]|[Ss][Áá][Nn][Gg]|[Cc][Hh][Ii][Ềề][Uu]|[Tt][Ốố][Ii])\s+[Bb][Yy](?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\s+\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})?$/u,
  /^(?:[Ee]nter,\s*|[Nn]hập,\s*)?\d{1,2}:\d{2}\s+[Bb][Yy](?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*|\s+\p{Lu}[\p{L}\p{M}.'\-]*(?:\s+[\p{L}\p{M}.'\-]+){0,4})?$/u,
  // Nhãn trợ năng nguyên vẹn làm cả bubble: "Message sent October 16, 2026,
  // 9:58 AM by Khang" hoặc "... by a participant", "Tin nhắn do X gửi lúc 9:58".
  /^(?:Enter,\s*)?message sent\b[^\n]*\b\d{1,2}(?::\d{2})?\b[^\n]*\bby(?:\s*:?$|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[^\n]*$|\s+[A-ZÀ-Ỹ][^\n]*$)/i,
  /^tin nhắn do [^\n]+? gửi lúc\s*\d{1,2}:\d{2}/i
];

// Chỉ riêng dòng hội thoại hệ thống (kết nối/bạn bè/cuộc gọi) - không bao
// gồm các pattern metadata khác. Dùng để chặn MEDIA_HINT/unread giả cho
// thread hệ thống trong khi vẫn giữ isSystemOrMetadataText rộng cho lọc
// tin nhắn thông thường.
const SYSTEM_CONVERSATION_NOTICE_PATTERNS = [
  /^Các bạn hiện đã được kết nối trên Messenger\.?$/i,
  /^Các bạn hiện đã là bạn bè\.?$/i,
  /^Bạn và .{1,60} hiện đã là bạn bè\.?$/i,
  /^You(?:'re| are) now connected on Messenger\.?$/i,
  /^You(?:'re| are) now friends with .{1,80}\.?$/i,
  /^.{1,60} đã gọi cho bạn\.?$/i,
  /^Cuộc gọi (?:thoại|video) đã kết thúc\.?$/i,
  /^.{1,60} đã rời khỏi nhóm\.?$/i,
  /^Bạn đã gửi \d+ (?:ảnh|video)\.?$/i,
  /^.{1,60} đã gửi một nhãn dán\.?$/i,
  // Notice E2EE (bản tiếng Anh) - bộ heal sidebar (server.js SYNC_THREADS_RESULT)
  // cần nhận ra nó để gỡ unread sai cho thread chưa có tin khách thật.
  /^Messages and calls are secured with end-to-end encryption\.?$/i,
  /^Messages and calls are end-to-end encrypted\.?$/i,
  /^This chat is now (?:secured with )?end-to-end encrypt(?:ed|ion)\.?$/i,
  /^Bạn đang phản hồi bình luận của người dùng về bài viết trên\b/i,
  /^You are replying to a user(?:'s)? comment on a post on\b/i,
  /^[^\n]{1,80}\s+đã trả lời một quảng cáo\.?$/i,
  /^[^\n]{1,80}\s+replied to an ad\.?$/i,
  /^Tác nhân AI sẽ phản hồi\.?$/i
];

function isSystemConversationNotice(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  return SYSTEM_CONVERSATION_NOTICE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isSystemOrMetadataText(text) {
  if (isBareVietnamMobileText(text)) return false; // SĐT VN: không phải junk
  if (/^\d{9,}$/.test(String(text || '').trim())) return true; // chuỗi số rác dài (đã loại SĐT VN)
  if (!text || typeof text !== 'string') return true;
  const trimmed = text.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim();
  if (!trimmed) return true;
  if (SEPARATOR_ONLY_REGEX.test(trimmed)) return true;
  if (/(?:Chưa\s*có\s*tin\s*nhắn|ChÃ|tin\s*nh[áÃaàáảãạâầấẩẫậăằắẳẵặ]*[n]|No\s*messages?)/i.test(trimmed)) return true;
  if (RELATIVE_TIME_METADATA_RE.test(trimmed)) return true;
  for (const pat of FB_SENDER_LABEL_FRAGMENT_PATTERNS) {
    if (pat.test(trimmed)) return true;
  }
  if (isKnownPageSystemNotice(trimmed)) return true;

  for (const pat of SYSTEM_PATTERNS) {
    if (pat.test(trimmed)) return true;
  }
  return false;
}

function cleanMessageText(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim();
  if (!text) return '';

  // Mirror the extension filter for Messenger's flattened accessibility DOM.
  text = text.replace(/^(?:Tin nh\u1eafn ch\u01b0a \u0111\u1ecdc|Unread messages?):\s*/iu, '').trim();

  // Mirror the extension filter for Messenger's flattened accessibility DOM.
  text = text.replace(/^(?:Tin nh\u1eafn ch\u01b0a \u0111\u1ecdc|Unread messages?):\s*/iu, '').trim();
  if (!text) return '';

  // 1. Strip accessibility prefix (tất cả biến thể ngôn ngữ/ngày tháng: 'Tin nhắn do X gửi lúc 16:10 30 Tháng 10, 2026: ...', 'Lúc 16:09, 30 Tháng 10, 2026, X: ...', 'Enter, Message sent Oct 30, 2026, 4:10 PM by X: ...')
  text = text.replace(/^(?:Nhập,\s*|Enter,\s*)?Tin nhắn do [^\n:]+? gửi lúc [^\n:]*?(?:\b\d{1,2}:\d{2}(?:\s*(?:ch|sa|am|pm|sáng|chiều|tối))?[^\n:]*?:\s*|ch:\s*|\b\d{1,2}:\d{2}(?:\s*(?:ch|sa|am|pm|sáng|chiều|tối))?(?:[:\s]+|$))\s*/iu, '').trim();
  text = text.replace(/^(?:Nhập,\s*|Enter,\s*)?Message sent by [^\n:]+? at [^\n:]*?(?:\b\d{1,2}:\d{2}(?:\s*(?:[ap]m))?[^\n:]*?:\s*|:\s+|\b\d{1,2}:\d{2}(?:\s*(?:[ap]m))?(?:[:\s]+|$))\s*/iu, '').trim();
  text = text.replace(/^(?:Enter,\s*|Nhập,\s*)?Message sent\b[^:\n]*(?::\d{2}[^:\n]*)?:\s*/iu, '').trim();
  text = text.replace(/^(?:Nhập,\s*|Enter,\s*)?Lúc\s+(?:[^:\n]*?\d{1,2}:\d{2}(?::\d{2})?)?[^:\n]*,\s*[^,:\n]{1,60}:\s*/iu, '').trim();
  // Gọt nốt tiền tố ngày tháng bị rớt lại đầu câu ("30 Tháng 10, 2026: Oke a", "3 Tháng 11, 2026: Nhắn đê", "Oct 30, 2026: ...", "30 Oct 2026: ...")
  text = text.replace(/^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ\s*Nhật|T[2-7]|CN),?\s*)?\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?(?:,?\s*(?:lúc\s+)?\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH|sáng|chiều|tối))?)?\s*:(?!\/\/)\s*/iu, '').trim();
  text = text.replace(/^(?:(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?),?\s*)?(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?(?:,?\s*\d{4})?)(?:,?\s*(?:at\s+)?\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)?\s*:(?!\/\/)\s*/iu, '').trim();
  text = text.replace(/^Nhập,\s*/i, '').trim();
  text = text.replace(/^[:\s]+/, '').trim();

  const sentEmojiMatch = text.match(/^[^,\n]{1,80}\s+(?:đã gửi|sent),\s*(.+)$/i);
  if (sentEmojiMatch) {
    const payload = sentEmojiMatch[1].trim();
    if (payload && !/[A-Za-zÀ-ỹ0-9]/.test(payload)) {
      text = payload;
    }
  }

  // 2. Strip delivery status ONLY if appended on a separate line or after multi-space metadata (never strip inside normal text like 'Đã gửi hàng rồi')
  text = text.replace(/(?:\n|\r|\s{2,})(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen|Nhấn Enter để gửi)\s*$/i, '').trim();
  // Messenger occasionally concatenates its delivery badge directly to the
  // bubble text (`helloĐã gửi`). No natural-language word can end this way
  // without a separator, so remove only the glued suffix.
  text = text.replace(/(?<=\S)(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i, '').trim();

  // 3. Strip leading/trailing timestamps ONLY if isolated/standalone on line
  text = text.replace(/^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?(?:\d{1,2}:\d{2}(?:\s*(?:T[2-7]|CN|AM|PM|ch|sa|chiều|sáng|tối))?|\d{1,2}\s*(?:ch|sa|am|pm|chiều|sáng|tối)|T[2-7]|CN)\s*$/i, '')
    .replace(/(?:\n|\r|\s{2,})\s*(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?(?:\d{1,2}:\d{2}(?:\s*(?:T[2-7]|CN|AM|PM|ch|sa|chiều|sáng|tối))?|\d{1,2}\s*(?:ch|sa|am|pm|chiều|sáng|tối)|T[2-7]|CN)$/i, '').trim();
  text = text.replace(/^(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|Today|Yesterday),?\s+(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|SA|CH))?\s*$/i, '')
    .replace(/(?:\n|\r|\s{2,})\s*(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|Today|Yesterday),?\s+(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|SA|CH))?$/i, '').trim();
  text = text.replace(/^(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?(?:\d{1,2}(?::\d{2})?(?:\s*(?:ch|sa|am|pm))?\s+)?\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?\s*$/i, '')
    .replace(/(?:\n|\r|\s{2,})\s*(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?(?:\d{1,2}(?::\d{2})?(?:\s*(?:ch|sa|am|pm))?\s+)?\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?$/i, '').trim();
  text = text.replace(/^[:\s]+/, '').trim();

  // 4. Strip video player duration timestamps (e.g. 0:00 / 0:19)
  text = text.replace(/^\d{1,2}(?::\d{2}){1,2}\s*\/\s*\d{1,2}(?::\d{2}){1,2}(?:\s+|\n|\r)/i, '').trim();
  text = text.replace(/(?:\s+|\n|\r)\d{1,2}(?::\d{2}){1,2}\s*\/\s*\d{1,2}(?::\d{2}){1,2}$/i, '').trim();

  if (
    /^(?:thích|like|biểu tượng thích|biểu tượng cảm xúc thích|gửi biểu tượng thích|thumbs up)$/i.test(text)
    || /^(?:Có\s+một\s+nhãn\s+dán\s+đính\s+kèm,\s*tiêu\s+đề\s+là|(?:One|A)\s+sticker\s+attached,\s*titled)\s+(?:Like,\s*thumbs?\s*up|thumbs?\s*up|thích)\.?$/iu.test(text)
  ) {
    return '👍';
  }

  if (!text || SEPARATOR_ONLY_REGEX.test(text)) return '';

  if (isSystemOrMetadataText(text)) return '';

  return text;
}

// Sidebar rows use prose summaries for attachments/calls. They are useful as
// a signal to fetch the changed thread, but they are not chat-message text.
function isSidebarMediaAttachmentSummary(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return false;
  return /^(?:Bạn đã gửi|You (?:sent|shared))\s+(?:(?:một|1|\d+|an?|one)\s+)?(?:ảnh|photo|photos|image|images|video|videos|tệp|file|files|sticker|GIF|tin nhắn thoại|voice message|audio|attachment|attachments)\.?$/iu.test(value)
    || /^(?:(?:Bạn|Tôi|You|.{1,80})\s+)?(?:đã gửi(?:\s+cho\s+bạn)?|sent(?:\s+you)?|shared)\s+(?:(?:một|\d+|an?|one)\s+)?(?:ảnh|bức ảnh|photo|photos|image|images|video|videos|tệp|file|files|tập tin|nhãn dán|sticker|GIF|tin nhắn thoại|file âm thanh|voice message|audio|attachment|attachments)(?:\s+đính kèm)?\.?$/iu.test(value);
}

function sidebarMediaSummaryLabel(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!isSidebarMediaAttachmentSummary(value)) return '';
  if (/\b(?:video|videos)\b/iu.test(value)) return '[Video]';
  if (/(?:tin nhắn thoại|file âm thanh|voice message|\baudio\b)/iu.test(value)) return '[Âm thanh]';
  if (/(?:tệp|tập tin|\bfiles?\b|\battachments?\b)/iu.test(value)) return '[Tệp đính kèm]';
  return '[Ảnh]';
}

function isSidebarActivitySummary(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return false;
  return isSidebarMediaAttachmentSummary(value)
    || /^(?:Unread\s*|Chưa\s+đọc\s*)?[^\n]{1,80}\s+(?:sent\s+you\s+a\s+message|sent\s+a\s+message|đã\s+gửi\s+(?:một\s+)?tin\s+nhắn(?:\s+cho\s+bạn)?)(?:\s*:\s*["“][\s\S]*["”])?\.?(?:\s*\d+\s*[smhdwy])?$/iu.test(value)
    || /^(?:Cuộc gọi nhỡ|Missed call|(?:You|Bạn)\s+missed\s+(?:an?\s+)?(?:audio\s+|video\s+|voice\s+)?call(?:\s+from\s+.+)?|.{1,60}\s+missed\s+(?:an?\s+|your\s+)?(?:audio\s+|video\s+|voice\s+)?call|Bạn\s+đã\s+bỏ\s+lỡ(?:\s+một)?\s+cuộc\s+gọi[\s\S]*)\.?$/iu.test(value)
    || /^(?:(?:.{1,80}\s+)?reacted\b[\s\S]*\bto\s+your\s+message|to\s+your\s+message|(?:.{1,80}\s+)?đã\s+bày\s+tỏ\s+cảm\s+xúc[\s\S]*|về\s+tin\s+nhắn\s+của\s+bạn)\.?$/iu.test(value);
}

// Thông báo HOẠT ĐỘNG trên sidebar (cuộc gọi nhỡ, thêm/rời nhóm, chrome UI)
// — FB treo chấm xanh thật cho các row này nhưng không bao giờ là tin của
// khách. Khác isSystemConversationNotice: loẠI NÀY gỡ unread KỂ CẢ khi thread
// đã có tin khách thật, vì tin nhắn thật đến bằng đường riêng sẽ tự đánh
// unread lại (reproduce 2026-10-16: badge "1" ảo dính mãi ở Lê Văn Khang
// "đã bỏ lỡ cuộc gọi", Fc An Thanh "đã thêm ... vào nhóm", Kjgvkj "Trả lời?").
function isSidebarActivityNotification(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return false;
  return /^(?:.{1,60}\s+)?đã bỏ lỡ (?:một\s+)?cuộc gọi(?:\s+(?:của bạn|với bạn|với .{1,60}))?\.?$/iu.test(value)
    || /^(?:bạn đã bỏ lỡ(?:\s+một)?\s+cuộc gọi(?:\s+với .{1,60})?|(?:you\s+)?missed (?:an?\s+)?(?:audio\s+|video\s+|voice\s+)?call(?:\s+(?:with|from)\s+.{1,60})?|.{1,60} missed (?:an?\s+|your\s+)?(?:audio\s+|video\s+|voice\s+)?call)\.?$/iu.test(value)
    || /^(?:(?:.{1,80}\s+)?reacted\b[\s\S]*\bto\s+your\s+message|to\s+your\s+message|(?:.{1,80}\s+)?đã\s+bày\s+tỏ\s+cảm\s+xúc[\s\S]*|về\s+tin\s+nhắn\s+của\s+bạn)\.?$/iu.test(value)
    || /^.{1,80}\s+đã thêm .{1,80}\s+vào nhóm\.?$/iu.test(value)
    || /^.{1,80}\s+added .{1,80}\s+to the group\.?$/iu.test(value)
    || /^.{1,80}\s+(?:đã rời khỏi nhóm|left the group)\.?$/iu.test(value)
    || /^.{1,80}\s+(?:đã đặt tên nhóm|changed the group(?:\s+name)?|named the group)/iu.test(value)
    || /^(?:trả\s*lời\s*\??|reply\s*\??|trao\s+đổi\s+thêm\s*\??|follow\s*-?\s*up\s*\??|đang gõ(?: tin nhắn)?|typing[.…]*|đã xem(?: tin nhắn)?|đã nhìn(?: tin nhắn)?|xem tin nhắn|tin nhắn mới|gửi tin nhắn|hủy bỏ|đang gọi\W*)$/iu.test(value);
}

// ---- Chrome thẻ cuộc gọi (F2, 2026-11-09) ----
// Card cuộc gọi render tiêu đề ("Missed audio call 2:22 PM" / "Audio call")
// + nút "Call back" (VN "Gọi lại") + chip thời lượng ("9 secs"). Observer
// DOM nhặt các nhãn này thành bubble text riêng. KHÔNG đưa vào
// SYSTEM_PATTERNS vì "Gọi lại"/"Call back" trần có thể là tin thật của khách
// - lá chrome chỉ bị bỏ qua khi KÈM bằng chứng call row (cùng family mid
// hoặc call row lân cận ±10 phút; xem ConversationRepository.saveMessages-
// Transaction và guard WS trong server.js).
const CALL_BUTTON_EN_RE = /^(?:call\s*(?:back|again))\s*[.!?…]*$/i;
const CALL_BUTTON_VN_RE = /^(?:gọi\s*lại)\s*[.!?…]*$/i;
// Chip thời lượng lá: đơn vị tối thiểu 2 ký tự ('9 secs', '2 mins', '1m 30s')
// - loại đơn vị 1 chữ ('2h', '5m') vì khách thật có thể gõ trả lời hẹn giờ.
const CALL_DURATION_LEAF_RE = /^(?:\d{1,5}(?::\d{2}){1,2}\s*(?:am|pm)?|\d{1,5}\s*(?:giây|phút|giờ|sec|secs|seconds?|min|mins|minutes?|hr|hrs|hours?)(?:\s*\d{1,5}\s*(?:giây|sec|secs|seconds?|phút|min|mins|minutes?))?|\d{1,5}\s*(?:m|min|mins|minutes?|phút|h|hr|hrs|hours?|giờ)\s+\d{1,5}\s*(?:s|sec|secs|seconds?|giây))$/i;
// Bản nới (đơn vị 1 chữ, '2h') - CHỈ dùng cho content row media_type='call'
// (không bao giờ là tin người dùng gõ).
const CALL_DURATION_ONLY_RE = /^(?:\d{1,5}(?::\d{2}){1,2}\s*(?:am|pm)?|\d{1,5}\s*(?:giây|phút|giờ|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)(?:\s*\d{1,5}\s*(?:giây|s|sec|secs|seconds?|phút|m|min|mins|minutes?))?)$/i;
const CALL_CARD_TITLE_RE = /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call(?:\s+\d{1,2}(?::\d{2}){1,2}\s*(?:am|pm)?)?$|^(?:missed\s+call|call\s+ended|no\s+answer)$/i;
const CALL_CARD_TITLE_VN_RE = /^(?:đã\s+(?:nhỡ|bỏ\s*lỡ)\s+|bỏ\s*lỡ\s*)?cuộc\s*gọi(?:\s+(?:thoại|video|âm\s*thanh|nhỡ|bị\s*lỡ)){0,2}$/i;

function isCallSenderHeaderName(name) {
  const trimmed = String(name || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim();
  if (!trimmed) return false;
  return CALL_CARD_TITLE_RE.test(trimmed) || CALL_CARD_TITLE_VN_RE.test(trimmed);
}

// Chrome đủ mạnh để chặn chỉ với bằng chứng lân cận (không gồm "Gọi lại" -
// khách thật có thể gõ đúng 2 từ này sau cuộc gọi nhỡ).
function isStrongCallCardChromeText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  return CALL_BUTTON_EN_RE.test(trimmed)
    || CALL_DURATION_LEAF_RE.test(trimmed)
    || CALL_CARD_TITLE_RE.test(trimmed)
    || CALL_CARD_TITLE_VN_RE.test(trimmed);
}

function isCallCardChromeText(text) {
  return isStrongCallCardChromeText(text) || CALL_BUTTON_VN_RE.test(String(text || '').trim());
}

// Nội dung row media_type='call' là nhãn card FB, không bao giờ là tin người
// dùng gõ - chuẩn hóa nhãn rác ('Call back', '9 secs', '2:22 PM') thành nhãn
// CRM đọc được. Content đã đúng tiếng Việt (có 'nhỡ'/'bỏ lỡ') giữ nguyên.
function normalizeCallRowContent(content) {
  const raw = String(content ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return content;
  if (/(?:bỏ\s*lỡ|nhỡ)/i.test(trimmed)) return trimmed;
  if (CALL_BUTTON_EN_RE.test(trimmed) || CALL_BUTTON_VN_RE.test(trimmed)) return 'Cuộc gọi nhỡ';
  if (/^missed\s+(?:audio|video)\s+call/i.test(trimmed)) return 'Cuộc gọi nhỡ';
  if (CALL_DURATION_ONLY_RE.test(trimmed)) return 'Cuộc gọi';
  if (/^(?:audio|video)\s+call/i.test(trimmed)) return /^video/i.test(trimmed) ? 'Cuộc gọi video' : 'Cuộc gọi';
  if (/^call\s+ended/i.test(trimmed)) return 'Cuộc gọi';
  return trimmed;
}

const INVALID_CONTACT_NAME_PATTERNS = [
  /^(?:Tất cả tin nhắn|Tất cả|All messages|All)$/i,
  /^Khách hàng(?:\s*\([^)]*\))?$/i,
  /^(?:Bạn|Tôi|You)\s*:?$/iu,
  /(?:Tất cả tin nhắn\s*){2,}/i,
  /(?:All messages\s*){2,}/i,
  /(?:Hộp thư đến\s*){2,}/i,
  /(?:Hộp thư\s*){2,}/i,
  /(?:Inbox\s*){2,}/i,
  /Meta Business Suite/i,
  /^(?:Tin nhắn trực tiếp|Direct messages)$/i,
  /^(?:Tin nhắn|Messages|Chats?|Đoạn chat|Trò chuyện|Requests|Marketplace)$/i,
  /^(?:\d+\s+)?(?:new\s+)?message\s+requests?$/i,
  /^(?:yêu cầu tin nhắn(?:\s+mới)?|tin nhắn (?:đang )?chờ(?:\s+mới)?)$/i,
  /^(?:Hộp thư đến|Hộp thư|Inbox)$/i,
  /^(?:Chưa đọc|Unread)$/i,
  /^(?:Đã xong|Done)$/i,
  /^(?:Gắn dấu sao|Đã gắn dấu sao|Starred)$/i,
  /^(?:Spam|Thư rác)$/i,
  /^(?:Bình luận.*|Comments.*)$/i,
  /^(?:Thông báo|Notifications)$/i,
  /^(?:Đang hoạt động.*|Hoạt động(?:\s+\d+.*)?|Đã hoạt động.*|Active now.*|Active recently.*|Active \d+.*|Online|Offline)$/i,
  /^(?:Đang|Loading|Đang tải)[.…]*$/i,
  /^(?:Nhấn Enter để gửi|Press Enter to send)$/i,
  /^(?:Tin nhắn và cuộc gọi.*|bảo mật.*)$/i,
  /^(?:Facebook|Messenger|Meta)$/i,
  // Chỉ chặn khi TOÀN BỘ chuỗi là chữ UI Business Suite (neo ^...$); nếu không
  // sẽ nuốt luôn tên khách chứa từ trùng (VD: "Võ Thanh Nhãn", "Phạm Ghi Chú").
  /^(?:Bài viết và thước phim\s*)+$/i,
  /^(?:Posts and reels\s*)+$/i,
  /^(?:Ghi chú\s*)+$/i,
  /^(?:Nhãn\s*)+$/i,
  /^(?:Hoạt động\s*)+$/i,
  /^(?:Chi tiết\s*)+$/i,
  /^(?:Bài viết và thước phim|Posts and reels|Ghi chú|Nhãn|Chi tiết)$/i,
  /^Unread(?=\p{Lu}|\s|:)/u,
  /\bsent\s+(?:you\s+)?(?:a\s+|an\s+|\d+\s+)?(?:messages?|photos?|images?|videos?|attachments?|stickers?|gifs?|voice\s+messages?|audio|files?)\b/i,
  /\.\d{1,3}[smhdwy]$/i,
  /^.{1,80}\s+(?:đã rời khỏi nhóm|left the group)\.?$/iu,
  /^.{1,80}\s+(?:đã thêm|added)\s+.{1,80}\s+(?:vào nhóm|to the group)\.?$/iu,
  /^.{1,80}\s+(?:đã xóa|removed)\s+.{1,80}\s+(?:khỏi nhóm|from the group)\.?$/iu,
  /^.{1,80}\s+(?:đã đặt tên nhóm|đã đổi tên nhóm|changed the group(?:\s+name)?|named the group)/iu
];

function isInvalidContactName(name) {
  if (!name || typeof name !== 'string') return true;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length < 2) return true;
  for (const pat of INVALID_CONTACT_NAME_PATTERNS) {
    if (pat.test(trimmed)) return true;
  }
  return false;
}

const GLUED_UNREAD_PREFIX_RE = /^(?:(?:Tin\s+nhắn\s+chưa\s+đọc|Unread\s+messages?)\s*:?\s*|Unread(?=\p{Lu}|\s|:)\s*:?\s*|Chưa\s+đọc(?=\p{Lu}|\s|:)\s*:?\s*)/u;
const GLUED_PRESENCE_PREFIX_RE = /^(?:Active\s+now|Active\s+recently|Active\s+\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w)(?:\s+ago)?|Đang\s+hoạt\s+động|Đã\s+hoạt\s+động(?:\s+\d+\s*(?:giây|phút|giờ|ngày|tuần)(?:\s+trước)?)?|Hoạt\s+động\s+\d+\s*(?:giây|phút|giờ|ngày|tuần)(?:\s+trước)?)\s*(?=[\p{L}])/iu;
const GLUED_PRESENCE_SUFFIX_RE = /(?<=[\p{L}\p{M}])(?:Active\s+now|Active\s+recently|Active\s+\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w)(?:\s+ago)?|Đang\s+hoạt\s+động)[\s\S]*$/iu;
const GLUED_SIDEBAR_ACTION_SUFFIX_RE = /\s+(?:sent\s+(?:you\s+)?(?:a\s+|an\s+|\d+\s+)?(?:messages?|photos?|images?|videos?|attachments?|stickers?|gifs?|voice\s+messages?|audio|files?|links?)|shared\s+(?:a\s+|an\s+)?(?:post|reel|link|photo|video|attachment)|reacted\s+[\s\S]*|called\s+you|missed\s+(?:your\s+|a\s+)?call|đã\s+gửi(?:\s+cho\s+bạn)?\s+(?:một\s+|\d+\s+)?(?:tin\s+nhắn|ảnh|bức\s+ảnh|video|tệp|file|nhãn\s+dán|tin\s+nhắn\s+thoại)|đã\s+bày\s+tỏ\s+cảm\s+xúc[\s\S]*|đã\s+gọi\s+cho\s+bạn[\s\S]*|đã\s+bỏ\s+lỡ[\s\S]*)[\s\S]*$/iu;

function cleanContactName(rawName, fallback = 'Khách hàng', knownLastMessage = '') {
  if (!rawName || typeof rawName !== 'string') return fallback;
  let stripped = rawName
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
    .replace(/(?:Tin nhắn chưa đọc|Unread messages?)\s*:[\s\S]*$/iu, '')
    .replace(GLUED_UNREAD_PREFIX_RE, '')
    .replace(GLUED_PRESENCE_PREFIX_RE, '')
    .replace(GLUED_UNREAD_PREFIX_RE, '')
    .replace(GLUED_SIDEBAR_ACTION_SUFFIX_RE, '')
    .replace(GLUED_PRESENCE_SUFFIX_RE, '')
    .replace(/^(?:Nhóm chat|Group chat)\s*:\s*/iu, '')
    .replace(/\.\d{1,3}\s*(?:s|m|h|d|w|y|min|mins|hr|hrs|wk|yr)\s*$/iu, '')
    .replace(/\s*[·•]\s*(?:\d+\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm|s|sec|secs|m|min|mins|h|hr|hrs|d|w|y)(?:\s*(?:trước|ago))?|bây giờ|just now|vừa xong|hôm qua|yesterday)\s*$/iu, '')
    .trim();
  const preview = String(knownLastMessage || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim();
  if (preview && stripped.length > preview.length + 1 && stripped.endsWith(preview)) {
    const candidate = stripped.slice(0, stripped.length - preview.length).trim();
    if (candidate.length >= 2 && !isInvalidContactName(candidate)) {
      stripped = candidate;
    }
  }
  if (isInvalidContactName(stripped)) return fallback;
  return stripped;
}

// 2026-09-29: Business Suite vẽ dòng attribution "Người gửi: <agent>" bên dưới
// mỗi tin page gửi ra. Bộ quét page (nhánh orphan) từng nhặt dòng này thành tin
// riêng hoặc dính vào đuôi bubble (reproduce: thread Trịnh Mạnh Nguyen #1443 -
// 3 row page_orphan quanh 1 tin thật). Strip đuôi attribution + nhận diện row
// chỉ-toàn-attribution để ingest bỏ qua. Labels qua unicode escape cho ASCII-safe.
const BIZ_SENT_BY_ATTR_RE = /(^|\n)\s*Ng\u01b0\u1eddi g\u1eedi:?\s*[^\n]{0,80}\s*$/;
// 2026-09-29: nút feedback "Phản hồi tốt/tệ" dưới tin AI agent cũng bị nhặt
// thành tin riêng / dính đuôi bubble (reproduce: Dũng Trần #7264).
const BIZ_FEEDBACK_TAIL_RE = /(?:\n\s*Ph\u1ea3n h\u1ed3i (?:t\u1ed1t|t\u1ec7)\s*)+$/;
const BIZ_FEEDBACK_ONLY_RE = /^(?:\s*Ph\u1ea3n h\u1ed3i (?:t\u1ed1t|t\u1ec7)\s*)+$/;

function isBizFeedbackOnly(text) {
  // 2026-09-29: BS DOM hay chèn zero-width (\u200b...) vào text - chuẩn hóa
  // trước khi test, kẻo "Phản hồi tốt\u200b" thoát bộ lọc.
  const s = String(text || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  return s.length > 0 && BIZ_FEEDBACK_ONLY_RE.test(s);
}

function stripBizSentByAttribution(text) {
  if (typeof text !== 'string' || !text) return text;
  let stripped = text.replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (stripped.indexOf('Ng\u01b0\u1eddi g\u1eedi') !== -1) {
    stripped = stripped.replace(BIZ_SENT_BY_ATTR_RE, '');
  }
  if (/Ph\u1ea3n h\u1ed3i (?:t\u1ed1t|t\u1ec7)/.test(stripped)) {
    stripped = stripped.replace(BIZ_FEEDBACK_TAIL_RE, '');
  }
  stripped = stripped.replace(/\s+$/, '');
  return stripped.length ? stripped : '';
}

function isBizSentByAttributionOnly(text) {
  const s = String(text || '').trim();
  if (!s || s.indexOf('Ng\u01b0\u1eddi g\u1eedi') !== 0) return false;
  const rest = s.replace(/^Ng\u01b0\u1eddi g\u1eedi:?\s*/, '');
  return rest.length <= 60 && rest.indexOf('\n') === -1;
}

module.exports = {
  isRelativeTimeMetadataText: (text) => RELATIVE_TIME_METADATA_RE.test(String(text || '').trim()),
  isSystemOrMetadataText,
  isSystemConversationNotice,
  cleanMessageText,
  isSidebarMediaAttachmentSummary,
  sidebarMediaSummaryLabel,
  isSidebarActivitySummary,
  isSidebarActivityNotification,
  isCallCardChromeText,
  isStrongCallCardChromeText,
  isCallSenderHeaderName,
  normalizeCallRowContent,
  isInvalidContactName,
  cleanContactName,
  stripBizSentByAttribution,
  isBizSentByAttributionOnly,
  isBizFeedbackOnly
};

