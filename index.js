import "dotenv/config";

import cors from "cors";
import express from "express";
import multer from "multer";
import { ObjectId } from "mongodb";

import { ensureConfiguredAdmins } from "./admins.js";
import { isConfiguredAdminEmail } from "./auth.js";
import { handleAiChat } from "./ai.js";
import { requireAuth, requireRole } from "./auth-middleware.js";
import { connectToMongoDB, disconnectFromMongoDB, getDb } from "./db.js";
import {
  sendBookingRequestEmails,
  sendEventCompletedEmail,
  sendPaymentCompletedEmails,
  sendQuotationConfirmedEmail,
} from "./mailer.js";
import {
  backendBaseUrl,
  findTransactionByTranId,
  frontendOrigin as paymentFrontendOrigin,
  getSslcz,
  markTransactionFailed,
  verifyAndSettle,
} from "./payments.js";

const app = express();

// Vercel rewrite compatibility: if the request arrived rewritten to the
// function file path, restore the real path before routing.
app.use((request, response, next) => {
  const candidates = [
    request.headers["x-vercel-original-url"],
    request.headers["x-forwarded-uri"],
    request.originalUrl,
    request.url,
  ].filter((value) => typeof value === "string" && value.startsWith("/"));

  for (const candidate of candidates) {
    const pathOnly = candidate.split("?")[0];
    if (pathOnly !== "/index.js" && pathOnly !== "/api/index.js") {
      const query = candidate.includes("?") ? candidate.slice(candidate.indexOf("?")) : "";
      request.url = pathOnly + query;
      break;
    }
  }
  next();
});

function parseOrigin(value, fallback) {
  try {
    return new URL(value || fallback).origin;
  } catch {
    console.warn(`Ignoring invalid origin env value: ${value}`);
    return new URL(fallback).origin;
  }
}

const frontendOrigin = parseOrigin(
  process.env.FRONTEND_ORIGIN || process.env.BETTER_AUTH_URL
);
const parsedPort = Number.parseInt(process.env.PORT, 10);
const port =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536
    ? parsedPort
    : 5000;

// Lazy, cached DB bootstrap. On Vercel (serverless) the module must load
// successfully even before any request arrives: connecting at import time
// and letting it throw crashes the function (FUNCTION_INVOCATION_FAILED).
// Instead, connect on first request and reuse the connection afterwards.
let dbReadyPromise = null;
function ensureDb() {
  if (!dbReadyPromise) {
    dbReadyPromise = (async () => {
      await connectToMongoDB();
      try {
        await ensureConfiguredAdmins();
      } catch (error) {
        // Admin bootstrap must never take the API down.
        console.error("Admin bootstrap failed (non-fatal):", error?.message || error);
      }
    })().catch((error) => {
      dbReadyPromise = null; // allow the next request to retry
      throw error;
    });
  }
  return dbReadyPromise;
}

