// routes/telecallerRoutes.js
// Phase 1 - Telecaller entries (draft -> awaiting). Billing side (take / save) Phase 2.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();

const Entry = require("../models/TelecallerEntry");
const User = require("../models/User");
const Store = require("../models/Store");
const JobSheet = require("../models/JobSheet");
const upload = require("../middleware/upload");
const storeScope = require("../middleware/storeScope");

router.use(storeScope);

// telecaller + admin paakkalaam
router.use((req, res, next) => {
    const r = req.user?.role;
    if (["telecaller", "admin", "user", "storeManager"].includes(r)) return next();
    res.status(403).json({ message: "Telecaller access only" });
});

// create / edit / pod / cancel - telecaller mattum
const teleOnly = (req, res, next) => {
    if (req.user?.role === "telecaller") return next();
    res.status(403).json({ message: "Only telecallers can change entries" });
};

// telecaller / admin mattum (telecaller-oda own list)
const teleOrAdmin = (req, res, next) => {
    const r = req.user?.role;
    if (r === "telecaller" || r === "admin") return next();
    res.status(403).json({ message: "Telecaller access only" });
};

// billing person (reception / store manager / admin)
const billingOnly = (req, res, next) => {
    const r = req.user?.role;
    if (["user", "storeManager", "admin"].includes(r)) return next();
    res.status(403).json({ message: "Billing access only" });
};

// courier: Received mark aana appuram dhaan, walk-in: udane take pannalaam
const READY = { $or: [{ deliveryMode: "walkin" }, { deliveryMode: "courier", receivedAt: { $ne: null } }] };
// ---- IST date helpers (server UTC-la irundhaalum sariyaa work aagum) ----
const IST = 5.5 * 60 * 60 * 1000;
const isYmd = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const istStart = (ymd) => new Date(`${ymd}T00:00:00+05:30`);
const istEnd = (ymd) => new Date(`${ymd}T23:59:59.999+05:30`);
const istToday = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const istDayStart = () => { const d = new Date(Date.now() + IST); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - IST); };
const istMonthStart = () => { const d = new Date(Date.now() + IST); d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - IST); };

// storeManager / admin mattum
const reportOnly = (req, res, next) => {
    const r = req.user?.role;
    if (r === "storeManager" || r === "admin" || r === "user") return next();
    res.status(403).json({ message: "Report access only" });
};

const s = (v) => String(v ?? "").trim();
const escapeRegex = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LOCKED = ["taken", "completed", "cancelled", "expired"];

