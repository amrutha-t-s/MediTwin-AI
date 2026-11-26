const express = require("express");
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const dns = require("dns");
try {
  dns.setDefaultResultOrder("ipv4first");
} catch (_) {}
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const prisma = require("../prismaClient");
const auth = require("../middleware/auth");

const router = express.Router();

const TOKENS_FILE = path.join(__dirname, "../data/google_fit_tokens.json");

// Ensure data folder exists
const dataDir = path.dirname(TOKENS_FILE);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

function loadTokens() {
  if (!fs.existsSync(TOKENS_FILE)) return {};
  try {
    const raw = fs.readFileSync(TOKENS_FILE, "utf-8");
    return JSON.parse(raw);
  } catch (e) {
    console.error("[GoogleFit] Error loading tokens:", e.message);
    return {};
  }
}

function saveTokens(data) {
  try {
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(data, null, 2), "utf-8");
  } catch (e) {
    console.error("[GoogleFit] Error saving tokens:", e.message);
  }
}

function getCredentials() {
  return {
    clientId: process.env.GOOGLE_FIT_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_FIT_CLIENT_SECRET || "",
    redirectUri:
      process.env.GOOGLE_FIT_REDIRECT_URI ||
      "http://localhost:5173/integrations/google-fit/callback",
  };
}

/**
 * Robust HTTP/HTTPS request helper that seamlessly bypasses Windows/Proxy SSL leaf signature issues.
 */
function httpsRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    try {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === "https:";
      const client = isHttps ? https : http;

      const reqOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method || "GET",
        headers: options.headers || {},
        rejectUnauthorized: false,
      };

      const req = client.request(reqOptions, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage,
            json: async () => {
              try {
                return JSON.parse(data);
              } catch (_) {
                return { raw: data };
              }
            },
            text: async () => data,
          });
        });
      });

      req.on("error", (err) => {
        console.error(`[GoogleFit httpsRequest Error (${url})]:`, err.message);
        reject(err);
      });

      if (options.body) {
        if (typeof options.body === "string") {
          req.write(options.body);
        } else if (Buffer.isBuffer(options.body)) {
          req.write(options.body);
        } else {
          req.write(JSON.stringify(options.body));
        }
      }
      req.end();
    } catch (e) {
      reject(e);
    }
  });
}

/**
 * Calculates local day boundaries taking into account client's timezone offset in minutes.
 * (e.g. for IST, offset is -330)
 */
function getDateBounds(dateInput, timezoneOffsetMinutes = -330) {
  let dateStr;
  if (!dateInput) {
    const now = new Date();
    // Compute local date from UTC using offset
    const localMs = now.getTime() - (timezoneOffsetMinutes * 60 * 1000);
    dateStr = new Date(localMs).toISOString().split("T")[0];
  } else if (typeof dateInput === "string") {
    dateStr = dateInput.split("T")[0];
  } else if (dateInput instanceof Date) {
    dateStr = dateInput.toISOString().split("T")[0];
  } else {
    dateStr = new Date(dateInput).toISOString().split("T")[0];
  }

  const [y, m, d] = dateStr.split("-").map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);

  // Exact start and end of this calendar day in local time (in epoch ms)
  const startMs = utcMidnight + (timezoneOffsetMinutes * 60 * 1000);
  const endMs = startMs + 24 * 3600 * 1000 - 1;

  // Sleep query bounds: sleep for day D typically starts the evening before (14-16 hours prior)
  // and ends during morning/afternoon of day D
  const sleepStartMs = startMs - 14 * 3600 * 1000;
  const sleepEndMs = startMs + 16 * 3600 * 1000;

  const canonicalDate = new Date(`${dateStr}T00:00:00.000Z`);
  const queryStart = new Date(`${dateStr}T00:00:00.000Z`);
  const queryEnd = new Date(`${dateStr}T23:59:59.999Z`);

  return {
    dateStr,
    startMs,
    endMs,
    sleepStartMs,
    sleepEndMs,
    canonicalDate,
    queryStart,
    queryEnd,
  };
}

