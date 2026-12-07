const OTP_EXPIRY_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_OTP_ATTEMPTS = 5;

const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const NAME_REGEX = /^[A-Za-z\s]{2,50}$/;
const ALPHA_SPACE_REGEX = /^[A-Za-z\s]+$/;
const PHONE_REGEX = /^\d{10}$/;
const PINCODE_REGEX = /^\d{6}$/;
const OTP_REGEX = /^\d{6}$/;

function normalizeString(value) {
    return typeof value === "string" ? value.trim() : "";
}


function normalizeEmail(value) {
    return normalizeString(value).toLowerCase();
}

function isValidEmail(email) {
    return EMAIL_REGEX.test(normalizeEmail(email));
}

function isValidName(name) {
    return NAME_REGEX.test(normalizeString(name));
}

function isValidPhone(phone) {
    const cleaned = normalizeString(phone);
    return PHONE_REGEX.test(cleaned) && !/^0{10}$/.test(cleaned);
}

function isValidPassword(password) {
    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
        return false;
    }
    return /[a-zA-Z]/.test(password) && /\d/.test(password);
}

function isValidOtpFormat(otp) {
    return OTP_REGEX.test(normalizeString(otp));
}

function verifySessionOtp(enteredOtp, sessionOtp, expiresAt) {
    const normalizedEntered = normalizeString(enteredOtp);
    const normalizedSession = normalizeString(sessionOtp);

    if (!normalizedEntered || !normalizedSession) {
        return { valid: false, message: "OTP session has expired or is invalid. Please request a new OTP." };
    }

    if (!isValidOtpFormat(normalizedEntered)) {
        return { valid: false, message: "OTP must be a 6-digit number." };
    }

    if (expiresAt && Date.now() > expiresAt) {
        return { valid: false, expired: true, message: "OTP has expired. Please request a new OTP." };
    }

    if (normalizedEntered !== normalizedSession) {
        return { valid: false, message: "Invalid OTP. Please try again." };
    }

    return { valid: true };
}

function validateSignupInput(body = {}) {
    const name = normalizeString(body.name);
    const email = normalizeEmail(body.email);
    const phone = normalizeString(body.phone);
    const password = typeof body.password === "string" ? body.password : "";
    const cPassword = typeof body.cPassword === "string" ? body.cPassword : "";

    if (!name) {
        return { valid: false, message: "Please enter your name" };
    }
    if (!isValidName(name)) {
        return { valid: false, message: "Name must be 2-50 characters and contain only letters and spaces" };
    }
    if (!email || !isValidEmail(email)) {
        return { valid: false, message: "Please enter a valid email address" };
    }
    if (!isValidPhone(phone)) {
        return { valid: false, message: "Please enter a valid 10-digit phone number" };
    }
    if (!isValidPassword(password)) {
        return {
            valid: false,
            message: "Password must be at least 8 characters long and include both letters and numbers"
        };
    }
    if (password !== cPassword) {
        return { valid: false, message: "Passwords do not match" };
    }

    return {
        valid: true,
        data: { name, email, phone, password }
    };
}

function validateLoginInput(body = {}) {
    const email = normalizeEmail(body.email);
    const password = typeof body.password === "string" ? body.password : "";

    if (!email || !isValidEmail(email)) {
        return { valid: false, message: "Please enter a valid email address" };
    }
    if (!password || password.trim().length === 0) {
        return { valid: false, message: "Please enter your password" };
    }

    return {
        valid: true,
        data: { email, password }
    };
}

function validatePasswordResetInput(body = {}) {
    const newPass1 = typeof body.newPass1 === "string" ? body.newPass1 : "";
    const newPass2 = typeof body.newPass2 === "string" ? body.newPass2 : "";

    if (!isValidPassword(newPass1)) {
        return {
            valid: false,
            message: "Password must be at least 8 characters long and include both letters and numbers"
        };
    }
    if (newPass1 !== newPass2) {
        return { valid: false, message: "Passwords do not match" };
    }

    return { valid: true, password: newPass1 };
}

