const { ObjectId } = require('mongodb');
const cartModel = require('../models/cart');
const productModel = require('../models/product');
const orderModel = require('../models/order');
const storeModel = require('../models/store');
const notificationModel = require('../models/notification');
const { serializeOrder, serializeProduct } = require('../utils/serializers');
const { calculateTotals } = require('../utils/pricing');
const { badRequest, conflict, forbidden, notFound } = require('../utils/errors');
const { string, oneOf, integer, pagination } = require('../utils/validate');

const ORDER_STATUSES = [
  'placed',
  'packed',
  'out_for_delivery',
  'delivered',
  'cancelled',
  'return_requested',
];
const PAYMENT_METHODS = ['upi', 'card', 'cod', 'netbanking'];

async function restockItems(items) {
  const restockable = items.filter((item) => item.fulfillmentStatus !== 'cancelled');
  await Promise.all(restockable.map((item) => productModel.incrementStock(item.productId, item.qty)));
}

function generateOrderNumber() {
  const suffix = String(Date.now()).slice(-9);
  const random = Math.floor(Math.random() * 90 + 10);
  return `DB${suffix}${random}`;
}

async function createOrder(req, res) {
  const mode = oneOf(req.body.mode, 'mode', ['delivery', 'pickup'], { required: true });
  const slot = string(req.body.slot, 'slot', { min: 1, max: 80, required: true });
  const paymentMethod = oneOf(req.body.paymentMethod, 'paymentMethod', PAYMENT_METHODS, { required: true });
  const storeId = string(req.body.storeId, 'storeId', { max: 80, required: true });
  const couponCode = string(req.body.couponCode, 'couponCode', { max: 40 });

  const store = await storeModel.findStore(storeId);
  if (!store) throw badRequest('storeId does not match an existing store');

  let address;
  if (mode === 'delivery') {
    const addressId = string(req.body.addressId, 'addressId', { max: 80, required: true });
    address = (req.user.addresses || []).find((entry) => entry.id === addressId);
    if (!address) throw badRequest('Choose a saved delivery address first');
  }

  const cart = await cartModel.getOrCreateCart(req.user._id);
  if (!cart.items.length) throw badRequest('Your cart is empty');

  const products = await productModel.findManyByIds(cart.items.map((item) => String(item.productId)));
  const productsById = new Map(products.map((product) => [String(product._id), product]));

  const items = [];
  let subtotal = 0;

  for (const cartItem of cart.items) {
    const product = productsById.get(String(cartItem.productId));
    if (!product || product.active === false || product.archived === true) {
      throw badRequest('One or more items are no longer available');
    }
    if (cartItem.qty > product.stock) {
      throw badRequest(`Only ${product.stock} of ${product.name} left in stock`);
    }

    subtotal += product.price * cartItem.qty;
    items.push({
      productId: product._id,
      name: product.name,
      brand: product.brand,
      unit: product.unit,
      price: product.price,
      qty: cartItem.qty,
      icon: product.icon,
      tone: product.tone,
      imageUrl: product.imageUrl || '',
      storeId: product.storeId || storeId,
      storeName: product.storeName || store.name,
      fulfillmentStatus: 'placed',
    });
  }

  subtotal = Math.round(subtotal * 100) / 100;
  const totals = calculateTotals(subtotal, { mode, couponCode });

  const decremented = [];
  for (const item of items) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await productModel.decrementStock(item.productId, item.qty);
    if (!ok) {
      // eslint-disable-next-line no-await-in-loop
      await restockItems(decremented);
      throw conflict(`Not enough stock for ${item.name}. Please refresh your cart.`);
    }
    decremented.push(item);
  }

  const now = new Date();
  const orderStoreIds = [...new Set(items.map((item) => item.storeId))];
  const orderDocument = {
    orderNumber: generateOrderNumber(),
    userId: new ObjectId(req.user._id),
    placedAt: now,
    mode,
    storeId,
    storeIds: orderStoreIds,
    ...(address ? { address } : {}),
    slot,
    paymentMethod,
    items,
    subtotal: totals.subtotal,
    discount: totals.discount,
    deliveryFee: totals.deliveryFee,
    handlingFee: totals.handlingFee,
    total: totals.total,
    ...(totals.couponCode ? { couponCode: totals.couponCode } : {}),
    status: 'placed',
    createdAt: now,
    updatedAt: now,
  };

  let order;
  try {
    order = await orderModel.createOrder(orderDocument);
  } catch (error) {
    try {
      if (error?.code !== 11000) throw error;
      // Extremely unlikely order-number collision: retry once with a fresh number.
      order = await orderModel.createOrder({ ...orderDocument, orderNumber: generateOrderNumber() });
    } catch (retryError) {
      await restockItems(items);
      throw retryError;
    }
  }

  await cartModel.clearCart(req.user._id);

  try {
    await notificationModel.createForNewOrder(order, orderStoreIds, items, [store]);
  } catch (error) {
    // Notification delivery must never fail an order that is already persisted.
    console.error('[notifications] Could not create new-order alerts:', error.message);
  }

  return res.status(201).json({
    success: true,
    message: 'Order placed. No real payment was taken.',
    order: serializeOrder(order),
  });
}

