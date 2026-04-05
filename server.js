const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const fs = require("fs/promises");
const path = require("path");
const nodemailer = require("nodemailer");
const mongoose = require("mongoose");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;
const CONTENT_FILE = path.join(__dirname, "data", "siteContent.json");
const ANALYTICS_FILE = path.join(__dirname, "data", "analytics.json");
const UPLOADS_DIR = path.join(__dirname, "uploads");

const defaultAnalytics = {
  admin: {
    logins: 0,
    failedLogins: 0,
    lastLoginAt: null,
    contentUpdates: 0,
    lastContentUpdateAt: null,
    uploads: 0,
    lastUploadAt: null,
  },
  leads: {
    contactSubmissions: 0,
    lastContactAt: null,
    siteVisitSubmissions: 0,
    lastSiteVisitAt: null,
  },
  traffic: {
    totalApiRequests: 0,
    endpoints: {},
  },
};

const storeSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    data: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  { timestamps: true, versionKey: false }
);

const ContentStore = mongoose.model("ContentStore", storeSchema, "content_store");
const AnalyticsStore = mongoose.model("AnalyticsStore", storeSchema, "analytics_store");

function getEnvSiteSettings() {
  return {
    brandName: process.env.SITE_BRAND_NAME,
    phone: process.env.SITE_PHONE,
    email: process.env.SITE_EMAIL,
    addressLine1: process.env.SITE_ADDRESS_LINE1,
    addressLine2: process.env.SITE_ADDRESS_LINE2,
    whatsappNumber: process.env.SITE_WHATSAPP_NUMBER,
  };
}

function mergeSiteSettings(content = {}) {
  const envSettings = getEnvSiteSettings();
  const fileSettings = content.siteSettings || {};
  return {
    ...content,
    siteSettings: {
      ...fileSettings,
      ...Object.fromEntries(
        Object.entries(envSettings).filter(([, value]) => typeof value === "string")
      ),
    },
  };
}

function stripSensitiveSiteSettings(content = {}) {
  const fileSettings = content.siteSettings || {};
  const {
    phone,
    email,
    addressLine1,
    addressLine2,
    whatsappNumber,
    ...safeSiteSettings
  } = fileSettings;
  return {
    ...content,
    siteSettings: safeSiteSettings,
  };
}

function ensureAnalyticsShape(data) {
  return {
    admin: {
      ...defaultAnalytics.admin,
      ...(data?.admin || {}),
    },
    leads: {
      ...defaultAnalytics.leads,
      ...(data?.leads || {}),
    },
    traffic: {
      ...defaultAnalytics.traffic,
      ...(data?.traffic || {}),
      endpoints: {
        ...(defaultAnalytics.traffic.endpoints || {}),
        ...(data?.traffic?.endpoints || {}),
      },
    },
  };
}

app.use(cors());
app.use(express.json({ limit: "20mb" }));
app.use("/uploads", express.static(UPLOADS_DIR));

async function readJson(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw);
  } catch (error) {
    return fallback;
  }
}

async function writeJson(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
}

async function readContent() {
  const fallback = await readJson(CONTENT_FILE, {});
  if (mongoose.connection.readyState !== 1) {
    return fallback;
  }
  const doc = await ContentStore.findOne({ key: "siteContent" }).lean();
  if (!doc?.data) {
    await ContentStore.findOneAndUpdate(
      { key: "siteContent" },
      { key: "siteContent", data: fallback },
      { upsert: true }
    );
    return fallback;
  }
  return doc.data;
}

async function writeContent(content) {
  if (mongoose.connection.readyState === 1) {
    await ContentStore.findOneAndUpdate(
      { key: "siteContent" },
      { key: "siteContent", data: content },
      { upsert: true }
    );
  }
  // Keep JSON backup only when DB is unavailable (or explicitly enabled).
  if (mongoose.connection.readyState !== 1 || process.env.ENABLE_LOCAL_BACKUP === "true") {
    await writeJson(CONTENT_FILE, content);
  }
}