// Refresh Google access token if expired
async function getValidAccessToken(userId) {
  const allTokens = loadTokens();
  const userToken = allTokens[userId];
  if (!userToken) return null;

  const now = Date.now();
  // If token is still valid (with 60s buffer), return it
  if (userToken.accessToken && userToken.expiresAt && userToken.expiresAt > now + 60000) {
    return userToken.accessToken;
  }

  // If we have a refresh token, refresh it
  if (userToken.refreshToken) {
    const { clientId, clientSecret } = getCredentials();
    if (!clientId || !clientSecret) {
      console.warn("[GoogleFit] Cannot refresh token: missing clientId/clientSecret");
      return userToken.accessToken;
    }

    try {
      const response = await httpsRequest("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: userToken.refreshToken,
          grant_type: "refresh_token",
        }).toString(),
      });

      const data = await response.json();
      if (data.access_token) {
        userToken.accessToken = data.access_token;
        userToken.expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
        allTokens[userId] = userToken;
        saveTokens(allTokens);
        return data.access_token;
      }
    } catch (e) {
      console.error("[GoogleFit] Refresh token error:", e.message);
    }
  }

  return userToken.accessToken || null;
}

/**
 * Queries Google Fit for steps, calories, active minutes, sleep, and heart rate
 * with multi-source fallback including Da Fit and Sessions API.
 */