function parse(b) {
    const name = s(b.name);
    const contact = s(b.contact).replace(/\D/g, "");
    const district = s(b.district);
    const taluk = s(b.taluk);
    if (!name) return { error: "Customer name required" };
    if (name.length < 2 || !/^[\p{L}\p{M} .'-]+$/u.test(name)) return { error: "Enter a valid customer name (letters only)" };
    if (!/^[6-9]\d{9}$/.test(contact)) return { error: "Enter a valid 10-digit mobile number (starts with 6-9)" };
    const full = b.deliveryMode !== "walkin";   // walk-in: only name + phone mandatory
    if (full && !district) return { error: "District required" };
    if (full && !taluk) return { error: "Taluk required" };
    const email = s(b.email);
    // Email optional
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Enter a valid email ID" };
    if (full && !s(b.make)) return { error: "Make required" };
    if (full && !s(b.model)) return { error: "Model required" };

    const mode = b.deliveryMode === "walkin" ? "walkin" : "courier";
    let expectedDate = null;
    if (mode === "walkin") {
        const dStr = s(b.expectedDate) || istToday();   // blank = today
        const d = new Date(`${dStr}T00:00:00.000Z`);  // date-only, timezone shift aagaadhu
        if (isNaN(d)) return { error: "Invalid visit date" };
        if (dStr < istToday()) return { error: "Expected visit date cannot be in the past" };
        expectedDate = d;
    }

    const amt = Number(b.approxAmount);
    if (full || s(b.approxAmount)) {
        if (!s(b.approxAmount) || isNaN(amt) || amt <= 0) return { error: "Approx amount is required (greater than 0)" };
    }
    if (amt > 1000000) return { error: "Approx amount looks too high" };

    const issues = Array.isArray(b.visualIssues) ? b.visualIssues.map(s).filter(Boolean) : [];
    if (full && issues.length === 0) return { error: "Select at least one issue" };

    return {
        data: {
            customer: { name, contact, district, taluk, email: s(b.email) },
            device: { make: s(b.make), model: s(b.model) },
            visualIssues: issues,
            approxAmount: isNaN(amt) ? 0 : amt,
            deliveryMode: mode,
            expectedDate,
        },
    };
}

// draft / awaiting decide pannum
const calcStatus = (e) => {
    if (LOCKED.includes(e.status)) return e.status;
    if (e.deliveryMode === "walkin") return e.expectedDate ? "awaiting" : "draft";
    return e.pod?.url && e.courierName ? "awaiting" : "draft";
};

// Optional "Transfer to Store": blank = telecaller's own store
async function resolveStore(req, transferStoreId) {
    const own = String(storeScope.stampId(req));
    const target = s(transferStoreId);
    if (!target || target === own) return { storeId: own, fromStoreId: null };
    if (!mongoose.isValidObjectId(target)) return { error: "Invalid store" };
    const st = await Store.findOne({ _id: target, active: true }).select("_id").lean();
    if (!st) return { error: "Selected store is not available" };
    return { storeId: st._id, fromStoreId: own };
}

async function findMine(req, res) {
    if (!mongoose.isValidObjectId(req.params.id)) {
        res.status(400).json({ message: "Invalid id" });
        return null;
    }
    const e = await Entry.findOne({ _id: req.params.id, telecallerId: req.user.userId });
    if (!e) {
        res.status(404).json({ message: "Entry not found" });
        return null;
    }
    if (e.receivedAt) {
        res.status(400).json({ message: "Already received, so it can no longer be changed" });
        return null;
    }
    return e;
}

/* ================= CREATE ================= */
router.post("/", teleOnly, async (req, res) => {
    try {
        const { error, data } = parse(req.body);
        if (error) return res.status(400).json({ message: error });

        // Same number-ku already active entry irundha warn (force = true na skip)
        if (!req.body.force) {
            const dup = await Entry.findOne({
                "customer.contact": data.customer.contact,
                status: { $in: ["draft", "awaiting", "taken"] },
            }).select("serialNo status telecallerName storeId").populate("storeId", "name").lean();   // all stores
            if (dup) {
                return res.status(409).json({
                    duplicate: true,
                    message: `Active entry already exists for this number (S.No ${dup.serialNo} by ${dup.telecallerName || "telecaller"}, ${dup.status}).`,
                    storeName: dup.storeId?.name || "Main Store",
                });
            }
        }

        const me = await User.findById(req.user.userId).select("name username").lean();
        // Already job sheet irukkura customer-aa? (warn mattum, confirm panna create aagum)
        if (!req.body.force) {
            const old = await JobSheet.findOne({ "customer.contact": data.customer.contact })   // all stores
                .select("jobSheetNo customer.name storeId").populate("storeId", "name").sort({ _id: -1 }).lean();
            if (old) {
                return res.status(409).json({
                    duplicate: true,
                    message: `Existing customer: this number already has Job Sheet ${old.jobSheetNo} (${old.customer?.name || "customer"}).`,
                    storeName: old.storeId?.name || "Main Store",
                });
            }
        }

        const st = await resolveStore(req, req.body.transferStoreId);
        if (st.error) return res.status(400).json({ message: st.error });


        const counter = await Entry.Counter.findOneAndUpdate(
            { userId: req.user.userId },
            { $inc: { last: 1 } },
            { new: true, upsert: true }
        );

        const entry = new Entry({
            ...data,
            serialNo: counter.last,
            telecallerId: req.user.userId,
            telecallerName: me?.name || me?.username || "",
            storeId: storeScope.stampId(req),
            fromStoreId: st.fromStoreId,
            status: "draft",
        });
        entry.status = calcStatus(entry);
        await entry.save();
        res.status(201).json(entry);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= LIST (tabs + counts) ================= */
router.get("/mine", teleOrAdmin, async (req, res) => {
    try {
        const base = req.user.role === "telecaller"
            ? { telecallerId: req.user.userId }
            : storeScope.cond(req);

        const TABS = {
            draft: ["draft"],
            awaiting: ["awaiting", "taken"],
            completed: ["completed"],
        };
        const tab = TABS[req.query.tab] ? req.query.tab : "draft";

        // 15 naal-ku mela POD varaadha drafts auto-cancel (list clean-aa irukka)
        if (req.user.role === "telecaller") {
            await Entry.updateMany(
                { telecallerId: req.user.userId, status: "draft", createdAt: { $lt: new Date(Date.now() - 15 * 86400000) } },
                { $set: { status: "cancelled", cancelledAt: new Date() } }
            );
        }

        const q = s(req.query.q);
        const filter = { ...base, status: { $in: TABS[tab] } };
        if (tab === "completed" && (isYmd(req.query.from) || isYmd(req.query.to))) {
            filter.completedAt = {};
            if (isYmd(req.query.from)) filter.completedAt.$gte = istStart(req.query.from);
            if (isYmd(req.query.to)) filter.completedAt.$lte = istEnd(req.query.to);
        }
        if (q) {
            const rx = new RegExp(escapeRegex(q), "i");
            filter.$or = [{ "customer.name": rx }, { "customer.contact": rx }];
        }

        const [items, draft, awaiting, completed] = await Promise.all([
            Entry.find(filter).populate("storeId", "name").populate("fromStoreId", "name").sort({ createdAt: tab === "draft" ? 1 : -1 }).limit(300).lean(),   // draft: romba pazhaya first
            Entry.countDocuments({ ...base, status: { $in: TABS.draft } }),
            Entry.countDocuments({ ...base, status: { $in: TABS.awaiting } }),
            Entry.countDocuments({ ...base, status: { $in: TABS.completed } }),
        ]);

        const [today, month] = await Promise.all([
            Entry.countDocuments({ ...base, status: "completed", completedAt: { $gte: istDayStart() } }),
            Entry.countDocuments({ ...base, status: "completed", completedAt: { $gte: istMonthStart() } }),
        ]);

        // Job sheet-la "Delivered NR/NA" aana entries-ah returned nu mark pannu (compute-on-read, stale aagaadhu)
        const jsIds = items.filter((x) => x.jobSheetId).map((x) => x.jobSheetId);
        if (jsIds.length) {
            const jobs = await JobSheet.find({ _id: { $in: jsIds } })
                .select("device.mobileStatus device.nrnaReason device.nrnaNote").lean();
            const jm = new Map(jobs.map((j) => [String(j._id), j]));
            for (const it of items) {
                const j = it.jobSheetId ? jm.get(String(it.jobSheetId)) : null;
                it.jobStatus = j?.device?.mobileStatus || "";
                it.returned = !!j && j.device?.mobileStatus === "Delivered NR/NA";
                it.returnReason = it.returned ? (j.device?.nrnaReason || "") : "";
                it.returnNote = it.returned ? (j.device?.nrnaNote || "") : "";
            }
        }

        // Indha maasam completed aana leads-la evlo return aachu
        const monthIds = (await Entry.find({ ...base, status: "completed", completedAt: { $gte: istMonthStart() } })
            .select("jobSheetId").lean()).map((x) => x.jobSheetId).filter(Boolean);
        const returnedMonth = monthIds.length
            ? await JobSheet.countDocuments({ _id: { $in: monthIds }, "device.mobileStatus": "Delivered NR/NA" })
            : 0;

        res.json({ items, counts: { draft, awaiting, completed }, stats: { today, month, returnedMonth } });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= STORES (for "Transfer to Store" dropdown) ================= */
router.get("/stores", teleOrAdmin, async (req, res) => {
    try {
        const stores = await Store.find({ active: true }).select("name isDefault").sort({ isDefault: -1, name: 1 }).lean();
        res.json({ stores, myStoreId: String(storeScope.stampId(req) || "") });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= EDIT (draft / awaiting mattum) ================= */
router.put("/:id", teleOnly, async (req, res) => {
    try {
        const e = await findMine(req, res);
        if (!e) return;
        if (LOCKED.includes(e.status)) {
            return res.status(400).json({ message: "This entry can no longer be edited" });
        }
        const { error, data } = parse(req.body);
        if (error) return res.status(400).json({ message: error });

        if (e.receivedAt && data.deliveryMode !== "courier") {
            return res.status(400).json({ message: "Courier already received - cannot change to Walk-in" });
        }
        e.customer = data.customer;
        e.device = data.device;
        e.visualIssues = data.visualIssues;
        e.approxAmount = data.approxAmount;
        e.deliveryMode = data.deliveryMode;

        // Transfer to Store (blank = own store); only Draft / Awaiting can reach here (LOCKED check above)
        const st = await resolveStore(req, req.body.transferStoreId);
        if (st.error) return res.status(400).json({ message: st.error });
        e.storeId = st.storeId;
        e.fromStoreId = st.fromStoreId;

        e.expectedDate = data.expectedDate;
        e.status = calcStatus(e);
        await e.save();
        res.json(e);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= POD UPLOAD (courier) ================= */
router.put("/:id/pod", teleOnly, (req, res) => {
    upload.single("pod")(req, res, async (uploadErr) => {
        if (uploadErr) return res.status(400).json({ message: uploadErr.message });
        try {
            const e = await findMine(req, res);
            if (!e) return;
            if (LOCKED.includes(e.status)) {
                return res.status(400).json({ message: "This entry can no longer be changed" });
            }
            if (e.deliveryMode !== "courier") {
                return res.status(400).json({ message: "POD is only for Courier entries" });
            }

            const courierName = s(req.body.courierName);
            const awb = s(req.body.awb);
            if (!courierName) return res.status(400).json({ message: "Courier name required" });
            if (awb && !/^[A-Za-z0-9-]{6,30}$/.test(awb)) return res.status(400).json({ message: "AWB must be 6-30 letters / numbers" });
            if (!req.file && !e.pod?.url) return res.status(400).json({ message: "POD image required" });

            e.courierName = courierName;
            e.awb = awb;
            if (req.file) {
                e.pod = { url: req.file.path || req.file.location, public_id: req.file.filename || req.file.public_id };
                e.podAt = new Date();
            }
            e.status = calcStatus(e);
            await e.save();
            res.json(e);
        } catch (err) {
            res.status(500).json({ message: err.message });
        }
    });
});

/* ================= RE-SCHEDULE (walk-in date aachu, thirumba contact pannina appuram) ================= */
router.put("/:id/reschedule", teleOnly, async (req, res) => {
    try {
        const e = await findMine(req, res);
        if (!e) return;
        if (e.status !== "awaiting" || e.deliveryMode !== "walkin") {
            return res.status(400).json({ message: "Only Awaiting Walk-in entries can be re-scheduled" });
        }
        const date = s(req.body.expectedDate);
        if (!isYmd(date)) return res.status(400).json({ message: "Select a valid date" });
        if (date < istToday()) return res.status(400).json({ message: "Date cannot be in the past" });

        e.expectedDate = new Date(`${date}T00:00:00.000Z`);
        await e.save();
        res.json(e);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= CANCEL ================= */
router.put("/:id/cancel", teleOnly, async (req, res) => {
    try {
        const e = await findMine(req, res);
        if (!e) return;
        if (!["draft", "awaiting"].includes(e.status)) {
            return res.status(400).json({ message: "Only Draft / Awaiting entries can be cancelled" });
        }
        e.status = "cancelled";
        e.cancelledAt = new Date();
        await e.save();
        res.json({ message: "Cancelled" });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Pending (not yet taken) leads: ready to take vs courier still in transit
async function pendingSummary(req) {
    const base = { ...storeScope.cond(req), status: "awaiting", takenBy: null };
    const [courierTransit, courierReady, walkinReady] = await Promise.all([
        Entry.countDocuments({ ...base, deliveryMode: "courier", receivedAt: null }),
        Entry.countDocuments({ ...base, deliveryMode: "courier", receivedAt: { $ne: null } }),
        Entry.countDocuments({ ...base, deliveryMode: "walkin" }),
    ]);
    return { courierTransit, courierReady, walkinReady, pending: courierTransit + courierReady + walkinReady };
}


/* ================= BILLING: BADGE COUNT ================= */
router.get("/badge", billingOnly, async (req, res) => {
    try {
        const count = await Entry.countDocuments({
            ...storeScope.cond(req), status: "awaiting", takenBy: null,
        });
        res.json({ count });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= BILLING: QUEUE (Courier / Walk-in tabs) ================= */
router.get("/queue", billingOnly, async (req, res) => {
    try {
        const base = storeScope.cond(req);
        const visible = {
            $or: [
                { status: "awaiting", takenBy: null },
                { status: "taken", takenBy: req.user.userId },     // ennoda taken leads
            ],
        };
        const mode = req.query.mode === "walkin" ? "walkin" : "courier";
        // storeManager / admin: yaar take pannirundhaalum paakkalaam (stuck lead release panna)
        if (req.user.role !== "user") visible.$or[1] = { status: "taken" };

        // Search: name / contact / make / model / telecaller name
        const q = String(req.query.q || "").trim();
        let filt = { ...base, ...visible };
        if (q) {
            const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            filt = {
                ...base,
                $and: [
                    visible,
                    { $or: [{ "customer.name": rx }, { "customer.contact": rx }, { "device.make": rx }, { "device.model": rx }, { telecallerName: rx }] },
                ],
            };
        }

        const [items, courier, walkin] = await Promise.all([
            Entry.find({ ...filt, deliveryMode: mode }).populate("fromStoreId", "name").populate("fromStoreId", "name")
                .sort(mode === "walkin" ? { expectedDate: 1, createdAt: 1 } : { receivedAt: -1, podAt: 1 })
                .limit(300).lean(),
            Entry.countDocuments({ ...filt, deliveryMode: "courier" }),
            Entry.countDocuments({ ...filt, deliveryMode: "walkin" }),
        ]);
        res.json({
            items: items.map((e) => ({ ...e, isMine: String(e.takenBy) === String(req.user.userId) })),
            counts: { courier, walkin },
            summary: await pendingSummary(req),
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= BILLING: COURIER RECEIVED ================= */
// Received: billing person OR the telecaller who created the entry
const receiveRoles = (req, res, next) => {
    const r = req.user?.role;
    if (["telecaller", "user", "storeManager", "admin"].includes(r)) return next();
    res.status(403).json({ message: "Not allowed" });
};
const nameOf = async (req) => {
    const u = await User.findById(req.user.userId).select("name username").lean();
    return u?.name || u?.username || "";
};


router.put("/:id/received", receiveRoles, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
        const e = await Entry.findOneAndUpdate(
            { _id: req.params.id, ...(req.user.role === "telecaller" ? { telecallerId: req.user.userId } : storeScope.cond(req)), status: "awaiting", deliveryMode: "courier", receivedAt: null },
            { $set: { receivedAt: new Date(), receivedBy: req.user.userId, receivedByName: await nameOf(req) } },
            { new: true }
        );
        if (!e) return res.status(409).json({ message: "Already received or not available" });
        res.json(e);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= BILLING: TAKE THIS LEAD (atomic lock) ================= */
router.put("/:id/take", billingOnly, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
        const me = await User.findById(req.user.userId).select("name username").lean();

        const e = await Entry.findOneAndUpdate(
            { _id: req.params.id, ...storeScope.cond(req), status: "awaiting", takenBy: null, ...READY },
            { $set: { status: "taken", takenBy: req.user.userId, takenByName: me?.name || me?.username || "", takenAt: new Date() } },
            { new: true }
        );
        if (e) return res.json(e);

        // Already ennoda-aa? (double click / refresh)
        const mine = await Entry.findOne({ _id: req.params.id, status: "taken", takenBy: req.user.userId });
        if (mine) return res.json(mine);

        res.status(409).json({ message: "This lead was already taken by someone else (or is not ready yet)" });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= BILLING: RELEASE (save pannaama vittaa) ================= */
router.put("/:id/release", billingOnly, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
        const r = req.user.role;
        const filter = { _id: req.params.id, ...storeScope.cond(req), status: "taken" };
        if (r === "user") filter.takenBy = req.user.userId;      // storeManager / admin yaar lead-um release pannalaam

        const e = await Entry.findOneAndUpdate(
            filter,
            { $set: { status: "awaiting", takenBy: null, takenByName: "", takenAt: null } },
            { new: true }
        );
        if (!e) return res.status(409).json({ message: "Lead cannot be released" });
        res.json(e);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= REPORT (storeManager / admin) ================= */
// Report scope: entries currently in my store + entries transferred out from my store
const reportScope = (req) => {
    const sc = req.scope;
    if (!sc || sc.all) return {};
    return { $or: [storeScope.cond(req), { fromStoreId: sc.storeId }] };
};

const reportRange = (q) => ({
    $gte: isYmd(q.from) ? istStart(q.from) : istMonthStart(),
    $lte: isYmd(q.to) ? istEnd(q.to) : new Date(),
});

router.get("/report", reportOnly, async (req, res) => {
    try {
        const rows = await Entry.find({ ...reportScope(req), createdAt: reportRange(req.query) })
            .select("telecallerId telecallerName status createdAt completedAt jobSheetId")
            .limit(20000).lean();

        // Completed leads-la Delivered NR/NA aana job sheets
        const doneIds = rows.filter((e) => e.status === "completed" && e.jobSheetId).map((e) => e.jobSheetId);
        const retJobs = doneIds.length
            ? await JobSheet.find({ _id: { $in: doneIds }, "device.mobileStatus": "Delivered NR/NA" }).select("_id").lean()
            : [];
        const retSet = new Set(retJobs.map((j) => String(j._id)));
        const moneyJobs = doneIds.length
            ? await JobSheet.find({ _id: { $in: doneIds } })
                .select("device.mobileStatus service.income service.serviceCharge service.spareCharge service.othersAmount service.balance rebillHistory.income rebillHistory.serviceCharge")
                .lean()
            : [];
        const moneyMap = new Map(moneyJobs.map((j) => [String(j._id), j]));

        const map = new Map();
        for (const e of rows) {
            const k = String(e.telecallerId);
            const r = map.get(k) || { telecallerId: k, telecaller: e.telecallerName || "—", entries: 0, draft: 0, awaiting: 0, completed: 0, returned: 0, cancelled: 0, totalDays: 0 };
            r.entries++;
            r.income ??= 0; r.service ??= 0; r.spare ??= 0; r.others ??= 0; r.balance ??= 0;
            r.delivered ??= 0; r.notDelivered ??= 0;
            if (e.status === "draft") r.draft++;
            else if (e.status === "awaiting" || e.status === "taken") r.awaiting++;
            else if (e.status === "completed") {
                r.completed++;
                if (e.jobSheetId && retSet.has(String(e.jobSheetId))) r.returned++;
                const mj = e.jobSheetId ? moneyMap.get(String(e.jobSheetId)) : null;
                if (mj) {
                    const rb = mj.rebillHistory || [];
                    r.income += Number(mj.service?.income || 0) + rb.reduce((s, x) => s + Number(x.income || 0), 0);
                    r.service += Number(mj.service?.serviceCharge || 0) + rb.reduce((s, x) => s + Number(x.serviceCharge || 0), 0);
                    r.spare += Number(mj.service?.spareCharge || 0);
                    r.others += Number(mj.service?.othersAmount || 0);
                    r.balance += Number(mj.service?.balance || 0);
                    const st = mj.device?.mobileStatus || "";
                    if (st === "Delivered") r.delivered++;
                    else if (st !== "Delivered NR/NA") r.notDelivered++;   // NR/NA already "Returned"
                }
                if (e.completedAt) r.totalDays += (new Date(e.completedAt) - new Date(e.createdAt)) / 86400000;
            } else r.cancelled++;                       // cancelled / expired
            map.set(k, r);
        }

        const pct = (a, b) => (b ? Math.round((a * 1000) / b) / 10 : 0);
        const list = [...map.values()]
            .map((r) => ({
                telecallerId: r.telecallerId, telecaller: r.telecaller, entries: r.entries, draft: r.draft,
                awaiting: r.awaiting, completed: r.completed, returned: r.returned, cancelled: r.cancelled,
                conversion: pct(r.completed, r.entries),
                income: r.income, service: r.service, spare: r.spare, others: r.others, balance: r.balance,
                delivered: r.delivered, notDelivered: r.notDelivered,
                avgDays: r.completed ? Math.round((r.totalDays / r.completed) * 10) / 10 : 0,
            }))
            .sort((a, b) => b.completed - a.completed);

        const totals = list.reduce((t, r) => ({
            entries: t.entries + r.entries, draft: t.draft + r.draft, awaiting: t.awaiting + r.awaiting,
            completed: t.completed + r.completed, returned: t.returned + r.returned, cancelled: t.cancelled + r.cancelled,
            income: t.income + r.income, service: t.service + r.service, spare: t.spare + r.spare,
            others: t.others + r.others, balance: t.balance + r.balance,
            delivered: t.delivered + r.delivered, notDelivered: t.notDelivered + r.notDelivered,
        }), {
            entries: 0, draft: 0, awaiting: 0, completed: 0, returned: 0, cancelled: 0,
            income: 0, service: 0, spare: 0, others: 0, balance: 0, delivered: 0, notDelivered: 0
        });
        totals.conversion = pct(totals.completed, totals.entries);

        res.json({ rows: list, totals });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

router.get("/report/entries", reportOnly, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.query.telecallerId)) return res.status(400).json({ message: "Invalid telecaller" });
        const items = await Entry.find({
            ...reportScope(req), telecallerId: req.query.telecallerId, createdAt: reportRange(req.query),
        })
            .select("serialNo customer device deliveryMode status createdAt jobSheetNo jobSheetId")
            .sort({ createdAt: -1 }).limit(500).lean();
        const ids = items.filter((x) => x.jobSheetId).map((x) => x.jobSheetId);
        const jobs = ids.length
            ? await JobSheet.find({ _id: { $in: ids } }).select("device.mobileStatus device.nrnaReason").lean()
            : [];
        const jm = new Map(jobs.map((j) => [String(j._id), j]));
        for (const it of items) {
            const j = it.jobSheetId ? jm.get(String(it.jobSheetId)) : null;
            it.returned = !!j && j.device?.mobileStatus === "Delivered NR/NA";
            it.returnReason = it.returned ? (j.device?.nrnaReason || "") : "";
        }
        res.json({ items });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= DETAIL REPORT (telecaller-wise, job sheet rows) ================= */
// GET /api/telecaller/report/detail?from=YYYY-MM-DD&to=YYYY-MM-DD&dateType=lead|job|delivery&telecallerId=&q=
router.get("/report/detail", reportOnly, async (req, res) => {
    try {
        const { from, to, dateType = "lead", telecallerId } = req.query;
        const sq = String(req.query.q || "").trim().toLowerCase();
        const fromD = isYmd(from) ? istStart(from) : null;
        const toD = isYmd(to) ? istEnd(to) : null;
        const inRange = (d) => {
            if (!d) return false;
            const t = new Date(d).getTime();
            if (fromD && t < fromD.getTime()) return false;
            if (toD && t > toD.getTime()) return false;
            return true;
        };

        // telecaller dropdown list (scope-kulla ellaa telecallers)
        const scoped = await Entry.find(reportScope(req)).select("telecallerId telecallerName").limit(20000).lean();
        const tcMap = new Map();
        for (const e of scoped) {
            const k = String(e.telecallerId);
            if (!tcMap.has(k)) tcMap.set(k, { id: k, name: e.telecallerName || "—" });
        }
        const telecallers = [...tcMap.values()].sort((a, b) => a.name.localeCompare(b.name));

        const and = [reportScope(req)];
        if (mongoose.isValidObjectId(telecallerId)) and.push({ telecallerId });
        if (dateType === "lead" && (fromD || toD)) {
            const r = {};
            if (fromD) r.$gte = fromD;
            if (toD) r.$lte = toD;
            and.push({ createdAt: r });
        }
        const entries = await Entry.find({ $and: and })
            .select("serialNo telecallerId telecallerName status createdAt jobSheetId jobSheetNo customer device")
            .sort({ createdAt: -1 }).limit(20000).lean();

        const ids = entries.filter((e) => e.jobSheetId).map((e) => e.jobSheetId);
        const jobs = ids.length
            ? await JobSheet.find({ _id: { $in: ids } })
                .select("jobSheetNo createdAt device.make device.model device.mobileStatus service rebillHistory spareItems rawSpareItems othersItems advanceItems")
                .lean()
            : [];
        const jobMap = new Map(jobs.map((j) => [String(j._id), j]));

        const num = (v) => Number(v || 0);
        const sumBy = (arr, f) => (arr || []).reduce((s, x) => s + f(x), 0);
        const moneyOf = (j) => {
            const sv = j.service || {};
            const rb = j.rebillHistory || [];
            const others = j.othersItems || sv.othersItems || [];
            const adv = j.advanceItems || sv.advanceItems || [];
            return {
                service: num(sv.serviceCharge) + sumBy(rb, (x) => num(x.serviceCharge)),
                income: num(sv.income) + sumBy(rb, (x) => num(x.income)),
                spare: num(sv.spareCharge),
                rawSpare: sumBy(j.rawSpareItems || sv.rawSpareItems, (x) => (x.isReturned ? 0 : num(x.amount))),
                balance: num(sv.balance),
                others: others.length ? sumBy(others, (x) => num(x.amount)) : num(sv.othersAmount),
                advance: adv.length ? sumBy(adv, (x) => num(x.amount)) : num(sv.advanceAmount),
            };
        };

        const blank = () => ({
            leads: 0, completed: 0, awaiting: 0, cancelled: 0, jobs: 0, delivered: 0, nrna: 0, notDelivered: 0,
            service: 0, income: 0, spare: 0, rawSpare: 0, balance: 0, others: 0, advance: 0,
        });
        const groups = new Map();
        const totals = blank();

        for (const e of entries) {
            const j = e.jobSheetId ? jobMap.get(String(e.jobSheetId)) : null;
            const delivery = j?.service?.deliveryDate || null;

            if ((fromD || toD) && dateType === "job" && !(j && inRange(j.createdAt))) continue;
            if ((fromD || toD) && dateType === "delivery" && !(j && inRange(delivery))) continue;

            if (sq) {
                const hay = `${e.jobSheetNo || ""} ${e.customer?.name || ""} ${e.customer?.contact || ""} ${e.serialNo || ""}`.toLowerCase();
                if (!hay.includes(sq)) continue;
            }

            const k = String(e.telecallerId);
            const g = groups.get(k) || { telecallerId: k, telecaller: e.telecallerName || "—", rows: [], totals: blank() };
            const m = j ? moneyOf(j) : null;
            const status = j?.device?.mobileStatus || "";

            const row = {
                entryId: String(e._id),
                serialNo: e.serialNo,
                entryStatus: e.status,
                jobId: j ? String(j._id) : "",
                jobSheetNo: j?.jobSheetNo || e.jobSheetNo || "",
                customer: e.customer?.name || "",
                contact: e.customer?.contact || "",
                device: [j?.device?.make || e.device?.make, j?.device?.model || e.device?.model].filter(Boolean).join(" "),
                status,
                leadCreatedAt: e.createdAt,
                receivedAt: j?.createdAt || null,
                deliveryDate: delivery,
                ...(m || { service: 0, income: 0, spare: 0, rawSpare: 0, balance: 0, others: 0, advance: 0 }),
            };
            g.rows.push(row);

            for (const t of [g.totals, totals]) {
                t.leads++;
                if (e.status === "completed") t.completed++;
                else if (e.status === "awaiting" || e.status === "taken" || e.status === "draft") t.awaiting++;
                else t.cancelled++;
                if (j) {
                    t.jobs++;
                    if (status === "Delivered") t.delivered++;
                    else if (status === "Delivered NR/NA") t.nrna++;
                    else t.notDelivered++;
                    for (const f of ["service", "income", "spare", "rawSpare", "balance", "others", "advance"]) t[f] += m[f];
                }
            }
            groups.set(k, g);
        }

        const list = [...groups.values()].sort((a, b) => b.totals.income - a.totals.income);
        res.json({ groups: list, totals, telecallers });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= JOB SHEET -> which telecaller lead (read-only) ================= */
router.get("/by-jobsheet/:jobSheetId", billingOnly, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.jobSheetId)) return res.status(400).json({ message: "Invalid id" });
        const e = await Entry.findOne({ jobSheetId: req.params.jobSheetId, ...storeScope.cond(req) })
            .select("serialNo telecallerName deliveryMode approxAmount courierName awb pod receivedByName createdAt")
            .lean();
        res.json(e || null);   // telecaller lead illaadha job sheet-ku null
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/* ================= BILLING: PENDING LEAD MATCH (New Job Sheet suggestion) ================= */
router.get("/match", billingOnly, async (req, res) => {
    try {
        const digits = String(req.query.contact || "").replace(/\D/g, "").slice(-10);
        const name = String(req.query.name || "").trim();
        const or = [];
        if (digits.length === 10) or.push({ "customer.contact": { $regex: digits + "$" } });
        if (name.length >= 3) {
            const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            or.push({ "customer.name": { $regex: "^" + safe + "$", $options: "i" } });
        }
        if (!or.length) return res.json({ items: [] });

        const visible = {
            $or: [
                { status: "awaiting", takenBy: null },
                { status: "taken", takenBy: req.user.userId },
            ],
        };
        const rows = await Entry.find({ ...storeScope.cond(req), $and: [visible, { $or: or }] })
            .select("serialNo customer device deliveryMode status receivedAt expectedDate approxAmount telecallerName")
            .sort({ createdAt: -1 })
            .limit(5)
            .lean();

        // courier: Received mark aana appuram dhaan take pannalaam
        const items = rows.map((e) => ({
            ...e,
            canTake: e.status === "taken" || e.deliveryMode === "walkin" || !!e.receivedAt,
        }));
        res.json({ items });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


/* ================= BILLING: ONE LEAD (Job Sheet prefill) ================= */
router.get("/:id", billingOnly, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
        const filter = { _id: req.params.id, ...storeScope.cond(req), status: "taken" };
        if (req.user.role === "user") filter.takenBy = req.user.userId;
        const e = await Entry.findOne(filter).lean();
        if (!e) return res.status(404).json({ message: "Lead is not available (already saved, released or taken by someone else)" });
        res.json(e);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});


module.exports = router;