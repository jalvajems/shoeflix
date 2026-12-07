const STATUS_CODES = require('../../constants/statusCodes');
const User = require("../../models/userSchema");
const Address = require("../../models/addressSchema");
const Order = require("../../models/orderSchema");
const nodemailer = require("nodemailer");
const bcrypt = require("bcrypt");
const env = require("dotenv").config();
const session = require("express-session");
const {
  OTP_EXPIRY_MS,
  normalizeEmail,
  normalizeString,
  isValidEmail,
  isValidName,
  isValidPhone,
  createOtpSession,
  getOtpSession,
  clearOtpSession,
  canResendOtp,
  verifyScopedOtp,
  validatePasswordResetInput,
  validateAddressInput
} = require("../../helpers/validation");

const OTP_EMAIL_COPY = {
  changeEmail: {
    subject: "Your OTP to verify email change",
    heading: "Use this OTP to verify your email change"
  },
  changePassword: {
    subject: "Your OTP to change password",
    heading: "Use this OTP to verify your password change"
  },
  forgotPassword: {
    subject: "Your OTP for password reset",
    heading: "Use this OTP to reset your password"
  }
};

// Password Resetting Functions
function generateOtp() {
  console.log('creating otp');
  const digits = "1234567890";
  let otp = "";
  for (let i = 0; i < 6; i++) {
    otp += digits[Math.floor(Math.random() * 10)];
  }
  return otp;
}

const sendVerificationEmail = async (email, otp, purpose = "forgotPassword") => {
  try {
    const copy = OTP_EMAIL_COPY[purpose] || OTP_EMAIL_COPY.forgotPassword;
    const transporter = nodemailer.createTransport({
      service: "gmail",
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        user: process.env.NODEMAILER_EMAIL,
        pass: process.env.NODEMAILER_PASSWORD,
      },
    });
    const mailOptions = {
      from: process.env.NODEMAILER_EMAIL,
      to: email,
      subject: copy.subject,
      text: `${copy.heading}. Your OTP is ${otp}`,
      html: `<p>${copy.heading}.</p><h4>Your OTP: ${otp}</h4>`,
    };
    const info = await transporter.sendMail(mailOptions);
    return Boolean(info && info.accepted && info.accepted.length > 0);
  } catch (error) {
    console.error("error sending email", error);
    return false;
  }
};

const securePassword = async (password) => {
  const passwordHash = await bcrypt.hash(password, 10);
  return passwordHash;
};

function resolveVerifiedPasswordFlow(req) {
  const preferredOrder = req.session.user
    ? ["changePassword", "forgotPassword"]
    : ["forgotPassword", "changePassword"];

  for (const flow of preferredOrder) {
    const data = getOtpSession(req, flow);
    if (data && data.verified && data.email) {
      return { flow, data };
    }
  }
  return null;
}

const getForgotPassPage = async (req, res) => {
  try {
    res.render("forgot-password");
  } catch (error) {
    res.redirect("/pageNotFound");
  }
};

const getForgotPassOtpPage = async (req, res) => {
  try {
    const sessionData = getOtpSession(req, "forgotPassword");
    if (!sessionData || !sessionData.email) {
      return res.redirect("/forgot-password");
    }
    return res.render("forgotPass-otp");
  } catch (error) {
    return res.redirect("/pageNotFound");
  }
};

const forgotEmailValid = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);

    if (!email || !isValidEmail(email)) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("forgot-password", {
        message: "Please enter a valid email address"
      });
    }

    const findUser = await User.findOne({ email });
    if (!findUser) {
      return res.status(STATUS_CODES.NOT_FOUND).render("forgot-password", {
        message: "User with this email does not exist!"
      });
    }

    if (!findUser.password) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("forgot-password", {
        message: "This account uses Google Sign-In. Please log in with Google."
      });
    }

    const otp = generateOtp();
    const emailSent = await sendVerificationEmail(email, otp, "forgotPassword");
    if (emailSent) {
      createOtpSession(req, "forgotPassword", { otp, email });
      return req.session.save((err) => {
        if (err) {
          console.error("Session save error in forgotEmailValid:", err);
          return res.redirect("/pageNotFound");
        }
        return res.redirect("/forgot-pass-otp");
      });
    } else {
      return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).render("forgot-password", {
        message: "Failed to send the OTP. Please try again"
      });
    }
  } catch (error) {
    console.error("Error in forgotEmailValid:", error);
    return res.redirect("/pageNotFound");
  }
};

