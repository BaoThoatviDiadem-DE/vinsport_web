require("dotenv").config({ path: require("path").join(__dirname, ".env") });
const {
  S3Client,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  GetObjectCommand,
  GetBucketVersioningCommand,
} = require("@aws-sdk/client-s3");
const { sql, poolPromise } = require("./src/db");

const s3Client = new S3Client({
  region: (process.env.AWS_REGION || "ap-southeast-1").trim(),
  credentials: {
    accessKeyId: (process.env.AWS_ACCESS_KEY_ID || "").trim(),
    secretAccessKey: (process.env.AWS_SECRET_ACCESS_KEY || "").trim(),
  },
});

const BUCKET_NAME = (process.env.AWS_BUCKET_NAME || "lakehouse-vinsport-1").trim();

const DEFAULT_HEX = {
  "đen": "#000000",
  "black": "#000000",
  "trắng": "#FFFFFF",
  "white": "#FFFFFF",
  "đỏ": "#FF0000",
  "red": "#FF0000",
  "xanh": "#0000FF",
  "xanh dương": "#0000FF",
  "blue": "#0000FF",
  "xanh lá": "#00FF00",
  "green": "#00FF00",
  "vàng": "#FFFF00",
  "yellow": "#FFFF00",
  "xám": "#808080",
  "gray": "#808080",
  "cam": "#FFA500",
  "orange": "#FFA500",
};

function parseArgs() {
  const args = process.argv.slice(2);
  let type = "all";
  let includeDeleted = false;
  let before = null;

  for (const arg of args) {
    if (arg.startsWith("--type=")) {
      type = arg.split("=")[1].toLowerCase();
    } else if (arg === "--include-deleted") {
      includeDeleted = true;
    } else if (arg.startsWith("--before=")) {
      const raw = arg.slice("--before=".length).trim();
      const parsed = new Date(raw);
      if (!isNaN(parsed.getTime())) {
        before = parsed;
        includeDeleted = true; // Point-in-time bắt buộc phải đọc qua S3 Versioning
      }
    }
  }
  return { type, includeDeleted, before };
}

/**
 * Lấy danh sách file JSON từ S3.
 * Nếu includeDeleted = true và bucket có bật S3 Versioning,
 * sẽ tự động tìm VersionId mới nhất trước khi bị xóa (DeleteMarker) để khôi phục.
 */
async function listBackupJsonObjects(prefix, filePrefix, includeDeleted, before = null) {
  const items = new Map(); // key -> { Key, VersionId }

  if (!includeDeleted && !before) {
    let continuationToken;
    do {
      const res = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: BUCKET_NAME,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of res.Contents || []) {
        const name = obj.Key.split("/").pop();
        if (name && name.startsWith(filePrefix) && name.endsWith(".json")) {
          items.set(obj.Key, { Key: obj.Key, VersionId: undefined });
        }
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);
  } else {
    let keyMarker;
    let versionIdMarker;
    do {
      const res = await s3Client.send(
        new ListObjectVersionsCommand({
          Bucket: BUCKET_NAME,
          Prefix: prefix,
          KeyMarker: keyMarker,
          VersionIdMarker: versionIdMarker,
        })
      );

      // Nhóm các version theo Key, ưu tiên version mới nhất không phải DeleteMarker
      const versionsByKey = new Map();
      for (const v of res.Versions || []) {
        const name = v.Key.split("/").pop();
        if (!name || !name.startsWith(filePrefix) || !name.endsWith(".json")) continue;
        if (!versionsByKey.has(v.Key)) versionsByKey.set(v.Key, []);
        versionsByKey.get(v.Key).push(v);
      }

      for (const [key, list] of versionsByKey.entries()) {
        const filtered = before
          ? list.filter((v) => new Date(v.LastModified) <= before)
          : list;
        if (filtered.length === 0) continue;
        filtered.sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified));
        const latestValid = filtered[0];
        if (latestValid && !items.has(key)) {
          items.set(key, { Key: key, VersionId: latestValid.VersionId });
        }
      }

      keyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
      versionIdMarker = res.IsTruncated ? res.NextVersionIdMarker : undefined;
    } while (keyMarker);
  }

  return Array.from(items.values());
}

