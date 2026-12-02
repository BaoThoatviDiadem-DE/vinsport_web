"""
=============================================================================
VINSPORT - ETL BACKUP PRODUCTS & USERS TO AWS S3 LAKEHOUSE
Sao lưu toàn bộ dữ liệu Products và Users từ SQL Server lên:
  s3://<AWS_BUCKET_NAME>/backup/products/
  s3://<AWS_BUCKET_NAME>/backup/users/
Được tích hợp vào DAG Apache Airflow để chạy định kỳ tự động.
=============================================================================
"""
import os
import sys
import io
import json
import argparse
from datetime import datetime, timezone
from pathlib import Path
import pyodbc
from dotenv import load_dotenv
import boto3

# Cấu hình encoding hiển thị tiếng Việt trên Console
if sys.platform == "win32":
    try:
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8')
    except Exception:
        pass

# 1. NẠP CẤU HÌNH .ENV
current_dir = Path(__file__).resolve().parent
env_paths = [
    current_dir.parent / "backend" / ".env",
    Path("/opt/airflow/vinsp/backend/.env"),
    Path("/opt/airflow/backend/.env"),
    current_dir / ".env",
]
for p in env_paths:
    if p.is_file():
        load_dotenv(p)
        break

DB_USER = os.getenv("DB_USER", "sa")
DB_PASSWORD = os.getenv("DB_PASSWORD", "123456")
DB_SERVER = os.getenv("DB_SERVER", "localhost")
DB_PORT = os.getenv("DB_PORT", "1433")
DB_NAME = os.getenv("DB_NAME", "QLbanhangquanao")

AWS_ACCESS_KEY = os.getenv("AWS_ACCESS_KEY_ID")
AWS_SECRET_KEY = os.getenv("AWS_SECRET_ACCESS_KEY")
AWS_REGION = os.getenv("AWS_REGION", "ap-southeast-1")

raw_bucket = os.getenv("AWS_BUCKET_NAME", "lakehouse-vinsport-1")
# Chuẩn hóa nếu có gạch dưới hoặc thiếu gạch ngang
if "lakehouse" in raw_bucket.lower() and "vinsport" in raw_bucket.lower():
    AWS_BUCKET = "lakehouse-vinsport-1"
else:
    AWS_BUCKET = raw_bucket.strip()


def get_db_connection():
    """Tự động nhận diện ODBC driver phù hợp trên Windows và Linux/Docker"""
    available_drivers = [d for d in pyodbc.drivers() if "SQL Server" in d]
    if "ODBC Driver 18 for SQL Server" in available_drivers:
        driver = "ODBC Driver 18 for SQL Server"
    elif "ODBC Driver 17 for SQL Server" in available_drivers:
        driver = "ODBC Driver 17 for SQL Server"
    elif available_drivers:
        driver = available_drivers[0]
    else:
        driver = "ODBC Driver 18 for SQL Server"

    conn_str = (
        f"DRIVER={{{driver}}};"
        f"SERVER={DB_SERVER},{DB_PORT};"
        f"DATABASE={DB_NAME};"
        f"UID={DB_USER};"
        f"PWD={DB_PASSWORD};"
        f"TrustServerCertificate=yes;"
        f"Connection Timeout=30;"
    )
    return pyodbc.connect(conn_str)


def get_s3_client():
    if not AWS_ACCESS_KEY or not AWS_SECRET_KEY:
        raise RuntimeError("Chưa cấu hình AWS_ACCESS_KEY_ID hoặc AWS_SECRET_ACCESS_KEY.")
    return boto3.client(
        "s3",
        region_name=AWS_REGION,
        aws_access_key_id=AWS_ACCESS_KEY,
        aws_secret_access_key=AWS_SECRET_KEY,
    )


