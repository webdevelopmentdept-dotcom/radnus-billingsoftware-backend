const express = require("express");
const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const router = express.Router();

const JobSheet = require("../models/JobSheet");
const Feedback = require("../models/Feedback");
const upload = require("../middleware/upload");
const storeScope = require("../middleware/storeScope");
const TelecallerEntry = require("../models/TelecallerEntry");
const { allocateJobNumber, releaseJobNumber, peekNextNumber } = require("../utils/jobNumber");
const { engineerLimits } = require("../middleware/roleLimits");

const generateInvoicePDF = require("../utils/generateInvoicePDF");
const sendEmail = require("../utils/sendEmail");
const { sendJobStatusWhatsApp } = require("../utils/sendWhatsApp"); // ✅ WhatsApp

const {
  sendEstimateEmail,
  updateJobSheet,
  getJobSheetById,
  getUserReport,
} = require("../controllers/jobSheetController");


/* =====================================================
   WORKLOAD HELPER — simple 1 job = 1 point
===================================================== */
const getEngineerLoad = async (name) => {
  const count = await JobSheet.countDocuments({
    "service.engineer": name,
    "device.mobileStatus": { $nin: ["Delivered", "Delivered NR/NA", "Repaired"] },
    isInvoiced: { $ne: true },
  });
  return count;
};

router.use(storeScope);

router.use(engineerLimits);

// Name-a frontend kitta irundhu vaangaama, login token vechu DB-la irundhu edu
const actorName = async (req) => {
  const u = await require("../models/User").findById(req.user.userId).select("username name").lean();
  return u?.username || u?.name || "admin";
};
router.param("id", async (req, res, next, id) => {
  try {
    if (!require("mongoose").isValidObjectId(id)) return next();   // handler-e error kudukkum
    const job = await JobSheet.findById(id).select("storeId").lean();
    if (job && !storeScope.canAccess(req, job)) {
      return res.status(404).json({ message: "Job sheet not found ❌" });
    }
    next();
  } catch (err) {
    next(err);
  }
});

router.get("/user-report", getUserReport);

