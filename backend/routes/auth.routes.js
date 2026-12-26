const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { performance } = require("perf_hooks");
const { Resend } = require("resend");

// Localized feature path configuration
const User = require("../models/User.model");
const AuditLog = require("../models/AuditLog.model");
const { verifyToken } = require("../shared/authGuard");
const { JWT_EXPIRY, SUPER_ADMIN_EMAIL, JWT_SECRET_FALLBACK } = require("../config/constants");

const router = express.Router();

// ==============================
// 📧 RESEND CONFIG
// ==============================
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

// ==============================
// 🔐 REGISTER
// ==============================
router.post("/register", async (req, res) => {
  try {
    let { firstName, lastName, nin, email, password, confirmPassword, phone, address, state, lga } = req.body;

    const hasResidentialLocation = [address, state, lga]
      .every((value) => typeof value === "string" && value.trim());
    if (!email || !password || !phone || !hasResidentialLocation) {
      return res.status(400).json({
        error: "Email, password, phone number, address, state, and local government are required",
      });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({
        error: "Passwords do not match",
      });
    }

    email = email.toLowerCase().trim();
    firstName = (firstName || "").trim();
    lastName = (lastName || "").trim();
    nin = (nin || "").trim();
    phone = (phone || "").trim();
    address = (address || "").trim();
    state = (state || "").trim();
    lga = (lga || "").trim();

    const phoneRegex = /^\+?[0-9\s().-]{8,15}$/;
    if (!phoneRegex.test(phone)) {
      return res.status(400).json({ error: "Please enter a valid phone number" });
    }

    if (password.length < 12) {
      return res.status(400).json({
        error: "Password must be at least 12 characters long",
      });
    }

    const hasPasswordUppercase = /[A-Z]/.test(password);
    const hasPasswordLowercase = /[a-z]/.test(password);
    const hasPasswordNumbers = /[0-9]/.test(password);
    const hasPasswordSpecial = /[!@#$%^&*]/.test(password);

    if (!hasPasswordUppercase || !hasPasswordLowercase || !hasPasswordNumbers || !hasPasswordSpecial) {
      return res.status(400).json({
        error: "Password must contain uppercase, lowercase, numbers, and special characters (!@#$%^&*)",
      });
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ error: "Email already registered" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    let assignedRole = "user";
    if (email === SUPER_ADMIN_EMAIL) {
      assignedRole = "super_admin";
    }

    const newUser = await User.create({
      firstName: firstName || "",
      lastName: lastName || "",
      nin: nin || "",
      email,
      phone,
      address,
      state,
      lga,
      password: hashedPassword,
      role: assignedRole,
      pricingTier: "standard",
      approvalStatus: assignedRole === "super_admin" ? "approved" : "pending",
    });

    res.status(201).json({
      message: newUser.approvalStatus === "approved"
        ? "User registered successfully"
        : "Your agent application was submitted for review",
      user: {
        id: newUser._id,
        email: newUser.email,
        phone: newUser.phone,
        units: newUser.units || 0,
        walletBalance: newUser.walletBalance || 0,
        walletBalanceKobo: newUser.walletBalanceKobo || 0,
        role: newUser.role,
        pricingTier: newUser.pricingTier || "standard",
        approvalStatus: newUser.approvalStatus,
      },
    });

  } catch (error) {
    console.error("❌ REGISTER ERROR:", error.message);
    res.status(500).json({
      error: "Registration failed",
      code: "REGISTRATION_FAILED"
    });
  }
});

// ==============================
// 🔐 LOGIN
// ==============================
router.post("/login", async (req, res) => {
  const startedAt = performance.now();
  const timings = {};
  res.once("finish", () => {
    if (process.env.LOGIN_TIMING_LOGS !== "true") return;

    console.info("LOGIN_TIMING", {
      status: res.statusCode,
      totalMs: Math.round((performance.now() - startedAt) * 10) / 10,
      ...timings,
    });
  });

  try {
    let { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        error: "Email and password required",
        message: "Email and password required",
      });
    }

    email = email.toLowerCase().trim();

    let stepStartedAt = performance.now();
    const user = await User.findOne({ email });
    timings.userLookupMs = Math.round((performance.now() - stepStartedAt) * 10) / 10;
    if (!user) {
      return res.status(400).json({
        error: "Invalid credentials",
        message: "Invalid credentials",
      });
    }

    stepStartedAt = performance.now();
    const isMatch = await bcrypt.compare(password, user.password);
    timings.passwordCheckMs = Math.round((performance.now() - stepStartedAt) * 10) / 10;
    if (!isMatch) {
      return res.status(400).json({
        error: "Invalid credentials",
        message: "Invalid credentials",
      });
    }

    if (user.status === "suspended") {
      return res.status(403).json({
        error: "Account suspended",
        message: "Account suspended",
      });
    }

    if (user.approvalStatus !== "approved") {
      const isPending = user.approvalStatus === "pending";
      const message = isPending
        ? "Your agent application is awaiting review. Contact WhatsApp Support for onboarding assistance."
        : "Your agent application was not approved. Contact WhatsApp Support for assistance.";
      return res.status(403).json({
        error: message,
        message,
        code: isPending ? "ACCOUNT_PENDING_APPROVAL" : "ACCOUNT_NOT_APPROVED",
      });
    }

    // Double check system fallback safety: ensure role matches email on-login
    if (user.email === "washingtonamedu@gmail.com" && user.role !== "super_admin") {
      user.role = "super_admin";
    }

    stepStartedAt = performance.now();
    user.lastLogin = new Date();
    await user.save();
    timings.lastLoginSaveMs = Math.round((performance.now() - stepStartedAt) * 10) / 10;

    // Generate JWT Token for seamless frontend storage and cross-platform mobile compatibility
    const JWT_SECRET = process.env.JWT_SECRET || JWT_SECRET_FALLBACK;
    stepStartedAt = performance.now();
    const token = jwt.sign(
      { id: user._id, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" } // Token remains active for 7 days
    );
    timings.tokenSignMs = Math.round((performance.now() - stepStartedAt) * 10) / 10;

    res.json({
      message: "Login successful",
      token,
      user: {
        id: user._id,
        email: user.email,
        phone: user.phone || "",
        units: user.units || 0,
        walletBalance: user.walletBalance || 0,
        walletBalanceKobo: user.walletBalanceKobo || 0,
        role: user.role,
        pricingTier: user.pricingTier || "standard",
      },
    });

  } catch (error) {
    console.error("❌ LOGIN ERROR:", error);
    res.status(500).json({
      error: error.message || "Login failed",
    });
  }
});

// ==============================
// 🔐 CHANGE PASSWORD (AUTHENTICATED)
// ==============================
router.post("/change-password", verifyToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user.id; // Pulled directly from verifyToken payload safely

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        error: "All fields are required",
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({
        error: "New password must be at least 6 characters",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        error: "User not found",
      });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({
        error: "Current password is incorrect",
      });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();
    try {
      await AuditLog.create({
        action: "USER_PROFILE_UPDATED",
        performedBy: user.email,
        userId: user._id,
        note: "User updated account details: password changed.",
      });
    } catch (auditError) {
      console.warn("User password audit log creation failed:", auditError.message);
    }

    res.json({ message: "Password updated successfully" });

  } catch (error) {
    console.error("❌ CHANGE PASSWORD ERROR:", error);
    res.status(500).json({
      error: "Failed to update password",
    });
  }
});