app.use(
  cors({
    origin: frontendOrigin,
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use(express.json({ limit: "64kb" }));
// SSLCommerz posts callback callbacks as application/x-www-form-urlencoded.
app.use(express.urlencoded({ extended: true, limit: "64kb" }));

app.use(async (_request, response, next) => {
  try {
    await ensureDb();
    next();
  } catch (error) {
    console.error("Database connection failed:", error?.message || error);
    response.status(503).json({ error: "Database temporarily unavailable." });
  }
});

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function recentMonthBuckets(months = 6) {
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const now = new Date();
  const buckets = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    buckets.push({
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
      label: monthNames[d.getMonth()],
      value: 0,
      bookings: 0,
    });
  }
  return buckets;
}

function toClient(doc) {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return { id: doc.id ?? String(_id), ...rest };
}

function isNonEmptyString(value, max = 1000, min = 1) {
  return (
    typeof value === "string" &&
    value.trim().length >= min &&
    value.trim().length <= max
  );
}

function isValidEmail(value) {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function isValidFutureDate(dateStr) {
  if (typeof dateStr !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) {
    return false;
  }
  const trimmed = dateStr.trim();
  const [y, m, d] = trimmed.split("-").map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  if (
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() + 1 !== m ||
    parsed.getUTCDate() !== d
  ) {
    return false;
  }
  // Compare against today in Bangladesh Standard Time (UTC+6)
  const todayBD = new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 10);
  return trimmed >= todayBD;
}

async function createNotification({ recipientEmail, title, message, type, bookingId }) {
  if (!recipientEmail) return;
  await getDb().collection("notifications").insertOne({
    id: `NTF-${Date.now()}-${Math.floor(100 + Math.random() * 899)}`,
    recipientEmail: String(recipientEmail).trim().toLowerCase(),
    title,
    message,
    type,
    ...(bookingId ? { bookingId } : {}),
    read: false,
    createdAt: new Date().toISOString(),
  });
}

function bookingVisibility(user) {
  if (user.role === "admin") return {};
  if (user.role === "manager") {
    const clauses = [{ catererEmail: user.email }];
    if (user.businessName) clauses.push({ catererName: user.businessName });
    return { $or: clauses };
  }
  return { customerEmail: user.email };
}

async function findBooking(id) {
  return getDb().collection("bookings").findOne({ id });
}

async function findOwnedBooking(user, id) {
  const filter = bookingVisibility(user);
  if (filter.$or) return getDb().collection("bookings").findOne({ id, ...filter });
  return getDb().collection("bookings").findOne({ id, ...filter });
}

// --- Current user -------------------------------------------------------

app.get("/api/me", requireAuth, (request, response) => {
  const { id, name, email, image, role, businessName, phone, address, businessDescription } =
    request.authSession.user;
  response.json({
    user: { id, name, email, image, role, businessName, phone, address, businessDescription },
  });
});

app.get("/api/admin/health", requireAuth, requireRole("admin"), (_request, response) => {
  response.json({ status: "ok" });
});

// --- Packages -----------------------------------------------------------

app.get("/api/packages", async (request, response) => {
  const {
    search,
    category,
    minPrice,
    maxPrice,
    guestRange,
    sort,
    page,
    limit,
    includeDrafts,
  } = request.query;

  const filter = {};

  if (includeDrafts !== "true") {
    filter.status = "active";
  }

  if (typeof search === "string" && search.trim().length > 0) {
    const safeRegex = new RegExp(escapeRegex(search.trim().slice(0, 120)), "i");
    filter.$or = [
      { title: safeRegex },
      { catererName: safeRegex },
      { catererCity: safeRegex },
    ];
  }

  if (typeof category === "string" && category.trim() && category.trim() !== "All") {
    filter.category = category.trim();
  }

  const priceFilter = {};
  if (minPrice !== undefined && String(minPrice).trim() !== "") {
    const min = Number(minPrice);
    if (Number.isFinite(min) && min >= 0) {
      priceFilter.$gte = min;
    }
  }
  if (maxPrice !== undefined && String(maxPrice).trim() !== "") {
    const max = Number(maxPrice);
    if (Number.isFinite(max) && max >= 0) {
      priceFilter.$lte = max;
    }
  }
  if (Object.keys(priceFilter).length > 0) {
    filter.pricePerGuest = priceFilter;
  }

  if (guestRange === "small") {
    filter.minGuests = { $lte: 40 };
  } else if (guestRange === "medium") {
    filter.maxGuests = { $gte: 50 };
    filter.minGuests = { $lte: 150 };
  } else if (guestRange === "large") {
    filter.maxGuests = { $gte: 150 };
  }

  let sortStage = { featured: -1, rating: -1, reviewCount: -1 };
  if (sort === "price-asc") {
    sortStage = { pricePerGuest: 1, title: 1 };
  } else if (sort === "price-desc") {
    sortStage = { pricePerGuest: -1, title: 1 };
  } else if (sort === "rating") {
    sortStage = { rating: -1, reviewCount: -1 };
  }

  const hasPagination = page !== undefined || limit !== undefined;
  const parsedPage = Math.max(1, Number.parseInt(String(page || "1"), 10) || 1);
  const parsedLimit = Math.min(
    100,
    Math.max(1, Number.parseInt(String(limit || (hasPagination ? "6" : "100")), 10) || 6)
  );
  const skip = (parsedPage - 1) * parsedLimit;

  const col = getDb().collection("packages");
  const [packages, total, totalAvailable] = await Promise.all([
    col.find(filter).sort(sortStage).skip(skip).limit(parsedLimit).toArray(),
    col.countDocuments(filter),
    col.countDocuments({ status: "active" }),
  ]);

  response.json({
    packages: packages.map(toClient),
    pagination: {
      page: parsedPage,
      limit: parsedLimit,
      total,
      totalAvailable,
      totalPages: Math.max(1, Math.ceil(total / parsedLimit)),
    },
  });
});

app.get("/api/packages/:id", async (request, response) => {
  const pkg = await getDb()
    .collection("packages")
    .findOne({ id: request.params.id });
  if (!pkg) return response.status(404).json({ error: "Package not found." });
  response.json({ package: toClient(pkg) });
});

function cleanMenuItems(menuItems) {
  return menuItems
    .map((item) => {
      if (isNonEmptyString(item, 500)) return item.trim();
      if (item && typeof item === "object" && isNonEmptyString(item.name, 300)) {
        return {
          name: item.name.trim(),
          ...(isNonEmptyString(item.description, 1000) ? { description: item.description.trim() } : {}),
          ...(isNonEmptyString(item.category, 120) ? { category: item.category.trim() } : {}),
          ...(isNonEmptyString(item.image, 500) ? { image: item.image.trim() } : {}),
        };
      }
      return null;
    })
    .filter(Boolean);
}

function isValidPackageBody(body) {
  return (
    isNonEmptyString(body.title, 120, 3) &&
    isNonEmptyString(body.category, 80, 2) &&
    Number.isFinite(body.pricePerGuest) && body.pricePerGuest > 0 &&
    Number.isFinite(body.serviceFee) && body.serviceFee >= 0 &&
    Number.isInteger(body.minGuests) && body.minGuests >= 1 &&
    Number.isInteger(body.maxGuests) && body.maxGuests >= body.minGuests &&
    isNonEmptyString(body.shortDescription, 500, 10) &&
    isNonEmptyString(body.description, 5000, 10) &&
    Array.isArray(body.menuItems) &&
    cleanMenuItems(body.menuItems).length >= 1 &&
    Array.isArray(body.inclusions)
  );
}

app.post("/api/packages", requireAuth, requireRole("manager", "admin"), async (request, response) => {
  const user = request.authSession.user;
  const body = request.body ?? {};
  const {
    title,
    category,
    catererCity,
    pricePerGuest,
    serviceFee,
    minGuests,
    maxGuests,
    shortDescription,
    description,
    menuItems,
    inclusions,
  } = body;

  if (!isValidPackageBody(body)) {
    return response.status(400).json({
      error:
        "Please provide a valid title (3+ chars), category, positive prices, valid guest limits, description (10+ chars), and at least 1 menu item.",
    });
  }

  const categoryDoc = await getDb()
    .collection("categories")
    .findOne({ name: category.trim() });
  if (!categoryDoc) {
    return response.status(400).json({
      error: "Category not found. An admin must create this category first.",
    });
  }

  const slug =
    title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") +
    `-${Math.floor(10 + Math.random() * 89)}`;

  const pkg = {
    id: slug,
    title: title.trim(),
    category,
    catererName: user.businessName || user.name,
    catererEmail: user.email,
    catererCity: isNonEmptyString(catererCity, 120)
      ? catererCity.trim()
      : (isNonEmptyString(user.address, 120) ? user.address.trim() : "Dhaka, Bangladesh"),
    pricePerGuest,
    serviceFee,
    minGuests,
    maxGuests,
    rating: 5.0,
    reviewCount: 0,
    image: isNonEmptyString(body.image, 500)
      ? body.image.trim()
      : (categoryDoc.image ?? "/images/hero-banquet.jpg"),
    ...(Array.isArray(body.images)
      ? { images: body.images.filter((src) => isNonEmptyString(src, 500)).map((src) => src.trim()) }
      : {}),
    shortDescription: shortDescription.trim(),
    description: description.trim(),
    menuSections: [
      { title: "Included Menu Selections", items: cleanMenuItems(menuItems) },
    ],
    inclusions: inclusions.filter((i) => isNonEmptyString(i, 500)),
    reviews: [],
    status: "active",
    featured: false,
  };

  const { insertedId } = await getDb().collection("packages").insertOne(pkg);
  response.status(201).json({ package: toClient({ ...pkg, _id: insertedId }) });
});

app.patch("/api/packages/:id", requireAuth, requireRole("manager", "admin"), async (request, response) => {
  const user = request.authSession.user;
  const body = request.body ?? {};
  const existing = await getDb().collection("packages").findOne({ id: request.params.id });
  if (!existing) return response.status(404).json({ error: "Package not found." });
  if (user.role !== "admin" && existing.catererEmail !== user.email) {
    return response.status(403).json({ error: "You can only edit your own packages." });
  }

  // Visibility-only update (used by admin moderation and manager deactivate)
  const keys = Object.keys(body);
  if (keys.length === 1 && keys[0] === "status") {
    if (!["active", "draft"].includes(body.status)) {
      return response.status(400).json({ error: "Status must be active or draft." });
    }
    await getDb().collection("packages").updateOne({ id: existing.id }, { $set: { status: body.status } });
    return response.json({ package: toClient({ ...existing, status: body.status }) });
  }

  if (!isValidPackageBody(body)) {
    return response.status(400).json({
      error:
        "Please provide a valid title (3+ chars), category, positive prices, valid guest limits, description (10+ chars), and at least 1 menu item.",
    });
  }

  const categoryDoc = await getDb()
    .collection("categories")
    .findOne({ name: body.category.trim() });
  if (!categoryDoc) {
    return response.status(400).json({
      error: "Category not found. An admin must create this category first.",
    });
  }

  const update = {
    title: body.title.trim(),
    category: body.category,
    catererCity: isNonEmptyString(body.catererCity, 120) ? body.catererCity.trim() : existing.catererCity,
    pricePerGuest: body.pricePerGuest,
    serviceFee: body.serviceFee,
    minGuests: body.minGuests,
    maxGuests: body.maxGuests,
    shortDescription: body.shortDescription.trim(),
    description: body.description.trim(),
    image: isNonEmptyString(body.image, 500) ? body.image.trim() : existing.image,
    ...(Array.isArray(body.images)
      ? { images: body.images.filter((src) => isNonEmptyString(src, 500)).map((src) => src.trim()) }
      : {}),
    menuSections: [
      { title: "Included Menu Selections", items: cleanMenuItems(body.menuItems) },
    ],
    inclusions: body.inclusions.filter((i) => isNonEmptyString(i, 500)),
    ...(["active", "draft"].includes(body.status) ? { status: body.status } : {}),
  };

  await getDb().collection("packages").updateOne({ id: existing.id }, { $set: update });
  response.json({ package: toClient({ ...existing, ...update }) });
});

app.delete("/api/packages/:id", requireAuth, requireRole("manager", "admin"), async (request, response) => {
  const user = request.authSession.user;
  const existing = await getDb().collection("packages").findOne({ id: request.params.id });
  if (!existing) return response.status(404).json({ error: "Package not found." });
  if (user.role !== "admin" && existing.catererEmail !== user.email) {
    return response.status(404).json({ error: "Package not found." });
  }
  // Managers cannot delete packages with booking history (historical records
  // must stay intact); admins may remove packages for moderation.
  if (user.role === "manager") {
    const bookingCount = await getDb().collection("bookings").countDocuments({ packageId: existing.id });
    if (bookingCount > 0) {
      return response.status(409).json({
        error: "This package has existing bookings and cannot be deleted. Deactivate it instead.",
      });
    }
  }
  const result = await getDb().collection("packages").deleteOne({ id: existing.id });
  if (result.deletedCount === 0) {
    return response.status(404).json({ error: "Package not found." });
  }
  response.json({ message: "Package deleted." });
});

// --- AI Catering Assistant (streaming chat, Gemini on the backend) -----

app.post("/api/ai/chat", requireAuth, handleAiChat);

// --- Image uploads (ImgBB proxy — API key stays on the server) ----------

const uploadImageFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(Object.assign(new Error("Only image files are allowed."), { status: 400 }));
  },
}).single("image");