async function readAnalytics() {
  const fallback = ensureAnalyticsShape(await readJson(ANALYTICS_FILE, defaultAnalytics));
  if (mongoose.connection.readyState !== 1) {
    return fallback;
  }
  const doc = await AnalyticsStore.findOne({ key: "analytics" }).lean();
  if (!doc?.data) {
    await AnalyticsStore.findOneAndUpdate(
      { key: "analytics" },
      { key: "analytics", data: fallback },
      { upsert: true }
    );
    return fallback;
  }
  return ensureAnalyticsShape(doc.data);
}

async function updateAnalytics(mutate) {
  const analytics = await readAnalytics();
  mutate(analytics);
  if (mongoose.connection.readyState === 1) {
    await AnalyticsStore.findOneAndUpdate(
      { key: "analytics" },
      { key: "analytics", data: analytics },
      { upsert: true }
    );
  }
  if (mongoose.connection.readyState !== 1 || process.env.ENABLE_LOCAL_BACKUP === "true") {
    await writeJson(ANALYTICS_FILE, analytics);
  }
}

function requireAdmin(req, res, next) {
  const configuredToken = process.env.ADMIN_TOKEN;
  if (!configuredToken) {
    return res
      .status(500)
      .json({ success: false, message: "ADMIN_TOKEN is not configured." });
  }
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (!token || token !== configuredToken) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  return next();
}

function isObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function validateContentPayload(payload) {
  if (!isObject(payload)) {
    return "Content payload must be a valid object.";
  }

  const requiredObjectKeys = ["siteSettings", "home", "calculator", "projects"];
  const requiredArrayKeys = ["navigation", "services", "products", "faqs"];

  for (const key of requiredObjectKeys) {
    if (!isObject(payload[key])) {
      return `Missing or invalid '${key}' object.`;
    }
  }

  for (const key of requiredArrayKeys) {
    if (!Array.isArray(payload[key])) {
      return `Missing or invalid '${key}' array.`;
    }
  }

  if (!Array.isArray(payload.home.heroSlides)) {
    return "home.heroSlides must be an array.";
  }
  if (!Array.isArray(payload.home.serviceHighlights)) {
    return "home.serviceHighlights must be an array.";
  }
  if (!Array.isArray(payload.home.mainPageImages)) {
    return "home.mainPageImages must be an array.";
  }

  if (!Array.isArray(payload.projects.categories) || !Array.isArray(payload.projects.items)) {
    return "projects.categories and projects.items must be arrays.";
  }

  return null;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

app.use("/api", async (req, res, next) => {
  const endpointKey = `${req.method} ${req.path}`;
  updateAnalytics((analytics) => {
    analytics.traffic.totalApiRequests += 1;
    analytics.traffic.endpoints[endpointKey] =
      (analytics.traffic.endpoints[endpointKey] || 0) + 1;
  }).catch(() => {});
  next();
});

app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Backend is running",
    env: process.env.NODE_ENV || "development",
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/content", async (req, res) => {
  try {
    const content = mergeSiteSettings(await readContent());
    res.json({ success: true, data: content });
  } catch (error) {
    res
      .status(500)
      .json({ success: false, message: "Failed to load content data." });
  }
});

app.post("/api/admin/login", async (req, res) => {
  const { username, password } = req.body;
  const adminUser = process.env.ADMIN_USERNAME;
  const adminPass = process.env.ADMIN_PASSWORD;
  const token = process.env.ADMIN_TOKEN;

  if (!adminUser || !adminPass || !token) {
    return res.status(500).json({
      success: false,
      message: "Admin auth is not configured. Set ADMIN_USERNAME, ADMIN_PASSWORD, ADMIN_TOKEN.",
    });
  }

  if (username === adminUser && password === adminPass) {
    await updateAnalytics((analytics) => {
      analytics.admin.logins += 1;
      analytics.admin.lastLoginAt = new Date().toISOString();
    });
    return res.json({ success: true, token });
  }

  await updateAnalytics((analytics) => {
    analytics.admin.failedLogins += 1;
  });

  return res
    .status(401)
    .json({ success: false, message: "Invalid username or password" });
});

