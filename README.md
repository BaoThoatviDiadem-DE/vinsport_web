# VinSport - Website Bán Đồ Thể Thao

VinSport là website bán quần áo, giày và phụ kiện thể thao trực tuyến, tích hợp lưu trữ và sao lưu dữ liệu tự động trên đám mây AWS.

## Tính năng chính

- **Khách hàng:** Xem sản phẩm, chọn size/màu, đặt hàng, đăng nhập an toàn và nhận email xác nhận.
- **Quản trị viên (Admin):** Quản lý sản phẩm, đơn hàng, khách hàng, xem thống kê doanh thu và khôi phục dữ liệu khi xóa/sửa nhầm.

## Công nghệ AWS sử dụng

- **Amazon S3:** Lưu ảnh sản phẩm và sao lưu toàn bộ dữ liệu (hỗ trợ khôi phục theo mốc thời gian).
- **Amazon DynamoDB:** Lưu giỏ hàng, sản phẩm vừa xem và nhật ký thao tác để hoàn tác nhanh.
- **Amazon Cognito:** Xác thực đăng nhập người dùng.
- **AWS SQS & SNS:** Gửi email đơn hàng và cảnh báo hệ thống chạy ngầm.
- **Apache Airflow:** Tự động đồng bộ dữ liệu sang S3 mỗi 5 phút.

## Cách chạy dự án

1. **Mở Website:** Bấm đúp vào file `VinSport_Manager.hta` rồi chọn **Start Local** (hoặc **Start Public**).
2. **Mở Airflow (tùy chọn):** Bấm đúp vào file `start_airflow.bat`, sau đó vào `http://localhost:8080`.

## Thư mục chính

- `frontend/` - Giao diện website
- `backend/` - Máy chủ xử lý dữ liệu và kết nối AWS
- `data/` - File tạo cơ sở dữ liệu SQL Server
- `etl/` và `dags/` - Tiến trình tự động sao lưu lên AWS S3
