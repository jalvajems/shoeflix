const STATUS_CODES = require('../../constants/statusCodes');
const Address = require('../../models/addressSchema');
const Cart = require('../../models/cartSchema');
const User = require('../../models/userSchema');
const Order = require('../../models/orderSchema');
const Product = require('../../models/productSchema');
const Category = require('../../models/categorySchema');
const Offer = require('../../models/offerSchema');
const Coupon=require("../../models/couponSchema")
const PDFDocument = require('pdfkit');
const fs = require('fs');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { console } = require('inspector');
const { log } = require('console');
require('dotenv').config();

const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
});
const loadCheckoutPage = async (req, res) => {
    try {
      const userId = req.session.user;
      const user = await User.findById(userId);
      if (!user) {
        return res.status(STATUS_CODES.NOT_FOUND).render('error', { message: 'User not found' });
      }
  
      const addresses = await Address.findOne({ userId });
      const cart = await Cart.findOne({ userId }).populate('items.productId');
      if (!cart || cart.items.length === 0) return res.redirect('/cart');

      const GST_RATE = 0.18;
      let totalPrice = 0;
      let totalGST = 0;
      let offerDiscount = 0;
      const currentDate = new Date();
  
      for (const item of cart.items) {
        const product = item.productId;
        if (!product) {
          console.error(`Product not found for cart item: ${item._id}`);
          continue;
        }
  
        const category = await Category.findById(product.category);
        const productOffers = await Offer.find({
          type: "product",
          productId: product._id,
          startDate: { $lte: currentDate },
          endDate: { $gte: currentDate },
          status: true
        });
  
        const categoryOffers = category
          ? await Offer.find({
              type: "category",
              categoryId: category._id,
              startDate: { $lte: currentDate },
              endDate: { $gte: currentDate },
              status: true
            })
          : [];
  
        let bestDiscount = 0;
        let bestOffer = null;
        for (const offer of productOffers) {
          let discount = offer.discountType === "percentage"
            ? (item.price * offer.discountValue) / 100
            : offer.discountValue;
          if (discount > bestDiscount) {
            bestDiscount = discount;
            bestOffer = offer;
          }
        }
        for (const offer of categoryOffers) {
          let discount = offer.discountType === "percentage"
            ? (item.price * offer.discountValue) / 100
            : offer.discountValue;
          if (discount > bestDiscount) {
            bestDiscount = discount;
            bestOffer = offer;
          }
        }
  
        item.bestOffer = bestOffer ? { name: bestOffer.name, discount: bestDiscount } : null;
        offerDiscount += bestDiscount * item.quantity;
  
        const itemBasePrice = item.price;
        const itemGST = itemBasePrice * GST_RATE;
        const itemTotalPrice = itemBasePrice + itemGST;
        item.totalPriceWithGST = itemTotalPrice * item.quantity;
        totalPrice += itemBasePrice * item.quantity;
        totalGST += itemGST * item.quantity;
      }
  
      let couponDiscount = 0;
      const appliedCouponCode = req.session.appliedCoupon; // Check session for applied coupon
      if (appliedCouponCode) {
        const coupon = await Coupon.findOne({ name: appliedCouponCode, isActive: true, expireOn: { $gt: new Date() } });
        if (coupon && !coupon.userIds.includes(userId) && (coupon.maxUses > coupon.usedCount)) {
          if (coupon.offerPrice > 0) {
            couponDiscount = Math.min(coupon.offerPrice, totalPrice + totalGST);
          } else if (coupon.discountPercentage > 0) {
            couponDiscount = ((totalPrice + totalGST) * coupon.discountPercentage) / 100;
            couponDiscount = Math.min(couponDiscount, totalPrice + totalGST);
          }
        } else {
          delete req.session.appliedCoupon; // Clear invalid coupon
        }
      }
  
      let finalAmount = totalPrice + totalGST - offerDiscount - couponDiscount;
  
      if (addresses && addresses.address.length > 0 && !addresses.address.some(addr => addr.isDefault)) {
        addresses.address[0].isDefault = true;
        await addresses.save();
      }
  
      res.render('checkout', {
        addresses,
        cart,
        totalPrice,
        totalGST,
        offerDiscount,
        couponDiscount,
        finalAmount,
        user,
        appliedCoupon: appliedCouponCode || null // Pass applied coupon to EJS
      });
    } catch (error) {
      console.error("Error in loadCheckoutPage:", error);
      res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ error: error.message });
    }
  };
  const processCheckout = async (req, res) => {
    try {
      const { addressId, paymentMethod, couponCode } = req.body;
      const userId = req.session.user;
  
      const cart = await Cart.findOne({ userId }).populate('items.productId');
      if (!cart) return res.status(STATUS_CODES.BAD_REQUEST).json({ error: 'Cart is empty' });
  
      // Stock and Product Status Validation
      for (const item of cart.items) {
        const product = await Product.findById(item.productId);
        if (!product) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({
            error: `Product ${item.productId.productName} not found`,
          });
        }
        if (product.isBlocked) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({
            error: `Product ${product.productName} is currently unavailable`,
          });
        }
        const variant = product.variants.find((v) => v.size === item.size);
        if (!variant || variant.quantity < item.quantity) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({
            error: `Insufficient stock for ${product.productName} (Size: ${item.size})`,
          });
        }
      }
  
      const addressDoc = await Address.findOne({ userId });
      const address = addressDoc.address.id(addressId);
      if (!address) return res.status(STATUS_CODES.BAD_REQUEST).json({ error: 'Invalid address' });
  
      const GST_RATE = 0.18;
      let totalPrice = 0;
      let totalGST = 0;
      let offerDiscount = 0;
      let couponDiscount = 0;
      const currentDate = new Date();
  
      for (const item of cart.items) {
        const product = item.productId;
        const category = await Category.findById(product.category);
        const productOffers = await Offer.find({
          type: "product",
          productId: product._id,
          startDate: { $lte: currentDate },
          endDate: { $gte: currentDate },
          status: true,
        });
        const categoryOffers = await Offer.find({
          type: "category",
          categoryId: category._id,
          startDate: { $lte: currentDate },
          endDate: { $gte: currentDate },
          status: true,
        });
  
        let bestDiscount = 0;
        for (const offer of productOffers) {
          let discount =
            offer.discountType === "percentage"
              ? (item.price * offer.discountValue) / 100
              : offer.discountValue;
          if (discount > bestDiscount) bestDiscount = discount;
        }
        for (const offer of categoryOffers) {
          let discount =
            offer.discountType === "percentage"
              ? (item.price * offer.discountValue) / 100
              : offer.discountValue;
          if (discount > bestDiscount) bestDiscount = discount;
        }
        offerDiscount += bestDiscount * item.quantity;
  
        const itemBasePrice = item.price;
        const itemGST = itemBasePrice * GST_RATE;
        const itemTotalPrice = itemBasePrice + itemGST;
        item.totalPriceWithGST = itemTotalPrice * item.quantity;
        totalPrice += itemBasePrice * item.quantity;
        totalGST += itemGST * item.quantity;
      }
  
      if (couponCode) {
        const coupon = await Coupon.findOne({
          name: couponCode,
          isActive: true,
          expireOn: { $gt: new Date() },
        });
        if (
          coupon &&
          !coupon.userIds.includes(userId) &&
          coupon.maxUses > coupon.usedCount
        ) {
          if (coupon.offerPrice > 0) {
            couponDiscount = Math.min(coupon.offerPrice, totalPrice + totalGST);
          } else if (coupon.discountPercentage > 0) {
            couponDiscount =
              ((totalPrice + totalGST) * coupon.discountPercentage) / 100;
            couponDiscount = Math.min(couponDiscount, totalPrice + totalGST);
          }
          if (totalPrice + totalGST < coupon.minimumPrice) {
            return res
              .status(STATUS_CODES.BAD_REQUEST)
              .json({
                error: `Minimum order amount of ₹${coupon.minimumPrice} required`,
              });
          }
          coupon.userIds.push(userId);
          coupon.usedCount += 1;
          await coupon.save();
          delete req.session.appliedCoupon; // Clear coupon after successful order
        }
      }
  
      const finalAmount = totalPrice + totalGST - offerDiscount - couponDiscount;
      const totalDiscount = offerDiscount + couponDiscount;
  
      // Wallet Payment Logic
      if (paymentMethod === "wallet") {
        const user = await User.findById(userId);
        if (!user) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({ error: "User not found" });
        }
        const walletBalance = user.wallet || 0;
        if (walletBalance < finalAmount) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({
            success: false,
            error: "Insufficient wallet balance. Please add funds or choose another payment method.",
          });
        }
  
        // Deduct from wallet and update wallet history
        user.wallet -= finalAmount;
        user.walletHistory.push({
          transactionId: `TXN-${Date.now()}`,
          type: "debit",
          amount: finalAmount,
          status: "Completed",
          orderId: null, // Will be updated after order is saved
          description: `Payment for order`,
        });
        await user.save();
      }
  
      // Add COD restriction for orders above ₹5000
      if (paymentMethod === "COD" && finalAmount > 5000) {
        return res.status(STATUS_CODES.BAD_REQUEST).json({
          success: false,
          error: "Cash on Delivery is not available for orders above ₹5000. Please choose another payment method.",
        });
      }
  
      const order = new Order({
        userId,
        orderItems: cart.items.map((item) => ({
          product: item.productId,
          variants: { size: item.size, quantity: item.quantity },
          price: item.totalPriceWithGST / item.quantity,
          name: item.productId.productName,
          productImage: item.productId.productImage,
        })),
        totalPrice: totalPrice + totalGST,
        offerDiscount,
        couponDiscount,
        discount: totalDiscount,
        finalAmount,
        address: [address],
        paymentMethod,
        status: "Pending",
        couponApplied: !!couponCode,
        couponCode: couponCode || null,
      });
  
      await order.save();
  
      // Update wallet history with order ID
      if (paymentMethod === "wallet") {
        await User.updateOne(
          { _id: userId, "walletHistory.description": "Payment for order" },
          { $set: { "walletHistory.$.orderId": order._id } }
        );
      }
  
      await Cart.findOneAndDelete({ userId });
      for (const item of cart.items) {
        await Product.updateOne(
          { _id: item.productId, "variants.size": item.size },
          { $inc: { "variants.$.quantity": -item.quantity, totalStock: -item.quantity } }
        );
      }
  
      return res.status(STATUS_CODES.OK).json({
        success: true,
        orderId: order.orderId,
        message: "Order placed successfully",
      });
    } catch (error) {
      console.error("Error in processCheckout:", error);
      res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ error: "Internal server error", details: error.message });
    }
  };
  
  // Update createRazorpayOrder to include offer discounts
  const createRazorpayOrder = async (req, res) => {
    try {
      const { addressId, couponCode } = req.body;
      const userId = req.session.user;
  
      if (!userId) {
        return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'User not found' });
      }
  
      const cart = await Cart.findOne({ userId }).populate('items.productId');
      if (!cart || cart.items.length === 0) {
        return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'Your Cart is Empty' });
      }
  
      // Stock and Product Status Validation
      for (const item of cart.items) {
        const product = await Product.findById(item.productId);
        if (!product) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({
            success: false,
            message: `Product ${item.productId.productName} not found`,
          });
        }
        if (product.isBlocked) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({
            success: false,
            message: `Product ${product.productName} is currently unavailable`,
          });
        }
        const variant = product.variants.find(v => v.size === item.size);
        if (!variant || variant.quantity < item.quantity) {
          return res.status(STATUS_CODES.BAD_REQUEST).json({
            success: false,
            message: `Insufficient stock for ${product.productName} (Size: ${item.size})`,
          });
        }
      }
  
      const addressDoc = await Address.findOne({ userId });
      const address = addressDoc.address.id(addressId);
      if (!address) {
        return res.status(STATUS_CODES.BAD_REQUEST).json({ success: false, message: 'Invalid address' });
      }
  
      const GST_RATE = 0.18;
      let totalPrice = 0;
      let totalGST = 0;
      let offerDiscount = 0;
      let couponDiscount = 0;
      const currentDate = new Date();
  
      for (const item of cart.items) {
        const product = item.productId;
        const category = await Category.findById(product.category);

        const productOffers = await Offer.find({
          type: "product",
          productId: product._id,
          startDate: { $lte: currentDate },
          endDate: { $gte: currentDate },
          status: true
        });
  
        const categoryOffers = await Offer.find({
          type: "category",
          categoryId: category._id,
          startDate: { $lte: currentDate },
          endDate: { $gte: currentDate },
          status: true
        });
  //iterating through the offeres to find which is highest
        let bestDiscount = 0;
        for (const offer of productOffers) {
          let discount = offer.discountType === "percentage"
            ? (item.price * offer.discountValue) / 100
            : offer.discountValue;
          if (discount > bestDiscount) bestDiscount = discount;
        }
  
        for (const offer of categoryOffers) {
          let discount = offer.discountType === "percentage"
            ? (item.price * offer.discountValue) / 100
            : offer.discountValue;
          if (discount > bestDiscount) bestDiscount = discount;
        }
  
        offerDiscount += bestDiscount * item.quantity;
  
        const itemBasePrice = item.price;
        const itemGST = itemBasePrice * GST_RATE;
        const itemTotalPrice = itemBasePrice + itemGST;
        item.totalPriceWithGST = itemTotalPrice * item.quantity;
        totalPrice += itemBasePrice * item.quantity;
        totalGST += itemGST * item.quantity;
      }
  
      if (couponCode) {
        const coupon = await Coupon.findOne({ name: couponCode, isActive: true, expireOn: { $gt: new Date() } });
        if (coupon) {
          if (coupon.offerPrice > 0) {
            couponDiscount = Math.min(coupon.offerPrice, totalPrice + totalGST);
          } else if (coupon.discountPercentage > 0) {
            couponDiscount = ((totalPrice + totalGST) * coupon.discountPercentage) / 100;
            couponDiscount = Math.min(couponDiscount, totalPrice + totalGST);
          }
          if (totalPrice + totalGST < coupon.minimumPrice) {
            return res.status(STATUS_CODES.BAD_REQUEST).json({ error: `Minimum order amount of ₹${coupon.minimumPrice} required` });
          }
          coupon.userIds.push(userId);
          coupon.usedCount += 1;
          await coupon.save();
        }
      }
  
      const finalAmount = totalPrice + totalGST - offerDiscount - couponDiscount;
      const totalDiscount = offerDiscount + couponDiscount;
  
      const receiptId = Math.random().toString(36).substring(2, 10);
      const razorpayOrder = await razorpay.orders.create({
        amount: Math.round(finalAmount * 100),
        currency: "INR",
        receipt: receiptId,
        payment_capture: 1,
      });
  
      const newOrder = new Order({
        userId,
        orderItems: cart.items.map(item => ({
          product: item.productId,
          variants: { size: item.size, quantity: item.quantity },
          price: item.totalPriceWithGST / item.quantity,
          name: item.productId.productName,
          productImage: item.productId.productImage,
        })),
        totalPrice: totalPrice + totalGST,
        offerDiscount,
        couponDiscount,
        discount: totalDiscount,
        finalAmount,
        address: [address],
        paymentMethod: 'Razorpay',
        status: 'Pending',
        paymentDetails: {
          razorpayOrderId: razorpayOrder.id,
          createdAt: new Date(),
        },
        couponApplied: !!couponCode,
        couponCode: couponCode || null,
      });
  
      await newOrder.save();
  
      res.status(STATUS_CODES.OK).json({
        success: true,
        razorpayKeyId: process.env.RAZORPAY_KEY_ID,
        razorpayOrderId: razorpayOrder.id,
        amount: razorpayOrder.amount,
        orderId: newOrder.orderId,
        offerDiscount,
        couponDiscount
      });
    } catch (error) {
      console.error("Error creating Razorpay order:", error);
      res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: "Failed to create order", details: error.message });
    }
  };