const verifyForgotPassOtp = async (req, res) => {
  try {
    const otpCheck = verifyScopedOtp(req, "forgotPassword", req.body.otp);
    if (otpCheck.valid) {
      return req.session.save((err) => {
        if (err) {
          return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({
            success: false,
            message: "An error occurred. Please try again"
          });
        }
        return res.json({ success: true, redirectUrl: "/reset-password" });
      });
    } else {
      return res.json({ success: false, message: otpCheck.message });
    }
  } catch (error) {
    return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: "An error occurred. Please try again" });
  }
};

const getResetPassPage = async (req, res) => {
  try {
    const verifiedFlow = resolveVerifiedPasswordFlow(req);
    if (!verifiedFlow) {
      return res.redirect(req.session.user ? "/change-password" : "/forgot-password");
    }
    return res.render("reset-password", {
      isLoggedIn: Boolean(req.session.user),
      message: null
    });
  } catch (error) {
    return res.redirect("/pageNotFound");
  }
};

const resendOtp = async (req, res) => {
  try {
    const requestedFlow = normalizeString(req.body && req.body.flow);
    const candidateFlows = ["forgotPassword", "changePassword", "changeEmail"];
    const activeFlow = candidateFlows.includes(requestedFlow)
      ? requestedFlow
      : candidateFlows.find((flow) => {
          const data = getOtpSession(req, flow);
          return data && data.email && !data.verified;
        });

    const sessionData = activeFlow ? getOtpSession(req, activeFlow) : null;
    const email = sessionData && sessionData.email;
    if (!email) {
      return res.status(STATUS_CODES.BAD_REQUEST).json({
        success: false,
        message: "Verification session expired. Please try again."
      });
    }

    const cooldown = canResendOtp(sessionData);
    if (!cooldown.allowed) {
      return res.status(STATUS_CODES.BAD_REQUEST).json({
        success: false,
        message: cooldown.message
      });
    }

    const otp = generateOtp();
    const emailSent = await sendVerificationEmail(email, otp, activeFlow);
    if (emailSent) {
      sessionData.otp = otp;
      sessionData.expiresAt = Date.now() + OTP_EXPIRY_MS;
      sessionData.lastSentAt = Date.now();
      sessionData.attempts = 0;
      return res.status(STATUS_CODES.OK).json({ success: true, message: "OTP resent successfully" });
    } else {
      return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: "Failed to resend OTP. Please try again." });
    }
  } catch (error) {
    console.error("Error in resend otp", error);
    return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({ success: false, message: "Internal Server Error" });
  }
};

