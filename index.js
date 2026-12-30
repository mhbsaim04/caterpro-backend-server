import "dotenv/config";

import cors from "cors";
import express from "express";
import { ObjectId } from "mongodb";

import { requireAuth, requireRole } from "./auth-middleware.js";
import { connectToMongoDB, disconnectFromMongoDB, getDb } from "./db.js";

await connectToMongoDB();

const app = express();
const frontendOrigin = new URL(
  process.env.FRONTEND_ORIGIN || process.env.BETTER_AUTH_URL
).origin;
const port = Number(process.env.PORT || 5000);

app.use(cors({ origin: frontendOrigin, credentials: true }));
app.use(express.json({ limit: "64kb" }));

function toClient(doc) {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return { id: doc.id ?? String(_id), ...rest };
}

function isNonEmptyString(value, max = 1000) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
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

app.get("/api/packages", async (_request, response) => {
  const packages = await getDb().collection("packages").find().toArray();
  response.json({ packages: packages.map(toClient) });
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
    isNonEmptyString(body.title, 120) &&
    isNonEmptyString(body.category, 80) &&
    Number.isFinite(body.pricePerGuest) && body.pricePerGuest > 0 &&
    Number.isFinite(body.serviceFee) && body.serviceFee >= 0 &&
    Number.isInteger(body.minGuests) && body.minGuests > 0 &&
    Number.isInteger(body.maxGuests) && body.maxGuests >= body.minGuests &&
    isNonEmptyString(body.shortDescription) &&
    isNonEmptyString(body.description, 5000) &&
    Array.isArray(body.menuItems) &&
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
    return response.status(400).json({ error: "Invalid package details." });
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
    catererCity: isNonEmptyString(catererCity, 120) ? catererCity.trim() : "Not specified",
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
    return response.status(400).json({ error: "Invalid package details." });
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

  if (
    !isNonEmptyString(eventType, 120) ||
    !isNonEmptyString(eventDate, 40) ||
    !isNonEmptyString(eventLocation, 300) ||
    !Number.isInteger(guestCount) ||
    guestCount < pkg.minGuests ||
    guestCount > pkg.maxGuests
  ) {
    return response.status(400).json({ error: `Guest count must be between ${pkg.minGuests} and ${pkg.maxGuests}, with valid event details.` });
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
  response.json({ booking: toClient({ ...booking, status }) });
});

app.post("/api/bookings/:id/pay", requireAuth, requireRole("customer"), async (request, response) => {
  const user = request.authSession.user;
  const booking = await findBooking(request.params.id);
  if (!booking || booking.customerEmail !== user.email) {
    return response.status(404).json({ error: "Booking not found." });
  }
  if (booking.status !== "Completed" || booking.paymentStatus === "Paid") {
    return response.status(409).json({ error: "Payment is only available after the event is Completed and before it is Paid." });
  }

  const { paymentMethod } = request.body ?? {};
  const update = {
    status: "Paid",
    paymentStatus: "Paid",
    paidAt: new Date().toISOString(),
    paymentMethod: isNonEmptyString(paymentMethod, 60) ? paymentMethod.trim() : "card",
    paymentReference: `PAY-${Date.now()}`,
  };
  await getDb().collection("bookings").updateOne({ id: booking.id }, { $set: update });
  response.json({ booking: toClient({ ...booking, ...update }) });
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
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !isNonEmptyString(comment)) {
    return response.status(400).json({ error: "Enter a rating from 1 to 5 and a review comment." });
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
  if (!isNonEmptyString(name, 80) || !isNonEmptyString(description)) {
    return response.status(400).json({ error: "Category name and description are required." });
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
  const partners = await getDb().collection("partners").find().toArray();
  response.json({ partners: partners.map(toClient) });
});

app.patch("/api/partners/:id/status", requireAuth, requireRole("admin"), async (request, response) => {
  const { status } = request.body ?? {};
  if (!["Approved", "Pending", "Suspended"].includes(status)) {
    return response.status(400).json({ error: "Invalid partner status." });
  }
  const result = await getDb().collection("partners").updateOne(
    { id: request.params.id },
    { $set: { status } }
  );
  if (result.matchedCount === 0) return response.status(404).json({ error: "Partner not found." });
  const partner = await getDb().collection("partners").findOne({ id: request.params.id });
  response.json({ partner: toClient(partner) });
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
  if (target.email === request.authSession.user.email) {
    return response.status(400).json({ error: "You cannot suspend your own account." });
  }
  await getDb().collection("user").updateOne(query, { $set: { suspended: status === "Suspended" } });
  response.json({
    user: {
      id: String(target._id),
      name: target.name,
      email: target.email,
      role: target.role ?? "customer",
      status,
      joinedAt: target.createdAt ? new Date(target.createdAt).toISOString().slice(0, 10) : "",
    },
  });
});

app.patch("/api/users/:id/role", requireAuth, requireRole("admin"), async (request, response) => {
  const { role } = request.body ?? {};
  if (!["customer", "manager", "admin"].includes(role)) {
    return response.status(400).json({ error: "Invalid role." });
  }
  const query = ObjectId.isValid(request.params.id)
    ? { $or: [{ _id: new ObjectId(request.params.id) }, { _id: request.params.id }] }
    : { _id: request.params.id };
  const target = await getDb().collection("user").findOne(query);
  if (!target) return response.status(404).json({ error: "User not found." });
  if (target.email === request.authSession.user.email) {
    return response.status(400).json({ error: "You cannot change your own role." });
  }
  await getDb().collection("user").updateOne(query, { $set: { role } });
  response.json({
    user: {
      id: String(target._id),
      name: target.name,
      email: target.email,
      role,
      status: target.suspended ? "Suspended" : "Active",
      joinedAt: target.createdAt ? new Date(target.createdAt).toISOString().slice(0, 10) : "",
    },
  });
});

app.use((_request, response) => {
  response.status(404).json({ error: "Route not found." });
});

app.use((error, _request, response, _next) => {
  console.error("Backend API request failed:", error);
  response.status(500).json({ error: "Internal server error." });
});

const server = app.listen(port, () => {
  console.log(`CaterPro backend listening on port ${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    server.close();
    await disconnectFromMongoDB();
    process.exit(0);
  });
}

export { app };
