import fs from 'fs';
import https from 'https';
import crypto from 'crypto';
import express from 'express'; // if you're using Express — adjust if not
import pg from 'pg'; 
import CryptoJS from 'crypto-js';

const { Pool } = pg;
const BANK_ACCOUNT_NUMBER = process.env.BANK_ACCOUNT_NUMBER || '49017137';
const BANK_CODE = process.env.BANK_CODE || 'ACB';
const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST || '127.0.0.1',
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: Number(process.env.DB_PORT || 5432),
  keepAlive: true,
  connectionTimeoutMillis: 5000,
});
pool.query(`
  CREATE TABLE IF NOT EXISTS orders (
    order_code VARCHAR(100) PRIMARY KEY,
    order_state VARCHAR(50) DEFAULT 'none',
    user_id VARCHAR(100) NOT NULL,
    amount NUMERIC NOT NULL,
    total_amount NUMERIC NOT NULL DEFAULT 0,
    order_amount NUMERIC NOT NULL DEFAULT 0,
    shipping_fee NUMERIC NOT NULL DEFAULT 0,
    shipping_address TEXT,
    location_latitude DOUBLE PRECISION,
    location_longitude DOUBLE PRECISION,
    receiver_name VARCHAR(255),
    phone_number VARCHAR(50),
    note VARCHAR(100),
    order_details JSONB,
    payment_method VARCHAR(20),
    stock_reserved BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`).then(async () => {
  console.log("Database table 'orders' is ready.");
  await pool.query(`
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS total_amount NUMERIC NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_amount NUMERIC NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_fee NUMERIC NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20);
    UPDATE orders
    SET total_amount = amount,
        order_amount = amount
    WHERE total_amount = 0 AND order_amount = 0 AND amount > 0;
    UPDATE orders
    SET payment_method = CASE
      WHEN order_state IN ('cod', 'pay on delivery') THEN 'COD'
      WHEN order_state IN ('pending_bank', 'waiting for payment') THEN 'BANK'
      ELSE payment_method
    END
    WHERE payment_method IS NULL;

    CREATE INDEX IF NOT EXISTS orders_user_created_at_idx
      ON orders (user_id, created_at DESC)
      WHERE order_state <> 'reserved';
    CREATE INDEX IF NOT EXISTS orders_state_created_at_idx
      ON orders (order_state, created_at DESC);
  `);
}).catch(err => console.error("Error creating or migrating order table:", err));
pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS note VARCHAR(100);`)
  .catch(err => console.error("Error adding order note column:", err));
pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_reserved BOOLEAN DEFAULT FALSE;`)
  .catch(err => console.error("Error adding stock reservation column:", err));
pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS checkout_order_id VARCHAR(100) UNIQUE;`)
  .catch(err => console.error("Error adding Checkout order ID column:", err));
pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS location_latitude DOUBLE PRECISION;`)
  .catch(err => console.error("Error adding order location latitude column:", err));
pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS location_longitude DOUBLE PRECISION;`)
  .catch(err => console.error("Error adding order location longitude column:", err));
const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

let userCartTableReady;
async function ensureUserCartTable() {
  if (!userCartTableReady) {
    userCartTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS user_cart (
        user_id VARCHAR(100) NOT NULL,
        item_id INTEGER NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        PRIMARY KEY (user_id, item_id)
      )
    `).catch((error) => {
      userCartTableReady = undefined;
      throw error;
    });
  }
  await userCartTableReady;
}

app.get('/save_cart', async (req, res) => {
  const userId = req.query.user_id;
  if (typeof userId !== 'string' || !userId.trim()) {
    return res.status(400).json({ success: false, error_code: 'invalid_user_id' });
  }

  try {
    await ensureUserCartTable();
    const result = await pool.query(
      `SELECT item_id, amount
       FROM user_cart
       WHERE user_id = $1
       ORDER BY item_id`,
      [userId]
    );
    return res.json({ success: true, items: result.rows });
  } catch (error) {
    console.error('Error loading user cart:', error);
    return res.status(500).json({ success: false, error_code: 'cart_load_failed' });
  }
});

app.post('/save_cart', async (req, res) => {
  const { user_id: userId, items } = req.body ?? {};
  if (
    typeof userId !== 'string' ||
    !userId.trim() ||
    !Array.isArray(items) ||
    items.some(
      (item) =>
        !item ||
        !Number.isSafeInteger(item.item_id) ||
        item.item_id <= 0 ||
        !Number.isSafeInteger(item.amount) ||
        item.amount <= 0
    ) ||
    new Set(items.map((item) => item.item_id)).size !== items.length
  ) {
    return res.status(400).json({ success: false, error_code: 'invalid_cart' });
  }

  let client;
  try {
    await ensureUserCartTable();
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('DELETE FROM user_cart WHERE user_id = $1', [userId]);
    if (items.length > 0) {
      await client.query(
        `INSERT INTO user_cart (user_id, item_id, amount)
         SELECT $1, item.item_id, item.amount
         FROM jsonb_to_recordset($2::jsonb) AS item(item_id INTEGER, amount INTEGER)`,
        [userId, JSON.stringify(items)]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Error rolling back user cart save:', rollbackError);
      }
    }
    console.error('Error saving user cart:', error);
    return res.status(500).json({ success: false, error_code: 'cart_save_failed' });
  } finally {
    client?.release();
  }
});

