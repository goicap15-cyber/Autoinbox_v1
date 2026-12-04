# Spec 063: ChatHeader Responsive Actions & Overflow Menu

## Problem
In `desktop/frontend/components/ChatHeader.jsx`, the core workflow action group (`Nhận xử lý`, `Đánh dấu đã chốt`, `Tạm dừng AI / Bật lại AI`) was wrapped in `hidden 2xl:flex`, causing all 3 actions to disappear completely whenever the app window width was under `1536px` (including standard laptops, Windows 125%-150% DPI scaling, and resized desktop windows) with no fallback control in `LeadDetailsPanel`.

## Requirements
1. Core workflow actions (`Nhận xử lý`, `Đánh dấu đã chốt`, `Tạm dừng AI / Bật lại AI`, `Thông tin khách hàng`) MUST remain visible at all viewport/window sizes.
2. Secondary actions (`Gọi điện thoại Messenger`, `Gọi video Messenger`, `Tìm trong hội thoại`, `Mở Messenger / Facebook`, `Ẩn/Hiện cửa sổ Chrome`, `Đồng bộ lại lịch sử`) render inline at `xl` (`>= 1280px`) and collapse into an accessible `⋯` (`MoreHorizontal`) dropdown menu below `xl`.
3. The dropdown menu closes on item selection, outside click, `Escape` key, or thread change.
4. Header spacing, icon button sizing, and sender pill `max-w` scale cleanly so the customer name and action buttons never overlap or overflow horizontally.