async function readJsonFromS3(key, versionId) {
  const res = await s3Client.send(
    new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: key,
      ...(versionId ? { VersionId: versionId } : {}),
    })
  );
  const text = await res.Body.transformToString("utf-8");
  return JSON.parse(text);
}

async function getOrCreateLookup(pool, tableName, idCol, nameValue, extraColor = false) {
  const val = String(nameValue || "Default").trim() || "Default";
  const found = await pool
    .request()
    .input("name", sql.NVarChar, val)
    .query(`SELECT TOP 1 ${idCol} AS id FROM ${tableName} WHERE name = @name`);

  if (found.recordset.length > 0) return found.recordset[0].id;

  if (extraColor) {
    const hex = DEFAULT_HEX[val.toLowerCase()] || "#000000";
    const ins = await pool
      .request()
      .input("name", sql.NVarChar, val)
      .input("hex", sql.NVarChar, hex)
      .query(`INSERT INTO Colors (name, hex_code) OUTPUT INSERTED.color_id AS id VALUES (@name, @hex)`);
    return ins.recordset[0].id;
  }

  const ins = await pool
    .request()
    .input("name", sql.NVarChar, val)
    .query(`INSERT INTO ${tableName} (name) OUTPUT INSERTED.${idCol} AS id VALUES (@name)`);
  return ins.recordset[0].id;
}

async function restoreUsers(pool, includeDeleted, before) {
  console.log("\n[1/3] Đang khôi phục USERS từ S3...");
  const objects = await listBackupJsonObjects("backup/users/", "user_", includeDeleted, before);
  let restored = 0;

  for (const obj of objects) {
    try {
      const u = await readJsonFromS3(obj.Key, obj.VersionId);
      const userId = Number(u.user_id);
      if (!userId || !u.email) continue;

      const exist = await pool
        .request()
        .input("id", sql.Int, userId)
        .query("SELECT user_id FROM Users WHERE user_id = @id");

      if (exist.recordset.length > 0) {
        await pool
          .request()
          .input("id", sql.Int, userId)
          .input("name", sql.NVarChar(100), u.name || "User")
          .input("phone", sql.NVarChar(15), u.phone || null)
          .input("address", sql.NVarChar(255), u.address || null)
          .input("role", sql.NVarChar(20), u.role === "admin" ? "admin" : "user")
          .query(`
            UPDATE Users
            SET name = @name, phone = @phone, address = @address, role = @role
            WHERE user_id = @id
          `);
      } else {
        await pool
          .request()
          .input("id", sql.Int, userId)
          .input("name", sql.NVarChar(100), u.name || "User")
          .input("email", sql.NVarChar(100), u.email)
          .input("password", sql.NVarChar(255), "$2b$10$RestoredFromS3PlaceholderHash00000000000000000000")
          .input("phone", sql.NVarChar(15), u.phone || null)
          .input("address", sql.NVarChar(255), u.address || null)
          .input("role", sql.NVarChar(20), u.role === "admin" ? "admin" : "user")
          .query(`
            SET IDENTITY_INSERT Users ON;
            INSERT INTO Users (user_id, name, email, password, phone, address, role)
            VALUES (@id, @name, @email, @password, @phone, @address, @role);
            SET IDENTITY_INSERT Users OFF;
          `);
      }
      restored++;
    } catch (err) {
      console.warn(`  - Bỏ qua ${obj.Key}: ${err.message}`);
    }
  }
  console.log(`-> Đã khôi phục/đồng bộ ${restored} Users.`);
}