app.post(
  "/api/uploads/imgbb",
  requireAuth,
  requireRole("manager", "admin"),
  (request, response, next) => {
    uploadImageFile(request, response, (error) => {
      if (error) {
        return response
          .status(error.status || 400)
          .json({ error: error.message || "Image upload failed." });
      }
      next();
    });
  },
  async (request, response) => {
    const apiKey = process.env.IMGBB_API_KEY;
    if (!apiKey) {
      return response.status(503).json({ error: "Image upload is not configured." });
    }
    if (!request.file) {
      return response.status(400).json({ error: "No image file was provided." });
    }

    try {
      const form = new FormData();
      form.append(
        "image",
        new Blob([request.file.buffer], { type: request.file.mimetype }),
        request.file.originalname || "package-image"
      );
      const upstream = await fetch(
        `https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`,
        { method: "POST", body: form }
      );
      const data = await upstream.json().catch(() => null);
      if (!upstream.ok || !data?.success) {
        return response.status(502).json({
          error: data?.error?.message || "ImgBB upload failed. Please try again.",
        });
      }
      response.status(201).json({
        url: data.data.url,
        displayUrl: data.data.display_url,
        thumbUrl: data.data.thumb?.url ?? null,
      });
    } catch (error) {
      console.error("ImgBB upload failed:", error?.message || error);
      response.status(502).json({ error: "Could not reach the image host. Please try again." });
    }
  }
);

// --- Testimonials (customer reviews across all packages) ----------------

app.get("/api/testimonials", async (_request, response) => {
  const packages = await getDb()
    .collection("packages")
    .find({ reviews: { $exists: true, $ne: [] } })
    .toArray();
  const testimonials = packages
    .flatMap((pkg) =>
      (pkg.reviews ?? []).map((review) => ({
        ...review,
        packageId: pkg.id,
        packageTitle: pkg.title,
      }))
    )
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, 6);
  response.json({ testimonials });
});

// --- Bookings -----------------------------------------------------------

app.get("/api/bookings", requireAuth, async (request, response) => {
  const bookings = await getDb()
    .collection("bookings")
    .find(bookingVisibility(request.authSession.user))
    .sort({ createdAt: -1 })
    .toArray();
  response.json({ bookings: bookings.map(toClient) });
});

app.post("/api/bookings", requireAuth, requireRole("customer"), async (request, response) => {
  const user = request.authSession.user;
  const { packageId, eventType, eventDate, eventLocation, guestCount, specialRequirements } = request.body ?? {};

  const pkg = await getDb().collection("packages").findOne({ id: packageId });
  if (!pkg) return response.status(404).json({ error: "Package not found." });
  if (pkg.status !== "active") {
    return response.status(400).json({ error: "This catering package is currently unavailable for booking." });
  }

  if (!isNonEmptyString(eventType, 120, 2)) {
    return response.status(400).json({ error: "Please select or enter a valid event type." });
  }
  if (!isValidFutureDate(eventDate)) {
    return response.status(400).json({ error: "Event date must be today or a future date." });
  }
  if (!isNonEmptyString(eventLocation, 300, 3)) {
    return response.status(400).json({ error: "Please enter a complete venue or event location (at least 3 characters)." });
  }
  if (!Number.isInteger(guestCount) || guestCount < pkg.minGuests || guestCount > pkg.maxGuests) {
    return response.status(400).json({
      error: `Expected guests must be a whole number between ${pkg.minGuests} and ${pkg.maxGuests}.`,
    });
  }
  if (typeof specialRequirements === "string" && specialRequirements.trim().length > 1000) {
    return response.status(400).json({ error: "Special requirements must be 1000 characters or fewer." });
  }

  let id;
  do {
    id = `BK-${new Date().getFullYear()}-${Math.floor(200 + Math.random() * 799)}`;
  } while (await getDb().collection("bookings").findOne({ id }));

  const booking = {
    id,
    packageId: pkg.id,
    packageTitle: pkg.title,
    catererName: pkg.catererName,
    catererEmail: pkg.catererEmail,
    customerName: user.name,
    customerEmail: user.email,
    eventType: eventType.trim(),
    eventDate: eventDate.trim(),
    eventLocation: eventLocation.trim(),
    guestCount,
    pricePerGuest: pkg.pricePerGuest,
    serviceFee: pkg.serviceFee,
    totalAmount: guestCount * pkg.pricePerGuest + pkg.serviceFee,
    specialRequirements: typeof specialRequirements === "string" ? specialRequirements.trim() : "",
    status: "Pending",
    paymentStatus: "Unpaid",
    createdAt: new Date().toISOString().slice(0, 10),
  };

  const { insertedId } = await getDb().collection("bookings").insertOne(booking);
  await Promise.all([
    createNotification({
      recipientEmail: user.email,
      title: "Quotation Request Submitted",
      message: `Your quotation request (${booking.id}) for ${pkg.title} totaling ৳${booking.totalAmount.toLocaleString("en-BD")} has been sent to ${pkg.catererName}.`,
      type: "quotation",
      bookingId: booking.id,
    }),
    createNotification({
      recipientEmail: pkg.catererEmail,
      title: "New Booking Request Received",
      message: `${user.name} requested ${pkg.title} for ${guestCount} guests on ${booking.eventDate}.`,
      type: "booking",
      bookingId: booking.id,
    }),
  ]);
  void sendBookingRequestEmails(booking);
  response.status(201).json({ booking: toClient({ ...booking, _id: insertedId }) });
});

const MANAGER_TRANSITIONS = {
  Pending: ["Confirmed", "Rejected"],
  Confirmed: ["Preparing", "Completed"],
  Preparing: ["In Progress", "Completed"],
  "In Progress": ["Completed"],
};

app.patch("/api/bookings/:id/status", requireAuth, async (request, response) => {
  const user = request.authSession.user;
  const { status } = request.body ?? {};
  const booking = await findOwnedBooking(user, request.params.id);
  if (!booking) return response.status(404).json({ error: "Booking not found." });

  const allowed =
    user.role === "admin"
      ? status !== "Paid"
      : user.role === "manager"
        ? (MANAGER_TRANSITIONS[booking.status] ?? []).includes(status)
        : user.role === "customer"
          ? booking.status === "Pending" && status === "Cancelled"
          : false;

  if (!allowed) {
    return response.status(403).json({ error: "This status change is not allowed for your role or the booking's current status." });
  }

  await getDb().collection("bookings").updateOne({ id: booking.id }, { $set: { status } });

  const customerNotificationMap = {
    Confirmed: {
      title: "Booking Request Accepted",
      message: `${booking.catererName} accepted your booking ${booking.id} (${booking.packageTitle}). No upfront payment is required.`,
      type: "accepted",
    },
    Rejected: {
      title: "Booking Request Rejected",
      message: `${booking.catererName} declined your booking request ${booking.id} (${booking.packageTitle}).`,
      type: "rejected",
    },
    Preparing: {
      title: "Catering Preparation Started",
      message: `${booking.catererName} started preparing for your event (${booking.id}).`,
      type: "status",
    },
    "In Progress": {
      title: "Event Service In Progress",
      message: `Catering service for ${booking.id} (${booking.packageTitle}) is now in progress.`,
      type: "status",
    },
    Completed: {
      title: "Event Completed — Payment Unlocked",
      message: `${booking.catererName} marked ${booking.id} Completed. You can now pay ৳${Number(booking.totalAmount || 0).toLocaleString("en-BD")} online.`,
      type: "completed",
    },
  };

  if (status === "Cancelled") {
    await createNotification({
      recipientEmail: booking.catererEmail,
      title: "Booking Cancelled",
      message: `${booking.customerName} cancelled booking ${booking.id} (${booking.packageTitle}).`,
      type: "cancelled",
      bookingId: booking.id,
    });
  } else if (customerNotificationMap[status]) {
    await createNotification({
      recipientEmail: booking.customerEmail,
      ...customerNotificationMap[status],
      bookingId: booking.id,
    });
  }

  if (status === "Confirmed") {
    void sendQuotationConfirmedEmail({ ...booking, status });
  } else if (status === "Completed") {
    void sendEventCompletedEmail({ ...booking, status });
  }

  response.json({ booking: toClient({ ...booking, status }) });
});