app.get('/get_app_health', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT is_healthy, updated_at
       FROM app_health
       ORDER BY updated_at DESC
       LIMIT 1`
    );
    const latestHealth = result.rows[0];

    res.json({
      success: true,
      isHealthy:
        latestHealth === undefined ? null : latestHealth.is_healthy === true,
      updatedAt: latestHealth?.updated_at ?? null,
    });
  } catch (error) {
    console.error('Error fetching app health:', error);
    res.status(500).json({ success: false, error_code: 'db_error' });
  }
});

app.get('/get_stations', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT to_jsonb(station) AS station FROM stations AS station'
    );
    const stations = result.rows.map(({ station }) => {
      const location =
        station.location && typeof station.location === 'object'
          ? station.location
          : {};
      const id = Number(station.id ?? station.station_id);
      const latitudeValue =
        station.latitude ??
        station.lat ??
        station.station_latitude ??
        location.lat ??
        location.latitude;
      const longitudeValue =
        station.longitude ??
        station.lng ??
        station.station_longitude ??
        location.lng ??
        location.longitude;
      const latitude = Number(latitudeValue);
      const longitude = Number(longitudeValue);
      const name = station.name ?? station.station_name;
      const image =
        station.image ??
        station.image_url ??
        station.image_src ??
        station.station_image;
      const address = station.address ?? station.station_address;

      if (
        !Number.isSafeInteger(id) ||
        typeof name !== 'string' ||
        typeof image !== 'string' ||
        typeof address !== 'string' ||
        latitudeValue === undefined ||
        latitudeValue === null ||
        latitudeValue === '' ||
        longitudeValue === undefined ||
        longitudeValue === null ||
        longitudeValue === '' ||
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90 ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180
      ) {
        throw new Error('Invalid station data in database');
      }

      return {
        id,
        name,
        image,
        address,
        location: { lat: latitude, lng: longitude },
      };
    });

    return res.json(stations);
  } catch (error) {
    console.error('Error fetching stations:', error);
    return res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.get('/get_shipping_fee', async (req, res) => {
  const distance = Number(req.query.distance);
  if (!Number.isFinite(distance) || distance < 0) {
    return res.status(400).json({ success: false, error_code: 'invalid_distance' });
  }

  const stationId = Number(req.query.station_id);
  const stationAddress = String(req.query.station_address ?? '');
  const isAnGiangStation =
    stationId === 3 ||
    /an giang/i.test(stationAddress);

  if (isAnGiangStation) {
    if (distance >= 0 && distance <= 8) {
      return res.json({ success: true, fee: 0 });
    }
    else {
      return res.json({ success: false, error_code: 'distance_over_limit' });
    }
  }

  if (distance > 20) {
    return res.json({ success: false, error_code: 'distance_over_limit' });
  }

  const fee =
    distance <= 3 ? 0 :
    distance <= 5 ? 15000 :
    distance <= 10 ? 20000 :
    distance <= 15 ? 35000 :
    45000;

  return res.json({ success: true, fee });
});

const paymentsByCode = new Map();

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN?.trim();
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID?.trim();
const NODERED_UPDATE_SHEET_URL =
  process.env.NODERED_UPDATE_SHEET_URL?.trim();
let telegramNotificationsDisabled = false;
let telegramConfigurationWarningLogged = false;

function normalizePaymentAmount(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  const text = String(value ?? '').trim();
  if (!text) return null;

  const numericValue = Number(text);
  if (Number.isFinite(numericValue)) return numericValue;

  const digitsOnly = text.replace(/[^0-9]/g, '');
  if (!digitsOnly) return null;
  return Number(digitsOnly);
}

function getBankOrderCode(payload) {
  const explicitCode = String(payload.code ?? payload.order_code ?? '').trim();
  const transferText = `${payload.content ?? ''} ${payload.description ?? ''}`;
  return (
    explicitCode.match(/\bTT\d{8}\b/i)?.[0] ??
    transferText.match(/\bTT\d{8}\b/i)?.[0] ??
    explicitCode
  );
}

function normalizeLocationCoordinates(latitude, longitude) {
  const hasLatitude = latitude !== undefined && latitude !== null && latitude !== '';
  const hasLongitude = longitude !== undefined && longitude !== null && longitude !== '';

  if (!hasLatitude && !hasLongitude) {
    return { valid: true, latitude: null, longitude: null };
  }
  if (!hasLatitude || !hasLongitude) {
    return { valid: false, latitude: null, longitude: null };
  }

  const normalizedLatitude = Number(latitude);
  const normalizedLongitude = Number(longitude);
  const valid =
    Number.isFinite(normalizedLatitude) &&
    normalizedLatitude >= -90 &&
    normalizedLatitude <= 90 &&
    Number.isFinite(normalizedLongitude) &&
    normalizedLongitude >= -180 &&
    normalizedLongitude <= 180;

  return valid
    ? {
        valid: true,
        latitude: normalizedLatitude,
        longitude: normalizedLongitude,
      }
    : { valid: false, latitude: null, longitude: null };
}

function normalizeOrderAmounts({ amount, order_amount, shipping_fee, total_amount }) {
  const totalAmount = Number(total_amount ?? amount);
  const submittedAmount = Number(amount ?? totalAmount);
  const orderAmount = Number(order_amount ?? totalAmount);
  const shippingFee = Number(shipping_fee ?? 0);
  const valid =
    Number.isSafeInteger(totalAmount) &&
    totalAmount > 0 &&
    submittedAmount === totalAmount &&
    Number.isSafeInteger(orderAmount) &&
    orderAmount >= 0 &&
    Number.isSafeInteger(shippingFee) &&
    shippingFee >= 0 &&
    orderAmount + shippingFee === totalAmount;

  return { valid, orderAmount, shippingFee, totalAmount };
}

function formatOrderAmounts(order) {
  const totalAmount = Number(order.total_amount ?? order.amount);
  const orderAmount = Number(order.order_amount ?? totalAmount);
  const shippingFee = Number(order.shipping_fee ?? 0);
  return [
    `Tiền hàng: ${orderAmount.toLocaleString('vi-VN')}đ`,
    `Phí vận chuyển: ${shippingFee.toLocaleString('vi-VN')}đ`,
    `Tổng thanh toán: ${totalAmount.toLocaleString('vi-VN')}đ`,
  ];
}

function getOrderQuantities(orderDetails) {
  return Object.entries(orderDetails || {}).map(([productName, quantity]) => {
    const normalizedQuantity = Number(quantity);
    if (!Number.isSafeInteger(normalizedQuantity) || normalizedQuantity <= 0) {
      throw new Error(`Invalid quantity for product: ${productName}`);
    }
    return { productName, quantity: normalizedQuantity };
  });
}

async function adjustProductStock(client, orderDetails, direction) {
  const quantities = getOrderQuantities(orderDetails);
  const isIncrease = direction === 'increase';

  for (const { productName, quantity } of quantities) {
    const result = await client.query(
      `UPDATE products
       SET stock = stock ${isIncrease ? '+' : '-'} $1
       WHERE product_name = $2${isIncrease ? '' : ' AND stock >= $1'}
       RETURNING product_name`,
      [quantity, productName]
    );

    if (result.rowCount === 0) {
      const error = new Error(`Unable to ${direction} stock for product: ${productName}`);
      error.code = 'stock_unavailable';
      throw error;
    }
  }
}

app.get('/new_order_code', async (req, res) => {
  const { user_id } = req.query;

  if (!user_id) {
    return res.json({ success: false, error_code: 'invalid_request' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [4488]);

    const result = await client.query(`
      SELECT COALESCE(MAX(CAST(SUBSTRING(order_code FROM 3) AS BIGINT)), 0) + 1 AS next_number
      FROM orders
      WHERE order_code ~ '^TT[0-9]+$'
    `);
    const orderCode = `TT${String(result.rows[0].next_number).padStart(8, '0')}`;

    await client.query(
      `INSERT INTO orders (order_code, order_state, user_id, amount)
       VALUES ($1, 'reserved', $2, 0)`,
      [orderCode, String(user_id)]
    );
    await client.query('COMMIT');

    res.json({ success: true, order_code: orderCode });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to reserve order code:', error);
    res.status(500).json({ success: false, error_code: 'db_error' });
  } finally {
    client.release();
  }
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function sendTelegramMessage(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    if (!telegramConfigurationWarningLogged) {
      console.warn('Telegram bot not configured; set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.');
      telegramConfigurationWarningLogged = true;
    }
    return;
  }
  if (telegramNotificationsDisabled) {
    return;
  }

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text,
          parse_mode: 'HTML',
        }),
      }
    );

    if (response.status === 401) {
      telegramNotificationsDisabled = true;
      console.error(
        'Telegram rejected TELEGRAM_BOT_TOKEN (401); notifications disabled. Set a valid bot token and restart the server.'
      );
      return;
    }

    if (!response.ok) {
      console.warn(
        `Failed to send Telegram notification (HTTP ${response.status}):`,
        await response.text()
      );
    }
  } catch (error) {
    console.warn('Failed to send Telegram notification:', error);
  }
}

async function sendCodOrderNotification(order) {
  const orderLines = Object.entries(order.order_details || {})
    .filter(([, quantity]) => Number.isFinite(Number(quantity)))
    .map(([name, quantity]) => `- ${escapeHtml(name)}: ${Number(quantity)}`)
    .join('\n');

  await sendTelegramMessage(
    [
      '📦 <b>Đơn hàng COD mới</b>',
      `Mã đơn: <code>${escapeHtml(order.order_code)}</code>`,
      `User ID: <code>${escapeHtml(order.user_id)}</code>`,
      ...formatOrderAmounts(order),
      order.receiver_name ? `Tên người nhận hàng: ${escapeHtml(order.receiver_name)}` : null,
      order.phone_number ? `SĐT: ${escapeHtml(order.phone_number)}` : null,
      order.note ? `Ghi chú: ${escapeHtml(order.note)}` : null,
      order.shipping_address ? `Địa chỉ: ${escapeHtml(order.shipping_address)}` : null,
      orderLines ? `Chi tiết đơn hàng:\n${orderLines}` : null,
    ]
      .filter(Boolean)
      .join('\n')
  );
}

async function sendOrderToSheet(order) {
  try {
    const url = new URL(NODERED_UPDATE_SHEET_URL);
    url.search = new URLSearchParams({
      order_code: String(order.order_code),
      order_details: JSON.stringify(order.order_details),
      user_id: String(order.user_id),
      receiver_name: String(order.receiver_name),
      phone_number: String(order.phone_number),
      shipping_address: String(order.shipping_address),
      total_amount: String(order.total_amount),
      note: String(order.note ?? ''),
      payment_method: String(order.payment_method),
    });
    const response = await fetch(url);
    if (!response.ok) {
      console.error(
        'Node-RED Sheet update failed:',
        response.status,
        await response.text()
      );
    }
  } catch (error) {
    console.error('Failed to send order to Node-RED:', error);
  }
}

function dispatchCodOrderNotifications(order) {
  void Promise.all([
    sendCodOrderNotification(order),
    sendOrderToSheet(order),
  ]).catch(error => {
    console.error('Failed to send COD order notifications:', error);
  });
}

async function confirmBankOrder(orderCode, transferAmount) {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const orderRes = await client.query(
      `SELECT * FROM orders WHERE order_code = $1 FOR UPDATE`,
      [orderCode]
    );

    if (orderRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return { success: false, error_code: 'order_not_found' };
    }

    const orderInfo = orderRes.rows[0];
    if (orderInfo.order_state === 'confirmed') {
      await client.query('COMMIT');
      return { success: true, message: 'Already confirmed' };
    }
    if (!['pending_bank', 'waiting for payment'].includes(orderInfo.order_state)) {
      await client.query('ROLLBACK');
      return { success: false, error_code: 'order_not_available' };
    }

    const expectedAmount = normalizePaymentAmount(orderInfo.amount);
    const actualTransferAmount = normalizePaymentAmount(transferAmount);
    if (
      expectedAmount === null ||
      actualTransferAmount === null ||
      expectedAmount !== actualTransferAmount
    ) {
      await client.query('ROLLBACK');
      return { success: false, error_code: 'wrong_payment_amount' };
    }

    if (!orderInfo.stock_reserved) {
      await adjustProductStock(client, orderInfo.order_details, 'decrease');
    }

    const result = await client.query(
      `UPDATE orders
       SET order_state = 'confirmed', stock_reserved = TRUE
       WHERE order_code = $1
       RETURNING *`,
      [orderCode]
    );
    await client.query('COMMIT');
    await updateZaloOrderStatus(orderInfo.checkout_order_id || orderCode, 'bank', 1);

    const order = result.rows[0];
    await sendOrderToSheet(order);
    const orderLines = Object.entries(order.order_details || {})
      .filter(([, quantity]) => Number.isFinite(Number(quantity)))
      .map(([name, quantity]) => `- ${escapeHtml(name)}: ${Number(quantity)}`)
      .join('\n');
    await sendTelegramMessage(
      [
        '✅ <b>Đơn hàng đã thanh toán</b>',
        `Mã đơn: <code>${escapeHtml(order.order_code)}</code>`,
        `User ID: <code>${escapeHtml(order.user_id)}</code>`,
        ...formatOrderAmounts(order),
        order.receiver_name ? `Tên người nhận hàng: ${escapeHtml(order.receiver_name)}` : null,
        order.phone_number ? `SĐT: ${escapeHtml(order.phone_number)}` : null,
        order.note ? `Ghi chú: ${escapeHtml(order.note)}` : null,
        order.shipping_address ? `Địa chỉ: ${escapeHtml(order.shipping_address)}` : null,
        orderLines ? `Chi tiết đơn hàng:\n${orderLines}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    );
    return { success: true };
  } catch (error) {
    if (client) {
      await client.query('ROLLBACK');
    }
    console.error('Failed to confirm bank order:', error);
    return {
      success: false,
      error_code: error.code === 'stock_unavailable' ? 'stock_unavailable' : 'db_error',
    };
  } finally {
    if (client) {
      client.release();
    }
  }
}