/* =====================================================
   WORKLOAD API
===================================================== */
router.get("/workload", async (req, res) => {
  try {
    const activeJobs = await JobSheet.find({
      "device.mobileStatus": { $nin: ["Delivered", "Delivered NR/NA", "Repaired"] },
      isInvoiced: { $ne: true },
    }).find(storeScope.cond(req)).select("service.engineer");   // Phase 2B scope

    const countMap = {};
    for (const job of activeJobs) {
      const eng = job.service?.engineer;
      if (eng) countMap[eng] = (countMap[eng] || 0) + 1;
    }

    res.json(Object.entries(countMap).map(([name, activeJobs]) => ({ name, activeJobs })));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/* =====================================================
   STALE JOBS API
===================================================== */
router.get("/stale", async (req, res) => {
  try {
    const days = parseInt(req.query.days || "3");

    const jobs = await JobSheet.find({
      "device.mobileStatus": { $nin: ["Delivered", "Delivered NR/NA", "Repaired", "Cancelled"] },
      "service.drawer": { $nin: ["Return"] },   // ✅ Return drawer exclude
      isCancelled: { $ne: true },               // ✅ Cancelled jobs exclude
      isInvoiced: { $ne: true }
    }).find(storeScope.cond(req)).select("jobSheetNo customer device service statusLogs repairSteps createdAt");   // Phase 2B scope
    const staleJobs = [];
    for (const job of jobs) {
      const dates = [new Date(job.createdAt)];
      if (job.statusLogs?.length > 0) {
        const last = job.statusLogs[job.statusLogs.length - 1];
        if (last.timestamp) dates.push(new Date(last.timestamp));
      }
      if (job.repairSteps?.length > 0) {
        job.repairSteps.forEach(s => { if (s.completedAt) dates.push(new Date(s.completedAt)); });
      }
      const lastActivity = new Date(Math.max(...dates));
      const diffDays = Math.floor((Date.now() - lastActivity.getTime()) / (1000 * 60 * 60 * 24));
      if (diffDays >= days) {
        staleJobs.push({
          _id: job._id, jobSheetNo: job.jobSheetNo,
          customerName: job.customer?.name || "-",
          contact: job.customer?.contact || "-",
          make: job.device?.make || "-", model: job.device?.model || "-",
          status: job.device?.mobileStatus || "-",
          engineer: job.service?.engineer || "-",
          assignedTo: job.service?.engineer || "-",
          lastActivity, staleDays: diffDays,
        });
      }
    }
    staleJobs.sort((a, b) => b.staleDays - a.staleDays);
    res.json(staleJobs);
  } catch (err) {
    console.error("STALE ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});

/* =====================================================
   FILTER JOBSHEETS
===================================================== */
router.get("/filter", async (req, res) => {
  try {
    const { status, fromDate, toDate, q, engineer, dealer } = req.query;
    let query = {};

    if (q) {
      const trimmed = q.trim();

      // Job Sheet No — exact match (234 → JS-234, or JS-234 directly)
      const isJobNo = /^\d{1,5}$/.test(trimmed) || /^[A-Za-z][A-Za-z0-9]{1,7}-\d+$/.test(trimmed);   // Phase 3: JS-1219 / PDY01-0001 / 1219
      if (isJobNo) {
        const normalized = /-/.test(trimmed)
          ? trimmed.toUpperCase()
          : `JS-${trimmed.padStart(3, "0")}`;
        // full number -> exact; number mattum (1219) -> ethu store-aanaalum andha number (scope-kulla)
        query.jobSheetNo = /-/.test(trimmed) ? normalized : { $regex: `^[A-Z0-9]+-0*${Number(trimmed)}$` };
      }
      // IMEI — exact 15 digit match
      else if (/^\d{15}$/.test(trimmed)) {
        query["device.imei"] = trimmed;
      }
      // Contact — exact 10 digit match
      else if (/^\d{10}$/.test(trimmed)) {
        query["customer.contact"] = trimmed;
      }
      // Name — partial match
      else {
        query["customer.name"] = { $regex: escapeRegex(trimmed), $options: "i" };
      }
    }
    if (status) query["device.mobileStatus"] = status;
    if (dealer) query["service.dealer"] = { $regex: escapeRegex(dealer), $options: "i" };

    if (engineer) {
      const engRegex = { $regex: escapeRegex(engineer.trim()), $options: "i" };
      if (query.$or) {
        const textOr = query.$or;
        delete query.$or;
        query.$and = [
          { $or: textOr },
          { "service.engineer": engRegex }
        ];
      } else {
        query["service.engineer"] = engRegex;
      }
    }

    // ✅ FIX — Date filter ஒரு field மேல மட்டும் apply ஆகும்: createdAt.
    if (fromDate || toDate) {
      const start = fromDate ? new Date(fromDate) : null;
      if (start) start.setHours(0, 0, 0, 0);
      const end = toDate ? new Date(toDate) : new Date();
      end.setHours(23, 59, 59, 999);

      const createdAtCond = { $lte: end };
      if (start) createdAtCond.$gte = start;

      if (query.$and) {
        query.$and.push({ createdAt: createdAtCond });
      } else if (query.$or) {
        query.$and = [{ $or: query.$or }, { createdAt: createdAtCond }];
        delete query.$or;
      } else {
        query.createdAt = createdAtCond;
      }
    }

    const data = await JobSheet.find(storeScope.and(req, query)).sort({ createdAt: -1 });   // Phase 2B scope

    // Opt-in (?withFeedback=1), All Report ku mattum overall feedback rating
    if (req.query.withFeedback === "1") {
      const fbs = await Feedback.find({
        jobSheet: { $in: data.map((j) => j._id) },
        state: "done",
        rating: { $gt: 0 },
      }).select("jobSheet rating").sort({ collectedAt: 1 }).lean();

      // oldest → latest sort, so latest rating Map la overwrite aagum
      const ratingOf = new Map(fbs.map((f) => [String(f.jobSheet), f.rating]));
      return res.json(
        data.map((j) => ({ ...j.toObject(), feedbackRating: ratingOf.get(String(j._id)) ?? null }))
      );
    }

    res.json(data);
  } catch (err) {
    console.error("FILTER ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});

/* =====================================================
   NEXT JOB NUMBER
===================================================== */
// router.get("/next-number", async (req, res) => {
//   try {
//     const allJobs = await JobSheet.find().select("jobSheetNo");
//     if (!allJobs.length) return res.json({ next: "JS-001" });
//     const numbers = allJobs.map(job => {
//       const num = parseInt(String(job.jobSheetNo).replace(/\D/g, ""));
//       return isNaN(num) ? 0 : num;
//     });
//     return res.json({ next: `JS-${String(Math.max(...numbers) + 1).padStart(3, "0")}` });
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

router.get("/next-number", async (req, res) => {
  try {
    // Phase 3: store-wise preview (counter-a increase pannaadhu; real number save-la dhaan)
    const peek = await peekNextNumber(req);
    if (peek) return res.json({ next: peek });

    // legacy fallback (store seed illa) — pazhaya vazhi
    const allJobs = await JobSheet.find().select("jobSheetNo");
    if (!allJobs.length) return res.json({ next: "JS-001" });
    const numbers = allJobs.map(job => {
      const num = parseInt(String(job.jobSheetNo).replace(/\D/g, ""));
      return isNaN(num) ? 0 : num;
    });
    return res.json({ next: `JS-${String(Math.max(...numbers) + 1).padStart(3, "0")}` });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/* =====================================================
   CREATE NEW JOB SHEET
===================================================== */
router.post("/", upload.single("idProofImage"), async (req, res) => {
  let alloc = null;
  try {
    const {
      jobSheetNo: clientJobNo, customer, device, physicalCondition,
      accessories, advanceItems, visualIssues, service,
      spareItems, rawSpareItems, idProofType, createdBy   // ✅ rawSpareItems added
    } = req.body;

    // advanceItems comes as its own FormData field from the frontend, but the
    // schema expects it nested inside "service". Merge it in here, otherwise it
    // silently gets dropped and Advance Report shows nothing.

    // Telecaller lead-oda save na: lock check munnaadiye (job number allocate aagaadhu)
    let leadEntry = null;
    if (req.body.entryId) {
      leadEntry = await TelecallerEntry.findOne({
        _id: req.body.entryId, status: "taken", takenBy: req.user.userId, ...storeScope.cond(req),
      });
      if (!leadEntry) {
        return res.status(409).json({ message: "This telecaller lead is no longer assigned to you. Take it again from Telecaller Leads." });
      }
    }
    
    // Phase 3: number server-la atomic-a edukkum (client number-a nambaadhu). null = legacy -> pazhaya vazhi
    alloc = await allocateJobNumber(req);
    const jobSheetNo = alloc ? alloc.jobSheetNo : clientJobNo;

    const parsedService = JSON.parse(service || "{}");
    parsedService.advanceItems = JSON.parse(advanceItems || "[]");

    // ✅ FIX — seed revenueEntries at creation too, mirroring updateJobSheet's rebuild.
    const initService = Number(parsedService.serviceCharge || 0);
    const initIncome = Number(parsedService.income || 0);
    if (initService > 0 || initIncome > 0) {
      const entryDate = parsedService.incomeDate
        ? new Date(`${parsedService.incomeDate}T00:00:00`)
        : new Date();
      parsedService.revenueEntries = [{
        date: entryDate,
        service: initService,
        spare: 0,
        income: initIncome,
        others: 0,
      }];
    }

    const newJob = new JobSheet({
      jobSheetNo,
      customer: JSON.parse(customer || "{}"),
      device: JSON.parse(device || "{}"),
      physicalCondition: JSON.parse(physicalCondition || "[]"),
      accessories: JSON.parse(accessories || "[]"),
      visualIssues: JSON.parse(visualIssues || "[]"),
      service: parsedService,
      spareItems: JSON.parse(spareItems || "[]"),
      rawSpareItems: JSON.parse(rawSpareItems || "[]"),   // ✅ FIX — now actually saved
      storeId: storeScope.stampId(req),
      idProofType,
      engineerStatus: ({ Received: "Received", Pending: "Repairing", Repaired: "Ready" })[JSON.parse(device || "{}").mobileStatus] || "Received",
      createdBy: JSON.parse(createdBy || "{}"),
    });

    if (req.file) {
      newJob.idProofImage = {
        url: req.file.path || req.file.location,
        public_id: req.file.filename || req.file.public_id,
      };
    }

    await newJob.save();

    // Real job sheet save aanadhum telecaller lead COMPLETED (telecaller count idha vachi dhaan)
    if (leadEntry) {
      try {
        await TelecallerEntry.updateOne(
          { _id: leadEntry._id, status: "taken", takenBy: req.user.userId },
          { $set: { status: "completed", jobSheetId: newJob._id, jobSheetNo: newJob.jobSheetNo, completedAt: new Date() } }
        );
      } catch (linkErr) {
        console.error("LEAD COMPLETE LINK ERROR:", linkErr);   // job already saved, so response fail aagaadhu
      }
    }

    

    // ✅ WhatsApp status message on initial save (e.g. Device Status = "Received").
    // Fire-and-forget: doesn't block the response, doesn't fail the save if WhatsApp errors.
    if (newJob.customer?.contact && newJob.device?.mobileStatus) {
      sendJobStatusWhatsApp(
        newJob.customer.contact,
        newJob.customer.name,
        newJob.jobSheetNo,
        newJob.device.mobileStatus
      );
    }

    res.json({ message: "Job Sheet Saved ✅", job: newJob });
  } catch (err) {
        console.error("CREATE JOBSHEET ERROR:", err);
    try { await releaseJobNumber(alloc); } catch (_) { }   // Phase 3: save fail -> number thirumba
    res.status(500).json({ message: err.message });
  }
});

/* =====================================================
   MANUAL SEND WHATSAPP — triggered by the "Send WhatsApp" button on the
===================================================== */
router.post("/:id/send-whatsapp", async (req, res) => {
  try {
    const job = await JobSheet.findById(req.params.id);
    if (!job) return res.status(404).json({ message: "Job not found" });

    if (!job.customer?.contact) {
      return res.status(400).json({ message: "Customer contact number not available" });
    }

    const status = job.device?.mobileStatus;
    if (!status) {
      return res.status(400).json({ message: "Device Status not set on this job sheet" });
    }

    const sent = await sendJobStatusWhatsApp(
      job.customer.contact,
      job.customer.name,
      job.jobSheetNo,
      status
    );

    if (sent) {
      res.json({ message: `WhatsApp sent ✅ (status: ${status})` });
    } else {
      // sendJobStatusWhatsApp returns false for unmapped statuses (e.g. "Cancelled")
      // or invalid contact numbers — not a server error, just nothing to send.
      res.status(400).json({ message: `No WhatsApp message is configured for status "${status}", or the contact number is invalid` });
    }
  } catch (err) {
    console.error("SEND WHATSAPP ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});
/* =====================================================
   REBILL — Reopen an invoiced job for re-repair
===================================================== */
router.put("/:id/rebill", async (req, res) => {
  try {
    const rebilledBy = await actorName(req);
    const job = await JobSheet.findById(req.params.id);
    if (!job) return res.status(404).json({ message: "Job not found" });
    if (!job.isInvoiced) return res.status(400).json({ message: "Job is not invoiced yet" });

    const currentIncome = Number(job.service?.income || 0);
    const currentService = Number(job.service?.serviceCharge || 0);
    const currentSpare = Number(job.service?.spareCharge || 0);
    const currentOthers = Number(job.service?.othersAmount || 0);
    const currentAdvance = Number(job.service?.advanceAmount || 0);
    const currentBalance = Number(job.service?.balance || 0);
    const currentBalanceDate = job.service?.balanceDate || null;
    const currentPaymentMode = job.service?.paymentMode || "";
    const currentRemarks = job.service?.remarks || "";
    const currentStatus = job.device?.mobileStatus || "";

    // ✅ Captured for the record only — these are assignment/schedule fields,
    // not billing fields, so they are NOT reset below.
    const currentEngineer = job.service?.engineer || "";
    const currentDrawer = job.service?.drawer || "";
    const currentDealer = job.service?.dealer || "";
    const currentServiceRep = job.service?.serviceRep || "";
    const currentRepairDate = job.service?.repairDate || null;
    const currentDeliveryDate = job.service?.deliveryDate || null;

    // ✅ spareItems / othersItems / rawSpareItems arrays themselves are untouched
    // by rebill (stay cumulative — full history across every cycle), so each
    // charge should always equal the sum of its own items array, never hard-reset.
    const spareTotal = (job.spareItems || []).reduce((s, it) => s + Number(it.amount || 0), 0);
    const othersTotal = (job.service?.othersItems || []).reduce((s, it) => s + Number(it.amount || 0), 0);
    // ✅ NEW — Raw Spare total, same cumulative pattern as spareItems/othersItems
    const rawSpareTotal = (job.rawSpareItems || []).reduce((s, it) => s + Number(it.amount || 0), 0);

    const beforeRebillSnapshot = {
      rebilledAt: new Date(),
      rebilledBy: rebilledBy || "admin",
      income: currentIncome,
      incomeDate: job.service?.incomeDate || null,
      balance: currentBalance,          // ✅ NEW — captured
      balanceDate: currentBalanceDate,      // ✅ NEW — captured
      serviceCharge: currentService,
      spareCharge: currentSpare,
      rawSpareCharge: rawSpareTotal,          // ✅ NEW — captured
      othersAmount: currentOthers,
      advanceAmount: currentAdvance,
      paymentMode: currentPaymentMode,      // ✅ NEW — captured
      engineer: currentEngineer,         // ✅ NEW — captured (not reset)
      drawer: currentDrawer,           // ✅ NEW — captured (not reset)
      dealer: currentDealer,           // ✅ NEW — captured (not reset)
      serviceRep: currentServiceRep,       // ✅ NEW — captured (not reset)
      repairDate: currentRepairDate,       // ✅ NEW — captured (not reset)
      deliveryDate: currentDeliveryDate,     // ✅ NEW — captured (not reset)
      remarks: currentRemarks,
      status: currentStatus,
    };

    await JobSheet.findByIdAndUpdate(req.params.id, {
      $set: {
        isInvoiced: false,
        rebillPending: true,
        "device.mobileStatus": "Received",
        engineerStatus: "Received",
        "service.serviceCharge": 0,
        "service.spareCharge": spareTotal,
        "service.spareBaseline": currentSpare,
        "service.rawSpareBaseline": rawSpareTotal,   // ✅ NEW — Raw Spare now shows empty this cycle
        "service.advanceBaseline": currentAdvance,
        "service.othersBaseline": currentOthers,
        "service.income": 0,
        "service.incomeDate": null,
        "service.balance": 0,                        // ✅ FIX — was never reset before
        "service.balanceDate": null,                 // ✅ FIX — was never reset before
        "service.paymentMode": "",                    // ✅ FIX — was never reset before
        "service.othersAmount": othersTotal,
        "service.remarks": "",
        // engineer / drawer / dealer / serviceRep / repairDate / deliveryDate are
        // deliberately absent here — not reset, per the note above.
      },
      $push: {
        statusLogs: {
          status: "Received",
          updatedBy: rebilledBy || "admin",
          timestamp: new Date(),
          note: "Rebill opened",
        },
        rebillHistory: beforeRebillSnapshot,   // ✅ full before-rebill snapshot
      },
    });

    const updated = await JobSheet.findById(req.params.id);

    // ✅ rebill resets status back to "Received", customer should know their
    // device is back in the shop for another round of repair.
    if (updated.customer?.contact) {
      sendJobStatusWhatsApp(
        updated.customer.contact,
        updated.customer.name,
        updated.jobSheetNo,
        "Received"
      );
    }

    res.json(updated);
  } catch (err) {
    console.error("REBILL ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});

/* =====================================================
   MANUAL JOB SHEET INSERT (specific number)
===================================================== */
router.post('/manual-insert', async (req, res) => {
  try {
    const {
      jobSheetNo, customerName, contact, make, model,
      issue, engineer, serviceRep, serviceCharge,
      repairDate, deliveryDate, rawSpareItems
    } = req.body;

    // Already exists check
    const existing = await JobSheet.findOne({ jobSheetNo });
    if (existing) {
      return res.status(400).json({ message: `${jobSheetNo} already exists` });
    }

    const newJob = new JobSheet({
      jobSheetNo,
      customer: { name: customerName, contact },
      device: { make, model },
      visualIssues: issue ? [issue] : [],
      storeId: storeScope.stampId(req),
      service: {
        engineer, serviceRep,
        serviceCharge: Number(serviceCharge || 0),
        repairDate, deliveryDate,
      },
      rawSpareItems: JSON.parse(rawSpareItems || "[]"),
    });
    await newJob.save();
    res.json({ message: 'Inserted ✅', job: newJob });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Insert failed', error: err.message });
  }
});

/* =====================================================
   STATUS UPDATE
===================================================== */
router.patch("/:id/status", async (req, res) => {
  try {
    const { status } = req.body; const updatedBy = await actorName(req);
    const job = await JobSheet.findByIdAndUpdate(
      req.params.id,
      { engineerStatus: status, $push: { statusLogs: { status, updatedBy, timestamp: new Date() } } },
      { new: true }
    );

    res.json(job);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});
/* =====================================================
   REPAIR STEPS
===================================================== */
router.post("/:id/steps", async (req, res) => {
  try {
    const { step, note, completedBy } = req.body;
    const job = await JobSheet.findByIdAndUpdate(
      req.params.id,
      { $push: { repairSteps: { step, note, done: false, completedBy, completedAt: null } } },
      { new: true }
    );
    res.json(job);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.patch("/:id/steps/:stepId", async (req, res) => {
  try {
    const { done, completedBy } = req.body;
    const job = await JobSheet.findOneAndUpdate(
      { _id: req.params.id, "repairSteps._id": req.params.stepId },
      { $set: { "repairSteps.$.done": done, "repairSteps.$.completedBy": completedBy, "repairSteps.$.completedAt": done ? new Date() : null } },
      { new: true }
    );
    res.json(job);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

router.delete("/:id/steps/:stepId", async (req, res) => {
  try {
    const job = await JobSheet.findByIdAndUpdate(
      req.params.id,
      { $pull: { repairSteps: { _id: req.params.stepId } } },
      { new: true }
    );
    res.json(job);
  } catch (err) { res.status(500).json({ message: err.message }); }
});


/* =====================================================
   EMAIL
===================================================== */
router.post("/send-invoice/:id", async (req, res) => {
  try {
    const job = await JobSheet.findById(req.params.id);
    if (!job) return res.status(404).json({ message: "Job not found" });
    if (!job.customer?.email) return res.status(400).json({ message: "Customer email not available" });
    const pdfBuffer = await generateInvoicePDF(job);
    const total = Number(job.service?.serviceCharge || 0) + Number(job.service?.spareCharge || 0);
    await sendEmail(
      job.customer.email, `Invoice - ${job.jobSheetNo}`,
      `Dear ${job.customer.name},\n\nYour device service has been completed.\n\nInvoice No: ${job.jobSheetNo}\nTotal Amount: ₹${total}\n\nThank you for choosing Radnus Communication.`,
      pdfBuffer, `Invoice-${job.jobSheetNo}.pdf`
    );
    res.json({ message: "Invoice sent successfully ✅" });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

/* =====================================================
   SALESREP REPORT
===================================================== */
router.get("/salesrep-report", async (req, res) => {
  try {
    const { salesRep, fromDate, toDate } = req.query;
    const query = {};

    if (salesRep) {
      query["service.serviceRep"] = { $regex: escapeRegex(salesRep.trim()), $options: "i" };
    }

    if (fromDate || toDate) {
      query.createdAt = {};
      if (fromDate) {
        const start = new Date(fromDate);
        start.setHours(0, 0, 0, 0);
        query.createdAt.$gte = start;
      }
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    const jobs = await JobSheet.find(storeScope.and(req, query)).sort({ createdAt: -1 });

    // Opt-in (?withFeedback=1), overall feedback rating
    let ratingOf = null;
    if (req.query.withFeedback === "1") {
      const fbs = await Feedback.find({
        jobSheet: { $in: jobs.map((j) => j._id) },
        state: "done",
        rating: { $gt: 0 },
      }).select("jobSheet rating").sort({ collectedAt: 1 }).lean();
      ratingOf = new Map(fbs.map((f) => [String(f.jobSheet), f.rating]));   // latest rating wins
    }

    const grouped = {};
    for (const job of jobs) {
      const rep = job.service?.serviceRep?.trim() || "Unassigned";
      if (!grouped[rep]) grouped[rep] = [];
      grouped[rep].push(
        ratingOf ? { ...job.toObject(), feedbackRating: ratingOf.get(String(job._id)) ?? null } : job
      );
    }

    res.json(grouped);
  } catch (err) {
    console.error("SALESREP REPORT ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});

router.post("/send-estimate/:id", sendEstimateEmail);

/* =====================================================
   INVOICE LOCK
===================================================== */
router.put("/:id/invoice", async (req, res) => {
  try {
    const job = await JobSheet.findById(req.params.id);
    if (!job) return res.status(404).json({ message: "Job not found" });

    const currentStatus = job.device?.mobileStatus;
    const finalStatus =
      currentStatus === "Delivered NR/NA" ? "Delivered NR/NA" : "Delivered";

    const updated = await JobSheet.findByIdAndUpdate(
      req.params.id,
      {
        isInvoiced: true,
        rebillPending: false,   // ✅ FIX — invoice பண்றது rebill cycle-ஐ முடிச்சிடும்.
        // Update click பண்ணாம நேரடியா Invoice பண்ணினாலும்
        // "Save Rebill" label அடுத்த தடவை தப்பா காட்டாம இருக்க.
        "device.mobileStatus": finalStatus,
      },
      { new: true }
    );

    // ✅ Invoice button moves status to "Delivered" (or leaves "Delivered NR/NA"),
    // which the customer should be notified about. "Delivered NR/NA" isn't in the
    // STATUS_MESSAGES map, so sendJobStatusWhatsApp silently skips it — only a genuine
    // "Delivered" triggers a message here.
    if (updated?.customer?.contact) {
      sendJobStatusWhatsApp(
        updated.customer.contact,
        updated.customer.name,
        updated.jobSheetNo,
        finalStatus
      );
    }

    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: "Error locking invoice" });
  }
});

/* =====================================================
   SPARES
===================================================== */
router.put("/:id/spares", async (req, res) => {
  try {
    const { spareItems } = req.body;
    const total = spareItems.reduce((sum, item) => sum + item.amount, 0);
    const updated = await JobSheet.findByIdAndUpdate(
      req.params.id,
      { spareItems, "service.spareCharge": total },
      { new: true }
    );
    res.json(updated);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* =====================================================
   CUSTOMER AUTOCOMPLETE
===================================================== */
router.get("/customers/search", async (req, res) => {
  try {
    const { q, type } = req.query;
    if (!q || q.trim().length < 1) return res.json([]);

    const searchRegex = new RegExp("^" + escapeRegex(q.trim()), "i");

    let matchQuery = {};
    if (type === "contact") {
      matchQuery = { "customer.contact": searchRegex };
    } else {
      matchQuery = { "customer.name": searchRegex };
    }

    const customers = await JobSheet.aggregate([
      { $match: storeScope.and(req, matchQuery) },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: { name: "$customer.name", contact: "$customer.contact" },
          name: { $first: "$customer.name" },
          contact: { $first: "$customer.contact" },
          altContact: { $first: "$customer.altContact" },
          address: { $first: "$customer.address" },
          email: { $first: "$customer.email" },
          instaValues: { $push: "$service.instaFollowers" },
          googleValues: { $push: "$service.googleReview" },
          lastJobDate: { $first: "$createdAt" }
        }
      },
      {
        $addFields: {
          instaFollowers: {
            $cond: [
              { $or: [{ $in: ["Already Done", "$instaValues"] }, { $in: ["Yes", "$instaValues"] }] },
              "Already Done", ""
            ]
          },
          googleReview: {
            $cond: [
              { $or: [{ $in: ["Already Done", "$googleValues"] }, { $in: ["Yes", "$googleValues"] }] },
              "Already Done", ""
            ]
          }
        }
      },
      { $sort: { name: 1 } },
      { $limit: 15 }
    ]);

    res.json(customers);
  } catch (err) {
    console.error("CUSTOMER SEARCH ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});

/* =====================================================
   CANCEL JOBSHEET
===================================================== */
router.put("/:id/cancel", async (req, res) => {
  try {
    const { cancelRemarks } = req.body; const cancelledBy = await actorName(req);

    if (!cancelRemarks || !cancelRemarks.trim()) {
      return res.status(400).json({ message: "Cancel remarks is required" });
    }

    const job = await JobSheet.findById(req.params.id);
    if (!job) return res.status(404).json({ message: "Job not found" });

    if (job.isCancelled) {
      return res.status(400).json({ message: "Job is already cancelled" });
    }

    const updated = await JobSheet.findByIdAndUpdate(
      req.params.id,
      {
        isCancelled: true,
        cancelRemarks: cancelRemarks.trim(),
        cancelledBy: cancelledBy || "admin",
        cancelledAt: new Date(),
        "device.mobileStatus": "Cancelled",
        $push: {
          statusLogs: {
            status: "Cancelled",
            updatedBy: cancelledBy || "admin",
            timestamp: new Date(),
            note: cancelRemarks.trim(),
          },
        },
      },
      { new: true }
    );



    res.json(updated);
  } catch (err) {
    console.error("CANCEL ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});
router.patch("/:id/transfer", async (req, res) => {
  try {
    const { from, to, note } = req.body;

    if (!to || !to.trim()) {
      return res.status(400).json({ message: "Target (to) is required" });
    }

    const job = await JobSheet.findById(req.params.id);
    if (!job) return res.status(404).json({ message: "Job not found" });

    const isReception = to === "Reception";

    const updated = await JobSheet.findByIdAndUpdate(
      req.params.id,
      {
        $set: { "service.engineer": isReception ? "" : to },
        $push: {
          transferLog: {
            from: from || "",
            to,
            note: note || "",
            transferredAt: new Date(),
          },
          statusLogs: {
            status: job.device?.mobileStatus || "Received",
            updatedBy: from || "admin",
            timestamp: new Date(),
            note: isReception
              ? `Transferred back to Reception${note ? `: ${note}` : ""}`
              : `Transferred to ${to}${note ? `: ${note}` : ""}`,
          },
        },
      },
      { new: true }
    );

    res.json(updated);
  } catch (err) {
    console.error("TRANSFER ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});

router.get("/:id", getJobSheetById);


router.put("/:id", upload.single("idProofImage"), updateJobSheet);

module.exports = router;