// Update verifyRazorpayPayment to include offer and coupon discounts
const verifyRazorpayPayment = async (req, res) => {
  try {
    const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
    const userId = req.session.user;

    if (!userId) {
      return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'User not found' });
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest("hex");

    if (expectedSignature !== razorpaySignature) {
      return res.status(STATUS_CODES.BAD_REQUEST).json({ success: false, message: "Invalid payment signature" });
    }

    const order = await Order.findOne({ orderId }).populate('orderItems.product');
    if (!order) {
      return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: "Order not found" });
    }

    // Validate stock availability before updating
    for (const item of order.orderItems) {
      const product = await Product.findById(item.product);
      const variant = product.variants.find(v => v.size === item.variants.size);
      if (!variant || variant.quantity < item.variants.quantity) {
        return res.status(STATUS_CODES.BAD_REQUEST).json({
          success: false,
          message: `Insufficient stock for ${item.name} (${item.variants.size})`
        });
      }
    }

    // Update stock after successful payment verification
    const stockUpdatePromises = order.orderItems.map(async (item) => {
      return await Product.findOneAndUpdate(
        { _id: item.product, 'variants.size': item.variants.size },
        { $inc: { 'variants.$.quantity': -item.variants.quantity, totalStock: -item.variants.quantity } },
        { new: true }
      );
    });

    await Promise.all(stockUpdatePromises);

    // Clear the cart after successful payment
    await Cart.findOneAndUpdate({ userId }, { $set: { items: [] } });

    // Update order status
    const updatedOrder = await Order.findOneAndUpdate(
      { orderId },
      {
        status: 'Processing',
        'paymentDetails.razorpayOrderId': razorpayOrderId,
        'paymentDetails.razorpayPaymentId': razorpayPaymentId,
        'paymentDetails.razorpaySignature': razorpaySignature,
        'paymentDetails.succeededAt': new Date()
      },
      { new: true }
    );

    delete req.session.appliedCoupon;

    res.status(STATUS_CODES.OK).json({
      success: true,
      message: "Payment verified successfully",
      orderId: updatedOrder.orderId
    });
  } catch (error) {
    console.error("Error verifying payment:", error);
    res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: error.message || "Payment verification failed"
    });
  }
};
const handlePaymentDismissal = async (req, res) => {
  try {
    const { orderId, addressId, reason } = req.body;
    const order = await Order.findOne({ orderId });
    if (!order) {
      return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'Order not found' });
    }

    const userId = order.userId;

    const cart = await Cart.findOne({ userId });
    if (!cart || cart.items.length === 0) {
      await Cart.findOneAndUpdate(
        { userId },
        {
          $set: {
            items: order.orderItems.map(item => ({
              productId: item.product,
              size: item.variants.size,
              quantity: item.variants.quantity,
              price: item.price
            }))
          }
        },
        { upsert: true }
      );
    }

    await Order.findOneAndUpdate(
      { orderId },
      { 'paymentDetails.status': 'Failed' }
    );

    console.log(`Payment dismissed for order ${orderId}. Reason: ${reason}`);
    res.status(STATUS_CODES.OK).json({ success: true, message: 'Payment dismissal handled' });
  } catch (error) {
    console.error("Error handling payment dismissal:", error);
    res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: "Failed to handle payment dismissal" });
  }
};
//razorpay failure-------------------------------
const loadOrderFailurePage = async (req, res) => {
  try {
      const { orderId, amount, addressId, couponCode } = req.query;
      const userId = req.session.user;
      const user = await User.findById(userId);
      if (!user) {
        return res.status(STATUS_CODES.NOT_FOUND).render('error', { message: 'User not found' });
      }

      res.render('order-failure', {
          orderId,
          amount: parseFloat(amount),
          addressId,
          couponCode,
          user
      });
  } catch (error) {
      console.error('Error in loadOrderFailurePage:', error);
      res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ error: error.message });
  }
};
const createRazorpayOrderForRetry = async (req, res) => {
  try {
    const { orderId } = req.body;
    const userId = req.session.user;

    if (!userId) {
      return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'User not found' });
    }

    const order = await Order.findOne({ orderId });
    if (!order) {
      return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'Order not found' });
    }

    // Use existing order details
    const finalAmount = order.finalAmount;

    const receiptId = Math.random().toString(36).substring(2, 10);
    const razorpayOrder = await razorpay.orders.create({
      amount: Math.round(finalAmount * 100),
      currency: "INR",
      receipt: receiptId,
      payment_capture: 1,
    });

    // Update the existing order with new Razorpay order ID
    order.paymentDetails.razorpayOrderId = razorpayOrder.id;
    await order.save();

    res.status(STATUS_CODES.OK).json({
      success: true,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID,
      razorpayOrderId: razorpayOrder.id,
      amount: razorpayOrder.amount,
      orderId: order.orderId,
    });
  } catch (error) {
    console.error("Error creating Razorpay order for retry:", error);
    res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: "Failed to create order", details: error.message });
  }
};