// Direct payment marking is disabled: bookings become Paid only after
// server-side SSLCommerz verification (see /api/payments/* below).
app.post("/api/bookings/:id/pay", (_request, response) => {
  response.status(410).json({
    error: "Direct payment marking is disabled. Use POST /api/payments/initiate to pay via SSLCommerz.",
  });
});

// --- Payments (SSLCommerz, Pay After Service Completion) ------------------

app.post("/api/payments/initiate", requireAuth, requireRole("customer"), async (request, response) => {
  const user = request.authSession.user;
  const bookingId = request.body?.bookingId;
  if (!bookingId) {
    return response.status(400).json({ error: "bookingId is required." });
  }

  const booking = await findBooking(bookingId);
  if (!booking || booking.customerEmail !== user.email) {
    return response.status(404).json({ error: "Booking not found." });
  }
  if (booking.status !== "Completed") {
    return response.status(409).json({
      error: "Payment is only available after the catering manager marks the event as Completed.",
    });
  }
  if (booking.paymentStatus === "Paid") {
    return response.status(409).json({ error: "This booking has already been paid." });
  }

  const db = getDb();
  const paidTransaction = await db
    .collection("transactions")
    .findOne({ bookingId: booking.id, status: "Paid" });
  if (paidTransaction) {
    return response.status(409).json({ error: "This booking has already been paid." });
  }

  const sslcz = getSslcz();
  if (!sslcz) {
    return response.status(503).json({
      error: "Online payment is not configured. Please contact the administrator.",
    });
  }

  // Supersede any stale pending attempts for this booking.
  await db.collection("transactions").updateMany(
    { bookingId: booking.id, status: "Pending" },
    {
      $set: {
        status: "Failed",
        failureReason: "Superseded by a new payment attempt.",
        updatedAt: new Date().toISOString(),
      },
    }
  );

  const tranId = `CP${booking.id.replace(/[^A-Za-z0-9]/g, "")}${Date.now()}`;
  const transaction = {
    id: `txn_${tranId}`,
    tranId,
    bookingId: booking.id,
    customerId: user.id ? String(user.id) : undefined,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    catererName: booking.catererName,
    catererEmail: booking.catererEmail,
    packageTitle: booking.packageTitle,
    amount: Number(booking.totalAmount),
    currency: "BDT",
    status: "Pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await db.collection("transactions").insertOne(transaction);

  const apiBase = backendBaseUrl();
  const customerAddress = user.address || "Dhaka";
  const gatewayData = {
    total_amount: Number(booking.totalAmount),
    currency: "BDT",
    tran_id: tranId,
    success_url: `${apiBase}/api/payments/success`,
    fail_url: `${apiBase}/api/payments/fail`,
    cancel_url: `${apiBase}/api/payments/cancel`,
    ipn_url: `${apiBase}/api/payments/ipn`,
    shipping_method: "No",
    product_name: booking.packageTitle,
    product_category: booking.eventType || "Catering Service",
    product_profile: "general",
    cus_name: user.name || booking.customerName,
    cus_email: user.email,
    cus_add1: customerAddress,
    cus_add2: customerAddress,
    cus_city: "Dhaka",
    cus_state: "Dhaka",
    cus_postcode: "1000",
    cus_country: "Bangladesh",
    cus_phone: user.phone || "01711111111",
    cus_fax: user.phone || "01711111111",
    ship_name: user.name || booking.customerName,
    ship_add1: customerAddress,
    ship_add2: customerAddress,
    ship_city: "Dhaka",
    ship_state: "Dhaka",
    ship_postcode: "1000",
    ship_country: "Bangladesh",
    value_a: booking.id,
    value_b: transaction.id,
  };

  let gatewayResponse;
  try {
    gatewayResponse = await sslcz.init(gatewayData);
  } catch (error) {
    console.error("SSLCommerz init failed:", error?.message || error);
    await markTransactionFailed(tranId, "Payment gateway initiation failed.");
    return response.status(502).json({ error: "Could not reach the payment gateway. Please try again." });
  }

  const gatewayUrl = gatewayResponse?.GatewayPageURL;
  if (!gatewayUrl) {
    await markTransactionFailed(tranId, "Payment gateway did not return a payment URL.");
    return response.status(502).json({ error: "Payment gateway initiation failed. Please try again." });
  }

  await db.collection("transactions").updateOne(
    { tranId },
    {
      $set: {
        "gateway.sessionkey": gatewayResponse.sessionkey ?? null,
        updatedAt: new Date().toISOString(),
      },
    }
  );

  response.status(201).json({
    url: gatewayUrl,
    tranId,
    transactionId: transaction.id,
    amount: transaction.amount,
  });
});

async function paymentFrontendRedirect(response, bookingId, outcome) {
  const origin = paymentFrontendOrigin();
  const target =
    outcome === "success" && bookingId
      ? `${origin}/payment/success?bookingId=${encodeURIComponent(bookingId)}`
      : bookingId
        ? `${origin}/bookings/${encodeURIComponent(bookingId)}?payment=${outcome}`
        : `${origin}/dashboard/customer/bookings?payment=${outcome}`;
  response.redirect(target);
}

async function handleGatewaySuccess(request, response) {
  const { tran_id: tranId, val_id: valId } = request.body ?? {};
  const wasPaid = (await findTransactionByTranId(tranId))?.status === "Paid";
  const result = await verifyAndSettle(tranId, valId);
  const transaction = result.transaction;
  if (result.ok && transaction && !wasPaid) {
    const booking = await findBooking(transaction.bookingId);
    await Promise.all([
      createNotification({
        recipientEmail: booking.customerEmail,
        title: "Payment Successful",
        message: `Your payment of ৳${Number(booking.totalAmount || 0).toLocaleString("en-BD")} for ${booking.id} is confirmed.`,
        type: "payment",
        bookingId: booking.id,
      }),
      createNotification({
        recipientEmail: booking.catererEmail,
        title: "Payment Received",
        message: `Received ৳${Number(booking.totalAmount || 0).toLocaleString("en-BD")} from ${booking.customerName} for booking ${booking.id}.`,
        type: "payment",
        bookingId: booking.id,
      }),
    ]);
    void sendPaymentCompletedEmails(booking, transaction);
  }
  await paymentFrontendRedirect(
    response,
    transaction?.bookingId,
    result.ok ? "success" : "failed"
  );
}

app.post("/api/payments/success", handleGatewaySuccess);
app.get("/api/payments/success", handleGatewaySuccess);

app.post("/api/payments/ipn", async (request, response) => {
  const { tran_id: tranId, val_id: valId } = request.body ?? {};
  const wasPaid = (await findTransactionByTranId(tranId))?.status === "Paid";
  const result = await verifyAndSettle(tranId, valId);
  if (result.ok && !wasPaid && result.transaction) {
    const booking = await findBooking(result.transaction.bookingId);
    if (booking) {
      void sendPaymentCompletedEmails(booking, result.transaction);
    }
  }
  response.status(200).json({ status: result.ok ? "SUCCESS" : "FAILED" });
});

function handleGatewayAbort(kind) {
  return async (request, response) => {
    const tranId = request.body?.tran_id || request.query?.tran_id;
    const transaction = await findTransactionByTranId(tranId);
    if (transaction?.status === "Pending") {
      await markTransactionFailed(
        tranId,
        kind === "cancel" ? "Cancelled by customer at gateway." : "Payment failed at gateway."
      );
    }
    await paymentFrontendRedirect(
      response,
      transaction?.bookingId,
      kind === "cancel" ? "cancelled" : "failed"
    );
  };
}

app.post("/api/payments/fail", handleGatewayAbort("fail"));
app.post("/api/payments/cancel", handleGatewayAbort("cancel"));
app.get("/api/payments/fail", handleGatewayAbort("fail"));
app.get("/api/payments/cancel", handleGatewayAbort("cancel"));

app.get("/api/payments", requireAuth, async (request, response) => {
  const user = request.authSession.user;
  const filter = {};
  if (user.role === "customer") filter.customerEmail = user.email;
  else if (user.role === "manager") filter.catererEmail = user.email;
  if (request.query.status) filter.status = String(request.query.status);

  const transactions = await getDb()
    .collection("transactions")
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();
  response.json({ transactions: transactions.map(toClient) });
});

app.post("/api/payments/:id/refund", requireAuth, requireRole("admin"), async (request, response) => {
  const db = getDb();
  const transaction = await db.collection("transactions").findOne({
    $or: [{ id: request.params.id }, { tranId: request.params.id }],
  });
  if (!transaction) {
    return response.status(404).json({ error: "Transaction not found." });
  }
  if (transaction.status !== "Paid") {
    return response.status(409).json({ error: "Only a Paid transaction can be refunded." });
  }
  const bankTranId = transaction.gateway?.bankTranId || transaction.paymentReference;
  if (!bankTranId || bankTranId === transaction.tranId) {
    return response.status(400).json({
      error: "Bank transaction id is unavailable; this payment cannot be refunded via API yet.",
    });
  }

  const sslcz = getSslcz();
  if (!sslcz) {
    return response.status(503).json({ error: "Payment gateway is not configured." });
  }

  const refundRefId = transaction.refundRefId || `REF${transaction.tranId}`;
  const remarks = request.body?.remarks || "Refund for CaterPro booking payment";
  try {
    const refundResponse = await sslcz.initiateRefund({
      refund_amount: Number(transaction.amount),
      refund_remarks: String(remarks),
      bank_tran_id: bankTranId,
      refe_id: refundRefId,
    });
    if (String(refundResponse?.status ?? "").toUpperCase() !== "SUCCESS") {
      return response.status(502).json({
        error: "Refund was not accepted by the gateway.",
        gateway: refundResponse,
      });
    }
    const updated = await db
      .collection("transactions")
      .findOneAndUpdate(
        { _id: transaction._id },
        {
          $set: {
            status: "Refunded",
            refundRefId: refundResponse.refund_ref_id || refundRefId,
            refundRemarks: String(remarks),
            refundedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
        { returnDocument: "after" }
      );
    response.json({ transaction: toClient(updated) });
  } catch (error) {
    console.error("SSLCommerz refund failed:", error?.message || error);
    response.status(502).json({ error: "Refund request failed. Please try again." });
  }
});

app.get("/api/payments/:id/refund-status", requireAuth, requireRole("admin"), async (request, response) => {
  const db = getDb();
  const transaction = await db.collection("transactions").findOne({
    $or: [{ id: request.params.id }, { tranId: request.params.id }],
  });
  if (!transaction?.refundRefId) {
    return response.status(404).json({ error: "No refund reference found for this transaction." });
  }
  const sslcz = getSslcz();
  if (!sslcz) {
    return response.status(503).json({ error: "Payment gateway is not configured." });
  }
  try {
    const refundStatus = await sslcz.refundQuery({
      refund_ref_id: transaction.refundRefId,
    });
    response.json({ refundStatus });
  } catch (error) {
    console.error("SSLCommerz refund query failed:", error?.message || error);
    response.status(502).json({ error: "Could not query refund status." });
  }
});

app.post("/api/bookings/:id/review", requireAuth, requireRole("customer"), async (request, response) => {
  const user = request.authSession.user;
  const { rating, comment } = request.body ?? {};
  const booking = await findBooking(request.params.id);
  if (!booking || booking.customerEmail !== user.email) {
    return response.status(404).json({ error: "Booking not found." });
  }
  if (booking.paymentStatus !== "Paid" || booking.review) {
    return response.status(409).json({ error: "A review can be submitted once, after payment is Paid." });
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !isNonEmptyString(comment, 1000, 5)) {
    return response.status(400).json({ error: "Enter a rating from 1 to 5 and a review comment (at least 5 characters)." });
  }

  const review = {
    rating,
    comment: comment.trim(),
    submittedAt: new Date().toISOString().slice(0, 10),
  };
  const packageReview = {
    id: `rev-${Date.now()}`,
    author: booking.customerName,
    eventType: `${booking.eventType} (${booking.guestCount} Guests)`,
    rating,
    comment: comment.trim(),
    date: review.submittedAt,
  };

  await getDb().collection("bookings").updateOne({ id: booking.id }, { $set: { review } });
  await getDb().collection("packages").updateOne(
    { id: booking.packageId },
    { $push: { reviews: packageReview }, $inc: { reviewCount: 1 } }
  );
  const pkg = await getDb().collection("packages").findOne({ id: booking.packageId });
  response.json({
    booking: toClient({ ...booking, review }),
    package: toClient(pkg),
  });
});

// --- Categories ---------------------------------------------------------

app.get("/api/categories", async (_request, response) => {
  const categories = await getDb().collection("categories").find().toArray();
  response.json({ categories: categories.map(toClient) });
});

app.post("/api/categories", requireAuth, requireRole("admin"), async (request, response) => {
  const { name, description, image } = request.body ?? {};
  if (!isNonEmptyString(name, 80, 2) || !isNonEmptyString(description, 300, 5)) {
    return response.status(400).json({ error: "Category name (2+ chars) and description (5+ chars) are required." });
  }
  const existing = await getDb().collection("categories").findOne({ name: name.trim() });
  if (existing) return response.status(409).json({ error: "This category already exists." });

  const category = {
    id: `cat-${Date.now()}`,
    name: name.trim(),
    description: description.trim(),
    ...(isNonEmptyString(image, 500) ? { image: image.trim() } : {}),
    active: true,
  };
  const { insertedId } = await getDb().collection("categories").insertOne(category);
  response.status(201).json({ category: toClient({ ...category, _id: insertedId }) });
});

app.patch("/api/categories/:id", requireAuth, requireRole("admin"), async (request, response) => {
  const { active, name, description, image } = request.body ?? {};
  const update = {};
  if (typeof active === "boolean") update.active = active;
  if (isNonEmptyString(name, 80)) update.name = name.trim();
  if (isNonEmptyString(description)) update.description = description.trim();
  if (isNonEmptyString(image, 500)) update.image = image.trim();
  if (Object.keys(update).length === 0) {
    return response.status(400).json({ error: "No valid category fields provided." });
  }
  const result = await getDb().collection("categories").updateOne(
    { id: request.params.id },
    { $set: update }
  );
  if (result.matchedCount === 0) return response.status(404).json({ error: "Category not found." });
  const category = await getDb().collection("categories").findOne({ id: request.params.id });
  response.json({ category: toClient(category) });
});

app.delete("/api/categories/:id", requireAuth, requireRole("admin"), async (request, response) => {
  const result = await getDb().collection("categories").deleteOne({ id: request.params.id });
  if (result.deletedCount === 0) return response.status(404).json({ error: "Category not found." });
  response.json({ message: "Category deleted." });
});

// --- Partners & users (admin) -------------------------------------------

app.get("/api/partners", requireAuth, requireRole("admin"), async (_request, response) => {
  const [managers, allPackages, allBookings] = await Promise.all([
    getDb().collection("user").find({ role: "manager" }).toArray(),
    getDb().collection("packages").find().toArray(),
    getDb().collection("bookings").find().toArray(),
  ]);

  const partners = managers.map((mgr) => {
    const email = String(mgr.email || "").toLowerCase();
    const businessName = mgr.businessName || mgr.name;
    const packagesCount = allPackages.filter(
      (p) =>
        String(p.catererEmail || "").toLowerCase() === email ||
        (businessName && String(p.catererName || "").toLowerCase() === businessName.toLowerCase())
    ).length;
    const completedEvents = allBookings.filter(
      (b) =>
        (String(b.catererEmail || "").toLowerCase() === email ||
          (businessName && String(b.catererName || "").toLowerCase() === businessName.toLowerCase())) &&
        (b.status === "Completed" || b.status === "Paid")
    ).length;

    return {
      id: String(mgr._id),
      businessName,
      ownerName: mgr.name,
      email: mgr.email,
      city: mgr.address || "Bangladesh",
      specialty: mgr.businessDescription || "Catering Services",
      status: mgr.suspended ? "Suspended" : "Approved",
      packagesCount,
      completedEvents,
    };
  });

  response.json({ partners });
});

app.patch("/api/partners/:id/status", requireAuth, requireRole("admin"), async (request, response) => {
  const { status } = request.body ?? {};
  if (!["Approved", "Pending", "Suspended"].includes(status)) {
    return response.status(400).json({ error: "Invalid partner status." });
  }
  const query = ObjectId.isValid(request.params.id)
    ? { $or: [{ _id: new ObjectId(request.params.id) }, { _id: request.params.id }] }
    : { _id: request.params.id };
  const target = await getDb().collection("user").findOne({ ...query, role: "manager" });
  if (!target) return response.status(404).json({ error: "Partner not found." });

  await getDb().collection("user").updateOne(
    { _id: target._id },
    { $set: { suspended: status === "Suspended" } }
  );

  response.json({
    partner: {
      id: String(target._id),
      businessName: target.businessName || target.name,
      ownerName: target.name,
      email: target.email,
      city: target.address || "Bangladesh",
      specialty: target.businessDescription || "Catering Services",
      status,
      packagesCount: 0,
      completedEvents: 0,
    },
  });
});

app.get("/api/users", requireAuth, requireRole("admin"), async (_request, response) => {
  const users = await getDb().collection("user").find().toArray();
  response.json({
    users: users.map((user) => ({
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role ?? "customer",
      businessName: user.businessName ?? "",
      status: user.suspended ? "Suspended" : "Active",
      joinedAt: user.createdAt ? new Date(user.createdAt).toISOString().slice(0, 10) : "",
    })),
  });
});

app.patch("/api/users/:id/status", requireAuth, requireRole("admin"), async (request, response) => {
  const { status } = request.body ?? {};
  if (!["Active", "Suspended"].includes(status)) {
    return response.status(400).json({ error: "Invalid user status." });
  }
  const query = ObjectId.isValid(request.params.id)
    ? { $or: [{ _id: new ObjectId(request.params.id) }, { _id: request.params.id }] }
    : { _id: request.params.id };
  const target = await getDb().collection("user").findOne(query);
  if (!target) return response.status(404).json({ error: "User not found." });
  if (target.email === request.authSession.user.email || isConfiguredAdminEmail(target.email)) {
    return response.status(403).json({ error: "Administrator accounts cannot be suspended." });
  }
  await getDb().collection("user").updateOne(query, { $set: { suspended: status === "Suspended" } });
  response.json({
    user: {
      id: String(target._id),
      name: target.name,
      email: target.email,
      role: target.role ?? "customer",
      businessName: target.businessName ?? "",
      status,
      joinedAt: target.createdAt ? new Date(target.createdAt).toISOString().slice(0, 10) : "",
    },
  });
});

app.patch("/api/users/:id/role", requireAuth, requireRole("admin"), async (request, response) => {
  const { role } = request.body ?? {};
  if (!["customer", "manager"].includes(role)) {
    return response.status(403).json({
      error: "Only Customer or Catering Manager roles can be assigned. Platform admins are fixed.",
    });
  }
  const query = ObjectId.isValid(request.params.id)
    ? { $or: [{ _id: new ObjectId(request.params.id) }, { _id: request.params.id }] }
    : { _id: request.params.id };
  const target = await getDb().collection("user").findOne(query);
  if (!target) return response.status(404).json({ error: "User not found." });
  if (target.email === request.authSession.user.email || isConfiguredAdminEmail(target.email)) {
    return response.status(403).json({ error: "Configured administrator roles cannot be changed." });
  }
  await getDb().collection("user").updateOne(query, { $set: { role } });
  response.json({
    user: {
      id: String(target._id),
      name: target.name,
      email: target.email,
      role,
      businessName: target.businessName ?? "",
      status: target.suspended ? "Suspended" : "Active",
      joinedAt: target.createdAt ? new Date(target.createdAt).toISOString().slice(0, 10) : "",
    },
  });
});

// --- Analytics (MongoDB Aggregation Pipelines) -------------------------

function mergeMonthlyBuckets(aggRows, months = 6) {
  const buckets = recentMonthBuckets(months);
  for (const row of aggRows) {
    const bucket = buckets.find((b) => b.key === row._id);
    if (bucket) {
      bucket.value = row.revenue ?? 0;
      bucket.bookings = row.bookings ?? 0;
    }
  }
  return buckets.map(({ label, value, bookings }) => ({ label, value, bookings }));
}

app.get("/api/analytics/admin", requireAuth, requireRole("admin"), async (_request, response) => {
  const db = getDb();
  const bookingsCol = db.collection("bookings");
  const packagesCol = db.collection("packages");
  const usersCol = db.collection("user");

  const [bookingFacet, packageStats, userRoleCounts, awaitingPaymentList] = await Promise.all([
    bookingsCol
      .aggregate([
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  totalBookings: { $sum: 1 },
                  completedEvents: {
                    $sum: {
                      $cond: [{ $in: ["$status", ["Completed", "Paid"]] }, 1, 0],
                    },
                  },
                  paidTransactions: {
                    $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, 1, 0] },
                  },
                  totalRevenue: {
                    $sum: {
                      $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$totalAmount", 0],
                    },
                  },
                  pendingPaymentsAmount: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $eq: ["$status", "Completed"] },
                            { $eq: ["$paymentStatus", "Unpaid"] },
                          ],
                        },
                        "$totalAmount",
                        0,
                      ],
                    },
                  },
                  awaitingPaymentCount: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $eq: ["$status", "Completed"] },
                            { $eq: ["$paymentStatus", "Unpaid"] },
                          ],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            statusDistribution: [
              { $group: { _id: "$status", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
            ],
            bookingsByManager: [
              {
                $group: {
                  _id: "$catererEmail",
                  catererName: { $first: "$catererName" },
                  totalBookings: { $sum: 1 },
                  completedBookings: {
                    $sum: {
                      $cond: [{ $in: ["$status", ["Completed", "Paid"]] }, 1, 0],
                    },
                  },
                  pendingBookings: {
                    $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] },
                  },
                  revenueReceived: {
                    $sum: {
                      $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$totalAmount", 0],
                    },
                  },
                },
              },
              { $sort: { totalBookings: -1, revenueReceived: -1 } },
            ],
            popularPackages: [
              {
                $group: {
                  _id: "$packageId",
                  packageTitle: { $first: "$packageTitle" },
                  catererName: { $first: "$catererName" },
                  totalBookings: { $sum: 1 },
                  totalGuests: { $sum: "$guestCount" },
                  totalValue: { $sum: "$totalAmount" },
                },
              },
              { $sort: { totalBookings: -1, totalValue: -1 } },
              { $limit: 5 },
            ],
            monthlyRevenue: [
              {
                $match: {
                  status: { $nin: ["Cancelled", "Rejected"] },
                },
              },
              {
                $addFields: {
                  monthKey: {
                    $substrCP: [
                      { $ifNull: ["$paidAt", { $ifNull: ["$eventDate", "$createdAt"] }] },
                      0,
                      7,
                    ],
                  },
                },
              },
              {
                $group: {
                  _id: "$monthKey",
                  revenue: { $sum: "$totalAmount" },
                  bookings: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ])
      .toArray(),
    packagesCol
      .aggregate([
        {
          $facet: {
            totals: [
              {
                $group: {
                  _id: null,
                  totalPackages: { $sum: 1 },
                  activePackages: {
                    $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] },
                  },
                },
              },
            ],
            byCategory: [
              { $group: { _id: "$category", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
            ],
          },
        },
      ])
      .toArray(),
    usersCol
      .aggregate([
        { $group: { _id: { $ifNull: ["$role", "customer"] }, count: { $sum: 1 } } },
      ])
      .toArray(),
    bookingsCol
      .find({ status: "Completed", paymentStatus: "Unpaid" })
      .sort({ eventDate: 1 })
      .limit(20)
      .toArray(),
  ]);

  const facet = bookingFacet[0] ?? {};
  const summary = facet.summary?.[0] ?? {
    totalBookings: 0,
    completedEvents: 0,
    paidTransactions: 0,
    totalRevenue: 0,
    pendingPaymentsAmount: 0,
    awaitingPaymentCount: 0,
  };
  const pkgFacet = packageStats[0] ?? {};
  const pkgTotals = pkgFacet.totals?.[0] ?? { totalPackages: 0, activePackages: 0 };

  const roleMap = Object.fromEntries(userRoleCounts.map((r) => [r._id, r.count]));

  response.json({
    summary: {
      totalCustomers: roleMap.customer ?? 0,
      totalManagers: roleMap.manager ?? 0,
      totalAdmins: roleMap.admin ?? 0,
      totalPackages: pkgTotals.totalPackages,
      activePackages: pkgTotals.activePackages,
      totalBookings: summary.totalBookings,
      completedEvents: summary.completedEvents,
      paidTransactions: summary.paidTransactions,
      totalRevenue: summary.totalRevenue,
      pendingPaymentsAmount: summary.pendingPaymentsAmount,
      awaitingPaymentCount: summary.awaitingPaymentCount,
    },
    monthlyRevenue: mergeMonthlyBuckets(facet.monthlyRevenue ?? [], 6),
    statusDistribution: (facet.statusDistribution ?? []).map((row) => ({
      status: row._id,
      count: row.count,
    })),
    bookingsByManager: (facet.bookingsByManager ?? []).map((row) => ({
      catererEmail: row._id,
      catererName: row.catererName,
      totalBookings: row.totalBookings,
      completedBookings: row.completedBookings,
      pendingBookings: row.pendingBookings,
      revenueReceived: row.revenueReceived,
    })),
    popularPackages: (facet.popularPackages ?? []).map((row) => ({
      packageId: row._id,
      packageTitle: row.packageTitle,
      catererName: row.catererName,
      totalBookings: row.totalBookings,
      totalGuests: row.totalGuests,
      totalValue: row.totalValue,
    })),
    categoryDistribution: (pkgFacet.byCategory ?? []).map((row) => ({
      category: row._id,
      count: row.count,
    })),
    awaitingPayment: awaitingPaymentList.map(toClient),
  });
});