app.get("/api/admin/analytics", requireAdmin, async (req, res) => {
  try {
    const [analytics, content] = await Promise.all([readAnalytics(), readContent()]);
    const summary = {
      totalProducts: (content.products || []).length,
      totalServices: (content.services || []).length,
      totalFaqs: (content.faqs || []).length,
      totalProjectItems: (content.projects?.items || []).length,
      totalNavLinks: (content.navigation || []).length,
      totalHeroSlides: (content.home?.heroSlides || []).length,
    };
    res.json({ success: true, data: { ...analytics, summary } });
  } catch (error) {
    res
      .status(500)
      .json({ success: false, message: "Failed to load analytics." });
  }
});

app.put("/api/content", requireAdmin, async (req, res) => {
  try {
    const updatedContent = req.body;
    const validationError = validateContentPayload(updatedContent);
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    // Persist only non-sensitive site settings; sensitive values are sourced from env.
    const contentToPersist = stripSensitiveSiteSettings(updatedContent);
    await writeContent(contentToPersist);
    await updateAnalytics((analytics) => {
      analytics.admin.contentUpdates += 1;
      analytics.admin.lastContentUpdateAt = new Date().toISOString();
    });
    res.json({ success: true, data: updatedContent });
  } catch (error) {
    res
      .status(500)
      .json({ success: false, message: "Failed to save content data." });
  }
});

app.post("/api/email", async (req, res) => {
  try {
    const { name, email, message } = req.body || {};
    if (!name || !email || !message) {
      return res
        .status(400)
        .json({ success: false, message: "Name, email, and message are required." });
    }

    await updateAnalytics((analytics) => {
      analytics.leads.contactSubmissions += 1;
      analytics.leads.lastContactAt = new Date().toISOString();
    });

    console.log("Contact form submission:", {
      name,
      email,
      message,
      at: new Date().toISOString(),
    });

    return res.json({ success: true, message: "Message received." });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to process message." });
  }
});