function validateAddressInput(body = {}) {
    const addressType = normalizeString(body.addressType);
    const name = normalizeString(body.name);
    const city = normalizeString(body.city);
    const landMark = normalizeString(body.landMark);
    const state = normalizeString(body.state);
    const pincode = normalizeString(body.pincode != null ? String(body.pincode) : "");
    const phone = normalizeString(body.phone != null ? String(body.phone) : "");
    const altPhone = normalizeString(body.altPhone != null ? String(body.altPhone) : "");

    const textFields = [
        ["Address type", addressType],
        ["Name", name],
        ["City", city],
        ["Landmark", landMark],
        ["State", state]
    ];

    for (const [label, value] of textFields) {
        if (!value) {
            return { valid: false, message: `${label} is required` };
        }
        if (!ALPHA_SPACE_REGEX.test(value)) {
            return { valid: false, message: `${label} should contain letters and spaces only` };
        }
    }

    if (!PINCODE_REGEX.test(pincode)) {
        return { valid: false, message: "Pincode must be a 6-digit number" };
    }
    if (!isValidPhone(phone)) {
        return { valid: false, message: "Phone number must be a valid 10-digit number" };
    }
    if (altPhone) {
        if (!isValidPhone(altPhone)) {
            return { valid: false, message: "Alternate phone number must be a valid 10-digit number" };
        }
        if (altPhone === phone) {
            return { valid: false, message: "Phone number and alternate phone number must be different" };
        }
    }

    return {
        valid: true,
        data: {
            addressType,
            name,
            city,
            landMark,
            state,
            pincode: Number(pincode),
            phone,
            altPhone: altPhone || undefined
        }
    };
}

function createOtpSession(req, flow, payload = {}) {
    if (!req.session.otpFlows) {
        req.session.otpFlows = {};
    }
    req.session.otpFlows[flow] = {
        ...payload,
        otp: payload.otp,
        expiresAt: Date.now() + OTP_EXPIRY_MS,
        lastSentAt: Date.now(),
        attempts: 0,
        verified: false
    };
    return req.session.otpFlows[flow];
}

function getOtpSession(req, flow) {
    return req.session && req.session.otpFlows ? req.session.otpFlows[flow] || null : null;
}

function clearOtpSession(req, flow) {
    if (req.session && req.session.otpFlows) {
        delete req.session.otpFlows[flow];
    }
}

function canResendOtp(sessionData) {
    if (!sessionData || !sessionData.lastSentAt) {
        return { allowed: true };
    }
    const elapsed = Date.now() - sessionData.lastSentAt;
    if (elapsed < OTP_RESEND_COOLDOWN_MS) {
        const waitSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return {
            allowed: false,
            waitSeconds,
            message: `Please wait ${waitSeconds} second(s) before requesting a new OTP.`
        };
    }
    return { allowed: true };
}

function verifyScopedOtp(req, flow, enteredOtp) {
    const sessionData = getOtpSession(req, flow);
    if (!sessionData || !sessionData.otp) {
        return { valid: false, message: "OTP session has expired or is invalid. Please request a new OTP." };
    }

    if (sessionData.attempts >= MAX_OTP_ATTEMPTS) {
        sessionData.otp = null;
        return { valid: false, message: "Too many failed attempts. Please request a new OTP." };
    }

    const result = verifySessionOtp(enteredOtp, sessionData.otp, sessionData.expiresAt);
    if (!result.valid) {
        if (result.expired) {
            sessionData.otp = null;
            return result;
        }
        sessionData.attempts = (sessionData.attempts || 0) + 1;
        if (sessionData.attempts >= MAX_OTP_ATTEMPTS) {
            sessionData.otp = null;
            return { valid: false, message: "Too many failed attempts. Please request a new OTP." };
        }
        const remaining = MAX_OTP_ATTEMPTS - sessionData.attempts;
        return {
            valid: false,
            message: `${result.message} (${remaining} attempt${remaining === 1 ? "" : "s"} remaining)`
        };
    }

    sessionData.verified = true;
    sessionData.otp = null;
    sessionData.expiresAt = null;
    sessionData.attempts = 0;

    return { valid: true, sessionData };
}

module.exports = {
    OTP_EXPIRY_MS,
    OTP_RESEND_COOLDOWN_MS,
    MAX_OTP_ATTEMPTS,
    normalizeString,
    normalizeEmail,
    isValidEmail,
    isValidName,
    isValidPhone,
    isValidPassword,
    isValidOtpFormat,
    verifySessionOtp,
    createOtpSession,
    getOtpSession,
    clearOtpSession,
    canResendOtp,
    verifyScopedOtp,
    validateSignupInput,
    validateLoginInput,
    validatePasswordResetInput,
    validateAddressInput
};