app.get("/api/analytics/manager", requireAuth, requireRole("manager"), async (request, response) => {
  const user = request.authSession.user;
  const match = bookingVisibility(user);
  const pkgMatch = user.businessName
    ? { $or: [{ catererEmail: user.email }, { catererName: user.businessName }] }
    : { catererEmail: user.email };

  const db = getDb();
  const [bookingFacet, pkgTotals, awaitingPaymentList] = await Promise.all([
    db
      .collection("bookings")
      .aggregate([
        { $match: match },
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  totalBookings: { $sum: 1 },
                  pendingCount: {
                    $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] },
                  },
                  confirmedCount: {
                    $sum: {
                      $cond: [
                        { $in: ["$status", ["Confirmed", "Preparing", "In Progress"]] },
                        1,
                        0,
                      ],
                    },
                  },
                  completedEvents: {
                    $sum: {
                      $cond: [{ $in: ["$status", ["Completed", "Paid"]] }, 1, 0],
                    },
                  },
                  paidTransactions: {
                    $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, 1, 0] },
                  },
                  totalRevenue: {
                    $sum: {
                      $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$totalAmount", 0],
                    },
                  },
                  pendingPaymentsAmount: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $eq: ["$status", "Completed"] },
                            { $eq: ["$paymentStatus", "Unpaid"] },
                          ],
                        },
                        "$totalAmount",
                        0,
                      ],
                    },
                  },
                  awaitingPaymentCount: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $eq: ["$status", "Completed"] },
                            { $eq: ["$paymentStatus", "Unpaid"] },
                          ],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            statusDistribution: [
              { $group: { _id: "$status", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
            ],
            popularPackages: [
              {
                $group: {
                  _id: "$packageId",
                  packageTitle: { $first: "$packageTitle" },
                  totalBookings: { $sum: 1 },
                  totalGuests: { $sum: "$guestCount" },
                  totalValue: { $sum: "$totalAmount" },
                },
              },
              { $sort: { totalBookings: -1, totalValue: -1 } },
              { $limit: 5 },
            ],
            monthlyRevenue: [
              { $match: { status: { $in: ["Completed", "Paid"] } } },
              {
                $addFields: {
                  monthKey: {
                    $substrCP: [
                      { $ifNull: ["$paidAt", { $ifNull: ["$eventDate", "$createdAt"] }] },
                      0,
                      7,
                    ],
                  },
                },
              },
              {
                $group: {
                  _id: "$monthKey",
                  revenue: { $sum: "$totalAmount" },
                  bookings: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ])
      .toArray(),
    db
      .collection("packages")
      .aggregate([
        { $match: pkgMatch },
        {
          $group: {
            _id: null,
            totalPackages: { $sum: 1 },
            activePackages: {
              $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] },
            },
          },
        },
      ])
      .toArray(),
    db
      .collection("bookings")
      .find({ ...match, status: "Completed", paymentStatus: "Unpaid" })
      .sort({ eventDate: 1 })
      .toArray(),
  ]);

  const facet = bookingFacet[0] ?? {};
  const summary = facet.summary?.[0] ?? {
    totalBookings: 0,
    pendingCount: 0,
    confirmedCount: 0,
    completedEvents: 0,
    paidTransactions: 0,
    totalRevenue: 0,
    pendingPaymentsAmount: 0,
    awaitingPaymentCount: 0,
  };
  const pkgSummary = pkgTotals[0] ?? { totalPackages: 0, activePackages: 0 };

  response.json({
    summary: {
      totalPackages: pkgSummary.totalPackages,
      activePackages: pkgSummary.activePackages,
      totalBookings: summary.totalBookings,
      pendingCount: summary.pendingCount,
      confirmedCount: summary.confirmedCount,
      completedEvents: summary.completedEvents,
      paidTransactions: summary.paidTransactions,
      totalRevenue: summary.totalRevenue,
      pendingPaymentsAmount: summary.pendingPaymentsAmount,
      awaitingPaymentCount: summary.awaitingPaymentCount,
    },
    monthlyRevenue: mergeMonthlyBuckets(facet.monthlyRevenue ?? [], 6),
    statusDistribution: (facet.statusDistribution ?? []).map((row) => ({
      status: row._id,
      count: row.count,
    })),
    popularPackages: (facet.popularPackages ?? []).map((row) => ({
      packageId: row._id,
      packageTitle: row.packageTitle,
      totalBookings: row.totalBookings,
      totalGuests: row.totalGuests,
      totalValue: row.totalValue,
    })),
    awaitingPayment: awaitingPaymentList.map(toClient),
  });
});

