# AutoKomplete

Tiện ích trình duyệt giúp tự động đọc và điền mã captcha ảnh. Mặc định chạy hoàn toàn trên máy (offline) bằng PP-OCRv5, không cần đăng ký tài khoản hay cài đặt phức tạp; có tuỳ chọn kết nối Gemini nếu muốn tăng độ chính xác cho captcha khó.

Phiên bản hiện tại: `v2.1.0`

## Trình duyệt hỗ trợ

Hoạt động trên các trình duyệt nhân Chromium phiên bản 116 trở lên:
- Google Chrome
- Microsoft Edge
- Cốc Cốc
- Brave

## Trang web tự động giải sẵn

Tiện ích tự nhận diện và điền captcha khi bạn mở các trang sau:
- Hoá đơn điện tử: `hoadondientu.gdt.gov.vn`
- Thuế điện tử: `thuedientu.gdt.gov.vn`
- Dịch vụ công Tổng cục Thuế: `dichvucong.gdt.gov.vn`
- Tra cứu người nộp thuế: `tracuunnt.gdt.gov.vn`
- Dịch vụ công Bảo hiểm xã hội: `dichvucong.baohiemxahoi.gov.vn`
- Cổng Dịch vụ công Quốc gia: `dichvucong.gov.vn`

Với các trang web khác, bạn vẫn có thể giải thủ công bất cứ lúc nào bằng nút **Giải captcha ở tab này** trong tiện ích.

---

## Hướng dẫn cài đặt (không cần biết lập trình)

### Bước 1: Tải tiện ích về máy
1. Tải trực tiếp file ZIP tại đây: [Tải AutoKomplete (ZIP)](https://github.com/eriknguyen2194/AutoKomplete/archive/refs/heads/main.zip)
   - Hoặc vào trang dự án, bấm nút **Code** (màu xanh) -> chọn **Download ZIP**.

### Bước 2: Giải nén vào một thư mục cố định
1. Tìm file `AutoKomplete-main.zip` vừa tải (thường nằm trong thư mục `Downloads`).
2. Nhấp chuột phải vào file -> chọn **Extract All...** (Giải nén tất cả).
3. Di chuyển thư mục đã giải nén đến một nơi cố định, ví dụ `C:\AutoKomplete` hoặc `Documents\AutoKomplete`.
4. **Quan trọng:** Không xoá hay đổi tên thư mục này sau khi cài, nếu không tiện ích sẽ ngừng hoạt động.

### Bước 3: Bật chế độ cài tiện ích trên trình duyệt
1. Mở trình duyệt, gõ đúng địa chỉ tương ứng vào thanh địa chỉ rồi nhấn **Enter**:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Cốc Cốc: `coccoc://extensions`
   - Brave: `brave://extensions`
2. Bật công tắc **Chế độ dành cho nhà phát triển** (**Developer mode**) ở góc trên bên phải (với Edge nằm ở cột bên trái).

### Bước 4: Cài tiện ích vào trình duyệt
1. Bấm nút **Tải tiện ích đã giải nén** (**Load unpacked**).
2. Chọn thư mục vừa giải nén ở Bước 2 rồi bấm **Select Folder** (Chọn thư mục).
   - Lưu ý: Phải chọn đúng thư mục **chứa trực tiếp file `manifest.json`** bên trong. Nếu khi giải nén tạo ra 2 lớp thư mục (ví dụ `AutoKomplete-main\AutoKomplete-main`), hãy mở vào lớp bên trong rồi mới chọn.
3. Thấy thẻ **AutoKomplete** hiện lên là cài thành công.
4. Bấm biểu tượng mảnh ghép (Extensions) ở góc trên bên phải trình duyệt -> bấm ghim (**Pin**) cạnh **AutoKomplete** để tiện mở sau này.

---

## Cách sử dụng

- **Dùng ngay (mặc định offline):** Sau khi cài, tiện ích đã bật sẵn **Tự động giải** và **Tự điền ô captcha** bằng PP-OCRv5 chạy ngay trên máy (ảnh captcha không bị gửi ra ngoài).
- **Giải trên trang bất kỳ:** Mở trang có captcha -> bấm biểu tượng **AutoKomplete** trên thanh công cụ -> bấm **Giải captcha ở tab này**.
- **Lần chạy đầu tiên:** Mô hình nhận diện offline (~7,5 MB) có thể mất vài giây để nạp vào máy; từ lần thứ hai trở đi sẽ chạy gần như tức thì.

## Tuỳ chọn: Dùng thêm Gemini (không bắt buộc)

Chỉ cần thiết lập nếu bạn hay gặp captcha méo/nhiễu khó đọc ở chế độ offline:

1. Truy cập [Google AI Studio](https://aistudio.google.com/apikey) để tạo một **Gemini API key**.
2. Mở biểu tượng **AutoKomplete** -> chuyển sang tab **Cài đặt**.
3. Dán key vào ô **Gemini API key** (key được mã hoá và chỉ lưu cục bộ trên máy bạn, không đồng bộ lên cloud).
4. Ở mục **Chế độ hoạt động**, chọn:
   - **Auto: Gemini -> PP-OCRv5**: thử Gemini trước, nếu lỗi mạng hoặc hết hạn mức sẽ tự quay về offline.
   - **Chỉ Gemini**: luôn dùng Gemini.
5. Bấm **Kiểm tra Gemini** để xác nhận key hoạt động bình thường.

## Cập nhật khi có phiên bản mới

1. Tải lại file ZIP mới nhất ở Bước 1 và giải nén ghi đè vào đúng thư mục cũ đã cài.
2. Vào lại trang quản lý tiện ích (`chrome://extensions`) -> bấm biểu tượng **Tải lại** (mũi tên xoay tròn) ở thẻ **AutoKomplete**.

## Xử lý lỗi thường gặp

- **Trình duyệt báo không tìm thấy `manifest.json`:** Bạn đã chọn nhầm thư mục vỏ bên ngoài. Hãy mở vào bên trong thêm một cấp thư mục (nơi nhìn thấy file `manifest.json`) rồi chọn lại.
- **Đọc sai mã captcha:** Bấm đổi mã captcha mới trên trang web rồi bấm lại **Giải captcha ở tab này**. Đảm bảo mục **TTA (chính xác hơn)** trong **Cài đặt** đang bật (mặc định đã bật).
- **Tiện ích báo lỗi hoặc biến mất sau khi dọn máy:** Thư mục giải nén đã bị xoá hoặc chuyển đi chỗ khác. Hãy giải nén lại vào nơi cố định và thực hiện lại Bước 4.