const loadCheckoutAddress = (req, res) => {
    res.render('checkout-address');
};
const addressPost = async (req, res) => {
  try {
    const userId = req.session.user;
    const addressData = { ...req.body, isDefault: false };
        let addressDoc = await Address.findOne({ userId });
        if (!addressDoc) {
            addressDoc = new Address({ userId, address: [{ ...addressData, isDefault: true }] });
        } else {
            if (req.body.isDefault === 'true') {
                addressDoc.address.forEach(addr => (addr.isDefault = false));
                addressData.isDefault = true;
            }
            addressDoc.address.push(addressData);
        }
        await addressDoc.save();
        res.redirect('/checkout');
    } catch (error) {
        console.error("Error in addressPost:", error);
        res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ error: error.message });
    }
};

const loadEditAddress = async (req, res) => {
    try {
        const userId = req.session.user;
        const addressId = req.params.id;
        const addressDoc = await Address.findOne({ userId });
        const address = addressDoc.address.id(addressId);

        if (!address) return res.status(STATUS_CODES.NOT_FOUND).json({ error: 'Address not found' });
        return res.render('checkout-edit-address', { address });
    } catch (error) {
        console.log("loadedit error========", error.message);
        return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ error: error.message });
    }
};

const editAddress = async (req, res) => {
    try {
        console.log("reached edit")
        const userId = req.session.user;
        const addressId = req.params.id;
        const addressDoc = await Address.findOne({ userId });
        const address = addressDoc.address.id(addressId);
console.log("address========",address);
console.log("addressDoc========",addressDoc);


        if (!address) return res.status(STATUS_CODES.NOT_FOUND).json({ error: 'Address not found' });

        if (req.body.isDefault === 'true') {
            addressDoc.address.forEach(addr => (addr.isDefault = false));
            req.body.isDefault = true;
        }
        Object.assign(address, req.body);
        await addressDoc.save();
        return res.redirect('/checkout');
    } catch (error) {
        console.error("Error in editAddress:", error);
        res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ error: error.message });
    }
};