const postNewPassword = async (req, res) => {
  try {
    const isLoggedIn = Boolean(req.session.user);
    const verifiedFlow = resolveVerifiedPasswordFlow(req);
    if (!verifiedFlow) {
      return res.redirect(isLoggedIn ? "/change-password" : "/forgot-password");
    }

    const validation = validatePasswordResetInput(req.body);
    if (!validation.valid) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("reset-password", {
        isLoggedIn,
        message: validation.message
      });
    }

    const email = verifiedFlow.data.email;
    const existingUser = await User.findOne({ email });
    if (!existingUser) {
      clearOtpSession(req, verifiedFlow.flow);
      return res.redirect(isLoggedIn ? "/userProfile" : "/login");
    }

    if (existingUser.password) {
      const samePassword = await bcrypt.compare(validation.password, existingUser.password);
      if (samePassword) {
        return res.status(STATUS_CODES.BAD_REQUEST).render("reset-password", {
          isLoggedIn,
          message: "New password must be different from your current password"
        });
      }
    }

    const passwordHash = await securePassword(validation.password);
    await User.updateOne(
      { email },
      { $set: { password: passwordHash } }
    );

    req.session.loginEmail = null;
    clearOtpSession(req, verifiedFlow.flow);

    return res.redirect(isLoggedIn ? "/userProfile?tab=dashboard" : "/login");
  } catch (error) {
    console.error('error---------', error);
    return res.redirect("/pageNotFound");
  }
};
const loadUserProfile = async (req, res) => {
  try {
    const userId = req.session.user;
    const userData = await User.findById(userId);
    const addressData = await Address.findOne({ userId: userId });

    const orderPage = parseInt(req.query.page) || 1;
    const orderLimit = 5;
    const orderSkip = (orderPage - 1) * orderLimit;
    const orders = await Order.find({ userId })
      .populate({
        path: 'orderItems.product',
        select: 'productName productImage'
      })
      .sort({ createdOn: -1 })
      .skip(orderSkip)
      .limit(orderLimit)
      .lean();

    orders.forEach(order => {
      order.orderItems = order.orderItems.map(item => ({
        ...item,
        name: item.product ? item.product.productName : 'Unknown Product',
        productImage: item.product && item.product.productImage ? item.product.productImage[0] : '/public/uploads/product-images/default.jpg'
      }));
    });

    const totalOrders = await Order.countDocuments({ userId });
    const totalPages = Math.ceil(totalOrders / orderLimit);

     const walletPage = parseInt(req.query.page) || 1;
    const walletLimit = 5;  
    const walletSkip = (walletPage - 1) * walletLimit;
    const walletHistory = userData.walletHistory
      ? userData.walletHistory
           .sort((a, b) => new Date(b.date) - new Date(a.date))
          .slice(walletSkip, walletSkip + walletLimit)
      : [];

    const totalWalletTransactions = userData.walletHistory ? userData.walletHistory.length : 0;
    const walletTotalPages = Math.ceil(totalWalletTransactions / walletLimit);

    res.render('profile', {
      user: userData,
      userAddress: addressData,
      orders,
      currentPage: orderPage,
      totalPages,
      walletHistory,
      walletCurrentPage: walletPage,
      walletTotalPages
    });
  } catch (error) {
    console.error("error for retrieve profile data", error);
    res.redirect("/pageNotFound");
  }
};

const updateProfile = async (req, res) => {
  try {
    const userId = req.session.user;
    const name = normalizeString(req.body.name || req.body.username);
    const phone = normalizeString(req.body.phone || req.body.mobile);

    if (!isValidName(name)) {
      return res.status(STATUS_CODES.BAD_REQUEST).json({
        success: false,
        message: 'Name must be 2-50 characters and contain only letters and spaces'
      });
    }

    if (!isValidPhone(phone)) {
      return res.status(STATUS_CODES.BAD_REQUEST).json({
        success: false,
        message: 'Please enter a valid 10-digit phone number'
      });
    }

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { name, phone },
      { new: true }
    );

    if (!updatedUser) {
      return res.status(STATUS_CODES.NOT_FOUND).json({
        success: false,
        message: 'User not found'
      });
    }

    res.json({
      success: true,
      message: 'Profile updated successfully'
    });
  } catch (error) {
    console.error('Error updating profile:', error);
    res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: 'Error updating profile'
    });
  }
};

// Change Email Functions
const changeEmail = async (req, res) => {
  try {
    res.render("change-email");
  } catch (error) {
    res.redirect("/pageNotFound");
  }
};

const getChangeEmailOtpPage = async (req, res) => {
  try {
    const sessionData = getOtpSession(req, "changeEmail");
    if (!sessionData || !sessionData.email) {
      return res.redirect("/change-email");
    }
    return res.render("change-email-otp");
  } catch (error) {
    return res.redirect("/pageNotFound");
  }
};

const changeEmailValid = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const userId = req.session.user;

    if (!email || !isValidEmail(email)) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("change-email", {
        message: "Please enter a valid email address"
      });
    }

    const currentUser = await User.findById(userId);
    if (!currentUser || currentUser.email !== email) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("change-email", {
        message: "Please enter your current email address"
      });
    }

    const otp = generateOtp();
    const emailSent = await sendVerificationEmail(email, otp, "changeEmail");
    if (emailSent) {
      createOtpSession(req, "changeEmail", { otp, email });
      return req.session.save((err) => {
        if (err) {
          console.error("Session save error in changeEmailValid:", err);
          return res.redirect("/pageNotFound");
        }
        return res.redirect("/change-email-otp");
      });
    } else {
      return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).render("change-email", {
        message: "Failed to send OTP. Please try again"
      });
    }
  } catch (error) {
    console.error("Error in changeEmailValid:", error);
    return res.redirect("/pageNotFound");
  }
};