app.post('/webhooks', async (req, res) => {
  const payload = req.body ?? {};
  console.log('Received bank webhook:', payload);
  const code = getBankOrderCode(payload);
  const transferAmount = normalizePaymentAmount(
    payload.transferAmount ?? payload.transfer_amount ?? payload.amount
  );

  if (!code || transferAmount === null) {
    console.warn('Bank webhook is missing an order code or valid transfer amount:', {
      gateway: payload.gateway,
      code,
      transferAmount,
    });
    return res.status(400).json({ success: false, error_code: 'invalid_request' });
  }

  paymentsByCode.set(code, transferAmount);
  const result = await confirmBankOrder(code, transferAmount);
  if (
    !result.success &&
    (result.error_code === 'db_error' || result.error_code === 'stock_unavailable')
  ) {
    return res.status(500).json({ success: false, error_code: result.error_code });
  }
  if (!result.success && result.error_code !== 'order_not_available') {
    console.warn(`Bank payment webhook was not applied to ${code}:`, result.error_code);
  }
  res.json({ success: true });
});

app.get('/order_confirm', async (req, res) => {
  const { order_code } = req.query;

  if (!order_code) {
    return res.json({ success: false, error_code: 'invalid_request' });
  }

  let order;
  try {
    const orderResult = await pool.query(
      `SELECT order_state, payment_method, checkout_order_id, amount
       FROM orders
       WHERE order_code = $1`,
      [String(order_code)]
    );
    order = orderResult.rows[0];
  } catch (error) {
    console.error('Failed to check order confirmation:', error);
    return res.status(500).json({ success: false, error_code: 'db_error' });
  }

  if (order?.order_state === 'confirmed') {
    return res.json({ success: true });
  }

  if (
    order &&
    order.payment_method === 'BANK' &&
    order.checkout_order_id &&
    ['pending_bank', 'waiting for payment'].includes(order.order_state)
  ) {
    let zaloStatus;
    try {
      zaloStatus = await getZaloOrderStatus(String(order.checkout_order_id));
    } catch (error) {
      console.error(`Failed to retrieve Zalo payment status for ${order_code}:`, error);
      return res.status(502).json({ success: false, error_code: 'payment_status_unavailable' });
    }

    if (Number(zaloStatus.returnCode) === 0) {
      return res.json({ success: false, error_code: 'payment_pending' });
    }
    if (Number(zaloStatus.returnCode) !== 1) {
      return res.json({ success: false, error_code: 'payment_not_successful' });
    }
    if (
      !isZaloBankMethod(zaloStatus.method) ||
      normalizePaymentAmount(zaloStatus.amount) !== normalizePaymentAmount(order.amount)
    ) {
      return res.status(409).json({ success: false, error_code: 'payment_details_mismatch' });
    }

    const confirmation = await confirmBankOrder(
      String(order_code),
      normalizePaymentAmount(zaloStatus.amount)
    );
    if (confirmation.success) {
      return res.json({ success: true });
    }
    if (
      confirmation.error_code === 'db_error' ||
      confirmation.error_code === 'stock_unavailable'
    ) {
      return res.status(500).json({ success: false, error_code: confirmation.error_code });
    }
  }

  const transferAmount = paymentsByCode.get(String(order_code));
  if (transferAmount === undefined) {
    return res.json({
      success: false,
      error_code: order ? 'payment_pending' : 'order_not_found',
    });
  }

  const result = await confirmBankOrder(String(order_code), transferAmount);
  res.json(result);
});
// Add New Product endpoint
app.get('/add_product', async (req, res) => {
  const { name, price, originalPrice, stock, categoryId, image, detail } = req.query;

  if (!name || price === undefined) {
    return res.status(400).json({ success: false, error: 'Tên và giá sản phẩm là bắt buộc' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO products (product_name, discount_price, origin_price, stock, categoryid, image_src, detail, is_hidden)
       VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE)
       RETURNING id`,
      [
        name,
        price || 0,
        originalPrice || price || 0,
        stock || 0,
        categoryId || null,
        image || '',
        detail || ''
      ]
    );

    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    console.error('Lỗi khi thêm sản phẩm:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});
app.get('/order_cod', async (req, res) => {
  const {
    order_code,
    amount,
    order_amount,
    shipping_fee,
    total_amount,
    shipping_address,
    location_latitude,
    location_longitude,
    receiver_name,
    phone_number,
    note,
    user_id,
    order,
    order_state,
  } = req.query;
  const location = normalizeLocationCoordinates(location_latitude, location_longitude);
  const amounts = normalizeOrderAmounts({ amount, order_amount, shipping_fee, total_amount });

  if (!amounts.valid || !user_id || !order || order_state !== 'cod' || !location.valid) {
    return res.json({ success: false, error_code: 'invalid_request' });
  }

  let orderBreakdown;
  try {
    orderBreakdown = JSON.parse(order);
  } catch (error) {
    return res.json({ success: false, error_code: 'invalid_order' });
  }

  if (!orderBreakdown || typeof orderBreakdown !== 'object' || Array.isArray(orderBreakdown)) {
    return res.json({ success: false, error_code: 'invalid_order' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [4488]);

    let targetOrderCode = order_code ? String(order_code) : null;
    if (!targetOrderCode) {
      const nextCodeResult = await client.query(`
        SELECT COALESCE(MAX(CAST(SUBSTRING(order_code FROM 3) AS BIGINT)), 0) + 1 AS next_number
        FROM orders
        WHERE order_code ~ '^TT[0-9]+$'
      `);
      targetOrderCode = `TT${String(nextCodeResult.rows[0].next_number).padStart(8, '0')}`;
    }

    const existingOrder = await client.query(
      'SELECT order_state FROM orders WHERE order_code = $1 FOR UPDATE',
      [targetOrderCode]
    );

    if (existingOrder.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.json({ success: false, error_code: 'order_not_available' });
    }

    await client.query(
      `INSERT INTO orders (order_code, order_state, user_id, amount, total_amount, order_amount, shipping_fee, shipping_address, location_latitude, location_longitude, receiver_name, phone_number, note, order_details, payment_method, stock_reserved)
       VALUES ($1, 'cod', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'COD', TRUE)`,
      [targetOrderCode, String(user_id), amounts.totalAmount, amounts.totalAmount, amounts.orderAmount, amounts.shippingFee, shipping_address, location.latitude, location.longitude, receiver_name, phone_number, String(note ?? '').slice(0, 100), orderBreakdown]
    );
    await adjustProductStock(client, orderBreakdown, 'decrease');

    await client.query('COMMIT');
    const savedOrder = {
      order_code: targetOrderCode,
      user_id: String(user_id),
      amount: amounts.totalAmount,
      total_amount: amounts.totalAmount,
      order_amount: amounts.orderAmount,
      shipping_fee: amounts.shippingFee,
      receiver_name: String(receiver_name).slice(0, 255),
      phone_number: String(phone_number).slice(0, 50),
      note: String(note ?? '').slice(0, 100),
      shipping_address: String(shipping_address).slice(0, 500),
      order_details: orderBreakdown,
      payment_method: 'COD',
    };
    res.json({ success: true, order_code: targetOrderCode });
    dispatchCodOrderNotifications(savedOrder);
  } catch (dbError) {
    if (client) {
      await client.query('ROLLBACK');
    }
    console.error('Failed to save COD order to database:', dbError);
    if (dbError.code === 'stock_unavailable') {
      return res.status(409).json({ success: false, error_code: 'stock_unavailable' });
    }
    res.status(500).json({ success: false, error_code: 'db_error' });
  } finally {
    if (client) {
      client.release();
    }
  }
});
app.get('/order_paying', async (req, res) => {
  const {
    order_code,
    amount,
    order_amount,
    shipping_fee,
    total_amount,
    shipping_address,
    location_latitude,
    location_longitude,
    receiver_name,
    phone_number,
    note,
    user_id,
    order,
  } = req.query;
  const location = normalizeLocationCoordinates(location_latitude, location_longitude);
  const amounts = normalizeOrderAmounts({ amount, order_amount, shipping_fee, total_amount });
  console.log(`Order ${order_code} setting to Wait for Paying`)
  
  if (!order_code || !amounts.valid || !location.valid) {
    return res.json({ success: false, error_code: 'invalid_request' });
  }

  let orderBreakdown = {};
  if (order) {
    try {
      orderBreakdown = JSON.parse(order);
    } catch (error) {
      console.warn('Failed to parse order breakdown:', error);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existingOrder = await client.query(
      'SELECT order_state, stock_reserved FROM orders WHERE order_code = $1 FOR UPDATE',
      [String(order_code)]
    );

    if (existingOrder.rowCount === 0) {
      await client.query(
        `INSERT INTO orders (order_code, order_state, user_id, amount, total_amount, order_amount, shipping_fee, shipping_address, location_latitude, location_longitude, receiver_name, phone_number, note, order_details, payment_method, stock_reserved)
         VALUES ($1, 'waiting for payment', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'BANK', TRUE)`,
        [order_code, user_id, amounts.totalAmount, amounts.totalAmount, amounts.orderAmount, amounts.shippingFee, shipping_address, location.latitude, location.longitude, receiver_name, phone_number, String(note ?? '').slice(0, 100), orderBreakdown]
      );
      await adjustProductStock(client, orderBreakdown, 'decrease');
    } else if (existingOrder.rows[0].order_state === 'reserved') {
      await adjustProductStock(client, orderBreakdown, 'decrease');
      await client.query(
        `UPDATE orders
         SET order_state = 'waiting for payment', user_id = $2, amount = $3,
             total_amount = $4, order_amount = $5, shipping_fee = $6,
             shipping_address = $7, location_latitude = $8, location_longitude = $9,
             receiver_name = $10, phone_number = $11,
             note = $12, order_details = $13, payment_method = 'BANK',
             stock_reserved = TRUE
         WHERE order_code = $1`,
        [order_code, user_id, amounts.totalAmount, amounts.totalAmount, amounts.orderAmount, amounts.shippingFee, shipping_address, location.latitude, location.longitude, receiver_name, phone_number, String(note ?? '').slice(0, 100), orderBreakdown]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (dbError) {
    await client.query('ROLLBACK');
    console.error('Failed to save order to database:', dbError);
    if (dbError.code === 'stock_unavailable') {
      return res.status(409).json({ success: false, error_code: 'stock_unavailable' });
    }
    res.status(500).json({ success: false, error_code: 'db_error' });
  } finally {
    client.release();
  }
});

app.get('/download_qr', async (req, res) => {
  const { amount, order_code } = req.query;

  if (!amount || !order_code) {
    return res.status(400).json({ success: false, error: 'missing amount or order_code' });
  }

  try {
    const qrUrl = new URL('https://vietqr.app/img');
    qrUrl.searchParams.set('acc', BANK_ACCOUNT_NUMBER);
    qrUrl.searchParams.set('bank', BANK_CODE);
    qrUrl.searchParams.set('amount', String(amount));
    qrUrl.searchParams.set('des', `Thanh toan don hang ${order_code}`);
    qrUrl.searchParams.set('template', 'compact');

    const response = await fetch(qrUrl);
    if (!response.ok) {
      return res.status(502).json({ success: false, error: 'qr_provider_failed' });
    }

    const image = Buffer.from(await response.arrayBuffer());
    res.set('Content-Type', response.headers.get('content-type') || 'image/png');
    res.set('Content-Disposition', `attachment; filename="ma-qr-${String(order_code).replace(/[^a-zA-Z0-9_-]/g, '_')}.png"`);
    res.send(image);
  } catch (error) {
    console.error('Error downloading QR:', error);
    res.status(502).json({ success: false, error: 'qr_download_failed' });
  }
});

// --- NEW ENDPOINT: GET ORDERS BY USER ID ---
app.get('/get_orders_by_user_id', async (req, res) => {
  const { user_id } = req.query;

  if (!user_id) {
    return res.status(400).json({ success: false, error: 'missing user_id' });
  }

  try {
    const legacyDemoUserIds = ['DEMO_ID', 'unknown', 'undefined'];
    const userIds = legacyDemoUserIds.includes(String(user_id))
      ? legacyDemoUserIds
      : [String(user_id)];
    const result = await pool.query(
      `SELECT * FROM orders
       WHERE user_id = ANY($1::text[]) AND order_state <> 'reserved'
       ORDER BY created_at DESC`,
      [userIds]
    );
    res.json({ success: true, orders: result.rows });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Ensure 'is_hidden' column exists in products table
pool.query(`
  ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE;
  CREATE INDEX IF NOT EXISTS products_product_name_idx ON products (product_name);
`)
  .catch(err => console.error("Error adding is_hidden column:", err));

// Update existing /get_product_details query to include is_hidden
app.get('/get_product_details', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        id,
        categoryid AS "categoryId",
        product_name AS name,
        stock,
        discount_price AS price,
        origin_price AS "originalPrice",
        image_src AS image,
        detail,
        COALESCE(is_hidden, FALSE) AS "isHidden"
      FROM products
      ORDER BY id;
    `);

    return res.json(result.rows.map((product) => ({
      ...product,
      id: Number(product.id),
      categoryId: Number(product.categoryId),
      stock: Number(product.stock),
      price: Number(product.price),
      originalPrice: Number(product.originalPrice),
      isHidden: Boolean(product.isHidden)
    })));
  } catch (error) {
    console.error('Error get product details:', error);
    return res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Toggle Show / Hide Product endpoint
app.get('/toggle_product_visibility', async (req, res) => {
  const { id, is_hidden } = req.query;
  if (!id || is_hidden === undefined) {
    return res.status(400).json({ success: false, error: 'Missing id or is_hidden state' });
  }

  try {
    const hideBool = is_hidden === 'true';
    await pool.query(`UPDATE products SET is_hidden = $1 WHERE id = $2`, [hideBool, id]);
    res.json({ success: true });
  } catch (error) {
    console.error('Error toggling product visibility:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Update Product Details endpoint
app.get('/update_product_details', async (req, res) => {
  const { id, name, price, originalPrice, stock, detail } = req.query;

  if (!id) {
    return res.status(400).json({ success: false, error: 'Missing product ID' });
  }

  try {
    await pool.query(
      `UPDATE products 
       SET product_name = COALESCE($1, product_name),
           discount_price = COALESCE($2, discount_price),
           origin_price = COALESCE($3, origin_price),
           stock = COALESCE($4, stock),
           detail = COALESCE($5, detail)
       WHERE id = $6`,
      [name, price, originalPrice, stock, detail, id]
    );

    res.json({ success: true });
  } catch (error) {
    console.error('Error updating product details:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/update_order_delivery', async (req, res) => {
  const {
    order_code,
    user_id,
    shipping_address,
    location_latitude,
    location_longitude,
    receiver_name,
    phone_number,
  } = req.body;
  const location = normalizeLocationCoordinates(location_latitude, location_longitude);

  if (!order_code || !user_id || !shipping_address || !receiver_name || !phone_number || !location.valid) {
    return res.status(400).json({ success: false, error: 'missing delivery information' });
  }

  try {
    const result = await pool.query(
      `UPDATE orders
       SET shipping_address = $3, receiver_name = $4, phone_number = $5,
           location_latitude = $6, location_longitude = $7
       WHERE order_code = $1 AND user_id = $2 AND order_state = 'waiting for payment'
       RETURNING order_code`,
      [
        String(order_code),
        String(user_id),
        String(shipping_address).slice(0, 500),
        String(receiver_name).slice(0, 255),
        String(phone_number).slice(0, 50),
        location.latitude,
        location.longitude,
      ]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'order_not_found_or_not_pending' });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Error updating order delivery:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});
// Ensure this key matches the one used in your /get_mac endpoint
const ZALO_PRIVATE_KEY = "02734bfb557f0a93d3b741a45292e16f";
const ZALO_APP_ID = "969578349712450924"; // Replace with your Mini App ID

function safeEqualHex(value, expected) {
  if (
    typeof value !== 'string' ||
    !/^[a-f0-9]+$/i.test(value) ||
    value.length !== expected.length
  ) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'));
}

function isZaloBankMethod(method) {
  return method === 'BANK' || method === 'BANK_SANDBOX';
}

async function getZaloOrderStatus(orderId) {
  const macData = `appId=${ZALO_APP_ID}&orderId=${orderId}&privateKey=${ZALO_PRIVATE_KEY}`;
  const mac = CryptoJS.HmacSHA256(macData, ZALO_PRIVATE_KEY).toString();
  const url = new URL('https://payment-mini.zalo.me/api/transaction/get-status');
  url.search = new URLSearchParams({
    orderId: String(orderId),
    appId: ZALO_APP_ID,
    mac,
  });

  const response = await fetch(url);
  const status = await response.json();
  if (!response.ok) {
    throw new Error(status.returnMessage || `Zalo returned HTTP ${response.status}`);
  }
  return status;
}

function isValidZaloPaymentCallback(data, mac, overallMac) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }

  const macData = [
    `appId=${data.appId}`,
    `amount=${data.amount}`,
    `description=${data.description}`,
    `orderId=${data.orderId}`,
    `message=${data.message}`,
    `resultCode=${data.resultCode}`,
    `transId=${data.transId}`,
  ].join('&');
  const overallMacData = Object.keys(data)
    .sort()
    .map((key) => `${key}=${data[key]}`)
    .join('&');
  const expectedMac = CryptoJS.HmacSHA256(macData, ZALO_PRIVATE_KEY).toString();
  const expectedOverallMac = CryptoJS.HmacSHA256(
    overallMacData,
    ZALO_PRIVATE_KEY
  ).toString();

  return (
    safeEqualHex(mac, expectedMac) &&
    safeEqualHex(overallMac, expectedOverallMac)
  );
}

async function updateZaloOrderStatus(orderId, method, resultCode = 1) {
  try {
    // Generate MAC for updateOrderStatus
    const dataStr = `appId=${ZALO_APP_ID}&orderId=${orderId}&resultCode=${resultCode}&privateKey=${ZALO_PRIVATE_KEY}`;
    const mac = CryptoJS.HmacSHA256(dataStr, ZALO_PRIVATE_KEY).toString();

    // Determine correct endpoint based on method
    const endpointType = method === 'cod' ? 'cod-callback-payment' : 'bank-callback-payment';
    const url = `https://payment-mini.zalo.me/api/transaction/${ZALO_APP_ID}/${endpointType}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: ZALO_APP_ID,
        orderId: String(orderId),
        resultCode: Number(resultCode),
        mac: mac
      })
    });
    const responseData = await response.json();
    if (!response.ok || (responseData.err ?? responseData.error) !== 0) {
      throw new Error(responseData.msg || `Zalo returned HTTP ${response.status}`);
    }
    console.log(`Updated Zalo order status for ${orderId}`);
    return true;
  } catch (err) {
    console.error(`Failed to update Zalo order status for ${orderId}:`, err);
    return false;
  }
}
app.post('/checkout_order_link', async (req, res) => {
  const { order_code, checkout_order_id, method } = req.body || {};
  if (!order_code || !checkout_order_id) {
    return res.status(400).json({ success: false, error: 'missing order identifiers' });
  }
  if (method !== undefined && !['BANK', 'COD'].includes(method)) {
    return res.status(400).json({ success: false, error: 'invalid payment method' });
  }

  try {
    const result = await pool.query(
      `WITH target AS (
         SELECT order_code, order_state
         FROM orders
         WHERE order_code = $1
           AND order_state IN ('reserved', 'waiting for payment', 'pending_bank', 'cod')
           AND (
             checkout_order_id IS NULL OR checkout_order_id = $2
             OR order_state IN ('waiting for payment', 'pending_bank')
             OR (order_state = 'reserved' AND $3 = 'COD')
           )
         FOR UPDATE
       ), updated AS (
         UPDATE orders AS order_row
         SET checkout_order_id = $2
         FROM target
         WHERE order_row.order_code = target.order_code
         RETURNING order_row.*
       )
       SELECT * FROM updated`,
      [String(order_code), String(checkout_order_id), method]
    );
    if (result.rowCount === 0) {
      return res.status(409).json({ success: false, error: 'order_not_available' });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Failed to link Checkout order:', error);
    res.status(500).json({ success: false, error: 'database_error' });
  }
});
app.post('/confirm_checkout_payment', async (req, res) => {
  const { order_code, checkout_order_id, user_id } = req.body || {};
  if (!order_code || !checkout_order_id || !user_id) {
    return res.status(400).json({ success: false, error_code: 'invalid_request' });
  }

  let client;
  try {
    const pendingOrder = await pool.query(
      `SELECT order_state, payment_method, amount
       FROM orders
       WHERE order_code = $1 AND checkout_order_id = $2 AND user_id = $3`,
      [String(order_code), String(checkout_order_id), String(user_id)]
    );
    if (pendingOrder.rowCount === 0) {
      return res.status(409).json({ success: false, error_code: 'order_not_available' });
    }

    if (pendingOrder.rows[0].order_state === 'confirmed') {
      return res.json({ success: true, order_code: String(order_code) });
    }
    if (
      pendingOrder.rows[0].payment_method !== 'BANK' ||
      !['pending_bank', 'waiting for payment'].includes(pendingOrder.rows[0].order_state)
    ) {
      return res.status(409).json({ success: false, error_code: 'order_not_pending' });
    }

    const zaloStatus = await getZaloOrderStatus(String(checkout_order_id));
    if (Number(zaloStatus.returnCode) !== 1) {
      return res.status(409).json({
        success: false,
        error_code:
          Number(zaloStatus.returnCode) === 0
            ? 'payment_pending'
            : 'payment_not_successful',
      });
    }
    if (
      !isZaloBankMethod(zaloStatus.method) ||
      normalizePaymentAmount(zaloStatus.amount) !==
        normalizePaymentAmount(pendingOrder.rows[0].amount)
    ) {
      return res.status(409).json({ success: false, error_code: 'payment_details_mismatch' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    const orderResult = await client.query(
      `SELECT * FROM orders
       WHERE order_code = $1 AND checkout_order_id = $2 AND user_id = $3
       FOR UPDATE`,
      [String(order_code), String(checkout_order_id), String(user_id)]
    );
    if (orderResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error_code: 'order_not_available' });
    }

    const orderInfo = orderResult.rows[0];
    if (orderInfo.order_state === 'confirmed') {
      await client.query('COMMIT');
      return res.json({ success: true, order_code: String(order_code) });
    }
    if (
      orderInfo.payment_method !== 'BANK' ||
      !['pending_bank', 'waiting for payment'].includes(orderInfo.order_state)
    ) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error_code: 'order_not_pending' });
    }

    if (!orderInfo.stock_reserved) {
      await adjustProductStock(client, orderInfo.order_details, 'decrease');
    }
    await client.query(
      `UPDATE orders
       SET order_state = 'confirmed', stock_reserved = TRUE
       WHERE order_code = $1`,
      [String(order_code)]
    );
    await client.query('COMMIT');

    await sendOrderToSheet(orderInfo);
    await updateZaloOrderStatus(String(checkout_order_id), 'bank', 1);
    const orderLines = Object.entries(orderInfo.order_details || {})
      .filter(([, quantity]) => Number.isFinite(Number(quantity)))
      .map(([name, quantity]) => `- ${escapeHtml(name)}: ${Number(quantity)}`)
      .join('\n');
    await sendTelegramMessage(
      [
        '✅ <b>Đơn hàng đã thanh toán</b>',
        `Mã đơn: <code>${escapeHtml(orderInfo.order_code)}</code>`,
        `User ID: <code>${escapeHtml(orderInfo.user_id)}</code>`,
        ...formatOrderAmounts(orderInfo),
        orderInfo.receiver_name ? `Tên người nhận hàng: ${escapeHtml(orderInfo.receiver_name)}` : null,
        orderInfo.phone_number ? `SĐT: ${escapeHtml(orderInfo.phone_number)}` : null,
        orderInfo.note ? `Ghi chú: ${escapeHtml(orderInfo.note)}` : null,
        orderInfo.shipping_address ? `Địa chỉ: ${escapeHtml(orderInfo.shipping_address)}` : null,
        orderLines ? `Chi tiết đơn hàng:\n${orderLines}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    );
    res.json({ success: true, order_code: String(order_code) });
  } catch (error) {
    if (client) {
      await client.query('ROLLBACK');
    }
    console.error('Failed to confirm Checkout payment:', error);
    if (error.code === 'stock_unavailable') {
      return res.status(409).json({ success: false, error_code: 'stock_unavailable' });
    }
    res.status(500).json({ success: false, error_code: 'db_error' });
  } finally {
    client?.release();
  }
});
app.post('/order_cod', async (req, res) => {
  const {
    order_code,
    checkout_order_id,
    amount,
    order_amount,
    shipping_fee,
    total_amount,
    shipping_address,
    location_latitude,
    location_longitude,
    receiver_name,
    phone_number,
    note,
    user_id,
    order,
  } = req.body || {};
  const amounts = normalizeOrderAmounts({ amount, order_amount, shipping_fee, total_amount });
  const location = normalizeLocationCoordinates(location_latitude, location_longitude);

  if (
    !order_code ||
    !checkout_order_id ||
    !user_id ||
    !amounts.valid ||
    !shipping_address ||
    !location.valid ||
    !receiver_name ||
    !phone_number ||
    !order ||
    typeof order !== 'object' ||
    Array.isArray(order) ||
    Object.keys(order).length === 0
  ) {
    return res.status(400).json({ success: false, error_code: 'invalid_request' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existingOrder = await client.query(
      `SELECT * FROM orders WHERE order_code = $1 FOR UPDATE`,
      [String(order_code)]
    );
    if (
      existingOrder.rowCount === 0 ||
      existingOrder.rows[0].user_id !== String(user_id) ||
      existingOrder.rows[0].checkout_order_id !== String(checkout_order_id)
    ) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error_code: 'order_not_available' });
    }

    const currentOrder = existingOrder.rows[0];
    if (
      currentOrder.order_state === 'cod' &&
      currentOrder.order_details &&
      Object.keys(currentOrder.order_details).length > 0
    ) {
      await client.query('COMMIT');
      return res.json({ success: true, order_code: String(order_code) });
    }
    if (!['reserved', 'cod'].includes(currentOrder.order_state)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error_code: 'order_not_available' });
    }

    if (!currentOrder.stock_reserved) {
      await adjustProductStock(client, order, 'decrease');
    }
    await client.query(
      `UPDATE orders
       SET order_state = 'cod', amount = $3, total_amount = $4,
           order_amount = $5, shipping_fee = $6, shipping_address = $7,
           location_latitude = $8, location_longitude = $9,
           receiver_name = $10, phone_number = $11, note = $12,
           order_details = $13, payment_method = 'COD', stock_reserved = TRUE
       WHERE order_code = $1 AND user_id = $2`,
      [
        String(order_code),
        String(user_id),
        amounts.totalAmount,
        amounts.totalAmount,
        amounts.orderAmount,
        amounts.shippingFee,
        String(shipping_address).slice(0, 500),
        location.latitude,
        location.longitude,
        String(receiver_name).slice(0, 255),
        String(phone_number).slice(0, 50),
        String(note ?? '').slice(0, 100),
        order,
      ]
    );

    await client.query('COMMIT');
    const savedOrder = {
      order_code: String(order_code),
      user_id: String(user_id),
      amount: amounts.totalAmount,
      total_amount: amounts.totalAmount,
      order_amount: amounts.orderAmount,
      shipping_fee: amounts.shippingFee,
      receiver_name: String(receiver_name).slice(0, 255),
      phone_number: String(phone_number).slice(0, 50),
      note: String(note ?? '').slice(0, 100),
      shipping_address: String(shipping_address).slice(0, 500),
      order_details: order,
      payment_method: 'COD',
    };
    res.json({ success: true, order_code: String(order_code) });
    dispatchCodOrderNotifications(savedOrder);
  } catch (dbError) {
    await client.query('ROLLBACK');
    console.error('Failed to save COD order to database:', dbError);
    if (dbError.code === 'stock_unavailable') {
      return res.status(409).json({ success: false, error_code: 'stock_unavailable' });
    }
    res.status(500).json({ success: false, error_code: 'db_error' });
  } finally {
    client.release();
  }
});
app.post('/order_pending_bank', async (req, res) => {
  const {
    order_code,
    amount,
    order_amount,
    shipping_fee,
    total_amount,
    shipping_address,
    location_latitude,
    location_longitude,
    receiver_name,
    phone_number,
    note,
    user_id,
    order,
  } = req.body || {};
  const amounts = normalizeOrderAmounts({ amount, order_amount, shipping_fee, total_amount });
  const location = normalizeLocationCoordinates(location_latitude, location_longitude);

  if (
    !order_code ||
    !user_id ||
    !amounts.valid ||
    !shipping_address ||
    !location.valid ||
    !receiver_name ||
    !phone_number ||
    !order ||
    typeof order !== 'object' ||
    Array.isArray(order) ||
    Object.keys(order).length === 0
  ) {
    return res.status(400).json({ success: false, error_code: 'invalid_request' });
  }

  let client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existingOrder = await client.query(
      `SELECT order_state, user_id, stock_reserved, order_details
       FROM orders WHERE order_code = $1 FOR UPDATE`,
      [String(order_code)]
    );

    if (
      existingOrder.rowCount === 0 ||
      existingOrder.rows[0].user_id !== String(user_id)
    ) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error_code: 'order_not_available' });
    }

    const currentOrder = existingOrder.rows[0];
    if (!['reserved', 'pending_bank'].includes(currentOrder.order_state)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error_code: 'order_not_available' });
    }

    const hasSavedOrderDetails =
      currentOrder.order_details &&
      typeof currentOrder.order_details === 'object' &&
      Object.keys(currentOrder.order_details).length > 0;
    if (
      currentOrder.order_state === 'pending_bank' &&
      currentOrder.stock_reserved &&
      hasSavedOrderDetails
    ) {
      await client.query('COMMIT');
    } else {
      if (!currentOrder.stock_reserved) {
        await adjustProductStock(client, order, 'decrease');
      }
      await client.query(
        `UPDATE orders
         SET order_state = 'pending_bank', amount = $3, total_amount = $4,
             order_amount = $5, shipping_fee = $6, shipping_address = $7,
             location_latitude = $8, location_longitude = $9,
             receiver_name = $10, phone_number = $11, note = $12,
             order_details = $13, payment_method = 'BANK', stock_reserved = TRUE
         WHERE order_code = $1 AND user_id = $2`,
        [
          String(order_code),
          String(user_id),
          amounts.totalAmount,
          amounts.totalAmount,
          amounts.orderAmount,
          amounts.shippingFee,
          String(shipping_address).slice(0, 500),
          location.latitude,
          location.longitude,
          String(receiver_name).slice(0, 255),
          String(phone_number).slice(0, 50),
          String(note ?? '').slice(0, 100),
          order,
        ]
      );

      await client.query('COMMIT');
    }
    client.release();
    client = null;
    res.json({ success: true, order_code: String(order_code) });

    const transferAmount = paymentsByCode.get(String(order_code));
    if (transferAmount !== undefined) {
      void confirmBankOrder(String(order_code), transferAmount).then((result) => {
        if (!result.success && result.error_code !== 'order_not_available') {
          console.warn(
            `Bank payment confirmation was not applied to ${order_code}:`,
            result.error_code
          );
        }
      }).catch((error) => {
        console.error(`Failed to confirm bank payment for ${order_code}:`, error);
      });
    }
  } catch (dbError) {
    if (client) {
      await client.query('ROLLBACK');
    }
    console.error('Failed to save pending bank order:', dbError);
    if (dbError.code === 'stock_unavailable') {
      return res.status(409).json({ success: false, error_code: 'stock_unavailable' });
    }
    res.status(500).json({ success: false, error_code: 'db_error' });
  } finally {
    if (client) {
      client.release();
    }
  }
});
// --- Zalo Checkout SDK Webhook: COD ---
app.post('/cod', async (req, res) => {
  
  try {
    const { data, mac } = req.body || {};
    if (!data || !mac) {
      return res.json({ returnCode: 0, returnMessage: 'Missing payload' });
    }

    const { appId, orderId, method } = data;
    
    // 1. Zalo MAC generation logic for Checkout SDK notify webhook
    const dataStr = `appId=${appId}&orderId=${orderId}&method=${method}`;
    const generatedMac = CryptoJS.HmacSHA256(dataStr, ZALO_PRIVATE_KEY).toString();

    // 2. Validate MAC to ensure request is genuinely from Zalo
    if (appId !== ZALO_APP_ID || method !== 'COD' || !safeEqualHex(generatedMac, mac)) {
      return res.json({ returnCode: 0, returnMessage: 'Mac validation failed' });
    }

    const orderRes = await pool.query(
      `SELECT order_code FROM orders WHERE checkout_order_id = $1`,
      [String(orderId)]
    );
    if (orderRes.rowCount === 0) {
      return res.json({ returnCode: 0, returnMessage: 'Order not found' });
    }

    // Persist COD only after the client confirms the Checkout transaction.
    // 4. Return exact success payload required by Zalo
    return res.json({ returnCode: 1, returnMessage: 'success' });
  } catch (error) {
    console.error('Error in /cod webhook:', error);
    return res.json({ returnCode: 0, returnMessage: 'Server error' });
  }
});


