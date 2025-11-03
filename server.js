// server.js
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer');
const upload = multer(); // in-memory, then push to supabase storage
const app = express();

app.use(cors());
app.use(bodyParser.json());

const PORT = process.env.PORT || 4000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const BUCKET = process.env.SUPABASE_BUCKET || 'product-images';

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in env');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// --- Helper: verify access token and return user ---
async function getUserFromAuth(req) {
  // expects Authorization: Bearer <access_token>
  const authHeader = req.headers.authorization || '';
  const token = authHeader.split(' ')[1];
  if (!token) return null;
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user;
}

// --- Products ---
// GET /products?search=&category=&limit=&offset=&min=&max=
app.get('/products', async (req, res) => {
  try {
    const { search, category, limit = 24, offset = 0, min, max } = req.query;
    let query = supabase.from('products').select('*');

    // Basic search
    if (search) {
      // simple ilike search on title, brand, description
      query = query.or(`title.ilike.%${search}%,brand.ilike.%${search}%,description.ilike.%${search}%`);
    }
    if (category) {
      query = query.eq('category', category);
    }
    if (min) query = query.gte('price', min);
    if (max) query = query.lte('price', max);
    query = query.order('created_at', { ascending: false }).range(Number(offset), Number(offset) + Number(limit) - 1);

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json({ products: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /products/:id
app.get('/products/:id', async (req, res) => {
  const { id } = req.params;
  const { data, error } = await supabase.from('products').select('*').eq('id', id).single();
  if (error) return res.status(404).json({ error: error.message });
  res.json({ product: data });
});

// POST /admin/products  (admin creates product)
// Requires server-level secret or admin check. Here we assume server-only endpoint.
app.post('/admin/products', async (req, res) => {
  const payload = req.body;
  // payload: { title, description, brand, category, sizes, colors, price, stock, images }
  payload.created_at = new Date().toISOString();
  payload.updated_at = payload.created_at;
  const { data, error } = await supabase.from('products').insert(payload).select().single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ product: data });
});

// --- Image upload to Supabase Storage ---
// POST /upload (multipart/form-data with field 'file' and productId)
app.post('/upload', upload.single('file'), async (req, res) => {
  try {
    const file = req.file;
    const productId = req.body.productId || 'unassigned';
    if (!file) return res.status(400).json({ error: 'No file uploaded' });
    const ext = file.originalname.split('.').pop();
    const filename = `products/${productId}/${Date.now()}.${ext}`;

    const { data, error } = await supabase.storage
      .from(BUCKET)
      .upload(filename, file.buffer, {
        cacheControl: '3600',
        upsert: false,
      });

    if (error) throw error;

    // Make public URL (if bucket is public) OR create signed URL:
    const { data: urlData } = await supabase.storage.from(BUCKET).getPublicUrl(filename);
    return res.json({ path: filename, publicURL: urlData.publicUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Carts ---
// GET /cart  (get or create user's cart)
app.get('/cart', async (req, res) => {
  const user = await getUserFromAuth(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { data } = await supabase.from('carts').select('*').eq('user_id', user.id).single();
  if (data) return res.json({ cart: data });
  // create cart
  const { data: newCart, error } = await supabase.from('carts').insert({ user_id: user.id }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ cart: newCart });
});

// POST /cart (replace entire cart items)
app.post('/cart', async (req, res) => {
  const user = await getUserFromAuth(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const items = req.body.items || [];
  const { data, error } = await supabase
    .from('carts')
    .upsert({ user_id: user.id, items }, { onConflict: 'user_id' })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ cart: data });
});

// --- Orders ---
// POST /orders (create order from cart)
app.post('/orders', async (req, res) => {
  const user = await getUserFromAuth(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { cartId, shippingAddress } = req.body;
  // fetch cart
  const { data: cart } = await supabase.from('carts').select('*').eq('id', cartId).single();
  if (!cart) return res.status(400).json({ error: 'Cart not found' });
  const items = cart.items || [];
  // compute total
  let total = 0;
  for (const it of items) {
    total += Number(it.priceAtAdd || it.price || 0) * Number(it.qty || 1);
  }
  const { data: order, error } = await supabase.from('orders').insert({
    user_id: user.id,
    cart_id: cart.id,
    items,
    total_amount: total,
    shipping_address: shippingAddress || null,
    status: 'pending'
  }).select().single();

  if (error) return res.status(500).json({ error: error.message });

  // Optionally clear or archive cart
  await supabase.from('carts').update({ items: '[]' }).eq('id', cart.id);

  res.json({ order });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