const verifyEmailOtp = async (req, res) => {
  try {
    const otpCheck = verifyScopedOtp(req, "changeEmail", req.body.otp);
    if (otpCheck.valid) {
      return req.session.save((err) => {
        if (err) {
          return res.json({
            success: false,
            message: "An error occurred during verification. Please try again."
          });
        }
        return res.json({
          success: true,
          redirectUrl: "/update-email"
        });
      });
    } else {
      return res.json({
        success: false,
        message: otpCheck.message
      });
    }
  } catch (error) {
    console.error("OTP verification error:", error);
    return res.json({
      success: false,
      message: "An error occurred during verification. Please try again."
    });
  }
};

const getUpdateEmailPage = async (req, res) => {
  try {
    const sessionData = getOtpSession(req, "changeEmail");
    if (!sessionData || !sessionData.verified) {
      return res.redirect("/change-email");
    }
    return res.render('update-email', { message: null });
  } catch (error) {
    console.error("Error loading update email page:", error);
    return res.redirect("/pageNotFound");
  }
};

const updateEmail = async (req, res) => {
  try {
    const sessionData = getOtpSession(req, "changeEmail");
    if (!sessionData || !sessionData.verified) {
      return res.redirect("/change-email");
    }

    const newEmail = normalizeEmail(req.body.email);
    const userId = req.session.user;

    if (!newEmail || !isValidEmail(newEmail)) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("update-email", {
        message: "Please enter a valid email address."
      });
    }

    const currentUser = await User.findById(userId);
    if (currentUser && currentUser.email === newEmail) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("update-email", {
        message: "Please enter a different email address from your current email."
      });
    }

    const emailExists = await User.findOne({ email: newEmail, _id: { $ne: userId } });
    if (emailExists) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("update-email", {
        message: "This email already exists. Please try again with a new email."
      });
    }

    await User.findByIdAndUpdate(userId, { email: newEmail });
    clearOtpSession(req, "changeEmail");

    return res.redirect("/userProfile?tab=dashboard");
  } catch (error) {
    console.error("Error updating email:", error);
    return res.redirect("/pageNotFound");
  }
};

// Change Password Functions
const changePassword = async (req, res) => {
  try {
    return res.render("change-password");
  } catch (error) {
    return res.redirect("/pageNotFound");
  }
};

const getChangePasswordOtpPage = async (req, res) => {
  try {
    const sessionData = getOtpSession(req, "changePassword");
    if (!sessionData || !sessionData.email) {
      return res.redirect("/change-password");
    }
    return res.render("change-password-otp");
  } catch (error) {
    return res.redirect("/pageNotFound");
  }
};

const changePasswordValid = async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const userId = req.session.user;

    if (!email || !isValidEmail(email)) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("change-password", {
        message: "Please enter a valid email address"
      });
    }

    const currentUser = await User.findOne({ _id: userId });

    if (!currentUser) {
      return res.status(STATUS_CODES.NOT_FOUND).render("change-password", { message: "User not exist with this email" });
    }

    if (!currentUser.password) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("change-password", {
        message: "This account uses Google Sign-In. Password cannot be changed here."
      });
    }

    if (currentUser.email !== email) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("change-password", { message: "Please enter current email" });
    }

    const otp = generateOtp();
    const emailSent = await sendVerificationEmail(email, otp, "changePassword");
    if (emailSent) {
      createOtpSession(req, "changePassword", { otp, email });
      return req.session.save((err) => {
        if (err) {
          console.error("Session save error in changePasswordValid:", err);
          return res.redirect("/pageNotFound");
        }
        return res.redirect("/change-password-otp");
      });
    } else {
      return res.status(STATUS_CODES.INTERNAL_SERVER_ERROR).render("change-password", {
        message: "Failed to send OTP. Please try again"
      });
    }
  } catch (error) {
    console.error("Error in change password validation", error);
    return res.redirect("/pageNotFound");
  }
};