def backup_products(s3_client):
    print("=" * 60)
    print(f"BẮT ĐẦU BACKUP PRODUCTS SANG s3://{AWS_BUCKET}/backup/products/")
    print("=" * 60)

    now_iso = datetime.now(timezone.utc).isoformat()

    with get_db_connection() as conn:
        cursor = conn.cursor()

        # 1. Lấy thông tin cơ bản của tất cả sản phẩm
        cursor.execute("""
            SELECT 
                p.product_id,
                p.name,
                p.description,
                ISNULL(stats.min_price, 0) AS price,
                ISNULL(stats.total_stock, 0) AS stock,
                p.created_at,
                c.name AS category_name,
                b.name AS brand_name
            FROM Products p
            LEFT JOIN Categories c ON p.category_id = c.category_id
            LEFT JOIN Brands b ON p.brand_id = b.brand_id
            OUTER APPLY (
                SELECT MIN(price) AS min_price, SUM(stock) AS total_stock
                FROM ProductVariants
                WHERE product_id = p.product_id
            ) stats
            ORDER BY p.product_id ASC
        """)
        products_raw = cursor.fetchall()

        # 2. Lấy biến thể (Variants) kèm Size và Color
        cursor.execute("""
            SELECT 
                v.variant_id,
                v.product_id,
                s.name AS size_name,
                cl.name AS color_name,
                cl.hex_code,
                v.stock,
                v.price
            FROM ProductVariants v
            LEFT JOIN Sizes s ON v.size_id = s.size_id
            LEFT JOIN Colors cl ON v.color_id = cl.color_id
        """)
        variants_raw = cursor.fetchall()
        variants_map = {}
        sizes_map = {}
        colors_map = {}
        for r in variants_raw:
            pid = r[1]
            if pid not in variants_map:
                variants_map[pid] = []
                sizes_map[pid] = set()
                colors_map[pid] = set()
            variants_map[pid].append({
                "variant_id": r[0],
                "size": r[2] or "Default",
                "color": r[3] or "Default",
                "hex_code": r[4] or "#000000",
                "stock": r[5] or 0,
                "price": float(r[6]) if r[6] is not None else 0.0
            })
            if r[2]: sizes_map[pid].add(r[2])
            if r[3]: colors_map[pid].add(r[3])

        # 3. Lấy ảnh sản phẩm
        cursor.execute("""
            SELECT product_id, image_url, image_id
            FROM ProductImages
            ORDER BY image_id ASC
        """)
        images_raw = cursor.fetchall()
        images_map = {}
        for r in images_raw:
            pid = r[0]
            if pid not in images_map:
                images_map[pid] = []
            if r[1]:
                images_map[pid].append(r[1])

        # 4. Ghép cấu trúc JSON chuẩn và tải lên S3
        all_products_data = []
        uploaded_count = 0

        for p in products_raw:
            pid = p[0]
            prod_sizes = sorted(list(sizes_map.get(pid, [])))
            prod_colors = sorted(list(colors_map.get(pid, [])))
            prod_images = images_map.get(pid, [])
            primary_img = prod_images[0] if prod_images else None

            prod_doc = {
                "product_id": pid,
                "name": p[1],
                "description": p[2] or "",
                "price": float(p[3]) if p[3] is not None else 0.0,
                "stock": int(p[4]) if p[4] is not None else 0,
                "created_at": p[5].isoformat() if p[5] else None,
                "category": p[6] or "Chưa phân loại",
                "brand": p[7] or "Khác",
                "image": primary_img,
                "images": prod_images,
                "sizes": prod_sizes,
                "colors": prod_colors,
                "variants": variants_map.get(pid, []),
                "synced_to_s3_at": now_iso,
                "source": "Airflow_ETL_Backup"
            }

            all_products_data.append(prod_doc)

            # Đẩy từng file sản phẩm lên s3://<bucket>/backup/products/product_{id}.json
            s3_key = f"backup/products/product_{pid}.json"
            s3_client.put_object(
                Bucket=AWS_BUCKET,
                Key=s3_key,
                Body=json.dumps(prod_doc, ensure_ascii=False, indent=2).encode("utf-8"),
                ContentType="application/json; charset=utf-8",
            )
            uploaded_count += 1

        # Đẩy thêm 1 file tổng hợp toàn bộ danh mục sản phẩm
        summary_key = "backup/products/products_all.json"
        s3_client.put_object(
            Bucket=AWS_BUCKET,
            Key=summary_key,
            Body=json.dumps({
                "total_products": len(all_products_data),
                "synced_at": now_iso,
                "products": all_products_data
            }, ensure_ascii=False, indent=2).encode("utf-8"),
            ContentType="application/json; charset=utf-8",
        )

        print(f"-> THÀNH CÔNG: Đã sao lưu {uploaded_count} sản phẩm lên s3://{AWS_BUCKET}/backup/products/")
        print(f"-> File tổng hợp: s3://{AWS_BUCKET}/{summary_key}")