async function restoreProducts(pool, includeDeleted, before) {
  console.log("\n[2/3] Đang khôi phục PRODUCTS từ S3...");
  const objects = await listBackupJsonObjects("backup/products/", "product_", includeDeleted, before);
  let restored = 0;

  for (const obj of objects) {
    try {
      const p = await readJsonFromS3(obj.Key, obj.VersionId);
      const productId = Number(p.product_id);
      if (!productId || !p.name) continue;

      const brandId = p.brand ? await getOrCreateLookup(pool, "Brands", "brand_id", p.brand) : null;
      const categoryId = p.category ? await getOrCreateLookup(pool, "Categories", "category_id", p.category) : null;

      const exist = await pool
        .request()
        .input("id", sql.Int, productId)
        .query("SELECT product_id FROM Products WHERE product_id = @id");

      if (exist.recordset.length > 0) {
        await pool
          .request()
          .input("id", sql.Int, productId)
          .input("name", sql.NVarChar(150), p.name)
          .input("desc", sql.NVarChar(500), p.description || "")
          .input("brandId", sql.Int, brandId)
          .input("catId", sql.Int, categoryId)
          .query(`
            UPDATE Products
            SET name = @name, description = @desc,
                brand_id = COALESCE(@brandId, brand_id),
                category_id = COALESCE(@catId, category_id)
            WHERE product_id = @id
          `);
      } else {
        await pool
          .request()
          .input("id", sql.Int, productId)
          .input("name", sql.NVarChar(150), p.name)
          .input("desc", sql.NVarChar(500), p.description || "")
          .input("brandId", sql.Int, brandId)
          .input("catId", sql.Int, categoryId)
          .query(`
            SET IDENTITY_INSERT Products ON;
            INSERT INTO Products (product_id, name, description, brand_id, category_id)
            VALUES (@id, @name, @desc, @brandId, @catId);
            SET IDENTITY_INSERT Products OFF;
          `);

        // Khôi phục ảnh nếu có
        const images = Array.isArray(p.images) ? p.images : p.image ? [p.image] : [];
        for (const imgUrl of images) {
          if (!imgUrl) continue;
          await pool
            .request()
            .input("pid", sql.Int, productId)
            .input("url", sql.NVarChar(500), imgUrl)
            .query("INSERT INTO ProductImages (product_id, image_url) VALUES (@pid, @url)");
        }

        // Khôi phục biến thể nếu có
        const variants = Array.isArray(p.variants) ? p.variants : [];
        if (variants.length > 0) {
          for (const v of variants) {
            const sizeId = await getOrCreateLookup(pool, "Sizes", "size_id", v.size || "M");
            const colorId = await getOrCreateLookup(pool, "Colors", "color_id", v.color || "Default", true);
            await pool
              .request()
              .input("pid", sql.Int, productId)
              .input("sid", sql.Int, sizeId)
              .input("cid", sql.Int, colorId)
              .input("price", sql.Decimal(10, 2), Number(v.price ?? p.price ?? 0))
              .input("stock", sql.Int, Number(v.stock ?? 0))
              .query(`
                IF NOT EXISTS (SELECT 1 FROM ProductVariants WHERE product_id = @pid AND size_id = @sid AND color_id = @cid)
                INSERT INTO ProductVariants (product_id, size_id, color_id, price, stock)
                VALUES (@pid, @sid, @cid, @price, @stock)
              `);
          }
        } else if (p.price != null) {
          const sizeId = await getOrCreateLookup(pool, "Sizes", "size_id", "M");
          const colorId = await getOrCreateLookup(pool, "Colors", "color_id", "Default", true);
          await pool
            .request()
            .input("pid", sql.Int, productId)
            .input("sid", sql.Int, sizeId)
            .input("cid", sql.Int, colorId)
            .input("price", sql.Decimal(10, 2), Number(p.price))
            .input("stock", sql.Int, Number(p.stock || 0))
            .query(`
              INSERT INTO ProductVariants (product_id, size_id, color_id, price, stock)
              VALUES (@pid, @sid, @cid, @price, @stock)
            `);
        }
      }
      restored++;
    } catch (err) {
      console.warn(`  - Bỏ qua ${obj.Key}: ${err.message}`);
    }
  }
  console.log(`-> Đã khôi phục/đồng bộ ${restored} Products.`);
}