const verifyChangePassOtp = (req, res) => {
  try {
    const otpCheck = verifyScopedOtp(req, "changePassword", req.body.otp);
    if (otpCheck.valid) {
      return req.session.save((err) => {
        if (err) {
          return res.json({
            success: false,
            message: "An error occurred during verification. Please try again."
          });
        }
        return res.json({
          success: true,
          redirectUrl: "/reset-password"
        });
      });
    } else {
      return res.json({
        success: false,
        message: otpCheck.message
      });
    }
  } catch (error) {
    return res.json({
      success: false,
      message: "An error occurred during verification. Please try again."
    });
  }
};

// Address Functions
const addAddress = async (req, res) => {
  try {
    const user = req.session.user;
    return res.render("add-address", { user: user });
  } catch (error) {
    return res.redirect("pageNotFound");
  }
};

const postAddAddress = async (req, res) => {
  try {
    const userId = req.session.user;
    const validation = validateAddressInput(req.body);
    if (!validation.valid) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("add-address", {
        user: userId,
        message: validation.message
      });
    }

    const userData = await User.findOne({ _id: userId });
    if (!userData) {
      return res.redirect("/login");
    }

    const userAddress = await Address.findOne({ userId: userData._id });
    if (!userAddress) {
      const newAddress = new Address({
        userId: userData._id,
        address: [validation.data]
      });
      await newAddress.save();
    } else {
      userAddress.address.push(validation.data);
      await userAddress.save();
    }
    return res.redirect("/userProfile?tab=address");
  } catch (error) {
    console.error("Error adding address:", error);
    return res.redirect("/pageNotFound");
  }
};

const editAddress = async (req, res) => {
  try {
    const addressId = req.query.id;
    const user = req.session.user;
    const currAddress = await Address.findOne({ userId: user, "address._id": addressId });
    if (!currAddress) {
      return res.redirect("/pageNotFound");
    }

    const addressData = currAddress.address.find((item) => {
      return item._id.toString() === addressId.toString();
    });

    if (!addressData) {
      return res.redirect("/pageNotFound");
    }

    return res.render("edit-address", { address: addressData, user: user });
  } catch (error) {
    console.log("Error in edit address", error);
    return res.redirect("/pageNotFound");
  }
};

const postEditAddress = async (req, res) => {
  try {
    const addressId = req.query.id;
    const user = req.session.user;
    const findAddress = await Address.findOne({ userId: user, "address._id": addressId });
    if (!findAddress) {
      return res.redirect("/pageNotFound");
    }

    const validation = validateAddressInput(req.body);
    if (!validation.valid) {
      return res.status(STATUS_CODES.BAD_REQUEST).render("edit-address", {
        address: { _id: addressId, ...req.body },
        user,
        message: validation.message
      });
    }

    await Address.updateOne(
      { userId: user, "address._id": addressId },
      {
        $set: {
          "address.$": {
            _id: addressId,
            ...validation.data
          }
        }
      }
    );

    return res.redirect("/userProfile?tab=address");
  } catch (error) {
    console.error("Error in edit address", error);
    res.redirect("/pageNotFound");
  }
};

const deleteAddress = async (req, res) => {
  try {
    const addressId = req.query.id;
    const userId = req.session.user;
    const findAddress = await Address.findOne({ userId, "address._id": addressId });
    if (!findAddress) {
      return res.status(STATUS_CODES.NOT_FOUND).send("Address not found");
    }

    await Address.updateOne(
      { userId, "address._id": addressId },
      {
        $pull: {
          address: {
            _id: addressId,
          }
        }
      }
    );

    res.redirect("/userProfile");
  } catch (error) {
    console.error("Error in delete address:", error);
    return res.redirect("/pageNotFound");
  }
};

module.exports = {
  getForgotPassPage,
  getForgotPassOtpPage,
  forgotEmailValid,
  verifyForgotPassOtp,
  getResetPassPage,
  resendOtp,
  postNewPassword,
  userProfile: loadUserProfile,
  updateProfile,
  changeEmail,
  getChangeEmailOtpPage,
  changeEmailValid,
  verifyEmailOtp,
  getUpdateEmailPage,
  updateEmail,
  changePassword,
  getChangePasswordOtpPage,
  changePasswordValid,
  verifyChangePassOtp,
  addAddress,
  postAddAddress,
  editAddress,
  postEditAddress,
  deleteAddress
};