// ==============================
// 🔥 FORGOT PASSWORD (RESEND)
// ==============================
router.post("/forgot-password", async (req, res) => {
  try {
    let { email } = req.body;

    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    email = email.toLowerCase().trim();

    const user = await User.findOne({ email });

    if (!user) {
      return res.json({
        message: "If email exists, reset link has been sent",
      });
    }

    const token = crypto.randomBytes(32).toString("hex");

    user.resetToken = token;
    user.resetTokenExpiry = Date.now() + 15 * 60 * 1000;

    await user.save();

    if (!resend) {
      console.warn("RESEND_EMAIL_SKIPPED: missing RESEND_API_KEY for password reset.");
      return res.json({
        message: "If email exists, reset link has been sent",
      });
    }

    const resetLink = `${process.env.FRONTEND_URL}/reset-password/${token}`;

    await resend.emails.send({
      from: "Marthington <onboarding@resend.dev>",
      to: user.email,
      subject: "Reset Your Password",
      html: `
        <h2>Password Reset</h2>
        <p>Click the link below:</p>
        <a href="${resetLink}">${resetLink}</a>
        <p>This link expires in 15 minutes.</p>
      `,
    });

    res.json({
      message: "Reset link sent to your email",
    });

  } catch (error) {
    console.error("❌ RESEND ERROR:", error);
    res.status(500).json({
      error: "Failed to send reset email",
    });
  }
});

// ==============================
// 🔥 RESET PASSWORD
// ==============================
router.post("/reset-password/:token", async (req, res) => {
  try {
    const { token } = req.params;
    const { newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({
        error: "Password must be at least 6 characters",
      });
    }

    const user = await User.findOne({
      resetToken: token,
      resetTokenExpiry: { $gt: Date.now() },
    });

    if (!user) {
      return res.status(400).json({
        error: "Invalid or expired token",
      });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetToken = undefined;
    user.resetTokenExpiry = undefined;

    await user.save();

    res.json({
      message: "Password reset successful",
    });

  } catch (error) {
    console.error("❌ RESET PASSWORD ERROR:", error);
    res.status(500).json({
      error: "Failed to reset password",
    });
  }
});

module.exports = router;