const loadThankYouPage = async (req, res) => {
    try {
      console.log("reached thanku page");
      
        const order = await Order.findOne({ orderId: req.query.orderId }).populate('orderItems.product');
        console.log("order passed in thankupage======",order.orderItems)
        if (!order) return res.status(STATUS_CODES.NOT_FOUND).json({ error: 'Order not found' });
        res.render('thankyou', { order });
    } catch (error) {
        console.error("Error in loadThankYouPage:", error);
        res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ error: error.message });
    }
};

const cancelOrder = async (req, res) => {
    try {
        const orderId = req.params.orderId;
        const reason = req.body.reason || 'User-initiated cancellation';

        const order = await Order.findById(orderId).populate('userId');
        if (!order) {
            return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'Order not found' });
        }

        if (order.status !== 'Pending' && order.status !== 'Processing') {
            return res.status(STATUS_CODES.BAD_REQUEST).json({ success: false, message: 'Cannot cancel this order' });
        }


        const refundAmount = order.finalAmount;

        order.status = 'Cancelled';
        order.cancellationReason = reason;

        for (const item of order.orderItems) {
            await Product.updateOne(
                { _id: item.product, 'variants.size': item.variants.size },
                { $inc: { 'variants.$.quantity': item.variants.quantity, totalStock: item.variants.quantity } }
            );
        }

        if (order.paymentMethod !== 'COD') {
            const user = await User.findById(order.userId._id);
            if (user) {
                user.wallet = (parseFloat(user.wallet) || 0) + refundAmount;
                user.walletHistory.push({
                    transactionId: `TXN-${Date.now()}`,
                    type: 'credit',
                    amount: refundAmount,
                    status: 'Completed',
                    orderId: order._id,
                    description: `Refund for canceled order #${order.orderId}`
                });
                await user.save();
            }
        }
        
        await order.save();
        
        res.json({ success: true, message: 'Order cancelled successfully' });
    } catch (error) {
        console.error('Error cancelling order:', error);
        res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: 'An error occurred while cancelling the order.' });
    }
};
const cancelProduct = async (req, res) => {
    try {
        const orderId = req.params.orderId;
        const itemId = req.params.itemId;
        const reason = req.body.reason || 'User-initiated cancellation';

        const order = await Order.findById(orderId).populate('userId');
        if (!order) {
            return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'Order not found' });
        }

        if (order.status !== 'Pending' && order.status !== 'Processing') {
            return res.status(STATUS_CODES.BAD_REQUEST).json({ success: false, message: 'Cannot cancel this product' });
        }

        const item = order.orderItems.id(itemId);
        if (!item) {
            return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'Product not found in order' });
        }

        const refundAmount = item.price * item.variants.quantity;

        item.cancelStatus = 'Cancelled';
        item.cancellationReason = reason;

        await Product.updateOne(
            { _id: item.product, 'variants.size': item.variants.size },
            { $inc: { 'variants.$.quantity': item.variants.quantity, totalStock: item.variants.quantity } }
        );

        order.finalAmount -= refundAmount;

        const allCancelled = order.orderItems.every(item => item.cancelStatus === 'Cancelled');
        if (allCancelled) {
            order.status = 'Cancelled';
            order.cancellationReason = reason;
        }

        if (order.paymentMethod !== 'Cash on Delivery') {
            const user = await User.findById(order.userId._id);
            if (user) {
                user.wallet += refundAmount;
                user.walletHistory.push({
                    transactionId: `TXN-${Date.now()}`,
                    type: 'credit',
                    amount: refundAmount,
                    status: 'Completed',
                    orderId: order._id,
                    itemId: item._id,
                    description: `Refund for canceled product in order #${order.orderId}`
                });
                await user.save();
            }
        }

        await order.save();
        res.json({ success: true, message: 'Product cancelled successfully' });
    } catch (error) {
        console.error('Error cancelling product:', error);
        res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: 'An error occurred while cancelling the product.' });
    }
};