def backup_users(s3_client):
    print("=" * 60)
    print(f"BẮT ĐẦU BACKUP USERS SANG s3://{AWS_BUCKET}/backup/users/")
    print("=" * 60)

    now_iso = datetime.now(timezone.utc).isoformat()

    with get_db_connection() as conn:
        cursor = conn.cursor()

        cursor.execute("""
            SELECT 
                user_id,
                name,
                email,
                phone,
                address,
                role,
                created_at
            FROM Users
            ORDER BY user_id ASC
        """)
        users_raw = cursor.fetchall()

        all_users_data = []
        uploaded_count = 0

        for u in users_raw:
            uid = u[0]
            user_doc = {
                "user_id": uid,
                "name": u[1] or "",
                "email": u[2] or "",
                "phone": u[3] or "",
                "address": u[4] or "",
                "role": u[5] or "user",
                "created_at": u[6].isoformat() if u[6] else None,
                "synced_to_s3_at": now_iso,
                "source": "Airflow_ETL_Backup"
            }

            all_users_data.append(user_doc)

            # Đẩy từng file user lên s3://<bucket>/backup/users/user_{id}.json
            s3_key = f"backup/users/user_{uid}.json"
            s3_client.put_object(
                Bucket=AWS_BUCKET,
                Key=s3_key,
                Body=json.dumps(user_doc, ensure_ascii=False, indent=2).encode("utf-8"),
                ContentType="application/json; charset=utf-8",
            )
            uploaded_count += 1

        # Đẩy file tổng hợp danh sách user
        summary_key = "backup/users/users_all.json"
        s3_client.put_object(
            Bucket=AWS_BUCKET,
            Key=summary_key,
            Body=json.dumps({
                "total_users": len(all_users_data),
                "synced_at": now_iso,
                "users": all_users_data
            }, ensure_ascii=False, indent=2).encode("utf-8"),
            ContentType="application/json; charset=utf-8",
        )

        print(f"-> THÀNH CÔNG: Đã sao lưu {uploaded_count} người dùng lên s3://{AWS_BUCKET}/backup/users/")
        print(f"-> File tổng hợp: s3://{AWS_BUCKET}/{summary_key}")


def main():
    parser = argparse.ArgumentParser(description="Backup Products and Users to AWS S3 Lakehouse")
    parser.add_argument(
        "--type",
        choices=["all", "products", "users"],
        default="all",
        help="Loại dữ liệu cần backup: 'all', 'products', hoặc 'users' (Mặc định: 'all')",
    )
    args = parser.parse_args()

    try:
        s3_client = get_s3_client()

        if args.type in ["all", "products"]:
            backup_products(s3_client)

        if args.type in ["all", "users"]:
            backup_users(s3_client)

        print("\n[HOÀN TẤT] Tiến trình ETL Backup lên AWS S3 đã chạy thành công!")

    except Exception as err:
        print(f"\n[LỖI ETL BACKUP]: {err}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