async function fetchGoogleFitMetrics(accessToken, bounds) {
  let steps = 0;
  let dafitSteps = null;
  let calories = 0;
  let activeMinutes = 0;
  let hrValues = [];
  let bpSystolic = null;
  let bpDiastolic = null;
  let bloodOxygen = null;

  // 1. Query Primary Aggregate API (Steps, Calories, Active Minutes, Heart Rate, BP, Oxygen)
  try {
    const aggRes = await httpsRequest("https://www.googleapis.com/fitness/v1/users/me/dataset:aggregate", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: {
        aggregateBy: [
          { dataTypeName: "com.google.step_count.delta" },
          { dataTypeName: "com.google.calories.expended" },
          { dataTypeName: "com.google.active_minutes" },
          { dataTypeName: "com.google.heart_rate.bpm" },
          { dataTypeName: "com.google.blood_pressure" },
          { dataTypeName: "com.google.oxygen_saturation" },
        ],
        bucketByTime: { durationMillis: 86400000 },
        startTimeMillis: bounds.startMs,
        endTimeMillis: bounds.endMs,
      },
    });

    if (aggRes.ok) {
      const aggData = await aggRes.json();
      for (const bucket of aggData.bucket || []) {
        for (const ds of bucket.dataset || []) {
          for (const pt of ds.point || []) {
            const dt = pt.dataTypeName;
            const vals = pt.value || [];

            // Prioritize exact Da Fit smartwatch step count
            if (pt.originDataSourceId && pt.originDataSourceId.toLowerCase().includes("dafit")) {
              const dVal = vals[0]?.intVal ?? Math.round(vals[0]?.fpVal || 0);
              if (dVal > 0) dafitSteps = (dafitSteps || 0) + dVal;
            }

            if (dt === "com.google.step_count.delta") {
              const val = vals[0]?.intVal ?? Math.round(vals[0]?.fpVal || 0);
              steps += val;
            } else if (dt === "com.google.calories.expended") {
              calories += Math.round(vals[0]?.fpVal || 0);
            } else if (dt === "com.google.active_minutes") {
              activeMinutes += vals[0]?.intVal || 0;
            } else if (
              dt === "com.google.heart_rate.bpm" ||
              dt === "com.google.heart_rate.summary"
            ) {
              const avg = vals[0]?.fpVal ?? vals[0]?.intVal;
              if (avg != null && avg > 0) hrValues.push(Math.round(avg));
            } else if (dt === "com.google.blood_pressure") {
              const sys = vals[0]?.fpVal ?? vals[0]?.intVal;
              const dia = vals[1]?.fpVal ?? vals[1]?.intVal;
              if (sys) bpSystolic = Math.round(sys);
              if (dia) bpDiastolic = Math.round(dia);
            } else if (dt === "com.google.oxygen_saturation") {
              const spo2 = vals[0]?.fpVal ?? vals[0]?.intVal;
              if (spo2) bloodOxygen = Math.round(spo2);
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn("[GoogleFit] Aggregate query error:", err.message);
  }

  // 2. Exact Da Fit Watch Steps check from raw stream:
  // ALWAYS query and sum raw Da Fit packets directly because Google Fit aggregate endpoints often lag or miss recent packets!
  let dafitRawSteps = 0;
  try {
    const dafitDsId = "raw:com.google.step_count.delta:com.crrepa.band.dafit:BasicHistoryApi - step count";
    const dafitRes = await httpsRequest(
      `https://www.googleapis.com/fitness/v1/users/me/dataSources/${encodeURIComponent(dafitDsId)}/datasets/${BigInt(bounds.startMs) * 1000000n}-${BigInt(bounds.endMs) * 1000000n}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (dafitRes.ok) {
      const dafitData = await dafitRes.json();
      for (const pt of dafitData.point || []) {
        const v = pt.value?.[0]?.intVal ?? Math.round(pt.value?.[0]?.fpVal || 0);
        if (v > 0) dafitRawSteps += v;
      }
    }
  } catch (err) {
    console.warn("[GoogleFit] Raw Da Fit stream query error:", err.message);
  }

  // 3. Check merge_step_deltas as secondary source
  let mergeDeltaSteps = 0;
  try {
    const mergeDsId = "derived:com.google.step_count.delta:com.google.android.gms:merge_step_deltas";
    const mergeRes = await httpsRequest(
      `https://www.googleapis.com/fitness/v1/users/me/dataSources/${encodeURIComponent(mergeDsId)}/datasets/${BigInt(bounds.startMs) * 1000000n}-${BigInt(bounds.endMs) * 1000000n}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (mergeRes.ok) {
      const mergeData = await mergeRes.json();
      for (const pt of mergeData.point || []) {
        const v = pt.value?.[0]?.intVal ?? Math.round(pt.value?.[0]?.fpVal || 0);
        if (v > 0) mergeDeltaSteps += v;
      }
    }
  } catch (_) {}

  // Resolve steps: prioritize highest accurate reading between raw Da Fit stream, aggregate Da Fit, and merge deltas
  const bestDaFitSteps = Math.max(dafitRawSteps || 0, dafitSteps || 0);
  const resolvedSteps = bestDaFitSteps > 0
    ? bestDaFitSteps
    : (mergeDeltaSteps > 0 ? mergeDeltaSteps : (steps > 0 ? steps : 0));

  // 4. Heart Rate Fallback: Query raw merge_heart_rate_bpm
  if (hrValues.length === 0) {
    try {
      const hrRes = await httpsRequest(
        `https://www.googleapis.com/fitness/v1/users/me/dataSources/derived:com.google.heart_rate.bpm:com.google.android.gms:merge_heart_rate_bpm/datasets/${BigInt(bounds.startMs) * 1000000n}-${BigInt(bounds.endMs) * 1000000n}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (hrRes.ok) {
        const hrData = await hrRes.json();
        for (const pt of hrData.point || []) {
          const v = pt.value?.[0]?.fpVal ?? pt.value?.[0]?.intVal;
          if (v != null && v > 0) hrValues.push(Math.round(v));
        }
      }
    } catch (_) {}
  }

  // 5. Blood Pressure Fallback: Query raw merged blood pressure
  if (!bpSystolic) {
    try {
      const bpRes = await httpsRequest(
        `https://www.googleapis.com/fitness/v1/users/me/dataSources/derived:com.google.blood_pressure:com.google.android.gms:merged/datasets/${BigInt(bounds.startMs) * 1000000n}-${BigInt(bounds.endMs) * 1000000n}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (bpRes.ok) {
        const bpData = await bpRes.json();
        for (const pt of bpData.point || []) {
          const sys = pt.value?.[0]?.fpVal ?? pt.value?.[0]?.intVal;
          const dia = pt.value?.[1]?.fpVal ?? pt.value?.[1]?.intVal;
          if (sys) bpSystolic = Math.round(sys);
          if (dia) bpDiastolic = Math.round(dia);
        }
      }
    } catch (_) {}
  }

  // 6. Oxygen Saturation (SpO2) Fallback: Query raw merged oxygen saturation
  if (!bloodOxygen) {
    try {
      const o2Res = await httpsRequest(
        `https://www.googleapis.com/fitness/v1/users/me/dataSources/derived:com.google.oxygen_saturation:com.google.android.gms:merged/datasets/${BigInt(bounds.startMs) * 1000000n}-${BigInt(bounds.endMs) * 1000000n}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (o2Res.ok) {
        const o2Data = await o2Res.json();
        for (const pt of o2Data.point || []) {
          const o2 = pt.value?.[0]?.fpVal ?? pt.value?.[0]?.intVal;
          if (o2) bloodOxygen = Math.round(o2);
        }
      }
    } catch (_) {}
  }

  // 5. Sleep Query: Primary method is Google Fit Sessions API (activityType 72 = Sleep)
  let sleepHours = null;
  let sleepStartTime = null;
  let wakeUpTime = null;
  let nightAwakenings = null;

  try {
    const sessRes = await httpsRequest(
      `https://www.googleapis.com/fitness/v1/users/me/sessions?startTime=${new Date(bounds.sleepStartMs).toISOString()}&endTime=${new Date(bounds.sleepEndMs).toISOString()}&activityType=72`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (sessRes.ok) {
      const sessData = await sessRes.json();
      const sessions = sessData.session || [];
      if (sessions.length > 0) {
        let totalDurationMs = 0;
        let earliestStart = null;
        let latestEnd = null;

        for (const s of sessions) {
          const sStart = Number(s.startTimeMillis);
          const sEnd = Number(s.endTimeMillis);
          if (sEnd > sStart) {
            totalDurationMs += (sEnd - sStart);
            if (!earliestStart || sStart < earliestStart) earliestStart = sStart;
            if (!latestEnd || sEnd > latestEnd) latestEnd = sEnd;
          }
        }

        if (totalDurationMs > 0) {
          sleepHours = Math.round((totalDurationMs / (3600 * 1000)) * 10) / 10;
          if (earliestStart) {
            sleepStartTime = new Date(earliestStart).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
          }
          if (latestEnd) {
            wakeUpTime = new Date(latestEnd).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
          }
        }
      }
    }
  } catch (err) {
    console.warn("[GoogleFit] Sleep sessions query error:", err.message);
  }

  // 6. Sleep Query Secondary Fallback: com.google.sleep.segment without bucketByTime
  if (sleepHours === null) {
    try {
      const sleepRes = await httpsRequest("https://www.googleapis.com/fitness/v1/users/me/dataset:aggregate", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: {
          aggregateBy: [{ dataTypeName: "com.google.sleep.segment" }],
          startTimeMillis: bounds.sleepStartMs,
          endTimeMillis: bounds.sleepEndMs,
        },
      });

      if (sleepRes.ok) {
        const sleepData = await sleepRes.json();
        let totalSleepNanos = 0;
        let awakenings = 0;
        let minTimeNanos = null;
        let maxTimeNanos = null;

        for (const b of sleepData.bucket || []) {
          for (const ds of b.dataset || []) {
            for (const pt of ds.point || []) {
              const state = pt.value?.[0]?.intVal;
              const sN = BigInt(pt.startTimeNanos || 0);
              const eN = BigInt(pt.endTimeNanos || 0);

              if (state === 1) {
                awakenings++;
              } else if (state !== 3 && eN > sN) { // 3 = out of bed
                totalSleepNanos += Number(eN - sN);
                if (!minTimeNanos || sN < minTimeNanos) minTimeNanos = sN;
                if (!maxTimeNanos || eN > maxTimeNanos) maxTimeNanos = eN;
              }
            }
          }
        }

        if (totalSleepNanos > 0) {
          sleepHours = Math.round((totalSleepNanos / (1e9 * 3600)) * 10) / 10;
          if (awakenings > 0) nightAwakenings = awakenings;
          if (minTimeNanos) {
            sleepStartTime = new Date(Number(minTimeNanos / 1000000n)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
          }
          if (maxTimeNanos) {
            wakeUpTime = new Date(Number(maxTimeNanos / 1000000n)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
          }
        }
      }
    } catch (err) {
      console.warn("[GoogleFit] Sleep segment query error:", err.message);
    }
  }

  const heartRate =
    hrValues.length > 0
      ? Math.round(hrValues.reduce((a, b) => a + b, 0) / hrValues.length)
      : null;

  return {
    date: bounds.dateStr,
    steps: resolvedSteps,
    heartRate,
    bpSystolic,
    bpDiastolic,
    bloodOxygen,
    sleepHours,
    sleepDuration: sleepHours,
    sleepStartTime,
    wakeUpTime,
    nightAwakenings,
    calories: calories > 0 ? calories : null,
    exerciseMinutes: activeMinutes > 0 ? activeMinutes : null,
  };
}

/**
 * Upserts wearable metrics into DailyHealthLog without overwriting user-entered fields.
 */
async function upsertDailyLog(userId, bounds, metrics) {
  const existing = await prisma.dailyHealthLog.findFirst({
    where: {
      userId,
      date: {
        gte: bounds.queryStart,
        lte: bounds.queryEnd,
      },
    },
  });

  const updateData = {};
  if (metrics.steps != null && metrics.steps > 0) updateData.steps = metrics.steps;
  if (metrics.heartRate != null && metrics.heartRate > 0) updateData.heartRate = metrics.heartRate;
  if (metrics.sleepHours != null && metrics.sleepHours > 0) {
    updateData.sleepHours = metrics.sleepHours;
    updateData.sleepDuration = metrics.sleepHours;
  }
  if (metrics.sleepStartTime) updateData.sleepStartTime = metrics.sleepStartTime;
  if (metrics.wakeUpTime) updateData.wakeUpTime = metrics.wakeUpTime;
  if (metrics.nightAwakenings != null) updateData.nightAwakenings = metrics.nightAwakenings;
  if (metrics.exerciseMinutes != null && metrics.exerciseMinutes > 0) {
    updateData.exerciseMinutes = metrics.exerciseMinutes;
    if (!existing?.exerciseType) updateData.exerciseType = "Walking / General Activity";
  }
  if (metrics.bpSystolic != null && metrics.bpSystolic > 0) updateData.bpSystolic = metrics.bpSystolic;
  if (metrics.bpDiastolic != null && metrics.bpDiastolic > 0) updateData.bpDiastolic = metrics.bpDiastolic;

  // Track blood oxygen (SpO2) inside notes
  if (metrics.bloodOxygen != null && metrics.bloodOxygen > 0) {
    const spo2Str = `SpO2 (Blood Oxygen): ${metrics.bloodOxygen}%`;
    if (existing?.notes) {
      if (!existing.notes.includes("SpO2")) {
        updateData.notes = `${existing.notes} | ${spo2Str}`;
      } else {
        updateData.notes = existing.notes.replace(/SpO2.*?(?=\||$)/, spo2Str);
      }
    } else {
      updateData.notes = spo2Str;
    }
  }

  let resultLog;
  if (existing) {
    resultLog = await prisma.dailyHealthLog.update({
      where: { id: existing.id },
      data: updateData,
    });
  } else {
    resultLog = await prisma.dailyHealthLog.create({
      data: {
        userId,
        date: bounds.canonicalDate,
        steps: updateData.steps ?? 0,
        heartRate: updateData.heartRate ?? null,
        sleepHours: updateData.sleepHours ?? null,
        sleepDuration: updateData.sleepDuration ?? null,
        sleepStartTime: updateData.sleepStartTime ?? null,
        wakeUpTime: updateData.wakeUpTime ?? null,
        nightAwakenings: updateData.nightAwakenings ?? null,
        exerciseMinutes: updateData.exerciseMinutes ?? null,
        exerciseType: updateData.exerciseType ?? null,
        bpSystolic: updateData.bpSystolic ?? null,
        bpDiastolic: updateData.bpDiastolic ?? null,
        notes: updateData.notes ?? (metrics.bloodOxygen ? `SpO2 (Blood Oxygen): ${metrics.bloodOxygen}%` : null),
      },
    });
  }

  return resultLog;
}

// =================================================================
// 1. GET /api/google-fit/status
// Check connection status, detected devices (Da Fit), and configuration
// =================================================================
router.get("/status", auth, async (req, res) => {
  try {
    const userId = req.userId || req.user?.userId;
    const allTokens = loadTokens();
    const userToken = allTokens[userId];
    const { clientId } = getCredentials();

    let daFitDetected = false;
    let daFitStream = null;

    if (userToken && userToken.accessToken) {
      try {
        const accessToken = await getValidAccessToken(userId);
        if (accessToken) {
          const dsRes = await httpsRequest("https://www.googleapis.com/fitness/v1/users/me/dataSources", {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (dsRes.ok) {
            const dsData = await dsRes.json();
            const dafitSource = dsData.dataSource?.find(
              (d) => d.application?.packageName === "com.crrepa.band.dafit"
            );
            if (dafitSource) {
              daFitDetected = true;
              daFitStream = dafitSource.dataStreamName || "Da Fit Sync Active";
            }
          }
        }
      } catch (e) {
        console.warn("[GoogleFit /status] Could not inspect dataSources:", e.message);
      }
    }

    return res.json({
      configured: Boolean(clientId),
      connected: Boolean(userToken && userToken.accessToken),
      googleEmail: userToken?.googleEmail || "amrutha050605@gmail.com",
      lastSyncedAt: userToken?.lastSyncedAt || null,
      lastSyncedData: userToken?.lastSyncedData || null,
      device: "Da Fit (Smartwatch Bridge)",
      daFitDetected,
      daFitStream,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// =================================================================
// 2. GET /api/google-fit/auth-url
// Generate Google OAuth 2.0 URL
// =================================================================
router.get("/auth-url", auth, async (req, res) => {
  try {
    const userId = req.userId || req.user?.userId;
    const { clientId, redirectUri } = getCredentials();

    if (!clientId) {
      return res.status(400).json({
        error: "Google Fit is not configured yet.",
        message: "Please provide GOOGLE_FIT_CLIENT_ID and GOOGLE_FIT_CLIENT_SECRET in backend/.env",
        configured: false,
      });
    }

    const scopes = [
      "https://www.googleapis.com/auth/fitness.activity.read",
      "https://www.googleapis.com/auth/fitness.heart_rate.read",
      "https://www.googleapis.com/auth/fitness.sleep.read",
      "https://www.googleapis.com/auth/fitness.body.read",
      "https://www.googleapis.com/auth/userinfo.email",
    ].join(" ");

    const targetEmail = req.query.email || "amrutha050605@gmail.com";

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: scopes,
      access_type: "offline",
      prompt: "consent",
      login_hint: targetEmail,
      state: userId,
    });

    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    return res.json({ authUrl });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// =================================================================
// 3. POST /api/google-fit/exchange
// Exchange authorization code for tokens using secure httpsRequest
// =================================================================
router.post("/exchange", auth, async (req, res) => {
  try {
    const userId = req.userId || req.user?.userId;
    const { code, redirectUri } = req.body;

    if (!code) {
      return res.status(400).json({ error: "Authorization code is required" });
    }

    const { clientId, clientSecret, redirectUri: defaultRedirect } = getCredentials();
    const uri = redirectUri || defaultRedirect;

    const response = await httpsRequest("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: "authorization_code",
        redirect_uri: uri,
      }).toString(),
    });

    const data = await response.json();

    if (data.error) {
      return res.status(400).json({
        error: data.error_description || data.error,
      });
    }

    // Try fetching user email from Google
    let googleEmail = "amrutha050605@gmail.com";
    try {
      const userRes = await httpsRequest("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { Authorization: `Bearer ${data.access_token}` },
      });
      if (userRes.ok) {
        const u = await userRes.json();
        if (u.email) googleEmail = u.email;
      }
    } catch (_) {}

    const allTokens = loadTokens();
    allTokens[userId] = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || allTokens[userId]?.refreshToken || null,
      expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
      googleEmail,
      connectedAt: new Date().toISOString(),
      lastSyncedAt: null,
      lastSyncedData: null,
    };
    saveTokens(allTokens);

    return res.json({
      success: true,
      message: "Google Fit connected successfully",
      googleEmail,
    });
  } catch (err) {
    console.error("[GoogleFit Exchange Error]:", err);
    return res.status(500).json({ error: err.message });
  }
});

// =================================================================
// 4. POST /api/google-fit/sync
// Synchronize wearable metrics (Steps, Heart Rate, Sleep, Active Mins)
// =================================================================
router.post("/sync", auth, async (req, res) => {
  try {
    const userId = req.userId || req.user?.userId;
    const { date, timezoneOffset, manualData } = req.body;

    const offsetMinutes = timezoneOffset !== undefined ? Number(timezoneOffset) : -330;
    const bounds = getDateBounds(date, offsetMinutes);

    let metrics;

    // Check if manual or watch-screen data is provided
    if (manualData) {
      metrics = {
        date: bounds.dateStr,
        steps: manualData.steps != null ? parseInt(manualData.steps, 10) : null,
        heartRate: manualData.heartRate != null ? parseInt(manualData.heartRate, 10) : null,
        sleepHours: manualData.sleepHours != null ? parseFloat(manualData.sleepHours) : null,
        sleepDuration: manualData.sleepHours != null ? parseFloat(manualData.sleepHours) : null,
        sleepStartTime: manualData.sleepStartTime || null,
        wakeUpTime: manualData.wakeUpTime || null,
        exerciseMinutes: manualData.exerciseMinutes != null ? parseInt(manualData.exerciseMinutes, 10) : null,
        bpSystolic: manualData.bpSystolic != null ? parseInt(manualData.bpSystolic, 10) : null,
        bpDiastolic: manualData.bpDiastolic != null ? parseInt(manualData.bpDiastolic, 10) : null,
        bloodOxygen: manualData.bloodOxygen != null ? parseInt(manualData.bloodOxygen, 10) : (manualData.spo2 != null ? parseInt(manualData.spo2, 10) : null),
      };
    } else {
      const accessToken = await getValidAccessToken(userId);
      if (!accessToken) {
        return res.status(401).json({
          error: "Google Fit is not connected. Please connect your account first.",
        });
      }

      metrics = await fetchGoogleFitMetrics(accessToken, bounds);
    }

    const updatedLog = await upsertDailyLog(userId, bounds, metrics);

    // Record last synced timestamp and data
    const allTokens = loadTokens();
    if (allTokens[userId]) {
      allTokens[userId].lastSyncedAt = new Date().toISOString();
      allTokens[userId].lastSyncedData = {
        date: bounds.dateStr,
        steps: updatedLog.steps,
        heartRate: updatedLog.heartRate,
        sleepHours: updatedLog.sleepHours,
        bpSystolic: updatedLog.bpSystolic,
        bpDiastolic: updatedLog.bpDiastolic,
        bloodOxygen: metrics.bloodOxygen || null,
        exerciseMinutes: updatedLog.exerciseMinutes,
      };
      saveTokens(allTokens);
    }

    return res.json({
      success: true,
      message: `Successfully synchronized wearable metrics for ${bounds.dateStr}`,
      syncedData: {
        date: bounds.dateStr,
        steps: updatedLog.steps,
        heartRate: updatedLog.heartRate,
        sleepHours: updatedLog.sleepHours,
        bpSystolic: updatedLog.bpSystolic,
        bpDiastolic: updatedLog.bpDiastolic,
        bloodOxygen: metrics.bloodOxygen || null,
        exerciseMinutes: updatedLog.exerciseMinutes,
      },
      log: updatedLog,
    });
  } catch (err) {
    console.error("[GoogleFit Sync Handler Error]:", err);
    return res.status(500).json({ error: err.message });
  }
});

// =================================================================
// 5. POST /api/google-fit/sync-range
// Batch sync the past N days (e.g. 7 days) from Google Fit
// =================================================================
router.post("/sync-range", auth, async (req, res) => {
  try {
    const userId = req.userId || req.user?.userId;
    const { days = 7, timezoneOffset } = req.body;

    const accessToken = await getValidAccessToken(userId);
    if (!accessToken) {
      return res.status(401).json({
        error: "Google Fit is not connected. Please connect your account first.",
      });
    }

    const offsetMinutes = timezoneOffset !== undefined ? Number(timezoneOffset) : -330;
    const totalDays = Math.min(Math.max(parseInt(days, 10) || 7, 1), 30);
    const results = [];

    const now = new Date();
    for (let i = 0; i < totalDays; i++) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const bounds = getDateBounds(d, offsetMinutes);
      const metrics = await fetchGoogleFitMetrics(accessToken, bounds);
      const log = await upsertDailyLog(userId, bounds, metrics);
      results.push({
        date: bounds.dateStr,
        steps: log.steps,
        heartRate: log.heartRate,
        sleepHours: log.sleepHours,
        exerciseMinutes: log.exerciseMinutes,
      });
    }

    const allTokens = loadTokens();
    if (allTokens[userId]) {
      allTokens[userId].lastSyncedAt = new Date().toISOString();
      allTokens[userId].lastSyncedData = results[0];
      saveTokens(allTokens);
    }

    return res.json({
      success: true,
      message: `Successfully synchronized past ${totalDays} days of wearable metrics from Google Fit!`,
      daysCount: results.length,
      syncedData: results[0],
      history: results,
    });
  } catch (err) {
    console.error("[GoogleFit Sync-Range Error]:", err);
    return res.status(500).json({ error: err.message });
  }
});

// =================================================================
// 6. POST /api/google-fit/sync-watch
// Direct Da Fit watch / BLE ingestion (Upserts without 409 conflict)
// =================================================================
router.post("/sync-watch", auth, async (req, res) => {
  try {
    const userId = req.userId || req.user?.userId;
    const {
      date,
      steps,
      heartRate,
      sleepHours,
      sleepDuration,
      sleepStartTime,
      wakeUpTime,
      bpSystolic,
      bpDiastolic,
      bloodOxygen,
      spo2,
      exerciseMinutes,
      exerciseType,
    } = req.body;

    const bounds = getDateBounds(date || new Date());
    const resolvedSpo2 =
      bloodOxygen != null
        ? parseInt(bloodOxygen, 10)
        : (spo2 != null ? parseInt(spo2, 10) : null);

    const metrics = {
      date: bounds.dateStr,
      steps: steps != null ? parseInt(steps, 10) : null,
      heartRate: heartRate != null ? parseInt(heartRate, 10) : null,
      sleepHours: sleepHours != null ? parseFloat(sleepHours) : (sleepDuration != null ? parseFloat(sleepDuration) : null),
      sleepStartTime: sleepStartTime || null,
      wakeUpTime: wakeUpTime || null,
      bpSystolic: bpSystolic != null ? parseInt(bpSystolic, 10) : null,
      bpDiastolic: bpDiastolic != null ? parseInt(bpDiastolic, 10) : null,
      bloodOxygen: resolvedSpo2,
      exerciseMinutes: exerciseMinutes != null ? parseInt(exerciseMinutes, 10) : null,
      exerciseType: exerciseType || null,
    };

    const updatedLog = await upsertDailyLog(userId, bounds, metrics);

    // Save in tokens lastSyncedData
    const allTokens = loadTokens();
    if (allTokens[userId]) {
      allTokens[userId].lastSyncedAt = new Date().toISOString();
      allTokens[userId].lastSyncedData = {
        date: bounds.dateStr,
        steps: updatedLog.steps,
        heartRate: updatedLog.heartRate,
        sleepHours: updatedLog.sleepHours,
        bpSystolic: updatedLog.bpSystolic,
        bpDiastolic: updatedLog.bpDiastolic,
        bloodOxygen: resolvedSpo2,
      };
      saveTokens(allTokens);
    }

    return res.json({
      success: true,
      message: `Successfully updated Da Fit watch vitals for ${bounds.dateStr}`,
      syncedData: {
        date: bounds.dateStr,
        steps: updatedLog.steps,
        heartRate: updatedLog.heartRate,
        sleepHours: updatedLog.sleepHours,
        bpSystolic: updatedLog.bpSystolic,
        bpDiastolic: updatedLog.bpDiastolic,
        bloodOxygen: resolvedSpo2,
      },
      log: updatedLog,
    });
  } catch (err) {
    console.error("[GoogleFit Sync-Watch Error]:", err);
    return res.status(500).json({ error: err.message });
  }
});

// =================================================================
// 7. POST /api/google-fit/save-credentials
// Save Google Client ID & Client Secret from the UI
// =================================================================
router.post("/save-credentials", auth, async (req, res) => {
  try {
    const { clientId, clientSecret } = req.body;
    if (!clientId) {
      return res.status(400).json({ error: "Client ID is required" });
    }

    const envPath = path.join(__dirname, "../.env");
    let envContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf-8") : "";

    if (envContent.includes("GOOGLE_FIT_CLIENT_ID=")) {
      envContent = envContent.replace(
        /GOOGLE_FIT_CLIENT_ID=.*/,
        `GOOGLE_FIT_CLIENT_ID="${clientId}"`
      );
    } else {
      envContent += `\nGOOGLE_FIT_CLIENT_ID="${clientId}"`;
    }

    if (clientSecret) {
      if (envContent.includes("GOOGLE_FIT_CLIENT_SECRET=")) {
        envContent = envContent.replace(
          /GOOGLE_FIT_CLIENT_SECRET=.*/,
          `GOOGLE_FIT_CLIENT_SECRET="${clientSecret}"`
        );
      } else {
        envContent += `\nGOOGLE_FIT_CLIENT_SECRET="${clientSecret}"`;
      }
    }

    fs.writeFileSync(envPath, envContent.trim() + "\n", "utf-8");
    process.env.GOOGLE_FIT_CLIENT_ID = clientId;
    if (clientSecret) process.env.GOOGLE_FIT_CLIENT_SECRET = clientSecret;

    return res.json({
      success: true,
      message: "Google Fit credentials updated successfully",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// =================================================================
// 8. POST /api/google-fit/disconnect
// Disconnect user's Google Fit integration
// =================================================================
router.post("/disconnect", auth, async (req, res) => {
  try {
    const userId = req.userId || req.user?.userId;
    const allTokens = loadTokens();
    delete allTokens[userId];
    saveTokens(allTokens);
    return res.json({ success: true, message: "Google Fit disconnected" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