const returnProduct = async (req, res) => {
    try {
        const orderId = req.params.orderId;
        const itemId = req.params.itemId;
        const reason = req.body.reason;

        const order = await Order.findById(orderId).populate('userId');
        const item = order.orderItems.id(itemId);
        if (
            !order ||
            !item ||
            order.status !== 'Delivered' ||
            new Date(order.createdOn).getTime() + 30 * 24 * 60 * 60 * 1000 < Date.now()
        ) {
            return res.json({ success: false, message: 'Cannot return this product' });
        }

        const refundAmount = item.price * item.variants.quantity;

        item.returnStatus = 'Requested';
        item.returnReason = reason;
        item.returnRequestedAt = new Date();
        order.status = 'Return Request';

        if (order.paymentMethod !== 'Cash on Delivery') {
            const user = await User.findById(order.userId._id);
            if (user) {
                user.walletHistory.push({
                    transactionId: `TXN-${Date.now()}`,
                    type: 'credit',
                    amount: refundAmount,
                    status: 'Pending',
                    orderId: order._id,
                    itemId: item._id,
                    description: `Pending refund for return request in order #${order.orderId}`
                });
                await user.save();
            }
        }

        await order.save();
        res.json({ success: true, message: 'Return requested successfully' });
    } catch (error) {
        res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: error.message });
    }
};
const requestCancelOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { reason } = req.body;
    const userId = req.session.user;

    const order = await Order.findOne({ _id: orderId, userId });
    if (!order) {
      return res.status(STATUS_CODES.NOT_FOUND).json({ success: false, message: 'Order not found' });
    }

    if (order.status !== 'Pending' && order.status !== 'Processing') {
      return res.status(STATUS_CODES.BAD_REQUEST).json({ success: false, message: 'Cancellation can only be requested for Pending or Processing orders' });
    }

    order.status = 'Cancellation Requested';
    order.cancellationReason = reason;
    order.cancellationRequestedAt = new Date();
    await order.save();

    res.json({ success: true, message: 'Cancellation request sent successfully' });
  } catch (error) {
    console.error('Error requesting order cancellation:', error);
    res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: 'Failed to request cancellation' });
  }
};
const downloadInvoice = async (req, res) => {
  console.log("Downloading invoice");

  try {
      const orderId = req.params.orderId;

      // Fetch the order with populated fields
      const order = await Order.findOne({ orderId })
          .populate({
              path: 'orderItems.product',
              select: 'productName variants',
          })
          .populate({
              path: 'userId',
              select: 'name',
          })
          .lean();

      console.log("Inside invoice", order);
      if (!order) return res.status(STATUS_CODES.NOT_FOUND).send('Order not found');

      // Access the first address in the array (or the specific address you want to display)
      const selectedAddress = order.address && order.address.length > 0 ? order.address[0] : null;
      if (!selectedAddress) return res.status(STATUS_CODES.NOT_FOUND).send('Address not found');

      // Initialize PDF document
      const doc = new PDFDocument({
          margin: 50,
          size: 'A4',
          bufferPages: true,
      });

      // Set response headers for PDF download
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename=invoice-${orderId}.pdf`);
      doc.pipe(res);

      // Header section
      doc.fontSize(24)
          .text('SHOEFLIX', 50, 50, { align: 'left' })
          .fontSize(10)
          .text('www.shoeflix.com', 50, 80, { align: 'left' })
          .text('support@shoeflix.com', 50, 95, { align: 'left' })
          .text('+91 98765 43210', 50, 110, { align: 'left' });

      doc.fontSize(20)
          .text('INVOICE', 300, 50, { align: 'right', width: 250 })
          .fontSize(10)
          .text(`Invoice No: ${orderId}`, 300, 80, { align: 'right', width: 250 })
          .text(`Date: ${new Date().toLocaleDateString()}`, 300, 95, { align: 'right', width: 250 })
          .text(`Order Date: ${new Date(order.createdOn).toLocaleDateString()}`, 300, 110, { align: 'right', width: 250 });

      // Separator line
      doc.moveTo(50, 140).lineTo(550, 140).stroke();

      // Bill To section
      doc.fontSize(14)
          .text('Bill To:', 50, 170)
          .fontSize(10)
          .text(selectedAddress.name || order.userId.name || 'Customer', 50, 190)
          .text(selectedAddress.landMark || '', 50, 205)
          .text(
              `${selectedAddress.city || 'N/A'}, ${selectedAddress.state || 'N/A'} - ${selectedAddress.pincode || 'N/A'}`,
              50,
              220
          )
          .text(`Phone: ${selectedAddress.phone || 'N/A'}`, 50, 235)
          .text(`Alt Phone: ${selectedAddress.altPhone || 'N/A'}`, 50, 250);

      // Table for order items
      const tableTop = 300;
      const tableHeaders = {
          item: { x: 50, width: 200 },
          size: { x: 250, width: 50 },
          qty: { x: 300, width: 70 },
          price: { x: 370, width: 90 },
          amount: { x: 460, width: 90 },
      };

      // Table header background
      doc.rect(50, tableTop - 10, 500, 25).fill('#f6f6f6');
      doc.fillColor('black')
          .fontSize(10)
          .text('Item Description', tableHeaders.item.x, tableTop)
          .text('Size', tableHeaders.size.x, tableTop, { width: tableHeaders.size.width, align: 'center' })
          .text('Qty', tableHeaders.qty.x, tableTop, { width: tableHeaders.qty.width, align: 'center' })
          .text('Unit Price', tableHeaders.price.x, tableTop, { width: tableHeaders.price.width, align: 'right' })
          .text('Amount', tableHeaders.amount.x, tableTop, { width: tableHeaders.amount.width, align: 'right' });

      // Table rows for order items
      let yPosition = tableTop + 30;
      let subtotal = 0;

      order.orderItems.forEach((item) => {
          const price = item.price || 0;
          const amount = item.variants.quantity * price;
          subtotal += amount;

          doc.text(item.product.productName, tableHeaders.item.x, yPosition, { width: tableHeaders.item.width })
              .text(item.variants.size, tableHeaders.size.x, yPosition, { width: tableHeaders.size.width, align: 'center' })
              .text(item.variants.quantity.toString(), tableHeaders.qty.x, yPosition, { width: tableHeaders.qty.width, align: 'center' })
              .text(`₹${price.toFixed(2)}`, tableHeaders.price.x, yPosition, { width: tableHeaders.price.width, align: 'right' })
              .text(`₹${amount.toFixed(2)}`, tableHeaders.amount.x, yPosition, { width: tableHeaders.amount.width, align: 'right' });

          yPosition += 25;
      });

      // Separator line after table
      doc.moveTo(50, yPosition).lineTo(550, yPosition).stroke();
      yPosition += 20;

      // Price summary section
      const summaryX = 370;
      const summaryWidth = 180;

      doc.text('Subtotal:', summaryX, yPosition, { width: 90, align: 'right' })
          .text(`₹${subtotal.toFixed(2)}`, summaryX + 90, yPosition, { width: 90, align: 'right' });

      if (order.offerDiscount > 0) {
          yPosition += 20;
          doc.text('Offer Discount:', summaryX, yPosition, { width: 90, align: 'right' })
              .text(`-₹${order.offerDiscount.toFixed(2)}`, summaryX + 90, yPosition, { width: 90, align: 'right' });
      }

      if (order.couponDiscount > 0) {
          yPosition += 20;
          doc.text('Coupon Discount:', summaryX, yPosition, { width: 90, align: 'right' })
              .text(`-₹${order.couponDiscount.toFixed(2)}`, summaryX + 90, yPosition, { width: 90, align: 'right' });
      }

      if (order.couponApplied && order.couponCode) {
          yPosition += 20;
          doc.text(`Coupon (${order.couponCode}):`, summaryX, yPosition, { width: 90, align: 'right' });
      }

      yPosition += 25;
      doc.rect(summaryX - 10, yPosition - 5, summaryWidth, 25).fill('#f6f6f6');
      doc.fillColor('black')
          .fontSize(12)
          .text('Total:', summaryX, yPosition, { width: 90, align: 'right' })
          .text(`₹${order.finalAmount.toFixed(2)}`, summaryX + 90, yPosition, { width: 90, align: 'right' });

      // Payment information section
      yPosition += 50;
      doc.fontSize(10)
          .text('Payment Information', 50, yPosition)
          .text(`Method: ${order.paymentMethod}`, 50, yPosition + 15)
          .text(`Status: ${order.status === 'Delivered' ? 'Paid' : order.paymentDetails?.status || order.status}`, 50, yPosition + 30);

      // Footer section
      doc.fontSize(10)
          .text('Thank you for shopping with SHOEFLIX!', 50, doc.page.height - 100, { align: 'center' })
          .fontSize(8)
          .text('Terms & Conditions:', 50, doc.page.height - 80)
          .text('1. All prices are in INR and include GST where applicable.', 50, doc.page.height - 70)
          .text('2. This is a computer-generated invoice and requires no signature.', 50, doc.page.height - 60);

      // Finalize the PDF
      doc.end();
  } catch (error) {
      console.error('Error generating invoice:', error);
      res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).send('Error generating invoice');
  }
};

module.exports = {
    loadCheckoutPage,
    processCheckout,
    createRazorpayOrder,
    verifyRazorpayPayment,
    handlePaymentDismissal,
    loadCheckoutAddress,
    addressPost,
    loadEditAddress,
    editAddress,
    loadThankYouPage,
    cancelOrder,
    cancelProduct,
    returnProduct,
    downloadInvoice,
    requestCancelOrder,
    loadOrderFailurePage,
    createRazorpayOrderForRetry
    
};