async function listOrders(req, res) {
  const { page, limit, skip } = pagination(req.query);
  const status = oneOf(req.query.status, 'status', ORDER_STATUSES);
  const wantsAll = req.query.all === 'true';
  const isAdmin = req.user.role === 'admin';

  if (wantsAll && !isAdmin) throw forbidden('Administrator access required');

  const { items, total } = await orderModel.listOrders({
    userId: wantsAll ? undefined : req.user._id,
    status,
    skip,
    limit,
  });

  return res.status(200).json({
    success: true,
    total,
    page,
    limit,
    pages: Math.ceil(total / limit) || 0,
    orders: items.map(serializeOrder),
  });
}

async function getOrder(req, res) {
  const order = await orderModel.findByIdOrNumber(req.params.idOrNumber);
  if (!order) throw notFound('Order not found');

  const isOwner = String(order.userId) === String(req.user._id);
  const isAdmin = req.user.role === 'admin';
  if (!isOwner && !isAdmin) throw forbidden('You do not have access to that order');

  return res.status(200).json({ success: true, order: serializeOrder(order) });
}

async function updateOrderStatus(req, res) {
  const status = oneOf(req.body.status, 'status', ORDER_STATUSES, { required: true });
  const order = await orderModel.findByIdOrNumber(req.params.idOrNumber);
  if (!order) throw notFound('Order not found');

  if (status === order.status) {
    return res.status(200).json({ success: true, order: serializeOrder(order) });
  }

  if (status === 'cancelled' && ['placed', 'packed'].includes(order.status)) {
    await restockItems(order.items);
  }

  const updated = status === 'return_requested'
    ? await orderModel.updateStatus(req.params.idOrNumber, status)
    : await orderModel.setAllItemsStatus(req.params.idOrNumber, status);
  return res.status(200).json({ success: true, order: serializeOrder(updated) });
}

async function cancelOrder(req, res) {
  const order = await orderModel.findByIdOrNumber(req.params.idOrNumber);
  if (!order) throw notFound('Order not found');

  const isOwner = String(order.userId) === String(req.user._id);
  if (!isOwner && req.user.role !== 'admin') throw forbidden('You do not have access to that order');
  if (!['placed', 'packed'].includes(order.status)) {
    throw conflict('This order can no longer be cancelled');
  }

  await restockItems(order.items);
  const updated = await orderModel.setAllItemsStatus(req.params.idOrNumber, 'cancelled');
  return res.status(200).json({ success: true, order: serializeOrder(updated) });
}

async function requestReturn(req, res) {
  const order = await orderModel.findByIdOrNumber(req.params.idOrNumber);
  if (!order) throw notFound('Order not found');

  const isOwner = String(order.userId) === String(req.user._id);
  if (!isOwner && req.user.role !== 'admin') throw forbidden('You do not have access to that order');
  if (order.status !== 'delivered') {
    throw conflict('Only delivered orders can be returned');
  }

  const updated = await orderModel.updateStatus(req.params.idOrNumber, 'return_requested');
  return res.status(200).json({ success: true, order: serializeOrder(updated) });
}

module.exports = {
  createOrder,
  listOrders,
  getOrder,
  updateOrderStatus,
  cancelOrder,
  requestReturn,
  ORDER_STATUSES,
  PAYMENT_METHODS,
};