app.get("/api/analytics/customer", requireAuth, requireRole("customer"), async (request, response) => {
  const email = request.authSession.user.email;
  const db = getDb();

  const [bookingFacet, awaitingPaymentList] = await Promise.all([
    db
      .collection("bookings")
      .aggregate([
        { $match: { customerEmail: email } },
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  totalBookings: { $sum: 1 },
                  pendingCount: {
                    $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] },
                  },
                  confirmedCount: {
                    $sum: {
                      $cond: [
                        { $in: ["$status", ["Confirmed", "Preparing", "In Progress"]] },
                        1,
                        0,
                      ],
                    },
                  },
                  completedEvents: {
                    $sum: {
                      $cond: [{ $in: ["$status", ["Completed", "Paid"]] }, 1, 0],
                    },
                  },
                  awaitingPaymentCount: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $eq: ["$status", "Completed"] },
                            { $eq: ["$paymentStatus", "Unpaid"] },
                          ],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                  totalPaid: {
                    $sum: {
                      $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$totalAmount", 0],
                    },
                  },
                },
              },
            ],
            statusDistribution: [
              { $group: { _id: "$status", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
            ],
            monthlySpend: [
              { $match: { status: { $nin: ["Cancelled", "Rejected"] } } },
              {
                $addFields: {
                  monthKey: {
                    $substrCP: [
                      { $ifNull: ["$paidAt", { $ifNull: ["$eventDate", "$createdAt"] }] },
                      0,
                      7,
                    ],
                  },
                },
              },
              {
                $group: {
                  _id: "$monthKey",
                  revenue: { $sum: "$totalAmount" },
                  bookings: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ])
      .toArray(),
    db
      .collection("bookings")
      .find({ customerEmail: email, status: "Completed", paymentStatus: "Unpaid" })
      .sort({ eventDate: 1 })
      .toArray(),
  ]);

  const facet = bookingFacet[0] ?? {};
  const summary = facet.summary?.[0] ?? {
    totalBookings: 0,
    pendingCount: 0,
    confirmedCount: 0,
    completedEvents: 0,
    awaitingPaymentCount: 0,
    totalPaid: 0,
  };

  response.json({
    summary,
    monthlySpend: mergeMonthlyBuckets(facet.monthlySpend ?? [], 6),
    statusDistribution: (facet.statusDistribution ?? []).map((row) => ({
      status: row._id,
      count: row.count,
    })),
    awaitingPayment: awaitingPaymentList.map(toClient),
  });
});