app.post("/api/booking", async (req, res) => {
  try {
    const { name, email, phone, city, propertyType, visitDate } = req.body || {};
    if (!name || !email || !phone || !city || !propertyType || !visitDate) {
      return res.status(400).json({
        success: false,
        message: "All booking fields are required.",
      });
    }

    const visitDatePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!visitDatePattern.test(visitDate)) {
      return res.status(400).json({
        success: false,
        message: "Invalid visit date format.",
      });
    }

    const selectedVisitDate = new Date(`${visitDate}T00:00:00`);
    if (Number.isNaN(selectedVisitDate.getTime())) {
      return res.status(400).json({
        success: false,
        message: "Invalid visit date.",
      });
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (selectedVisitDate < today) {
      return res.status(400).json({
        success: false,
        message: "Please select today or a future date for site visit.",
      });
    }

    const smtpHost = process.env.SMTP_HOST || "smtp.gmail.com";
    const smtpPort = Number(process.env.SMTP_PORT || 587);
    const smtpSecure = process.env.SMTP_SECURE === "true";
    const smtpUser = (process.env.SMTP_USER || "").trim();
    let smtpPass = (process.env.SMTP_PASS || "").trim();
    const toEmail = process.env.BOOKING_TO_EMAIL;

    // Gmail app passwords are often copied with spaces for readability.
    if (smtpHost.toLowerCase().includes("gmail.com")) {
      smtpPass = smtpPass.replace(/\s+/g, "");
    }

    if (!smtpUser || !smtpPass || !toEmail) {
      return res.status(500).json({
        success: false,
        message: "Mail server is not configured. Set SMTP_USER, SMTP_PASS, and BOOKING_TO_EMAIL.",
      });
    }

    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
    });

    const safeName = escapeHtml(name);
    const safeEmail = escapeHtml(email);
    const safePhone = escapeHtml(phone);
    const safeCity = escapeHtml(city);
    const safePropertyType = escapeHtml(propertyType);
    const safeVisitDate = escapeHtml(visitDate);

    const subject = `New Site Visit Booking - ${safeName}`;
    const html = `
      <div style="font-family:Arial,sans-serif;line-height:1.6;color:#1f2937;">
        <h2 style="margin-bottom:8px;">New Site Visit Booking Request</h2>
        <p style="margin-top:0;color:#4b5563;">A customer submitted the Book Site Visit form.</p>
        <table style="border-collapse:collapse;width:100%;max-width:620px;">
          <tr><td style="padding:8px;border:1px solid #e5e7eb;"><strong>Name</strong></td><td style="padding:8px;border:1px solid #e5e7eb;">${safeName}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e5e7eb;"><strong>Email</strong></td><td style="padding:8px;border:1px solid #e5e7eb;">${safeEmail}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e5e7eb;"><strong>Phone</strong></td><td style="padding:8px;border:1px solid #e5e7eb;">${safePhone}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e5e7eb;"><strong>City</strong></td><td style="padding:8px;border:1px solid #e5e7eb;">${safeCity}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e5e7eb;"><strong>Property Type</strong></td><td style="padding:8px;border:1px solid #e5e7eb;">${safePropertyType}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e5e7eb;"><strong>Preferred Visit Date</strong></td><td style="padding:8px;border:1px solid #e5e7eb;">${safeVisitDate}</td></tr>
          <tr><td style="padding:8px;border:1px solid #e5e7eb;"><strong>Submitted At</strong></td><td style="padding:8px;border:1px solid #e5e7eb;">${new Date().toLocaleString()}</td></tr>
        </table>
      </div>
    `;

    const text = `
New Site Visit Booking Request

Name: ${name}
Email: ${email}
Phone: ${phone}
City: ${city}
Property Type: ${propertyType}
Preferred Visit Date: ${visitDate}
Submitted At: ${new Date().toISOString()}
    `;

    await transporter.sendMail({
      from: process.env.MAIL_FROM || smtpUser,
      to: toEmail,
      replyTo: email,
      subject,
      text,
      html,
    });

    await updateAnalytics((analytics) => {
      analytics.leads.siteVisitSubmissions += 1;
      analytics.leads.lastSiteVisitAt = new Date().toISOString();
    });

    return res.json({
      success: true,
      message: "Booking submitted successfully.",
    });
  } catch (error) {
    console.error("Booking email error:", error);
    if (error?.code === "EAUTH") {
      return res.status(500).json({
        success: false,
        message:
          "SMTP authentication failed. For Gmail, set SMTP_USER to your full Gmail address and SMTP_PASS to a valid 16-character App Password.",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to send booking email.",
    });
  }
});

app.post("/api/admin/upload-image", requireAdmin, async (req, res) => {
  try {
    const { fileName, imageData } = req.body || {};
    if (!imageData || typeof imageData !== "string") {
      return res
        .status(400)
        .json({ success: false, message: "imageData is required." });
    }

    const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/);
    if (!match) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid image format." });
    }

    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const base64Data = match[2];
    const safeBaseName = (fileName || "image")
      .toString()
      .replace(/[^a-zA-Z0-9-_]/g, "")
      .slice(0, 40) || "image";
    const generatedName = `${Date.now()}-${safeBaseName}.${ext}`;

    await fs.mkdir(UPLOADS_DIR, { recursive: true });
    await fs.writeFile(
      path.join(UPLOADS_DIR, generatedName),
      Buffer.from(base64Data, "base64")
    );

    const publicBaseUrl = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
    const imageUrl = `${publicBaseUrl}/uploads/${generatedName}`;
    await updateAnalytics((analytics) => {
      analytics.admin.uploads += 1;
      analytics.admin.lastUploadAt = new Date().toISOString();
    });

    return res.json({ success: true, url: imageUrl });
  } catch (error) {
    console.error("Upload error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to upload image." });
  }
});

async function connectDatabase() {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.warn("MONGODB_URI is not set. Falling back to local JSON persistence.");
    return;
  }
  try {
    await mongoose.connect(mongoUri);
    console.log("MongoDB connected successfully.");
  } catch (error) {
    console.error("MongoDB connection failed. Using local JSON persistence.", error.message);
  }
}

async function startServer() {
  await connectDatabase();
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
