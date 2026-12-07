const jwt = require("jsonwebtoken");
const User = require("../models/User");

// Relieved user-oda pazhaya token-um udane block aaganum -> DB-la active check.
// 20 sec cache (ovvoru request-kum DB hit aagaama irukka)
const cache = new Map();   // userId -> { ok, at }
const TTL = 20 * 1000;

const protect = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "No token, access denied" });
  }

  let decoded;
  try {
    decoded = jwt.verify(authHeader.split(" ")[1], process.env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ message: "Invalid token" });
  }

  try {
    const id = String(decoded.userId);
    const hit = cache.get(id);
    let ok;
    if (hit && Date.now() - hit.at < TTL) {
      ok = hit.ok;
    } else {
      const u = await User.findById(id).select("active").lean();
      ok = !!u && u.active !== false;
      cache.set(id, { ok, at: Date.now() });
    }
    if (!ok) return res.status(401).json({ message: "Account disabled. Contact admin." });

    req.user = decoded;
    next();
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

protect.forget = (id) => cache.delete(String(id));   // deactivate/reactivate aana udane call pannum

module.exports = protect;