// --- Notifications ------------------------------------------------------

app.get("/api/notifications", requireAuth, async (request, response) => {
  const email = String(request.authSession.user.email || "").trim().toLowerCase();
  const notifications = await getDb()
    .collection("notifications")
    .find({ recipientEmail: email })
    .sort({ createdAt: -1 })
    .limit(30)
    .toArray();
  const unreadCount = notifications.filter((n) => !n.read).length;
  response.json({ notifications: notifications.map(toClient), unreadCount });
});

app.patch("/api/notifications/read-all", requireAuth, async (request, response) => {
  const email = String(request.authSession.user.email || "").trim().toLowerCase();
  await getDb()
    .collection("notifications")
    .updateMany({ recipientEmail: email, read: false }, { $set: { read: true } });
  response.json({ message: "All notifications marked as read." });
});

app.patch("/api/notifications/:id/read", requireAuth, async (request, response) => {
  const email = String(request.authSession.user.email || "").trim().toLowerCase();
  const result = await getDb()
    .collection("notifications")
    .updateOne({ id: request.params.id, recipientEmail: email }, { $set: { read: true } });
  if (result.matchedCount === 0) {
    return response.status(404).json({ error: "Notification not found." });
  }
  response.json({ message: "Notification marked as read." });
});

// --- Contact Inquiries --------------------------------------------------