async function restoreOrders(pool, includeDeleted, before) {
  console.log("\n[3/3] Đang khôi phục ORDERS từ S3...");
  const objects = await listBackupJsonObjects("backup/orders/", "order_", includeDeleted, before);
  let restored = 0;

  for (const obj of objects) {
    try {
      const o = await readJsonFromS3(obj.Key, obj.VersionId);
      const orderId = Number(o.order_id);
      const userId = Number(o.user_id);
      if (!orderId || !userId) continue;

      // Đảm bảo user_id tồn tại trước khi chèn Order
      const userExist = await pool
        .request()
        .input("uid", sql.Int, userId)
        .query("SELECT user_id FROM Users WHERE user_id = @uid");
      if (userExist.recordset.length === 0) continue;

      const exist = await pool
        .request()
        .input("id", sql.Int, orderId)
        .query("SELECT order_id FROM Orders WHERE order_id = @id");

      if (exist.recordset.length > 0) {
        await pool
          .request()
          .input("id", sql.Int, orderId)
          .input("status", sql.NVarChar(50), o.order_status || "Pending")
          .query("UPDATE Orders SET status = @status WHERE order_id = @id");
      } else {
        await pool
          .request()
          .input("id", sql.Int, orderId)
          .input("uid", sql.Int, userId)
          .input("date", sql.DateTime, o.order_date ? new Date(o.order_date) : new Date())
          .input("status", sql.NVarChar(50), o.order_status || "Pending")
          .input("total", sql.Decimal(12, 2), Number(o.total_amount || 0))
          .query(`
            SET IDENTITY_INSERT Orders ON;
            INSERT INTO Orders (order_id, user_id, order_date, status, total_amount)
            VALUES (@id, @uid, @date, @status, @total);
            SET IDENTITY_INSERT Orders OFF;
          `);

        await pool
          .request()
          .input("oid", sql.Int, orderId)
          .input("addr", sql.NVarChar(255), o.shipping_address || "Không có")
          .input("status", sql.NVarChar(50), o.order_status || "Pending")
          .query("INSERT INTO Shipping (order_id, address, status) VALUES (@oid, @addr, @status)");

        await pool
          .request()
          .input("oid", sql.Int, orderId)
          .input("method", sql.NVarChar(50), o.payment_method || "COD")
          .input("status", sql.NVarChar(50), o.payment_status || "Pending")
          .query("INSERT INTO Payments (order_id, method, status) VALUES (@oid, @method, @status)");
      }
      restored++;
    } catch (err) {
      console.warn(`  - Bỏ qua ${obj.Key}: ${err.message}`);
    }
  }
  console.log(`-> Đã khôi phục/đồng bộ ${restored} Orders.`);
}

async function main() {
  const { type, includeDeleted, before } = parseArgs();
  console.log("==================================================");
  console.log(`KHÔI PHỤC DỮ LIỆU TỪ AWS S3 (${BUCKET_NAME}) -> SQL SERVER`);
  console.log(
    `Chế độ: type=${type} | includeDeleted=${includeDeleted}` +
      (before ? ` | Point-in-Time <= ${before.toISOString()}` : "")
  );
  console.log("==================================================");

  try {
    const ver = await s3Client.send(new GetBucketVersioningCommand({ Bucket: BUCKET_NAME }));
    console.log(`Trạng thái S3 Bucket Versioning: ${ver.Status || "Chưa bật (Disabled)"}`);

    const pool = await poolPromise;

    if (type === "all" || type === "users") {
      await restoreUsers(pool, includeDeleted, before);
    }
    if (type === "all" || type === "products") {
      await restoreProducts(pool, includeDeleted, before);
    }
    if (type === "all" || type === "orders") {
      await restoreOrders(pool, includeDeleted, before);
    }

    console.log("\n==================================================");
    console.log("HOÀN TẤT KHÔI PHỤC DỮ LIỆU TỪ S3!");
    console.log("==================================================");
    process.exit(0);
  } catch (err) {
    console.error("LỖI KHÔI PHỤC:", err);
    process.exit(1);
  }
}

main();
