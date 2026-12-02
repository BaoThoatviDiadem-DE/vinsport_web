from airflow import DAG
from airflow.operators.bash import BashOperator
from datetime import datetime, timedelta

# Định nghĩa các tham số mặc định
default_args = {
    'owner': 'admin',
    'depends_on_past': False,
    'start_date': datetime(2023, 10, 1),
    'email_on_failure': False,
    'email_on_retry': False,
    'retries': 1,
    'retry_delay': timedelta(minutes=5),
}

with DAG(
    'vinsport_lakehouse_and_backup_pipeline',
    default_args=default_args,
    description='Pipeline sao lưu Products, Users và đồng bộ Đơn hàng sang AWS S3 Lakehouse (Tự động mỗi 5 phút)',
    schedule_interval=timedelta(minutes=5), # Tự động chạy mỗi 5 phút
    catchup=False,
    tags=['vinsport', 'backup_s3', 'etl_lakehouse'],
) as dag:

    # Task 1: Sao lưu toàn bộ Sản phẩm (Products) sang s3://<bucket>/backup/products/
    backup_products = BashOperator(
        task_id='backup_products_to_s3',
        bash_command='python etl_backup_products_users.py --type products',
        cwd='/opt/airflow/vinsp/etl',
    )

    # Task 2: Sao lưu toàn bộ Người dùng (Users) sang s3://<bucket>/backup/users/
    backup_users = BashOperator(
        task_id='backup_users_to_s3',
        bash_command='python etl_backup_products_users.py --type users',
        cwd='/opt/airflow/vinsp/etl',
    )

    # Task 3: Trích xuất và xử lý dữ liệu Đơn hàng (Orders) sang Data Lakehouse Parquet
    run_orders_etl = BashOperator(
        task_id='extract_transform_load_orders',
        bash_command='python etl_orders.py',
        cwd='/opt/airflow/vinsp/etl',
    )

    # Thứ tự thực thi trong quy trình:
    # 2 task backup Products và Users chạy song song trước, sau đó chạy ETL Orders
    [backup_products, backup_users] >> run_orders_etl