app.post("/api/contact", async (request, response) => {
  const { name, email, topic, message } = request.body ?? {};
  if (!isNonEmptyString(name, 100, 2)) {
    return response.status(400).json({ error: "Please enter your full name (at least 2 characters)." });
  }
  if (!isValidEmail(email)) {
    return response.status(400).json({ error: "Please enter a valid email address." });
  }
  if (!isNonEmptyString(topic, 120, 2)) {
    return response.status(400).json({ error: "Please select an inquiry topic." });
  }
  if (!isNonEmptyString(message, 2000, 10)) {
    return response.status(400).json({ error: "Please write a message of at least 10 characters." });
  }

  await getDb().collection("contact_inquiries").insertOne({
    id: `INQ-${Date.now()}`,
    name: name.trim(),
    email: email.trim().toLowerCase(),
    topic: topic.trim(),
    message: message.trim(),
    createdAt: new Date().toISOString(),
  });

  response.status(201).json({ message: "Your inquiry has been received." });
});

// Root + health: visiting the backend origin in a browser shows a friendly
// status page; API clients (Accept: application/json) get JSON. The
// "You successfully connected to MongoDB!" line is a server console log,
// printed at startup — this route is its HTTP equivalent.
function handleRoot(request, response) {
  const payload = {
    name: "CaterPro Backend API",
    status: "ok",
    database: "connected",
    message: "CaterPro backend is running. APIs are served under /api/.",
    endpoints: {
      packages: "/api/packages",
      categories: "/api/categories",
      bookings: "/api/bookings",
      payments: "/api/payments",
      testimonials: "/api/testimonials",
      aiChat: "/api/ai/chat",
      me: "/api/me",
    },
  };

  if (request.headers.accept?.includes("text/html")) {
    response.type("html").send(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>CaterPro Backend</title></head>
<body style="font-family:system-ui,sans-serif;background:#0b1628;color:#fff;display:flex;min-height:100vh;margin:0;align-items:center;justify-content:center">
  <main style="text-align:center;padding:2rem">
    <h1 style="margin:0 0 .5rem">CaterPro Backend API</h1>
    <p style="color:#94a3b8;margin:0 0 1.25rem">Server is running and connected to MongoDB. APIs are served under <code>/api/</code>.</p>
    <p style="color:#34d399;font-weight:600">● Status: ok · Database: connected</p>
  </main>
</body>
</html>`);
    return;
  }

  response.json(payload);
}

app.get("/", handleRoot);
app.get("/health", handleRoot);

app.use((_request, response) => {
  response.status(404).json({ error: "Route not found." });
});

app.use((error, _request, response, _next) => {
  console.error("Backend API request failed:", error);
  response.status(500).json({ error: "Internal server error." });
});

// Local/traditional hosting listens on a port; Vercel invokes the exported
// app as a serverless function instead (VERCEL env var is set there).
let server;
if (!process.env.VERCEL) {
  server = app.listen(port, () => {
    console.log(`CaterPro backend listening on port ${port}`);
  });
  // Warm the DB/admin bootstrap at boot locally (non-fatal if it fails;
  // the first request retries via ensureDb middleware).
  void ensureDb().catch((error) =>
    console.error("Initial DB connection failed (will retry on first request):", error?.message || error)
  );

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
      server.close();
      await disconnectFromMongoDB();
      process.exit(0);
    });
  }
}

export { app };
export default app;