// --- Zalo Checkout SDK Webhook: BANK ---
app.post('/bank', async (req, res) => {
  try {
    const { data, mac } = req.body || {};
    if (!data || !mac) {
      return res.json({ returnCode: 0, returnMessage: 'Missing payload' });
    }

    const { appId, orderId, method } = data;
    
    // 1. Zalo MAC generation logic for Checkout SDK notify webhook
    const dataStr = `appId=${appId}&orderId=${orderId}&method=${method}`;
    const generatedMac = CryptoJS.HmacSHA256(dataStr, ZALO_PRIVATE_KEY).toString();

    // 2. Validate MAC
    if (appId !== ZALO_APP_ID || !isZaloBankMethod(method) || !safeEqualHex(generatedMac, mac)) {
      return res.json({ returnCode: 0, returnMessage: 'Mac validation failed' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const orderRes = await client.query(
        `SELECT order_code, order_state FROM orders WHERE checkout_order_id = $1 FOR UPDATE`,
        [orderId]
      );

      if (orderRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.json({ returnCode: 0, returnMessage: 'Order not found' });
      }
      await client.query(
        `UPDATE orders
         SET order_state = CASE
           WHEN order_state = 'reserved' THEN 'pending_bank'
           ELSE order_state
         END
         WHERE order_code = $1`,
        [orderRes.rows[0].order_code]
      );
      await client.query('COMMIT');
    } catch (dbError) {
      await client.query('ROLLBACK');
      throw dbError;
    } finally {
      client.release();
    }

    // 4. Return exact success payload required by Zalo
    return res.json({ returnCode: 1, returnMessage: 'success' });
  } catch (error) {
    console.error('Error in /bank webhook:', error);
    return res.json({ returnCode: 0, returnMessage: 'Server error' });
  }
});

app.post('/', async (req, res) => {
  const { data, mac, overallMac } = req.body || {};
  if (!isValidZaloPaymentCallback(data, mac, overallMac)) {
    return res.status(400).json({ returnCode: 0, returnMessage: 'Invalid callback signature' });
  }

  const orderId = String(data.orderId ?? '');
  const resultCode = Number(data.resultCode);
  const callbackAmount = normalizePaymentAmount(data.amount);
  if (
    String(data.appId) !== ZALO_APP_ID ||
    !orderId ||
    !isZaloBankMethod(data.method) ||
    ![-1, 1].includes(resultCode) ||
    callbackAmount === null
  ) {
    return res.status(400).json({ returnCode: 0, returnMessage: 'Invalid callback data' });
  }

  try {
    const orderResult = await pool.query(
      `SELECT order_code, order_state, payment_method, amount
       FROM orders
       WHERE checkout_order_id = $1`,
      [orderId]
    );
    if (orderResult.rowCount === 0) {
      return res.status(404).json({ returnCode: 0, returnMessage: 'Order not found' });
    }

    const order = orderResult.rows[0];
    if (
      order.payment_method !== 'BANK' ||
      normalizePaymentAmount(order.amount) !== callbackAmount
    ) {
      return res.status(400).json({ returnCode: 0, returnMessage: 'Payment details mismatch' });
    }

    if (resultCode === 1 && order.order_state !== 'confirmed') {
      const confirmation = await confirmBankOrder(order.order_code, callbackAmount);
      if (!confirmation.success) {
        console.error(
          `Zalo payment callback could not confirm ${order.order_code}:`,
          confirmation.error_code
        );
        return res.status(500).json({ returnCode: 0, returnMessage: 'Order confirmation failed' });
      }
    }

    return res.json({ returnCode: 1, returnMessage: 'success' });
  } catch (error) {
    console.error('Error handling Zalo payment callback:', error);
    return res.status(500).json({ returnCode: 0, returnMessage: 'Server error' });
  }
});

app.get('/get_mac', async (req, res) => {
  const { body } = req.query;

  if (!body) {
    return res.status(400).json({ success: false, error: 'Missing body parameter' });
  }

  // Ensure you paste your actual private key from the Zalo platform here
  
  try {
    // 1. Parse the stringified payload sent from the frontend back into an object
    const params = JSON.parse(body);

    // 2. Sort keys and construct the dataMac string exactly as Zalo requires
    const dataMac = Object.keys(params)
      .sort() // Sort keys alphabetically
      .map(
        (key) =>
          `${key}=${
            typeof params[key] === "object"
              ? JSON.stringify(params[key])
              : params[key]
          }`
      ) // Format as "key=value" (stringifying nested objects/arrays like 'item')
      .join("&"); // Join with "&"

    console.log(`String to hash: ${dataMac}`);

    // 3. Generate the MAC using HmacSHA256
    const mac = CryptoJS.HmacSHA256(
      dataMac,
      ZALO_PRIVATE_KEY
    ).toString();
    
    console.log(`Generated Mac: ${mac}`);
    
    // Serve the MAC back to the frontend as a JSON response
    res.json({ success: true, mac: mac });
  } catch (e) {
    console.error('Error generating MAC:', e);
    res.status(500).json({ success: false, error: 'Failed to generate MAC' });
  }
});

app.get('/delete_order', async (req, res) => {
  const { order_code, user_id } = req.query;

  if (!order_code) {
    return res.status(400).json({ success: false, error: 'missing order_code' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Build query depending on whether user_id is passed (admin vs client)
    const selectQuery = user_id
      ? `SELECT * FROM orders
         WHERE order_code = $1 AND user_id = $2 AND order_state IN ('waiting for payment', 'pending_bank', 'cod')
         FOR UPDATE`
      : `SELECT * FROM orders
         WHERE order_code = $1 AND order_state IN ('waiting for payment', 'pending_bank', 'cod')
         FOR UPDATE`;
    
    const params = user_id ? [String(order_code), String(user_id)] : [String(order_code)];
    const orderResult = await client.query(selectQuery, params);

    if (orderResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'order_not_found_or_not_pending' });
    }

    // Restore reserved stock if item was reserved
    if (orderResult.rows[0].stock_reserved) {
      await adjustProductStock(client, orderResult.rows[0].order_details, 'increase');
    }

    const deleteQuery = user_id
      ? `DELETE FROM orders
         WHERE order_code = $1 AND user_id = $2 AND order_state IN ('waiting for payment', 'pending_bank', 'cod')`
      : `DELETE FROM orders
         WHERE order_code = $1 AND order_state IN ('waiting for payment', 'pending_bank', 'cod')`;

    await client.query(deleteQuery, params);
    await client.query('COMMIT');

    const deletedOrder = orderResult.rows[0];
    const orderLines = Object.entries(deletedOrder.order_details || {})
      .filter(([, quantity]) => Number.isFinite(Number(quantity)))
      .map(([name, quantity]) => `- ${escapeHtml(name)}: ${Number(quantity)}`)
      .join('\n');
    await sendTelegramMessage(
      [
        '❌ <b>Đơn hàng đã bị hủy</b>',
        `Mã đơn: <code>${escapeHtml(deletedOrder.order_code)}</code>`,
        `User ID: <code>${escapeHtml(deletedOrder.user_id)}</code>`,
        `Trạng thái trước khi hủy: ${escapeHtml(deletedOrder.order_state)}`,
        ...formatOrderAmounts(deletedOrder),
        deletedOrder.receiver_name ? `Tên người nhận hàng: ${escapeHtml(deletedOrder.receiver_name)}` : null,
        deletedOrder.phone_number ? `SĐT: ${escapeHtml(deletedOrder.phone_number)}` : null,
        deletedOrder.shipping_address ? `Địa chỉ: ${escapeHtml(deletedOrder.shipping_address)}` : null,
        deletedOrder.note ? `Ghi chú: ${escapeHtml(deletedOrder.note)}` : null,
        orderLines ? `Chi tiết đơn hàng:\n${orderLines}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    );
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error deleting order:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  } finally {
    client.release();
  }
});

const ZALO_APP_SECRET_KEY = "z4ifCKL9X5TXWNg050XB";

app.post('/get_location', async (req, res) => {
  const { access_token, code } = req.body || {};
  if (
    typeof access_token !== 'string' ||
    !access_token.trim() ||
    typeof code !== 'string' ||
    !code.trim()
  ) {
    return res.status(400).json({ success: false, error: 'invalid_request' });
  }

  try {
    const response = await fetch('https://graph.zalo.me/v2.0/me/info', {
      method: 'GET',
      headers: {
        access_token,
        code,
        secret_key: ZALO_APP_SECRET_KEY,
      },
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('Zalo location lookup failed:', response.status);
      return res.status(502).json({ success: false, error: 'location_lookup_failed' });
    }

    const locationData = data?.data?.data ?? data?.data ?? data;
    const latitude = Number(locationData?.latitude);
    const longitude = Number(locationData?.longitude);
    if (
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      console.error('Zalo location response did not contain valid coordinates.');
      return res.status(502).json({ success: false, error: 'invalid_location_response' });
    }

    return res.json({ success: true, location: { lat: latitude, lng: longitude } });
  } catch (error) {
    console.error('Error fetching Zalo location:', error);
    return res.status(502).json({ success: false, error: 'location_lookup_failed' });
  }
});

app.get('/get_phone_num', async (req, res) => {
  const { access_token, code } = req.query;
  const endpoint = 'https://graph.zalo.me/v2.0/me/info';
  const secretKey = ZALO_APP_SECRET_KEY;
  if (!secretKey) {
    return res.status(500).json({ success: false, error: 'missing_zalo_app_secret' });
  }

  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        access_token: String(access_token ?? ''),
        code: String(code ?? ''),
        secret_key: secretKey,
      },
    });

    const data = await response.json();
    console.log('Response Code:', response.status);
    console.log('Response Body:', data);

    return res.json({ success: response.ok, data });
  } catch (error) {
    console.error('Error fetching Zalo phone info:', error);
    return res.status(500).json({ success: false, error: 'failed_to_fetch_phone_number' });
  }
});

const options = {
  key: fs.readFileSync('/app/letsencrypt/live/cmnes.com/privkey.pem'),
  cert: fs.readFileSync('/app/letsencrypt/live/cmnes.com/fullchain.pem'),
};

async function cleanupExpiredPendingOrders() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Lock and retrieve all pending orders older than 24 hours
    const expiredOrdersResult = await client.query(`
      SELECT order_code, order_details, stock_reserved
      FROM orders
      WHERE order_state IN ('reserved', 'waiting for payment', 'pending_bank')
        AND created_at < NOW() - INTERVAL '24 HOURS'
      FOR UPDATE
    `);

    if (expiredOrdersResult.rowCount > 0) {
      // 2. Restore stock for each expired order (if stock was reserved)
      for (const order of expiredOrdersResult.rows) {
        if (order.stock_reserved && order.order_details && Object.keys(order.order_details).length > 0) {
          try {
            await adjustProductStock(client, order.order_details, 'increase');
          } catch (stockErr) {
            console.warn(`Failed to restore stock for expired order ${order.order_code}:`, stockErr.message);
          }
        }
      }

      // 3. Delete the expired orders
      const deleteResult = await client.query(`
        DELETE FROM orders
        WHERE order_code = ANY($1::varchar[])
      `, [expiredOrdersResult.rows.map(o => o.order_code)]);

      await client.query('COMMIT');
      console.log(`[Auto-Cleanup] Deleted ${deleteResult.rowCount} expired pending order(s).`);
    } else {
      await client.query('COMMIT');
    }
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[Auto-Cleanup] Error cleaning up expired orders:', err);
  } finally {
    client.release();
  }
}

// Run cleanup immediately on startup, then every 15 minutes (900,000 ms)
cleanupExpiredPendingOrders();
setInterval(cleanupExpiredPendingOrders, 15 * 60 * 1000);

https.createServer(options, app).listen(4488, () => {
  console.log('HTTPS server listening on 4488');
});

// --- GET ORDERS BY STATE ---
app.get('/get_order_by_state', async (req, res) => {
  const { order_state } = req.query;

  if (!order_state) {
    return res.status(400).json({ success: false, error: 'missing order_state' });
  }

  try {
    const result = await pool.query(
      'SELECT * FROM orders WHERE order_state = $1 ORDER BY created_at DESC',
      [order_state]
    );
    res.json({ success: true, orders: result.rows });
  } catch (error) {
    console.error('Error fetching orders by state:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// --- COMPLETE ORDER ---
app.get('/complete_order', async (req, res) => {
  const { order_code } = req.query;

  if (!order_code) {
    return res.status(400).json({ success: false, error: 'missing order_code' });
  }

  try {
    const result = await pool.query(
      `WITH target AS (
         SELECT order_code, order_state
         FROM orders
         WHERE order_code = $1 AND order_state IN ('confirmed', 'cod')
         FOR UPDATE
       ), updated AS (
         UPDATE orders AS order_row
         SET order_state = CASE
               WHEN target.order_state = 'cod' THEN 'confirmed'
               ELSE 'completed'
             END,
             stock_reserved = CASE
               WHEN target.order_state = 'cod' THEN TRUE
               ELSE FALSE
             END
         FROM target
         WHERE order_row.order_code = target.order_code
         RETURNING target.order_state AS previous_state, order_row.order_state AS next_state,
                   order_row.checkout_order_id, order_row.payment_method
       )
       SELECT previous_state, next_state, checkout_order_id, payment_method FROM updated`,
      [order_code]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'order_not_found' });
    }
    if (
      result.rows[0].next_state === 'completed' &&
      result.rows[0].payment_method === 'COD'
    ) {
       await updateZaloOrderStatus(result.rows[0].checkout_order_id || order_code, 'cod', 1);
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Error completing order:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});
// Restore reserved stock when a paid order cannot be delivered.
app.post('/fail_order_delivery', async (req, res) => {
  const { order_code } = req.body;

  if (!order_code) {
    return res.status(400).json({ success: false, error: 'missing order_code' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(
      `SELECT order_details, stock_reserved, checkout_order_id
       FROM orders
       WHERE order_code = $1 AND order_state = 'confirmed'
       FOR UPDATE`,
      [String(order_code)]
    );

    if (orderResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'order_not_found_or_not_confirmed' });
    }

    if (orderResult.rows[0].stock_reserved) {
      await adjustProductStock(client, orderResult.rows[0].order_details, 'increase');
    }

    await client.query(
      `UPDATE orders
       SET order_state = 'delivery failed', stock_reserved = FALSE
       WHERE order_code = $1`,
      [String(order_code)]
    );
    await client.query('COMMIT');
    await updateZaloOrderStatus(
      orderResult.rows[0].checkout_order_id || order_code,
      'bank',
      -1
    );
    
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error failing order delivery:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  } finally {
    client.release();
  }
});
